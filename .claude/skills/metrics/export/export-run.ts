/**
 * Run export: one agent session as a redacted, versioned JSON file (`kataster.run`). See
 * `.claude/skills/metrics/SKILL.md` and `schema/run-export.schema.json`.
 *
 *   export-run --session <id|file> --out <file> [--harness claude-code|opencode] [--db <opencode.db>]
 *              [--redact <text>]… [--max-output <chars>] [--max-diff <lines>] [--max-command <chars>]
 *              [--repo <dir>] [--include-harness-files]
 *
 * The session needs no story and no marker, and it may come from any project – only this script has to be installed.
 *
 * It lives in `export/`, not in `scripts/`, on purpose: the installer pre-approves `node
 * .claude/skills/metrics/scripts/*` for the agents, and this script reads any session of the machine and writes
 * where it is told. A person runs it (`kataster export-run`); an agent that runs it is asked first.
 * Exit 0: the file was written. Exit 1: the session was not found, or a known secret pattern was left after the
 * redaction – then nothing is written. Exit 2: wrong arguments.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, join, resolve } from "node:path";
import { TOOL_ROOT } from "../../../lib/root.ts";
import type { Adapter, WaitEvent } from "../../../lib/metrics.ts";
import { readEvents, totalTokens } from "../../../lib/metrics.ts";
import { claudeAdapter, findTranscript } from "../../../lib/metrics-claude.ts";
import { openCodeAdapter, openCodeDbPath } from "../../../lib/metrics-opencode.ts";
import { harnessFiles } from "../../../lib/redact.ts";
import { repoLookup } from "../../../lib/run-commits.ts";
import { DEFAULT_LIMITS, exportRun, RunExportError, writeRun } from "../../../lib/run-export.ts";

const USAGE = `Usage:
  node .claude/skills/metrics/export/export-run.ts --session <id|file> --out <file> [options]

  --session <id|file>   A session id, or the path of a Claude Code transcript (.jsonl)
  --out <file>          Where the JSON file goes
  --harness <name>      claude-code or opencode (default: wherever the session is found)
  --db <file>           The OpenCode database (default: $KATASTER_OPENCODE_DB, else OpenCode's own)
  --redact <text>       Remove this text as well – a name, a customer, a host; repeatable
  --max-output <chars>  Characters kept of one tool output (default ${DEFAULT_LIMITS.maxOutput})
  --max-diff <lines>    Lines kept of one diff – of a file change, and of each file of a commit (default ${DEFAULT_LIMITS.maxDiffLines})
  --max-command <chars> Characters kept of one shell command (default ${DEFAULT_LIMITS.maxCommand})
  --repo <dir>          The repository the session committed to: every commit event gets its files and diffs
  --include-harness-files
                        Export calls on the harness's private files (~/.claude, OpenCode's directories) with
                        their content – by default only the event stays

Secrets, environment values, absolute paths, user names, e-mail addresses and the ids of other sessions are
redacted before the file is written. The export stops when a known secret pattern is still there.`;

function fail(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

const VALUES = ["--session", "--out", "--harness", "--db", "--redact", "--max-output", "--max-diff", "--max-command", "--repo"];
const FLAGS = ["--include-harness-files"];

/** Strict parsing: known options only, each with a value; `--redact` may repeat. */
function parse(argv: string[]): Map<string, string[]> {
  const opts = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    }
    const [name, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (FLAGS.includes(arg)) {
      opts.set(arg, ["true"]);
      continue;
    }
    if (!VALUES.includes(name)) fail(`Unknown argument: ${arg}`);
    const value = inline ?? argv[++i];
    if (value === undefined || value === "") fail(`${name} needs a value.`);
    if (opts.has(name) && name !== "--redact") fail(`${name} was given twice.`);
    opts.set(name, [...(opts.get(name) ?? []), value]);
  }
  return opts;
}

function positive(opts: Map<string, string[]>, name: string, fallback: number): number {
  const raw = opts.get(name)?.[0];
  if (raw === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(raw)) fail(`${name} needs a positive number, not '${raw}'.`);
  return Number(raw);
}

interface Located {
  adapter: Adapter;
  run: string;
  hint: { transcript?: string };
}

/** Where the session is: a transcript file, a Claude Code session id, or a session in the OpenCode database. */
async function locate(session: string, harness: string | undefined, db: string | undefined): Promise<Located> {
  const asFile = resolve(session);
  if (session.endsWith(".jsonl") && existsSync(asFile) && statSync(asFile).isFile()) {
    if (harness === "opencode") fail("--session is a transcript file – that is a Claude Code session, not --harness opencode.");
    return { adapter: claudeAdapter(), run: basename(asFile, ".jsonl"), hint: { transcript: asFile } };
  }
  const tried: string[] = [];
  if (harness !== "opencode") {
    if (findTranscript(session)) return { adapter: claudeAdapter(), run: session, hint: {} };
    tried.push(`Claude Code: no transcript ${session}.jsonl below ${join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects")}`);
  }
  if (harness !== "claude-code") {
    try {
      const adapter = await openCodeAdapter(db ?? openCodeDbPath());
      return { adapter, run: adapter.locate(session, "").run, hint: {} };
    } catch (e) {
      tried.push(`OpenCode: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw new RunExportError(`Session '${session}' not found.\n${tried.map((t) => `  - ${t}`).join("\n")}`);
}

/** Where the harnesses keep their private files on this machine – a variable may have moved them. */
function harnessRoots(): string[] {
  const home = homedir();
  const xdg = (name: string, ...fallback: string[]): string => join(process.env[name] || join(home, ...fallback), "opencode");
  return [
    process.env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"),
    join(home, ".claude.json"),
    xdg("XDG_DATA_HOME", ".local", "share"),
    xdg("XDG_CONFIG_HOME", ".config"),
    xdg("XDG_STATE_HOME", ".local", "state"),
    xdg("XDG_CACHE_HOME", ".cache"),
  ];
}

/** The ids of every Claude Code session this machine holds: the names of the transcripts. */
function knownSessions(): string[] {
  const projects = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "projects");
  const names = (dir: string): string[] => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  };
  return names(projects).flatMap((project) => names(join(projects, project)).filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -".jsonl".length)));
}

/** Permission prompts and questions Kataster's hooks logged – none when the session ran without them. */
function waitEvents(): WaitEvent[] {
  try {
    return readEvents();
  } catch {
    return [];
  }
}

/** The Kataster version that is installed here (the toolkit's own when the script runs in its repository). */
function generatorVersion(): string {
  for (const [file, ok] of [[join(".claude", "install.json"), () => true], ["package.json", (j: Record<string, unknown>) => j.name === "kataster"]] as const) {
    try {
      const json = JSON.parse(readFileSync(join(TOOL_ROOT, file), "utf8")) as Record<string, unknown>;
      if (typeof json.version === "string" && ok(json)) return json.version;
    } catch {
      // not there – try the next one
    }
  }
  return "0.0.0";
}

const duration = (ms: number): string => {
  const s = Math.round(ms / 1000);
  return s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
};

async function main(): Promise<void> {
  const opts = parse(process.argv.slice(2));
  const session = opts.get("--session")?.[0] ?? fail("--session is missing.");
  const out = opts.get("--out")?.[0] ?? fail("--out is missing.");
  const harness = opts.get("--harness")?.[0];
  if (harness !== undefined && harness !== "claude-code" && harness !== "opencode") fail(`--harness must be claude-code or opencode, not '${harness}'.`);
  const limits = {
    maxOutput: positive(opts, "--max-output", DEFAULT_LIMITS.maxOutput),
    maxDiffLines: positive(opts, "--max-diff", DEFAULT_LIMITS.maxDiffLines),
    maxCommand: positive(opts, "--max-command", DEFAULT_LIMITS.maxCommand),
  };
  const repo = opts.get("--repo")?.[0];
  const lookup = repo === undefined ? undefined : (repoLookup(resolve(repo)) ?? fail(`--repo is not a git repository: ${repo}`));

  const { adapter, run, hint } = await locate(session, harness, opts.get("--db")?.[0]);
  let user: string[] = [];
  try {
    user = [userInfo().username];
  } catch {
    // no user database entry (a container) – the home directory still names the user
  }
  const { document, redactions, commits, withheld } = exportRun(adapter.record(run, hint, waitEvents()), {
    generatorVersion: generatorVersion(),
    redact: { home: homedir(), tmp: tmpdir(), users: user, extra: opts.get("--redact") ?? [], env: process.env, sessions: knownSessions() },
    limits,
    commits: lookup,
    harnessFiles: opts.has("--include-harness-files") ? undefined : harnessFiles(harnessRoots()),
  });

  writeRun(resolve(out), document, process.env);

  const { run: r } = document;
  const steps = document.events.reduce((n, e) => Math.max(n, e.step ?? 0), 0);
  const names: Record<string, string> = { secret: "secrets", environment: "environment values", path: "paths", user: "user names", email: "e-mail addresses", id: "session ids", extra: "your own texts" };
  const redacted = Object.entries(redactions).filter(([, n]) => n > 0).map(([kind, n]) => `${names[kind] ?? kind} ${n}`);
  console.log(`Run exported to ${out}`);
  console.log(`  ${r.harness}${r.harnessVersion ? ` ${r.harnessVersion}` : ""} · ${document.streams.length} stream(s) · ${document.events.length} events · ${steps} steps`);
  console.log(`  ${duration(r.workMs)} working · ${duration(r.userWaitMs)} waiting for the user · ${totalTokens(r.tokens)} tokens`);
  console.log(`  redacted: ${redacted.length ? redacted.join(", ") : "nothing"}`);
  if (commits.total) {
    const detail = repo === undefined ? "no --repo, so without diffs" : `${commits.withDiff} with diff, ${commits.total - commits.withDiff} not found in the repository`;
    console.log(`  commits: ${commits.total} · ${detail}`);
  }
  if (withheld) console.log(`  withheld: ${withheld} event(s) on private harness files (--include-harness-files exports their content)`);
  console.log("Read the file before you publish it – the redaction knows patterns, not what is confidential to you.");
}

main().catch((error: unknown) => {
  console.error(error instanceof RunExportError || error instanceof Error ? error.message : String(error));
  process.exit(1);
});

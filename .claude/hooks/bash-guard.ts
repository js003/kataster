/**
 * PreToolUse hook (Bash): blocks commands that are hard to undo. The user can still run them
 * themselves (`! <command>` in the prompt).
 *
 * - force pushes (`--force-with-lease` is allowed, except onto the default branch)
 * - production deployments from the CLI (Vercel, Netlify, Fly, Railway, Heroku, …)
 * - destructive database commands unless they clearly target a local database
 *
 * Only the command that runs is checked: text in quotes, heredoc bodies, `echo`/`printf` output and commit messages
 * are not (`.claude/lib/shell.ts`). What does run – `$(…)`, backticks, `bash -c "…"`, `eval` – is checked too. SQL is
 * usually quoted, so the database check also reads quoted arguments, except for commands that only print or record
 * text.
 *
 * Provider and tool names are matched generically; a project that uses something else can extend the lists below
 * without touching the logic.
 *
 * The repository a command works in is followed through `cd <dir>` and `git -C <dir>`: its default branch and its
 * `.env` files count, not the ones of the directory the session started in (Kataster installed in a home
 * repository). A repository without Kataster protects `main`/`master`.
 */
import { input, projectDir } from "../lib/hook-input.ts";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { ROOT } from "../lib/discovery.ts";
import { segments } from "../lib/shell.ts";

const cmd: unknown = input?.tool_input?.command;
if (typeof cmd !== "string" || !cmd) process.exit(0);
const startDir: string = typeof input?.cwd === "string" && input.cwd ? input.cwd : ROOT;

function block(msg: string): never {
  process.stderr.write(`Blocked: ${msg} If this is really intended, ask the user to run it themselves.\n`);
  process.exit(2);
}

/** The protected branch of the repository `dir` lies in: its project's default branch, plus the usual names. */
function defaultBranch(dir: string): string {
  const project = projectDir(dir);
  if (project === null) return "main";
  try {
    const profile = JSON.parse(readFileSync(join(project, ".claude", "project.json"), "utf8"));
    return String(profile.repo?.defaultBranch ?? "main");
  } catch {
    return "main";
  }
}

/** A directory argument as the shell sees it: `~` is the home directory, anything else is relative to `from`. */
function dirArg(from: string, arg: string): string {
  if (arg === "~" || arg.startsWith("~/")) return join(homedir(), arg.slice(1));
  return resolve(from, arg);
}

/** Git options that take the next word as their value. */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]);

/** The subcommand of a `git …` call and the directory it works in (`-C` adds up like `cd`); null when no git runs. */
function gitCall(words: string[], dir: string): { sub: string; dir: string } | null {
  const at = words.findIndex((w) => basename(w) === "git");
  if (at === -1) return null;
  for (let i = at + 1; i < words.length; i += 1) {
    const w = words[i];
    if (GIT_VALUE_OPTIONS.has(w)) {
      if (w === "-C" && words[i + 1] !== undefined) dir = dirArg(dir, words[i + 1]);
      i += 1;
    } else if (!w.startsWith("-")) return { sub: w, dir };
  }
  return null;
}

const LOCAL_DB = /(localhost|127\.0\.0\.1|\[::1\]|@db:|@postgres:|\.local\b)/;

/** Deploy CLIs and the flag that means "this one is live". */
const PROD_DEPLOY = [
  /\bvercel\b.*(\s--prod\b|\bpromote\b)/,
  /\bnetlify\b.*(\bdeploy\b.*--prod\b|\b--prod\b)/,
  /\bfly(ctl)?\b.*\bdeploy\b.*--(prod|production)\b/,
  /\brailway\b.*\bup\b.*--(prod|production)\b/,
  /\bheroku\b.*\b(releases?:promote|promote)\b/,
  /\baws\b.*\b(cloudformation|ecs|s3)\b.*\b(deploy|update-stack|sync)\b/,
];

/** Commands that can drop or truncate data. */
const DESTRUCTIVE_DB = [
  /\b(prisma\s+migrate\s+reset|prisma\s+db\s+push\b.*--force-reset)\b/i,
  /\b(drizzle-kit\s+drop|knex\s+migrate:rollback\s+--all|dropdb|mongorestore\s+--drop)\b/i,
  /\b(psql|pgcli|mysql|mariadb|mongo|mongosh|sqlite3|prisma|drizzle-kit)\b.*\b(DROP\s+(DATABASE|SCHEMA|TABLE)|TRUNCATE)\b/i,
  /\b(redis-cli|valkey-cli)\b.*\b(FLUSHALL|FLUSHDB)\b/i,
];

/** Commands that only print or record their arguments – a DROP TABLE in their text is not executed. */
const TEXT_ONLY = new Set(["echo", "printf", "git", "gh", "cat", "grep", "rg", "true", ":"]);

/** DATABASE_URL the command would use: inline assignment, else the .env files of the repository `dir` lies in, else the environment. */
function databaseUrl(dir: string): string {
  const inline = /\b(?:DATABASE_URL|POSTGRES_URL)=("[^"]*"|'[^']*'|\S+)/.exec(cmd as string)?.[1];
  if (inline) return inline;
  const project = projectDir(dir) ?? dir;
  for (const f of [".env.local", ".env.development.local", ".env"]) {
    const p = join(project, f);
    if (!existsSync(p)) continue;
    const m = /^\s*(?:DATABASE_URL|POSTGRES_URL)\s*=\s*(.+)$/m.exec(readFileSync(p, "utf8"));
    if (m) return m[1];
  }
  return process.env.DATABASE_URL ?? process.env.POSTGRES_URL ?? "";
}

// The directory the next segment runs in; `cd` moves it for the segments after it (`cd ../repo && git push`).
let dir = startDir;
for (const { masked, raw, head, words } of segments(cmd)) {
  if (head === "cd") {
    const target = words.slice(words.indexOf("cd") + 1).find((w) => !w.startsWith("-"));
    dir = target === undefined ? homedir() : dirArg(dir, target);
    continue;
  }
  const git = gitCall(words, dir);
  if (/\bgit\s+push\b/.test(masked) || git?.sub === "push") {
    if (/(\s--force(?!-with-lease)\b|\s-f\b|\s\+\S+)/.test(masked)) block("force push.");
    const branch = defaultBranch(git?.dir ?? dir);
    if (/--force-with-lease/.test(masked) && new RegExp(`\\b(${branch}|main|master)\\b`).test(masked))
      block(`force push onto ${branch}.`);
  }

  if (PROD_DEPLOY.some((re) => re.test(masked))) {
    block("production deployment from the CLI – production deploys only via merge to the default branch.");
  }

  const destructive = !TEXT_ONLY.has(head) && DESTRUCTIVE_DB.some((re) => re.test(raw));
  if (destructive && !LOCAL_DB.test(raw) && !LOCAL_DB.test(databaseUrl(dir))) {
    block("destructive database command and the target database is not clearly local.");
  }
}
process.exit(0);

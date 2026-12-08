/**
 * PreToolUse hook (both harnesses): while a marathon run is running – a story marathon or an adopt marathon, each with
 * its own state and lease –
 *
 *   - a session the run superseded can do nothing any more – an orchestrator after another session resumed the run,
 *     a worker after a newer worker took its story, a drafter after a newer one started (lib/lease.ts). Sessions can
 *     outlive their terminal (OpenCode runs them in its background service), and two workers on one checkout destroy
 *     each other's work.
 *   - nobody schedules work for later: Claude Code's cron/triggers/wakeups and OpenCode's automations would run
 *     outside the run, after the session that made them.
 *
 * Which runs: the state lives in the project a run works on (`.claude/state/`). Installed into the project, that is
 * the installation and nothing else is read. Installed into a home repository, a tool call does not always say which
 * project it is about, so the hook checks every project it can find, and a run in any of them counts:
 *
 *   - the installation itself, as before,
 *   - the project of the file in the payload (`lib/hook-input.ts`) and `KATASTER_REPO`,
 *   - a project a shell command names with `--repo <dir>` or `KATASTER_REPO=<dir>`,
 *   - every project the installation has taken a lease in (`PROJECTS_FILE`) – so a superseded session stays blocked on
 *     a call that names no project at all.
 *
 * Claude Code wires it for the writing and starting tools (settings.json); the OpenCode plugin runs it for every tool
 * that is not read-only. Fast path: without a lease file there is no run, and the hook exits at once.
 */
import { input } from "../lib/hook-input.ts";
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  callerOf, isScheduling, isSuperseded, readLease, readProjects, runFilesOf, runningRun, TOOL_ROOT,
} from "../lib/lease.ts";

if (!input) process.exit(0);
const data = input;
const cwd = typeof data.cwd === "string" && data.cwd ? data.cwd : TOOL_ROOT;

/** `--repo <dir>`, `--repo=<dir>` and `KATASTER_REPO=<dir>` in a shell command – quoted or not. */
function namedRepos(command: unknown): string[] {
  if (typeof command !== "string") return [];
  const out: string[] = [];
  for (const m of command.matchAll(/(?:--repo(?:=|\s+)|\bKATASTER_REPO=)(?:"([^"]+)"|'([^']+)'|([^\s;&|)]+))/g)) {
    const path = m[1] ?? m[2] ?? m[3];
    if (path && !path.startsWith("-")) out.push(isAbsolute(path) ? path : resolve(cwd, path));
  }
  return out;
}

const candidates = [
  TOOL_ROOT,
  process.env.KATASTER_REPO,
  ...namedRepos(data.tool_input?.command),
  ...readProjects(),
].filter((dir): dir is string => typeof dir === "string" && dir !== "");
const roots = [...new Set(candidates.map((dir) => resolve(dir)))];

/** The two kinds of run: their files, and what the messages call the run and its worker. */
const KINDS = roots.flatMap((root) => {
  const f = runFilesOf(root);
  return [
    { root, name: "marathon run", worker: "worker", leaseFile: f.leaseFile, stateFile: f.stateFile },
    { root, name: "adopt run", worker: "drafter", leaseFile: f.adoptLeaseFile, stateFile: f.adoptStateFile },
  ];
});
const leased = KINDS.filter((kind, i) => existsSync(kind.leaseFile) && KINDS.findIndex((k) => k.leaseFile === kind.leaseFile) === i);
if (!leased.length) process.exit(0);

const running = leased.flatMap((kind) => {
  const lease = readLease(kind.leaseFile);
  const run = runningRun(kind.stateFile);
  return lease && run && lease.run === run ? [{ ...kind, lease, run }] : [];
});
if (!running.length) process.exit(0);

function block(msg: string): never {
  process.stderr.write(`Blocked: ${msg}\n`);
  process.exit(2);
}

/** Names the project of a run when it is not the installation – a home session may work on several. */
const where = (root: string): string => (root === resolve(TOOL_ROOT) ? "" : ` (in ${root})`);

const caller = callerOf(data);
for (const { root, name, worker, lease, run } of running) {
  const gone = isSuperseded(lease, caller);
  if (gone) {
    block(
      `${name} ${run}${where(root)} replaced this ${gone.role === "worker" ? worker : gone.role}${gone.story ? ` of ${gone.story}` : ""} at ${gone.at} – another session runs it now. ` +
        "Stop: end your turn without further tool calls and without a report. (A person can still run commands with `! <command>`.)",
    );
  }
}

const tool = String(data.tool_name ?? "");
if (isScheduling(tool, data.tool_input)) {
  const [{ root, name, run }] = running;
  block(`${name} ${run}${where(root)} is running – work scheduled for later (${tool}) would run outside the run and after this session. Do it now, or leave it for the user.`);
}
process.exit(0);

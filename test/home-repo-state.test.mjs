import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { inProject } from "../.claude/lib/marathon.ts";
import { projectsWith } from "../.claude/lib/lease.ts";

// Kataster installed once in a home repository, a marathon run in another one: the run's state, its lease and the
// worker's reports live in that project's .claude/state, and the home installation's marathon-guard finds the run.

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "..", "bin", "kataster.mjs");
const yamlSource = resolve(here, "..", ".claude", "node_modules", "yaml");
const T0 = "2026-11-26T12:00:00.000Z";
const RUN = "2026-11-26";
const BRANCH = `marathon/${RUN}`;

function git(dir, ...args) {
  const r = spawnSync("git", ["-c", "user.email=home@example.test", "-c", "user.name=Home", ...args], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stdout}${r.stderr}`);
  return r.stdout.trim();
}

function write(dir, path, content) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content, "utf8");
}

const storyText = (id) =>
  `---\nid: ${id}\ntitle: Demo ${id}\ntype: chore\nstatus: ready\npriority: should\nsize: S\n---\n\n## Task\nTidy up.\n\n## Acceptance Criteria\n\n- [x] Tidied\n`;

function install(dir) {
  mkdirSync(dir, { recursive: true });
  write(dir, "package.json", JSON.stringify({ name: "x" }));
  const r = spawnSync(process.execPath, [cli, "init", dir, "--yes", "--no-install"], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
}

/** A home repository with the tooling, `repo-a` with only its data and two ready chores, both committed on `main`. */
function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "kataster-home-state-")));
  const home = join(base, "home");
  const repoA = join(base, "repo-a");
  install(home);
  mkdirSync(join(home, ".claude", "node_modules"), { recursive: true });
  cpSync(yamlSource, join(home, ".claude", "node_modules", "yaml"), { recursive: true });
  git(home, "init", "-q", "-b", "main");
  git(home, "add", "-A");
  git(home, "commit", "-q", "-m", "home");
  install(repoA);
  for (const dir of ["skills", "agents", "hooks", "lib", "node_modules"]) rmSync(join(repoA, ".claude", dir), { recursive: true, force: true });
  write(repoA, "src/order.ts", "export const order = 1;\n");
  for (const id of ["ST-001", "ST-002"]) write(repoA, `docs/stories/${id}-demo.md`, storyText(id));
  git(repoA, "init", "-q", "-b", "main");
  git(repoA, "add", "-A");
  git(repoA, "commit", "-q", "-m", "base");
  return { base, home, repoA };
}

function node(home, file, args, { input, env = {} } = {}) {
  const r = spawnSync(process.execPath, [join(home, ".claude", file), ...args], {
    cwd: home,
    encoding: "utf8",
    input,
    env: { ...process.env, KATASTER_REPO: "", KATASTER_STATE_DIR: "", KATASTER_MARATHON_NOW: T0, KATASTER_METRICS_NOW: T0, KATASTER_MARATHON_LOCK_WAIT_MS: "300", ...env },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const ok = (r) => {
  assert.equal(r.code, 0, r.out);
  return r;
};
const ms = (home, ...args) => node(home, "skills/marathon/scripts/marathon-state.ts", args);
const worker = (home, ...args) => node(home, "skills/implement/scripts/worker.ts", args);
const state = (dir, file) => join(dir, ".claude", "state", file);
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const guard = (home, payload, env = {}) => node(home, "hooks/marathon-guard.ts", [], { input: JSON.stringify({ cwd: home, ...payload }), env });

/** A run in repo-a, started from the home: orchestrator `claude-code:orch`, ST-001 claimed, worker `claude-code:w1`. */
function runInRepoA() {
  const dirs = setup();
  const { home, repoA } = dirs;
  ok(ms(home, "start-run", "--caller", "claude-code:orch", "--repo", "../repo-a"));
  ok(ms(home, "claim", "ST-001", "--caller", "claude-code:orch", "--repo", "../repo-a"));
  ok(worker(home, "start", "ST-001", "--base", BRANCH, "--caller", "claude-code:w1", "--repo", "../repo-a"));
  return dirs;
}

test("marathon-state and worker.ts from the home: state, lease and branches are the project's – the home stays untouched", () => {
  const { home, repoA } = runInRepoA();

  const run = json(state(repoA, "marathon.json"));
  assert.equal(run.run, RUN);
  assert.equal(run.status, "running");
  assert.deepEqual(Object.keys(run.claims), ["ST-001"]);
  const lease = json(state(repoA, "marathon-lease.json"));
  assert.equal(lease.run, RUN);
  assert.equal(lease.orchestrator.caller, "claude-code:orch");
  assert.deepEqual([lease.worker.caller, lease.worker.story], ["claude-code:w1", "ST-001"]);

  // git ran in repo-a: the integration branch and the story branch are there, the home is on main and clean.
  assert.equal(git(repoA, "rev-parse", "--abbrev-ref", "HEAD"), "st-001-demo");
  assert.equal(git(repoA, "rev-parse", "--verify", "--quiet", BRANCH).length > 0, true);
  assert.equal(git(home, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  // (Metric markers are the home's by design – lib/metrics.ts – and not checked here.)
  for (const file of ["marathon.json", "marathon-lease.json", "marathon-reports"]) assert.equal(existsSync(state(home, file)), false, file);
  // The home only keeps a pointer to the project, for the guard.
  assert.deepEqual(json(state(home, "projects.json")).projects, [repoA]);

  // A second worker takes the story over; the first is superseded in repo-a's lease.
  ok(worker(home, "start", "ST-001", "--base", BRANCH, "--caller", "claude-code:w2", "--repo", "../repo-a"));
  const after = json(state(repoA, "marathon-lease.json"));
  assert.equal(after.worker.caller, "claude-code:w2");
  assert.deepEqual(after.superseded.map((s) => s.caller), ["claude-code:w1"]);

  // Status without --repo is the home's own business: no run there.
  assert.match(ms(home, "status").out, /No marathon run|no run/i);
});

test("worker.ts report keeps the report in the project and reads relative --details from it", () => {
  const { home, repoA } = runInRepoA();
  write(repoA, ".kataster/details/ST-001.json", JSON.stringify({ reason: "the mailer has no seam", openQuestions: [{ question: "Which seam?", kind: "technical" }] }));
  const r = worker(home, "report", "ST-001", "--base", BRANCH, "--result", "blocked", "--details", ".kataster/details/ST-001.json", "--caller", "claude-code:w1", "--repo", "../repo-a");
  ok(r);
  const kept = json(state(repoA, "marathon-reports/ST-001.json"));
  assert.deepEqual([kept.run, kept.story, kept.result], [RUN, "ST-001", "blocked"]);
  assert.equal(existsSync(state(home, "marathon-reports")), false);
});

test("marathon-guard in the home: a superseded session of repo-a's run is blocked, whatever it touches", () => {
  const { home, repoA } = runInRepoA();
  ok(worker(home, "start", "ST-001", "--base", BRANCH, "--caller", "claude-code:w2", "--repo", "../repo-a"));
  const as = (agent) => ({ session_id: "main", agent_id: agent });
  const bash = (command) => ({ tool_name: "Bash", tool_input: { command } });

  // No path at all: the home's list of projects leads to repo-a's lease.
  const blocked = guard(home, { ...bash("ls"), ...as("w1") });
  assert.equal(blocked.code, 2, blocked.out);
  assert.match(blocked.out, new RegExp(`marathon run ${RUN} \\(in ${repoA.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\) replaced this worker of ST-001`));
  assert.equal(guard(home, { tool_name: "Write", tool_input: { file_path: join(home, "notes.md") }, ...as("w1") }).code, 2, "a file in the home");
  // The holders and every other session go on.
  assert.equal(guard(home, { ...bash("ls"), ...as("w2") }).code, 0);
  assert.equal(guard(home, { ...bash("ls"), session_id: "orch" }).code, 0);
  assert.equal(guard(home, { ...bash("ls"), session_id: "someone-else" }).code, 0);

  // Without the list, the call itself names the project: a file in it, --repo, KATASTER_REPO.
  rmSync(state(home, "projects.json"));
  assert.equal(guard(home, { ...bash("ls"), ...as("w1") }).code, 0, "nothing names repo-a – nothing to find");
  assert.equal(guard(home, { tool_name: "Edit", tool_input: { file_path: join(repoA, "src", "order.ts") }, ...as("w1") }).code, 2);
  assert.equal(guard(home, { ...bash("node .claude/skills/implement/scripts/verify.ts --repo ../repo-a"), ...as("w1") }).code, 2);
  assert.equal(guard(home, { ...bash("node x.ts --repo='../repo-a'"), ...as("w1") }).code, 2);
  assert.equal(guard(home, { ...bash("ls"), ...as("w1") }, { KATASTER_REPO: repoA }).code, 2);

  // Scheduling is refused while the run runs, and allowed once it is finished.
  const cron = guard(home, { tool_name: "CronCreate", tool_input: {}, session_id: "orch" }, { KATASTER_REPO: repoA });
  assert.equal(cron.code, 2);
  assert.match(cron.out, /is running – work scheduled for later \(CronCreate\)/);
  const finished = { ...json(state(repoA, "marathon.json")), status: "finished" };
  writeFileSync(state(repoA, "marathon.json"), JSON.stringify(finished));
  assert.equal(guard(home, { tool_name: "CronCreate", tool_input: {}, session_id: "orch" }, { KATASTER_REPO: repoA }).code, 0);
  assert.equal(guard(home, { ...bash("ls"), ...as("w1") }, { KATASTER_REPO: repoA }).code, 0);
});

test("marathon-guard installed in the project: its own run as before, no list of projects", () => {
  const { repoA } = setup();
  // repo-a with its own tooling again: copy the home's .claude payload over.
  const project = mkdtempSync(join(tmpdir(), "kataster-own-"));
  install(project);
  mkdirSync(join(project, ".claude", "node_modules"), { recursive: true });
  cpSync(yamlSource, join(project, ".claude", "node_modules", "yaml"), { recursive: true });
  write(project, "docs/stories/ST-001-demo.md", storyText("ST-001"));
  git(project, "init", "-q", "-b", "main");
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "base");
  ok(ms(project, "start-run", "--caller", "claude-code:a"));
  ok(ms(project, "resume", "--caller", "claude-code:b"));
  assert.equal(existsSync(state(project, "projects.json")), false);
  const r = guard(project, { tool_name: "Bash", tool_input: { command: "ls" }, session_id: "a" });
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, new RegExp(`marathon run ${RUN} replaced this orchestrator`), "no project named for the installation's own run");
  assert.equal(guard(project, { tool_name: "Bash", tool_input: { command: "ls" }, session_id: "b" }).code, 0);
  // Another Kataster project named in a call has no run: nothing changes.
  assert.equal(guard(project, { tool_name: "Bash", tool_input: { command: `ls --repo ${repoA}` }, session_id: "b" }).code, 0);
});

test("the metrics hook appends --caller also when --repo stands between the script and its subcommand", () => {
  const { home } = setup();
  const rewrite = (command) => {
    const r = node(home, "hooks/metrics.ts", [], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, session_id: "s1", cwd: home }),
    });
    assert.equal(r.code, 0, r.out);
    return r.out ? JSON.parse(r.out).hookSpecificOutput.updatedInput.command : null;
  };
  const ms = "node .claude/skills/marathon/scripts/marathon-state.ts";
  assert.equal(rewrite(`${ms} --repo ../repo-a claim ST-001`), `${ms} --repo ../repo-a claim --caller 'claude-code:s1' ST-001`);
  assert.equal(rewrite(`${ms} --repo=../repo-a status`), `${ms} --repo=../repo-a status --caller 'claude-code:s1'`);
  assert.equal(rewrite(`${ms} claim ST-001 --repo ../repo-a`), `${ms} claim --caller 'claude-code:s1' ST-001 --repo ../repo-a`);
  const w = "node .claude/skills/implement/scripts/worker.ts";
  assert.equal(rewrite(`${w} --repo '../repo-a' start ST-001 --base b`), `${w} --repo '../repo-a' start --caller 'claude-code:s1' ST-001 --base b`);
  const st = "node .claude/skills/adopt/scripts/adopt-state.ts";
  assert.equal(rewrite(`${st} --repo ../repo-a status`), `${st} --repo ../repo-a status --caller 'claude-code:s1'`);
  assert.equal(rewrite(`echo '${ms} --repo ../repo-a claim ST-001'`), null, "only text: nothing");
});

test("inProject aims a printed git command at the project only from a home installation", async () => {
  const { TOOL_ROOT } = await import("../.claude/lib/root.ts");
  const command = `git add -A && git commit -m "adopt x: draft"`;
  assert.equal(inProject(command, TOOL_ROOT), command);
  assert.equal(inProject(command, "/work/repo-a"), `git -C /work/repo-a add -A && git -C /work/repo-a commit -m "adopt x: draft"`);
  assert.equal(inProject("git switch main; git branch -D x", "/my repo"), `git -C '/my repo' switch main; git -C '/my repo' branch -D x`);
  assert.equal(inProject("git -C /elsewhere log", "/work/repo-a"), "git -C /elsewhere log");
});

test("projectsWith: adds the project once, drops projects without a lease, never lists the installation", () => {
  const base = mkdtempSync(join(tmpdir(), "kataster-projects-"));
  const [a, b, tool] = ["a", "b", "tool"].map((name) => join(base, name));
  mkdirSync(join(b, ".claude", "state"), { recursive: true });
  writeFileSync(join(b, ".claude", "state", "adopt-marathon-lease.json"), "{}");
  assert.deepEqual(projectsWith([], a, tool), [a]);
  assert.equal(projectsWith([a], a, tool), null, "nothing changes");
  assert.deepEqual(projectsWith([join(base, "gone"), b], a, tool), [b, a]);
  assert.equal(projectsWith([], tool, tool), null);
});

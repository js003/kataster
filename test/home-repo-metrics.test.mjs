import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Story metrics with Kataster installed once in a home repository: the sessions run in the home, so their
// transcripts are filed under the home's path and their markers and wait events are kept in the home's state – each
// marker names its project. Entries, the session's pot and the report are the project's.

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "..", "bin", "kataster.mjs");
const fixtures = join(here, "fixtures", "metrics");
const yamlSource = resolve(here, "..", ".claude", "node_modules", "yaml");

const STORY = `---
id: ST-001
title: Place an order
type: chore
priority: should
depends_on: []
status: in-progress
---

## Story
Place an order.
`;

function write(dir, path, content) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content, "utf8");
}

function init(dir) {
  mkdirSync(dir, { recursive: true });
  const g = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
  assert.equal(g.status, 0, g.stderr);
  writeFileSync(join(dir, "package.json"), "{}", "utf8");
  const r = spawnSync(process.execPath, [cli, "init", dir, "--yes", "--no-install"], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
}

/** A project that holds only its data – the tooling lives in the home repository. */
function project(base, name) {
  const dir = join(base, name);
  init(dir);
  for (const sub of ["skills", "agents", "hooks", "lib", "node_modules"]) rmSync(join(dir, ".claude", sub), { recursive: true, force: true });
  write(dir, "docs/stories/ST-001-place-order.md", STORY);
  return dir;
}

/** Claude Code files a session under its working directory: `/a/b.c` → `-a-b-c`. */
const encoded = (path) => path.replace(/[/.]/g, "-");

function setup() {
  const base = mkdtempSync(join(tmpdir(), "kataster-home-metrics-"));
  const home = join(base, "home");
  init(home);
  mkdirSync(join(home, ".claude", "node_modules"), { recursive: true });
  cpSync(yamlSource, join(home, ".claude", "node_modules", "yaml"), { recursive: true });
  const repoA = project(base, "repo-a");
  const repoB = project(base, "repo-b");
  // The session ran in the home repository: its transcript is under the home's path, not repo-a's.
  const config = join(base, "claude-config");
  cpSync(join(fixtures, "claude"), join(config, "projects", encoded(home)), { recursive: true });
  return { base, home, repoA, repoB, config };
}

function env(config, extra = {}) {
  const out = { ...process.env, KATASTER_REPO: "", CLAUDE_CONFIG_DIR: config, KATASTER_OPENCODE_DB: join(config, "no-opencode.db"), ...extra };
  delete out.KATASTER_METRICS_STATE;
  return out;
}

function metrics(ctx, args, extra = {}) {
  const r = spawnSync(process.execPath, [join(ctx.home, ".claude", "skills", "metrics", "scripts", "story-metrics.ts"), ...args], {
    cwd: ctx.home,
    encoding: "utf8",
    env: env(ctx.config, extra),
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
}

function hook(ctx, payload) {
  const r = spawnSync(process.execPath, [join(ctx.home, ".claude", "hooks", "metrics.ts")], {
    cwd: ctx.home,
    input: JSON.stringify({ cwd: ctx.home, ...payload }),
    encoding: "utf8",
    env: env(ctx.config),
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** A marker as the hook completes it – no transcript path, so the adapter has to find the session by its id. */
const mark = (ctx, repo, at, phase, edge) =>
  metrics(ctx, ["--repo", repo, "mark", "ST-001", phase, edge, "--harness", "claude-code", "--session", "sess-1"], { KATASTER_METRICS_NOW: at });

const entriesOf = (dir, file) => JSON.parse(readFileSync(join(dir, "docs", "stories", "metrics", file), "utf8")).entries;
const markersOf = (dir) =>
  readFileSync(join(dir, ".claude", "state", "metrics", "markers.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const tokens = (input, output, reasoning, cacheRead, cacheWrite, cacheWrite1h) => ({ input, output, reasoning, cacheRead, cacheWrite, cacheWrite1h });

test("home repository: a session's usage is found under the home's path and written to the project its markers name", () => {
  const ctx = setup();
  assert.equal(mark(ctx, ctx.repoA, "2026-11-20T10:00:06.000Z", "implementierung", "start").code, 0);
  const end = mark(ctx, ctx.repoA, "2026-11-20T10:03:01.000Z", "implementierung", "end");
  assert.equal(end.code, 0, end.out);
  assert.match(end.out, /2 entries appended/);

  // The markers are the home's state and name the project; repo-a holds none.
  const markers = markersOf(ctx.home);
  assert.equal(markers.length, 2);
  assert.ok(markers.every((m) => m.project === realpathSync(ctx.repoA) && m.root === ctx.repoA && m.transcript === undefined));
  assert.equal(existsSync(join(ctx.repoA, ".claude", "state", "metrics")), false);

  const [main, sub] = entriesOf(ctx.repoA, "ST-001.json");
  assert.deepEqual(main.tokens, tokens(7, 230, 0, 8100, 0, 0));
  assert.equal(main.userWaitMs, 120_000);
  assert.equal(sub.agentType, "code-reviewer");
  assert.deepEqual(sub.tokens, tokens(5, 80, 0, 700, 100, 0));

  // The session ends in the home: its hook finalises it, and the pot is repo-a's – the only project it worked on.
  const ended = hook(ctx, { hook_event_name: "SessionEnd", session_id: "sess-1" });
  assert.equal(ended.code, 0, ended.stderr);
  const pot = entriesOf(ctx.repoA, "unassigned.json");
  assert.equal(pot.length, 1);
  assert.deepEqual(pot[0].tokens, tokens(12, 112, 40, 7500, 500, 500));
  assert.equal(existsSync(join(ctx.home, "docs", "stories", "metrics")), false, "nothing is written to the home's own metrics");

  // The report of repo-a holds the session's usage.
  const report = metrics(ctx, ["report", "--repo", ctx.repoA, "--json"]);
  assert.equal(report.code, 0, report.out);
  const data = JSON.parse(report.stdout);
  const story = data.stories.find((s) => s.id === "ST-001");
  assert.equal(story.own.entries, 2);
  assert.equal(story.own.tokens.output, 310);
  assert.deepEqual(data.pots.map((p) => p.run), ["sess-1"]);
  assert.equal(data.orphan.tokens.output, 112);
});

test("home repository: the hook completes a mark call that names the project with --repo", () => {
  const ctx = setup();
  const command = "node .claude/skills/metrics/scripts/story-metrics.ts --repo ../repo-a mark ST-001 implementierung start";
  const r = hook(ctx, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, session_id: "sess-1" });
  assert.equal(r.code, 0, r.stderr);
  const next = JSON.parse(r.stdout).hookSpecificOutput.updatedInput.command;
  assert.equal(next, "node .claude/skills/metrics/scripts/story-metrics.ts --repo ../repo-a mark --harness claude-code --session 'sess-1' ST-001 implementierung start");
  const inline = command.replace("--repo ../repo-a", "--repo=../repo-a");
  const r2 = hook(ctx, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: inline }, session_id: "sess-1" });
  assert.match(JSON.parse(r2.stdout).hookSpecificOutput.updatedInput.command, /--repo=\.\.\/repo-a mark --harness claude-code --session 'sess-1' ST-001/);
});

test("home repository: the same story and phase in two projects are two passes; a session on both keeps its pot in the home", () => {
  const ctx = setup();
  mark(ctx, ctx.repoB, "2026-11-20T10:00:06.000Z", "implementierung", "start");
  mark(ctx, ctx.repoA, "2026-11-20T10:00:06.500Z", "implementierung", "start");
  const end = mark(ctx, ctx.repoA, "2026-11-20T10:03:01.000Z", "implementierung", "end");
  assert.match(end.out, /2 entries appended/, end.out);
  // repo-a's end closes repo-a's pass – the later start – not repo-b's.
  const [main] = entriesOf(ctx.repoA, "ST-001.json");
  assert.deepEqual(main.tokens, tokens(7, 230, 0, 8100, 0, 0));
  assert.equal(existsSync(join(ctx.repoB, "docs", "stories", "metrics", "ST-001.json")), false);

  assert.equal(hook(ctx, { hook_event_name: "SessionEnd", session_id: "sess-1" }).code, 0);
  // repo-b's pass was left open: closed at the session's end, with what came after repo-a's pass.
  const open = entriesOf(ctx.repoB, "ST-001.json");
  assert.ok(open.length > 0 && open.every((e) => e.unclosed === true));
  // Two projects: the session's pot is the installation's, never one project's.
  assert.equal(existsSync(join(ctx.repoA, "docs", "stories", "metrics", "unassigned.json")), false);
  assert.equal(existsSync(join(ctx.repoB, "docs", "stories", "metrics", "unassigned.json")), false);
  assert.ok(entriesOf(ctx.home, "unassigned.json").every((e) => e.run === "sess-1"));
});

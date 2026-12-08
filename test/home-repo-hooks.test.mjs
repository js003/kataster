import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Kataster installed once in a home repository: the checks and the context hooks of a file in another repository
// run in that repository's project. A repository without Kataster gets nothing.

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "..", "bin", "kataster.mjs");
const yamlSource = resolve(here, "..", ".claude", "node_modules", "yaml");

function write(dir, path, content, mode) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content, "utf8");
  if (mode) chmodSync(join(dir, path), mode);
}

function git(dir, ...args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
}

function init(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  writeFileSync(join(dir, "package.json"), "{}", "utf8");
  const r = spawnSync(process.execPath, [cli, "init", dir, "--yes", "--no-install"], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
}

/** A check that records where and for which file it ran, then fails. */
const RECORDER = `node -e "require('fs').writeFileSync('check-ran.txt', [process.cwd(), process.env.KATASTER_REPO || '', process.env.CHANGED_FILE].join('|')); process.exit(1)"`;
const CHECKS = ["version: 1", "checks:", "  - name: recorder", `    command: ${RECORDER}`, "    phase: edit", "    paths:", '      - "src/**"', ""].join("\n");
/** An ESLint stand-in that records its working directory and reports an error. */
const ESLINT = '#!/bin/sh\npwd > eslint-ran.txt\necho "1:1 error  fake-rule"\nexit 1\n';

/** A home repository with the tooling, `repo-a` with only its data, and `plain` without Kataster. */
function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "kataster-home-hooks-")));
  const home = join(base, "home");
  const repoA = join(base, "repo-a");
  const plain = join(base, "plain");
  init(home);
  mkdirSync(join(home, ".claude", "node_modules"), { recursive: true });
  cpSync(yamlSource, join(home, ".claude", "node_modules", "yaml"), { recursive: true });
  init(repoA);
  for (const dir of ["skills", "agents", "hooks", "lib", "node_modules"]) rmSync(join(repoA, ".claude", dir), { recursive: true, force: true });
  for (const dir of [repoA, plain]) {
    write(dir, "src/orders/place.ts", "export const place = 1;\n");
    write(dir, "docs/engineering/checks.yaml", CHECKS);
    write(dir, "node_modules/.bin/eslint", ESLINT, 0o755);
  }
  git(plain, "init", "-q");
  write(repoA, "src/orders/AGENTS.md", "# Orders\n\nOrders are never deleted, only cancelled.\n");
  write(repoA, ".claude/rules/orders.md", '---\npaths:\n  - "src/orders/**"\n---\n\n# Orders module\n\nEvery command goes through the aggregate.\n');
  return { base, home, repoA, plain };
}

function hook(home, name, payload) {
  const r = spawnSync(process.execPath, [join(home, ".claude", "hooks", name)], {
    cwd: home,
    input: JSON.stringify({ cwd: home, session_id: "session-1", ...payload }),
    encoding: "utf8",
    env: { ...process.env, KATASTER_REPO: "" },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
}

const edit = (file_path) => ({ hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path } });
const readCall = (file_path) => ({ hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path } });
const context = (r) => (r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : "");

test("project-check runs the checks of the file's own project, in its root, and none in a repository without Kataster", () => {
  const { home, repoA, plain } = setup();
  const red = hook(home, "project-check.ts", edit(join(repoA, "src", "orders", "place.ts")));
  assert.equal(red.code, 2, red.out);
  assert.match(red.out, /recorder/);
  assert.equal(readFileSync(join(repoA, "check-ran.txt"), "utf8"), `${repoA}|${repoA}|src/orders/place.ts`);
  assert.ok(!existsSync(join(home, "check-ran.txt")));

  const silent = hook(home, "project-check.ts", edit(join(plain, "src", "orders", "place.ts")));
  assert.equal(silent.code, 0, silent.out);
  assert.equal(silent.out, "");
  assert.ok(!existsSync(join(plain, "check-ran.txt")));
});

test("code-check lints with the file's project tooling in its root, and leaves a repository without Kataster alone", () => {
  const { home, repoA, plain } = setup();
  const red = hook(home, "code-check.ts", edit(join(repoA, "src", "orders", "place.ts")));
  assert.equal(red.code, 2, red.out);
  assert.match(red.out, /ESLint errors in src\/orders\/place\.ts/);
  assert.equal(readFileSync(join(repoA, "eslint-ran.txt"), "utf8").trim(), repoA);

  const silent = hook(home, "code-check.ts", edit(join(plain, "src", "orders", "place.ts")));
  assert.equal(silent.code, 0, silent.out);
  assert.ok(!existsSync(join(plain, "eslint-ran.txt")));
});

test("project-context attaches the AGENTS.md files and matching rules of a foreign project once per session", () => {
  const { home, repoA, plain } = setup();
  const file = join(repoA, "src", "orders", "place.ts");

  const first = hook(home, "project-context.ts", readCall(file));
  assert.equal(first.code, 0, first.out);
  const text = context(first);
  assert.match(text, /src\/orders\/place\.ts/);
  assert.match(text, /── AGENTS\.md ──/);
  assert.match(text, /── src\/orders\/AGENTS\.md ──\n# Orders\n\nOrders are never deleted/);
  assert.match(text, /── \.claude\/rules\/orders\.md ──\nApplies to `src\/orders\/\*\*`\.\n\n# Orders module/);
  assert.ok(text.indexOf("── AGENTS.md") < text.indexOf("── src/orders/AGENTS.md"), "root first");

  // Attached already: nothing again – until the content changes or the context was compacted.
  assert.equal(hook(home, "project-context.ts", edit(file)).stdout, "");
  write(repoA, "src/orders/AGENTS.md", "# Orders\n\nOrders are archived after a year.\n");
  const changed = context(hook(home, "project-context.ts", readCall(file)));
  assert.match(changed, /archived after a year/);
  assert.doesNotMatch(changed, /Orders module/);
  assert.equal(hook(home, "project-context.ts", { hook_event_name: "SessionStart", source: "compact" }).code, 0);
  assert.match(context(hook(home, "project-context.ts", readCall(file))), /Orders module/);
  // Another session starts from nothing.
  assert.match(context(hook(home, "project-context.ts", { ...readCall(file), session_id: "session-2" })), /Orders module/);

  // A file outside the rule's paths gets the root AGENTS.md only.
  write(repoA, "lib/util.ts", "export {};\n");
  const other = context(hook(home, "project-context.ts", { ...readCall(join(repoA, "lib", "util.ts")), session_id: "session-3" }));
  assert.match(other, /── AGENTS\.md ──/);
  assert.doesNotMatch(other, /Orders/);

  // The session's own repository is loaded by Claude Code itself; a repository without Kataster has nothing.
  write(home, "src/orders/AGENTS.md", "# Home orders\n");
  assert.equal(hook(home, "project-context.ts", readCall(join(home, "src", "orders", "AGENTS.md"))).stdout, "");
  write(plain, "AGENTS.md", "# Plain\n");
  assert.equal(hook(home, "project-context.ts", readCall(join(plain, "src", "orders", "place.ts"))).stdout, "");
});

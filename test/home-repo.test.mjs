import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Kataster installed once in a home repository, the project in another one: `--repo`, `KATASTER_REPO` and the
// hooks that find a file's project. Without either, everything works on the installation as before.

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "..", "bin", "kataster.mjs");
const yamlSource = resolve(here, "..", ".claude", "node_modules", "yaml");

const EVENTS = `version: 1
domain: demo
actors:
  - id: ACT-Customer
    name: Customer
bounded_contexts:
  - id: BC-Order
    name: Order
    purpose: Taking orders.
aggregates:
  - id: AGG-Order
    name: Order
    context: BC-Order
events:
  - id: EVT-OrderPlaced
    name: Order placed
    aggregate: AGG-Order
commands:
  - id: CMD-PlaceOrder
    name: Place order
    actor: ACT-Customer
    aggregate: AGG-Order
    produces: [EVT-OrderPlaced]
`;

const story = (aggregate = "AGG-Order") => `---
id: ST-001
title: Place an order
type: domain
context: BC-Order
aggregate: ${aggregate}
command: CMD-PlaceOrder
priority: should
events: [EVT-OrderPlaced]
depends_on: []
status: review
---

## Story
As a customer, I want to place an order, so that I get the goods.

## Context
A valid cart.

## Acceptance Criteria

Scenario: The order is placed
  Given a cart
  When the order is placed
  Then it is recorded

Scenario: An empty cart is refused
  Given an empty cart
  When the order is placed
  Then it is refused
`;

function write(dir, path, content) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content, "utf8");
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

/** A home repository with the tooling, and `repo-a` with only its data (as the tooling has moved out). */
function setup({ defaultBranch } = {}) {
  const base = mkdtempSync(join(tmpdir(), "kataster-home-"));
  const home = join(base, "home");
  const repoA = join(base, "repo-a");
  init(home);
  mkdirSync(join(home, ".claude", "node_modules"), { recursive: true });
  cpSync(yamlSource, join(home, ".claude", "node_modules", "yaml"), { recursive: true });
  init(repoA);
  for (const dir of ["skills", "agents", "hooks", "lib", "node_modules"]) rmSync(join(repoA, ".claude", dir), { recursive: true, force: true });
  write(repoA, "docs/domain/events.yaml", EVENTS);
  write(repoA, "docs/stories/ST-001-place-order.md", story());
  if (defaultBranch) {
    const file = join(repoA, ".claude", "project.json");
    const profile = JSON.parse(readFileSync(file, "utf8"));
    profile.repo = { ...profile.repo, defaultBranch };
    writeFileSync(file, JSON.stringify(profile, null, 2), "utf8");
  }
  git(repoA, "add", "-A");
  git(repoA, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "init");
  return { base, home, repoA };
}

function script(home, path, args, env = {}) {
  const r = spawnSync(process.execPath, [join(home, ".claude", "skills", path), ...args], {
    cwd: home,
    encoding: "utf8",
    env: { ...process.env, KATASTER_REPO: "", ...env },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

function hook(home, name, payload) {
  const r = spawnSync(process.execPath, [join(home, ".claude", "hooks", name)], {
    cwd: home,
    input: JSON.stringify({ cwd: home, ...payload }),
    encoding: "utf8",
    env: { ...process.env, KATASTER_REPO: "" },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

test("--repo and KATASTER_REPO point a script of the home installation at another project", () => {
  const { home, repoA } = setup();
  const viaArg = script(home, "domain-model/scripts/q.ts", ["--repo", "../repo-a", "BC-Order"]);
  assert.equal(viaArg.code, 0, viaArg.out);
  assert.match(viaArg.out, /BC-Order – Order/);
  const viaEnv = script(home, "domain-model/scripts/q.ts", ["BC-Order"], { KATASTER_REPO: repoA });
  assert.equal(viaEnv.out, viaArg.out);
  // Without either, the home installation answers about itself, as before.
  assert.equal(script(home, "domain-model/scripts/q.ts", ["BC-Order"]).code, 2);
  const lint = script(home, "user-stories/scripts/lint-story.ts", ["--repo=../repo-a", "ST-001"]);
  assert.equal(lint.code, 0, lint.out);
});

test("a --repo without a Kataster project stops the script before it runs", () => {
  const { base, home } = setup();
  mkdirSync(join(base, "plain"));
  for (const target of ["../nope", "../plain"]) {
    const r = script(home, "domain-model/scripts/q.ts", ["--repo", target, "BC-Order"]);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /--repo: /);
  }
  assert.equal(script(home, "domain-model/scripts/q.ts", ["--repo"]).code, 2);
});

test("kataster --repo: q and lint-story run the installation found from here on the given project", () => {
  const { home } = setup();
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: home, encoding: "utf8", env: { ...process.env, KATASTER_REPO: "" } });
  const q = run("--repo", "../repo-a", "q", "BC-Order");
  assert.equal(q.status, 0, q.stderr);
  assert.match(q.stdout, /BC-Order – Order/);
  assert.equal(run("lint-story", "--repo", "../repo-a", "ST-001").status, 0);
  const upgrade = run("upgrade", "--repo", "../repo-a");
  assert.equal(upgrade.status, 1);
  assert.match(upgrade.stderr, /--repo works with q, lint-story, doctor and init --data/);
  assert.match(run("--repo", "../repo-a", "export-run").stderr, /export-run has a --repo of its own/);
  assert.match(run("q", "--repo", "../missing", "BC-Order").stderr, /holds no Kataster project/);
});

test("the hooks of the home installation validate a file in its own project and leave other repositories alone", () => {
  const { base, home, repoA } = setup();
  const storyFile = join(repoA, "docs", "stories", "ST-001-place-order.md");
  const edit = (file_path) => ({ tool_name: "Write", tool_input: { file_path } });

  assert.equal(hook(home, "validate-docs.ts", edit(storyFile)).code, 0);
  writeFileSync(storyFile, story("AGG-Nowhere"), "utf8");
  const broken = hook(home, "validate-docs.ts", edit(storyFile));
  assert.equal(broken.code, 2, broken.out);
  assert.match(broken.out, /AGG-Nowhere/);

  const generated = hook(home, "protect-files.ts", edit(join(repoA, "docs", "stories", "BACKLOG.md")));
  assert.equal(generated.code, 2, generated.out);

  // A repository without Kataster: the same paths mean nothing there.
  const plain = join(base, "plain");
  mkdirSync(join(plain, "docs", "stories"), { recursive: true });
  git(plain, "init", "-q");
  write(plain, "docs/stories/ST-001-x.md", "not a story");
  for (const name of ["validate-docs.ts", "protect-files.ts"]) {
    assert.equal(hook(home, name, edit(join(plain, "docs", "stories", "ST-001-x.md"))).code, 0, name);
    assert.equal(hook(home, name, edit(join(plain, "docs", "stories", "BACKLOG.md"))).code, 0, name);
  }
});

test("bash-guard follows cd and git -C into the repository a push goes to", () => {
  const { home } = setup({ defaultBranch: "develop" });
  const guard = (command) => hook(home, "bash-guard.ts", { tool_name: "Bash", tool_input: { command } }).code;
  for (const command of [
    "git -C ../repo-a push --force",
    "cd ../repo-a && git push --force",
    "git -C ../repo-a -c core.x=1 push -f origin feature",
    "git -C ../repo-a push --force-with-lease origin develop",
    "cd ../repo-a && git push --force-with-lease origin develop",
  ]) assert.equal(guard(command), 2, `not blocked: ${command}`);
  for (const command of [
    "git -C ../repo-a push origin feature",
    "git -C ../repo-a push --force-with-lease origin feature",
    "git -C ../repo-a log --oneline",
    'git -C ../repo-a commit -m "git push --force"',
  ]) assert.equal(guard(command), 0, `blocked: ${command}`);
  // In the home repository the default branch of repo-a is not protected – its own (main) is.
  assert.equal(guard("git push --force-with-lease origin develop"), 0);
  assert.equal(guard("git push --force-with-lease origin main"), 2);
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dataAgentsBlock, homeAgentsBlock } from "../src/install.mjs";

// The installer split for a home repository: `init --home` installs the tooling only, `init --data` a project's data
// only; `upgrade` keeps to the mode, `doctor --repo` checks a project against the home installation.

const here = dirname(fileURLToPath(import.meta.url));
const cli = resolve(here, "..", "bin", "kataster.mjs");
const yamlSource = resolve(here, "..", ".claude", "node_modules", "yaml");

function run(args, cwd) {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", env: { ...process.env, KATASTER_REPO: "" } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const read = (dir, path) => readFileSync(join(dir, path), "utf8");
const json = (dir, path) => JSON.parse(read(dir, path));

/** A home installation and a project repository next to it, the project not yet set up. */
function setup() {
  const base = mkdtempSync(join(tmpdir(), "kataster-split-"));
  const home = join(base, "home");
  const project = join(base, "shop");
  mkdirSync(home);
  mkdirSync(project);
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "shop", dependencies: { pg: "8.0.0" } }), "utf8");
  const r = run(["init", "--home", "--yes", "--no-install"], home);
  assert.equal(r.code, 0, r.out);
  return { base, home, project };
}

test("init --home installs the tooling and no project", () => {
  const { home } = setup();
  for (const file of [
    ".claude/skills/user-stories/scripts/lint-story.ts",
    ".claude/lib/root.ts",
    ".claude/hooks/protect-files.ts",
    ".claude/agents/story-worker.md",
    ".claude/settings.json",
    ".claude/package.json",
    ".opencode/opencode.jsonc",
    "AGENTS.md",
    "CLAUDE.md",
  ]) assert.ok(existsSync(join(home, file)), `${file} missing`);
  for (const file of [".claude/project.json", "CONTEXT.md", "docs"]) assert.ok(!existsSync(join(home, file)), `${file} should not exist`);
  const manifest = json(home, ".claude/install.json");
  assert.equal(manifest.mode, "home");
  assert.ok(manifest.files[".claude/lib/root.ts"]);
  assert.ok(read(home, "AGENTS.md").includes(homeAgentsBlock()));
  assert.match(read(home, ".gitignore"), /\.claude\/node_modules\//);

  // A project option has no place in a home installation.
  const base = mkdtempSync(join(tmpdir(), "kataster-split-"));
  const named = run(["init", "--home", base, "--yes", "--name", "x"], base);
  assert.equal(named.code, 1);
  assert.match(named.out, /--name belong\(s\) to `kataster init --data`/);
  assert.match(run(["init", "--home", "--data", base], base).out, /exclude each other/);
});

test("init --data writes only the project's data and points its AGENTS.md block at the home installation", () => {
  const { home, project } = setup();
  const r = run(["init", "--data", "--repo", "../shop", "--yes"], home);
  assert.equal(r.code, 0, r.out);
  const profile = json(project, ".claude/project.json");
  assert.equal(profile.name, "shop");
  // The stack is detected as in a plain init.
  assert.deepEqual(profile.stack.databases, ["PostgreSQL"]);
  for (const file of ["CONTEXT.md", "CLAUDE.md", "docs/workflow.md", "docs/domain/events.yaml", "docs/engineering/conventions.md"]) {
    assert.ok(existsSync(join(project, file)), `${file} missing`);
  }
  for (const file of [".claude/skills", ".claude/hooks", ".claude/lib", ".claude/agents", ".claude/settings.json", ".claude/package.json", ".opencode", ".claude/node_modules"]) {
    assert.ok(!existsSync(join(project, file)), `${file} should not exist`);
  }
  const manifest = json(project, ".claude/install.json");
  assert.equal(manifest.mode, "data");
  assert.equal(manifest.home, "../home");
  assert.deepEqual(Object.keys(manifest.files).filter((key) => key.startsWith(".claude/") || key.startsWith(".opencode/")), []);
  const agents = read(project, "AGENTS.md");
  assert.ok(agents.includes(dataAgentsBlock(profile, "../home")));
  assert.match(agents, /`\.\.\/home` from here/);
  assert.doesNotMatch(read(project, ".gitignore"), /node_modules/);
  assert.match(r.out, /kataster doctor --repo /);

  // Without a home installation in reach, the block names none.
  const alone = mkdtempSync(join(tmpdir(), "kataster-split-"));
  assert.equal(run(["init", "--data", "--yes"], alone).code, 0);
  assert.equal(json(alone, ".claude/install.json").home, undefined);
  assert.match(read(alone, "AGENTS.md"), /installed in a home repository\. Work on/);

  // --repo and a different directory at once is refused.
  assert.match(run(["init", "--data", "--repo", "../shop", alone], home).out, /either as --repo or as the directory/);
  // --repo is for init --data only.
  assert.match(run(["init", "--repo", "../shop"], home).out, /--repo works with q, lint-story, doctor and init --data/);
});

test("a repository keeps its mode: init with the other flag is refused, init without one upgrades", () => {
  const { home, project } = setup();
  assert.equal(run(["init", "--data", "--repo", "../shop", "--yes"], home).code, 0);
  const wrongHome = run(["init", "--home", project, "--yes"], home);
  assert.equal(wrongHome.code, 1);
  assert.match(wrongHome.out, /already has a Kataster data repository/);
  const wrongData = run(["init", "--data", "--yes"], home);
  assert.equal(wrongData.code, 1);
  assert.match(wrongData.out, /already has a Kataster home installation/);
  const again = run(["init", "--yes", "--no-install"], home);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /home installation \(tooling only\) – running upgrade/);
  assert.ok(!existsSync(join(home, ".claude", "project.json")));
  // A plain installation is not turned into either.
  const plain = mkdtempSync(join(tmpdir(), "kataster-split-"));
  assert.equal(run(["init", "--yes", "--no-install"], plain).code, 0);
  assert.match(run(["init", "--home", "--yes"], plain).out, /already has a Kataster installation; init --home/);
});

test("upgrade keeps to the mode: tooling in the home installation, data only in a data repository", () => {
  const { home, project } = setup();
  assert.equal(run(["init", "--data", "--repo", "../shop", "--yes"], home).code, 0);

  // A tracked tooling file the shipped version differs from is updated; the home gets no project.
  const key = ".claude/skills/user-stories/scripts/lint-story.ts";
  const shipped = read(home, key);
  const manifestPath = join(home, ".claude", "install.json");
  const manifest = json(home, ".claude/install.json");
  manifest.files[key] = "0".repeat(64);
  writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");
  writeFileSync(join(home, key), "// old\n", "utf8");
  const up = run(["upgrade", "--no-install", "--force"], home);
  assert.equal(up.code, 0, up.out);
  assert.match(up.out, /Upgrading the home installation/);
  assert.equal(read(home, key), shipped);
  assert.equal(json(home, ".claude/install.json").mode, "home");
  for (const file of [".claude/project.json", "CONTEXT.md", "docs"]) assert.ok(!existsSync(join(home, file)), `${file} after upgrade`);

  // The data repository: no tooling, a message where it comes from, the block brought back to the template.
  const profile = json(project, ".claude/project.json");
  writeFileSync(join(project, "AGENTS.md"), read(project, "AGENTS.md").replace("## shop – project data", "## shop – old heading"), "utf8");
  const data = run(["upgrade", "--force"], project);
  assert.equal(data.code, 0, data.out);
  assert.match(data.out, /holds only Kataster project data – its tooling is managed by the home repository \.\.\/home/);
  assert.ok(read(project, "AGENTS.md").includes(dataAgentsBlock(profile, "../home")));
  for (const file of [".claude/skills", ".claude/settings.json", ".opencode", ".claude/node_modules"]) {
    assert.ok(!existsSync(join(project, file)), `${file} after upgrade`);
  }
  const after = json(project, ".claude/install.json");
  assert.equal(after.mode, "data");
  assert.equal(after.home, "../home");
  assert.equal(json(project, ".claude/project.json").workflow.version, after.version);
});

test("doctor --repo checks a project's data against the home installation", () => {
  const { base, home, project } = setup();
  assert.equal(run(["init", "--data", "--repo", "../shop", "--yes"], home).code, 0);
  mkdirSync(join(home, ".claude", "node_modules"), { recursive: true });
  cpSync(yamlSource, join(home, ".claude", "node_modules", "yaml"), { recursive: true });

  const checked = run(["doctor", "--repo", "../shop"], home);
  assert.equal(checked.code, 0, checked.out);
  assert.match(checked.out, /Doctor – installation .*home, project .*shop/);
  assert.match(checked.out, /✓ Workflow installed/);
  assert.match(checked.out, /✓ Project profile {2}\(shop\)/);
  assert.match(checked.out, /✓ events\.yaml valid/);

  // A broken profile and an invalid events.yaml in the project are the project's failures.
  const profile = json(project, ".claude/project.json");
  profile.repo.storyBranch = "../x";
  writeFileSync(join(project, ".claude", "project.json"), JSON.stringify(profile), "utf8");
  writeFileSync(join(project, "docs", "domain", "events.yaml"), "version: 1\ncommands:\n  - id: CMD-X\n    aggregate: AGG-Nowhere\n", "utf8");
  const broken = run(["doctor", "--repo", "../shop"], home);
  assert.equal(broken.code, 1, broken.out);
  assert.match(broken.out, /✗ Story branch pattern/);
  assert.match(broken.out, /✗ events\.yaml valid/);

  // The home installation alone: the tooling, and where the projects are checked.
  const alone = run(["doctor"], home);
  assert.equal(alone.code, 0, alone.out);
  assert.match(alone.out, /✓ Project data {2}\(home installation – check a project with `kataster doctor --repo <dir>`\)/);
  assert.doesNotMatch(alone.out, /CONTEXT\.md/);

  // In the data repository, the home installation it names is the tooling checked.
  const inData = run(["doctor"], project);
  assert.match(inData.out, /✓ Workflow installed {2}\(.*home\)/);
  assert.match(inData.out, /✗ Story branch pattern/);

  // A project's agent settings do not reach the shared agent files.
  profile.repo.storyBranch = "{story}";
  profile.agents = { researcher: { effort: "low" } };
  writeFileSync(join(project, ".claude", "project.json"), JSON.stringify(profile), "utf8");
  assert.match(run(["doctor", "--repo", "../shop"], home).out, /! Agent model and effort of the project/);

  assert.match(run(["doctor", "--repo", join(base, "nope")], home).out, /holds no Kataster project/);
});

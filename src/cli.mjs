import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { agentSettingProblems, AGENT_KEYS, frontmatterValue, validSettings } from "./agent-settings.mjs";
import { ALLOW, ARTIFACT_DIRS, Installer, MODES, OPENCODE_ALLOW, shippedAgents, staleOpencodeAgents, toolingInstall, toolingManager, VERSION } from "./install.mjs";
import { buildProfile, detectProject } from "./detect.mjs";
import { readJson, relPosix, validGlossaryPath, write } from "./util.mjs";
import { formatToolIgnoreHint, toolIgnoreGaps } from "./tool-ignores.mjs";
import { claudeShadowed, consequence, earlierConfigs, overridden, readConfig, rulesOf, shadowed, TARGET_CONFIG } from "./permissions.mjs";

const HELP = `Kataster ${VERSION} – agent workflow for domain-driven discovery and delivery

Usage:
  kataster init [dir]      Install the workflow into a repository (default: .)
  kataster init --home [dir]
                           Install only the tooling (skills, agents, hooks, scripts) – a home repository
                           that works on projects in other repositories
  kataster init --data [dir] | --repo <dir>
                           Create only a project's data (profile, CONTEXT.md, docs/, AGENTS.md block) –
                           its tooling is a home installation (the one found from here, or --home-dir)
  kataster upgrade [dir]   Update the workflow, keep project content and local changes (a home
                           installation: the tooling; a data repository: its AGENTS.md block and skeleton)
  kataster lint-story [ST-NNN|file]
                           Deterministic spec linter for stories (no LLM); empty = all stories
  kataster q <ID|command> [--json]
                           Ask the discovery files a question instead of reading them (read-only);
                           \`kataster q --help\` lists the commands
  kataster export-run --session <id|file> --out <file>
                           Write one agent session (Claude Code or OpenCode) as a redacted JSON file;
                           \`kataster export-run --help\` lists its options
  kataster doctor [dir] [--repo <dir>]
                           Check the installation; with --repo, the project data in <dir> against it
  kataster --version
  kataster --help

Options:
  --repo <dir>          q, lint-story, doctor: work on the Kataster project in <dir>, with the installation found
                        from here (Kataster installed once in a home repository); init --data: the project
  --home-dir <dir>      init --data, upgrade of a data repository: the home installation (default: found from here)
  --brownfield          Existing codebase: start with /adopt (default when code is found)
  --greenfield          New project: start with /bootstrap
  --name <name>         Project name (default: directory name)
  --ui-language <lang>  Language of the user interface (default: en)
  --artifacts <lang>    Language of docs, stories and code comments (default: en)
  --backlog <provider>  Where stories live: local (default), github, jira
  --jira-project <key>  Jira project key (with --backlog jira)
  --github-repo <repo>  GitHub repository owner/name (with --backlog github; default: this repo)
  --local-reviews       init: keep docs/reviews/ local (git ignores it)
  --local-metrics       init: keep docs/stories/metrics/ local (git ignores it)
  --force               Overwrite locally modified workflow files (backup is kept)
  --restore             upgrade: re-create files the project deleted (default: they stay deleted)
  --no-install          Do not run "${toolingInstall("npm", { lockfile: true }).display}"
                        (in a pnpm or bun project: that manager's install)
  --yes, -y             Non-interactive: accept the detected defaults
  --dry-run             Show what would happen, write nothing
`;

function parse(argv) {
  const options = { _: [] };
  const takesValue = new Set(["name", "ui-language", "artifacts", "backlog", "jira-project", "github-repo", "home-dir"]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("-")) {
      options._.push(arg);
      continue;
    }
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--version" || arg === "-v") options.version = true;
    else if (arg === "--brownfield") options.brownfield = true;
    else if (arg === "--greenfield") options.greenfield = true;
    else if (arg === "--force") options.force = true;
    else if (arg === "--restore") options.restore = true;
    else if (arg === "--no-install") options.noInstall = true;
    else if (arg === "--yes" || arg === "-y") options.yes = true;
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--home") options.home = true;
    else if (arg === "--data") options.data = true;
    else if (arg === "--with" || arg.startsWith("--with=")) {
      throw new Error("--with was removed in 0.3.0 – install an extra such as shadcn/ui directly in your project.");
    }
    else if (arg.startsWith("--") && arg.includes("=")) {
      const [key, ...rest] = arg.slice(2).split("=");
      options[camel(key)] = rest.join("=");
    } else if (arg.startsWith("--") && takesValue.has(arg.slice(2))) {
      options[camel(arg.slice(2))] = argv[++i];
    } else if (arg.startsWith("--")) options[camel(arg.slice(2))] = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

async function ask(question, fallback, { yes } = {}) {
  if (yes) return fallback;
  if (!stdin.isTTY) return fallback;
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = (await rl.question(`${question}${fallback ? ` [${fallback}]` : ""}: `)).trim();
    return answer || fallback;
  } finally {
    rl.close();
  }
}

function banner() {
  console.log(`\n  Kataster ${VERSION}\n  Discovery and delivery workflow for agent harnesses\n`);
}

function nextSteps(root, profile) {
  const rel = root === resolve(".") ? "." : root;
  const command = profile.kind === "brownfield" ? "/adopt" : "/bootstrap";
  console.log(`
Next steps in ${rel}:
  1. Review .claude/project.json – name, stack, languages, commands.
  2. Open the repository in OpenCode (or Claude Code) and run ${command}.
     ${profile.kind === "brownfield"
       ? "It analyses code, docs, tests and git history, drafts the domain model, then grills you to correct it."
       : "It grills the vision, runs the event storming and builds the domain model with you."}
  3. Read CONTEXT.md and docs/domain/events.yaml as they fill up – they are the source of truth.
${profile.backlog?.provider && profile.backlog.provider !== "local"
    ? `  4. Backlog backend: ${profile.backlog.provider}. Fill in .claude/project.json and sync with /backlog.`
    : ""}

Useful commands afterwards:
  /grill-me /grill-with-docs   sharpen a plan and write the docs as you go
  /event-storming              explore a process or the whole domain
  /feature <idea>              add a feature through grilling, storming, stories
  /review-stories              linter gate + human approval before a story is ready
  /implement [ST-NNN]          test-first implementation of one story (--fast for chore/task)
  /backlog                     pull/push the backlog mirror (Jira or GitHub Issues)
  /retro                       retrospective on a session
`);
}

/** The tooling install of this project, as a line the user can paste. */
function toolingCommand(root, profile) {
  const lockfile = existsSync(join(root, ".claude", "package-lock.json"));
  return toolingInstall(toolingManager(profile), { lockfile }).display;
}

function installTooling(installer, profile) {
  if (installer.installToolingDependencies(profile).ok) return;
  console.log(`\nTooling dependencies could not be installed – run: ${toolingCommand(installer.root, profile)}`);
}

function printSummary(installer) {
  const { created, updated, conflicts, staleConflicts, keptDeleted } = installer.summary();
  console.log(`\nDone: ${created} created, ${updated} updated.`);
  if (keptDeleted.length) {
    console.log(`\n${keptDeleted.length} file(s) not re-created because the project deleted them:`);
    for (const k of keptDeleted) console.log(`  - ${k}`);
    console.log("  Run `kataster upgrade --restore` to bring them back.");
  }
  // The ones that need a merge come first.
  const groups = [
    [staleConflicts, " and the shipped file changed"],
    [conflicts.filter((c) => !staleConflicts.includes(c)), ""],
  ];
  for (const [files, why] of groups) {
    if (!files.length) continue;
    console.log(`\n${files.length} file(s) kept because they were modified locally${why}:`);
    for (const c of files) console.log(`  - ${c}`);
  }
  if (conflicts.length) console.log("  Run with --force to overwrite them (a backup is written to .kataster/backup/).");
  printNotes(installer);
}

function printNotes(installer) {
  const { notes, replaced } = installer.summary();
  if (replaced.length) {
    console.log("\nReplaced – please check:");
    for (const line of replaced) console.log(`  - ${line}`);
  }
  if (!notes.length) return;
  console.log("\nPermissions – please check:");
  for (const note of notes) console.log(`  - ${note}`);
  console.log("  `kataster doctor` says what does not work because of this.");
}

/** The options that describe a project – a home installation has none. */
const PROJECT_OPTIONS = ["brownfield", "greenfield", "name", "uiLanguage", "artifacts", "backlog", "jiraProject", "githubRepo", "localReviews", "localMetrics"];
const kebab = (s) => s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const MODE_NAMES = { project: "installation", home: "home installation (tooling only)", data: "data repository (project data only)" };

/** The mode of the installation in `root` (`project` when its manifest names none), or null without one. */
function installedMode(root) {
  const manifest = readJson(join(root, ".claude", "install.json"));
  if (!manifest) return null;
  return MODES.includes(manifest.mode) ? manifest.mode : "project";
}

/**
 * The home installation a data repository belongs to, relative to it: `--home-dir`, else the installation found from
 * the working directory. Null when there is none (the AGENTS.md block then names no path).
 */
function homeOf(root, options) {
  if (options.homeDir) {
    const dir = resolve(options.homeDir);
    if (!existsSync(join(dir, ROOT_LIB))) {
      throw new Error(`--home-dir: ${dir} holds no Kataster installation that works on other repositories (missing ${ROOT_LIB}).`);
    }
    return relPosix(root, dir) || ".";
  }
  const found = findInstallRoot(process.cwd(), ROOT_LIB);
  return found && found !== root ? relPosix(root, found) : null;
}

/** The profile a home installation installs with: its own project.json if it has one, else its package manager. */
function homeProfile(root) {
  return readJson(join(root, ".claude", "project.json")) ?? { stack: { packageManager: detectProject(root).packageManager } };
}

async function init(options, repo = null) {
  if (options.home && options.data) throw new Error("--home and --data exclude each other: the tooling goes into the home repository, the data into each project.");
  if (repo && options._[1] && resolve(options._[1]) !== repo) throw new Error("init --data: give the project either as --repo or as the directory, not both.");
  const root = resolve(repo ?? options._[1] ?? ".");
  const mode = options.home ? "home" : options.data ? "data" : "project";
  if (mode === "home") {
    const given = PROJECT_OPTIONS.filter((key) => options[key] !== undefined).map((key) => `--${kebab(key)}`);
    if (given.length) throw new Error(`init --home installs no project – ${given.join(", ")} belong(s) to \`kataster init --data\` in the project.`);
  }
  if (options.homeDir && mode !== "data") throw new Error("--home-dir works with init --data (and upgrade in a data repository).");

  banner();
  const existing = installedMode(root);
  if (existing) {
    if (mode !== "project" && existing !== mode) {
      throw new Error(`${root} already has a Kataster ${MODE_NAMES[existing]}; init --${mode} does not change that. Run \`kataster upgrade\` to update it as it is.`);
    }
    console.log(`${root} already has a Kataster ${MODE_NAMES[existing]} – running upgrade.\n`);
    return upgrade({ ...options, home: undefined, data: undefined, _: ["upgrade", root] });
  }
  if (mode === "home") return initHome(root, options);
  const detection = detectProject(root);
  const data = mode === "data";
  const kind = options.brownfield ? "brownfield" : options.greenfield ? "greenfield" : detection.kind;
  console.log(data ? `Creating the project data in ${root} (its tooling is a home installation)` : `Installing into ${root}`);
  console.log(`Detected: ${detection.kind}, ${detection.languages.join(", ") || "no code yet"}${
    detection.frameworks.length ? `, ${detection.frameworks.join(", ")}` : ""
  }${detection.databases.length ? `, ${detection.databases.join(", ")}` : ""}${
    detection.repoTooling?.monorepo ? `, ${detection.repoTooling.kind} monorepo` : ""
  }`);
  // The flag wins over the detection; say so, or the line above reads as if the flag were ignored.
  if (kind !== detection.kind) console.log(`Using: ${kind} (--${kind} overrides the detection)`);
  console.log("");

  const name = await ask("Project name", options.name || detection.packageName || basename(root), options);
  const uiLanguage = await ask("UI language (en, de, …)", options.uiLanguage || "en", options);
  const artifactLanguage = await ask("Language of docs and stories", options.artifacts || "en", options);
  const backlog = await ask("Backlog backend (local, github, jira)", options.backlog || "local", options);
  if (!["local", "github", "jira"].includes(backlog)) {
    throw new Error(`Unknown backlog backend '${backlog}' – use local, github or jira.`);
  }
  const jiraProject = backlog === "jira"
    ? await ask("Jira project key (e.g. PROJ)", options.jiraProject || "", options)
    : "";
  const githubRepo = backlog === "github"
    ? await ask("GitHub repository (owner/name, empty = this repo)", options.githubRepo || "", options)
    : "";

  const profile = buildProfile(root, {
    name, kind, uiLanguage, artifactLanguage, detection,
    backlog, jiraProject, githubRepo,
    localReviews: options.localReviews, localMetrics: options.localMetrics,
  });
  profile.workflow.version = VERSION;

  const home = data ? homeOf(root, options) : null;
  const installer = new Installer(root, { dryRun: options.dryRun, force: options.force, mode, home, log: (line) => console.log(`  ${line}`) });
  installer.migrateLegacy();
  // A project.json that is already there stays, so it says how this project installs.
  const effective = readJson(join(root, ".claude", "project.json")) ?? profile;
  if (!data) {
    // The OpenCode config first: the agent files carry the rules it ends up with.
    installer.mergeOpencodeConfig();
    installer.copyWorkflowDirs(effective);
    installer.mergeSettings();
  }
  installer.mergeAgentsFile(profile);
  installer.copyDocsSkeleton(profile);
  installer.putContext(profile);
  installer.putClaudeMd(profile);
  installer.putProfile(profile);
  installer.putConventions(profile);
  installer.updateGitignore(profile);
  installer.writeManifest();

  if (options.dryRun) {
    printNotes(installer);
    console.log("\nDry run – nothing was written.");
    return;
  }

  if (!options.noInstall && !data) installTooling(installer, effective);

  printSummary(installer);
  const ignoreHint = formatToolIgnoreHint(toolIgnoreGaps(root));
  if (ignoreHint) console.log(ignoreHint);
  if (data) dataNextSteps(root, profile, home);
  else nextSteps(root, profile);
}

/** `init --home`: the tooling of today's init, no project – no profile, no docs, no CONTEXT.md. */
async function initHome(root, options) {
  console.log(`Installing the tooling into ${root} (home installation – the projects keep only their data)\n`);
  const profile = homeProfile(root);
  const installer = new Installer(root, { dryRun: options.dryRun, force: options.force, mode: "home", log: (line) => console.log(`  ${line}`) });
  installHomeTooling(installer, profile);
  if (options.dryRun) {
    printNotes(installer);
    console.log("\nDry run – nothing was written.");
    return;
  }
  if (!options.noInstall) installTooling(installer, profile);
  printSummary(installer);
  const ignoreHint = formatToolIgnoreHint(toolIgnoreGaps(root));
  if (ignoreHint) console.log(ignoreHint);
  console.log(`
Next steps:
  1. Per project, from here: kataster init --data --repo <project dir>
     (profile, CONTEXT.md, docs/ and an AGENTS.md block that points back here – no tooling).
  2. Check it: kataster doctor --repo <project dir>
  3. Open this repository in OpenCode (or Claude Code) and name the project: every Kataster script takes
     --repo <project dir> (or KATASTER_REPO); kataster --repo <dir> q|lint-story does the same from the shell.
`);
}

/** The steps of a home installation, the same for init and upgrade. */
function installHomeTooling(installer, profile) {
  installer.migrateLegacy();
  installer.mergeOpencodeConfig();
  installer.copyWorkflowDirs(profile);
  installer.mergeSettings();
  installer.mergeAgentsFile(profile);
  installer.putClaudeMd({ name: basename(installer.root) });
  installer.updateGitignore(profile);
  installer.writeManifest();
}

function dataNextSteps(root, profile, home) {
  const command = profile.kind === "brownfield" ? "/adopt" : "/bootstrap";
  console.log(`
Next steps:
  1. Review ${join(root, ".claude", "project.json")} – name, stack, languages, commands.
  2. In the home repository${home ? ` (${home} from here)` : ""}: kataster doctor --repo ${root}
  3. Open the home repository in OpenCode (or Claude Code) and run ${command} for this project – every Kataster
     script takes --repo ${root} (or KATASTER_REPO).
`);
}

async function upgrade(options) {
  const root = resolve(options._[1] ?? ".");
  banner();
  const mode = installedMode(root);
  if (options.homeDir && mode !== "data") throw new Error("--home-dir works with init --data and upgrade in a data repository.");
  const installer = new Installer(root, {
    dryRun: options.dryRun,
    force: options.force,
    restore: options.restore,
    home: mode === "data" && options.homeDir ? homeOf(root, options) : undefined,
    log: (line) => console.log(`  ${line}`),
  });
  if (!installer.manifest) {
    console.log(`No installation found in ${root} – running init instead.\n`);
    return init({ ...options, _: ["init", root] });
  }
  if (installer.mode === "home") return upgradeHome(installer, options);
  const data = installer.mode === "data";
  const profile = readJson(join(root, ".claude", "project.json")) ?? {};
  if (data) {
    console.log(`${root} holds only Kataster project data – its tooling is managed by the home repository${
      installer.home ? ` ${installer.home} (from here)` : ""
    }: run \`kataster upgrade\` there. Here only the AGENTS.md block and the docs skeleton are brought up to date.\n`);
  }

  console.log(`Upgrading ${root} from ${installer.manifest.version ?? "?"} to ${VERSION}\n`);
  installer.migrateLegacy();
  if (!data) {
    installer.mergeOpencodeConfig();
    installer.copyWorkflowDirs(profile);
    installer.mergeSettings();
  }
  if (profile.name) installer.mergeAgentsFile(profile);
  installer.copyDocsSkeleton(profile);
  installer.putContext(profile);
  installer.putClaudeMd(profile);
  installer.putConventions(profile);
  installer.updateGitignore(profile);
  installer.writeManifest();

  if (profile.name && !options.dryRun) {
    profile.workflow = { ...(profile.workflow ?? {}), version: VERSION };
    delete profile.workflow.extras;
    write(join(root, ".claude", "project.json"), `${JSON.stringify(profile, null, 2)}\n`);
  }

  if (options.dryRun) {
    printNotes(installer);
    console.log("\nDry run – nothing was written.");
    return;
  }
  if (!options.noInstall && !data) installTooling(installer, profile);
  printSummary(installer);
  console.log("\nUpgrade complete. Project content (CONTEXT.md, docs/domain, docs/stories, ADRs) was not touched.");
}

/** `upgrade` in a home installation: the tooling only; no project, so no profile is written. */
function upgradeHome(installer, options) {
  console.log(`Upgrading the home installation ${installer.root} from ${installer.manifest.version ?? "?"} to ${VERSION}\n`);
  const profile = homeProfile(installer.root);
  installHomeTooling(installer, profile);
  if (options.dryRun) {
    printNotes(installer);
    console.log("\nDry run – nothing was written.");
    return;
  }
  if (!options.noInstall) installTooling(installer, profile);
  printSummary(installer);
  console.log("\nUpgrade complete. The projects' data was not touched – `kataster upgrade` in a data repository refreshes its AGENTS.md block.");
}

const LINT_STORY = join(".claude", "skills", "user-stories", "scripts", "lint-story.ts");
const EXPORT_RUN = join(".claude", "skills", "metrics", "export", "export-run.ts");
const QUERY = join(".claude", "skills", "domain-model", "scripts", "q.ts");

const ROOT_LIB = join(".claude", "lib", "root.ts");

/**
 * Takes the global `--repo <dir>` out of `argv`: the Kataster project a script works on, while the installation is
 * found from the working directory. Null when it is not given.
 */
function takeRepo(argv) {
  const at = argv.findIndex((a) => a === "--repo" || a.startsWith("--repo="));
  if (at === -1) return null;
  const value = argv[at] === "--repo" ? argv[at + 1] : argv[at].slice("--repo=".length);
  if (!value || value.startsWith("-")) throw new Error("--repo needs a directory.");
  argv.splice(at, argv[at] === "--repo" ? 2 : 1);
  if (argv.some((a) => a === "--repo" || a.startsWith("--repo="))) throw new Error("--repo is given twice.");
  return resolve(value);
}

/** Refuses a `--repo` that names no Kataster project. */
function requireProject(dir) {
  if (!existsSync(join(dir, ".claude", "project.json"))) {
    throw new Error(`--repo: ${dir} holds no Kataster project (missing .claude/project.json) – run \`kataster init\` (or \`kataster init --data\`) there first.`);
  }
}

/** The environment of a script run on `repo`; refuses an installation that would ignore it and work on itself. */
function repoEnv(root, repo) {
  if (!repo) return process.env;
  if (!existsSync(join(root, ROOT_LIB))) {
    throw new Error(`The Kataster installation in ${root} predates --repo (missing ${ROOT_LIB}) – run \`kataster upgrade\` there first.`);
  }
  return { ...process.env, KATASTER_REPO: repo };
}

/** Nearest directory that has the given script installed (the repository of the given file, or an ancestor). */
function findInstallRoot(start, script = LINT_STORY) {
  let dir = resolve(start);
  if (dir.endsWith(".md")) dir = dirname(dir);
  for (;;) {
    if (existsSync(join(dir, script))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * `kataster export-run …` – delegates to the installed exporter with the arguments as they are. It runs the
 * installed copy because Node does not strip types below `node_modules`, where this package lives. The working
 * directory stays the caller's, so `--session` and `--out` take relative paths.
 */
function exportRun(args) {
  const root = findInstallRoot(process.cwd(), EXPORT_RUN);
  if (!root) {
    throw new Error(`No Kataster installation with the run export found here (missing ${EXPORT_RUN}) – run \`kataster init\` or \`kataster upgrade\` in this repository first. The session itself may come from any project.`);
  }
  const r = spawnSync(process.execPath, [join(root, EXPORT_RUN), ...args], { stdio: "inherit" });
  process.exitCode = r.status ?? 1;
}

/**
 * `kataster q …` – delegates to the installed query script with the arguments as they are (read-only). Like the
 * exporter it runs the installed copy, in the repository that holds it, so a relative path in an argument never
 * matters: `q` takes IDs and words only.
 */
function query(args, repo = null) {
  const root = findInstallRoot(process.cwd(), QUERY);
  if (!root) {
    throw new Error(`No Kataster installation with \`q\` found here (missing ${QUERY}) – run \`kataster init\` or \`kataster upgrade\` in this repository first.`);
  }
  const r = spawnSync(process.execPath, [join(root, QUERY), ...args], { cwd: root, stdio: "inherit", env: repoEnv(root, repo) });
  process.exitCode = r.status ?? 1;
}

/**
 * `kataster lint-story [ST-NNN|file]` – delegates to the installed spec linter. Deterministic: the same checks
 * the hook, `/review-stories` and `verify.ts` run, without an LLM.
 */
function lintStory(options, repo = null) {
  const arg = options._[1];
  // With --repo the story lives in that project, the installation is the one found from here.
  const root = findInstallRoot(repo ? process.cwd() : arg && arg.endsWith(".md") ? arg : (arg && /^ST-/i.test(arg) ? process.cwd() : (arg || process.cwd())));
  if (!root) {
    throw new Error("No Kataster installation found (missing .claude/skills/user-stories/scripts/lint-story.ts) – run `kataster init` first.");
  }
  const script = join(root, ".claude", "skills", "user-stories", "scripts", "lint-story.ts");
  const args = [script];
  if (arg) args.push(arg.endsWith(".md") ? resolve(arg) : arg);
  if (options.json) args.push("--json");
  const r = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit", env: repoEnv(root, repo) });
  process.exitCode = r.status ?? 1;
}

const listed = (rules, max = 4) => {
  const names = rules.map((r) => `\`${r.resource}\``);
  return names.length > max ? `${names.slice(0, max).join(", ")} and ${names.length - max} more` : names.join(", ");
};

/**
 * Kataster's permission rules against the project's: which of ours do not take effect and what that means, which of
 * the project's rules one of ours overrides, and a settings file that could not be merged.
 */
function permissionFindings(root) {
  const out = [];
  const read = (path) => readFileSync(path, "utf8");

  const target = join(root, ".opencode", "opencode.jsonc");
  if (existsSync(target)) {
    const configs = [...earlierConfigs(root), { file: TARGET_CONFIG, config: readConfig(read(target)) }];
    for (const { file, config } of configs) {
      if (!config) out.push({ name: `OpenCode: ${file} cannot be read`, detail: "its permission rules cannot be checked", warn: true });
      else if (config.permissions !== undefined && !Array.isArray(config.permissions)) {
        out.push({
          name: `OpenCode: 'permissions' in ${file} is not a rule list`,
          detail: "Kataster adds its rules to a list only, and cannot check this one",
          warn: true,
        });
      }
    }
    const all = rulesOf(configs);
    for (const { by, rules } of shadowed(all, OPENCODE_ALLOW)) {
      out.push({
        name: `OpenCode: ${rules.length} Kataster rule(s) do not take effect because of your \`${by.action} ${by.resource}\` ${by.effect}`,
        detail: `${by.file} – ${consequence(rules, by.effect)}; ${listed(rules)}. Keep it if that is what you want`,
        warn: true,
      });
    }
    for (const { rule, by } of overridden(all, OPENCODE_ALLOW)) {
      out.push({
        name: `OpenCode: your \`${rule.action} ${rule.resource}\` ${rule.effect} is overridden by a Kataster rule after it`,
        detail: `${rule.file} – ${listed(by)} wins where both match (the last matching rule does); move yours after the Kataster rules`,
        warn: true,
      });
    }
  }

  const settings = [];
  for (const file of [".claude/settings.json", ".claude/settings.local.json"]) {
    if (!existsSync(join(root, file))) continue;
    const parsed = readJson(join(root, file));
    // Not advisory for the shared file: without it the hooks that guard the workflow are not wired up.
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) out.push({ name: `Claude Code: ${file} is not plain JSON`, detail: "fix it and run upgrade", warn: file.endsWith("local.json") });
    else settings.push({ file, permissions: parsed.permissions });
  }
  for (const { by, rules } of claudeShadowed(settings, ALLOW)) {
    out.push({
      name: `Claude Code: ${rules.length} Kataster rule(s) do not take effect because of your \`${by.resource}\` ${by.effect}`,
      detail: `${by.file} – ${consequence(rules, by.effect)}; ${listed(rules)}. Keep it if that is what you want`,
      warn: true,
    });
  }
  return out;
}

/**
 * A directory the profile keeps local has to be ignored by git and hold no tracked file – the workflow relies on
 * `git status` not listing it. Only a git work tree can be asked.
 */
function localArtifactFindings(root, profile) {
  const git = (...args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });
  const local = ARTIFACT_DIRS.filter(({ key }) => profile?.artifacts?.[key] === false);
  if (!local.length || git("rev-parse", "--is-inside-work-tree").stdout?.trim() !== "true") return [];
  const out = [];
  for (const { key, dir } of local) {
    if (git("check-ignore", "-q", `${dir}/probe`).status !== 0) {
      out.push({ name: `\`artifacts.${key}\` is false but git does not ignore \`${dir}/\``, detail: "run `kataster upgrade`" });
    }
    const tracked = git("ls-files", "--", dir).stdout.split("\n").filter(Boolean).length;
    if (tracked) {
      out.push({ name: `${tracked} tracked file(s) in \`${dir}/\``, detail: `\`git rm -r --cached ${dir}\` stops tracking them` });
    }
  }
  return out;
}

/** ADRs in docs/adr/ without a `status:` key in their YAML frontmatter – the accepted-ADR guard cannot see them. */
function adrsWithoutStatus(root) {
  const dir = join(root, "docs", "adr");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^\d{4}-.*\.md$/.test(name))
    .filter((name) => {
      const text = readFileSync(join(dir, name), "utf8").replaceAll("\r\n", "\n");
      const front = text.startsWith("---\n") ? text.slice(4, text.indexOf("\n---", 4)) : "";
      return !/^status:\s*\S/m.test(front);
    })
    .map((name) => `docs/adr/${name}`)
    .sort();
}

/**
 * Workflow files the project deleted that another installed file still points to – a hook in settings.json, an
 * import in a script, a path in a skill. Such a deletion breaks the workflow, so doctor fails instead of the
 * upgrade silently putting the file back.
 */
function referencedDeletions(root, manifest) {
  const deleted = (manifest?.deleted ?? []).filter((key) => /^\.(claude|opencode)\//.test(key));
  if (!deleted.length) return [];
  const sources = [...Object.keys(manifest.files ?? {}), ".claude/settings.json", ".opencode/opencode.jsonc"];
  const texts = [...new Set(sources)]
    .filter((file) => !file.endsWith("package-lock.json") && existsSync(join(root, file)))
    .map((file) => [file, readFileSync(join(root, file), "utf8")]);
  const found = [];
  for (const key of deleted) {
    // Relative imports and $CLAUDE_PROJECT_DIR paths both contain the path below .claude/ or .opencode/.
    // A bare file name such as package-lock.json is too generic to count as a reference; it needs the full path.
    const below = key.replace(/^\.(claude|opencode)\//, "");
    const needle = below.includes("/") ? below : key;
    const by = texts.filter(([file, text]) => file !== key && text.includes(needle)).map(([file]) => file);
    if (by.length) found.push({ file: key, by });
  }
  return found;
}

/** The rule of `repo.storyBranch` – keep it in step with `validStoryBranch` in `.claude/lib/config.ts`. */
function validStoryBranch(raw) {
  if (typeof raw !== "string") return false;
  const parts = raw.split("{story}");
  return parts.length === 2 && parts.every((p) => /^[A-Za-z0-9._/-]*$/.test(p)) && !/\.\.|\/\/|^[/.-]|\/\.|\.lock(\/|$)|[/.]$/.test(raw);
}

/**
 * The glossary files of `glossary` in the profile (default `CONTEXT.md`) and what is wrong with them: entries that are
 * not a path inside the repository, listed files that do not exist, and files `CONTEXT.md` imports (`Imports: <path>`)
 * that the list leaves out – the context pack and the language check would not read them.
 */
function glossaryFindings(root, profile) {
  const raw = profile?.glossary;
  const entries = raw === undefined || raw === null ? [] : Array.isArray(raw) ? raw : [raw];
  const text = (entry) => (typeof entry === "string" ? entry.trim() : "");
  const invalid = entries.filter((entry) => !text(entry) || !validGlossaryPath(text(entry)));
  const valid = entries.map(text).filter((entry) => entry && validGlossaryPath(entry));
  const paths = valid.length ? valid : ["CONTEXT.md"];
  const norm = (path) => path.replaceAll("\\", "/").replace(/^\.\//, "");
  const missing = valid.filter((path) => !existsSync(join(root, path)));
  const context = join(root, "CONTEXT.md");
  const imported = existsSync(context)
    ? [...readFileSync(context, "utf8").matchAll(/^Imports:[ \t]*(.+)$/gm)]
        .flatMap((m) => m[1].split(","))
        .map((item) => norm(item.trim().replace(/^`|`$/g, "")))
        .filter(Boolean)
    : [];
  const unlisted = imported.filter((path) => !paths.map(norm).includes(path));
  return { invalid, paths, missing, unlisted, set: entries.length > 0 };
}

/**
 * `implement` and `marathon` moved cases out of their SKILL.md into files of their own. A SKILL.md the project
 * edited is kept by an upgrade, so it can still hold the old sections: the worker would then read those rules in
 * both files. Returns the skills whose SKILL.md has an old section next to the file that replaced it.
 */
const SPLIT_SKILLS = {
  implement: { moved: "WORKER.md", headings: ["Worker mode", "Spikes", "Foundation stories", "1b. Prototype"] },
  marathon: { moved: "RESUME.md", headings: ["Resume", "End of the run", "Starting and continuing a worker"] },
};

function staleSkillLayouts(root) {
  const out = [];
  for (const [skill, { moved, headings }] of Object.entries(SPLIT_SKILLS)) {
    const dir = join(root, ".claude", "skills", skill);
    if (!existsSync(join(dir, moved)) || !existsSync(join(dir, "SKILL.md"))) continue;
    const text = readFileSync(join(dir, "SKILL.md"), "utf8");
    const old = headings.filter((heading) => text.split("\n").some((line) => line.replace(/\s+$/, "").startsWith(`## ${heading}`)));
    if (old.length) out.push({ skill, old });
  }
  return out;
}

/**
 * Where doctor looks. `tool` holds the installation – a data repository's home, null when that is not found; `data`
 * the project – `--repo`, else the directory itself, null in a home installation. Both are `root` without either.
 */
function doctorRoots(root, repo) {
  const mode = installedMode(root);
  const home = mode === "data" ? readJson(join(root, ".claude", "install.json"))?.home : undefined;
  let tool = root;
  if (mode === "data") {
    const dir = typeof home === "string" ? resolve(root, home) : null;
    tool = dir && existsSync(join(dir, ".claude", "install.json")) ? dir : null;
  }
  return { tool, data: repo ?? (mode === "home" ? null : root), home };
}

function doctor(options, repo = null) {
  const root = resolve(options._[1] ?? ".");
  const { tool, data, home } = doctorRoots(root, repo);
  const split = tool !== data;
  const checks = [];
  const add = (name, ok, detail = "", { warn = false } = {}) => checks.push({ name, ok, detail, warn });
  const profile = data ? readJson(join(data, ".claude", "project.json")) : undefined;
  // The profile the installation's files were written with: the project's, or a home installation's own.
  const toolProfile = !tool ? undefined : !split ? profile : installedMode(tool) === "home" ? homeProfile(tool) : readJson(join(tool, ".claude", "project.json"));

  add("Node >= 22.18", Number(process.versions.node.split(".")[0]) > 22 || (Number(process.versions.node.split(".")[0]) === 22 && Number(process.versions.node.split(".")[1]) >= 18), process.versions.node);
  if (tool) {
    add("Workflow installed", existsSync(join(tool, ".claude", "skills")) && existsSync(join(tool, ".opencode")), tool);
    const manifest = readJson(join(tool, ".claude", "install.json"));
    add("Install manifest", Boolean(manifest), manifest ? `version ${manifest.version}` : "missing – run init");
    const leftovers = existsSync(join(tool, ".laguardia")) || existsSync(join(tool, ".opencode", "plugins", "laguardia"));
    add("No leftovers from the old name", !leftovers, leftovers ? "run upgrade to migrate them" : "");
    const retired = [
      ".claude/agents/product-owner.md", ".claude/agents/requirements-engineer.md", ".claude/agents/lead-dev.md",
      ".opencode/agents/product-owner.md", ".opencode/agents/requirements-engineer.md", ".opencode/agents/lead-dev.md",
    ].filter((file) => existsSync(join(tool, file)));
    add("No retired role-play agents", retired.length === 0, retired.join(", ") || "clean");
    const referenced = referencedDeletions(tool, manifest);
    if (manifest?.deleted?.length) {
      add(
        "Deleted workflow files still referenced",
        referenced.length === 0,
        referenced.length
          ? `${referenced.map((r) => `${r.file} (used by ${r.by.join(", ")})`).join("; ")} – run upgrade --restore`
          : `${manifest.deleted.length} deleted on purpose, none referenced`,
      );
    }
  } else {
    add(
      "Home installation",
      false,
      `${home ? `${home} (from ${root}) holds no Kataster installation` : "this data repository names no home installation"} – the tooling is not checked; run \`kataster doctor --repo ${root}\` in the home repository`,
      { warn: true },
    );
  }

  if (data) {
    add("Project profile", Boolean(profile?.name), profile?.name ?? "missing");
    const storyBranch = profile?.repo?.storyBranch ?? "{story}";
    const branchOk = validStoryBranch(storyBranch);
    add(
      "Story branch pattern",
      branchOk,
      branchOk
        ? storyBranch
        : `repo.storyBranch ${JSON.stringify(storyBranch)} is not valid, '{story}' applies – {story} once, otherwise letters, digits and . _ / - (no '..' or '//', no leading '/' or '-', no trailing '/' or '.', no part that starts with '.' or ends with '.lock')`,
    );

    const glossary = glossaryFindings(data, profile);
    add(
      "Glossary files",
      glossary.invalid.length === 0,
      glossary.invalid.length
        ? `glossary ${glossary.invalid.map((entry) => JSON.stringify(entry)).join(", ")} is not a path inside the repository – ${glossary.paths.join(", ")} applies`
        : glossary.paths.join(", "),
    );
    if (glossary.missing.length) add("Glossary files exist", false, `${glossary.missing.join(", ")} listed in glossary but not found`, { warn: true });
    if (glossary.unlisted.length) {
      add(
        "Glossary imports are listed",
        false,
        `CONTEXT.md imports ${glossary.unlisted.join(", ")}, which \`glossary\` in .claude/project.json does not list – the context pack and the language check do not read it; set "glossary": ${JSON.stringify([...new Set(["CONTEXT.md", ...glossary.paths, ...glossary.unlisted])])}`,
        { warn: true },
      );
    }
  } else {
    add("Project data", true, "home installation – check a project with `kataster doctor --repo <dir>`");
  }

  if (tool) {
    for (const { skill, old } of staleSkillLayouts(tool)) {
      add(
        `Skill layout of ${skill}`,
        false,
        `.claude/skills/${skill}/SKILL.md still has the sections from before the split (${old.join(", ")}), so a session reads those rules in two files – merge your edits into the new files next to it, or run \`kataster upgrade --force\` (a backup goes to .kataster/backup/) and make them again`,
        { warn: true },
      );
    }

    const agentNames = shippedAgents();
    const agentProblems = agentSettingProblems(toolProfile?.agents, agentNames);
    add(
      "Agent model and effort",
      agentProblems.length === 0,
      agentProblems.length
        ? agentProblems.map((p) => `agents${p.agent ? `.${p.agent}` : ""}${p.key ? `.${p.key}` : ""}: ${p.message}`).join("; ")
        : Object.keys(toolProfile?.agents ?? {}).length ? "set in project.json" : "shipped values",
    );
    const pending = [];
    for (const [agent, raw] of Object.entries(toolProfile?.agents ?? {})) {
      const file = join(tool, ".claude", "agents", `${agent}.md`);
      if (!existsSync(file)) continue;
      const text = readFileSync(file, "utf8");
      const settings = validSettings(raw, agent, agentNames);
      for (const key of AGENT_KEYS) if (key in settings && frontmatterValue(text, key) !== settings[key]) pending.push(`${agent}.${key}`);
    }
    if (pending.length) add("Agent model and effort applied", false, `${pending.join(", ")} differ from project.json – run upgrade`, { warn: true });
  }
  // The agent files are the installation's, shared by every project it works on.
  if (split && data && Object.keys(profile?.agents ?? {}).length) {
    add("Agent model and effort of the project", false, "`agents` in the project's project.json does not apply – the agent files of the home installation do; set it in the home repository's .claude/project.json and run upgrade there", { warn: true });
  }

  if (data) {
    const backlog = profile?.backlog ?? {};
    const provider = backlog.provider ?? "local";
    add("Backlog provider", ["local", "github", "jira"].includes(provider), provider);
    if (provider === "jira") {
      add("Backlog: Jira project", Boolean(backlog.jira?.project), backlog.jira?.project || "backlog.jira.project is missing");
      const statuses = ["draft", "review", "ready-for-human-review", "ready", "in-progress", "done", "superseded"];
      const missingStatuses = statuses.filter((status) => !backlog.jira?.statusMap?.[status]);
      add("Backlog: Jira status map", missingStatuses.length === 0, missingStatuses.join(", ") || "all statuses mapped");
      const priorities = ["must", "should", "could", "wont"];
      const missingPriorities = priorities.filter((priority) => !backlog.jira?.priorityMap?.[priority]);
      add("Backlog: Jira priority map", missingPriorities.length === 0, missingPriorities.join(", ") || "all priorities mapped");
      const server = backlog.jira?.mcpServer || "mcp-atlassian";
      // The harness runs in the installation; a project may carry its own .mcp.json.
      const configured = [...new Set([tool, data].filter(Boolean))].some((dir) => [".mcp.json", ".claude/settings.json", ".claude/settings.local.json", ".opencode/opencode.jsonc"].some((file) => {
        try {
          return existsSync(join(dir, file)) && readFileSync(join(dir, file), "utf8").includes(server);
        } catch {
          return false;
        }
      }));
      add(`Backlog: MCP server '${server}'`, configured, configured ? "" : "configure mcp-atlassian in your harness");
    }
    if (provider === "github") {
      const gh = spawnSync("gh", ["--version"], { encoding: "utf8" });
      add("Backlog: GitHub CLI", gh.status === 0, gh.status === 0 ? "" : "https://cli.github.com");
      if (gh.status === 0) {
        const auth = spawnSync("gh", ["auth", "status"], { encoding: "utf8" });
        add("Backlog: gh authenticated", auth.status === 0, auth.status === 0 ? "" : "gh auth login");
      }
      add("Backlog: GitHub repo", true, backlog.github?.repo || "current repository");
    }
  }
  if (tool) add("Tooling dependencies", existsSync(join(tool, ".claude", "node_modules", "yaml")), toolingCommand(tool, toolProfile));
  if (data) {
    for (const file of ["CONTEXT.md", "docs/domain/events.yaml", "docs/product/vision.md", "docs/stories"]) {
      add(file, existsSync(join(data, file)), "");
    }
    const unprotected = adrsWithoutStatus(data);
    add(
      "ADR status in frontmatter",
      unprotected.length === 0,
      unprotected.length
        ? `${unprotected.join(", ")} – protect-files only recognises 'status: accepted' in the frontmatter; move the status there (see ADR-FORMAT.md)`
        : "",
    );
  }
  // Advisory: a project may lint Kataster's files on purpose, so a gap is a warning, not a failed check.
  for (const dir of [...new Set([tool, data].filter(Boolean))]) {
    for (const gap of toolIgnoreGaps(dir)) {
      add(`${gap.tool} ignores Kataster's files${split ? ` (${dir === tool ? "installation" : "project"})` : ""}`, false, `${gap.file}: add ${gap.missing.join(", ")}`, { warn: true });
    }
  }
  if (tool && data) {
    const events = join(tool, ".claude/skills/event-storming/scripts/validate-events.ts");
    if (existsSync(events) && existsSync(join(tool, ".claude", "node_modules", "yaml"))) {
      if (split && !existsSync(join(tool, ROOT_LIB))) {
        add("events.yaml valid", true, `skipped – the installation predates --repo (missing ${ROOT_LIB}), run upgrade there`);
      } else {
        const env = split ? { ...process.env, KATASTER_REPO: data } : process.env;
        const r = spawnSync(process.execPath, [events], { cwd: tool, encoding: "utf8", env });
        add("events.yaml valid", r.status === 0, (r.stdout + r.stderr).trim().split("\n").slice(-1)[0] ?? "");
      }
    } else if (existsSync(events)) {
      add("events.yaml valid", true, "skipped – tooling dependencies missing");
    }
  }

  if (data) for (const finding of localArtifactFindings(data, profile)) add(finding.name, false, finding.detail, { warn: true });

  if (tool) {
    for (const finding of permissionFindings(tool)) add(finding.name, false, finding.detail, { warn: finding.warn });
    const stale = staleOpencodeAgents(tool, toolProfile);
    if (stale.length) {
      add(
        "OpenCode: your rules changed since the last upgrade",
        false,
        `${stale.length} agent file(s) still carry the old ones (${stale.map((key) => key.split("/").pop()).join(", ")}) – an agent's allow may beat your deny until \`kataster upgrade\``,
        { warn: true },
      );
    }
  }

  banner();
  console.log(split ? `Doctor – installation ${tool ?? "not found"}, project ${data ?? "none"}\n` : `Doctor – ${root}\n`);
  for (const check of checks) {
    const mark = check.ok ? "✓" : check.warn ? "!" : "✗";
    console.log(`  ${mark} ${check.name}${check.detail ? `  (${check.detail})` : ""}`);
  }
  const failed = checks.filter((c) => !c.ok && !c.warn);
  const warned = checks.filter((c) => !c.ok && c.warn);
  const warnings = warned.length ? ` ${warned.length} warning(s).` : "";
  console.log(failed.length ? `\n${failed.length} check(s) failed.${warnings}` : `\nEverything looks good.${warnings}`);
  process.exitCode = failed.length ? 1 : 0;
}

export async function main(argv) {
  // The exporter parses its own arguments (`--session <id>` is no option of the installer).
  if (argv[0] === "export-run") return exportRun(argv.slice(1));
  argv = [...argv];
  const repo = takeRepo(argv);
  if (argv[0] === "export-run") {
    throw new Error("export-run has a --repo of its own (the repository the session committed to) – write it after export-run.");
  }
  // `q` parses its own arguments (`--status` and `--find` are no installer options).
  if (argv[0] === "q") {
    if (repo) requireProject(repo);
    return query(argv.slice(1), repo);
  }
  const options = parse(argv);
  if (options.help || argv.length === 0) {
    console.log(HELP);
    return;
  }
  if (options.version) {
    console.log(VERSION);
    return;
  }
  const command = options._[0];
  if (repo && !(command === "lint-story" || command === "doctor" || (command === "init" && options.data))) {
    throw new Error(`--repo works with q, lint-story, doctor and init --data; ${command} takes the directory as its argument.`);
  }
  if (repo && command !== "init") requireProject(repo);
  if ((options.home || options.data) && command !== "init") throw new Error(`--home and --data work with init; ${command} reads the mode from the installation.`);
  if (command === "init") return init(options, repo);
  if (command === "upgrade") return upgrade(options);
  if (command === "lint-story") return lintStory(options, repo);
  if (command === "doctor") return doctor(options, repo);
  throw new Error(`Unknown command '${command}'. Try --help.`);
}

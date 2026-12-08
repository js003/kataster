import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentSettingProblems, applyAgentSettings, validSettings } from "./agent-settings.mjs";
import { addProperty, appendItems, inline, insertItems, nodeValue, parseTree, replaceValue } from "./jsonc.mjs";
import { agentGuard, earlierConfigs, fileRules, planRules, readConfig, rulesOf, TARGET_CONFIG } from "./permissions.mjs";
import {
  exists, mergeUnique, parseJsonc, read, readJson, relPosix, sha, timestamp, toPosix, upsertBlock, validGlossaryPath, write,
  writeJson,
} from "./util.mjs";

export const VERSION = readJson(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"))?.version ?? "0.0.0";
const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** What a repository holds: tooling and data (`project`), the tooling only (`home`), a project's data only (`data`). */
export const MODES = ["project", "home", "data"];

/** Everything the installer manages inside a target repository. */
const WORKFLOW_DIRS = [".claude", ".opencode"];
const SKIP = new Set(["node_modules", "state", "install.json", "project.json", "settings.local.json", ".npmignore", ".DS_Store"]);

const AGENTS_BEGIN = "<!-- kataster:begin – managed by kataster; edits inside are overwritten on upgrade -->";
const AGENTS_END = "<!-- kataster:end -->";
const CLAUDE_BEGIN = "<!-- kataster:claude:begin – imports the shared workflow; managed by kataster -->";
const CLAUDE_END = "<!-- kataster:claude:end -->";

/**
 * The tool was called La Guardia before 0.2. Repositories installed with that name carry its markers, its state
 * directory and its plugin path. They are rewritten on the way in, so an upgrade does not leave a second managed
 * block, a dead plugin or an orphaned backup directory behind.
 */
const LEGACY_MARKERS = [
  [/<!--\s*laguardia:begin[^>]*-->/, AGENTS_BEGIN],
  [/<!--\s*laguardia:end\s*-->/, AGENTS_END],
  [/<!--\s*laguardia:claude:begin[^>]*-->/, CLAUDE_BEGIN],
  [/<!--\s*laguardia:claude:end\s*-->/, CLAUDE_END],
];

/** The tools a superseded session could still change something with – writing, starting agents, scheduling. */
const MARATHON_GUARD_MATCHER = "Bash|Write|Edit|MultiEdit|NotebookEdit|Agent|Task|SendMessage|CronCreate|RemoteTrigger|ScheduleWakeup";

const HOOK_EVENTS = {
  SessionStart: [
    {
      hooks: [
        { type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/session-start.ts"' },
        { type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/metrics.ts"', timeout: 30 },
      ],
    },
    // After a compaction or /clear the attached project context is gone: forget what was attached.
    {
      matcher: "compact|clear",
      hooks: [{ type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/project-context.ts"' }],
    },
  ],
  PreToolUse: [
    // A marathon run blocks every session it superseded, and scheduling work for later while it runs.
    {
      matcher: MARATHON_GUARD_MATCHER,
      hooks: [{ type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/marathon-guard.ts"' }],
    },
    {
      matcher: "Write|Edit|MultiEdit",
      hooks: [{ type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/protect-files.ts"' }],
    },
    {
      matcher: "Bash",
      hooks: [
        { type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/bash-guard.ts"' },
        { type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/metrics.ts"' },
      ],
    },
  ],
  PostToolUse: [
    {
      matcher: "Write|Edit|MultiEdit",
      hooks: [
        { type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/validate-docs.ts"' },
        { type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/code-check.ts"', timeout: 90 },
        { type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/project-check.ts"', timeout: 60 },
      ],
    },
    // Home repository: a file in another Kataster project brings that project's AGENTS.md files and path rules.
    {
      matcher: "Read|Write|Edit|MultiEdit|NotebookEdit",
      hooks: [{ type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/project-context.ts"', timeout: 15 }],
    },
  ],
  Stop: [{ hooks: [{ type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/stop-gate.ts"', timeout: 600 }] }],
  // Story metrics: permission prompts are waiting time; a session's end finalises its metrics.
  PermissionRequest: [{ hooks: [{ type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/metrics.ts"' }] }],
  SessionEnd: [{ hooks: [{ type: "command", command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/metrics.ts"', timeout: 30 }] }],
};

const ALLOW = [
  "Bash(node .claude/skills/event-storming/scripts/validate-events.ts)",
  "Bash(node .claude/skills/event-storming/scripts/render-event-storming.ts)",
  "Bash(node .claude/skills/domain-model/scripts/*)",
  "Bash(node .claude/skills/user-stories/scripts/*)",
  "Bash(node .claude/skills/research/scripts/*)",
  "Bash(node .claude/skills/adopt/scripts/*)",
  "Bash(node .claude/skills/backlog/scripts/*)",
  "Bash(node .claude/skills/implement/scripts/*)",
  "Bash(node .claude/skills/metrics/scripts/*)",
  "Bash(node .claude/skills/marathon/scripts/*)",
  "Bash(gh issue *)",
  "Bash(gh label *)",
  "Bash(git status *)",
  "Bash(git diff *)",
  "Bash(git log *)",
];

/**
 * OpenCode's counterpart of one `ALLOW` entry: `Bash(<pattern>)` becomes a `shell` rule with the same pattern. Both
 * harnesses treat a trailing ` *` as optional arguments, so the patterns carry over unchanged. Null for an entry
 * without an OpenCode equivalent – the install test refuses one, so a new kind of entry needs a decision here.
 */
export function opencodeRule(entry) {
  const m = /^Bash\((.+)\)$/.exec(entry);
  return m ? { action: "shell", resource: m[1], effect: "allow" } : null;
}

/** `ALLOW` for OpenCode – `.opencode/opencode.jsonc` ships exactly these rules (checked by the install test). */
const OPENCODE_ALLOW = ALLOW.map(opencodeRule).filter(Boolean);

/** The directories a project can keep local, with the `artifacts` key of the profile that says so. */
export const ARTIFACT_DIRS = [
  { key: "commitReviews", dir: "docs/reviews" },
  { key: "commitMetrics", dir: "docs/stories/metrics" },
];

/**
 * Files earlier versions shipped and a later one removed. `upgrade` deletes them from an existing installation – but only
 * when the manifest tracks them and the local copy is unmodified, so a project that customised one keeps it.
 * Add a path here whenever a workflow file is retired; never prune by "not in the payload", because files from
 * optional extras and user-added agents are not the installer's to delete.
 */
const OBSOLETE = [
  ".claude/agents/product-owner.md",
  ".claude/agents/requirements-engineer.md",
  ".claude/agents/lead-dev.md",
  ".opencode/agents/product-owner.md",
  ".opencode/agents/requirements-engineer.md",
  ".opencode/agents/lead-dev.md",
  ".opencode/commands/backlog-sync.md",
];

/** The package managers the tooling in `.claude/` can be installed with. yarn is not tested and stays on npm. */
const TOOLING_MANAGERS = ["npm", "pnpm", "bun"];
/** Shipped for npm only: pnpm and bun write their own lock file into `.claude/`, which is the project's. */
const NPM_LOCK = ".claude/package-lock.json";

/** The names of the Claude Code agents the package ships. */
export function shippedAgents() {
  const dir = join(PKG, ".claude", "agents");
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort() : [];
}

/** The OpenCode drafter of the adopt marathon, whose `edit` rules name the glossary files. */
const OPENCODE_DRAFTER = ".opencode/agents/slice-drafter.md";
const glossaryRule = (resource) => `  - action: edit\n    resource: ${resource}\n    effect: allow\n`;

/**
 * The drafter's write scope with the project's `glossary` in the place of `CONTEXT.md`. An OpenCode agent file is
 * static, so the list is written into it; the Claude Code hook reads the profile itself. A path with a wildcard
 * character would allow more than the file it names and gets no rule.
 */
function drafterGlossary(text, profile) {
  const entries = [profile?.glossary ?? []].flat().filter((entry) => typeof entry === "string").map((entry) => entry.trim());
  const valid = entries.filter((entry) => entry && validGlossaryPath(entry));
  const paths = (valid.length ? valid : ["CONTEXT.md"]).map((path) => posix.normalize(toPosix(path))).filter((path) => !/[*?]/.test(path));
  const plain = (path) => (/^[A-Za-z0-9_][\w./-]*$/.test(path) ? path : JSON.stringify(path));
  return text.replace(glossaryRule("CONTEXT.md"), () => [...new Set(paths)].map((path) => glossaryRule(plain(path))).join(""));
}

/** One rule of an OpenCode agent file, in the shipped layout: `action`, `resource`, `effect`, one line each. */
const AGENT_RULE = /^  - action: (.+)\n    resource: (.+)\n    effect: (.+)\n/gm;
const yamlText = (value) => (value.startsWith('"') ? JSON.parse(value) : value.trim());
const yamlPlain = (value) => (/^[A-Za-z0-9_.][\w./-]*$/.test(value) ? value : JSON.stringify(value));
const GUARD_NOTE = "  # from your OpenCode config – the rule above loosens none of yours (kataster upgrade writes these)\n";

/**
 * Every rule of the project's OpenCode configs as OpenCode applies them, the installer's own file included – as
 * `text` when given (what this run writes), else as it is on disk.
 */
export function opencodeProjectRules(root, text) {
  const target = join(root, TARGET_CONFIG);
  const own = text ?? (existsSync(target) ? read(target) : undefined);
  return rulesOf([...earlierConfigs(root), ...(own === undefined ? [] : [{ file: TARGET_CONFIG, config: readConfig(own) }])]);
}

/**
 * An OpenCode agent file whose loosening rules are each followed by the project rules they would override
 * (`agentGuard`): the agent's rules come after every config file, so without these an agent's `allow` would beat the
 * project's `deny`. Only the frontmatter is touched.
 */
export function guardAgent(text, project) {
  const end = text.indexOf("\n---", 4);
  if (!text.startsWith("---\n") || end === -1 || !project.length) return text;
  const head = text.slice(0, end + 1).replace(AGENT_RULE, (entry, action, resource, effect) => {
    const extra = agentGuard({ action: yamlText(action), resource: yamlText(resource), effect: yamlText(effect) }, project);
    if (!extra.length) return entry;
    const lines = extra.map((rule) => `  - action: ${yamlPlain(rule.action)}\n    resource: ${yamlPlain(rule.resource)}\n    effect: ${rule.effect}\n`);
    return `${entry}${GUARD_NOTE}${lines.join("")}`;
  });
  return head + text.slice(end + 1);
}

/** An OpenCode agent file as the installer writes it: the drafter's glossary, then the project's rules. */
export function opencodeAgent(key, text, profile, rules) {
  return guardAgent(key === OPENCODE_DRAFTER ? drafterGlossary(text, profile) : text, rules);
}

/**
 * The OpenCode agent files an upgrade would rewrite because the project's OpenCode rules changed since: unchanged by
 * the user (the manifest's hash) and not what `opencodeAgent` makes of the shipped file now.
 */
export function staleOpencodeAgents(root, profile) {
  const files = readJson(join(root, ".claude", "install.json"))?.files ?? {};
  const dir = join(PKG, ".opencode", "agents");
  if (!existsSync(dir)) return [];
  const rules = opencodeProjectRules(root);
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .map((name) => `.opencode/agents/${name}`)
    .filter((key) => {
      const path = join(root, key);
      if (!existsSync(path) || files[key] === undefined) return false;
      const text = read(path);
      return sha(text) === files[key] && text !== opencodeAgent(key, read(join(PKG, key)), profile, rules);
    });
}

export function toolingManager(profile) {
  const named = [profile?.stack?.packageManager, profile?.repo?.tooling?.manager];
  return named.find((manager) => TOOLING_MANAGERS.includes(manager)) ?? "npm";
}

/** The command that installs the tooling dependencies; `display` is the line a user can paste. */
export function toolingInstall(manager, { lockfile }) {
  // Without `--ignore-workspace`, pnpm installs the workspace root and leaves `.claude/node_modules` empty.
  const args = {
    pnpm: ["install", "--dir", ".claude", "--ignore-workspace"],
    bun: ["install", "--cwd", ".claude"],
    // A project that deleted the lock file must not get it back from npm.
    npm: ["install", "--prefix", ".claude", "--no-audit", "--no-fund", ...(lockfile ? [] : ["--no-package-lock"])],
  };
  const command = Object.hasOwn(args, manager) ? manager : "npm";
  return { command, args: args[command], display: [command, ...args[command]].join(" ") };
}

export class Installer {
  constructor(root, { dryRun = false, force = false, restore = false, mode, home, log = () => {} } = {}) {
    this.root = resolve(root);
    this.dryRun = dryRun;
    this.force = force;
    this.restore = restore;
    this.log = log;
    this.actions = [];
    this.manifestPath = join(this.root, ".claude", "install.json");
    this.manifest = readJson(this.manifestPath);
    /**
     * `project`: tooling and data in one repository (the default, no `mode` in the manifest). `home`: the tooling
     * only, the projects live elsewhere (`init --home`). `data`: a project's data only, its tooling is in a home
     * repository – `home`, relative to this one, or null when unknown (`init --data`).
     */
    this.mode = mode ?? (MODES.includes(this.manifest?.mode) ? this.manifest.mode : "project");
    this.home = home ?? (typeof this.manifest?.home === "string" ? this.manifest.home : null);
    this.files = { ...(this.manifest?.files ?? {}) };
    // Per managed block, the hash of the block as last written: an edit inside it is told from an older template.
    this.blocks = { ...(this.manifest?.blocks ?? {}) };
    // Per file kept as a conflict, the hash of the shipped file the upgrade offered then.
    this.offered = { ...(this.manifest?.offered ?? {}) };
    this.conflicts = [];
    /** The conflicts whose shipped file changed since the last upgrade – the ones that need a merge. */
    this.staleConflicts = [];
    this.created = [];
    this.updated = [];
    this.skipped = [];
    /** What the user has to know about this run – held-back permission rules, a file that could not be merged. */
    this.notes = [];
    /** Content of the project that this run replaced, and where the previous text is. */
    this.replaced = [];
    // A file the project deleted on purpose stays deleted on upgrade, like a removed conffile in dpkg: the manifest
    // remembers it, and only `upgrade --restore` brings it back. `seeded` lists the docs skeleton files the installer
    // has created; they are project content, so their hashes are not tracked, but a missing one was deleted.
    this.deleted = new Set(restore ? [] : this.manifest?.deleted ?? []);
    this.seeded = new Set(this.manifest?.seeded ?? []);
    // A manifest from before 0.6.3 has no `seeded` list. Every skeleton file was created at init or on an earlier
    // upgrade then, so a missing one counts as deleted.
    this.legacySeeded = Boolean(this.manifest) && !Array.isArray(this.manifest.seeded);
    this.shipped = new Set();
    this.keptDeleted = [];
  }

  /** Records that a file the project deleted stays deleted. */
  keepDeleted(path) {
    const key = relPosix(this.root, path);
    delete this.files[key];
    delete this.offered[key];
    this.deleted.add(key);
    this.keptDeleted.push(key);
    this.record("deleted", path, "deleted in the project – not re-created (upgrade --restore brings it back)");
    return "deleted";
  }

  record(kind, path, detail = "") {
    this.actions.push({ kind, path: relPosix(this.root, path), detail });
    this.log(`${kind.padEnd(9)} ${relPosix(this.root, path)}${detail ? `  ${detail}` : ""}`);
  }

  backup(path) {
    if (this.dryRun || !existsSync(path)) return;
    const dir = join(this.root, ".kataster", "backup", timestamp());
    mkdirSync(dir, { recursive: true });
    const target = join(dir, relPosix(this.root, path).replaceAll("/", "__"));
    renameSync(path, target);
  }

  /**
   * Migrates an installation made under the old name: state directory, OpenCode plugin path and the markers in
   * AGENTS.md/CLAUDE.md. Idempotent and skipped in a dry run.
   */
  migrateLegacy() {
    const moves = [
      [join(this.root, ".laguardia"), join(this.root, ".kataster")],
      [join(this.root, ".opencode", "plugins", "laguardia"), join(this.root, ".opencode", "plugins", "kataster")],
    ];
    for (const [from, to] of moves) {
      if (!existsSync(from) || existsSync(to)) continue;
      if (!this.dryRun) renameSync(from, to);
      this.record("migrate", to, `from ${relPosix(this.root, from)}`);
    }
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const path = join(this.root, name);
      if (!existsSync(path)) continue;
      let text = read(path);
      for (const [pattern, replacement] of LEGACY_MARKERS) text = text.replace(pattern, replacement);
      if (text === read(path)) continue;
      if (!this.dryRun) write(path, text);
      this.record("migrate", path, "markers from the old name");
    }
  }

  /** Writes a managed workflow file, respecting local modifications on upgrade. */
  put(path, content, { merge = false, track = true } = {}) {
    const existing = existsSync(path) ? read(path) : undefined;
    const hash = sha(content);
    const key = relPosix(this.root, path);
    if (track && !merge) this.shipped.add(key);

    const wasDeleted = this.deleted.has(key);
    if (track && !merge && existing === undefined && !this.restore && (wasDeleted || key in (this.manifest?.files ?? {}))) {
      return this.keepDeleted(path);
    }
    // A file the project had deleted and then created again is the project's own: never overwrite it silently.
    if (wasDeleted) this.deleted.delete(key);

    if (existing === content) {
      delete this.offered[key];
      if (track) this.files[key] = hash;
      return "unchanged";
    }

    if (existing !== undefined && !merge) {
      const known = this.manifest?.files?.[key];
      const local = sha(existing);
      const modifiedLocally = (known !== undefined && local !== known) || wasDeleted;
      if (modifiedLocally) {
        if (!this.force) {
          const changed = (this.manifest?.offered?.[key] ?? known) !== hash;
          this.offered[key] = hash;
          this.conflicts.push(key);
          if (changed) this.staleConflicts.push(key);
          this.record("conflict", path, changed
            ? "locally modified – kept; the shipped file changed since the last upgrade – merge it by hand or use --force"
            : "locally modified – kept; the shipped file did not change");
          return "conflict";
        }
        this.backup(path);
      } else if (known === undefined && !this.force) {
        // A file from another tool with the same name: back it up, never silently lose it.
        this.backup(path);
      }
    }

    if (!this.dryRun) write(path, content);
    delete this.offered[key];
    if (track) this.files[key] = hash;
    if (existing === undefined) {
      this.created.push(path);
      this.record("create", path);
      return "created";
    }
    this.updated.push(path);
    this.record("update", path);
    return "updated";
  }

  copyWorkflowDirs(profile) {
    const manager = toolingManager(profile);
    const present = new Set();
    const agents = shippedAgents();
    // After mergeOpencodeConfig, so the rules are those this run writes.
    this.opencodeRules = opencodeProjectRules(this.root, this.opencodeTarget);
    for (const problem of agentSettingProblems(profile?.agents, agents)) {
      this.notes.push(`project.json agents${problem.agent ? `.${problem.agent}` : ""}: ${problem.message} – ignored, the shipped value stays`);
    }
    for (const dir of WORKFLOW_DIRS) {
      const source = join(PKG, dir);
      if (!existsSync(source)) continue;
      for (const file of walk(source)) {
        const name = toPosix(relative(source, file));
        if (name.split("/").some((part) => SKIP.has(part))) continue;
        const key = relPosix(this.root, join(this.root, dir, name));
        if (key === NPM_LOCK && manager !== "npm") {
          this.dropNpmLock(manager);
          continue;
        }
        present.add(key);
        // settings.json and opencode.jsonc are merged, not replaced
        if (file === join(source, "settings.json") || file === join(source, "opencode.jsonc")) continue;
        this.put(join(this.root, dir, name), this.agentFile(profile, agents, key, read(file)));
      }
    }
    this.pruneObsolete(present);
  }

  /**
   * A Claude Code agent file with the `model` / `effort` the project sets in `agents`; an OpenCode agent file with
   * the project's restricting rules after its own (`guardAgent`), the drafter also with the project's glossary files;
   * any other file as it is.
   */
  agentFile(profile, agents, key, text) {
    if (key.startsWith(".opencode/agents/")) return opencodeAgent(key, text, profile, this.opencodeRules ?? opencodeProjectRules(this.root));
    const match = /^\.claude\/agents\/([^/]+)\.md$/.exec(key);
    if (!match) return text;
    const settings = validSettings(profile?.agents?.[match[1]], match[1], agents);
    return Object.keys(settings).length ? applyAgentSettings(text, settings) : text;
  }

  /** Removes the npm lock file an earlier run installed; one the project changed stays, and so does any other. */
  dropNpmLock(manager) {
    const known = this.manifest?.files?.[NPM_LOCK];
    if (known === undefined) return;
    const path = join(this.root, NPM_LOCK);
    if (existsSync(path)) {
      if (sha(read(path)) !== known) return;
      if (!this.dryRun) rmSync(path, { force: true });
      this.record("remove", path, `npm lock file – this project installs with ${manager}`);
    }
    delete this.files[NPM_LOCK];
    delete this.offered[NPM_LOCK];
  }

  /**
   * Removes the retired workflow files listed in OBSOLETE (e.g. the deleted corporate-roleplay agents).
   *
   * Only files recorded in the manifest are candidates, so project content and files from other tools are never
   * touched. A file the user edited is kept and reported as a conflict – unless `--force` is given, which backs it
   * up first. This is what makes a removed agent actually disappear from an existing installation on upgrade.
   */
  pruneObsolete(present) {
    for (const key of OBSOLETE) {
      if (present.has(key)) continue;
      this.deleted.delete(key);
      if (!(key in (this.manifest?.files ?? {}))) continue;

      const path = join(this.root, key);
      if (!existsSync(path)) {
        delete this.files[key];
        continue;
      }

      const known = this.manifest.files[key];
      const local = sha(read(path));
      if (local !== known && !this.force) {
        this.conflicts.push(key);
        this.record("conflict", path, "retired, but locally modified – kept");
        continue;
      }
      if (this.force) this.backup(path);
      if (!this.dryRun) rmSync(path, { force: true });
      delete this.files[key];
      delete this.offered[key];
      this.record("remove", path, "retired workflow file");
    }
  }

  mergeSettings() {
    const path = join(this.root, ".claude", "settings.json");
    const existing = readJson(path);
    // A file that is there but cannot be read – a comment, a trailing comma, a byte order mark – is never replaced:
    // writing our settings over it would drop the project's `deny` and `ask` rules.
    if (existsSync(path) && !(existing && typeof existing === "object" && !Array.isArray(existing))) {
      this.record("skip", path, "not plain JSON – left untouched");
      this.skipped.push(path);
      this.notes.push(
        ".claude/settings.json is not plain JSON and was left untouched, so your permission rules stay. The Kataster hooks " +
          "and allow rules are NOT wired up in Claude Code: fix the file and run upgrade again.",
      );
      return;
    }
    const base = existing ?? {};
    const permissions = base.permissions ?? {};
    const hooks = { ...(base.hooks ?? {}) };

    for (const [event, entries] of Object.entries(HOOK_EVENTS)) {
      const ours = JSON.stringify(entries);
      // Remove only the hooks this installer manages, by exact command. A project may add its own hook under
      // .claude/hooks/ as well – that one must survive an upgrade.
      const managed = new Set(
        entries.flatMap((entry) => (entry.hooks ?? []).map((hook) => hook.command)).filter(Boolean),
      );
      const foreign = (hooks[event] ?? [])
        .map((entry) => ({
          ...entry,
          hooks: (entry.hooks ?? []).filter((hook) => !managed.has(hook.command ?? "")),
        }))
        .filter((entry) => (entry.hooks ?? []).length > 0);
      hooks[event] = [...foreign, ...JSON.parse(ours)];
    }

    const merged = {
      ...base,
      $schema: "https://json.schemastore.org/claude-code-settings.json",
      permissions: {
        ...permissions,
        allow: mergeUnique(permissions.allow ?? [], ALLOW),
        deny: permissions.deny ?? [],
        ask: permissions.ask ?? [],
      },
      hooks,
    };
    this.put(path, `${JSON.stringify(merged, null, 2)}\n`, { merge: true });
  }

  mergeOpencodeConfig() {
    const path = join(this.root, ".opencode", "opencode.jsonc");
    const template = read(join(PKG, ".opencode", "opencode.jsonc"));
    const ours = parseJsonc(template) ?? {};
    // The configs OpenCode reads before this file: nothing written here may override what the project says there.
    const others = earlierConfigs(this.root);
    const unreadable = others.filter((c) => !c.config).map((c) => c.file);
    const earlier = rulesOf(others);
    if (unreadable.length) {
      // What it forbids is unknown, so no allow rule is added at all.
      earlier.unshift({ action: "shell", resource: "*", effect: "deny", file: unreadable.join(", "), unreadable: true });
    }
    const automations = others.some((c) => c.config && "automations" in c.config);

    if (!existsSync(path)) {
      const plan = planRules({ earlier, list: [], wanted: OPENCODE_ALLOW });
      let text = template;
      if (plan.held.length) {
        const list = plan.appended.map((rule) => `    ${inline(rule)}`).join(",\n");
        text = replaceValue(text, ["permissions"], list ? `[\n${list}\n  ]` : "[]");
      }
      // The project's own `automations` choice in another config stays the effective one.
      if (automations) {
        const theirs = others.filter((c) => c.config && "automations" in c.config).at(-1).config.automations;
        text = replaceValue(text, ["automations"], JSON.stringify(theirs));
      }
      this.reportRules(plan);
      this.opencodeTarget = text;
      this.put(path, text);
      return;
    }

    let text = read(path);
    let existing;
    try {
      existing = nodeValue(parseTree(text));
    } catch {
      existing = undefined;
    }
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      this.record("skip", path, "existing config is not plain JSON/JSONC – left untouched");
      this.skipped.push(path);
      return;
    }
    // The project's file is edited in place: our keys and rules are added where missing, everything else – comments,
    // order, formatting – stays as the project wrote it.
    // `automations: false` comes from ours unless the project set the key itself – an upgrade never turns them back on
    // or off against the project's choice.
    for (const [key, value] of Object.entries(ours)) {
      if (key === "permissions" || (key === "automations" && automations)) continue;
      text = addProperty(text, [], key, value);
    }
    const watcher = existing.watcher;
    if (watcher && typeof watcher === "object" && !Array.isArray(watcher)) {
      for (const [key, value] of Object.entries(ours.watcher ?? {})) text = addProperty(text, ["watcher"], key, value);
      if (Array.isArray(watcher.ignore)) {
        text = appendItems(text, ["watcher", "ignore"], (ours.watcher?.ignore ?? []).filter((g) => !watcher.ignore.includes(g)));
      }
    }
    // Permission rules never loosen the project's: where one of ours would override a `deny` (or, outside Kataster's
    // own scripts, an `ask`), it goes in front of that rule – the last match wins – or, when the rule stands in an
    // earlier file or key, is left out (lib: `permissions.mjs`). A `permissions` value that is not a list stays as is.
    if (existing.permissions === undefined || Array.isArray(existing.permissions)) {
      const legacy = fileRules({ tools: existing.tools, permission: existing.permission }).map((r) => ({ ...r, file: TARGET_CONFIG }));
      const list = (existing.permissions ?? []).map((r) => ({ ...r, file: TARGET_CONFIG }));
      const plan = planRules({ earlier: [...earlier, ...legacy], list, wanted: OPENCODE_ALLOW });
      if (existing.permissions === undefined) {
        if (plan.appended.length) text = addProperty(text, [], "permissions", plan.appended);
      } else {
        text = appendItems(text, ["permissions"], plan.appended);
        // From the back, so the indexes in front stay valid.
        for (const { index, rules } of [...plan.inserts].reverse()) text = insertItems(text, ["permissions"], index, rules);
      }
      this.reportRules(plan);
    }
    this.opencodeTarget = text;
    this.put(path, text, { merge: true });
  }

  /** Says which rules were held back, once per rule of the project that held them. */
  reportRules(plan) {
    const groups = new Map();
    for (const { rule, by, left } of plan.held) {
      const what = by.unreadable
        ? `${by.file} cannot be read`
        : `your \`${by.action} ${by.resource}\` ${by.effect} (${by.file})`;
      const key = `${what}\0${left}`;
      groups.set(key, { what, left, rules: [...(groups.get(key)?.rules ?? []), rule.resource] });
    }
    for (const { what, left, rules } of groups.values()) {
      const how = left ? "not added" : "added in front of it, where it wins";
      this.notes.push(`OpenCode: ${rules.length} Kataster allow rule(s) ${how}, because of ${what}: ${rules.join(", ")}`);
    }
  }

  /**
   * Writes the managed block of AGENTS.md, but never silently over an edit inside it: the manifest keeps the hash of
   * the block as last written. A manifest without one (before 0.10) cannot tell an edit from an older template, so
   * the previous block is saved before it is replaced.
   */
  mergeAgentsFile(profile) {
    const path = join(this.root, "AGENTS.md");
    const block = this.mode === "home" ? homeAgentsBlock() : this.mode === "data" ? dataAgentsBlock(profile, this.home) : agentsBlock(profile);
    const existing = existsSync(path) ? read(path) : "";
    const start = existing.indexOf(AGENTS_BEGIN);
    const stop = existing.indexOf(AGENTS_END);
    // Line endings are git's business (autocrlf), not an edit.
    const current = start !== -1 && stop > start
      ? existing.slice(start, stop + AGENTS_END.length).replaceAll("\r\n", "\n")
      : null;
    if (current !== null && current !== block) {
      const known = this.blocks["AGENTS.md"];
      if (known === undefined) this.saveBlock(current);
      else if (sha(current) !== known && !this.force) {
        this.conflicts.push("AGENTS.md (Kataster block)");
        this.record("conflict", path, "Kataster block edited locally – kept (use --force to overwrite)");
        return;
      }
    }
    const next = upsertBlock(existing, block, { begin: AGENTS_BEGIN, end: AGENTS_END });
    this.put(path, next, { merge: true });
    this.blocks["AGENTS.md"] = sha(block);
  }

  /** Copies a block that is about to be replaced – `backup()` would move the whole file away. */
  saveBlock(text) {
    if (this.dryRun) {
      this.replaced.push("the Kataster block in AGENTS.md would be replaced; the previous block would be saved in .kataster/backup/");
      return;
    }
    const target = join(this.root, ".kataster", "backup", timestamp(), "AGENTS.block.md");
    write(target, `${text}\n`);
    this.replaced.push(`the Kataster block in AGENTS.md was replaced; the previous block is in ${relPosix(this.root, target)}`);
  }

  copyDocsSkeleton(profile) {
    const source = join(PKG, "templates", "docs");
    if (!existsSync(source)) return;
    for (const file of walk(source)) {
      this.seed(join(this.root, "docs", relative(source, file)), () => render(read(file), profile));
    }
  }

  /**
   * Creates a skeleton file once. An existing one is project content and kept; a missing one that was seeded
   * before was deleted by the project and stays deleted unless `--restore` is given.
   */
  seed(target, content) {
    const key = relPosix(this.root, target);
    this.shipped.add(key);
    if (existsSync(target)) {
      this.seeded.add(key);
      this.deleted.delete(key);
      this.record("keep", target);
      return "kept";
    }
    const known = this.seeded.has(key) || this.deleted.has(key) || this.legacySeeded;
    if (known && !this.restore) return this.keepDeleted(target);
    this.deleted.delete(key);
    this.seeded.add(key);
    return this.put(target, content(), { track: false });
  }

  putContext(profile) {
    const path = join(this.root, "CONTEXT.md");
    if (existsSync(path)) {
      this.record("keep", path);
      return;
    }
    this.put(path, render(read(join(PKG, "templates", "CONTEXT.md")), profile), { track: false });
  }

  /**
   * Claude Code's entry file: an import of AGENTS.md, so the rules live in one place.
   *
   * A repository often already has a CLAUDE.md with house rules. Claude Code then reads that file and does not
   * read AGENTS.md, so the import has to be added – without touching the existing content.
   */
  putClaudeMd(profile) {
    const path = join(this.root, "CLAUDE.md");
    const existing = existsSync(path) ? read(path) : undefined;
    if (existing === undefined) {
      this.put(path, `# ${profile.name ?? "Project"}\n\n@AGENTS.md\n`, { track: false });
      return;
    }
    if (existing.includes("@AGENTS.md")) {
      this.record("keep", path, "already imports AGENTS.md");
      return;
    }
    const block = `${CLAUDE_BEGIN}\n@AGENTS.md\n${CLAUDE_END}`;
    const start = existing.indexOf(CLAUDE_BEGIN);
    const stop = existing.indexOf(CLAUDE_END);
    const next = start !== -1 && stop > start
      ? `${existing.slice(0, start)}${block}${existing.slice(stop + CLAUDE_END.length)}`
      : `${block}\n\n${existing}`;
    this.put(path, next, { merge: true, track: false });
  }

  putProfile(profile) {
    const path = join(this.root, ".claude", "project.json");
    if (existsSync(path)) {
      this.record("keep", path, "existing project profile");
      return false;
    }
    this.put(path, `${JSON.stringify(profile, null, 2)}\n`, { track: false });
    return true;
  }

  putConventions(profile) {
    const path = join(this.root, "docs", "engineering", "conventions.md");
    this.seed(path, () => render(read(join(PKG, "templates", "conventions.md")), profile));
  }

  /** Adds the entries Kataster needs; it never removes a line. */
  updateGitignore(profile = {}) {
    const path = join(this.root, ".gitignore");
    // A data repository installs no tooling dependencies.
    const entries = [...(this.mode === "data" ? [] : [".claude/node_modules/"]), ".claude/state/", ".kataster/"];
    for (const { key, dir } of ARTIFACT_DIRS) if (profile.artifacts?.[key] === false) entries.push(`${dir}/`);
    const original = existsSync(path) ? read(path) : "";
    // An installation from before the rename still lists the old state directory.
    const existing = original.replace(/^\.laguardia\/$/m, ".kataster/");
    const missing = entries.filter((e) => !existing.split("\n").map((l) => l.trim()).includes(e));
    if (!missing.length && existing === original) return;
    const next = missing.length
      ? `${existing.trimEnd()}${existing.trim() ? "\n" : ""}\n# Kataster\n${missing.join("\n")}\n`
      : existing;
    this.put(path, next, { merge: true, track: false });
  }

  writeManifest() {
    if (this.dryRun) return;
    writeJson(this.manifestPath, {
      tool: "kataster",
      version: VERSION,
      ...(this.mode === "project" ? {} : { mode: this.mode }),
      ...(this.mode === "data" && this.home ? { home: this.home } : {}),
      installedAt: new Date().toISOString(),
      files: Object.fromEntries(Object.entries(this.files).sort(([a], [b]) => a.localeCompare(b))),
      blocks: this.blocks,
      offered: Object.fromEntries(Object.entries(this.offered).sort(([a], [b]) => a.localeCompare(b))),
      seeded: [...this.seeded].sort(),
      // Only paths the payload still ships: a file the toolkit retired is no longer the installer's to remember.
      deleted: [...this.deleted].filter((key) => this.shipped.has(key)).sort(),
    });
  }

  installToolingDependencies(profile) {
    if (this.dryRun) return { ok: true, skipped: true };
    if (!existsSync(join(this.root, ".claude", "package.json"))) return { ok: true, skipped: true };
    const { command, args } = toolingInstall(toolingManager(profile), { lockfile: existsSync(join(this.root, NPM_LOCK)) });
    const r = spawnSync(command, args, { cwd: this.root, stdio: "ignore" });
    // `error`: the package manager is not installed.
    return { ok: !r.error && r.status === 0, skipped: false };
  }

  summary() {
    return {
      root: this.root,
      created: this.created.length,
      updated: this.updated.length,
      conflicts: this.conflicts,
      staleConflicts: this.staleConflicts,
      replaced: this.replaced,
      notes: this.notes,
      keptDeleted: this.keptDeleted,
      actions: this.actions,
    };
  }
}

export function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.isFile()) out.push(path);
  }
  return out.sort();
}

/** How the profile keeps review files and story metrics: committed, or local (git ignores them). */
function artifactRules(profile) {
  const metrics = profile.artifacts?.commitMetrics === false
    ? "`docs/stories/metrics/`; it stays local (git ignores it) – never commit it, never git add -f."
    : "`docs/stories/metrics/`, commit it with the work.";
  const reviews = profile.artifacts?.commitReviews === false
    ? `Review files in \`docs/reviews/\` stay local (git ignores them) – never commit them, never git add -f; the
  pull request carries the findings as text.`
    : "Review files in `docs/reviews/` are committed with the story.";
  return { metrics, reviews };
}

const NEVER_GUESS = "- **Never guess:** unclear → a hotspot (`HS-n`) or `[OPEN]` plus a row in `OPEN_QUESTIONS.md`.";
const LANGUAGE = `- **Language:** domain terms exactly as in \`CONTEXT.md\`; UI words from its \`_UI (<lang>)_\` lines. Write docs, stories
  and ADRs in \`languages.artifacts\` (the templates are English – translate as you fill them). Frontmatter, the markers in \`docs/workflow.md\`, Gherkin keywords and IDs stay as in
  the template.`;
const ADRS = "- **ADRs:** new ones are `proposed`; only the user sets `accepted`. A `done` story is never reopened.";

/**
 * The rules of the workflow, from *Never guess* on. `repo` goes after every script path: empty in a project with the
 * tooling, ` --repo <project>` in a home installation.
 */
function workflowRules({ repo = "", reviews, metrics }) {
  return `${NEVER_GUESS}
- **Checks:** \`docs/engineering/checks.yaml\`, \`docs/architecture/boundaries.yaml\` (only new violations fail).
${LANGUAGE}
- **1-command rule:** one story = one command + its events on one aggregate, at most 4 Gherkin scenarios
  (\`type: domain\`); UI tweaks, refactors, dependencies and setup are \`type: chore\` or \`task\` (fast lane).
- **Spec gate:** \`node .claude/skills/user-stories/scripts/lint-story.ts${repo} <file>\` must be green; then the story is
  \`ready-for-human-review\`, and only the user approves \`ready\`.
- **Traceability:** every domain scenario has a test titled \`ST-NNN: <scenario title>\`; domain IDs come from
  \`docs/domain/events.yaml\`.
${ADRS}
- **Reviews:** \`code-reviewer\` and \`acceptance-tester\` report findings and never create stories.
  ${reviews}
- **Workflows:** \`/implement\` (\`--worker\`: \`story-worker\`), \`/marathon\`, \`/research\`, \`/feature\` – the skill of that
  name holds the rules. \`marathon.json\` changes only through \`marathon-state.ts\`.
- **Query:** \`node .claude/skills/domain-model/scripts/q.ts${repo} <ID|command>\` – read a file whole only to edit it.
- **Gate:** \`node .claude/skills/implement/scripts/verify.ts${repo}\`.
- **Metrics:** skills mark phases with \`story-metrics.ts mark\` (skill \`metrics\`); never edit
  ${metrics}`;
}

export function agentsBlock(profile) {
  return `${AGENTS_BEGIN}
## ${profile.name} – agent workflow (Kataster)

Skills live in \`.claude/skills/\`, the OpenCode wiring in \`.opencode/\`.

- **Profile:** \`.claude/project.json\` – stack, languages, commands, backlog backend (with a tracker \`docs/stories/\` is the mirror, \`/backlog\` syncs). Read it before assuming anything.
- **Map:** \`docs/workflow.md\` – sources of truth, commands, phases, rules. Read it when unsure where something belongs.
- **Repo map (brownfield):** \`docs/architecture/repo-map.md\` – packages, edges, adopted slices.
- **Start:** greenfield → \`/bootstrap\`, existing code → \`/adopt\`.
${workflowRules(artifactRules(profile))}
${AGENTS_END}`;
}

/**
 * The block of a home installation (`init --home`): the tooling without a project of its own. The rules are the
 * project block's; every script names the project with `--repo`, and the project's own block and profile come first.
 */
export function homeAgentsBlock() {
  return `${AGENTS_BEGIN}
## Kataster home installation – agent workflow

This repository holds the Kataster tooling – skills in \`.claude/skills/\`, the OpenCode wiring in \`.opencode/\` – and no
project. Each project lives in its own repository with its data only: \`.claude/project.json\`, \`CONTEXT.md\`, \`docs/\`.

- **Project:** ask which one unless the user named it. Every Kataster script takes it as \`--repo <project>\`
  (or \`KATASTER_REPO\`); \`docs/…\`, \`CONTEXT.md\` and \`.claude/project.json\` below are the project's files.
- **Read first:** the Kataster block in the project's \`AGENTS.md\`, then its \`.claude/project.json\` and \`docs/workflow.md\`.
${workflowRules({
    repo: " --repo <project>",
    reviews: "Whether review files are committed: \`artifacts\` in the project's profile.",
    metrics: "\`docs/stories/metrics/\`; whether it is committed: \`artifacts\` in the project's profile.",
  })}
${AGENTS_END}`;
}

/**
 * The block of a project that keeps only its data (`init --data`): where the tooling is, and the rules that hold for
 * anyone editing the data here. `home` is the home repository relative to the project, or null when unknown.
 */
export function dataAgentsBlock(profile, home) {
  const { metrics, reviews } = artifactRules(profile);
  const where = home ? ` (\`${home}\` from here, where it was set up)` : "";
  return `${AGENTS_BEGIN}
## ${profile.name} – project data (Kataster)

This repository holds only the Kataster data of the project: \`.claude/project.json\`, \`CONTEXT.md\`, \`docs/\`. The
workflow – skills, agents, hooks, scripts – is installed in a home repository${where}. Work on this project from a
session there: every Kataster script takes this repository as \`--repo <path>\` (or \`KATASTER_REPO\`), and
\`kataster doctor --repo <path>\` checks it.

- **Profile:** \`.claude/project.json\` – stack, languages, commands, backlog backend. Read it before assuming anything.
- **Map:** \`docs/workflow.md\` – sources of truth, commands, phases, rules.
${NEVER_GUESS}
${LANGUAGE}
${ADRS}
- **Reviews:** ${reviews}
- **Metrics:** never edit ${metrics}
${AGENTS_END}`;
}

export function render(text, profile = {}) {
  return text
    .replaceAll("{{project}}", profile.name ?? "this project")
    .replaceAll("{{uiLanguage}}", profile.languages?.ui ?? "en")
    .replaceAll("{{artifacts}}", profile.languages?.artifacts ?? "en");
}

export function createInstaller(root, options) {
  return new Installer(root, options);
}

export { PKG, AGENTS_BEGIN, AGENTS_END, ALLOW, OPENCODE_ALLOW };

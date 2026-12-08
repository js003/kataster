/**
 * Project profile and backlog configuration.
 *
 * `.claude/project.json` is the only place for project facts. The backlog section says where stories live:
 *
 *   local   – `docs/stories/` is the backlog (the default, no tracker)
 *   github  – GitHub Issues are the source of truth, `docs/stories/` is the local mirror
 *   jira    – Jira is the source of truth, `docs/stories/` is the local mirror
 *
 * Only runtime dependency: Node >= 22.18 (type stripping). No imports from discovery.ts – that would create a
 * cycle, because discovery.ts reads the backlog configuration to validate mirrored stories.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export { ROOT } from "./root.ts";
import { ROOT } from "./root.ts";

export type BacklogProvider = "local" | "github" | "jira";

export interface GitHubConfig {
  /** `owner/name`; empty means "the repository gh is run in". */
  repo: string;
  /** Prefix of the labels the sync manages (`kataster-status-ready`, `kataster-priority-must`, …). */
  labelPrefix: string;
}

export interface JiraConfig {
  /** Name of the MCP server as configured in the harness, normally `mcp-atlassian`. */
  mcpServer: string;
  /** Jira project key, e.g. `PROJ`. */
  project: string;
  /** Issue type used for stories, e.g. `Story`, `Task` or `Bug`. */
  issueType: string;
  labelPrefix: string;
  /** Local workflow status → Jira status name. Must match the project's workflow. */
  statusMap: Record<string, string>;
  /** Local MoSCoW priority → Jira priority name. */
  priorityMap: Record<string, string>;
}

export interface BacklogConfig {
  provider: BacklogProvider;
  github: GitHubConfig;
  jira: JiraConfig;
}

export interface ResearchGateConfig {
  /** Story risks that require at least one `sources:` entry before `ready-for-human-review`. */
  risk: string[];
  /** Story labels that require a source; a label matches exactly or by prefix (`security` matches `security:oauth`). */
  labels: string[];
}

export interface ResearchConfig {
  /** Months a research file stays valid; used when a file is written or refreshed. */
  expiryMonths: number;
  gate: ResearchGateConfig;
}

export const DEFAULT_RESEARCH_CONFIG: ResearchConfig = {
  expiryMonths: 12,
  gate: {
    risk: ["high"],
    labels: ["security", "auth", "payment", "privacy"],
  },
};

export const DEFAULT_LABEL_PREFIX = "kataster";

export const DEFAULT_STATUS_MAP: Record<string, string> = {
  draft: "To Do",
  review: "In Review",
  "ready-for-human-review": "Ready for Review",
  ready: "Ready",
  "in-progress": "In Progress",
  done: "Done",
  superseded: "Won't Do",
};

export const DEFAULT_PRIORITY_MAP: Record<string, string> = {
  must: "Highest",
  should: "High",
  could: "Medium",
  wont: "Lowest",
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Obj = Record<string, any>;

/** The project profile, or an empty object when it is missing or unreadable. */
export function loadProfile(): Obj {
  try {
    const data = JSON.parse(readFileSync(join(ROOT, ".claude", "project.json"), "utf8"));
    return data !== null && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function provider(value: unknown): BacklogProvider {
  return value === "github" || value === "jira" ? value : "local";
}

function str(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function map(value: unknown, fallback: Record<string, string>): Record<string, string> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? { ...fallback, ...(value as Record<string, string>) }
    : { ...fallback };
}

function stringList(value: unknown, fallback: string[], lowercase = false): string[] {
  if (!Array.isArray(value)) return [...fallback];
  const out = value
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean)
    .map((v) => (lowercase ? v.toLowerCase() : v));
  return [...new Set(out)];
}

/**
 * Reads `.claude/project.json` → `research`. Profiles from before 0.6 have no block and get the defaults, so an
 * upgrade does not change the gate. An explicit empty list turns that part of the gate off.
 */
export function loadResearchConfig(): ResearchConfig {
  const raw = (loadProfile().research ?? {}) as Obj;
  const gate = (raw.gate ?? {}) as Obj;
  const months = Number(raw.expiryMonths);
  return {
    expiryMonths: Number.isFinite(months) && months > 0 ? months : DEFAULT_RESEARCH_CONFIG.expiryMonths,
    gate: {
      risk: stringList(gate.risk, DEFAULT_RESEARCH_CONFIG.gate.risk, true),
      labels: stringList(gate.labels, DEFAULT_RESEARCH_CONFIG.gate.labels, true),
    },
  };
}

export interface ArtifactsConfig {
  /** `docs/reviews/` is committed; `false`: it stays local, git ignores it. */
  commitReviews: boolean;
  /** `docs/stories/metrics/` is committed; `false`: it stays local, git ignores it. */
  commitMetrics: boolean;
}

/** Reads `.claude/project.json` → `artifacts`. Only an explicit `false` turns committing off. */
export function loadArtifactsConfig(): ArtifactsConfig {
  const raw = (loadProfile().artifacts ?? {}) as Obj;
  return { commitReviews: raw.commitReviews !== false, commitMetrics: raw.commitMetrics !== false };
}

export const DEFAULT_STORY_BRANCH = "{story}";

/**
 * A branch template: `{story}` exactly once, otherwise only letters, digits and `. _ / -`, without `..`, `//`, a
 * leading `/` or `-`, a trailing `/`, or what git refuses in a ref name: a path part that starts with `.` or ends
 * with `.lock`, and a trailing `.`. `kataster doctor` has a copy of this rule (`src/cli.mjs`).
 */
function validStoryBranch(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const parts = raw.split("{story}");
  return parts.length === 2 && parts.every((p) => /^[A-Za-z0-9._/-]*$/.test(p)) && !/\.\.|\/\/|^[/.-]|\/\.|\.lock(\/|$)|[/.]$/.test(raw);
}

/** Reads `.claude/project.json` → `repo.storyBranch`; the default when it is not set or not valid. */
export function storyBranchPattern(profile: Obj = loadProfile()): string {
  const raw = profile.repo?.storyBranch;
  return validStoryBranch(raw) ? raw : DEFAULT_STORY_BRANCH;
}

/** `repo.storyBranch` as written when it is set and not valid, otherwise null. */
export function invalidStoryBranch(profile: Obj = loadProfile()): unknown {
  const raw = profile.repo?.storyBranch;
  return raw === undefined || raw === null || validStoryBranch(raw) ? null : raw;
}

/**
 * Packages and concepts an adopt marathon leaves out (`.claude/project.json` → `adopt.skip`): repository paths or
 * globs of a package, or concept names. Infrastructure without domain language – a logging or config package – would
 * otherwise be drafted first, since everything depends on it.
 */
export function adoptSkip(profile: Obj = loadProfile()): { skip: string[]; invalid: unknown[] } {
  const adopt = profile.adopt;
  const raw = adopt !== null && typeof adopt === "object" && !Array.isArray(adopt) ? (adopt as Obj).skip : undefined;
  if (raw === undefined || raw === null) return { skip: [], invalid: [] };
  const list = Array.isArray(raw) ? raw : [raw];
  const valid = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
  return { skip: list.filter(valid).map((value) => value.trim()), invalid: list.filter((value) => !valid(value)) };
}

export const DEFAULT_GLOSSARY = ["CONTEXT.md"];

/** A glossary path stays inside the repository: relative, no `..` part, no drive or `~`. */
function validGlossaryPath(entry: string): boolean {
  return !/^([/\\~]|[A-Za-z]:)/.test(entry) && !entry.split(/[/\\]/).includes("..");
}

/** `glossary` as written, as a list of strings (a single string is a list of one). */
function glossaryEntriesOf(profile: Obj): string[] {
  const raw = profile.glossary;
  return stringList(Array.isArray(raw) ? raw : raw === undefined || raw === null ? [] : [raw], []);
}

/**
 * The glossary files (`.claude/project.json` → `glossary`, paths relative to the repository root): the pack and the
 * language check read every one of them in the `**Term**:` format of `CONTEXT.md`. Not set, empty or without a valid
 * path means `["CONTEXT.md"]`, which is what every version before this key read. A project that keeps its product
 * glossary elsewhere lists both: `["CONTEXT.md", "docs/glossary.md"]`.
 */
export function glossaryPaths(profile: Obj = loadProfile()): string[] {
  const valid = glossaryEntriesOf(profile).filter(validGlossaryPath);
  return valid.length ? valid : [...DEFAULT_GLOSSARY];
}

/** `glossary` entries that are not a path inside the repository; `kataster doctor` reports them. */
export function invalidGlossaryPaths(profile: Obj = loadProfile()): string[] {
  const raw = profile.glossary;
  const nonStrings = Array.isArray(raw) ? raw.filter((v) => typeof v !== "string" || !v.trim()).map((v) => JSON.stringify(v)) : [];
  return [...glossaryEntriesOf(profile).filter((p) => !validGlossaryPath(p)), ...nonStrings];
}

/** A story sentence form: the pattern the linter checks and the form it names in an error. */
export interface SentenceForm {
  pattern: RegExp;
  form: string;
}

/**
 * Built-in story sentence forms per artifact language. English is always accepted, so a project that switches its
 * artifact language keeps its older stories valid. Gherkin keywords and section headings stay English.
 */
const SENTENCE_FORMS: Record<string, SentenceForm> = {
  en: {
    pattern: /\bAs an?\b.+?\bI want\b.+?\b(so that|in order to)\b/is,
    form: "As a <role>, I want <goal>, so that <benefit>",
  },
  de: {
    pattern: /\bAls\b.+?\b(?:möchte|will)\s+ich\b.+?(?:\bdamit\b|\bsodass\b|\bso\s+dass\b|\bum\b.+?\bzu\b)/is,
    form: "Als <Rolle> möchte ich <Ziel>, damit <Nutzen>",
  },
};

/** `stories.sentencePattern` as a list – it may be a single string. */
function customPatterns(profile: Obj): string[] {
  const raw = profile.stories?.sentencePattern;
  return stringList(Array.isArray(raw) ? raw : [raw], []);
}

/**
 * The accepted story sentence forms: the one for `languages.artifacts` (when built in), English, and any custom
 * regular expression from `stories.sentencePattern` (a string or a list, matched case-insensitively). The first form
 * is the one an error names. An invalid custom pattern is skipped here and reported by `invalidSentencePatterns`.
 */
export function storySentenceForms(profile: Obj = loadProfile()): SentenceForm[] {
  const lang = String(profile.languages?.artifacts ?? "en").toLowerCase().split(/[-_]/)[0];
  const forms: SentenceForm[] = [];
  for (const source of customPatterns(profile)) {
    try {
      forms.push({ pattern: new RegExp(source, "is"), form: source });
    } catch {
      // reported by invalidSentencePatterns
    }
  }
  if (SENTENCE_FORMS[lang]) forms.unshift(SENTENCE_FORMS[lang]);
  if (lang !== "en") forms.push(SENTENCE_FORMS.en);
  return forms.length ? forms : [SENTENCE_FORMS.en];
}

/** Custom `stories.sentencePattern` entries that are not valid regular expressions. */
export function invalidSentencePatterns(profile: Obj = loadProfile()): string[] {
  return customPatterns(profile).filter((source) => {
    try {
      new RegExp(source, "is");
      return false;
    } catch {
      return true;
    }
  });
}

/** Reads `.claude/project.json` → `backlog`. Missing values fall back to the local provider. */
export function loadBacklogConfig(): BacklogConfig {
  const raw = (loadProfile().backlog ?? {}) as Obj;
  const github = (raw.github ?? {}) as Obj;
  const jira = (raw.jira ?? {}) as Obj;
  return {
    provider: provider(raw.provider),
    github: {
      repo: str(github.repo, ""),
      labelPrefix: str(github.labelPrefix, DEFAULT_LABEL_PREFIX),
    },
    jira: {
      mcpServer: str(jira.mcpServer, "mcp-atlassian"),
      project: str(jira.project, ""),
      issueType: str(jira.issueType, "Story"),
      labelPrefix: str(jira.labelPrefix, DEFAULT_LABEL_PREFIX),
      statusMap: map(jira.statusMap, DEFAULT_STATUS_MAP),
      priorityMap: map(jira.priorityMap, DEFAULT_PRIORITY_MAP),
    },
  };
}

/** Prefix used by the active provider's managed labels. */
export function labelPrefix(cfg: BacklogConfig): string {
  return cfg.provider === "jira" ? cfg.jira.labelPrefix : cfg.github.labelPrefix;
}

/** A label the sync owns; stories may not use it themselves. */
export function isManagedLabel(label: string, prefix: string): boolean {
  return label === prefix || label.startsWith(`${prefix}-`);
}

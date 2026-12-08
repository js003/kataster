/**
 * PostToolUse hook (Read|Write|Edit|MultiEdit|NotebookEdit): the instructions of a project in another repository.
 *
 * Claude Code loads the session's own repository by itself – `CLAUDE.md` (nested ones on demand) and the path rules
 * in `.claude/rules/`. A file in another repository gets none of that. When Kataster is installed in a home
 * repository and a file of another Kataster project is read or written, this hook attaches what the session would
 * have seen working in that repository:
 *
 *   - every `AGENTS.md` from the project root down to the file's directory (root first),
 *   - the project's `.claude/rules/*.md` whose `paths` match the file (`matchingRules`, the same as `path-rules.ts`).
 *
 * The session's own repository and a file outside every Kataster project (`project === null`) get nothing – the
 * behaviour without a home repository is unchanged. A file is attached once per session and again only when its
 * content changed; the hashes live in `.claude/state/project-context/<session>.json`, and a compaction or `/clear`
 * (SessionStart `compact|clear`) forgets them, because the context they went into is gone. A file longer than what
 * is left of the budget is named instead of attached. Never blocks a tool call.
 *
 * Claude Code only: OpenCode attaches the path rules of its own directory through `path-rules.ts` in the plugin.
 */
// First import: it picks the file's project before any lib fixes ROOT (see lib/hook-input.ts).
import { filePath, input, project } from "../lib/hook-input.ts";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { matchingRules } from "../lib/architecture.ts";
import { TOOL_ROOT } from "../lib/root.ts";

/** Characters attached per tool call; Claude Code shortens a longer hook output. */
const BUDGET = 9_000;
/** Seen-files of sessions untouched for this long are removed. */
const STALE_MS = 14 * 24 * 60 * 60 * 1000;
const STATE_DIR = join(TOOL_ROOT, ".claude", "state", "project-context");

const session = typeof input?.session_id === "string" ? input.session_id.replace(/[^A-Za-z0-9_-]/g, "") : "";
const seenFile = session ? join(STATE_DIR, `${session}.json`) : null;

try {
  if (input?.hook_event_name === "SessionStart") {
    // Compacted or cleared: what was attached before is no longer in the context.
    if (seenFile) rmSync(seenFile, { force: true });
    process.exit(0);
  }
  if (!filePath || project === null || project === TOOL_ROOT) process.exit(0);
  attach(project, filePath);
} catch {
  // context is guidance – it never breaks a tool call
}
process.exit(0);

function attach(root: string, file: string): void {
  const relFile = relative(root, real(file)).split(sep).join("/");
  if (!relFile || relFile.startsWith("../")) return;

  const candidates: { path: string; title: string; text: string }[] = [];
  const dirs = relFile.split("/").slice(0, -1);
  for (let depth = 0; depth <= dirs.length; depth += 1) {
    const relDir = dirs.slice(0, depth).join("/");
    const path = join(root, relDir, "AGENTS.md");
    if (!existsSync(path)) continue;
    candidates.push({ path, title: relDir ? `${relDir}/AGENTS.md` : "AGENTS.md", text: readFileSync(path, "utf8").trim() });
  }
  for (const rule of matchingRules(root, [relFile])) {
    candidates.push({ path: join(root, rule.path), title: rule.path, text: rule.value });
  }
  if (!candidates.length) return;

  const seen = readSeen();
  const parts: string[] = [];
  const named: string[] = [];
  let left = BUDGET;
  for (const candidate of candidates) {
    const hash = createHash("sha256").update(candidate.text).digest("hex").slice(0, 16);
    if (seen[candidate.path] === hash) continue;
    seen[candidate.path] = hash;
    const block = `── ${candidate.title} ──\n${candidate.text}`;
    if (block.length <= left) {
      parts.push(block);
      left -= block.length;
    } else named.push(`- ${candidate.path}`);
  }
  if (!parts.length && !named.length) return;

  const text = [
    `Instructions of the project ${root} for ${relFile} – it lies outside this session's repository, so they are not loaded otherwise:`,
    ...parts,
    ...(named.length ? [`Too long to attach – read before changing files there:\n${named.join("\n")}`] : []),
  ].join("\n\n");
  writeSeen(seen);
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: typeof input?.hook_event_name === "string" ? input.hook_event_name : "PostToolUse",
        additionalContext: text,
      },
    }),
  );
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(real(parent), path.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
  }
}

function readSeen(): Record<string, string> {
  if (!seenFile) return {};
  try {
    const data: unknown = JSON.parse(readFileSync(seenFile, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function writeSeen(seen: Record<string, string>): void {
  if (!seenFile) return;
  try {
    const fresh = !existsSync(seenFile);
    mkdirSync(STATE_DIR, { recursive: true });
    const tmp = `${seenFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(seen), "utf8");
    renameSync(tmp, seenFile);
    if (fresh) prune();
  } catch {
    // without the record a file is attached again – never worse than that
  }
}

function prune(): void {
  const now = Date.now();
  for (const name of readdirSync(STATE_DIR)) {
    const path = join(STATE_DIR, name);
    try {
      if (now - statSync(path).mtimeMs > STALE_MS) rmSync(path, { force: true });
    } catch {
      // gone already
    }
  }
}

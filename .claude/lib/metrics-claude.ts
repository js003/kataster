/**
 * Claude Code adapter for the story metrics.
 *
 * Sources (verified against Claude Code 2.1.x):
 *   - main session:  `~/.claude/projects/<project>/<session>.jsonl` (the hooks' `transcript_path`)
 *   - subagents:     `<session>/subagents/agent-<id>.jsonl` next to it, with `agent-<id>.meta.json`
 *                    (`agentType`, `toolUseId` – the Agent call that started it, in the parent's transcript)
 *
 * Usage lives on `type: "assistant"` lines in `message.usage`. One API response is written as several lines (one per
 * content block) that repeat the same `message.id` and usage – they are merged by id, taking the largest value per
 * field, so a response is counted once. `output_tokens` already contains the thinking tokens
 * (`output_tokens_details.thinking_tokens` is a breakdown, never larger); `cache_creation_input_tokens` contains the
 * 1-hour part (`cache_creation.ephemeral_1h_input_tokens`).
 *
 * Waits for the user:
 *   - a question: `AskUserQuestion` tool_use → its tool_result
 *   - the end of a turn: the last assistant/system line → the next line the user typed (not a tool_result, not meta)
 *   - a permission prompt: the `PermissionRequest` hook logs `permission.asked`; it ends at the next transcript line
 *
 * Content (the run export, `record`): the same lines, read once more for what they say. A `text` or `thinking`
 * block is one line, written when the block is complete – it started at the previous line of the conversation. A
 * `tool_use` block runs until the `tool_result` with its id; that line's `toolUseResult` carries the hunks of an
 * edit (`structuredPatch`) and the id of a started subagent (`agentId`). Every line names the harness `version` and
 * the working directory (`cwd`).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Adapter, FileChange, Interval, RecordedStream, Step, Tokens, UsageMessage, WaitEvent, WaitReason } from "./metrics.ts";
import { contentDiff, eventWaits, hunkDiff, streamKey } from "./metrics.ts";

type Line = Record<string, any>;

function readLines(path: string): Line[] {
  const out: Line[] = [];
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    try {
      out.push(JSON.parse(raw) as Line);
    } catch {
      // the last line may be half-written while the session runs
    }
  }
  return out;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Normalised tokens of one `message.usage`. */
export function claudeTokens(usage: Line): Tokens {
  const thinking = num(usage.output_tokens_details?.thinking_tokens);
  const output = num(usage.output_tokens);
  return {
    input: num(usage.input_tokens),
    output,
    reasoning: Math.min(thinking, output),
    cacheRead: num(usage.cache_read_input_tokens),
    cacheWrite: num(usage.cache_creation_input_tokens),
    cacheWrite1h: Math.min(num(usage.cache_creation?.ephemeral_1h_input_tokens), num(usage.cache_creation_input_tokens)),
  };
}

const maxTokens = (a: Tokens, b: Tokens): Tokens => ({
  input: Math.max(a.input, b.input),
  output: Math.max(a.output, b.output),
  reasoning: Math.max(a.reasoning, b.reasoning),
  cacheRead: Math.max(a.cacheRead, b.cacheRead),
  cacheWrite: Math.max(a.cacheWrite, b.cacheWrite),
  cacheWrite1h: Math.max(a.cacheWrite1h, b.cacheWrite1h),
});

const isToolResult = (content: unknown): boolean => Array.isArray(content) && content.some((b) => b?.type === "tool_result");

/** A line the user produced: a prompt or a local command – not a tool result, not injected meta text. */
function isUserInput(line: Line): boolean {
  if (line.type !== "user" || line.isMeta === true || line.isCompactSummary === true) return false;
  const content = line.message?.content;
  if (isToolResult(content)) return false;
  return typeof content === "string" ? content.trim() !== "" : Array.isArray(content) && content.length > 0;
}

/** The text of a content block list: text blocks joined, an image as a placeholder. */
function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : b?.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n");
}

/**
 * What the user typed, without what the harness wrapped around it: injected reminders are dropped, a slash command
 * reads `/name args`, pasted text loses its tags. Empty for the output of a local command, for notifications and for
 * the note an interruption leaves.
 */
export function promptText(content: unknown): string {
  const text = blockText(content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
  if (/^<(?:local-command-stdout|local-command-caveat|task-notification)\b/.test(text) || /^\[Request interrupted by user/.test(text)) return "";
  const command = /<command-name>([\s\S]*?)<\/command-name>/.exec(text);
  if (command) return `${command[1].trim()} ${(/<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1] ?? "").trim()}`.trim();
  return text.replace(/<\/?pasted_content\b[^>]*>/g, "").trim();
}

/** The file an edit tool changed, from the `toolUseResult` of its result line. */
function fileChanges(result: unknown): FileChange[] {
  const r = (result && typeof result === "object" ? result : {}) as Line;
  if (typeof r.filePath !== "string" || !Array.isArray(r.structuredPatch)) return [];
  if (r.structuredPatch.length) {
    const hunks = (r.structuredPatch as Line[]).flatMap((h) => [`@@ -${num(h.oldStart)},${num(h.oldLines)} +${num(h.newStart)},${num(h.newLines)} @@`, ...(Array.isArray(h.lines) ? h.lines.map(String) : [])]);
    return [{ path: r.filePath, operation: "edit", diff: hunkDiff(r.filePath, hunks) }];
  }
  if (r.type === "create" && typeof r.content === "string") return [{ path: r.filePath, operation: "create", diff: contentDiff(r.filePath, r.content, true) }];
  return [];
}

type ToolStep = Extract<Step, { kind: "tool" }>;
interface ToolResult {
  ts: number;
  block: Line;
  detail: Line | null;
}

/** A tool call gets its result: when it came back, what the model saw, and what it changed. */
function settle(step: ToolStep, result: ToolResult): void {
  step.end = Math.max(result.ts, step.ts);
  step.error = result.block.is_error === true;
  step.output = blockText(result.block.content);
  if (!result.detail) return;
  if (!step.error) step.changes = fileChanges(result.detail);
  if (typeof result.detail.agentId === "string") step.child = result.detail.agentId;
}

interface Parsed {
  messages: UsageMessage[];
  waits: Interval[];
  activity: number[];
  toolUseIds: Set<string>;
  /** Content mode only – empty otherwise. */
  steps: Step[];
  waitsBy: { reason: WaitReason; span: Interval }[];
  version: string | null;
  directories: string[];
}

/** `content`: also collect what the lines say (`steps`) – the run export; the metrics need the numbers only. */
export function parseTranscript(path: string, content = false): Parsed {
  const lines = readLines(path).filter((l) => typeof l.timestamp === "string");
  lines.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const byId = new Map<string, UsageMessage>();
  const asks = new Map<string, number>();
  const waitsBy: Parsed["waitsBy"] = [];
  const toolUseIds = new Set<string>();
  const activity: number[] = [];
  const steps: Step[] = [];
  const open = new Map<string, ToolStep>();
  // The line of a fast tool's result can carry an earlier time than the line of its call (the call's line is
  // written when the whole response is there) – sorted by time, the result then comes first.
  const early = new Map<string, ToolResult>();
  const directories = new Set<string>();
  let version: string | null = null;
  let lastAgent: number | null = null;
  /** Time of the previous line of the conversation – when the block of the next assistant line started. */
  let previous: number | null = null;

  for (const line of lines) {
    const ts = Date.parse(line.timestamp);
    if (!Number.isFinite(ts)) continue;
    activity.push(ts);
    if (typeof line.version === "string" && line.version) version = line.version;
    if (typeof line.cwd === "string" && line.cwd) directories.add(line.cwd);
    if (line.type === "assistant") {
      lastAgent = ts;
      const m = line.message ?? {};
      const id = typeof m.id === "string" ? m.id : `${line.uuid ?? ts}`;
      const real = m.model !== "<synthetic>";
      const response = real && m.usage ? id : null;
      for (const block of Array.isArray(m.content) ? m.content : []) {
        if (content && real) {
          if (block?.type === "thinking") steps.push({ kind: "thinking", ts: previous ?? ts, end: ts, response });
          else if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) steps.push({ kind: "text", ts: previous ?? ts, end: ts, response, text: block.text });
        }
        if (block?.type !== "tool_use" || typeof block.id !== "string") continue;
        toolUseIds.add(block.id);
        if (block.name === "AskUserQuestion") asks.set(block.id, ts);
        if (!content) continue;
        const input = block.input && typeof block.input === "object" && !Array.isArray(block.input) ? (block.input as Record<string, unknown>) : {};
        const step: ToolStep = { kind: "tool", ts, end: null, response, id: block.id, tool: String(block.name ?? ""), input, output: null, error: false, changes: [] };
        open.set(block.id, step);
        steps.push(step);
        const result = early.get(block.id);
        if (result) settle(step, result);
      }
      previous = ts;
      if (!m.usage || !real) continue;
      const tokens = claudeTokens(m.usage);
      const prev = byId.get(id);
      byId.set(id, {
        id,
        ts: Math.max(prev?.ts ?? 0, ts),
        model: typeof m.model === "string" ? m.model : prev?.model ?? null,
        provider: "anthropic",
        tokens: prev ? maxTokens(prev.tokens, tokens) : tokens,
        harnessCostUsd: null,
      });
      continue;
    }
    if (line.type === "system") {
      lastAgent = ts;
      continue;
    }
    if (line.type !== "user") continue;
    previous = ts;
    const blocks = line.message?.content;
    if (Array.isArray(blocks)) {
      const results = blocks.filter((b) => b?.type === "tool_result");
      for (const block of results) {
        const asked = asks.get(block.tool_use_id);
        if (asked !== undefined && ts > asked) waitsBy.push({ reason: "question", span: [asked, ts] });
        if (!content) continue;
        // `toolUseResult` describes the line's one result
        const result: ToolResult = { ts, block, detail: results.length === 1 && line.toolUseResult && typeof line.toolUseResult === "object" ? line.toolUseResult : null };
        const step = open.get(block.tool_use_id);
        if (step) settle(step, result);
        else early.set(block.tool_use_id, result);
      }
    }
    if (isUserInput(line)) {
      if (lastAgent !== null && ts > lastAgent) waitsBy.push({ reason: "prompt", span: [lastAgent, ts] });
      lastAgent = null;
      const text = content ? promptText(blocks) : "";
      if (text) steps.push({ kind: "prompt", ts, text });
    }
  }
  return {
    messages: [...byId.values()].sort((a, b) => a.ts - b.ts),
    waits: waitsBy.map((w) => w.span),
    activity,
    toolUseIds,
    steps,
    waitsBy,
    version,
    directories: [...directories],
  };
}

function claudeDir(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
}

/**
 * The main transcript of a session: the path the hook gave, or a search by session id through every directory under
 * `~/.claude/projects/` – not only this checkout's, since a session of a home repository is filed under the home's
 * path whichever project its markers name.
 */
export function findTranscript(session: string, hint?: string): string | null {
  if (hint && existsSync(hint)) return hint;
  const projects = join(claudeDir(), "projects");
  if (!existsSync(projects)) return null;
  for (const dir of readdirSync(projects)) {
    const candidate = join(projects, dir, `${session}.jsonl`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

interface SubagentFile {
  id: string;
  path: string;
  agentType: string;
  toolUseId: string | null;
}

function subagentFiles(transcript: string): SubagentFile[] {
  const dir = join(transcript.replace(/\.jsonl$/, ""), "subagents");
  if (!existsSync(dir)) return [];
  const out: SubagentFile[] = [];
  for (const name of readdirSync(dir)) {
    const m = /^agent-(.+)\.jsonl$/.exec(name);
    if (!m) continue;
    let meta: Line = {};
    try {
      meta = JSON.parse(readFileSync(join(dir, `agent-${m[1]}.meta.json`), "utf8")) as Line;
    } catch {
      // older versions wrote no meta file
    }
    out.push({ id: m[1], path: join(dir, name), agentType: typeof meta.agentType === "string" ? meta.agentType : "subagent", toolUseId: typeof meta.toolUseId === "string" ? meta.toolUseId : null });
  }
  return out;
}

export function claudeAdapter(): Adapter {
  /** Every stream of a run; `content` also reads what the lines say. */
  function build(run: string, hint: { transcript?: string }, events: WaitEvent[], content: boolean): RecordedStream[] {
    const transcript = findTranscript(run, hint.transcript);
    if (!transcript) throw new Error(`transcript of session ${run} not found`);
    const mine = events.filter((e) => e.harness === "claude-code" && e.session === run);
    const make = (agent: string, agentType: string, parsed: Parsed, parent: string | null): RecordedStream => {
      const logged = (reason: WaitReason): RecordedStream["waitsBy"] =>
        eventWaits(mine, (e) => (e.agent || "main") === agent && e.kind.startsWith(reason), parsed.activity).map((span) => ({ reason, span }));
      const waitsBy = [...parsed.waitsBy, ...logged("permission"), ...logged("question")];
      return {
        key: streamKey("claude-code", run, agent),
        harness: "claude-code",
        run,
        session: run,
        agent,
        agentType,
        parent,
        messages: parsed.messages,
        waits: waitsBy.map((w) => w.span),
        first: parsed.activity[0] ?? 0,
        last: parsed.activity[parsed.activity.length - 1] ?? 0,
        activity: parsed.activity,
        steps: parsed.steps,
        waitsBy,
        harnessVersion: parsed.version,
        directories: parsed.directories,
      };
    };
    const mainParsed = parseTranscript(transcript, content);
    const main = make("main", "main", mainParsed, null);
    const subs = subagentFiles(transcript).map((f) => ({ f, parsed: parseTranscript(f.path, content) }));
    // A subagent's parent is the stream whose transcript holds the Agent call that started it (nested workers).
    const owner = (toolUseId: string | null): string => {
      if (!toolUseId || mainParsed.toolUseIds.has(toolUseId)) return main.key;
      const parent = subs.find((s) => s.parsed.toolUseIds.has(toolUseId));
      return parent ? streamKey("claude-code", run, parent.f.id) : main.key;
    };
    // The Agent call learns which stream it started – from the subagent's meta file, when the result did not say.
    for (const { f } of subs) {
      if (!f.toolUseId) continue;
      for (const parsed of [mainParsed, ...subs.map((s) => s.parsed)]) {
        for (const step of parsed.steps) if (step.kind === "tool" && step.id === f.toolUseId) step.child = f.id;
      }
    }
    return [main, ...subs.map(({ f, parsed }) => make(f.id, f.agentType, parsed, owner(f.toolUseId)))];
  }

  return {
    harness: "claude-code",
    locate: (session, agent) => ({ run: session, agent: agent || "main" }),
    load: (run, hint, events) => build(run, hint, events, false),
    record: (run, hint, events) => build(run, hint, events, true),

    lastActivity(run, hint) {
      const transcript = findTranscript(run, hint.transcript);
      if (!transcript) return null;
      let last = statSync(transcript).mtimeMs;
      for (const f of subagentFiles(transcript)) last = Math.max(last, statSync(f.path).mtimeMs);
      return last;
    },
  };
}

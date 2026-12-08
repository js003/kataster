/**
 * The hook payload and the project it is about. A hook imports this FIRST – before any lib that imports
 * `root.ts` – because `ROOT` is fixed when `root.ts` is evaluated and ES modules are evaluated in import order.
 *
 * The file in the payload decides the project: the nearest directory above it with `.claude/project.json`, searched
 * up to the file's git work tree. Installed into a project, that is the project itself and nothing changes. Installed
 * into a home repository, a file in another repository makes `KATASTER_REPO` that repository, and a file in a
 * repository without Kataster gives `project === null` – the hook does nothing. A file inside the Kataster
 * installation without a project of its own (a nested checkout, a submodule) stays with the installation, as before.
 *
 * Node built-ins only, and no import from the other libs: this must run before them.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type HookInput = Record<string, any>;

const TOOL_ROOT = resolve(import.meta.dirname, "..", "..");

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // A file that does not exist yet (PreToolUse of a Write): resolve its parent, keep the rest.
    const parent = dirname(path);
    return parent === path ? path : join(real(parent), path.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
  }
}

/**
 * The Kataster project `dir` belongs to: its own installation (`toolRoot`), another repository with
 * `.claude/project.json`, or null for a directory outside the installation that has none up to its git work tree.
 */
export function projectDir(dir: string, toolRoot = TOOL_ROOT): string | null {
  const tool = real(toolRoot);
  let current = real(dir);
  const inTool = current === tool || current.startsWith(tool + sep);
  for (;;) {
    if (current === tool) return toolRoot;
    if (existsSync(join(current, ".claude", "project.json"))) return current;
    const parent = dirname(current);
    if (existsSync(join(current, ".git")) || parent === current) return inTool ? toolRoot : null;
    current = parent;
  }
}

function read(): HookInput | null {
  try {
    const data: unknown = JSON.parse(readFileSync(0, "utf8"));
    return data && typeof data === "object" ? (data as HookInput) : null;
  } catch {
    return null;
  }
}

/** The parsed payload; null when stdin held no JSON object (the hook does nothing then). */
export const input: HookInput | null = read();

const fp: unknown = input?.tool_input?.file_path ?? input?.tool_input?.notebook_path;

/**
 * The absolute path of the file in the payload, symlinks resolved like `ROOT` (whose `import.meta.dirname` is a real
 * path – macOS: /var → /private/var), so a path relative to the project never starts with `..`; null when the tool
 * call names none.
 */
export const filePath: string | null =
  typeof fp === "string" && fp
    ? real(isAbsolute(fp) ? fp : join(typeof input?.cwd === "string" && input.cwd ? input.cwd : TOOL_ROOT, fp))
    : null;

/** The project of `filePath`: the installation, another Kataster repository, or null (none – stay silent). */
export const project: string | null = filePath ? projectDir(dirname(filePath)) : TOOL_ROOT;

if (filePath) {
  if (project !== null && project !== TOOL_ROOT) process.env.KATASTER_REPO = project;
  else delete process.env.KATASTER_REPO;
}

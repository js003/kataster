/**
 * The two roots: where Kataster is installed (`TOOL_ROOT`) and which project it works on (`ROOT`).
 *
 * Installed into a project, both are the same directory and nothing below changes anything. Installed once into a
 * home repository, a script is told the project:
 *
 *   1. `--repo <path>` on the command line – taken out of `process.argv` before any script parses it, and handed on
 *      to child processes as `KATASTER_REPO`,
 *   2. `KATASTER_REPO` in the environment (the `kataster` CLI and the hooks set it),
 *   3. otherwise `TOOL_ROOT`, as before.
 *
 * `export-run.ts` keeps its own `--repo` (the repository a session committed to) and is not touched by 1.
 *
 * A project given by 1 or 2 must hold `.claude/project.json`; anything else is exit 2 before a script runs, so a
 * typo never makes a script work on the wrong repository.
 *
 * Every lib that needs the project root re-exports `ROOT` from here. Templates, schemas and the scripts themselves
 * are resolved from `TOOL_ROOT`. No imports beyond node built-ins: hooks load this before `npm install`.
 */
import { existsSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export const TOOL_ROOT = resolve(import.meta.dirname, "..", "..");

/** Scripts whose own `--repo` option means something else; they get the project from `KATASTER_REPO` only. */
const OWN_REPO_OPTION = new Set(["export-run.ts"]);

/** Removes `--repo <path>` / `--repo=<path>` from `argv` and returns the path; null when there is none. */
export function takeRepoArg(argv: string[]): string | null {
  let found: string | null = null;
  for (let i = argv.length - 1; i >= 2; i -= 1) {
    const arg = argv[i];
    if (arg === "--repo") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) fail("--repo needs a path.");
      found ??= value;
      argv.splice(i, 2);
    } else if (arg.startsWith("--repo=")) {
      const value = arg.slice("--repo=".length);
      if (!value) fail("--repo needs a path.");
      found ??= value;
      argv.splice(i, 1);
    }
  }
  return found;
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

/** The project a given path names, or an error; `source` names where the path came from. */
export function projectRootError(dir: string, source: string): string | null {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return `${source}: ${dir} is not a directory.`;
  if (!existsSync(join(dir, ".claude", "project.json"))) {
    return `${source}: ${dir} holds no Kataster project (missing .claude/project.json) – run \`kataster init\` there first (\`kataster init --data\` for a project of a home repository).`;
  }
  return null;
}

function resolveRepoRoot(): string {
  const arg = OWN_REPO_OPTION.has(basename(process.argv[1] ?? "")) ? null : takeRepoArg(process.argv);
  const given = arg ?? process.env.KATASTER_REPO;
  if (!given) return TOOL_ROOT;
  const dir = resolve(given);
  const error = projectRootError(dir, arg ? "--repo" : "KATASTER_REPO");
  if (error) fail(error);
  // Child processes (verify → project-check, lint, …) work on the same project.
  process.env.KATASTER_REPO = dir;
  return dir;
}

export const ROOT = resolveRepoRoot();

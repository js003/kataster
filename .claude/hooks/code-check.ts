/**
 * PostToolUse hook (Write|Edit|MultiEdit): formats and lints the changed application file right away.
 *
 * Runs Prettier and ESLint (--fix) from the app's node_modules on that one file, if they are installed.
 * Remaining lint errors (incl. module boundary violations) are returned to Claude (exit 2).
 * Tooling in .claude/ and docs are not application code and are skipped.
 *
 * The file's own project is checked – its node_modules, its root as the working directory – also when Kataster is
 * installed elsewhere (`lib/hook-input.ts`, imported first); a file in a repository without Kataster is left alone.
 */
// First import: it picks the file's project before `discovery.ts` fixes ROOT (see lib/hook-input.ts).
import { filePath, project } from "../lib/hook-input.ts";
import { spawnSync } from "node:child_process";
import { rel, ROOT } from "../lib/discovery.ts";
import { appBin, isCode } from "../lib/engineering.ts";

if (!filePath || project === null) process.exit(0);
const r = rel(filePath);
if (r.startsWith("/") || r.startsWith(".claude/") || r.startsWith("docs/")) process.exit(0);

const prettier = appBin("prettier");
if (prettier && /\.(ts|tsx|js|jsx|mjs|cjs|json|css|md)$/.test(r) && !r.startsWith("docs/")) {
  spawnSync(prettier, ["--write", "--log-level", "warn", r], { cwd: ROOT, timeout: 30_000 });
}
const eslint = appBin("eslint");
if (eslint && isCode(r)) {
  const res = spawnSync(eslint, ["--fix", "--no-warn-ignored", r], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
  if (res.status === 1) {
    process.stderr.write(`ESLint errors in ${r} – please fix:\n${(res.stdout + res.stderr).trim()}\n`);
    process.exit(2);
  }
}
process.exit(0);

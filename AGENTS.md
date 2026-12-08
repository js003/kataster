# Kataster – development entry point

This repository is the **toolkit**, not an installation of it. `.claude/`, `.opencode/` and `templates/` are the
payload that `npx kataster init` copies into a target repository.

- **Installer:** `src/cli.mjs` (commands, prompts), `src/install.mjs` (copy, merge, manifest, upgrade), `src/jsonc.mjs`
  (edits an existing `opencode.jsonc` in place – comments and formatting stay),
  `src/detect.mjs` (stack detection), `src/repo.mjs` (monorepo tooling and workspaces), `src/util.mjs`.
- **Payload:** `.claude/` (skills, agents, hooks, lib, settings), `.opencode/` (commands, agents, plugin),
  `templates/` (docs skeleton, project profile defaults, conventions template).
- **Tests:** `npm test` (installs into temp directories and asserts the result).
- **Docs for users:** `README.md` and `guide/`.

Rules:

- The payload must stay project-neutral. No product names, no hardcoded stack, no hardcoded language. Project facts
  come from `.claude/project.json`; examples in skills use neutral domains.
- Every new workflow file goes into both harnesses (`.claude/agents` and `.opencode/agents`, command in
  `.opencode/commands`) or is deliberately harness-specific and documented as such.
- **Never loosen a project's permissions.** A project `deny` always wins and its `ask` yields only to Kataster's own
  scripts: `src/permissions.mjs` decides where an `ALLOW` rule goes in OpenCode (in front of the rule it would
  override, or nowhere when that rule comes from an earlier config or key) and what `doctor` warns about. A settings
  file that cannot be parsed is never rewritten. A hook never rewrites a command that a `deny` or `ask` rule matches
  only as written (`.claude/lib/permission-rules.ts`) – both harnesses judge the rewritten command. The order OpenCode
  merges its configs in was measured with `opencode debug agents` (2.4.1); check it again for a new major version.
  An OpenCode agent file's rules come after every config, so the installer writes the project's rules, cut to each
  loosening agent rule, right after it (`agentGuard` in `src/permissions.mjs`, `guardAgent` in `src/install.mjs`);
  the OpenCode config is merged before the agent files are copied, and `doctor` names agent files with stale rules.
- A file the installer manages is tracked in `.claude/install.json`; project content (`CONTEXT.md`, `docs/`,
  `project.json`, `AGENTS.md` block) is not. Never make an upgrade overwrite user content. The manifest does keep the
  hash of the `AGENTS.md` block as last written (`blocks`): an edited block is a conflict, and one without a hash is
  saved to `.kataster/backup/` before it is replaced. `offered` holds the shipped hash a conflict was reported for, so
  the next upgrade says whether the template changed.
- Run `npm test` and `npm run typecheck --prefix .claude` before committing.

## Workflow contract (0.5)

The workflow is spec-driven and mechanical, not a simulated organisation:

- **No product-owner, requirements-engineer or lead-dev subagents.** The main session writes stories as a spec
  engineer with three lenses (domain, architecture, testability). Only the `ux-designer` remains on demand
  (`ui: true` / prototyping), and it never gates.
- **1-command rule:** one `type: domain` story = one command + its events on one aggregate, at most 4 Gherkin
  scenarios. `aggregate` and `command` are required frontmatter and are cross-checked against `docs/domain/events.yaml`.
- **Spec linter:** `.claude/skills/user-stories/scripts/lint-story.ts` (also `kataster lint-story`) is the gate.
  Green → `ready-for-human-review`; the user approves `ready`. No LLM pre-implementation review.
- **Research is evidence, not a specification.** Only the read-only `researcher` fetches web content (`/research`,
  `/feature --research`); findings live in `docs/research/<topic>.md` with an expiry and are cited from a story's
  `sources:`. A gated story (`risk: high` or a configured label) needs a resolvable source before
  `ready-for-human-review`; only a confirmed finding becomes a testable criterion.
- **Fast lane:** `type: chore` / `type: task`; `/implement` skips Gherkin matching and formal reviews.
- **Honest aggregates:** `status: target` (default when missing), `as-is` with evidence, or `unresolved` with an
  open hotspot. A story on an `unresolved` aggregate cannot leave `review`. `/adopt` writes `as-is`/`unresolved`,
  never an invented target.
- **Concept slices:** a layered repository is adopted by concept, not by package. The repo map marks generic layer
  packages and clusters shared stems/tables; `slice.ts` resolves globs, routes, tables, events, clusters or terms.
- **Characterization before test-first:** in the domain lane, an untested affected path gets a characterization
  test first, committed separately; a contradiction sends the story back to `review`.
- **As-is vs target:** `docs/domain/context-map.md` is the target; `/adopt` writes only
  `docs/domain/context-map.as-is.md`; the gap register links both.
- **Worker mode:** `/implement --worker ST-NNN --base <branch>` (agent `story-worker`) builds one given story up
  to a green verify and returns a JSON report (`lib/worker.ts`, `implement/scripts/worker.ts`) instead of asking:
  `ready-for-review`, `blocked` or `returned-to-review`. `blocked` is a result of equal rank – an open decision is
  never made in code. The worker starts no subagent, pulls nothing and writes neither `CONTEXT.md` nor ADRs; reviews,
  `done` and the pull request stay with the orchestrator. The cut is the same in both harnesses and enforced in the
  agent files (`disallowedTools` / `subagent: deny`); the manual mode is untouched by it.
- **Story branch:** `storyBranch` (`lib/worker.ts`) is the one place that names it, from `repo.storyBranch`
  (`{story}` = the story's file name in lower case; invalid counts as not set). Nothing parses a branch name, and a
  skill text takes it from `## Branch` in the context pack instead of building it. `doctor` has a copy of the rule in
  `src/cli.mjs` – change both. The integration branch `marathon/<date>` is not configurable.
- **Marathon:** `/marathon` (skill `marathon`, user-invoked; `.opencode/commands/marathon.md` only loads it) makes
  the main session the orchestrator, serial for now (`marathon-plan.ts` refuses `--n` > 1). The decisions are pure
  functions in `lib/marathon.ts` (`stopReason`, `reviewNext`, `orphanAction`, `mergeErrors`, …) and
  `marathon/scripts/marathon-state.ts` is the only writer of `.claude/state/marathon.json`: lock file, temp + rename,
  validated before every write; a stale lock is broken with a warning, a broken state is never overwritten, and
  `protect-files.ts` blocks hand edits. The skill text carries no decision a script can make – exit 3 means the run
  stops. How a worker is started and continued differs per harness and is documented in the skill's last table
  (`Agent` + `SendMessage` / `subagent` + `sessionID`); everything else is one text for both. The quick gate
  (`stop-gate.ts`) is off while a claim is open.
- **Adopt marathon:** `/adopt --marathon [resume]` drafts several slices without the user (agent `slice-drafter`),
  `/adopt answers` applies their answers (`adopt/MARATHON.md`, `RESUME.md`, `DRAFT.md`, `ANSWERS.md`). Decisions are
  pure functions in `lib/adopt-marathon.ts` (planner, run state, draft gate, resume) and `lib/adopt-questions.ts`
  (store, impact, document, answers, ripple); lock, atomic write and lease are the story marathon's, and
  `marathon-guard.ts` reads both runs. **Two data files:** the run state `.claude/state/adopt-marathon.json`
  (`adopt-state.ts` writes it; `adopt-questions.ts merge` moves the claim on through the same locked call) and the
  question store `docs/domain/adoption/questions-<run>.json` with its `.md` (only `adopt-questions.ts`; the user
  types after `Answer:`). `protect-files.ts` blocks hand edits of both, `adopt-draft.ts` writes neither. **The gate**
  (`draftErrors`, run by `adopt-draft.ts report` and again by `merge`) is the enforcement in both harnesses;
  `path-guard.ts --draft` and the OpenCode `edit` rules only fail earlier and mirror `isDraftPath` – change them
  together. A draft never writes `target`. **The ripple** is computed from the diff, never from what a model says
  changed; `--also` can only add. **Nothing commits or resets inside a script** – `adopt/scripts/*` is pre-approved,
  so that would get around a project's `deny`: scripts print the `git` commands and check afterwards. A failed draft
  is parked on `adopt/<run>-failed-<slug>`; a blocked or refused revision can be set aside (`revise-skip`, parked on
  `…-revision`) and the slice stays drafted until a later pass. `marathon-state.ts start-run` refuses while an adopt
  run is `running`. No budget yet. Design record: `docs/specs/adopt-marathon-plan.md`.
- **Lease:** one orchestrator and one worker per run (`lib/lease.ts`, `.claude/state/marathon-lease.json`). The hooks
  append `--caller` to `worker.ts`/`marathon-state.ts`; `start-run`/`resume` and `worker.ts start` take the lease, a
  replaced session is refused by the scripts and blocked on every tool call by `hooks/marathon-guard.ts` (wired in
  `settings.json` and the OpenCode plugin). No heuristic watches for a second worker. `worker.ts report` keeps the
  report (`marathon-reports/`) so `resume` reads it instead of starting another pass.
- **Decided with a default:** a worker settles a technical detail the spec leaves open with the conservative default
  and reports it in `decisions` (never blocking); a domain gap stays `blocked`. The rule lives in the implement
  skill's `WORKER.md`; the PR summary lists the decisions for the user.
- **Merge blockers:** security and data protection (personal data exposed, missing authorization, injection), a 5xx
  answer to client input and an inconsistency that breaks a domain rule are never a default, a skipped finding or an
  open question. **Only the explicit tag `merge-blocker: <kind>` blocks** – written by the reviewers, counted from
  the review file by `marathon-state.ts review`; `worker.ts report`, `merge-check` (before `git merge`) and
  `result … merged` refuse a tagged one. One fix pass with the reviewer again, then escalation. The text net in
  `lib/merge-blockers.ts` never blocks: untagged look-alikes are warnings and the summary's *Possible merge
  blockers – please check*.
- **Reviewers report, never plan:** `code-reviewer` and `acceptance-tester` create no stories. Findings are fixed in
  the story or handed back as open questions.
- **Every finding is fixed in its story** – the same rule in `implement/SKILL.md` (step 6) and `marathon/SKILL.md`
  (step 4). In a marathon one fix pass gets every finding; the orchestrator decides a question with a conservative
  default (`decisions`, `"by": "orchestrator"`) and skips only a minor the reviewer marks not worth fixing or a real
  product decision (`review --skip`). `reviewNext` gives a round of minors and decided questions one pass with
  `THEN` the merge, no second review (`claim.minorPass`); `openFindingErrors` refuses a merge before that pass, a
  skipped minor without its reason and an open technical question. No step creates a story.
- **Story metrics:** `/shape`, `/feature`, `/review-stories` and `/implement` mark phases with
  `.claude/skills/metrics/scripts/story-metrics.ts`. Usage comes from harness adapters (`lib/metrics-claude.ts`,
  `lib/metrics-opencode.ts`) that return the same `Stream` shape; entries store raw tokens only, the report prices
  them. Reviews (verdict, findings per severity) are records in the same file, written by `story-metrics.ts review`
  and `marathon-state.ts review`. A skill that marks a phase uses the phase names in `lib/metrics.ts` – one skill text serves both harnesses.
  Work outside every phase belongs to the session, not to the story marked last: `unassignedEntries` writes one pot per
  session to `unassigned.json`; only a subagent that marks exactly one story (a worker) keeps its between-phase work on
  that story (files from before 2026-12-06 keep the old rule, the report says so). The worker's first action is
  `mark ST-NNN kontext start`; `marathon-state.ts` marks `orchestration` for the calling session from `claim` to `result`,
  `escalate` or `release` (`callerMarker`), so a story's number holds its orchestrator work and nothing else.
- **Tooling install:** `toolingManager` / `toolingInstall` (`src/install.mjs`) pick npm, pnpm or bun from the profile
  (anything else is npm). The npm lock file ships to npm projects only; an upgrade removes an unmodified one elsewhere.
  `hooks/session-start.ts` has a copy of the commands – change both.
- **Local artifacts:** `artifacts.commitReviews` / `artifacts.commitMetrics` in `project.json` (default `true`, only
  an explicit `false` turns one off) keep `docs/reviews/` / `docs/stories/metrics/` local. The mechanism is the
  `.gitignore` entry `updateGitignore` adds (it never removes a line): scripts see only what `git status` lists, so
  they carry no switch beyond the `finish` hint. The rule for skill texts is *Local artifacts* in the `metrics` skill;
  a skill line that says to commit one of the directories names the local case (`install.test.mjs` checks it).
- **Run export:** `kataster export-run` (`metrics/export/export-run.ts`) writes one session – no story needed – as
  `kataster.run` JSON (`metrics/schema/run-export.schema.json`, a `version` field). It reads through the metric
  adapters (`Adapter.record` returns the streams with their `steps`); there is no second reader of a transcript.
  `lib/run-export.ts` assembles, redacts, clips and checks; `writeRun` is the only way a document becomes a file and
  refuses one that breaks the schema or still holds a known secret pattern (`lib/redact.ts`: `redactor` replaces,
  `leaks` checks – the same pattern list). No option turns the redaction or the gate off. The format describes what
  happened, never how a consumer shows it. A new field is optional or raises `version`. The script stays out of
  `metrics/scripts/`: that directory is pre-approved in `ALLOW`, and a script that reads any local session and
  writes to a path of the caller's choice must not run for an agent without a prompt (`run-export.test.mjs`).
  Version 2: `lib/run-commits.ts` is the only reader of a repository (`--repo`); a `git commit` in a shell command is
  a `commit` event next to its `tool` event, matched by the printed hash, else by subject within the session's time
  in every ref and the reflog (the call's commit before a later squash) – no match is flagged in `match`, never
  guessed. Private harness files (`harnessFiles` in `lib/redact.ts`) are exported without content (`withheld`)
  unless `--include-harness-files`; that option does not touch the redaction.
- **Context pack:** `story-context.ts` keeps what an implementation needs and points to the rest; `lib/pack.ts` holds
  the pure parts. An open hotspot is whole, a decided one is `HS-n` and the first sentence of its resolution; an ADR is
  one line and a superseded, rejected or deprecated one is left out (counted) unless the story names it; the data model
  is the block of the story's aggregate, found by the ID in a `##`–`####` heading (both layouts of the templates). The
  glossary files are `glossary` in `project.json` (`glossaryPaths` in `lib/config.ts`, default `["CONTEXT.md"]`; the
  pack and `check-language.ts` read them all); the installer and `doctor` have a copy of the path rule in `src/util.mjs` –
  change both. The OpenCode `slice-drafter` names the glossary files in its `edit` rules, so the installer writes the list
  into that file (`drafterGlossary`); a changed `glossary` reaches it with `upgrade`.
- **Query:** `q` (`domain-model/scripts/q.ts`, `kataster q …`) answers from the discovery files; `lib/query.ts` holds the pure
  parts (a `QueryData` in, text and the same content as data out) and the script is the only reader of files. Read-only
  and index-free: every call parses the files again, so there is nothing to invalidate. One renderer per kind of element –
  `story-context.ts` shares `yamlBlock` and `pack.parseAdr`. A linked element is `ID – Name`, what is left out says so; an
  unknown ID or section is exit 2 with the three nearest. `feature-pack` opens the three best contexts and names the rest.
  A skill says *ask, read a whole file only to edit it*; an agent without a shell (`researcher`, `domain-architect`) gets
  no shell for it. `ALLOW` carries `domain-model/scripts/*`; the script must stay read-only (`query.test.mjs`).
- **Skill size:** `implement`, `marathon` and `adopt` keep the normal path in `SKILL.md` and a case that not every
  session meets in its own file, named in `SKILL.md` where the case starts (`WORKER.md`, `REVIEW.md`, `FINISH.md`,
  `PROTOTYPE.md`, `SPIKE.md`, `FOUNDATION.md`; `RESUME.md`, `HARNESS.md`, `END.md`; `MARATHON.md`, `RESUME.md`,
  `DRAFT.md`, `ANSWERS.md`). `test/skill-size.test.mjs` holds the sizes, that every named file exists, that the worker
  rules are still in `SKILL.md` + `WORKER.md` and that the single-slice flow of `adopt` matches its fixture. A new case
  is a new file, not a longer `SKILL.md`; a harness-specific text goes into a file of its own.
- **Agent model and effort:** every Claude Code agent pins `model` and `effort` in its frontmatter (never `inherit`,
  never `max`; table in the README, checked by `test/agent-settings.test.mjs`). A project overrides only these two
  through `agents` in `project.json`: `src/agent-settings.mjs` renders them into the file as `copyWorkflowDirs` copies
  it, so the manifest hash is the hash of what was written. OpenCode agents carry no model – it needs a provider.
- **Home repository:** `lib/root.ts` is the one place that names the project root (`ROOT`: `--repo`, else
  `KATASTER_REPO`, else the installation) and the installation (`TOOL_ROOT`: schemas, scripts, hooks). Every lib
  re-exports `ROOT` from it; a path into the payload uses `TOOL_ROOT`, never `ROOT`. `--repo` is taken out of
  `process.argv` before a script parses it, except for `export-run.ts` (`OWN_REPO_OPTION`), whose `--repo` means
  the repository a session committed to. A hook that reads a file path imports `lib/hook-input.ts` **first** – ES
  modules are evaluated in import order and `ROOT` is fixed when `root.ts` is – and does nothing when
  `project === null`. `bash-guard.ts` follows `cd`/`git -C`; `code-check.ts`/`project-check.ts` run in the file's
  project, `project-context.ts` (Claude Code only) attaches its `AGENTS.md` files and path rules. Run state, lease and
  worker reports live in the project (`stateDirOf(ROOT)`); `projects.json` in the home lists projects with a lease so
  `marathon-guard.ts` checks them on a call that names none; printed `git` hints go through `inProject`. Metric markers
  stay in the installation's state and carry `project`. The installer has three modes (`MODES`: project, home, data;
  `mode` in the manifest only when not `project`). Not covered yet: stop gate, session start, the OpenCode plugin's
  rules, the drafter's path rules. Tests: `test/home-*.test.mjs`.
- The installer prunes the retired workflow files named in `OBSOLETE` (only manifest-tracked, unmodified ones), so a
  removed agent disappears on upgrade without touching optional extras or user files.

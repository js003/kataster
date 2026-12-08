---
name: implement
description: Engineering workflow – implements one story from docs/stories/ on its own branch, verifies, reviews scaled to the diff, refactors and hands the pull request to the user; `type: chore`/`task` (or `--fast`) takes the fast lane without Gherkin matching or formal reviews; `--prototype` settles an open UI question first; `--worker ST-NNN --base <branch>` builds one given story for an orchestrator up to a green verify and returns a report instead of asking.
disable-model-invocation: true
argument-hint: "[ST-NNN – empty = next ready story] [--fast] [--prototype[=ui|logic]] | --worker ST-NNN --base <branch>"
---

# Implement a Story

Story: the arguments from the invocation (empty → `node .claude/skills/implement/scripts/next-story.ts`; a story
already `in-progress` is finished first). `--fast` and `--prototype[=ui|logic]` are flags, not the story ID: strip
them before resolving the story.

The main session writes the code; subagents only review, and only in the full domain lane. The user's one checkpoint
is the **merge** (step 7). Everything before it runs without asking – a `ready` story is built up to the pull request,
and the acceptance tester accepts the story, not the user – unless the story is wrong (*When the story is wrong*), a
seam is missing from the catalog (step 2), or the user asked for a prototype (step 1b – the verdict is theirs).

**Cases.** This file is the normal path; read the file of your case when you get there (in
`.claude/skills/implement/`).

| Case | Read |
|---|---|
| `--worker ST-NNN --base <branch>`: this session is an orchestrator's **worker**; it replaces steps 1.1, 1.2, 1b, 5, 7, 8 and every question to the user. Without `--worker`, `WORKER.md` does not apply | `WORKER.md`, right after this file |
| `--prototype`, or the user asks for one (step 1b) | `PROTOTYPE.md`, before step 2 |
| Step 5 in the domain lane (an orchestrator once per run) | `REVIEW.md`, at step 5 |
| Steps 7 and 8, manual mode | `FINISH.md`, after step 6 |
| `type: spike` | `SPIKE.md`, before starting |
| A foundation story – the first stories, which set up the tooling | `FOUNDATION.md`, before step 2 |

## Two lanes

| Lane | Stories | What changes |
|---|---|---|
| **Domain** (default) | `type: domain` (legacy `story`) | TDD per Gherkin scenario, scenario ↔ test traceability, diff-scaled review, acceptance tester's verdict |
| **Fast** | `type: chore`, `type: task`, or `--fast` on such a story | branch → implement → lint/typecheck/unit tests → verify → PR; no Gherkin matching, no formal review pass, the user merges |

`--fast` on a `type: domain` story is ignored: the story has a command and scenarios, so it takes the domain lane.
If a "chore" turns out to touch a command, a migration or authorization, stop and say so – risk decides the lane,
not the label.

Engineering conventions: `docs/engineering/conventions.md` – `node .claude/skills/domain-model/scripts/q.ts conventions` lists its sections;
read those for what the story builds (module layout, commands and read models, the **seam catalog**). Project profile: `.claude/project.json` – default branch, code roots, commands,
preview provider, pull-request tool; read it instead of assuming `main`, `npm` or GitHub.

**Another repository.** When the project lives in another repository than this session's (Kataster installed in a
home repository), get its path the way this repository's `AGENTS.md` says – never guess it, ask when unclear. Add
`--repo <path>` to every `node .claude/skills/…` call, read and write every file below that path, run `git -C <path>`
and the project's own commands as `(cd <path> && …)`, and name the path to every subagent.

**Metrics.** Mark each step with `node .claude/skills/metrics/scripts/story-metrics.ts mark ST-NNN <phase> start|end`,
each marker as its own command (the `metrics` skill explains it; the hooks add who you are). Phases: `kontext`
(1.3–1.4), `testplan` (2), `characterization` (2a), `implementierung` (3), `verify` (4), `review-<agent>` per reviewer
(5), `fixes` (6), `merge` (7, from the pull request to the user's merge; a marathon orchestrator marks `integration`
instead). A skipped step gets no marker. Commit `docs/stories/metrics/` with the step's commit, unless it is local
(`metrics` skill, *Local artifacts*) – never edit those files.

## 1. Prepare
1. Working tree clean, on the default branch (`repo.defaultBranch`), up to date (`git pull`). Otherwise stop and tell
   the user. Changes only under `docs/stories/metrics/` (metrics an earlier session collected) do not count: commit
   them on the story branch as `metrics: collect` before `ST-NNN: start`.
2. With a tracker (`backlog.provider` ≠ `local`), pull first (`/backlog pull`) and check that the story has its
   `external` key – an unlinked story never reaches `ready`, so stop and report instead of implementing a stale mirror.
3. Mark `kontext start`, then `node .claude/skills/implement/scripts/story-context.ts ST-NNN` – the context pack:
   story, exact test titles, dependencies, events/commands/rules/invariants, glossary, data model, ADRs, research
   sources. Read it completely; it is your source, not memory. A decided hotspot or an ADR the story does not name is
   one line; `q.ts <ID>` gives the full text when a scenario depends on it. When a scenario depends on a cited
   finding, read its research file (`## Research sources`) – evidence, not a specification. An aggregate with `status: unresolved` in the
   pack means stop: the boundary is not settled, so the story goes back to `review` instead of being decided in code.
4. `git switch -c <branch>` – the name under `## Branch` in the context pack – then `node .claude/skills/implement/scripts/story-status.ts ST-NNN in-progress`,
   mark `kontext end` and commit `ST-NNN: start`.
5. **Pick the lane** and say it in one line: fast lane for `chore`/`task`, domain lane otherwise.

## 2. Test plan

Mark `testplan start` before and `testplan end` after the plan.

**Domain lane.** Call the `skill` tool for `tdd` (and `codebase-design` when a new module or interface is involved).
Show one table and go on to step 3 without waiting:

| Scenario (exact test title) | Seam | Test type | Test file |
|---|---|---|---|

- One row per Gherkin scenario – at most 4 by the 1-command rule.
- Seams come from the seam catalog in the engineering conventions. A seam not in the catalog is a decision for the
  user – the one case where you stop here and ask.
- Name anything the story leaves open. Don't guess – see *When the story is wrong*.

Seams from the catalog are the "confirmed seams" the tdd skill requires.

**Fast lane.** No scenario table. Name the files or packages you will touch and the unit/integration tests that
cover them; the story's checklist is the acceptance. If it already has scenarios, keep them as a sanity check but do
not create `ST-NNN:` test titles.

## 2a. Characterization net (domain lane, existing behaviour)

Before the first red test, find out whether the affected paths already have a net (mark `characterization start`
before the check, `characterization end` after the last characterization commit):

```bash
node .claude/skills/implement/scripts/characterize.ts --story ST-NNN
# or name the paths directly
node .claude/skills/implement/scripts/characterize.ts --changed <file>
```

It lists the affected files with **no test found**. It checks test
presence, not coverage: whether a test covers the behaviour about to change is your judgement. For every affected
path whose behaviour is about to change and has no test:

1. Write a **characterization test** that pins the current behaviour (Feathers): assert what the code does today,
   not what the story wants it to do.
2. Run it on the unchanged code and see it green. A red characterization test is not the story's red step.
3. Commit it separately: `ST-NNN: characterize <area>`.
4. Only then start the story's red → green loop (step 3).

If the current behaviour contradicts the story, that is a **finding**, not a test to adjust: mark the story `[OPEN]`,
add a row to `docs/stories/OPEN_QUESTIONS.md`, and send it back with
`node .claude/skills/implement/scripts/story-status.ts ST-NNN review`. Do not silently make the code fit the story.

No test runner in the repository: stop and report it – setting one up is its own `task` story.

**Fast lane:** skip this step, except for a refactoring (the task says behaviour stays unchanged, or the story has the
label `refactor`): write the characterization net first; a refactor without one is a rewrite.

## 3. Red → green (domain) / implement (fast)

Mark `implementierung start` before the first test or change, `implementierung end` after the last green commit.

**Domain lane:**
- Per row: write the test (title exactly `ST-NNN: <scenario title>`), see it fail for the right reason, write the
  minimal code to pass, see it green. Commit: `ST-NNN: <scenario title>`.
- Domain IDs in the code: commands, events, read models and policies carry their ID from `events.yaml`
  (`CMD-ReportProblem`, …). New code uses the words of `CONTEXT.md`; a new term goes into
  `CONTEXT.md` first (domain-model skill).
- Never weaken or delete an existing test to get green. If a test from an earlier story blocks you, its story and
  this one contradict each other → *When the story is wrong*.

**Fast lane:**
- Implement the task, keep the change as small as the checklist says, add or update unit tests where it can break
  behaviour. No test-title matching, no scenario traceability.
- Tick each checklist item in the story file as it becomes true (`- [x] …`).
- If the work turns into domain behaviour (a new/changed command, event or invariant), stop: the story is the wrong
  type. Send it back to `review` as a `domain` story instead of deciding it in code.

**Both lanes** – hooks format, lint and run the quick gate (type check + related tests) before
you finish a turn. In a monorepo, run the affected set of the packages you touched before the full gate:
`node .claude/skills/implement/scripts/affected.ts --changed <files>` (or `--base <defaultBranch>`), then execute the
printed command; it follows shared-library dependents, `verify.ts` still runs everything at the end.

## 4. Verify
Mark `verify start`, run `node .claude/skills/implement/scripts/verify.ts` (with `--e2e` when browser tests exist)
until it is green, mark `verify end`. It must be green: lint incl. module boundaries, type check, tests, events and
stories valid, scenario ↔ test and domain ID traceability. Language warnings: fix or justify.

The full `--e2e` run happens **once, before the push**. During red → green run only the spec you are working on;
after the refactor (step 6) run `verify.ts` without `--e2e` plus the specs the refactor touched – CI runs every
browser test on the pull request (check `e2e`).

## 5. Review (domain lane only)

**Fast lane: skip this step** – no review file. The gate is step 4 plus
the user's merge. If the diff touches authorization, input handling, a migration or security headers, say so and offer
the normal review anyway – the lane follows the risk, not the label.

**Domain lane:** read `REVIEW.md` (light and normal lane, scaled to the diff; how reviews are recorded).

## 6. Refactor
Mark `fixes start` before the first fix and `fixes end` after the last green run of this step.
- **Every finding is fixed inside this story**, in one fix pass – blockers, majors and minors. The rule is the same
  in a marathon run (`marathon/SKILL.md`, step 4):
  - Skip only a minor the reviewer itself marks as not worth fixing (cosmetic, known debt), and say why.
  - A question with a sensible conservative default – the reviewer's recommendation, the existing `invalid` path – is
    decided with that default and fixed like a finding; name the decision in the wrap-up.
  - Only a question that is a real product or domain decision, with no defensible default, goes to the developer.
  - A finding tagged `merge-blocker: <kind>` (security, privacy, authorization, injection, server-error,
    rule-bypass) is never skipped and never handed back as a question, whatever severity it carries.
  Where a finding offers options, apply the recommended one without asking; ask only when no option is recommended.
  A fix pass for minors and decided questions alone is not reviewed again; a `not accepted` verdict (`FINISH.md`) or
  a merge blocker goes back to the reviewer who gave it.
- **No follow-up stories from reviews.** A finding that is too large for this story is either:
  1. a **question to the developer** in the review file and in the wrap-up (with evidence and options), or
  2. a line in `## Out of Scope` / a row in `OPEN_QUESTIONS.md` when it is a real decision for the user.
  Only the main session and the user decide whether it becomes a new story.
- Refactor only with green tests; the tests must not change unless they were wrong (then say so). Run `affected.ts`
  for the touched packages, then verify as step 4 says.

## 7. Done, acceptance and merge – 8. Wrap-up

Read `FINISH.md`: acceptance, `story-status.ts … done`, the pull request, the user's merge, the wrap-up – both lanes.

## When the story is wrong
Never guess. When a scenario contradicts another story, a rule or an ADR, can't be tested as written, or leaves a
decision open – and when a characterization test shows that the current behaviour differs from what the story
assumes:
1. Stop implementing that part. Mark it `[OPEN]` in the story and add a row to `docs/stories/OPEN_QUESTIONS.md`.
2. `node .claude/skills/implement/scripts/story-status.ts ST-NNN review` and tell the user. The fix goes through
   discovery in the main session: revise the story, run the spec linter, and let the user approve it again
   (`/review-stories`). Work already done on the branch stays.
3. New domain term → `CONTEXT.md` (domain-model skill). Architecture deviation → a `proposed` ADR (architect skill).
   An accepted ADR's decision is never changed in place (the hooks block it).
4. A `done` story is never reopened – a change to finished behaviour is a new story.

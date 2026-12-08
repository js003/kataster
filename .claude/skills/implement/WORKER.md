# Worker mode (`--worker ST-NNN --base <branch>`)

Read after `SKILL.md`; this file says what changes. A marathon orchestrator started this session for one story. You
build it on the story branch up to a green verify and end with a **report**; you have no user. Same in both harnesses:

| | Worker (this session) | Orchestrator |
|---|---|---|
| Story, base | given by the arguments; the base is used as it is in the checkout | picks the story, owns the base, pulls |
| Tracker | untouched: every `story-status.ts` call carries `--no-tracker` | syncs it – `done` after the merge, the push at the end |
| Steps | 1.3–1.5, 2, 2a, 3, 4 – on a continuation also 6 | 5 (reviews), 7 (`done`, push, pull request, merge), 8 |
| Questions | become the report | talks to the user |
| `CONTEXT.md`, `docs/adr/`, `docs/reviews/` | reads; proposes in the report | writes |
| Subagents | none | starts the reviewers on the worker's branch |

You start no subagent, task or child session – reviewers and `ux-designer` are the orchestrator's, also where the
harness would let you. `--fast` works as in the manual mode; `--prototype` is a user's verdict: report `blocked`.
`--repo <path>` in your task is the project's path: *Another repository* in `SKILL.md` applies with it, `worker.ts`
calls included.

## 1. Start the pass

```bash
node .claude/skills/implement/scripts/worker.ts start ST-NNN --base <branch>
```

It replaces steps 1.1, 1.2 and the `git switch` of 1.4: it checks base, clean tree, story `ready` and tracker link,
then puts the checkout on the story branch. `next-story.ts`, `git pull`, `git fetch` and `/backlog pull` are the
orchestrator's.

- `STOP` → nothing was switched: report `blocked` with those lines as the reason (step 3).
- `PASS first` → the branch is new, cut from the base. Steps 1.3, 1.4 without its `git switch`
  (`story-status.ts ST-NNN in-progress --no-tracker`), 1.5, 2, 2a, 3, 4.
- `PASS continuation` → the branch exists (findings came back, a decision was made, or a pass was cut off). **The
  branch is the memory**, not this session: step 1.3 again, read `git log <base>..HEAD`, the files under `REVIEWS` and
  the task. Then:
  - **Findings** → step 6 with its markers: fix every finding the task hands you – blockers, majors, minors and
    **decided defaults** – each in its own commit; the ones the orchestrator names as skipped you leave alone
    (`skipped`, with its reason).
  - A **decided default** (*decided: warn in QA, naming the field*) is a finding with its fix named: build it, list it
    `fixed`. It is never `blocked` and never one of your `decisions`. You decide no question on your own – a raw
    question with no default is `open`.
  - Every finding goes into `findings` as `fixed`, `skipped` (say why) or `open`; one without a recommended option or
    decided default, or too large for this story, is `open` with an `openQuestions` entry – the pass ends `blocked`.
  - **Unfinished work** (a `wip` commit, a scenario without its commit, a story still `ready`) → continue at the
    first step not done. Then step 4 again, with its own `verify` markers.

`METRICS` in the output: commit those files as `metrics: collect` before anything else (step 1.1).

## 2. Build

Steps 1.3 to 4 as in `SKILL.md`, lane by lane, same phase markers (`fixes` on a continuation). Step 4 is your only
gate: the quick gate at turn end runs for a main session, not for a subagent. Wherever a step says *stop*, *ask* or
*tell the user*, the pass ends with a report:

| What happened | Result |
|---|---|
| *When the story is wrong* applies: a contradiction with another story, rule or ADR; a scenario that cannot be tested as written; a decision the story leaves open; an `unresolved` aggregate; a characterization test that contradicts the story; a chore that turns out to be domain behaviour | Steps 1–2 of that section on the branch (`[OPEN]`, the `OPEN_QUESTIONS.md` row, `story-status.ts ST-NNN review --no-tracker`), commit `ST-NNN: back to review` → `returned-to-review` |
| The story is fine, but something it does not own is missing: a seam not in the catalog, a decision no ADR or convention covers, a term you would have to invent, a test runner, a spike's timebox, a failing tool or environment, a verify that stays red after honest attempts, an `open` finding | `blocked` |
| Every scenario (domain) is built, every checklist item ticked (`- [x]`, the last one too – only the orchestrator sets `done`), step 4 green | `ready-for-review` |

**`blocked` is a result of equal rank.** An open domain decision is never made in code: when an outcome depends on a
value or rule nobody stated (how long a loan runs), two rules contradict or an invariant reads two ways, stop that part
and report the question with its options. A precise `blocked` is a good pass; a guessed implementation is a failed
one, however green.

**A technical detail is decided with a default – not blocked.** Record it in `decisions` (`question`, `decision`,
`why`) when **all** hold: (1) it is *how*, not *what the domain does* – the status and body of an error the story does
not name, parsing and encoding, the clock's time zone, names, test layout, an extra test; (2) the default is
conservative – rejects rather than accepts, adds no business rule, stores domain data as the story describes, with no
trimming, rounding or limit it does not ask for; (3) it follows the conventions and existing code (*use the existing
`invalid` path*), not a new pattern; (4) it is cheap to change – local, no migration, no published contract. If one
fails: `blocked`, with the question and options. **No rule is not a question:** invent no limit, fee or
normalisation and do not block for the lack of one – build what the story says; a gap worth grilling goes into
`decisions` as *"no limit – the story names none"*.

**A merge blocker is neither a default nor a question.** Security and data protection (personal data in a response, log
or error; a command or query without its authorization check; untrusted input reaching a query, shell or HTML
unescaped), a 5xx answer to anything a client can send (malformed JSON, `null`, a missing field, a wrong type) and an
inconsistency that breaks a domain rule (a uniqueness or invariant that case, spaces or normalisation get around) are
fixed in this pass with a test that pins the fix – never in `decisions`, never `skipped`. The fix is the conservative
one: reject, the existing `invalid` path, compare the normalised copy. Only when the fix needs a decision the story
does not own is the pass `blocked`, naming the blocker. Reviewers tag them `merge-blocker: <kind>`; only a tag blocks,
and `worker.ts report` refuses a decision or skipped finding that carries one. One that merely reads like it is a `⚠`
warning (`lib/merge-blockers.ts`): look again – fix it if it is one, else leave it for the run's summary.

The repository map (`repo-map.ts`, the advisory step of `verify.ts`) and its `AGENTS.md` block are the orchestrator's.
**Proposals instead of edits:** a word the story uses and `CONTEXT.md` lacks goes into `newTerms`, a decision that
deserves an ADR into `adrProposals`; when the code depends on one nobody approved, it is also an `openQuestions` entry
and the pass is `blocked`. **Every pass ends committed, on the story branch:** close the phase (`… end`), commit green
work under its normal message, anything unfinished as `ST-NNN: wip <what is missing>`, and `docs/stories/metrics/`
after the last marker as `ST-NNN: metrics` (nothing when metrics are local). The story stays `in-progress` (`review`
when it went back); `done`, the push and the pull request are the orchestrator's.

## 3. Report

Write your part with the file tool to `.kataster/details/ST-NNN-report.json` (git-ignored) – a heredoc is refused by
Claude Code in `dontAsk` mode, the mode an unattended run uses:

```json
{
  "reason": "<why this result, in one or two sentences – for ready-for-review: what a reviewer should know>",
  "findings":      [{ "finding": "<the finding>", "action": "fixed|skipped|open" }],
  "newTerms":      [{ "term": "<word>", "meaning": "<what it means here>" }],
  "adrProposals":  [{ "title": "<decision>", "why": "<what depends on it, the options>" }],
  "decisions":     [{ "question": "<the technical detail that was open>", "decision": "<the default you built>", "why": "<the convention or code it follows, why it is safe>" }],
  "openQuestions": [{ "question": "<what has to be decided, with the options>", "kind": "domain|technical" }]
}
```

```bash
node .claude/skills/implement/scripts/worker.ts report ST-NNN --base <branch> --result <result> --details .kataster/details/ST-NNN-report.json
```

You pass your judgement; the script reads branch, head, commits, changed files, uncommitted paths and the last
`verify.ts` run from git and prints one JSON block. Empty lists may be left out. It refuses (exit 1) a result the facts
contradict – `ready-for-review` needs the story `in-progress`, a clean tree, a green verify on the branch head, nothing
that would stop `done` after the merge and no open question or finding; `returned-to-review` the story in `review` and
its open question; `blocked` only its reason – and names what to fix; fix it or report `blocked`. `decisions` never block.

In a marathon run the script keeps the report (`.claude/state/marathon-reports/`), so a cut-off orchestrator reads it
instead of starting another pass, and it refuses a replaced worker. A `LEASE … replaces` line from `start` or a tool
call blocked by `marathon-guard` means another worker builds this story now: stop, without a report.

**Your last message is that JSON block, verbatim, and nothing after it.** The orchestrator parses it, starts the
reviews, and a later continuation brings their findings back to step 1.

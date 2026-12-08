# Changelog

## Unreleased

**Kataster in a home repository (first step).** Kataster can stay installed in one repository and work on the
Kataster project of another one. Without the new option nothing changes.

- Scripts take `--repo <dir>` (or `KATASTER_REPO`); the installation is where the script lies, the project is
  `<dir>`, which must hold `.claude/project.json`. `kataster --repo <dir> q …` and `kataster lint-story --repo <dir>`
  do the same through the CLI. `export-run` keeps its own `--repo`.
- The hooks validate and protect a file in the project it belongs to (the nearest `.claude/project.json` up to its
  git work tree) and leave a repository without Kataster alone.
- The bash guard follows `cd <dir>` and `git -C <dir>`: `git -C <dir> push --force` is now blocked (it was not
  before, also in a normal installation), and the default branch of the repository a push goes to is protected.
- Skills and agents that run scripts or touch project files say how to work on a project in another repository.
- The code check and project checks hooks run in the project a file belongs to. A new hook, `project-context.ts`
  (Claude Code only), attaches the `AGENTS.md` files and path rules of another project once per session.
- Marathon, worker and adopt marathon keep their state, lease and reports in the project's `.claude/state/`; the
  home lists the projects with a run (`.claude/state/projects.json`) so the marathon guard finds them. Printed `git`
  hints carry `-C <project>`.
- Story metrics: markers stay in the home's state and name their project (`project`); entries, a session's pot and
  the report belong to that project.
- Installer: `init --home` installs only the tooling, `init --data` only a project's data and profile (its manifest
  names the home), `upgrade` knows both, `doctor --repo <dir>` checks a project from the home.
- Not yet: the stop gate and the session start read only the home (or `KATASTER_REPO`); the OpenCode plugin attaches
  no rules for another project; the adopt marathon drafter's path rules judge paths of its own repository; a
  `checks.yaml` command that runs a Kataster script resolves inside the project; no migration of a combined
  installation into home + data.

## 0.13.0 – 2026-12-08

A minor release with what the first real adopt marathon showed: the plan starts with the domain, a package too large
for one slice is adopted by its concepts, a concept slice can be drafted unattended in Claude Code, and in OpenCode an
agent no longer overrides your `deny`. Nothing to migrate. Concept slices have not run with real agents yet.

**OpenCode: an agent's `allow` no longer beats your `deny`.** OpenCode applies the rules of an agent file after every
config file (measured with `opencode debug agents`, 2.4.1), so an agent such as the `repo-analyst`, which allows the
shell as a whole, ran what the project denied.

- `kataster init` / `upgrade` follow each `allow` (and `ask`) of an OpenCode agent file with the project's rules, cut
  down to what that rule covers (`# from your OpenCode config`). Your `deny` wins again, your `ask` yields only to
  Kataster's own scripts, and the agent's own limits stay – a project rule never opens what the agent closes.
- The OpenCode config is merged before the agent files are written, so they carry the rules this run ends up with.
- `doctor` warns when your OpenCode rules changed since the last upgrade (`kataster upgrade` writes them).
- Not read: the global OpenCode config (`~/.config/opencode/`).

**A package too large for one slice is adopted by its concepts.** In the first real run five apps of a monorepo
(207 to 758 files) were left as *too large for one slice – needs a person to cut the scope*. Most of them are layered
inside (`api/`, `application/`, `domain/`, `infrastructure/`) with one folder per concept in each layer.

- The repository map adds the concepts of every package with more than 200 files to its concept slices
  (`within: <package>`): the first non-technical folder of a path names the concept across the layers, a file straight
  in a technical folder joins the concept its name holds, groups below eight files stay with the package, a concept
  still too large is cut one folder deeper. Fewer than two concepts is no cut.
- The adopt marathon plans these concepts in every repository, after the package, which keeps what no concept took.
- A concept's scope is its files and one import step, without the namesake pass: names like `command` or `dto` are
  shared by the whole package. On the trial repository the plan went from 25 slices and 70 left to 85 and one left.
- A run over a whole large repository is correspondingly long: plan it with `--max-slices`.

**The adopt marathon starts with the domain, not with the infrastructure.** In the first real run the plan put
`eslint-config`, `vitest-config`, `nest-config`, `nest-logging` and a dozen more shared packages before the first app,
because every app depends on them – a run with two slices would have drafted two lint configurations.

- A package that every consumer lists in `devDependencies` only is marked `tooling` in the repository map and left out
  of the plan (`LEFT … tooling`).
- `adopt.skip` in `.claude/project.json` lists package paths, globs or concept names the plan leaves out – for runtime
  infrastructure that no manifest tells apart from a domain library. A wrong entry stops the plan with its value.
- No slice waits for what is left out on purpose, and none of them rides along with a slice.

**A concept slice can be drafted unattended in Claude Code.** In `dontAsk` mode Claude Code refuses every edit below
`.claude/`, allow rules included (tried with 2.1: the Write tool is refused, an allowed script is not). The document of
a concept slice lives in `.claude/rules/<slug>.md`, so the drafter could not fill it.

- `slice-doc.ts <slug> --from <file>` replaces the text of an existing slice document with the file's and keeps its
  `paths:` – the text cannot widen where the document is loaded, and the option creates nothing.
- `adopt-draft.ts start` names the work file for a concept slice (`RULE`); `DRAFT.md` says to fill it there.

**Upgrade.** `kataster upgrade`, then `node .claude/skills/adopt/scripts/repo-map.ts` again so the map gets the
`tooling` mark and the concepts of large packages. The upgrade writes your OpenCode rules into the OpenCode agent files;
an agent file you edited is kept as a conflict and gets none – take the shipped one with `upgrade --force` (your file is
backed up) and carry your change over.

## 0.12.0 – 2026-12-08

A minor release. New: the adopt marathon (experimental – tried in one real run, two slices of a monorepo, see below),
`kataster q`, and `BACKLOG.md` / `DONE.md` instead of one growing backlog. Nothing to migrate. Two behaviour changes:
the agents pin their own model and effort instead of inheriting the session's, and an edited `implement/SKILL.md` or
`marathon/SKILL.md` is a conflict on upgrade (their cases moved into files of their own) – read those two sections.

**Adopt marathon (experimental): several slices drafted without you.** `/adopt` needs you for the whole session of a
slice, because the grilling sits in the middle. Now the two can be taken apart. One real run so far: two package
slices of a monorepo drafted in 23 minutes, twelve answers applied and the dependent slice revised twice. A concept
slice (`.claude/rules/<slug>.md`) has not run unattended yet.

```bash
/adopt --marathon            # drafts up to 4 slices on adopt/<date>; no push, no pull request
/adopt --marathon resume     # go on with a run that was cut off
/adopt answers               # apply your answers, finish the slices, open the pull request
```

- A script orders the slices upstream first from the repository map. Per slice `repo-analyst` subagents file their
  reports and a new agent, `slice-drafter`, writes the draft; every uncertainty becomes a question with evidence,
  options and a recommendation in `docs/domain/adoption/questions-<run>.md`, sorted by how much depends on it.
- You write `ok`, a letter, your own words or `talk` after **Answer:**. `/adopt answers` applies them, has the drafts
  that stood on a changed ID or term revised, asks the rest live, and runs Phases 5 to 7 only for slices with no open
  question. It can run as often as you like.
- A draft writes documentation only – never `target`, no tests, checks or stories – and a script checks that before
  the commit. A failed draft is parked on `adopt/<run>-failed-<slug>`, a revision that cannot be done is set aside
  (`adopt-questions.ts revise-skip`, branch `…-revision`) and its slice stays drafted until a later pass.
- Limits: `--max-slices 4`, `--max-questions 60`, `--max-failures 2`. **No cost or token budget yet.**
- What the code does wrong or untidily (a defect, lint or test gaps, missing encoding) is no longer a question: the
  drafter lists it under *Findings* at the end of the questions document, which needs no answer. In the first real
  run about 15 of 50 questions were of that kind.
- The analysts and the drafter run one plain shell command per call (no `cd … &&`, pipes or `git -C`): the
  permission rules of an unattended run refuse a compound command, and the first run had 31 such refusals.
- A concept that two import steps take past 200 files is planned with one step instead of left to you: through a
  barrel file (`index.ts` re-exporting a package) the second step reached nearly every other concept. The plan says
  *one import step* for such a slice.
- The single-slice `/adopt` works as before.

What you notice without running one:

- `package-doc.ts` and `slice-doc.ts` now say to fill the `[OPEN]` sections *from evidence and the user's answers*
  instead of *during the grilling*.
- `repo-analyst` can write, below `.kataster/adopt/` only.
- `slice.ts --json` no longer cuts a long answer off at 64 KB when its output goes into a pipe.
- `marathon-state.ts start-run` refuses while an adopt run is `running` (not while one waits for answers).

**Upgrade.** Nothing to migrate. An `adopt/SKILL.md` you edited is kept and does not route `--marathon` or `answers`;
an edited `repo-analyst` agent is kept too and cannot file its report. In OpenCode, run `kataster upgrade` after
changing `glossary` (the drafter's write rules name the files; `doctor` does not warn), and note that an agent's `allow`
rules win over a project `deny`. Before an unattended run read *Permissions for an unattended run* in the README,
including what Claude Code's `dontAsk` mode refuses under `.claude/`.

**Concept slices follow more imports.** The import graph behind `slice.ts` missed `./order.js` for a file written as
`order.ts`, `./order` for `order/index.ts` and every alias such as `@/orders/service`, so a scope could come out smaller
than the code. All three are followed now; aliases come from `paths` and `baseUrl` of the nearest `tsconfig.json` or
`jsconfig.json` and the configs it extends by relative path.

**What is finished is not read again.** `BACKLOG.md` listed every story, so it grew with the project and every read paid for
the stories that were long done; each adoption report was one growing file that the next `/adopt` read as "existing docs".
In the project the numbers were measured on (`docs/analysis/kontext-ansatz-b5.md`) `BACKLOG.md` had 3,911 words for 145 stories,
130 of them done, and `adoption-report.md` 29,380.

- `BACKLOG.md` now lists the open stories (every status except `done` and `superseded`, plus *Invalid Status*) – 530 words there.
  The progress line and the counts of every status stay; one line points to the new `DONE.md`, which holds the tables of the
  `done` and `superseded` stories. Both are generated by the same hook and script (`render-backlog.ts`), protected against hand
  edits, never synced with a tracker and listed for formatters (`kataster doctor`).
- `/adopt` writes the report of a slice to `docs/domain/adoption/<YYYY-MM-DD>-<slice>.md` and finds the earlier slices with `ls`
  and the *adopted slices* of the repository map, not by reading their reports.

**Upgrade.** Nothing to migrate. `BACKLOG.md` and `DONE.md` are written with the next story change (or `render-backlog.ts`); until
then the old `BACKLOG.md` stays valid. An existing `docs/domain/adoption-report.md` stays as it is. If a formatter reformats generated
files, `kataster doctor` names `docs/stories/DONE.md` next to `BACKLOG.md`.

**`q` asks the discovery files instead of reading them.** A skill that wanted to know what exists for an idea read
`events.yaml`, the context maps, the gap register, the data model, every ADR and the backlog whole – in the project the
numbers were measured on 136,000 words (about 190,000 tokens) before the first question. `q` answers from the same files
(`docs/analysis/kontext-ansatz-b4.md`); there is no index, every call parses the files again (0.3–0.6 s), so nothing can
go stale. It is read-only.

```bash
node .claude/skills/domain-model/scripts/q.ts <ID>                  # one element, linked elements as "ID – Name"
node .claude/skills/domain-model/scripts/q.ts aggregate AGG-x       # + its commands, events, hotspots, data model block
node .claude/skills/domain-model/scripts/q.ts context BC-x          # aggregates, commands, events, hotspots, context maps
node .claude/skills/domain-model/scripts/q.ts hotspots | term | adr list | adr NNNN | gaps BC-x | stories | conventions | find
node .claude/skills/domain-model/scripts/q.ts feature-pack --find "<words>"   # what /feature and /shape read first
kataster q …                                                        # the same, from a terminal
```

- `feature-pack` is the counterpart of the context pack for `/feature` and `/shape`: the matches, the best three contexts the
  matches point to (the others in one line each) with open hotspots whole, gaps and stories, the ADR list, the glossary terms
  of the words, the research files. No ADR text and no data model; both are one `q` away.
- `--json` prints the data; an unknown ID or section is exit 2 and names the three nearest. `story-context.ts` uses the same
  renderers (`lib/query.ts`, `lib/pack.ts`).
- Skills and agents say it: `feature`, `shape`, `event-storming`, `adopt`, `groom-backlog`, `implement`, `architect`,
  `domain-model`, `user-stories`, and `code-reviewer` / `acceptance-tester` in both harnesses (ADRs, conventions by section).
  `researcher` and `domain-architect` have no shell and stay as they are; giving them one would loosen them.
- Pre-approved like the other read-only scripts: `node .claude/skills/domain-model/scripts/*` in both harnesses. The
  `AGENTS.md` block has one line for it and stays at 350 words by dropping a sentence about package `AGENTS.md` files.

**Upgrade.** Nothing to migrate. The upgrade adds the script, `lib/query.ts` and the `ALLOW` rule (a project `deny` or
`ask` still wins) and replaces the managed skill and agent texts you did not edit; an edited `AGENTS.md` block stays a conflict.

**A story's metrics hold its own work.** Until now every message and every minute outside a phase went to the story that was
marked last. In the project the numbers were measured on (`docs/analysis/kontext-ansatz-b6.md`) that was about 511 million tokens,
41 % of the story totals, that belonged to other stories or to no story. It saves no context; it makes the cost per story reliable.

- A session's work between its phases is the **session's own pot** (`docs/stories/metrics/unassigned.json`), listed per session in
  `report`. What stays on a story is a **worker's** work between its phases – a subagent that marks exactly one story.
- A worker marks `kontext start` as its first action, before it reads the skill (both harnesses).
- New phase `orchestration`: `marathon-state.ts` opens it at `claim` and closes it at `result`, `escalate` and `release`, for the session
  that calls it, so the orchestrator's work on a story is counted for the story. A person in a terminal marks nothing.
- The report names the change: entries recorded before 2026-12-06 stay where they are and are counted in a warning; the *Unassigned* column
  of the story table shows only where there is something to show.
- A marathon budget counts the stories' phases (now with `orchestration`), not the sessions' pots.

**Upgrade.** Nothing to migrate; new entries follow the new rule. The agent files are managed and replaced if you did not edit them.

**The base load is shorter.** Three texts are in every turn of every session: the descriptions of the skills the model can
call, the descriptions of the agents and the managed block in `AGENTS.md`. Together they lose about 710 tokens
(`docs/analysis/kontext-ansatz-b3.md`); no rule is dropped, only the place it is said in.

| Text | Before | After |
|---|---|---|
| 12 skill descriptions (the ones without `disable-model-invocation`) | up to 413 characters | ≤ 160, each still says when to use the skill |
| 7 agent descriptions (both harnesses) | up to 370 characters | ≤ 200 |
| the `AGENTS.md` block | 531 words | 321 (346 with reviews and metrics kept local) |

- In the block, *Worker*, *Marathon*, *Research*, *Reviews* and *Backlog* are one line *Workflows* that points to the skill
  of that name. The skills and the agent files already hold those rules.
- `test/base-load.test.mjs` holds the limits (160 characters, 200 characters, 350 words in both variants of the block) and the
  words a skill description must keep to be found.

**Upgrade.** The descriptions are managed files and are replaced if you did not edit them. An edited `AGENTS.md` block stays
a conflict, as before: `kataster upgrade` says so and keeps yours; the shipped block is the new one.

**`implement` and `marathon` are read in parts.** A worker read all of `implement/SKILL.md` (5,555 words) although
the review, the merge, prototypes and spikes are not its steps, and a marathon orchestrator carried the recovery and
end-of-run text through every turn of every run.
`SKILL.md` now holds the normal path and names the file of a case where the case starts; nothing of the method, the
lanes or the gates changes.

| File | Words | Read by |
|---|---|---|
| `implement/SKILL.md` | 5,555 → 2,245 | everyone: steps 1–4, 6, *When the story is wrong*, and a table of the cases |
| `implement/WORKER.md` | 1,590 | a worker (`--worker`), after `SKILL.md`; was *Worker mode*, 1,953 words |
| `implement/REVIEW.md`, `FINISH.md` | 369, 463 | step 5 (an orchestrator once per run), steps 7–8 (manual mode) |
| `implement/PROTOTYPE.md`, `SPIKE.md`, `FOUNDATION.md` | 232, 138, 243 | `--prototype`, a spike, a foundation story |
| `marathon/SKILL.md` | 3,038 → 2,305 | the orchestrator |
| `marathon/RESUME.md`, `END.md`, `HARNESS.md` | 330, 297, 157 | `resume`, the end of the run, starting a worker |

- A worker reads 3,835 words instead of 5,555; a manual `/implement` in the domain lane 3,077. `story-worker` (both
  harnesses) and the OpenCode command `/implement` name `WORKER.md`.
- `WORKER.md` is the old *Worker mode* with repetitions of the steps taken out; every rule is still there
  (`test/skill-size.test.mjs` checks the rules `AGENTS.md` names). The two limits of the plan (`SKILL.md` 2,000 words,
  one file for a mode 1,200) are 2,245 and 1,590 here: the rest would have been rules.
- The check that no skill line says to commit `docs/reviews/` or `docs/stories/metrics/` without the local case now
  reads every `.md` file of the skills, not only `SKILL.md`.

**Upgrade – read this if you edited `implement/SKILL.md` or `marathon/SKILL.md`.** An edited file is a conflict and
`kataster upgrade` keeps yours; the new files next to it are created. Until you merge, a worker reads the old *Worker
mode* in `SKILL.md` and `WORKER.md` – the same rules twice, so you save nothing and it costs 1,590 words more.
`kataster doctor` now warns about this (*Skill layout of implement/marathon*). Merge your edits into the new files (a
project that changed the commit messages finds them in `SKILL.md`, `FINISH.md`, `WORKER.md`, `REVIEW.md` and
`PROTOTYPE.md` now), or run `kataster upgrade --force` – it writes a backup to `.kataster/backup/` – and make them
again. An unmodified install needs nothing.

**The context pack carries less that is settled and what it promised.** `story-context.ts` (the pack every worker,
`code-reviewer` and `acceptance-tester` reads) changes in four places; nothing else in the workflow moves.

- **Decided hotspots are one line.** An open hotspot stays whole in the YAML block. A hotspot with `status: resolved`
  is listed under *Resolved hotspots (decisions)* as `HS-n – <first sentence of the resolution>` (up to the first
  `. ` or `; `, at most 200 characters), with a pointer to `docs/domain/events.yaml` for the full text.
- **The ADR list leaves out what no longer binds.** One line per ADR (`NNNN Title`, `(proposed)` when it is not
  accepted, `– full text below` when the story names it) behind one `Files: docs/adr/NNNN-*.md` line. A superseded,
  rejected or deprecated ADR is not listed, and the line says how many are left out; one the story names is listed
  and quoted as before.
- **The data model finally arrives.** The filter wanted a `##` heading with the ID in backticks, which only the
  template in `.claude/skills/domain-model/templates/` produced, while the installed `docs/architecture/data-model.md`
  uses `### AGG-… – name` under `## Aggregates`. The pack now takes the block of the story's `aggregate` (of a task
  story: the `AGG-` IDs its text names) from a heading of level 2 to 4 that holds the ID, with or without backticks.
  The template is aligned with the installed one; existing data models of either layout work as they are.
- **New key `glossary` in `.claude/project.json`:** the files that hold the glossary, default `["CONTEXT.md"]` – what
  was read before, so nothing changes until you set it. The pack and `check-language.ts` read every listed file in
  the `**Term**:` format. A project whose `CONTEXT.md` says `Imports: docs/glossary.md` lists both files; before, the
  imported terms were invisible to the pack and the language check.

**Upgrade:** `kataster upgrade` adds `.claude/lib/pack.ts` and updates `story-context.ts`, `config.ts`,
`engineering.ts`, `domain-model/SKILL.md`, its data model template and `implement/SKILL.md`; a file you changed is a
conflict as usual. `project.json` and your docs are not touched and there is nothing to migrate. If `CONTEXT.md`
imports a glossary, `kataster doctor` now warns that `glossary` does not list it – add the key if you want the
imported terms in the pack. Mind the cost: the entries of every term a story uses make the pack longer (about 600
words for a domain story in a project with 230 terms), which the other changes of this entry do not make up for.

**Measured** on a copy of a 145-story project, 64 of them domain stories: the pack is 10 % shorter in words and 15 % in
characters (domain stories: 4,049 → 3,644 words); the hotspot lines save 554 words per domain story, the ADR list 232,
the data model block adds 381. With the glossary of that project listed the pack is 6 % longer in words and as long as
before in characters. `docs/analysis/kontext-ansatz-b1.md` has the method and the numbers.

**Behaviour change:** the agents no longer inherit the model of the session. `story-worker` had `model: inherit`
and so ran on whatever the session ran on; no agent set an effort level, so each ran at the session's. Every
Claude Code agent now pins both. `kataster upgrade` replaces the agent files; a project that edited one gets the usual
conflict and keeps its file.

| Agent | Model | Effort | Before |
|---|---|---|---|
| `story-worker` | `sonnet` | `high` | `inherit`, session's effort |
| `code-reviewer` | `opus` | `high` | `opus`, session's effort |
| `acceptance-tester` | `sonnet` | `high` | `sonnet`, session's effort |
| `domain-architect` | `opus` | `high` | `opus`, session's effort |
| `repo-analyst` | `opus` | `high` | `opus`, session's effort |
| `researcher` | `sonnet` | `medium` | `sonnet`, session's effort |
| `ux-designer` | `sonnet` | `medium` | `sonnet`, session's effort |

- **Why:** a `/marathon` session can now run on Sonnet at `medium` without weakening the worker, and a session on a
  strong model no longer makes the cheap agents expensive. The reasons are in the README (*Models and effort of the
  agents*). No `max`, no `xhigh`.
- **`agents` in `.claude/project.json` overrides `model` and `effort` per agent.** The installer writes the two
  values into the agent's frontmatter and tracks the file as written, so an upgrade reports no conflict.
  `doctor` fails on an invalid entry and warns when `project.json` and an installed agent differ. Nothing else of an
  agent can be set this way.
- **OpenCode agents are unchanged** (the model of the session). A fixed model needs a provider prefix; the README
  shows how to set one in your own `opencode.jsonc`.
- **Marathon:** the docs recommend `claude --model sonnet --effort medium` for the orchestrating session.
  `CLAUDE_CODE_EFFORT_LEVEL` still overrides every agent's effort.

## 0.11.0 – 2026-12-06

A minor release: the run export format is version 2 (#40). A reader of version 1 rejects the new files by their version.

- **The run export carries commits (`kataster.run` version 2).** A `git commit` in a shell call is a `commit` event
  next to the call's `tool` event; with `--repo <dir>` it brings the files of the commit and their diffs from git,
  matched by the printed hash or else by subject and time (also in the reflog, so the commit of the call comes
  before its later squash). Shell commands are cut to `--max-command` characters (default 1000), the body of a
  heredoc first. The ids of other sessions (`ses_…`, a UUID behind `sessionId`/`--resume`, transcript names and the
  sessions of this machine) are redacted. Calls on the harness's private files (`~/.claude`, OpenCode's
  directories) stay in the run without content; `--include-harness-files` exports them. A reader of version 1
  rejects the new file by its version.

## 0.10.1 – 2026-12-05

A patch release: the backlog sync has one name in both harnesses (#38, thanks @itrich).

- **The backlog sync is `/backlog` in both harnesses.** Claude Code names a skill's command after the skill, so
  `/backlog-sync` – the name every hint, guide and error message used – did not exist there. The OpenCode command is
  now `.opencode/commands/backlog.md` too, and all texts say `/backlog`. `upgrade` removes an unmodified
  `.opencode/commands/backlog-sync.md`. Script paths and permissions are unchanged.

## 0.10.0 – 2026-12-05

A minor release that takes five local deviations of a project off its hands (#28). `kataster upgrade` changes two
things by itself: a pnpm or bun project installs the tooling with its own package manager and loses the unmodified
npm lock file, and the first upgrade to this version replaces the `AGENTS.md` block once more, saving the previous one
to `.kataster/backup/`. The new settings keep their previous behaviour by default.

- **The tooling is installed with the project's package manager.** A pnpm project (`stack.packageManager`, else
  `repo.tooling.manager`) runs `pnpm install --dir .claude --ignore-workspace`, a bun project
  `bun install --cwd .claude`; everything else, yarn included, stays on npm. `.claude/package-lock.json` is not
  shipped to a pnpm or bun project, and `upgrade` removes an unmodified one it had installed. The lock file the
  manager writes into `.claude/` is yours to commit. The hints of `init`, `upgrade`, `doctor` and the session start
  name the matching command, and `upgrade` now says when the install failed.
- **The story branch name is configurable.** `repo.storyBranch` in `.claude/project.json` is a template with
  `{story}` – the story's file name in lower case – for example `"feature/{story}"`. `/implement`, the worker mode and
  `/marathon` use it, the context pack names the branch under `## Branch`, and `doctor` fails on an invalid pattern
  (which counts as not set). The default `"{story}"` is the name used so far, so nothing changes by itself. Change it
  between stories: a story in progress is looked for under the new name. `marathon/<date>` stays as it is.
- **Reviews and metrics can stay local.** `artifacts.commitReviews` and `artifacts.commitMetrics` in
  `.claude/project.json` (both `true` by default, so nothing changes by itself) keep `docs/reviews/` and
  `docs/stories/metrics/` out of git: `upgrade` adds the `.gitignore` lines and writes the `AGENTS.md` block to match,
  the skills commit only what git lists, a pull request carries verdict and findings as text, and `doctor` warns about
  a directory that is not ignored or still has tracked files. `init --local-reviews --local-metrics` starts that way.
- **An edit in the `AGENTS.md` block is no longer reverted silently.** The upgrade keeps an edited block and lists it
  as a conflict (`--force` replaces it). **On the first upgrade to this version** the block is replaced as before –
  there is no record yet to tell an edit from the old template – and the previous one is saved to
  `.kataster/backup/<timestamp>/AGENTS.block.md`; compare the two if you had changed it.
- **A conflict says whether it needs a merge.** `upgrade` lists the locally modified files in two groups: first those
  whose shipped version changed since the last upgrade, then the rest.
- **A backlog pull leaves an unchanged story alone.** `backlog-pull` (GitHub and Jira) rewrote every mirrored story,
  turning flow lists into block lists and dropping quotes, even when nothing had changed on either side. Such a story
  now keeps its bytes and is counted as `unchanged`. A story that did change gets only its changed frontmatter keys
  rewritten – quote style, list style, comments, key order and line endings of the rest stay – and `labels` in another
  order are not a change. A newly imported story is written like a hand-written one (`labels: [a, b]`, quoted
  `external.key` and `external.url`).

## 0.9.0 – 2026-12-05

A minor release with one new feature – the run export: one agent session as a redacted JSON file. Nothing changes
for an existing installation; `kataster upgrade` brings the new command.

- **Run export: one agent session as a JSON file.** `kataster export-run --session <id|transcript> --out <file>`
  writes a session of Claude Code or OpenCode – with or without a story – as `kataster.run` (version 1, with a JSON
  schema in `.claude/skills/metrics/schema/run-export.schema.json`): the ordered events (prompt, agent text,
  thinking without its text, tool call with command and cut output, file change as a unified diff, subagent start
  and end, waits) with start and duration, tokens per step and in total, working time apart from the time waiting
  for the user, the models and the harness version. The format knows no consumer. The story metrics' adapters read
  the session – they learned to return what a stream did, not only what it cost; OpenCode sessions are read from the
  storage of 2.2 and later (a session of 1.x is refused with a message).
- **The export is redacted before it is written.** Known secret formats, the value of every `NAME=value`
  assignment, the exporting shell's own secret variables, the session's working directories, home and temp
  directories, user names, e-mail addresses and the session's ids are replaced; `--redact <text>` names what only
  you know. The finished document is then checked once more: a known secret pattern that is still there stops the
  export with exit 1 and no file. Neither step can be turned off. The script
  (`.claude/skills/metrics/export/export-run.ts`) is not pre-approved for the agents – it reads any local session
  and writes to a path of the caller's choice, so an agent is asked before it runs.
- The mini JSON Schema validator moved from `lib/discovery.ts` into `lib/json-schema.ts` and learned `oneOf`.

## 0.8.0 – 2026-11-28

A minor release: the marathon fixes every review finding inside its story, as `/implement` does, and a run leaves no
follow-up stories behind. **Read *Behaviour changes* before you upgrade.**

### Behaviour changes

- **One fix pass gets every finding.** A review round with any finding – blocker, major, minor or question – sends
  the worker one pass with all of them. Two exceptions, counted with the new `marathon-state.ts review … --skip <n>`:
  a minor the reviewer itself marks as not worth fixing (a note `minor skipped: <finding> – <reason>`), and a
  question that is a real product or domain decision (an open question, or an escalation when it blocks the story).
  Before, minors and questions alone went to the merge and ended up in the pull request summary – in one real run
  6 stories left 8 skipped minors and 17 open questions.
- **The orchestrator decides questions with a conservative default.** A reviewer question with a sensible default
  goes into the worker's task as a finding with that default named, and into `decisions` with
  `"by": "orchestrator"`. The worker still decides nothing on its own; it gets decided defaults instead of raw
  questions and reports them as `fixed`, never as `blocked`.
- **No second review for minor fixes.** A pass for minors and decided questions alone ends with `THEN the merge – no
  second review`, and it is the story's only one (`minorPass` on the claim). Blockers, majors and merge blockers keep
  the rule they had: a `not accepted` verdict or a merge blocker sends the reviewer who gave it in again; the loop
  limits (`not accepted` twice, a merge blocker that survives its fix pass) are unchanged.
- **The merge gate checks what is left.** `merge-check` and `result … merged` refuse a merge while the last round's
  findings wait for their fix pass, a `minor skipped` note has no reason, or an open question is `technical` (only
  `domain` or `product` questions stay open – a technical one gets its default).
- **No follow-up stories.** No step of the marathon creates a story. A gap in the feature's story split becomes an
  open question suggesting to widen a story of the same feature that is not built yet.
- **A shorter summary.** *Open questions – your decision* lists only what needs the user; decisions taken with a
  default stay in their own section, one line each, marked when the orchestrator took them.
- **The same rule in `/implement`.** Step 6 fixes every finding in one pass – minors too – and decides a question
  with a defensible default; only a real product or domain decision goes to the developer. The reviewers say
  `no fix – <why>` for a minor that is not worth fixing and give their recommended answer to a question.

## 0.7.1 – 2026-11-27

A patch release with two fixes to `/adopt`'s repository map, found in a brownfield project during `/marathon`.

- **The repository map keeps concept slices adopted by meaning.** A slice marked with `repo-map.ts --adopt-slice
  <name>` whose name matches no generated cluster (`/adopt` names a domain by meaning, the scanner a cluster by file
  stem) was dropped by the next `repo-map.ts` run, and marking it again made `--check` report the map as stale – so
  the `/marathon` merge gate refused every merge. A refresh now keeps an adopted slice the scan no longer produces,
  unchanged and with its `adoptedAt`; the write and `--check` share one carry-over (`refreshRepoMap` in
  `lib/repo.ts`).
- **Git-ignored directories are not scanned.** Build output git ignores (e.g. a `runtime/` directory holding a copy
  of the workspace) no longer adds duplicate packages and cluster files to the map, so `--check` no longer depends
  on what happens to be built locally. One `git ls-files --ignored` call per scan; without git the fixed list of
  build directory names applies as before.

## 0.7.0 – 2026-11-26

A minor release with three new features – story metrics, the worker mode of `/implement` and the marathon run – and a
few changed defaults. **Read *Behaviour changes* before you upgrade from 0.6.x.**

### New

- **Story metrics.** `story-metrics.ts mark <ST-NNN|feature:<slug>> <phase> start|end` marks a phase; `/shape`,
  `/feature`, `/review-stories` and `/implement` mark theirs. Tokens (input, output incl. reasoning, cache
  read/write), model, harness, agent time and user wait time land append-only in `docs/stories/metrics/`, one entry
  per pass, stream and model; tokens outside every phase go to an `unassigned` pot. Claude Code is read from the
  transcripts (with `subagents/`), OpenCode from its database (read-only, `node:sqlite`, child sessions included).
  - `story-metrics.ts report [--story|--feature|--since] [--json]` prices the tokens from `metrics.prices` in
    `.claude/project.json` (no built-in prices – an unpriced model shows `–`), splits a feature's spec cost across
    its stories and compares `size` with the actual cost. `collect --since <ISO time>` finalises every session with a
    marker since then, idle or not.
  - `story-metrics.ts review ST-NNN <agent> --verdict … --blocker … --major … --minor … --question …` records one
    review: who reviewed, the verdict, the findings per severity. `/implement` records its reviews this way.
- **Worker mode for `/implement`.** `/implement --worker ST-NNN --base <branch>` builds one given story for an
  orchestrator, with no auto-pick and no `git pull`: the story branch is cut from `--base`, then context pack, test
  plan, characterization, red → green and `verify.ts` run as in the manual mode. The worker starts no reviews and no
  subagents (enforced by the new `story-worker` agent in both harnesses) and returns a JSON report instead of asking:
  `ready-for-review`, `blocked` or `returned-to-review`. A technical detail the story and the conventions leave open
  is settled with a conservative default and listed under `decisions`; a domain gap is `blocked`, never decided in
  code. `worker.ts start|report` read the facts from git and the last verify run, and `report` refuses a result they
  contradict. The manual mode is unchanged by this.
- **Merge blockers.** Security and data protection (personal data exposed, a missing authorization check,
  injection), a 5xx answer to client input and an inconsistency that breaks a domain rule (a uniqueness that
  normalisation gets around) are never a default, a skipped finding or an open question. Reviewers tag them
  `merge-blocker: <kind>`, and **only the tag blocks**. A text net also finds untagged look-alikes; it never blocks,
  it only lists them (in a marathon: *Possible merge blockers – please check* in the pull request).
- **`/feature` grills input and errors** (accepted values, limits, normalisation, error behaviour per command), and
  the conventions template has a matching *Input and errors* section, including the time zone of "today".
- **Marathon run (experimental, see below).** `/marathon` makes the main session the orchestrator of an unattended
  run in both harnesses: it plans and claims story after story, hands each to a `story-worker`, runs the reviews,
  merges accepted stories into `marathon/<date>`, verifies there and ends with one pull request to the default branch
  (a draft after a red verify) listing the escalations, open questions, defaults to confirm and the stories' metrics.
  You merge. `marathon-plan.ts` plans the next story; `marathon-state.ts` is the only writer of the run's state.

### Marathon is experimental

- **Serial only.** One worker at a time; `--n` other than 1 is refused.
- **The merge-blocker rules have not been through a real run yet** – only the test suite has exercised them.
- **An unattended run needs narrowly scoped permissions.** Set them before you leave a run alone – see
  [README → Permissions for an unattended run](https://github.com/hemi1986/kataster/blob/main/README.md#permissions-for-an-unattended-run). Pattern rules and the
  Kataster hooks are guard rails, not a sandbox.

How a run protects itself:

- **Stops** when nothing is left to plan, a limit (stories, failures in a row) or the optional token/cost budget is
  reached, after the foundation tasks when a different story is next (`--no-gate-foundation` turns that off), or at
  once on a red verify of the integration branch. `/marathon resume` goes on with a run that was cut off, also in the
  other harness.
- **One session at a time.** A lease records the orchestrator and each story's worker; a replaced session is refused
  by the scripts and blocked on every tool call by `marathon-guard.ts`. Scheduling work for later is blocked while a
  run runs. A worker's report is kept, so a resumed run reads it instead of starting another pass.
- **Merge gate.** `result … merged` is checked against git and the last verify run, and refuses a missing acceptance
  (below), a stale repository map and an open tagged merge blocker (`merge-check` refuses it before `git merge`). A
  merge blocker gets one fix pass and the same reviewer again; still there, the story is escalated.

### Behaviour changes – check when you upgrade

- **OpenCode automations are off by default.** `.opencode/opencode.jsonc` ships `"automations": false`, and
  `upgrade` adds it where none of your OpenCode configs sets the key. An automation runs later, outside the session's
  permissions and the Kataster hooks; in a marathon test run an agent whose shell commands were denied used
  `automation.create` to get around them.
  **Migration:** if you use automations, set `"automations": true` – before or after the upgrade; your value is kept.
- **A marathon merges no `domain`, `tech-task` or `spike` story without an accepting `acceptance-tester` review.**
  Only `chore` and `task` take the fast lane. This is a gate of the marathon run; the manual `/implement` has no new
  gate (the acceptance tester's verdict already is the acceptance there).
  **Migration:** none. If a story should skip the acceptance, it has to be a real `chore` or `task`.
- **The reviewers are stricter, in the manual mode too.** A merge blocker is a `blocker` for `code-reviewer` and
  `not accepted` for `acceptance-tester`, even where no rule of the story names it, and `/implement` never skips it.
  **Migration:** none; expect findings (for example a 500 on a malformed body) that used to be remarks.
- **New story field `feature: <slug>`.** `/feature` writes it next to the `feature:<slug>` label; the metrics report
  uses it. The linter now **errors** on more than one `feature:` label and on a field that does not match the label,
  and warns about a label without the field.
  **Migration:** run `npx kataster lint-story`; add `feature: <slug>` to stories that have the label, and keep one
  feature label per story.
- **Detail files instead of heredocs.** The new skills pass JSON to the scripts as files under `.kataster/details/`
  (git-ignored), because Claude Code refuses a heredoc in `dontAsk` mode.
  **Migration:** none from 0.6.3, whose skills used no heredocs. Skills or scripts of your own that call
  `worker.ts` or `marathon-state.ts` should pass `--details <file>`.
- **OpenCode now mirrors Claude Code's allow list – without loosening yours.** The workflow scripts,
  `git status/diff/log` and `gh issue/label` become `shell` allow rules in `opencode.jsonc`. An upgrade never makes
  your permissions weaker:
  - **Your `deny` always wins**, `shell * deny` included.
  - **Your `ask` yields only to Kataster's own scripts** (`node .claude/skills/*/scripts/*`). For `gh issue`,
    `gh label`, `git` and every other command it stays.
  - OpenCode applies the **last** matching rule, so a Kataster rule that would override one of yours is added **in
    front of it**. OpenCode also reads `opencode.json[c]` at the root and in parent directories and the older
    `permission` and `tools` keys *before* the list in `.opencode/opencode.jsonc`; a rule that would override one of
    those is **not added**. The same when such a file cannot be read.
  - `upgrade` lists what it held back, and `kataster doctor` warns for each of your rules that takes a Kataster rule
    out of work and says what follows (for example *the backlog sync will ask for approval*). It also warns when one
    of your rules stands *before* a Kataster rule that overrides it.
  - Your global OpenCode config (`~/.config/opencode`) is not part of the project and is not considered here:
    OpenCode applies the project's rules after it.

  Claude Code gains allow entries for the `metrics` and `marathon` scripts; there your `deny` and `ask` win anyway,
  and they stay as you wrote them.
  **Migration:** nothing is required. Run `npx kataster doctor`; to let a command run that one of your rules holds,
  move the Kataster rule behind yours (or change yours) – the upgrade keeps the order you choose.
- **More hooks, and metrics files to commit.** `.claude/settings.json` and the OpenCode plugin run `metrics.ts`
  (session start and end, shell calls, permission prompts – it adds the caller's session id to the scripts' marker
  commands) and `marathon-guard.ts` (inactive without a run). The workflow skills write
  `docs/stories/metrics/*.json`; commit them. `/implement` and `verify.ts` ignore uncommitted ones.
  Both harnesses check permissions against the rewritten command, so a command that a `deny` or `ask` rule of yours
  matches only as written is **not** rewritten – your rule applies. (If you then approve such an `ask`, that call
  runs without the caller's id: no marathon lease check and no token attribution for it.)
- **Project files are not rewritten.** `docs/workflow.md`, `docs/engineering/conventions.md` and the story README are
  yours. **Migration (optional):** compare them with `templates/` for the new *Input and errors* section and the
  worker/marathon flow.

### Fixes

- **`init` and `upgrade` no longer delete your Claude Code permissions.** A `.claude/settings.json` that is not plain
  JSON – a comment, a trailing comma, a byte order mark – was treated as empty and **overwritten**, with your `deny`,
  `ask`, `allow` and hooks. It is now left untouched; the run says so, `doctor` fails until the file is plain JSON,
  and the next upgrade wires the hooks in. This affects 0.6.3 and earlier: **if you installed or upgraded over such a
  file, compare `.claude/settings.json` with your git history.**
- **The Stop gate no longer loses the first changed file.** `stop-gate.ts`, `characterize.ts` and `affected.ts`
  trimmed the output of `git status --porcelain` before cutting off the status columns, which shifted the path of an
  unstaged file: the Stop gate skipped the first modified file (and ran nothing when it was the only one), and
  `affected.ts` lost every unstaged modification. All three now read `git status --porcelain -z` through
  `changedPaths()` in `lib/git.ts`.
- **`upgrade` keeps your comments in `opencode.jsonc`.** It parsed and re-serialised the file, so every comment and
  your formatting were lost. It now inserts only what is missing and leaves everything else byte for byte. Comments an
  earlier upgrade removed are not restored – take them from git history.
- **No npm warning about the `bin` path** when publishing.

## 0.6.3 – 2026-11-22

Follow-ups from the 0.6.2 upgrade report in #8.

- **`upgrade` keeps deleted files deleted.** A workflow file or docs skeleton file the project deleted is no longer
  re-created; `.claude/install.json` remembers it under `deleted`, and the skeleton files the installer created under
  `seeded`. `upgrade --restore` brings them back. Without `.claude/package-lock.json` the tooling install runs with
  `--no-package-lock`. `doctor` fails when a deleted workflow file is still referenced, e.g. a hook in
  `settings.json`. An installation from before this version counts a missing skeleton file as deleted.
- **Backlog scripts no longer run on `--help`.** `backlog-push`, `backlog-pull`, `backlog-status`, `jira-plan`,
  `jira-record` and `jira-import` print their usage for `--help`/`-h` and reject an unknown argument with exit 2
  before touching the tracker or the mirror.

## 0.6.2 – 2026-11-22

Follow-ups from #8.

- **Language rule for templates (#9).** The installed templates are English and are translated as they are filled.
  What scripts read stays English: frontmatter keys and values, the parsed headings and markers (listed in
  `docs/workflow.md`), Gherkin keywords and IDs. ADRs follow the artifact language.
- **Editorial edits to accepted ADRs (#10).** `protect-files` allows an edit that keeps `status: accepted`, keeps
  the `## Editorial changes` log and adds a dated line to it. A changed decision is still a new ADR.
- **Lint and format configs (#11).** `init` prints the ignore entries Prettier, ESLint and the root `tsconfig.json`
  need for Kataster's files, and `doctor` warns about missing ones. Neither edits a user's config.

## 0.6.1 – 2026-11-22

Fixes from a greenfield trial with German artifacts (#8).

- **The backlog pull keeps every field.** `backlog-pull` rebuilt the frontmatter from a fixed key list and dropped
  `aggregate`, `command`, `ui` and any other key, so domain stories failed the linter after a pull. It also wrote
  defaults such as `context: ""` into stories that never had them. A push followed by a pull now leaves the content
  unchanged.
- **Formatters no longer make the story mirror drift.** The sync compares the parsed frontmatter and the normalized
  body instead of bytes, so a formatter changing quote style or list layout is not a local change. Byte hashes in an
  existing `backlog-sync.json` still match.
- **The story sentence in the artifact language.** The linter accepts the form for `languages.artifacts` (built in:
  `de`, `Als <Rolle> möchte ich <Ziel>, damit <Nutzen>`) and custom regular expressions from
  `stories.sentencePattern`. English stays valid. Section headings, Gherkin keywords and IDs stay English.
- **`bash-guard` checks only the command that runs.** Quoted prose, `echo`/`printf`, commit messages and heredoc
  bodies no longer trigger it; `$(…)`, backticks, `bash -c` and `eval` are still checked, and quoted tokens such as
  `"--prod"` and SQL in a heredoc are now caught.
- **Smaller fixes.** The glossary language check skips `.opencode/` and `.kataster/`. `doctor` lists ADRs whose
  `status` is not in the frontmatter, because `protect-files` cannot protect them. `init` says when `--greenfield` or
  `--brownfield` overrides the detection. `domain-architect` knows it has no shell and leaves formatting to the main
  session.

## 0.6.0 – 2026-11-07

- **Research as evidence.** New read-only `researcher` agent (Claude Code and OpenCode) that searches specs,
  standards and exact-version official documentation and returns structured findings with source, retrieval date,
  tier and confidence – no writes, no shell, no decisions. `/research <question>` runs the workflow directly;
  `/feature --research` forces the step when the trigger list (auth/identity, security, payment, privacy,
  accessibility, performance, new technology) would not catch it.
- **Persisted research files.** Findings live in `docs/research/<topic>.md` with `topic`, `question`, `created`,
  `retrieved`, `expires` and `stack`; the main session writes them verbatim and computes `expires` from
  `research.expiryMonths` (default 12, month-end clamped). `research-check.ts` validates the format and expiry
  (`--topic`, `--referenced`, `--all`, `--json`) and `verify.ts` runs the referenced check as an advisory step.
- **Deterministic research gate.** Stories can cite `sources:` (an `https://…` URL or a local research file). A story
  with `risk: high` or a configured gate label (`security`, `auth`, `payment`, `privacy` by default, matched exactly
  or by prefix) needs at least one resolvable source before `ready-for-human-review`; `lint-story` warns for
  `draft`/`review`, `story-status.ts` and the validation hook block the transition. Existing `ready`/`done` stories
  stay green, and expiry is a warning, never a gate error. `sources` survives the GitHub/Jira backlog round-trip and
  appears in the implementation context pack.
- **Grilling integration.** `grilling`, `feature`, `shape`, `user-stories`, `review-stories` and `implement` cite
  research findings instead of inventing "best practice"; a finding that contradicts the model is a grilling
  question. `shape` adds `## Evidence` to the initiative and uses findings as a cost anchor, never as the estimate.
  The payload ships `templates/docs/research/README.md`, the research skill and template, and the installer allows
  the research scripts.

## 0.5.0 – 2026-11-07

- **Honest aggregate status.** Aggregates in `docs/domain/events.yaml` can be `target` (the default when the field
  is missing), `as-is` (a factual brownfield boundary, with `evidence`) or `unresolved` (the boundary is unclear
  and needs an open hotspot). The validator rejects `as-is` without evidence; the spec linter blocks a story on an
  `unresolved` aggregate from leaving `review`. `/adopt` and `domain-model` prefer `as-is`/`unresolved` over an
  invented aggregate.
- **Gap register.** `docs/domain/gap-register.md` gets one generated row per `as-is`/`unresolved` aggregate,
  linking the aggregate and both context maps. The managed block is refreshed by
  `node .claude/skills/adopt/scripts/gap-register.ts`; decisions live outside it.
- **Slices by concept, not by package.** The repository map marks generic layer packages (`services`,
  `repositories`, `utils`) instead of proposing them as domains, and clusters files by shared concept stems and
  tables. `/adopt` accepts a package path, `--paths`, `--route`, `--table`, `--event`, `--cluster` or a term;
  `slice.ts` resolves the candidate files across layers and the user confirms the scope. A cross-cutting slice
  documents its domain in `.claude/rules/<context>.md` with `paths:`; `<package>/AGENTS.md` stays for real
  domain packages.
- **Characterization tests before test-first.** `characterize.ts --story ST-NNN` (or `--changed`/`--base`) names
  the affected source files and the tests it finds. In the domain lane, an affected path with no test for the
  behaviour about to change gets a characterization test first: current behaviour pinned, green on unchanged code,
  committed separately, then the story tests. A discrepancy is a finding – the story goes back to `review`, never
  the test to the expected value. The fast lane skips this except for an explicit refactoring.
- **As-is and target are separate.** `docs/domain/context-map.md` is the target map; `/adopt` writes only
  `docs/domain/context-map.as-is.md` and links both through the gap register. `/shape` and
  `/improve-codebase-architecture` write the target map; `/bootstrap`, `/feature` and `domain-architect` do the
  same. Existing projects keep their `context-map.md` as the target – no file is moved or renamed.

## 0.4.0 – 2026-11-03

- **Spec-driven instead of corporate roleplay.** The `product-owner`, `requirements-engineer` and `lead-dev`
  subagents are gone (Claude Code and OpenCode). The main session writes stories as a spec engineer with three
  lenses – domain, architecture, testability – instead of handing them to simulated roles. The `ux-designer` stays
  as an on-demand utility for `ui: true` stories and the prototyping phase; it never gates.
- **1-command rule.** One `type: domain` story = one command + its events on one aggregate, at most 4 Gherkin
  scenarios. `aggregate` and `command` are required frontmatter and are cross-checked against
  `docs/domain/events.yaml`; the events must be exactly what the command produces. `type: story` remains valid as a
  legacy alias and is reported as a warning.
- **Deterministic spec linter.** `node .claude/skills/user-stories/scripts/lint-story.ts [ST-NNN|file]` and
  `kataster lint-story` check frontmatter, required fields, referential integrity, `Given/When/Then`, the scenario
  limit and unique titles – no LLM, no tokens. The same rules run in the PostToolUse hook, `story-status.ts` and
  `verify.ts`. Green → `ready-for-human-review`; only the user approves `ready`.
- **Fast lane.** `type: chore` and `type: task` for UI tweaks, refactorings, dependencies and setup.
  `/implement --fast` (or automatic detection) does branch → implement → lint/typecheck/unit tests → pull request,
  without Gherkin matching or formal subagent reviews. `type: tech-task` and `type: spike` keep their behaviour.
- **Reviews report, they do not plan.** `code-reviewer` and `acceptance-tester` no longer create, split or revise
  stories; a finding is fixed in the story or handed back as an open question. Review effort follows the diff, not a
  T-shirt size. `size` is no longer a gate.
- **Installer prunes retired workflow files.** `upgrade` deletes the manifest-tracked files named in `OBSOLETE`
  (the removed agents). Locally modified files are kept and reported; `--force` backs them up first. Optional
  extras and user-added agents are never pruned.

## 0.3.1 – 2026-11-02

- **Optional prototyping, owned by the UX designer.** New `prototype` skill (adapted from Matt Pocock's, MIT) builds
  a throwaway self-contained HTML prototype for one design question: several structurally different UI variants
  (`ui`) or a clickable state model (`logic`). `/feature --prototype[=ui|logic]` – or a proposal from the UX frontier
  during grilling – runs it between grilling and the stories; `/implement --prototype` settles an open UI question
  before the test plan. The verdict goes into the story (`Prototype: …`) and, when it is a recurring rule, into
  `docs/product/ux-guidelines.md` as a G-number. The prototype lives under `docs/prototypes/<slug>/`, is captured on
  a throwaway branch `prototype/<slug>` and is never merged.
- **Credit where the workflow comes from.** `.claude/THIRD_PARTY_NOTICES.md` lists which skills are derived from
  [Matt Pocock's skills](https://github.com/mattpocock/skills) – some adapted, some copied verbatim – and carries his
  MIT license text. The file ships with the payload and lands in every installation; the README has a Credits
  section.

## 0.3.0 – 2026-10-31

- **Removed the optional extras and the vendored `shadcn` skill.** `--with` is gone; the CLI fails with a clear
  message instead of reading the value as a directory. The payload no longer ships third-party content: install a
  UI skill such as shadcn/ui in the project that needs it. An installation made with `--with shadcn` keeps the files
  under `.claude/skills/shadcn/`; `upgrade` leaves them alone and drops the stale `workflow.extras` field from
  `.claude/project.json`.

## 0.2.1 – 2026-10-31

- Releases are published from CI with npm trusted publishing (OIDC): pushing a `v*` tag runs the type check and the
  test suite, verifies that the tag matches `package.json`, and publishes with provenance attestations – no token
  in the repository, no one-time password. `guide/release.md` documents the setup and the manual fallback.
- The repository is maintained in the open: `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, issue and pull
  request templates, Dependabot for the tooling dependencies and a protected `main` (pull request required, green
  CI, squash only).

## 0.2.0 – 2026-10-31

- **Renamed from La Guardia to Kataster.** The CLI is `npx kataster`, the state directory is `.kataster/`, the
  managed block markers are `kataster:*`, the OpenCode adapter lives in `.opencode/plugins/kataster/`, the env var is
  `KATASTER_NODE` and the default backlog label prefix is `kataster`. `upgrade` migrates an existing installation in
  place (state directory, plugin path, markers in `AGENTS.md`/`CLAUDE.md`, `.gitignore`); `doctor` reports leftovers.
  An existing `.claude/project.json` keeps its own `backlog.labelPrefix`, so labels already in GitHub or Jira stay
  valid – rename them by hand if you want them to follow.

- New `/shape` skill: the step between an idea and `/feature`. It grills a large idea, places it (existing or new
  bounded context, shared library), maps change vs. new work, slices it, and produces a cost range with basis and
  confidence. It creates no stories; the brief lives in `docs/product/initiatives/<slug>.md` and ends with one
  recommendation (go / slice 1 / spike / discover / park / no-go). `--dry-run` writes nothing. A partially adopted
  repository or an analogous service is used as evidence, never as a template.
- `/feature` accepts a reference: `ST-NNN`, `#issue`, a Jira key or URL, or a Jira issue exported through MCP.
  A read-only `feature/scripts/intake.ts` resolves it, finds the linked local story by id or `external`, and returns a
  route – continue a draft, review, implement, treat finished behaviour as a new story, send a bug to a regression
  story, or run the feature pipeline. The ticket is evidence, not a specification: criteria are grilled, the source
  is recorded in the story, and `external` stays owned by the backlog sync.
- Brownfield adoption in slices: `/adopt` now builds a deterministic repository map first
  (`docs/architecture/repo-map.json`/`.md`), then adopts one domain plus at most one shared library per session.
  The map knows packages, internal dependencies, consumers and an adoption ranking.
- Monorepo tooling detection (Nx, Turborepo, Bazel, pnpm/npm/yarn workspaces, Go, Cargo, Gradle, Maven) in
  `.claude/project.json` → `repo.tooling`; commands per package and affected tests use that tool.
- Per-package docs: `<package>/AGENTS.md` (purpose, entities or public API, interfaces, pitfalls, boundaries) plus
  a one-line `<package>/CLAUDE.md` importing it, so Claude Code and OpenCode load them only when working there.
  The root `AGENTS.md` stays free of domain and keeps structure, commands and hard conventions.
- An existing `CLAUDE.md` now gets the `@AGENTS.md` import without losing its house rules; without the import,
  Claude Code would read only the project's own file and never load the workflow instructions.
- Brownfield adoption no longer creates stories by default. It records a gap register in the adoption report;
  `/adopt <scope> --stories` turns the selected gaps into a backlog when the user wants one.
- The installer preserves project hooks under `.claude/hooks/` on upgrade; only its own exact hook commands are
  replaced.
- `verify.ts` warns when the generated repository map is stale.
- Architecture boundaries as data: `docs/architecture/boundaries.yaml` (first matching `from` → `to` rule wins),
  a JS/TS import scanner or a `command` engine for dependency-cruiser, Nx, Bazel, ArchUnit, import-linter, and
  `docs/architecture/boundaries.baseline.json` for baseline/ratchet. `--init` writes a proposal; existing
  violations are frozen; only new ones fail.
- `docs/engineering/checks.yaml` and the `project-check.ts` dispatcher: project-owned checks run at edit time
  (changed file only) and at Stop/CI. Wired once in Claude Code and OpenCode, never per package.
- `rule-doc.ts` scaffolds and validates `.claude/rules/*.md` with `paths:` frontmatter; directory rules stay in
  `<dir>/AGENTS.md` so both harnesses load them on demand.
- Turborepo tool graph: `repo-map.ts` asks `turbo run <task> --dry=json` for the real package/task edges and stores
  them as an optional `toolGraph`; without Turbo it falls back to manifests. `affected.ts` maps changed files (or
  `--base`) to affected packages, follows dependents of shared libraries, and emits the native Turbo/Nx/Bazel/pnpm
  command; `--run` executes it. `/implement` uses it for the fast loop, `verify.ts` remains the full gate.
- Nx and Bazel tool graphs: `nx graph --file=<temp>` is resolved to package names (Nx project names need not match,
  e.g. `billing` vs `@acme/billing`) and kept in `toolGraph.projectNames` so `affected.ts` emits
  `nx run-many -p billing,…`; Bazel packages and edges come from the `deps` attributes in `BUILD`/`BUILD.bazel`,
  so no Bazel server or toolchain is needed. Both stay enrichment: no tool, no graph, manifest fallback.
- Path-scoped rules in both harnesses: `.claude/rules/*.md` stays the single source of truth, Claude Code scopes
  it natively by `paths:`, and the OpenCode plugin calls the new `path-rules.ts` hook whenever a file is read or
  written to attach each matching rule once per session as a keyed instruction entry. The rule body is sent
  without its frontmatter; the scope is stated in the first line.
- Backlog backends: stories can stay local (default), live in GitHub Issues (`gh`) or in Jira (`mcp-atlassian`).
  With a tracker, `docs/stories/` is a synchronized local mirror, `ST-NNN` stays the stable id and the tracker key
  lives in `external`. Only the backlog core syncs; reviews and open questions stay local.
- New `backlog` skill and `/backlog-sync` command: status, pull and push, with conflict detection, backups and a
  three-way sync state. GitHub syncs deterministically; Jira is driven through MCP with plan/record/import scripts.
- `kataster init --backlog local|github|jira`, provider config in `.claude/project.json`, `doctor` checks for `gh`,
  the Jira project and the MCP server.
- Story schema and validator understand `external` and refuse a `ready`/`in-progress`/`done` mirror story without a
  tracker link.

## 0.1.0 – 2026-10-29

First standalone release.

- `kataster init | upgrade | doctor` with stack detection, project profile and idempotent install
- Merges into existing `AGENTS.md`, `.claude/settings.json`, `.opencode/opencode.jsonc` and `.gitignore`
- Greenfield entry point `/bootstrap`: vision grilling → event storming → domain model → architecture → UX →
  foundation stories
- Brownfield entry point `/adopt`: five parallel `repo-analyst` lenses → evidence-based domain draft → grilling →
  gap stories
- `repo-analyst` agent (read-only) for OpenCode and Claude Code
- Project profile `.claude/project.json` replaces hardcoded project assumptions; `verify.ts` runs its commands
- `docs/engineering/conventions.md` replaces the project-specific conventions skill; the original is kept in
  `examples/` as a reference
- Optional `shadcn` skill moved to `extras/` (`--with shadcn`)
- Guardrails generalized: deploy providers, database tools, default branch from the profile

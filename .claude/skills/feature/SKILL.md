---
name: feature
description: Entry point for a new feature or change once the initial discovery is done – accepts a free-text idea, an existing story (`ST-NNN`) or a ticket (`#123`, `PROJ-123`, URL), grills the idea, runs a focused event storming, updates domain model and ADRs, derives stories into the backlog (local, or the tracker mirror) and runs the story review; bug tickets go to a regression story instead; `--prototype` adds a throwaway prototype before the stories; `--research` forces the research step for a cross-cutting question.
disable-model-invocation: true
argument-hint: "<idea | ST-NNN | #issue | PROJ-123 | URL> [--prototype[=ui|logic]] [--research]"
---

# New Feature

The argument is a feature idea, an existing story or a ticket. Empty → ask the user for it first.
Pick a short kebab-case slug for it (e.g. `order-photos`); stories get the field `feature: <slug>` and the label
`feature:<slug>`.
`--prototype[=ui|logic]` is a flag, not part of the idea: strip it before resolving a reference. It asks for a
prototype before the stories are written; without a branch the `prototype` skill picks it from the question.
`--research` is a flag too: strip it before resolving a reference. It forces the research step for a topic the
trigger list in step 2 does not catch.

**Metrics.** Mark each step on the feature with
`node .claude/skills/metrics/scripts/story-metrics.ts mark feature:<slug> <phase> start|end`, each marker as its own
command (the `metrics` skill explains it): `grilling` (steps 1–2b), `event-storming` (3), `domain-architect` (4),
`story-writing` (5); step 6 marks itself through `review-stories`. The stories' `feature: <slug>` is how the
report shares this cost. On the `continue-story` route, use the story's feature (or `ST-NNN` when it has none); the
bug path has no slug – mark `story-writing` and `review-stories` on the bug story once it exists.

**Another repository.** When the project is not the repository this session runs in (Kataster installed once in a
home repository), first get the project's path the way this repository's `AGENTS.md` says – never guess it, and ask
when it is unclear which project is meant. Then add `--repo <path>` to every `node .claude/skills/…` call, read and
write every project file (`docs/`, `CONTEXT.md`, `.claude/project.json`) below that path, and name the path to every
subagent you start.

## 0. Intake – when the argument is a reference

A reference is `ST-NNN`, `#123`, `PROJ-123`, a GitHub/Jira URL, or a Jira issue passed with `--from <issue.json>`.
Resolve it before asking anything:

```bash
node .claude/skills/feature/scripts/intake.ts <reference> --json
# Jira: fetch the issue with jira_get_issue, write it as JSON, then
node .claude/skills/feature/scripts/intake.ts PROJ-123 --from <issue.json> --json
```

The script is read-only. It returns the source, a matching local story (by id or `external`), signals and a `route`.
Follow the route:

| `route` | What to do |
|---|---|
| `continue-story` | Read that story and treat it as the idea. Its open questions are the first grilling frontier. Do not create a parallel feature. |
| `review-story` | Stop; run `/review-stories <id>` (or revise the story if it is still being written). |
| `implement-story` | Stop; the next command is `/implement <id>` – with `--prototype` if the user asked for one. |
| `new-story` | Finished behaviour is final; continue as a new feature and name the old story as the predecessor. |
| `bug` | Use the bug path below, not the feature pipeline. |
| `feature` | Continue with step 1. |

Before grilling, summarize the source in 3–5 lines and ask the user to confirm it – problem, requested behaviour,
acceptance hints, contradictions. A ticket is **evidence, not a specification**: grill its acceptance criteria,
separate solution language from the problem, and record contradictions with `CONTEXT.md`, `events.yaml`, ADRs or the
UX guidelines. Record the source in every derived story as `Source: <ref> (<url>)` under `## Context`. Never write
`external` by hand – the backlog sync owns it.

### Bug path

A bug is behaviour that contradicts what the model already documents. Check `CONTEXT.md`, `events.yaml`, accepted
ADRs and `docs/product/ux-guidelines.md` first.

- **Documented behaviour, code deviates** → one story, `type: story`, label `bug`, with a regression scenario that
  reproduces the report and at least one edge case. No new events or commands; link the affected event if one
  exists. Then `/review-stories` and `/implement` as usual.
- **The documented rule itself is wrong** → this is a feature: the rule changes, so run the normal pipeline and say
  so in the wrap-up.
- **No model yet** (brownfield not adopted) → do not invent one from the bug; record the finding and point to
  `/adopt`.

Do not run an event storming for a bug and do not create a feature slug unless the rule changes.

## 1. Preparation
Mark `grilling start` (it ends after step 2b). Read `docs/product/vision.md` and `CONTEXT.md` whole. Find out what already exists for this idea before asking anything: `node .claude/skills/domain-model/scripts/q.ts feature-pack --find "<key words of the idea>"` answers it in one call (add `--context BC-x` for a known context, `--feature <slug>` for a feature) – matches, the context with its hotspots, gaps and stories, the ADR list, glossary terms, research. Ask further with `q <ID>`, `q aggregate`, `q adr NNNN`, `q conventions "<section>"`; read a whole file only to edit it. With an intake result, use its source and matching story instead of searching from scratch. If a linked story exists, pull the tracker first (`/backlog pull`) so the mirror is current.

## 2. Grill the idea
Call the `skill` tool four times, for `grilling`, `domain-model`, `architect` and `ux-design` (the first three are the set of `/grill-with-docs`, which can't be called from a skill). Grill the user until the frontier is empty and they confirm a shared understanding. The grilling carries the three perspectives the spec linter cannot check – product, engineering, UX. With an intake result, the ticket's claims and the intake's `signals` seed the frontier; unresolved comments and contradictions are the first questions. Typical branches:
- **Research – does the idea rest on an external fact?** Auth/identity, security, payment, privacy/data protection, accessibility, performance, a new library or technology, or `--research`: load the `research` skill before grilling the affected branch. Check `docs/research/` first; a trigger is not a mandate, and one run covers a topic, not a story. Findings enter the round as cited recommendations – evidence, not decisions.
- **Product**: Which problem, for which user group, and what value? Measurable outcome? Does it fit the vision, or touch a non-goal? If it changes scope → update `docs/product/vision.md` with the user. Must vs. could – what ships first?
- **Engineering**: Which existing code, data and stories change? Is there a migration? What is hard to test? Where does it cut into stories – one command per story, at most 4 scenarios?
- Which existing processes, events and stories does it change? What's explicitly out of scope?
- **Input – what does every command accept, and what not?** For each field: required or optional, its form (a
  pattern, a range), its limits (length, amount – or explicitly none), how it is normalised before it is checked and
  stored (trimmed, case-folded, as entered), and which values count as equal (an e-mail address in another letter
  case). Then the error behaviour: what the actor sees for each rejection, and – where the conventions do not say it
  already – for input that is not even the expected shape. Every value a scenario's outcome depends on is named
  with a number or a rule (a loan period, a deadline, a threshold); a value nobody names becomes the worker's
  question in the middle of a run. Answers that hold for every command go into `docs/engineering/conventions.md`
  (*Input and errors*), the rest into the command's `rules` and the aggregate's `invariants` in `events.yaml`.
- **UX – does a person see anything?** Almost always yes – then the UX frontier of `ux-design` belongs in the rounds: entry point, the screen's one job, what is shown before acting, what happens afterwards, the rejected, empty, full and no-permission cases, and the UI wording. A feature whose screens nobody named gets them by accident. Stories with a frontend part get `ui: true`.
- **Prototype – is paper enough?** When the UX frontier leaves a structural layout choice, a flow or a state model that cannot be settled in words, the UX lens proposes a prototype: one question, the branch (`ui` or `logic`), the variants or scenarios, and a timebox. The user decides. `--prototype` makes it explicit. Do not propose one for polish or for a question a guideline already answers. If it is agreed, run step 2b before the event storming.
- New or changed terms → `CONTEXT.md` inline.
- An architectural trade-off → ADR (`status: proposed`) only if the architect skill's three criteria hold.

Don't move on before the user confirms. Mark `grilling end` here – or after step 2b when a prototype runs.

## 2b. Prototype (optional)

Only when the user asked (`--prototype`) or the grilling agreed on it. Load the `prototype` skill and follow
it. In short:

1. **Question and branch.** Name the one question and pick `ui` (what should it look like) or `logic` (does
   the state model feel right). Write both at the top of the prototype and in its `README.md`.
2. **Delegate to `ux-designer`** with the question, the branch, the variants/scenarios, the timebox and the
   target `docs/prototypes/<slug>/`. It writes a self-contained HTML prototype there – no application code,
   no tests, no persistence, no shell.
3. **The user looks and decides.** Open the file, flip the variants or press the buttons. The verdict is the
   user's, not the agent's.
4. **Capture.** The decision goes to `ux-designer` for `docs/product/ux-guidelines.md` (a G-number when it is
   a recurring rule). Commit `docs/prototypes/<slug>/` on a throwaway branch `prototype/<slug>`, push it only
   if the user wants to share it, then return to the branch you were on. The branch is never merged.
5. **Into the story.** In section 5 you write the verdict and the branch pointer into the story's `## Context`:
   `Prototype: prototype/<slug> – <question> – <verdict>`, and the scenarios reflect the decision. The
   `ux-designer` never writes the story itself.

If the question needs the real application (an existing page, real data), say so: that is an in-app prototype
and belongs to `/implement`, not to discovery. If the prototype does not answer the question within its
timebox, stop and record what is known.

## 3. Focused event storming
Mark `event-storming start` / `end` around this step. Read `.claude/skills/event-storming/SKILL.md` and follow it with the feature as focus: phases 1–6 (phase 0 is covered by step 2), 7–8 only if aggregates or contexts are affected. Capture the feature as its own flow (`FLOW-<FeatureName>`) and write `docs/domain/events.yaml` after every phase.

## 4. Domain model & architecture
Mark `domain-architect start` / `end` around this step when anything below runs; skip the markers when nothing does.
- Contexts, aggregates or the data model affected → delegate to `domain-architect` with the file paths, the changed/new IDs from `events.yaml` and a clear task.
- An architectural trade-off came up that wasn't recorded during grilling → offer an ADR per the architect skill's three criteria (`status: proposed`, the user accepts).
- A UX decision changes or adds a guideline → delegate to `ux-designer`: write exactly these decisions into `docs/product/ux-guidelines.md`. A prototype verdict is a decision like any other; the branch pointer and the verdict go into the story through step 5. The audit of existing screens belongs to `/groom-backlog`, not to the feature.

## 5. Stories
Mark `story-writing start` / `end` around this step. Write the stories yourself as the spec engineer (the `user-stories` skill is the method): derive one story per new or changed command, policy or read model; name `aggregate` and `command` (exactly one each), the event/command IDs, `ui: true` for every story with a frontend part, `type: chore`/`task` for non-domain work, `feature: <slug>` and the label `feature:<slug>`, the label `bug` for the bug path, the source reference (`Source: <ref> (<url>)`) for every story derived from a ticket, the research files they cite (`sources: [docs/research/<topic>.md]`) with adopted/rejected findings and their reasons in `## Context`, the UX decisions from step 2 (with the G-numbers of the guidelines they reference), the prototype verdict and branch pointer from step 2b, and existing stories that need revising. Do not merge two commands into one story; if the cut needs more than 4 scenarios, split it. Finished stories get `status: review` and are run through the spec linter.

## 6. Review
Read `.claude/skills/review-stories/SKILL.md` and follow it with the story IDs from step 5 as the arguments (only this feature's stories, not everything in `review`). The spec linter must be green before a story reaches `ready-for-human-review`; the user approves every change and every `ready`. There is no separate review subagent.

## 7. Wrap-up
Summarize: the source and the route taken (idea, ticket, existing story or bug), glossary changes, new/changed events, ADRs proposed, research files created or refreshed and the findings the user adopted or rejected, a prototype run and its verdict (if any), stories created and their review outcome (`ready` vs. still open), open hotspots/questions. Point to `docs/stories/BACKLOG.md`, where `ready` stories are queued for the engineering workflow. For a bug, say which documented rule was restored, or that the rule changed and became a feature.

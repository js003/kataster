/**
 * The only writer of .claude/state/adopt-marathon.json – the state of an adopt marathon run. Every write happens under
 * a lock file and replaces the state atomically; a stale lock is broken with a warning, a broken state file is an
 * error and is never overwritten. The decisions are lib/adopt-marathon.ts; this script reads the facts for them.
 * It commits and resets nothing: commits are the orchestrator's own git commands, checked here afterwards.
 *
 *   start-run [--base <branch>] [--max-slices 4] [--max-questions 60] [--max-failures 2]
 *       Starts a run: names it after the day, cuts `adopt/<date>` from the base (the default branch) and writes the
 *       state. Refuses while a story marathon is running or an earlier adopt run is not finished.
 *   plan
 *       Stores the whole plan once, from the committed repository map, and writes the scope file of every slice.
 *       Exit 3 = there is nothing to adopt.
 *   claim <slug>
 *       Takes the next slice of the plan. Exit 3 = the run has to stop (failures in a row, unanswered questions,
 *       slice limit, nothing left).
 *   evidence <slug>
 *       Every lens has filed its report → the drafter may start.
 *   slice <slug> drafted
 *       Ends the claim, checked against git and the question store at HEAD.
 *   slice <slug> failed --reason <text>
 *       Ends the claim once the run branch is back at the slice's start commit, the draft parked on its own branch.
 *   release <slug>
 *       Gives a claim back as if it had not been taken; only while nothing is written.
 *   resume
 *       Goes on with a drafting run that was cut off and says how. The calling session takes the run over: the
 *       orchestrator and the drafter before it are superseded (lib/lease.ts).
 *   answers-start
 *       `/adopt answers` takes the run over.
 *   finish [--reason <text>] [--pr <url>]
 *       Ends what is running: a drafting run waits for the answers. `--reason` also ends a waiting run nobody will
 *       answer – nothing is deleted. After a pass of the answers: `PR` when every slice is adopted, `ASK` when slices
 *       stay drafted and the user decides – the pull request now, or later. `--pr` ends the run and names those.
 *   status [--json]          read-only: the run, its limits and the next step
 *   summary [--out <file>]   read-only: the run as Markdown
 *
 * Exit codes: 0 done · 1 refused (the message says what to fix) · 2 usage · 3 the run has to stop.
 * Harness-neutral: Claude Code and OpenCode run the same commands against the same file.
 *
 * `--caller <id>` is appended by the hooks, never typed: a write from a session that is not the run's orchestrator is
 * refused. Without it (a person in a terminal) nothing is checked.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "../../../lib/args.ts";
import * as a from "../../../lib/adopt-marathon.ts";
import * as d from "../../../lib/discovery.ts";
import * as e from "../../../lib/engineering.ts";
import { gitRaw } from "../../../lib/git.ts";
import {
  ADOPT_LEASE_FILE, ADOPT_STATE_FILE, emptyLease, leaseOf, readLease, supersedeWorker, takeOrchestrator, type Lease,
} from "../../../lib/lease.ts";
import * as m from "../../../lib/marathon.ts";

const SCRIPT = "node .claude/skills/adopt/scripts/adopt-state.ts";
const USAGE = `Usage:
  ${SCRIPT} start-run [--base <branch>] [--max-slices <n>] [--max-questions <n>] [--max-failures <n>]
  ${SCRIPT} plan
  ${SCRIPT} claim <slug>
  ${SCRIPT} evidence <slug>
  ${SCRIPT} slice <slug> drafted
  ${SCRIPT} slice <slug> failed --reason <text>
  ${SCRIPT} release <slug>
  ${SCRIPT} resume
  ${SCRIPT} answers-start
  ${SCRIPT} finish [--reason <text>] [--pr <url>]
  ${SCRIPT} status [--json]
  ${SCRIPT} summary [--out <file>]

  --base <branch>        the branch the run is cut from (default: repo.defaultBranch in .claude/project.json)
  --max-slices <n>       slices the run may start (default ${a.DEFAULT_ADOPT_LIMITS.maxSlices})
  --max-questions <n>    unanswered questions at which no further slice starts (default ${a.DEFAULT_ADOPT_LIMITS.maxQuestions})
  --max-failures <n>     slices in a row that may fail (default ${a.DEFAULT_ADOPT_LIMITS.maxFailures})

Exit codes: 0 done · 1 refused · 2 usage · 3 the run has to stop (go on with the end of the run).`;

const COMMANDS = ["start-run", "plan", "claim", "evidence", "slice", "release", "resume", "answers-start", "finish", "status", "summary"];
const VALUE_OPTIONS = ["--base", "--max-slices", "--max-questions", "--max-failures", "--reason", "--pr", "--out", "--caller"];

const [command, ...rest] = process.argv.slice(2);
if (command === "--help" || command === "-h") {
  console.log(USAGE);
  process.exit(0);
}
const usage = (message: string): never => {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
};
if (!command || !COMMANDS.includes(command)) usage(command ? `Unknown command: ${command}` : "No command given.");

// Positional words (a slug, an outcome) are taken out before the strict parser sees the rest.
const words: string[] = [];
const argv: string[] = [];
for (let i = 0; i < rest.length; i += 1) {
  const arg = rest[i];
  if (VALUE_OPTIONS.includes(arg)) argv.push(arg, rest[++i] ?? "");
  else if (arg.startsWith("-")) argv.push(arg);
  else words.push(arg);
}
const args = parseArgs({ usage: USAGE, flags: ["--json"], values: VALUE_OPTIONS }, argv);

// KATASTER_MARATHON_NOW pins the clock – for tests only.
const now = (): Date => (process.env.KATASTER_MARATHON_NOW ? new Date(process.env.KATASTER_MARATHON_NOW) : new Date());
const iso = (): string => now().toISOString();
/** The calling session, as the hooks append it; null when a person runs the script. */
const caller = args.values.get("--caller") || null;

const say = (label: string, text: string): void => console.log(`${label.padEnd(12)} ${text}`);

function noWords(max = 0): void {
  if (words.length > max) usage(`Unknown argument: ${words[max]}`);
}
function slugArg(max = 1): string {
  noWords(max);
  const slug = words[0] ?? usage(`${command} needs the slug of a slice.`);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) usage(`'${slug}' is not the slug of a slice.`);
  return slug;
}
function count(name: string, fallback: number): number {
  const raw = args.values.get(name);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) usage(`${name} needs a whole number ≥ 1, got '${raw}'.`);
  return Number(raw);
}

function loaded(): a.AdoptRunState {
  const state = a.readAdoptState();
  if (!state) throw new m.MarathonError(`No adopt run: ${d.rel(ADOPT_STATE_FILE)} does not exist – \`${SCRIPT} start-run\` starts one.`);
  return state;
}

const update = <T>(change: (state: a.AdoptRunState) => { state: a.AdoptRunState; out: T }, takeover = false): T =>
  a.updateAdoptState(change, { caller, now: iso(), takeover });

const listed = (paths: string[]): string => `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ", …" : ""}`;

/** A running story marathon switches branches under a drafter. */
function refuseStoryMarathon(): void {
  let story: e.MarathonState | null;
  try {
    story = e.readMarathonState();
  } catch (error) {
    throw new m.MarathonError((error as Error).message);
  }
  if (story?.status === "running") {
    throw new m.MarathonError(`The story marathon ${story.run} (${story.integrationBranch}) is running on this checkout – end it first.`);
  }
}

function onRunBranch(state: a.AdoptRunState): void {
  const current = m.currentBranch();
  if (current !== state.branch) throw new m.MarathonError(`The checkout is on '${current ?? "?"}', not on the run branch '${state.branch}'.`);
}

function openQuestions(state: a.AdoptRunState): number {
  const store = a.storeOfRun(state);
  return store ? a.unanswered(store, d.loadEventsModel()).length : 0;
}

/** Slices of the run that are drafted and not adopted; only a pass of the answers adopts any. */
function openSlices(state: a.AdoptRunState): number {
  const store = state.status === "running" && state.phase === "answers" ? a.storeOfRun(state) : null;
  if (store) return Object.values(store.slices).filter((slice) => slice.status === "drafted").length;
  return Object.values(state.slices).filter((result) => result.outcome === "drafted").length;
}

/** The slices of the run that are not adopted; none when the store cannot be read – ending a run does not need it. */
function stillDrafted(state: a.AdoptRunState): { slug: string; kind: "package" | "cluster" | "repository"; target: string }[] {
  try {
    return Object.values(a.storeOfRun(state)?.slices ?? {}).filter((slice) => slice.status === "drafted");
  } catch {
    return [];
  }
}

function sayNext(state: a.AdoptRunState): void {
  // Only a drafting run is stopped by its questions; ending a run does not need a readable store.
  const open = state.status === "running" && state.phase === "draft" ? openQuestions(state) : 0;
  const step = a.nextStep(state, a.adoptStopFacts(state, open));
  if (step.action === "plan") say("NEXT", `run repo-map.ts, commit what it writes, then \`${SCRIPT} plan\``);
  if (step.action === "claim") say("NEXT", `${step.slug} – \`${SCRIPT} claim ${step.slug}\``);
  if (step.action === "work") say("NEXT", `${step.slug} is claimed, in its ${step.phase} step`);
  if (step.action === "stop") say("STOP", `${step.reason} – end the run`);
  if (step.action === "answers") {
    say("NEXT", state.status === "waiting" ? `the answers are the user's: ${a.questionsPath(state.run, "md")}, then /adopt answers` : "/adopt answers goes on");
  }
  if (step.action === "open-pr") say("NEXT", `push ${state.branch} and open the pull request, then \`${SCRIPT} finish --pr <url>\``);
  if (step.action === "none") say("DONE", step.reason);
}

/** The callers `after` superseded that `before` did not. */
function saySuperseded(before: Lease | null, after: Lease | null): void {
  for (const s of after?.superseded ?? []) {
    if (before?.run === after!.run && before.superseded.some((b) => b.caller === s.caller && b.at === s.at)) continue;
    const role = s.role === "worker" ? `drafter ${s.caller} (${s.story}, pass ${s.pass})` : `${s.role} ${s.caller}`;
    say("SUPERSEDED", `${role} – its tool calls are blocked from now on`);
  }
}

function sayLenses(state: a.AdoptRunState, slug: string, lenses: readonly string[]): void {
  for (const lens of lenses) say("LENS", `${lens} → ${a.workPath(state.run, slug, "evidence", `${lens}.md`)}`);
}

const sayScope = (state: a.AdoptRunState, slug: string): void => say("SCOPE", a.workPath(state.run, slug, "scope.json"));

/** What a resumed orchestrator does with the claimed slice. */
function sayResumed(state: a.AdoptRunState, claim: a.AdoptClaim, action: a.OrphanAction): void {
  const { slug } = claim;
  const planned = state.plan!.slices.find((slice) => slice.slug === slug)!;
  const dirty = m.dirtyPaths();
  // The reason may be the drafter's words: nothing in it may end or extend the quoted argument.
  const failed = (reason: string): string => `\`${SCRIPT} slice ${slug} failed --reason "${reason.replace(/\s+/g, " ").replace(/["`$\\]/g, "'")}"\``;
  const parked = a.parkedBranch(state.branch, slug);
  const steps = (): string => a.parkSteps({
    branch: state.branch, parked, current: m.currentBranch(), dirty, exists: m.branchExists(parked), message: `adopt ${slug}: failed draft`,
  }).map((step) => m.inProject(step)).join(" && ");

  if (action === "release") {
    say("RELEASED", `${slug} – nothing was written; back in the plan`);
    return sayNext(state);
  }
  if (action === "evidence") {
    const missing = a.missingLenses(planned, a.lensFilesOf(state.run, slug));
    say("EVIDENCE", missing.length ? `${slug} – no report yet of: ${missing.join(", ")}` : `${slug} – every lens has filed its report`);
    sayScope(state, slug);
    sayLenses(state, slug, missing);
    say("NEXT", missing.length ? `one repo-analyst per missing lens, then \`${SCRIPT} evidence ${slug}\`` : `\`${SCRIPT} evidence ${slug}\`, then the slice-drafter`);
    return;
  }
  if (action === "continue") {
    say("CONTINUE", `${slug} – the tree holds work no report covers: start a fresh slice-drafter (pass ${state.claim!.pass})`);
    return sayScope(state, slug);
  }
  if (action === "report") {
    const kept = a.readDraftReport(slug)!;
    say("REPORT", `${slug} – pass ${kept.pass} ended with '${kept.result}', its report was not taken up: ${d.rel(a.draftReportFile(slug))} – no new pass`);
    if (kept.result === "blocked") {
      const park = steps();
      if (park) say("NEXT", `park the draft: ${park}`);
      say(park ? "THEN" : "NEXT", failed(String(kept.report.reason ?? "blocked")));
    } else {
      say("NEXT", `node .claude/skills/adopt/scripts/adopt-questions.ts merge ${slug}`);
    }
    return;
  }
  if (action === "commit") {
    say("COMMIT", `${slug} – its report is in the store${dirty.length ? `: ${m.inProject(`git add -A && git commit -m "adopt ${slug}: draft"`)}` : ", and committed"}`);
    say("NEXT", `\`${SCRIPT} slice ${slug} drafted\``);
    return;
  }
  const park = steps();
  say("PARK", `${slug} – the draft was being given up on ${parked}${park ? `: ${park}` : ""}`);
  const kept = a.readDraftReport(slug);
  say(park ? "THEN" : "NEXT", failed(String(kept?.report.reason ?? "its draft was parked; the run was cut off before the reason was recorded")));
}

try {
  if (command === "start-run") {
    noWords();
    const release = m.acquireLock(ADOPT_STATE_FILE, a.ADOPT_LOCK);
    try {
      const existing = a.readAdoptState();
      if (existing && existing.status !== "finished") {
        const how = existing.status === "waiting" ? "/adopt answers goes on with it" : `\`${SCRIPT} resume\` goes on with it`;
        throw new m.MarathonError(`Run ${existing.run} (${existing.branch}) is not finished – ${how}, \`${SCRIPT} finish --reason …\` ends it.`);
      }
      refuseStoryMarathon();
      const base = args.values.get("--base") ?? m.defaultBranch();
      if (gitRaw(d.ROOT, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]) === null) throw new m.MarathonError(`The base '${base}' does not exist in this checkout.`);
      const dirty = m.dirtyPaths();
      if (dirty.length) throw new m.MarathonError(`The working tree has uncommitted changes (${listed(dirty)}) – a run starts from a clean tree.`);
      const limits: a.AdoptLimits = {
        maxSlices: count("--max-slices", a.DEFAULT_ADOPT_LIMITS.maxSlices),
        maxQuestions: count("--max-questions", a.DEFAULT_ADOPT_LIMITS.maxQuestions),
        maxFailures: count("--max-failures", a.DEFAULT_ADOPT_LIMITS.maxFailures),
      };

      const { run, branch } = m.runName(now(), (b) => a.runTaken(b, base, existing?.run ?? null), "adopt");
      if (gitRaw(d.ROOT, ["switch", "-c", branch, base]) === null) throw new m.MarathonError(`'git switch -c ${branch} ${base}' failed – run it by hand to see why. No run was started.`);
      if (existing) {
        const archive = a.adoptArchiveFile(existing.run);
        mkdirSync(dirname(archive), { recursive: true });
        renameSync(ADOPT_STATE_FILE, archive);
        say("ARCHIVED", `run ${existing.run} → ${d.rel(archive)}`);
      }
      a.writeAdoptState(a.newAdoptRun({ run, branch, base, now: iso(), limits }));
      // A new run, a new lease: the calling session is its orchestrator.
      a.updateAdoptLease(() => (caller ? takeOrchestrator(null, run, caller, iso()) : emptyLease(run)));
      say("RUN", `${run} → ${branch} (from ${base})`);
      say("LIMITS", `${limits.maxSlices} slices, ${limits.maxQuestions} unanswered questions, ${limits.maxFailures} failures in a row`);
      say("NEXT", `run repo-map.ts, commit what it writes, then \`${SCRIPT} plan\``);
    } finally {
      release();
    }
    process.exit(0);
  }

  if (command === "plan") {
    noWords();
    loaded();
    const plan = update((state) => {
      const { plan, scopes } = a.planFromRepo();
      const next = a.applyPlan(state, plan);
      onRunBranch(state);
      if (m.repoMapStale()) throw new m.MarathonError("The repository map is stale – run `node .claude/skills/adopt/scripts/repo-map.ts`, commit it, then plan.");
      a.writeScopes(state.run, plan, scopes);
      return { state: next, out: plan };
    });
    for (const [label, text] of a.planLines(plan)) say(label, text);
    if (!plan.slices.length) {
      say("STOP", `there is nothing to adopt – \`${SCRIPT} finish\``);
      process.exit(3);
    }
    say("NEXT", `${plan.slices[0].slug} – \`${SCRIPT} claim ${plan.slices[0].slug}\``);
    process.exit(0);
  }

  if (command === "claim") {
    const slug = slugArg();
    const state = update((state) => {
      const head = a.headCommit() ?? "";
      // A run that takes no claim at all says so before the checkout or a limit is looked at.
      if (state.status !== "running" || state.phase !== "draft" || !state.plan || state.claim) a.applyClaim(state, slug, head, iso());
      onRunBranch(state);
      const dirty = m.dirtyPaths();
      if (dirty.length) throw new m.MarathonError(`The working tree has uncommitted changes (${listed(dirty)}) – a slice is claimed on a clean tree: its start commit is what the draft is checked against.`);
      const stop = a.stopReason(state, a.adoptStopFacts(state, openQuestions(state)));
      if (stop) throw new m.MarathonStop(stop);
      const next = a.applyClaim(state, slug, head, iso());
      // A report kept under this slug before is none of this claim's.
      rmSync(a.draftReportFile(slug), { force: true });
      mkdirSync(join(d.ROOT, a.workPath(state.run, slug, "evidence")), { recursive: true });
      return { state: next, out: next };
    });
    const planned = state.plan!.slices.find((slice) => slice.slug === slug)!;
    say("CLAIMED", `${slug} – ${planned.reasons.join("; ")} (from ${state.claim!.startCommit.slice(0, 7)})`);
    sayScope(state, slug);
    sayLenses(state, slug, a.missingLenses(planned, a.lensFilesOf(state.run, slug)));
    say("NEXT", `one repo-analyst per lens, then \`${SCRIPT} evidence ${slug}\``);
    process.exit(0);
  }

  if (command === "evidence") {
    const slug = slugArg();
    update((state) => ({ state: a.applyEvidence(state, slug, a.lensFilesOf(state.run, slug)), out: null }));
    say("EVIDENCE", `${slug} – every lens has filed its report`);
    say("NEXT", `start the slice-drafter for ${slug}`);
    process.exit(0);
  }

  if (command === "slice") {
    const slug = slugArg(2);
    const outcome = words[1];
    if (outcome !== "drafted" && outcome !== "failed") usage("slice needs an outcome: drafted or failed.");
    const reason = args.values.get("--reason");
    if (outcome === "failed" && !reason) usage("slice … failed needs --reason: what ended the draft.");
    const state = update((state) => {
      const claim = state.claim?.slug === slug ? state.claim : null;
      const head = a.headCommit();
      const base = { current: m.currentBranch(), dirty: m.dirtyPaths(), head };
      if (outcome === "failed") {
        const branch = a.parkedBranch(state.branch, slug);
        const parked = claim && a.isAbove(claim.startCommit, `refs/heads/${branch}`) ? branch : null;
        const next = a.applyFailed(state, slug, reason!, { ...base, parked }, iso());
        return { state: next, out: next };
      }
      const store = claim ? a.storeAt("HEAD", state.run) : null;
      const next = a.applyDrafted(state, slug, {
        ...base,
        aboveStart: !!claim && !!head && a.isAbove(claim.startCommit, head),
        stored: store?.slices[slug] ? { questions: store.questions.filter((question) => question.slice === slug).length } : null,
      }, iso());
      return { state: next, out: next };
    });
    const result = state.slices[slug];
    say(result.outcome.toUpperCase(), result.outcome === "drafted"
      ? `${slug} – ${result.questions} question(s), commit ${result.commit!.slice(0, 7)}`
      : `${slug} – ${result.reason}${result.parked ? ` (the draft is kept on ${result.parked})` : ""}`);
    sayNext(state);
    process.exit(0);
  }

  if (command === "release") {
    const slug = slugArg();
    update((state) => {
      const claim = state.claim?.slug === slug ? state.claim : null;
      const next = a.applyRelease(state, slug);
      onRunBranch(state);
      const dirty = m.dirtyPaths();
      const parked = a.parkedBranch(state.branch, slug);
      if (dirty.length) throw new m.MarathonError(`${slug} is not released: uncommitted changes (${listed(dirty)}) – park the draft and record it as failed.`);
      if (a.headCommit() !== claim!.startCommit) throw new m.MarathonError(`${slug} is not released: there are commits above its start commit – record it with \`slice ${slug} drafted\`.`);
      if (m.branchExists(parked)) throw new m.MarathonError(`${slug} is not released: its draft is parked on ${parked} – record it with \`slice ${slug} failed --reason …\`.`);
      return { state: next, out: null };
    });
    say("RELEASED", `${slug} – back in the plan`);
    process.exit(0);
  }

  if (command === "resume") {
    noWords();
    const before = loaded();
    if (before.status !== "running" || before.phase !== "draft") {
      say("RUN", `${before.run} → ${before.branch} – ${before.status}`);
      sayNext(before);
      process.exit(0);
    }
    if (!m.branchExists(before.branch)) throw new m.MarathonError(`The run branch '${before.branch}' does not exist in this checkout – fetch it, or end the run with \`${SCRIPT} finish --reason …\`.`);
    const leaseBefore = readLease(ADOPT_LEASE_FILE);
    let leaseAfter: Lease | null = null;
    const resumed = update((state) => {
      const { claim } = state;
      let facts: a.OrphanFacts | null = null;
      if (claim) {
        const parked = a.parkedBranch(state.branch, claim.slug);
        // The facts of a claim are those of the run branch, or of the branch its draft is being parked on.
        if (m.currentBranch() !== parked) onRunBranch(state);
        facts = {
          head: a.headCommit(),
          dirty: m.dirtyPaths(),
          reported: a.draftReportCovers(a.readDraftReport(claim.slug), state.run, claim, a.treeDigest(claim.startCommit)),
          lensFiles: a.lensFilesOf(state.run, claim.slug),
          parked: m.branchExists(parked),
        };
      }
      const applied = a.applyResume(state, facts, iso());
      // This session takes the run over; a drafter still at work is stopped here.
      leaseAfter = a.updateAdoptLease((held) => {
        const lease = caller ? takeOrchestrator(held, state.run, caller, iso()) : leaseOf(held, state.run);
        return claim ? supersedeWorker(lease, state.run, claim.slug, caller ?? "resume", iso()) : lease;
      });
      return { state: applied.state, out: { claim, action: applied.action, state: applied.state } };
    }, true);
    const { state, claim, action } = resumed;
    say("RUN", `${state.run} → ${state.branch} (from ${state.base})`);
    const dirty = m.dirtyPaths();
    say("CHECKOUT", `${m.currentBranch() ?? "?"}${dirty.length ? ` – ${dirty.length} uncommitted path(s): ${listed(dirty)}` : ", clean"}`);
    saySuperseded(leaseBefore, leaseAfter);
    if (claim && action) sayResumed(state, claim, action);
    else sayNext(state);
    process.exit(0);
  }

  if (command === "answers-start") {
    noWords();
    loaded();
    const leaseBefore = readLease(ADOPT_LEASE_FILE);
    let leaseAfter: Lease | null = null;
    const state = update((state) => {
      const next = a.applyAnswersStart(state, iso());
      refuseStoryMarathon();
      onRunBranch(state);
      leaseAfter = a.updateAdoptLease((held) => {
        const lease = caller ? takeOrchestrator(held, state.run, caller, iso()) : leaseOf(held, state.run);
        return lease.worker ? supersedeWorker(lease, state.run, lease.worker.story, caller ?? "answers-start", iso()) : lease;
      });
      return { state: next, out: next };
    }, true);
    say("RUN", `${state.run} → ${state.branch} – applying the answers`);
    saySuperseded(leaseBefore, leaseAfter);
    say("NEXT", "node .claude/skills/adopt/scripts/adopt-questions.ts sync");
    process.exit(0);
  }

  if (command === "finish") {
    noWords();
    const before = loaded();
    const answered = before.status === "running" && before.phase === "answers";
    const state = update((state) => {
      let reason = args.values.get("--reason");
      if (!reason && state.status === "running" && state.phase === "draft" && state.plan && !state.claim) {
        reason = a.stopReason(state, a.adoptStopFacts(state, openQuestions(state))) ?? undefined;
      }
      const next = a.applyFinish(state, { reason, pr: args.values.get("--pr"), openSlices: openSlices(state) }, iso());
      return { state: next, out: next };
    });
    say("FINISHED", `${state.run} – ${state.stop!.reason}`);
    if (state.stop!.pr) {
      say("PR", state.stop!.pr);
      for (const slice of stillDrafted(state)) say("LEFT", `${slice.slug} – stays drafted: finish it with \`${a.adoptCommand(slice)}\``);
    } else if (answered) {
      const left = stillDrafted(state).map((slice) => slice.slug);
      const open = `push ${state.branch}, open the pull request, then \`${SCRIPT} finish --pr <url>\``;
      if (!left.length) say("PR", `every slice is adopted: ${open}`);
      else say("ASK", `still drafted: ${left.join(", ")} – ask the user once: open the pull request now (${open}), or go on later with /adopt answers`);
    } else sayNext(state);
    process.exit(0);
  }

  // status / summary – read-only
  noWords();
  const state = loaded();

  if (command === "status") {
    const open = openQuestions(state);
    const facts = a.adoptStopFacts(state, open);
    const next = a.nextStep(state, facts);
    const { blocked } = a.nextSlice(state);
    if (args.flags.has("--json")) {
      const { plan, ...run } = state;
      console.log(JSON.stringify({ stateFile: d.rel(ADOPT_STATE_FILE), ...run, plan, openQuestions: open, blocked, next }, null, 2));
      process.exit(0);
    }
    const results = Object.values(state.slices);
    const l = state.limits;
    say("RUN", `${state.run} → ${state.branch} (from ${state.base}) – ${state.status}, ${state.phase}`);
    say("LIMITS", `${results.length} of ${l.maxSlices} slices started: ${results.filter((r) => r.outcome === "drafted").length} drafted, ${results.filter((r) => r.outcome === "failed").length} failed`);
    say("LIMITS", `${open} of ${l.maxQuestions} unanswered questions · ${state.consecutiveFailures} of ${l.maxFailures} failures in a row`);
    if (state.claim) say("CLAIMED", `${state.claim.slug} since ${state.claim.start} – ${state.claim.phase}, pass ${state.claim.pass}`);
    for (const entry of blocked) say("BLOCKED", `${entry.slug} – waits for ${entry.waitsFor}, which failed`);
    for (const entry of state.plan?.left ?? []) say("LEFT", `${entry.slug} – ${entry.reason}`);
    sayNext(state);
    process.exit(0);
  }

  const text = a.renderSummary(state, a.storeOfRun(state), d.loadEventsModel());
  const target = args.values.get("--out");
  if (target) {
    const file = isAbsolute(target) ? target : join(d.ROOT, target);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${text}\n`, "utf8");
    say("WRITTEN", d.rel(file));
  } else console.log(text);
  process.exit(0);
} catch (error) {
  if (error instanceof m.MarathonStop) {
    say("STOP", `${error.message} – end the run`);
    process.exit(3);
  }
  if (error instanceof m.MarathonError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}

/**
 * The run of the adopt marathon: its state and transitions, the draft gate and applied answers as pure functions, and
 * `adopt-state.ts` / `adopt-plan.ts` / `adopt-questions.ts merge` driving a drafting run in a temporary repository
 * without an agent.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const lib = (name) => import(pathToFileURL(resolve(here, "..", ".claude", "lib", name)).href);
const a = await lib("adopt-marathon.ts");
const { MarathonError, acquireLock, runName, writeJson } = await lib("marathon.ts");
const lease = await lib("lease.ts");

const NOW = "2026-12-07T08:00:00.000Z";
const LATER = "2026-12-07T10:00:00.000Z";

function frozen(value) {
  if (value && typeof value === "object") Object.values(value).forEach(frozen);
  return Object.freeze(value);
}

const planned = (slug, position, dependsOn = [], extra = {}) => ({
  slug, kind: "package", target: `libs/${slug}`, dependsOn, position, reasons: [], files: 3, layers: ["src"], lenses: 3, ...extra,
});

/** kernel ← order ← billing ← report, and `catalog` on its own. */
const PLAN = {
  slices: [
    planned("kernel", 1),
    planned("order", 2, ["kernel"], { kind: "cluster", target: "order", library: "libs/money" }),
    planned("billing", 3, ["order"]),
    planned("catalog", 4),
    planned("report", 5, ["billing"]),
  ],
  left: [{ slug: "legacy", reason: "too large for one slice – needs a person to cut the scope" }],
  layered: false,
  notes: ["no dependency order: imports of Go are not read"],
};

const run = (limits = {}) => a.newAdoptRun({ run: "2026-12-07", branch: "adopt/2026-12-07", base: "main", now: NOW, limits });

/** Every transition leaves a valid state behind and its input as it was. */
function apply(name, state, ...args) {
  const result = a[name](frozen(structuredClone(state)), ...args);
  assert.deepEqual(a.adoptStateErrors(result.state ?? result), [], name);
  return result;
}

const withPlan = (limits) => apply("applyPlan", run(limits), PLAN);
const claimed = (state, slug, start = "c0") => apply("applyClaim", state, slug, start, NOW);
const LENS_FILES = ["structure.md", "language.md", "architecture.md"];
const inDraft = (state, slug, start) => apply("applyEvidence", claimed(state, slug, start), slug, LENS_FILES);
const merged = (state, slug, start) => apply("applyMergedStore", inDraft(state, slug, start), slug);

const draftedFacts = (extra = {}) => ({ current: "adopt/2026-12-07", dirty: [], head: "c1", aboveStart: true, stored: { questions: 2 }, ...extra });
const failedFacts = (extra = {}) => ({ current: "adopt/2026-12-07", dirty: [], head: "c0", parked: null, ...extra });
const drafted = (state, slug) => apply("applyDrafted", merged(state, slug), slug, draftedFacts(), LATER);
const failed = (state, slug) => apply("applyFailed", inDraft(state, slug), slug, "validation is red", failedFacts(), LATER);

const refused = (fn, pattern) => assert.throws(fn, (err) => err instanceof MarathonError && pattern.test(err.message), String(pattern));

test("a new run drafts, with the default limits", () => {
  const state = run();
  assert.deepEqual(a.adoptStateErrors(state), []);
  assert.equal(state.status, "running");
  assert.equal(state.phase, "draft");
  assert.deepEqual(state.limits, { maxSlices: 4, maxQuestions: 60, maxFailures: 2 });
  assert.deepEqual(run({ maxSlices: 9 }).limits, { maxSlices: 9, maxQuestions: 60, maxFailures: 2 });
});

test("adoptStateErrors names what is not a state", () => {
  const state = drafted(withPlan(), "kernel");
  const broken = (change) => {
    const copy = structuredClone(state);
    change(copy);
    return a.adoptStateErrors(copy).join("\n");
  };
  assert.notDeepEqual(a.adoptStateErrors(null), []);
  assert.match(broken((s) => (s.version = 2)), /version/);
  assert.match(broken((s) => (s.status = "paused")), /status/);
  assert.match(broken((s) => delete s.limits.maxQuestions), /maxQuestions/);
  assert.match(broken((s) => (s.budgetTokens = 1)), /unknown field/);
  assert.match(broken((s) => delete s.plan.slices[0].dependsOn), /dependsOn/);
  assert.match(broken((s) => delete s.slices.kernel.commit), /needs its commit/);
  assert.match(broken((s) => (s.slices.kernel = { outcome: "failed", at: NOW, passes: 1 })), /needs its reason/);
  assert.match(broken((s) => (s.slices.other = s.slices.kernel)), /not a slice of the plan/);
  const claim = { slug: "order", start: NOW, startCommit: "c1", phase: "draft", pass: 1 };
  assert.match(broken((s) => (s.claim = { ...claim, slug: "kernel" })), /has its result already/);
  assert.match(broken((s) => (s.claim = { ...claim, slug: "nothing" })), /not a slice of the plan/);
  assert.match(broken((s) => Object.assign(s, { claim, status: "waiting" })), /only a running drafting run/);
  assert.match(broken((s) => (s.status = "finished")), /needs stop/);
});

test("the plan is stored once", () => {
  const state = withPlan();
  assert.equal(state.plan.slices.length, 5);
  refused(() => a.applyPlan(state, PLAN), /plans once/);
});

test("only the next slice of the plan is claimed, one at a time", () => {
  refused(() => a.applyClaim(run(), "kernel", "c0", NOW), /no plan yet/);
  const state = withPlan();
  refused(() => a.applyClaim(state, "order", "c0", NOW), /that is kernel/);
  const one = claimed(state, "kernel");
  assert.deepEqual(one.claim, { slug: "kernel", start: NOW, startCommit: "c0", phase: "evidence", pass: 1 });
  refused(() => a.applyClaim(one, "order", "c0", NOW), /kernel is still claimed/);
  refused(() => a.applyClaim(drafted(state, "kernel"), "kernel", "c1", NOW), /drafted already/);
});

test("a slice below a failed one is blocked, and the run goes on past it", () => {
  const state = failed(drafted(withPlan({ maxSlices: 9 }), "kernel"), "order");
  const { slice, blocked } = a.nextSlice(state);
  assert.equal(slice.slug, "catalog");
  assert.deepEqual(blocked, [{ slug: "billing", waitsFor: "order" }, { slug: "report", waitsFor: "order" }]);
  refused(() => a.applyClaim(state, "billing", "c1", NOW), /waits for order/);
  const rest = drafted(state, "catalog");
  assert.equal(a.nextSlice(rest).slice, null);
  assert.match(a.stopReason(rest, a.adoptStopFacts(rest, 0)), /only blocked slices are left: billing waits for order, report waits for order/);
});

test("the drafter starts only when every lens has filed its report", () => {
  const state = claimed(withPlan(), "kernel");
  refused(() => a.applyEvidence(state, "kernel", ["structure.md"]), /no report of the lenses language, architecture/);
  refused(() => a.applyEvidence(state, "order", LENS_FILES), /order is not claimed \(open claim: kernel\)/);
  const draft = apply("applyEvidence", state, "kernel", LENS_FILES);
  assert.equal(draft.claim.phase, "draft");
  assert.equal(apply("applyEvidence", draft, "kernel", LENS_FILES).claim.phase, "draft");
  assert.deepEqual(a.missingLenses({ lenses: 5 }, LENS_FILES), ["data", "behaviour", "history"]);
});

test("a merged store moves the claim to the commit, and may be merged again", () => {
  refused(() => a.applyMergedStore(claimed(withPlan(), "kernel"), "kernel"), /evidence is not recorded/);
  const state = merged(withPlan(), "kernel");
  assert.equal(state.claim.phase, "commit");
  assert.equal(apply("applyMergedStore", state, "kernel").claim.phase, "commit");
  refused(() => a.applyEvidence(state, "kernel", LENS_FILES), /only its commit is missing/);
});

test("drafted is recorded only for a commit on the run branch that holds the slice", () => {
  const state = merged(withPlan(), "kernel");
  const cases = [
    [{ current: "main" }, /not on the run branch/],
    [{ dirty: ["CONTEXT.md"] }, /uncommitted changes: CONTEXT\.md/],
    [{ head: "c0" }, /no new commit above c0/],
    [{ aboveStart: false }, /no new commit above c0/],
    [{ head: null }, /no new commit above c0/],
    [{ stored: null }, /store at HEAD does not hold the slice/],
  ];
  for (const [facts, pattern] of cases) refused(() => a.applyDrafted(state, "kernel", draftedFacts(facts), LATER), pattern);
  refused(() => a.applyDrafted(claimed(withPlan(), "kernel"), "kernel", draftedFacts(), LATER), /evidence is not recorded/);

  const done = apply("applyDrafted", state, "kernel", draftedFacts(), LATER);
  assert.equal(done.claim, null);
  assert.deepEqual(done.slices.kernel, { outcome: "drafted", at: LATER, commit: "c1", passes: 1, questions: 2 });
});

test("failed is recorded only once the run branch is back at the start commit", () => {
  const state = inDraft(withPlan(), "kernel");
  refused(() => a.applyFailed(state, "kernel", " ", failedFacts(), LATER), /without a reason/);
  const refusedWith = (facts, pattern) => refused(() => a.applyFailed(state, "kernel", "red", failedFacts(facts), LATER), pattern);
  refusedWith({ dirty: ["CONTEXT.md"] }, /park the draft first: git switch -c adopt\/2026-12-07-failed-kernel && git add -A && git commit .*git switch adopt\/2026-12-07$/);
  refusedWith({ current: "adopt/2026-12-07-failed-kernel" }, /park the draft first: git switch adopt\/2026-12-07$/);
  // With a clean tree on the run branch there is nothing a commit could park.
  assert.throws(() => a.applyFailed(state, "kernel", "red", failedFacts({ head: "c9" }), LATER), (error) => !/git commit/.test(error.message) && /start commit/.test(error.message));
  const parked = a.parkedBranch(state.branch, "kernel");
  const done = apply("applyFailed", state, "kernel", " validation is red ", failedFacts({ parked }), LATER);
  assert.equal(done.claim, null);
  assert.deepEqual(done.slices.kernel, { outcome: "failed", at: LATER, reason: "validation is red", passes: 1, parked });
  assert.equal(done.consecutiveFailures, 1);
  // A slice that failed before anything was written has nothing to park.
  const empty = apply("applyFailed", claimed(withPlan(), "kernel"), "kernel", "blocked", failedFacts(), LATER);
  assert.equal("parked" in empty.slices.kernel, false);
});

test("parkSteps: only what there is to do, and never a commit of nothing", () => {
  const facts = { branch: "adopt/r", parked: "adopt/r-failed-x", current: "adopt/r", dirty: ["CONTEXT.md"], exists: false, message: "adopt x: failed draft" };
  const commit = ["git add -A", 'git commit -m "adopt x: failed draft"'];
  assert.deepEqual(a.parkSteps(facts), ["git switch -c adopt/r-failed-x", ...commit, "git switch adopt/r"]);
  assert.deepEqual(a.parkSteps({ ...facts, exists: true }), ["git switch adopt/r-failed-x", ...commit, "git switch adopt/r"]);
  assert.deepEqual(a.parkSteps({ ...facts, dirty: [] }), []);
  assert.deepEqual(a.parkSteps({ ...facts, current: facts.parked }), [...commit, "git switch adopt/r"]);
  assert.deepEqual(a.parkSteps({ ...facts, current: facts.parked, dirty: [] }), ["git switch adopt/r"]);
  assert.equal(a.parkSteps({ ...facts, keep: "docs/q.md" })[1], "git add -A -- . ':!docs/q.md'");
});

test("two failures in a row stop the run, a drafted slice resets them", () => {
  const reason = (state) => a.stopReason(state, a.adoptStopFacts(state, 0));
  const one = failed(withPlan({ maxSlices: 9 }), "kernel");
  assert.equal(reason(one), null); // catalog does not depend on kernel
  const two = failed(one, "catalog");
  assert.match(reason(two), /^2 slices in a row failed \(limit 2\)$/);

  const reset = drafted(failed(withPlan({ maxSlices: 9 }), "kernel"), "catalog");
  assert.equal(reset.consecutiveFailures, 0);
});

test("release gives the claim back as if it had not been taken", () => {
  const state = withPlan();
  assert.deepEqual(apply("applyRelease", inDraft(state, "kernel"), "kernel"), state);
  refused(() => a.applyRelease(state, "kernel"), /not claimed/);
});

test("stopReason checks failures, questions, the slice limit and the plan in that order", () => {
  const state = withPlan({ maxSlices: 1, maxQuestions: 60 });
  const facts = (open, s = state) => a.adoptStopFacts(s, open);
  assert.equal(a.stopReason(state, facts(59)), null);
  assert.equal(a.stopReason(state, facts(60)), "60 questions are unanswered (limit 60) – later slices would build on them");
  assert.equal(a.stopReason(state, facts(61)), "61 questions are unanswered (limit 60) – later slices would build on them");

  const one = drafted(state, "kernel");
  assert.equal(a.stopReason(one, facts(0, one)), "the run has started 1 slice (limit 1)");
  assert.match(a.stopReason(one, facts(60, one)), /unanswered/);
  assert.match(a.stopReason({ ...one, consecutiveFailures: 2 }, facts(60, one)), /in a row failed/);

  const empty = apply("applyPlan", run(), { slices: [], left: [], layered: false, notes: [] });
  assert.equal(a.stopReason(empty, facts(0, empty)), "there is nothing to adopt");
  let all = withPlan({ maxSlices: 9 });
  for (const slug of ["kernel", "order", "billing", "catalog", "report"]) all = drafted(all, slug);
  assert.equal(a.stopReason(all, facts(0, all)), "every planned slice is drafted or failed");
});

test("orphanAction: every way a claim was cut off", () => {
  const claim = (phase) => ({ slug: "kernel", start: NOW, startCommit: "c0", phase, pass: 1 });
  const facts = (extra = {}) => ({ head: "c0", dirty: [], reported: false, lensFiles: [], ...extra });
  const dirty = { dirty: ["CONTEXT.md"], lensFiles: LENS_FILES };

  assert.equal(a.orphanAction(claim("evidence"), facts()), "release");
  assert.equal(a.orphanAction(claim("evidence"), facts({ lensFiles: ["structure.md"] })), "evidence");
  assert.equal(a.orphanAction(claim("evidence"), facts({ lensFiles: LENS_FILES })), "evidence");
  assert.equal(a.orphanAction(claim("draft"), facts({ lensFiles: LENS_FILES })), "evidence");
  assert.equal(a.orphanAction(claim("draft"), facts(dirty)), "continue");
  assert.equal(a.orphanAction(claim("draft"), facts({ head: "c1" })), "continue");
  assert.equal(a.orphanAction(claim("draft"), facts({ ...dirty, reported: true })), "report");
  // a drafter that ended `blocked` without writing anything has a report as well
  assert.equal(a.orphanAction(claim("draft"), facts({ reported: true })), "report");
  assert.equal(a.orphanAction(claim("commit"), facts(dirty)), "commit");
  assert.equal(a.orphanAction(claim("commit"), facts({ head: "c1" })), "commit");
  assert.equal(a.orphanAction(claim("commit"), facts({ lensFiles: LENS_FILES })), "evidence");
});

test("resume carries the action out", () => {
  const facts = (extra = {}) => ({ head: "c0", dirty: [], reported: false, lensFiles: LENS_FILES, ...extra });
  const draft = inDraft(withPlan(), "kernel");
  const resume = (state, f) => apply("applyResume", state, f, LATER);

  const cut = resume(draft, facts({ dirty: ["CONTEXT.md"] }));
  assert.equal(cut.action, "continue");
  assert.deepEqual([cut.state.claim.phase, cut.state.claim.pass, cut.state.claim.resumed], ["draft", 2, 1]);
  const again = resume(cut.state, facts({ dirty: ["CONTEXT.md"] }));
  assert.deepEqual([again.state.claim.pass, again.state.claim.resumed], [3, 2]);

  const report = resume(draft, facts({ dirty: ["CONTEXT.md"], reported: true }));
  assert.deepEqual([report.action, report.state.claim.pass], ["report", 1]);
  const evidence = resume(draft, facts());
  assert.deepEqual([evidence.action, evidence.state.claim.phase], ["evidence", "evidence"]);
  const commit = resume(merged(withPlan(), "kernel"), facts({ dirty: ["CONTEXT.md"] }));
  assert.deepEqual([commit.action, commit.state.claim.phase], ["commit", "commit"]);
  const released = resume(claimed(withPlan(), "kernel"), facts({ lensFiles: [] }));
  assert.deepEqual([released.action, released.state.claim], ["release", null]);

  assert.equal(resume(withPlan(), null).action, null);
  refused(() => a.applyResume(draft, null, LATER), /facts of the claimed slice kernel/);
});

const ended = (state, openSlices, reason = "the run has started 4 slices (limit 4)") =>
  apply("applyFinish", state, { reason, openSlices }, LATER);

test("a drafting run ends waiting for the answers, or finished when it drafted nothing", () => {
  const state = drafted(withPlan(), "kernel");
  refused(() => a.applyFinish(claimed(state, "order"), { reason: "r", openSlices: 1 }, LATER), /order is still claimed/);
  refused(() => a.applyFinish(state, { openSlices: 1 }, LATER), /no reason to stop yet/);
  refused(() => a.applyFinish(state, { reason: "r", pr: "https://example.test/1", openSlices: 1 }, LATER), /opens no pull request/);

  const waiting = ended(state, 1, "limit");
  assert.equal(waiting.status, "waiting");
  assert.deepEqual(waiting.stop, { reason: "limit", at: LATER, pr: null });
  const nothing = ended(failed(withPlan(), "kernel"), 0);
  assert.equal(nothing.status, "finished");

  for (const next of [
    () => a.applyClaim(waiting, "order", "c1", NOW),
    () => a.applyResume(waiting, null, LATER),
    () => a.applyPlan(waiting, PLAN),
  ]) refused(next, /waits for the answers/);
  refused(() => a.applyFinish(waiting, { openSlices: 1 }, LATER), /waits for the answers already/);

  // A run nobody answers is ended with a reason, so that it does not block every later one.
  const given = ended(waiting, 1, "the user gave it up");
  assert.deepEqual([given.status, given.stop.reason, given.stop.pr], ["finished", "limit; ended: the user gave it up", null]);
  assert.deepEqual(given.slices, waiting.slices, "nothing is deleted");
  refused(() => a.applyClaim(nothing, "order", "c1", NOW), /is finished/);
});

test("the answers take a waiting run over and give it back while slices are drafted", () => {
  refused(() => a.applyAnswersStart(withPlan(), NOW), /still drafting/);
  const waiting = ended(drafted(withPlan(), "kernel"), 1, "limit");
  const answering = apply("applyAnswersStart", waiting, NOW);
  assert.deepEqual([answering.status, answering.phase, answering.answerPasses], ["running", "answers", 1]);
  assert.deepEqual(apply("applyAnswersStart", answering, NOW), answering, "a pass that was cut off is the same pass");
  refused(() => a.applyClaim(answering, "order", "c1", NOW), /applying the answers/);

  const again = apply("applyFinish", answering, { openSlices: 1 }, LATER);
  assert.deepEqual([again.status, again.stop.reason], ["waiting", "limit"]);
  assert.equal(apply("applyAnswersStart", again, LATER).answerPasses, 2);

  const anyway = apply("applyFinish", again, { pr: "https://example.test/1", openSlices: 1 }, LATER);
  assert.deepEqual([anyway.status, anyway.stop.pr], ["finished", "https://example.test/1"]);

  const all = apply("applyFinish", answering, { openSlices: 0 }, LATER);
  assert.deepEqual([all.status, all.stop.pr], ["finished", null]);
  refused(() => a.applyFinish(all, { openSlices: 0 }, LATER), /finished already/);
  const withPr = apply("applyFinish", all, { pr: "https://example.test/2", openSlices: 0 }, "2026-12-08T00:00:00.000Z");
  assert.deepEqual(withPr.stop, { reason: "limit", at: LATER, pr: "https://example.test/2" });
  refused(() => a.applyAnswersStart(all, NOW), /is finished/);
});

test("nextStep says what a resumed orchestrator does", () => {
  const step = (state, open = 0) => a.nextStep(state, a.adoptStopFacts(state, open));
  assert.deepEqual(step(run()), { action: "plan" });
  const state = withPlan();
  assert.deepEqual(step(state), { action: "claim", slug: "kernel" });
  assert.deepEqual(step(inDraft(state, "kernel"), 99), { action: "work", slug: "kernel", phase: "draft" });
  assert.equal(step(state, 60).action, "stop");
  const waiting = ended(drafted(state, "kernel"), 1);
  assert.deepEqual(step(waiting), { action: "answers" });
  const answering = apply("applyAnswersStart", waiting, NOW);
  assert.deepEqual(step(answering), { action: "answers" });
  const done = apply("applyFinish", answering, { openSlices: 0 }, LATER);
  assert.deepEqual(step(done), { action: "open-pr" });
  assert.match(step(apply("applyFinish", done, { pr: "https://example.test/1", openSlices: 0 }, LATER)).reason, /example\.test/);
  assert.equal(step(ended(failed(state, "kernel"), 0)).action, "none");
});

const storeFixture = () => JSON.parse(readFileSync(join(here, "fixtures", "adopt", "store.json"), "utf8"));

test("the summary names what was drafted, failed and left, and what to answer first", () => {
  let state = drafted(withPlan({ maxSlices: 9 }), "kernel");
  state = failed(state, "order");
  state = ended(state, 1, "the user ended it");
  const store = storeFixture();
  const summary = a.renderSummary(state, store);
  const ids = a.unanswered(store, null).map((q) => q.id);
  assert.equal(ids.length, 4);

  assert.match(summary, /^# Adopt marathon 2026-12-07\n/);
  assert.match(summary, /`adopt\/2026-12-07` → `main` · started 2026-12-07 08:00 UTC · \*\*1 drafted\*\*, 1 failed, 4 left/);
  assert.match(summary, /\*\*Why drafting ended:\*\* the user ended it/);
  assert.match(summary, /\| `kernel` \| package `libs\/kernel` \| drafted \| 2 \| 1 \|/);
  assert.match(summary, /- `order` – validation is red\n/);
  assert.match(summary, /- `billing` – waits for `order`\n- `catalog` – not started\n- `report` – waits for `order`\n- `legacy` – too large/);
  assert.match(summary, /## Plan notes\n\n- no dependency order: imports of Go/);
  assert.match(summary, /4 of 4 questions unanswered, in `docs\/domain\/adoption\/questions-2026-12-07\.md`\. Run `\/adopt answers`/);
  assert.match(summary, /1\. \*\*Q-002\*\* \(impact 12 · term · slice `order`\) – /);
  assert.doesNotMatch(summary, /Still drafted|git branch -D/);
});

test("the summary names a parked draft and, once the run is finished, what stays drafted", () => {
  let state = drafted(withPlan(), "kernel");
  state = apply("applyFailed", inDraft(state, "order", "c1"), "order", "red", failedFacts({ head: "c1", parked: "adopt/2026-12-07-failed-order" }), LATER);
  assert.match(a.renderSummary(state, null), /the draft is kept on `adopt\/2026-12-07-failed-order` – `git branch -D adopt\/2026-12-07-failed-order` deletes it/);
  assert.match(a.renderSummary(state, null), /it is still running[\s\S]*## Questions\n\nThere are none\./);

  state = ended(drafted(state, "catalog"), 2);
  state = apply("applyFinish", apply("applyAnswersStart", state, NOW), { pr: "https://example.test/1", openSlices: 1 }, LATER);
  const store = storeFixture();
  store.slices.catalog = { ...store.slices.order, slug: "catalog", status: "adopted" };
  const summary = a.renderSummary(state, store);
  assert.match(summary, /## Still drafted[\s\S]*- `kernel` – `\/adopt libs\/kernel`\n\n/);
  assert.match(summary, /\| `catalog` \| package `libs\/catalog` \| adopted \|/);
  assert.doesNotMatch(summary, /Run `\/adopt answers`/);
  assert.match(a.renderSummary(withPlan(), null), /## Drafted\n\nNone\./);
});

test("the shared parts of the story marathon take the adopt run's names", () => {
  const day = new Date(2026, 11, 7);
  assert.deepEqual(runName(day, () => false), { run: "2026-12-07", branch: "marathon/2026-12-07" });
  assert.deepEqual(runName(day, (b) => b === "adopt/2026-12-07", "adopt"), { run: "2026-12-07-2", branch: "adopt/2026-12-07-2" });

  const dir = mkdtempSync(join(tmpdir(), "adopt-state-"));
  const file = join(dir, "state", "adopt-marathon.json");
  writeJson(file, run());
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), run());

  writeFileSync(`${file}.lock`, JSON.stringify({ pid: process.pid, host: hostname(), at: NOW }));
  assert.throws(() => acquireLock(file, { waitMs: 0, owner: "adopt-state.ts" }), /when no adopt-state\.ts is running/);
  assert.throws(() => acquireLock(file, { waitMs: 0 }), /when no marathon-state\.ts is running/);

  const held = lease.takeOrchestrator(null, "2026-12-07", "claude-code:a", NOW);
  assert.match(lease.orchestratorError(held, "2026-12-07", "claude-code:b", "adopt-state.ts resume"), /Take the run over with `adopt-state\.ts resume`/);
  assert.match(lease.orchestratorError(held, "2026-12-07", "claude-code:b"), /Take the run over with `marathon-state\.ts resume`/);

  assert.match(lease.ADOPT_STATE_FILE, /state[\\/]adopt-marathon\.json$/);
  assert.match(lease.ADOPT_LEASE_FILE, /state[\\/]adopt-marathon-lease\.json$/);
  assert.match(lease.ADOPT_REPORTS_DIR, /state[\\/]adopt-marathon-reports$/);
});

// --------------------------------------------------------------------------
// What a draft may write, the draft gate and applied answers
// --------------------------------------------------------------------------
const GLOSSARY_PATHS = ["CONTEXT.md", "./docs/glossary.md"];

test("isDraftPath: the documents of a draft, and nothing else", () => {
  const allowed = [
    "CONTEXT.md", "docs/glossary.md", "docs/domain/events.yaml", "docs/domain/event-storming.md",
    "docs/domain/context-map.as-is.md", "docs/architecture/data-model.md", "docs/engineering/conventions.md",
    "docs/product/vision.md", "docs/adr/0007-clock.md", "libs/billing/invoicing/AGENTS.md", "apps/shop/CLAUDE.md",
    ".claude/rules/order.md", ".kataster/adopt/2026-12-07/order/report.json",
  ];
  for (const path of allowed) assert.equal(a.draftPathError(path, GLOSSARY_PATHS), null, path);

  const refusals = [
    ["src/services/orderService.ts", /no code, tests or configuration/],
    ["test/order.test.ts", /no code, tests or configuration/],
    ["package.json", /no code, tests or configuration/],
    [".claude/project.json", /no code, tests or configuration/],
    [".claude/CLAUDE.md", /no code, tests or configuration/],
    [".claude/rules/deep/order.md", /no code, tests or configuration/],
    ["CLAUDE.md", /no code, tests or configuration/],
    ["docs/adr/README.md", /no code, tests or configuration/],
    ["docs/architecture/repo-map.json", /no code, tests or configuration/],
    ["libs/AGENTS.md/../../src/a.ts", /no code, tests or configuration/],
    ["docs/domain/context-map.md", /target context map is never written/],
    ["docs/stories/ST-001-order.md", /writes no stories/],
    ["docs/stories/AGENTS.md", /writes no stories/],
    ["docs/domain/adoption/questions-2026-12-07.json", /not the drafter's/],
    ["docs/domain/gap-register.md", /comes with \/adopt answers/],
    ["docs/architecture/boundaries.yaml", /adds no checks/],
    ["docs/architecture/boundaries-baseline.json", /adds no checks/],
    ["docs/engineering/checks.yaml", /adds no checks/],
    ["AGENTS.md", /root AGENTS\.md holds hard conventions/],
    ["../elsewhere/AGENTS.md", /outside the repository/],
    ["/etc/AGENTS.md", /outside the repository/],
  ];
  for (const [path, pattern] of refusals) {
    assert.match(a.draftPathError(path, GLOSSARY_PATHS) ?? "allowed", pattern, path);
    assert.equal(a.isDraftPath(path, GLOSSARY_PATHS), false, path);
  }
  // A glossary entry opens no door that is shut.
  assert.equal(a.isDraftPath("docs/stories/glossary.md", ["docs/stories/glossary.md"]), false);
});

const START_MODEL = {
  bounded_contexts: [{ id: "BC-Kernel" }],
  aggregates: [{ id: "AGG-Plan", status: "target" }],
  hotspots: [],
};
const ORDER = { id: "AGG-Order", context: "BC-Ordering", status: "as-is", evidence: ["orderRepository.save"] };
const HS = { id: "HS-12", question: "Who owns the lines?", refs: ["AGG-Order"] };
const drafterQuestion = (key, extra = {}) => ({
  key, kind: "boundary", question: "Does an order own its lines?",
  evidence: [{ ref: "src/repositories/orderRepository.ts:44" }],
  options: [
    { key: "A", answer: "It does.", consequence: "The draft stays.", keepsDraft: true },
    { key: "B", answer: "Unclear for now.", consequence: "The hotspot stays open.", keepsDraft: false, keepsOpen: true },
  ],
  recommended: "A", affects: { ids: ["AGG-Order"], terms: ["Order"] }, anchor: { hotspot: "HS-12" }, after: [],
  ...extra,
});

/** A draft of one slice that passes the gate. */
function draft() {
  return {
    slug: "order",
    mode: "draft",
    report: {
      report: "adopt-drafter", slice: "order", mode: "draft", result: "drafted",
      drafted: { ids: ["BC-Ordering", "AGG-Order"], terms: ["Order"], adrs: ["0007"], docs: ["libs/billing/order/AGENTS.md"] },
      hotspots: ["HS-12"], builtOn: [], withdrawn: [],
      questions: [
        drafterQuestion("q1"),
        drafterQuestion("q2", {
          kind: "architecture", question: "Is the clock a decision?", anchor: { adr: "0007" }, affects: { ids: [], terms: [] },
          options: [
            { key: "A", answer: "yes", consequence: "stays", keepsDraft: true },
            { key: "B", answer: "no", consequence: "goes", keepsDraft: false },
          ],
        }),
      ],
      notes: [],
    },
    startCommit: "c0",
    head: "c0",
    changed: [
      "CONTEXT.md", "docs/domain/events.yaml", "docs/adr/0007-clock.md", "libs/billing/order/AGENTS.md",
      "docs/stories/BACKLOG.md",
    ],
    rendered: ["docs/stories/BACKLOG.md"],
    glossaryPaths: ["CONTEXT.md"],
    invalid: [],
    before: structuredClone(START_MODEL),
    after: {
      bounded_contexts: [{ id: "BC-Kernel" }, { id: "BC-Ordering" }],
      aggregates: [{ id: "AGG-Plan", status: "target" }, { ...ORDER }],
      hotspots: [{ ...HS }],
    },
    glossary: [{ term: "Order", text: "**Order**:\nWhat a customer places." }],
    startAdrs: [{ file: "0001-events.md", title: "Events", status: "accepted" }],
    adrs: [{ file: "0001-events.md", title: "Events", status: "accepted" }, { file: "0007-clock.md", title: "Clock", status: "proposed" }],
    added: { ids: ["BC-Ordering", "AGG-Order", "HS-12"], terms: ["Order"] },
    reused: { ids: [], terms: [] },
    store: { version: 1, run: "2026-12-07", branch: "adopt/2026-12-07", base: "main", slices: {}, questions: [] },
  };
}

function gate(change = () => {}) {
  const facts = draft();
  change(facts);
  return a.draftErrors(frozen(facts)).join("\n");
}
const touches = (path) => (f) => f.changed.push(path);

test("draftErrors: a clean draft passes, and so does a package doc three directories deep", () => {
  assert.equal(gate(), "");
  assert.equal(gate(touches("apps/shop/modules/order/AGENTS.md")), "");
});

test("draftErrors: every hard rule of the brief has its error", () => {
  const rules = {
    "no production code": [touches("src/services/orderService.ts"), /^src\/services\/orderService\.ts: a draft changes no code, tests or configuration/],
    "no tests": [touches("test/order.test.ts"), /^test\/order\.test\.ts: a draft changes no code, tests or configuration/],
    "no checks": [touches("docs/engineering/checks.yaml"), /checks\.yaml: a draft adds no checks/],
    "never target": [(f) => (f.after.aggregates[1].status = "target"), /AGG-Order is `target` – a draft never writes a target/],
    "never target, not by omission": [(f) => delete f.after.aggregates[1].status, /AGG-Order has no status, which means `target`/],
    "as-is with evidence, or the validation is red": [(f) => (f.invalid = ["AGG-Order: status 'as-is' needs evidence"]), /events\.yaml is not valid: AGG-Order: status 'as-is' needs evidence/],
    "unresolved has an open hotspot with a question": [(f) => {
      f.after.aggregates[1].status = "unresolved";
      f.after.hotspots[0].refs = [];
    }, /slice order: AGG-Order is unresolved and has no open hotspot with a question/],
    "no inference as a fact: a hotspot has a question": [(f) => f.report.questions.shift(), /slice order: HS-12 has no question/],
    "no inference as a fact: a question has evidence": [(f) => (f.report.questions[0].evidence = []), /question q1: evidence/],
    "no inference as a fact: an [OPEN] term has a question": [(f) => (f.glossary[0].text += " [OPEN]"), /term 'Order' is \[OPEN\] and has no question/],
    "no inference as a fact: an ADR is a proposal": [(f) => (f.adrs[1].status = "accepted"), /0007-clock\.md: an ADR of a draft is `status: proposed`/],
    "no inference as a fact: a hotspot is not resolved": [(f) => (f.after.hotspots[0].status = "resolved"), /HS-12: a draft resolves no hotspot/],
    "one slice": [(f) => (f.report.slice = "billing"), /for slice 'billing', not 'order' – a draft is one slice of the plan/],
    "no stories": [touches("docs/stories/ST-001-order.md"), /a draft writes no stories/],
    "never the target map": [touches("docs/domain/context-map.md"), /the target context map is never written/],
    "never the root AGENTS.md": [touches("AGENTS.md"), /AGENTS\.md: the root AGENTS\.md holds hard conventions/],
  };
  for (const [rule, [change, pattern]] of Object.entries(rules)) assert.match(gate(change), pattern, rule);
});

test("draftErrors: the checkout, what the hooks render and the existing decisions", () => {
  assert.match(gate((f) => (f.head = "c1")), /HEAD is 'c1', not the slice's start commit c0/);
  assert.match(gate((f) => (f.rendered = [])), /docs\/stories\/BACKLOG\.md: a draft writes no stories/);
  assert.match(gate((f) => {
    f.changed.push("docs/domain/gap-register.md");
  }), /gap-register\.md: the gap register comes/);
  assert.equal(gate((f) => {
    f.changed.push("docs/domain/gap-register.md");
    f.rendered.push("docs/domain/gap-register.md");
  }), "");
  // Rendered covers only what the hooks render.
  assert.match(gate((f) => {
    f.changed.push("src/a.ts");
    f.rendered.push("src/a.ts");
  }), /src\/a\.ts: a draft changes no code/);

  assert.match(gate((f) => (f.after.aggregates[0].status = "as-is")), /AGG-Plan was `target`/);
  assert.match(gate((f) => f.after.aggregates.shift()), /AGG-Plan was `target`/);
  assert.match(gate((f) => (f.after.aggregates[0].invariants = ["x"])), /AGG-Plan is `target`/);
  assert.match(gate(touches("docs/adr/0001-events.md")), /0001-events\.md: a draft does not change or remove an existing ADR/);
  const unreadable = gate((f) => {
    f.after = null;
    f.invalid = ["invalid YAML"];
  });
  assert.match(unreadable, /events\.yaml is not valid: invalid YAML/);
  assert.doesNotMatch(unreadable, /AGG-Plan/);
});

test("draftErrors: the report matches the diff and its questions are anchored", () => {
  assert.match(gate((f) => f.report.drafted.ids.push("EVT-OrderPlaced")), /claims the ID 'EVT-OrderPlaced', which the diff does not contain/);
  assert.match(gate((f) => f.report.drafted.terms.push("Invoice")), /claims the term 'Invoice'/);
  assert.match(gate((f) => f.report.drafted.adrs.push("0001")), /claims the ADR '0001'/);
  assert.match(gate((f) => f.report.drafted.docs.push(".claude/rules/order.md")), /claims the document '\.claude\/rules\/order\.md'/);
  assert.match(gate((f) => f.report.hotspots.push("HS-13")), /claims the hotspot 'HS-13'/);

  assert.match(gate((f) => (f.report.questions[0].anchor = {})), /question q1: .*keepsOpen/);
  assert.match(gate((f) => {
    f.report.questions[0].anchor = {};
    delete f.report.questions[0].options[1].keepsOpen;
  }), /question q1: a boundary question needs a hotspot/);
  assert.match(gate((f) => f.report.questions[0].affects.ids.push("AGG-Nope")), /question q1: affected ID 'AGG-Nope' does not exist/);
  assert.match(gate((f) => (f.report.builtOn = ["Q-099"])), /builtOn 'Q-099' is no question/);
  assert.match(gate((f) => {
    f.before.hotspots = [{ id: "HS-3", question: "?", status: "resolved" }];
    f.after.hotspots.push({ ...f.before.hotspots[0] });
    f.report.questions.push(drafterQuestion("q3", { question: "Again?", anchor: { hotspot: "HS-3" } }));
  }), /question q3: HS-3 is resolved – a question needs an open hotspot/);

  assert.equal(gate((f) => (f.report.findings = [{ ref: "src/a.ts:3", note: "swallows the error" }])), "");
  assert.match(gate((f) => (f.report.findings = [{ ref: "src/a.ts:3" }])), /required field 'note'/);
  assert.match(gate((f) => (f.report.findings = [{ ref: "src/a.ts:3", note: "x", fix: "y" }])), /unknown field 'fix'/);

  assert.match(gate((f) => delete f.report.hotspots), /report: required field 'hotspots'/);
  assert.match(gate((f) => (f.report.result = "done")), /report: result/);
  assert.match(gate((f) => (f.mode = "revise")), /report is of a draft, but this is a revise/);
  assert.deepEqual(a.draftErrors({ ...draft(), report: null }).length > 0, true);
});

test("draftErrors: a blocked report needs its reason and no more", () => {
  const blocked = { report: "adopt-drafter", slice: "order", mode: "draft", result: "blocked", reason: "the scope is two domains" };
  assert.equal(gate((f) => {
    f.report = blocked;
    f.changed.push("src/a.ts");
  }), "");
  const { reason, ...bare } = blocked;
  assert.match(gate((f) => (f.report = bare)), /report: required field 'reason'/);
});

test("draftErrors: a revision may reword its own proposal and close the hotspot of a question it withdraws", () => {
  const asked = draft().report.questions.map(({ key, ...fields }, i) => (
    { ...fields, id: `Q-00${i + 1}`, slice: "order", answer: null, applied: null }
  ));
  const record = {
    slug: "order", kind: "package", target: "libs/order", status: "drafted", commit: "c0",
    drafted: { ids: ["AGG-Order", "HS-12"], terms: ["Order"], adrs: ["0007"], docs: [] },
    reused: { ids: [], terms: [] }, builtOn: [], revise: { because: ["Q-009"], ids: [], terms: [] }, revisions: 0,
  };
  const revision = (f) => {
    f.mode = "revise";
    f.store.slices.order = structuredClone(record);
    f.store.questions = structuredClone(asked);
    f.before = structuredClone(f.after);
    f.after.hotspots[0] = { ...HS, status: "resolved", resolution: "moot" };
    f.startAdrs = structuredClone(f.adrs);
    f.added = { ids: [], terms: [] };
    f.changed = ["docs/domain/events.yaml", "docs/adr/0007-clock.md"];
    f.rendered = [];
    f.report = {
      ...f.report, mode: "revise", withdrawn: ["Q-001"], questions: [],
      drafted: { ids: ["AGG-Order"], terms: [], adrs: ["0007"], docs: [] },
    };
  };
  assert.equal(gate(revision), "");
  assert.match(gate((f) => {
    revision(f);
    f.report.withdrawn = [];
  }), /HS-12: a draft resolves no hotspot/);
  assert.match(gate((f) => {
    revision(f);
    f.store.slices.order.drafted.adrs = [];
    f.report.drafted.adrs = [];
  }), /0007-clock\.md: a draft does not change or remove an existing ADR/);

  // What it renames, a later slice may still ask about; an earlier one may not.
  const elsewhere = (order) => (f) => {
    revision(f);
    const other = { ...structuredClone(record), slug: "billing", drafted: { ids: [], terms: [], adrs: [], docs: [] }, revise: null };
    const own = f.store.slices.order;
    f.store.slices = order === "later" ? { order: own, billing: other } : { billing: other, order: own };
    f.store.questions.push({ ...structuredClone(asked[0]), id: "Q-003", slice: "billing", kind: "term", anchor: {}, affects: { ids: ["AGG-Gone"], terms: [] } });
    delete f.store.questions.at(-1).options[1].keepsOpen;
  };
  assert.equal(gate(elsewhere("later")), "");
  assert.match(gate(elsewhere("earlier")), /Q-003: affected ID 'AGG-Gone' does not exist/);
  assert.match(gate((f) => {
    revision(f);
    f.store.slices = {};
  }), /has no draft to revise/);
});

const appliedQuestion = (answer, extra = {}) => {
  const { key, ...fields } = drafterQuestion("q1", { kind: "boundary" });
  fields.options.push({ key: "C", answer: "That is the boundary you want.", consequence: "target", keepsDraft: false });
  return { ...fields, id: "Q-003", slice: "order", answer: answer && { at: NOW, text: answer.option ?? "x", ...answer }, applied: null, ...extra };
};
const accept = { form: "accept", option: "A" };
const stillOpen = { form: "option", option: "B" };
const wantIt = { form: "option", option: "C" };
const resolved = { ...HS, status: "resolved", resolution: "It does." };
const appliedTo = (answer, { aggregate = {}, hotspot = resolved, question = {}, ...facts } = {}) => a.appliedErrors(frozen({
  question: appliedQuestion(answer, question),
  before: { aggregates: [{ ...ORDER }], hotspots: [{ ...HS }] },
  after: { aggregates: [{ ...ORDER, ...aggregate }], hotspots: hotspot ? [hotspot] : [] },
  glossary: [],
  adrs: [],
  ...facts,
})).join("\n");

test("appliedErrors: the anchor is closed, or still open for 'still unclear'", () => {
  assert.equal(appliedTo(accept), "");
  assert.match(appliedTo(accept, { hotspot: HS }), /Q-003: HS-12 is still open/);
  assert.match(appliedTo(accept, { hotspot: null }), /HS-12 is gone from events\.yaml/);
  assert.equal(appliedTo(stillOpen, { hotspot: HS, aggregate: { status: "unresolved" } }), "");
  assert.match(appliedTo(stillOpen), /option B leaves HS-12 open – it must not be resolved/);
  assert.match(appliedTo({ form: "free" }, { hotspot: HS }), /HS-12 is still open/);

  const term = { question: { anchor: { term: "Order" } } };
  assert.equal(appliedTo(accept, { ...term, glossary: [{ term: "Order", text: "A thing." }] }), "");
  assert.equal(appliedTo(accept, term), "", "renamed or removed");
  assert.match(appliedTo(accept, { ...term, glossary: [{ term: "Order", text: "A thing. [OPEN]" }] }), /'Order' is still marked \[OPEN\]/);

  const adr = (status) => ({ question: { anchor: { adr: "0007" } }, adrs: [{ file: "0007-clock.md", title: "Clock", status }] });
  assert.equal(appliedTo(accept, adr("accepted")), "");
  assert.equal(appliedTo(accept, adr("rejected")), "");
  assert.match(appliedTo(accept, adr("proposed")), /ADR 0007 is still proposed/);
  assert.match(appliedTo(accept, { ...adr("accepted"), adrs: [] }), /ADR 0007 is gone/);

  assert.match(appliedTo(null), /no answer to apply/);
  assert.match(appliedTo({ form: "talk" }), /goes to the live round/);
  assert.match(appliedTo(accept, { question: { withdrawn: { at: NOW, reason: "moot" } } }), /withdrawn/);
});

test("appliedErrors: target only through a boundary answer the user chose, for an aggregate it names or creates", () => {
  const target = { aggregate: { status: "target" } };
  const became = /AGG-Order became `target`/;
  assert.equal(appliedTo(wantIt, target), "");
  assert.equal(appliedTo({ form: "free" }, target), "");
  assert.match(appliedTo(accept, target), became);
  assert.match(appliedTo(stillOpen, { ...target, hotspot: HS }), became);
  assert.match(appliedTo(wantIt, { ...target, question: { kind: "lifecycle" } }), became);
  assert.match(appliedTo(wantIt, { ...target, question: { affects: { ids: [], terms: [] } } }), became);
  assert.match(appliedTo(wantIt, { aggregate: { status: undefined }, question: { kind: "term" } }), became);
  const created = (line) => ({ after: { aggregates: [{ ...ORDER }, { id: "AGG-OrderLine", ...line }], hotspots: [resolved] } });
  const lineBecame = /AGG-OrderLine became `target`/;
  assert.equal(appliedTo(wantIt, created({ status: "target" })), "", "the answer created it");
  assert.equal(appliedTo({ form: "free" }, created({ status: "target" })), "");
  assert.match(appliedTo(accept, created({ status: "target" })), lineBecame);
  assert.match(appliedTo(wantIt, { ...created({ status: "target" }), question: { kind: "lifecycle" } }), lineBecame);
  assert.match(appliedTo(wantIt, created({})), lineBecame, "a forgotten status is not a decision");
  const unnamed = { ...target, question: { affects: { ids: [], terms: [] } } };
  assert.match(appliedTo({ form: "free" }, unnamed), became, "one that was there has to be named");
  const already = { before: { aggregates: [{ ...ORDER, status: "target" }] }, ...target, question: { kind: "term" } };
  assert.equal(appliedTo(accept, already), "", "it was target before");
});

test("orphanAction: a draft that was being parked is given up, whatever else the checkout says", () => {
  const claim = { slug: "order", start: NOW, startCommit: "c0", phase: "draft", pass: 1 };
  const facts = { head: "c0", dirty: [], reported: true, lensFiles: LENS_FILES, parked: true };
  assert.equal(a.orphanAction(claim, facts), "park");
  assert.equal(a.orphanAction({ ...claim, phase: "commit" }, { ...facts, dirty: ["CONTEXT.md"] }), "park");
  const resumed = apply("applyResume", inDraft(withPlan(), "kernel"), facts, LATER);
  assert.equal(resumed.action, "park");
  assert.equal(resumed.state.claim.phase, "draft");
});

test("draftedUnits matches what an earlier run drafted by what it is, the library that rode along included", () => {
  const pkg = (path, kind, internalDeps = [], role = "domain") => ({
    name: path.split("/").pop(), path, kind, role, internalDeps, adopted: false, manifest: `${path}/package.json`,
  });
  const map = {
    version: 1,
    tooling: { kind: "npm", monorepo: true },
    packages: [pkg("libs/money", "library", [], "shared"), pkg("apps/shop", "app", ["money"])],
    ranking: [],
    slices: [],
  };
  assert.deepEqual(a.draftedUnits(map, [], [{ kind: "package", target: "apps/gone" }]), []);
  assert.deepEqual(a.draftedUnits(map, [], [{ kind: "package", target: "apps/shop", library: "libs/money" }]), ["money", "shop"]);
  assert.equal(a.sliceUnits(map, []).units.find((unit) => unit.slug === "shop").library, "libs/money");
  assert.deepEqual(a.sliceUnits(map, [], ["money"]).units.map((unit) => unit.slug).sort(), ["money", "shop"]);
});

// --------------------------------------------------------------------------
// adopt-state.ts and adopt-plan.ts – installed into a project, run like a harness runs them
// --------------------------------------------------------------------------
const root = resolve(here, "..");
const cli = resolve(root, "bin", "kataster.mjs");
const yamlSource = resolve(root, ".claude", "node_modules", "yaml");
const STORE_FIXTURE = JSON.parse(readFileSync(join(here, "fixtures", "adopt", "store.json"), "utf8"));
const NOON = "2026-12-07T12:00:00.000Z";
const RUN = "2026-12-07";
const BRANCH = `adopt/${RUN}`;
const STORE = `docs/domain/adoption/questions-${RUN}.json`;

function git(dir, ...args) {
  const r = spawnSync("git", ["-c", "user.email=adopt@example.test", "-c", "user.name=Adopt", ...args], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stdout}${r.stderr}`);
  return r.stdout.trim();
}
function write(dir, path, content) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), content, "utf8");
}
const commit = (dir, message) => {
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
};

function script(dir, path, args = [], env = {}) {
  const r = spawnSync(process.execPath, [join(dir, ".claude", "skills", ...path), ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, KATASTER_MARATHON_NOW: NOON, KATASTER_METRICS_NOW: NOON, KATASTER_MARATHON_LOCK_WAIT_MS: "300", ...env },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
}
const st = (dir, ...args) => script(dir, ["adopt", "scripts", "adopt-state.ts"], args);
const planner = (dir, ...args) => script(dir, ["adopt", "scripts", "adopt-plan.ts"], args);
const ok = (r) => {
  assert.equal(r.code, 0, r.out);
  return r.out;
};
const no = (r, code, pattern) => {
  assert.equal(r.code, code, r.out);
  assert.match(r.out, pattern);
  return r.out;
};
const stateFile = (dir) => join(dir, ".claude", "state", "adopt-marathon.json");
const readState = (dir) => JSON.parse(readFileSync(stateFile(dir), "utf8"));
const current = (dir) => git(dir, "rev-parse", "--abbrev-ref", "HEAD");

/** Runs code against the installed library, as a script of a later step does. */
function inRepo(dir, code) {
  const url = pathToFileURL(join(dir, ".claude", "lib", "adopt-marathon.ts")).href;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `const a = await import(${JSON.stringify(url)});\n${code}`], { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}

function project(prefix, files) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  for (const [path, content] of Object.entries(files)) write(dir, path, content);
  const init = spawnSync(process.execPath, [cli, "init", dir, "--yes", "--no-install"], { cwd: dir, encoding: "utf8" });
  assert.equal(init.status, 0, `${init.stdout}${init.stderr}`);
  mkdirSync(join(dir, ".claude", "node_modules"), { recursive: true });
  cpSync(yamlSource, join(dir, ".claude", "node_modules", "yaml"), { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  // No background maintenance: a detached `git maintenance` moving objects while the template is copied failed CI.
  git(dir, "config", "maintenance.auto", "false");
  git(dir, "config", "gc.auto", "0");
  commit(dir, "base");
  return dir;
}

const manifest = (name, deps = []) => JSON.stringify({ name, dependencies: Object.fromEntries(deps.map((dep) => [dep, "workspace:*"])) });

/** shared-kernel ← order ← billing, and admin next to them. */
let monorepoBase;
function monorepo() {
  monorepoBase ??= project("kataster-adopt-state-", {
    "package.json": JSON.stringify({ name: "shop", workspaces: ["libs/*", "apps/*"] }),
    "libs/shared-kernel/package.json": manifest("shared-kernel"),
    "libs/shared-kernel/src/clock.ts": "export const now = () => new Date();\n",
    "apps/order/package.json": manifest("order", ["shared-kernel"]),
    "apps/order/src/order.ts": "export const order = 1;\n",
    "apps/billing/package.json": manifest("billing", ["shared-kernel", "order"]),
    "apps/billing/src/invoice.ts": "export const invoice = 1;\n",
    "apps/admin/package.json": manifest("admin", ["shared-kernel"]),
    "apps/admin/src/admin.ts": "export const admin = 1;\n",
  });
  return copyOf(monorepoBase);
}
function copyOf(base) {
  const dir = mkdtempSync(join(tmpdir(), "kataster-adopt-copy-"));
  copyRepo(base, dir);
  return dir;
}

/** `start-run`, the repository map committed, the plan stored. */
function planned_(dir, ...limits) {
  ok(st(dir, "start-run", ...limits));
  ok(script(dir, ["adopt", "scripts", "repo-map.ts"]));
  commit(dir, "adopt: repository map");
  ok(st(dir, "plan"));
  return dir;
}

const evidencePath = (slug, lens) => `.kataster/adopt/${RUN}/${slug}/evidence/${lens}.md`;
const fileEvidence = (dir, slug, lenses = ["structure", "language", "architecture"]) => {
  for (const lens of lenses) write(dir, evidencePath(slug, lens), `# ${lens} of ${slug}\n`);
};
const handDraft = (dir, slug) => write(dir, `apps/${slug}/AGENTS.md`, `# ${slug}\n`);

/** The drafter's report of a slice with one question, as its report file. */
function fileReport(dir, slug) {
  const report = {
    report: "adopt-drafter", slice: slug, mode: "draft", result: "drafted",
    drafted: { ids: [], terms: [], adrs: [], docs: [] }, hotspots: [], builtOn: [],
    questions: [{
      key: "q1", kind: "intent", question: `What is ${slug} for?`, evidence: [{ ref: `apps/${slug}` }],
      options: [
        { key: "A", answer: "What the code does.", consequence: "The draft stays.", keepsDraft: true },
        { key: "B", answer: "Something else.", consequence: "The slice is revised.", keepsDraft: false },
      ],
      recommended: "A", affects: { ids: [], terms: [] }, anchor: {}, after: [],
    }],
  };
  write(dir, `.kataster/adopt/${RUN}/${slug}/report.json`, JSON.stringify(report));
  return report;
}

const questions = (dir, ...args) => script(dir, ["adopt", "scripts", "adopt-questions.ts"], args);

/** The report filed and merged into the store. */
function mergeDraft(dir, slug) {
  fileReport(dir, slug);
  ok(questions(dir, "merge", slug));
}

/** The drafter hands in its report. */
function handIn(dir, slug, result = "drafted") {
  const path = `.kataster/adopt/${RUN}/${slug}/report.json`;
  if (result === "blocked") write(dir, path, JSON.stringify({ report: "adopt-drafter", slice: slug, mode: "draft", result, reason: "no entry point" }));
  else fileReport(dir, slug);
  ok(script(dir, ["adopt", "scripts", "adopt-draft.ts"], ["report", slug, "--file", path]));
}

function draftSlice(dir, slug) {
  ok(st(dir, "claim", slug));
  fileEvidence(dir, slug);
  ok(st(dir, "evidence", slug));
  handDraft(dir, slug);
  mergeDraft(dir, slug);
  commit(dir, `adopt ${slug}: draft`);
  return ok(st(dir, "slice", slug, "drafted"));
}

function park(dir, slug) {
  git(dir, "switch", "-q", "-c", `${BRANCH}-failed-${slug}`);
  commit(dir, `adopt ${slug}: failed draft`);
  git(dir, "switch", "-q", BRANCH);
}

test("a drafting run without an agent: plan, claim, evidence, draft, commit, a parked failure, the stop and the end", () => {
  const dir = monorepo();
  const started = ok(st(dir, "start-run"));
  assert.match(started, /RUN {10}2026-12-07 → adopt\/2026-12-07 \(from main\)/);
  assert.match(started, /LIMITS {7}4 slices, 60 unanswered questions, 2 failures in a row/);
  assert.equal(current(dir), BRANCH);
  assert.deepEqual(a.adoptStateErrors(readState(dir)), []);
  no(st(dir, "plan"), 1, /No docs\/architecture\/repo-map\.json/);
  ok(script(dir, ["adopt", "scripts", "repo-map.ts"]));
  commit(dir, "adopt: repository map");

  const before = readFileSync(stateFile(dir), "utf8");
  assert.match(ok(planner(dir)), /RUN {10}none[^]*1\. shared-kernel[^]*NEXT {9}shared-kernel/);
  assert.equal(readFileSync(stateFile(dir), "utf8"), before, "adopt-plan.ts is read-only");
  assert.ok(!existsSync(join(dir, ".kataster", "adopt")));

  const plan = ok(st(dir, "plan"));
  assert.match(plan, /PLAN {9}1\. shared-kernel – package `libs\/shared-kernel` · 1 file, 3 lenses · library, 3 consumers/);
  assert.match(plan, /PLAN {9}2\. order [^]*NEXT {9}shared-kernel – `.*claim shared-kernel`/);
  const scope = JSON.parse(readFileSync(join(dir, `.kataster/adopt/${RUN}/billing/scope.json`), "utf8"));
  assert.deepEqual([scope.target, scope.files, scope.lenses], ["apps/billing", ["apps/billing/src/invoice.ts"], ["structure", "language", "architecture"]]);
  no(st(dir, "plan"), 1, /a run plans once/);

  no(st(dir, "claim", "order"), 1, /order is not the next slice of the plan – that is shared-kernel/);
  write(dir, "notes.txt", "x\n");
  no(st(dir, "claim", "shared-kernel"), 1, /uncommitted changes \(notes\.txt\)/);
  rmSync(join(dir, "notes.txt"));
  const claimed_ = ok(st(dir, "claim", "shared-kernel"));
  assert.match(claimed_, /CLAIMED {6}shared-kernel – library, 3 consumers/);
  assert.match(claimed_, /SCOPE {8}\.kataster\/adopt\/2026-12-07\/shared-kernel\/scope\.json/);
  assert.match(claimed_, /LENS {9}structure → \.kataster\/adopt\/2026-12-07\/shared-kernel\/evidence\/structure\.md/);
  assert.equal(readState(dir).claim.startCommit, git(dir, "rev-parse", "HEAD"));

  fileEvidence(dir, "shared-kernel", ["structure", "language"]);
  write(dir, evidencePath("shared-kernel", "architecture"), "\n");
  no(st(dir, "evidence", "shared-kernel"), 1, /no report of the lens architecture/);
  fileEvidence(dir, "shared-kernel", ["architecture"]);
  assert.match(ok(st(dir, "evidence", "shared-kernel")), /NEXT {9}start the slice-drafter for shared-kernel/);

  no(st(dir, "slice", "shared-kernel", "drafted"), 1, /no new commit above[^]*does not hold the slice/);
  write(dir, "libs/shared-kernel/AGENTS.md", "# shared-kernel\n");
  mergeDraft(dir, "shared-kernel");
  no(st(dir, "slice", "shared-kernel", "drafted"), 1, /uncommitted changes/);
  commit(dir, "adopt shared-kernel: draft");
  const drafted_ = ok(st(dir, "slice", "shared-kernel", "drafted"));
  assert.match(drafted_, /DRAFTED {6}shared-kernel – 1 question\(s\), commit [0-9a-f]{7}/);
  assert.match(drafted_, /NEXT {9}order/);

  ok(st(dir, "claim", "order"));
  fileEvidence(dir, "order");
  ok(st(dir, "evidence", "order"));
  handDraft(dir, "order");
  no(st(dir, "slice", "order", "failed", "--reason", "validation is red"), 1, /park the draft first: git switch -c adopt\/2026-12-07-failed-order/);
  no(st(dir, "release", "order"), 1, /not released: uncommitted changes/);
  no(st(dir, "slice", "order", "failed"), 2, /needs --reason/);
  git(dir, "switch", "-q", "-c", `${BRANCH}-failed-order`);
  commit(dir, "adopt order: failed draft");
  no(st(dir, "slice", "order", "failed", "--reason", "validation is red"), 1, /not on the run branch/);
  git(dir, "switch", "-q", BRANCH);
  no(st(dir, "release", "order"), 1, /parked on adopt\/2026-12-07-failed-order/);
  const failedOut = ok(st(dir, "slice", "order", "failed", "--reason", "validation is red"));
  assert.match(failedOut, /FAILED {7}order – validation is red \(the draft is kept on adopt\/2026-12-07-failed-order\)/);
  assert.match(failedOut, /NEXT {9}admin/, "the run goes on past what waits for the failed slice");
  assert.match(ok(planner(dir)), /BLOCKED {6}billing – waits for order/);
  assert.match(ok(st(dir, "status")), /1 drafted, 1 failed[^]*1 of 60 unanswered questions · 1 of 2 failures[^]*BLOCKED {6}billing/);

  ok(st(dir, "claim", "admin"));
  const second = ok(st(dir, "slice", "admin", "failed", "--reason", "blocked: no entry point"));
  assert.match(second, /STOP {9}2 slices in a row failed \(limit 2\)/);
  no(st(dir, "claim", "billing"), 3, /STOP {9}2 slices in a row failed/);
  no(planner(dir), 3, /STOP {9}2 slices in a row failed/);

  const finished = ok(st(dir, "finish"));
  assert.match(finished, /FINISHED {5}2026-12-07 – 2 slices in a row failed/);
  assert.match(finished, /docs\/domain\/adoption\/questions-2026-12-07\.md, then \/adopt answers/);
  assert.equal(readState(dir).status, "waiting");
  const summary = ok(st(dir, "summary"));
  assert.match(summary, /\*\*1 drafted\*\*, 2 failed, 1 left/);
  assert.match(summary, /the draft is kept on `adopt\/2026-12-07-failed-order` – `git branch -D adopt\/2026-12-07-failed-order` deletes it/);
  assert.match(summary, /`billing` – waits for `order`/);
  ok(st(dir, "summary", "--out", ".claude/state/adopt-marathon-pr.md"));
  assert.match(readFileSync(join(dir, ".claude/state/adopt-marathon-pr.md"), "utf8"), /^# Adopt marathon 2026-12-07/);
  const json = JSON.parse(ok(st(dir, "status", "--json")));
  assert.deepEqual([json.status, json.openQuestions, json.next.action], ["waiting", 1, "answers"]);

  // A waiting run blocks the next one until it is answered or ended; ending it deletes nothing.
  no(st(dir, "start-run"), 1, /\/adopt answers goes on with it, `.*finish --reason …` ends it/);
  no(st(dir, "finish"), 1, /waits for the answers already/);
  assert.match(ok(st(dir, "resume")), /waiting[^]*\/adopt answers/);
  ok(st(dir, "finish", "--reason", "nobody will answer"));
  assert.equal(readState(dir).status, "finished");
  assert.ok(git(dir, "show", `${BRANCH}:${STORE}`));
  git(dir, "switch", "-q", "main");
  const next = ok(st(dir, "start-run"));
  assert.match(next, /ARCHIVED {5}run 2026-12-07 → \.claude\/state\/adopt-marathon\/2026-12-07\.json/);
  assert.match(next, /RUN {10}2026-12-07-2 → adopt\/2026-12-07-2/);
});

test("a run that drafted nothing renders nothing, and its end needs no condition", () => {
  const dir = planned_(monorepo());
  const out = ok(script(dir, ["adopt", "scripts", "adopt-questions.ts"], ["render"]));
  assert.match(out, /^NONE {9}no slice of run 2026-12-07 is drafted – there is no document to render$/m);
  assert.ok(!existsSync(join(dir, "docs", "domain", "adoption")));
});

test("the question limit stops the run between slices", () => {
  const dir = planned_(monorepo(), "--max-questions", "1");
  assert.match(draftSlice(dir, "shared-kernel"), /STOP {9}1 question is unanswered \(limit 1\)/);
  no(st(dir, "claim", "order"), 3, /STOP {9}1 question is unanswered \(limit 1\) – later slices would build on them/);
  assert.equal(readState(dir).claim, null);
  assert.match(ok(st(dir, "finish")), /FINISHED {5}2026-12-07 – 1 question is unanswered/);
});

test("answers-start takes a waiting run over, on its branch and with no story marathon", () => {
  const dir = planned_(monorepo(), "--max-slices", "1");
  no(st(dir, "answers-start"), 1, /still drafting/);
  draftSlice(dir, "shared-kernel");
  ok(st(dir, "finish"));
  git(dir, "switch", "-q", "main");
  no(st(dir, "answers-start"), 1, /not on the run branch/);
  assert.match(ok(st(dir, "status")), /1 of 60 unanswered/, "the questions are read from the run branch");
  git(dir, "switch", "-q", BRANCH);
  const out = ok(st(dir, "answers-start", "--caller", "claude-code:answers"));
  assert.match(out, /NEXT {9}node \.claude\/skills\/adopt\/scripts\/adopt-questions\.ts sync/);
  assert.deepEqual([readState(dir).status, readState(dir).phase], ["running", "answers"]);
  no(st(dir, "finish", "--caller", "claude-code:other"), 1, /claude-code:answers is the orchestrator[^]*adopt-state\.ts resume/);
  ok(st(dir, "finish", "--caller", "claude-code:answers"));
  assert.equal(readState(dir).status, "waiting", "a slice is still drafted");
});

test("resume says for every cut-off how the claim goes on", () => {
  const dir = planned_(monorepo());
  const resume = (...args) => ok(st(dir, "resume", ...args));
  assert.match(resume(), /CHECKOUT {5}adopt\/2026-12-07, clean[^]*NEXT {9}shared-kernel/);

  ok(st(dir, "claim", "shared-kernel", "--caller", "claude-code:first"));
  inRepo(dir, `a.updateAdoptLease((l) => ({ ...l, worker: { story: "shared-kernel", pass: 1, caller: "claude-code:drafter", since: ${JSON.stringify(NOON)} } }));`);
  const released = resume("--caller", "claude-code:second");
  assert.match(released, /SUPERSEDED {3}orchestrator claude-code:first/);
  assert.match(released, /SUPERSEDED {3}drafter claude-code:drafter \(shared-kernel, pass 1\)/);
  assert.match(released, /RELEASED {5}shared-kernel – nothing was written/);
  no(st(dir, "claim", "shared-kernel", "--caller", "claude-code:first"), 1, /this session was replaced/);

  const claim = () => ok(st(dir, "claim", "shared-kernel", "--caller", "claude-code:second"));
  claim();
  fileEvidence(dir, "shared-kernel", ["structure"]);
  assert.match(resume(), /EVIDENCE {5}shared-kernel – no report yet of: language, architecture[^]*LENS {9}language →/);
  fileEvidence(dir, "shared-kernel");
  assert.match(resume(), /EVIDENCE {5}shared-kernel – every lens[^]*`.*evidence shared-kernel`, then the slice-drafter/);
  ok(st(dir, "evidence", "shared-kernel"));

  write(dir, "libs/shared-kernel/AGENTS.md", "# half\n");
  assert.match(resume(), /CHECKOUT {5}adopt\/2026-12-07 – 1 uncommitted path[^]*CONTINUE {5}shared-kernel – .*fresh slice-drafter \(pass 2\)/);
  assert.deepEqual([readState(dir).claim.pass, readState(dir).claim.resumed], [2, 1]);

  write(dir, "libs/shared-kernel/AGENTS.md", "# shared-kernel\n");
  handIn(dir, "shared-kernel");
  git(dir, "add", "-A");
  assert.match(resume(), /REPORT {7}shared-kernel – pass 2 ended with 'drafted'[^]*adopt-questions\.ts merge shared-kernel/);
  // Cut off inside the merge: the store is there, the claim does not know it yet.
  write(dir, STORE, "{}\n");
  write(dir, STORE.replace(".json", ".md"), "# half\n");
  assert.match(resume(), /REPORT {7}shared-kernel/);
  write(dir, "libs/shared-kernel/AGENTS.md", "# changed after the report\n");
  assert.match(resume(), /CONTINUE {5}shared-kernel – .*pass 3/);
  rmSync(join(dir, "docs", "domain", "adoption"), { recursive: true });

  mergeDraft(dir, "shared-kernel");
  assert.match(resume(), /COMMIT {7}shared-kernel – its report is in the store: git add -A && git commit -m "adopt shared-kernel: draft"/);
  commit(dir, "adopt shared-kernel: draft");
  assert.match(resume(), /COMMIT {7}shared-kernel – its report is in the store, and committed[^]*slice shared-kernel drafted/);
  git(dir, "switch", "-q", "main");
  no(st(dir, "resume"), 1, /not on the run branch/);
  git(dir, "switch", "-q", BRANCH);
  ok(st(dir, "slice", "shared-kernel", "drafted"));

  // A blocked report with nothing written needs no parking; one with a draft does.
  ok(st(dir, "claim", "order"));
  fileEvidence(dir, "order");
  ok(st(dir, "evidence", "order"));
  handIn(dir, "order", "blocked");
  assert.match(resume(), /REPORT {7}order[^]*NEXT {9}`.*slice order failed --reason "no entry point"`/);
  handDraft(dir, "order");
  handIn(dir, "order", "blocked");
  assert.match(resume(), /park the draft: git switch -c adopt\/2026-12-07-failed-order[^]*THEN {9}`.*slice order failed/);

  // Cut off inside the parking, step by step.
  git(dir, "switch", "-q", "-c", `${BRANCH}-failed-order`);
  assert.match(resume(), /PARK {9}order – .*: git add -A && git commit -m "adopt order: failed draft" && git switch adopt\/2026-12-07\nTHEN/);
  commit(dir, "adopt order: failed draft");
  assert.match(resume(), /PARK {9}order – .*failed-order: git switch adopt\/2026-12-07\nTHEN/);
  git(dir, "switch", "-q", BRANCH);
  assert.match(resume(), /PARK {9}order – the draft was being given up on adopt\/2026-12-07-failed-order\nNEXT {9}`.*slice order failed --reason "no entry point"`/);
  ok(st(dir, "slice", "order", "failed", "--reason", "no entry point"));
  assert.equal(readState(dir).slices.order.parked, `${BRANCH}-failed-order`);

  // No report says why: the command of the line is runnable all the same.
  ok(st(dir, "claim", "admin"));
  git(dir, "branch", `${BRANCH}-failed-admin`);
  const parked = resume();
  assert.match(parked, /PARK {9}admin – the draft was being given up on adopt\/2026-12-07-failed-admin\nNEXT {9}`.*slice admin failed --reason "its draft was parked; the run was cut off before the reason was recorded"`/);
  assert.doesNotMatch(parked, /<why/);
});

test("a run cut off at any sub-step resumes to the same end state", () => {
  const SLUG = "shared-kernel";
  const base = planned_(monorepo());
  const steps = {
    claim: (dir) => ok(st(dir, "claim", SLUG)),
    lenses: (dir) => fileEvidence(dir, SLUG),
    evidence: (dir) => ok(st(dir, "evidence", SLUG)),
    draft: (dir) => write(dir, "libs/shared-kernel/AGENTS.md", "# shared-kernel\n"),
    report: (dir) => handIn(dir, SLUG),
    merge: (dir) => mergeDraft(dir, SLUG),
    commit: (dir) => commit(dir, `adopt ${SLUG}: draft`),
    drafted: (dir) => ok(st(dir, "slice", SLUG, "drafted")),
  };
  const order = Object.keys(steps);
  /** Where each line of `resume` sends the orchestrator. */
  const from = (out, dir) => {
    if (/^RELEASED/m.test(out)) return "claim";
    if (/^EVIDENCE .*no report yet/m.test(out)) return "lenses";
    if (/^EVIDENCE/m.test(out)) return "evidence";
    if (/^CONTINUE/m.test(out)) return "draft";
    if (/^REPORT/m.test(out)) return "merge";
    if (/^COMMIT .*git commit/m.test(out)) return "commit";
    if (/^COMMIT/m.test(out)) return "drafted";
    assert.equal(readState(dir).claim, null, out);
    return null;
  };
  const end = (dir) => {
    const { status, claim, consecutiveFailures, slices } = readState(dir);
    return {
      status, claim, consecutiveFailures,
      outcomes: Object.entries(slices).map(([slug, r]) => [slug, r.outcome, r.questions]),
      files: git(dir, "ls-tree", "-r", "--name-only", "HEAD"),
      dirty: git(dir, "status", "--porcelain"),
    };
  };

  const straight = copyOf(base);
  for (const step of order) steps[step](straight);
  const expected = end(straight);

  for (let cut = 0; cut < order.length; cut += 1) {
    const dir = copyOf(base);
    for (const step of order.slice(0, cut + 1)) steps[step](dir);
    const next = from(ok(st(dir, "resume")), dir);
    if (next) for (const step of order.slice(order.indexOf(next))) steps[step](dir);
    assert.deepEqual(end(dir), expected, `cut off after '${order[cut]}'`);
  }
});

test("start-run refuses a dirty tree, a missing base, a story marathon and a second run", () => {
  const dir = monorepo();
  write(dir, "notes.txt", "x\n");
  no(st(dir, "start-run"), 1, /uncommitted changes \(notes\.txt\) – a run starts from a clean tree/);
  rmSync(join(dir, "notes.txt"));
  no(st(dir, "start-run", "--base", "nope"), 1, /base 'nope' does not exist/);
  no(st(dir, "start-run", "--max-slices", "0"), 2, /--max-slices needs a whole number/);
  no(st(dir, "claim"), 2, /needs the slug/);
  no(st(dir, "claim", "../x"), 2, /not the slug/);
  no(st(dir, "status"), 1, /No adopt run/);
  assert.equal(current(dir), "main");
  assert.ok(!existsSync(stateFile(dir)));

  const story = { version: 1, run: "r1", integrationBranch: "marathon/r1", base: "main", status: "running", startedAt: NOON, limits: { maxStories: 1, maxFailures: 1, gateFoundation: true, budgetTokens: null, budgetUsd: null }, consecutiveFailures: 0, claims: {}, results: {}, escalations: [] };
  write(dir, ".claude/state/marathon.json", JSON.stringify(story));
  no(st(dir, "start-run"), 1, /story marathon r1 \(marathon\/r1\) is running/);
  write(dir, ".claude/state/marathon.json", "{");
  no(st(dir, "start-run"), 1, /marathon\.json is not valid JSON/);
  rmSync(join(dir, ".claude", "state", "marathon.json"));

  ok(st(dir, "start-run"));
  no(st(dir, "start-run"), 1, /Run 2026-12-07 \(adopt\/2026-12-07\) is not finished – `.*resume` goes on with it/);
});

test("a second run of the day does not take a name whose question store exists", () => {
  const dir = monorepo();
  write(dir, STORE, "{}\n");
  commit(dir, "a merged run");
  assert.match(ok(st(dir, "start-run")), /RUN {10}2026-12-07-2 → adopt\/2026-12-07-2/);
});

test("a broken state is never overwritten, a stale lock is broken, a live one is waited for", () => {
  const dir = monorepo();
  write(dir, ".claude/state/adopt-marathon.json", "{ half");
  for (const args of [["start-run"], ["status"], ["finish", "--reason", "x"]]) {
    no(st(dir, ...args), 1, /adopt-marathon\.json is invalid[^]*never overwritten/);
  }
  no(planner(dir), 1, /is invalid/);
  assert.equal(readFileSync(stateFile(dir), "utf8"), "{ half");
  rmSync(stateFile(dir));

  const lock = `${stateFile(dir)}.lock`;
  write(dir, ".claude/state/adopt-marathon.json.lock", JSON.stringify({ pid: process.pid, host: hostname(), at: NOON }));
  no(st(dir, "start-run"), 1, /locked by another writer[^]*when no adopt-state\.ts is running/);
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(lock, old, old);
  assert.match(ok(st(dir, "start-run")), /stale lock .*adopt-marathon\.json\.lock.* – broken/);
  assert.ok(!existsSync(lock));

  write(dir, ".claude/state/adopt-marathon-lease.json.lock", JSON.stringify({ pid: process.pid, host: hostname(), at: NOON }));
  no(st(dir, "resume", "--caller", "claude-code:a"), 1, /adopt-marathon-lease\.json is locked[^]*when no adopt-state\.ts is running/);
});

test("marathon-state.ts start-run is refused while an adopt run is running, not while one waits", () => {
  const dir = monorepo();
  write(dir, "docs/stories/ST-001-demo.md", "---\nid: ST-001\ntitle: Demo\ntype: chore\nstatus: ready\npriority: should\nsize: S\n---\n\n## Task\nTidy up.\n\n## Acceptance Criteria\n\n- [x] Tidied\n");
  commit(dir, "a story");
  const marathon = () => script(dir, ["marathon", "scripts", "marathon-state.ts"], ["start-run"]);
  planned_(dir, "--max-slices", "1");
  git(dir, "switch", "-q", "main");
  no(marathon(), 1, /adopt run 2026-12-07 is running on this checkout/);
  git(dir, "switch", "-q", BRANCH);
  draftSlice(dir, "shared-kernel");
  ok(st(dir, "finish"));
  git(dir, "switch", "-q", "main");
  assert.match(ok(marathon()), /RUN .*marathon\/2026-12-07/);
  git(dir, "switch", "-q", BRANCH);
  no(st(dir, "answers-start"), 1, /story marathon 2026-12-07 .* is running/);
});

test("a layered repository is planned by concept, and what an earlier run drafted is left alone", () => {
  const dir = project("kataster-adopt-layered-", {
    "package.json": JSON.stringify({ name: "shop" }),
    "src/api/orderController.ts": 'import { placeOrder } from "../services/orderService";\nexport const post = placeOrder;\n',
    "src/services/orderService.ts": "export const placeOrder = () => 1;\n",
    "src/api/invoiceController.ts": 'import { issueInvoice } from "../services/invoiceService";\nexport const post = issueInvoice;\n',
    "src/services/invoiceService.ts": 'import { placeOrder } from "../services/orderService";\nexport const issueInvoice = () => placeOrder();\n',
  });
  ok(script(dir, ["adopt", "scripts", "repo-map.ts"]));
  commit(dir, "map");
  const plan = JSON.parse(ok(planner(dir, "--json")));
  assert.deepEqual(plan.plan.slices.map((s) => [s.slug, s.kind, s.dependsOn]), [["order", "cluster", []], ["invoice", "cluster", ["order"]]]);
  assert.equal(plan.next, "order");

  const store = { ...STORE_FIXTURE, run: "2026-12-01", slices: { order: { ...STORE_FIXTURE.slices.order, builtOn: [] } }, questions: [] };
  write(dir, "docs/domain/adoption/questions-2026-12-01.json", JSON.stringify(store));
  assert.deepEqual(JSON.parse(ok(planner(dir, "--json"))).plan.slices.map((s) => s.slug), ["invoice"]);
  write(dir, "docs/domain/adoption/questions-2026-12-01.json", "{}");
  no(planner(dir), 1, /questions-2026-12-01\.json is no question store/);
});

test("nothing to adopt: the plan is stored, the run has to stop", () => {
  const dir = project("kataster-adopt-empty-", { "package.json": JSON.stringify({ name: "empty" }) });
  ok(st(dir, "start-run"));
  ok(script(dir, ["adopt", "scripts", "repo-map.ts"]));
  commit(dir, "map");
  no(st(dir, "plan"), 3, /LEFT {9}repository – no file found[^]*STOP {9}there is nothing to adopt/);
  assert.match(ok(st(dir, "finish")), /FINISHED {5}2026-12-07 – there is nothing to adopt/);
  assert.equal(readState(dir).status, "finished");
});

test("adopt-state.ts is the only code that writes the state", () => {
  const files = (dir) => readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ts|mjs)$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => !path.includes("node_modules"));
  const payload = [".claude/lib", ".claude/hooks", ".claude/skills", ".opencode"].flatMap(files);
  const using = (pattern) => payload.filter((path) => pattern.test(readFileSync(path, "utf8"))).map((path) => path.slice(root.length + 1).replaceAll("\\", "/")).sort();
  const library = ".claude/lib/adopt-marathon.ts";
  const writer = ".claude/skills/adopt/scripts/adopt-state.ts";
  assert.deepEqual(using(/\bwriteAdoptState\(/), [library, writer]);
  // The merge moves the claim to its commit, through the same locked call.
  assert.deepEqual(using(/\bupdateAdoptState(?:<\w+>)?\(/), [library, ".claude/skills/adopt/scripts/adopt-questions.ts", writer]);
  // Who else names the file only reads it.
  // marathon-guard.ts reads it through lease.ts (runFilesOf), for the installation and every project in home mode.
  assert.deepEqual(using(/\bADOPT_STATE_FILE\b/), [library, ".claude/lib/lease.ts", writer, ".claude/skills/marathon/scripts/marathon-state.ts"]);
  assert.doesNotMatch(readFileSync(join(root, ".claude/hooks/marathon-guard.ts"), "utf8"), /writeFileSync|renameSync|rmSync/);
  assert.doesNotMatch(readFileSync(join(root, ".claude/skills/marathon/scripts/marathon-state.ts"), "utf8"), /(?:write\w*|renameSync|rmSync)\([^)]*ADOPT_STATE_FILE/);
});

/** A template repository copied; once more from scratch if a file vanished under the copy (seen on CI). */
function copyRepo(from, to) {
  try {
    cpSync(from, to, { recursive: true });
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, { recursive: true });
  }
}

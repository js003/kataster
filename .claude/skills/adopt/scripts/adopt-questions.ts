/**
 * The only writer of the questions of an adopt marathon: the store `docs/domain/adoption/questions-<run>.json` and the
 * document next to it, which a person answers. The decisions are lib/adopt-questions.ts and lib/adopt-marathon.ts;
 * this script reads the facts for them and commits nothing.
 *
 *   merge <slug> [--revise]
 *       Takes up the drafter's report of the claimed slice (with --revise: of a slice marked for revision): runs the
 *       draft gate again, computes from the diff what the slice drafted, reused and built on, writes the store and the
 *       document and moves the claim to its commit. A red gate or a blocked report writes nothing. Merging again
 *       before the commit changes nothing.
 *   render
 *       Renders the document from the store. What is typed after `Answer:` stays.
 *   check
 *       read-only: the document, the store and the discovery files agree
 *   list [--open] [--slice <slug>] [--json]
 *       read-only: the questions by impact – what a drafter of a later slice stands on
 *   show <Q-NNN>
 *       read-only: one question as the document shows it
 *
 * While the answers are applied (`adopt-state.ts answers-start`):
 *
 *   sync
 *       Reads the document and records the answers. Says what to apply and in which order, what goes to the live round
 *       and what is open.
 *   applied <Q-NNN> [<Q-NNN> …] [--also <id|term:word>,…]
 *       After the files say what the answers say: checks the anchors, records what changed against HEAD and marks the
 *       slices to revise and the answers to recheck. Several at once only when all accept the recommendation. `--also`
 *       adds to what changed, for a shift of meaning no diff shows. One call, one commit.
 *   revise-next
 *       Starts the revision of the next marked slice, in plan order: records the commit it stands on and writes its
 *       revise.json. NONE when no slice is marked, or the marked ones are set aside.
 *   revise-skip <slug> --reason <text>
 *       Sets aside a revision that is blocked or does not pass the gate: the slice keeps its mark, stays drafted and is
 *       not closable, and `revise-next` goes on with the others. The next pass tries it again, and so does a new reason
 *       to revise it. The files the revision left are parked first – the commands are printed.
 *   add --file <question.json>
 *       A question from the live round: the shape of a report question, with its `slice`.
 *   frontier
 *       read-only: what the live round has to ask
 *   closable
 *       read-only: the slices that have no open question and no revise mark, with their repo-map commands
 *   adopted <slug>
 *       Records a slice as adopted – once its questions are closed, the repository map says so and its report exists.
 *
 * Exit codes: 0 done · 1 refused (the message says what to fix) · 2 usage · 3 the run has to stop.
 *
 * `--caller <id>` is appended by the hooks, never typed: a write from a session that is not the run's orchestrator is
 * refused.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "../../../lib/args.ts";
import * as a from "../../../lib/adopt-marathon.ts";
import * as q from "../../../lib/adopt-questions.ts";
import * as d from "../../../lib/discovery.ts";
import { GAP_REGISTER_FILE, writeGapRegister } from "../../../lib/gaps.ts";
import * as m from "../../../lib/marathon.ts";
import { readRepoMap } from "../../../lib/repo.ts";

const SCRIPT = "node .claude/skills/adopt/scripts/adopt-questions.ts";
const STATE_SCRIPT = "node .claude/skills/adopt/scripts/adopt-state.ts";
const USAGE = `Usage:
  ${SCRIPT} merge <slug> [--revise]
  ${SCRIPT} render
  ${SCRIPT} check
  ${SCRIPT} list [--open] [--slice <slug>] [--json]
  ${SCRIPT} show <Q-NNN>
  ${SCRIPT} sync
  ${SCRIPT} applied <Q-NNN> [<Q-NNN> …] [--also <id|term:word>,…]
  ${SCRIPT} revise-next
  ${SCRIPT} revise-skip <slug> --reason <text>
  ${SCRIPT} add --file <question.json>
  ${SCRIPT} frontier
  ${SCRIPT} closable
  ${SCRIPT} adopted <slug>

  --revise         the report is the revision of a slice that is marked for it
  --open           only the questions nobody has closed
  --slice <slug>   only the questions of this slice
  --also <list>    changed beyond what the diff shows: IDs and term:<word>, separated by commas
  --file <file>    a question as JSON: slice, kind, question, evidence, options, recommended, affects, anchor, after
  --reason <text>  why the revision cannot be done

Exit codes: 0 done · 1 refused · 2 usage · 3 the run has to stop.`;

/** The options each command takes, besides `--caller`. */
const COMMANDS: Record<string, string[]> = {
  merge: ["--revise"],
  render: [],
  check: [],
  list: ["--open", "--slice", "--json"],
  show: [],
  sync: [],
  applied: ["--also"],
  "revise-next": [],
  "revise-skip": ["--reason"],
  add: ["--file"],
  frontier: [],
  closable: [],
  adopted: [],
};
const VALUE_OPTIONS = ["--slice", "--also", "--file", "--reason", "--caller"];

const [command, ...rest] = process.argv.slice(2);
if (command === "--help" || command === "-h") {
  console.log(USAGE);
  process.exit(0);
}
const usage = (message: string): never => {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
};
if (!command || !(command in COMMANDS)) usage(command ? `Unknown command: ${command}` : "No command given.");

// Positional words (a slug, a question) are taken out before the strict parser sees the rest.
const words: string[] = [];
const argv: string[] = [];
for (let i = 0; i < rest.length; i += 1) {
  const arg = rest[i];
  if (VALUE_OPTIONS.includes(arg)) argv.push(arg, rest[++i] ?? "");
  else if (arg.startsWith("-")) argv.push(arg);
  else words.push(arg);
}
const args = parseArgs({ usage: USAGE, flags: ["--revise", "--open", "--json"], values: VALUE_OPTIONS }, argv);
for (const option of [...args.flags, ...args.values.keys()]) {
  if (option !== "--caller" && !COMMANDS[command].includes(option)) usage(`${command} takes no ${option}.`);
}

// KATASTER_MARATHON_NOW pins the clock – for tests only.
const iso = (): string => (process.env.KATASTER_MARATHON_NOW ? new Date(process.env.KATASTER_MARATHON_NOW) : new Date()).toISOString();
/** The calling session, as the hooks append it; null when a person runs the script. */
const caller = args.values.get("--caller") || null;

const say = (label: string, text: string): void => console.log(`${label.padEnd(12)} ${text}`);

/** The one positional argument of a command, or none. */
function word(what: string | null, pattern = /./): string {
  const max = what ? 1 : 0;
  if (words.length > max) usage(`Unknown argument: ${words[max]}`);
  if (!what) return "";
  const value = words[0] ?? usage(`${command} needs ${what}.`);
  if (!pattern.test(value)) usage(`'${value}' is not ${what}.`);
  return value;
}
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function loaded(): a.AdoptRunState {
  const state = a.readAdoptState();
  if (!state) throw new m.MarathonError(`No adopt run – \`${STATE_SCRIPT} start-run\` starts one.`);
  return state;
}

const update = <T>(change: (state: a.AdoptRunState) => { state: a.AdoptRunState; out: T }): T =>
  a.updateAdoptState(change, { caller, now: iso() });

function onRunBranch(state: a.AdoptRunState): void {
  const current = m.currentBranch();
  if (current !== state.branch) throw new m.MarathonError(`The checkout is on '${current ?? "?"}', not on the run branch '${state.branch}'.`);
}

function storeOf(state: a.AdoptRunState): q.QuestionStore {
  const store = a.storeOfRun(state);
  if (!store) throw new m.MarathonError(`Run ${state.run} has no question store yet – \`${SCRIPT} merge <slug>\` writes it.`);
  return store;
}

const listed = (lines: string[]): string => `\n  - ${lines.join("\n  - ")}`;

function readText(path: string): string | null {
  const file = join(d.ROOT, path);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

function writeText(path: string, text: string): void {
  const file = join(d.ROOT, path);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, file);
}

/** Two renders of one store differ in their time only; that alone is no reason to write. */
const unstamped = (document: string): string => document.replaceAll("\r\n", "\n").replace(/^generated: .*$/m, "");

/** The document to write for this store, or null when the one there says the same already. Writes nothing. */
function documentFor(run: string, store: q.QuestionStore, model: d.Obj | null): string | null {
  const path = a.questionsPath(run, "md");
  const existing = readText(path);
  let view = store;
  if (existing !== null) {
    const kept = q.keepTyped(store, existing, model);
    if (kept.errors.length) throw new m.MarathonError(`${path} is not overwritten – what is typed there would be lost:${listed(kept.errors)}`);
    view = kept.view;
  }
  const document = q.renderDocument(view, model, iso().replace(/\.\d{3}Z$/, "Z"));
  return existing !== null && unstamped(existing) === unstamped(document) ? null : document;
}

/**
 * The commands that park what a revision left in the tree, or "" when it left nothing. The document stays with the run
 * branch: what is typed there is the user's. A branch of an earlier attempt is not used again.
 */
function parkRevision(state: a.AdoptRunState, slug: string): string {
  const document = a.questionsPath(state.run, "md");
  const all = m.dirtyPaths();
  const stem = `${a.parkedBranch(state.branch, slug)}-revision`;
  let parked = stem;
  for (let n = 2; m.branchExists(parked); n += 1) parked = `${stem}-${n}`;
  return a.parkSteps({
    branch: state.branch, parked, current: state.branch, dirty: all.filter((path) => path !== document), exists: false,
    message: `adopt ${slug}: refused revision`, ...(all.includes(document) ? { keep: document } : {}),
  }).map((step) => m.inProject(step)).join(" && ");
}

// --------------------------------------------------------------------------
// merge
// --------------------------------------------------------------------------
function readJson(path: string, missing: string): unknown {
  const text = readText(path);
  if (text === null) throw new m.MarathonError(missing);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new m.MarathonError(`${path} is not valid JSON: ${(error as Error).message}`);
  }
}

/** The report kept for this pass while it covers the tree as it is; otherwise the drafter's report file. */
function reportOf(run: string, slug: string, claim: a.AdoptClaim | null): unknown {
  if (claim) {
    const kept = a.readDraftReport(slug);
    if (a.draftReportCovers(kept, run, claim, a.treeDigest(claim.startCommit))) return kept!.report;
  }
  const path = a.workPath(run, slug, "report.json");
  return readJson(path, `There is no report of the drafter: ${path}`);
}

interface Merged {
  store: q.QuestionStore;
  ripple: q.Ripple | null;
  warnings: string[];
}

function merge(slug: string, revise: boolean): void {
  const merged = update<Merged | null>((state) => {
    // A run that takes no merge at all says so before the checkout is looked at.
    let next = state;
    if (!revise) next = a.applyMergedStore(state, slug);
    else if (state.status !== "running" || state.phase !== "answers") {
      throw new m.MarathonError(`A slice is revised while the answers are applied – \`${STATE_SCRIPT} answers-start\`.`);
    }
    onRunBranch(state);
    const claim = revise ? null : state.claim!;
    const startCommit = claim ? claim.startCommit : a.revisionStart(state.run, slug);
    if (claim?.phase === "commit" && a.headCommit() !== startCommit && a.storeAt("HEAD", state.run)?.slices[slug]) {
      return { state: next, out: null };
    }

    const { facts, moved } = a.draftFacts({
      run: state.run, branch: state.branch, base: state.base, slug, mode: revise ? "revise" : "draft",
      startCommit, report: reportOf(state.run, slug, claim),
    });
    const giveUp = (): string => {
      if (!claim) {
        const park = parkRevision(state, slug);
        return `\nA revision that cannot be repaired is set aside:\n${park ? `  ${park}\n` : ""}  ${SCRIPT} revise-skip ${slug} --reason "<why>"`;
      }
      const parked = a.parkedBranch(state.branch, slug);
      const park = a.parkSteps({
        branch: state.branch, parked, current: state.branch, dirty: m.dirtyPaths(), exists: m.branchExists(parked), message: `adopt ${slug}: failed draft`,
      }).map((step) => m.inProject(step)).join(" && ");
      return `\nA draft that cannot be repaired is ${park ? "parked and " : ""}recorded as failed:\n${park ? `  ${park}\n` : ""}` +
        `  ${STATE_SCRIPT} slice ${slug} failed --reason "<why>"`;
    };
    const errors = a.draftErrors(facts);
    if (errors.length) throw new m.MarathonError(`${slug} is not merged, nothing was written – the draft does not pass the gate:${listed(errors)}${giveUp()}`);
    const report = facts.report as a.DraftReport;
    if (report.result === "blocked") throw new m.MarathonError(`${slug} is not merged, nothing was written – the drafter is blocked: ${report.reason}${giveUp()}`);
    if (revise && !facts.store.slices[slug].revise) throw new m.MarathonError(`${slug} is not marked for revision.`);

    const planned = state.plan?.slices.find((slice) => slice.slug === slug) ?? null;
    const { store: computed, ripple } = a.mergeDraft(facts, planned, { changed: moved, now: iso() });
    // A question this report withdrew before keeps the time it was withdrawn at.
    const path = a.questionsPath(state.run);
    const written = readText(path);
    const earlier = new Map<string, q.Question["withdrawn"]>();
    try {
      for (const question of (JSON.parse(written ?? "") as q.QuestionStore).questions) earlier.set(question.id, question.withdrawn);
    } catch {
      // no store yet, or one the merge replaces
    }
    const store: q.QuestionStore = {
      ...computed,
      questions: computed.questions.map((question) =>
        question.withdrawn && earlier.get(question.id) ? { ...question, withdrawn: earlier.get(question.id) } : question),
    };
    const invalid = q.storeErrors(store);
    if (invalid.length) throw new m.MarathonError(`${slug} is not merged, nothing was written – the store would be invalid:${listed(invalid)}`);

    // Everything that can refuse has refused before the first write.
    const document = documentFor(state.run, store, facts.after);
    const json = `${JSON.stringify(store, null, 2)}\n`;
    if (written !== json) writeText(path, json);
    if (document !== null) writeText(a.questionsPath(state.run, "md"), document);
    if (facts.changed.includes(GAP_REGISTER_FILE)) writeGapRegister({ onlyIfExists: true });

    const { warnings } = q.consistencyErrors(store, facts.after ?? {}, facts.glossary, facts.adrs);
    return { state: next, out: { store, ripple, warnings } };
  });

  const drafted = `\`${STATE_SCRIPT} slice ${slug} drafted\``;
  if (!merged) {
    say("MERGED", `${slug} – merged and committed already, nothing to do`);
    say("NEXT", drafted);
    return;
  }
  const { store, ripple, warnings } = merged;
  const record = store.slices[slug];
  const own = store.questions.filter((question) => question.slice === slug).map((question) => question.id);
  say("MERGED", `${slug} – ${own.length} question(s)${own.length ? `: ${own.join(", ")}` : ""}`);
  say("DRAFTED", `${record.drafted.ids.length} ID(s), ${record.drafted.terms.length} term(s)${record.builtOn.length ? ` · builds on ${record.builtOn.join(", ")}` : ""}`);
  for (const entry of ripple?.revise ?? []) say("REVISE", `${entry.slug} – ${[...entry.ids, ...entry.terms].join(", ")}`);
  if (ripple?.recheck.length) say("RECHECK", ripple.recheck.join(", "));
  for (const warning of warnings) say("WARNING", warning);
  say("WRITTEN", `${a.questionsPath(store.run)} and .md`);
  say("NEXT", m.inProject(`git add -A && git commit -m "adopt ${slug}: ${revise ? "revision" : "draft"}"`));
  say("THEN", revise ? `\`${SCRIPT} revise-next\`` : drafted);
}

// --------------------------------------------------------------------------
// The answers
// --------------------------------------------------------------------------
function answering(state: a.AdoptRunState): void {
  if (state.status !== "running" || state.phase !== "answers") {
    throw new m.MarathonError(`The answers of run ${state.run} are not being applied – \`${STATE_SCRIPT} answers-start\`.`);
  }
  onRunBranch(state);
}

/** The model of the checkout; a file that cannot be read is no empty model. */
function modelNow(): d.Obj | null {
  const model = d.loadEventsModel();
  if (!model && existsSync(d.EVENTS_FILE)) throw new m.MarathonError(`${d.rel(d.EVENTS_FILE)} cannot be read – repair it first.`);
  return model;
}

/**
 * A revision is merged from the store committed at its start, so nothing else may be recorded while one is under way.
 * A started one that has written nothing is called off; `revise-next` starts it again.
 */
function noRevisionUnderWay(state: a.AdoptRunState): void {
  const revision = a.readRevision(state.run);
  if (!revision || revision.startCommit !== a.headCommit()) return;
  const dirty = m.dirtyPaths().filter((path) => path !== a.questionsPath(state.run, "md"));
  if (dirty.length) {
    throw new m.MarathonError(
      `The revision of ${revision.slug} is under way (${dirty.slice(0, 5).join(", ")}${dirty.length > 5 ? ", …" : ""}) – ` +
        `\`${SCRIPT} revise-next\` says how it goes on; merge and commit it, or set it aside with \`${SCRIPT} revise-skip ${revision.slug} --reason "<why>"\`.`,
    );
  }
  a.dropRevision();
}

/** Writes the store and the document, and refuses before the first write. `changed`: anything was written. */
function save(state: a.AdoptRunState, next: q.QuestionStore, model: d.Obj | null): { store: q.QuestionStore; changed: boolean } {
  const store = a.stampApplied(state.run, state.base, next);
  const invalid = q.storeErrors(store);
  if (invalid.length) throw new m.MarathonError(`Nothing was written – the store would be invalid:${listed(invalid)}`);
  const document = documentFor(state.run, store, model);
  const path = a.questionsPath(state.run);
  const json = `${JSON.stringify(store, null, 2)}\n`;
  const differs = readText(path) !== json;
  if (differs) writeText(path, json);
  if (document !== null) writeText(a.questionsPath(state.run, "md"), document);
  return { store, changed: differs || document !== null };
}

const formOf = (question: q.Question): string => {
  const { form, option } = question.answer!;
  return form === "accept" ? `accept (${option})` : form === "option" ? `option ${option}` : form;
};
const oneLine = (value: string): string => value.replace(/\s+/g, " ").trim();
const quoted = (value: string): string => `"${oneLine(value).replaceAll('"', "'")}"`;

/** `apply Q-002, then Q-001 alone – … show Q-002`, or null when no answer waits to be applied. */
function applyStep(store: q.QuestionStore): string | null {
  const batches = q.applyBatches(store);
  if (!batches.length) return null;
  const named = batches.map((batch) => {
    const ids = batch.map((question) => question.id).join(" ");
    return batch.length > 1 ? `${ids} together` : batch[0].answer!.form === "accept" ? ids : `${ids} alone`;
  });
  return `apply ${named.join(", then ")} – ${SCRIPT} show ${batches[0][0].id}`;
}

function sync(): void {
  const { store, changed, warnings } = update((state) => {
    answering(state);
    noRevisionUnderWay(state);
    const stored = storeOf(state);
    const model = modelNow();
    const path = a.questionsPath(state.run, "md");
    const document = readText(path);
    if (document === null) throw new m.MarathonError(`${path} is missing – \`${SCRIPT} render\` writes it.`);
    const parsed = q.parseAnswers(document);
    const recorded = q.applyAnswers(stored, parsed.answers, iso(), model);
    const errors = [...parsed.errors, ...recorded.errors];
    if (errors.length) throw new m.MarathonError(`Nothing was recorded – fix ${path} first:${listed(errors)}`);
    return { state, out: { ...save(state, recorded.store, model), warnings: recorded.warnings } };
  });

  const model = d.loadEventsModel();
  const ordered = q.orderQuestions(store);
  const answered = ordered.filter((question) => q.isPending(question) && !question.recheck?.length);
  if (answered.length) say("ANSWERED", answered.map((question) => `${question.id} ${formOf(question)}`).join(" · "));
  for (const question of ordered.filter((entry) => !entry.recheck?.length && q.questionState(entry, model) === "talk")) {
    const note = q.talkNote(question.answer!.text);
    say("TALK", `${question.id}${note ? ` – ${quoted(note)}` : ""}`);
  }
  const recheck = ordered.filter((question) => question.recheck?.length && !question.withdrawn);
  if (recheck.length) say("RECHECK", recheck.map((question) => question.id).join(" · "));
  const closed = new Set(store.questions.filter((question) => ["applied", "withdrawn"].includes(q.questionState(question, model))).map((question) => question.id));
  const open = ordered.filter((question) => !question.recheck?.length && q.questionState(question, model) === "open");
  if (open.length) {
    say("OPEN", open.map((question) => {
      const after = question.after.filter((id) => !closed.has(id));
      return `${question.id}${after.length ? ` (after ${after.join(", ")})` : ""}`;
    }).join(" · "));
  }
  for (const warning of warnings) say("WARNING", warning);

  const apply = applyStep(store);
  if (apply) say("NEXT", apply);
  else if (changed) {
    say("NEXT", m.inProject(`git add -A && git commit -m "adopt answers: sync"`));
    say("THEN", `\`${SCRIPT} revise-next\``);
  } else say("NEXT", `\`${SCRIPT} revise-next\``);
}

/** `--also AGG-x,term:<word>` as elements. */
function alsoOf(value: string | undefined): q.Elements {
  const out: q.Elements = { ids: [], terms: [] };
  for (const entry of (value ?? "").split(",").map((part) => part.trim()).filter(Boolean)) {
    const term = /^term:\s*(.+)$/.exec(entry)?.[1];
    if (term) out.terms.push(term);
    else if (/^HS-/.test(entry)) usage(`--also: a hotspot never counts as changed (${entry}).`);
    else if (/^[A-Z]+-[A-Za-z0-9]+$/.test(entry)) out.ids.push(entry);
    else usage(`--also: '${entry}' is neither an ID nor term:<word>.`);
  }
  if (value !== undefined && !out.ids.length && !out.terms.length) usage("--also names nothing.");
  return out;
}

const find = (store: q.QuestionStore, id: string): q.Question => {
  const question = store.questions.find((entry) => entry.id === id);
  if (!question) throw new m.MarathonError(`The store has no question ${id}.`);
  return question;
};

interface Applied {
  store: q.QuestionStore;
  changed: q.Elements;
  ripple: q.Ripple;
}

function applied(ids: string[], also: q.Elements): void {
  // A usage error ends the process, so it is found before the lock is taken.
  const before = loaded();
  answering(before);
  const known = storeOf(before);
  const asked = ids.map((id) => find(known, id));
  if (ids.length > 1) {
    const other = asked.filter((question) => question.answer?.form !== "accept").map((question) => question.id);
    if (other.length) usage(`Several at once only when all accept the recommendation – apply ${other.join(", ")} alone.`);
    if (also.ids.length || also.terms.length) usage("--also belongs to one answer.");
  }
  const commit = m.inProject(`git add -A && git commit -m "adopt answers: ${ids.join(", ")}"`);

  const result = update<Applied | null>((state) => {
    answering(state);
    noRevisionUnderWay(state);
    const store = storeOf(state);
    const after = modelNow();
    const questions = ids.map((id) => find(store, id));
    const done = questions.filter((question) =>
      question.applied && !question.recheck?.length && !q.isPending(question) && q.questionState(question, after) === "applied");
    if (done.length === questions.length) return { state, out: null };
    if (done.length) throw new m.MarathonError(`${done.map((question) => question.id).join(", ")} applied already – leave it out.`);

    const committed = new Map((a.storeAt("HEAD", state.run)?.questions ?? []).map((question) => [question.id, question.applied?.at]));
    const loose = store.questions.filter((question) => question.applied && committed.get(question.id) !== question.applied.at).map((question) => question.id);
    if (loose.length) {
      throw new m.MarathonError(
        `${loose.join(", ")} applied and not committed – commit first, so that what changes next is the next answer's own:\n` +
          `  ${m.inProject(`git add -A && git commit -m "adopt answers: ${loose.join(", ")}"`)}`,
      );
    }

    const was = a.modelAt("HEAD");
    const validation = new d.Report();
    if (after || was) d.validateEvents(validation);
    const glossary = a.glossaryOf();
    const adrs = a.adrsOf();
    const errors = [...new Set([
      ...validation.errors.map((error) => `events.yaml is not valid: ${error}`),
      ...questions.flatMap((question) => a.appliedErrors({ question, before: was, after, glossary, adrs })),
    ])];
    if (errors.length) throw new m.MarathonError(`${ids.join(", ")} not recorded as applied:${listed(errors)}`);

    const start = q.snapshot(was, a.glossaryOf("HEAD"));
    const end = q.snapshot(after, glossary);
    const diff = q.changedElements(start, end);
    if (ids.length > 1 && (diff.ids.length || diff.terms.length)) {
      throw new m.MarathonError(
        `Accepting changes nothing, but ${[...diff.ids, ...diff.terms].join(", ")} changed – record the answers one by one, ` +
          "the one that changed it first.",
      );
    }
    const unknown = [
      ...also.ids.filter((id) => !start.elements.has(id) && !end.elements.has(id)),
      ...also.terms.filter((term) => !start.terms.has(term) && !end.terms.has(term)),
    ];
    if (unknown.length) throw new m.MarathonError(`--also names what neither events.yaml nor the glossary holds: ${unknown.join(", ")}`);
    const changed = { ids: [...new Set([...diff.ids, ...also.ids])], terms: [...new Set([...diff.terms, ...also.terms])] };

    let next = store;
    const revise = new Map<string, q.Elements & { slug: string }>();
    const recheck = new Set<string>();
    for (const id of ids) {
      const ripple = q.rippleOf(next, id, changed);
      for (const entry of ripple.revise) revise.set(entry.slug, entry);
      for (const other of ripple.recheck) recheck.add(other);
      next = q.markRipple(next, id, changed, iso());
    }
    return { state, out: { store: save(state, next, after).store, changed, ripple: { revise: [...revise.values()], recheck: [...recheck] } } };
  });

  if (!result) {
    say("APPLIED", `${ids.join(", ")} – recorded already, nothing to do`);
    if (m.dirtyPaths().length) say("NEXT", commit);
    else say("NEXT", applyStep(storeOf(loaded())) ?? `\`${SCRIPT} revise-next\``);
    return;
  }
  const { store, changed, ripple } = result;
  const all = [...changed.ids, ...changed.terms];
  say("APPLIED", `${ids.join(", ")} – ${all.length ? `changed: ${all.join(", ")}` : "changed nothing"}`);
  for (const entry of ripple.revise) {
    const stands = [...entry.ids, ...entry.terms];
    say("REVISE", `${entry.slug} – ${stands.length ? `stands on ${stands.join(", ")}` : `built on ${ids.join(", ")}`}`);
  }
  if (ripple.recheck.length) say("RECHECK", `${ripple.recheck.join(", ")} – their answers stood on what moved`);
  say("WRITTEN", `${a.questionsPath(store.run)} and .md`);
  say("NEXT", commit);
  say("THEN", applyStep(store) ?? `\`${SCRIPT} revise-next\``);
}

function reviseNext(): void {
  let aside: { slug: string; reason: string }[] = [];
  const out = update<{ slug: string; because: string[]; startCommit: string; file: string; underWay: boolean } | null>((state) => {
    answering(state);
    const store = storeOf(state);
    const pass = state.answerPasses ?? 0;
    const marked = q.reviseOrder(store, state.plan ?? { slices: [] });
    aside = marked.filter((slug) => q.isSetAside(store.slices[slug], pass)).map((slug) => ({ slug, reason: store.slices[slug].revise!.skipped!.reason }));
    const slug = marked.find((entry) => !q.isSetAside(store.slices[entry], pass));
    if (!slug) return { state, out: null };
    const { skipped: _earlier, ...mark } = store.slices[slug].revise!;
    const head = a.headCommit()!;
    const file = a.workPath(state.run, slug, "revise.json");
    const dirty = m.dirtyPaths();
    const open = a.readRevision(state.run);
    const underWay = open?.slug === slug && open.startCommit === head && dirty.length > 0 && !dirty.includes(a.questionsPath(state.run));
    if (!underWay) {
      if (dirty.length) {
        throw new m.MarathonError(
          `The working tree has uncommitted changes (${dirty.slice(0, 5).join(", ")}${dirty.length > 5 ? ", …" : ""}) – commit them first: ` +
            "a revision stands on a commit, and what is not in it would be lost in the merge.",
        );
      }
      // The report of the draft, or of an earlier revision, is not this revision's.
      rmSync(join(d.ROOT, a.workPath(state.run, slug, "report.json")), { force: true });
      rmSync(a.draftReportFile(slug), { force: true });
      a.writeRevision({ run: state.run, slug, startCommit: head });
      const answers = mark.because.flatMap((id) => store.questions.filter((question) => question.id === id)).map((question) => ({
        id: question.id,
        slice: question.slice,
        question: question.question,
        answer: question.answer?.text ?? null,
        option: q.chosenOption(question) ?? null,
        anchor: question.anchor,
        changed: question.applied?.changed ?? null,
      }));
      m.writeJson(join(d.ROOT, file), { slug, startCommit: head, ...mark, answers });
    }
    return { state, out: { slug, because: mark.because, startCommit: head, file, underWay } };
  });

  for (const entry of aside) say("SKIPPED", `${entry.slug} – set aside: ${entry.reason}; it stays drafted`);
  if (!out) {
    say("NONE", `no ${aside.length ? "other " : ""}slice is marked for revision`);
    say("NEXT", `\`${SCRIPT} frontier\``);
    return;
  }
  const { slug, because, startCommit, file, underWay } = out;
  say("REVISE", `${slug} – because of ${because.join(", ")}, from ${startCommit.slice(0, 7)}${underWay ? " · under way: a fresh drafter goes on from the tree" : ""}`);
  say("ANSWERS", file);
  say("NEXT", `start the slice-drafter for ${slug} in revise mode`);
  say("THEN", `\`${SCRIPT} merge ${slug} --revise\``);
}

function reviseSkip(slug: string, reason: string): void {
  const out = update<{ already: boolean }>((state) => {
    answering(state);
    const store = storeOf(state);
    const slice = store.slices[slug];
    if (!slice) throw new m.MarathonError(`The store has no slice '${slug}' (it has: ${Object.keys(store.slices).join(", ")}).`);
    if (!slice.revise) throw new m.MarathonError(`${slug} is not marked for revision – there is nothing to set aside.`);
    const pass = state.answerPasses ?? 0;
    if (q.isSetAside(slice, pass)) return { state, out: { already: true } };

    // The revision started for this mark: one that was merged since has counted `revisions` up.
    const recorded = a.readRevision(state.run);
    const open = recorded?.slug === slug && a.storeAt(recorded.startCommit, state.run)?.slices[slug]?.revisions === slice.revisions ? recorded : null;
    if (open && open.startCommit !== a.headCommit()) {
      throw new m.MarathonError(
        `HEAD moved since the revision of ${slug} started, and what was committed since has passed no gate: show the user ` +
          `\`git log --stat ${open.startCommit.slice(0, 7)}..HEAD\`. \`${SCRIPT} revise-next\` then starts the revision again.`,
      );
    }
    const dirty = m.dirtyPaths().filter((path) => path !== a.questionsPath(state.run, "md"));
    if (dirty.length) {
      const named = `${dirty.slice(0, 5).join(", ")}${dirty.length > 5 ? ", …" : ""}`;
      if (dirty.includes(a.questionsPath(state.run))) {
        throw new m.MarathonError(`Answers are recorded and not committed (${named}) – commit them first: ${m.inProject(`git add -A && git commit -m "adopt answers: sync"`)}`);
      }
      if (!open) {
        throw new m.MarathonError(`The tree holds changes no revision of ${slug} made (${named}) – \`${SCRIPT} revise-next\` says how it goes on.`);
      }
      throw new m.MarathonError(`${slug} is not set aside yet: its revision left files (${named}) – park them, then repeat:\n  ${parkRevision(state, slug)}`);
    }
    save(state, q.skipRevision(store, slug, reason, pass), modelNow());
    a.dropRevision();
    return { state, out: { already: false } };
  });
  say("SKIPPED", out.already ? `${slug} – set aside already` : `${slug} – ${oneLine(reason)}; it stays drafted, the next pass of the answers tries it again`);
  if (!out.already || m.dirtyPaths().length) {
    say("NEXT", m.inProject(`git add -A && git commit -m "adopt ${slug}: revision set aside"`));
    say("THEN", `\`${SCRIPT} revise-next\``);
  } else say("NEXT", `\`${SCRIPT} revise-next\``);
}

function add(source: string): void {
  const file = isAbsolute(source) ? source : join(d.ROOT, source);
  if (!existsSync(file)) throw new m.MarathonError(`There is no such file: ${source}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new m.MarathonError(`${source} is not valid JSON: ${(error as Error).message}`);
  }
  const out = update((state) => {
    answering(state);
    noRevisionUnderWay(state);
    const model = modelNow();
    let result: ReturnType<typeof q.addQuestion>;
    try {
      result = q.addQuestion(storeOf(state), raw, model);
    } catch (error) {
      throw new m.MarathonError(`The question is not added:${listed((error as Error).message.split("\n"))}`);
    }
    if (!result.existed) {
      const errors = q.consistencyErrors(result.store, model ?? {}, a.glossaryOf(), a.adrsOf()).errors
        .filter((error) => error.startsWith(`${result.id}:`))
        .map((error) => error.slice(result.id.length + 2));
      if (errors.length) throw new m.MarathonError(`The question is not added:${listed(errors)}`);
      save(state, result.store, model);
    }
    return { state, out: result };
  });
  say("ADDED", `${out.id} – slice ${out.store.questions.find((question) => question.id === out.id)!.slice}${out.existed ? ", asked already" : ""}`);
  say("NEXT", `\`${SCRIPT} show ${out.id}\`, ask it, write the answer after its **Answer:**, then \`${SCRIPT} sync\``);
}

const WHY: Record<q.LiveReason, string> = { talk: "TALK", new: "NEW", recheck: "RECHECK", free: "FREE" };

function frontier(): void {
  const state = loaded();
  onRunBranch(state);
  const store = storeOf(state);
  const entries = q.frontierOf(store, modelNow());
  if (!entries.length) {
    say("NONE", "nothing is left for the live round");
    say("NEXT", `\`${SCRIPT} closable\``);
    return;
  }
  for (const { question, why } of entries) {
    const text = why === "talk" ? q.talkNote(question.answer!.text)
      : why === "free" ? question.answer!.text
      : why === "recheck" ? question.answer?.text ?? "" : "";
    const moved = (question.recheck ?? []).filter((id) => id !== question.id);
    say(WHY[why], [
      `${question.id} · slice ${question.slice} – ${oneLine(question.question)}`,
      text ? `${why === "recheck" ? "answered " : ""}${quoted(text)}` : "",
      moved.length ? `its basis moved: ${moved.join(", ")}` : "",
    ].filter(Boolean).join(" · "));
  }
  say("NEXT", `ask them in one numbered round (the grilling skill), \`${SCRIPT} show <Q>\` for each; write every answer after its **Answer:**, then \`${SCRIPT} sync\``);
  if (entries.some((entry) => entry.why === "recheck")) {
    say("THEN", `an answer to recheck that stands is closed with \`${SCRIPT} applied <Q>\`, once the files say it`);
  }
}

function mapNow(): NonNullable<ReturnType<typeof readRepoMap>> {
  const map = readRepoMap(d.ROOT);
  if (!map) throw new m.MarathonError("No docs/architecture/repo-map.json – run `node .claude/skills/adopt/scripts/repo-map.ts` first.");
  return map;
}

const draftedSlices = (store: q.QuestionStore): q.SliceRecord[] => Object.values(store.slices).filter((slice) => slice.status === "drafted");

const isClosable = (store: q.QuestionStore, slice: q.SliceRecord, model: d.Obj | null): boolean =>
  !slice.revise && !q.openOfSlice(store, slice.slug, model).length;

/** What comes after: the next slice to finish, or the end of the pass. */
function sayFinishing(store: q.QuestionStore, model: d.Obj | null, label: "NEXT" | "THEN"): void {
  const next = draftedSlices(store).find((slice) => isClosable(store, slice, model));
  if (next) {
    say(label, `${next.slug} – Phases 5 to 7 of SKILL.md (report: ${a.ADOPTION_DIR}<YYYY-MM-DD>-${next.slug}.md), the repo-map command(s), \`${SCRIPT} adopted ${next.slug}\``);
  } else say(label, `\`${SCRIPT} render\`, commit what it writes, then \`${STATE_SCRIPT} finish\``);
}

/** What a revise mark says about a slice: still to do, or set aside in this pass. */
const toRevise = (state: a.AdoptRunState, slice: q.SliceRecord): string =>
  q.isSetAside(slice, state.answerPasses ?? 0) ? `to revise, set aside: ${slice.revise!.skipped!.reason}` : "to revise";

function closable(): void {
  const state = loaded();
  onRunBranch(state);
  const store = storeOf(state);
  const model = modelNow();
  const map = mapNow();
  const drafted = draftedSlices(store);
  for (const slice of drafted) {
    const open = q.openOfSlice(store, slice.slug, model).map((question) => question.id);
    if (isClosable(store, slice, model)) {
      say("CLOSABLE", `${slice.slug} – ${a.adoptionMarks(slice, map).map((mark) => mark.command).join(" && ")}`);
    } else {
      say("DRAFTED", `${slice.slug} – ${[open.length ? `open: ${open.join(", ")}` : "", slice.revise ? toRevise(state, slice) : ""].filter(Boolean).join(" · ")}`);
    }
  }
  if (!drafted.some((slice) => isClosable(store, slice, model))) say("NONE", "no slice can be finished now");
  sayFinishing(store, model, "NEXT");
}

function adopted(slug: string): void {
  const out = update<{ store: q.QuestionStore; already: boolean; report: string | null }>((state) => {
    answering(state);
    noRevisionUnderWay(state);
    const store = storeOf(state);
    const slice = store.slices[slug];
    if (!slice) throw new m.MarathonError(`The store has no slice '${slug}' (it has: ${Object.keys(store.slices).join(", ")}).`);
    if (slice.status === "adopted") return { state, out: { store, already: true, report: null } };
    const model = modelNow();
    const errors: string[] = [];
    const open = q.openOfSlice(store, slug, model).map((question) => question.id);
    if (open.length) errors.push(`open questions: ${open.join(", ")}`);
    if (slice.revise) {
      errors.push(q.isSetAside(slice, state.answerPasses ?? 0)
        ? `its revision was set aside – the next pass of the answers tries it again`
        : `it is marked for revision – \`${SCRIPT} revise-next\``);
    }
    const unmarked = a.adoptionMarks(slice, mapNow()).filter((mark) => !mark.marked);
    if (unmarked.length) errors.push(`the repository map does not say it is adopted – run: ${unmarked.map((mark) => mark.command).join(" && ")}`);
    const report = a.sliceReport(state.base, slug);
    if (!report) errors.push(`there is no slice report of this run – write ${a.ADOPTION_DIR}<YYYY-MM-DD>-${slug}.md (Phase 7)`);
    if (errors.length) throw new m.MarathonError(`${slug} is not adopted:${listed(errors)}`);
    const next: q.QuestionStore = { ...store, slices: { ...store.slices, [slug]: { ...slice, status: "adopted" } } };
    return { state, out: { store: save(state, next, model).store, already: false, report } };
  });
  say("ADOPTED", out.already ? `${slug} – recorded already` : `${slug} – ${out.report}`);
  say("NEXT", m.inProject(`git add -A && git commit -m "adopt ${slug}: adopted"`));
  sayFinishing(out.store, d.loadEventsModel(), "THEN");
}

// --------------------------------------------------------------------------
// check, list, show – read-only
// --------------------------------------------------------------------------
function check(): void {
  const state = loaded();
  onRunBranch(state);
  const store = storeOf(state);
  const model = d.loadEventsModel();
  const errors: string[] = [];
  if (!model && existsSync(d.EVENTS_FILE)) errors.push(`${d.rel(d.EVENTS_FILE)} cannot be read`);
  const consistency = q.consistencyErrors(store, model ?? {}, a.glossaryOf(), a.adrsOf());
  errors.push(...consistency.errors);
  const warnings = [...consistency.warnings];

  const path = a.questionsPath(state.run, "md");
  const document = readText(path);
  if (document === null) errors.push(`${path} is missing – \`${SCRIPT} render\` writes it`);
  else {
    const parsed = q.parseAnswers(document);
    const answers = q.applyAnswers(store, parsed.answers, iso(), model);
    errors.push(...parsed.errors, ...answers.errors);
    warnings.push(...answers.warnings);
  }

  for (const error of errors) say("ERROR", error);
  for (const warning of warnings) say("WARNING", warning);
  if (errors.length) {
    process.exitCode = 1;
    return;
  }
  say("OK", `${store.questions.length} question(s) of ${Object.keys(store.slices).length} slice(s)`);
}

function list(): void {
  const state = loaded();
  const store = a.storeOfRun(state);
  const model = d.loadEventsModel();
  const slug = args.values.get("--slice");
  if (slug && !store?.slices[slug]) {
    const known = Object.keys(store?.slices ?? {});
    throw new m.MarathonError(`The store has no slice '${slug}'${known.length ? ` (it has: ${known.join(", ")})` : " – nothing is drafted yet"}.`);
  }
  const wanted = (store?.questions ?? [])
    .filter((question) => !slug || question.slice === slug)
    .filter((question) => !args.flags.has("--open") || !["applied", "withdrawn"].includes(q.questionState(question, model)));
  const entries = (store ? q.orderQuestions(store, wanted.map((question) => question.id)) : []).map((question) => ({
    id: question.id,
    slice: question.slice,
    kind: question.kind,
    state: q.questionState(question, model),
    impact: q.impactOf(store!, question.id).impact,
    question: question.question,
    // What the draft assumes until the user says otherwise.
    assumes: question.options.find((option) => option.key === question.recommended)!,
    answer: question.answer?.text ?? null,
    affects: question.affects,
    anchor: question.anchor,
    after: question.after,
  }));
  if (args.flags.has("--json")) {
    console.log(JSON.stringify(entries, null, 2));
    return;
  }
  for (const entry of entries) {
    const { ids, terms } = entry.affects;
    const affects = [ids.join(", "), terms.length ? `terms: ${terms.join(", ")}` : ""].filter(Boolean).join(" · ");
    console.log(`${entry.id} · ${entry.state} · ${entry.kind} · slice ${entry.slice} · impact ${entry.impact}`);
    console.log(`  ${entry.question}`);
    console.log(entry.answer ? `  answer: ${entry.answer}` : `  the draft assumes ${entry.assumes.key} – ${entry.assumes.answer}`);
    const anchor = Object.entries(entry.anchor).map(([kind, name]) => `${kind} ${name}`);
    const links = [affects ? `affects ${affects}` : "", ...anchor].filter(Boolean);
    if (links.length) console.log(`  ${links.join(" · ")}`);
  }
  console.log(entries.length ? `${entries.length} question(s)` : "No question.");
}

function show(id: string): void {
  const store = storeOf(loaded());
  const model = d.loadEventsModel();
  const question = store.questions.find((entry) => entry.id === id);
  if (!question) throw new m.MarathonError(`The store has no question ${id}.`);
  say("STATE", q.questionState(question, model));
  if (question.withdrawn) say("WITHDRAWN", question.withdrawn.reason);
  console.log(q.renderQuestion(store, id, model));
}

try {
  if (command === "merge") merge(word("the slug of a slice", SLUG), args.flags.has("--revise"));
  else if (command === "render") {
    word(null);
    const run = loaded();
    // A run that drafted nothing has no store, and its end needs no condition.
    if (!a.storeOfRun(run) && !Object.values(run.slices).some((result) => result.outcome === "drafted")) {
      say("NONE", `no slice of run ${run.run} is drafted – there is no document to render`);
      process.exit(0);
    }
    const written = update((state) => {
      onRunBranch(state);
      const stored = storeOf(state);
      // Not under a revision: its merge writes the store, and revise-next goes on only while that is untouched.
      const store = a.readRevision(state.run)?.startCommit === a.headCommit() ? stored : a.stampApplied(state.run, state.base, stored);
      const document = documentFor(state.run, store, d.loadEventsModel());
      if (store !== stored) writeText(a.questionsPath(state.run), `${JSON.stringify(store, null, 2)}\n`);
      if (document !== null) writeText(a.questionsPath(state.run, "md"), document);
      return { state, out: { path: a.questionsPath(state.run, "md"), changed: document !== null } };
    });
    say(written.changed ? "WRITTEN" : "UNCHANGED", written.path);
  } else if (command === "check") {
    word(null);
    check();
  } else if (command === "list") {
    word(null);
    list();
  } else if (command === "sync") {
    word(null);
    loaded();
    sync();
  } else if (command === "applied") {
    if (!words.length) usage("applied needs the ID of a question (Q-NNN).");
    const wrong = words.find((id) => !/^Q-\d{3,}$/.test(id));
    if (wrong) usage(`'${wrong}' is not the ID of a question (Q-NNN).`);
    applied([...new Set(words)], alsoOf(args.values.get("--also")));
  } else if (command === "revise-next") {
    word(null);
    loaded();
    reviseNext();
  } else if (command === "revise-skip") {
    const slug = word("the slug of a slice", SLUG);
    loaded();
    reviseSkip(slug, args.values.get("--reason") || usage("revise-skip needs --reason: why the revision cannot be done."));
  } else if (command === "add") {
    word(null);
    loaded();
    add(args.values.get("--file") || usage("add needs --file: the question as JSON."));
  } else if (command === "frontier") {
    word(null);
    frontier();
  } else if (command === "closable") {
    word(null);
    closable();
  } else if (command === "adopted") {
    const slug = word("the slug of a slice", SLUG);
    loaded();
    adopted(slug);
  } else show(word("the ID of a question (Q-NNN)", /^Q-\d{3,}$/));
  // No process.exit here: a long list on a pipe has to be written out.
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

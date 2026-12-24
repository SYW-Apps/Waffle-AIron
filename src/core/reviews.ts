import * as path from 'path';
import {
  approvalRecord, captureApprovedSpecs, diffAgainstApproval, diffAgainstSpecs, fieldChanges, type ApprovalDiff,
} from './approval.js';
import {
  findChainingParent, loadComponentSpecs, loadImplementationSpecs, loadInterfaceSpecs, loadSubsystemSpecs, loadTypeSpecs,
  type SpecChange,
} from './specs.js';
import { localApprover } from './approver.js';
import { ReviewStore } from './review-store.js';
import {
  ApprovalSettingsStore,
  type ApprovalApprover, type ApprovalSettings, type ApprovalSettingsLevel, type ApprovalSettingsOverride,
} from './approval-settings.js';
import { approvalStamp, describeApprover, lockRatified, type ApproverIdentity } from '../models/lock.js';
import type { LockRecord } from './lockfile.js';
import { getProjectRoot } from '../utils/fs.js';

// ---------------------------------------------------------------------------
// Reviews (sdd_core): the approval settings and the reviews of the bound
// project's design.
//
// Who approves before an agent may lock (a human, or an agent), whether an
// agent review comes first, a human's approval, an agent reviewer's verdict,
// whether the lock may run for the design as it stands, and what changed since
// a human last approved. Nothing here locks: the agent's lock validates and
// carries out an approval, and refuses when the design moved after it.
// ---------------------------------------------------------------------------

export type {
  ApprovalApprover, ApprovalSettings, ApprovalSettingsFile, ApprovalSettingsLevel, ApprovalSettingsOverride,
} from './approval-settings.js';

/** What a review concluded about the design it reviewed. */
export type ReviewVerdict = 'approved' | 'changes';

/** Whether a finding is new or a recurrence of a claim an earlier round fixed. */
export type FindingOrigin = 'new' | 'recurrence';

/**
 * How much an agent reviewer's finding weighs, lowest first: the order is the
 * design, because the review gate in force blocks approval on every open
 * finding at or above one of these values. Security is a separate tag.
 */
export type FindingSeverity = 'note' | 'warning' | 'error' | 'critical';

/** The severities in their order, lowest first. */
const SEVERITIES: readonly FindingSeverity[] = ['note', 'warning', 'error', 'critical'];

/** A severity's rank in that order; a finding stored before severities existed has none and reads as error. */
function severityRank(severity: FindingSeverity | undefined): number {
  return SEVERITIES.indexOf(severity ?? 'error');
}

/** A human's ruling that ignores one finding of an agent review: who, when, and why when they said. */
export interface FindingRuling {
  /** The label of the approver identity that ruled (ApproverIdentity.label); unknown for a ruling stored as plain text. */
  by: string;
  /** When the human ruled (ISO 8601). */
  at: string;
  /** Why, in the human's words. */
  reason?: string;
  /** `carried` when the core carried this ruling from the previous agent review onto an identical finding. */
  via?: string;
}

/** One finding a human asks to ignore (or, with undo, to restore), by its 0-based stored position. */
export interface FindingRulingRequest {
  /** The finding's 0-based position in the report's findings list as stored (the display order). */
  index: number;
  /** Why the human ignores it; ignored on an undo. */
  reason?: string;
}

/** One claim an agent reviewer found wrong (the known-false list), with its weight; a finding the human ignored carries the ruling. */
export interface ReviewFinding {
  /** A spec reference or, for code, a file and line. */
  ref: string;
  /** The id of the one spec the finding is about, when it is about a single spec. */
  spec?: string;
  /** What is wrong and why it matters, in one sentence. */
  text: string;
  /** How much it weighs; a finding stored before severities existed has none and reads as error. */
  severity?: FindingSeverity;
  /** True when the finding concerns security, whatever its severity. */
  security?: boolean;
  origin: FindingOrigin;
  /** The human's ruling that ignores the finding; absent while it is open. */
  ruling?: FindingRuling;
  /**
   * Its id in the review series (`R<round>.<n>`): assigned by the core to a finding sent without one; a
   * reviewer sends the id of a ledger finding it continues. A finding stored before series existed has none.
   */
  id?: string;
}

/** review_finding.blocks: open (no ruling) and at or above the gate, a finding without a severity read as error. */
export function findingBlocks(finding: ReviewFinding, gate: FindingSeverity): boolean {
  return !finding.ruling && severityRank(finding.severity) >= severityRank(gate);
}

/** A claim checked and found true, with what it was checked against. */
export interface CheckedClaim {
  ref: string;
  claim: string;
  evidence: string;
}

/** A claim of the changed specs nobody verified. */
export interface UncheckedClaim {
  ref: string;
  claim: string;
  reason?: string;
}

/** What an agent review found and covered: known false, known true, known unchecked, and the code examined. */
export interface ReviewReport {
  findings: ReviewFinding[];
  checked: CheckedClaim[];
  unchecked: UncheckedClaim[];
  /** After implementation: the component ids whose code was read. */
  codeExamined?: string[];
  /** After implementation: the component ids the change touches whose code was not read. */
  codeNotExamined?: string[];
}

/** review_report.blocking: the 0-based positions of the findings that block approval under a gate, in list order. */
export function blockingFindings(report: ReviewReport, gate: FindingSeverity): number[] {
  const out: number[] = [];
  report.findings.forEach((finding, i) => {
    if (findingBlocks(finding, gate)) out.push(i);
  });
  return out;
}

/** One review of the bound project's design, bound to the approval identity it reviewed. */
export interface DesignReview {
  /** The approval identity digest reviewed, exactly as a lock would certify it. */
  stateId: string;
  /** The design digest of every own spec file when reviewed, keyed as the lock record keys them. */
  specs: Record<string, string>;
  /** human for a human's approval, agent for an agent reviewer's verdict. */
  by: ApprovalApprover;
  /** Who reviewed: this machine's approver for a human; the agent's own label (source agent) for an agent. */
  reviewer: ApproverIdentity;
  /** For an agent review: the id of the MCP server session that recorded it. */
  session?: string;
  /** approved for a human's approval; for an agent review, derived on every read against the review gate (judgeReview). */
  verdict: ReviewVerdict;
  /** An agent reviewer's report: findings with their severities and rulings, claims checked and unchecked, code examined. */
  report?: ReviewReport;
  /** ISO-8601 time of the review. */
  at: string;
  /** For an agent review: its round in the review series; absent on a human's approval and before series existed. */
  round?: number;
  /** For an agent review: what its round was asked to read. */
  kind?: ReviewRoundKind;
}

/** The built-in review round cap. */
export const DEFAULT_REVIEW_ROUNDS = 5;

/** What one round of a review series reads: the whole change, what moved since the round before, or the whole change once more. */
export type ReviewRoundKind = 'full' | 'delta' | 'sweep';

/** Where one finding of a review series stands after its latest round. */
export type LedgerStatus = 'open' | 'ignored' | 'settled';

/** One finding of a review series as the ledger carries it across rounds. */
export interface LedgerEntry {
  /** `R<round>.<n>`: the round that first reported it and its 1-based position there. */
  id: string;
  firstRound: number;
  lastRound: number;
  ref: string;
  spec?: string;
  text: string;
  severity: FindingSeverity;
  security?: boolean;
  status: LedgerStatus;
}

/** One agent review round of a review series. */
export interface ReviewRound {
  round: number;
  kind: ReviewRoundKind;
  stateId: string;
  /** The reviewer's label. */
  reviewer: string;
  /** Its time, equal to the recorded agent review's. */
  at: string;
  /** How many of its findings blocked under the review gate in force when it was recorded. */
  blocking: number;
  /** Its findings as recorded, each with its series id. */
  findings: ReviewFinding[];
}

/** The agent review rounds of the bound project's design since its last lock. */
export interface ReviewSeries {
  /** The identity the lock record certified when the series began; absent when there was none. */
  baseline?: string;
  rounds: ReviewRound[];
}

/** The review series as a reader needs it (carried on the lock readiness). */
export interface SeriesState {
  rounds: number;
  cap: number;
  /** The round owed; absent when none is (the agent review of this design counts, or the series stopped). */
  next?: ReviewRoundKind;
  /** The spec files changed since the latest round, by approval key, prefixed `+ `, `~ ` or `- `. */
  changedSinceRound: string[];
  /** Why the series stopped converging; absent while it converges. */
  stopped?: string;
  ledger: LedgerEntry[];
}

/**
 * review_series.ledger: every finding of the series by its id, first reported first. One the
 * latest round reports is ignored when the latest agent review (recorded at that round's time)
 * holds a ruling on it, else open; one no later round reports is settled.
 */
export function seriesLedger(series: ReviewSeries, latest: DesignReview | null | undefined): LedgerEntry[] {
  const entries = new Map<string, LedgerEntry>();
  for (const round of series.rounds) {
    for (const finding of round.findings) {
      if (!finding.id) continue;
      const held = entries.get(finding.id);
      entries.set(finding.id, {
        id: finding.id,
        firstRound: held?.firstRound ?? round.round,
        lastRound: round.round,
        ref: finding.ref,
        ...(finding.spec !== undefined ? { spec: finding.spec } : {}),
        text: finding.text,
        severity: finding.severity ?? 'error',
        ...(finding.security ? { security: true } : {}),
        status: 'open',
      });
    }
  }
  const last = series.rounds.at(-1);
  const ruled = new Set<string>();
  if (last && latest && latest.at === last.at) {
    for (const finding of latest.report?.findings ?? []) if (finding.id && finding.ruling) ruled.add(finding.id);
  }
  return [...entries.values()].map((entry) => ({
    ...entry,
    status: last === undefined || entry.lastRound < last.round ? 'settled' : ruled.has(entry.id) ? 'ignored' : 'open',
  }));
}

/** review_series.next: full with no round yet; sweep after an approving delta round; delta otherwise. */
export function seriesNext(series: ReviewSeries, approved: boolean): ReviewRoundKind {
  const last = series.rounds.at(-1);
  if (!last) return 'full';
  return last.kind === 'delta' && approved ? 'sweep' : 'delta';
}

/**
 * review_series.stopped: why the series stopped converging, judged on the blocking counts its
 * rounds recorded; none while its latest round recorded none blocking.
 */
export function seriesStopped(series: ReviewSeries, cap: number): string | undefined {
  const rounds = series.rounds;
  const last = rounds.at(-1);
  if (!last || last.blocking === 0) return undefined;
  if (rounds.length >= cap) return `the series reached its cap of ${cap} rounds`;
  if (rounds.length >= 3) {
    const [b1, b2, b3] = rounds.slice(-3).map((r) => r.blocking);
    if (b1 <= b2 && b2 <= b3) return `the blocking findings did not fall for two rounds: ${b1}, ${b2}, ${b3}`;
  }
  return undefined;
}

/**
 * design_review.judged: the review with its verdict derived under a review gate.
 * A human's approval stays approved; an agent review is approved when its report
 * names no blocking finding, else changes; one stored without a report keeps
 * its stored verdict, having no findings to derive one from.
 */
export function judgeReview(review: DesignReview, gate: FindingSeverity): DesignReview {
  if (review.by === 'human' || !review.report) return review;
  const verdict: ReviewVerdict = blockingFindings(review.report, gate).length === 0 ? 'approved' : 'changes';
  return verdict === review.verdict ? review : { ...review, verdict };
}

/**
 * A review as it is answered and committed: a DesignReview without the per-spec
 * digests the review store keeps beside it. Derived, never restated, so a field
 * added to DesignReview reaches every answer and lock record.
 */
export type ReviewSummary = Omit<DesignReview, 'specs'>;

/** design_review.summary: the review without its per-spec digests; with withoutReport, also without its report (a lock record). */
export function summarizeReview(review: DesignReview, withoutReport?: boolean): ReviewSummary {
  const { specs: _specs, report, ...rest } = review;
  return withoutReport || report === undefined ? rest : { ...rest, report };
}

/**
 * review_report.fromInput: read a report from untyped input, refusing a malformed
 * one by naming the field (a finding's severity is required and must be a
 * FindingSeverity value); a finding that carries a ruling is refused with
 * REVIEW_RULING_SENT, the code recordAgentReview refuses it with.
 */
export function reviewReportFromInput(value: unknown): ReviewReport {
  const report = record(value, 'report');
  const sent: string[] = [];
  const findings = list(report.findings, 'report.findings').map((v, i): ReviewFinding => {
    const at = `report.findings[${i}]`;
    const f = record(v, at);
    const ref = text(f.ref, `${at}.ref`);
    const said = text(f.text, `${at}.text`);
    const origin = text(f.origin, `${at}.origin`);
    if (origin !== 'new' && origin !== 'recurrence') throw new Error(`${at}.origin must be "new" or "recurrence"`);
    const severity = text(f.severity, `${at}.severity`);
    if (!(SEVERITIES as readonly string[]).includes(severity)) {
      throw new Error(`${at}.severity must be "note", "warning", "error" or "critical"`);
    }
    if (f.security !== undefined && typeof f.security !== 'boolean') throw new Error(`${at}.security must be true or false`);
    const spec = optionalText(f.spec, `${at}.spec`);
    const id = optionalText(f.id, `${at}.id`);
    if (f.ruling !== undefined) sent.push(`${at}.ruling (${ref}: ${said})`);
    return {
      ref, ...(spec !== undefined ? { spec } : {}), text: said, severity: severity as FindingSeverity,
      ...(f.security !== undefined ? { security: f.security as boolean } : {}), origin,
      ...(id !== undefined ? { id } : {}),
    };
  });
  if (sent.length > 0) throw new CodedError('REVIEW_RULING_SENT', rulingSentMessage(sent));
  const checked = list(report.checked, 'report.checked').map((v, i): CheckedClaim => {
    const at = `report.checked[${i}]`;
    const c = record(v, at);
    return { ref: text(c.ref, `${at}.ref`), claim: text(c.claim, `${at}.claim`), evidence: text(c.evidence, `${at}.evidence`) };
  });
  const unchecked = list(report.unchecked, 'report.unchecked').map((v, i): UncheckedClaim => {
    const at = `report.unchecked[${i}]`;
    const u = record(v, at);
    const reason = optionalText(u.reason, `${at}.reason`);
    return { ref: text(u.ref, `${at}.ref`), claim: text(u.claim, `${at}.claim`), ...(reason !== undefined ? { reason } : {}) };
  });
  const codeExamined = optionalIds(report.codeExamined, 'report.codeExamined');
  const codeNotExamined = optionalIds(report.codeNotExamined, 'report.codeNotExamined');
  return {
    findings, checked, unchecked,
    ...(codeExamined ? { codeExamined } : {}),
    ...(codeNotExamined ? { codeNotExamined } : {}),
  };
}

function record(value: unknown, at: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${at} is missing or not an object`);
  return value as Record<string, unknown>;
}

function list(value: unknown, at: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${at} is missing or not a list`);
  return value;
}

function text(value: unknown, at: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${at} is missing or not a non-empty string`);
  return value;
}

function optionalText(value: unknown, at: string): string | undefined {
  return value === undefined ? undefined : text(value, at);
}

function optionalIds(value: unknown, at: string): string[] | undefined {
  return value === undefined ? undefined : list(value, at).map((v, i) => text(v, `${at}[${i}]`));
}

/** The REVIEW_RULING_SENT refusal, naming each finding that carries a ruling and its field. */
function rulingSentMessage(fields: string[]): string {
  return `REVIEW_RULING_SENT: a reviewer never sends a ruling, but ${fields.join('; ')} carries one. `
    + 'Only the human rules (`wairon review ignore`, or the review page), and the core keeps the ruling of a finding the next review repeats unchanged: '
    + 'send the findings without the ruling field.';
}

/** Whether two findings are identical in ref, spec, text, severity (none read as error) and security (none read as false). */
function identicalFinding(a: ReviewFinding, b: ReviewFinding): boolean {
  return a.ref === b.ref && a.spec === b.spec && a.text === b.text
    && severityRank(a.severity) === severityRank(b.severity) && Boolean(a.security) === Boolean(b.security);
}

/** One finding as a sentence names it: its 1-based number, severity, security tag, reference and text. */
function findingLabel(finding: ReviewFinding, index: number): string {
  return `${index + 1}${finding.id ? ` [${finding.id}]` : ''} (${finding.severity ?? 'error'}${finding.security ? ', security' : ''}) ${finding.ref}: ${finding.text}`;
}

/** Whether an agent may lock the design as it stands under the settings in force, and what is still missing. */
export interface LockReadiness {
  ready: boolean;
  /** The approval identity judged. */
  stateId: string;
  settings: ApprovalSettings;
  /** The human approval of this identity, when there is one. */
  approval: DesignReview | null;
  /** The latest agent review of this identity, approving or not, when there is one. */
  agentReview: DesignReview | null;
  /** The latest agent review whatever identity it names, when one was ever recorded; it never counts toward ready. */
  lastAgentReview?: DesignReview;
  /** One sentence per missing piece, naming how to supply it; empty when ready. */
  missing: string[];
  /** The URL of the dev page announced for this project, when one runs: it takes the human's approval. */
  devPage?: string;
  /** With agent review on: the review series since the last lock. */
  series?: SeriesState;
  /**
   * `<time> by <who>` of the lock record when it already certifies exactly this
   * identity (an agent's unratified lock says so); absent otherwise. It changes
   * neither ready nor missing.
   */
  locked?: string;
  /**
   * Set only on the hosted sdd_await_review's answer when its bounded wait ran and
   * ended unready (not on a stopped series): the next step, as the local timeout
   * answer gives it. The core never sets it.
   */
  next?: string;
}

/**
 * lock_readiness.stoppedOnChanges: whether the review series stopped converging while
 * the latest agent review asks for changes — only a human can say how to go on then,
 * so a wait answers at once, and a hosted wait that ends there did not run out.
 */
export function seriesStoppedOnChanges(readiness: LockReadiness): boolean {
  return !readiness.ready && readiness.series?.stopped !== undefined
    && readiness.lastAgentReview !== undefined && readiness.lastAgentReview.verdict !== 'approved';
}

/**
 * How many lint.allow entries the bound project's own specs hold, split by
 * whether each records what was measured. A reviewer's count, never a gate
 * result: an allow without evidence is not a failure.
 */
export interface AllowCensus {
  withEvidence: number;
  withoutEvidence: number;
}

/** What changed since a human last looked at the design. */
export interface ReviewBaselineDiff {
  /** `<time> by <who>` of the baseline; absent when there is none. */
  since: string | null;
  /** Which baseline: `approval` or `lock`; null when there is none. */
  baseline: 'approval' | 'lock' | null;
  /** The specs added, changed and removed since the baseline; null when there is no baseline. */
  diff: ApprovalDiff | null;
  /**
   * For each changed spec whose approved design view is kept on this checkout or
   * held by the lock commit, the fields that moved since the baseline; a spec
   * found neither way is absent, and fieldLines says why. Null when there is no
   * baseline.
   */
  fields: Record<string, SpecChange[]> | null;
  /** The wairon release that took the lock when the baseline is the lock; null otherwise. */
  approvedWith: string | null;
}

/**
 * review_baseline_diff.fieldLines — the lines a review surface prints under one
 * changed spec: each changed field's path, its change and a short before/after,
 * the first `limit` of them and then how many more. A changed spec with no
 * field changes says why — never an empty list a reader would take for "no
 * field changed": re-read only, history cut, or no approved copy. The value
 * object's own formatting, realized as a free function over the value (as
 * diffSize is over ApprovalDiff), so the CLI and the MCP status print the same
 * lines.
 */
export function fieldLines(d: ReviewBaselineDiff, spec: string, limit = 12): string[] {
  const indent = '    ';
  const changes = d.fields?.[spec];
  if (!changes) {
    if (d.diff?.rereadOnly.includes(spec)) {
      return [`${indent}(not edited since the approval: this build reads it differently than ${d.approvedWith ?? 'the release'}, which approved it — a re-lock approves the new reading)`];
    }
    if (d.diff?.historyGap === 'shallow') {
      return [`${indent}(changed as a whole: this checkout's history is cut before the commit that wrote .wai/lock.json — fetch the full history (\`fetch-depth: 0\` on a CI checkout) to see its fields)`];
    }
    if (d.diff?.historyGap === 'absent') {
      return [`${indent}(changed as a whole: no approved copy is kept here, and no commit of .wai/lock.json is in this checkout)`];
    }
    return [`${indent}(changed as a whole: no approved copy of it was found, kept here or in the commit that wrote .wai/lock.json)`];
  }
  const short = (s: string): string => (s.length > 60 ? `${s.slice(0, 57)}...` : s);
  const lines = changes.slice(0, limit).map((c) => {
    const detail = c.before !== undefined && c.after !== undefined
      ? `: ${short(c.before)} -> ${short(c.after)}`
      : c.after !== undefined ? `: ${short(c.after)}` : c.before !== undefined ? ` (was ${short(c.before)})` : '';
    return `${indent}${c.path} [${c.change}]${detail}`;
  });
  if (changes.length > limit) lines.push(`${indent}… ${changes.length - limit} more`);
  return lines;
}

/** An error carrying a finding code the caller can match. */
class CodedError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'ReviewError';
  }
}

/** The project root as the settings file keys it: absolute, POSIX separators, no trailing slash, an uppercase drive letter. */
function settingsKey(root: string | undefined): string {
  let abs = path.resolve(root ?? getProjectRoot()).replace(/\\/g, '/');
  // Trailing slashes trimmed by index, not by a `/+$` regex (polynomial on a run of slashes).
  while (abs.length > 1 && abs.endsWith('/')) abs = abs.slice(0, -1);
  return abs.replace(/^([a-z]):/, (_m, d: string) => `${d.toUpperCase()}:`);
}

/** A digest as compared: the approval identity may be written `<algorithm>:<digest>` or as the bare digest. */
function sameIdentity(a: string, b: string): boolean {
  const tail = (s: string): string => s.slice(s.lastIndexOf(':') + 1);
  return a === b || tail(a) === tail(b);
}

/** The level a setting came from, given the value the project and the machine state for it (undefined when unstated). */
function level(projectValue: unknown, machineValue: unknown): ApprovalSettingsLevel {
  if (projectValue !== undefined) return 'project';
  if (machineValue !== undefined) return 'machine';
  return 'default';
}

/** Where a setting came from, in words: the level, and the project root its override was read at. */
function settingsOrigin(from: ApprovalSettingsLevel, root: string | undefined): string {
  if (from === 'project') return `this project's own setting${root ? ` (${root})` : ''}`;
  if (from === 'family') return `the family project at ${root ?? 'an enclosing folder'}`;
  if (from === 'machine') return "this machine's default";
  if (from === 'instance') return "the instance's default";
  return 'the built-in default';
}

export class ReviewOrchestrator {
  constructor(
    private readonly store: ReviewStore = new ReviewStore(),
    private readonly settingsStore: ApprovalSettingsStore = new ApprovalSettingsStore(),
  ) {}

  /** Record where a starting dev server serves this project. */
  announceDevServer(url: string, pid: number): void {
    this.store.announceDevServer(url, pid);
  }

  /** Remove a stopping dev server's announcement. */
  withdrawDevServer(pid: number): void {
    this.store.withdrawDevServer(pid);
  }

  /**
   * The approval settings in force for a project on this machine: the project's
   * override, else the nearest enclosing family project's that states it, else
   * the machine default, else the built-in default.
   */
  settings(root?: string): ApprovalSettings {
    // Step 1.
    const key = settingsKey(root);
    // Step 2.
    const file = this.settingsStore.load();
    const overrideAt = (k: string): ApprovalSettingsOverride | undefined => file.projects[k];
    // Step 3: the project's own override.
    const own = overrideAt(key);
    let approver: Held<ApprovalApprover> | undefined =
      own?.approver !== undefined ? { value: own.approver, from: 'project', root: key } : undefined;
    let agentReview: Held<boolean> | undefined =
      own?.agentReview !== undefined ? { value: own.agentReview, from: 'project', root: key } : undefined;
    let reviewGate: Held<FindingSeverity> | undefined =
      own?.reviewGate !== undefined ? { value: own.reviewGate, from: 'project', root: key } : undefined;
    let notify: Held<boolean> | undefined =
      own?.notify !== undefined ? { value: own.notify, from: 'project', root: key } : undefined;
    let reviewRounds: Held<number> | undefined =
      own?.reviewRounds !== undefined ? { value: own.reviewRounds, from: 'project', root: key } : undefined;
    // Steps 4-7: while a field is unstated, walk up the family to the nearest project stating it.
    let current = root ?? getProjectRoot();
    for (let hops = 0; (approver === undefined || agentReview === undefined || reviewGate === undefined || notify === undefined || reviewRounds === undefined) && hops < 32; hops++) {
      const parent = findChainingParent(current);
      if (!parent) break;
      const parentKey = settingsKey(parent.parentRoot);
      const held = overrideAt(parentKey);
      if (approver === undefined && held?.approver !== undefined) approver = { value: held.approver, from: 'family', root: parentKey };
      if (agentReview === undefined && held?.agentReview !== undefined) agentReview = { value: held.agentReview, from: 'family', root: parentKey };
      if (reviewGate === undefined && held?.reviewGate !== undefined) reviewGate = { value: held.reviewGate, from: 'family', root: parentKey };
      if (notify === undefined && held?.notify !== undefined) notify = { value: held.notify, from: 'family', root: parentKey };
      if (reviewRounds === undefined && held?.reviewRounds !== undefined) reviewRounds = { value: held.reviewRounds, from: 'family', root: parentKey };
      current = parent.parentRoot;
    }
    // Step 8: the machine default, else the built-in default (human, agent review off, gate error, round cap 5, notification on).
    const machine = file.machine;
    // Step 9.
    return {
      approver: approver?.value ?? machine?.approver ?? 'human',
      approverFrom: approver?.from ?? level(undefined, machine?.approver),
      ...(approver ? { approverRoot: approver.root } : {}),
      agentReview: agentReview?.value ?? machine?.agentReview ?? false,
      agentReviewFrom: agentReview?.from ?? level(undefined, machine?.agentReview),
      ...(agentReview ? { agentReviewRoot: agentReview.root } : {}),
      reviewGate: reviewGate?.value ?? machine?.reviewGate ?? 'error',
      reviewGateFrom: reviewGate?.from ?? level(undefined, machine?.reviewGate),
      ...(reviewGate ? { reviewGateRoot: reviewGate.root } : {}),
      reviewRounds: reviewRounds?.value ?? machine?.reviewRounds ?? DEFAULT_REVIEW_ROUNDS,
      reviewRoundsFrom: reviewRounds?.from ?? level(undefined, machine?.reviewRounds),
      ...(reviewRounds ? { reviewRoundsRoot: reviewRounds.root } : {}),
      notify: notify?.value ?? machine?.notify ?? true,
      notifyFrom: notify?.from ?? level(undefined, machine?.notify),
      ...(notify ? { notifyRoot: notify.root } : {}),
    };
  }

  /** Change the approval settings at one level; `default` is refused, and so is a review gate of note. */
  configure(level: ApprovalSettingsLevel, change: ApprovalSettingsOverride, reset?: boolean, root?: string): ApprovalSettings {
    // Steps 1-2.
    if (level === 'default') {
      throw new Error('the default level cannot be changed: the built-in default is not a setting; change the machine default or the project\'s');
    }
    // Steps 3-4.
    if (change.reviewGate === 'note') {
      throw new Error('the review gate is warning, error or critical: a gate of note would block approval on wording');
    }
    // Steps 5-6.
    if (change.reviewRounds !== undefined && !(Number.isInteger(change.reviewRounds) && change.reviewRounds >= 1)) {
      throw new Error(`the review round cap is a whole number of rounds, at least 1 (got ${String(change.reviewRounds)})`);
    }
    // Step 5.
    const key = settingsKey(root);
    // Step 6.
    const file = this.settingsStore.load();
    // Step 7: drop the override first on reset, set each field the change states, remove an emptied override.
    const held = level === 'project' ? file.projects[key] : file.machine;
    const next: ApprovalSettingsOverride = reset ? {} : { ...(held ?? {}) };
    if (change.approver !== undefined) next.approver = change.approver;
    if (change.agentReview !== undefined) next.agentReview = change.agentReview;
    if (change.reviewGate !== undefined) next.reviewGate = change.reviewGate;
    if (change.notify !== undefined) next.notify = change.notify;
    if (change.reviewRounds !== undefined) next.reviewRounds = change.reviewRounds;
    const empty = next.approver === undefined && next.agentReview === undefined && next.reviewGate === undefined
      && next.notify === undefined && next.reviewRounds === undefined;
    if (level === 'project') {
      if (empty) delete file.projects[key];
      else file.projects[key] = next;
    } else if (empty) {
      delete file.machine;
    } else {
      file.machine = next;
    }
    // Step 8.
    this.settingsStore.save(file);
    // Steps 9-10.
    return this.settings(root);
  }

  /**
   * Record a human's approval of the design as it stands; refused
   * (REVIEW_FINDINGS_OPEN) while agent review is on and the agent review of
   * exactly this identity names an open finding at or above the review gate.
   */
  approve(stateId: string, root?: string, reviewer?: ApproverIdentity, settings?: ApprovalSettings): DesignReview {
    // Step 1.
    const inForce = settings ?? this.settings(root);
    // Step 2.
    if (inForce.agentReview) {
      // Step 3.
      const agent = this.store.latest('agent');
      // Step 4: only the agent review of exactly this identity, judged against the gate in force, blocks here.
      const judged = agent && sameIdentity(agent.stateId, stateId) ? judgeReview(agent, inForce.reviewGate) : undefined;
      if (judged && judged.verdict === 'changes') {
        // Step 5.
        throw new CodedError('REVIEW_FINDINGS_OPEN', findingsOpenMessage(judged, inForce.reviewGate));
      }
    }
    // Step 6.
    const specs = captureApprovedSpecs(root);
    // Step 7.
    const who = reviewer ?? localApprover();
    // Step 8.
    const review: DesignReview = {
      stateId,
      specs,
      by: 'human',
      reviewer: who,
      verdict: 'approved',
      at: new Date().toISOString(),
    };
    this.store.save(review);
    // Step 9.
    return review;
  }

  /**
   * Record an agent reviewer's report on the design as it stands; its verdict is
   * derived from the findings against the review gate. Refused while the settings
   * ask for no agent review, for a report that accounts for nothing, and for a
   * finding that carries a ruling (REVIEW_RULING_SENT): the core carries the
   * human's rulings onto identical findings itself.
   */
  recordAgentReview(
    stateId: string, reviewer: string, session: string, report: ReviewReport, root?: string,
    settings?: ApprovalSettings,
  ): DesignReview {
    // Step 1.
    const inForce = settings ?? this.settings(root);
    // Steps 2-3.
    if (!inForce.agentReview) {
      throw new CodedError(
        'AGENT_REVIEW_NOT_ENABLED',
        `AGENT_REVIEW_NOT_ENABLED: the approval settings in force ask for no agent review (agent review is off, from ${settingsOrigin(inForce.agentReviewFrom, inForce.agentReviewRoot)}); `
          + 'only the human turns it on (`wairon approval --agent-review on` in this project or its family root, or the dev page).',
      );
    }
    // Steps 4-5: the report accounts for the claims of the change.
    if (report.checked.length === 0 && report.unchecked.length === 0) {
      throw new CodedError(
        'REVIEW_UNACCOUNTED',
        'REVIEW_UNACCOUNTED: the report names no claim as checked and none as unchecked: list what was checked, each with its evidence, '
          + 'and what was not, so no claim of the change reads as checked by silence.',
      );
    }
    // Step 6: the previous agent review, whose rulings the core carries onto unchanged findings.
    const previous = this.store.latest('agent');
    // Steps 7-8: a reviewer never sends a ruling.
    const sent = report.findings
      .map((finding, i) => ({ finding, i }))
      .filter(({ finding }) => finding.ruling !== undefined)
      .map(({ finding, i }) => `report.findings[${i}].ruling (${finding.ref}: ${finding.text})`);
    if (sent.length > 0) throw new CodedError('REVIEW_RULING_SENT', rulingSentMessage(sent));
    // Step 9.
    const kept = this.store.series();
    // Step 10: the series' baseline is the identity the lock record certifies now.
    const baseline = this.safeRecord(root)?.stateId.digest;
    // Step 11: the series this round joins, the round's number and its kind.
    const series = currentSeries(kept, baseline);
    const round = (series.rounds.at(-1)?.round ?? 0) + 1;
    const previousApproved = previous ? judgeReview(previous, inForce.reviewGate).verdict === 'approved' : false;
    const kind = seriesNext(series, previousApproved);
    // Steps 12-13: a finding may name only an id the ledger holds, and each id once.
    const ledgerIds = new Set(series.rounds.flatMap((r) => r.findings.map((f) => f.id)).filter((id): id is string => id !== undefined));
    const named = new Map<string, number>();
    for (const finding of report.findings) if (finding.id !== undefined) named.set(finding.id, (named.get(finding.id) ?? 0) + 1);
    const wrongIds = report.findings
      .filter((finding) => finding.id !== undefined && (!ledgerIds.has(finding.id) || (named.get(finding.id) ?? 0) > 1))
      .map((finding) => `${finding.id} (${finding.ref}: ${finding.text})`);
    if (wrongIds.length > 0) {
      throw new CodedError(
        'REVIEW_FINDING_ID',
        `REVIEW_FINDING_ID: ${[...new Set(wrongIds)].join('; ')} names a series id the ledger does not hold, or one another finding of the report names too. `
          + 'Send only the id of a ledger finding you continue (sdd_get_status lists the ledger), once; leave the id out on a new finding.',
      );
    }
    // Step 14: carry each earlier ruling at most once onto the first identical finding, then sort
    // stably: security first, then severity, highest first; then give each finding its series id.
    const earlier = previous?.report?.findings ?? [];
    const taken = new Set<number>();
    const carried = report.findings.map((finding): ReviewFinding => {
      const j = earlier.findIndex((held, k) => !taken.has(k) && held.ruling !== undefined && identicalFinding(held, finding));
      if (j < 0) return finding;
      taken.add(j);
      return { ...finding, ruling: { ...(earlier[j].ruling as FindingRuling), via: 'carried' } };
    });
    const findings = carried
      .map((finding, i) => ({ finding, i }))
      .sort((a, b) => (Number(Boolean(b.finding.security)) - Number(Boolean(a.finding.security)))
        || (severityRank(b.finding.severity) - severityRank(a.finding.severity))
        || (a.i - b.i))
      .map(({ finding }) => finding);
    const withIds = assignSeriesIds(findings, series.rounds.at(-1)?.findings ?? [], round);
    // Step 15.
    const specs = captureApprovedSpecs(root);
    const review = judgeReview({
      stateId,
      specs,
      by: 'agent',
      reviewer: { id: reviewer, source: 'agent' },
      session,
      verdict: 'approved',
      report: { ...report, findings: withIds },
      at: new Date().toISOString(),
      round,
      kind,
    }, inForce.reviewGate);
    // Step 16: the round appended to the series.
    const next: ReviewSeries = {
      ...(series.baseline !== undefined ? { baseline: series.baseline } : {}),
      rounds: [...series.rounds, {
        round, kind, stateId, reviewer, at: review.at,
        blocking: blockingFindings(review.report as ReviewReport, inForce.reviewGate).length,
        findings: withIds,
      }],
    };
    // Step 17: the series first, so a failed write stores no review.
    this.store.saveSeries(next);
    // Step 18: kept with the verdict judged now written beside it for a reader of the file; every read derives it again.
    this.store.save(review);
    // Step 19.
    return review;
  }

  /** Whether an agent may lock the design as it stands, and what is missing. */
  readiness(stateId: string, session?: string, root?: string, settings?: ApprovalSettings): LockReadiness {
    // Step 1.
    const inForce = settings ?? this.settings(root);
    const gate = inForce.reviewGate;
    // Step 2.
    const human = this.store.latest('human');
    // Step 3.
    const latestAgent = this.store.latest('agent');
    // Step 4.
    const record = this.safeRecord(root);
    // Step 5: keep each of exactly this identity, judge the agent reviews against the gate in force; a
    // lock record of exactly this identity locked by a human stands as the human approval when no review of it is kept.
    const agent = latestAgent ? judgeReview(latestAgent, gate) : null;
    const heldApproval = human && sameIdentity(human.stateId, stateId) ? human : undefined;
    const approval = heldApproval ?? this.lockAsApproval(record, stateId);
    const agentReview = agent && sameIdentity(agent.stateId, stateId) ? agent : undefined;
    const bySession = agentReview !== undefined && session !== undefined && agentReview.session === session;
    // Steps 7-9: with agent review on, the series as it stands and its state.
    const series = inForce.agentReview ? this.seriesState(record, agent ?? undefined, agentReview, inForce, root) : undefined;
    // Step 10: the dev page that takes a missing human approval (and that a notification of it links to).
    const devPage = this.store.devServer() ?? undefined;
    // Step 7: name what is missing.
    const missing: string[] = [];
    if (inForce.approver === 'human' && !approval) missing.push(this.humanMissing(human, devPage));
    if (inForce.agentReview) missing.push(...this.agentMissing(agentReview, bySession, gate, agent ?? undefined, series));
    // Step 8.
    return {
      ready: missing.length === 0,
      stateId,
      settings: inForce,
      approval: approval ?? null,
      agentReview: agentReview ?? null,
      ...(agent ? { lastAgentReview: agent } : {}),
      missing,
      ...(devPage ? { devPage } : {}),
      ...(series ? { series } : {}),
      ...(record && sameIdentity(record.stateId.digest, stateId)
        ? { locked: `${approvalStamp(record)}${lockRatified(record) ? '' : " (an agent's lock, not yet ratified by a human: their `wairon lock` on this design ratifies it)"}` }
        : {}),
    };
  }

  /** What changed since a human last approved the design, or last locked it. */
  changedSinceReview(root?: string): ReviewBaselineDiff {
    const human = this.store.latest('human');
    const record = approvalRecord(root);
    if (!human && !record) return { since: null, baseline: null, diff: null, fields: null, approvedWith: null };
    const lockTime = record ? Date.parse(record.lockedAt) || 0 : -1;
    const approvalTime = human ? Date.parse(human.at) || 0 : -1;
    if (record && (!human || lockTime >= approvalTime)) {
      const diff = diffAgainstApproval(root);
      const fields = record.specs ? fieldChanges(record.specs, root) : {};
      return { since: approvalStamp(record), baseline: 'lock', diff: diff ?? null, fields, approvedWith: record.validatorVersion ?? null };
    }
    const approved = human as DesignReview;
    return {
      since: `${approved.at} by ${describeApprover(approved.reviewer)}`,
      baseline: 'approval',
      diff: diffAgainstSpecs(approved.specs, root),
      fields: fieldChanges(approved.specs, root),
      approvedWith: null,
    };
  }

  /** The bound project's own lint.allow entries, counted with evidence and without. */
  allowCensus(): AllowCensus {
    // Steps 1-5: every spec kind that may carry lint.allow.
    const specs: { id: string; lint?: { allow?: { evidence?: string[] }[] } }[] = [
      ...loadSubsystemSpecs(), ...loadComponentSpecs(), ...loadInterfaceSpecs(), ...loadImplementationSpecs(), ...loadTypeSpecs(),
    ];
    // Step 6: an alias::name spec is another project's to count.
    const census: AllowCensus = { withEvidence: 0, withoutEvidence: 0 };
    for (const spec of specs) {
      if (spec.id.includes('::')) continue;
      for (const allow of spec.lint?.allow ?? []) {
        if ((allow.evidence ?? []).length > 0) census.withEvidence += 1;
        else census.withoutEvidence += 1;
      }
    }
    return census;
  }

  /**
   * A human's rulings on findings of the stored agent review of exactly this
   * identity and exactly the review recorded at reviewedAt: ignore each finding
   * named, or with undo restore it. Saved by a compare-and-save, so a review
   * recorded since the read is never overwritten.
   */
  ruleFindings(
    stateId: string, reviewedAt: string, rulings: FindingRulingRequest[], undo?: boolean, root?: string,
    by?: ApproverIdentity, settings?: ApprovalSettings,
  ): DesignReview {
    // Step 1.
    const inForce = settings ?? this.settings(root);
    // Step 2.
    const stored = this.store.latest('agent');
    // Steps 3-4.
    if (!stored) {
      throw new CodedError('RULING_REVIEW_MISSING', 'RULING_REVIEW_MISSING: no agent review is stored, so there is no finding to rule on.');
    }
    // Steps 5-6.
    if (!sameIdentity(stored.stateId, stateId)) {
      throw new CodedError(
        'RULING_REVIEW_STALE',
        `RULING_REVIEW_STALE: the stored agent review, by ${stored.reviewer.id} at ${stored.at}, is of an earlier design: the design moved since it, `
          + 'so a new review is owed and a ruling on the old one would decide nothing.',
      );
    }
    if (stored.at !== reviewedAt) {
      throw new CodedError(
        'RULING_REVIEW_STALE',
        `RULING_REVIEW_STALE: the agent review recorded at ${reviewedAt} was replaced by a newer one (recorded at ${stored.at}), `
          + 'so the numbers named may mean other findings: read the review again and rule on it.',
      );
    }
    // Steps 7-8: every position must be one the stored findings list holds.
    const held = stored.report?.findings ?? [];
    const unknown = rulings.filter((r) => !Number.isInteger(r.index) || r.index < 0 || r.index >= held.length);
    if (unknown.length > 0) {
      throw new CodedError(
        'RULING_FINDING_UNKNOWN',
        `RULING_FINDING_UNKNOWN: the agent review holds ${held.length} finding${held.length === 1 ? '' : 's'}, `
          + `so it has no finding ${unknown.map((r) => String(r.index + 1)).join(', ')}.`,
      );
    }
    const findings = held.map((finding) => ({ ...finding }));
    // Step 9.
    if (!undo) {
      // Step 10.
      const ruler = by ?? localApprover();
      const at = new Date().toISOString();
      // Step 11: set each ruling, replacing one the finding already had.
      for (const r of rulings) {
        const { ruling: _old, ...open } = findings[r.index];
        findings[r.index] = { ...open, ruling: { by: describeApprover(ruler), at, ...(r.reason ? { reason: r.reason } : {}) } };
      }
      // Step 12: continue to keep the review.
    } else {
      // Step 13: clear each ruling; one without a ruling is left as it is.
      for (const r of rulings) {
        const { ruling: _old, ...open } = findings[r.index];
        findings[r.index] = open;
      }
    }
    // Step 14: only the rulings change; saved only while the stored review is still this one.
    const kept: DesignReview = stored.report ? { ...stored, report: { ...stored.report, findings } } : stored;
    const swapped = this.store.swap(kept, stored.stateId, stored.at);
    // Steps 15-16.
    if (!swapped) {
      throw new CodedError(
        'RULING_REVIEW_STALE',
        'RULING_REVIEW_STALE: a newer agent review replaced the one ruled on while the ruling was saved; nothing was written: read the review again and rule on it.',
      );
    }
    // Step 17.
    return judgeReview(kept, inForce.reviewGate);
  }

  /** The lock record under the root, or null when there is none or it cannot be read. */
  private safeRecord(root?: string): LockRecord | null {
    try {
      return approvalRecord(root);
    } catch {
      return null;
    }
  }

  /** A human's lock of exactly this identity, read as the human approval it carries; null otherwise (an agent's unratified lock included). */
  private lockAsApproval(record: LockRecord | null, stateId: string): DesignReview | undefined {
    if (!record || !lockRatified(record) || !sameIdentity(record.stateId.digest, stateId)) return undefined;
    return {
      stateId,
      specs: record.specs ?? {},
      by: 'human',
      reviewer: record.lockedBy,
      verdict: 'approved',
      at: record.lockedAt,
    };
  }

  /** The sentence for a missing human approval, naming the page that takes it when a dev server runs. */
  private humanMissing(human: DesignReview | null, page: string | undefined): string {
    const how = `approve it with \`wairon review approve\`${page ? ` or the Approve button of the dev page (${page})` : ' or the dev page'}`;
    return human
      ? `The design moved since the human's approval of ${human.at}: ${how}.`
      : `No human has approved this design: ${how}.`;
  }

  /**
   * The sentences for a missing or non-approving agent review (both already judged
   * against the gate): one per blocking finding of a review of this identity; none
   * when it approves.
   */
  private agentMissing(
    review: DesignReview | undefined, bySession: boolean, gate: FindingSeverity, latest?: DesignReview, series?: SeriesState,
  ): string[] {
    // A stop wins: while the latest agent review asks for changes, the human decides how to go on.
    const stopSentence = series?.stopped !== undefined && latest?.verdict !== 'approved'
      ? [`The review series stopped converging: ${series.stopped}. Do not start another reviewer: bring the ledger (sdd_get_status, `
        + '`wairon review` or the dev page) to the human, who decides how to go on: more rounds, fixing chosen findings, ignoring the rest and approving, or checking chosen findings by hand.']
      : [];
    const owed = series?.next === 'delta'
      ? 'a delta round, reading the ledger and the specs changed since the latest round'
      : series?.next === 'sweep' ? 'a sweep round, reading the whole change cold once more' : 'a full round, reading the whole change';
    const handOff = `start the reviewer yourself for ${owed}, without asking the human (the approval settings are their request for one): a subagent handed only the sdd-review skill (\`wairon-skill://sdd-review\` when its skill list lacks it), or, where the AI tool has no subagents, a fresh session in this project, to record an approving review through sdd_review.`;
    if (stopSentence.length > 0 && !(review && review.verdict === 'approved')) {
      // The design moved, or its review asks for changes: the stop names what the human holds; its blocking findings stay listed.
      if (!review || !review.report) return stopSentence;
      return [...stopSentence, ...this.blockingSentences(review, bySession, gate)];
    }
    if (!review && latest) {
      return [`The latest agent review, by ${latest.reviewer.id} at ${latest.at} (${latest.verdict === 'approved' ? 'approved' : 'asked for changes'}), is of an earlier design: the design changed since, so a new review is owed: ${handOff}`];
    }
    if (!review) {
      return [`No agent has reviewed this design: ${handOff}`];
    }
    if (review.verdict === 'approved') {
      // An approving delta round leaves a sweep owed, unless the series stopped (a stop waives it).
      if (review.kind === 'delta' && series?.stopped === undefined) {
        return [`The agent review by ${review.reviewer.id} at ${review.at} approves from a delta round: a sweep round is owed before the lock. Start the reviewer yourself for a sweep round, reading the whole change cold once more, without asking the human: a subagent handed only the sdd-review skill.`];
      }
      return [];
    }
    const own = bySession ? ' (recorded by the session asking to lock)' : '';
    if (!review.report) {
      return [`The agent review by ${review.reviewer.id}${own} asked for changes. Its findings were not kept (it was recorded before reviews carried a report): the reviewer's own answer names them, or a new review lists them again. Fix them and start a new reviewer.`];
    }
    return this.blockingSentences(review, bySession, gate);
  }

  /** One sentence per blocking finding of a review with its report, with the two ways out. */
  private blockingSentences(review: DesignReview, bySession: boolean, gate: FindingSeverity): string[] {
    const own = bySession ? ' (recorded by the session asking to lock)' : '';
    const report = review.report;
    if (!report) return [];
    return blockingFindings(report, gate).map((i) => `Finding ${findingLabel(report.findings[i], i)} of the agent review by ${review.reviewer.id}${own} at ${review.at} `
      + `blocks approval (review gate ${gate}): fix it and start a new reviewer, or a human ignores it (\`wairon review ignore ${i + 1} --review ${review.at} [--reason <text>]\`, or the review page).`);
  }

  /** readiness steps 7-9: the series as it stands (empty once the lock record moved past its baseline) and its state. */
  private seriesState(
    record: LockRecord | null, latest: DesignReview | undefined, current: DesignReview | undefined, inForce: ApprovalSettings, root?: string,
  ): SeriesState {
    // Step 5 read the series kept; it stands only while its baseline is the lock record's identity now.
    const series = currentSeries(this.store.series(), record?.stateId.digest);
    const approved = latest?.verdict === 'approved';
    const stopped = seriesStopped(series, inForce.reviewRounds);
    // Steps 7-8: the specs changed since the latest round, from the digests the latest agent review kept.
    let changedSinceRound: string[] = [];
    if (series.rounds.length > 0 && latest && latest.at === series.rounds.at(-1)?.at) {
      const diff = diffAgainstSpecs(latest.specs, root);
      changedSinceRound = [
        ...diff.added.map((k) => `+ ${k}`), ...diff.changed.map((k) => `~ ${k}`), ...diff.removed.map((k) => `- ${k}`),
      ];
    }
    // Step 9: the round owed, left out on a stop or when the review of this design approves and counts.
    const counts = current?.verdict === 'approved' && current.kind !== 'delta';
    const next = stopped === undefined && !counts ? seriesNext(series, approved) : undefined;
    return {
      rounds: series.rounds.length,
      cap: inForce.reviewRounds,
      ...(next !== undefined ? { next } : {}),
      changedSinceRound,
      ...(stopped !== undefined ? { stopped } : {}),
      ledger: seriesLedger(series, latest),
    };
  }
}

/** The series a round joins or a reader sees: the kept one while its baseline is the lock record's identity now, else a new empty one. */
function currentSeries(kept: ReviewSeries | null, baseline: string | undefined): ReviewSeries {
  const same = kept !== null && (kept.baseline === baseline
    || (kept.baseline !== undefined && baseline !== undefined && sameIdentity(kept.baseline, baseline)));
  if (same) return kept;
  return { ...(baseline !== undefined ? { baseline } : {}), rounds: [] };
}

/**
 * recordAgentReview step 14: each finding's series id. Ids the report sends are taken first; a finding
 * sent without one takes the id of the first not yet taken finding of the latest round identical to it,
 * else `R<round>.<n>` by its 1-based stored position.
 */
function assignSeriesIds(findings: ReviewFinding[], latestRound: ReviewFinding[], round: number): ReviewFinding[] {
  const taken = new Set(findings.map((f) => f.id).filter((id): id is string => id !== undefined));
  return findings.map((finding, i) => {
    if (finding.id !== undefined) return finding;
    const same = latestRound.find((held) => held.id !== undefined && !taken.has(held.id) && identicalFinding(held, finding));
    const id = same?.id ?? `R${round}.${i + 1}`;
    taken.add(id);
    return { ...finding, id };
  });
}

/** A setting as one level states it, with that level and the root of the project whose override supplied it. */
interface Held<T> {
  value: T;
  from: ApprovalSettingsLevel;
  root: string;
}

/** The REVIEW_FINDINGS_OPEN refusal: each blocking finding and the two ways out. */
function findingsOpenMessage(review: DesignReview, gate: FindingSeverity): string {
  if (!review.report) {
    return `REVIEW_FINDINGS_OPEN: the agent review by ${review.reviewer.id} at ${review.at} asked for changes, and its findings were not kept `
      + '(it was recorded before reviews carried a report): fix them and start a new reviewer before approving.';
  }
  const report = review.report;
  const blocking = blockingFindings(report, gate);
  return `REVIEW_FINDINGS_OPEN: the agent review by ${review.reviewer.id} at ${review.at} names open findings at or above the review gate (${gate}): `
    + `${blocking.map((i) => findingLabel(report.findings[i], i)).join('; ')}. `
    + 'Fix them and start a new reviewer, or ignore them '
    + `(\`wairon review ignore ${blocking.map((i) => String(i + 1)).join(' ')} --review ${review.at}\`, or the review page), then approve.`;
}

// approval_portal: the approval settings and reviews, forwarded to the review orchestrator.
export const approvalSettings = (root?: string): ApprovalSettings => new ReviewOrchestrator().settings(root);
export const configureApproval = (
  level: ApprovalSettingsLevel, change: ApprovalSettingsOverride, reset?: boolean, root?: string,
): ApprovalSettings => new ReviewOrchestrator().configure(level, change, reset, root);
export const approveDesign = (
  stateId: string, root?: string, reviewer?: ApproverIdentity, settings?: ApprovalSettings,
): DesignReview => new ReviewOrchestrator().approve(stateId, root, reviewer, settings);
export const recordAgentReview = (
  stateId: string, reviewer: string, session: string, report: ReviewReport, root?: string,
  settings?: ApprovalSettings,
): DesignReview => new ReviewOrchestrator().recordAgentReview(stateId, reviewer, session, report, root, settings);
export const lockReadiness = (stateId: string, session?: string, root?: string, settings?: ApprovalSettings): LockReadiness => new ReviewOrchestrator().readiness(stateId, session, root, settings);
export const changedSinceReview = (root?: string): ReviewBaselineDiff => new ReviewOrchestrator().changedSinceReview(root);
export const allowCensus = (): AllowCensus => new ReviewOrchestrator().allowCensus();
export const announceDevServer = (url: string, pid: number): void => new ReviewOrchestrator().announceDevServer(url, pid);
export const withdrawDevServer = (pid: number): void => new ReviewOrchestrator().withdrawDevServer(pid);
export const ruleFindings = (
  stateId: string, reviewedAt: string, rulings: FindingRulingRequest[], undo?: boolean, root?: string,
  by?: ApproverIdentity, settings?: ApprovalSettings,
): DesignReview => new ReviewOrchestrator().ruleFindings(stateId, reviewedAt, rulings, undo, root, by, settings);

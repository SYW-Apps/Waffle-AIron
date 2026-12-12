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

/** One claim an agent reviewer found wrong (the known-false list); a finding the human overruled carries the ruling. */
export interface ReviewFinding {
  /** A spec reference or, for code, a file and line. */
  ref: string;
  /** What is wrong and why it matters, in one sentence. */
  text: string;
  origin: FindingOrigin;
  /** The human's ruling on a finding they overruled; absent while it is open. */
  ruling?: string;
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
  /** approved, or (an agent review only) changes. */
  verdict: ReviewVerdict;
  /** An agent reviewer's report: findings, claims checked and unchecked, code examined. */
  report?: ReviewReport;
  /** ISO-8601 time of the review. */
  at: string;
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

/** review_report.fromInput: read a report from untyped input, refusing a malformed one by naming the field. */
export function reviewReportFromInput(value: unknown): ReviewReport {
  const report = record(value, 'report');
  const findings = list(report.findings, 'report.findings').map((v, i): ReviewFinding => {
    const at = `report.findings[${i}]`;
    const f = record(v, at);
    const origin = text(f.origin, `${at}.origin`);
    if (origin !== 'new' && origin !== 'recurrence') throw new Error(`${at}.origin must be "new" or "recurrence"`);
    const ruling = optionalText(f.ruling, `${at}.ruling`);
    return { ref: text(f.ref, `${at}.ref`), text: text(f.text, `${at}.text`), origin, ...(ruling !== undefined ? { ruling } : {}) };
  });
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
  /**
   * `<time> by <who>` of the lock record when it already certifies exactly this
   * identity (an agent's unratified lock says so); absent otherwise. It changes
   * neither ready nor missing.
   */
  locked?: string;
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

  /** The approval settings in force for a project on this machine: the project's override, else the machine default, else the built-in default. */
  settings(root?: string): ApprovalSettings {
    // Step 1.
    const key = settingsKey(root);
    // Step 2.
    const file = this.settingsStore.load();
    const overrideAt = (k: string): ApprovalSettingsOverride | undefined => file.projects[k];
    // Step 3: the project's own override.
    const own = overrideAt(key);
    let approver: { value: ApprovalApprover; from: ApprovalSettingsLevel; root: string } | undefined =
      own?.approver !== undefined ? { value: own.approver, from: 'project', root: key } : undefined;
    let agentReview: { value: boolean; from: ApprovalSettingsLevel; root: string } | undefined =
      own?.agentReview !== undefined ? { value: own.agentReview, from: 'project', root: key } : undefined;
    // Steps 4-7: while a field is unstated, walk up the family to the nearest project stating it.
    let current = root ?? getProjectRoot();
    for (let hops = 0; (approver === undefined || agentReview === undefined) && hops < 32; hops++) {
      const parent = findChainingParent(current);
      if (!parent) break;
      const parentKey = settingsKey(parent.parentRoot);
      const held = overrideAt(parentKey);
      if (approver === undefined && held?.approver !== undefined) approver = { value: held.approver, from: 'family', root: parentKey };
      if (agentReview === undefined && held?.agentReview !== undefined) agentReview = { value: held.agentReview, from: 'family', root: parentKey };
      current = parent.parentRoot;
    }
    // Step 8: the machine default, else the built-in default.
    const machine = file.machine;
    // Step 9.
    return {
      approver: approver?.value ?? machine?.approver ?? 'human',
      approverFrom: approver?.from ?? level(undefined, machine?.approver),
      ...(approver ? { approverRoot: approver.root } : {}),
      agentReview: agentReview?.value ?? machine?.agentReview ?? false,
      agentReviewFrom: agentReview?.from ?? level(undefined, machine?.agentReview),
      ...(agentReview ? { agentReviewRoot: agentReview.root } : {}),
    };
  }

  /** Change the approval settings at one level; `default` is refused. */
  configure(level: ApprovalSettingsLevel, change: ApprovalSettingsOverride, reset?: boolean, root?: string): ApprovalSettings {
    if (level === 'default') {
      throw new Error('the default level cannot be changed: the built-in default is not a setting; change the machine default or the project\'s');
    }
    const key = settingsKey(root);
    const file = this.settingsStore.load();
    const held = level === 'project' ? file.projects[key] : file.machine;
    const next: ApprovalSettingsOverride = reset ? {} : { ...(held ?? {}) };
    if (change.approver !== undefined) next.approver = change.approver;
    if (change.agentReview !== undefined) next.agentReview = change.agentReview;
    const empty = next.approver === undefined && next.agentReview === undefined;
    if (level === 'project') {
      if (empty) delete file.projects[key];
      else file.projects[key] = next;
    } else if (empty) {
      delete file.machine;
    } else {
      file.machine = next;
    }
    this.settingsStore.save(file);
    return this.settings(root);
  }

  /** Record a human's approval of the design as it stands. */
  approve(stateId: string, root?: string, reviewer?: ApproverIdentity): DesignReview {
    const specs = captureApprovedSpecs(root);
    const review: DesignReview = {
      stateId,
      specs,
      by: 'human',
      reviewer: reviewer ?? localApprover(),
      verdict: 'approved',
      at: new Date().toISOString(),
    };
    this.store.save(review);
    return review;
  }

  /** Record an agent reviewer's verdict on the design as it stands; refused while the settings ask for no agent review. */
  recordAgentReview(
    stateId: string, reviewer: string, session: string, verdict: ReviewVerdict, report: ReviewReport, root?: string,
    settings?: ApprovalSettings,
  ): DesignReview {
    const inForce = settings ?? this.settings(root);
    if (!inForce.agentReview) {
      throw new CodedError(
        'AGENT_REVIEW_NOT_ENABLED',
        `AGENT_REVIEW_NOT_ENABLED: the approval settings in force ask for no agent review (agent review is off, from ${settingsOrigin(inForce.agentReviewFrom, inForce.agentReviewRoot)}); `
          + 'only the human turns it on (`wairon approval --agent-review on` in this project or its family root, or the dev page).',
      );
    }
    // Steps 4-5: a verdict of changes names at least one open finding.
    if (verdict === 'changes' && !report.findings.some((f) => !f.ruling)) {
      throw new CodedError(
        'REVIEW_FINDINGS_MISSING',
        'REVIEW_FINDINGS_MISSING: a verdict of changes names what to change: at least one open finding with its reference '
          + '(a finding the human overruled is answered and asks for no change).',
      );
    }
    // Steps 6-7: the report accounts for the claims of the change.
    if (report.checked.length === 0 && report.unchecked.length === 0) {
      throw new CodedError(
        'REVIEW_UNACCOUNTED',
        'REVIEW_UNACCOUNTED: the report names no claim as checked and none as unchecked: list what was checked, each with its evidence, '
          + 'and what was not, so no claim of the change reads as checked by silence.',
      );
    }
    const specs = captureApprovedSpecs(root);
    const review: DesignReview = {
      stateId,
      specs,
      by: 'agent',
      reviewer: { id: reviewer, source: 'agent' },
      session,
      verdict,
      report,
      at: new Date().toISOString(),
    };
    this.store.save(review);
    return review;
  }

  /** Whether an agent may lock the design as it stands, and what is missing. */
  readiness(stateId: string, session?: string, root?: string, settings?: ApprovalSettings): LockReadiness {
    const inForce = settings ?? this.settings(root);
    const human = this.store.latest('human');
    const agent = this.store.latest('agent');
    // Step 4-5: a lock record of exactly this identity locked by a human stands as the human approval when no review of it is kept.
    const record = this.safeRecord(root);
    const heldApproval = human && sameIdentity(human.stateId, stateId) ? human : undefined;
    const approval = heldApproval ?? this.lockAsApproval(record, stateId);
    const agentReview = agent && sameIdentity(agent.stateId, stateId) ? agent : undefined;
    const bySession = agentReview !== undefined && session !== undefined && agentReview.session === session;
    const missing: string[] = [];
    if (inForce.approver === 'human' && !approval) missing.push(this.humanMissing(human));
    if (inForce.agentReview) {
      const sentence = this.agentMissing(agentReview, bySession, agent ?? undefined);
      if (sentence) missing.push(sentence);
    }
    return {
      ready: missing.length === 0,
      stateId,
      settings: inForce,
      approval: approval ?? null,
      agentReview: agentReview ?? null,
      ...(agent ? { lastAgentReview: agent } : {}),
      missing,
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
  private humanMissing(human: DesignReview | null): string {
    const page = this.store.devServer();
    const how = `approve it with \`wairon review approve\`${page ? ` or the Approve button of the dev page (${page})` : ' or the dev page'}`;
    return human
      ? `The design moved since the human's approval of ${human.at}: ${how}.`
      : `No human has approved this design: ${how}.`;
  }

  /** The sentence for a missing or non-approving agent review; none when it approves. */
  private agentMissing(review: DesignReview | undefined, bySession: boolean, latest?: DesignReview): string | undefined {
    const handOff = 'start the reviewer yourself, without asking the human (the approval settings are their request for one): a subagent handed only the sdd-review skill (`wairon-skill://sdd-review` when its skill list lacks it), or, where the AI tool has no subagents, a fresh session in this project, to record an approving review through sdd_review.';
    if (!review && latest) {
      return `The latest agent review, by ${latest.reviewer.id} at ${latest.at} (${latest.verdict === 'approved' ? 'approved' : 'asked for changes'}), is of an earlier design: the design changed since, so a new review is owed: ${handOff}`;
    }
    if (!review) {
      return `No agent has reviewed this design: ${handOff}`;
    }
    if (review.verdict === 'approved') return undefined;
    const findings = review.report ? openFindings(review.report) : ' Its findings were not kept (it was recorded before reviews carried a report): the reviewer\'s own answer names them, or a new review lists them again.';
    const own = bySession ? ' (recorded by the session asking to lock)' : '';
    return `The agent review by ${review.reviewer.id}${own} asked for changes.${findings} Fix them and start a new reviewer.`;
  }
}

/** The readiness sentence's quote of a report's open findings (those without a ruling), each with its reference. */
function openFindings(report: ReviewReport): string {
  const open = report.findings.filter((f) => !f.ruling);
  return open.length > 0 ? ` Its open findings: ${open.map((f) => `${f.ref}: ${f.text}`).join(' ')}` : '';
}

// approval_portal: the approval settings and reviews, forwarded to the review orchestrator.
export const approvalSettings = (root?: string): ApprovalSettings => new ReviewOrchestrator().settings(root);
export const configureApproval = (
  level: ApprovalSettingsLevel, change: ApprovalSettingsOverride, reset?: boolean, root?: string,
): ApprovalSettings => new ReviewOrchestrator().configure(level, change, reset, root);
export const approveDesign = (stateId: string, root?: string, reviewer?: ApproverIdentity): DesignReview => new ReviewOrchestrator().approve(stateId, root, reviewer);
export const recordAgentReview = (
  stateId: string, reviewer: string, session: string, verdict: ReviewVerdict, report: ReviewReport, root?: string,
  settings?: ApprovalSettings,
): DesignReview => new ReviewOrchestrator().recordAgentReview(stateId, reviewer, session, verdict, report, root, settings);
export const lockReadiness = (stateId: string, session?: string, root?: string, settings?: ApprovalSettings): LockReadiness => new ReviewOrchestrator().readiness(stateId, session, root, settings);
export const changedSinceReview = (root?: string): ReviewBaselineDiff => new ReviewOrchestrator().changedSinceReview(root);
export const allowCensus = (): AllowCensus => new ReviewOrchestrator().allowCensus();
export const announceDevServer = (url: string, pid: number): void => new ReviewOrchestrator().announceDevServer(url, pid);
export const withdrawDevServer = (pid: number): void => new ReviewOrchestrator().withdrawDevServer(pid);

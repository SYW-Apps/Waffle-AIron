import * as path from 'path';
import {
  approvalRecord, captureApprovedSpecs, diffAgainstApproval, diffAgainstSpecs, type ApprovalDiff,
} from './approval.js';
import { localApprover } from './approver.js';
import { ReviewStore } from './review-store.js';
import {
  ApprovalSettingsStore,
  type ApprovalApprover, type ApprovalSettings, type ApprovalSettingsLevel, type ApprovalSettingsOverride,
} from './approval-settings.js';
import { approvalStamp, describeApprover, type ApproverIdentity } from '../models/lock.js';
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
  /** An agent reviewer's findings, one sentence each. */
  findings?: string[];
  /** ISO-8601 time of the review. */
  at: string;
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
  /** One sentence per missing piece, naming how to supply it; empty when ready. */
  missing: string[];
}

/** What changed since a human last looked at the design. */
export interface ReviewBaselineDiff {
  /** `<time> by <who>` of the baseline; absent when there is none. */
  since: string | null;
  /** Which baseline: `approval` or `lock`; null when there is none. */
  baseline: 'approval' | 'lock' | null;
  /** The specs added, changed and removed since the baseline; null when there is no baseline. */
  diff: ApprovalDiff | null;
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
    const key = settingsKey(root);
    const file = this.settingsStore.load();
    const project: ApprovalSettingsOverride | undefined = Object.entries(file.projects).find(([root]) => root === key)?.[1];
    const machine = file.machine;
    const approver = project?.approver ?? machine?.approver ?? 'human';
    const agentReview = project?.agentReview ?? machine?.agentReview ?? false;
    return {
      approver,
      approverFrom: level(project?.approver, machine?.approver),
      agentReview,
      agentReviewFrom: level(project?.agentReview, machine?.agentReview),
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
    stateId: string, reviewer: string, session: string, verdict: ReviewVerdict, findings?: string[], root?: string,
    settings?: ApprovalSettings,
  ): DesignReview {
    const inForce = settings ?? this.settings(root);
    if (!inForce.agentReview) {
      throw new CodedError(
        'AGENT_REVIEW_NOT_ENABLED',
        `AGENT_REVIEW_NOT_ENABLED: the approval settings in force ask for no agent review (agent review is off, from the ${inForce.agentReviewFrom} level); `
          + 'only the human turns it on (`wairon approval --agent-review on`, or the dev page).',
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
      ...(findings && findings.length > 0 ? { findings } : {}),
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
    const approval = human && sameIdentity(human.stateId, stateId) ? human : undefined;
    const agentReview = agent && sameIdentity(agent.stateId, stateId) ? agent : undefined;
    const bySession = agentReview !== undefined && session !== undefined && agentReview.session === session;
    const missing: string[] = [];
    if (inForce.approver === 'human' && !approval) missing.push(this.humanMissing(human));
    if (inForce.agentReview) {
      const sentence = this.agentMissing(agentReview, bySession);
      if (sentence) missing.push(sentence);
    }
    return {
      ready: missing.length === 0,
      stateId,
      settings: inForce,
      approval: approval ?? null,
      agentReview: agentReview ?? null,
      missing,
    };
  }

  /** What changed since a human last approved the design, or last locked it. */
  changedSinceReview(root?: string): ReviewBaselineDiff {
    const human = this.store.latest('human');
    const record = approvalRecord(root);
    if (!human && !record) return { since: null, baseline: null, diff: null };
    const lockTime = record ? Date.parse(record.lockedAt) || 0 : -1;
    const approvalTime = human ? Date.parse(human.at) || 0 : -1;
    if (record && (!human || lockTime >= approvalTime)) {
      const diff = diffAgainstApproval(root);
      return { since: approvalStamp(record), baseline: 'lock', diff: diff ?? null };
    }
    const approved = human as DesignReview;
    return {
      since: `${approved.at} by ${describeApprover(approved.reviewer)}`,
      baseline: 'approval',
      diff: diffAgainstSpecs(approved.specs, root),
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
  private agentMissing(review: DesignReview | undefined, bySession: boolean): string | undefined {
    if (!review) {
      return 'No agent has reviewed this design: hand the sdd-review skill to a subagent, or to a fresh session in this project, to record an approving review through sdd_review.';
    }
    if (review.verdict === 'approved') return undefined;
    const findings = review.findings && review.findings.length > 0 ? ` Its findings: ${review.findings.join(' ')}` : '';
    const own = bySession ? ' (recorded by the session asking to lock)' : '';
    return `The agent review by ${review.reviewer.id}${own} asked for changes.${findings} Fix them and ask for a new review.`;
  }
}

// approval_portal: the approval settings and reviews, forwarded to the review orchestrator.
export const approvalSettings = (root?: string): ApprovalSettings => new ReviewOrchestrator().settings(root);
export const configureApproval = (
  level: ApprovalSettingsLevel, change: ApprovalSettingsOverride, reset?: boolean, root?: string,
): ApprovalSettings => new ReviewOrchestrator().configure(level, change, reset, root);
export const approveDesign = (stateId: string, root?: string, reviewer?: ApproverIdentity): DesignReview => new ReviewOrchestrator().approve(stateId, root, reviewer);
export const recordAgentReview = (
  stateId: string, reviewer: string, session: string, verdict: ReviewVerdict, findings?: string[], root?: string,
  settings?: ApprovalSettings,
): DesignReview => new ReviewOrchestrator().recordAgentReview(stateId, reviewer, session, verdict, findings, root, settings);
export const lockReadiness = (stateId: string, session?: string, root?: string, settings?: ApprovalSettings): LockReadiness => new ReviewOrchestrator().readiness(stateId, session, root, settings);
export const changedSinceReview = (root?: string): ReviewBaselineDiff => new ReviewOrchestrator().changedSinceReview(root);
export const announceDevServer = (url: string, pid: number): void => new ReviewOrchestrator().announceDevServer(url, pid);
export const withdrawDevServer = (pid: number): void => new ReviewOrchestrator().withdrawDevServer(pid);

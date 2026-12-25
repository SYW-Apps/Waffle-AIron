import * as path from 'path';
import { files } from '../io/index.js';
import { readJsonForUpdate, replaceFile } from '../utils/fs.js';
import { withFileLock } from '../utils/file-lock.js';
import { authenticateCredential } from './auth.js';
import { authorize } from './authorization.js';
import { appendAuditEvent, effectiveAuditPolicy } from './audit.js';
import { UnauthenticatedError, ForbiddenError } from './errors.js';
import { existingProjectRoot } from './projects.js';
import * as hostCore from './adapters/core.js';
import type { ApprovalApprover, ApprovalSettings, ApprovalSettingsOverride } from '../core/approval-settings.js';
import type { FindingSeverity } from '../core/reviews.js';
import type { AuditEvent, HostConfig, Principal, PrincipalSubject } from './types.js';

// ---------------------------------------------------------------------------
// Approval Policy (sdd_host)
//
// Who approves a hosted project's design, whether an agent review comes
// first, and the review gate (the lowest severity whose open findings in the
// agent review block approval). Two components share this file:
//
//   approval_policy_store         read-through file I/O over
//                                 <dataDir>/approval-policy.json: every read parses the
//                                 file fresh, every change replaces it atomically under
//                                 the file's write lock.
//   approval_policy_orchestrator  the settings in force for a project (read by the
//                                 hosted lock and review, pre-authorized) and their
//                                 administration: a project's override (project:admin
//                                 over it, refused for a field an enforced instance
//                                 default states) and the instance default (instance
//                                 level project:admin, as the exposure policy).
//
// A hosted instance has no machine level and no per-person level: the levels are
// the project's override, the instance default and the built-in default.
// ---------------------------------------------------------------------------

/**
 * hosted_approval_default — the approval settings a hosted instance states for
 * every project on it. A field left out states nothing; `enforced` makes the
 * fields it states bind every project over the project's own override.
 */
export interface HostedApprovalDefault {
  /** Who approves before an agent may lock. */
  approver?: ApprovalApprover;
  /** Whether an approving agent review is required before the lock. */
  agentReview?: boolean;
  /** True when the fields stated here bind every project, over the project's own override. */
  enforced?: boolean;
  /** The lowest severity whose open findings in the agent review block approval (warning, error or critical). */
  reviewGate?: FindingSeverity;
  /** The review round cap (at least 1). */
  reviewRounds?: number;
}

/** hosted_approval_policy — the instance default and each project's override, keyed by hosted record id. */
export interface HostedApprovalPolicy {
  /** The instance default, when one is set. */
  instance?: HostedApprovalDefault;
  /** Each project's override by record id; a project absent has none. */
  projects: Record<string, ApprovalSettingsOverride>;
}

/** hosted_approval_policy_change — what the policy read fresh under the write lock becomes; a change that throws writes nothing. */
export type HostedApprovalPolicyChange = (policy: HostedApprovalPolicy | null) => HostedApprovalPolicy;

/**
 * hosted_approval_default.lockedBy — the fields a change would set that this
 * default enforces, by name (approver, agentReview, reviewGate, reviewRounds): what a project's
 * configuration is refused for while the default is enforced. Empty when the
 * default is not enforced or states none of the fields the change sets.
 */
export function enforcedFieldsSet(change: ApprovalSettingsOverride, held?: HostedApprovalDefault): string[] {
  if (!held || held.enforced !== true) return [];
  const locked: string[] = [];
  if (held.approver !== undefined && change.approver !== undefined) locked.push('approver');
  if (held.agentReview !== undefined && change.agentReview !== undefined) locked.push('agentReview');
  if (held.reviewGate !== undefined && change.reviewGate !== undefined) locked.push('reviewGate');
  if (held.reviewRounds !== undefined && change.reviewRounds !== undefined) locked.push('reviewRounds');
  return locked;
}

/**
 * hosted_approval_policy.resolve — the settings in force for one project, each
 * with the level it came from: per field, the instance default when it is
 * enforced and states the field (instance); else the project's override
 * (project); else the instance default (instance); else the built-in default,
 * human approval with agent review off and a review gate of error (default).
 * Never reads a machine or person level.
 */
export function resolveApprovalSettings(projectId: string, policy: HostedApprovalPolicy | null): ApprovalSettings {
  const instance = policy?.instance;
  const own = policy?.projects[projectId];
  const enforced = instance?.enforced === true;
  let approver: ApprovalApprover = 'human';
  let approverFrom: ApprovalSettings['approverFrom'] = 'default';
  if (enforced && instance?.approver !== undefined) {
    approver = instance.approver;
    approverFrom = 'instance';
  } else if (own?.approver !== undefined) {
    approver = own.approver;
    approverFrom = 'project';
  } else if (instance?.approver !== undefined) {
    approver = instance.approver;
    approverFrom = 'instance';
  }
  let agentReview = false;
  let agentReviewFrom: ApprovalSettings['agentReviewFrom'] = 'default';
  if (enforced && instance?.agentReview !== undefined) {
    agentReview = instance.agentReview;
    agentReviewFrom = 'instance';
  } else if (own?.agentReview !== undefined) {
    agentReview = own.agentReview;
    agentReviewFrom = 'project';
  } else if (instance?.agentReview !== undefined) {
    agentReview = instance.agentReview;
    agentReviewFrom = 'instance';
  }
  let reviewGate: FindingSeverity = 'error';
  let reviewGateFrom: ApprovalSettings['reviewGateFrom'] = 'default';
  if (enforced && instance?.reviewGate !== undefined) {
    reviewGate = instance.reviewGate;
    reviewGateFrom = 'instance';
  } else if (own?.reviewGate !== undefined) {
    reviewGate = own.reviewGate;
    reviewGateFrom = 'project';
  } else if (instance?.reviewGate !== undefined) {
    reviewGate = instance.reviewGate;
    reviewGateFrom = 'instance';
  }
  // The built-in default, as the built-in gate above: a review round cap of 5.
  let reviewRounds = 5;
  let reviewRoundsFrom: ApprovalSettings['reviewRoundsFrom'] = 'default';
  if (enforced && instance?.reviewRounds !== undefined) {
    reviewRounds = instance.reviewRounds;
    reviewRoundsFrom = 'instance';
  } else if (own?.reviewRounds !== undefined) {
    reviewRounds = own.reviewRounds;
    reviewRoundsFrom = 'project';
  } else if (instance?.reviewRounds !== undefined) {
    reviewRounds = instance.reviewRounds;
    reviewRoundsFrom = 'instance';
  }
  return { approver, approverFrom, agentReview, agentReviewFrom, reviewGate, reviewGateFrom, reviewRounds, reviewRoundsFrom };
}

// ── approval_policy_store ────────────────────────────────────────────────────

function policyPath(dataDir: string): string {
  return path.join(dataDir, 'approval-policy.json');
}

/** A stored approver value, or a storage error naming the file. */
function checkApprover(value: unknown, p: string): ApprovalApprover | undefined {
  if (value === undefined) return undefined;
  if (value === 'human' || value === 'agent') return value;
  throw new Error(`Malformed approval policy at ${p}: approver must be "human" or "agent".`);
}

/** A stored agentReview value, or a storage error naming the file. */
function checkAgentReview(value: unknown, p: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  throw new Error(`Malformed approval policy at ${p}: agentReview must be true or false.`);
}

/** A stored reviewGate value, or a storage error naming the file: warning, error or critical (note is never written). */
function checkReviewGate(value: unknown, p: string): FindingSeverity | undefined {
  if (value === undefined) return undefined;
  if (value === 'warning' || value === 'error' || value === 'critical') return value;
  throw new Error(`Malformed approval policy at ${p}: reviewGate must be "warning", "error" or "critical".`);
}

/** A stored reviewRounds value, or a storage error naming the file: a whole number of at least 1. */
function checkReviewRounds(value: unknown, p: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1) return value;
  throw new Error(`Malformed approval policy at ${p}: reviewRounds must be a whole number of at least 1.`);
}

/** One stored override, structurally checked. */
function checkOverride(value: unknown, p: string): ApprovalSettingsOverride {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Malformed approval policy at ${p}: a project's override must be an object.`);
  }
  const v = value as Record<string, unknown>;
  const approver = checkApprover(v.approver, p);
  const agentReview = checkAgentReview(v.agentReview, p);
  const reviewGate = checkReviewGate(v.reviewGate, p);
  const reviewRounds = checkReviewRounds(v.reviewRounds, p);
  return {
    ...(approver !== undefined ? { approver } : {}),
    ...(agentReview !== undefined ? { agentReview } : {}),
    ...(reviewGate !== undefined ? { reviewGate } : {}),
    ...(reviewRounds !== undefined ? { reviewRounds } : {}),
  };
}

/** The parsed file as a policy, or a storage error naming the file: a persisted policy is never silently dropped. */
function checkPolicy(parsed: unknown, p: string): HostedApprovalPolicy {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Malformed approval policy at ${p}: expected an object { instance?, projects }.`);
  }
  const raw = parsed as { instance?: unknown; projects?: unknown };
  const out: HostedApprovalPolicy = { projects: {} };
  if (raw.instance !== undefined) {
    if (!raw.instance || typeof raw.instance !== 'object' || Array.isArray(raw.instance)) {
      throw new Error(`Malformed approval policy at ${p}: instance must be an object.`);
    }
    const i = raw.instance as Record<string, unknown>;
    const approver = checkApprover(i.approver, p);
    const agentReview = checkAgentReview(i.agentReview, p);
    const reviewGate = checkReviewGate(i.reviewGate, p);
    const reviewRounds = checkReviewRounds(i.reviewRounds, p);
    if (i.enforced !== undefined && typeof i.enforced !== 'boolean') {
      throw new Error(`Malformed approval policy at ${p}: enforced must be true or false.`);
    }
    out.instance = {
      ...(approver !== undefined ? { approver } : {}),
      ...(agentReview !== undefined ? { agentReview } : {}),
      ...(i.enforced !== undefined ? { enforced: i.enforced as boolean } : {}),
      ...(reviewGate !== undefined ? { reviewGate } : {}),
      ...(reviewRounds !== undefined ? { reviewRounds } : {}),
    };
  }
  if (raw.projects !== undefined) {
    if (!raw.projects || typeof raw.projects !== 'object' || Array.isArray(raw.projects)) {
      throw new Error(`Malformed approval policy at ${p}: projects must be an object.`);
    }
    for (const [id, override] of Object.entries(raw.projects as Record<string, unknown>)) {
      out.projects[id] = checkOverride(override, p);
    }
  }
  return out;
}

/** approval_policy_store — read-through file I/O over approval-policy.json under the data root. */
export class ApprovalPolicyStore {
  constructor(private readonly dataDir: string) {}

  /**
   * iapproval_policy_store.load — read approval-policy.json fresh (no in-memory
   * copy). A missing file yields none; an unreadable or structurally invalid
   * file fails with a storage error naming the path.
   */
  load(): HostedApprovalPolicy | null {
    const p = policyPath(this.dataDir);
    let raw: string;
    try {
      raw = files.readText(p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error(`Cannot read approval policy at ${p}: ${(err as Error).message}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Malformed approval policy at ${p}: ${(err as Error).message}`);
    }
    return checkPolicy(parsed, p);
  }

  /**
   * iapproval_policy_store.update — under the file's write lock, read the file
   * fresh (none when absent; unreadable or malformed throws and nothing is
   * written), apply the change, replace the file atomically and release the
   * lock, also when the change throws. Answers the policy written.
   */
  update(change: HostedApprovalPolicyChange): HostedApprovalPolicy {
    const p = policyPath(this.dataDir);
    files.ensureDir(path.dirname(p));
    return withFileLock(p, () => {
      const raw = readJsonForUpdate<unknown>(p, null);
      const current = raw === null ? null : checkPolicy(raw, p);
      const before = JSON.stringify(current);
      const next = change(current);
      if (JSON.stringify(next) !== before) replaceFile(p, JSON.stringify(next, null, 2) + '\n');
      return next;
    });
  }
}

// ── approval_policy_orchestrator ─────────────────────────────────────────────

function principalSubject(principal: Principal): PrincipalSubject {
  return principal.subject ?? { userId: 'token:' + principal.tokenId, kind: 'service', issuer: 'local' };
}

/** Authenticate the caller credential or throw (401-mapping). */
function requirePrincipal(cfg: HostConfig, credential: string | null): Principal {
  const principal = authenticateCredential(cfg.dataDir, credential);
  if (!principal.authenticated) throw new UnauthenticatedError();
  return principal;
}

/** Append a redacted security-level audit event, best-effort: a failure is a server diagnostic and never fails the change. */
function tryAppendAudit(cfg: HostConfig, principal: Principal, action: string, over: Partial<AuditEvent>): void {
  const event: AuditEvent = {
    id: '',
    timestamp: '',
    level: 'security',
    category: 'approval',
    action,
    outcome: 'success',
    actor: principalSubject(principal),
    ...over,
  };
  if (principal.tokenId) event.tokenId = principal.tokenId;
  try {
    appendAuditEvent(cfg.dataDir, event, effectiveAuditPolicy(cfg));
  } catch (err) {
    console.error(`[approval-policy] audit append failed for "${action}": ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The names of the fields a change states, for the audit event. */
function fieldsOf(change: ApprovalSettingsOverride | HostedApprovalDefault): string[] {
  return Object.entries(change).filter(([, v]) => v !== undefined).map(([k]) => k);
}

/**
 * iapproval_policy_orchestrator.settings — the approval settings in force for
 * one hosted project, each with the level it came from. Pre-authorized: its
 * callers authorize first; nothing here authenticates. Read fresh on every call.
 */
export function settings(cfg: HostConfig, projectId: string): ApprovalSettings {
  // Steps 1-4: the local development server serves one checkout: its settings are the project's own,
  // the ones `wairon approval` and the dev page set for it, never the dev instance's default policy.
  if (cfg.devMode === true) {
    const root = existingProjectRoot(cfg.dataDir, projectId);
    if (root) return hostCore.approvalSettings(root);
  }
  // Step 5: the stored policy, fresh; an absent file is the empty policy.
  const policy = new ApprovalPolicyStore(cfg.dataDir).load();
  // Steps 6-7: resolved per field.
  return resolveApprovalSettings(projectId, policy);
}

/**
 * iapproval_policy_orchestrator.settingsFor — the settings in force for a
 * project, for a caller who may read it (project:read over the project). A
 * read; not audited.
 */
export function settingsFor(cfg: HostConfig, credential: string | null, projectId: string): ApprovalSettings {
  // Step 1.
  const principal = requirePrincipal(cfg, credential);
  // Steps 2-4.
  if (authorize(cfg.dataDir, principal, 'project:read', 'project', projectId).value !== 'yes') {
    throw new ForbiddenError('reading the approval settings requires project:read over the project');
  }
  // Steps 5-6: the settings in force, as settings answers them (the checkout's own on the local development server).
  return settings(cfg, projectId);
}

/** The project's override after a change: dropped first on reset, then the fields the change states merged in. */
function changedOverride(held: ApprovalSettingsOverride | undefined, change: ApprovalSettingsOverride, reset?: boolean): ApprovalSettingsOverride {
  const next: ApprovalSettingsOverride = reset ? {} : { ...(held ?? {}) };
  if (change.approver !== undefined) next.approver = change.approver;
  if (change.agentReview !== undefined) next.agentReview = change.agentReview;
  if (change.reviewGate !== undefined) next.reviewGate = change.reviewGate;
  if (change.reviewRounds !== undefined) next.reviewRounds = change.reviewRounds;
  return next;
}

/**
 * Refuse a change that sets the review gate to note, or the review round cap below 1, writing nothing: a gate
 * of note would block approval on wording, and the cap is a whole number of rounds.
 */
function refuseNoteGate(change: { reviewGate?: unknown; reviewRounds?: unknown }): void {
  if (change.reviewRounds !== undefined
    && !(typeof change.reviewRounds === 'number' && Number.isInteger(change.reviewRounds) && change.reviewRounds >= 1)) {
    throw new Error('the review round cap is a whole number of rounds, at least 1. Nothing was written.');
  }
  if (change.reviewGate === undefined) return;
  if (change.reviewGate === 'note') {
    throw new Error('the review gate is warning, error or critical: a gate of note would block approval on wording. Nothing was written.');
  }
  if (change.reviewGate !== 'warning' && change.reviewGate !== 'error' && change.reviewGate !== 'critical') {
    throw new Error('the review gate is warning, error or critical. Nothing was written.');
  }
}

/**
 * iapproval_policy_orchestrator.configureProject — change a project's own
 * override (project:admin over the project). A change that sets a field the
 * enforced instance default states is refused, naming it. With reset the
 * override is dropped first. Persists through the store, audits at security
 * level, and answers the settings now in force.
 */
export function configureProject(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
  change: ApprovalSettingsOverride,
  reset?: boolean,
): ApprovalSettings {
  // Step 1.
  const principal = requirePrincipal(cfg, credential);
  // Steps 2-4.
  if (authorize(cfg.dataDir, principal, 'project:admin', 'project', projectId).value !== 'yes') {
    throw new ForbiddenError('changing the approval settings requires project:admin over the project');
  }
  // Steps 5-6: a gate of note is refused, writing nothing.
  refuseNoteGate(change);
  let now: ApprovalSettings;
  // Step 7: the local development server's settings are the checkout's own.
  if (cfg.devMode === true) {
    // Steps 8-10: the write is the one `wairon approval` makes for the project, and the answer is what
    // every reader there (the dev page, the lifecycle, the checkout's own CLI) reads back.
    const root = existingProjectRoot(cfg.dataDir, projectId);
    if (!root) throw new Error(`Unknown project "${projectId}".`);
    now = hostCore.configureApproval('project', change, reset, root);
  } else {
    now = configureHosted(cfg, projectId, change, reset);
  }
  // Steps 15-18.
  tryAppendAudit(cfg, principal, 'approval.settings.changed', {
    target: projectId,
    projectId,
    metadata: JSON.stringify({ fields: fieldsOf(change), reset: reset === true, ...(cfg.devMode === true ? { level: 'checkout' } : {}) }),
  });
  // Step 19.
  return now;
}

/** Steps 11-14 of configureProject: the hosted policy's write. */
function configureHosted(cfg: HostConfig, projectId: string, change: ApprovalSettingsOverride, reset?: boolean): ApprovalSettings {
  // Steps 11-12: a hosted server shows no desktop notification, so notify is a local setting only.
  if ((change as { notify?: unknown }).notify !== undefined) {
    throw new Error('notify is a local setting: a hosted server shows no desktop notification (`wairon approval --notify` on your own machine). Nothing was written.');
  }
  // Step 13: runs under the store's lock, so the enforced check and the write see one policy.
  const written = new ApprovalPolicyStore(cfg.dataDir).update((policy) => {
    const locked = enforcedFieldsSet(change, policy?.instance);
    if (locked.length > 0) {
      throw new ForbiddenError(
        `the instance approval default is enforced for ${locked.join(', ')}: a project cannot set it. Nothing was written.`,
      );
    }
    const projects = { ...(policy?.projects ?? {}) };
    const next = changedOverride(projects[projectId], change, reset);
    if (Object.keys(next).length === 0) delete projects[projectId];
    else projects[projectId] = next;
    return { ...(policy?.instance !== undefined ? { instance: policy.instance } : {}), projects };
  });
  // Step 14.
  return resolveApprovalSettings(projectId, written);
}

/** The empty default, for a reader of an instance that has none. */
function emptyDefault(): HostedApprovalDefault {
  return {};
}

/**
 * iapproval_policy_orchestrator.getInstance — the instance default, for an
 * instance administrator (instance-level project:admin). A read; not audited.
 */
export function getInstance(cfg: HostConfig, credential: string | null): HostedApprovalDefault {
  // Steps 1-4.
  requireInstanceAdmin(cfg, credential);
  // Steps 5-6.
  return new ApprovalPolicyStore(cfg.dataDir).load()?.instance ?? emptyDefault();
}

/** The caller, once authenticated and holding instance-level project:admin (as the exposure policy). */
function requireInstanceAdmin(cfg: HostConfig, credential: string | null): Principal {
  const principal = requirePrincipal(cfg, credential);
  if (authorize(cfg.dataDir, principal, 'project:admin', 'instance', '').value !== 'yes') {
    throw new ForbiddenError('the instance approval default requires instance-level project:admin');
  }
  return principal;
}

/**
 * iapproval_policy_orchestrator.configureInstance — change the instance default
 * (instance-level project:admin). With reset the stored default is dropped
 * first; a field left out keeps its stored value. Persists through the store,
 * audits at security level, and answers the default now stored.
 */
export function configureInstance(
  cfg: HostConfig,
  credential: string | null,
  change: HostedApprovalDefault,
  reset?: boolean,
): HostedApprovalDefault {
  // Steps 1-4.
  const principal = requireInstanceAdmin(cfg, credential);
  // Steps 5-6: the local development server reads no instance default (its settings are the checkout's
  // own), so a write there would answer what holds nowhere: refused, naming where the settings live.
  // Read-only of the policy: nothing is written.
  if (cfg.devMode === true) {
    throw new Error('the local development server has no instance approval default: its settings are the checkout\'s own — set them with `wairon approval` (`--machine` for every project on this machine) or the dev page. Nothing was written.');
  }
  // Steps 7-8: a gate of note is refused, writing nothing.
  refuseNoteGate(change);
  // Step 9.
  const written = new ApprovalPolicyStore(cfg.dataDir).update((policy) => {
    const next: HostedApprovalDefault = reset ? {} : { ...(policy?.instance ?? {}) };
    if (change.approver !== undefined) next.approver = change.approver;
    if (change.agentReview !== undefined) next.agentReview = change.agentReview;
    if (change.enforced !== undefined) next.enforced = change.enforced;
    if (change.reviewGate !== undefined) next.reviewGate = change.reviewGate;
    if (change.reviewRounds !== undefined) next.reviewRounds = change.reviewRounds;
    const projects = policy?.projects ?? {};
    return Object.keys(next).length === 0 ? { projects } : { instance: next, projects };
  });
  // Steps 8-11.
  tryAppendAudit(cfg, principal, 'approval.default.changed', {
    target: 'approval-policy',
    metadata: JSON.stringify({ fields: fieldsOf(change), reset: reset === true }),
  });
  // Step 12.
  return written.instance ?? emptyDefault();
}

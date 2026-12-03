import { authenticateCredential } from './auth.js';
import {
  createApprovalRequest,
  decideApprovalRequest,
  getApprovalRequestById,
  listApprovalRequests,
  markApprovalCompleted,
  cancelApprovalRequest,
  withdrawApprovalRequest,
  expirePendingApprovals,
} from './approvals.js';
import { appendAuditEvent, effectiveAuditPolicy } from './audit.js';
import { UnauthenticatedError, ForbiddenError } from './errors.js';
import * as hostedLock from './hosted-lock.js';
import type { ApproverIdentity } from '../models/lock.js';
import type { LockRecord } from '../core/lockfile.js';
import { evaluateInitRequest, executeApprovedInit } from './policy.js';
import { impactHeadline } from '../models/pack-impact.js';
import { isValidProjectId, invalidProjectIdProblem, listProjectRecords, existingProjectRoot } from './projects.js';
import { authorize, visibleScopes, isInstanceAdmin, actionableProjectIds, resolveFamilyReach } from './authorization.js';
import { describeDecision, approver } from './types.js';
import type {
  ApprovalRequest,
  ApprovalDecision,
  AuditEvent,
  AuditLevel,
  GovernedProjectCreation,
  HostConfig,
  Principal,
  PrincipalSubject,
  ProjectActionOutcome,
  ProjectInitRequest,
} from './types.js';

// ---------------------------------------------------------------------------
// Project Lifecycle Orchestrator (sdd_host)
//
// EXECUTE-PRIMARY project lifecycle actions — initialize / lock —
// requested over MCP, CLI, or UI. The action is the caller's normal intent;
// an approval request is the EXCEPTION added for separation of duties. Every
// method authenticates the caller credential (via authentication) and
// resolves their permission through the authorization seam, then acts on the
// resolved value:
//   yes      → execute directly through the pre-authorized entry points
//              (project:init through the policy orchestrator's
//              executeApprovedInit; project:lock through the hosted lock's
//              execute) and
//              return a completed ProjectActionOutcome.
//   approval → create a pending ApprovalRequest and return a pending-approval
//              outcome; deciding it AUTO-EXECUTES the action.
//   no       → Forbidden (403).
//
// A caller whose own permission is yes executes directly and never enters the
// approval path, so the self-approval guard cannot deadlock a single-admin
// instance.
//
// Exported as plain functions in the same house shape as identity.ts
// (cfg, credential, …). Every audit append is best-effort: an append failure is
// recorded as a server diagnostic and never fails the primary action. A
// project-init request is validated structurally and then evaluated against the
// active instance pack policy — an enforcing ('block') policy rejects a
// non-compliant request immediately, while warn/auto_reconcile findings ride
// the summary.
// ---------------------------------------------------------------------------

/** Approval requests default to a 7-day pending window: long enough for an
 *  out-of-band human decision, short enough that a stale request cannot linger
 *  indefinitely. HostConfig-driven overrides are a later phase. */
const DEFAULT_APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The capability that authorizes deciding/listing/viewing approval requests.
 *  Resolved hierarchically: an instance-level value decides everywhere, a
 *  unit-scoped value decides within its subtree's projects. */
const APPROVAL_DECIDE_CAPABILITY = 'approval:decide';
/** The capability that lets a caller lock a project. The legacy
 *  `mcp:write` / `lock:create` / `promote:mark-ready` permissions all map here. */
const PROJECT_WRITE_CAPABILITY = 'project:write';
/** The capability that lets a caller initialize a project into a unit. */
const PROJECT_CREATE_CAPABILITY = 'project:create';

/** awaitApproval long-poll bounds: the server re-reads the request every
 *  POLL_INTERVAL_MS until it leaves pending or the (clamped) timeout elapses. */
const AWAIT_POLL_INTERVAL_MS = 500;
const AWAIT_MAX_TIMEOUT_S = 300;

// ── authorization ────────────────────────────────────────────────────────────
//
// Every decision resolves through permission rules (authorization.ts).
// isInstanceAdmin is imported rather than re-implemented: the previous local
// copy had to be kept "in lockstep" with three other copies by hand, which is
// exactly how the model drifted.

/**
 * True when the caller may decide/view an approval for a request's project.
 *
 * Fails CLOSED on a request with no projectId (e.g. a project:init whose target
 * does not exist yet): only an instance-admin may decide those, because there is
 * no scope to resolve a delegated permission against.
 */
function canDecideFor(cfg: HostConfig, principal: Principal, projectId?: string): boolean {
  if (isInstanceAdmin(principal)) return true;
  if (!projectId) return false;
  return authorize(cfg.dataDir, principal, APPROVAL_DECIDE_CAPABILITY, 'project', projectId).value === 'yes';
}

// ── subject / audit helpers (mirrored from identity.ts) ─────────────────────

/** The stable subject for a principal: the resolved subject, or — when a legacy
 *  master/token credential carries none — a synthesized service identity keyed by
 *  the credential's token id. Used for requestedBy, audit actor, and requester
 *  identity comparisons, so all three agree. */
function principalSubject(principal: Principal): PrincipalSubject {
  return (
    principal.subject ?? {
      userId: 'token:' + principal.tokenId,
      kind: 'service',
      issuer: 'local',
    }
  );
}

/** True when `principal` is the original requester of `req`: a matching resolved
 *  subject (falling back to the synthesized token subject), or the same requesting
 *  token id. Backs both status visibility and the self-approval rejection. */
function isOriginalRequester(principal: Principal, req: ApprovalRequest): boolean {
  const subjectMatch = principalSubject(principal).userId === req.requestedBy.userId;
  const tokenMatch =
    !!principal.tokenId && !!req.requestedTokenId && principal.tokenId === req.requestedTokenId;
  return subjectMatch || tokenMatch;
}

function buildAuditEvent(
  principal: Principal,
  action: string,
  level: AuditLevel,
  over: Partial<AuditEvent> = {},
): AuditEvent {
  const event: AuditEvent = {
    id: '',
    timestamp: '',
    level,
    category: 'approval',
    action,
    outcome: 'success',
    actor: principalSubject(principal),
    ...over,
  };
  if (principal.tokenId) event.tokenId = principal.tokenId;
  return event;
}

/** Append a redacted audit event, best-effort: a failure is recorded as a server
 *  diagnostic and swallowed so an append can never fail the primary action. */
function tryAppendAudit(cfg: HostConfig, event: AuditEvent): void {
  try {
    appendAuditEvent(cfg.dataDir, event, effectiveAuditPolicy(cfg));
  } catch (err) {
    // Server diagnostic (audit appends are best-effort by invariant).
    console.error(
      `[projectlifecycle] audit append failed for "${event.action}": ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
}

/** Authenticate the caller credential or throw (401-mapping). */
function requirePrincipal(cfg: HostConfig, credential: string | null): Principal {
  const principal = authenticateCredential(cfg.dataDir, credential);
  if (!principal.authenticated) throw new UnauthenticatedError();
  return principal;
}

/** Build a pending ApprovalRequest with the shared requester/expiry metadata.
 *  The repository stamps the real id, createdAt, and pending status on create;
 *  the placeholder id/createdAt here are overwritten. */
function buildPendingRequest(
  principal: Principal,
  kind: string,
  summary: string,
  projectId: string,
  extra: Partial<ApprovalRequest> = {},
): ApprovalRequest {
  const request: ApprovalRequest = {
    id: '',
    kind,
    status: 'pending',
    requestedBy: principalSubject(principal),
    projectId,
    summary,
    createdAt: '',
    expiresAt: new Date(Date.now() + DEFAULT_APPROVAL_TTL_MS).toISOString(),
    ...extra,
  };
  if (principal.tokenId) request.requestedTokenId = principal.tokenId;
  return request;
}

/** Create the pending request, audit its creation, and shape the pending-approval
 *  outcome — the shared "approval exception" tail of every lifecycle action. */
function createPendingOutcome(
  cfg: HostConfig,
  principal: Principal,
  pending: ApprovalRequest,
  action: ProjectActionOutcome['action'],
): ProjectActionOutcome {
  const created = createApprovalRequest(cfg.dataDir, pending);
  tryAppendAudit(
    cfg,
    buildAuditEvent(principal, 'approval.request.created', 'info', {
      target: created.id,
      projectId: created.projectId,
    }),
  );
  return {
    status: 'pending-approval',
    action,
    summary: `Approval required: request ${created.id} submitted and awaiting a decision.`,
    approval: created,
  };
}

// ── orchestrator methods ─────────────────────────────────────────────────────

/**
 * EXECUTE-PRIMARY project initialization. Authenticate the caller, validate the
 * ProjectInitRequest structurally (id shape per the project-id rules
 * createProject enforces, non-collision, and the REQUIRED ownerUnitId — every
 * project is placed at creation so permission rules can always see it),
 * then evaluate it against the active instance pack policy via the policy
 * orchestrator's pre-authorized evaluation: an enforcing ('block') policy
 * rejects a non-compliant request immediately with actionable findings, while
 * warn/auto_reconcile findings ride the summary. Resolve the caller's
 * project:create permission over the owner unit:
 *   yes      → initialize directly via executeApprovedInit → completed outcome.
 *   approval → create a pending project:init ApprovalRequest → pending outcome.
 *   no       → Forbidden.
 */
export function initializeProject(
  cfg: HostConfig,
  credential: string | null,
  request: ProjectInitRequest,
): ProjectActionOutcome {
  const principal = requirePrincipal(cfg, credential);

  // Structural validation: id shape, non-collision, and the required owner unit.
  if (!isValidProjectId(request.id)) {
    throw new Error(
      `Invalid project id "${request.id}": ${invalidProjectIdProblem(request.id)}.`,
    );
  }
  if (listProjectRecords(cfg.dataDir).some((p) => p.id === request.id)) {
    throw new Error(`Project "${request.id}" already exists.`);
  }
  if (!request.ownerUnitId) {
    throw new Error(
      'ProjectInitRequest.ownerUnitId is required — every project is placed in an organization unit at creation. ' +
        'A fresh instance must create its first organization unit before initializing projects.',
    );
  }

  // Evaluate the request against the active instance pack policy through the
  // policy orchestrator's pre-authorized entry (the caller is already
  // authenticated). An enforcing policy rejects a non-compliant request up
  // front; findings are surfaced so the agent learns WHY.
  const evaluation = evaluateInitRequest(cfg, request);
  if (evaluation.mode === 'block' && !evaluation.compliant) {
    throw new ForbiddenError(`Policy violation: ${evaluation.messages.join(' ')}`);
  }

  let summary =
    `Initialize project ${request.id}` +
    (request.displayName ? ` (${request.displayName})` : '');
  // Warn/auto_reconcile findings ride the summary (and, on the approval path,
  // reach the human approver).
  if (!evaluation.compliant && evaluation.messages.length > 0) {
    summary += ` [policy findings: ${evaluation.messages.join(' ')}]`;
  }

  // Resolve project:create over the REQUIRED owner unit: yes executes, no
  // forbids, approval creates the request.
  const effective = authorize(cfg.dataDir, principal, PROJECT_CREATE_CAPABILITY, 'unit', request.ownerUnitId);
  switch (effective.value) {
    case 'yes': {
      const creation = executeApprovedInit(cfg, request);
      const rec = creation.record;
      tryAppendAudit(
        cfg,
        buildAuditEvent(principal, 'lifecycle.completed', 'info', {
          target: rec.id,
          projectId: rec.id,
          metadata: JSON.stringify({ kind: 'project:init' }),
        }),
      );
      // A completed outcome carrying the creation: the record and the impact of
      // every pack and of the governing-profile step the unattended init applied.
      return {
        status: 'completed',
        action: 'project:init',
        summary: `Initialized project "${rec.id}" under the active pack policy.`,
        creation,
      };
    }
    case 'no':
      throw new ForbiddenError('caller may not initialize a project in this organization unit');
    default: {
      // Approval is the exception: payload is the request itself — a
      // ProjectInitRequest carries no secrets by construction (profileSelection
      // is opaque config, not credentials).
      const pending = buildPendingRequest(principal, 'project:init', summary, request.id, {
        payloadType: 'ProjectInitRequest',
        payload: JSON.stringify(request),
      });
      return createPendingOutcome(cfg, principal, pending, 'project:init');
    }
  }
}

/** The identity a lock records: the subject's own approver, or the instance master credential when the credential resolved no subject. */
function approverOf(subject?: PrincipalSubject): ApproverIdentity {
  return subject ? approver(subject) : { id: 'master', name: 'instance master credential', source: 'hosted' as const };
}

/**
 * Project lock — the project's approval. A caller whose approval:decide over
 * the project's OWN record is yes locks directly via the admin plane's
 * pre-authorized hostedLock.execute (completed outcome carrying the lock
 * record); a caller who may write the project (or holds approval:decide as
 * approval) creates a pending project:lock request someone else decides;
 * anyone else is forbidden. Since
 * stage 7 a member is a record of its own, so locking a member is locking its
 * record: no qualifier exists.
 */
export function lockProject(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
): ProjectActionOutcome {
  return lifecycleAction(cfg, credential, projectId, {
    action: 'project:lock',
    verb: 'Lock',
    noun: 'lock',
    execute: (who) => {
      const lock = hostedLock.execute(cfg, projectId, who).record;
      return {
        status: 'completed',
        action: 'project:lock',
        summary: `Locked project "${projectId}" (status: ${lock.status}). ${codeBesideClaim(lock)}.`,
        lock,
      };
    },
  });
}

/**
 * The line a hosted lock outcome states beside its claim: the code-conformance
 * findings the lock recorded (`code`) with the analyzer that produced them.
 * They never refuse the lock — CI enforces code conformance, not the lock.
 */
function codeBesideClaim(lock: LockRecord): string {
  if (!lock.code) return 'code: no code analysis recorded';
  return `code: ${lock.code.errors} errors recorded beside the claim (${lock.code.warnings} warnings; `
    + `analyzer ${lock.code.analyzer.validatorVersion}, grade ${lock.code.analyzer.grade})`;
}

/** Shared body for the gated lifecycle actions. A lock is the project's
 *  APPROVAL, so it is decided by approval:decide over the project's own
 *  record, never by the right to edit it:
 *    approval:decide yes → execute through the supplied pre-authorized entry,
 *      the caller recorded as the approver;
 *    otherwise, a caller who may write the project (project:write yes or
 *      approval at the project rung) or whose approval:decide resolves to
 *      approval → create the pending request someone else decides;
 *    anyone else → Forbidden.
 *  The REQUEST path pins the approval identity of the project's tree
 *  (approvalId), so the approved execution refuses a tree that moved since;
 *  the record id alone confines it. */
function lifecycleAction(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
  opts: {
    action: 'project:lock';
    verb: string;
    noun: string;
    execute: (who: ApproverIdentity) => ProjectActionOutcome;
  },
): ProjectActionOutcome {
  const principal = requirePrincipal(cfg, credential);

  // Steps 2-3: resolve approval:decide over the project through permission
  // rules (the leaf->root walk: project, its unit subtree, the instance
  // default — so nobody reaches across tenants). Only a yes approves.
  const decide = authorize(cfg.dataDir, principal, APPROVAL_DECIDE_CAPABILITY, 'project', projectId);
  if (decide.value === 'yes') {
    // Steps 4-6: the pre-authorized entries validate existence themselves (Unknown project).
    const outcome = opts.execute(approverOf(principal.subject));
    tryAppendAudit(
      cfg,
      buildAuditEvent(principal, 'lifecycle.completed', 'security', {
        target: projectId,
        projectId,
        metadata: JSON.stringify({ kind: opts.action }),
      }),
    );
    return outcome;
  }

  // Steps 7-9: anyone else may only REQUEST the lock, and only when they may
  // write the project at its rung (a subsystem's yes never reaches a
  // whole-tree action) or hold approval:decide as approval.
  const write = authorize(cfg.dataDir, principal, PROJECT_WRITE_CAPABILITY, 'project', projectId);
  if (write.value === 'no' && decide.value !== 'approval') {
    throw new ForbiddenError(
      `caller may not ${opts.noun} this project: approving it needs approval:decide over the project, `
        + `and requesting the ${opts.noun} for someone else to approve needs project:write over it `
        + `(project:write decided at ${describeDecision(write)})`,
    );
  }
  // Steps 10-12: a lock signs the whole tree — nobody requests a signature
  // over a subsystem they may not change.
  if (write.value !== 'no') refuseDeniedSubsystems(cfg, principal, projectId);
  if (!existingProjectRoot(cfg.dataDir, projectId)) {
    throw new Error(`Unknown project "${projectId}".`);
  }
  // Step 13: a tree with validation errors is refused here, before any request
  // exists: the approved lock would refuse it, so nobody is asked to approve it.
  hostedLock.assertApprovable(cfg, projectId);
  // Steps 14-17: pin the design the request is about: the approved execution
  // refuses a tree whose approval identity moved after this moment. No qualifier is
  // recorded — the record id (a member's own) confines the request.
  const approvalId = hostedLock.identity(cfg, projectId);
  // Steps 15-17: a caller who already holds a pending lock request for this very
  // design is handed that request back, not a second one; nothing new happened,
  // so nothing is audited.
  const existing = listApprovalRequests(cfg.dataDir, 'pending', projectId, principalSubject(principal).userId, opts.action)
    .find((r) => r.approvalId === approvalId);
  if (existing) {
    return {
      status: 'pending-approval',
      action: opts.action,
      summary: `Approval required: request ${existing.id} is already pending for this design and awaiting a decision.`,
      approval: existing,
    };
  }
  const pending = buildPendingRequest(
    principal,
    opts.action,
    `${opts.verb} project ${projectId}`,
    projectId,
    { approvalId },
  );
  return createPendingOutcome(cfg, principal, pending, opts.action);
}

/**
 * A pending project:lock request recording an approvalId that differs from its
 * project's approval identity now can never be approved: cancel it through the
 * repository's atomic withdraw, recording why, and return it as it now stands.
 * A request found no longer pending at that moment is simply read again. Null
 * when the request is not such a request or its design has not moved.
 */
function cancelIfDesignMoved(cfg: HostConfig, req: ApprovalRequest): ApprovalRequest | null {
  if (req.status !== 'pending' || req.kind !== 'project:lock' || !req.approvalId || !req.projectId) return null;
  let now: string;
  try {
    now = hostedLock.identity(cfg, req.projectId);
  } catch {
    return null; // a tree that cannot be read now is not proof the design moved
  }
  if (now === req.approvalId) return null;
  const reason = `the design changed since it was requested (requested ${req.approvalId}, now ${now}); `
    + 'request the lock again';
  try {
    return withdrawApprovalRequest(cfg.dataDir, req.id, reason);
  } catch {
    return getApprovalRequestById(cfg.dataDir, req.id) ?? null;
  }
}

/**
 * Refuse a whole-tree write (a lock) when a subsystem rule denies the caller
 * write on any subsystem of the project, naming each subsystem and the rung
 * that decided it. With no subsystem settings nothing is refused.
 */
function refuseDeniedSubsystems(cfg: HostConfig, principal: Principal, projectId: string): void {
  const denied = resolveFamilyReach(cfg.dataDir, principal, [projectId]).subsystems
    .filter((s) => s.projectId === projectId && s.permission.value === 'no');
  if (denied.length === 0) return;
  throw new ForbiddenError(
    'a lock signs the whole tree, and the caller may not change these subsystems: '
    + denied.map((s) => `${s.subsystemId} (decided by ${describeDecision(s.permission)})`).join(', '),
  );
}

/**
 * The requester withdraws their own PENDING approval request: authenticate the
 * caller, lazily expire overdue pending requests, require the caller to be the
 * original requester (an approver decides, never withdraws), then move the
 * request to cancelled in one atomic write that only succeeds while it is still
 * pending. Its executionSummary states it was withdrawn by the requester (and
 * their reason when given); nothing is executed. Audit at security level.
 */
export function withdrawRequest(
  cfg: HostConfig,
  credential: string | null,
  requestId: string,
  reason?: string,
): ApprovalRequest {
  const principal = requirePrincipal(cfg, credential);
  expirePendingApprovals(cfg.dataDir, new Date().toISOString());

  const req = getApprovalRequestById(cfg.dataDir, requestId);
  if (!req) throw new Error(`Approval request "${requestId}" not found.`);
  if (!isOriginalRequester(principal, req)) {
    throw new ForbiddenError('Forbidden - only the original requester may withdraw this request');
  }

  const summary = reason ? `withdrawn by the requester: ${reason}` : 'withdrawn by the requester';
  const withdrawn = withdrawApprovalRequest(cfg.dataDir, req.id, summary);

  tryAppendAudit(
    cfg,
    buildAuditEvent(principal, 'approval.withdrawn', 'security', {
      target: withdrawn.id,
      projectId: withdrawn.projectId,
    }),
  );
  return withdrawn;
}

/**
 * Authenticate the caller, lazily expire overdue pending requests first, look up
 * the request by id (not-found error when absent), and return it only to its
 * original requester (matching subject or requesting token id) or to a caller
 * whose RESOLVED approval:decide scope covers the request's project — the same
 * point-check decideRequest applies, so view authority equals decide authority.
 * Unrelated callers are denied. Read — no audit event.
 */
export function getApprovalStatus(
  cfg: HostConfig,
  credential: string | null,
  requestId: string,
): ApprovalRequest {
  const principal = requirePrincipal(cfg, credential);
  expirePendingApprovals(cfg.dataDir, new Date().toISOString());

  let req = getApprovalRequestById(cfg.dataDir, requestId);
  if (!req) throw new Error(`Approval request "${requestId}" not found.`);
  req = cancelIfDesignMoved(cfg, req) ?? req;

  // Visible to the original requester, or to a caller whose resolved
  // approval:decide scope permits the request's project (a request with no
  // projectId is visible only to a super-admin — permits fails closed). A flat
  // instance-permission check would let a unit-scoped '*'+orgUnitId grant view
  // ANY tenant's requests.
  if (!isOriginalRequester(principal, req) && !canDecideFor(cfg, principal, req.projectId)) {
    throw new ForbiddenError('caller may not view this approval request');
  }
  return req;
}

/**
 * Authenticate the caller, authorize by the resolved approval:decide permission
 * (or instance-admin), lazily expire overdue pending requests first, then list
 * the pending approval requests, optionally narrowed to one project. Read — no
 * audit event.
 */
export function listPendingRequests(
  cfg: HostConfig,
  credential: string | null,
  projectId?: string,
): ApprovalRequest[] {
  const principal = requirePrincipal(cfg, credential);
  const admin = isInstanceAdmin(principal);
  const decidable = admin
    ? []
    : actionableProjectIds(visibleScopes(cfg.dataDir, principal, APPROVAL_DECIDE_CAPABILITY));
  if (!admin && decidable.length === 0) {
    throw new ForbiddenError('deciding approvals requires approval:decide over at least one project');
  }
  expirePendingApprovals(cfg.dataDir, new Date().toISOString());
  // A lock request whose design moved is cancelled (and so dropped); one found
  // no longer pending at that moment is dropped as well.
  const pending = listApprovalRequests(cfg.dataDir, 'pending', projectId)
    .filter((r) => cancelIfDesignMoved(cfg, r) === null);
  if (admin) return pending;
  // Filter to requests whose project the caller may decide (honoring any optional
  // project narrowing already applied above). A request with no projectId is
  // instance-admin-only, so it is excluded here — fail closed.
  const inScope = new Set(decidable);
  return pending.filter((r) => r.projectId !== undefined && inScope.has(r.projectId));
}

/**
 * Authenticate the caller, authorize by the resolved approval:decide permission
 * over the request's project, look up the request (not-found when absent), derive
 * the decided-by identity from the AUTHENTICATED caller (the client-supplied
 * decidedBy is never trusted and is overwritten), reject self-approval (the
 * caller is the original requester — a yes-permission caller executes directly
 * and never enters the approval path, so this guard cannot deadlock), record the
 * approval/denial through the repository, then AUTO-EXECUTE an approved request
 * immediately through the pre-authorized entry points and mark it completed.
 * Audits at security level (best-effort) and returns the request in its final
 * state (completed after a successful auto-execution). An execution failure
 * propagates and leaves the approval APPROVED, not completed — retryable via
 * executeApprovedRequest.
 */
export function decideRequest(
  cfg: HostConfig,
  credential: string | null,
  decision: ApprovalDecision,
): ApprovalRequest {
  const principal = requirePrincipal(cfg, credential);

  const req = getApprovalRequestById(cfg.dataDir, decision.requestId);
  if (!req) throw new Error(`Approval request "${decision.requestId}" not found.`);

  // Point-check: the caller must hold approval:decide over the request's project.
  // A request with no projectId (e.g. a project:init whose target does not exist
  // yet) is decidable only by an instance-admin — canDecideFor fails closed.
  if (!canDecideFor(cfg, principal, req.projectId)) {
    throw new ForbiddenError("deciding this approval requires approval:decide over the request's project");
  }

  // Self-approval rejection: the decided-by identity is ALWAYS the authenticated
  // caller — never the client-supplied value — so a requester cannot approve their
  // own request even by forging decidedBy.
  if (isOriginalRequester(principal, req)) {
    throw new ForbiddenError('self-approval is not permitted');
  }

  const effective: ApprovalDecision = {
    ...decision,
    decidedBy: principalSubject(principal), // server-authoritative; client value ignored
    decidedAt: new Date().toISOString(), // decision happens now, server-side
  };
  const decided = decideApprovalRequest(cfg.dataDir, effective);

  // Approved = done: auto-execute through the pre-authorized entry points and
  // mark completed, so the requester's awaitApproval resolves to a finished
  // action. An execution failure propagates AFTER the decision was durably
  // recorded — the approval stays approved (not completed) and is retryable via
  // executeApprovedRequest.
  let final = decided;
  if (decided.status === 'approved') {
    const executed = executeApproved(cfg, decided);
    // A project:init records what it applied on the approval as its executionSummary.
    markApprovalCompleted(cfg.dataDir, decided.id, executed.executionSummary);
    final = getApprovalRequestById(cfg.dataDir, decided.id) ?? decided;
  }

  tryAppendAudit(
    cfg,
    buildAuditEvent(principal, 'approval.decided', 'security', {
      target: decided.id,
      projectId: decided.projectId,
      metadata: JSON.stringify({ approved: decision.approved, autoExecuted: decided.status === 'approved' }),
    }),
  );

  return final;
}

/** What an executed approval did: the human-readable outcome and, for a
 *  project:init, the summary of what the unattended init applied. */
interface ApprovedExecution {
  outcome: string;
  executionSummary?: string;
}

/** An executed project:init's GovernedProjectCreation as an approval's
 *  executionSummary: one headline per pack the policy applied and one for the
 *  governing-profile step. The full impacts are in the project.init.policy audit. */
function executionSummaryOf(creation: GovernedProjectCreation): string {
  const lines = creation.packImpacts.map((impact) => `Applied pack ${impactHeadline(impact)}`);
  if (creation.profileImpact) lines.push(`Governing profile — ${impactHeadline(creation.profileImpact)}`);
  return lines.length > 0 ? lines.join('\n') : 'The instance policy applied no pack and no governing profile.';
}

/** Dispatch an APPROVED request to its pre-authorized execution entry point by
 *  kind, returning the human-readable outcome (and, for a project:init, the
 *  executionSummary of what it applied). Shared by decideRequest's
 *  auto-execution and the manual executeApprovedRequest retry path. */
function executeApproved(cfg: HostConfig, req: ApprovalRequest): ApprovedExecution {
  switch (req.kind) {
    case 'project:init': {
      if (!req.payload) {
        throw new Error(`Approved project:init request "${req.id}" is missing its payload.`);
      }
      // Execute through the policy orchestrator's pre-authorized entry (the request
      // was already authorized by the approval decision). executeApprovedInit
      // RE-EVALUATES the active policy at execution time (it may have changed since
      // the request) and applies the policy's required/default packs plus the
      // request's own profile selection — so an init approved under a permissive
      // policy still fails here if the policy has since flipped to enforcing.
      const init = JSON.parse(req.payload) as ProjectInitRequest;
      const creation = executeApprovedInit(cfg, init);
      return {
        outcome: `Initialized project "${creation.record.id}" under the active pack policy.`,
        executionSummary: executionSummaryOf(creation),
      };
    }
    case 'project:lock': {
      // A lock request carries no payload. One that does recorded the member-qualifier
      // scope an older major used (the instance upgrade closes those): refuse it rather than
      // execute it on the record it names, which would widen the scope its requester was
      // confined to.
      if (req.payload) {
        throw new Error(
          `Approved ${req.kind} request "${req.id}" carries a payload (the member scope an older wairon recorded) - ` +
            "refusing to execute it, because it would lock the whole project it names; ask again on the member's own record.",
        );
      }
      // The request's record id: a member's own record for a member lock.
      const target = req.projectId ?? '';
      // The request's approvalId is the expected identity: an approval never
      // certifies a design other than the one requested (a request without one,
      // created before stage 5, executes against the tree as it stands).
      const lock = lockAsRequested(cfg, req, target);
      return {
        outcome: `Locked project "${target}" (status: ${lock.status}). ${codeBesideClaim(lock)}.`,
      };
    }
    default:
      throw new Error(`Unsupported approval kind "${req.kind}".`);
  }
}

/**
 * Execute an approved project:lock through the admin plane on the request's
 * record, with the request's approvalId as the expected identity.
 * When the design moved after the request, the request is CANCELLED with the
 * reason recorded on it (never left approved and un-executable until it
 * expires), and the refusal says the same; the requester asks again.
 */
function lockAsRequested(cfg: HostConfig, req: ApprovalRequest, target: string): LockRecord {
  try {
    // The DECIDER is the approver: in the approval path the requester did not
    // have the authority, and the decision is what conferred it. The requester
    // is not lost — the ApprovalRequest and the audit event both carry them.
    return hostedLock.execute(cfg, target, approverOf(req.decidedBy), req.approvalId).record;
  } catch (err) {
    const moved = designMovedSince(err);
    if (!moved) throw err;
    const reason = `the design changed since it was requested (requested ${moved.requested}, now ${moved.now}); `
      + 'request the lock again';
    cancelApprovalRequest(cfg.dataDir, req.id, reason);
    throw new Error(`Approval request "${req.id}" was cancelled: ${reason}.`);
  }
}

/** The two identities of a lock refused because its requested design moved, or null for any other failure. */
function designMovedSince(err: unknown): { requested: string; now: string } | null {
  if (!(err instanceof Error) || err.name !== 'LockRefusedError') return null;
  const { requested, now } = err as Error & { requested?: unknown; now?: unknown };
  return typeof requested === 'string' && typeof now === 'string' ? { requested, now } : null;
}

/**
 * Authenticate the caller, look up the approved request (not-found when absent),
 * authorize the original requester or an instance-admin, require the request to be
 * in approved status (error naming the actual status) and unexpired, dispatch by
 * kind to the pre-authorized execution entry point (project:init to the policy
 * orchestrator's executeApprovedInit, which re-evaluates the active policy and may
 * reject; project:lock to the admin plane), mark the approval
 * completed, audit at security level (best-effort), and return an outcome summary.
 * The manual retry path behind decideRequest's auto-execution. A re-evaluation
 * failure at execution leaves the approval approved, not completed. Rejects
 * pending, denied, expired, completed, or unauthorized requests.
 */
export function executeApprovedRequest(
  cfg: HostConfig,
  credential: string | null,
  requestId: string,
): string {
  const principal = requirePrincipal(cfg, credential);

  const req = getApprovalRequestById(cfg.dataDir, requestId);
  if (!req) throw new Error(`Approval request "${requestId}" not found.`);

  if (!isOriginalRequester(principal, req) && !isInstanceAdmin(principal)) {
    throw new ForbiddenError('caller may not execute this approval request');
  }
  if (req.status !== 'approved') {
    throw new Error(`Approval request "${req.id}" is ${req.status}, not approved; it cannot be executed.`);
  }
  if (req.expiresAt !== undefined && Date.parse(req.expiresAt) <= Date.now()) {
    throw new Error(`Approval request "${req.id}" expired at ${req.expiresAt} and can no longer be executed.`);
  }

  const executed = executeApproved(cfg, req);

  // A project:init records what it applied on the approval as its executionSummary.
  markApprovalCompleted(cfg.dataDir, req.id, executed.executionSummary);

  tryAppendAudit(
    cfg,
    buildAuditEvent(principal, 'approval.executed', 'security', {
      target: req.id,
      projectId: req.projectId,
      metadata: JSON.stringify({ kind: req.kind }),
    }),
  );

  // The outcome summary — for a project:init, including what the init applied.
  return executed.executionSummary ? `${executed.outcome}\n${executed.executionSummary}` : executed.outcome;
}

/**
 * The caller's newest pending lock request on one project, or null when none is
 * pending (the lock was executed at once, or already decided): what sdd_await_review
 * waits on when the agent names no request. Authenticates the caller; read — no audit event.
 */
export function newestPendingLockRequest(cfg: HostConfig, credential: string | null, projectId: string): ApprovalRequest | null {
  const principal = requirePrincipal(cfg, credential);
  expirePendingApprovals(cfg.dataDir, new Date().toISOString());
  const mine = listApprovalRequests(cfg.dataDir, 'pending', projectId, principalSubject(principal).userId, 'project:lock');
  return mine[0] ?? null;
}

/**
 * Long-poll for a decision so an MCP agent can wait then continue: authenticate
 * the caller (ONLY the original requester may await), then block server-side
 * re-reading the request until it leaves pending status (approved / denied /
 * completed / expired) or the timeout elapses, and return the request in its
 * current state. Pairs with decideRequest's auto-execution, so an approved
 * request returns already completed. The timeout is clamped to
 * [0, AWAIT_MAX_TIMEOUT_S]; a zero timeout returns the current state
 * immediately. Read — no audit event.
 */
export async function awaitApproval(
  cfg: HostConfig,
  credential: string | null,
  requestId: string,
  timeoutSeconds: number,
): Promise<ApprovalRequest> {
  const principal = requirePrincipal(cfg, credential);

  const req = getApprovalRequestById(cfg.dataDir, requestId);
  if (!req) throw new Error(`Approval request "${requestId}" not found.`);

  if (!isOriginalRequester(principal, req)) {
    throw new ForbiddenError('only the original requester may await this request');
  }

  const clamped = Math.max(0, Math.min(Number.isFinite(timeoutSeconds) ? timeoutSeconds : 0, AWAIT_MAX_TIMEOUT_S));
  const deadline = Date.now() + clamped * 1000;

  let current = req;
  while (current.status === 'pending' && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    await new Promise((resolve) => setTimeout(resolve, Math.min(AWAIT_POLL_INTERVAL_MS, remaining)));
    // Realize any lazy expiry, then re-read the current state.
    expirePendingApprovals(cfg.dataDir, new Date().toISOString());
    current = getApprovalRequestById(cfg.dataDir, requestId) ?? current;
  }
  return current;
}

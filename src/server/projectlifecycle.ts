import { authenticateCredential } from './auth.js';
import {
  createApprovalRequest,
  decideApprovalRequest,
  getApprovalRequestById,
  listApprovalRequests,
  markApprovalCompleted,
  withdrawApprovalRequest,
  expirePendingApprovals,
} from './approvals.js';
import { appendAuditEvent, effectiveAuditPolicy } from './audit.js';
import { UnauthenticatedError, ForbiddenError, assertReviewedState } from './errors.js';
import * as hostedLock from './hosted-lock.js';
import * as hostedPromotion from './hosted-promotion.js';
import * as hostedDevHistory from './hosted-dev-history.js';
import type { Checkpoint, CheckpointAction, CheckpointAnswer, CheckpointTaken, ResetOutcome } from '../models/history.js';
import type { PromotionOutcome, PromotionRun, StageVersion } from '../models/stages.js';
import type { StageHolding } from '../validator/stages.js';
import * as approvalPolicy from './approval-policy.js';
import * as reviewNotices from './review-notices.js';
import * as hostCore from './adapters/core.js';
import { computeApprovalId } from './adapters/validator.js';
import { runWithProjectRoot } from '../utils/fs.js';
import type { DevReviewState } from './dev-commands.js';
import type { DesignReview, LockReadiness, ReviewBaselineDiff, ReviewReport } from '../core/index.js';
import type { FindingRulingRequest } from '../core/reviews.js';
// lock_record.shortIdentity: 12 hex, well under the 32-character hex run the audit refuses as a credential.
import { describeApprover, seriesStoppedOnChanges, shortIdentity, type ApproverIdentity } from '../models/lock.js';
import type { FindingSeverity } from '../core/reviews.js';
import type { LockRecord } from '../core/lockfile.js';
import { evaluateCloneRequest, evaluateInitRequest, executeApprovedClone, executeApprovedInit } from './policy.js';
import { impactHeadline } from '../models/pack-impact.js';
import { isValidProjectId, invalidProjectIdProblem, listProjectRecords, existingProjectRoot } from './projects.js';
import { authorize, visibleScopes, isInstanceAdmin, actionableProjectIds, resolveFamilyReach } from './authorization.js';
import { describeDecision, approver, WEB_SESSION_PREFIX } from './types.js';
import type {
  ApprovalRequest,
  ApprovalDecision,
  AuditEvent,
  AuditLevel,
  GovernedProjectCreation,
  HostConfig,
  HostedCloneResult,
  HostedStageMember,
  Principal,
  PrincipalSubject,
  ProjectActionOutcome,
  ProjectCloneRequest,
  ProjectInitRequest,
} from './types.js';

// ---------------------------------------------------------------------------
// Project Lifecycle Orchestrator (sdd_host)
//
// EXECUTE-PRIMARY project initialization, requested over MCP, CLI, or UI. The
// action is the caller's normal intent; an approval request is the EXCEPTION
// added for separation of duties. Every
// method authenticates the caller credential (via authentication) and
// resolves their permission through the authorization seam, then acts on the
// resolved value:
//   yes      → execute directly through the policy orchestrator's
//              pre-authorized executeApprovedInit and return a completed
//              ProjectActionOutcome.
//   approval → create a pending ApprovalRequest and return a pending-approval
//              outcome; deciding it AUTO-EXECUTES the action.
//   no       → Forbidden (403).
//
// A caller whose own permission is yes executes directly and never enters the
// approval path, so the self-approval guard cannot deadlock a single-admin
// instance.
//
// The LOCK is an action, never a request: a design is approved on its review
// page (reviewProject shows it, approveDesign records the human's approval,
// recordAgentReview an agent reviewer's verdict, readiness says whether the
// lock may run) under the approval settings hosted for the project, and
// lockProject carries that approval out — refused, naming what is missing,
// until the design is approved for its current identity.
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
/** The capability that lets a caller read a project: reviewing its design and reading the lock readiness. */
const PROJECT_READ_CAPABILITY = 'project:read';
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

/** The identity a design approval records: the subject's own approver, or the instance master credential when the credential resolved no subject. */
function approverOf(subject?: PrincipalSubject): ApproverIdentity {
  return subject ? approver(subject) : { id: 'master', name: 'instance master credential', source: 'hosted' as const };
}

/**
 * The label an agent's lock or review runs under: the one its call names, else
 * its token (agent token <id>, or agent without one; the hosted data plane
 * carries no MCP client name).
 */
function agentLabelOf(principal: Principal, named: string): string {
  if (named.trim()) return named.trim();
  return principal.tokenId ? `agent token ${principal.tokenId}` : 'agent';
}

/**
 * The via a hosted checkpoint or reset records: the agent label the call
 * names, else the caller's token label when it calls with an API key. A web
 * session (even one carrying a correlated token id), the bootstrap master
 * credential and an unauthenticated dev-mode caller name neither: no via, a
 * human did it. Decided by the credential's kind, never by a non-empty tokenId.
 */
function historyViaOf(principal: Principal, credential: string | null, named: string | undefined): string | undefined {
  if (named !== undefined && named.trim()) return named.trim();
  const apiKey = !!credential
    && !credential.startsWith(WEB_SESSION_PREFIX)
    && principal.subject?.kind !== 'bootstrap'
    && principal.tokenId !== '';
  return apiKey ? `agent token ${principal.tokenId}` : undefined;
}

/** The session a review or a readiness is reported against: the caller's token id, never a web session id (a secret). */
function sessionOf(principal: Principal): string | undefined {
  return principal.tokenId ? principal.tokenId : undefined;
}

/**
 * Project lock — an ACTION that carries out an approval, never a request for
 * one. The caller needs approval:decide over the project's own record, or
 * project:write at the project rung (a subsystem's yes never reaches a
 * whole-tree action: a writer is refused when a subsystem rule denies them
 * write on any subsystem of the project). The tree is validated the way the
 * lock would validate it (errors refuse), then the approval the project's hosted
 * settings ask for is required: not approved refuses naming each missing piece,
 * executing nothing. Approved, it locks through the pre-authorized hosted lock,
 * expecting the identity it was approved for, recording the approver and, for an
 * agent's token, its label as lockedVia. Since stage 7 a member is a record of
 * its own, so locking a member is locking its record: no qualifier exists.
 */
export function lockProject(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
  agent?: string,
  expectedStateId?: string | null,
): ProjectActionOutcome {
  // Step 1.
  const principal = requirePrincipal(cfg, credential);
  // Steps 2-3: the one who may approve the design may lock it.
  const decide = authorize(cfg.dataDir, principal, APPROVAL_DECIDE_CAPABILITY, 'project', projectId);
  if (decide.value !== 'yes') refuseUnlessWriter(cfg, principal, projectId);
  // Step 10: a tree with validation errors is refused, naming the count and each code.
  // A page that showed a review passed the identity it showed: a design that moved since is refused there too.
  hostedLock.assertApprovable(cfg, projectId, typeof expectedStateId === 'string' ? expectedStateId : undefined);
  const via = agent === undefined ? undefined : agentLabelOf(principal, agent);
  // Step 11: the approval this lock carries out — a human approver's own lock is their approval, as a local
  // `wairon lock` is (the design as it stands; a page that showed no review, null, never approves); any other
  // lock, the one the project's settings ask for, or a refusal naming what is missing. It may answer a record
  // to keep, or that there is nothing to approve.
  const human = decide.value === 'yes' && via === undefined && expectedStateId !== null ? approverOf(principal.subject) : undefined;
  const approval = hostedLock.requireApproval(cfg, projectId, sessionOf(principal), via, human);
  // Step 12: nothing to write — no design to approve, or a record that stays as it is?
  const kept = approval.keep;
  const nothing = approval.nothingToApprove === true;
  let lock: LockRecord | undefined = kept;
  if (!kept && !nothing) {
    // Step 13: lock the project's own record, expecting the identity approved.
    lock = hostedLock.execute(cfg, projectId, approval.approver, approval.identity, via).record;
    // Steps 14-17: the design is locked, so no inbox keeps saying it waits; a failure never fails the lock.
    // A kept record settles nothing: only a lock that wrote may.
    try {
      reviewNotices.settle(cfg.dataDir, projectId);
    } catch (err) {
      console.error(`[projectlifecycle] settling the review notices of "${projectId}" failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // Step 18.
  const outcome: ProjectActionOutcome = {
    status: 'completed',
    action: 'project:lock',
    summary: nothing
      ? `Nothing approvable yet in project "${projectId}": the spec tree holds the L0 and nothing below it. Nothing was written.`
      : kept
        ? `Kept the lock record of project "${projectId}": it already certifies this design (approver ${describeApprover(kept.lockedBy)}). Nothing was written.`
        : `Locked project "${projectId}" (status: ${lock!.status}). ${codeBesideClaim(lock!)}.`,
    ...(lock ? { lock } : {}),
    ...(kept ? { kept: true } : {}),
    ...(nothing ? { nothingToApprove: true } : {}),
  };
  // Steps 19-22.
  tryAppendAudit(
    cfg,
    buildAuditEvent(principal, 'lifecycle.completed', 'security', {
      target: projectId,
      projectId,
      metadata: JSON.stringify({
        kind: 'project:lock',
        // What the lock did: wrote a record, kept the one on file, or found nothing to approve.
        result: nothing ? 'nothing_to_approve' : kept ? 'kept' : 'written',
        approver: approval.approver.id,
        ...(via !== undefined ? { via } : {}),
      }),
    }),
  );
  // Step 23.
  return outcome;
}

/**
 * Steps 4-9 of the lock: a caller who may not approve the design themselves may
 * run the lock only as a writer at the project rung, and only when no subsystem
 * rule denies them write on any subsystem of the project.
 */
function refuseUnlessWriter(cfg: HostConfig, principal: Principal, projectId: string): void {
  const write = authorize(cfg.dataDir, principal, PROJECT_WRITE_CAPABILITY, 'project', projectId);
  if (write.value !== 'yes') {
    throw new ForbiddenError(
      `caller may not lock this project: it needs approval:decide or project:write over it `
        + `(project:write decided at ${describeDecision(write)})`,
    );
  }
  refuseDeniedSubsystems(cfg, principal, projectId);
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

// ── the design's review: what the human is shown, approves, and what an agent reviews ──

/** The caller, once authenticated and holding project:read over the project (what reading a review or a readiness needs). */
function requireReader(cfg: HostConfig, credential: string | null, projectId: string, what: string): Principal {
  const principal = requirePrincipal(cfg, credential);
  if (authorize(cfg.dataDir, principal, PROJECT_READ_CAPABILITY, 'project', projectId).value !== 'yes') {
    throw new ForbiddenError(`${what} requires project:read over the project`);
  }
  return principal;
}

/** The project's own root, or an unknown-project error. */
function rootOf(cfg: HostConfig, projectId: string): string {
  const root = existingProjectRoot(cfg.dataDir, projectId);
  if (!root) throw new Error(`Unknown project "${projectId}".`);
  return root;
}


/**
 * The components a set of changed spec paths (as the lock record keys them)
 * belongs to: a component's own file, its contract's, its implementation's.
 * Both layouts are read: a component's folder holding `.index.yaml`,
 * `.interface.yaml` and `.implementation.yaml`, and the flat
 * `components/<id>.yaml`, `interfaces/<id>.yaml`, `implementations/<id>.yaml`.
 */
function componentsOf(paths: readonly string[]): string[] {
  const components = new Set(hostCore.loadComponentSpecs().map((c) => c.id));
  const contractOwner = new Map(hostCore.loadInterfaceSpecs().map((i) => [i.id, i.component] as const));
  const implOwner = new Map(hostCore.loadImplementationSpecs().map((i) => [i.id, contractOwner.get(i.contract)] as const));
  const out = new Set<string>();
  for (const p of paths) {
    const segments = p.split('/');
    const file = segments[segments.length - 1];
    const stem = file.replace(/.ya?ml$/, '');
    const folder = segments[segments.length - 2] ?? '';
    const inTypes = segments.includes('types');
    if (file.startsWith('.') && !inTypes && components.has(folder)) out.add(folder);
    else if (folder === 'components' && components.has(stem)) out.add(stem);
    else if (folder === 'interfaces' && contractOwner.has(stem)) out.add(contractOwner.get(stem) as string);
    else if (folder === 'implementations' && implOwner.get(stem)) out.add(implOwner.get(stem) as string);
  }
  return [...out].sort();
}

/** The spec paths a diff names as added or changed (a moved-and-changed spec by its path now). */
function changedPaths(diff: NonNullable<ReviewBaselineDiff['diff']>): string[] {
  return [...diff.added, ...diff.changed, ...diff.movedAndChanged.map((e) => (e.split(' -> ')[1] ?? e).replace(/ \(group .*\)$/, ''))];
}

/** The current design digest of each named spec path, keyed by that path (a path no longer on disk is left out). */
function digestsOf(paths: readonly string[], current: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of paths) {
    if (current[p] !== undefined) out[p] = current[p];
  }
  return out;
}

/**
 * What the human reviewing a hosted project's design is shown, as the dev page
 * shows it locally: what changed since a human last approved or locked, the
 * lock readiness of the design as it stands under the project's hosted settings,
 * and the components the changed specs belong to, for the canvas to mark.
 * project:read over the project. A read; not audited.
 */
export function reviewProject(cfg: HostConfig, credential: string | null, projectId: string): DevReviewState {
  // Steps 1-4.
  requireReader(cfg, credential, projectId, 'reviewing a design');
  // Step 5.
  const root = rootOf(cfg, projectId);
  // Step 6: the identity of the design as it stands.
  const stateId = hostedLock.identity(cfg, projectId);
  // Step 7: the settings hosted for the project.
  const settings = approvalPolicy.settings(cfg, projectId);
  return runWithProjectRoot(root, () => {
    // Step 8: what changed since a human last approved or locked.
    const changed = hostCore.changedSinceReview();
    // Step 9: the current design digest of every own spec, as an approval keys them.
    const paths = changed.diff ? changedPaths(changed.diff) : [];
    const specDigests = changed.diff ? digestsOf(paths, hostCore.captureApprovedSpecs(root)) : {};
    // Steps 10-11: whether the lock may run, under the hosted settings, in its hosted form.
    const readiness = hostedReadiness(cfg, hostCore.lockReadiness(stateId, undefined, root, settings));
    // Steps 12-14: the components those changes touch.
    const changedComponents = changed.diff ? componentsOf(paths) : [];
    // Step 15: a member is a record of its own, so no member is named.
    return { member: null, changed, changedComponents, readiness, specDigests };
  });
}

/**
 * The human's Approve of a hosted design as it stands: approving is deciding, so
 * the caller needs approval:decide over the project's OWN record (never
 * project:write). The approval identity is captured and recorded as approved
 * through the core review, naming the caller's authenticated subject as the
 * reviewer, source hosted. Nothing is validated or locked here: the lock does
 * that, and refuses a design that moved after this approval. Audited at
 * security level.
 */
export function approveDesign(cfg: HostConfig, credential: string | null, projectId: string, expectedStateId: string): DesignReview {
  // Step 1.
  const principal = requirePrincipal(cfg, credential);
  // Steps 2-4.
  if (authorize(cfg.dataDir, principal, APPROVAL_DECIDE_CAPABILITY, 'project', projectId).value !== 'yes') {
    throw new ForbiddenError('approving a design requires approval:decide over the project');
  }
  // Step 5: the settings hosted for the project, the agent review judged against their gate.
  const settings = approvalPolicy.settings(cfg, projectId);
  // Step 6.
  const root = rootOf(cfg, projectId);
  // Step 7: the identity this approval is bound to.
  const stateId = hostedLock.identity(cfg, projectId);
  // Steps 8-9: only the design the review showed is approved; captured, compared and recorded synchronously.
  assertReviewedState(expectedStateId, stateId);
  // Step 10: the human's approval of that identity under the hosted settings, the caller's approver as the
  // reviewer (refused, naming each blocking finding, while the agent review names an open one at or above the gate).
  let review: DesignReview;
  try {
    review = runWithProjectRoot(root, () => hostCore.approveDesign(stateId, root, approverOf(principal.subject), settings));
  } catch (err) {
    // Steps 18-19: the core's refusal names the local CLI's way to ignore a finding; the reviewer
    // here ignores it on the review page. Same error, same code, its text in its hosted form.
    if (err instanceof Error && (err as Error & { code?: string }).code === 'REVIEW_FINDINGS_OPEN' && cfg.devMode !== true) {
      err.message = hostCore.hostedRoutes(err.message);
    }
    throw err;
  }
  // Steps 9-12: the human approved, so no inbox keeps saying the design waits; a failure never fails the approval.
  try {
    reviewNotices.settle(cfg.dataDir, projectId);
  } catch (err) {
    console.error(`[projectlifecycle] settling the review notices of "${projectId}" failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Steps 13-16.
  tryAppendAudit(
    cfg,
    buildAuditEvent(principal, 'design.approved', 'security', {
      target: projectId,
      projectId,
      metadata: JSON.stringify({ stateId: shortIdentity(stateId), approver: review.reviewer.id }),
    }),
  );
  // Step 17.
  return review;
}

/**
 * Record an agent reviewer's report on the hosted design as it stands (what
 * sdd_review does on the data plane): project:write over the project, then the
 * report, the reviewer's label and the session are recorded through the core
 * review under the project's hosted settings, which derives the verdict against
 * the project's review gate (the reviewer gives none), carries the human's
 * rulings from the previous review onto findings repeated unchanged, and refuses
 * with AGENT_REVIEW_NOT_ENABLED while the settings ask for no agent review.
 * Audited.
 */
export function recordAgentReview(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
  report: ReviewReport,
  reviewerLabel: string,
  session: string,
): RecordedReview {
  // Step 1.
  const principal = requirePrincipal(cfg, credential);
  // Steps 2-4: an agent reviewer acts for a writer, never as an approver.
  if (authorize(cfg.dataDir, principal, PROJECT_WRITE_CAPABILITY, 'project', projectId).value !== 'yes') {
    throw new ForbiddenError('recording a review requires project:write over the project');
  }
  // Step 5.
  const settings = approvalPolicy.settings(cfg, projectId);
  // Step 6.
  const root = rootOf(cfg, projectId);
  // Step 7.
  const stateId = hostedLock.identity(cfg, projectId);
  // Step 8: a label passed empty is the caller's token (agent token <id>, or agent without
  // one), a session passed empty its token id (unknown session without one); refused with
  // AGENT_REVIEW_NOT_ENABLED while the settings ask for no agent review.
  const label = agentLabelOf(principal, reviewerLabel);
  const review = runWithProjectRoot(root, () =>
    hostCore.recordAgentReview(stateId, label, session || sessionOf(principal) || 'unknown session', report, root, settings));
  // Steps 9-12.
  tryAppendAudit(
    cfg,
    buildAuditEvent(principal, 'design.reviewed', 'security', {
      target: projectId,
      projectId,
      metadata: JSON.stringify({ stateId: shortIdentity(stateId), verdict: review.verdict, reviewer: label }),
    }),
  );
  // Step 13: with the gate it was judged against.
  return { review, gate: settings.reviewGate };
}

/** recorded_review: an agent review the hosted sdd_review recorded, with the review gate its verdict was derived against. */
export interface RecordedReview {
  review: DesignReview;
  gate: FindingSeverity;
}

/**
 * A human's rulings on findings of the agent review of a hosted design as it
 * stands (the review page's Ignore and Undo): ruling is deciding, so the caller
 * needs approval:decide over the project's OWN record (never project:write: an
 * agent reviewer acting for a writer must not ignore its own findings). The
 * rulings are set or, with undo, cleared through the core review under the
 * project's hosted settings, the caller's authenticated subject the ruler with
 * source hosted; the core refuses, writing nothing, with no agent review, one of
 * an earlier design or one a newer review replaced, or a position it does not
 * hold. Audited at security level. Answers the review as now stored, its
 * verdict derived against the project's review gate.
 */
export function ruleFindings(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
  reviewedAt: string,
  rulings: FindingRulingRequest[],
  undo?: boolean,
): DesignReview {
  // Step 1.
  const principal = requirePrincipal(cfg, credential);
  // Steps 2-4: ignoring a finding is deciding, never the right to edit.
  if (authorize(cfg.dataDir, principal, APPROVAL_DECIDE_CAPABILITY, 'project', projectId).value !== 'yes') {
    throw new ForbiddenError('ignoring a review finding requires approval:decide over the project');
  }
  // Step 5.
  const settings = approvalPolicy.settings(cfg, projectId);
  // Step 6.
  const root = rootOf(cfg, projectId);
  // Step 7: only the agent review of this identity is ruled on.
  const stateId = hostedLock.identity(cfg, projectId);
  // Step 8: the rulings on the review the page showed, the caller's approver the ruler.
  const ruler = approverOf(principal.subject);
  const review = runWithProjectRoot(root, () =>
    hostCore.ruleFindings(stateId, reviewedAt, rulings, undo === true, root, ruler, settings));
  // Steps 9-12.
  tryAppendAudit(
    cfg,
    buildAuditEvent(principal, 'review.findings.ruled', 'security', {
      target: projectId,
      projectId,
      metadata: JSON.stringify({
        stateId: shortIdentity(stateId),
        findings: rulings.map((r) => r.index + 1),
        ruling: undo === true ? 'restored' : 'ignored',
        ruler: ruler.id,
      }),
    }),
  );
  // Step 13.
  return review;
}

/** One read of the lock readiness of the design as it stands now: identity, hosted settings, then the readiness of that identity. */
function readinessNow(cfg: HostConfig, root: string, projectId: string, session?: string): LockReadiness {
  const stateId = hostedLock.identity(cfg, projectId);
  const settings = approvalPolicy.settings(cfg, projectId);
  return runWithProjectRoot(root, () => hostedReadiness(cfg, hostCore.lockReadiness(stateId, session, root, settings)));
}

/**
 * A readiness as the hosted server states it: every local way to approve, rule,
 * review or lock the core names in its sentences, written in its hosted form
 * (host_core_adapter.hostedRoutes, the mapping the hosted status uses too).
 */
function hostedReadiness(cfg: HostConfig, readiness: LockReadiness): LockReadiness {
  // The local development server keeps the local wording: its human runs `wairon lock`, never the remote CLI's lock.
  if (cfg.devMode === true) return readiness;
  return {
    ...readiness,
    missing: readiness.missing.map(hostCore.hostedRoutes),
    ...(readiness.locked !== undefined ? { locked: hostCore.hostedRoutes(readiness.locked) } : {}),
  };
}

/**
 * Whether the lock may run for the hosted design as it stands, and what is
 * missing (project:read over the project). With timeoutSeconds it waits,
 * re-reading until the design is ready or the time elapses (what
 * sdd_await_review does on the data plane); without, one read. The wait is
 * clamped to AWAIT_MAX_TIMEOUT_S. A read; not audited.
 */
export async function readiness(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
  session?: string,
  timeoutSeconds?: number,
): Promise<LockReadiness> {
  // Steps 1-4.
  const principal = requireReader(cfg, credential, projectId, 'reading the lock readiness');
  const asking = session ?? sessionOf(principal);
  // Step 5.
  const root = rootOf(cfg, projectId);
  // Step 6: the wait, none asked: one read.
  const asked = Number.isFinite(timeoutSeconds) ? (timeoutSeconds as number) : 0;
  const deadline = Date.now() + Math.max(0, Math.min(asked, AWAIT_MAX_TIMEOUT_S)) * 1000;
  let latest: LockReadiness;
  let first = true;
  // Step 12: a waiting call's notice stays open until a raise answered a notice or failed.
  let noticeOpen = asked > 0;
  const via = historyViaOf(principal, credential, undefined);
  do {
    // Step 7: a short interval between reads.
    if (!first) await new Promise((resolve) => setTimeout(resolve, Math.min(AWAIT_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now()))));
    first = false;
    // Steps 8-11: the readiness, in its hosted form.
    latest = readinessNow(cfg, root, projectId, asking);
    // Steps 12-16: raise the notice the readiness calls for; a failure never fails the wait.
    if (noticeOpen) {
      try {
        if (reviewNotices.raise(cfg, principal, projectId, latest, via) !== null) noticeOpen = false;
      } catch (err) {
        noticeOpen = false;
        console.error(`[projectlifecycle] raising the review notice of "${projectId}" failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Step 17: the loop's condition decides whether to read again.
  } while (!latest.ready && !seriesStoppedOnChanges(latest) && Date.now() < deadline);
  // Step 18.
  return latest;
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

  const req = getApprovalRequestById(cfg.dataDir, requestId);
  if (!req) throw new Error(`Approval request "${requestId}" not found.`);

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
  const pending = listApprovalRequests(cfg.dataDir, 'pending', projectId);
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
    case 'project:clone': {
      if (!req.payload) {
        throw new Error(`Approved project:clone request "${req.id}" is missing its payload.`);
      }
      // The instance admin's approval is the authority: executeApprovedClone
      // re-evaluates the clone rule, so a clone approved under a permissive policy
      // still fails here if the policy has since blocked one of the source's packs.
      const clone = JSON.parse(req.payload) as ProjectCloneRequest;
      const result = executeApprovedClone(cfg, clone);
      return {
        outcome: `Cloned project "${result.sourceProjectId}" into "${result.projectId}".`,
        executionSummary: cloneExecutionSummaryOf(result),
      };
    }
    default:
      throw new Error(`Unsupported approval kind "${req.kind}".`);
  }
}

/** An executed project:clone's result as an approval's executionSummary: the new
 *  project, one headline per required pack the policy installed, and the required
 *  packs the instance could not resolve. */
function cloneExecutionSummaryOf(result: HostedCloneResult): string {
  const lines = [`Cloned "${result.sourceProjectId}" into project "${result.projectId}".`];
  for (const impact of result.packImpacts) lines.push(`Applied pack ${impactHeadline(impact)}`);
  if (result.unresolvedPacks.length > 0) lines.push(`Required packs the instance could not resolve: ${result.unresolvedPacks.join(', ')}`);
  return lines.join('\n');
}

/**
 * Authenticate the caller, look up the approved request (not-found when absent),
 * authorize the original requester or an instance-admin, require the request to be
 * in approved status (error naming the actual status) and unexpired, dispatch by
 * kind to the pre-authorized execution entry point (project:init to the policy
 * orchestrator's executeApprovedInit, which re-evaluates the active policy and may
 * reject; a lock is no request kind), mark the approval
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

/**
 * EXECUTE-PRIMARY hosted clone (sdd_host_clone_project), like an init: the
 * caller is authenticated; the request is validated and an id in use refused;
 * the caller needs project:read over the source (an unknown and an unreadable
 * source get the same refusal); the source's packs are judged against the pack
 * policy (block refuses before anything runs or is filed); then project:create
 * over the owner unit decides:
 *   yes      → clone now via executeApprovedClone → completed outcome.
 *   approval → a pending project:clone request with no projectId (only an
 *              instance admin decides it), carrying the warn findings.
 *   no       → Forbidden.
 */
export function cloneProject(
  cfg: HostConfig,
  credential: string | null,
  request: ProjectCloneRequest,
): ProjectActionOutcome {
  // Step 1: authenticate the caller.
  const principal = requirePrincipal(cfg, credential);
  // Step 2: validate the request structurally.
  assertCloneRequestShape(request);
  // Step 3: the hosted records, to reject an id already in use.
  const records = listProjectRecords(cfg.dataDir);
  // Step 4: is the requested id already a hosted record?
  if (records.some((p) => p.id === request.id)) {
    // Step 5: reject.
    throw new Error(`Project "${request.id}" already exists.`);
  }
  // Step 6: the caller's project:read over the source.
  const read = authorize(cfg.dataDir, principal, PROJECT_READ_CAPABILITY, 'project', request.sourceProjectId);
  // Step 7: is the source unknown or unreadable?
  if (!records.some((p) => p.id === request.sourceProjectId) || read.value !== 'yes') {
    // Step 8: one refusal for both, so it never says whether a record exists.
    throw new ForbiddenError('no readable project to clone');
  }
  // Step 9: the clone judged against the active pack policy.
  const evaluation = evaluateCloneRequest(cfg, request);
  // Step 10: does an enforcing policy find it non-compliant?
  if (evaluation.mode === 'block' && !evaluation.compliant) {
    // Step 11: reject before anything runs or is filed.
    throw new ForbiddenError(`policy violation — project clone rejected under the active pack policy: ${evaluation.messages.join(' ')}`);
  }
  // Step 12: project:create over the owner unit.
  const effective = authorize(cfg.dataDir, principal, PROJECT_CREATE_CAPABILITY, 'unit', request.ownerUnitId);
  // Step 13: yes executes, no forbids, approval requests.
  let outcome: ProjectActionOutcome;
  switch (effective.value) {
    case 'yes': {
      // Step 14: clone now, the caller as the placing subject.
      const clone = executeApprovedClone(cfg, request, principalSubject(principal));
      // Step 15: the completed outcome carrying the clone result.
      outcome = { status: 'completed', action: 'project:clone', summary: completedCloneSummary(clone), clone };
      // Step 16: continue to auditing.
      break;
    }
    case 'no':
      // Step 17: reject.
      throw new ForbiddenError('caller may not create a project in this organization unit');
    default: {
      // Step 18: a pending project:clone request with no projectId, carrying the warn findings.
      const pending = buildPendingCloneRequest(principal, request, evaluation.messages);
      // Step 19: create it.
      const created = createApprovalRequest(cfg.dataDir, pending);
      // Step 20: the pending-approval outcome.
      outcome = {
        status: 'pending-approval',
        action: 'project:clone',
        summary: `Approval required: request ${created.id} submitted and awaiting a decision.`,
        approval: created,
      };
    }
  }
  // Steps 21-24: the lifecycle audit, best-effort.
  tryAppendAudit(cfg, cloneAuditEvent(principal, outcome));
  // Step 25: the outcome.
  return outcome;
}

/** Step 2: the id in the project-id grammar, the source and the owner unit named, a non-blank language when given. */
function assertCloneRequestShape(request: ProjectCloneRequest): void {
  if (!isValidProjectId(request.id)) {
    throw new Error(`Invalid project id "${request.id}": ${invalidProjectIdProblem(request.id)}.`);
  }
  if (!request.sourceProjectId) throw new Error('ProjectCloneRequest.sourceProjectId is required — name the hosted project to clone.');
  if (!request.ownerUnitId) {
    throw new Error('ProjectCloneRequest.ownerUnitId is required — every project is placed in an organization unit at creation.');
  }
  if (request.language !== undefined && request.language.trim() === '') {
    throw new Error('ProjectCloneRequest.language names no language: omit it to keep the source\'s.');
  }
  if (request.depth !== undefined && request.depth !== 'interfaces' && request.depth !== 'implementations') {
    throw new Error(`ProjectCloneRequest.depth "${String(request.depth)}" is not a clone depth (interfaces or implementations).`);
  }
}

/** Step 15's summary: the new project, and the required packs the instance could not resolve. */
function completedCloneSummary(clone: HostedCloneResult): string {
  const unresolved = clone.unresolvedPacks.length > 0
    ? ` Required packs the instance could not resolve: ${clone.unresolvedPacks.join(', ')}.`
    : '';
  return `Cloned project "${clone.sourceProjectId}" into "${clone.projectId}" under the active pack policy.${unresolved}`;
}

/** Step 18: the pending project:clone request — no projectId, so only an instance admin decides it; its summary names the source and the new id and carries the warn findings; the request is its payload. */
function buildPendingCloneRequest(principal: Principal, request: ProjectCloneRequest, findings: string[]): ApprovalRequest {
  let summary = `Clone project ${request.sourceProjectId} into ${request.id}`;
  if (findings.length > 0) summary += ` [policy findings: ${findings.join(' ')}]`;
  const pending = buildPendingRequest(principal, 'project:clone', summary, '', {
    payloadType: 'ProjectCloneRequest',
    payload: JSON.stringify(request),
  });
  delete pending.projectId;
  return pending;
}

/** Steps 21-22: the clone's lifecycle audit — lifecycle.completed for a clone run now, approval.request.created for a filed request. */
function cloneAuditEvent(principal: Principal, outcome: ProjectActionOutcome): AuditEvent {
  if (outcome.clone) {
    return buildAuditEvent(principal, 'lifecycle.completed', 'info', {
      target: outcome.clone.projectId,
      projectId: outcome.clone.projectId,
      metadata: JSON.stringify({ kind: 'project:clone', sourceProjectId: outcome.clone.sourceProjectId }),
    });
  }
  return buildAuditEvent(principal, 'approval.request.created', 'info', {
    target: outcome.approval?.id,
    metadata: JSON.stringify({ kind: 'project:clone' }),
  });
}

// ── stages: a hosted project's promotion, its stage listing and the prune ──

/** The capability that lets a caller promote a project's stages, revert them and prune their versions. */
const STAGE_PROMOTE_CAPABILITY = 'stage:promote';

/** The caller, once authenticated and holding stage:promote over the project, resolved yes (`approval` refuses as `no` does). */
function requirePromoter(cfg: HostConfig, credential: string | null, projectId: string, what: string): Principal {
  // Step 1.
  const principal = requirePrincipal(cfg, credential);
  // Step 2.
  const promote = authorize(cfg.dataDir, principal, STAGE_PROMOTE_CAPABILITY, 'project', projectId);
  // Steps 3-4: a promotion is an action that runs no approval request.
  if (promote.value !== 'yes') {
    throw new ForbiddenError(`caller may not ${what} this project's stages: it needs stage:promote over it (decided at ${describeDecision(promote)})`);
  }
  return principal;
}

/**
 * Promote a hosted project's stage, revert it, or answer its dry run. The
 * caller needs stage:promote over the project's own record, resolved yes. A
 * call naming an agent label always counts as that agent's; a call with none
 * counts as the human approver only when the caller also holds approval:decide
 * over the project, otherwise as an agent under its token's label. Under a
 * human approver dev's lock must be ratified and an agent's promotion answers
 * its dry run only. Each broken consumer the caller may not read is counted,
 * never named. A written promotion appends a security-level audit event, best effort.
 */
export function promoteStage(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
  stage: string,
  version?: number,
  dryRun?: boolean,
  reason?: string,
  agent?: string,
): PromotionOutcome {
  // Steps 1-4.
  const principal = requirePromoter(cfg, credential, projectId, 'promote');
  // Step 5: the family authorized before anything of it is read or locked.
  const members = authorizeFamily(cfg, principal, projectId, STAGE_PROMOTE_CAPABILITY);
  // Step 6: without an agent label, a decider promotes as the human approver.
  const decide = authorize(cfg.dataDir, principal, APPROVAL_DECIDE_CAPABILITY, 'project', projectId);
  // Step 7.
  const settings = approvalPolicy.settings(cfg, projectId);
  // Step 8: the run.
  const via = agent !== undefined ? agentLabelOf(principal, agent) : decide.value !== 'yes' ? agentLabelOf(principal, '') : undefined;
  const run: PromotionRun = {
    request: {
      stage,
      ...(version !== undefined ? { version } : {}),
      promotedBy: approverOf(principal.subject).id,
      ...(via !== undefined ? { via } : {}),
      ...(reason !== undefined && reason !== '' ? { reason } : {}),
    },
    dryRun: dryRun === true,
    requireHuman: settings.approver === 'human',
  };
  // Step 9: the hosted promotion, handed the members just authorized.
  const promoted = hostedPromotion.promote(cfg, projectId, run, members);
  // Steps 10-12: a consumer the caller may not read is counted, never named (the root's and each member's
  // impact); a member entry outside the authorized members, and a project id no declaration stands for, counted.
  const outcome = authorizedMembers(readableMembers(cfg, principal, readableConsumers(cfg, principal, promoted)), members);
  const recordOf = new Map(members.map((m) => [m.projectId, m.recordId] as const));
  const movedMembers = (outcome.members ?? []).filter((m) => m.promotion?.wrote === true);
  // Steps 13-17: a written promotion is audited, best effort.
  if (outcome.promotion?.wrote === true || movedMembers.length > 0) {
    // stage.reverted when the request names a version to put back, else stage.promoted.
    tryAppendAudit(cfg, buildAuditEvent(principal, version !== undefined ? 'stage.reverted' : 'stage.promoted', 'security', {
      category: 'project',
      target: projectId,
      projectId,
      metadata: JSON.stringify({
        kind: 'stage:promote',
        promoter: run.request.promotedBy,
        ...(via !== undefined ? { via } : {}),
        stage,
        version: outcome.promotion?.version?.number,
        ...(outcome.promotion?.replaces !== undefined ? { replaces: outcome.promotion.replaces } : {}),
        ...(run.request.reason !== undefined ? { overrideReason: run.request.reason } : {}),
        ...(movedMembers.length > 0 ? {
          members: movedMembers.map((m) => ({
            alias: m.alias,
            ...(m.projectId !== undefined && recordOf.has(m.projectId) ? { record: recordOf.get(m.projectId) } : {}),
            version: m.promotion?.version?.number,
            ...(m.promotion?.replaces !== undefined ? { replaces: m.promotion.replaces } : {}),
          })),
        } : {}),
      }),
    }));
  }
  // Step 18.
  return outcome;
}

/** How a family action's refusals word it, by the permission each member needs. */
interface FamilyWording {
  /** The member record acted on alone: "<id> is a member record ...: a contained member <alone> only with its root". */
  alone: string;
  /** What the caller is told to act on instead: "<act> "<parent>" (or the root of its family)". */
  act: string;
  /** "caller may not <covers>: it needs <permission> over each". */
  covers: string;
  /** Why every member needs it. */
  whole: string;
}

/** The wording of each family action: a promotion (stage:promote), a checkpoint (project:read) and a reset (project:write). */
const FAMILY_WORDING: Record<string, FamilyWording> = {
  [STAGE_PROMOTE_CAPABILITY]: {
    alone: 'promotes',
    act: 'promote',
    covers: 'promote the members this promotion moves',
    whole: 'promoting the project promotes its whole family subtree with it',
  },
  [PROJECT_READ_CAPABILITY]: {
    alone: 'is checkpointed',
    act: 'take the checkpoint of',
    covers: 'read the members this checkpoint copies',
    whole: 'a checkpoint of the project holds its whole family subtree with it',
  },
  [PROJECT_WRITE_CAPABILITY]: {
    alone: 'is reset',
    act: 'reset',
    covers: 'reset the members this reset replaces',
    whole: 'resetting the project resets its whole family subtree with it',
  },
};

/**
 * project_lifecycle_orchestrator.authorizeFamily — the family authorization of
 * every hosted action a family root takes for its whole family (a promotion,
 * a checkpoint, a reset), before anything of the family is read or locked: a
 * member record acted on alone refuses, naming its parent only when the caller
 * may act on or read it; then every project member the action covers, at
 * every depth, needs the permission over its own record, a refusal naming or
 * counting each by the naming rule. Answers the members, every one
 * authorized. Writes nothing.
 */
export function authorizeFamily(cfg: HostConfig, principal: Principal, projectId: string, permission: string): HostedStageMember[] {
  const wording = FAMILY_WORDING[permission] ?? {
    alone: 'moves',
    act: 'act on',
    covers: 'act on the members this action covers',
    whole: 'acting on the project acts on its whole family subtree with it',
  };
  // Step 1: every hosted record, for whether another record is the project's parent.
  const parentId = listProjectRecords(cfg.dataDir).find((r) => r.id === projectId)?.parentProjectId;
  // Steps 2-4: a member record moves only with its root, naming its parent only to a caller who may act on or read it.
  if (parentId !== undefined) {
    const nameable = authorize(cfg.dataDir, principal, PROJECT_READ_CAPABILITY, 'project', parentId).value === 'yes'
      || authorize(cfg.dataDir, principal, permission, 'project', parentId).value === 'yes';
    throw new Error(nameable
      ? `"${projectId}" is a member record of "${parentId}": a contained member ${wording.alone} only with its root — ${wording.act} "${parentId}" (or the root of its family)`
      : `"${projectId}" is a member record: a contained member ${wording.alone} only with its root — ${wording.act} the root of its family`);
  }
  // Step 5: the project members the action covers, at every depth (a git-source or `../` member refuses there).
  const members = hostedPromotion.members(cfg, projectId);
  // Steps 6-8: the permission over every member record; for one below a direct member, whether its parent's record may be named.
  const permitted = new Set<string>();
  const nameable = new Set<string>();
  for (const member of members) {
    if (authorize(cfg.dataDir, principal, permission, 'project', member.recordId).value === 'yes') permitted.add(member.recordId);
  }
  for (const member of members) {
    const parent = member.parentRecordId;
    if (parent === undefined || permitted.has(parent) || authorize(cfg.dataDir, principal, PROJECT_READ_CAPABILITY, 'project', parent).value === 'yes') {
      nameable.add(member.recordId);
    }
  }
  // Steps 9-10: a member the caller may not act on refuses, executing nothing, named or counted.
  const refused = members.filter((m) => !permitted.has(m.recordId));
  if (refused.length > 0) {
    const named = refused.filter((m) => nameable.has(m.recordId)).map((m) => `"${m.alias}"`);
    const counted = refused.length - named.length;
    const listed = [...named, ...(counted > 0 ? [`and ${counted} member project(s) you cannot read`] : [])].join(', ');
    throw new ForbiddenError(`caller may not ${wording.covers}: it needs ${permission} over each (${listed}); ${wording.whole}`);
  }
  // Step 11: the members, every one authorized.
  return members;
}

// ── dev history: a hosted project's checkpoints and the reset of its dev ──

/**
 * sdd_checkpoint on a hosted project: list needs project:read over the
 * project's own record; take and remove need project:write over it, and take
 * project:read over every member record of its family subtree too (it copies
 * each member's design and writes only the project's own checkpoint store).
 * `approval` refuses as `no` does: a checkpoint runs no approval request. Who
 * takes or removes it is the caller's subject; the agent label the call
 * names, else the caller's token label when it calls with an API key (a web
 * session names neither: no via). A take or a remove appends a
 * security-level audit event, best effort. Answers the CheckpointAnswer.
 */
export function checkpoint(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
  action: CheckpointAction,
  name?: string,
  keep?: boolean,
  agent?: string,
): CheckpointAnswer {
  // Step 1.
  const principal = requirePrincipal(cfg, credential);
  // Step 2: project:read to list, project:write to take or remove.
  const needed = action === 'list' ? PROJECT_READ_CAPABILITY : PROJECT_WRITE_CAPABILITY;
  const decided = authorize(cfg.dataDir, principal, needed, 'project', projectId);
  // Steps 3-4: a checkpoint runs no approval request.
  if (decided.value !== 'yes') {
    throw new ForbiddenError(`caller may not ${action} this project's checkpoints: it needs ${needed} over it (decided at ${describeDecision(decided)})`);
  }
  const by = describeApprover(approverOf(principal.subject));
  const via = historyViaOf(principal, credential, agent);
  let answer: CheckpointAnswer;
  let members: HostedStageMember[] = [];
  // Step 5: by action.
  if (action === 'list') {
    // Steps 6-7: continue to the member entries the caller may read.
    return readableCheckpoints(cfg, principal, projectId, { action, checkpoints: hostedDevHistory.checkpoints(cfg, projectId) });
  } else if (action === 'remove') {
    if (name === undefined || name.trim() === '') throw new Error('sdd_checkpoint remove needs the checkpoint\'s name (name)');
    // Steps 8-9.
    const removed: Checkpoint = hostedDevHistory.remove(cfg, projectId, name, by, via);
    answer = { action, removed };
  } else {
    // Step 10: the family authorized with project:read before anything of it is read or locked.
    members = authorizeFamily(cfg, principal, projectId, PROJECT_READ_CAPABILITY);
    // Step 11.
    const taken: CheckpointTaken = hostedDevHistory.take(cfg, projectId, {
      ...(name !== undefined && name !== '' ? { name } : {}),
      keep: keep === true,
      by,
      via,
    }, members);
    answer = { action, taken };
  }
  // Steps 12-15: the audit event, best effort.
  tryAppendAudit(cfg, answer.taken !== undefined
    ? buildAuditEvent(principal, 'checkpoint.taken', 'security', {
      category: 'project',
      target: projectId,
      projectId,
      metadata: JSON.stringify({
        kind: 'checkpoint:take',
        by,
        via,
        checkpoint: answer.taken.checkpoint.name,
        kept: answer.taken.checkpoint.kept,
        dropped: answer.taken.dropped,
        ...(members.length > 0 ? { members: members.map((m) => ({ alias: m.alias, record: m.recordId })) } : {}),
      }),
    })
    : buildAuditEvent(principal, 'checkpoint.removed', 'security', {
      category: 'project',
      target: projectId,
      projectId,
      metadata: JSON.stringify({ kind: 'checkpoint:remove', by, via, checkpoint: answer.removed?.name }),
    }));
  // Steps 16-19: the member entries the caller may read, the others counted.
  return readableCheckpoints(cfg, principal, projectId, answer);
}

/**
 * checkpoint steps 16-18: every checkpoint the answer carries (listed, taken
 * or removed) as the caller may see it — each member entry (a project other
 * than the project's own) whose member record of the family subtree the
 * caller may not read (project:read) is left out and counted on its
 * checkpoint (hiddenProjects, absent when none was); a project id no member
 * record of the family holds now is unreadable. The project's own entry and
 * every readable one stay. Never written to the store: an answer only.
 */
function readableCheckpoints(cfg: HostConfig, principal: Principal, projectId: string, answer: CheckpointAnswer): CheckpointAnswer {
  const all = [...(answer.checkpoints ?? []), ...(answer.taken ? [answer.taken.checkpoint] : []), ...(answer.removed ? [answer.removed] : [])];
  const hasMember = all.some((c) => c.projects.some((p, i) => !isOwnEntry(p, i)));
  if (!hasMember) return answer;
  // The member records of the family subtree now, by project id; a family the hosting server cannot read holds none.
  let recordOf: Map<string, string>;
  try {
    recordOf = new Map(hostedPromotion.members(cfg, projectId).map((m) => [m.projectId, m.recordId] as const));
  } catch {
    recordOf = new Map();
  }
  const decided = new Map<string, boolean>();
  const readable = (memberProjectId: string): boolean => {
    const record = recordOf.get(memberProjectId);
    if (record === undefined) return false;
    let yes = decided.get(record);
    if (yes === undefined) {
      // Step 17.
      yes = authorize(cfg.dataDir, principal, PROJECT_READ_CAPABILITY, 'project', record).value === 'yes';
      decided.set(record, yes);
    }
    return yes;
  };
  // Step 18.
  const seen = (c: Checkpoint): Checkpoint => {
    const projects = c.projects.filter((p, i) => isOwnEntry(p, i) || readable(p.projectId));
    const hidden = c.projects.length - projects.length;
    return { ...c, projects, ...(hidden > 0 ? { hiddenProjects: hidden } : {}) };
  };
  return {
    ...answer,
    ...(answer.checkpoints !== undefined ? { checkpoints: answer.checkpoints.map(seen) } : {}),
    ...(answer.taken !== undefined ? { taken: { ...answer.taken, checkpoint: seen(answer.taken.checkpoint) } } : {}),
    ...(answer.removed !== undefined ? { removed: seen(answer.removed) } : {}),
  };
}

/** A checkpoint's own entry: the first one, naming no alias; every other is a member entry. */
function isOwnEntry(entry: Checkpoint['projects'][number], index: number): boolean {
  return index === 0 && entry.alias === undefined;
}

/**
 * sdd_reset_dev on a hosted project: the caller needs project:write over the
 * project's own record and over every member record of its family subtree
 * (a reset replaces each member's dev with it). `approval` refuses as `no`
 * does. Resets with the caller's subject as who resets and the agent label
 * the call names, else the caller's token label when it calls with an API key
 * (a web session names neither: no via). A reset that wrote appends a
 * security-level dev.reset audit event, best effort. Answers the ResetOutcome.
 */
export function resetDev(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
  source: string,
  discard?: boolean,
  dryRun?: boolean,
  agent?: string,
): ResetOutcome {
  // Step 1.
  const principal = requirePrincipal(cfg, credential);
  // Step 2.
  const decided = authorize(cfg.dataDir, principal, PROJECT_WRITE_CAPABILITY, 'project', projectId);
  // Steps 3-4: a reset runs no approval request.
  if (decided.value !== 'yes') {
    throw new ForbiddenError(`caller may not reset this project's dev: it needs project:write over it (decided at ${describeDecision(decided)})`);
  }
  // Step 5: the family authorized with project:write before anything of it is read or locked.
  const members = authorizeFamily(cfg, principal, projectId, PROJECT_WRITE_CAPABILITY);
  // Step 6: the ResetRequest.
  const by = describeApprover(approverOf(principal.subject));
  const via = historyViaOf(principal, credential, agent);
  // Step 7.
  // Steps 7-8: the validator's approval identity as the reader a written reset judges each restored record by, as lock-check does.
  const outcome = hostedDevHistory.reset(cfg, projectId, { source, discard: discard === true, dryRun: dryRun === true, by, via, identity: computeApprovalId }, members);
  // Steps 8-12: a reset that wrote is audited, best effort.
  if (outcome.wrote) {
    const byProject = new Map(members.map((m) => [m.projectId, m] as const));
    const reset = outcome.projects.filter((p) => p.alias !== undefined).map((p) => ({
      alias: p.alias,
      ...(byProject.has(p.projectId) ? { record: byProject.get(p.projectId)!.recordId } : {}),
      from: p.from,
    }));
    tryAppendAudit(cfg, buildAuditEvent(principal, 'dev.reset', 'security', {
      category: 'project',
      target: projectId,
      projectId,
      metadata: JSON.stringify({
        kind: 'dev:reset',
        by,
        via,
        source: outcome.source,
        discarded: outcome.discarded,
        ...(reset.length > 0 ? { members: reset } : {}),
      }),
    }));
  }
  // Step 13.
  return outcome;
}

/** promoteStage step 12: each member's impact as the caller may see it, by the same rule as the root's. */
function readableMembers(cfg: HostConfig, principal: Principal, outcome: PromotionOutcome): PromotionOutcome {
  if (outcome.members === undefined) return outcome;
  let refusal = outcome.refusal;
  const members = outcome.members.map((m) => {
    if (m.impact === undefined) return m;
    // The member's broken list inside the family's refusal is redacted with its impact.
    const seen = readableConsumers(cfg, principal, { stage: outcome.stage, impact: m.impact, ...(refusal !== undefined ? { refusal } : {}) });
    refusal = seen.refusal;
    return { ...m, impact: seen.impact! };
  });
  return { ...outcome, members, ...(refusal !== undefined ? { refusal } : {}) };
}

/**
 * promoteStage step 12: every member entry of the outcome follows the naming
 * rule — entries exist only for declarations; an entry for a declared member
 * outside the authorized members (the gate's answer that the family differs
 * from what was authorized) is taken out of the members, by its project id
 * against the authorized set, never by reading the refusal text: the gate
 * already left it out of the text and counted it, and counted every project id
 * no declaration stands for (the run named its authorized members). Every
 * other entry stays named — an id-less one (a declaration that cannot be
 * opened, an id-less member) is the caller's own declaration, named by its
 * alias as the gate's text names it. The project ids an entry's key records
 * (`members`) are kept to the authorized set: a held version may record a
 * member no longer in the family, which no declaration stands for.
 */
function authorizedMembers(outcome: PromotionOutcome, authorized: HostedStageMember[]): PromotionOutcome {
  if (outcome.members === undefined) return outcome;
  const ids = new Set(authorized.map((m) => m.projectId));
  const kept = outcome.members.filter((m) => m.projectId === undefined || ids.has(m.projectId));
  return { ...outcome, members: kept.map((m) => (m.members === undefined ? m : { ...m, members: Object.fromEntries(Object.entries(m.members).filter(([id]) => ids.has(id))) })) };
}

/**
 * promoteStage steps 10-12: the impact as the caller may see it — each consumer
 * whose hosted record the caller may not read (project:read) is taken out of
 * the consumers, the broken list and the searched records, and counted in the
 * note ("and N projects you cannot read"); a broken-consumer refusal names
 * only the readable ones.
 */
function readableConsumers(cfg: HostConfig, principal: Principal, outcome: PromotionOutcome): PromotionOutcome {
  const impact = outcome.impact;
  if (impact === undefined || !impact.lookedFor) return outcome;
  const readable = (name: string): boolean => {
    const id = name.startsWith('hosted:') ? name.slice('hosted:'.length) : name;
    return authorize(cfg.dataDir, principal, PROJECT_READ_CAPABILITY, 'project', id).value === 'yes';
  };
  const consumers = impact.consumers.filter((c) => readable(c.project));
  const hidden = new Set(impact.consumers.filter((c) => !readable(c.project)).map((c) => c.project)).size;
  const broken = impact.broken.filter(readable);
  const hiddenBroken = impact.broken.length - broken.length;
  const searched = impact.searched.filter(readable);
  // The readable names, then the unreadable count ("and N ..." after a name, alone without one).
  const listed = (names: string[], unread: number): string => [
    ...names.map((n) => `"${n}"`),
    ...(unread > 0 ? [`${names.length > 0 ? 'and ' : ''}${unread} project(s) you cannot read`] : []),
  ].join(', ');
  const found = consumers.length === 0 && hidden === 0
    ? 'no consumer there pins this project at the stage'
    : `${consumers.length} readable consumer(s) pin this project at "${outcome.stage}" (${listed(consumers.map((c) => c.project), hidden)})`;
  const breaks = broken.length + hiddenBroken === 0
    ? 'none breaks'
    : `${broken.length + hiddenBroken} break (${listed(broken, hiddenBroken)})`;
  const note = `read the ${searched.length} hosted record(s): ${found}${consumers.length + hidden > 0 ? `; ${breaks}` : ''}`;
  // The broken list in the refusal (the root's, or a member's within the family's refusal) follows the same rule.
  const brokenList = `consumers: ${impact.broken.join(', ')}.`;
  const refusal = outcome.refusal !== undefined && impact.broken.length > 0 && outcome.refusal.includes(brokenList)
    ? outcome.refusal.replace(brokenList, `consumers: ${[...broken, ...(hiddenBroken > 0 ? [`${hiddenBroken} project(s) you cannot read`] : [])].join(', ')}.`)
    : outcome.refusal;
  return {
    ...outcome,
    impact: {
      ...impact,
      consumers,
      broken,
      searched,
      note,
      ...(hidden > 0 ? { hiddenConsumers: hidden } : {}),
      ...(hiddenBroken > 0 ? { hiddenBroken } : {}),
    },
    ...(refusal !== undefined ? { refusal } : {}),
  };
}

/**
 * Every stage of a hosted project's ladder with the version its stage store
 * holds and all its versions: the caller needs project:read over it.
 */
export function stageVersions(cfg: HostConfig, credential: string | null, projectId: string): StageHolding[] {
  // Steps 1-4.
  requireReader(cfg, credential, projectId, 'reading the stages');
  // Steps 5-6.
  return hostedPromotion.versions(cfg, projectId);
}

/**
 * Remove versions a stage of a hosted project does not hold now: the caller
 * needs stage:promote over the project's own record, resolved yes; a held
 * version refuses. A security-level audit event names the caller, the stage
 * and the numbers removed, best effort.
 */
export function pruneStage(cfg: HostConfig, credential: string | null, projectId: string, stage: string, numbers: number[]): number[] {
  // Steps 1-4.
  const principal = requirePromoter(cfg, credential, projectId, 'prune');
  // Step 5.
  const removed = hostedPromotion.prune(cfg, projectId, stage, numbers);
  // Steps 6-9.
  tryAppendAudit(cfg, buildAuditEvent(principal, 'stage.pruned', 'security', {
    category: 'project',
    target: projectId,
    projectId,
    metadata: JSON.stringify({ kind: 'stage:prune', stage, removed }),
  }));
  // Step 10.
  return removed;
}

/**
 * Put a stage version bundle back into a hosted project's stage store, held
 * by no stage: the caller needs stage:promote over the project's own record,
 * resolved yes (an import runs no approval request). Only a version the
 * stage's history records as released is put back (the stage recorder's
 * refusals rise unchanged). A security-level stage.imported audit event names
 * the caller, the stage and the number, best effort.
 */
export function importStageVersion(cfg: HostConfig, credential: string | null, projectId: string, bundle: Uint8Array): StageVersion {
  // Steps 1-4.
  const principal = requirePromoter(cfg, credential, projectId, 'import versions into');
  // Step 5.
  const version = hostedPromotion.unpackVersion(cfg, projectId, bundle);
  // Steps 6-9.
  tryAppendAudit(cfg, buildAuditEvent(principal, 'stage.imported', 'security', {
    category: 'project',
    target: projectId,
    projectId,
    metadata: JSON.stringify({ kind: 'stage:import', stage: version.stage, number: version.number }),
  }));
  // Step 10.
  return version;
}

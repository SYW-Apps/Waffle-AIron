import { WAIRON_VERSION } from '../config/defaults.js';
import { isBuildStale } from '../mcp/build.js';
import { authenticateSession } from './auth.js';
import { visibleScopes, actionableProjectIds, isInstanceAdmin } from './authorization.js';
import { existingProjectRoot, listProjectRecords, planMemberRecords } from './projects.js';
import * as hostCore from './adapters/core.js';
import { runWithProjectRoot } from '../utils/fs.js';
import type { ClonedFrom } from '../models/clone-origin.js';
import { listProjectPlacements } from './organization.js';
import {
  destroyProject as adminDestroyProject,
} from './admin.js';
import { initializeProjectWithProfile } from './policy.js';
import {
  lockProject as lifecycleLockProject,
  reviewProject as lifecycleReviewProject,
  approveDesign as lifecycleApproveDesign,
  ruleFindings as lifecycleRuleFindings,
} from './projectlifecycle.js';
import * as approvalPolicy from './approval-policy.js';
import type { ApprovalSettings, ApprovalSettingsOverride, DesignReview } from '../core/index.js';
import type { DevReviewState } from './dev-commands.js';
import type { FindingRulingRequest } from '../core/reviews.js';
import type {
  DevStatus,
  GovernedProjectCreation,
  HostConfig,
  HostedProjectRecord,
  ProjectActionOutcome,
  ProjectInitRequest,
  ProjectProfileSelection,
} from './types.js';

// ---------------------------------------------------------------------------
// Web Project Orchestrator (sdd_host)
//
// Server-side project-lifecycle workflows for the unified web UI, on the PUBLIC
// data plane. Every method is browser-session authenticated (a ws_ session is a
// first-class data-plane credential that resolves to a Principal exactly like a
// bearer token).
//
// create/lock/destroy are THIN forwards to the admin orchestrator,
// passing the session id AS the credential. Those admin functions authorize
// through permission rules (project:create / project:write /
// project:admin over the org tree) and re-validate, so a signed-in human manages
// exactly the projects their permissions allow — no new authorization surface is
// introduced here.
//
// listProjects is OWNED here because the admin orchestrator's list is
// master-only (requireAdmin). It resolves the session to a Principal, computes
// the caller's project:read visible scopes, and returns only the project records
// they can act on.
// ---------------------------------------------------------------------------

/**
 * Resolve the session to a Principal, compute the caller's VISIBLE projects
 * over the organization tree, and return the hosted project records they can act
 * on. "Can act on" is the UNION of project:read, project:write, and
 * project:admin actionable scopes: a user who can WRITE (or admin) a project
 * must be able to SEE it and open its canvas even without an explicit
 * project:read grant — capabilities are independent atoms in permission rules, so
 * this consumer-side union is where "any access → visible" is expressed (the
 * same pattern as the landscape readView's read ∪ admin). Breadcrumb (context)
 * scopes are excluded: an ancestor shown only for navigation is not a project
 * the caller may open. An expired/absent session → an empty result, never a
 * throw. A read; not audited.
 */
export function listProjects(cfg: HostConfig, sessionId: string): HostedProjectRecord[] {
  // The records leave through /web/projects: the server's absolute filesystem
  // path (rootPath) is never part of what a browser session reads.
  // step 1: resolve the browser session to a Principal (unauthenticated → sees nothing).
  const principal = authenticateSession(cfg.dataDir, sessionId);

  // step 2: list all hosted project records.
  const records = listProjectRecords(cfg.dataDir);

  // step 3: annotate each record with its home unit — its 'owner' placement — so
  // the UI shows where a project lives without a second round-trip.
  const ownerUnit = new Map<string, string>();
  for (const p of listProjectPlacements(cfg.dataDir)) {
    if (p.role === 'owner' && !ownerUnit.has(p.projectId)) ownerUnit.set(p.projectId, p.unitId);
  }
  const enrich = (rs: HostedProjectRecord[]): HostedProjectRecord[] =>
    rs.map((r) => ({ ...r, rootPath: '', unitId: ownerUnit.get(r.id) }));

  // step 4: an instance-admin sees the whole instance, including projects not yet
  // placed in any organization unit (which no unit-scoped permission can reach).
  if (isInstanceAdmin(principal)) return enrich(records);

  // step 5: otherwise keep the projects the caller can act on in ANY way —
  // read, write, or admin (the consumer-side capability union).
  const inScope = new Set<string>([
    ...actionableProjectIds(visibleScopes(cfg.dataDir, principal, 'project:read')),
    ...actionableProjectIds(visibleScopes(cfg.dataDir, principal, 'project:write')),
    ...actionableProjectIds(visibleScopes(cfg.dataDir, principal, 'project:admin')),
  ]);
  return enrich(records.filter((r) => inScope.has(r.id)));
}

/**
 * Create a hosted project placed in the REQUIRED owner unit, optionally with a
 * profile selection. Builds a ProjectInitRequest and forwards to
 * project_policy_orchestrator.initializeProjectWithProfile with the session as
 * the credential, so the instance pack policy (required/default packs, profile
 * requirements, enforcement mode) applies to a web create exactly as it does to
 * the MCP init — project:create over the unit is enforced there.
 */
export function createProject(
  cfg: HostConfig,
  sessionId: string,
  id: string,
  unitId: string,
  profileSelection?: ProjectProfileSelection,
): GovernedProjectCreation {
  // step 1: the init request (id, REQUIRED owner unit, optional profile).
  const request: ProjectInitRequest = {
    id,
    ownerUnitId: unitId,
    ...(profileSelection !== undefined ? { profileSelection } : {}),
  };
  // Steps 2-3: forward, and answer the GovernedProjectCreation — the record with
  // what the policy applied, which the web UI shows after creation.
  const creation = initializeProjectWithProfile(cfg, sessionId, request);
  // The created record answers a browser: no absolute server path in it.
  return { ...creation, record: { ...creation.record, rootPath: '' } };
}

/**
 * Lock a project: the same action the MCP lock tool runs for the signed-in
 * principal. Forwards to project_lifecycle_orchestrator.lockProject passing the
 * sessionId as the credential — it locks the design once it is approved on its
 * review page, and is refused naming what is missing until then; it never
 * creates an approval request. The permission check lives there, so this route
 * cannot bypass it.
 */
export function lockProject(cfg: HostConfig, sessionId: string, projectId: string, expectedStateId?: string): ProjectActionOutcome {
  // A web lock without the identity of a review the page showed only carries out an approval already recorded (null).
  return lifecycleLockProject(cfg, sessionId, projectId, undefined, expectedStateId ?? null); // step 1 (forward)
}

/**
 * What the human reviewing a project's design is shown: forwards to
 * project_lifecycle_orchestrator.reviewProject with the session as the
 * credential (project:read over the project enforced there).
 */
export function review(cfg: HostConfig, sessionId: string, projectId: string): DevReviewState {
  return lifecycleReviewProject(cfg, sessionId, projectId); // step 1 (forward)
}

/**
 * The human's Approve of a project's design as it stands: forwards to
 * project_lifecycle_orchestrator.approveDesign with the session as the
 * credential (approval:decide over the project's own record enforced there).
 */
export function approve(cfg: HostConfig, sessionId: string, projectId: string, expectedStateId: string): DesignReview {
  return lifecycleApproveDesign(cfg, sessionId, projectId, expectedStateId); // step 1 (forward)
}

/**
 * iweb_project_orchestrator.ruleFindings — the review page's Ignore and Undo on
 * findings of a project's agent review. Forwards to
 * project_lifecycle_orchestrator.ruleFindings with the session as the
 * credential (approval:decide over the project enforced there).
 */
export function ruleFindings(
  cfg: HostConfig,
  sessionId: string,
  projectId: string,
  reviewedAt: string,
  rulings: FindingRulingRequest[],
  undo?: boolean,
): DesignReview {
  return lifecycleRuleFindings(cfg, sessionId, projectId, reviewedAt, rulings, undo); // step 1 (forward)
}

/**
 * The approval settings in force for a project, each with the level it came
 * from: forwards to approval_policy_orchestrator.settingsFor with the session
 * as the credential (project:read enforced there).
 */
export function approvalSettings(cfg: HostConfig, sessionId: string, projectId: string): ApprovalSettings {
  return approvalPolicy.settingsFor(cfg, sessionId, projectId); // step 1 (forward)
}

/**
 * Change a project's own approval override: forwards to
 * approval_policy_orchestrator.configureProject with the session as the
 * credential (project:admin over the project enforced there, and a field an
 * enforced instance default states refused).
 */
export function configureApprovalSettings(
  cfg: HostConfig,
  sessionId: string,
  projectId: string,
  change: ApprovalSettingsOverride,
  reset?: boolean,
): ApprovalSettings {
  return approvalPolicy.configureProject(cfg, sessionId, projectId, change, reset); // step 1 (forward)
}

/**
 * Deregister a project and its tree. Forwards to admin_orchestrator.destroyProject
 * passing the sessionId as the credential — project:admin permission is enforced there.
 */
export function destroyProject(cfg: HostConfig, sessionId: string, id: string): void {
  adminDestroyProject(cfg, sessionId, id); // step 1 (forward)
}

/** The record the local development server serves its project as (registered at start). */
const DEV_PROJECT_ID = 'local';

/**
 * iweb_project_orchestrator.devStatus — what did not load of the development
 * server's family, for the web app's banner. A live read of the members the
 * served project declares on disk (nothing is persisted), so fixing a member
 * clears its problem without a restart. A hosted instance, or a caller that is
 * not signed in, answers devMode false with no problems.
 */
export function devStatus(cfg: HostConfig, sessionId: string): DevStatus {
  // Step 1.
  const principal = authenticateSession(cfg.dataDir, sessionId);
  // Steps 2-3.
  if (!principal.authenticated || cfg.devMode !== true) return { devMode: false, problems: [] };
  // Step 4.
  const members = planMemberRecords(cfg.dataDir, DEV_PROJECT_ID);
  // Steps 5-6.
  const problems = members
    .filter((m) => m.action === 'unreadable')
    .map((m) => ({
      member: m.qualifier,
      ...(m.record.memberPath ? { path: m.record.memberPath } : {}),
      reason: m.reason ?? 'it cannot be read',
    }));
  // Step 6: the served project's root.
  const root = existingProjectRoot(cfg.dataDir, DEV_PROJECT_ID);
  // Step 7: its configuration, for clonedFrom when it is a clone.
  const clonedFrom = root === null ? undefined : servedClonedFrom(root);
  // Step 8: has the build this process started from changed on disk since (a rebuild or an install)?
  const staleBuild = cfg.buildStamp !== undefined && isBuildStale(cfg.buildStamp);
  // Step 9: the version this process started with (a server left running across an install still names the older one), and clonedFrom.
  return { devMode: true, problems, version: WAIRON_VERSION, ...(staleBuild ? { staleBuild: true } : {}), ...(clonedFrom ? { clonedFrom } : {}) };
}

/** Step 7: the served project's clonedFrom; a configuration that cannot be read leaves it out, as the problems already say why. */
function servedClonedFrom(root: string): ClonedFrom | undefined {
  try {
    return runWithProjectRoot(root, () => hostCore.loadProjectConfig())?.clonedFrom;
  } catch {
    return undefined;
  }
}

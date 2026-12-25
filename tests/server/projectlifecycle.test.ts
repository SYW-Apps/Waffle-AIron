import { identity as shownIdentity } from '../../src/server/hosted-lock.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import {
  initializeProject,
  lockProject,
  approveDesign,
  getApprovalStatus,
  listPendingRequests,
  decideRequest,
  executeApprovedRequest,
  awaitApproval,
} from '../../src/server/projectlifecycle.js';
import { createProject } from '../../src/server/admin.js';
import * as hostedLock from '../../src/server/hosted-lock.js';

/** The hosted lock of a project's own record. */
const executeApprovedLock = (c: HostConfig, id: string, approver: ApproverIdentity): LockRecord => hostedLock.execute(c, id, approver).record;
import { LockValidationError } from '../../src/server/errors.js';
import { setPackPolicyRecord } from '../../src/server/policy.js';
import * as hostCore from '../../src/server/adapters/core.js';
import { computeApprovalId } from '../../src/server/adapters/validator.js';
import { runWithProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { readLockRecordAt } from '../../src/core/lockfile.js';
import { createMember } from '../../src/core/provision.js';
import { writeMemberProject } from '../helpers/member-project.js';
import type { SubsystemSpec } from '../../src/models/index.js';
import { projectConfigRepositoryAt } from '../../src/config/project-config.js';
import { seedChainedMember, seedSubsystem } from './helpers.js';
import { upgradeMembers as upgradeMemberRecords } from '../../src/server/members.js';
import { createUnit, placeProject as placeProjectInUnit } from '../../src/server/organization.js';
import { listProjectPacks } from '../../src/server/packs.js';
import { UnauthenticatedError, ForbiddenError } from '../../src/server/errors.js';
import { createCredential, hashToken } from '../../src/server/credentials.js';
import { createProjectRecord, existingProjectRoot } from '../../src/server/projects.js';
import { listApprovalRequests } from '../../src/server/approvals.js';
import { setAssignment } from '../../src/server/permissions.js';
import { queryAuditEvents } from '../../src/server/audit.js';
import { readYamlFile } from '../../src/utils/yaml.js';
import type {
  ApiKeyRecord,
  ApprovalRequest,
  Capability,
  HostConfig,
  InstancePackPolicy,
  OrganizationUnitRecord,
  PermissionValue,
  PrincipalSubject,
  ScopeKind,
} from '../../src/server/types.js';
import type { ApproverIdentity } from '../../src/models/lock.js';

/** A hosted approver, the way the lifecycle orchestrator resolves one from an
 *  authenticated principal. */
const TEST_APPROVER: ApproverIdentity = { id: 'u-test', name: 'Tester', source: 'hosted' };

// ---------------------------------------------------------------------------
// Project Lifecycle Orchestrator (sdd_host) — exercised through the exported
// orchestrator functions against a real <dataDir> with real minted credentials,
// mirroring identity.test.ts. Covers EXECUTE-PRIMARY semantics: a yes-valued
// permission executes the action directly (completed outcome), an
// approval-valued permission creates a pending ApprovalRequest (pending-approval
// outcome), and a no-valued permission is 403. Also covers decide auto-execution
// (approved = done), the self-approval rejection, awaitApproval long-polling,
// lazy expiry, best-effort audit appends, and end-to-end execution that actually
// provisions on disk.
// ---------------------------------------------------------------------------

const MASTER = 'master-credential-secret-value';
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function subject(over: Partial<PrincipalSubject> = {}): PrincipalSubject {
  return { userId: 'u-x', kind: 'human', issuer: 'local', ...over };
}

/** A full InstancePackPolicy with permissive defaults, overridable per test. */
function samplePolicy(over: Partial<InstancePackPolicy> = {}): InstancePackPolicy {
  return {
    id: 'inst-policy',
    requiredGlobalPacks: [],
    defaultProjectPacks: [],
    allowedProfileIds: [],
    requiredProfileIds: [],
    blockedPackNames: [],
    requireProfileSelection: false,
    enforcementMode: 'warn',
    updatedAt: '',
    ...over,
  };
}

describe('project lifecycle orchestrator (sdd_host)', () => {
  let dataDir: string;
  let cfg: HostConfig;
  let approvalsPath: string;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-lifecycle-'));
    fs.mkdirSync(dataDir, { recursive: true });
    approvalsPath = path.join(dataDir, 'approvals.json');
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...savedEnv };
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  });

  /** Mint a stored grants-free token owned by `userId`; returns the plaintext.
   *  Permissions come exclusively from the assignment grid (see allow()). */
  function mintToken(id: string, userId: string, projects: string[] = ['*']): string {
    const token = 'wk_' + crypto.randomBytes(8).toString('hex');
    const record: ApiKeyRecord = {
      id,
      keyHash: hashToken(token),
      projects,
      createdAt: new Date().toISOString(),
      ownerSubject: subject({ userId }),
    };
    createCredential(dataDir, record);
    return token;
  }

  /** Seed one assignment in the permission grid: the ONLY way a non-admin
   *  subject gains authority under the resolver model. */
  function allow(
    userId: string,
    capability: Capability,
    scopeKind: ScopeKind,
    scopeId: string | undefined,
    value: PermissionValue,
  ): void {
    setAssignment(dataDir, {
      id: '',
      subjectKind: 'user',
      subjectId: userId,
      scopeKind,
      ...(scopeId !== undefined ? { scopeId } : {}),
      capability,
      value,
      createdAt: '',
    });
  }

  /** Create an organization unit (projects must be placed somewhere). */
  function seedUnit(name: string): OrganizationUnitRecord {
    return createUnit(dataDir, {
      id: '',
      name,
      slug: name,
      kind: 'team',
      status: 'active',
      createdAt: '',
      createdBy: subject(),
    });
  }

  /** Create a project through the admin plane (MASTER) placed in a fresh unit. */
  function seedProject(projectId: string): OrganizationUnitRecord {
    const unit = seedUnit(`unit-${projectId}`);
    createProject(cfg, MASTER, projectId, unit.id);
    // A design below the L0, so the lock has something to approve.
    seedSubsystem(existingProjectRoot(dataDir, projectId)!, 'core');
    invalidateSpecCache();
    return unit;
  }

  function seedApprovals(records: ApprovalRequest[]): void {
    fs.writeFileSync(approvalsPath, JSON.stringify(records));
  }

  /** The human's Approve on the review page (MASTER approves), then the lock by `credential`: the lock is an action that carries out an approval. */
  function approveAndLock(credential: string, projectId: string): ReturnType<typeof lockProject> {
    approveDesign(cfg, MASTER, projectId, shownIdentity(cfg, projectId));
    return lockProject(cfg, credential, projectId);
  }

  /** A pending project:init request by a fresh requester (project:create is `approval` over a fresh unit): the vehicle for the approval-request flow. */
  function pendingRequest(userId: string, projectId: string): { requester: string; request: ApprovalRequest } {
    const unit = seedUnit(`req-${projectId}`);
    const requester = mintToken(`t-${userId}`, userId);
    allow(userId, 'project:create', 'unit', unit.id, 'approval');
    const request = initializeProject(cfg, requester, { id: projectId, ownerUnitId: unit.id }).approval!;
    return { requester, request };
  }

  /** A pending project:init request recorded against an EXISTING project (what a scoped decider's reach is judged by). */
  function seededRequestFor(id: string, projectId: string, userId: string): ApprovalRequest {
    const request: ApprovalRequest = {
      id,
      kind: 'project:init',
      status: 'pending',
      requestedBy: subject({ userId }),
      projectId,
      summary: `Initialize project ${projectId}`,
      createdAt: nowIso(),
      expiresAt: new Date(Date.now() + SEVEN_DAYS_MS).toISOString(),
    };
    return request;
  }

  const nowIso = () => new Date().toISOString();
  const decision = (requestId: string, approved: boolean, reason?: string) => ({
    requestId,
    approved,
    ...(reason !== undefined ? { reason } : {}),
    decidedBy: subject({ userId: 'CLIENT-SUPPLIED' }),
    decidedAt: nowIso(),
  });

  // ── initializeProject: execute-primary ──────────────────────────────────────

  it('yes → executes directly: the project is provisioned and placed, outcome completed, no approval is created', () => {
    const unit = seedUnit('makers');
    const creator = mintToken('cr', 'u-creator');
    allow('u-creator', 'project:create', 'unit', unit.id, 'yes');

    const outcome = initializeProject(cfg, creator, { id: 'alpha', displayName: 'Alpha', ownerUnitId: unit.id });

    expect(outcome.status).toBe('completed');
    expect(outcome.action).toBe('project:init');
    expect(outcome.summary).toContain('Initialized project "alpha"');
    expect(outcome.approval).toBeUndefined();

    // Really provisioned on disk and placed in the unit.
    const root = existingProjectRoot(dataDir, 'alpha');
    expect(root).toBeTruthy();
    expect(fs.existsSync(path.join(root!, '.wai', 'project.yaml'))).toBe(true);
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
    expect(queryAuditEvents(dataDir, { action: 'lifecycle.completed' }).length).toBeGreaterThanOrEqual(1);
  });

  it('approval → creates a pending project:init with a redacted summary, default 7-day expiry, and an info audit event; the project is NOT created', () => {
    const unit = seedUnit('requesters');
    const requester = mintToken('hp', 'u-hp');
    allow('u-hp', 'project:create', 'unit', unit.id, 'approval');
    const before = Date.now();

    const outcome = initializeProject(cfg, requester, { id: 'alpha', displayName: 'Alpha Project', ownerUnitId: unit.id });

    expect(outcome.status).toBe('pending-approval');
    expect(outcome.action).toBe('project:init');
    const req = outcome.approval!;
    expect(req.status).toBe('pending');
    expect(req.kind).toBe('project:init');
    expect(req.summary).toBe('Initialize project alpha (Alpha Project)');
    expect(req.payloadType).toBe('ProjectInitRequest');
    expect(JSON.parse(req.payload!).id).toBe('alpha');
    expect(req.projectId).toBe('alpha');
    expect(req.requestedBy.userId).toBe('u-hp');
    expect(req.requestedTokenId).toBe('hp');

    const ttl = Date.parse(req.expiresAt!) - before;
    expect(ttl).toBeGreaterThan(SEVEN_DAYS_MS - 60_000);
    expect(ttl).toBeLessThanOrEqual(SEVEN_DAYS_MS + 60_000);

    const ev = queryAuditEvents(dataDir, { action: 'approval.request.created' });
    expect(ev).toHaveLength(1);
    expect(ev[0].level).toBe('info');
    expect(ev[0].target).toBe(req.id);

    // The project itself is NOT created by a pending request.
    expect(existingProjectRoot(dataDir, 'alpha')).toBeNull();
  });

  it('no → 403: a subject with no project:create reach may not initialize (instance default is no)', () => {
    const unit = seedUnit('closed');
    const stranger = mintToken('st', 'u-stranger');
    expect(() => initializeProject(cfg, stranger, { id: 'nope', ownerUnitId: unit.id })).toThrow(ForbiddenError);
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
  });

  it('rejects a missing ownerUnitId — every project is placed at creation', () => {
    const requester = mintToken('nu', 'u-nu');
    expect(() =>
      initializeProject(cfg, requester, { id: 'unplaced' } as unknown as Parameters<typeof initializeProject>[2]),
    ).toThrow(/ownerUnitId is required/i);
  });

  it('rejects an id that already exists as a project', () => {
    const unit = seedUnit('dup-unit');
    createProjectRecord(dataDir, 'dup');
    const requester = mintToken('d', 'u-d');
    expect(() => initializeProject(cfg, requester, { id: 'dup', ownerUnitId: unit.id })).toThrow(/already exists/i);
  });

  it('rejects a structurally invalid project id', () => {
    const unit = seedUnit('iv-unit');
    const requester = mintToken('iv', 'u-iv');
    expect(() => initializeProject(cfg, requester, { id: 'Bad Id!', ownerUnitId: unit.id })).toThrow(/invalid project id/i);
  });

  // ── initializeProject × pack policy ─────────────────────────────────────────

  it('an enforcing (block) policy rejects a non-compliant request BEFORE the permission resolves, creating nothing', () => {
    const unit = seedUnit('blocked');
    setPackPolicyRecord(dataDir, samplePolicy({ enforcementMode: 'block', requireProfileSelection: true }));
    const requester = mintToken('bp', 'u-bp');
    allow('u-bp', 'project:create', 'unit', unit.id, 'yes');

    let caught: unknown;
    try {
      initializeProject(cfg, requester, { id: 'blocked-init', ownerUnitId: unit.id });
    } catch (e) {
      caught = e;
    }
    // Rejected with an actionable, findings-bearing message so the agent learns WHY.
    expect(caught).toBeInstanceOf(ForbiddenError);
    expect((caught as Error).message).toMatch(/policy violation/i);
    expect((caught as Error).message).toMatch(/profile selection is required/i);

    expect(listApprovalRequests(dataDir)).toHaveLength(0);
    expect(existingProjectRoot(dataDir, 'blocked-init')).toBeNull();
  });

  it('a warn-mode non-compliant request still proceeds on the approval path, with the findings appended to the summary', () => {
    const unit = seedUnit('warned');
    setPackPolicyRecord(dataDir, samplePolicy({ enforcementMode: 'warn', requireProfileSelection: true }));
    const requester = mintToken('wp', 'u-wp');
    allow('u-wp', 'project:create', 'unit', unit.id, 'approval');

    const outcome = initializeProject(cfg, requester, { id: 'warned-init', displayName: 'Warned', ownerUnitId: unit.id });
    expect(outcome.status).toBe('pending-approval');
    const req = outcome.approval!;
    expect(req.kind).toBe('project:init');
    // The base summary is preserved and the policy findings are appended for the approver.
    expect(req.summary).toContain('Initialize project warned-init (Warned)');
    expect(req.summary).toMatch(/policy findings:/i);
    expect(req.summary).toMatch(/profile selection is required/i);
    expect(listApprovalRequests(dataDir)).toHaveLength(1);
  });

  // ── lockProject: execute-primary ────────────────────────────────────────────

  it('the lock is refused until the design is approved, naming what is missing, and never creates a request', () => {
    seedProject('lock-first');

    expect(() => lockProject(cfg, MASTER, 'lock-first', '')).toThrow(/not approved for the lock.*No human has approved/s);
    expect(fs.existsSync(lockPathOf(existingProjectRoot(dataDir, 'lock-first')!))).toBe(false);
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
  });

  it('a decider locking with no agent approves as it locks: an unapproved design locks, the decider is the approver, no lockedVia and no request', () => {
    seedProject('lock-self');
    const decider = mintToken('ld', 'u-ld');
    allow('u-ld', 'approval:decide', 'project', 'lock-self', 'yes');

    const outcome = lockProject(cfg, decider, 'lock-self');
    expect(outcome.status).toBe('completed');
    expect(outcome.lock?.lockedBy.id).toBe('u-ld');
    expect(outcome.lock?.lockedVia).toBeUndefined();
    expect(listApprovalRequests(dataDir)).toHaveLength(0);

    // The master identity approves under its own name.
    seedProject('lock-self-master');
    const byMaster = lockProject(cfg, MASTER, 'lock-self-master');
    expect(byMaster.lock?.lockedBy.id).toBe('bootstrap');
    expect(byMaster.lock?.lockedVia).toBeUndefined();
  });

  it('a human approver locking a design their own record already certifies keeps it byte for byte; a kept lock settles no notice and is audited as kept (R1.7, R5.8, R5.13)', () => {
    seedProject('lock-keep');
    const decider = mintToken('lk', 'u-lk');
    allow('u-lk', 'approval:decide', 'project', 'lock-keep', 'yes');
    const first = lockProject(cfg, decider, 'lock-keep');
    expect(first.kept).toBeUndefined();
    const file = path.join(existingProjectRoot(dataDir, 'lock-keep')!, '.wai', 'lock.json');
    const before = fs.readFileSync(file, 'utf8');
    // An open notice of the project: a lock that writes nothing never settles it.
    const notice = {
      id: 'n'.repeat(43), projectId: 'lock-keep', stateId: shownIdentity(cfg, 'lock-keep'), kind: 'approval', reason: 'waits',
      recipients: ['u-lk'], raisedBy: 'agent', at: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(), dismissedBy: [],
    };
    fs.writeFileSync(path.join(dataDir, 'review-notices.json'), JSON.stringify([notice]));

    const again = lockProject(cfg, decider, 'lock-keep');
    expect(again.kept).toBe(true);
    expect(again.summary).toContain('Kept the lock record');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    const notices = JSON.parse(fs.readFileSync(path.join(dataDir, 'review-notices.json'), 'utf8')) as { projectId: string }[];
    expect(notices.map((n) => n.projectId)).toEqual(['lock-keep']);
    // The audit tells a kept lock from a written one.
    const results = queryAuditEvents(dataDir, { action: 'lifecycle.completed' })
      .filter((e) => e.projectId === 'lock-keep')
      .map((e) => (JSON.parse(e.metadata ?? '{}') as { result?: string }).result);
    expect(results.sort()).toEqual(['kept', 'written']);
  });

  it('a hosted lock of a tree holding the L0 and nothing below it writes nothing and says there is nothing to approve (R5.9)', () => {
    const unit = seedUnit('unit-bare');
    createProject(cfg, MASTER, 'bare', unit.id);
    const decider = mintToken('lb', 'u-lb');
    allow('u-lb', 'approval:decide', 'project', 'bare', 'yes');
    for (const via of [undefined, 'claude-code']) {
      const outcome = lockProject(cfg, decider, 'bare', via);
      expect(outcome).toMatchObject({ status: 'completed', nothingToApprove: true });
      expect(outcome.lock).toBeUndefined();
      expect(outcome.summary).toContain('Nothing approvable yet');
    }
    expect(fs.existsSync(path.join(existingProjectRoot(dataDir, 'bare')!, '.wai', 'lock.json'))).toBe(false);
    const results = queryAuditEvents(dataDir, { action: 'lifecycle.completed' }).map((e) => (JSON.parse(e.metadata ?? '{}') as { result?: string }).result);
    expect(results).toEqual(['nothing_to_approve', 'nothing_to_approve']);
  });

  it('the same decider locking as an agent (an agent label) is gated: refused until approved, then locks under the approver with lockedVia', () => {
    seedProject('lock-agent');
    const decider = mintToken('la', 'u-la');
    allow('u-la', 'approval:decide', 'project', 'lock-agent', 'yes');

    expect(() => lockProject(cfg, decider, 'lock-agent', '')).toThrow(/not approved for the lock/);
    expect(fs.existsSync(lockPathOf(existingProjectRoot(dataDir, 'lock-agent')!))).toBe(false);

    approveDesign(cfg, decider, 'lock-agent', shownIdentity(cfg, 'lock-agent'));
    const outcome = lockProject(cfg, decider, 'lock-agent', '');
    expect(outcome.status).toBe('completed');
    expect(outcome.lock?.lockedVia).toContain('la');
  });

  it('MASTER (instance-admin) approves the design, then locks it: completed outcome carrying the lock record, recorded under the approver', () => {
    seedProject('lock-now');

    const review = approveDesign(cfg, MASTER, 'lock-now', shownIdentity(cfg, 'lock-now'));
    expect(review.by).toBe('human');
    expect(review.reviewer.source).toBe('hosted');
    const outcome = lockProject(cfg, MASTER, 'lock-now');

    expect(outcome.status).toBe('completed');
    expect(outcome.action).toBe('project:lock');
    expect(outcome.lock?.status).toBe('ready');
    expect(outcome.lock?.lockedBy).toEqual(review.reviewer);
    expect(outcome.summary).toContain('Locked project "lock-now"');
    // An action, never a request: no approval request was ever created.
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
    expect(queryAuditEvents(dataDir, { action: 'design.approved' })[0].level).toBe('security');
  });

  it('a writer without approval:decide runs the lock once someone who may approve has approved: the record names the approver, never the writer', () => {
    seedProject('lock-later');
    const writer = mintToken('lr', 'u-lr');
    allow('u-lr', 'project:write', 'project', 'lock-later', 'yes');

    // Refused until approved — and the writer cannot approve.
    expect(() => lockProject(cfg, writer, 'lock-later')).toThrow(/not approved for the lock/);
    expect(() => approveDesign(cfg, writer, 'lock-later', shownIdentity(cfg, 'lock-later'))).toThrow(/approval:decide/);

    approveDesign(cfg, MASTER, 'lock-later', shownIdentity(cfg, 'lock-later'));
    const outcome = lockProject(cfg, writer, 'lock-later');
    expect(outcome.status).toBe('completed');
    expect(outcome.lock?.lockedBy.id).toBe('bootstrap');
    // A writer without an agent label is gated but records no lockedVia.
    expect(outcome.lock?.lockedVia).toBeUndefined();
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
  });

  it('a design that moved after its approval is refused: the approval was for another identity', () => {
    seedProject('moved');
    approveDesign(cfg, MASTER, 'moved', shownIdentity(cfg, 'moved'));
    const root = existingProjectRoot(dataDir, 'moved')!;
    seedSubsystem(root, 'late-sub');
    invalidateSpecCache();

    expect(() => lockProject(cfg, MASTER, 'moved', '')).toThrow(/The design moved since the human's approval|No human has approved/);
  });

  it('an approval:decide-valued-approval caller (not yes) who cannot write is refused', () => {
    seedProject('lock-approval-val');
    const caller = mintToken('lav', 'u-lav');
    allow('u-lav', 'project:write', 'project', 'lock-approval-val', 'approval');
    expect(() => lockProject(cfg, caller, 'lock-approval-val')).toThrow(ForbiddenError);
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
  });

  it('a no-valued (or unreachable) project:write is 403 for lock', () => {
    seedProject('proj-a');
    const reader = mintToken('ro', 'u-ro');
    allow('u-ro', 'project:read', 'project', 'proj-a', 'yes'); // read reach only

    expect(() => lockProject(cfg, reader, 'proj-a')).toThrow(ForbiddenError);
  });

  it('rejects an unknown project (after authorization resolves yes)', () => {
    // MASTER is instance-admin, so authorization passes and the failure is existence.
    expect(() => lockProject(cfg, MASTER, 'ghost')).toThrow(/unknown project/i);
  });

  it('rejects an unknown project for a writer too (no dangling requests)', () => {
    const requester = mintToken('gh', 'u-gh');
    allow('u-gh', 'project:write', 'project', 'ghost', 'yes');
    expect(() => lockProject(cfg, requester, 'ghost')).toThrow(/unknown project/i);
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
  });

  // ── a member's lock is its own record's (stage 7) ─────────────────────────
  //
  // Since stage 7 a member is a hosted record of its own: locking a member is
  // locking its record — its own tree, its own permission chain (a parent's
  // grant reaches it by inheritance), its own audit. Nothing is ever written at
  // the parent, and an unknown record fails loudly.

  /** Provision `projectId` with a member mounted at packages/<mountId> (itself
   *  provisioned so it locks on its own) and registered as a hosted record, plus
   *  a NON-member in-tree subsystem "plain". Returns both roots. */
  function seedChainedSubproject(projectId: string, mountId: string): { parent: string; child: string } {
    seedProject(projectId);
    const parent = existingProjectRoot(dataDir, projectId)!;
    const child = seedChainedMember(parent, mountId, `packages/${mountId}`);
    runWithProjectRoot(child, () => hostCore.provisionProject(mountId));
    seedSubsystem(child, `${mountId}-core`); // the member's own design below its L0
    seedSubsystem(parent, 'plain'); // exists, but carries no projectPath
    invalidateSpecCache();
    const upgrade = upgradeMemberRecords({ dataDir }, true);
    expect(upgrade.applied, JSON.stringify(upgrade.plan.refusals)).toBe(true);
    return { parent, child };
  }

  const lockPathOf = (root: string) => path.join(root, '.wai', 'lock.json');
  const readLock = (root: string) =>
    JSON.parse(fs.readFileSync(lockPathOf(root), 'utf8')) as { stateId: { digest: string }; status: string };

  it('a member lock freezes the member tree through its own record; the PARENT is never locked; the grant is inherited and audit names the member', () => {
    const { parent, child } = seedChainedSubproject('confine-lock', 'billing');
    // An approver granted on the PARENT only — the member inherits it.
    const writer = mintToken('cw', 'u-cw');
    allow('u-cw', 'approval:decide', 'project', 'confine-lock', 'yes');

    approveDesign(cfg, writer, 'billing', shownIdentity(cfg, 'billing'));
    const outcome = lockProject(cfg, writer, 'billing');

    expect(outcome.status).toBe('completed');
    expect(outcome.action).toBe('project:lock');
    expect(outcome.lock?.status).toBe('ready');
    expect(outcome.summary).toContain('Locked project "billing"');

    // The lock record landed in the CHILD's own .wai/ at the CHILD's StateId …
    expect(fs.existsSync(lockPathOf(child))).toBe(true);
    expect(readLock(child).stateId.digest).toBe(outcome.lock!.stateId.digest);
    expect(readLock(child).stateId.digest).not.toBe(
      runWithProjectRoot(parent, () => hostCore.computeStateId()).digest,
    );

    // DID NOT HAPPEN: the PARENT tree was NOT locked — it has no record at all.
    expect(fs.existsSync(lockPathOf(parent))).toBe(false);

    // Audit names the member's own record.
    const events = queryAuditEvents(dataDir, { action: 'lifecycle.completed' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ projectId: 'billing', target: 'billing' });
  });

  it('an unqualified lock still locks the project itself and never touches the child (no regression)', () => {
    const { parent, child } = seedChainedSubproject('confine-plain', 'billing');

    const outcome = approveAndLock(MASTER, 'confine-plain');
    expect(outcome.status).toBe('completed');
    expect(outcome.summary).toContain('Locked project "confine-plain"');
    expect(outcome.summary).not.toContain('subproject');

    expect(fs.existsSync(lockPathOf(parent))).toBe(true);
    // DID NOT HAPPEN: a project-level lock never wrote a lock record into the child.
    expect(fs.existsSync(lockPathOf(child))).toBe(false);
  });

  it('a hosted lock records only the parent own approval (the release keys of its members beside it as evidence), no children, and a member lock never moves it', () => {
    // A member is never a subsystem, so the members come from the project
    // graph. The parent records its own design and policy only: each member's
    // approval is the member's own lock, read from the member, never copied.
    seedProject('hosted-pins');
    const root = existingProjectRoot(dataDir, 'hosted-pins')!;
    runWithProjectRoot(root, () => {
      createMember('billing', 'packages/billing', undefined, 'project');
      writeMemberProject({
        id: 'claims', name: 'claims', description: 'd', parentSystem: 'x', publicInterfaces: [], trustedLinks: [],
        projectPath: 'packages/claims', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      } as SubsystemSpec, 'claims');
    });
    invalidateSpecCache();
    const upgrade = upgradeMemberRecords({ dataDir }, true);
    expect(upgrade.applied, JSON.stringify(upgrade.plan.refusals)).toBe(true);
    // Each member approves its own tree first, through its own hosted record.
    const billing = executeApprovedLock(cfg, 'billing', TEST_APPROVER);
    const claims = executeApprovedLock(cfg, 'claims', TEST_APPROVER);
    invalidateSpecCache();

    const parent = executeApprovedLock(cfg, 'hosted-pins', TEST_APPROVER);
    expect(parent.children).toBeUndefined();
    expect(parent.format).toBe(4);
    // Beside its approval, never in it: each direct project member's release key by project id.
    expect(Object.keys(parent.members ?? {}).sort()).toEqual(['billing', 'claims']);
    expect(billing.stateId).not.toEqual(claims.stateId);
    // A member re-approving leaves the parent's approval identity as it was.
    const memberLock = path.join(root, 'packages', 'billing', '.wai', 'lock.json');
    fs.writeFileSync(memberLock, JSON.stringify({ ...billing, stateId: { ...billing.stateId, digest: 'f'.repeat(64) } }));
    invalidateSpecCache();
    expect(runWithProjectRoot(root, () => computeApprovalId())).toMatchObject({ algorithm: parent.stateId.algorithm, digest: parent.stateId.digest });
  });

  it('a hosted lock records the approval and writes NOTHING into the spec tree', () => {
    // The local lock stopped ratcheting spec statuses; the hosted one had been
    // left behind — and because a hosted lock also COMMITS AND PUSHES .wai/,
    // that rewrite went straight into the repository. Hosted projects got the
    // whole flood, published.
    seedProject('hosted-baseline');
    const root = existingProjectRoot(dataDir, 'hosted-baseline')!;
    // A spec the old ratchet WOULD have rewritten: an explicit draft status.
    // (A spec with no `status` at all loads as complete, so it is not promotable
    // — the draft marker is what makes this fixture load-bearing.)
    seedSubsystem(root, 'billing');
    const billing = path.join(root, '.wai', 'specs', 'subsystems', 'billing.yaml');
    fs.appendFileSync(billing, 'status: draft');
    invalidateSpecCache();

    const specsDir = path.join(root, '.wai', 'specs');
    const snapshot = (): Map<string, string> => {
      const out = new Map<string, string>();
      const walk = (d: string): void => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else out.set(path.relative(specsDir, p), fs.readFileSync(p, 'utf8'));
        }
      };
      walk(specsDir);
      return out;
    };
    const before = snapshot();

    executeApprovedLock(cfg, 'hosted-baseline', TEST_APPROVER);

    // Every spec file is byte-identical…
    const after = snapshot();
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [rel, content] of before) expect(after.get(rel)).toBe(content);

    // …and the approval was recorded in the lock record instead: a digest per
    // spec, plus the AUTHENTICATED identity the instance resolved. The hosted
    // lock used to write the constant 'admin:master' and throw that away.
    const lock = readLockRecordAt(root);
    expect(lock).not.toBeNull();
    expect(lock!.lockedBy).toEqual(TEST_APPROVER);
    expect(Object.keys(lock!.specs!).length).toBeGreaterThan(0);
    // The record carries the validator's gate identity, the one every staleness
    // check later compares against.
    expect(lock!.stateId.algorithm).toBe('sha256+design+policy');
    const { algorithm, digest } = runWithProjectRoot(root, () => computeApprovalId());
    expect(lock!.stateId).toEqual({ algorithm, digest });
    // Hosted creation declared the hosted project id as the project's id, and
    // the lock records the id it approved.
    expect(projectConfigRepositoryAt(root).load()?.id).toBe('hosted-baseline');
    expect(lock!.projectId).toBe('hosted-baseline');
  });

  it("a member lock REFUSES the member's undeclared reference into its parent — judged from the member's own files", () => {
    // A hosted subproject lock gates on errors. The child's gate judges its own
    // references from its own files (stage 4): a reference into a project it
    // declares neither as a member nor as an external is EXTERNAL_UNDECLARED.
    const { parent, child } = seedChainedSubproject('confine-violation', 'billing');
    const stamp = ["createdAt: '2026-01-01T00:00:00.000Z'", "updatedAt: '2026-01-01T00:00:00.000Z'"];
    const writeLines = (file: string, lines: string[]): void => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, [...lines, ''].join('\n'));
    };
    writeLines(path.join(parent, '.wai', 'specs', 'subsystems', 'parent-sub.yaml'), [
      'id: parent-sub', 'name: parent-sub', 'description: the parent domain', 'parentSystem: confine-violation',
      'publicInterfaces:', '  - details: the published portal', '    component: parent-portal', ...stamp]);
    writeLines(path.join(parent, '.wai', 'specs', 'components', 'parent-portal.yaml'), [
      'id: parent-portal', 'name: parent-portal', 'description: the published portal', 'subsystem: parent-sub',
      'componentType: Portal', 'transport: Custom', 'owns: []', 'dependsOn: []', ...stamp]);
    writeLines(path.join(child, '.wai', 'specs', 'subsystems', 'k-core.yaml'), [
      'id: k-core', 'name: k-core', 'description: the child domain', 'parentSystem: billing', ...stamp]);
    writeLines(path.join(child, '.wai', 'specs', 'components', 'k-orch.yaml'), [
      'id: k-orch', 'name: k-orch', 'description: crosses into the parent', 'subsystem: k-core',
      'componentType: Orchestrator', 'owns: []', "dependsOn: ['parent::parent-portal']", ...stamp]);
    invalidateSpecCache();

    let refused: LockValidationError | undefined;
    try {
      executeApprovedLock(cfg, 'billing', TEST_APPROVER);
    } catch (e) {
      refused = e as LockValidationError;
    }

    expect(refused).toBeInstanceOf(LockValidationError);
    expect(refused!.errors.map((e) => `${e.code} @${e.specId}`)).toContain('EXTERNAL_UNDECLARED @k-orch');
    // Nothing was frozen.
    expect(fs.existsSync(lockPathOf(child))).toBe(false);
  });

  it('a member lock CONFINES to the member tree: its own state governs, and drift makes only the member stale', () => {
    const { parent, child } = seedChainedSubproject('confine-promo', 'billing');

    // Locking the PARENT leaves the child unlocked — the trees are independent.
    approveAndLock(MASTER, 'confine-promo');
    expect(runWithProjectRoot(child, () => hostCore.readLockState(computeApprovalId())).state).toBe('unlocked');

    // Lock the child: its own record appears and the parent's is untouched.
    const locked = approveAndLock(MASTER, 'billing');
    expect(locked.status).toBe('completed');
    expect(locked.summary).toContain('Locked project "billing"');
    expect(readLock(child).status).toBe('ready');
    expect(readLock(parent).status).toBe('ready');
    expect(runWithProjectRoot(child, () => hostCore.readLockState(computeApprovalId())).state).toBe('locked');

    // Drift in the CHILD tree makes the CHILD's lock stale.
    fs.writeFileSync(
      path.join(child, '.wai', 'specs', '.index.yaml'),
      fs.readFileSync(path.join(child, '.wai', 'specs', '.index.yaml'), 'utf8').replace(/vision:.*/, 'vision: drifted'),
    );
    invalidateSpecCache();
    expect(runWithProjectRoot(child, () => hostCore.readLockState(computeApprovalId())).state).toBe('stale');
  });

  it('an unknown record FAILS LOUDLY — an internal subsystem is no record, and nothing acts on the parent', () => {
    const { parent, child } = seedChainedSubproject('confine-bad', 'billing');

    expect(() => lockProject(cfg, MASTER, 'ghost')).toThrow(/unknown project/i);
    expect(() => lockProject(cfg, MASTER, 'plain')).toThrow(/unknown project/i);
    expect(() => executeApprovedLock(cfg, 'ghost', TEST_APPROVER)).toThrow(/unknown project/i);

    // DID NOT HAPPEN: nothing was locked anywhere.
    expect(fs.existsSync(lockPathOf(parent))).toBe(false);
    expect(fs.existsSync(lockPathOf(child))).toBe(false);
  });

  it('an approved member lock freezes the member, never the parent: the approval and the lock are on the member record', () => {
    const { parent, child } = seedChainedSubproject('confine-appr', 'billing');
    const writer = mintToken('ca', 'u-ca');
    allow('u-ca', 'project:write', 'project', 'confine-appr', 'yes');

    // The approval is a human's, on the member's own record; the writer then runs the lock.
    approveDesign(cfg, MASTER, 'billing', shownIdentity(cfg, 'billing'));
    const outcome = lockProject(cfg, writer, 'billing');
    expect(outcome.status).toBe('completed');
    expect(outcome.lock?.projectId).toBe('billing');

    // CONFINED: the member froze; the parent did NOT.
    expect(fs.existsSync(lockPathOf(child))).toBe(true);
    expect(readLock(child).status).toBe('ready');
    expect(fs.existsSync(lockPathOf(parent))).toBe(false);
  });

  it("the parent's approval never carries to its member: the member's own design is approved on its own record", () => {
    seedChainedSubproject('confine-appr2', 'billing');
    approveDesign(cfg, MASTER, 'confine-appr2', shownIdentity(cfg, 'confine-appr2'));

    expect(() => lockProject(cfg, MASTER, 'billing', '')).toThrow(/not approved for the lock/);
  });

  // ── getApprovalStatus visibility ─────────────────────────────────────────────

  it('visible to the original requester and to an admin, denied to an unrelated non-admin', () => {
    const { requester, request: req } = pendingRequest('u-vr', 'proj-a');

    expect(getApprovalStatus(cfg, requester, req.id).id).toBe(req.id); // own
    expect(getApprovalStatus(cfg, MASTER, req.id).id).toBe(req.id); // admin sees all

    const stranger = mintToken('vs', 'u-vs');
    allow('u-vs', 'project:write', 'project', 'proj-b', 'yes');
    expect(() => getApprovalStatus(cfg, stranger, req.id)).toThrow(ForbiddenError);
  });

  it('lazily expires an overdue pending request before returning it', () => {
    seedApprovals([
      {
        id: 'od-1',
        kind: 'project:init',
        status: 'pending',
        requestedBy: subject({ userId: 'u-od' }),
        projectId: 'proj-a',
        summary: 'Initialize project proj-a',
        createdAt: '2020-01-01T00:00:00.000Z',
        expiresAt: '2020-01-02T00:00:00.000Z',
      },
    ]);
    const got = getApprovalStatus(cfg, MASTER, 'od-1');
    expect(got.status).toBe('expired');
  });

  it('not-found for an unknown id', () => {
    expect(() => getApprovalStatus(cfg, MASTER, 'nope')).toThrow(/not found/i);
  });

  // ── listPendingRequests ─────────────────────────────────────────────────────

  it('gated to approval:decide or admin, and filterable by project', () => {
    const { requester } = pendingRequest('u-lpr', 'p1');
    pendingRequest('u-lpr2', 'p2');

    // The requester holds project:create reach but not approval:decide → denied.
    expect(() => listPendingRequests(cfg, requester)).toThrow(ForbiddenError);

    // Admin lists all pending.
    expect(listPendingRequests(cfg, MASTER)).toHaveLength(2);
    // Project filter narrows.
    expect(listPendingRequests(cfg, MASTER, 'p1').map((r) => r.projectId)).toEqual(['p1']);

    // An instance-wide approval:decide assignment is authorized, and sees the requests of the projects that exist
    // (an init for a project not created yet is an instance-admin's).
    seedProject('reach-p');
    const decider = mintToken('lpd', 'u-lpd');
    allow('u-lpd', 'approval:decide', 'instance', undefined, 'yes');
    expect(listPendingRequests(cfg, decider)).toHaveLength(0);
  });

  it('a project-scoped approval:decide lists/decides only its own project; a unit-scoped one only its subtree', () => {
    const unitA = seedUnit('unit-a');
    const unitB = seedUnit('unit-b');
    createProject(cfg, MASTER, 'in-proj', unitA.id);
    createProject(cfg, MASTER, 'out-proj', unitB.id);
    const reqIn = seededRequestFor('req-in', 'in-proj', 'u-ri');
    const reqOut = seededRequestFor('req-out', 'out-proj', 'u-ro2');
    seedApprovals([reqIn, reqOut]);

    // Project-scoped decider: only in-proj.
    const projDecider = mintToken('pd', 'u-pd');
    allow('u-pd', 'approval:decide', 'project', 'in-proj', 'yes');
    expect(listPendingRequests(cfg, projDecider).map((r) => r.projectId)).toEqual(['in-proj']);
    expect(() => decideRequest(cfg, projDecider, decision(reqOut.id, true))).toThrow(ForbiddenError);

    // Unit-scoped decider: only its subtree.
    const unitDecider = mintToken('ud', 'u-ud');
    allow('u-ud', 'approval:decide', 'unit', unitA.id, 'yes');
    expect(listPendingRequests(cfg, unitDecider).map((r) => r.projectId)).toEqual(['in-proj']);
    expect(() => decideRequest(cfg, unitDecider, decision(reqOut.id, true))).toThrow(ForbiddenError);

    // The in-scope decision succeeds (a denial: nothing to execute for the seeded record).
    const decided = decideRequest(cfg, unitDecider, decision(reqIn.id, false, 'scope check'));
    expect(decided.status).toBe('denied');
  });

  // ── decideRequest: auto-execution ────────────────────────────────────────────

  it('approving AUTO-EXECUTES: a decided project:init completes and the project is actually created', () => {
    const { request: req } = pendingRequest('u-al', 'auto-init');

    const decider = mintToken('ad', 'u-ad');
    allow('u-ad', 'approval:decide', 'instance', undefined, 'yes');

    const decided = decideRequest(cfg, decider, decision(req.id, true));

    // Approved = done: the returned request is already completed …
    expect(decided.status).toBe('completed');
    // … the decidedBy is caller-derived (never the client-supplied value) …
    expect(decided.decidedBy?.userId).toBe('u-ad');
    // … and the init actually happened.
    expect(existingProjectRoot(dataDir, 'auto-init')).toBeTruthy();
    expect(queryAuditEvents(dataDir, { action: 'approval.decided' })[0].level).toBe('security');
  });

  it('denying records the denial and never executes', () => {
    const { request: req } = pendingRequest('u-dr', 'deny-init');

    const denied = decideRequest(cfg, MASTER, decision(req.id, false, 'not now'));
    expect(denied.status).toBe('denied');
    expect(denied.decisionReason).toBe('not now');
    expect(existingProjectRoot(dataDir, 'deny-init')).toBeNull();
  });

  it('rejects self-approval even when the requester holds approval:decide', () => {
    const { requester, request: req } = pendingRequest('u-self', 'self-init');
    // Granted the decision only after requesting: still never their own request.
    allow('u-self', 'approval:decide', 'instance', undefined, 'yes');

    expect(() => decideRequest(cfg, requester, decision(req.id, true))).toThrow(ForbiddenError);
  });

  it('a non-decider cannot decide at all', () => {
    const { request: req } = pendingRequest('u-pr', 'plain-init');

    const plain = mintToken('pl', 'u-pl');
    allow('u-pl', 'project:read', 'project', 'plain-init', 'yes');
    expect(() => decideRequest(cfg, plain, decision(req.id, true))).toThrow(ForbiddenError);
  });

  it('a project:init request for a not-yet-created project is decidable only by an instance-admin (fail closed for scoped deciders)', () => {
    const unit = seedUnit('nc');
    const requester = mintToken('nc-req', 'u-nc-req');
    allow('u-nc-req', 'project:create', 'unit', unit.id, 'approval');
    const pending = initializeProject(cfg, requester, { id: 'ghost-init', ownerUnitId: unit.id }).approval!;

    // A unit-scoped decider cannot cover a not-yet-created (unplaced) project → 403.
    const scopedDecider = mintToken('nc-sd', 'u-nc-sd');
    allow('u-nc-sd', 'approval:decide', 'unit', unit.id, 'yes');
    expect(() => decideRequest(cfg, scopedDecider, decision(pending.id, true))).toThrow(ForbiddenError);

    // MASTER (instance-admin) decides it — and the auto-execution provisions it.
    const decided = decideRequest(cfg, MASTER, decision(pending.id, true));
    expect(decided.status).toBe('completed');
    expect(existingProjectRoot(dataDir, 'ghost-init')).toBeTruthy();
  });

  it('an execution failure at decide leaves the approval APPROVED (not completed), retryable via executeApprovedRequest', () => {
    const unit = seedUnit('flip');
    const requester = mintToken('flr', 'u-flr');
    allow('u-flr', 'project:create', 'unit', unit.id, 'approval');
    const pending = initializeProject(cfg, requester, { id: 'flip-init', ownerUnitId: unit.id }).approval!;

    // Policy flips to enforcing with a rule the request now violates.
    setPackPolicyRecord(dataDir, samplePolicy({ enforcementMode: 'block', requireProfileSelection: true }));

    // The decision records, then the auto-execution re-evaluates and rejects.
    expect(() => decideRequest(cfg, MASTER, decision(pending.id, true))).toThrow(/policy violation/i);
    expect(existingProjectRoot(dataDir, 'flip-init')).toBeNull();
    // The approval remains APPROVED — not completed by a failed execution.
    expect(getApprovalStatus(cfg, MASTER, pending.id).status).toBe('approved');

    // Relax the policy and retry through the manual path.
    setPackPolicyRecord(dataDir, samplePolicy());
    const outcome = executeApprovedRequest(cfg, requester, pending.id);
    expect(outcome).toContain('Initialized project "flip-init"');
    expect(getApprovalStatus(cfg, MASTER, pending.id).status).toBe('completed');
  });

  // ── executeApprovedRequest (manual retry path) ───────────────────────────────

  it('project:init executes end-to-end applying policy default packs and recording the profile selection', () => {
    // Isolate the server-global pack set and seed one declarative pack.
    const packsDir = path.join(dataDir, 'global-packs');
    fs.mkdirSync(packsDir, { recursive: true });
    fs.writeFileSync(path.join(packsDir, 'bar.yaml'), 'name: bar\nprofiles: {}\nlanguages: {}\n');
    process.env.WAIRON_PACKS_DIR = packsDir;

    // A warn policy whose default pack the init must vendor.
    setPackPolicyRecord(dataDir, samplePolicy({ defaultProjectPacks: ['bar'] }));
    const unit = seedUnit('packs');
    const requester = mintToken('pir', 'u-pir');
    allow('u-pir', 'project:create', 'unit', unit.id, 'yes');

    const outcome = initializeProject(cfg, requester, { id: 'policy-init', ownerUnitId: unit.id });
    expect(outcome.status).toBe('completed');

    // The policy's default pack was vendored into the new project.
    expect(listProjectPacks(cfg, MASTER, 'policy-init').map((d) => d.name)).toContain('bar');

    // The resolved profile selection was recorded into the project's config.
    const root = existingProjectRoot(dataDir, 'policy-init');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw = readYamlFile(path.join(root!, '.wai', 'project.yaml')) as any;
    expect(raw.profileSelection.defaultPackNames).toContain('bar');
  });

  it('rejects a request that is not approved, an expired approval, and an unrelated caller', () => {
    const { request: req } = pendingRequest('u-nar', 'nar-init'); // still pending
    expect(() => executeApprovedRequest(cfg, MASTER, req.id)).toThrow(/not approved/i);

    seedApprovals([
      {
        id: 'exp-1',
        kind: 'project:init',
        status: 'approved',
        requestedBy: subject({ userId: 'u-e' }),
        projectId: 'proj-a',
        summary: 'Lock project proj-a',
        createdAt: '2020-01-01T00:00:00.000Z',
        expiresAt: '2020-01-02T00:00:00.000Z',
      },
      {
        id: 'ok-1',
        kind: 'project:init',
        status: 'approved',
        requestedBy: subject({ userId: 'u-owner' }),
        projectId: 'proj-a',
        summary: 'Lock project proj-a',
        createdAt: nowIso(),
      },
    ]);
    // Admin passes the requester/admin gate; the failure is expiry.
    expect(() => executeApprovedRequest(cfg, MASTER, 'exp-1')).toThrow(/expired/i);

    // A caller who is neither the original requester nor an admin is denied.
    const strangerTok = mintToken('str', 'u-str');
    expect(() => executeApprovedRequest(cfg, strangerTok, 'ok-1')).toThrow(ForbiddenError);
  });

  // ── awaitApproval ────────────────────────────────────────────────────────────

  it('returns the current state immediately on a zero timeout, and only to the original requester', async () => {
    const { requester, request: req } = pendingRequest('u-aw', 'aw-proj');

    const still = await awaitApproval(cfg, requester, req.id, 0);
    expect(still.status).toBe('pending');

    const stranger = mintToken('aw-s', 'u-aw-s');
    await expect(awaitApproval(cfg, stranger, req.id, 0)).rejects.toThrow(ForbiddenError);
    await expect(awaitApproval(cfg, requester, 'nope', 0)).rejects.toThrow(/not found/i);
  });

  it('resolves once the request is decided (auto-executed → completed)', async () => {
    const { requester, request: req } = pendingRequest('u-awl', 'aw-live');

    // Decide shortly after the await begins.
    const deciding = new Promise<void>((resolve) =>
      setTimeout(() => {
        decideRequest(cfg, MASTER, decision(req.id, true));
        resolve();
      }, 300),
    );

    const awaited = await awaitApproval(cfg, requester, req.id, 10);
    await deciding;
    expect(awaited.status).toBe('completed'); // approved = done
  }, 15_000);

  // ── best-effort audit + authentication ───────────────────────────────────────

  it('does not fail the action when the audit append fails', () => {
    const unit = seedUnit('af');
    const requester = mintToken('af', 'u-af');
    allow('u-af', 'project:create', 'unit', unit.id, 'approval');
    // Make the audit store unwritable/unreadable: a directory where the file goes.
    fs.mkdirSync(path.join(dataDir, 'audit-events.json'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const outcome = initializeProject(cfg, requester, { id: 'af-proj', ownerUnitId: unit.id });
    expect(outcome.status).toBe('pending-approval'); // the approval was still created
    expect(errSpy).toHaveBeenCalled(); // failure recorded as a diagnostic
  });

  it('throws an unauthenticated error for a bogus token and for no credential', () => {
    expect(() => initializeProject(cfg, null, { id: 'x', ownerUnitId: 'u' })).toThrow(UnauthenticatedError);
    expect(() => listPendingRequests(cfg, 'not-a-real-token')).toThrow(UnauthenticatedError);
    expect(() => getApprovalStatus(cfg, null, 'r')).toThrow(UnauthenticatedError);
  });

  // ── admin.ts createProject guard ─────────────────────────────────────────────

  it('gated admin createProject places the project and rejects a missing or unknown unit', () => {
    const unit = seedUnit('smoke');
    const rec = createProject(cfg, MASTER, 'smoke-proj', unit.id);
    expect(rec.id).toBe('smoke-proj');
    expect(existingProjectRoot(dataDir, 'smoke-proj')).toBeTruthy();
    expect(fs.existsSync(path.join(rec.rootPath, '.wai', 'project.yaml'))).toBe(true);

    expect(() => createProject(cfg, MASTER, 'no-unit', '')).toThrow(/required/i);
    expect(() => createProject(cfg, MASTER, 'bad-unit', 'ghost-unit')).toThrow(/unknown organization unit/i);
    expect(() => createProject(cfg, 'bad-credential', 'nope', unit.id)).toThrow();
  });
});

import { identity as shownIdentity } from '../../src/server/hosted-lock.js';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { seedSubsystem } from './helpers.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { lockProject, approveDesign } from '../../src/server/projectlifecycle.js';
import { lockProject as webLockProject, approve as webApprove } from '../../src/server/webproject.js';
import { createWebSession } from '../../src/server/websessions.js';
import { dispatchProjectLifecycleTool } from '../../src/server/request.js';
import { createProject, lockProject as adminLockProject } from '../../src/server/admin.js';
import { AdminAuthError, ForbiddenError } from '../../src/server/errors.js';
import { createUnit } from '../../src/server/organization.js';
import { createCredential, hashToken } from '../../src/server/credentials.js';
import { existingProjectRoot } from '../../src/server/projects.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { listApprovalRequests } from '../../src/server/approvals.js';
import { setAssignment } from '../../src/server/permissions.js';
import { computeApprovalId } from '../../src/server/adapters/validator.js';
import { runWithProjectRoot } from '../../src/utils/fs.js';
import { gatePartsProblem } from '../../src/models/lock.js';
import { startHostServer } from '../../src/server/http.js';
import { runHostLock } from '../../src/commands/host.js';
import { logger } from '../../src/utils/logger.js';
import { vi } from 'vitest';
import type { ApiKeyRecord, Capability, HostConfig, PermissionValue, ScopeKind } from '../../src/server/types.js';

// ---------------------------------------------------------------------------
// A hosted design is APPROVED by approval:decide over the project, never by the
// right to edit the project. The lock is an action that carries that approval
// out: a writer may run it once someone who may approve has approved the
// design, and every surface that locks agrees (the web UI forwards to the
// lifecycle's lockProject).
// ---------------------------------------------------------------------------

const MASTER = 'master-credential-secret-value';
const PROJECT = 'kb';

describe('a hosted lock carries out an approval, per role', () => {
  let dataDir: string;
  let cfg: HostConfig;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-lockcap-'));
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    const unit = createUnit(dataDir, {
      id: '', name: 'team', slug: 'team', kind: 'team', status: 'active', createdAt: '',
      createdBy: { userId: 'u-admin', kind: 'human', issuer: 'local' },
    });
    createProject(cfg, MASTER, PROJECT, unit.id);
    // A design below the L0, so the lock has something to approve.
    seedSubsystem(existingProjectRoot(dataDir, PROJECT)!, 'core');
    invalidateSpecCache();
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* windows file locks */ }
  });

  function mintToken(userId: string): string {
    const token = 'wk_' + crypto.randomBytes(8).toString('hex');
    const record: ApiKeyRecord = {
      id: `k-${userId}`,
      keyHash: hashToken(token),
      projects: [PROJECT],
      createdAt: new Date().toISOString(),
      ownerSubject: { userId, kind: 'human', issuer: 'local' },
    };
    createCredential(dataDir, record);
    return token;
  }

  function allow(userId: string, capability: Capability, scopeKind: ScopeKind, scopeId: string | undefined, value: PermissionValue): void {
    setAssignment(dataDir, { id: '', subjectKind: 'user', subjectId: userId, scopeKind, scopeId, capability, value, createdAt: '' });
  }

  const lockFile = () => path.join(existingProjectRoot(dataDir, PROJECT)!, '.wai', 'lock.json');
  const lockedBy = () => (JSON.parse(fs.readFileSync(lockFile(), 'utf8')) as { lockedBy?: { id?: string; source?: string } }).lockedBy;
  const pending = () => listApprovalRequests(dataDir).filter((r) => r.status === 'pending');

  it('a writer without approval:decide cannot approve, and the lock is refused until someone who may has; nothing becomes a request', () => {
    const writer = mintToken('u-writer');
    allow('u-writer', 'project:read', 'project', PROJECT, 'yes');
    allow('u-writer', 'project:write', 'project', PROJECT, 'yes');

    expect(() => approveDesign(cfg, writer, PROJECT, shownIdentity(cfg, PROJECT))).toThrow(ForbiddenError);
    expect(() => lockProject(cfg, writer, PROJECT)).toThrow(/not approved for the lock/);
    expect(fs.existsSync(lockFile())).toBe(false);
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
  });

  it('a writer whose approval:decide is denied cannot approve either', () => {
    const writer = mintToken('u-denied');
    allow('u-denied', 'project:write', 'project', PROJECT, 'yes');
    allow('u-denied', 'approval:decide', 'project', PROJECT, 'no');

    expect(() => approveDesign(cfg, writer, PROJECT, shownIdentity(cfg, PROJECT))).toThrow(ForbiddenError);
    expect(() => lockProject(cfg, writer, PROJECT)).toThrow(/not approved for the lock/);
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it('a writer cannot lock through the admin plane, which needs approval:decide', () => {
    const writer = mintToken('u-writer2');
    allow('u-writer2', 'project:write', 'project', PROJECT, 'yes');

    expect(() => adminLockProject(cfg, writer, PROJECT)).toThrow(AdminAuthError);
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it('a caller whose approval:decide is yes approves, then locks on every surface, recorded as the approver', () => {
    const approver = mintToken('u-approver');
    allow('u-approver', 'approval:decide', 'project', PROJECT, 'yes');

    approveDesign(cfg, approver, PROJECT, shownIdentity(cfg, PROJECT));
    const outcome = lockProject(cfg, approver, PROJECT);
    expect(outcome.status).toBe('completed');
    expect(lockedBy()).toMatchObject({ id: 'u-approver', source: 'hosted' });
    expect(pending()).toHaveLength(0);

    fs.rmSync(lockFile());
    adminLockProject(cfg, approver, PROJECT);
    expect(lockedBy()).toMatchObject({ id: 'u-approver', source: 'hosted' });
  });

  it('the admin plane keeps a published record that already names its approver, byte for byte, on both doors (R5.9)', async () => {
    const approver = mintToken('u-admin-lock');
    allow('u-admin-lock', 'approval:decide', 'project', PROJECT, 'yes');
    const first = adminLockProject(cfg, approver, PROJECT);
    expect(first.lock?.lockedBy).toMatchObject({ id: 'u-admin-lock' });
    const before = fs.readFileSync(lockFile(), 'utf8');
    const again = adminLockProject(cfg, approver, PROJECT);
    expect(again).toMatchObject({ status: 'completed', kept: true });
    expect(fs.readFileSync(lockFile(), 'utf8')).toBe(before);
    const handle = startHostServer(cfg);
    try {
      const ports = await handle.listening;
      const res = await fetch(`http://127.0.0.1:${ports.adminPort}/admin/projects/${PROJECT}/lock`, { method: 'POST', headers: { authorization: `Bearer ${approver}`, 'content-type': 'application/json' }, body: '{}' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ kept: true });
      expect(fs.readFileSync(lockFile(), 'utf8')).toBe(before);
    } finally {
      handle.close();
    }
  });

  it('the admin plane never approves a tree holding only its L0, on the HTTP door and through `wairon host lock` (R5.9)', async () => {
    const unit = createUnit(dataDir, {
      id: '', name: 'bare-team', slug: 'bare-team', kind: 'team', status: 'active', createdAt: '',
      createdBy: { userId: 'u-admin', kind: 'human', issuer: 'local' },
    });
    createProject(cfg, MASTER, 'bare', unit.id);
    const bareLock = path.join(existingProjectRoot(dataDir, 'bare')!, '.wai', 'lock.json');
    expect(adminLockProject(cfg, MASTER, 'bare')).toMatchObject({ status: 'completed', nothingToApprove: true });
    const handle = startHostServer(cfg);
    try {
      const ports = await handle.listening;
      const res = await fetch(`http://127.0.0.1:${ports.adminPort}/admin/projects/bare/lock`, { method: 'POST', headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' }, body: '{}' });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ nothingToApprove: true });
    } finally {
      handle.close();
    }
    const lines: string[] = [];
    for (const level of ['info', 'success'] as const) vi.spyOn(logger, level).mockImplementation((m?: string) => { lines.push(`${level}: ${String(m ?? '')}`); });
    await runHostLock({ dataDir, project: 'bare' });
    vi.restoreAllMocks();
    expect(lines.join('\n')).toContain('info: Nothing approvable yet in project "bare"');
    expect(lines.join('\n')).not.toContain('Locked');
    expect(fs.existsSync(bareLock)).toBe(false);
  });

  it('a design approved by a decider is locked by a writer, the record naming the approver and never the writer', () => {
    const writer = mintToken('u-req');
    allow('u-req', 'project:write', 'project', PROJECT, 'yes');
    const reviewer = mintToken('u-rev');
    allow('u-rev', 'approval:decide', 'project', PROJECT, 'yes');

    expect(() => lockProject(cfg, writer, PROJECT)).toThrow(/not approved for the lock/);
    approveDesign(cfg, reviewer, PROJECT, shownIdentity(cfg, PROJECT));
    expect(lockProject(cfg, writer, PROJECT).status).toBe('completed');
    expect(lockedBy()).toMatchObject({ id: 'u-rev', source: 'hosted' });
  });

  it('a read-only user may neither lock nor request one', () => {
    const reader = mintToken('u-reader');
    allow('u-reader', 'project:read', 'project', PROJECT, 'yes');

    expect(() => lockProject(cfg, reader, PROJECT)).toThrow(ForbiddenError);
    expect(() => adminLockProject(cfg, reader, PROJECT)).toThrow(AdminAuthError);
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it('a user who may write only one subsystem may neither lock nor request one', () => {
    const scoped = mintToken('u-scoped');
    allow('u-scoped', 'project:read', 'project', PROJECT, 'yes');
    allow('u-scoped', 'project:write', 'subsystem', `${PROJECT}/workflow`, 'yes');

    expect(() => lockProject(cfg, scoped, PROJECT)).toThrow(ForbiddenError);
    expect(() => adminLockProject(cfg, scoped, PROJECT)).toThrow(AdminAuthError);
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it('approval:decide valued approval is no approval: it cannot approve, and cannot run the lock without writing', () => {
    const lead = mintToken('u-lead');
    allow('u-lead', 'approval:decide', 'project', PROJECT, 'approval');

    expect(() => approveDesign(cfg, lead, PROJECT, shownIdentity(cfg, PROJECT))).toThrow(ForbiddenError);
    expect(() => lockProject(cfg, lead, PROJECT)).toThrow(ForbiddenError);
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  // The web UI's Lock button goes through the same decision as the MCP tool,
  // for the signed-in principal (the session is the credential).
  function webSession(userId: string): string {
    return createWebSession(dataDir, {
      id: '',
      subject: { userId, kind: 'human', issuer: 'local' },
      projects: ['*'],
      createdAt: '',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }).id;
  }

  it('the web Lock action: a decider locks the unapproved design its review page showed, approving it as it locks under their own name, with no request', () => {
    allow('u-webdecider', 'approval:decide', 'project', PROJECT, 'yes');
    const session = webSession('u-webdecider');

    // A Lock that names no review shown (the project list's) never approves (R1).
    expect(() => webLockProject(cfg, session, PROJECT)).toThrow(/not approved for the lock|No human has approved/);
    expect(fs.existsSync(lockFile())).toBe(false);
    const outcome = webLockProject(cfg, session, PROJECT, shownIdentity(cfg, PROJECT));

    expect(outcome.status).toBe('completed');
    expect(outcome.lock).toBeDefined();
    expect(lockedBy()).toMatchObject({ id: 'u-webdecider', source: 'hosted' });
    expect(pending()).toHaveLength(0);
  });

  it('a web page session cannot lock through sdd_host_lock_project, which would approve the design unseen', async () => {
    allow('u-mcpdecider', 'approval:decide', 'project', PROJECT, 'yes');
    const session = webSession('u-mcpdecider');
    const answer = await dispatchProjectLifecycleTool(cfg, session, PROJECT, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sdd_host_lock_project', arguments: {} } });
    expect(answer?.result.isError).toBe(true);
    expect(JSON.stringify(answer?.result)).toMatch(/web page session does not lock through sdd_host_lock_project/);
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it('the web Lock action: a writer is refused until someone approved, and never creates a request', () => {
    allow('u-webwriter', 'project:write', 'project', PROJECT, 'yes');
    const session = webSession('u-webwriter');

    expect(() => webLockProject(cfg, session, PROJECT)).toThrow(/not approved for the lock/);
    expect(() => webApprove(cfg, session, PROJECT)).toThrow(ForbiddenError);
    expect(fs.existsSync(lockFile())).toBe(false);
    expect(pending()).toHaveLength(0);
  });

  it('the web Lock action: a read-only user is refused and nothing is requested', () => {
    allow('u-webreader', 'project:read', 'project', PROJECT, 'yes');

    expect(() => webLockProject(cfg, webSession('u-webreader'), PROJECT)).toThrow(ForbiddenError);
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it('the instance super-admin approves and locks, so a single-admin instance never deadlocks', () => {
    approveDesign(cfg, MASTER, PROJECT, shownIdentity(cfg, PROJECT));
    expect(lockProject(cfg, MASTER, PROJECT).status).toBe('completed');
  });

  it('a hosted lock records its approval parts, exactly as the local lock does', () => {
    approveDesign(cfg, MASTER, PROJECT, shownIdentity(cfg, PROJECT));
    lockProject(cfg, MASTER, PROJECT);
    const record = JSON.parse(fs.readFileSync(lockFile(), 'utf8')) as { stateId: { algorithm: string; digest: string }; parts?: Record<string, string> };
    const root = existingProjectRoot(dataDir, PROJECT)!;
    const now = runWithProjectRoot(root, () => computeApprovalId());
    expect(record.parts).toBeDefined();
    expect(record.parts).toEqual(now.parts);
    // The parts break the recorded identity down, so no reading calls the record stale.
    expect(gatePartsProblem(record as never, now)).toBeNull();
  });
});

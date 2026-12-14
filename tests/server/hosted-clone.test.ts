import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { cloneProject, decideRequest, executeApprovedRequest, getApprovalStatus } from '../../src/server/projectlifecycle.js';
import { createProject, executeApprovedAllocate, executeApprovedRelease } from '../../src/server/admin.js';
import { getProjectConfig, setPackPolicyRecord } from '../../src/server/policy.js';
import { existingProjectRoot, listProjectRecords, registerMemberRecord } from '../../src/server/projects.js';
import { createUnit, listProjectPlacements } from '../../src/server/organization.js';
import { listApprovalRequests } from '../../src/server/approvals.js';
import { queryAuditEvents } from '../../src/server/audit.js';
import { handleMcpRequest } from '../../src/server/request.js';
import { ForbiddenError } from '../../src/server/errors.js';
import * as packs from '../../src/server/packs.js';
import { read as readOrigin } from '../../src/core/origin-store.js';
import { mintUserToken, allow, seedSubsystem } from './helpers.js';
import type { HostConfig, InstancePackPolicy, OrganizationUnitRecord, ProjectActionOutcome } from '../../src/server/types.js';

// ---------------------------------------------------------------------------
// Clone phase 5 — the hosted clone end to end on a real temporary dataDir with
// real minted credentials, no mocks: project_lifecycle_orchestrator.cloneProject
// (execute-or-request), project_policy_orchestrator.evaluateCloneRequest /
// executeApprovedClone, admin_orchestrator.executeApprovedAllocate /
// executeApprovedRelease, the core clone through host_core_adapter.cloneProject,
// and the hosted data plane's sdd_host_clone_project and sdd_origin_diff.
// ---------------------------------------------------------------------------

const MASTER = 'master-credential-secret-value';

function policy(over: Partial<InstancePackPolicy> = {}): InstancePackPolicy {
  return {
    id: 'inst-policy', requiredGlobalPacks: [], defaultProjectPacks: [], allowedProfileIds: [], requiredProfileIds: [],
    blockedPackNames: [], requireProfileSelection: false, enforcementMode: 'warn', updatedAt: '', ...over,
  };
}

describe('hosted clone (sdd_host_clone_project)', () => {
  let dataDir: string;
  let cfg: HostConfig;
  let unit: OrganizationUnitRecord;
  let srcRoot: string;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-hosted-clone-')));
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    // An isolated, empty server-global pack set unless a test seeds one.
    const packsDir = path.join(dataDir, 'global-packs');
    fs.mkdirSync(packsDir, { recursive: true });
    process.env.WAIRON_PACKS_DIR = packsDir;
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    unit = createUnit(dataDir, { id: '', name: 'makers', slug: 'makers', kind: 'team', status: 'active', createdAt: '', createdBy: { userId: 'u', kind: 'human', issuer: 'local' } });
    // The source: a provisioned hosted project with one subsystem.
    createProject(cfg, MASTER, 'src', unit.id);
    srcRoot = existingProjectRoot(dataDir, 'src')!;
    seedSubsystem(srcRoot, 'core');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...savedEnv };
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* windows file locks */ }
  });

  /** A user who may read the source, with project:create over the unit at `create`. */
  function caller(userId: string, create: 'yes' | 'approval' | 'no', read = true): string {
    if (read) allow(dataDir, userId, 'project:read', 'project', 'src', 'yes');
    if (create !== 'no') allow(dataDir, userId, 'project:create', 'unit', unit.id, create);
    return mintUserToken(dataDir, { id: `t-${userId}`, userId });
  }

  /** Every file path under the data dir's projects folder — what a failed clone must leave as it was. */
  const projectFolders = (): string[] => fs.readdirSync(path.join(dataDir, 'projects')).sort();

  it('yes: clones now — a new placed record, hosted origin, no lock, a server-path-free answer, and project.cloned audited', () => {
    const token = caller('u-yes', 'yes');
    const outcome = cloneProject(cfg, token, { sourceProjectId: 'src', id: 'copy', ownerUnitId: unit.id, depth: 'interfaces' });
    expect(outcome.status).toBe('completed');
    expect(outcome.action).toBe('project:clone');
    expect(outcome.clone).toMatchObject({ projectId: 'copy', sourceProjectId: 'src', packImpacts: [], unresolvedPacks: [] });
    expect(outcome.clone!.plan.depth).toBe('interfaces');
    // No server path anywhere in the answer.
    expect(JSON.stringify(outcome)).not.toContain(JSON.stringify(dataDir).slice(1, -1));
    expect(JSON.stringify(outcome)).not.toContain(dataDir.split(path.sep).join('/'));
    // The record, its placement, its tree; the origin names the source by its record.
    const root = existingProjectRoot(dataDir, 'copy')!;
    expect(listProjectPlacements(dataDir, 'copy').map((p) => p.unitId)).toEqual([unit.id]);
    expect(fs.existsSync(path.join(root, '.wai', 'specs', 'subsystems', 'core.yaml'))).toBe(true);
    expect(readOrigin(root)!.source).toBe('hosted:src');
    expect(fs.existsSync(path.join(root, '.wai', 'lock.json'))).toBe(false);
    // The project config view carries clonedFrom for the Origin tab.
    expect(getProjectConfig(cfg, MASTER, 'copy').clonedFrom).toMatchObject({ project: 'src' });
    expect(getProjectConfig(cfg, MASTER, 'src').clonedFrom).toBeUndefined();
    const audit = queryAuditEvents(dataDir, { action: 'project.cloned' });
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0].metadata!)).toMatchObject({ sourceProjectId: 'src', depth: 'interfaces', language: null });
    expect(queryAuditEvents(dataDir, { action: 'lifecycle.completed' })).toHaveLength(1);
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
  });

  it('approval: files a project:clone request with no projectId and the warn findings; an instance admin decides it and the clone runs', () => {
    fs.writeFileSync(path.join(process.env.WAIRON_PACKS_DIR!, 'bar.yaml'), 'name: bar\nprofiles: {}\nlanguages: {}\n');
    setPackPolicyRecord(dataDir, policy({ requiredGlobalPacks: ['bar', 'ghost'] }));
    const token = caller('u-req', 'approval');
    const outcome = cloneProject(cfg, token, { sourceProjectId: 'src', id: 'later', ownerUnitId: unit.id });
    expect(outcome.status).toBe('pending-approval');
    const request = outcome.approval!;
    expect(request.kind).toBe('project:clone');
    expect(request.projectId).toBeUndefined();
    expect(request.payloadType).toBe('ProjectCloneRequest');
    expect(request.summary).toMatch(/^Clone project src into later \[policy findings: .*Required pack "bar" is not registered by the source/);
    expect(existingProjectRoot(dataDir, 'later')).toBeNull();
    expect(queryAuditEvents(dataDir, { action: 'approval.request.created' })).toHaveLength(1);
    // A unit-scoped decider cannot decide a request that carries no project.
    const scoped = mintUserToken(dataDir, { id: 't-scoped', userId: 'u-scoped' });
    allow(dataDir, 'u-scoped', 'approval:decide', 'unit', unit.id, 'yes');
    expect(() => decideRequest(cfg, scoped, { requestId: request.id, approved: true, decidedBy: { userId: 'x', kind: 'human', issuer: 'local' }, decidedAt: '' })).toThrow(ForbiddenError);
    // The instance admin decides: auto-executed, completed, the summary naming the new project, the pack installed and the unresolved one.
    const decided = decideRequest(cfg, MASTER, { requestId: request.id, approved: true, decidedBy: { userId: 'x', kind: 'human', issuer: 'local' }, decidedAt: '' });
    expect(decided.status).toBe('completed');
    expect(decided.executionSummary).toMatch(/Cloned "src" into project "later"/);
    expect(decided.executionSummary).toMatch(/Applied pack .*bar/);
    expect(decided.executionSummary).toMatch(/could not resolve: ghost/);
    expect(packs.listProjectPacks(cfg, MASTER, 'later').map((d) => d.name)).toEqual(['bar']);
    expect(readOrigin(existingProjectRoot(dataDir, 'later')!)!.source).toBe('hosted:src');
    expect(JSON.parse(queryAuditEvents(dataDir, { action: 'project.cloned' })[0].metadata!).unresolvedPacks).toEqual(['ghost']);
  });

  it('the approval path through executeApprovedRequest also dispatches project:clone', () => {
    const token = caller('u-retry', 'approval');
    const request = cloneProject(cfg, token, { sourceProjectId: 'src', id: 'retry', ownerUnitId: unit.id }).approval!;
    // The source's pack is blocked after the request was filed: the auto-execution re-evaluates and refuses, leaving it approved.
    setPackPolicyRecord(dataDir, policy({ enforcementMode: 'block', blockedPackNames: ['bar'] }));
    const srcPacks = path.join(srcRoot, '.wai', 'packs');
    fs.mkdirSync(srcPacks, { recursive: true });
    fs.writeFileSync(path.join(srcPacks, 'bar.yaml'), 'name: bar\nprofiles: {}\nlanguages: {}\n');
    const yamlFile = path.join(srcRoot, '.wai', 'project.yaml');
    fs.writeFileSync(yamlFile, `${fs.readFileSync(yamlFile, 'utf8').trimEnd()}\nextensions:\n  packs:\n    - .wai/packs/bar.yaml\n`);
    expect(() => decideRequest(cfg, MASTER, { requestId: request.id, approved: true, decidedBy: { userId: 'x', kind: 'human', issuer: 'local' }, decidedAt: '' })).toThrow(/policy violation/);
    expect(getApprovalStatus(cfg, MASTER, request.id).status).toBe('approved');
    expect(existingProjectRoot(dataDir, 'retry')).toBeNull();
    setPackPolicyRecord(dataDir, policy());
    expect(executeApprovedRequest(cfg, MASTER, request.id)).toMatch(/Cloned project "src" into "retry"/);
    expect(getApprovalStatus(cfg, MASTER, request.id).status).toBe('completed');
  });

  it('a clone that fails releases the record, its placement and its folder, and raises the clone\'s failure', () => {
    // A relative external a local clone would rewrite as a path: a hosted clone refuses it.
    const yamlFile = path.join(srcRoot, '.wai', 'project.yaml');
    fs.writeFileSync(yamlFile, `${fs.readFileSync(yamlFile, 'utf8').trimEnd()}\nexternals:\n  lib:\n    source: ../libs/lib\n`);
    const before = projectFolders();
    const token = caller('u-fail', 'yes');
    expect(() => cloneProject(cfg, token, { sourceProjectId: 'src', id: 'broken', ownerUnitId: unit.id })).toThrow(/relocation-hosted — externals "lib" \(\.\.\/libs\/lib\)/);
    expect(listProjectRecords(dataDir).map((r) => r.id)).not.toContain('broken');
    expect(listProjectPlacements(dataDir, 'broken')).toEqual([]);
    expect(projectFolders()).toEqual(before);
    expect(queryAuditEvents(dataDir, { action: 'project.cloned' })).toHaveLength(0);
    // The id is free again: a later clone under it succeeds.
    fs.writeFileSync(yamlFile, fs.readFileSync(yamlFile, 'utf8').replace(/\nexternals:[\s\S]*$/, '\n'));
    expect(cloneProject(cfg, token, { sourceProjectId: 'src', id: 'broken', ownerUnitId: unit.id }).status).toBe('completed');
  });

  it('a failing clone raises its failure with no absolute path of the data dir, keeping its class', () => {
    // An absolute specsDir outside .wai: the core clone refuses it naming the folder as written.
    const yamlFile = path.join(srcRoot, '.wai', 'project.yaml');
    const lines = fs.readFileSync(yamlFile, 'utf8').split(/\r?\n/);
    const at = lines.findIndex((l) => l.startsWith('paths:'));
    let end = at + 1;
    while (end < lines.length && /^\s/.test(lines[end])) end++;
    lines.splice(at, end - at, 'paths:', `  specsDir: ${JSON.stringify(path.join(srcRoot, 'specs'))}`);
    fs.writeFileSync(yamlFile, lines.join('\n'));
    fs.cpSync(path.join(srcRoot, '.wai', 'specs'), path.join(srcRoot, 'specs'), { recursive: true });
    let caught: unknown;
    try { cloneProject(cfg, caller('u-paths', 'yes'), { sourceProjectId: 'src', id: 'pathless', ownerUnitId: unit.id }); } catch (e) { caught = e; }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe('WaironError');
    const message = (caught as Error).message;
    expect(message).toMatch(/unpackable-tree — .*paths\.specsDir "<outside the project>" lies outside \.wai/);
    for (const spelling of [dataDir, dataDir.split(path.sep).join('/'), dataDir.split(path.sep).join('\\')]) expect(message).not.toContain(spelling);
    expect(existingProjectRoot(dataDir, 'pathless')).toBeNull();
  });

  it('a part the source reaches by a ../ location is refused, never read from the server\'s disk', () => {
    const sibling = path.join(dataDir, 'projects', 'sib-part');
    fs.mkdirSync(path.join(sibling, '.wai'), { recursive: true });
    fs.writeFileSync(path.join(sibling, '.wai', 'project.yaml'), 'schemaVersion: 1.0.0\npartOf:\n  project: src\n  path: ../src\n');
    const yamlFile = path.join(srcRoot, '.wai', 'project.yaml');
    fs.writeFileSync(yamlFile, `${fs.readFileSync(yamlFile, 'utf8').trimEnd()}\nmembers:\n  billing: ../sib-part\n`);
    const token = caller('u-part', 'yes');
    expect(() => cloneProject(cfg, token, { sourceProjectId: 'src', id: 'parted', ownerUnitId: unit.id })).toThrow(/part-unavailable: "billing".*hosted/);
    expect(existingProjectRoot(dataDir, 'parted')).toBeNull();
  });

  it('a left-out project member is declared by its hosted record', () => {
    // A contained project member registered as a member record of the source.
    const memberDir = path.join(srcRoot, 'members', 'inner');
    fs.mkdirSync(path.join(memberDir, '.wai', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(memberDir, '.wai', 'project.yaml'), "schemaVersion: 1.0.0\nid: inner\nname: Inner\ncreatedAt: '2026-01-01T00:00:00.000Z'\nupdatedAt: '2026-01-01T00:00:00.000Z'\n");
    const yamlFile = path.join(srcRoot, '.wai', 'project.yaml');
    fs.writeFileSync(yamlFile, `${fs.readFileSync(yamlFile, 'utf8').trimEnd()}\nmembers:\n  inner: members/inner\n`);
    const token = caller('u-mem', 'yes');
    // No record for it yet: refused, and nothing is left behind.
    expect(() => cloneProject(cfg, token, { sourceProjectId: 'src', id: 'nomember', ownerUnitId: unit.id })).toThrow(/relocation-hosted — members "inner" \(members\/inner\) has no hosted record/);
    expect(existingProjectRoot(dataDir, 'nomember')).toBeNull();
    registerMemberRecord(dataDir, { id: 'src-inner', rootPath: '', status: 'active', createdAt: '', parentProjectId: 'src', memberPath: 'members/inner' });
    const outcome = cloneProject(cfg, token, { sourceProjectId: 'src', id: 'withmember', ownerUnitId: unit.id });
    expect(outcome.clone!.plan.config.members).toEqual([{ alias: 'inner', from: 'members/inner', to: 'hosted:src-inner' }]);
    expect(fs.readFileSync(path.join(existingProjectRoot(dataDir, 'withmember')!, '.wai', 'project.yaml'), 'utf8')).toMatch(/inner: hosted:src-inner/);
  });

  it('a blocked source pack is refused before the clone runs or a request is filed', () => {
    const srcPacks = path.join(srcRoot, '.wai', 'packs');
    fs.mkdirSync(srcPacks, { recursive: true });
    fs.writeFileSync(path.join(srcPacks, 'bar.yaml'), 'name: bar\nprofiles: {}\nlanguages: {}\n');
    const yamlFile = path.join(srcRoot, '.wai', 'project.yaml');
    fs.writeFileSync(yamlFile, `${fs.readFileSync(yamlFile, 'utf8').trimEnd()}\nextensions:\n  packs:\n    - .wai/packs/bar.yaml\n`);
    setPackPolicyRecord(dataDir, policy({ enforcementMode: 'block', blockedPackNames: ['bar'] }));
    for (const create of ['yes', 'approval'] as const) {
      const token = caller(`u-block-${create}`, create);
      let caught: unknown;
      try { cloneProject(cfg, token, { sourceProjectId: 'src', id: `blocked-${create}`, ownerUnitId: unit.id }); } catch (e) { caught = e; }
      expect(caught).toBeInstanceOf(ForbiddenError);
      expect((caught as Error).message).toMatch(/policy violation — project clone rejected.*Pack "bar" is blocked by policy/);
      expect(existingProjectRoot(dataDir, `blocked-${create}`)).toBeNull();
    }
    expect(listApprovalRequests(dataDir)).toHaveLength(0);
    // In warn mode the same source clones, its blocked pack only a finding.
    setPackPolicyRecord(dataDir, policy({ blockedPackNames: ['bar'] }));
    expect(cloneProject(cfg, caller('u-warn', 'yes'), { sourceProjectId: 'src', id: 'warned', ownerUnitId: unit.id }).status).toBe('completed');
  });

  it('refuses an id in use, and an unknown and an unreadable source alike', () => {
    const token = caller('u-ref', 'yes');
    expect(() => cloneProject(cfg, token, { sourceProjectId: 'src', id: 'src', ownerUnitId: unit.id })).toThrow(/already exists/);
    const unknown = (() => { try { cloneProject(cfg, token, { sourceProjectId: 'nowhere', id: 'c1', ownerUnitId: unit.id }); } catch (e) { return (e as Error).message; } return ''; })();
    const stranger = caller('u-stranger', 'yes', false);
    const unreadable = (() => { try { cloneProject(cfg, stranger, { sourceProjectId: 'src', id: 'c2', ownerUnitId: unit.id }); } catch (e) { return (e as Error).message; } return ''; })();
    expect(unknown).toBe('Forbidden: no readable project to clone');
    expect(unreadable).toBe(unknown);
    expect(() => cloneProject(cfg, caller('u-no', 'no'), { sourceProjectId: 'src', id: 'c3', ownerUnitId: unit.id })).toThrow(/may not create a project/);
    expect(() => cloneProject(cfg, token, { sourceProjectId: 'src', id: 'Bad Id', ownerUnitId: unit.id })).toThrow(/Invalid project id/);
    expect(() => cloneProject(cfg, token, { sourceProjectId: 'src', id: 'c4', ownerUnitId: '' })).toThrow(/ownerUnitId is required/);
    expect(existingProjectRoot(dataDir, 'c1')).toBeNull();
    expect(existingProjectRoot(dataDir, 'c2')).toBeNull();
  });

  it('executeApprovedAllocate reserves an empty placed record; executeApprovedRelease removes all of it and never raises', () => {
    const record = executeApprovedAllocate(cfg, 'reserved', unit.id);
    expect(fs.readdirSync(record.rootPath)).toEqual([]);
    expect(listProjectPlacements(dataDir, 'reserved')).toHaveLength(1);
    expect(executeApprovedRelease(cfg, 'reserved')).toEqual([]);
    expect(existingProjectRoot(dataDir, 'reserved')).toBeNull();
    expect(fs.existsSync(record.rootPath)).toBe(false);
    expect(listProjectPlacements(dataDir, 'reserved')).toEqual([]);
    // Releasing what is not there answers nothing left behind, and never throws.
    expect(executeApprovedRelease(cfg, 'reserved')).toEqual([]);
  });
});

// ── The hosted data plane: sdd_host_clone_project and sdd_origin_diff ────────

describe('hosted data plane: sdd_host_clone_project and sdd_origin_diff', () => {
  let dataDir: string;
  let cfg: HostConfig;
  let server: http.Server;
  let port: number;
  let unit: OrganizationUnitRecord;
  const savedEnv = { ...process.env };

  beforeEach(async () => {
    dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-hosted-clone-dp-')));
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    process.env.WAIRON_PACKS_DIR = path.join(dataDir, 'global-packs');
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    unit = createUnit(dataDir, { id: '', name: 'makers', slug: 'makers', kind: 'team', status: 'active', createdAt: '', createdBy: { userId: 'u', kind: 'human', issuer: 'local' } });
    createProject(cfg, MASTER, 'src', unit.id);
    seedSubsystem(existingProjectRoot(dataDir, 'src')!, 'core');
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        let body: unknown;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = undefined; }
        void handleMcpRequest(cfg, req, res, body).catch(() => { if (!res.headersSent) { res.writeHead(500); res.end(); } });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    process.env = { ...savedEnv };
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* windows file locks */ }
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const post = async (project: string, name: string, args: Record<string, unknown>, token: string): Promise<any> => {
    const res = await fetch(`http://127.0.0.1:${port}/mcp?project=${project}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    return res.json();
  };

  it('clones the source the arguments name, whatever record is bound, then serves the clone\'s origin diff as a read', async () => {
    allow(dataDir, 'u-a', 'project:read', 'project', 'src', 'yes');
    allow(dataDir, 'u-a', 'project:create', 'unit', unit.id, 'yes');
    const token = mintUserToken(dataDir, { id: 't-a', userId: 'u-a' });
    const cloned = await post('src', 'sdd_host_clone_project', { sourceProjectId: 'src', id: 'copy', ownerUnitId: unit.id }, token);
    expect(cloned.result.isError).toBeFalsy();
    const outcome = JSON.parse(cloned.result.content[0].text) as ProjectActionOutcome;
    expect(outcome.clone?.projectId).toBe('copy');
    expect(cloned.result.content[0].text).not.toContain(JSON.stringify(dataDir).slice(1, -1));

    // project:read over the clone (a read, not a write) and over the source: the source is reached through the lookup.
    allow(dataDir, 'u-r', 'project:read', 'project', 'copy', 'yes');
    allow(dataDir, 'u-r', 'project:read', 'project', 'src', 'yes');
    const reader = mintUserToken(dataDir, { id: 't-r', userId: 'u-r' });
    const diff = await post('copy', 'sdd_origin_diff', {}, reader);
    expect(diff.result.isError).toBeFalsy();
    expect(diff.result.structuredContent).toMatchObject({ source: 'hosted:src', sourceUnreached: null });
    // A caller-named path is never read inside a hosted request.
    const named = await post('copy', 'sdd_origin_diff', { source: existingProjectRoot(dataDir, 'src') }, reader);
    expect(named.result.structuredContent.sourceUnreached).toMatch(/is never read in a hosted request/);
    // A token narrowed to the clone alone does not reach the source: unreached, as for an unknown record.
    const narrowed = mintUserToken(dataDir, { id: 't-n', userId: 'u-r', projects: ['copy'] });
    const unreached = await post('copy', 'sdd_origin_diff', {}, narrowed);
    expect(unreached.result.structuredContent).toMatchObject({ source: 'hosted:src', sourceUnreached: 'no hosted record hosted:src this request may read' });
    expect(JSON.stringify(unreached)).not.toContain(JSON.stringify(dataDir).slice(1, -1));
  }, 30_000);
});

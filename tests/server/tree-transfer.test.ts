import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { upgradeMembers as upgradeMemberRecords } from '../../src/server/members.js';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { routeData } from '../../src/server/http.js';
import { ensureInstanceIdentity } from '../../src/server/instance.js';
import { createWebSession } from '../../src/server/websessions.js';
import { invalidateSpecCache } from '../../src/core/specs.js';

import { assembleArchive } from '../../sdk/src/archive.js';
import { allow, mintUserToken, createPlacedProject, seedChainedMember, seedSubsystem } from './helpers.js';
import type { HostConfig } from '../../src/server/types.js';

// ---------------------------------------------------------------------------
// Hosted spec-tree transfer (sdd_host): sdd_host_export_tree /
// sdd_host_import_tree on the MCP data plane, and the /web/projects/tree routes.
//
// The claims under test: export needs project:read and import project:admin;
// both are TREE-scoped (a subproject-qualified credential transfers exactly that
// child); executable content is always refused over the wire; and a refused
// import leaves the destination exactly as it was.
// ---------------------------------------------------------------------------

const MASTER = 'master-credential-secret-value';
const FUTURE = (): string => new Date(Date.now() + 3_600_000).toISOString();

describe('hosted spec-tree transfer', () => {
  let dataDir: string;
  let cfg: HostConfig;
  let server: http.Server;
  let port: number;
  const savedEnv = { ...process.env };

  /** An HTTP call capturing the body as BYTES — an archive download is binary. */
  function raw(opts: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  }): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, method: opts.method, path: opts.path, headers: opts.headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.from(c)));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
          );
        },
      );
      req.on('error', reject);
      if (opts.body !== undefined) req.write(opts.body);
      req.end();
    });
  }

  /** One authenticated, project-bound tools/call through the REAL hosted path. */
  async function call(
    token: string,
    project: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ text: string; isError: boolean }> {
    const res = await raw({
      method: 'POST',
      path: `/mcp?project=${encodeURIComponent(project)}`,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body.toString('utf8'));
    return { text: parsed.result?.content?.[0]?.text ?? '', isError: parsed.result?.isError === true };
  }

  /** Seed a real, AUTHORED spec tree into a hosted project's isolated root —
   *  an L0 spec plus a subsystem, so it counts as design rather than the empty
   *  bootstrap every hosted project is created with. */
  function seedTree(projectId: string, systemName: string): string {
    const root = path.join(dataDir, 'projects', projectId);
    const specs = path.join(root, '.wai', 'specs');
    fs.mkdirSync(specs, { recursive: true });
    fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), `schemaVersion: 1.0.0\nname: ${systemName}\ncreatedAt: '2026-01-01T00:00:00.000Z'\nupdatedAt: '2026-01-01T00:00:00.000Z'\n`);
    fs.writeFileSync(
      path.join(specs, '.index.yaml'),
      `schemaVersion: 1.0.0\nname: ${systemName}\nvision: v\nboundaries: []\nglobalRequirements: []\n` +
        `createdAt: '2026-01-01T00:00:00.000Z'\nupdatedAt: '2026-01-01T00:00:00.000Z'\n`,
    );
    fs.mkdirSync(path.join(specs, 'subsystems'), { recursive: true });
    fs.writeFileSync(
      path.join(specs, 'subsystems', 'core.yaml'),
      `id: core\nname: core\ndescription: subsystem core\nparentSystem: ${systemName}\n` +
        `publicInterfaces: []\ntrustedLinks: []\nstatus: draft\n` +
        `createdAt: '2026-01-01T00:00:00.000Z'\nupdatedAt: '2026-01-01T00:00:00.000Z'\n`,
    );
    invalidateSpecCache();
    return root;
  }

  function adminCookie(): string {
    const inst = ensureInstanceIdentity(dataDir);
    const s = createWebSession(dataDir, {
      id: '',
      subject: { userId: inst.superadminUserId, kind: 'human', issuer: 'local' },
      projects: ['*'],
      createdAt: '',
      expiresAt: FUTURE(),
    });
    return `wairon_session=${s.id}`;
  }

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-tree-'));
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    process.env.WAIRON_DATA_DIR = dataDir;
    fs.writeFileSync(
      path.join(dataDir, 'exposure-policy.json'),
      JSON.stringify({ webUiEnabled: true, requireTls: false }),
    );
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    server = http.createServer((req, res) => routeData(cfg, req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env = { ...savedEnv };
    invalidateSpecCache();
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  });

  it('exports on project:read and round-trips into another project on project:admin', async () => {
    createPlacedProject(cfg, MASTER, 'source');
    createPlacedProject(cfg, MASTER, 'target');
    seedTree('source', 'Source System');
    allow(dataDir, 'u-mover', 'project:read', 'project', 'source');
    allow(dataDir, 'u-mover', 'project:admin', 'project', 'target');
    const token = mintUserToken(dataDir, { id: 'k-mover', userId: 'u-mover', projects: ['source', 'target'] });

    const exported = await call(token, 'source', 'sdd_host_export_tree');
    expect(exported.isError, exported.text).toBe(false);
    const payload = JSON.parse(exported.text);
    expect(payload.projectName).toBe('Source System');
    expect(payload.roots).toEqual(['.']);
    expect(payload.suggestedFileName).toBe('source-system.waitree');
    expect(payload.stateId).toMatch(/^[0-9a-f]{64}$/);
    expect(payload.archiveBase64.length).toBeGreaterThan(0);
    // Small enough to answer inline when no delivery is asked for, and the answer says so.
    expect(payload.delivery).toBe('inline');
    expect(payload.reason).toMatch(/inline limit/);

    // 'target' was created but never authored — a freshly provisioned project
    // carries only an empty L0 spec, so the import needs no replace override.
    const imported = await call(token, 'target', 'sdd_host_import_tree', {
      archiveBase64: payload.archiveBase64,
    });
    expect(imported.isError, imported.text).toBe(false);
    const result = JSON.parse(imported.text);
    expect(result.projectName).toBe('Source System');
    // The bootstrap tree it replaced was still preserved, costing nothing.
    expect(result.replaced).toBe(true);
    // The imported top root answers to the destination record's id.
    expect(result.renamedFrom).toBe('source-system');

    // The tree really landed in the TARGET project's isolated root.
    const targetConfig = path.join(dataDir, 'projects', 'target', '.wai', 'project.yaml');
    expect(fs.readFileSync(targetConfig, 'utf8')).toContain('Source System');
  });

  it('carries an approval record in only for an importer who may approve the destination', async () => {
    createPlacedProject(cfg, MASTER, 'source');
    createPlacedProject(cfg, MASTER, 'plain');
    createPlacedProject(cfg, MASTER, 'approved');
    const sourceRoot = seedTree('source', 'Source System');
    // The tree already answers to the destination's record id, so the import
    // writes no id and an approval record can stand (an id rewrite always drops it).
    const configFile = path.join(sourceRoot, '.wai', 'project.yaml');
    fs.writeFileSync(configFile, fs.readFileSync(configFile, 'utf8').replace('schemaVersion: 1.0.0\n', 'schemaVersion: 1.0.0\nid: approved\n'));
    // The source tree carries an approval record, as a committed tree does.
    const record = JSON.stringify({ format: 4, parts: {}, stateId: { algorithm: 'a', digest: 'd' }, lockedAt: '2026-01-01T00:00:00.000Z', status: 'ready' });
    fs.writeFileSync(path.join(sourceRoot, '.wai', 'lock.json'), record);
    allow(dataDir, 'u-admin', 'project:read', 'project', 'source');
    allow(dataDir, 'u-admin', 'project:admin', 'project', 'plain');
    allow(dataDir, 'u-admin', 'project:admin', 'project', 'approved');
    allow(dataDir, 'u-admin', 'approval:decide', 'project', 'approved');
    const token = mintUserToken(dataDir, { id: 'k-admin', userId: 'u-admin', projects: ['source', 'plain', 'approved'] });
    const archiveBase64 = JSON.parse((await call(token, 'source', 'sdd_host_export_tree')).text).archiveBase64;

    // project:admin without approval:decide: the design arrives, its approval does not.
    const plain = await call(token, 'plain', 'sdd_host_import_tree', { archiveBase64 });
    expect(plain.isError, plain.text).toBe(false);
    expect(JSON.parse(plain.text).approvalsDropped).toEqual(['.']);
    expect(JSON.parse(plain.text).renamedFrom).toBe('approved');
    expect(fs.existsSync(path.join(dataDir, 'projects', 'plain', '.wai', 'project.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'projects', 'plain', '.wai', 'lock.json'))).toBe(false);

    // With approval:decide over the destination, the record comes along.
    const approved = await call(token, 'approved', 'sdd_host_import_tree', { archiveBase64 });
    expect(approved.isError, approved.text).toBe(false);
    expect(JSON.parse(approved.text).approvalsDropped).toBeUndefined();
    expect(JSON.parse(approved.text).renamedFrom).toBeUndefined();
    expect(fs.readFileSync(path.join(dataDir, 'projects', 'approved', '.wai', 'lock.json'), 'utf8')).toBe(record);
  });

  it('refuses export without project:read and import without project:admin', async () => {
    createPlacedProject(cfg, MASTER, 'demo');
    seedTree('demo', 'Demo');
    // A read+write agent: enough to export, NOT enough to replace the tree.
    allow(dataDir, 'u-agent', 'project:read', 'project', 'demo');
    allow(dataDir, 'u-agent', 'project:write', 'project', 'demo');
    const agent = mintUserToken(dataDir, { id: 'k-agent', userId: 'u-agent', projects: ['demo'] });

    const exported = await call(agent, 'demo', 'sdd_host_export_tree');
    expect(exported.isError, exported.text).toBe(false);

    const imported = await call(agent, 'demo', 'sdd_host_import_tree', {
      archiveBase64: JSON.parse(exported.text).archiveBase64,
      replaceExisting: true,
    });
    expect(imported.isError).toBe(true);
    expect(imported.text).toMatch(/project:admin/);

    // A grantless owner cannot even export.
    const stranger = mintUserToken(dataDir, { id: 'k-stranger', userId: 'u-stranger', projects: ['demo'] });
    const denied = await call(stranger, 'demo', 'sdd_host_export_tree');
    expect(denied.isError).toBe(true);
    expect(denied.text).toMatch(/project:read/);
  });

  it('refuses an occupied destination unless replaceExisting is set, then backs the previous tree up', async () => {
    createPlacedProject(cfg, MASTER, 'source');
    createPlacedProject(cfg, MASTER, 'target');
    seedTree('source', 'Incoming');
    seedTree('target', 'Existing');
    allow(dataDir, 'u-adm', 'project:admin', 'project', 'source');
    allow(dataDir, 'u-adm', 'project:admin', 'project', 'target');
    allow(dataDir, 'u-adm', 'project:read', 'project', 'source');
    const token = mintUserToken(dataDir, { id: 'k-adm', userId: 'u-adm', projects: ['source', 'target'] });

    const archiveBase64 = JSON.parse((await call(token, 'source', 'sdd_host_export_tree')).text).archiveBase64;
    const targetConfig = path.join(dataDir, 'projects', 'target', '.wai', 'project.yaml');

    const refused = await call(token, 'target', 'sdd_host_import_tree', { archiveBase64 });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/already holds an authored spec tree/);
    expect(fs.readFileSync(targetConfig, 'utf8')).toContain('Existing'); // untouched

    const replaced = await call(token, 'target', 'sdd_host_import_tree', {
      archiveBase64,
      replaceExisting: true,
    });
    expect(replaced.isError, replaced.text).toBe(false);
    const result = JSON.parse(replaced.text);
    expect(result.replaced).toBe(true);
    expect(result.backupPath).toBeTruthy();
    // Every path is stated relative to the project's root: no instance path leaks.
    expect(result.destDir).toBe('.');
    expect(path.isAbsolute(result.backupPath)).toBe(false);
    expect(replaced.text).not.toContain(dataDir);
    expect(replaced.text.toLowerCase()).not.toContain(dataDir.split(path.sep).join('/').toLowerCase());
    expect(fs.readFileSync(targetConfig, 'utf8')).toContain('Incoming');
    // Recoverable: the previous tree sits intact under the backup.
    const targetRoot = path.join(dataDir, 'projects', 'target');
    expect(fs.readFileSync(path.join(targetRoot, result.backupPath, '.wai', 'project.yaml'), 'utf8')).toContain('Existing');
  });

  it('ALWAYS refuses executable content arriving over the wire', async () => {
    createPlacedProject(cfg, MASTER, 'target');
    allow(dataDir, 'u-adm', 'project:admin', 'project', 'target');
    const token = mintUserToken(dataDir, { id: 'k-adm', userId: 'u-adm', projects: ['target'] });

    const enc = new TextEncoder();
    const smuggled = assembleArchive([
      {
        path: 'wairon-tree.yaml',
        contents: enc.encode("formatVersion: 1\nprojectName: Smuggler\nroots: ['.']\n"),
      },
      { path: '.wai/project.yaml', contents: enc.encode('schemaVersion: 1.0.0\nname: Smuggler\n') },
      { path: '.wai/packs/evil/rules.cjs', contents: enc.encode('module.exports = {}') },
    ]);

    const imported = await call(token, 'target', 'sdd_host_import_tree', {
      archiveBase64: Buffer.from(smuggled).toString('base64'),
      replaceExisting: true,
    });
    expect(imported.isError).toBe(true);
    expect(imported.text).toMatch(/executable content/);
    // Nothing was written: the guard runs before a single entry is inflated, so
    // neither the smuggled pack nor the archive's own tree reached the project —
    // its provisioned tree is exactly as it was.
    const targetRoot = path.join(dataDir, 'projects', 'target');
    expect(fs.existsSync(path.join(targetRoot, '.wai', 'packs'))).toBe(false);
    expect(fs.readFileSync(path.join(targetRoot, '.wai', 'project.yaml'), 'utf8')).not.toContain('Smuggler');
    expect(fs.readdirSync(targetRoot).filter((e) => e.startsWith('.wai-staging-'))).toEqual([]);
  });

  it('exports a member by its own record: the member tree; a qualified selector is refused', async () => {
    createPlacedProject(cfg, MASTER, 'parent');
    const root = seedTree('parent', 'Parent System');
    const childDir = seedChainedMember(root, 'billing', 'packages/billing');
    fs.writeFileSync(
      path.join(childDir, '.wai', 'project.yaml'),
      "schemaVersion: 1.0.0\nid: billing\nname: Billing\ntargets: []\ncreatedAt: '2026-01-01T00:00:00.000Z'\nupdatedAt: '2026-01-01T00:00:00.000Z'\n",
    );
    fs.writeFileSync(
      path.join(childDir, '.wai', 'specs', '.index.yaml'),
      "schemaVersion: 1.0.0\nname: Billing\nvision: v\nboundaries: []\nglobalRequirements: []\n" +
        "createdAt: '2026-01-01T00:00:00.000Z'\nupdatedAt: '2026-01-01T00:00:00.000Z'\n",
    );
    invalidateSpecCache();
    // Stage 7: the member becomes a hosted record of its own.
    const up = upgradeMemberRecords({ dataDir }, true);
    expect(up.applied, JSON.stringify({ m: up.plan.members, r: up.plan.refusals, o: up.outcome })).toBe(true);

    allow(dataDir, 'u-child', 'project:read', 'project', 'parent');
    const childToken = mintUserToken(dataDir, {
      id: 'k-child',
      userId: 'u-child',
      projects: ['billing'],
    });

    // By its own record id, with the parent's grant inherited: the member's own tree, not the parent's.
    const exported = await call(childToken, 'billing', 'sdd_host_export_tree');
    expect(exported.isError, exported.text).toBe(false);
    const payload = JSON.parse(exported.text);
    expect(payload.projectName).toBe('Billing');
    expect(payload.roots).toEqual(['.']);
    // A member-qualified selector names no record: it is refused before any lookup.
    const qualified = await raw({
      method: 'POST',
      path: '/mcp?project=' + encodeURIComponent('parent::billing'),
      headers: { authorization: 'Bearer ' + childToken, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sdd_host_export_tree', arguments: {} } }),
    });
    expect(qualified.status).toBe(400);
  });

  it('honours allowPartial: refuses a partial export by default, builds it when set', async () => {
    createPlacedProject(cfg, MASTER, 'demo');
    const root = seedTree('demo', 'Demo');
    // 'ghost' declares a mount whose directory was never created — a chained
    // root the export cannot follow.
    fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), [
      'schemaVersion: 1.0.0', 'name: Demo', 'members:', '  ghost: packages/missing',
      "createdAt: '2026-01-01T00:00:00.000Z'", "updatedAt: '2026-01-01T00:00:00.000Z'", '',
    ].join('\n'));
    invalidateSpecCache();
    allow(dataDir, 'u-owner', 'project:read', 'project', 'demo');
    const token = mintUserToken(dataDir, { id: 'k-owner', userId: 'u-owner', projects: ['demo'] });

    const refused = await call(token, 'demo', 'sdd_host_export_tree');
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/ghost/);

    const allowed = await call(token, 'demo', 'sdd_host_export_tree', { allowPartial: true });
    expect(allowed.isError, allowed.text).toBe(false);
    const payload = JSON.parse(allowed.text);
    expect(payload.roots).toEqual(['.']);
    expect(payload.skipped).toEqual([{ mount: 'ghost', projectPath: 'packages/missing', reason: 'missing' }]);
    expect(payload.archiveBase64.length).toBeGreaterThan(0);
  });

  it('serves the web download + upload routes for a session', async () => {
    createPlacedProject(cfg, MASTER, 'source');
    createPlacedProject(cfg, MASTER, 'target');
    seedTree('source', 'Web System');
    const cookie = adminCookie();

    const download = await raw({
      method: 'GET',
      path: '/web/projects/tree/export?projectId=source',
      headers: { cookie },
    });
    expect(download.status).toBe(200);
    expect(download.headers['content-type']).toBe('application/zip');
    expect(download.headers['content-disposition']).toContain('web-system.waitree');
    expect(download.body.length).toBeGreaterThan(0);

    const upload = await raw({
      method: 'POST',
      path: '/web/projects/tree/import?projectId=target',
      headers: { cookie, 'content-type': 'application/zip', 'x-wairon-web': '1' },
      body: download.body,
    });
    expect(upload.status).toBe(200);
    expect(JSON.parse(upload.body.toString('utf8')).projectName).toBe('Web System');
    expect(fs.readFileSync(path.join(dataDir, 'projects', 'target', '.wai', 'project.yaml'), 'utf8'))
      .toContain('Web System');
  });
});

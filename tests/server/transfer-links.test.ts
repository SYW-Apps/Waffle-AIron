import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as net from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// ---------------------------------------------------------------------------
// Single-use transfer links (sdd_host): sdd_host_export_tree with `delivery`,
// sdd_host_import_tree without archiveBase64, and GET/PUT /transfer/<token>.
//
// The claims under test: a link serves once, within its expiry; it carries no
// credential, and the recorded subject's authority is evaluated again when it
// is redeemed (deactivation, a withdrawn permission, a gone or disabled
// project, an API key's narrowing); the master credential gets no link; an
// upload adopts the record's id; each redemption records its own audit event;
// and the route answers 404/403/409/413/400 as the portal contract says (500,
// with no detail, for a fault that is no refusal).
//
// The commit failure is injected through the files adapter (`failMove`), as
// tree-commit-failure.test.ts does; everything else is real.
// ---------------------------------------------------------------------------

const injected = vi.hoisted(() => ({
  failMove: null as null | ((from: string, to: string) => boolean),
  failReadBytes: null as null | ((target: string) => boolean),
}));

vi.mock('../../src/io/files.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/io/files.js')>();
  return {
    ...real,
    rename: (from: string, to: string): void => {
      if (injected.failMove?.(from, to)) throw new Error('injected move failure');
      real.rename(from, to);
    },
    readBytes: (target: string): Buffer => {
      if (injected.failReadBytes?.(target)) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${target}'`), { code: 'EACCES', errno: -13, syscall: 'open', path: target });
      }
      return real.readBytes(target);
    },
  };
});

import { routeData, withoutServerPaths } from '../../src/server/http.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { upsertUser } from '../../src/server/users.js';
import { setProjectRecordStatus, resolveProjectBinding } from '../../src/server/projects.js';
import { destroyProject } from '../../src/server/admin.js';
import { queryAuditEvents } from '../../src/server/audit.js';
import { principalOfSubject } from '../../src/server/auth.js';
import * as transferLinks from '../../src/server/transfer-links.js';
import * as transferLinkStore from '../../src/server/transfer-link-store.js';
import { allow, mintUserToken, createPlacedProject, subjectOf } from './helpers.js';
import type { HostConfig, TransferLinkRecord } from '../../src/server/types.js';

const MASTER = 'master-credential-secret-value';

describe('single-use transfer links', () => {
  let dataDir: string;
  let cfg: HostConfig;
  let server: http.Server;
  let port: number;
  const savedEnv = { ...process.env };

  function raw(opts: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    body?: string | Buffer | Uint8Array;
  }): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, method: opts.method, path: opts.path, headers: opts.headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.from(c)));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        },
      );
      req.on('error', reject);
      if (opts.body !== undefined) req.write(opts.body);
      req.end();
    });
  }

  async function call(token: string, project: string, name: string, args: Record<string, unknown> = {}): Promise<{ value: any; isError: boolean; text: string }> {
    const res = await raw({
      method: 'POST',
      path: `/mcp?project=${encodeURIComponent(project)}`,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body.toString('utf8'));
    const text: string = parsed.result?.content?.[0]?.text ?? '';
    const isError = parsed.result?.isError === true;
    return { value: isError ? undefined : JSON.parse(text), isError, text };
  }

  function seedTree(projectId: string, systemName: string, declaredId?: string): string {
    const root = path.join(dataDir, 'projects', projectId);
    const specs = path.join(root, '.wai', 'specs');
    fs.mkdirSync(path.join(specs, 'subsystems'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.wai', 'project.yaml'),
      `schemaVersion: 1.0.0\n${declaredId ? `id: ${declaredId}\n` : ''}name: ${systemName}\ncreatedAt: '2026-01-01T00:00:00.000Z'\nupdatedAt: '2026-01-01T00:00:00.000Z'\n`,
    );
    fs.writeFileSync(
      path.join(specs, '.index.yaml'),
      `schemaVersion: 1.0.0\nname: ${systemName}\nvision: v\nboundaries: []\nglobalRequirements: []\n` +
        `createdAt: '2026-01-01T00:00:00.000Z'\nupdatedAt: '2026-01-01T00:00:00.000Z'\n`,
    );
    fs.writeFileSync(
      path.join(specs, 'subsystems', 'core.yaml'),
      `id: core\nname: core\ndescription: subsystem core\nparentSystem: ${systemName}\npublicInterfaces: []\ntrustedLinks: []\nstatus: draft\n` +
        `createdAt: '2026-01-01T00:00:00.000Z'\nupdatedAt: '2026-01-01T00:00:00.000Z'\n`,
    );
    invalidateSpecCache();
    return root;
  }

  /** Two placed projects, a source tree, and a user token reading source and administering target. */
  function setup(projects: string[] = ['source', 'target']): string {
    createPlacedProject(cfg, MASTER, 'source');
    createPlacedProject(cfg, MASTER, 'target');
    seedTree('source', 'Source System', 'source');
    allow(dataDir, 'u-mover', 'project:read', 'project', 'source');
    allow(dataDir, 'u-mover', 'project:admin', 'project', 'target');
    return mintUserToken(dataDir, { id: 'k-mover', userId: 'u-mover', projects });
  }

  function linksFile(): string {
    return path.join(dataDir, 'transfer-links.json');
  }

  function records(): TransferLinkRecord[] {
    return fs.existsSync(linksFile()) ? JSON.parse(fs.readFileSync(linksFile(), 'utf8')) : [];
  }

  function rewriteRecords(change: (r: TransferLinkRecord) => TransferLinkRecord): void {
    fs.writeFileSync(linksFile(), JSON.stringify(records().map(change), null, 2));
  }

  async function downloadLinkOf(token: string, project = 'source'): Promise<{ path: string; archiveBase64: string }> {
    const inline = await call(token, project, 'sdd_host_export_tree', { delivery: 'inline' });
    const linked = await call(token, project, 'sdd_host_export_tree', { delivery: 'link' });
    expect(linked.isError, linked.text).toBe(false);
    return { path: linked.value.download.path, archiveBase64: inline.value.archiveBase64 };
  }

  async function uploadLinkOf(token: string, project = 'target', args: Record<string, unknown> = {}): Promise<string> {
    const opened = await call(token, project, 'sdd_host_import_tree', args);
    expect(opened.isError, opened.text).toBe(false);
    return opened.value.path;
  }

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-transfer-'));
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    process.env.WAIRON_DATA_DIR = dataDir;
    fs.writeFileSync(path.join(dataDir, 'exposure-policy.json'), JSON.stringify({ webUiEnabled: true, requireTls: false }));
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    server = http.createServer((req, res) => routeData(cfg, req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    injected.failMove = null;
    injected.failReadBytes = null;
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

  // ── export ──────────────────────────────────────────────────────────────

  it('delivers a small tree inline when unset, naming why', async () => {
    const token = setup();
    const out = await call(token, 'source', 'sdd_host_export_tree');
    expect(out.isError, out.text).toBe(false);
    expect(out.value.delivery).toBe('inline');
    expect(out.value.reason).toMatch(/within the inline limit/);
    expect(out.value.archiveBase64.length).toBeGreaterThan(0);
    expect(out.value.download).toBeUndefined();
    expect(records()).toEqual([]);
  });

  it('answers a download link that serves the archive once, and records the download', async () => {
    const token = setup();
    const linked = await call(token, 'source', 'sdd_host_export_tree', { delivery: 'link' });
    expect(linked.isError, linked.text).toBe(false);
    expect(linked.value.delivery).toBe('link');
    expect(linked.value.reason).toMatch(/asked for/);
    expect(linked.value.archiveBase64).toBeUndefined();
    expect(linked.value.projectName).toBe('Source System');
    const link = linked.value.download;
    expect(link.method).toBe('GET');
    expect(link.contentType).toBe('application/zip');
    expect(link.path).toMatch(/^\/transfer\/[A-Za-z0-9_-]{43}$/);
    expect(link.howTo).toContain('<server-address>');
    expect(Date.parse(link.expiresAt) - Date.now()).toBeGreaterThan(14 * 60 * 1000);

    // The token itself is never stored, only its digest; the archive is kept beside it.
    const [record] = records();
    expect(record.tokenDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.readFileSync(linksFile(), 'utf8')).not.toContain(link.path.slice('/transfer/'.length));
    expect(fs.existsSync(path.join(dataDir, 'transfer-links', `${record.tokenDigest}.waitree`))).toBe(true);

    const got = await raw({ method: 'GET', path: link.path, headers: { accept: 'text/html' } });
    expect(got.status).toBe(200);
    expect(got.headers['content-type']).toBe('application/zip');
    expect(got.headers['content-disposition']).toContain(linked.value.suggestedFileName);
    expect(got.body.subarray(0, 2).toString('latin1')).toBe('PK');

    // Gone afterwards: the record and its archive.
    expect(records()).toEqual([]);
    expect(fs.existsSync(path.join(dataDir, 'transfer-links', `${record.tokenDigest}.waitree`))).toBe(false);
    expect((await raw({ method: 'GET', path: link.path })).status).toBe(404);

    const events = queryAuditEvents(dataDir, { projectId: 'source' }).filter((e) => e.action === 'project.tree_downloaded');
    expect(events).toHaveLength(1);
    expect(events[0].actor.userId).toBe('u-mover');
    expect(events[0].outcome).toBe('success');
  });

  it('serves a link once when two requests race for it', async () => {
    const token = setup();
    const { path: linkPath } = await downloadLinkOf(token);
    const [a, b] = await Promise.all([raw({ method: 'GET', path: linkPath }), raw({ method: 'GET', path: linkPath })]);
    expect([a.status, b.status].sort()).toEqual([200, 404]);
  });

  it('answers 404 for an unknown token and for an expired link, pruning the expired one', async () => {
    const token = setup();
    expect((await raw({ method: 'GET', path: '/transfer/not-a-token' })).status).toBe(404);
    const { path: linkPath } = await downloadLinkOf(token);
    const [record] = records();
    rewriteRecords((r) => ({ ...r, expiresAt: new Date(Date.now() - 1000).toISOString() }));
    const got = await raw({ method: 'GET', path: linkPath });
    expect(got.status).toBe(404);
    expect(JSON.parse(got.body.toString('utf8')).error).toBe('no such transfer link');
    expect(records()).toEqual([]);
    expect(fs.existsSync(path.join(dataDir, 'transfer-links', `${record.tokenDigest}.waitree`))).toBe(false);
  });

  it('refuses a link to the master credential, which still gets inline delivery', () => {
    createPlacedProject(cfg, MASTER, 'source');
    seedTree('source', 'Source System', 'source');
    expect(() => transferLinks.deliverTree(cfg, MASTER, 'source', false, 'link')).toThrow(/subject behind it/);
    expect(() => transferLinks.openUpload(cfg, MASTER, 'source', false)).toThrow(/subject behind it/);
    expect(transferLinks.deliverTree(cfg, MASTER, 'source', false, 'inline').delivery).toBe('inline');
    expect(records()).toEqual([]);
  });

  // ── re-authorization at redemption ─────────────────────────────────────

  it('refuses with 403 when the subject was deactivated', async () => {
    const token = setup();
    upsertUser(dataDir, { id: 'u-mover', subject: subjectOf('u-mover'), status: 'active', createdAt: new Date().toISOString() });
    const { path: linkPath } = await downloadLinkOf(token);
    upsertUser(dataDir, { id: 'u-mover', subject: subjectOf('u-mover'), status: 'deactivated', createdAt: new Date().toISOString() });
    const got = await raw({ method: 'GET', path: linkPath });
    expect(got.status).toBe(403);
    expect(JSON.parse(got.body.toString('utf8')).error).toMatch(/no longer active/);
    // Taken, it is gone, whatever followed.
    expect(records()).toEqual([]);
  });

  it('refuses with 403 when the permission was withdrawn', async () => {
    const token = setup();
    const { path: linkPath } = await downloadLinkOf(token);
    allow(dataDir, 'u-mover', 'project:read', 'project', 'source', 'no');
    const got = await raw({ method: 'GET', path: linkPath });
    expect(got.status).toBe(403);
    expect(JSON.parse(got.body.toString('utf8')).error).toMatch(/may no longer read/);
  });

  it('refuses with 404 when the project was disabled or deleted', async () => {
    const token = setup();
    const first = await downloadLinkOf(token);
    const second = await downloadLinkOf(token);
    setProjectRecordStatus(dataDir, 'source', 'disabled');
    expect((await raw({ method: 'GET', path: first.path })).status).toBe(404);
    setProjectRecordStatus(dataDir, 'source', 'active');
    destroyProject(cfg, MASTER, 'source');
    expect((await raw({ method: 'GET', path: second.path })).status).toBe(404);
  });

  it("honours the API key's narrowing at redemption", async () => {
    createPlacedProject(cfg, MASTER, 'source');
    createPlacedProject(cfg, MASTER, 'other');
    seedTree('source', 'Source System', 'source');
    seedTree('other', 'Other System', 'other');
    allow(dataDir, 'u-mover', 'project:read', 'project', 'source');
    allow(dataDir, 'u-mover', 'project:read', 'project', 'other');
    const narrowed = mintUserToken(dataDir, { id: 'k-narrow', userId: 'u-mover', projects: ['source'] });
    const { path: linkPath } = await downloadLinkOf(narrowed);
    expect(records()[0].keyNarrowing).toEqual(['source']);
    // The same record pointed at a project outside the narrowing binds nothing there.
    rewriteRecords((r) => ({ ...r, projectId: 'other' }));
    expect((await raw({ method: 'GET', path: linkPath })).status).toBe(404);

    // Unnarrowed, the subject reads 'other' through the same door.
    const wide = mintUserToken(dataDir, { id: 'k-wide', userId: 'u-mover', projects: ['*'] });
    const again = await downloadLinkOf(wide);
    expect(records()[0].keyNarrowing).toBeUndefined();
    rewriteRecords((r) => ({ ...r, projectId: 'other' }));
    expect((await raw({ method: 'GET', path: again.path })).status).toBe(200);
  });

  // ── upload ─────────────────────────────────────────────────────────────

  it('hands out an upload link whose PUT imports the archive, adopts the record id and records the import', async () => {
    const token = setup();
    const { archiveBase64 } = await downloadLinkOf(token);
    const opened = await call(token, 'target', 'sdd_host_import_tree', { replaceExisting: true });
    expect(opened.isError, opened.text).toBe(false);
    expect(opened.value.method).toBe('PUT');
    expect(opened.value.contentType).toBe('application/zip');
    expect(opened.value.maxBytes).toBe(8 * 1024 * 1024);
    expect(opened.value.howTo).toContain('--data-binary');
    expect(records().find((r) => r.operation === 'upload')?.replaceExisting).toBe(true);

    const put = await raw({ method: 'PUT', path: opened.value.path, headers: { 'content-type': 'application/zip' }, body: Buffer.from(archiveBase64, 'base64') });
    expect(put.status, put.body.toString('utf8')).toBe(200);
    const result = JSON.parse(put.body.toString('utf8'));
    expect(result.projectName).toBe('Source System');
    expect(result.renamedFrom).toBe('source');
    expect(result.destDir).toBe('.');
    expect(fs.readFileSync(path.join(dataDir, 'projects', 'target', '.wai', 'project.yaml'), 'utf8')).toMatch(/^id: target$/m);

    expect((await raw({ method: 'PUT', path: opened.value.path, body: Buffer.from(archiveBase64, 'base64') })).status).toBe(404);
    const events = queryAuditEvents(dataDir, { projectId: 'target' }).filter((e) => e.action === 'project.tree_imported');
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0].metadata ?? '{}')).toMatchObject({ renamedFrom: 'source', fileCount: result.fileCount });
  });

  it('still imports inline when archiveBase64 is given', async () => {
    const token = setup();
    const { archiveBase64 } = await downloadLinkOf(token);
    const imported = await call(token, 'target', 'sdd_host_import_tree', { archiveBase64 });
    expect(imported.isError, imported.text).toBe(false);
    expect(imported.value.renamedFrom).toBe('source');
    expect(records().filter((r) => r.operation === 'upload')).toEqual([]);
  });

  it('refuses an archiveBase64 that is present but no string, handing out no link', async () => {
    const token = setup();
    for (const archiveBase64 of [null, 42, { a: 1 }]) {
      const refused = await call(token, 'target', 'sdd_host_import_tree', { archiveBase64 });
      expect(refused.isError, refused.text).toBe(true);
      expect(refused.text).toMatch(/archiveBase64 must be a base64 string/);
    }
    expect(records()).toEqual([]);
  });

  it('refuses an upload link without project:admin, and a redemption after it was withdrawn', async () => {
    const token = setup();
    const refused = await call(token, 'source', 'sdd_host_import_tree');
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/project:admin/);
    const { archiveBase64 } = await downloadLinkOf(token);
    const linkPath = await uploadLinkOf(token);
    allow(dataDir, 'u-mover', 'project:admin', 'project', 'target', 'no');
    const put = await raw({ method: 'PUT', path: linkPath, body: Buffer.from(archiveBase64, 'base64') });
    expect(put.status).toBe(403);
    expect(JSON.parse(put.body.toString('utf8')).error).toMatch(/may no longer import/);
  });

  it('a download link is not an upload link, and the other operation stays', async () => {
    const token = setup();
    const { path: linkPath, archiveBase64 } = await downloadLinkOf(token);
    expect((await raw({ method: 'PUT', path: linkPath, body: Buffer.from(archiveBase64, 'base64') })).status).toBe(404);
    expect((await raw({ method: 'GET', path: linkPath })).status).toBe(200);
  });

  it('answers 413 above the body cap before redeeming, so the link still serves', async () => {
    const token = setup();
    const { archiveBase64 } = await downloadLinkOf(token);
    const linkPath = await uploadLinkOf(token);
    // Declare an oversize body and send one byte: the cap answers on the header, before any redemption.
    const response = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(
          `PUT ${linkPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/zip\r\n` +
            `Content-Length: ${8 * 1024 * 1024 + 1}\r\nConnection: close\r\n\r\nx`,
        );
      });
      let data = '';
      socket.on('data', (d) => { data += d.toString('utf8'); });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
      socket.setTimeout(5000, () => { socket.destroy(); reject(new Error('timed out waiting for 413')); });
    });
    expect(response).toMatch(/^HTTP\/1\.1 413/);
    expect(records().filter((r) => r.operation === 'upload')).toHaveLength(1);
    const put = await raw({ method: 'PUT', path: linkPath, body: Buffer.from(archiveBase64, 'base64') });
    expect(put.status).toBe(200);
  });

  it('answers 400 for a body that is no archive (the link is used up)', async () => {
    const token = setup();
    const linkPath = await uploadLinkOf(token);
    const put = await raw({ method: 'PUT', path: linkPath, body: 'not a zip' });
    expect(put.status).toBe(400);
    expect(JSON.parse(put.body.toString('utf8')).error).toBeTruthy();
    expect(records()).toEqual([]);
  });

  it('answers 409 with COMMIT_FAILED, its cause and leftovers relative to the project', async () => {
    const token = setup();
    const { archiveBase64 } = await downloadLinkOf(token);
    const linkPath = await uploadLinkOf(token, 'target', { replaceExisting: true });
    const targetRoot = path.join(dataDir, 'projects', 'target');
    injected.failMove = (from, to) => from.includes('.wai-staging-') && path.resolve(to) === path.resolve(targetRoot, '.wai');
    const put = await raw({ method: 'PUT', path: linkPath, body: Buffer.from(archiveBase64, 'base64') });
    expect(put.status).toBe(409);
    const body = JSON.parse(put.body.toString('utf8'));
    expect(body.code).toBe('COMMIT_FAILED');
    expect(typeof body.cause).toBe('string');
    expect(Array.isArray(body.leftovers)).toBe(true);
    for (const p of body.leftovers as string[]) expect(path.isAbsolute(p)).toBe(false);
    expect(put.body.toString('utf8')).not.toContain(dataDir);
  });

  // ── a missing archive, a server fault, an orphaned archive ─────────────

  it('answers 404 and drops the record when the kept archive is missing, naming no server path', async () => {
    const token = setup();
    const { path: linkPath } = await downloadLinkOf(token);
    const [record] = records();
    fs.rmSync(path.join(dataDir, 'transfer-links', `${record.tokenDigest}.waitree`));
    const got = await raw({ method: 'GET', path: linkPath });
    expect(got.status).toBe(404);
    expect(JSON.parse(got.body.toString('utf8')).error).toBe('no such transfer link');
    expect(got.body.toString('utf8')).not.toContain(dataDir);
    expect(records()).toEqual([]);
  });

  it('answers 500 with a generic message for a fault that is no refusal, the detail only in the log', async () => {
    const token = setup();
    const { path: linkPath } = await downloadLinkOf(token);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    injected.failReadBytes = (target) => target.endsWith('.waitree');
    try {
      const got = await raw({ method: 'GET', path: linkPath });
      expect(got.status).toBe(500);
      expect(JSON.parse(got.body.toString('utf8'))).toEqual({ error: 'the transfer failed on the server' });
      expect(got.body.toString('utf8')).not.toContain(dataDir);
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('EACCES');
    } finally {
      warn.mockRestore();
    }
  });

  it('a prune removes an old archive no record names, and leaves a young one and anything else', () => {
    const dir = path.join(dataDir, 'transfer-links');
    fs.mkdirSync(dir, { recursive: true });
    const old = new Date(Date.now() - 16 * 60 * 1000);
    const orphan = path.join(dir, `${'a'.repeat(64)}.waitree`);
    const young = path.join(dir, `${'b'.repeat(64)}.waitree`);
    const other = path.join(dir, 'notes.waitree');
    const foreign = path.join(dir, `${'c'.repeat(64)}.txt`);
    for (const f of [orphan, young, other, foreign]) fs.writeFileSync(f, 'x');
    for (const f of [orphan, other, foreign]) fs.utimesSync(f, old, old);
    const record: TransferLinkRecord = {
      tokenDigest: 'd'.repeat(64), operation: 'download', projectId: 'p', subject: subjectOf('u'),
      suggestedFileName: 'p.waitree', expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    transferLinkStore.keep(dataDir, record, new Uint8Array([1]));
    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.existsSync(young)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
    expect(fs.existsSync(foreign)).toBe(true);
    expect(fs.existsSync(path.join(dir, `${record.tokenDigest}.waitree`))).toBe(true);
  });

  // ── the pieces underneath ──────────────────────────────────────────────

  it('the store hands a record to exactly one of two takes', () => {
    const record: TransferLinkRecord = {
      tokenDigest: 'd'.repeat(64), operation: 'download', projectId: 'p', subject: subjectOf('u'),
      suggestedFileName: 'p.waitree', expiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    transferLinkStore.keep(dataDir, record, new Uint8Array([1, 2, 3]));
    expect(transferLinkStore.take(dataDir, record.tokenDigest, 'upload')).toBeNull();
    const first = transferLinkStore.take(dataDir, record.tokenDigest, 'download');
    const second = transferLinkStore.take(dataDir, record.tokenDigest, 'download');
    expect(first?.archive).toEqual(new Uint8Array([1, 2, 3]));
    expect(second).toBeNull();
  });

  it('principalOfSubject resolves the subject now: bootstrap and deactivated refused, narrowing carried', () => {
    createPlacedProject(cfg, MASTER, 'source');
    createPlacedProject(cfg, MASTER, 'other');
    expect(principalOfSubject(dataDir, { userId: 'bootstrap', kind: 'bootstrap', issuer: 'bootstrap' }).authenticated).toBe(false);
    const service = principalOfSubject(dataDir, subjectOf('svc-1', { kind: 'service' }));
    expect(service.authenticated).toBe(true);
    expect(service.projects).toEqual(['*']);
    expect(service.tokenId).toBe('');
    expect(service.permissionSubject?.roleBindings).toEqual([]);
    const narrowed = principalOfSubject(dataDir, subjectOf('u-n'), ['source']);
    expect(narrowed.keyNarrowing).toEqual(['source']);
    expect(narrowed.projects).toEqual(['source']);
    allow(dataDir, 'u-n', 'project:read', 'project', 'other');
    expect(resolveProjectBinding(dataDir, narrowed, 'other')).toBeNull();
    upsertUser(dataDir, { id: 'u-gone', subject: subjectOf('u-gone'), status: 'deactivated', createdAt: new Date().toISOString() });
    expect(principalOfSubject(dataDir, subjectOf('u-gone')).authenticated).toBe(false);
  });
});

describe('a refusal on a link route names no server path', () => {
  it('strips absolute windows and posix paths, keeping the refusal\'s meaning', () => {
    const win = 'C:\\data\\stages\\shop\\staging.yaml is not a valid stage file: bad';
    expect(withoutServerPaths(win)).toBe('<path> is not a valid stage file: bad');
    expect(withoutServerPaths('/srv/wairon/stages/shop/staging.yaml is not a valid stage file: bad')).toBe('<path> is not a valid stage file: bad');
    expect(withoutServerPaths('stage "staging" holds no version 3 (a/b)')).toBe('stage "staging" holds no version 3 (a/b)');
  });
});

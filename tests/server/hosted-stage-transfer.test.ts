import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { routeData } from '../../src/server/http.js';
import { queryAuditEvents } from '../../src/server/audit.js';
import { createProjectRecord, recordStageFolder } from '../../src/server/projects.js';
import * as hostCore from '../../src/server/adapters/core.js';
import { addStagePlacement, removeStagePlacement, runWithProjectRoot, type StagePlacement } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { mintUserToken, allow, seedSubsystem } from './helpers.js';
import type { HostConfig, TransferLinkRecord } from '../../src/server/types.js';

// ---------------------------------------------------------------------------
// Hosted stage export and import (wave 2c.2), end to end over the data
// plane's real HTTP routing: sdd_host_stage_export inline and by a download
// link (application/yaml, project:read evaluated again at the download),
// sdd_host_stage_import inline and by an upload link (PUT
// /transfer/stage/<token>, stage:promote at issue and at redemption), each
// audited; a tree link is no stage link and the reverse; and only a version
// the stage's history released is put back.
// ---------------------------------------------------------------------------

const MASTER = 'master-credential-secret-value';

interface ToolAnswer {
  value: any;
  isError: boolean;
  text: string;
}

describe('hosted stage export and import', () => {
  let base: string;
  let dataDir: string;
  let cfg: HostConfig;
  let server: http.Server;
  let port: number;
  let placement: StagePlacement;
  const savedEnv = { ...process.env };

  function raw(opts: { method: string; path: string; headers?: Record<string, string>; body?: string | Uint8Array }): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: opts.method, path: opts.path, headers: opts.headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      if (opts.body !== undefined) req.write(opts.body);
      req.end();
    });
  }

  async function call(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> {
    const res = await raw({
      method: 'POST',
      path: '/mcp?project=demo',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    expect(res.status).toBe(200);
    const parsed = JSON.parse(res.body.toString('utf8'));
    const text: string = parsed.result?.content?.[0]?.text ?? '';
    const isError = parsed.result?.isError === true;
    let value: unknown;
    try {
      value = isError ? undefined : JSON.parse(text);
    } catch {
      value = text;
    }
    return { value, isError, text };
  }

  /** A token for `userId` over demo with the read, stage and admin permissions given. */
  function token(userId: string, opts: { read?: 'yes' | 'no'; promote?: 'yes' | 'approval' | 'no'; decide?: 'yes' | 'no'; admin?: 'yes' | 'no' } = {}): string {
    allow(dataDir, userId, 'project:read', 'project', 'demo', opts.read ?? 'yes');
    allow(dataDir, userId, 'project:write', 'project', 'demo');
    allow(dataDir, userId, 'stage:promote', 'project', 'demo', opts.promote ?? 'no');
    allow(dataDir, userId, 'approval:decide', 'project', 'demo', opts.decide ?? 'no');
    allow(dataDir, userId, 'project:admin', 'project', 'demo', opts.admin ?? 'no');
    return mintUserToken(dataDir, { id: `tok-${userId}`, userId, projects: ['*'] });
  }

  const stageFolder = (): string => path.join(dataDir, 'stages', 'demo');
  const links = (): TransferLinkRecord[] => {
    const file = path.join(dataDir, 'transfer-links.json');
    return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as TransferLinkRecord[]) : [];
  };

  /** Lock demo and promote it into staging as version 1 (a human approver with stage:promote). */
  async function released(): Promise<string> {
    const human = token('u-human', { promote: 'yes', decide: 'yes' });
    const locked = await call(human, 'sdd_host_lock_project');
    expect(locked.isError, locked.text).toBe(false);
    const promoted = await call(human, 'sdd_host_promote_stage', { stage: 'staging' });
    expect(promoted.isError, promoted.text).toBe(false);
    expect(promoted.value.promotion).toMatchObject({ wrote: true, version: { number: 1 } });
    return human;
  }

  /** Remove version 1's copy from staging's folder, as a prune would once the stage moved on. */
  function dropFolderCopy(): void {
    fs.rmSync(path.join(stageFolder(), 'staging', '1.yaml'));
    fs.rmSync(path.join(stageFolder(), 'staging', '1.waitree'));
  }

  beforeEach(async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-stage-transfer-'));
    dataDir = path.join(base, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    process.env.WAIRON_DATA_DIR = dataDir;
    fs.writeFileSync(path.join(dataDir, 'exposure-policy.json'), JSON.stringify({ webUiEnabled: true, requireTls: false }));
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    placement = addStagePlacement((dir) => recordStageFolder(dataDir, dir));
    const root = createProjectRecord(dataDir, 'demo').rootPath;
    runWithProjectRoot(root, () => hostCore.provisionProject('demo'));
    // A design below the L0, so the lock has something to approve.
    seedSubsystem(root, 'core');
    const file = path.join(root, '.wai', 'project.yaml');
    const config = yaml.load(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(file, yaml.dump({ ...config, stages: [{ name: 'dev' }, { name: 'staging' }, { name: 'prod' }] }, { noRefs: true, lineWidth: 200 }));
    invalidateSpecCache();
    server = http.createServer((req, res) => routeData(cfg, req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    removeStagePlacement(placement);
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env = { ...savedEnv };
    invalidateSpecCache();
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  });

  // ── export ──────────────────────────────────────────────────────────────

  it('exports a version inline with project:read, naming its stage, number, release key and file name', async () => {
    await released();
    const reader = token('u-reader');
    const out = await call(reader, 'sdd_host_stage_export', { stage: 'staging', number: 1 });
    expect(out.isError, out.text).toBe(false);
    expect(out.value).toMatchObject({ stage: 'staging', number: 1, suggestedFileName: 'demo.staging.1.yaml', delivery: 'inline' });
    expect(out.value.reason).toMatch(/within the inline limit/);
    expect(out.value.releaseKey).toMatch(/^[0-9a-f]{64}$/);
    const bundle = yaml.load(Buffer.from(out.value.bundleBase64, 'base64').toString('utf8')) as { version: { number: number; stage: string } };
    expect(bundle.version).toMatchObject({ number: 1, stage: 'staging' });
    expect(links()).toEqual([]);
    // A version the folder does not hold is refused; a caller without project:read is refused.
    expect((await call(reader, 'sdd_host_stage_export', { stage: 'staging', number: 9 })).text).toMatch(/no version 9/);
    const blind = token('u-blind', { read: 'no' });
    expect((await call(blind, 'sdd_host_stage_export', { stage: 'staging', number: 1 })).text).toMatch(/requires project:read/);
  }, 60_000);

  it('exports by a single-use download link answering application/yaml, audited, re-checking project:read', async () => {
    await released();
    const reader = token('u-reader');
    const inline = await call(reader, 'sdd_host_stage_export', { stage: 'staging', number: 1, delivery: 'inline' });
    const linked = await call(reader, 'sdd_host_stage_export', { stage: 'staging', number: 1, delivery: 'link' });
    expect(linked.isError, linked.text).toBe(false);
    expect(linked.value.bundleBase64).toBeUndefined();
    expect(linked.value.reason).toMatch(/link delivery was asked for/);
    expect(linked.value.download).toMatchObject({ method: 'GET', contentType: 'application/yaml' });
    expect(linked.value.download.path).toMatch(/^\/transfer\/[A-Za-z0-9_-]+$/);
    expect(links()[0]).toMatchObject({ operation: 'download', contentType: 'application/yaml', suggestedFileName: 'demo.staging.1.yaml' });
    const got = await raw({ method: 'GET', path: linked.value.download.path });
    expect(got.status).toBe(200);
    expect(got.headers['content-type']).toBe('application/yaml');
    expect(got.headers['content-disposition']).toContain('demo.staging.1.yaml');
    expect(got.body.toString('base64')).toBe(inline.value.bundleBase64);
    const [event] = queryAuditEvents(dataDir, { action: 'stage.version_downloaded' });
    expect(event).toMatchObject({ projectId: 'demo', target: 'transfer-link' });
    expect(queryAuditEvents(dataDir, { action: 'project.tree_downloaded' })).toEqual([]);
    // Single use.
    expect((await raw({ method: 'GET', path: linked.value.download.path })).status).toBe(404);
    // project:read is evaluated again at the download.
    const again = await call(reader, 'sdd_host_stage_export', { stage: 'staging', number: 1, delivery: 'link' });
    allow(dataDir, 'u-reader', 'project:read', 'project', 'demo', 'no');
    expect((await raw({ method: 'GET', path: again.value.download.path })).status).toBe(403);
  }, 60_000);

  // ── import ──────────────────────────────────────────────────────────────

  it('imports a released version inline with stage:promote, held by no stage, audited; an altered one is refused', async () => {
    const human = await released();
    const bundleBase64 = (await call(human, 'sdd_host_stage_export', { stage: 'staging', number: 1 })).value.bundleBase64 as string;
    // Already in the folder: answered as it is.
    const present = await call(human, 'sdd_host_stage_import', { bundleBase64 });
    expect(present.isError, present.text).toBe(false);
    expect(present.value).toMatchObject({ number: 1, stage: 'staging' });
    dropFolderCopy();
    const back = await call(human, 'sdd_host_stage_import', { bundleBase64 });
    expect(back.isError, back.text).toBe(false);
    expect(fs.existsSync(path.join(stageFolder(), 'staging', '1.yaml'))).toBe(true);
    const imported = queryAuditEvents(dataDir, { action: 'stage.imported' });
    expect(imported).toHaveLength(2);
    expect(imported[0]).toMatchObject({ level: 'security', projectId: 'demo' });
    expect(JSON.parse(imported[0]!.metadata!)).toMatchObject({ stage: 'staging', number: 1 });
    // An edited record is no version this stage released.
    dropFolderCopy();
    const text = Buffer.from(bundleBase64, 'base64').toString('utf8');
    expect(text).toContain('from: dev');
    const edited = Buffer.from(text.replace('from: dev', 'from: prod')).toString('base64');
    const refused = await call(human, 'sdd_host_stage_import', { bundleBase64: edited });
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/not a version this stage released/);
    expect(fs.existsSync(path.join(stageFolder(), 'staging', '1.yaml'))).toBe(false);
    // stage:promote resolved approval is refused as no is.
    for (const [user, value] of [['u-appr', 'approval'], ['u-no', 'no']] as const) {
      const answer = await call(token(user, { promote: value }), 'sdd_host_stage_import', { bundleBase64 });
      expect(answer.isError).toBe(true);
      expect(answer.text).toMatch(/needs stage:promote/);
    }
    expect(fs.existsSync(path.join(stageFolder(), 'staging', '1.yaml'))).toBe(false);
  }, 60_000);

  it('imports by an upload link (PUT /transfer/stage/<token>), stage:promote at issue and at redemption', async () => {
    const human = await released();
    const bundle = Buffer.from((await call(human, 'sdd_host_stage_export', { stage: 'staging', number: 1 })).value.bundleBase64 as string, 'base64');
    dropFolderCopy();
    // Issue: stage:promote yes only.
    const refused = await call(token('u-appr', { promote: 'approval' }), 'sdd_host_stage_import');
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/requires stage:promote/);
    const opened = await call(human, 'sdd_host_stage_import');
    expect(opened.isError, opened.text).toBe(false);
    expect(opened.value).toMatchObject({ method: 'PUT', contentType: 'application/yaml' });
    expect(opened.value.path).toMatch(/^\/transfer\/stage\/[A-Za-z0-9_-]+$/);
    expect(links()[0]).toMatchObject({ operation: 'stage-upload' });
    const put = await raw({ method: 'PUT', path: opened.value.path, headers: { 'content-type': 'application/yaml' }, body: bundle });
    expect(put.status, put.body.toString()).toBe(200);
    expect(JSON.parse(put.body.toString('utf8'))).toMatchObject({ number: 1, stage: 'staging' });
    expect(fs.existsSync(path.join(stageFolder(), 'staging', '1.yaml'))).toBe(true);
    const [event] = queryAuditEvents(dataDir, { action: 'stage.imported' });
    expect(event).toMatchObject({ level: 'security', target: 'transfer-link' });
    // Single use.
    expect((await raw({ method: 'PUT', path: opened.value.path, body: bundle })).status).toBe(404);
    // Redemption: stage:promote evaluated again.
    const later = await call(human, 'sdd_host_stage_import');
    allow(dataDir, 'u-human', 'stage:promote', 'project', 'demo', 'no');
    expect((await raw({ method: 'PUT', path: later.value.path, body: bundle })).status).toBe(403);
    // An altered bundle on the route is a refusal of the import (400).
    allow(dataDir, 'u-human', 'stage:promote', 'project', 'demo', 'yes');
    const third = await call(human, 'sdd_host_stage_import');
    const forged = Buffer.from(bundle.toString('utf8').replace('from: dev', 'from: prod'));
    const answer = await raw({ method: 'PUT', path: third.value.path, body: forged });
    expect(answer.status).toBe(400);
    expect(answer.body.toString('utf8')).toMatch(/not a version this stage released/);
  }, 60_000);

  it('a tree upload link is no stage upload link, and the reverse: each is refused on the other route and stays', async () => {
    const human = await released();
    const bundle = Buffer.from((await call(human, 'sdd_host_stage_export', { stage: 'staging', number: 1 })).value.bundleBase64 as string, 'base64');
    const admin = token('u-admin', { admin: 'yes' });
    const tree = await call(admin, 'sdd_host_import_tree');
    expect(tree.isError, tree.text).toBe(false);
    const treeToken = (tree.value.path as string).slice('/transfer/'.length);
    expect((await raw({ method: 'PUT', path: `/transfer/stage/${treeToken}`, body: bundle })).status).toBe(404);
    const stage = await call(human, 'sdd_host_stage_import');
    const stageToken = (stage.value.path as string).slice('/transfer/stage/'.length);
    expect((await raw({ method: 'PUT', path: `/transfer/${stageToken}`, body: bundle })).status).toBe(404);
    // Neither was used up by the wrong route.
    expect(links().map((l) => l.operation).sort()).toEqual(['stage-upload', 'upload']);
    expect((await raw({ method: 'PUT', path: `/transfer/stage/${stageToken}`, body: bundle })).status).toBe(200);
  }, 60_000);
});

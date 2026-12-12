import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// ---------------------------------------------------------------------------
// A failed tree import's CommitFailure on every import surface: the hosted
// sdd_host_import_tree answers isError with structured content { code:
// COMMIT_FAILED, cause, leftovers }; the web route answers that JSON body; a
// push rebuilds the CommitFailure from it and a pull re-raises the local one,
// each printing the cause and the leftovers first.
//
// The move failure is injected through the files adapter (`failMove`);
// everything else — the hosted data plane over HTTP included — is real.
// ---------------------------------------------------------------------------

const injected = vi.hoisted(() => ({
  failMove: null as null | ((from: string, to: string) => boolean),
  /** Name both paths in the injected failure's message, as a real fs error does. */
  namePaths: false,
}));

vi.mock('../../src/io/files.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/io/files.js')>();
  return {
    ...real,
    rename: (from: string, to: string): void => {
      if (injected.failMove?.(from, to)) throw new Error(injected.namePaths ? `injected move failure: ${from} -> ${to}` : 'injected move failure');
      real.rename(from, to);
    },
  };
});

import { routeAdmin, routeData } from '../../src/server/http.js';
import { ensureInstanceIdentity } from '../../src/server/instance.js';
import { createWebSession } from '../../src/server/websessions.js';
import { invalidateSpecCache, saveSystemSpec } from '../../src/core/specs.js';
import { exportSpecTree } from '../../src/core/tree-transfer-orchestrator.js';
import { CommitFailure } from '../../src/core/commit-failure.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import { pushTree, pullTree } from '../../src/commands/remote.js';
import { logger } from '../../src/utils/logger.js';
import { allow, mintUserToken, createPlacedProject } from './helpers.js';
import type { HostConfig } from '../../src/server/types.js';

const MASTER = 'master-credential-secret-value';
const now = new Date().toISOString();

/** A rename moving a staged root's .wai into `projectRoot`. */
function stagedMoveInto(projectRoot: string): (from: string, to: string) => boolean {
  return (from, to) => from.includes('.wai-staging-') && path.resolve(to) === path.resolve(projectRoot, '.wai');
}

describe('a failed import reports COMMIT_FAILED on every surface', () => {
  let dataDir: string;
  let cfg: HostConfig;
  let server: http.Server;
  let url: string;
  const cleanups: string[] = [];
  const savedEnv = { ...process.env };

  function mkTmp(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(dir);
    return dir;
  }

  function localArchive(name: string): { dir: string; archive: Uint8Array } {
    const dir = mkTmp('wairon-cf-local-');
    fs.mkdirSync(path.join(dir, '.wai', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), `schemaVersion: 1.0.0\nname: ${name}\n`);
    setProjectRoot(dir);
    invalidateSpecCache();
    saveSystemSpec({ schemaVersion: '1.0.0', name, vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
    return { dir, archive: exportSpecTree().archive };
  }

  function adminToken(projectId: string): string {
    allow(dataDir, 'u-cf', 'project:read', 'project', projectId);
    allow(dataDir, 'u-cf', 'project:admin', 'project', projectId);
    return mintUserToken(dataDir, { id: 'k-cf', userId: 'u-cf', projects: [projectId] });
  }

  async function post(pathname: string, headers: Record<string, string>, body: string | Buffer) {
    const res = await fetch(`${url}${pathname}`, { method: 'POST', headers, body });
    return { status: res.status, json: JSON.parse(await res.text()) };
  }

  beforeEach(async () => {
    dataDir = mkTmp('wairon-cf-host-');
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    process.env.WAIRON_DATA_DIR = dataDir;
    fs.writeFileSync(path.join(dataDir, 'exposure-policy.json'), JSON.stringify({ webUiEnabled: true, requireTls: false }));
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    server = http.createServer((req, res) => routeData(cfg, req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    injected.failMove = null;
    injected.namePaths = false;
    vi.restoreAllMocks();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env = { ...savedEnv };
    setProjectRoot(null);
    invalidateSpecCache();
    for (const dir of cleanups.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* windows file locks */
      }
    }
  });

  it('the hosted tool answers isError with { code: COMMIT_FAILED, cause, leftovers }', async () => {
    createPlacedProject(cfg, MASTER, 'target');
    const token = adminToken('target');
    const { archive } = localArchive('Incoming');
    const hostedRoot = path.join(dataDir, 'projects', 'target');
    const before = fs.readFileSync(path.join(hostedRoot, '.wai', 'project.yaml'), 'utf8');
    injected.failMove = stagedMoveInto(hostedRoot);

    const { status, json } = await post(
      '/mcp?project=target',
      { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'sdd_host_import_tree', arguments: { archiveBase64: Buffer.from(archive).toString('base64') } },
      }),
    );
    expect(status).toBe(200);
    expect(json.result.isError).toBe(true);
    expect(json.result.structuredContent).toEqual({ code: 'COMMIT_FAILED', cause: 'injected move failure', leftovers: [] });
    expect(json.result.content[0].text).toMatch(/injected move failure/);
    // Undone: the bootstrap tree is back in place.
    expect(fs.readFileSync(path.join(hostedRoot, '.wai', 'project.yaml'), 'utf8')).toBe(before);
  });

  it('the hosted COMMIT_FAILED answer names no absolute path: its cause and leftovers are project-relative', async () => {
    createPlacedProject(cfg, MASTER, 'target');
    const token = adminToken('target');
    const { archive } = localArchive('Incoming');
    const hostedRoot = path.join(dataDir, 'projects', 'target');
    // The staged move fails naming both paths, and the undo cannot move the
    // set-aside tree back, so the backup is a leftover.
    injected.namePaths = true;
    injected.failMove = (from, to) => stagedMoveInto(hostedRoot)(from, to) || from.includes('.wai-backups');

    const { json } = await post(
      '/mcp?project=target',
      { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'sdd_host_import_tree', arguments: { archiveBase64: Buffer.from(archive).toString('base64') } },
      }),
    );
    expect(json.result.isError).toBe(true);
    const content = json.result.structuredContent as { code: string; cause: string; leftovers: string[] };
    expect(content.code).toBe('COMMIT_FAILED');
    expect(content.cause.startsWith('injected move failure: .wai-staging-')).toBe(true);
    expect(content.leftovers.length).toBeGreaterThan(0);
    for (const leftover of content.leftovers) {
      expect(path.isAbsolute(leftover)).toBe(false);
      expect(leftover === '.wai-backups' || leftover.startsWith('.wai-backups/'), JSON.stringify(content.leftovers)).toBe(true);
    }
    // Neither the data nor the text names the instance's folder layout.
    const everything = [content.cause, ...content.leftovers, json.result.content[0].text as string].join('\n');
    expect(everything).not.toContain(path.basename(dataDir));
  });

  it('a hosted import answers its success with every path relative to the project root', async () => {
    createPlacedProject(cfg, MASTER, 'target');
    const token = adminToken('target');
    const { archive } = localArchive('Incoming');
    const { json } = await post(
      '/mcp?project=target',
      { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'sdd_host_import_tree', arguments: { archiveBase64: Buffer.from(archive).toString('base64') } },
      }),
    );
    expect(json.result.isError ?? false).toBe(false);
    const text = json.result.content[0].text as string;
    const result = JSON.parse(text) as { destDir: string; backupPath?: string };
    expect(result.destDir).toBe('.');
    if (result.backupPath !== undefined) expect(path.isAbsolute(result.backupPath)).toBe(false);
    expect(text).not.toContain(path.basename(dataDir));
  });

  it('the web import route answers the COMMIT_FAILED JSON body', async () => {
    createPlacedProject(cfg, MASTER, 'target');
    const inst = ensureInstanceIdentity(dataDir);
    const session = createWebSession(dataDir, {
      id: '',
      subject: { userId: inst.superadminUserId, kind: 'human', issuer: 'local' },
      projects: ['*'],
      createdAt: '',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const { archive } = localArchive('Incoming');
    injected.failMove = stagedMoveInto(path.join(dataDir, 'projects', 'target'));

    const { status, json } = await post(
      '/web/projects/tree/import?projectId=target',
      { cookie: `wairon_session=${session.id}`, 'content-type': 'application/zip', 'x-wairon-web': '1' },
      Buffer.from(archive),
    );
    expect(status).toBe(500);
    expect(json).toEqual({ code: 'COMMIT_FAILED', cause: 'injected move failure', leftovers: [] });
  });

  it('the admin import route answers the COMMIT_FAILED JSON body', async () => {
    createPlacedProject(cfg, MASTER, 'target');
    const admin = http.createServer((req, res) => routeAdmin(cfg, req, res));
    await new Promise<void>((resolve) => admin.listen(0, '127.0.0.1', () => resolve()));
    try {
      const { archive } = localArchive('Incoming');
      injected.failMove = stagedMoveInto(path.join(dataDir, 'projects', 'target'));
      const res = await fetch(`http://127.0.0.1:${(admin.address() as AddressInfo).port}/admin/projects/target/tree`, {
        method: 'POST',
        headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' },
        body: JSON.stringify({ archiveBase64: Buffer.from(archive).toString('base64') }),
      });
      expect(res.status).toBe(500);
      expect(JSON.parse(await res.text())).toEqual({ code: 'COMMIT_FAILED', cause: 'injected move failure', leftovers: [] });
    } finally {
      admin.closeAllConnections?.();
      await new Promise<void>((resolve) => admin.close(() => resolve()));
    }
  });

  it('a push rebuilds the CommitFailure, prints its cause and leftovers, and re-raises it', async () => {
    createPlacedProject(cfg, MASTER, 'target');
    const token = adminToken('target');
    localArchive('Pushed');
    injected.failMove = stagedMoveInto(path.join(dataDir, 'projects', 'target'));
    const printed = vi.spyOn(logger, 'error').mockImplementation(() => {});

    const failure = await pushTree({ url, projectId: 'target', token }, {}).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(CommitFailure);
    expect((failure as CommitFailure).cause).toBe('injected move failure');
    expect((failure as CommitFailure).leftovers).toEqual([]);
    expect(printed.mock.calls.flat().join('\n')).toMatch(/injected move failure/);
  });

  it('a pull re-raises the local CommitFailure after printing what it left', async () => {
    createPlacedProject(cfg, MASTER, 'source');
    const token = adminToken('source');
    // Fill the hosted project, then pull it into a fresh local folder whose commit fails.
    localArchive('Source');
    await pushTree({ url, projectId: 'source', token }, {});
    const fresh = mkTmp('wairon-cf-fresh-');
    injected.failMove = stagedMoveInto(fresh);
    const printed = vi.spyOn(logger, 'error').mockImplementation(() => {});

    const failure = await pullTree({ url, projectId: 'source', token }, { destDir: fresh }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(CommitFailure);
    expect(((failure as CommitFailure).cause as Error).message).toBe('injected move failure');
    expect(printed.mock.calls.flat().join('\n')).toMatch(/injected move failure/);
    expect(fs.readdirSync(fresh)).toEqual([]);
  });
});

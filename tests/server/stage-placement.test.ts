import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { seedSubsystem } from './helpers.js';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { startHostServer, type HostServerHandle } from '../../src/server/http.js';
import { createProjectRecord, recordStageFolder, registerMemberRecord, setProjectRecordStatus } from '../../src/server/projects.js';
import * as hostCore from '../../src/server/adapters/core.js';
import { placedStageFolder, runWithProjectRoot, stagesPlaced } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { stageStore } from '../../src/core/stage-store.js';
import * as hostValidator from '../../src/server/adapters/validator.js';
import { StageGate } from '../../src/validator/stages.js';
import type { HostConfig } from '../../src/server/types.js';

// ---------------------------------------------------------------------------
// The hosting server's stage placement (host_server.start step 6, stop step 5;
// project_index.stageFolder): each hosting server adds its placement for the
// process when it starts and removes only its own when it stops, a start that
// fails removes it, the development server places nothing, a root is placed by
// the server whose records hold it, and every plane — the admin plane's lock
// included — reads a staged producer's versions from its record's own folder.
// ---------------------------------------------------------------------------

const MASTER = 'a'.repeat(64);

describe('stage placement over the hosting server lifecycle', () => {
  const bases: string[] = [];
  const handles: HostServerHandle[] = [];
  const savedToken = process.env['WAIRON_ADMIN_TOKEN'];

  const dataDir = (): string => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-stage-placement-'));
    bases.push(base);
    const dir = path.join(base, 'data');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const config = (dir: string, extra: Partial<HostConfig> = {}): HostConfig =>
    ({ host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir: dir, authEnabled: true, ...extra });
  const start = (cfg: HostConfig): HostServerHandle => {
    const handle = startHostServer(cfg);
    handles.push(handle);
    return handle;
  };
  /** Stop a server and wait until both listeners drained, when its placement is removed (gone says so). */
  const stop = async (handle: HostServerHandle, gone: () => boolean): Promise<void> => {
    handles.splice(handles.indexOf(handle), 1);
    handle.close();
    await vi.waitFor(() => expect(gone()).toBe(true));
  };

  beforeEach(() => {
    process.env['WAIRON_ADMIN_TOKEN'] = MASTER;
  });

  afterEach(async () => {
    while (handles.length) handles.pop()!.close();
    await vi.waitFor(() => expect(stagesPlaced()).toBe(false));
    invalidateSpecCache();
    if (savedToken === undefined) delete process.env['WAIRON_ADMIN_TOKEN'];
    else process.env['WAIRON_ADMIN_TOKEN'] = savedToken;
    for (const b of bases.splice(0)) {
      try { fs.rmSync(b, { recursive: true, force: true }); } catch { /* windows */ }
    }
  });

  it('adds the placement at start and removes it once the server stopped', async () => {
    const dir = dataDir();
    const root = createProjectRecord(dir, 'demo').rootPath;
    expect(stagesPlaced()).toBe(false);
    const handle = start(config(dir));
    expect(stagesPlaced()).toBe(true);
    await handle.listening;
    expect(placedStageFolder(root)).toBe(path.resolve(dir, 'stages', 'demo'));
    expect(placedStageFolder(path.join(dir, 'elsewhere'))).toBeNull();
    await stop(handle, () => !stagesPlaced());
    expect(stagesPlaced()).toBe(false);
  });

  it('the development server places nothing', async () => {
    const dir = dataDir();
    const handle = start(config(dir, { devMode: true, authEnabled: false }));
    await handle.listening;
    expect(stagesPlaced()).toBe(false);
  });

  it('a start that fails to listen removes the placement it added', async () => {
    const dir = dataDir();
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    try {
      const busy = (blocker.address() as net.AddressInfo).port;
      const handle = start(config(dir, { port: busy }));
      await expect(handle.listening).rejects.toThrow();
      expect(stagesPlaced()).toBe(false);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('two servers in one process: each root is placed by the server whose records hold it, and a stop removes only its own', async () => {
    const dirA = dataDir();
    const dirB = dataDir();
    const rootA = createProjectRecord(dirA, 'alpha').rootPath;
    const rootB = createProjectRecord(dirB, 'beta').rootPath;
    const a = start(config(dirA));
    const b = start(config(dirB));
    await Promise.all([a.listening, b.listening]);
    expect(placedStageFolder(rootA)).toBe(path.resolve(dirA, 'stages', 'alpha'));
    expect(placedStageFolder(rootB)).toBe(path.resolve(dirB, 'stages', 'beta'));
    // A root neither server's records hold: the stage store refuses rather than read its own .wai/stages/.
    const stranger = path.join(path.dirname(dirA), 'stranger');
    fs.mkdirSync(stranger, { recursive: true });
    expect(() => runWithProjectRoot(stranger, () => stageStore.lastNumber())).toThrow(/no stage folder is placed/);
    await stop(a, () => placedStageFolder(rootA) === null);
    expect(placedStageFolder(rootA)).toBeNull();
    expect(placedStageFolder(rootB)).toBe(path.resolve(dirB, 'stages', 'beta'));
    expect(stagesPlaced()).toBe(true);
  });

  it('places a member record by its derived root, and only an active record', () => {
    const dir = dataDir();
    const root = createProjectRecord(dir, 'demo').rootPath;
    expect(recordStageFolder(dir, root)).toBe(path.join(dir, 'stages', 'demo'));
    expect(recordStageFolder(dir, path.join(root, 'nested'))).toBeNull();
    // A member record's root is derived down its parent chain; its stages are its own record's.
    const member = registerMemberRecord(dir, { id: 'demo-part', rootPath: '', status: 'active', createdAt: '', parentProjectId: 'demo', memberPath: 'parts/inner' });
    expect(recordStageFolder(dir, member.rootPath)).toBe(path.join(dir, 'stages', 'demo-part'));
    // A disabled record places nothing.
    const other = createProjectRecord(dir, 'other').rootPath;
    expect(recordStageFolder(dir, other)).toBe(path.join(dir, 'stages', 'other'));
    setProjectRecordStatus(dir, 'other', 'disabled');
    expect(recordStageFolder(dir, other)).toBeNull();
  });

  it('a start whose admin port is busy closes the data listener too, and removes the placement only then', async () => {
    const dir = dataDir();
    createProjectRecord(dir, 'demo');
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    // A free data port, known up front so it can be probed after the failed start.
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
    const dataPort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    try {
      const busy = (blocker.address() as net.AddressInfo).port;
      const handle = start(config(dir, { port: dataPort, adminPort: busy }));
      await expect(handle.listening).rejects.toThrow();
      expect(stagesPlaced()).toBe(false);
      // Nothing is left serving: the data port the start bound is closed again.
      await expect(fetch(`http://127.0.0.1:${dataPort}/`)).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it('a placed stage store refusal never names the server path of the root', () => {
    const dir = dataDir();
    createProjectRecord(dir, 'demo');
    const a = start(config(dir));
    const stranger = path.join(path.dirname(dir), 'stranger-secret');
    fs.mkdirSync(stranger, { recursive: true });
    try {
      runWithProjectRoot(stranger, () => stageStore.lastNumber());
      expect.unreachable();
    } catch (e) {
      expect(String((e as Error).message)).toMatch(/no stage folder is placed/);
      expect(String((e as Error).message)).not.toContain('stranger-secret');
    }
    handles.splice(handles.indexOf(a), 1);
    a.close();
  });

  it('the admin plane locks under the placement, and a staged path producer is read from its record\'s placed stage folder', async () => {
    const dir = dataDir();
    const demo = createProjectRecord(dir, 'demo').rootPath;
    runWithProjectRoot(demo, () => hostCore.provisionProject('demo'));
    amend(demo, { stages: [{ name: 'dev' }, { name: 'staging' }] });
    const web = createProjectRecord(dir, 'web').rootPath;
    runWithProjectRoot(web, () => hostCore.provisionProject('web'));
    // Designs below the L0, so the locks have something to approve.
    seedSubsystem(demo, 'core');
    seedSubsystem(web, 'site');
    amend(web, { externals: { demo: { source: path.relative(web, demo).split(path.sep).join('/'), stage: 'staging' } } });
    const handle = start(config(dir));
    const { adminPort } = await handle.listening;
    const lock = async (project: string) => fetch(`http://127.0.0.1:${adminPort}/admin/projects/${project}/lock`, {
      method: 'POST', headers: { authorization: `Bearer ${MASTER}`, 'content-type': 'application/json' }, body: '{}',
    });
    // The producer locked on the admin plane (its hosted lock runs under the placement).
    expect((await lock('demo')).status).toBe(200);
    // What the consumer's lock validates with (family validation's producer versions), as any plane binds it: nothing yet.
    const before = runWithProjectRoot(web, () => new StageGate(web).producerVersions(true));
    expect(before.find((v) => v.alias === 'demo')?.number).toBeUndefined();
    // A promotion under the placement writes the record's placed folder, never the producer's tree.
    const promoted = runWithProjectRoot(demo, () => hostValidator.stagePromote({ request: { stage: 'staging', promotedBy: 'robbe' }, dryRun: false, requireHuman: false }));
    expect(promoted.promotion?.wrote, promoted.refusal).toBe(true);
    expect(fs.existsSync(path.join(dir, 'stages', 'demo', 'staging.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(demo, '.wai', 'stages'))).toBe(false);
    // The consumer's binding now reads that version from the producer's placed folder, and the admin plane locks it.
    invalidateSpecCache();
    const after = runWithProjectRoot(web, () => new StageGate(web).producerVersions(true));
    expect(after.find((v) => v.alias === 'demo')).toMatchObject({ stage: 'staging', number: 1 });
    const locked = await lock('web');
    expect(locked.status, await locked.text()).toBe(200);
  }, 120_000);
});

/** Rewrite a provisioned project.yaml with `extra` merged in. */
function amend(root: string, extra: Record<string, unknown>): void {
  const file = path.join(root, '.wai', 'project.yaml');
  const current = yaml.load(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(file, yaml.dump({ ...current, ...extra }, { noRefs: true, lineWidth: 200 }));
  invalidateSpecCache();
}


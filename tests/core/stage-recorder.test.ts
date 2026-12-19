import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';

// The collaborators the recorder only reads (configuration, lock, inputs, tree export) are
// stood in for; the stage store and the files adapter are real, over a temporary directory.
const fixture = vi.hoisted(() => ({
  ladder: ['dev', 'staging', 'prod'],
  part: false,
  id: 'shop' as string | undefined,
  lock: { stateId: { algorithm: 'sha256+design+policy', digest: 'aaa' } } as { stateId: { algorithm: string; digest: string } } | null,
}));

vi.mock('../../src/config/project-config.js', () => ({
  projectConfigRepository: { load: () => ({ name: 'Shop', id: fixture.id, partOf: fixture.part ? {} : undefined }) },
}));
vi.mock('../../src/models/project.js', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  stageLadder: () => fixture.ladder.map((name) => ({ name })),
  stageBelow: (_c: unknown, stage: string) => {
    const i = fixture.ladder.indexOf(stage);
    return i > 0 ? { name: fixture.ladder[i - 1] } : undefined;
  },
}));
vi.mock('../../src/core/lockfile.js', () => ({
  readLockRecord: () => fixture.lock,
  releaseKey: (lock: { stateId: { algorithm: string; digest: string } }) => ({ stateId: `${lock.stateId.algorithm}:${lock.stateId.digest}`, inputs: 'inp' }),
}));
vi.mock('../../src/core/externals.js', () => ({ externalsRepository: { readLock: () => null } }));
vi.mock('../../src/core/tree-transfer-orchestrator.js', () => ({
  exportSpecTree: () => ({ archive: new Uint8Array([7, 7, 7]) }),
}));

import { stageRecorder } from '../../src/core/stage-recorder.js';
import { stageStore } from '../../src/core/stage-store.js';
import { heldBefore } from '../../src/models/stages.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-stage-recorder-'));
  fs.mkdirSync(path.join(root, '.wai'), { recursive: true });
  setProjectRoot(root);
  fixture.part = false;
  fixture.id = 'shop';
  fixture.lock = { stateId: { algorithm: 'sha256+design+policy', digest: 'aaa' } };
});
afterEach(() => {
  setProjectRoot(null);
  fs.rmSync(root, { recursive: true, force: true });
});

const surface = (projectId = 'shop') =>
  ({ projectName: 'Shop', projectId, origin: 'generated', generatedAt: '2026-12-18T10:00:00.000Z', interfaces: [], types: [] }) as never;
const request = (stage: string, extra: Record<string, unknown> = {}) => ({ stage, promotedBy: 'robbe', surface: surface(), ...extra });

function releaseToStaging(digest = 'aaa'): number {
  fixture.lock = { stateId: { algorithm: 'sha256+design+policy', digest } };
  return stageRecorder.promote(request('staging'), false).version!.number;
}

describe('stage recorder', () => {
  it('promotes dev as version 1, then moves it up unchanged', () => {
    const first = stageRecorder.promote(request('staging'), false);
    expect(first.wrote).toBe(true);
    expect(first.version!.number).toBe(1);
    expect(first.version!.from).toBe('dev');
    expect(Array.from(stageStore.archive('staging', 1)!)).toEqual([7, 7, 7]);
    const up = stageRecorder.promote({ stage: 'prod', promotedBy: 'robbe', reason: 'urgent' }, false);
    expect(up.version!.number).toBe(1);
    expect(up.version!.from).toBe('staging');
    expect(up.version!.overrideReason).toBe('urgent');
    expect(up.version!.surfaceDigest).toBe(first.version!.surfaceDigest);
    expect(stageRecorder.holding('prod')!.holds.number).toBe(1);
  });

  it('says nothing to do when the stage already holds the key', () => {
    releaseToStaging();
    const again = stageRecorder.promote(request('staging'), false);
    expect(again.wrote).toBe(false);
    expect(again.version!.number).toBe(1);
    expect(stageRecorder.versions('staging')).toHaveLength(1);
  });

  it('answers a dry run and writes nothing', () => {
    const dry = stageRecorder.promote(request('staging'), true);
    expect(dry).toMatchObject({ wrote: false, version: { number: 1 } });
    expect(stageRecorder.holding('staging')).toBeNull();
    expect(stageStore.lastNumber()).toBe(0);
  });

  it('numbers versions per project and keeps what a stage held before', () => {
    releaseToStaging('a1');
    const second = stageRecorder.promote({ ...request('staging'), }, false);
    expect(second.wrote).toBe(false);
    fixture.lock = { stateId: { algorithm: 'sha256+design+policy', digest: 'b2' } };
    const next = stageRecorder.promote(request('staging'), false);
    expect(next.version!.number).toBe(2);
    expect(next.replaces).toBe(1);
    expect(heldBefore(stageRecorder.holding('staging')!)).toEqual([1]);
    expect(stageRecorder.holding('staging')!.entries.map((e) => [e.kind, e.number])).toEqual([['promoted', 1], ['promoted', 2]]);
  });

  it('reverts to a version held before, keeping its record', () => {
    releaseToStaging('a1');
    releaseToStaging('b2');
    const back = stageRecorder.promote({ stage: 'staging', version: 1, promotedBy: 'robbe' }, false);
    expect(back).toMatchObject({ wrote: true, replaces: 2 });
    const record = stageRecorder.holding('staging')!;
    expect(record.holds.number).toBe(1);
    expect(heldBefore(record)).toEqual([2]);
    // Every promotion and revert is one entry, appended, never rewritten.
    expect(record.entries.map((e) => [e.kind, e.number, e.by])).toEqual([['promoted', 1, 'robbe'], ['promoted', 2, 'robbe'], ['reverted', 1, 'robbe']]);
    expect(stageRecorder.versions('staging').map((v) => v.number)).toEqual([1, 2]);
  });

  it('appends one entry per promotion with when, who, the agent and the override reason; a dry run appends none', () => {
    const before = Date.now();
    stageRecorder.promote(request('staging', { via: 'claude', reason: 'storefront moves next sprint', promotedBy: 'ci-bot' }), false);
    stageRecorder.promote({ stage: 'prod', promotedBy: 'robbe' }, true);
    const [entry, ...rest] = stageRecorder.holding('staging')!.entries;
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ kind: 'promoted', number: 1, by: 'ci-bot', via: 'claude', overrideReason: 'storefront moves next sprint' });
    expect(Date.parse(entry.at)).toBeGreaterThanOrEqual(before - 1000);
    expect(stageRecorder.holding('prod')).toBeNull();
  });

  it('puts back only a number its entries list before the one held now', () => {
    releaseToStaging('a1');
    // The version held now is no revert target, nor is a number never held.
    expect(stageRecorder.promote({ stage: 'staging', version: 1, promotedBy: 'x' }, false).refusal).toMatch(/never held version 1[\s\S]*held none/);
    releaseToStaging('b2');
    releaseToStaging('a1');
    // A key held before is a new version: 1, 2, 3 were held; 1 and 2 may be put back.
    expect(heldBefore(stageRecorder.holding('staging')!)).toEqual([1, 2]);
  });

  it('refuses, naming the fix', () => {
    fixture.lock = null;
    expect(stageRecorder.promote(request('staging'), false).refusal).toMatch(/wairon lock/);
    fixture.lock = { stateId: { algorithm: 'a', digest: 'b' } };
    expect(stageRecorder.promote({ stage: 'staging', promotedBy: 'x' }, false).refusal).toMatch(/surface snapshot/);
    expect(stageRecorder.promote(request('dev'), false).refusal).toMatch(/dev is where specs are locked/);
    expect(stageRecorder.promote(request('qa'), false).refusal).toMatch(/dev, staging, prod/);
    expect(stageRecorder.promote({ stage: 'prod', promotedBy: 'x' }, false).refusal).toMatch(/staging.*holds no version/);
    expect(stageRecorder.promote({ stage: 'staging', version: 5, promotedBy: 'x' }, false).refusal).toMatch(/never held version 5/);
    fixture.part = true;
    expect(stageRecorder.promote(request('staging'), false).refusal).toMatch(/part/);
  });

  it('prunes versions a stage does not hold now, and refuses the held one', () => {
    releaseToStaging('a1');
    releaseToStaging('b2');
    expect(() => stageRecorder.prune('staging', [2])).toThrow(/held by stage staging/);
    expect(stageRecorder.prune('staging', [1, 9])).toEqual([1]);
    expect(stageRecorder.versions('staging').map((v) => v.number)).toEqual([2]);
    expect(() => stageRecorder.promote({ stage: 'staging', version: 1, promotedBy: 'x' }, false)).not.toThrow();
  });

  it('exports a version and imports it back after a prune', () => {
    releaseToStaging('a1');
    releaseToStaging('b2');
    const file = path.join(root, 'v1.yaml');
    const bundle = stageRecorder.exportVersion('staging', 1, file);
    expect(Array.from(bundle.archive)).toEqual([7, 7, 7]);
    stageRecorder.prune('staging', [1]);
    expect(stageRecorder.importVersion(file).number).toBe(1);
    expect(Array.from(stageStore.archive('staging', 1)!)).toEqual([7, 7, 7]);
    expect(stageRecorder.importVersion(file).number).toBe(1); // already present
    expect(stageRecorder.promote({ stage: 'staging', version: 1, promotedBy: 'x' }, false).wrote).toBe(true);
    expect(() => stageRecorder.exportVersion('staging', 9, file)).toThrow(/no version 9/);
  });

  it('refuses an import of another project, another design under a number, or a non-bundle', () => {
    releaseToStaging('a1');
    const file = path.join(root, 'v1.yaml');
    stageRecorder.exportVersion('staging', 1, file);
    fixture.id = 'other';
    expect(() => stageRecorder.importVersion(file)).toThrow(/"shop".*"other"/);
    fixture.id = 'shop';
    const text = fs.readFileSync(file, 'utf8').replace('stateId: ', 'stateId: x');
    const forged = path.join(root, 'forged.yaml');
    fs.writeFileSync(forged, text);
    expect(() => stageRecorder.importVersion(forged)).toThrow(/names one design/);
    const junk = path.join(root, 'junk.yaml');
    fs.writeFileSync(junk, 'hello: world\n');
    expect(() => stageRecorder.importVersion(junk)).toThrow(/not a stage version bundle/);
  });
});

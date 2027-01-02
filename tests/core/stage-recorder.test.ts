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
import { heldBefore, StageVersionSchema, StageVersionBundleFileSchema } from '../../src/models/stages.js';
import { createHash } from 'crypto';
import { parseYaml, serializeYaml } from '../../src/utils/yaml.js';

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
    // A folder copy whose key was swapped after the release: the bundle is the released one,
    // but the folder holds another design under its number.
    const copy = stageStore.versions('staging')[0];
    stageStore.writeVersion({ ...copy, key: { stateId: 'swapped', inputs: 'inp' } }, new Uint8Array([7, 7, 7]));
    expect(() => stageRecorder.importVersion(file)).toThrow(/names one design/);
    const junk = path.join(root, 'junk.yaml');
    fs.writeFileSync(junk, 'hello: world\n');
    expect(() => stageRecorder.importVersion(junk)).toThrow(new RegExp(`${junk.replace(/\\/g, '\\\\')} is not a stage version bundle`));
    expect(() => stageRecorder.unpackVersion(new Uint8Array(Buffer.from('hello: world\n')))).toThrow(/bytes are not a stage version bundle/);
  });
});

// The record digest as StageEntry.recordDigest defines it, computed independently of the recorder.
function recordDigest(version: unknown): string {
  const parsed = JSON.parse(JSON.stringify(StageVersionSchema.parse(version)));
  return createHash('sha256').update(JSON.stringify(sortedKeys(parsed))).digest('hex');
}
function sortedKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortedKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortedKeys((v as Record<string, unknown>)[k])]));
  return v;
}
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const withMethod = () =>
  ({
    projectName: 'Shop',
    projectId: 'shop',
    origin: 'generated',
    generatedAt: '2026-12-18T10:00:00.000Z',
    interfaces: [{ id: 'orders', name: 'orders', component: 'orders_portal', methods: [{ name: 'list', description: 'List orders', signature: 'list(): string', returns: 'string', effect: 'read' }] }],
    types: [],
  }) as never;

describe('stage recorder: the released-history proof', () => {
  const bytesOf = (text: string) => new Uint8Array(Buffer.from(text, 'utf8'));
  const textOf = (bytes: Uint8Array) => Buffer.from(bytes).toString('utf8');

  function released(): string {
    fixture.lock = { stateId: { algorithm: 'sha256+design+policy', digest: 'a1' } };
    stageRecorder.promote({ stage: 'staging', promotedBy: 'robbe', surface: withMethod() }, false);
    return textOf(stageRecorder.packVersion('staging', 1));
  }

  it('records key, archive digest and record digest, and round-trips promote → export → prune → import → revert', () => {
    released();
    const entry = stageRecorder.holding('staging')!.entries[0];
    const copy = stageStore.versions('staging')[0];
    // Written at promote over the folder's copy.
    expect(entry.key).toEqual(copy.key);
    expect(entry.archiveDigest).toBe(sha(new Uint8Array([7, 7, 7])));
    expect(entry.recordDigest).toBe(recordDigest(copy));
    const file = path.join(root, 'v1.yaml');
    stageRecorder.exportVersion('staging', 1, file);
    fixture.lock = { stateId: { algorithm: 'sha256+design+policy', digest: 'b2' } };
    stageRecorder.promote({ stage: 'staging', promotedBy: 'robbe', surface: withMethod() }, false);
    stageRecorder.prune('staging', [1]);
    // Computed at import: the bundle's record digests to what promote wrote.
    const bundled = StageVersionBundleFileSchema.parse(parseYaml(fs.readFileSync(file, 'utf8'), file));
    expect(recordDigest(bundled.version)).toBe(entry.recordDigest);
    expect(stageRecorder.importVersion(file).number).toBe(1);
    // Computed at revert: the folder's copy read back digests the same.
    expect(recordDigest(stageStore.versions('staging').find((v) => v.number === 1))).toBe(entry.recordDigest);
    const back = stageRecorder.promote({ stage: 'staging', version: 1, promotedBy: 'robbe' }, false);
    expect(back.wrote).toBe(true);
    const last = stageRecorder.holding('staging')!.entries.at(-1)!;
    expect(last).toMatchObject({ kind: 'reverted', number: 1, recordDigest: entry.recordDigest, archiveDigest: entry.archiveDigest });
  });

  it('digests a createdAt/updatedAt-named key inside the record (a verbSecurity verb of that name is refused when edited)', () => {
    fixture.lock = { stateId: { algorithm: 'sha256+design+policy', digest: 'a1' } };
    const snap = JSON.parse(JSON.stringify(withMethod()));
    snap.interfaces[0].verbSecurity = { updatedAt: [] };
    stageRecorder.promote({ stage: 'staging', promotedBy: 'robbe', surface: snap }, false);
    const text = textOf(stageRecorder.packVersion('staging', 1));
    expect(text).toContain('updatedAt: []');
    expect(() => stageRecorder.unpackVersion(bytesOf(text.replace('updatedAt: []', 'updatedBy: []')))).toThrow(/not a version this stage released/);
    expect(stageRecorder.unpackVersion(bytesOf(text)).number).toBe(1);
  });

  it('digests the target folder archive when it already holds the promoted number', () => {
    released();
    stageRecorder.promote({ stage: 'prod', promotedBy: 'robbe' }, false);
    fixture.lock = { stateId: { algorithm: 'sha256+design+policy', digest: 'b2' } };
    stageRecorder.promote({ stage: 'staging', promotedBy: 'robbe', surface: withMethod() }, false);
    stageRecorder.promote({ stage: 'prod', promotedBy: 'robbe' }, false);
    stageRecorder.promote({ stage: 'staging', version: 1, promotedBy: 'robbe' }, false);
    // Prod's folder copy of 1 differs from staging's archive.
    fs.writeFileSync(path.join(root, '.wai', 'stages', 'prod', '1.waitree'), new Uint8Array([1, 2]));
    const moved = stageRecorder.promote({ stage: 'prod', promotedBy: 'robbe' }, false);
    expect(moved).toMatchObject({ wrote: true, version: { number: 1 } });
    const last = stageRecorder.holding('prod')!.entries.at(-1)!;
    expect(last.archiveDigest).toBe(sha(new Uint8Array([1, 2])));
  });

  it('a version moved up carries its own record digest per stage', () => {
    released();
    stageRecorder.promote({ stage: 'prod', promotedBy: 'robbe' }, false);
    const prodEntry = stageRecorder.holding('prod')!.entries[0];
    expect(prodEntry.recordDigest).toBe(recordDigest(stageStore.versions('prod')[0]));
    // A staging bundle is no proof for prod: the record names its stage, and prod's copy differs.
    expect(prodEntry.recordDigest).not.toBe(stageRecorder.holding('staging')!.entries[0].recordDigest);
  });

  it('refuses a forged archive, an edited record or surface field, a borrowed key and an unknown number', () => {
    const text = released();
    fixture.lock = { stateId: { algorithm: 'sha256+design+policy', digest: 'b2' } };
    stageRecorder.promote({ stage: 'staging', promotedBy: 'robbe', surface: withMethod() }, false);
    const keyOf2 = stageStore.versions('staging').find((v) => v.number === 2)!.key;
    stageRecorder.prune('staging', [1]);
    const refused = /not a version this stage released/;
    // Forged archive.
    const archiveLine = /archive: (\S+)/.exec(text)![1];
    expect(() => stageRecorder.unpackVersion(bytesOf(text.replace(`archive: ${archiveLine}`, `archive: ${Buffer.from([7, 7, 8]).toString('base64')}`)))).toThrow(refused);
    // An edited method effect in the surface snapshot.
    expect(text).toContain('effect: read');
    expect(() => stageRecorder.unpackVersion(bytesOf(text.replace('effect: read', 'effect: write')))).toThrow(refused);
    // An edited stamp.
    expect(() => stageRecorder.unpackVersion(bytesOf(text.replace('promotedBy: robbe', 'promotedBy: mallory')))).toThrow(refused);
    // A borrowed key: version 2's key on version 1's record.
    expect(() => stageRecorder.unpackVersion(bytesOf(text.replace(/stateId: \S+/, `stateId: ${keyOf2.stateId}`)))).toThrow(refused);
    // A number the stage never held.
    expect(() => stageRecorder.unpackVersion(bytesOf(text.replace('number: 1', 'number: 9')))).toThrow(refused);
    // Nothing was written by any refusal.
    expect(stageRecorder.versions('staging').map((v) => v.number)).toEqual([2]);
    // The released bytes themselves go back.
    expect(stageRecorder.unpackVersion(bytesOf(text)).number).toBe(1);
  });

  it('refuses a version into a stage whose history never released it, and another project\'s', () => {
    const text = released();
    expect(() => stageRecorder.unpackVersion(bytesOf(text.replace('stage: staging', 'stage: prod')))).toThrow(/not a version this stage released/);
    fixture.id = 'other';
    expect(() => stageRecorder.unpackVersion(bytesOf(text))).toThrow(/"shop".*"other"/);
  });

  it('refuses a revert to a folder copy that is not the version the history recorded', () => {
    released();
    fixture.lock = { stateId: { algorithm: 'sha256+design+policy', digest: 'b2' } };
    stageRecorder.promote({ stage: 'staging', promotedBy: 'robbe', surface: withMethod() }, false);
    const folderFile = path.join(root, '.wai', 'stages', 'staging', '1.yaml');
    const original = fs.readFileSync(folderFile, 'utf8');
    fs.writeFileSync(folderFile, original.replace('effect: read', 'effect: write'));
    expect(stageRecorder.promote({ stage: 'staging', version: 1, promotedBy: 'x' }, false).refusal).toMatch(/not the version its history recorded/);
    fs.writeFileSync(folderFile, original);
    fs.writeFileSync(path.join(root, '.wai', 'stages', 'staging', '1.waitree'), new Uint8Array([1]));
    expect(stageRecorder.promote({ stage: 'staging', version: 1, promotedBy: 'x' }, false).refusal).toMatch(/not the version its history recorded/);
    expect(stageRecorder.holding('staging')!.holds.number).toBe(2);
  });

  it('digests the record as StageVersionSchema parses it: key order and unknown keys do not move it', () => {
    const text = released();
    stageRecorder.prune('staging', []);
    const parsed = parseYaml(text, 'b') as { version: Record<string, unknown>; archive: string };
    const reordered = { archive: parsed.archive, version: { extra: 1, ...Object.fromEntries(Object.entries(parsed.version).reverse()) } };
    expect(stageRecorder.unpackVersion(bytesOf(serializeYaml(reordered))).number).toBe(1);
  });

  it('a stage record written without key and digests (a prerelease build) does not parse', () => {
    released();
    const recordFile = path.join(root, '.wai', 'stages', 'staging.yaml');
    const raw = parseYaml(fs.readFileSync(recordFile, 'utf8'), recordFile) as { entries: Record<string, unknown>[] };
    for (const e of raw.entries) {
      delete e.key;
      delete e.archiveDigest;
      delete e.recordDigest;
    }
    fs.writeFileSync(recordFile, serializeYaml(raw));
    expect(() => stageRecorder.holding('staging')).toThrow(/staging\.yaml is not a valid stage file/);
  });
});

describe('stage recorder restore and held (families for stages)', () => {
  it('restore writes the previous record back whole, its history as it was', () => {
    releaseToStaging('aaa');
    const before = stageRecorder.holding('staging')!;
    releaseToStaging('bbb');
    expect(stageRecorder.holding('staging')!.entries).toHaveLength(2);
    stageRecorder.restore('staging', before);
    expect(stageRecorder.holding('staging')).toEqual(before);
    // The version the undone promotion wrote stays in the folder, held by no stage.
    expect(stageRecorder.versions('staging').map((v) => v.number)).toEqual([1, 2]);
  });

  it('restore with no previous record removes the record, so the stage holds nothing again', () => {
    releaseToStaging('aaa');
    stageRecorder.restore('staging', null);
    expect(stageRecorder.holding('staging')).toBeNull();
    expect(stageRecorder.versions('staging').map((v) => v.number)).toEqual([1]);
  });

  it('held lists the stages above dev holding a version, in ladder order', () => {
    expect(stageRecorder.held()).toEqual([]);
    releaseToStaging('aaa');
    expect(stageRecorder.held()).toEqual(['staging']);
    stageRecorder.promote({ stage: 'prod', promotedBy: 'robbe' }, false);
    expect(stageRecorder.held()).toEqual(['staging', 'prod']);
  });

  it('held is empty for a part, and for a ladder with no stage above dev; a stage the ladder no longer names is not listed', () => {
    releaseToStaging('aaa');
    fixture.part = true;
    expect(stageRecorder.held()).toEqual([]);
    fixture.part = false;
    const ladder = fixture.ladder;
    try {
      fixture.ladder = ['dev'];
      expect(stageRecorder.held()).toEqual([]);
      fixture.ladder = ['dev', 'prod'];
      expect(stageRecorder.held()).toEqual([]);
    } finally {
      fixture.ladder = ladder;
    }
  });
});

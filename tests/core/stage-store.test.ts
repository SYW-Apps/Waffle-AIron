import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { addStagePlacement, removeStagePlacement, runWithProjectBinding, runWithProjectRoot, setProjectRoot, stagesPlaced, type StagePlacement } from '../../src/utils/fs.js';
import { stageStore } from '../../src/core/stage-store.js';
import { releaseKeyId, type StageVersion, type StageRecord } from '../../src/models/stages.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-stage-store-'));
  fs.mkdirSync(path.join(root, '.wai'), { recursive: true });
  setProjectRoot(root);
});
afterEach(() => {
  setProjectRoot(null);
  fs.rmSync(root, { recursive: true, force: true });
});

function version(stage: string, number: number, extra: Partial<StageVersion> = {}): StageVersion {
  return {
    number,
    stage,
    key: { stateId: `sha256+design+policy:${number}`, inputs: 'abc' },
    from: 'dev',
    promotedAt: '2026-12-18T10:00:00.000Z',
    promotedBy: 'robbe',
    surface: { projectName: 'shop', origin: 'generated', generatedAt: '2026-12-18T10:00:00.000Z', interfaces: [], types: [] },
    surfaceDigest: 'sha256:x',
    ...extra,
  };
}

describe('stage store', () => {
  it('has no record and no versions before anything is written', () => {
    expect(stageStore.record('staging')).toBeNull();
    expect(stageStore.versions('staging')).toEqual([]);
    expect(stageStore.archive('staging', 1)).toBeNull();
    expect(stageStore.lastNumber()).toBe(0);
  });

  it('writes a version archive-first and reads it back, numbers ascending', () => {
    stageStore.writeVersion(version('staging', 10), new Uint8Array([1, 2, 3]));
    stageStore.writeVersion(version('staging', 2, { via: 'agent' }), new Uint8Array([9]));
    expect(stageStore.versions('staging').map((v) => v.number)).toEqual([2, 10]);
    expect(stageStore.versions('staging')[0]!.via).toBe('agent');
    expect(Array.from(stageStore.archive('staging', 10)!)).toEqual([1, 2, 3]);
    expect(fs.readdirSync(path.join(root, '.wai', 'stages', 'staging')).some((n) => n.endsWith('.tmp'))).toBe(false);
  });

  it('keeps the highest number ever given, also after a prune', () => {
    stageStore.writeVersion(version('staging', 3), new Uint8Array([1]));
    stageStore.writeVersion(version('staging', 1), new Uint8Array([1]));
    expect(stageStore.lastNumber()).toBe(3);
    stageStore.removeVersion('staging', 3);
    expect(stageStore.versions('staging').map((v) => v.number)).toEqual([1]);
    expect(stageStore.archive('staging', 3)).toBeNull();
    expect(stageStore.lastNumber()).toBe(3);
    stageStore.removeVersion('staging', 3); // already gone: no failure
  });

  it('falls back to the folders when numbers.yaml is absent', () => {
    stageStore.writeVersion(version('prod', 7), new Uint8Array([1]));
    fs.rmSync(path.join(root, '.wai', 'stages', 'numbers.yaml'));
    expect(stageStore.lastNumber()).toBe(7);
  });

  it('writes and replaces a stage record', () => {
    const holds = version('staging', 2);
    const record: StageRecord = { stage: 'staging', holds, entries: [{ kind: 'promoted', number: 1, at: '2026-12-18T10:00:00.000Z', by: 'robbe', key: { stateId: 's', inputs: 'i' }, archiveDigest: 'a', recordDigest: 'r' }, { kind: 'promoted', number: 2, at: '2026-12-18T10:00:00.000Z', by: 'robbe', key: { stateId: 's', inputs: 'i' }, archiveDigest: 'a', recordDigest: 'r' }] };
    stageStore.writeRecord(record);
    expect(stageStore.record('staging')).toEqual(record);
    stageStore.writeRecord({ stage: 'staging', holds: version('staging', 3), entries: [...record.entries, { kind: 'reverted', number: 3, at: '2026-12-19T10:00:00.000Z', by: 'ci', via: 'claude', overrideReason: 'known', key: { stateId: 's', inputs: 'i' }, archiveDigest: 'a', recordDigest: 'r' }] });
    expect(stageStore.record('staging')!.entries.map((e) => e.kind)).toEqual(['promoted', 'promoted', 'reverted']);
  });

  it('fails closed on a record or version that does not parse, naming the file', () => {
    fs.mkdirSync(path.join(root, '.wai', 'stages', 'staging'), { recursive: true });
    fs.writeFileSync(path.join(root, '.wai', 'stages', 'staging.yaml'), 'holds: nope\n');
    expect(() => stageStore.record('staging')).toThrow(/staging\.yaml/);
    fs.writeFileSync(path.join(root, '.wai', 'stages', 'staging', '4.yaml'), 'number: [');
    expect(() => stageStore.versions('staging')).toThrow(/4\.yaml/);
  });

  it('refuses a stage name that is not a plain name', () => {
    expect(() => stageStore.record('../x')).toThrow(/stage name/);
    expect(() => stageStore.versions('numbers')).toThrow(/stage name/);
  });

  it('computes a stable release key id', () => {
    const a = releaseKeyId({ stateId: 's', inputs: 'i' });
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(releaseKeyId({ inputs: 'i', stateId: 's' })).toBe(a);
    expect(releaseKeyId({ stateId: 's', inputs: 'i', members: { m: 'x' } })).not.toBe(a);
  });
});

describe('stage store: a hosting server\'s stage placement places the folder', () => {
  const reach = (extra: Record<string, unknown> = {}) => ({ topRoot: root, parentReach: true, ...extra });
  const placements: StagePlacement[] = [];
  const place = (p: StagePlacement): StagePlacement => {
    placements.push(addStagePlacement(p));
    return p;
  };
  const same = (a: string, b: string): boolean => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  afterEach(() => {
    for (const p of placements.splice(0)) removeStagePlacement(p);
  });

  it('reads and writes the folder the placement answers for the bound root, never <root>/.wai/stages/', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-stage-folder-'));
    try {
      place((r) => (same(r, root) ? folder : null));
      expect(stagesPlaced()).toBe(true);
      runWithProjectBinding(root, reach(), () => {
        stageStore.writeVersion(version('prod', 1), new Uint8Array([1]));
        expect(stageStore.versions('prod').map((v) => v.number)).toEqual([1]);
      });
      expect(fs.existsSync(path.join(folder, 'prod', '1.yaml'))).toBe(true);
      expect(fs.existsSync(path.join(root, '.wai', 'stages'))).toBe(false);
      // Every binding carries the placement: a plain rebinding, and no binding at all past the root override.
      expect(runWithProjectRoot(root, () => stageStore.lastNumber())).toBe(1);
      expect(stageStore.versions('prod').length).toBe(1);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('refuses a root no placement answers, and places each root by its own answer', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-stage-folder-'));
    const otherFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-stage-folder-'));
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-stage-other-'));
    const stranger = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-stage-stranger-'));
    try {
      // Two servers' placements in one process: each root by the one whose records hold it.
      place((r) => (same(r, root) ? folder : null));
      place((r) => (same(r, other) ? otherFolder : null));
      runWithProjectBinding(root, reach(), () => {
        stageStore.writeVersion(version('prod', 1), new Uint8Array([1]));
        // A root bound under another is placed by its own answer, never the outer one.
        runWithProjectRoot(other, () => stageStore.writeVersion(version('prod', 7), new Uint8Array([7])));
        expect(() => runWithProjectRoot(stranger, () => stageStore.lastNumber())).toThrow(/no stage folder is placed[\s\S]*never <root>\/\.wai\/stages\//);
      });
      expect(fs.existsSync(path.join(folder, 'prod', '1.yaml'))).toBe(true);
      expect(fs.existsSync(path.join(otherFolder, 'prod', '7.yaml'))).toBe(true);
      expect(fs.existsSync(path.join(root, '.wai', 'stages'))).toBe(false);
      expect(fs.existsSync(path.join(stranger, '.wai', 'stages'))).toBe(false);
    } finally {
      for (const d of [folder, otherFolder, other, stranger]) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('falls back to <root>/.wai/stages/ with no placement (locally, and on the local development server)', () => {
    expect(stagesPlaced()).toBe(false);
    runWithProjectBinding(root, reach({ hostedLookup: () => null }), () => {
      stageStore.writeVersion(version('prod', 2), new Uint8Array([2]));
    });
    expect(fs.existsSync(path.join(root, '.wai', 'stages', 'prod', '2.yaml'))).toBe(true);
  });

  it('removes only the placement it is handed', () => {
    const a = place(() => null);
    const b = place(() => null);
    removeStagePlacement(a);
    expect(stagesPlaced()).toBe(true);
    removeStagePlacement(b);
    expect(stagesPlaced()).toBe(false);
  });
});

describe('stage store removeRecord (a failed family promotion\'s undo)', () => {
  it('removes the stage record and keeps the versions in its folder; a record already gone is no failure', () => {
    const v = version('staging', 1);
    stageStore.writeVersion(v, new Uint8Array([1, 2, 3]));
    const record: StageRecord = {
      stage: 'staging', holds: v,
      entries: [{ kind: 'promoted', number: 1, at: v.promotedAt, by: 'robbe', key: v.key, archiveDigest: 'a', recordDigest: 'r' }],
    };
    stageStore.writeRecord(record);
    expect(stageStore.record('staging')).not.toBeNull();
    stageStore.removeRecord('staging');
    expect(stageStore.record('staging')).toBeNull();
    expect(stageStore.versions('staging').map((x) => x.number)).toEqual([1]);
    expect(Array.from(stageStore.archive('staging', 1)!)).toEqual([1, 2, 3]);
    expect(() => stageStore.removeRecord('staging')).not.toThrow();
  });
});

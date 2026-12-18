import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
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
    const record: StageRecord = { stage: 'staging', holds, held: [1] };
    stageStore.writeRecord(record);
    expect(stageStore.record('staging')).toEqual(record);
    stageStore.writeRecord({ stage: 'staging', holds: version('staging', 3), held: [1, 2] });
    expect(stageStore.record('staging')!.held).toEqual([1, 2]);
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

/**
 * inputs_portal and input_recorder — sdd_core's published face for the
 * project's inputs. Driven against the REAL data facades (the externals and
 * surface repositories) at a temporary bound root: every write goes through
 * the recorder and reads back through the portal.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getProjectRoot, setProjectRoot } from '../../src/utils/fs.js';
import * as portal from '../../src/core/inputs-portal.js';
import * as recorder from '../../src/core/input-recorder.js';
import { SurfaceSnapshotSchema, type InputsLock, type ParentExcerpt, type SurfaceSnapshot } from '../../src/models/specs.js';
import type { ReferenceSources } from '../../src/models/references.js';

function snapshot(projectName: string): SurfaceSnapshot {
  return SurfaceSnapshotSchema.parse({
    projectName, projectId: `${projectName}-id`, origin: 'generated', generatedAt: '2026-01-01',
    interfaces: [{ id: 'billing', name: 'billing', component: 'billing', methods: [{ name: 'charge', description: 'c', signature: 'charge(): void', returns: 'void' }] }],
    exportedTypes: [], types: [],
  });
}

const lock: InputsLock = {
  externals: { pay: { project: 'pay-id', snapshot: '.wai/externals/pay.yaml', digest: 'sha256:1', used: {} } },
  packs: {},
};

let root = '';
let previous = '';

beforeEach(() => {
  previous = getProjectRoot();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-inputs-'));
  fs.mkdirSync(path.join(root, '.wai'), { recursive: true });
  setProjectRoot(root);
});

afterEach(() => {
  setProjectRoot(previous);
  fs.rmSync(root, { recursive: true, force: true });
});

describe('inputs_portal: the inputs lock and pins, written through input_recorder', () => {
  it('a lock saved reads back; none written reads null', () => {
    expect(portal.readLock()).toBeNull();
    portal.saveLock(lock);
    expect(portal.readLock()?.externals.pay?.project).toBe('pay-id');
  });

  it('a pin saved reads back, removed once', () => {
    expect(portal.readPin('pay')).toBeNull();
    portal.savePin('pay', snapshot('pay'));
    expect(portal.readPin('pay')?.projectName).toBe('pay');
    expect(portal.removePin('pay')).toBe(true);
    expect(portal.removePin('pay')).toBe(false);
    expect(portal.readPin('pay')).toBeNull();
  });

  it('a part\'s parent excerpt saved reads back by the parent id', () => {
    const excerpt = { project: 'parent-id', digest: 'sha256:2', specs: [], packs: [], rules: {} } as unknown as ParentExcerpt;
    expect(portal.readExcerpt('parent-id')).toBeNull();
    portal.saveExcerpt(excerpt);
    expect(portal.readExcerpt('parent-id')?.project).toBe('parent-id');
  });

  it('a foreign surface saved is read, listed and removed', () => {
    const file = portal.saveForeignSurface(snapshot('geo'));
    expect(typeof file).toBe('string');
    expect(portal.readForeignSurface('geo')?.projectName).toBe('geo');
    expect(portal.listForeignSurfaces().map((s) => s.projectName)).toEqual(['geo']);
    expect(portal.removeForeignSurface('geo')).toBe(true);
    expect(portal.listForeignSurfaces()).toEqual([]);
  });

  it('the recorder writes to the same files the portal reads', () => {
    recorder.saveLock(lock);
    recorder.savePin('pay', snapshot('pay'));
    expect(portal.readPin('pay')?.projectName).toBe('pay');
    expect(recorder.removePin('pay')).toBe(true);
    recorder.saveForeignSurface(snapshot('geo'));
    expect(recorder.removeForeignSurface('geo')).toBe(true);
  });
});

describe('inputs_portal.resolveWith', () => {
  it('the pure resolver over sources handed in, reading nothing', () => {
    const sources: ReferenceSources = {
      ownId: 'shop', ownTable: { owner: 'shop', level: 'project', entries: [], problems: [] },
      aliases: [], foreign: [snapshot('geo')], complete: true,
    };
    expect(portal.resolveWith('geo::billing', sources)).toMatchObject({ binding: 'exported', source: 'foreign', alias: 'geo' });
    expect(portal.resolveWith('nobody::billing', { ...sources, foreign: [] })).toMatchObject({ binding: 'unresolved' });
  });
});

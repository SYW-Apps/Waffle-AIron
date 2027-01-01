import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import {
  saveSystemSpec, saveSpec, saveComponentSpec, updateSpec, loadSystemSpec, loadComponentSpec, invalidateSpecCache,
} from '../../src/core/specs.js';
import type { ComponentSpec, SubsystemSpec } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// 7.0.0 QA (newcomer B1): the L0's boundaries are written as text by
// sdd_initialize_system, and the tool says they merge by name. Deleting one as
// { name, action: 'delete' } matched no entry, so the list was replaced by the
// delta: the boundary named stayed, every other one was lost, and the write
// reported success. And no delta with a marker may ever end that way.
// ---------------------------------------------------------------------------

const now = '2026-12-31T10:00:00Z';
type Boundary = string | { name: string; description?: string };

let root: string;
beforeEach(() => {
  invalidateSpecCache();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-boundaries-'));
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', name: 'plain', projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }], rules: {}, createdAt: now, updatedAt: now,
  }));
  setProjectRoot(root);
});
afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  fs.rmSync(root, { recursive: true, force: true });
});

function withBoundaries(boundaries: Boundary[]): void {
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'plain', vision: 'v', boundaries, globalRequirements: [], createdAt: now, updatedAt: now });
  invalidateSpecCache();
}
const edit = (boundaries: unknown[]) => updateSpec('system', 'plain', { boundaries });
const held = (): Boundary[] => { invalidateSpecCache(); return loadSystemSpec()!.boundaries as Boundary[]; };

describe('the L0 boundaries merge by their name, written as text or as an object', () => {
  it('deletes the one named and keeps the rest, and says so', () => {
    withBoundaries(['First', 'Second', 'Third']);
    const report = edit([{ name: 'Second', action: 'delete' }]);
    expect(held()).toEqual(['First', 'Third']);
    expect(report.changes).toEqual([expect.objectContaining({ path: 'boundaries', change: 'removed', before: 'Second' })]);
  });

  it('deletes and adds in one delta', () => {
    withBoundaries(['First', 'Second', 'Third']);
    edit([{ name: 'Second', action: 'delete' }, 'Fourth']);
    expect(held()).toEqual(['First', 'Third', 'Fourth']);
  });

  it('gives a boundary stored as text its description in place, and keeps its siblings', () => {
    withBoundaries(['First', 'Second']);
    const report = edit([{ name: 'First', description: 'Why it is one' }]);
    expect(held()).toEqual([{ name: 'First', description: 'Why it is one' }, 'Second']);
    expect(report.changes.map((c) => c.path)).toEqual(['boundaries.First']);
    expect(report.ineffective).toEqual([]);
  });

  it('merges a list that holds both forms, by a text, an object or a value marker', () => {
    withBoundaries(['First', { name: 'Second', description: 'Old' }]);
    edit([{ name: 'Second', description: 'New' }, { name: 'Third', description: 'Added' }]);
    expect(held()).toEqual(['First', { name: 'Second', description: 'New' }, { name: 'Third', description: 'Added' }]);
    edit([{ value: 'First', action: 'delete' }, { value: 'Third', action: 'delete' }]);
    expect(held()).toEqual([{ name: 'Second', description: 'New' }]);
    edit([{ name: 'Second', unset: ['description'] }]);
    expect(held()).toEqual([{ name: 'Second' }]);
  });

  it('adds a name beside text as text, and leaves a restated one alone', () => {
    withBoundaries(['First', 'Second']);
    edit([{ name: 'Third' }, { name: 'First' }]);
    expect(held()).toEqual(['First', 'Second', 'Third']);
  });

  it('refuses to delete one it does not hold, naming those it does', () => {
    withBoundaries(['First', 'Second']);
    expect(() => edit([{ name: 'Secnd', action: 'delete' }])).toThrow(/does not hold it.*"First", "Second"/);
    expect(held()).toEqual(['First', 'Second']);
  });
});

describe('a marker is never lost in a list the delta would replace', () => {
  beforeEach(() => {
    withBoundaries([]);
    saveSpec('subsystem', { id: 'dom', name: 'dom', description: 'd', parentSystem: 'plain', publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now } as SubsystemSpec);
    for (const id of ['a', 'b', 'worker']) {
      saveComponentSpec({
        id, name: id, description: id, subsystem: 'dom', componentType: id === 'worker' ? 'Orchestrator' : 'Store', owns: [],
        dependsOn: id === 'worker' ? ['a', 'b'] : [], status: 'draft', createdAt: now, updatedAt: now,
      } as ComponentSpec);
    }
    invalidateSpecCache();
  });
  const worker = (): ComponentSpec => { invalidateSpecCache(); return loadComponentSpec('worker')!; };

  it('refuses { name } on a list of ids, and says how one is removed', () => {
    expect(() => updateSpec('component', 'worker', { dependsOn: [{ name: 'a', action: 'delete' }] }))
      .toThrow(/dependsOn delta.*\{ value: "<entry>", action: "delete" \}.*"a", "b"/);
    expect(worker().dependsOn).toEqual(['a', 'b']);
  });

  it('refuses a delete in a list the spec does not have, instead of storing what it names', () => {
    expect(() => updateSpec('component', 'worker', { emits: [{ topic: 'orders', action: 'delete' }] })).toThrow(/nothing with that identity exists/);
    expect(worker().emits ?? []).toEqual([]);
  });
});

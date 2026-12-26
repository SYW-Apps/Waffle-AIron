import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, updateSpec } from '../../src/core/specs.js';
import { designDigests } from '../../src/core/approval.js';
import { materializeFixtureProject, type FixtureTree } from '../rules-matrix/harness.js';

// ---------------------------------------------------------------------------
// core_orchestrator_impl.updateSpec steps 16-18: an `unset` of a key only the
// stored FILE holds (an implementation's retired `detail`), at the top level or
// on a method, removes it and reports the change; deeper it is named as not
// acted on.
// ---------------------------------------------------------------------------

const tree = {
  system: { name: 'S', vision: 'A system that does one thing well for people.' },
  subsystems: [{ id: 'app', description: 'App.' }],
  components: [{ id: 'worker', componentType: 'Orchestrator', description: 'Works.', dependsOn: [] }],
  interfaces: [{ id: 'iworker', component: 'worker', methods: [{ name: 'run', description: 'Run.', params: [{ name: 'id', type: 'string', description: 'x' }], returns: 'void', effect: 'none' }] }],
  implementations: [{ id: 'worker_impl', contract: 'iworker', methods: [{ name: 'run', narrative: [{ stepNumber: 1, type: 'local', description: 'Do it.' }] }] }],
  types: [{ id: 'thing', subsystem: 'app', kind: 'value-object', description: 'A thing.', fields: [{ name: 'a', type: 'string', description: 'A.' }] }],
} as unknown as FixtureTree;

let root = '';
const file = (rel: string): string => path.join(root, '.wai', 'specs', rel);
const text = (rel: string): string => fs.readFileSync(file(rel), 'utf8');
const edit = (rel: string, change: (s: string) => string): void => {
  fs.writeFileSync(file(rel), change(text(rel)));
  invalidateSpecCache();
};
const digests = (): string => {
  invalidateSpecCache();
  return JSON.stringify(designDigests());
};
const IMPL = 'implementations/worker_impl.yaml';

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-unset-')));
  materializeFixtureProject(root, tree);
  setProjectRoot(root);
  invalidateSpecCache();
});
afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  fs.rmSync(root, { recursive: true, force: true });
});

const withDetail = (): void => edit(IMPL, (s) => 'detail: calls-only\n' + s
  .replace('- name: run', '- name: run\n    detail: full')
  .replace('stepNumber: 1', 'stepNumber: 1\n        oldKey: 1'));

describe('unset of a key only the stored file holds', () => {
  it('removes it at the top level, reports the change and moves no approved digest', () => {
    withDetail();
    const before = digests();
    const report = updateSpec('implementation', 'worker_impl', { unset: ['detail'] });
    expect(report.written).toBe(true);
    expect(report.changes).toEqual([{ path: 'detail', change: 'removed', before: 'calls-only' }]);
    expect(report.ineffective).toEqual([]);
    expect((report.strippedKeys ?? []).some((k) => k.startsWith('detail:'))).toBe(false);
    expect(text(IMPL)).not.toMatch(/^detail:/m);
    expect(digests()).toBe(before);
  });

  it('removes it on a method', () => {
    withDetail();
    const report = updateSpec('implementation', 'worker_impl', { methods: [{ name: 'run', unset: ['detail'] }] });
    expect(report.written).toBe(true);
    expect(report.changes).toEqual([{ path: 'methods.run.detail', change: 'removed', before: 'full' }]);
    expect(report.ineffective).toEqual([]);
    expect(report.strippedKeys).not.toContain('methods[0].detail: full');
    expect(text(IMPL)).not.toContain('detail: full');
  });

  it('a dry run lists the change and writes nothing', () => {
    withDetail();
    const stored = text(IMPL);
    const report = updateSpec('implementation', 'worker_impl', { unset: ['detail'] }, undefined, true);
    expect(report.changes).toHaveLength(1);
    expect(report.written).toBe(false);
    expect(text(IMPL)).toBe(stored);
  });

  it('names a leftover deeper than a method, or a key nobody has, as not acted on and writes nothing', () => {
    withDetail();
    const stored = text(IMPL);
    for (const delta of [
      { methods: [{ name: 'run', narrative: [{ stepNumber: 1, unset: ['oldKey'] }] }] },
      { unset: ['nokey'] },
    ]) {
      const report = updateSpec('implementation', 'worker_impl', delta);
      expect(report.written).toBe(false);
      expect(report.changes).toEqual([]);
      expect(report.ineffective).toHaveLength(1);
      expect(text(IMPL)).toBe(stored);
    }
  });

  it.each([
    ['component', 'worker', 'components/worker.yaml'],
    ['interface', 'iworker', 'interfaces/iworker.yaml'],
    ['type', 'thing', 'types/thing.yaml'],
    ['subsystem', 'app', 'subsystems/app.yaml'],
    ['system', 'system', '.index.yaml'],
  ] as const)('removes a leftover key of a %s', (kind, id, rel) => {
    edit(rel, (s) => 'legacy: 1\n' + s);
    const report = updateSpec(kind, id, { unset: ['legacy'] });
    expect(report.changes).toEqual([{ path: 'legacy', change: 'removed', before: '1' }]);
    expect(report.written).toBe(true);
    expect(text(rel)).not.toMatch(/^legacy:/m);
  });
});

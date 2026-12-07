import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { getImplementationPath, getSubsystemPath, invalidateSpecCache, saveSpec } from '../../src/core/specs.js';
import { provisionProject } from '../../src/core/provision.js';
import { retireNarrativeDetail } from '../../src/core/narrative-repair.js';
import { parseYaml, serializeYaml } from '../../src/utils/yaml.js';

// ---------------------------------------------------------------------------
// core_orchestrator.retireNarrativeDetail: the stored `detail` dial leaves the
// implementations, designDepth `narratives` becomes `implementations`, and
// rules.designDepth is reported, never written.
// ---------------------------------------------------------------------------

const now = '2026-12-07T00:00:00.000Z';
const roots: string[] = [];

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const r of roots.splice(0)) { try { fs.rmSync(r, { recursive: true, force: true }); } catch { /* win file locks */ } }
});

const step = (n: number): Record<string, unknown> => ({ stepNumber: n, description: `step ${n}`, type: 'local' });

interface Options {
  /** `detail` stored on the implementation. */
  implDetail?: string;
  /** `detail` stored per method name. */
  methodDetail?: Record<string, string>;
  /** The subsystem's stored designDepth. */
  depth?: string;
  /** project.yaml's rules.designDepth. */
  rulesDepth?: string;
}

/** A temp project with one subsystem and an implementation of two methods, both with written steps. */
function project(options: Options = {}): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-detail-')));
  roots.push(root);
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  setProjectRoot(root);
  provisionProject('Shop');
  saveSpec('subsystem', { id: 'orders', name: 'orders', description: 'orders', parentSystem: 'Shop', publicInterfaces: [], trustedLinks: [], status: 'complete', createdAt: now, updatedAt: now } as never);
  saveSpec('component', { id: 'pg_c', name: 'pg', description: 'pg', subsystem: 'orders', componentType: 'Orchestrator', owns: [], dependsOn: [], status: 'complete', createdAt: now, updatedAt: now } as never);
  saveSpec('interface', {
    id: 'ipg', name: 'pg', description: 'pg', component: 'pg_c', status: 'complete', createdAt: now, updatedAt: now,
    methods: [
      { name: 'run', description: 'runs', params: [], returns: 'void' },
      { name: 'stop', description: 'stops', params: [], returns: 'void' },
    ],
  } as never);
  saveSpec('implementation', {
    id: 'pg', name: 'pg', description: 'pg', contract: 'ipg', status: 'complete', createdAt: now, updatedAt: now,
    methods: [{ name: 'run', narrative: [step(1)] }, { name: 'stop', narrative: [step(1)] }],
  } as never);
  // The stored forms wairon 6 wrote: the keys are put in the files directly, the loader does not know them.
  const file = getImplementationPath('pg', 'ipg');
  const doc = parseYaml(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  if (options.implDetail) doc.detail = options.implDetail;
  doc.methods = (doc.methods as Array<Record<string, unknown>>).map((m) => (
    options.methodDetail?.[m.name as string] ? { ...m, detail: options.methodDetail[m.name as string] } : m
  ));
  fs.writeFileSync(file, serializeYaml(doc));
  if (options.depth) {
    const sub = getSubsystemPath('orders');
    fs.writeFileSync(sub, serializeYaml({ ...(parseYaml(fs.readFileSync(sub, 'utf8')) as Record<string, unknown>), designDepth: options.depth }));
  }
  if (options.rulesDepth) {
    const config = path.join(root, '.wai', 'project.yaml');
    const stored = parseYaml(fs.readFileSync(config, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(config, serializeYaml({ ...stored, rules: { ...((stored.rules as object) ?? {}), designDepth: options.rulesDepth } }));
  }
  invalidateSpecCache();
  return root;
}

const implFile = (): Record<string, unknown> => parseYaml(fs.readFileSync(getImplementationPath('pg', 'ipg'), 'utf8')) as Record<string, unknown>;
const subFile = (): Record<string, unknown> => parseYaml(fs.readFileSync(getSubsystemPath('orders'), 'utf8')) as Record<string, unknown>;
const methodsOf = (): Array<Record<string, unknown>> => implFile().methods as Array<Record<string, unknown>>;

describe('core_orchestrator.retireNarrativeDetail', () => {
  it('strips a method-level detail and keeps everything else', () => {
    project({ methodDetail: { run: 'full' } });
    const done = retireNarrativeDetail(true);
    expect(done).toEqual({ applied: true, rewritten: ['pg'], nowBinding: ['pg.stop'], depthsMoved: [], rulesDepthNarratives: false });
    invalidateSpecCache();
    expect(methodsOf().every((m) => m.detail === undefined)).toBe(true);
    expect(methodsOf().map((m) => m.name)).toEqual(['run', 'stop']);
    expect((methodsOf()[0].narrative as unknown[]).length).toBe(1);
  });

  it('strips an implementation-level detail', () => {
    project({ implDetail: 'calls-only' });
    const done = retireNarrativeDetail(true);
    expect(done.rewritten).toEqual(['pg']);
    // calls-only on the implementation: both methods were binding already.
    expect(done.nowBinding).toEqual([]);
    invalidateSpecCache();
    expect(implFile().detail).toBeUndefined();
  });

  it('lists the methods with written steps that become binding (intent, or unstated)', () => {
    project({ implDetail: 'intent', methodDetail: { stop: 'full' } });
    const plan = retireNarrativeDetail(false);
    expect(plan.nowBinding).toEqual(['pg.run']);
  });

  it('moves a subsystem designDepth narratives to implementations', () => {
    project({ depth: 'narratives' });
    const plan = retireNarrativeDetail(false);
    expect(plan.depthsMoved).toEqual(['orders']);
    expect(subFile().designDepth).toBe('narratives');
    const done = retireNarrativeDetail(true);
    expect(done.depthsMoved).toEqual(['orders']);
    invalidateSpecCache();
    expect(subFile().designDepth).toBe('implementations');
    expect(subFile().id).toBe('orders');
  });

  it('reports rules.designDepth narratives without writing project.yaml', () => {
    const root = project({ rulesDepth: 'narratives' });
    const before = fs.readFileSync(path.join(root, '.wai', 'project.yaml'), 'utf8');
    const done = retireNarrativeDetail(true);
    expect(done.rulesDepthNarratives).toBe(true);
    expect(fs.readFileSync(path.join(root, '.wai', 'project.yaml'), 'utf8')).toBe(before);
  });

  it('a dry run writes nothing', () => {
    project({ implDetail: 'full', methodDetail: { run: 'intent' }, depth: 'narratives' });
    const implBefore = fs.readFileSync(getImplementationPath('pg', 'ipg'), 'utf8');
    const subBefore = fs.readFileSync(getSubsystemPath('orders'), 'utf8');
    const plan = retireNarrativeDetail(false);
    expect(plan.applied).toBe(false);
    expect(plan.rewritten).toEqual(['pg']);
    expect(plan.depthsMoved).toEqual(['orders']);
    expect(fs.readFileSync(getImplementationPath('pg', 'ipg'), 'utf8')).toBe(implBefore);
    expect(fs.readFileSync(getSubsystemPath('orders'), 'utf8')).toBe(subBefore);
  });

  it('a second run is a no-op', () => {
    project({ implDetail: 'intent', methodDetail: { run: 'full' }, depth: 'narratives' });
    retireNarrativeDetail(true);
    invalidateSpecCache();
    const again = retireNarrativeDetail(true);
    expect(again).toEqual({ applied: true, rewritten: [], nowBinding: [], depthsMoved: [], rulesDepthNarratives: false });
  });
});

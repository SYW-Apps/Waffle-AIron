import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { getImplementationPath, getSubsystemPath, invalidateSpecCache, loadSubsystemSpecs, saveSpec } from '../../src/core/specs.js';
import { projectConfigRepository } from '../../src/config/project-config.js';
import { provisionProject } from '../../src/core/provision.js';
import { retireNarrativeDetail } from '../../src/core/narrative-repair.js';
import { parseYaml, serializeYaml } from '../../src/utils/yaml.js';

// ---------------------------------------------------------------------------
// core_orchestrator.retireNarrativeDetail: the stored `detail` dial leaves the
// implementations, and designDepth `narratives` becomes `implementations`, a
// subsystem's and the project-wide rules.designDepth, the last moved first since
// the configuration does not read while it holds the old value.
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
const configText = (root: string): string => fs.readFileSync(path.join(root, '.wai', 'project.yaml'), 'utf8');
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

  it('lists a method that stated intent itself, under an implementation that stated full: its own value decided', () => {
    project({ implDetail: 'full', methodDetail: { stop: 'intent' } });
    expect(retireNarrativeDetail(false).nowBinding).toEqual(['pg.stop']);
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

  it('moves rules.designDepth narratives in project.yaml first, and the specs with it', () => {
    const root = project({ rulesDepth: 'narratives', implDetail: 'full', depth: 'narratives' });
    const before = configText(root);
    const plan = retireNarrativeDetail(false);
    expect(plan).toMatchObject({ applied: false, rulesDepthNarratives: true, rewritten: ['pg'], depthsMoved: ['orders'] });
    expect(configText(root)).toBe(before);
    const done = retireNarrativeDetail(true);
    expect(done).toMatchObject({ applied: true, rulesDepthNarratives: true, rewritten: ['pg'], depthsMoved: ['orders'] });
    // Only the value moved: every other character of the file stands.
    expect(configText(root)).toBe(before.replace('designDepth: narratives', 'designDepth: implementations'));
    // What was read before the move is not served after it.
    expect(projectConfigRepository.load()?.rules.designDepth).toBe('implementations');
    expect(loadSubsystemSpecs().find((s) => s.id === 'orders')?.designDepth).toBe('implementations');
    expect(retireNarrativeDetail(true)).toEqual({ applied: true, rewritten: [], nowBinding: [], depthsMoved: [], rulesDepthNarratives: false });
  });

  it('leaves every spec alone where the configuration is refused for another reason, the moved depth kept', () => {
    for (const rulesDepth of ['narratives', undefined]) {
      const root = project({ rulesDepth, implDetail: 'full', depth: 'narratives' });
      fs.appendFileSync(path.join(root, '.wai', 'project.yaml'), 'stages: x\n');
      const [impl, sub] = [fs.readFileSync(getImplementationPath('pg', 'ipg'), 'utf8'), fs.readFileSync(getSubsystemPath('orders'), 'utf8')];
      expect(retireNarrativeDetail(true)).toEqual({ applied: true, rewritten: [], nowBinding: [], depthsMoved: [], rulesDepthNarratives: rulesDepth !== undefined });
      expect(fs.readFileSync(getImplementationPath('pg', 'ipg'), 'utf8')).toBe(impl);
      expect(fs.readFileSync(getSubsystemPath('orders'), 'utf8')).toBe(sub);
      // The caller's own read names what is left to correct, and only that.
      expect(() => projectConfigRepository.load()).toThrow(/^Invalid \.wai\/project\.yaml: stages: Expected array, received string\n/);
    }
  });

  it('a project.yaml that is no YAML moves nothing and throws nothing: the caller reads why', () => {
    const root = project({ implDetail: 'full' });
    fs.appendFileSync(path.join(root, '.wai', 'project.yaml'), 'name: twice\n');
    expect(retireNarrativeDetail(true)).toEqual({ applied: true, rewritten: [], nowBinding: [], depthsMoved: [], rulesDepthNarratives: false });
    expect(implFile().detail).toBe('full');
  });

  it('finds a refused subsystem in the specs folder the configuration names', () => {
    const root = project({ depth: 'narratives' });
    fs.renameSync(path.join(root, '.wai', 'specs'), path.join(root, 'design'));
    const config = path.join(root, '.wai', 'project.yaml');
    const stored = parseYaml(fs.readFileSync(config, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(config, serializeYaml({ ...stored, paths: { specsDir: 'design' } }));
    invalidateSpecCache();
    expect(retireNarrativeDetail(true).depthsMoved).toEqual(['orders']);
    expect(subFile().designDepth).toBe('implementations');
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

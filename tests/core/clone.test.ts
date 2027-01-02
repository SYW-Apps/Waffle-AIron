import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as YAML from 'yaml';

// ---------------------------------------------------------------------------
// project_clone_orchestrator — the clone end to end on temporary trees: a
// family with a contained project member and a non-contained part, --report
// writing nothing, the refusals (destination in the source, a missing parent,
// an existing design), a failed commit rolled back leaving the destination as
// it was, clonedFrom recorded, linkage dropped against --keep-linkage, depth
// interfaces, and the clone validating.
//
// A move failure is injected through the files adapter; everything else is
// the real filesystem.
// ---------------------------------------------------------------------------

const injected = vi.hoisted(() => ({
  failMove: null as null | ((from: string, to: string) => boolean),
  failRemove: null as null | ((target: string) => boolean),
  failRemoveFile: null as null | ((target: string) => boolean),
}));

vi.mock('../../src/io/files.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/io/files.js')>();
  return {
    ...real,
    rename: (from: string, to: string): void => {
      if (injected.failMove?.(from, to)) throw new Error(`injected move failure: ${to}`);
      real.rename(from, to);
    },
    remove: (target: string): void => {
      if (injected.failRemove?.(target)) throw new Error(`injected remove failure: ${target}`);
      real.remove(target);
    },
    removeFileIfPresent: (target: string): void => {
      if (injected.failRemoveFile?.(target)) throw new Error(`injected remove-file failure: ${target}`);
      real.removeFileIfPresent(target);
    },
  };
});

import { runWithProjectRoot, setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, invalidateSpecCache, loadImplementationSpecs, loadSubsystemSpecs, loadComponentSpecs } from '../../src/core/specs.js';
import { copyInto } from '../../src/core/clone.js';
import { CommitFailure } from '../../src/core/commit-failure.js';
import { validateProject } from '../../src/core/validation.js';
import { projectConfigRepositoryAt } from '../../src/config/project-config.js';
import type { ComponentSpec, ImplementationSpec, InterfaceSpec, SubsystemSpec } from '../../src/models/index.js';

const now = new Date().toISOString();
const cleanups: string[] = [];

afterEach(() => {
  injected.failMove = null;
  injected.failRemove = null;
  injected.failRemoveFile = null;
  setProjectRoot(null);
  invalidateSpecCache();
  for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(dir);
  return dir;
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function bind(dir: string): void {
  setProjectRoot(dir);
  invalidateSpecCache();
}

function initProject(dir: string, id: string, name: string, extra = ''): void {
  write(path.join(dir, '.wai', 'project.yaml'), `schemaVersion: 1.0.0\nid: ${id}\nname: ${name}\n${extra}createdAt: '${now}'\nupdatedAt: '${now}'\n`);
  fs.mkdirSync(path.join(dir, '.wai', 'specs'), { recursive: true });
  bind(dir);
  saveSystemSpec({ schemaVersion: '1.0.0', name, vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
}

function authorSubsystem(id: string, parentSystem: string): void {
  const spec: SubsystemSpec = { id, name: id, description: `subsystem ${id}`, parentSystem, publicInterfaces: [], trustedLinks: [], status: 'complete', createdAt: now, updatedAt: now };
  saveSpec('subsystem', spec);
}

/** One Orchestrator with a contract and an implementation carrying code linkage and an allow with evidence. */
function authorEngine(subsystem: string, id: string): void {
  const component = { id, name: id, description: `the ${id}`, subsystem, componentType: 'Orchestrator', owns: [], dependsOn: [], status: 'complete', createdAt: now, updatedAt: now } as unknown as ComponentSpec;
  saveSpec('component', component);
  const contract = {
    id: `i${id}`, name: `I${id}`, description: 'the contract', component: id, status: 'complete', createdAt: now, updatedAt: now,
    methods: [{ name: 'run', description: 'runs', signature: 'run(): void', returns: 'void', params: [] }],
  } as unknown as InterfaceSpec;
  saveSpec('interface', contract);
  const impl = {
    id: `${id}_impl`, name: `${id} impl`, description: 'the realization', contract: `i${id}`, sourcePath: `src/${id}.ts`, status: 'complete', createdAt: now, updatedAt: now,
    methods: [{ name: 'run', intent: 'runs once', narrative: [], symbol: 'runIt', sourcePath: `src/${id}-run.ts` }],
    lint: { allow: [
      { code: 'UNUSED_COMPONENT', reason: 'a fixture', evidence: ['measured against the source'] },
      { code: 'UNREALIZED_METHOD', at: 'run', reason: 'a code fixture', evidence: ['measured against the source'] },
    ] },
  } as unknown as ImplementationSpec;
  saveSpec('implementation', impl);
}

interface Family { src: string; sibling: string; parent: string }

/**
 * A source project `src` with one subsystem and an engine, a debt register,
 * a contained project member at members/inner (its own id and L0) and a
 * non-contained part at ../<sibling> (partOf src, one subsystem).
 */
function family(): Family {
  const parent = mkTmp('wai-clone-');
  const src = path.join(parent, 'src');
  const sibling = path.join(parent, 'sib-part');
  // The contained project member.
  initProject(path.join(src, 'members', 'inner'), 'inner', 'Inner');
  authorSubsystem('inner_core', 'Inner');
  // The non-contained part.
  write(path.join(sibling, '.wai', 'project.yaml'), `schemaVersion: 1.0.0\npartOf:\n  project: src\n  path: ../src\n`);
  write(path.join(sibling, '.wai', 'specs', 'subsystems', 'billing.yaml'),
    `id: billing\nname: billing\ndescription: the billing part\nparentSystem: Src\npublicInterfaces: []\ntrustedLinks: []\nstatus: complete\ncreatedAt: '${now}'\nupdatedAt: '${now}'\n`);
  // The source project.
  const rules = 'rules:\n  conformance:\n    carried:\n      - kind: owed\n        why: a fixture debt\n        findings:\n          - code: UNREALIZED_METHOD\n            spec: engine_impl\n            at: run\n';
  initProject(src, 'src', 'Src', `members:\n  inner: members/inner\n  billing: ../sib-part\n${rules}`);
  authorSubsystem('core', 'Src');
  authorEngine('core', 'engine');
  bind(src);
  return { src, sibling, parent };
}

function readYaml(file: string): any {
  return YAML.parse(fs.readFileSync(file, 'utf8'));
}

function listing(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string, prefix: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      out.push(rel);
      if (e.isDirectory()) walk(path.join(d, e.name), rel);
    }
  };
  walk(dir, '');
  return out.sort();
}

describe('copyInto — a family clone', () => {
  it('clones the project with its part copied in and its project member referenced, records clonedFrom and drops linkage', () => {
    const { src, parent } = family();
    const dest = path.join(parent, 'clone');
    const report = copyInto(dest, { id: 'cloned', codeFindingCodes: new Set(['UNREALIZED_METHOD']) });
    expect(report.dryRun).toBe(false);
    expect([...report.plan.droppedAllowCodes]).toEqual(['UNREALIZED_METHOD']);
    expect(report.roots).toEqual(['.', 'billing']);
    expect(report.plan.leftOutRoots).toEqual(['members/inner']);
    // The configuration is the clone's own.
    const config = readYaml(path.join(dest, '.wai', 'project.yaml'));
    expect(config.id).toBe('cloned');
    expect(config.clonedFrom.project).toBe('src');
    expect(config.clonedFrom.stateId).toMatch(/^sha256:|^[0-9a-f]/);
    expect(config.members).toEqual({ inner: '../src/members/inner', billing: 'billing' });
    expect(config.rules?.conformance?.carried).toBeUndefined();
    // No lock, no project member copied, the part contained without partOf or parent pin.
    expect(fs.existsSync(path.join(dest, '.wai', 'lock.json'))).toBe(false);
    expect(fs.existsSync(path.join(dest, 'members'))).toBe(false);
    expect(readYaml(path.join(dest, 'billing', '.wai', 'project.yaml'))?.partOf).toBeUndefined();
    expect(fs.existsSync(path.join(dest, 'billing', '.wai', 'specs', 'subsystems', 'billing.yaml'))).toBe(true);
    // No staging directory left behind.
    expect(fs.readdirSync(dest).filter((n) => n.startsWith('.wai-staging'))).toEqual([]);
    // Linkage dropped from the kept specs.
    bind(dest);
    const impl = loadImplementationSpecs().find((i) => i.id === 'engine_impl')!;
    expect(impl.sourcePath).toBeUndefined();
    expect(impl.methods[0].symbol).toBeUndefined();
    expect(impl.methods[0].sourcePath).toBeUndefined();
    // The allow of a code finding goes with the linkage; the design-code allow stays, without evidence.
    expect(impl.lint?.allow?.map((a) => a.code)).toEqual(['UNUSED_COMPONENT']);
    expect(impl.lint?.allow?.[0].evidence).toBeUndefined();
    expect(impl.lint?.allow?.[0].reason).toBe('a fixture');
    // The source is untouched.
    bind(src);
    expect(loadImplementationSpecs().find((i) => i.id === 'engine_impl')!.sourcePath).toBe('src/engine.ts');
    expect(readYaml(path.join(src, '.wai', 'project.yaml')).id).toBe('src');
  });

  it('keeps linkage and the debt register with keepLinkage', () => {
    const { parent } = family();
    const dest = path.join(parent, 'clone');
    const report = copyInto(dest, { id: 'cloned', keepLinkage: true, codeFindingCodes: new Set(['UNREALIZED_METHOD']) });
    expect(report.plan.droppedAllowCodes.size).toBe(0);
    expect(readYaml(path.join(dest, '.wai', 'project.yaml')).rules.conformance.carried).toHaveLength(1);
    bind(dest);
    const impl = loadImplementationSpecs().find((i) => i.id === 'engine_impl')!;
    expect(impl.sourcePath).toBe('src/engine.ts');
    // Every allow kept, each with its evidence.
    expect(impl.lint?.allow?.map((a) => a.code)).toEqual(['UNUSED_COMPONENT', 'UNREALIZED_METHOD']);
    expect(impl.lint?.allow?.every((a) => a.evidence?.[0] === 'measured against the source')).toBe(true);
  });

  it('cuts at depth interfaces: no implementations, rules.designDepth interfaces, and the clone validates', () => {
    const { parent } = family();
    const dest = path.join(parent, 'clone');
    const report = copyInto(dest, { id: 'cloned', depth: 'interfaces' });
    expect(report.plan.droppedImplementations).toEqual(['engine_impl']);
    expect(readYaml(path.join(dest, '.wai', 'project.yaml')).rules.designDepth).toBe('interfaces');
    bind(dest);
    expect(loadImplementationSpecs()).toEqual([]);
    expect(loadComponentSpecs().map((c) => c.id)).toEqual(['engine']);
    expect(loadSubsystemSpecs().map((s) => s.id).filter((id) => !id.includes('::')).sort()).toEqual(['billing', 'core']);
    const config = projectConfigRepositoryAt(dest).load();
    const result = runWithProjectRoot(dest, () => validateProject({ rules: config?.rules, projectType: config?.projectType, memberDepth: 0 }));
    expect(result.issues.filter((i) => i.severity === 'error')).toEqual([]);
  });

  it('answers the plan under dryRun and writes nothing anywhere', () => {
    const { src, parent } = family();
    const dest = path.join(parent, 'clone');
    const before = listing(src);
    const report = copyInto(dest, { id: 'cloned', dryRun: true, depth: 'interfaces' });
    expect(report.dryRun).toBe(true);
    expect(report.roots).toEqual([]);
    expect(report.plan.copiedParts.map((c) => c.alias)).toEqual(['billing']);
    expect(fs.existsSync(dest)).toBe(false);
    expect(listing(src)).toEqual(before);
  });
});

describe('copyInto — the implementations to review', () => {
  it('lists a kept implementation that reaches a catalogue library, the version left off, and keeps it with its reaches', () => {
    const { src, parent } = family();
    write(path.join(src, '.wai', 'catalogue', 'efcore.yaml'), 'id: efcore\nname: Entity Framework Core\nkind: library\n');
    write(path.join(src, '.wai', 'catalogue', 'postnl.yaml'), 'id: postnl\nname: PostNL\nkind: api\n');
    write(path.join(src, '.wai', 'catalogue', 'serilog.yaml'), 'id: serilog\nname: Serilog\nkind: runtime\n');
    bind(src);
    const impl = loadImplementationSpecs().find((i) => i.id === 'engine_impl')!;
    saveSpec('implementation', { ...impl, reaches: ['efcore@8', 'postnl', 'serilog'] } as ImplementationSpec);
    const dest = path.join(parent, 'clone');
    const planned = copyInto(dest, { id: 'cloned', dryRun: true });
    expect(planned.plan.implementationsToReview).toEqual({ engine_impl: ['efcore'] });
    const report = copyInto(dest, { id: 'cloned' });
    expect(report.plan.implementationsToReview).toEqual({ engine_impl: ['efcore'] });
    bind(dest);
    expect(loadImplementationSpecs().find((i) => i.id === 'engine_impl')!.reaches).toEqual(['efcore@8', 'postnl', 'serilog']);
  });

  it('lists nothing when the clone keeps linkage', () => {
    const { src, parent } = family();
    write(path.join(src, '.wai', 'catalogue', 'efcore.yaml'), 'id: efcore\nname: Entity Framework Core\nkind: library\n');
    bind(src);
    const impl = loadImplementationSpecs().find((i) => i.id === 'engine_impl')!;
    saveSpec('implementation', { ...impl, reaches: ['efcore'] } as ImplementationSpec);
    const report = copyInto(path.join(parent, 'clone'), { id: 'cloned', dryRun: true, keepLinkage: true });
    expect(report.plan.implementationsToReview).toEqual({});
  });
});

describe('copyInto — refusals', () => {
  it('refuses a destination inside the source, and a missing parent, writing nothing', () => {
    const { src, parent } = family();
    expect(() => copyInto(path.join(src, 'inside'), { id: 'cloned' })).toThrow(/destination-in-source/);
    expect(fs.existsSync(path.join(src, 'inside'))).toBe(false);
    expect(() => copyInto(path.join(parent, 'missing', 'clone'), { id: 'cloned' })).toThrow(/destination-parent-missing/);
    expect(() => copyInto(path.join(parent, 'missing', 'clone'), { id: 'cloned', dryRun: true })).toThrow(/destination-parent-missing/);
    expect(fs.existsSync(path.join(parent, 'missing'))).toBe(false);
  });

  it('refuses a destination holding an authored design, under dryRun too', () => {
    const { parent } = family();
    const dest = path.join(parent, 'clone');
    write(path.join(dest, '.wai', 'specs', 'subsystems', 'x.yaml'), 'id: x\n');
    const before = listing(dest);
    expect(() => copyInto(dest, { id: 'cloned', dryRun: true })).toThrow(/already holds an authored spec tree/);
    expect(() => copyInto(dest, { id: 'cloned' })).toThrow(/already holds an authored spec tree/);
    expect(listing(dest)).toEqual(before);
  });
});

describe('copyInto — rollback', () => {
  it('a failed commit leaves an existing destination as it was', () => {
    const { parent } = family();
    const dest = path.join(parent, 'clone');
    write(path.join(dest, 'README.md'), 'keep me\n');
    const before = listing(dest);
    injected.failMove = (from, to) => from.includes('.wai-staging-') && to === path.join(dest, 'billing', '.wai');
    let caught: unknown;
    try {
      copyInto(dest, { id: 'cloned' });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(CommitFailure);
    expect((caught as CommitFailure).leftovers).toEqual([]);
    expect(listing(dest)).toEqual(before);
  });

  it('a failed commit removes a destination the clone created', () => {
    const { parent } = family();
    const dest = path.join(parent, 'clone');
    injected.failMove = (from, to) => from.includes('.wai-staging-') && to === path.join(dest, 'billing', '.wai');
    expect(() => copyInto(dest, { id: 'cloned' })).toThrow(CommitFailure);
    expect(fs.existsSync(dest)).toBe(false);
  });
});

describe('copyInto — machine-local state and what it leaves', () => {
  it('leaves no tree write lock, review record or transaction journal in the destination', () => {
    const { parent } = family();
    const dest = path.join(parent, 'clone');
    copyInto(dest, { id: 'cloned' });
    const landed = listing(dest);
    expect(landed.filter((p) => p.split('/').some((s) => s.startsWith('.spec-write.lock')))).toEqual([]);
    expect(landed.filter((p) => p.split('/').some((s) => s === '.local' || s === 'transactions'))).toEqual([]);
    expect(landed.filter((p) => p.startsWith('.wai-staging-'))).toEqual([]);
  });

  it('clones a project whose contained part holds only machine-local state in its .wai', () => {
    const parent = mkTmp('wai-clone-localonly-');
    const src = path.join(parent, 'src');
    initProject(src, 'src', 'Src', 'members:\n  vendor: vendor/parts\n');
    authorSubsystem('core', 'Src');
    write(path.join(src, 'vendor', 'parts', '.wai', '.local', 'x.json'), '{}');
    bind(src);
    const dest = path.join(parent, 'clone');
    const report = copyInto(dest, { id: 'cloned' });
    expect(report.roots).toEqual(['.']);
    expect(report.stagingLeftBehind).toBeUndefined();
    expect(fs.existsSync(path.join(dest, '.wai', 'project.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(dest, 'vendor'))).toBe(false);
  });

  it('names a staging directory the commit could not remove', () => {
    const { parent } = family();
    const dest = path.join(parent, 'clone');
    injected.failRemove = (target) => path.basename(target).startsWith('.wai-staging-');
    const report = copyInto(dest, { id: 'cloned' });
    expect(report.stagingLeftBehind).toBeDefined();
    expect(path.dirname(report.stagingLeftBehind!)).toBe(path.resolve(dest));
  });

  it('a failed stage never names a staging directory inside a destination the clone removed', () => {
    const { src, parent } = family();
    // An approval record the stage drops: its removal fails, and so does the discard of the staging directory.
    write(path.join(src, '.wai', 'lock.json'), '{}');
    bind(src);
    const dest = path.join(parent, 'clone');
    injected.failRemoveFile = (target) => target.includes('.wai-staging-') && path.basename(target) === 'lock.json';
    injected.failRemove = (target) => path.basename(target).startsWith('.wai-staging-');
    let caught: unknown;
    try {
      copyInto(dest, { id: 'cloned' });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/injected remove-file failure/);
    expect(fs.existsSync(dest)).toBe(false);
    expect((caught as Error).message).not.toMatch(/staging directory left behind/);
    expect((caught as Error).message).not.toMatch(/left behind/);
  });
});

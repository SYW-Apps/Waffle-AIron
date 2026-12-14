import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runWithProjectBinding, setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, invalidateSpecCache, loadComponentSpecs } from '../../src/core/specs.js';
import { copyInto } from '../../src/core/clone.js';
import { designDigests } from '../../src/core/approval.js';
import { read as readOrigin, write as writeOrigin } from '../../src/core/origin-store.js';
import { diffOrigin } from '../../src/core/index.js';
import type { ComponentSpec, ImplementationSpec, InterfaceSpec, SubsystemSpec } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// Clone phase 4, origin — the integration sim over REAL components (no mocks):
// project_clone_orchestrator writes .wai/origin.json into the staged copy with
// the source and start digests approval_comparison reads; origin_comparison
// (through approval_portal.diffOrigin) reads it back against both trees.
//
// The fixture is clone.test.ts's family: a source `src` with one subsystem and
// an engine (contract + implementation carrying code linkage), a contained
// project member at members/inner (left out of the clone) and a non-contained
// part at ../sib-part (copied in at `billing`).
// ---------------------------------------------------------------------------

const now = new Date().toISOString();
const cleanups: string[] = [];

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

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

function authorEngine(subsystem: string, id: string): void {
  saveSpec('component', { id, name: id, description: `the ${id}`, subsystem, componentType: 'Orchestrator', owns: [], dependsOn: [], status: 'complete', createdAt: now, updatedAt: now } as unknown as ComponentSpec);
  saveSpec('interface', {
    id: `i${id}`, name: `I${id}`, description: 'the contract', component: id, status: 'complete', createdAt: now, updatedAt: now,
    methods: [{ name: 'run', description: 'runs', signature: 'run(): void', returns: 'void', params: [] }],
  } as unknown as InterfaceSpec);
  saveSpec('implementation', {
    id: `${id}_impl`, name: `${id} impl`, description: 'the realization', contract: `i${id}`, sourcePath: `src/${id}.ts`, status: 'complete', createdAt: now, updatedAt: now,
    methods: [{ name: 'run', intent: 'runs once', narrative: [] }],
  } as unknown as ImplementationSpec);
}

interface Family { src: string; parent: string; dest: string }

function family(): Family {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wai-origin-')));
  cleanups.push(parent);
  const src = path.join(parent, 'src');
  const sibling = path.join(parent, 'sib-part');
  initProject(path.join(src, 'members', 'inner'), 'inner', 'Inner');
  authorSubsystem('inner_core', 'Inner');
  write(path.join(sibling, '.wai', 'project.yaml'), `schemaVersion: 1.0.0\npartOf:\n  project: src\n  path: ../src\n`);
  write(path.join(sibling, '.wai', 'specs', 'subsystems', 'billing.yaml'),
    `id: billing\nname: billing\ndescription: the billing part\nparentSystem: Src\npublicInterfaces: []\ntrustedLinks: []\nstatus: complete\ncreatedAt: '${now}'\nupdatedAt: '${now}'\n`);
  initProject(src, 'src', 'Src', 'members:\n  inner: members/inner\n  billing: ../sib-part\n');
  authorSubsystem('core', 'Src');
  authorEngine('core', 'engine');
  bind(src);
  return { src, parent, dest: path.join(parent, 'clone') };
}

/** The bound project's engine component re-saved with a new description. */
function reworkEngine(dir: string, description: string): void {
  bind(dir);
  const engine = loadComponentSpecs().find((c) => c.id === 'engine')!;
  saveSpec('component', { ...engine, description });
}

/** The approval key of the engine component, as the tree lays it out (the layout decides the file). */
function engineKey(digests: Record<string, { kind: string; id: string }>): string {
  return Object.entries(digests).find(([, d]) => d.kind === 'component' && d.id === 'engine')![0];
}

describe('clone writes .wai/origin.json', () => {
  it('records the source relative to the clone, every source spec with its source digest and the start digest the clone wrote', () => {
    const { src, dest } = family();
    const sourceBefore = designDigests(src);
    // A record the source carried is replaced, never copied.
    writeOrigin({ source: 'stale', specs: {}, toReview: { stale_impl: ['x'] } }, src);
    bind(src);
    copyInto(dest, { id: 'cloned' });
    const record = readOrigin(dest)!;
    expect(record.source).toBe('../src');
    expect(record.toReview).toEqual({});
    // Every spec the source held, the part's keyed members/billing/ on both sides, the left-out project member's never.
    expect(Object.keys(record.specs).sort()).toEqual(Object.keys(sourceBefore).sort());
    expect(Object.keys(record.specs).some((k) => k.startsWith('members/billing/'))).toBe(true);
    expect(Object.keys(record.specs).some((k) => k.startsWith('members/inner/'))).toBe(false);
    for (const [key, spec] of Object.entries(record.specs)) {
      expect(spec.source, key).toBe(sourceBefore[key].digest);
      expect(spec.kind).toBe(sourceBefore[key].kind);
      expect(spec.id).toBe(sourceBefore[key].id);
    }
    // The start digests are the clone's specs as it wrote them.
    const cloneNow = designDigests(dest);
    expect(Object.keys(cloneNow).sort()).toEqual(Object.keys(record.specs).sort());
    for (const [key, spec] of Object.entries(record.specs)) expect(spec.start, key).toBe(cloneNow[key].digest);
    // Code linkage is outside the design digest: the linkage the clone dropped leaves the implementation's start equal to its source.
    const impl = Object.values(record.specs).find((s) => s.id === 'engine_impl')!;
    expect(impl.start).toBe(impl.source);
    const l0 = Object.values(record.specs).find((s) => s.kind === 'system')!;
    expect(l0.id).toBe('Src');
    expect(l0.start).toBe(l0.source);
  });

  it('reads the source side before the rewrite: a language change moves only the L0 start digest away from its source digest', () => {
    const { src, dest } = family();
    const sourceBefore = designDigests(src);
    bind(src);
    copyInto(dest, { id: 'cloned', language: 'rust' });
    const record = readOrigin(dest)!;
    const [l0Key, l0] = Object.entries(record.specs).find(([, s]) => s.kind === 'system')!;
    expect(l0.source).toBe(sourceBefore[l0Key].digest);
    expect(l0.start).toBe(designDigests(dest)[l0Key].digest);
    expect(l0.start).not.toBe(l0.source);
    const moved = Object.entries(record.specs).filter(([, s]) => s.start !== s.source).map(([k]) => k);
    expect(moved).toEqual([l0Key]);
    // Right after the clone the diff counts the rewritten L0 as unchanged: the clone wrote it so.
    bind(dest);
    expect(diffOrigin().diff.divergedHere).toEqual([]);
  });

  it('at depth interfaces, a dropped implementation has no start digest and the diff lists it as dropped by the depth', () => {
    const { dest } = family();
    copyInto(dest, { id: 'cloned', depth: 'interfaces' });
    const record = readOrigin(dest)!;
    const impl = Object.entries(record.specs).find(([, s]) => s.id === 'engine_impl')!;
    expect(impl[1].start).toBeUndefined();
    bind(dest);
    const report = diffOrigin();
    expect(report.diff.droppedByDepth).toEqual([{ key: impl[0], kind: 'implementation', id: 'engine_impl' }]);
  });
});

describe('origin diff', () => {
  it('right after the clone: nothing moved on either side', () => {
    const { src, dest } = family();
    copyInto(dest, { id: 'cloned' });
    bind(dest);
    const report = diffOrigin();
    expect(report.sourceUnreached).toBeNull();
    expect(report.sourceProject).toBeNull();
    expect(report.source).toBe(src);
    expect(report.clonedFrom.project).toBe('src');
    const lists = Object.entries(report.diff).filter(([k]) => k !== 'unchanged').map(([, v]) => v as unknown[]);
    expect(lists.every((l) => l.length === 0)).toBe(true);
    expect(report.diff.unchanged).toBe(Object.keys(readOrigin(dest)!.specs).length);
    expect(report.fields).toBeNull();
  });

  it('a spec changed in the clone is divergedHere, one changed in the source movedAtSource, with the field view', () => {
    const { src, dest } = family();
    copyInto(dest, { id: 'cloned' });
    reworkEngine(dest, 'the engine, reworked in the clone');
    bind(src);
    authorSubsystem('extra', 'Src');
    bind(dest);
    const key = engineKey(designDigests());
    const report = diffOrigin(undefined, true);
    expect(report.diff.divergedHere).toEqual([{ key, kind: 'component', id: 'engine' }]);
    expect(report.diff.addedAtSource.map((e) => e.id)).toEqual(['extra']);
    expect(report.fields).toEqual({ [key]: [expect.objectContaining({ path: 'description', change: 'set', before: 'the engine', after: 'the engine, reworked in the clone' })] });
    // Now the source moves the same spec: both sides.
    reworkEngine(src, 'the engine, reworked at the source');
    bind(dest);
    const both = diffOrigin(undefined, true);
    expect(both.diff.both).toEqual([{ key, kind: 'component', id: 'engine' }]);
    expect(both.diff.divergedHere).toEqual([]);
    expect(both.fields?.[key]).toEqual([expect.objectContaining({ path: 'description', before: 'the engine, reworked at the source', after: 'the engine, reworked in the clone' })]);
  });

  it('a spec only the source changed is movedAtSource', () => {
    const { src, dest } = family();
    copyInto(dest, { id: 'cloned' });
    reworkEngine(src, 'the engine, reworked at the source');
    bind(dest);
    const report = diffOrigin();
    expect(report.diff.movedAtSource.map((e) => e.id)).toEqual(['engine']);
    expect(report.diff.divergedHere).toEqual([]);
  });

  it('refuses a project that is not a clone', () => {
    const { src } = family();
    bind(src);
    expect(() => diffOrigin()).toThrow(/not-a-clone/);
  });

  it('refuses a clone made before clones recorded their origin', () => {
    const { dest } = family();
    copyInto(dest, { id: 'cloned' });
    fs.rmSync(path.join(dest, '.wai', 'origin.json'));
    bind(dest);
    expect(() => diffOrigin()).toThrow(/no-origin-record/);
  });

  it('a source folder that is gone: says why and lists only what moved in the clone', () => {
    const { src, dest } = family();
    copyInto(dest, { id: 'cloned' });
    fs.renameSync(src, `${src}-moved`);
    reworkEngine(dest, 'changed here');
    bind(dest);
    const report = diffOrigin(undefined, true);
    expect(report.sourceUnreached).toMatch(/^no wairon project at .*src \(no such folder/);
    expect(report.diff.divergedHere.map((e) => e.id)).toEqual(['engine']);
    expect(report.diff.movedAtSource).toEqual([]);
    expect(report.fields).toBeNull();
    // Named explicitly (relative to the clone's root), the moved source is read again.
    const named = diffOrigin('../src-moved');
    expect(named.sourceUnreached).toBeNull();
    expect(named.source).toBe(`${src}-moved`);
  });

  it('the record\'s folder holding another project is out of reach; the same folder named explicitly is read, its id reported', () => {
    const { src, dest } = family();
    copyInto(dest, { id: 'cloned' });
    const config = path.join(src, '.wai', 'project.yaml');
    fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace(/^id: src$/m, 'id: renamed'));
    bind(dest);
    const unreached = diffOrigin();
    expect(unreached.sourceUnreached).toMatch(/holds project "renamed", not "src"/);
    expect(unreached.sourceProject).toBeNull();
    const named = diffOrigin(src);
    expect(named.sourceUnreached).toBeNull();
    expect(named.sourceProject).toBe('renamed');
  });

  it('a folder that holds no project is out of reach', () => {
    const { parent, dest } = family();
    copyInto(dest, { id: 'cloned' });
    fs.mkdirSync(path.join(parent, 'empty'));
    bind(dest);
    expect(diffOrigin(path.join(parent, 'empty')).sourceUnreached).toMatch(/^no wairon project at .*empty/);
  });

  it('writes nothing in the clone or the source', () => {
    const { src, dest } = family();
    copyInto(dest, { id: 'cloned' });
    const snapshot = (dir: string): string => JSON.stringify(walk(dir));
    const before = [snapshot(src), snapshot(dest)];
    bind(dest);
    diffOrigin(undefined, true);
    expect([snapshot(src), snapshot(dest)]).toEqual(before);
  });
});

/** Every file under a folder, with its bytes, write-lock files aside. */
function walk(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.name.startsWith('.spec-write.lock')) continue;
      if (e.isDirectory()) visit(full);
      else out[path.relative(dir, full)] = fs.readFileSync(full, 'utf8');
    }
  };
  visit(dir);
  return out;
}


// ---------------------------------------------------------------------------
// Clone phase 5: hosted locations. A hosted clone's origin record names
// `hosted:<source id>`; the diff reads a `hosted:` location only through the
// request binding's hosted record lookup, never resolves nor reads a path inside
// a hosted request, and never names a server folder in the report or a reason.
// ---------------------------------------------------------------------------

describe('origin diff — hosted locations', () => {
  /** Run the diff at the clone under a hosted binding with this record lookup. */
  const hostedDiff = (dest: string, lookup: (id: string) => string | null, source?: string, fields?: boolean) =>
    runWithProjectBinding(dest, { topRoot: dest, parentReach: false, hostedLookup: lookup }, () => diffOrigin(source, fields));
  const hostedRecords = { sourceId: 'src-rec', members: { 'members/inner': 'inner-rec' } };
  /** A report's JSON never naming the family's server folder, in either spelling. */
  const namesNoFolder = (report: unknown, parent: string): void => {
    const text = JSON.stringify(report);
    expect(text).not.toContain(JSON.stringify(parent).slice(1, -1));
    expect(text).not.toContain(parent.split(path.sep).join('/'));
  };

  it('a clone given hosted records names the source hosted:<source id> and its left-out member by its record', () => {
    const { dest } = family();
    copyInto(dest, { id: 'cloned', hostedRecords });
    expect(readOrigin(dest)!.source).toBe('hosted:src-rec');
    expect(fs.readFileSync(path.join(dest, '.wai', 'project.yaml'), 'utf8')).toMatch(/inner: hosted:inner-rec/);
  });

  it('reads hosted:<id> through the lookup: reachable when it answers a root, unreached (unknown and unreadable alike) when not', () => {
    const { src, parent, dest } = family();
    copyInto(dest, { id: 'cloned', hostedRecords });
    reworkEngine(src, 'the engine, reworked at the source');
    const asked: string[] = [];
    const reached = hostedDiff(dest, (id) => { asked.push(id); return id === 'src-rec' ? src : null; }, undefined, true);
    expect(asked).toEqual(['src-rec']);
    expect(reached.sourceUnreached).toBeNull();
    expect(reached.source).toBe('hosted:src-rec');
    expect(reached.diff.movedAtSource.map((e) => e.id)).toEqual(['engine']);
    expect(Object.keys(reached.fields ?? {})).toHaveLength(1);
    namesNoFolder(reached, parent);
    const unreached = hostedDiff(dest, () => null);
    expect(unreached.sourceUnreached).toBe('no hosted record hosted:src-rec this request may read');
    expect(unreached.source).toBe('hosted:src-rec');
    expect(unreached.diff.movedAtSource).toEqual([]);
  });

  it('outside a hosted request a hosted: location is out of reach, saying why', () => {
    const { dest } = family();
    copyInto(dest, { id: 'cloned', hostedRecords });
    bind(dest);
    const report = diffOrigin();
    expect(report.source).toBe('hosted:src-rec');
    expect(report.sourceUnreached).toMatch(/outside a hosted request there is no record lookup/);
  });

  it('inside a hosted request never reads a path, the record\'s or a caller-named one, and names no server folder', () => {
    const { src, parent, dest } = family();
    copyInto(dest, { id: 'cloned' });
    const lookups: string[] = [];
    const lookup = (id: string): string | null => { lookups.push(id); return src; };
    // The record's path names the real source, which a local diff reads; inside a hosted request it is not read.
    const recorded = hostedDiff(dest, lookup, undefined, true);
    expect(recorded.sourceUnreached).toBe('the path ../src is never read in a hosted request: a hosted project reaches another root only by a hosted: location');
    expect(recorded.source).toBe('../src');
    expect(recorded.fields).toBeNull();
    namesNoFolder(recorded, parent);
    // A caller-named relative folder alike: reported as written, never resolved nor read.
    const named = hostedDiff(dest, lookup, '../src', true);
    expect(named.sourceUnreached).toMatch(/^the path \.\.\/src is never read in a hosted request/);
    expect(named.sourceProject).toBeNull();
    namesNoFolder(named, parent);
    expect(lookups).toEqual([]);
  });

  it('a hosted record holding another project is out of reach, named by its location, never its folder', () => {
    const { src, parent, dest } = family();
    copyInto(dest, { id: 'cloned', hostedRecords });
    const config = path.join(src, '.wai', 'project.yaml');
    fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace(/^id: src$/m, 'id: renamed'));
    const report = hostedDiff(dest, () => src);
    expect(report.sourceUnreached).toMatch(/^hosted:src-rec holds project "renamed", not "src"/);
    namesNoFolder(report, parent);
  });
});

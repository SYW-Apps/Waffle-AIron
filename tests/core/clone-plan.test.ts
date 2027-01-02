import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { derive, type CloneRequest, type CloneSource } from '../../src/core/clone-plan.js';
import { ProjectConfigSchema, type ProjectConfig } from '../../src/models/project.js';
import type { ChainedRootsInspection, ScannedPart } from '../../src/core/specs.js';
import type { SubsystemSpec } from '../../src/models/specs.js';

// ---------------------------------------------------------------------------
// clone_plan_orchestrator.derive — the clone plan as a pure function: the id
// and destination refusals, the unpackable-tree refusal, depth by effective
// depth (never deepening a project or an L1), members left out and parts
// copied in, and the one relocation rule (kept inside a carried .wai,
// rewritten from the destination, refused when no relative path reaches it).
// ---------------------------------------------------------------------------

const ROOT = path.resolve('/work/src');
const DEST = path.resolve('/work/clone');
const now = '2026-12-12T00:00:00.000Z';

function config(extra: Record<string, unknown> = {}): ProjectConfig {
  return ProjectConfigSchema.parse({ name: 'Src', id: 'src', createdAt: now, updatedAt: now, ...extra });
}

function source(overrides: Partial<CloneSource> = {}): CloneSource {
  return {
    projectId: 'src', stateId: 'sha256:abc', root: ROOT, destination: DEST, at: now,
    destinationExists: false, destinationParentExists: true, realRoot: ROOT, realDestination: DEST,
    ...overrides,
  };
}

const noInspection: ChainedRootsInspection = { roots: [], skipped: [], parts: [] };

function subsystem(id: string, extra: Partial<SubsystemSpec> = {}): SubsystemSpec {
  return { id, name: id, description: id, parentSystem: 'Src', publicInterfaces: [], trustedLinks: [], createdAt: now, updatedAt: now, ...extra } as SubsystemSpec;
}

function plan(
  request: Partial<CloneRequest> = {},
  opts: {
    src?: Partial<CloneSource>; cfg?: ProjectConfig; inspection?: ChainedRootsInspection; rootsWithoutTree?: string[];
    parts?: ScannedPart[]; partsWithoutTree?: string[]; subsystems?: SubsystemSpec[]; profileDepths?: Record<string, 'components' | 'interfaces' | 'implementations'>;
    implementationIds?: string[]; partSpecsDirs?: Record<string, string>;
    implementationReaches?: Record<string, string[]>; libraries?: Set<string>; systemLanguage?: string | null;
  } = {},
) {
  return derive(
    { id: 'clone', ...request },
    source(opts.src),
    opts.cfg ?? config(),
    opts.inspection ?? noInspection,
    opts.rootsWithoutTree ?? [],
    opts.parts ?? [],
    opts.partsWithoutTree ?? [],
    opts.subsystems ?? [],
    opts.profileDepths ?? {},
    opts.implementationIds ?? ['a_impl', 'b_impl'],
    opts.partSpecsDirs ?? {},
    opts.implementationReaches ?? {},
    opts.libraries ?? new Set<string>(),
    opts.systemLanguage ?? null,
  );
}

describe('derive — refusals', () => {
  it('refuses an id outside the grammar and the source\'s own id', () => {
    expect(() => plan({ id: 'Bad Id' })).toThrow(/invalid-id/);
    expect(() => plan({ id: 'src' })).toThrow(/id-taken/);
  });

  it('refuses a missing destination parent', () => {
    expect(() => plan({}, { src: { destinationParentExists: false } })).toThrow(/destination-parent-missing/);
  });

  it('refuses the source root, a folder inside it and an ancestor of it, segment by segment', () => {
    expect(() => plan({}, { src: { realDestination: ROOT, destination: ROOT } })).toThrow(/destination-in-source/);
    expect(() => plan({}, { src: { realDestination: path.join(ROOT, 'sub') } })).toThrow(/destination-in-source/);
    expect(() => plan({}, { src: { realDestination: path.dirname(ROOT) } })).toThrow(/destination-in-source/);
    // A sibling sharing the root's name as a prefix is not inside it.
    expect(() => plan({}, { src: { realDestination: `${ROOT}2`, destination: `${ROOT}2` } })).not.toThrow();
  });

  it('refuses a tree the export would refuse: a skipped mount, a root without a .wai, a specsDir outside .wai', () => {
    const skipped: ChainedRootsInspection = { roots: [], parts: [], skipped: [{ mount: 'm', alias: 'm', form: 'members', projectPath: '../m', reason: 'escapes' }] };
    expect(() => plan({}, { inspection: skipped })).toThrow(/unpackable-tree.*m \(escapes\)/);
    expect(() => plan({}, { inspection: { roots: ['x'], parts: [], skipped: [] }, rootsWithoutTree: ['x'] })).toThrow(/x \(no-spec-tree\)/);
    expect(() => plan({}, { cfg: config({ paths: { specsDir: 'specs' } }) })).toThrow(/paths\.specsDir "specs" lies outside \.wai/);
    expect(() => plan({}, { cfg: config({ paths: { specsDir: '.wai/design' } }) })).not.toThrow();
  });
});

describe('derive — depth', () => {
  it('drops every implementation at interfaces and none at implementations', () => {
    expect(plan({ depth: 'interfaces' }).droppedImplementations).toEqual(['a_impl', 'b_impl']);
    expect(plan().droppedImplementations).toEqual([]);
    expect(plan().config.designDepth).toBeNull();
  });

  it('sets rules.designDepth to interfaces only when the project is deeper', () => {
    expect(plan({ depth: 'interfaces' }).config.designDepth).toBe('interfaces');
    expect(plan({ depth: 'interfaces' }, { cfg: config({ rules: { designDepth: 'components' } }) }).config.designDepth).toBeNull();
    expect(plan({ depth: 'interfaces' }, { cfg: config({ rules: { designDepth: 'interfaces' } }) }).config.designDepth).toBeNull();
    // The project type's profile depth is the project's effective depth.
    expect(plan({ depth: 'interfaces' }, { profileDepths: { backend: 'components' } }).config.designDepth).toBeNull();
  });

  it('never deepens an L1: one at components through its profile keeps components', () => {
    const p = plan({ depth: 'interfaces' }, {
      subsystems: [subsystem('shallow', { profile: 'thin' }), subsystem('deep'), subsystem('own', { designDepth: 'implementations' }), subsystem('pinned', { designDepth: 'components' })],
      profileDepths: { thin: 'components' },
    });
    // rules.designDepth (interfaces) now outranks the profile: the L1 is pinned at its own components.
    expect(p.subsystemDepths).toEqual({ shallow: 'components', own: 'interfaces' });
  });

  it('changes no depth at implementations', () => {
    expect(plan({}, { subsystems: [subsystem('own', { designDepth: 'implementations' })] }).subsystemDepths).toEqual({});
  });
});

describe('derive — members, parts and relocations', () => {
  const memberCfg = config({
    members: { inner: 'members/inner', sib: '../sib-project', part: '../sib-part', vendor: 'vendor/parts' },
    externals: { lib: { source: '../libs/lib' }, inwai: { source: './.wai/vendored/lib' } },
    extensions: { packs: ['./packs/x.yaml', '.wai/packs/y.yaml', 'some-module', { name: 'sel' }] },
    catalogue: 'catalogue',
  });
  const parts: ScannedPart[] = [
    { alias: 'part', storage: 'path', directory: path.resolve(ROOT, '../sib-part'), partOf: { project: 'src' }, subsystems: [], specIds: [], availability: 'live' },
    { alias: 'vendor', storage: 'contained', directory: path.join(ROOT, 'vendor/parts'), partOf: null, subsystems: [], specIds: [], availability: 'live' },
  ];
  const inspection: ChainedRootsInspection = { roots: ['members/inner'], skipped: [], parts: ['vendor/parts'] };

  it('leaves a contained project member out, pointed at the source\'s member folder', () => {
    const p = plan({}, { cfg: memberCfg, parts, inspection });
    expect(p.leftOutRoots).toEqual(['members/inner']);
    expect(p.config.members).toContainEqual({ alias: 'inner', from: 'members/inner', to: '../src/members/inner' });
  });

  it('copies a non-contained part in at <alias>, and leaves contained parts alone', () => {
    const p = plan({}, { cfg: memberCfg, parts, inspection });
    expect(p.copiedParts).toEqual([{ alias: 'part', from: path.resolve(ROOT, '../sib-part'), to: 'part' }]);
    expect(p.config.members).toContainEqual({ alias: 'part', from: '../sib-part', to: 'part' });
    expect(p.config.members.find((m) => m.alias === 'vendor')).toBeUndefined();
  });

  it('rewrites each relative location outside a carried .wai from the destination, and keeps one inside', () => {
    const p = plan({}, { cfg: memberCfg, parts, inspection });
    // A sibling beside both the source and the destination reads the same from either: nothing to write.
    expect(p.config.members.find((m) => m.alias === 'sib')).toBeUndefined();
    expect(p.config.externals).toEqual([]);
    expect(p.config.packPaths).toEqual([{ alias: './packs/x.yaml', from: './packs/x.yaml', to: '../src/packs/x.yaml' }]);
    expect(p.config.catalogue).toBe('../src/catalogue');
  });

  it('rewrites a sibling location when the destination sits elsewhere', () => {
    const deeper = path.resolve('/work/out/clone');
    const p = plan({}, { cfg: memberCfg, parts, inspection, src: { destination: deeper, realDestination: deeper } });
    expect(p.config.members).toContainEqual({ alias: 'sib', from: '../sib-project', to: '../../sib-project' });
    expect(p.config.externals).toContainEqual({ alias: 'lib', from: '../libs/lib', to: '../../libs/lib' });
    expect(p.config.externals.find((e) => e.alias === 'inwai')).toBeUndefined();
  });

  it('refuses a part it cannot copy, and a taken <alias> path', () => {
    const unavailable: ScannedPart = { ...parts[0], availability: 'unavailable', directory: undefined, reason: 'not fetched' };
    expect(() => plan({}, { cfg: memberCfg, parts: [unavailable, parts[1]], inspection })).toThrow(/part-unavailable: "part"/);
    expect(() => plan({}, { cfg: memberCfg, parts, inspection, partsWithoutTree: ['part'] })).toThrow(/part-without-tree/);
    expect(() => plan({}, { cfg: memberCfg, parts, inspection, partSpecsDirs: { part: path.resolve(ROOT, '../sib-part/specs') } })).toThrow(/part-specs-outside/);
    expect(() => plan({}, { cfg: memberCfg, parts, inspection: { ...inspection, roots: ['part'] } })).toThrow(/part-path-taken/);
  });

  it('refuses a location no relative path from the destination reaches', () => {
    if (process.platform !== 'win32') return;
    const other = 'D:\\elsewhere\\clone';
    expect(() => plan({}, { cfg: memberCfg, parts, inspection, src: { destination: other, realDestination: other } })).toThrow(/relocation-not-relative/);
  });

  it('compares a taken <alias> path as the file system compares names', () => {
    const taken = () => plan({}, { cfg: memberCfg, parts, inspection: { ...inspection, roots: ['Part'] } });
    if (process.platform === 'win32' || process.platform === 'darwin') expect(taken).toThrow(/part-path-taken: "part"/);
    else expect(taken).not.toThrow();
  });

  it('refuses a location resolving to the destination itself', () => {
    const named = config({ externals: { self: { source: '../clone' } } });
    expect(() => plan({}, { cfg: named })).toThrow('relocation-not-relative — externals "self" (../clone) resolves to the destination itself');
    const catalogued = config({ catalogue: '../clone' });
    expect(() => plan({}, { cfg: catalogued })).toThrow('catalogue "catalogue" (../clone) resolves to the destination itself');
  });

  it('keeps a location as written only inside a carried .wai, never one beneath a left-out project member', () => {
    // vendor/parts is a contained part, but beneath members/inner, which the copy leaves out.
    const nested: ChainedRootsInspection = { roots: ['members/inner'], skipped: [], parts: ['members/inner/vendor'] };
    const cfg = config({ members: { inner: 'members/inner' }, catalogue: 'members/inner/vendor/.wai/catalogue' });
    const p = plan({}, { cfg, inspection: nested });
    expect(p.config.catalogue).toBe('../src/members/inner/vendor/.wai/catalogue');
    // A contained part the copy does carry keeps its location as written.
    const carried = plan({}, { cfg: config({ catalogue: 'vendor/.wai/catalogue' }), inspection: { roots: [], skipped: [], parts: ['vendor'] } });
    expect(carried.config.catalogue).toBeNull();
  });

  it('records clonedFrom and drops linkage and the debt register unless kept', () => {
    const p = plan();
    expect(p.config.clonedFrom).toEqual({ project: 'src', stateId: 'sha256:abc', at: now });
    expect(p.dropLinkage).toBe(true);
    expect(p.config.dropCarriedDebt).toBe(true);
    expect(p.createsDestination).toBe(true);
    const kept = plan({ keepLinkage: true }, { src: { destinationExists: true } });
    expect(kept.dropLinkage).toBe(false);
    expect(kept.config.dropCarriedDebt).toBe(false);
    expect(kept.createsDestination).toBe(false);
  });

  it('drops the allow codes of code findings only when linkage is dropped', () => {
    const codes = new Set(['UNREALIZED_METHOD', 'METHOD_SOURCE_PATH_MISSING']);
    expect([...plan({ codeFindingCodes: codes }).droppedAllowCodes].sort()).toEqual(['METHOD_SOURCE_PATH_MISSING', 'UNREALIZED_METHOD']);
    expect(plan({ codeFindingCodes: codes, keepLinkage: true }).droppedAllowCodes.size).toBe(0);
    expect(plan().droppedAllowCodes.size).toBe(0);
  });
});

describe('derive — the implementations to review', () => {
  const reaches = { b_impl: ['zlib', 'postnl', 'efcore'], a_impl: ['efcore', 'efcore'], c_impl: ['efcore'] };
  const libraries = new Set(['efcore', 'zlib']);

  it('lists each kept implementation reaching a library, with only its libraries, ordered and once each', () => {
    const p = plan({}, { implementationIds: ['b_impl', 'a_impl', 'd_impl'], implementationReaches: reaches, libraries });
    expect(p.implementationsToReview).toEqual({ a_impl: ['efcore'], b_impl: ['efcore', 'zlib'] });
    expect(Object.keys(p.implementationsToReview)).toEqual(['a_impl', 'b_impl']);
  });

  it('never lists an implementation that reaches no library, nor one outside implementationIds', () => {
    const p = plan({}, { implementationIds: ['b_impl'], implementationReaches: { b_impl: ['postnl', 'unknown'], c_impl: ['efcore'] }, libraries });
    expect(p.implementationsToReview).toEqual({});
  });

  it('is empty at depth interfaces and when linkage is kept', () => {
    const opts = { implementationIds: ['a_impl', 'b_impl'], implementationReaches: reaches, libraries };
    expect(plan({ depth: 'interfaces' }, opts).implementationsToReview).toEqual({});
    expect(plan({ keepLinkage: true }, opts).implementationsToReview).toEqual({});
  });
});

describe('derive — the language', () => {
  it('reads a source L0 naming no language, or a blank one, as typescript', () => {
    for (const systemLanguage of [null, '', '  ']) {
      expect(plan({ language: 'TypeScript', keepLinkage: true }, { systemLanguage }).language).toBeNull();
      expect(plan({ language: 'rust' }, { systemLanguage }).language).toBe('rust');
    }
  });
});

// ---------------------------------------------------------------------------
// Clone phase 5: a hosted clone (request.hostedRecords) records no server path.
// A directly declared left-out project member is declared by its hosted record,
// refused without one (a nested member goes with its member and needs none),
// and every location a local clone would rewrite as a path is refused
// (relocation-hosted), naming it only as written.
// ---------------------------------------------------------------------------

describe('derive — hosted records', () => {
  const hosted = (members: Record<string, string> = { 'members/inner': 'inner-rec' }) => ({ hostedRecords: { sourceId: 'src-rec', members } });
  const memberOnly = config({ members: { inner: 'members/inner' } });
  const inspection: ChainedRootsInspection = { roots: ['members/inner', 'members/inner/deep'], skipped: [], parts: [] };

  it('relocates a left-out member to hosted:<its record id>, never a path', () => {
    const p = plan(hosted(), { cfg: memberOnly, inspection });
    expect(p.config.members).toEqual([{ alias: 'inner', from: 'members/inner', to: 'hosted:inner-rec' }]);
    expect(p.leftOutRoots).toEqual(['members/inner', 'members/inner/deep']);
    // The same source without hosted records points at the source's folder.
    expect(plan({}, { cfg: memberOnly, inspection }).config.members).toEqual([{ alias: 'inner', from: 'members/inner', to: '../src/members/inner' }]);
  });

  it('needs no record for a member nested in a left-out member: it goes with its member', () => {
    expect(() => plan(hosted({ 'members/inner': 'inner-rec' }), { cfg: memberOnly, inspection })).not.toThrow();
  });

  it('refuses a directly declared left-out member with no hosted record', () => {
    expect(() => plan(hosted({}), { cfg: memberOnly, inspection })).toThrow(/relocation-hosted — members "inner" \(members\/inner\) has no hosted record/);
  });

  it('refuses every location a local clone would rewrite as a path, naming it as written and no server folder', () => {
    const cases: [ProjectConfig, RegExp][] = [
      [config({ externals: { lib: { source: '../libs/lib' } } }), /externals "lib" \(\.\.\/libs\/lib\) would be recorded as a path/],
      [config({ catalogue: 'catalogue' }), /catalogue "catalogue" \(catalogue\) would be recorded as a path/],
      [config({ extensions: { packs: ['./packs/x.yaml'] } }), /extensions\.packs "\.\/packs\/x\.yaml"/],
      // A sibling path member a local clone keeps as written (it reads the same from either) still records a server path.
      [config({ members: { sib: '../sib-project' } }), /members "sib" \(\.\.\/sib-project\) would be recorded as a path/],
    ];
    for (const [cfg, expected] of cases) {
      let message = '';
      try { plan(hosted({}), { cfg }); } catch (e) { message = (e as Error).message; }
      expect(message).toMatch(/relocation-hosted/);
      expect(message).toMatch(expected);
      expect(message).not.toContain(ROOT);
      expect(message).not.toContain(DEST);
    }
  });

  it('keeps a location inside a carried .wai as written: nothing to rewrite, nothing refused', () => {
    const p = plan(hosted({}), { cfg: config({ externals: { inwai: { source: './.wai/vendored/lib' } }, catalogue: '.wai/catalogue' }) });
    expect(p.config.externals).toEqual([]);
    expect(p.config.catalogue).toBeNull();
  });

  it('leaves a hosted member and an absolute or module location alone', () => {
    const p = plan(hosted({}), { cfg: config({ members: { peer: 'hosted:peer-rec' }, extensions: { packs: ['some-module'] } }) });
    expect(p.config.members).toEqual([]);
    expect(p.config.packPaths).toEqual([]);
  });
});

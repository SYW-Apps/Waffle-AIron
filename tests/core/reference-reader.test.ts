/**
 * reference_reader — gathers the bound project's reference sources through the
 * loader and the inputs facades and asks the pure resolver. The loader and
 * the two data facades are mocked by their contracts; the resolver is pure
 * and runs for real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedExport, ResolvedExportTable } from '../../src/models/exports.js';
import type { ProjectNode, ResolvedExternal } from '../../src/models/project-family.js';
import { SurfaceSnapshotSchema, type InputsLock, type ParentExcerpt, type SurfaceSnapshot } from '../../src/models/specs.js';

const loader = vi.hoisted(() => ({
  graph: vi.fn(),
  resolveProjectExports: vi.fn(),
  loadInterfaceSpecs: vi.fn(),
}));
const inputs = vi.hoisted(() => ({
  readLock: vi.fn(),
  readSnapshot: vi.fn(),
  readExcerpt: vi.fn(),
}));
const surfaces = vi.hoisted(() => ({ listSnapshots: vi.fn() }));

vi.mock('../../src/core/specs.js', () => loader);
vi.mock('../../src/core/externals.js', () => ({ externalsRepository: inputs }));
vi.mock('../../src/core/surface-repository.js', () => ({ surfaceRepository: surfaces }));

const reader = await import('../../src/core/reference-reader.js');

function table(owner: string, entries: Partial<ResolvedExport>[]): ResolvedExportTable {
  return {
    owner, level: 'project', problems: [],
    entries: entries.map((e) => ({ publicName: 'x', kind: 'component', source: 's', via: [], ...e }) as ResolvedExport),
  };
}

function contract(id: string, methods: string[] = ['run'], role?: string) {
  return { id, name: id, component: id, ...(role ? { role } : {}), methods: methods.map((m) => ({ name: m, description: m, signature: `${m}(): void`, returns: 'void' })) };
}

function snapshot(projectName: string, interfaces: ReturnType<typeof contract>[], exportedTypes: { id: string; type: string }[] = [], types: unknown[] = []): SurfaceSnapshot {
  return SurfaceSnapshotSchema.parse({ projectName, projectId: `${projectName}-id`, origin: 'generated', generatedAt: '2026-01-01', interfaces, exportedTypes, types });
}

function external(alias: string, sourceKind: ResolvedExternal['sourceKind'], role: ResolvedExternal['role'] = 'external'): ResolvedExternal {
  return { alias, project: `${alias}-id`, sourceKind, audience: 'instance', role };
}

function node(n: Partial<ProjectNode> = {}): ProjectNode {
  return {
    namespace: '', id: 'shop', idSource: 'declared', hasSystem: true, directory: '/shop', members: [],
    aliases: new Map(), externals: [], imports: [], parts: [], ...n,
  };
}

function lock(aliases: string[], parent?: InputsLock['parent']): InputsLock {
  const externals: InputsLock['externals'] = {};
  for (const a of aliases) externals[a] = { project: `${a}-id`, snapshot: `.wai/externals/${a}.yaml`, digest: 'sha256:1', used: {} };
  return { externals, packs: {}, ...(parent ? { parent } : {}) };
}

const ownTable = table('shop', [{ publicName: 'orders', component: 'order_portal' }]);
const invTable = table('inv', [{ publicName: 'stock', component: 'inv::stock_portal', interface: 'inv::istock', role: 'implement' }]);
const paySnap = snapshot('pay', [contract('billing', ['charge', 'refund'], 'implement'), contract('ledger')], [{ id: 'money', type: 'money' }], [
  { id: 'money', name: 'Money', fields: [] },
  { id: 'receipt', name: 'Receipt', fields: [] },
]);

function bind(n: ProjectNode, l: InputsLock | null, snaps: Record<string, SurfaceSnapshot>, foreign: SurfaceSnapshot[] = []): void {
  loader.graph.mockReturnValue({ nodes: [n] });
  loader.resolveProjectExports.mockImplementation((key?: string) => (key === 'inv' ? invTable : ownTable));
  inputs.readLock.mockReturnValue(l);
  inputs.readSnapshot.mockImplementation((a: string) => snaps[a] ?? null);
  inputs.readExcerpt.mockReturnValue(null);
  surfaces.listSnapshots.mockReturnValue(foreign);
}

const family = (): ProjectNode => node({
  aliases: new Map([['inv', 'inv']]),
  externals: [external('pay', 'git'), external('ref', 'hosted', 'member'), external('loc', 'path')],
  imports: [{ alias: 'pay', section: 'externals', use: ['billing'] }],
  parts: [{ alias: 'web', storage: 'contained', partOf: null, subsystems: [] }],
});

beforeEach(() => vi.clearAllMocks());

describe('reference_reader.pinnedInputs', () => {
  it('decides each git or hosted alias through the resolver: a snapshot counts only with its lock entry', () => {
    bind(family(), lock(['pay']), { pay: paySnap, ref: paySnap });
    const pinned = reader.pinnedInputs();
    expect(pinned.map((p) => [p.alias, p.snapshot !== undefined])).toEqual([['pay', true], ['ref', false]]);
    expect(pinned[1].problem).toContain('never pinned');
    expect(inputs.readSnapshot).not.toHaveBeenCalledWith('loc');
  });

  it('an unreadable lock is the problem of every alias it would have pinned', () => {
    bind(family(), null, { pay: paySnap });
    inputs.readLock.mockImplementation(() => { throw new Error('bad schema'); });
    expect(reader.pinnedInputs().every((p) => p.problem?.includes('bad schema'))).toBe(true);
  });
});

describe('reference_reader.referenceSources', () => {
  it('gathers every alias with its own source, complete', () => {
    bind(family(), lock(['pay']), { pay: paySnap }, [paySnap]);
    const s = reader.referenceSources();
    expect(s).toMatchObject({ ownId: 'shop', ownTable, complete: true, foreign: [paySnap] });
    const by = Object.fromEntries(s.aliases.map((a) => [a.alias, a]));
    expect(by.web).toMatchObject({ part: true, pinnedKind: false });
    expect(by.inv.table).toBe(invTable);
    expect(by.pay).toMatchObject({ pinnedKind: true, uses: ['billing'] });
    expect(by.pay.pin?.snapshot).toBe(paySnap);
    expect(by.ref).toMatchObject({ pinnedKind: true });
    expect(by.loc).toMatchObject({ pinnedKind: false });
    expect(by.loc.table).toBeUndefined();
    expect(Object.fromEntries(s.aliases.map((a) => [a.alias, a.section])))
      .toEqual({ web: 'members', inv: 'members', pay: 'externals', ref: 'members', loc: 'externals' });
    expect(s.excerpt).toBeUndefined();
  });

  it('a part opened alone reads its parent excerpt, counted only with the lock\'s parent entry', () => {
    const excerpt = { project: 'parent-id', digest: 'sha256:2', specs: [] } as unknown as ParentExcerpt;
    bind(node(), lock([], { project: 'parent-id', snapshot: '.wai/externals/parent-id.yaml', digest: 'sha256:2', used: {} }), {});
    inputs.readExcerpt.mockReturnValue(excerpt);
    expect(reader.referenceSources().excerpt).toBe(excerpt);
    expect(inputs.readExcerpt).toHaveBeenCalledWith('parent-id');
  });

  it('no parent entry, no excerpt', () => {
    bind(node(), lock([]), {});
    expect(reader.referenceSources().excerpt).toBeUndefined();
    expect(inputs.readExcerpt).not.toHaveBeenCalled();
  });
});

describe('reference_reader.resolveReference', () => {
  it('answers through the resolver over every source', () => {
    bind(family(), lock(['pay']), { pay: paySnap });
    expect(reader.resolveReference('pay::billing')).toMatchObject({ binding: 'exported', source: 'pinned' });
    expect(reader.resolveReference('inv::stock')).toMatchObject({ binding: 'exported', source: 'live' });
    expect(reader.resolveReference('ref::x')).toMatchObject({ binding: 'unpinned', source: 'none' });
    expect(reader.resolveReference('billing')).toMatchObject({ binding: 'exported', alias: 'pay' });
  });
});

describe('reference_reader.readPinnedSpec', () => {
  it('reads a contract entry or a type from the pin of a declared external', () => {
    bind(family(), lock(['pay']), { pay: paySnap });
    expect(reader.readPinnedSpec(undefined, 'pay::billing')).toMatchObject({ alias: 'pay', project: 'pay-id', kind: 'interface', id: 'billing', file: '.wai/externals/pay.yaml' });
    expect(reader.readPinnedSpec('type', 'pay::money')).toMatchObject({ kind: 'type', id: 'money', spec: { id: 'money' } });
    expect(reader.readPinnedSpec(undefined, 'pay::receipt')).toMatchObject({ kind: 'type', id: 'receipt', carriedBy: [] });
  });

  it('null for a member alias, an unpinned alias, a name the pin lacks, or no `::`', () => {
    bind(family(), lock([]), { pay: paySnap, ref: paySnap });
    expect(reader.readPinnedSpec(undefined, 'pay::billing')).toBeNull();
    bind(family(), lock(['pay', 'ref']), { pay: paySnap, ref: paySnap });
    expect(reader.readPinnedSpec(undefined, 'ref::billing')).toBeNull();
    expect(reader.readPinnedSpec('interface', 'pay::nothing')).toBeNull();
    expect(reader.readPinnedSpec('interface', 'pay::money')).toBeNull();
    expect(reader.readPinnedSpec(undefined, 'billing')).toBeNull();
  });
});

describe('reference_reader.extensionPointMethods', () => {
  it('a live entry exported with role implement: its narrowed contract\'s methods', () => {
    bind(family(), lock(['pay']), { pay: paySnap });
    loader.loadInterfaceSpecs.mockReturnValue([
      { id: 'inv::istock', component: 'inv::stock_portal', methods: [{ name: 'reserve' }] },
      { id: 'inv::other', component: 'inv::stock_portal', methods: [{ name: 'hidden' }] },
    ]);
    expect(reader.extensionPointMethods('inv::stock')).toEqual(['reserve']);
  });

  it('a pinned or foreign entry with role implement: its methods; null otherwise', () => {
    bind(family(), lock(['pay']), { pay: paySnap }, [snapshot('geo', [contract('tiles', ['load'], 'implement')])]);
    expect(reader.extensionPointMethods('pay::billing')).toEqual(['charge', 'refund']);
    expect(reader.extensionPointMethods('pay::ledger')).toBeNull();
    expect(reader.extensionPointMethods('geo::tiles')).toEqual(['load']);
    expect(reader.extensionPointMethods('pay::nothing')).toBeNull();
    expect(reader.extensionPointMethods('billing')).toBeNull();
  });
});

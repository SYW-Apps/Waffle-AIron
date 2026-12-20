/**
 * reference_resolver — the one resolver for `alias::name` and a bare imported
 * name, over the sources its caller gathers. Each test drives one step of the
 * resolution order (own, live, pinned, unpinned, excerpt, foreign) or of pins.
 */
import { describe, expect, it } from 'vitest';
import { pins, resolve, resolveForeign, resolveImport } from '../../src/core/reference-resolver.js';
import type { ResolvedExport, ResolvedExportTable } from '../../src/models/exports.js';
import type { AliasSource, ReferenceSources } from '../../src/models/references.js';
import { InputsLockSchema, SurfaceSnapshotSchema, type PinnedExternal, type SurfaceSnapshot } from '../../src/models/specs.js';

function table(owner: string, entries: Partial<ResolvedExport>[]): ResolvedExportTable {
  return {
    owner, level: 'project', problems: [],
    entries: entries.map((e) => ({ publicName: 'x', kind: 'component', source: 's', via: [], ...e }) as ResolvedExport),
  };
}

function contract(id: string, component = id, methods: string[] = ['run']) {
  return { id, name: id, component, methods: methods.map((m) => ({ name: m, description: m, signature: `${m}(): void`, returns: 'void' })) };
}

function snapshot(projectName: string, interfaces: ReturnType<typeof contract>[], exportedTypes: { id: string; type: string }[] = [], types: { id: string; name: string }[] = []): SurfaceSnapshot {
  return SurfaceSnapshotSchema.parse({ projectName, projectId: `${projectName}-id`, origin: 'generated', generatedAt: '2026-01-01', interfaces, exportedTypes, types });
}

const lockEntry = { project: 'pay-id', snapshot: '.wai/externals/pay.yaml', digest: 'sha256:1', used: {} };

function pinned(alias: string, snap: SurfaceSnapshot, project = 'pay-id'): PinnedExternal {
  return { alias, project, entry: { ...lockEntry, project }, snapshot: snap };
}

function alias(a: Partial<AliasSource> & { alias: string }): AliasSource {
  return { part: false, pinnedKind: false, uses: [], section: 'externals', ...a };
}

function sources(s: Partial<ReferenceSources> = {}): ReferenceSources {
  return {
    ownId: 'shop',
    ownTable: table('shop', [{ publicName: 'orders', kind: 'component', component: 'order_portal' }, { publicName: 'order-id', kind: 'type', typeDef: 'order_id' }]),
    aliases: [], foreign: [], complete: true, ...s,
  };
}

const paySnap = snapshot('pay', [contract('billing')], [{ id: 'money', type: 'money' }], [{ id: 'money', name: 'Money' }]);
const liveTable = table('inv', [{ publicName: 'stock', kind: 'component', component: 'stock_portal', interface: 'istock' }]);

describe('reference_resolver.resolve — own step', () => {
  it('binds an own public name exported, carrying the entry and its canonical target', () => {
    const a = resolve('shop::orders', sources());
    expect(a).toMatchObject({ binding: 'exported', source: 'own', producer: 'shop', publicName: 'orders', target: 'order_portal' });
    expect(a.export?.publicName).toBe('orders');
  });
  it('narrows by kind and compares by nameKey', () => {
    expect(resolve('shop::Order_Id', sources(), 'type')).toMatchObject({ binding: 'exported', target: 'order_id' });
    expect(resolve('shop::order-id', sources(), 'component')).toMatchObject({ binding: 'unexported', source: 'own' });
  });
  it('answers unexported for a name the own table does not hold', () => {
    expect(resolve('shop::nope', sources())).toMatchObject({ binding: 'unexported', source: 'own' });
  });
});

describe('reference_resolver.resolve — a declared alias answers through its own source only', () => {
  it('a part names no namespace: unresolved with the local-id hint', () => {
    const a = resolve('core::orders', sources({ aliases: [alias({ alias: 'core', part: true })] }));
    expect(a).toMatchObject({ binding: 'unresolved', source: 'none' });
    expect(a.hint).toContain('write the local id "orders"');
  });
  it('live: exported with the entry (role and narrowed interface) and target', () => {
    const a = resolve('inv::stock', sources({ aliases: [alias({ alias: 'inv', table: liveTable })] }));
    expect(a).toMatchObject({ binding: 'exported', source: 'live', alias: 'inv', target: 'stock_portal' });
    expect(a.export?.interface).toBe('istock');
  });
  it('live: a name the table lacks is unexported to that local id', () => {
    expect(resolve('inv::ledger', sources({ aliases: [alias({ alias: 'inv', table: liveTable })] })))
      .toMatchObject({ binding: 'unexported', source: 'live', target: 'ledger' });
  });
  it('pinned: a contract entry with the snapshot', () => {
    const a = resolve('pay::billing', sources({ aliases: [alias({ alias: 'pay', pinnedKind: true, pin: pinned('pay', paySnap) })] }));
    expect(a).toMatchObject({ binding: 'exported', source: 'pinned', alias: 'pay', producer: 'pay-id', publicName: 'billing' });
    expect(a.entry?.id).toBe('billing');
    expect(a.snapshot).toBe(paySnap);
  });
  it('pinned: an exported type for kind type, none for kind component', () => {
    const s = sources({ aliases: [alias({ alias: 'pay', pinnedKind: true, pin: pinned('pay', paySnap) })] });
    expect(resolve('pay::money', s, 'type').exportedType?.id).toBe('money');
    expect(resolve('pay::money', s, 'component')).toMatchObject({ binding: 'unexported', source: 'pinned' });
    expect(resolve('pay::money', s).exportedType?.id).toBe('money');
  });
  it('pinned: a name the snapshot lacks is unexported', () => {
    const s = sources({ aliases: [alias({ alias: 'pay', pinnedKind: true, pin: pinned('pay', paySnap) })] });
    expect(resolve('pay::refunds', s)).toMatchObject({ binding: 'unexported', source: 'pinned' });
  });
  it('unpinned: never pinned answers unpinned with the problem, and never a foreign snapshot', () => {
    const foreign = [snapshot('pay', [contract('billing')])];
    const a = resolve('pay::billing', sources({ foreign, aliases: [alias({ alias: 'pay', pinnedKind: true })] }));
    expect(a).toMatchObject({ binding: 'unpinned', source: 'none', alias: 'pay' });
    expect(a.problem).toContain('never pinned');
  });
  it('unpinned: a lock entry whose snapshot is missing carries that problem', () => {
    const pin: PinnedExternal = { alias: 'pay', project: 'pay-id', entry: lockEntry, problem: 'the pinned snapshot x is missing or unreadable' };
    const a = resolve('pay::billing', sources({ aliases: [alias({ alias: 'pay', pinnedKind: true, pin })] }));
    expect(a).toMatchObject({ binding: 'unpinned', source: 'none', producer: 'pay-id', problem: 'the pinned snapshot x is missing or unreadable' });
  });
  it('unpinned at the scan (sources incomplete) binds outside', () => {
    const a = resolve('pay::billing', sources({ complete: false, aliases: [alias({ alias: 'pay', pinnedKind: true })] }));
    expect(a).toMatchObject({ binding: 'outside', source: 'none' });
  });
  it('a `../` member the scan did not reach binds outside', () => {
    expect(resolve('sib::x', sources({ aliases: [alias({ alias: 'sib' })] }))).toMatchObject({ binding: 'outside', source: 'none' });
  });
});

describe('reference_resolver.resolve — foreign step for a head that is no alias', () => {
  it('a provider head reaches only that provider\'s snapshot', () => {
    const foreign = [snapshot('acme', [contract('invoice')]), snapshot('other', [contract('invoice', 'x', ['other'])])];
    const a = resolve('acme::invoice', sources({ foreign }));
    expect(a).toMatchObject({ binding: 'exported', source: 'foreign', alias: 'acme', producer: 'acme-id', publicName: 'invoice' });
  });
  it('an unknown head is unresolved', () => {
    expect(resolve('nobody::invoice', sources())).toMatchObject({ binding: 'unresolved', source: 'none' });
  });
});

describe('reference_resolver.resolveImport', () => {
  const live = alias({ alias: 'inv', table: liveTable, uses: ['stock'] });
  it('one explicit supplier binds exported through its alias (live)', () => {
    const a = resolve('stock', sources({ aliases: [live] }));
    expect(a).toMatchObject({ binding: 'exported', source: 'live', alias: 'inv', publicName: 'stock' });
  });
  it('one supplier binds exported through its pin', () => {
    const a = resolveImport('Billing', sources({ aliases: [alias({ alias: 'pay', pinnedKind: true, pin: pinned('pay', paySnap), uses: ['*'] })] }));
    expect(a).toMatchObject({ binding: 'exported', source: 'pinned', alias: 'pay', publicName: 'billing' });
    expect(a.entry?.id).toBe('billing');
  });
  it('an explicit supplier beats a `*` one', () => {
    const star = alias({ alias: 'inv2', table: table('inv2', [{ publicName: 'stock', component: 'other' }]), uses: ['*'] });
    expect(resolveImport('stock', sources({ aliases: [star, live] }))).toMatchObject({ binding: 'exported', alias: 'inv' });
  });
  it('two `*` suppliers and no explicit one are ambiguous', () => {
    const a1 = alias({ alias: 'a1', table: table('a1', [{ publicName: 'stock', component: 'x' }]), uses: ['*'] });
    const a2 = alias({ alias: 'a2', table: table('a2', [{ publicName: 'stock', component: 'y' }]), uses: ['*'] });
    expect(resolveImport('stock', sources({ aliases: [a1, a2] }))).toMatchObject({ binding: 'ambiguous', source: 'none', providers: ['a1', 'a2'] });
  });
  it('a supplier is looked up in its own source only, narrowed by kind', () => {
    expect(resolveImport('stock', sources({ aliases: [live] }), 'type')).toMatchObject({ binding: 'unresolved' });
  });
  it('none held while an import names an unpinned pinned-kind alias: unpinned, never foreign', () => {
    const foreign = [snapshot('acme', [contract('billing')])];
    const a = resolveImport('billing', sources({ foreign, aliases: [alias({ alias: 'pay', pinnedKind: true, uses: ['billing'] })] }));
    expect(a).toMatchObject({ binding: 'unpinned', source: 'none', alias: 'pay' });
    expect(a.problem).toContain('never pinned');
  });
  it('the same at the scan is outside', () => {
    const a = resolveImport('billing', sources({ complete: false, aliases: [alias({ alias: 'pay', pinnedKind: true, uses: ['*'] })] }));
    expect(a).toMatchObject({ binding: 'outside', source: 'none' });
  });
  it('a part opened alone binds local to its parent excerpt\'s spec', () => {
    const excerpt = { project: 'parent', rules: {}, packs: [], digest: 'sha256:e', specs: [{ id: 'ledger_store', kind: 'component' }] };
    const a = resolveImport('ledger_store', sources({ excerpt }));
    expect(a).toMatchObject({ binding: 'local', source: 'excerpt', producer: 'parent', parentSpec: { id: 'ledger_store', kind: 'component' } });
  });
  it('a bare name reaches foreign contracts only, never types', () => {
    const foreign = [snapshot('acme', [contract('invoice')], [{ id: 'amount', type: 'amount' }])];
    expect(resolveImport('invoice', sources({ foreign }))).toMatchObject({ binding: 'exported', source: 'foreign', alias: 'acme' });
    expect(resolveImport('amount', sources({ foreign }), 'type')).toMatchObject({ binding: 'unresolved', source: 'none' });
  });
  it('an unresolved bare name carries the hint of an alias exporting it without importing it', () => {
    const a = resolveImport('stock', sources({ aliases: [alias({ alias: 'inv', table: liveTable })] }));
    expect(a.binding).toBe('unresolved');
    expect(a.hint).toBe('externals.inv.use: [stock]');
  });
  it('the hint names the `use` line under the alias section', () => {
    const member = alias({ alias: 'inv', table: liveTable, section: 'members' });
    expect(resolveImport('Stock', sources({ aliases: [member] })).hint).toBe('members.inv.use: [stock]');
  });
  it('an explicit import whose source is not held beats a `*` holder: unpinned through the explicit alias', () => {
    const star = alias({ alias: 'inv', table: liveTable, uses: ['*'] });
    const pay = alias({ alias: 'pay', pinnedKind: true, uses: ['stock'] });
    const a = resolveImport('stock', sources({ aliases: [star, pay] }));
    expect(a).toMatchObject({ binding: 'unpinned', source: 'none', alias: 'pay' });
    expect(a.problem).toContain('never pinned');
  });
  it('an explicit import that does not hold the name is not passed over for a `*` holder', () => {
    const star = alias({ alias: 'inv', table: liveTable, uses: ['*'] });
    const other = alias({ alias: 'oth', table: table('oth', []), uses: ['stock'] });
    expect(resolveImport('stock', sources({ aliases: [star, other] }))).toMatchObject({ binding: 'unresolved', source: 'none' });
  });
  it('a held `*` holder wins over an unheld `*` importer', () => {
    const star = alias({ alias: 'inv', table: liveTable, uses: ['*'] });
    const pay = alias({ alias: 'pay', pinnedKind: true, uses: ['*'] });
    expect(resolveImport('stock', sources({ aliases: [pay, star] }))).toMatchObject({ binding: 'exported', source: 'live', alias: 'inv' });
  });
  it('a bare type no import supplies is unresolved, never a foreign snapshot contract of that name', () => {
    const foreign = [snapshot('acme', [contract('invoice')])];
    expect(resolveImport('invoice', sources({ foreign }), 'type')).toEqual({ ref: 'invoice', binding: 'unresolved', source: 'none' });
  });
  it('a bare type no import supplies carries the hint of an alias exporting the type', () => {
    const pay = alias({ alias: 'pay', pinnedKind: true, pin: pinned('pay', paySnap) });
    expect(resolveImport('money', sources({ aliases: [pay] }), 'type')).toMatchObject({ binding: 'unresolved', hint: 'externals.pay.use: [money]' });
  });
});

describe('reference_resolver.resolveForeign', () => {
  it('agreeing contracts of several providers answer exported', () => {
    const foreign = [snapshot('a', [contract('svc')]), snapshot('b', [contract('svc')])];
    expect(resolveForeign('svc', null, sources({ foreign }))).toMatchObject({ binding: 'exported', source: 'foreign' });
  });
  it('disagreeing providers answer ambiguous', () => {
    const foreign = [snapshot('a', [contract('svc')]), snapshot('b', [contract('svc', 'svc', ['other'])])];
    expect(resolveForeign('svc', null, sources({ foreign }))).toMatchObject({ binding: 'ambiguous', source: 'foreign', providers: ['a', 'b'] });
  });
  it('narrows by kind: a type for kind type', () => {
    const foreign = [snapshot('a', [], [{ id: 'amount', type: 'amount' }], [{ id: 'amount', name: 'Amount' }])];
    expect(resolveForeign('amount', null, sources({ foreign }), 'type').exportedType?.id).toBe('amount');
    expect(resolveForeign('amount', null, sources({ foreign }), 'component').binding).toBe('unresolved');
  });
  it('none answers unresolved', () => {
    expect(resolveForeign('svc', 'a', sources())).toMatchObject({ binding: 'unresolved', source: 'none' });
  });
});

describe('reference_resolver.pins', () => {
  const lock = InputsLockSchema.parse({ externals: { pay: lockEntry, gone: { ...lockEntry, project: 'gone-id' } } });
  it('decides each declared alias in declaration order: held, missing, never', () => {
    const out = pins({ pay: 'pay-decl', gone: 'gone-decl', fresh: 'fresh-decl' }, lock, { pay: paySnap });
    expect(out.map((p) => p.alias)).toEqual(['pay', 'gone', 'fresh']);
    expect(out[0]).toMatchObject({ project: 'pay-id', entry: lockEntry, snapshot: paySnap });
    expect(out[0].problem).toBeUndefined();
    expect(out[1]).toMatchObject({ project: 'gone-id' });
    expect(out[1].problem).toContain('missing or unreadable');
    expect(out[2]).toMatchObject({ project: 'fresh-decl' });
    expect(out[2].problem).toContain('never pinned');
  });
  it('a snapshot file without its lock entry is not a pin', () => {
    const [p] = pins({ pay: 'pay-decl' }, null, { pay: paySnap });
    expect(p.snapshot).toBeUndefined();
    expect(p.problem).toContain('never pinned');
  });
  it('reads the lock and the snapshots as own keys only', () => {
    const [p] = pins({ toString: '' }, InputsLockSchema.parse({}), {});
    expect(p.problem).toContain('never pinned');
  });
});

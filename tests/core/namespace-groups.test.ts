/**
 * Groups as reasoned namespaces for components and subsystems (group_spec.holds):
 * a grouped spec's files live in its group's folder in both layouts, a regroup
 * moves a component's component, contract and implementation (or a subsystem's
 * whole folder) in one write, an ungroup moves them back, a group moves and
 * renames with its members, a non-empty group is never deleted, and every id
 * keeps resolving wherever the files sit.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import {
  saveSystemSpec,
  saveSpec,
  saveComponentSpec,
  saveInterfaceSpec,
  saveImplementationSpec,
  saveGroupSpec,
  loadComponentSpec,
  loadComponentSpecs,
  loadSubsystemSpec,
  loadSubsystemSpecs,
  loadInterfaceSpecs,
  loadImplementationSpecs,
  loadGroupSpecs,
  getComponentPath,
  getInterfacePath,
  getImplementationPath,
  getSubsystemPath,
  invalidateSpecCache,
} from '../../src/core/specs.js';
import { moveSpec, renameSpecId } from '../../src/core/provision.js';
import { deleteSpec, writeSpec } from '../../src/core/authoring.js';
import { misplacedGroupMembers, type GroupSpec } from '../../src/models/specs.js';

const now = '2026-01-01T00:00:00.000Z';

const group = (id: string, holds: GroupSpec['holds'], over: Partial<GroupSpec> = {}): GroupSpec => ({
  kind: 'group', id, name: id, holds,
  intent: `${id} exists so that its members read together and apart from the rest of the system`,
  responsibility: `${id} holds the members that serve one purpose, so a member that does not serve it does not belong`,
  createdAt: now, updatedAt: now, ...over,
});

const subsystem = (id: string, over: Record<string, unknown> = {}): any => ({
  id, name: id, description: `${id} subsystem`, parentSystem: 'shop', publicInterfaces: [], status: 'draft', createdAt: now, updatedAt: now, ...over,
});
const component = (id: string, over: Record<string, unknown> = {}): any => ({
  id, name: id, description: `${id} component`, subsystem: 'billing', componentType: 'Orchestrator', owns: [], dependsOn: [], status: 'draft', createdAt: now, updatedAt: now, ...over,
});
const contract = (comp: string): any => ({
  id: `i${comp}`, name: `I${comp}`, description: `${comp} contract`, component: comp,
  methods: [{ name: 'run', description: 'runs', signature: 'run()', returns: 'void', params: [] }],
  status: 'draft', createdAt: now, updatedAt: now,
});
const implementation = (comp: string): any => ({
  id: `${comp}_impl`, name: `${comp}Impl`, description: `${comp} impl`, contract: `i${comp}`,
  methods: [{ name: 'run', narrative: [{ stepNumber: 1, description: 'runs', type: 'local' }] }],
  status: 'draft', createdAt: now, updatedAt: now,
});

const rel = (proj: string, file: string): string => path.relative(proj, file).replace(/\\/g, '/');

/** Write one spec document by hand (JSON is YAML): the flat-layout fixtures the writers only read. */
const writeDoc = (proj: string, at: string, doc: unknown): void => {
  const file = path.join(proj, at);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
};

/** Both layouts: nested (a folder per subsystem and component) and flat (subsystems/, components/, interfaces/, implementations/). */
describe.each([['nested'], ['flat']] as const)('namespace groups, %s layout', (layout) => {
  const flat = layout === 'flat';
  let proj: string;

  /** Where each file of a component belongs, as a project-relative path. */
  const filesOf = (id: string): string[] => [
    rel(proj, getComponentPath(id)), rel(proj, getInterfacePath(`i${id}`)), rel(proj, getImplementationPath(`${id}_impl`)),
  ];

  const addComponent = (id: string, over: Record<string, unknown> = {}): void => {
    saveComponentSpec(component(id, over));
    saveInterfaceSpec(contract(id));
    saveImplementationSpec(implementation(id));
  };

  beforeEach(() => {
    proj = fs.mkdtempSync(path.join(os.tmpdir(), `wairon-ns-groups-${layout}-`));
    fs.mkdirSync(path.join(proj, '.wai', 'specs'), { recursive: true });
    setProjectRoot(proj);
    saveSystemSpec({ schemaVersion: '1', name: 'shop', vision: 'A shop', boundaries: [], globalRequirements: [], publicInterfaces: [], status: 'draft', createdAt: now, updatedAt: now } as any);
    if (flat) {
      // The flat layout is read from what exists: a subsystem file and one component with its contract and implementation.
      writeDoc(proj, '.wai/specs/subsystems/billing.yaml', subsystem('billing'));
      writeDoc(proj, '.wai/specs/subsystems/ledger.yaml', subsystem('ledger'));
      writeDoc(proj, '.wai/specs/components/seed.yaml', component('seed'));
      writeDoc(proj, '.wai/specs/interfaces/iseed.yaml', contract('seed'));
      writeDoc(proj, '.wai/specs/implementations/seed_impl.yaml', implementation('seed'));
    } else {
      saveSpec('subsystem', subsystem('billing'));
      saveSpec('subsystem', subsystem('ledger'));
    }
    invalidateSpecCache();
  });
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
    fs.rmSync(proj, { recursive: true, force: true });
  });

  it('places a grouped component, its contract and its implementation in the group folder', () => {
    saveGroupSpec(group('invoicing', 'components', { subsystem: 'billing' }));
    addComponent('invoice-writer', { group: 'invoicing' });
    const files = filesOf('invoice-writer');
    if (flat) {
      expect(files).toEqual([
        '.wai/specs/components/invoicing/invoice-writer.yaml',
        '.wai/specs/interfaces/invoicing/iinvoice-writer.yaml',
        '.wai/specs/implementations/invoicing/invoice-writer_impl.yaml',
      ]);
    } else {
      expect(files).toEqual([
        '.wai/specs/billing/invoicing/invoice-writer/.index.yaml',
        '.wai/specs/billing/invoicing/invoice-writer/.interface.yaml',
        '.wai/specs/billing/invoicing/invoice-writer/.implementation.yaml',
      ]);
    }
    for (const f of files) expect(fs.existsSync(path.join(proj, f)), f).toBe(true);
    expect(rel(proj, getComponentPath('invoice-writer'))).toBe(files[0]);
  });

  it('a nested group places its members under the whole chain', () => {
    saveGroupSpec(group('invoicing', 'components', { subsystem: 'billing' }));
    saveGroupSpec(group('pdf', 'components', { subsystem: 'billing', parent: 'invoicing' }));
    addComponent('renderer', { group: 'pdf' });
    expect(filesOf('renderer')[0]).toBe(flat ? '.wai/specs/components/invoicing/pdf/renderer.yaml' : '.wai/specs/billing/invoicing/pdf/renderer/.index.yaml');
    expect(filesOf('renderer')[1]).toBe(flat ? '.wai/specs/interfaces/invoicing/pdf/irenderer.yaml' : '.wai/specs/billing/invoicing/pdf/renderer/.interface.yaml');
  });

  it('a regroup moves the three files in one write, and an ungroup moves them back', () => {
    saveGroupSpec(group('invoicing', 'components', { subsystem: 'billing' }));
    saveGroupSpec(group('payments', 'components', { subsystem: 'billing' }));
    addComponent('gateway', { group: 'invoicing' });
    const inInvoicing = filesOf('gateway');

    saveComponentSpec(component('gateway', { group: 'payments' }));
    invalidateSpecCache();
    const inPayments = filesOf('gateway');
    expect(inPayments.every((f) => f.includes('payments'))).toBe(true);
    for (const f of inPayments) expect(fs.existsSync(path.join(proj, f)), f).toBe(true);
    for (const f of inInvoicing) expect(fs.existsSync(path.join(proj, f)), `${f} left behind`).toBe(false);
    expect(loadComponentSpec('gateway')?.group).toBe('payments');
    expect(loadInterfaceSpecs().some((i) => i.id === 'igateway')).toBe(true);
    expect(loadImplementationSpecs().some((i) => i.id === 'gateway_impl')).toBe(true);

    // Ungroup: the group key is omitted, the files return to where an ungrouped component sits.
    saveComponentSpec(component('gateway'));
    invalidateSpecCache();
    const ungrouped = filesOf('gateway');
    expect(ungrouped.some((f) => f.includes('payments') || f.includes('invoicing'))).toBe(false);
    for (const f of ungrouped) expect(fs.existsSync(path.join(proj, f)), f).toBe(true);
    for (const f of inPayments) expect(fs.existsSync(path.join(proj, f)), `${f} left behind`).toBe(false);
    expect(loadComponentSpec('gateway')?.group).toBeUndefined();
  });

  it("an owned member's files sit with its owner and follow the owner's regroup", () => {
    saveGroupSpec(group('invoicing', 'components', { subsystem: 'billing' }));
    saveGroupSpec(group('payments', 'components', { subsystem: 'billing' }));
    addComponent('ledger_repo', { componentType: 'Repository', owns: ['ledger_store'], group: 'invoicing' });
    addComponent('ledger_store', { componentType: 'Store' });
    const before = filesOf('ledger_store');
    expect(before).toEqual(flat
      ? ['.wai/specs/components/invoicing/ledger_store.yaml', '.wai/specs/interfaces/invoicing/iledger_store.yaml', '.wai/specs/implementations/invoicing/ledger_store_impl.yaml']
      : ['.wai/specs/billing/invoicing/ledger_repo/ledger_store/.index.yaml', '.wai/specs/billing/invoicing/ledger_repo/ledger_store/.interface.yaml', '.wai/specs/billing/invoicing/ledger_repo/ledger_store/.implementation.yaml']);
    for (const f of before) expect(fs.existsSync(path.join(proj, f)), f).toBe(true);

    saveComponentSpec(component('ledger_repo', { componentType: 'Repository', owns: ['ledger_store'], group: 'payments' }));
    invalidateSpecCache();
    const after = filesOf('ledger_store');
    expect(after.every((f) => f.includes('payments')), after.join(', ')).toBe(true);
    for (const f of after) expect(fs.existsSync(path.join(proj, f)), f).toBe(true);
    for (const f of before) expect(fs.existsSync(path.join(proj, f)), `${f} left behind`).toBe(false);
    expect(loadComponentSpec('ledger_store')?.componentType).toBe('Store');
  });

  it('a subsystem regroup moves its whole folder (nested) or its file (flat), and an ungroup moves it back', () => {
    saveGroupSpec(group('domains', 'subsystems'));
    const before = rel(proj, getSubsystemPath('ledger'));
    saveSpec('subsystem', subsystem('ledger', { group: 'domains' }));
    invalidateSpecCache();
    const grouped = rel(proj, getSubsystemPath('ledger'));
    expect(grouped).toBe(flat ? '.wai/specs/subsystems/domains/ledger.yaml' : '.wai/specs/domains/ledger/.index.yaml');
    expect(fs.existsSync(path.join(proj, grouped))).toBe(true);
    expect(fs.existsSync(path.join(proj, before))).toBe(false);
    expect(loadSubsystemSpec('ledger')?.group).toBe('domains');
    if (!flat) {
      // The folder travels whole: a component of the subsystem moves with it.
      addComponent('posting', { subsystem: 'ledger' });
      expect(filesOf('posting')[0]).toBe('.wai/specs/domains/ledger/posting/.index.yaml');
      saveSpec('subsystem', subsystem('ledger'));
      invalidateSpecCache();
      expect(filesOf('posting')[0]).toBe('.wai/specs/ledger/posting/.index.yaml');
    } else {
      saveSpec('subsystem', subsystem('ledger'));
      invalidateSpecCache();
    }
    expect(rel(proj, getSubsystemPath('ledger'))).toBe(before);
    expect(loadSubsystemSpec('ledger')?.group).toBeUndefined();
  });

  it('the loader finds every member wherever it sits, and references keep resolving', () => {
    saveGroupSpec(group('invoicing', 'components', { subsystem: 'billing' }));
    saveGroupSpec(group('domains', 'subsystems'));
    addComponent('store', { group: 'invoicing' });
    addComponent('caller', { dependsOn: ['store'] });
    saveSpec('subsystem', subsystem('ledger', { group: 'domains' }));
    invalidateSpecCache();
    expect(loadComponentSpecs().map((c) => c.id)).toEqual(expect.arrayContaining(['store', 'caller']));
    expect(loadSubsystemSpecs().map((s) => s.id)).toEqual(expect.arrayContaining(['billing', 'ledger']));
    expect(loadGroupSpecs().map((g) => `${g.id}:${g.holds}`).sort()).toEqual(['domains:subsystems', 'invoicing:components']);
    expect(loadComponentSpec('caller')?.dependsOn).toEqual(['store']);
    // A regroup is never a rename: the caller still names the same id.
    saveComponentSpec(component('store'));
    invalidateSpecCache();
    expect(loadComponentSpec('store')).not.toBeNull();
    expect(loadComponentSpec('caller')?.dependsOn).toEqual(['store']);
  });

  it('refuses to delete a group while a member or a child group names it', () => {
    saveGroupSpec(group('invoicing', 'components', { subsystem: 'billing' }));
    saveGroupSpec(group('pdf', 'components', { subsystem: 'billing', parent: 'invoicing' }));
    addComponent('renderer', { group: 'pdf' });
    expect(() => deleteSpec('group', 'pdf')).toThrow(/renderer/);
    expect(() => deleteSpec('group', 'invoicing')).toThrow(/pdf/);
    saveComponentSpec(component('renderer'));
    invalidateSpecCache();
    expect(deleteSpec('group', 'pdf').deleted).toBe(true);
    expect(deleteSpec('group', 'invoicing').deleted).toBe(true);
    expect(loadGroupSpecs()).toEqual([]);
  });

  it('refuses a component whose group is unknown, holds another kind or is homed in another subsystem', () => {
    saveGroupSpec(group('shapes', 'types'));
    saveGroupSpec(group('ledger-things', 'components', { subsystem: 'ledger' }));
    const write = (g: string): void => {
      writeSpec({ kind: 'component', spec: component('stray', { group: g }) as any, fields: ['id', 'name', 'description', 'subsystem', 'group', 'componentType', 'owns', 'dependsOn'] });
    };
    expect(() => write('ghost')).toThrow(/unknown-group/);
    expect(() => write('shapes')).toThrow(/group-holds-mismatch/);
    expect(() => write('ledger-things')).toThrow(/group-holds-mismatch/);
    expect(loadComponentSpec('stray')).toBeNull();
    expect(() => writeSpec({ kind: 'subsystem', spec: subsystem('stray-sub', { group: 'shapes' }) as any, fields: ['id', 'name', 'description', 'group'] })).toThrow(/group-holds-mismatch/);
  });

  it('refuses to move a components group to another subsystem: each component crosses on its own', () => {
    saveGroupSpec(group('invoicing', 'components', { subsystem: 'billing' }));
    addComponent('gateway', { group: 'invoicing' });
    const before = filesOf('gateway');
    expect(() => moveSpec('group', 'invoicing', 'ledger', true)).toThrow(/group-home/);
    expect(() => moveSpec('group', 'invoicing', 'ledger')).toThrow(/sdd_move_spec kind component/);
    invalidateSpecCache();
    expect(loadGroupSpecs().find((g) => g.id === 'invoicing')?.subsystem).toBe('billing');
    expect(loadComponentSpec('gateway')).toMatchObject({ subsystem: 'billing', group: 'invoicing' });
    expect(filesOf('gateway')).toEqual(before);
    expect(() => moveSpec('group', 'invoicing', undefined)).toThrow(/homed in a subsystem/);
  });

  it('refuses a group whose id is a folder name the spec tree reserves', () => {
    for (const id of ['types', 'Components', 'interfaces']) {
      expect(() => writeSpec({ kind: 'group', spec: group(id, 'components', { subsystem: 'billing' }) as any, fields: ['id', 'name', 'holds', 'subsystem', 'intent', 'responsibility'] })).toThrow(/reserves/);
    }
  });

  it('renaming a components group renames its folders and retargets its members; ids stay', () => {
    saveGroupSpec(group('invoicing', 'components', { subsystem: 'billing' }));
    saveGroupSpec(group('pdf', 'components', { subsystem: 'billing', parent: 'invoicing' }));
    addComponent('gateway', { group: 'invoicing' });
    addComponent('renderer', { group: 'pdf' });
    const dry = renameSpecId('group', 'invoicing', 'bills', true);
    expect(dry.rewritten.sort()).toEqual(['gateway', 'pdf']);
    const done = renameSpecId('group', 'invoicing', 'bills');
    expect(done.rewritten.sort()).toEqual(['gateway', 'pdf']);
    invalidateSpecCache();
    expect(loadComponentSpec('gateway')?.group).toBe('bills');
    expect(loadGroupSpecs().find((g) => g.id === 'pdf')?.parent).toBe('bills');
    expect(filesOf('gateway').every((f) => f.includes('/bills/'))).toBe(true);
    expect(filesOf('renderer').every((f) => f.includes('/bills/pdf/'))).toBe(true);
    for (const f of [...filesOf('gateway'), ...filesOf('renderer')]) expect(fs.existsSync(path.join(proj, f)), f).toBe(true);
    expect(fs.existsSync(path.join(proj, '.wai/specs/interfaces/invoicing'))).toBe(false);
  });

  it('a subsystems group renames and moves with its subsystems', () => {
    saveGroupSpec(group('domains', 'subsystems'));
    saveGroupSpec(group('core', 'subsystems'));
    saveSpec('subsystem', subsystem('ledger', { group: 'domains' }));
    invalidateSpecCache();
    renameSpecId('group', 'domains', 'areas');
    invalidateSpecCache();
    expect(loadSubsystemSpec('ledger')?.group).toBe('areas');
    expect(rel(proj, getSubsystemPath('ledger'))).toBe(flat ? '.wai/specs/subsystems/areas/ledger.yaml' : '.wai/specs/areas/ledger/.index.yaml');
    moveSpec('group', 'areas', undefined, false, 'core');
    invalidateSpecCache();
    expect(rel(proj, getSubsystemPath('ledger'))).toBe(flat ? '.wai/specs/subsystems/core/areas/ledger.yaml' : '.wai/specs/core/areas/ledger/.index.yaml');
    expect(fs.existsSync(getSubsystemPath('ledger'))).toBe(true);
    expect(loadSubsystemSpec('ledger')?.group).toBe('areas');
  });
});

describe('GROUP_MISPLACED judges an owned member by its owner (integrity_rules.groups step 9)', () => {
  const input = (memberFile: string) => ({
    groups: [group('invoicing', 'components', { subsystem: 'billing' })],
    groupFiles: { invoicing: 'p/.wai/specs/components/invoicing/.index.yaml' },
    subsystems: [],
    components: [{ id: 'repo', group: 'invoicing', subsystem: 'billing', owns: ['store'] }, { id: 'store', subsystem: 'billing', owns: [] }],
    interfaces: [], implementations: [], subsystemFiles: {},
    componentFiles: { repo: 'p/.wai/specs/components/invoicing/repo.yaml', store: memberFile },
    interfaceFiles: {}, implementationFiles: {},
  });
  it('flat: a member outside its owner\'s group folder is misplaced; one beside its owner is not', () => {
    expect(misplacedGroupMembers(input('p/.wai/specs/components/store.yaml')).map((m) => [m.id, m.expectedDir])).toEqual([['store', 'p/.wai/specs/components/invoicing']]);
    expect(misplacedGroupMembers(input('p/.wai/specs/components/invoicing/store.yaml'))).toEqual([]);
  });
  it('a member naming its own group still sits with an ungrouped owner; nested, inside the owner\'s folder', () => {
    const base = input('p/.wai/specs/components/invoicing/store.yaml');
    const ungroupedOwner = {
      ...base,
      components: [{ id: 'repo', subsystem: 'billing', owns: ['store'] }, { id: 'store', group: 'invoicing', subsystem: 'billing', owns: [] }],
      componentFiles: { repo: 'p/.wai/specs/components/repo.yaml', store: 'p/.wai/specs/components/invoicing/store.yaml' },
    };
    expect(misplacedGroupMembers(ungroupedOwner).map((m) => [m.id, m.expectedDir])).toEqual([['store', 'p/.wai/specs/components']]);
    const nested = {
      ...base,
      groupFiles: { invoicing: 'p/.wai/specs/billing/invoicing/.index.yaml' },
      subsystemFiles: { billing: 'p/.wai/specs/billing/.index.yaml' },
      componentFiles: { repo: 'p/.wai/specs/billing/invoicing/repo/.index.yaml', store: 'p/.wai/specs/billing/store/.index.yaml' },
    };
    expect(misplacedGroupMembers(nested).map((m) => [m.id, m.expectedDir])).toEqual([['store', 'p/.wai/specs/billing/invoicing/repo/store']]);
  });
});

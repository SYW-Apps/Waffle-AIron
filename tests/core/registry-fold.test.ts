import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot, listFilesRecursive } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';

// A spec file whose removal fails on demand, to prove a failed write leaves the tree as it stood.
const failing = vi.hoisted(() => ({ removal: undefined as RegExp | undefined }));
vi.mock('../../src/utils/fs.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/utils/fs.js')>();
  return {
    ...original,
    removeFile: (file: string) => {
      if (failing.removal?.test(file)) throw new Error(`EIO: disk failure removing ${file}`);
      return original.removeFile(file);
    },
  };
});

import { foldWriteRegistries } from '../../src/core/registry-fold.js';
import { validateProject } from '../../src/core/validation.js';
import { readYamlFile, writeYamlFile } from '../../src/utils/yaml.js';

// ---------------------------------------------------------------------------
// core_orchestrator.foldWriteRegistries — the 7.0 retirement of the Registry
// as a write path. Each write-path Registry folds into its Store whole (its
// methods with narratives and code linkage, every reference retargeted, its
// specs deleted) or is refused whole with why; a plan writes nothing, and a
// second applied run folds nothing.
// ---------------------------------------------------------------------------

const now = new Date().toISOString();
const roots: string[] = [];

afterEach(() => {
  setProjectRoot(null as never);
  invalidateSpecCache();
  failing.removal = undefined;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const comp = (id: string, componentType: string, over: Record<string, unknown> = {}) => ({
  id, name: id, description: `the ${id}`, subsystem: 'billing', componentType, owns: [], dependsOn: [], createdAt: now, updatedAt: now, ...over,
});
const intf = (id: string, component: string, methods: string[]) => ({
  id, name: id, description: 'd', component, createdAt: now, updatedAt: now,
  methods: methods.map((name) => ({ name, description: `${name} an invoice`, signature: `${name}(invoice: string): void`, returns: 'void', params: [{ name: 'invoice', type: 'string' }] })),
});
const impl = (id: string, contract: string, sourcePath: string, methods: { name: string; steps?: Record<string, unknown>[]; symbol?: string }[]) => ({
  id, name: id, description: 'd', contract, sourcePath, createdAt: now, updatedAt: now,
  methods: methods.map(({ name, steps = [{ type: 'local' }], symbol }) => ({
    name, ...(symbol ? { symbol } : {}),
    narrative: steps.map((step, i) => ({ stepNumber: i + 1, description: `${step.type} step ${i + 1}`, ...step })),
  })),
});

/**
 * A billing subsystem: the invoice Repository owns its Store, a write-path
 * Registry that validates through pure tax rules, and an Index; a refund
 * Repository's Registry declares a method its Store already declares; a
 * dunning Registry depends on a workflow Orchestrator; a Supervisor keeps a
 * handle directory of its collectors. The billing workflow writes through the
 * invoice Repository facade, which forwards to the Registry.
 */
function billing(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-fold-'));
  roots.push(root);
  const specs = path.join(root, '.wai', 'specs');
  fs.mkdirSync(specs, { recursive: true });
  writeYamlFile(path.join(root, '.wai', 'project.yaml'), {
    schemaVersion: '1.0.0', name: 'billing-sys', targets: [], rules: {}, extensions: { packs: [], useGlobalPacks: false }, createdAt: now, updatedAt: now,
  });
  const write = (rel: string, content: object): void => writeYamlFile(path.join(specs, ...rel.split('/')), content);
  write('.index.yaml', { schemaVersion: '1.0.0', name: 'billing-sys', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  write('subsystems/billing.yaml', { id: 'billing', name: 'billing', description: 'billing', parentSystem: 'billing-sys', publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now });

  // The invoice Repository: Store, write-path Registry, Index.
  write('components/invoice_repository.yaml', comp('invoice_repository', 'Repository', { owns: ['invoice_store', 'invoice_registry', 'invoice_index'] }));
  write('interfaces/iinvoice_repository.yaml', intf('iinvoice_repository', 'invoice_repository', ['issue', 'find']));
  write('implementations/invoice_repository_impl.yaml', impl('invoice_repository_impl', 'iinvoice_repository', 'src/invoices.ts', [
    { name: 'issue', steps: [{ type: 'call', targetComponent: 'invoice_registry', targetMethod: 'issue' }] },
    { name: 'find', steps: [{ type: 'call', targetComponent: 'invoice_index', targetMethod: 'find' }] },
  ]));
  write('components/invoice_store.yaml', comp('invoice_store', 'Store', { durability: 'durable' }));
  write('interfaces/iinvoice_store.yaml', intf('iinvoice_store', 'invoice_store', ['put', 'list']));
  write('implementations/invoice_store_impl.yaml', impl('invoice_store_impl', 'iinvoice_store', 'src/invoice-store.ts', [{ name: 'put' }, { name: 'list' }]));
  write('components/invoice_registry.yaml', comp('invoice_registry', 'Registry', {
    dependsOn: ['invoice_store', 'tax_rules'],
    lint: { allow: [{ code: 'UNUSED_COMPONENT', reason: 'kept for the fold test' }] },
  }));
  write('interfaces/iinvoice_registry.yaml', intf('iinvoice_registry', 'invoice_registry', ['issue']));
  write('implementations/invoice_registry_impl.yaml', {
    ...impl('invoice_registry_impl', 'iinvoice_registry', 'src/invoices.ts', [
      { name: 'issue', symbol: 'registryIssue', steps: [
        { type: 'call', targetComponent: 'tax_rules', targetMethod: 'check' },
        { type: 'call', targetComponent: 'invoice_store', targetMethod: 'put' },
      ] },
    ]),
    injectedParams: ['dataDir'],
    simPath: 'tests/invoices.sim.test.ts',
  });
  write('components/invoice_index.yaml', comp('invoice_index', 'Index', { dependsOn: ['invoice_store'] }));
  write('interfaces/iinvoice_index.yaml', intf('iinvoice_index', 'invoice_index', ['find']));
  write('implementations/invoice_index_impl.yaml', impl('invoice_index_impl', 'iinvoice_index', 'src/invoices.ts', [
    { name: 'find', steps: [{ type: 'call', targetComponent: 'invoice_store', targetMethod: 'list' }] },
  ]));
  write('components/tax_rules.yaml', comp('tax_rules', 'Orchestrator', { dependencyClass: 'pure' }));
  write('interfaces/itax_rules.yaml', intf('itax_rules', 'tax_rules', ['check']));
  write('implementations/tax_rules_impl.yaml', impl('tax_rules_impl', 'itax_rules', 'src/tax.ts', [{ name: 'check' }]));

  // The workflow: writes through the facade, and an allow sited at the Registry.
  write('components/billing_workflow.yaml', comp('billing_workflow', 'Orchestrator', {
    dependsOn: ['invoice_repository', 'refund_repository'],
    lint: { allow: [{ code: 'EXCESSIVE_DEPENDENCIES', at: 'invoice_registry', reason: 'sited at the registry for the fold test' }] },
  }));
  write('interfaces/ibilling_workflow.yaml', intf('ibilling_workflow', 'billing_workflow', ['bill']));
  write('implementations/billing_workflow_impl.yaml', impl('billing_workflow_impl', 'ibilling_workflow', 'src/billing.ts', [
    { name: 'bill', steps: [
      { type: 'call', targetComponent: 'invoice_repository', targetMethod: 'issue' },
      { type: 'call', targetComponent: 'refund_repository', targetMethod: 'put' },
    ] },
  ]));

  // The refund Repository: its Registry's `put` clashes with its Store's.
  write('components/refund_repository.yaml', comp('refund_repository', 'Repository', { owns: ['refund_store', 'refund_registry'] }));
  write('interfaces/irefund_repository.yaml', intf('irefund_repository', 'refund_repository', ['put']));
  write('implementations/refund_repository_impl.yaml', impl('refund_repository_impl', 'irefund_repository', 'src/refunds.ts', [
    { name: 'put', steps: [{ type: 'call', targetComponent: 'refund_registry', targetMethod: 'put' }] },
  ]));
  write('components/refund_store.yaml', comp('refund_store', 'Store', { durability: 'durable' }));
  write('interfaces/irefund_store.yaml', intf('irefund_store', 'refund_store', ['put']));
  write('implementations/refund_store_impl.yaml', impl('refund_store_impl', 'irefund_store', 'src/refunds.ts', [{ name: 'put' }]));
  write('components/refund_registry.yaml', comp('refund_registry', 'Registry', { dependsOn: ['refund_store'] }));
  write('interfaces/irefund_registry.yaml', intf('irefund_registry', 'refund_registry', ['put']));
  write('implementations/refund_registry_impl.yaml', impl('refund_registry_impl', 'irefund_registry', 'src/refunds.ts', [
    { name: 'put', steps: [{ type: 'call', targetComponent: 'refund_store', targetMethod: 'put' }] },
  ]));

  // A Registry that drives workflow: a dependency no Store may hold.
  write('components/dunning_store.yaml', comp('dunning_store', 'Store', { durability: 'durable' }));
  write('components/dunning_registry.yaml', comp('dunning_registry', 'Registry', { dependsOn: ['dunning_store', 'billing_workflow'] }));

  // A Supervisor's handle directory holding its handles itself: a Registry, but no write path.
  write('components/collector_supervisor.yaml', comp('collector_supervisor', 'Supervisor', { owns: ['collector_registry'] }));
  write('components/collector_registry.yaml', comp('collector_registry', 'Registry'));
  setProjectRoot(root);
  invalidateSpecCache();
  return root;
}

/** Every spec file under the tree with its content, to prove a plan writes nothing. */
function snapshot(root: string): Record<string, string> {
  return Object.fromEntries(listFilesRecursive(path.join(root, '.wai', 'specs'), '.yaml').map((f) => [f, fs.readFileSync(f, 'utf8')]));
}
/** The stored spec with this id, found by content. */
function stored(root: string, id: string): any {
  return listFilesRecursive(path.join(root, '.wai', 'specs'), '.yaml').map((f) => readYamlFile(f) as any).find((s) => s?.id === id);
}

describe('foldWriteRegistries', () => {
  it('plans without writing: the write path folds into its Store, the others are refused with why', () => {
    const root = billing();
    const before = snapshot(root);
    const plan = foldWriteRegistries(false);
    expect(plan.applied).toBe(false);
    expect(plan.folded.map((f) => [f.registry, f.store, f.methods])).toEqual([['invoice_registry', 'invoice_store', ['issue']]]);
    expect(plan.folded[0].joined).toEqual(['tax_rules']);
    expect(plan.folded[0].deleted).toEqual(['component invoice_registry', 'interface iinvoice_registry', 'implementation invoice_registry_impl']);
    expect(plan.refused).toHaveLength(2);
    expect(plan.refused.find((r) => r.startsWith('dunning_registry:'))).toMatch(/billing_workflow.*which a Store may not hold/);
    expect(plan.refused.find((r) => r.startsWith('refund_registry:'))).toMatch(/"refund_store" already declares "put"/);
    // The Supervisor's handle directory is no write path, and is never named.
    expect(JSON.stringify(plan)).not.toContain('collector_registry');
    expect(snapshot(root)).toEqual(before);
  });

  it('applied, moves the methods with their narratives and linkage, retargets every reference and deletes the Registry', () => {
    const root = billing();
    const fold = foldWriteRegistries(true);
    expect(fold.applied).toBe(true);
    expect(fold.folded.map((f) => f.registry)).toEqual(['invoice_registry']);

    // The Registry's specs are gone.
    for (const id of ['invoice_registry', 'iinvoice_registry', 'invoice_registry_impl']) expect(stored(root, id)).toBeUndefined();
    // The method lives on the Store, its narrative and code linkage with it; the call into the Store is a self-call.
    expect(stored(root, 'iinvoice_store').methods.map((m: any) => m.name)).toEqual(['put', 'list', 'issue']);
    const issue = stored(root, 'invoice_store_impl').methods.find((m: any) => m.name === 'issue');
    expect(issue.symbol).toBe('registryIssue');
    expect(issue.sourcePath).toBe('src/invoices.ts');
    // The implementation-level linkage its code is realized under joins the Store's implementation.
    expect(stored(root, 'invoice_store_impl').injectedParams).toEqual(['dataDir']);
    expect(stored(root, 'invoice_store_impl').simPath).toBe('tests/invoices.sim.test.ts');
    expect(issue.narrative.map((s: any) => `${s.targetComponent}.${s.targetMethod}`)).toEqual(['tax_rules.check', 'invoice_store.put']);
    // The Store holds the pure logic the Registry validated through, and the Registry's component allow.
    const store = stored(root, 'invoice_store');
    expect(store.dependsOn).toEqual(['tax_rules']);
    expect(store.lint.allow.map((a: any) => a.code)).toEqual(['UNUSED_COMPONENT']);
    // The facade's call follows the method; the Repository no longer owns the Registry.
    expect(stored(root, 'invoice_repository_impl').methods[0].narrative[0].targetComponent).toBe('invoice_store');
    expect(stored(root, 'invoice_repository').owns).toEqual(['invoice_store', 'invoice_index']);
    // An allow sited at the Registry is sited at the Store.
    expect(stored(root, 'billing_workflow').lint.allow[0].at).toBe('invoice_store');
    // The refused Registries are untouched.
    expect(stored(root, 'refund_registry')).toBeDefined();
    expect(stored(root, 'dunning_registry')).toBeDefined();

    // The gate no longer reports the folded Registry, and still reports the refused ones.
    invalidateSpecCache();
    const writePaths = validateProject({}).issues.filter((i) => i.code === 'REGISTRY_WRITE_PATH').map((i) => i.specId).sort();
    expect(writePaths).toEqual(['dunning_registry', 'refund_registry']);
  });

  it('is idempotent: a second applied run folds nothing and names the same refusals', () => {
    billing();
    const first = foldWriteRegistries(true);
    const second = foldWriteRegistries(true);
    expect(second.folded).toEqual([]);
    expect(second.refused).toEqual(first.refused);
  });
});

/** A ledger subsystem with one Store and the Registries the test names, each depending on it with the methods given. */
function ledger(registries: Record<string, string[]>, extra: (write: (rel: string, content: object) => void) => void = () => {}, fields: Record<string, Record<string, unknown>> = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-fold-ledger-'));
  roots.push(root);
  const specs = path.join(root, '.wai', 'specs');
  fs.mkdirSync(specs, { recursive: true });
  writeYamlFile(path.join(root, '.wai', 'project.yaml'), {
    schemaVersion: '1.0.0', name: 'ledger-sys', targets: [], rules: {}, extensions: { packs: [], useGlobalPacks: false }, createdAt: now, updatedAt: now,
  });
  const write = (rel: string, content: object): void => writeYamlFile(path.join(specs, ...rel.split('/')), content);
  write('.index.yaml', { schemaVersion: '1.0.0', name: 'ledger-sys', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  write('subsystems/billing.yaml', { id: 'billing', name: 'billing', description: 'billing', parentSystem: 'ledger-sys', publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now });
  write('components/ledger_store.yaml', comp('ledger_store', 'Store', { durability: 'durable' }));
  write('interfaces/iledger_store.yaml', intf('iledger_store', 'ledger_store', ['put']));
  write('implementations/ledger_store_impl.yaml', impl('ledger_store_impl', 'iledger_store', 'src/ledger.ts', [{ name: 'put' }]));
  for (const [id, methods] of Object.entries(registries)) {
    write(`components/${id}.yaml`, comp(id, 'Registry', { dependsOn: ['ledger_store'], ...(fields[id] ?? {}) }));
    write(`interfaces/i${id}.yaml`, intf(`i${id}`, id, methods));
    write(`implementations/${id}_impl.yaml`, impl(`${id}_impl`, `i${id}`, 'src/ledger.ts', methods.map((name) => ({ name, steps: [{ type: 'call', targetComponent: 'ledger_store', targetMethod: 'put' }] }))));
  }
  extra(write);
  setProjectRoot(root);
  invalidateSpecCache();
  return root;
}

describe('foldWriteRegistries — the plan reads the tree the earlier folds leave', () => {
  it('refuses, in a plan as in the write, a second Registry bringing a method name an earlier fold brings to the same Store', () => {
    ledger({ journal_registry: ['post'], posting_registry: ['post', 'void'] });
    const plan = foldWriteRegistries(false);
    expect(plan.folded.map((f) => f.registry)).toEqual(['journal_registry']);
    expect(plan.refused).toHaveLength(1);
    expect(plan.refused[0]).toMatch(/^posting_registry: "ledger_store" already declares "post"/);

    const written = foldWriteRegistries(true);
    expect(written.folded.map((f) => f.registry)).toEqual(['journal_registry']);
    expect(written.refused[0]).toMatch(/^posting_registry: "ledger_store" already declares "post"/);
    // The plan refused exactly what the write refused, in the same words.
    expect(plan.refused).toEqual(written.refused);
  });

  it('accepts, in a plan as in the write, a second Registry bringing a setting identical to one an earlier fold brings', () => {
    const setting = { name: 'retentionDays', type: 'int', description: 'How long a posting is kept' };
    ledger({ journal_registry: ['post'], posting_registry: ['settle'] }, () => {}, {
      journal_registry: { settings: [setting] }, posting_registry: { settings: [setting] },
    });
    const plan = foldWriteRegistries(false);
    expect(plan.refused).toEqual([]);
    expect(plan.folded.map((f) => f.registry)).toEqual(['journal_registry', 'posting_registry']);
    const written = foldWriteRegistries(true);
    expect(written.refused).toEqual(plan.refused);
    expect(written.folded.map((f) => f.registry)).toEqual(plan.folded.map((f) => f.registry));
  });

  it('refuses, in a plan as in the write, a different setting of a name an earlier fold brings', () => {
    ledger({ journal_registry: ['post'], posting_registry: ['settle'] }, () => {}, {
      journal_registry: { settings: [{ name: 'retentionDays', type: 'int', description: 'a' }] },
      posting_registry: { settings: [{ name: 'retentionDays', type: 'int', description: 'b' }] },
    });
    const plan = foldWriteRegistries(false);
    const written = foldWriteRegistries(true);
    expect(plan.refused).toHaveLength(1);
    expect(plan.refused[0]).toMatch(/^posting_registry: "ledger_store" already declares the setting retentionDays/);
    expect(written.refused).toEqual(plan.refused);
  });

  it('reads, in a plan as in the write, a dependency on an earlier-folded Registry as one on its Store', () => {
    // posting_registry depends on journal_registry, which folds first into the same Store: the write sees
    // the dependency retargeted to ledger_store (a Store a Store may hold), so it folds; the plan must too.
    ledger({ journal_registry: ['post'], posting_registry: ['settle'] }, () => {}, {
      posting_registry: { dependsOn: ['ledger_store', 'journal_registry'] },
    });
    const plan = foldWriteRegistries(false);
    expect(plan.refused).toEqual([]);
    expect(plan.folded.map((f) => f.registry)).toEqual(['journal_registry', 'posting_registry']);
    const written = foldWriteRegistries(true);
    expect(written.refused).toEqual(plan.refused);
    expect(written.folded.map((f) => f.registry)).toEqual(plan.folded.map((f) => f.registry));
  });
});

describe('foldWriteRegistries — a Registry a Supervisor keeps still writes no Store', () => {
  it('folds a kept Registry that depends on a Store, its Supervisor then owning the Store', () => {
    const root = ledger({ handle_registry: ['enroll'] }, (write) => {
      write('components/worker_supervisor.yaml', comp('worker_supervisor', 'Supervisor', { owns: ['handle_registry'] }));
    });
    const fold = foldWriteRegistries(true);
    expect(fold.folded.map((f) => [f.registry, f.store])).toEqual([['handle_registry', 'ledger_store']]);
    expect(stored(root, 'worker_supervisor').owns).toEqual(['ledger_store']);
    expect(stored(root, 'handle_registry')).toBeUndefined();
  });

  it('refuses, in a plan as in the write, an owned Registry whose standalone Store another component depends on', () => {
    // The Supervisor would come to own ledger_store, which ledger_report also reads: a private member reached from outside.
    ledger({ handle_registry: ['enroll'] }, (write) => {
      write('components/worker_supervisor.yaml', comp('worker_supervisor', 'Supervisor', { owns: ['handle_registry'] }));
      write('components/ledger_report.yaml', comp('ledger_report', 'Orchestrator', { dependencyClass: 'read', dependsOn: ['ledger_store'] }));
    });
    const plan = foldWriteRegistries(false);
    expect(plan.folded).toEqual([]);
    expect(plan.refused).toHaveLength(1);
    expect(plan.refused[0]).toMatch(/^handle_registry: its owner "worker_supervisor" would come to own its Store "ledger_store", which "ledger_report" also depends on/);
    const written = foldWriteRegistries(true);
    expect(written.refused).toEqual(plan.refused);
    expect(written.folded).toEqual([]);
  });

  it('refuses, in a plan as in the write, a kept Registry whose Store another owner already holds', () => {
    // The Supervisor would come to own ledger_store, which ledger_repository owns: one block, two owners.
    ledger({ handle_registry: ['enroll'] }, (write) => {
      write('components/worker_supervisor.yaml', comp('worker_supervisor', 'Supervisor', { owns: ['handle_registry'] }));
      write('components/ledger_repository.yaml', comp('ledger_repository', 'Repository', { owns: ['ledger_store'] }));
    });
    const plan = foldWriteRegistries(false);
    expect(plan.folded).toEqual([]);
    expect(plan.refused).toHaveLength(1);
    expect(plan.refused[0]).toMatch(/^handle_registry: its owner "worker_supervisor" would come to own its Store "ledger_store", which "ledger_repository" already owns/);
    const written = foldWriteRegistries(true);
    expect(written.refused).toEqual(plan.refused);
    expect(written.folded).toEqual([]);
  });
});

describe('foldWriteRegistries — one Registry folds whole or not at all', () => {
  it('puts every spec file back as it stood when a write fails, refuses that Registry, and folds the next one', () => {
    const root = ledger({ journal_registry: ['post'], posting_registry: ['settle'] });
    // A debt register entry keyed on the moved method: the method move rekeys it in .wai/project.yaml.
    const config = path.join(root, '.wai', 'project.yaml');
    const configText = [
      'schemaVersion: 1.0.0', 'name: ledger-sys', 'targets: []', 'rules:', '  conformance:', '    carried:',
      '      - kind: drift', '        why: w', '        findings:', '          - code: UNDECLARED_PARAM', '            spec: journal_registry_impl', "            at: 'post'",
      'extensions:', '  packs: []', '  useGlobalPacks: false', `createdAt: '${now}'`, `updatedAt: '${now}'`,
    ].join('\n') + '\n';
    fs.writeFileSync(config, configText);
    invalidateSpecCache();
    const before = snapshot(root);
    // The Registry's component file cannot be removed: its delete, the fold's last write, fails.
    failing.removal = /components[\\/]journal_registry\.yaml$/;
    const fold = foldWriteRegistries(true);
    failing.removal = undefined;
    expect(fold.refused).toHaveLength(1);
    expect(fold.refused[0]).toMatch(/^journal_registry: .*; the \d+ file\(s\) it had changed were put back as they stood before this fold$/);
    expect(fold.folded.map((f) => f.registry)).toEqual(['posting_registry']);
    // journal_registry's specs are byte for byte as they were; only posting_registry's fold reached disk.
    const after = snapshot(root);
    for (const [file, text] of Object.entries(before)) {
      if (/posting_registry|ledger_store/.test(file)) continue;
      expect(after[file]).toBe(text);
    }
    expect(stored(root, 'iledger_store').methods.map((m: any) => m.name)).toEqual(['put', 'settle']);
    // The debt register is back as it stood: still keyed on the Registry's implementation.
    expect(fs.readFileSync(config, 'utf8')).toBe(configText);

    // A rerun without the failure folds it, adding nothing twice.
    invalidateSpecCache();
    const rerun = foldWriteRegistries(true);
    expect(rerun.folded.map((f) => f.registry)).toEqual(['journal_registry']);
    expect(stored(root, 'iledger_store').methods.map((m: any) => m.name)).toEqual(['put', 'settle', 'post']);
    expect(stored(root, 'ledger_store').dependsOn).toEqual([]);
    // Written this time, the rekey follows the method onto the Store's implementation.
    expect(fs.readFileSync(config, 'utf8')).toContain('spec: ledger_store_impl');
  });
});

describe('foldWriteRegistries — implementation linkage the Store keeps one of', () => {
  /** The ledger with linkage fields set on the Store's and each Registry's implementation. */
  function linked(registries: Record<string, string[]>, linkage: Record<string, Record<string, unknown>>): string {
    return ledger(registries, (write) => {
      const methodsOf = (id: string): { name: string; steps: Record<string, unknown>[] }[] => (id === 'ledger_store'
        ? [{ name: 'put', steps: [{ type: 'local' }] }]
        : registries[id].map((name) => ({ name, steps: [{ type: 'call', targetComponent: 'ledger_store', targetMethod: 'put' }] })));
      for (const [id, fields] of Object.entries(linkage)) {
        write(`implementations/${id}_impl.yaml`, { ...impl(`${id}_impl`, `i${id}`, id === 'ledger_store' ? 'src/ledger.ts' : `src/${id}.ts`, methodsOf(id)), ...fields });
      }
    });
  }

  it('refuses, in a plan as in the write, a Registry whose harness differs from its Store\'s, naming both, and writes nothing', () => {
    const root = linked({ journal_registry: ['post'] }, {
      ledger_store: { simPath: 'tests/store.sim.test.ts' },
      journal_registry: { simPath: 'tests/registry.sim.test.ts' },
    });
    const before = snapshot(root);
    const plan = foldWriteRegistries(false);
    expect(plan.folded).toEqual([]);
    expect(plan.refused).toHaveLength(1);
    expect(plan.refused[0]).toMatch(/^journal_registry: .*integration harnesses \(simPath\) differ/);
    expect(plan.refused[0]).toContain('tests/store.sim.test.ts');
    expect(plan.refused[0]).toContain('tests/registry.sim.test.ts');
    const written = foldWriteRegistries(true);
    expect(written.refused).toEqual(plan.refused);
    expect(snapshot(root)).toEqual(before);
  });

  it('folds when the harnesses are the same, or only one side names one, keeping it wired', () => {
    linked({ journal_registry: ['post'] }, {
      ledger_store: { simPath: 'tests/ledger.sim.test.ts' },
      journal_registry: { simPath: 'tests/ledger.sim.test.ts' },
    });
    expect(foldWriteRegistries(true).folded.map((f) => f.registry)).toEqual(['journal_registry']);
    const root = linked({ journal_registry: ['post'] }, { journal_registry: { simPath: 'tests/journal.sim.test.ts' } });
    expect(foldWriteRegistries(true).folded.map((f) => f.registry)).toEqual(['journal_registry']);
    expect(stored(root, 'ledger_store_impl').simPath).toBe('tests/journal.sim.test.ts');
  });

  it('refuses, in a plan as in the write, a second Registry whose harness differs from the one an earlier fold carried', () => {
    const root = linked({ journal_registry: ['post'], posting_registry: ['settle'] }, {
      journal_registry: { simPath: 'tests/journal.sim.test.ts' },
      posting_registry: { simPath: 'tests/posting.sim.test.ts' },
    });
    const plan = foldWriteRegistries(false);
    expect(plan.folded.map((f) => f.registry)).toEqual(['journal_registry']);
    expect(plan.refused).toHaveLength(1);
    expect(plan.refused[0]).toMatch(/^posting_registry: .*"ledger_store_impl": tests\/journal\.sim\.test\.ts; "posting_registry_impl": tests\/posting\.sim\.test\.ts/);
    const written = foldWriteRegistries(true);
    expect(written.refused).toEqual(plan.refused);
    expect(stored(root, 'ledger_store_impl').simPath).toBe('tests/journal.sim.test.ts');
    expect(stored(root, 'posting_registry_impl').simPath).toBe('tests/posting.sim.test.ts');
  });

  it('refuses a default conformance tier or ext data that differs from the Store\'s, unset counting as a value', () => {
    linked({ journal_registry: ['post'] }, { journal_registry: { conformance: 'anchored' } });
    const tier = foldWriteRegistries(false);
    expect(tier.refused[0]).toMatch(/^journal_registry: .*default conformance tiers differ \("ledger_store_impl": none; "journal_registry_impl": anchored\)/);
    expect(foldWriteRegistries(true).refused).toEqual(tier.refused);

    linked({ journal_registry: ['post'] }, { ledger_store: { ext: { tool: { a: 1 } } }, journal_registry: { ext: { tool: { a: 2 } } } });
    expect(foldWriteRegistries(false).refused[0]).toMatch(/^journal_registry: .*the ext data differ/);

    // The same tier on both sides folds.
    linked({ journal_registry: ['post'] }, { ledger_store: { conformance: 'anchored' }, journal_registry: { conformance: 'anchored' } });
    expect(foldWriteRegistries(true).folded.map((f) => f.registry)).toEqual(['journal_registry']);
  });
});
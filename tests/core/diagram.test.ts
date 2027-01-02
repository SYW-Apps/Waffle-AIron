import { describe, it, expect, afterEach } from 'vitest';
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
  invalidateSpecCache,
} from '../../src/core/specs.js';
import {
  generateComponentDiagram,
  generateSequenceDiagram,
  generateDiagramSet,
} from '../../src/core/diagram.js';

const now = new Date().toISOString();

describe('diagram generation from the spec tree', () => {
  let proj: string;
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
    if (proj) fs.rmSync(proj, { recursive: true, force: true });
  });

  function buildFixture() {
    proj = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-diagram-test-'));
    fs.mkdirSync(path.join(proj, '.wai', 'specs'), { recursive: true });
    setProjectRoot(proj);

    saveSystemSpec({
      schemaVersion: '1.0.0',
      name: 'DiagramSys',
      vision: 'test',
      boundaries: [],
      globalRequirements: [],
      createdAt: now,
      updatedAt: now,
    });
    saveSpec('subsystem', {
      id: 'billing',
      name: 'Billing',
      description: 'billing',
      parentSystem: 'DiagramSys',
      publicInterfaces: [{ details: 'api', component: 'billing-portal' }],
      createdAt: now,
      updatedAt: now,
    });
    saveSpec('subsystem', {
      id: 'shipping',
      name: 'Shipping',
      description: 'shipping',
      parentSystem: 'DiagramSys',
      publicInterfaces: [],
      createdAt: now,
      updatedAt: now,
    });

    const comp = (over: Record<string, unknown>) => ({
      id: '',
      name: '',
      description: 'd',
      subsystem: 'billing',
      componentType: 'Orchestrator' as const,
      owns: [] as string[],
      dependsOn: [] as string[],
      createdAt: now,
      updatedAt: now,
      ...over,
    });

    saveComponentSpec(comp({ id: 'billing-portal', name: 'Billing Portal', componentType: 'Portal', transport: 'HTTP', dependsOn: ['billing-orchestrator'] }) as any);
    saveComponentSpec(comp({ id: 'billing-orchestrator', name: 'Billing Orchestrator', componentType: 'Orchestrator', dependsOn: ['billing-repo'] }) as any);
    saveComponentSpec(comp({ id: 'billing-store', name: 'Billing Store', componentType: 'Store' }) as any);
    saveComponentSpec(comp({ id: 'billing-repo', name: 'Billing Repository', componentType: 'Repository', owns: ['billing-store'] }) as any);
    saveComponentSpec(comp({ id: 'billing-client', name: 'Billing Client', subsystem: 'shipping', componentType: 'Adapter', dependsOn: ['billing-portal'] }) as any);

    saveInterfaceSpec({
      id: 'ibilling-portal',
      name: 'IBillingPortal',
      description: 'contract',
      component: 'billing-portal',
      methods: [{ name: 'authorize', description: 'auth', signature: 'authorize(): void', returns: 'void', endpoint: { transport: 'HTTP', method: 'POST', path: '/authorize' } }],
      createdAt: now,
      updatedAt: now,
    });
    saveInterfaceSpec({
      id: 'ibilling-orchestrator',
      name: 'IBillingOrchestrator',
      description: 'contract',
      component: 'billing-orchestrator',
      methods: [{ name: 'process', description: 'process', signature: 'process(): void', returns: 'void' }],
      createdAt: now,
      updatedAt: now,
    });

    saveImplementationSpec({
      id: 'billing-portal-impl',
      name: 'Portal Impl',
      description: 'impl',
      contract: 'ibilling-portal',
      methods: [{
        name: 'authorize',
        narrative: [
          { stepNumber: 1, description: 'Dispatch to workflow', type: 'call', targetComponent: 'billing-orchestrator', targetMethod: 'process' },
        ],
      }],
      createdAt: now,
      updatedAt: now,
    });
    saveImplementationSpec({
      id: 'billing-orchestrator-impl',
      name: 'Orchestrator Impl',
      description: 'impl',
      contract: 'ibilling-orchestrator',
      methods: [{
        name: 'process',
        narrative: [
          { stepNumber: 1, description: 'Validate the request payload', type: 'local' },
          { stepNumber: 2, description: 'Persist via repository', type: 'call', targetComponent: 'billing-repo', targetMethod: 'save' },
        ],
      }],
      createdAt: now,
      updatedAt: now,
    });
  }

  it('renders a component diagram with subgraphs, stereotype shapes, owns and boundary edges', () => {
    buildFixture();
    const mmd = generateComponentDiagram();

    expect(mmd).toContain('flowchart LR');
    expect(mmd).toContain('subgraph');
    expect(mmd).toContain('Billing Portal<br/>«Portal»');
    // owns → dashed containment edge
    expect(mmd).toMatch(/billing_repo -\. owns \.-> billing_store/);
    // cross-subsystem dependency → thick edge
    expect(mmd).toMatch(/billing_client ==> billing_portal/);
    // same-subsystem dependency → normal edge
    expect(mmd).toMatch(/billing_portal --> billing_orchestrator/);
    // stereotype classes + public surface marking
    expect(mmd).toContain('classDef entry');
    expect(mmd).toMatch(/class .*billing_portal.* publicSurface/);
  });

  it('classes a Query as its own stereotype and draws it as a Repository member beside its Index', () => {
    buildFixture();
    const at = { description: 'd', subsystem: 'billing', owns: [] as string[], dependsOn: [] as string[], createdAt: now, updatedAt: now };
    saveComponentSpec({ ...at, id: 'billing-index', name: 'Billing Index', componentType: 'Index' } as any);
    saveComponentSpec({ ...at, id: 'billing-query', name: 'Billing Query', componentType: 'Query' } as any);
    saveComponentSpec({ ...at, id: 'billing-repo', name: 'Billing Repository', componentType: 'Repository', owns: ['billing-store', 'billing-index', 'billing-query'] } as any);
    const mmd = generateComponentDiagram();

    expect(mmd).toContain('classDef query');
    // owns → dashed containment edge, same as any other Repository member
    expect(mmd).toMatch(/billing_repo -\. owns \.-> billing_query/);
    expect(mmd).toMatch(/billing_repo -\. owns \.-> billing_index/);
    const queryIds = (/^\s*class (\S+) query$/m.exec(mmd)?.[1] ?? '').split(',');
    expect(queryIds).toContain('billing_query');
    expect(/^\s*class (\S+) data$/m.exec(mmd)?.[1] ?? '').not.toContain('billing_query');
    expect(/^\s*class (\S+) logic$/m.exec(mmd)?.[1] ?? '').not.toContain('billing_query');
  });

  it('scopes a component diagram to a subsystem plus its external neighbors', () => {
    buildFixture();
    const mmd = generateComponentDiagram({ subsystem: 'shipping' });
    expect(mmd).toContain('Billing Client');
    // neighbor from the other subsystem is present for boundary context…
    expect(mmd).toContain('Billing Portal');
    // …but unrelated internals of the other subsystem are not
    expect(mmd).not.toContain('Billing Store');
  });

  it('renders a sequence diagram from L5 narratives with recursive call expansion', () => {
    buildFixture();
    const mmd = generateSequenceDiagram('billing-portal', 'authorize');

    expect(mmd).toContain('sequenceDiagram');
    expect(mmd).toContain('participant billing_portal as Billing Portal «Portal»');
    // expanded call (activation) into the orchestrator narrative
    expect(mmd).toMatch(/billing_portal->>\+billing_orchestrator: process\(\)/);
    // the orchestrator's local step appears as a note
    expect(mmd).toContain('Note over billing_orchestrator: Validate the request payload');
    // non-expandable call (no narrative on repo) renders as a plain arrow
    expect(mmd).toMatch(/billing_orchestrator->>billing_repo: save\(\)/);
    // return edge closes the activation
    expect(mmd).toMatch(/billing_orchestrator-->>-billing_portal: return/);
  });

  it('generates the full diagram set with an entry per subsystem and per entrypoint narrative', () => {
    buildFixture();
    const files = generateDiagramSet();
    const paths = files.map(f => f.relPath);

    expect(paths).toContain('system.md');
    expect(paths).toContain('subsystems/billing.md');
    expect(paths).toContain('sequences/billing-portal.authorize.md');
  });

  it('fails clearly when the method has no narrative yet', () => {
    buildFixture();
    expect(() => generateSequenceDiagram('billing-store', 'save')).toThrow(/No L4 narrative/);
  });

  it('renders flow structures: loop/try as Mermaid blocks, branch/return as annotated markers', () => {
    buildFixture();
    saveImplementationSpec({
      id: 'billing-orchestrator-impl',
      name: 'Orchestrator Impl',
      description: 'impl',
      contract: 'ibilling-orchestrator',
      methods: [{
        name: 'process',
        narrative: [
          { stepNumber: 1, description: 'request is valid', type: 'branch', condition: 'payload valid', onFalseStep: 6 },
          { stepNumber: 2, description: 'guard persistence', type: 'try', endStep: 4, catches: [{ error: 'StoreError', step: 5 }] },
          { stepNumber: 3, description: 'retry each pending item', type: 'loop', loopKind: 'forEach', over: 'pending items', endStep: 4 },
          { stepNumber: 4, description: 'persist one', type: 'call', targetComponent: 'billing-repo', targetMethod: 'save' },
          { stepNumber: 5, description: 'persistence failed', type: 'throw', error: 'StoreError' },
          { stepNumber: 6, description: 'reject the request', type: 'return', outcome: 'invalid' },
        ],
      }],
      createdAt: now,
      updatedAt: now,
    } as any);
    invalidateSpecCache();

    const mmd = generateSequenceDiagram('billing-orchestrator', 'process');
    expect(mmd).toContain('◇ if payload valid — else → step 6');
    expect(mmd).toContain('critical guard persistence');
    expect(mmd).toContain('loop pending items');
    expect(mmd).toMatch(/billing_orchestrator->>billing_repo: save\(\)/);
    expect(mmd).toContain('⚠ on StoreError → step 5');
    expect(mmd).toContain('⚡ throw StoreError');
    expect(mmd).toContain('⏎ return — invalid');
    // both regions (try + loop) end at step 4 → two closing `end` lines
    expect(mmd.split('\n').filter(l => l.trim() === 'end')).toHaveLength(2);
    // the catch-path note sits after the critical block closes, not inside it
    const ls = mmd.split('\n').map(l => l.trim());
    const lastEnd = ls.lastIndexOf('end');
    expect(ls.findIndex(l => l.includes('⚠ on StoreError → step 5'))).toBeGreaterThan(lastEnd);
  });

  it("notes a call step's own catch edge like a try's", () => {
    buildFixture();
    saveImplementationSpec({
      id: 'billing-orchestrator-impl',
      name: 'Orchestrator Impl',
      description: 'impl',
      contract: 'ibilling-orchestrator',
      methods: [{
        name: 'process',
        narrative: [
          { stepNumber: 1, description: 'persist it', type: 'call', targetComponent: 'billing-repo', targetMethod: 'save', catches: [{ error: 'StoreError', step: 3 }] },
          { stepNumber: 2, description: 'done', type: 'return', outcome: 'ok' },
          { stepNumber: 3, description: 'persistence failed', type: 'throw', error: 'StoreError' },
        ],
      }],
      createdAt: now,
      updatedAt: now,
    } as any);
    invalidateSpecCache();

    const mmd = generateSequenceDiagram('billing-orchestrator', 'process');
    expect(mmd).toMatch(/billing_orchestrator->>billing_repo: save()/);
    expect(mmd).toContain('⚠ on StoreError → step 3');
  });

  it('renders parallel regions as par/and fragments and detached calls as async arrows with no return', () => {
    buildFixture();
    // An expandable detached target: the notifier has its own narrative, so
    // the walk can prove no activation/return is emitted for detached calls.
    saveComponentSpec({
      id: 'billing-notifier', name: 'Billing Notifier', description: 'd', subsystem: 'billing',
      componentType: 'Actor', owns: [], dependsOn: [], createdAt: now, updatedAt: now,
    } as any);
    saveInterfaceSpec({
      id: 'ibilling-notifier',
      name: 'IBillingNotifier',
      description: 'contract',
      component: 'billing-notifier',
      methods: [{ name: 'send', description: 'send', signature: 'send(): void', returns: 'void' }],
      createdAt: now,
      updatedAt: now,
    });
    saveImplementationSpec({
      id: 'billing-notifier-impl',
      name: 'Notifier Impl',
      description: 'impl',
      contract: 'ibilling-notifier',
      methods: [{
        name: 'send',
        narrative: [{ stepNumber: 1, description: 'Deliver the notification', type: 'local' }],
      }],
      createdAt: now,
      updatedAt: now,
    });
    saveImplementationSpec({
      id: 'billing-orchestrator-impl',
      name: 'Orchestrator Impl',
      description: 'impl',
      contract: 'ibilling-orchestrator',
      methods: [{
        name: 'process',
        narrative: [
          { stepNumber: 1, description: 'Validate the request', type: 'local' },
          { stepNumber: 2, description: 'Fan out side effects', type: 'parallel', endStep: 6, branches: [{ step: 3, name: 'notify' }, { step: 5, name: 'audit' }] },
          { stepNumber: 3, description: 'Fire the notification', type: 'call', targetComponent: 'billing-notifier', targetMethod: 'send', detach: true },
          { stepNumber: 4, description: 'Format the receipt', type: 'local' },
          { stepNumber: 5, description: 'Persist the audit record', type: 'call', targetComponent: 'billing-repo', targetMethod: 'save' },
          { stepNumber: 6, description: 'Record the audit trail', type: 'local' },
          { stepNumber: 7, description: 'done', type: 'return', outcome: 'done' },
        ],
      }],
      createdAt: now,
      updatedAt: now,
    } as any);
    invalidateSpecCache();

    const mmd = generateSequenceDiagram('billing-orchestrator', 'process');
    // par fragment opens at the header (first arm's name folded into the label)…
    expect(mmd).toContain('par Fan out side effects — notify');
    // …the second arm's entry starts its `and` block…
    expect(mmd).toContain('and audit');
    // …and the region closes after endStep; the detached callee's block closes too.
    expect(mmd.split('\n').filter(l => l.trim() === 'end')).toHaveLength(2);
    // Detached call: async OPEN arrow, annotated, no activation…
    expect(mmd).toMatch(/billing_orchestrator-\)billing_notifier: send\(\) — detached/);
    expect(mmd).not.toContain('->>+billing_notifier');
    // …still expanded (the callee's own steps show)…
    expect(mmd).toContain('Note over billing_notifier: Deliver the notification');
    // …inside a labelled block, with NO return arrow to the caller.
    expect(mmd).toContain('par detached — send()');
    // the detached arrow sits INSIDE its par block, never after an empty one
    const dl = mmd.split('\n').map(l => l.trim());
    const parAt = dl.indexOf('par detached — send()');
    expect(dl[parAt + 1]).toMatch(/^billing_orchestrator-\)billing_notifier: send\(\) — detached$/);
    expect(mmd).not.toContain('billing_notifier-->>');
    expect(mmd).not.toMatch(/-->>-?billing_orchestrator/);
    // The synchronous arm call is unchanged.
    expect(mmd).toMatch(/billing_orchestrator->>billing_repo: save\(\)/);
  });

  it('draws a detached dispatch hop as an async arrow with its flow in a block that never returns', () => {
    buildFixture();
    saveComponentSpec({
      id: 'billing-notifier', name: 'Billing Notifier', description: 'd', subsystem: 'billing',
      componentType: 'Actor', owns: [], dependsOn: [], createdAt: now, updatedAt: now,
    } as any);
    saveComponentSpec({
      id: 'billing-portal', name: 'Billing Portal', description: 'd', subsystem: 'billing',
      componentType: 'Portal', transport: 'HTTP', owns: [], dependsOn: ['billing-orchestrator', 'billing-notifier'],
      dispatch: [{ capability: 'notify', component: 'billing-notifier', method: 'send' }],
      createdAt: now, updatedAt: now,
    } as any);
    saveInterfaceSpec({
      id: 'ibilling-notifier', name: 'IBillingNotifier', description: 'contract', component: 'billing-notifier',
      methods: [{ name: 'send', description: 'send', signature: 'send(): void', returns: 'void' }],
      createdAt: now, updatedAt: now,
    });
    saveImplementationSpec({
      id: 'billing-notifier-impl', name: 'Notifier Impl', description: 'impl', contract: 'ibilling-notifier',
      methods: [{ name: 'send', narrative: [{ stepNumber: 1, description: 'Deliver the notification', type: 'local' }] }],
      createdAt: now, updatedAt: now,
    });
    saveImplementationSpec({
      id: 'billing-orchestrator-impl', name: 'Orchestrator Impl', description: 'impl', contract: 'ibilling-orchestrator',
      methods: [{
        name: 'process',
        narrative: [
          { stepNumber: 1, description: 'Hand off the notification', type: 'dispatch', targetComponent: 'billing-portal', capability: 'notify', detach: true },
          { stepNumber: 2, description: 'done', type: 'return', outcome: 'done' },
        ],
      }],
      createdAt: now, updatedAt: now,
    } as any);
    invalidateSpecCache();

    const mmd = generateSequenceDiagram('billing-orchestrator', 'process');
    expect(mmd).toMatch(/billing_portal-\)billing_notifier: send\(\) — detached/);
    expect(mmd).toContain('par detached — send()');
    {
      const dl = mmd.split('\n').map(l => l.trim());
      expect(dl[dl.indexOf('par detached — send()') + 1]).toMatch(/^billing_portal-\)billing_notifier: send\(\) — detached$/);
    }
    expect(mmd).toContain('Note over billing_notifier: Deliver the notification');
    expect(mmd).not.toContain('->>+billing_notifier');
    expect(mmd).not.toContain('billing_notifier-->>');
  });

  it('renders a nested parallel (parallel inside an arm) as properly nested par/and/end fragments', () => {
    buildFixture();
    saveImplementationSpec({
      id: 'billing-orchestrator-impl',
      name: 'Orchestrator Impl',
      description: 'impl',
      contract: 'ibilling-orchestrator',
      methods: [{
        name: 'process',
        narrative: [
          { stepNumber: 1, description: 'Validate the request', type: 'local' },
          // Outer region: arms "ship" (steps 3-5, holding the inner region) and "bill" (steps 6).
          { stepNumber: 2, description: 'Fan out both pipelines', type: 'parallel', endStep: 7, branches: [{ step: 3, name: 'ship' }, { step: 6, name: 'bill' }] },
          // Inner region NESTED inside the outer's first arm: arms "pack" and "label".
          { stepNumber: 3, description: 'Run inner pair', type: 'parallel', endStep: 5, branches: [{ step: 4, name: 'pack' }, { step: 5, name: 'label' }] },
          { stepNumber: 4, description: 'Pack the parcel', type: 'local' },
          { stepNumber: 5, description: 'Print the label', type: 'local' },
          { stepNumber: 6, description: 'Charge the card', type: 'call', targetComponent: 'billing-repo', targetMethod: 'save' },
          { stepNumber: 7, description: 'Reconcile the outcome', type: 'local' },
          { stepNumber: 8, description: 'done', type: 'return', outcome: 'done' },
        ],
      }],
      createdAt: now,
      updatedAt: now,
    } as any);
    invalidateSpecCache();

    const mmd = generateSequenceDiagram('billing-orchestrator', 'process');
    const lines = mmd.split('\n').map(l => l.trim());
    const outerPar = lines.indexOf('par Fan out both pipelines — ship');
    const innerPar = lines.indexOf('par Run inner pair — pack');
    const innerAnd = lines.indexOf('and label');
    const outerAnd = lines.indexOf('and bill');
    const ends = lines.reduce<number[]>((acc, l, i) => (l === 'end' ? [...acc, i] : acc), []);

    // Both fragments open — the inner one INSIDE the outer's first arm…
    expect(outerPar).toBeGreaterThanOrEqual(0);
    expect(innerPar).toBeGreaterThan(outerPar);
    // …the inner region starts its second arm, then CLOSES before the outer's
    // second arm begins — proper nesting, not interleaving…
    expect(innerAnd).toBeGreaterThan(innerPar);
    expect(ends).toHaveLength(2);
    expect(ends[0]).toBeGreaterThan(innerAnd);
    expect(outerAnd).toBeGreaterThan(ends[0]);
    expect(ends[1]).toBeGreaterThan(outerAnd);
    // …with each inner arm's body inside its own block…
    const packPos = lines.indexOf('Note over billing_orchestrator: Pack the parcel');
    const labelPos = lines.indexOf('Note over billing_orchestrator: Print the label');
    expect(packPos).toBeGreaterThan(innerPar);
    expect(packPos).toBeLessThan(innerAnd);
    expect(labelPos).toBeGreaterThan(innerAnd);
    expect(labelPos).toBeLessThan(ends[0]);
    // …and the outer second arm's synchronous call inside the outer fragment.
    const savePos = lines.findIndex(l => /billing_orchestrator->>billing_repo: save\(\)/.test(l));
    expect(savePos).toBeGreaterThan(outerAnd);
    expect(savePos).toBeLessThan(ends[1]);
  });
});

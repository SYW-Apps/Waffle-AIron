import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, loadComponentSpec, moveMethods, scanAllSpecs } from '../../src/core/specs.js';
import { renameComponent, renameMethod } from '../../src/core/provision.js';
import { composeAgentBrief } from '../../src/core/agent_resolver.js';
import { specIndexMethodReferences, specIndexReferencesTo } from '../../src/models/specs.js';
import { materializeFixtureProject, runRuleFixture, type FixtureTree } from '../rules-matrix/harness.js';
import { API_KEY, orderDesk, orderDeskCode, type PipelineOptions } from '../rules-matrix/families/doctrine-request-pipeline.fixtures.js';
import type { ValidationIssue } from '../../src/core/validation.js';

// ---------------------------------------------------------------------------
// A Portal's request pipeline end to end (docs/design/service-platform.md §2):
// the four new rules over the order desk, the rules that read a verb's
// security, the reachability walk, and the authoring side — renames, moves,
// the spec index and the brief.
// ---------------------------------------------------------------------------

const roots: string[] = [];
afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

/** Every finding of a validate run over a tree. */
function findings(tree: FixtureTree): ValidationIssue[] {
  return runRuleFixture({ code: 'ANY', expectFire: true, scenario: 'unit', tree }).issues;
}
const ofCode = (issues: ValidationIssue[], code: string): ValidationIssue[] => issues.filter((i) => i.code === code);
const desk = (o: PipelineOptions = {}): FixtureTree => orderDesk(o);

/** Materialize a tree as the bound project, for the authoring calls. */
function bind(tree: FixtureTree): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-pipeline-')));
  roots.push(root);
  materializeFixtureProject(root, tree);
  invalidateSpecCache();
  setProjectRoot(root);
  return root;
}

describe('guard-bindings', () => {
  it('reports a guard the Portal does not depend on, and judges no method of it', () => {
    const tree = desk({ guards: [{ component: 'order-workflow', method: 'nothing' }] });
    const issues = findings(tree);
    const notGuard = ofCode(issues, 'GUARD_NOT_A_GUARD');
    expect(notGuard).toHaveLength(1);
    expect(notGuard[0].message).toMatch(/not of variant guard/);
    expect(ofCode(issues, 'GUARD_METHOD_UNKNOWN')).toHaveLength(0);
  });

  it('reports an unknown component and a missing dependsOn edge', () => {
    const unknown = ofCode(findings(desk({ guards: [{ component: 'rate-limiter', method: 'admit' }] })), 'GUARD_NOT_A_GUARD');
    expect(unknown[0].message).toMatch(/does not exist/);
    const tree = desk();
    (tree.components![0] as { dependsOn: string[] }).dependsOn = ['order-workflow'];
    const unwired = ofCode(findings(tree), 'GUARD_NOT_A_GUARD');
    expect(unwired[0].message).toMatch(/does not name "api-key-check" in dependsOn/);
  });

  it('reports a repeat once, with every position, and judges it no further', () => {
    const issues = findings(desk({ guards: [
      { component: 'api-key-check', method: 'admit', auth: API_KEY },
      { component: 'api-key-check', method: 'admit', verbs: ['refundOrder'] },
    ] }));
    const dup = ofCode(issues, 'GUARD_DUPLICATE');
    expect(dup).toHaveLength(1);
    expect(dup[0].message).toMatch(/positions 1, 2/);
    // The repeat's unknown verb is not judged: the repeat is judged no further.
    expect(ofCode(issues, 'GUARD_VERB_UNKNOWN')).toHaveLength(0);
  });

  it('says a restated guard once and never also as a call the code is missing', () => {
    const tree = desk({
      router: 'handleOrderRequest',
      files: orderDeskCode(true),
      submitNarrative: [
        { stepNumber: 1, type: 'call', description: 'Check the partner key.', targetComponent: 'api-key-check', targetMethod: 'admit' },
        { stepNumber: 2, type: 'call', description: 'Hand the order to the workflow.', targetComponent: 'order-workflow', targetMethod: 'placeOrder' },
      ],
    });
    const issues = findings(tree);
    expect(ofCode(issues, 'GUARD_RESTATED')).toHaveLength(1);
    const unrealized = ofCode(issues, 'CALL_STEP_UNREALIZED').filter((i) => /api-key-check/.test(i.message));
    expect(unrealized).toEqual([]);
  });

  it('does not say a guard restated for a verb it does not run for', () => {
    const issues = findings(desk({
      guards: [{ component: 'api-key-check', method: 'admit', auth: API_KEY, verbs: ['getOrder'] }],
      submitNarrative: [
        { stepNumber: 1, type: 'call', description: 'Check the partner key.', targetComponent: 'api-key-check', targetMethod: 'admit' },
        { stepNumber: 2, type: 'call', description: 'Hand the order to the workflow.', targetComponent: 'order-workflow', targetMethod: 'placeOrder' },
      ],
    }));
    expect(ofCode(issues, 'GUARD_RESTATED')).toHaveLength(0);
  });
});

describe('guard-realization', () => {
  it('names what counts when the router does not import the guard', () => {
    const issue = ofCode(findings(desk({ router: 'handleOrderRequest', files: orderDeskCode(false) })), 'GUARD_UNREALIZED');
    expect(issue).toHaveLength(1);
    expect(issue[0].severity).toBe('notice');
    expect(issue[0].message).toMatch(/does not register it/);
  });

  it('says unjudged when no router is declared', () => {
    const issue = ofCode(findings(desk({ files: orderDeskCode(true) })), 'GUARD_UNREALIZED');
    expect(issue[0].message).toMatch(/unjudged: the Portal declares no router the analysis reads — no router is declared/);
  });

  it('says unjudged, naming the file, when another file imports the guard', () => {
    const files = orderDeskCode(false);
    files['src/orders/host.ts'] = 'import { admit } from \'./api-key-check.js\';\n\nexport const pipeline = [admit];\n';
    // The composition root is read only when the project declares its source roots.
    const tree = { ...desk({ router: 'handleOrderRequest', files }), rules: { conformance: { sourceRoots: ['src'] } } } as FixtureTree;
    const issue = ofCode(findings(tree), 'GUARD_UNREALIZED');
    expect(issue[0].message).toMatch(/unjudged: .*"src\/orders\/host\.ts" does/);
  });

  it('counts a guard written in the router file by its method name', () => {
    const files = orderDeskCode(false);
    files['src/orders/order-portal.ts'] = files['src/orders/order-portal.ts'].replace('  void key;', '  admit(key);') + 'function admit(key: string): void { void key; }\n';
    const tree = desk({ router: 'handleOrderRequest', files });
    (tree.implementations![1] as { sourcePath: string }).sourcePath = 'src/orders/api-key-check.ts';
    expect(ofCode(findings(tree), 'GUARD_UNREALIZED')).toHaveLength(0);
  });
});

describe('verb-scopes', () => {
  it('judges a scope against the Portal auth when no authenticating guard runs for the verb', () => {
    const tree = desk({
      guards: [{ component: 'api-key-check', method: 'admit' }],
      portalAuth: { scheme: 'oauth2', scopes: [{ name: 'orders:write', description: 'Place orders.' }] },
      submitScopes: ['orders:write'],
    });
    expect(ofCode(findings(tree), 'SCOPE_UNDECLARED')).toHaveLength(0);
  });

  it('reads a guard scheme over the Portal auth for the verbs it runs for', () => {
    const tree = desk({
      guards: [{ component: 'api-key-check', method: 'admit', auth: API_KEY }],
      portalAuth: { scheme: 'oauth2', scopes: [{ name: 'orders:write', description: 'Place orders.' }] },
      submitScopes: ['orders:write'],
    });
    const issue = ofCode(findings(tree), 'SCOPE_UNDECLARED');
    expect(issue).toHaveLength(1);
    expect(issue[0].message).toMatch(/apiKey/);
  });

  it('judges a dispatch capability\'s scopes as a verb\'s', () => {
    const tree = desk({ portalAuth: API_KEY, guards: [] });
    const portal = tree.components![0] as Record<string, unknown>;
    portal.dispatch = [{ capability: 'orders.place', component: 'order-workflow', method: 'placeOrder', scopes: ['orders:admin'] }];
    const issue = ofCode(findings(tree), 'SCOPE_UNDECLARED');
    expect(issue).toHaveLength(1);
    expect(issue[0].message).toMatch(/capability "orders\.place"/);
  });

  it('reports a scope on a non-Portal method', () => {
    const tree = desk();
    const workflow = tree.interfaces!.find((i) => i.id === 'iorder_workflow') as { methods: Record<string, unknown>[] };
    workflow.methods[0].scopes = ['orders:write'];
    const issue = ofCode(findings(tree), 'SCOPE_UNDECLARED');
    expect(issue[0].message).toMatch(/is no Portal/);
  });
});

describe('failure-mapping', () => {
  it('says a guard\'s unmapped value once, at the guard entry, never per verb', () => {
    const issues = ofCode(findings(desk({ errors: [{ code: 'ORDER_NOT_FOUND', status: 404 }, { code: 'ORDER_ALREADY_PLACED', status: 409 }] })), 'ERROR_UNMAPPED');
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toMatch(/guard "api-key-check\.admit".*KEY_UNKNOWN.*submitOrder, getOrder/);
  });

  it('reads each transport\'s statuses', () => {
    const status = (transport: string, value: string | number): number => ofCode(
      findings(desk({ transport, errors: [{ code: 'ORDER_NOT_FOUND', status: value }] })), 'ERROR_MAPPING_TRANSPORT').length;
    expect(status('gRPC', 'NOT_FOUND')).toBe(0);
    expect(status('gRPC', '404')).toBe(1);
    expect(status('JSONRPC', -32001)).toBe(0);
    expect(status('CLI', 2)).toBe(0);
    expect(status('CLI', 300)).toBe(1);
    expect(status('HTTP', 600)).toBe(1);
  });

  it('reads a capability\'s failure values from the method its binding targets', () => {
    const tree = desk({ errors: [{ code: 'STOCK_SHORT', status: 409 }] });
    tree.types!.push({ id: 'stock-failure', kind: 'enum', subsystem: 'order-desk', description: 'Why stock could not be held.', values: [{ name: 'STOCK_SHORT' }] });
    const workflow = tree.interfaces!.find((i) => i.id === 'iorder_workflow') as { methods: Record<string, unknown>[] };
    workflow.methods[0].returns = 'result<string, stock-failure>';
    (tree.components![0] as Record<string, unknown>).dispatch = [{ capability: 'orders.place', component: 'order-workflow', method: 'placeOrder' }];
    expect(ofCode(findings(tree), 'ERROR_CODE_UNKNOWN')).toHaveLength(0);
  });

  it('leaves a code unjudged only while a carrier\'s foreign failure type is unread', () => {
    const tree = desk({ errors: [{ code: 'PAYMENT_DECLINED', status: 402 }] });
    const portal = tree.interfaces!.find((i) => i.id === 'iorder_portal') as { methods: Record<string, unknown>[] };
    portal.methods[0].returns = 'result<string, payments::decline>';
    const issues = findings(tree);
    expect(ofCode(issues, 'ERROR_CODE_UNKNOWN')).toHaveLength(0);
    // The readable verb and guard keep all their checks.
    expect(ofCode(issues, 'ERROR_UNMAPPED').length).toBeGreaterThan(0);
  });
});

describe('pipeline fields elsewhere', () => {
  it('refuses guards and errors on an abstract Portal and on a non-Portal', () => {
    const tree = desk({ errors: [{ code: 'ORDER_NOT_FOUND', status: 404 }] });
    const portal = tree.components![0] as Record<string, unknown>;
    portal.abstract = true;
    delete portal.transport;
    delete portal.invokedBy;
    const binds = ofCode(findings(tree), 'ABSTRACT_PORTAL_BINDS');
    expect(binds[0].message).toMatch(/guards, errors/);

    const other = desk();
    (other.components![2] as Record<string, unknown>).errors = [{ code: 'ORDER_NOT_FOUND', status: 404 }];
    const stray = ofCode(findings(other), 'UNEXPECTED_PORTAL_FIELD');
    expect(stray.some((i) => i.specId === 'order-workflow' && /"errors"/.test(i.message))).toBe(true);
  });

  it('holds an implementer Portal to the abstraction\'s scopes', () => {
    const tree = desk();
    tree.components!.push({ id: 'order-desk-contract', componentType: 'Portal', abstract: true, subsystem: 'order-desk', description: 'What every order desk serves.' });
    tree.interfaces!.push({ id: 'iorder_desk_contract', component: 'order-desk-contract', methods: [
      { name: 'submitOrder', description: 'Place a wholesale order.', returns: 'result<string, order-failure>', scopes: ['orders:write'] },
      { name: 'getOrder', description: 'Look up one wholesale order.', returns: 'result<string, order-failure>' },
    ] });
    (tree.interfaces!.find((i) => i.id === 'iorder_portal') as Record<string, unknown>).implements = ['order-desk-contract'];
    const mismatch = ofCode(findings(tree), 'IMPLEMENTS_MISMATCH');
    expect(mismatch).toHaveLength(1);
    expect(mismatch[0].message).toMatch(/scopes \[orders:write\] on the abstraction and \[\] here/);
  });

  it('reads a called verb\'s security from the guards that run for it', () => {
    const tree = desk({ guards: [{ component: 'api-key-check', method: 'admit', auth: API_KEY, verbs: ['submitOrder'] }] });
    tree.components!.push({ id: 'shop-sync-adapter', componentType: 'Adapter', subsystem: 'order-desk', description: 'Pushes shop orders to the desk.', dependsOn: ['order-portal'] });
    tree.interfaces!.push({ id: 'ishop_sync_adapter', component: 'shop-sync-adapter', methods: [{ name: 'pushOrder', description: 'Push one order.', returns: 'void' }] });
    tree.implementations!.push({ id: 'shop_sync_adapter_impl', contract: 'ishop_sync_adapter', methods: [{ name: 'pushOrder', narrative: [
      { stepNumber: 1, type: 'call', description: 'Submit the order.', targetComponent: 'order-portal', targetMethod: 'submitOrder', auth: { from: 'component:key-vault' } },
      { stepNumber: 2, type: 'call', description: 'Read it back.', targetComponent: 'order-portal', targetMethod: 'getOrder' },
    ] }] });
    const issues = findings(tree);
    // submitOrder is secured by the guard (the Portal has no auth): its source is resolved.
    expect(ofCode(issues, 'UNKNOWN_AUTH_SOURCE')).toHaveLength(1);
    // getOrder no guard secures, on a Portal with no auth: no credential is owed.
    expect(ofCode(issues, 'PORTAL_AUTH_UNMET')).toHaveLength(0);
  });

  it('reaches a guard method through the verbs it runs for', () => {
    const issues = findings(desk());
    expect(issues.filter((i) => /UNUSED_(METHOD|COMPONENT)/.test(i.code) && /api-key-check|iapi_key_check/.test(`${i.specId} ${i.message}`))).toEqual([]);
  });
});

describe('authoring follows the pipeline', () => {
  it('lists guard references in the spec index', () => {
    bind(desk({ guards: [{ component: 'api-key-check', method: 'admit', auth: API_KEY, verbs: ['submitOrder'] }] }));
    const index = scanAllSpecs();
    const byComponent = specIndexReferencesTo(index, [{ kind: 'component', id: 'api-key-check' }, { kind: 'interface', id: 'iapi_key_check' }]);
    expect(byComponent.map((r) => r.position)).toEqual(expect.arrayContaining(['guards[0].component', 'guards[0].method']));
    expect(specIndexMethodReferences(index, 'api-key-check', ['admit']).map((r) => r.position)).toContain('guards[0]');
    expect(specIndexMethodReferences(index, 'order-portal', ['submitOrder']).map((r) => r.position)).toContain('guards[0].verbs');
  });

  it('rewrites guards on a component rename and a method rename', () => {
    bind(desk({ guards: [{ component: 'api-key-check', method: 'admit', auth: API_KEY, verbs: ['submitOrder'] }] }));
    renameComponent('api-key-check', 'partner-key-check');
    invalidateSpecCache();
    renameMethod('partner-key-check', 'admit', 'verifyKey');
    invalidateSpecCache();
    renameMethod('order-portal', 'submitOrder', 'placeWholesaleOrder');
    invalidateSpecCache();
    const guards = loadComponentSpec('order-portal')!.guards!;
    expect(guards).toEqual([expect.objectContaining({ component: 'partner-key-check', method: 'verifyKey', verbs: ['placeWholesaleOrder'] })]);
  });

  it('names the stranded errors a moved verb leaves, and refuses stranding a guard', () => {
    const tree = desk({
      guards: [{ component: 'api-key-check', method: 'admit', auth: API_KEY, verbs: ['getOrder'] }],
      errors: [{ code: 'STOCK_SHORT', status: 409 }, { code: 'ORDER_NOT_FOUND', status: 404 }],
    });
    tree.types!.push({ id: 'stock-failure', kind: 'enum', subsystem: 'order-desk', description: 'Why stock could not be held.', values: [{ name: 'STOCK_SHORT' }] });
    (tree.interfaces!.find((i) => i.id === 'iorder_portal') as { methods: Record<string, unknown>[] }).methods[0].returns = 'result<string, stock-failure>';
    tree.components!.push({ id: 'wholesale-portal', componentType: 'Portal', transport: 'HTTP', subsystem: 'order-desk', description: 'The wholesale desk.', invokedBy: { kind: 'entry', caller: 'wholesalers' } });
    tree.interfaces!.push({ id: 'iwholesale_portal', component: 'wholesale-portal', methods: [{ name: 'listOrders', description: 'List orders.', returns: 'string' }] });
    tree.implementations!.push({ id: 'wholesale_portal_impl', contract: 'iwholesale_portal', methods: [{ name: 'listOrders', narrative: [{ stepNumber: 1, type: 'local', description: 'List them.' }] }] });
    bind(tree);
    const report = moveMethods('order-portal', 'wholesale-portal', ['submitOrder'], undefined, true);
    expect(report.strandedErrors).toEqual([expect.stringMatching(/^order-portal: STOCK_SHORT → 409/)]);
    expect(() => moveMethods('order-portal', 'wholesale-portal', ['getOrder'], undefined, true)).toThrow(/run only for moved verbs/);
  });

  it('sdd_move_methods prints the stranded failure mapping beside its report', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { createMcpServer } = await import('../../src/mcp/server.js');
    const tree = desk({ errors: [{ code: 'STOCK_SHORT', status: 409 }] });
    tree.types!.push({ id: 'stock-failure', kind: 'enum', subsystem: 'order-desk', description: 'Why stock could not be held.', values: [{ name: 'STOCK_SHORT' }] });
    (tree.interfaces!.find((i) => i.id === 'iorder_portal') as { methods: Record<string, unknown>[] }).methods[0].returns = 'result<string, stock-failure>';
    tree.components!.push({ id: 'wholesale-portal', componentType: 'Portal', transport: 'HTTP', subsystem: 'order-desk', description: 'The wholesale desk.', invokedBy: { kind: 'entry', caller: 'wholesalers' } });
    tree.interfaces!.push({ id: 'iwholesale_portal', component: 'wholesale-portal', methods: [{ name: 'listOrders', description: 'List orders.', returns: 'string' }] });
    tree.implementations!.push({ id: 'wholesale_portal_impl', contract: 'iwholesale_portal', methods: [{ name: 'listOrders', narrative: [{ stepNumber: 1, type: 'local', description: 'List them.' }] }] });
    bind(tree);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'request-pipeline', version: '0.0.1' });
    await Promise.all([createMcpServer().connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = (await client.callTool({ name: 'sdd_move_methods', arguments: { from: 'order-portal', to: 'wholesale-portal', methods: ['submitOrder'], dryRun: true } })) as { content?: { text?: string }[] };
      const text = (result.content ?? []).map((c) => c.text ?? '').join('\n');
      expect(text).toMatch(/STRANDED FAILURE MAPPING[^\n]*\n- order-portal: STOCK_SHORT → 409/);
    } finally {
      await client.close();
    }
  });

  it('re-points a guard whose method moves, and adds the dependency', () => {
    const tree = desk();
    tree.components!.push({ id: 'partner-check', componentType: 'Orchestrator', variant: 'guard', subsystem: 'order-desk', description: 'Checks partners.' });
    tree.interfaces!.push({ id: 'ipartner_check', component: 'partner-check', methods: [{ name: 'vouch', description: 'Vouch.', returns: 'void' }] });
    tree.implementations!.push({ id: 'partner_check_impl', contract: 'ipartner_check', methods: [{ name: 'vouch', narrative: [{ stepNumber: 1, type: 'local', description: 'Vouch.' }] }] });
    bind(tree);
    const report = moveMethods('api-key-check', 'partner-check', ['admit']);
    expect(report.moved).toBe(true);
    invalidateSpecCache();
    const portal = loadComponentSpec('order-portal')!;
    expect(portal.guards![0].component).toBe('partner-check');
    expect(portal.dependsOn).toContain('partner-check');
    expect(report.notices.join(' ')).toMatch(/must be an Orchestrator of the guard variant/);
  });

  it('folds a request pipeline section into the Portal\'s brief', () => {
    bind(desk({ errors: [{ code: 'ORDER_NOT_FOUND', status: 404 }], submitScopes: ['orders:write'] }));
    const brief = composeAgentBrief('order-portal');
    expect(brief.instructions).toMatch(/## Request pipeline/);
    expect(brief.instructions).toMatch(/1\. guard `api-key-check\.admit` — runs for every verb and capability; authenticates with apiKey/);
    expect(brief.instructions).toMatch(/`ORDER_NOT_FOUND` → 404/);
    expect(brief.instructions).toMatch(/verb `submitOrder`: secured by apiKey \(header `X-Api-Key`\) \(its guards\); scopes `orders:write`/);
    expect(brief.instructions).toMatch(/verb `submitOrder`: `ORDER_ALREADY_PLACED`/);
  });
});

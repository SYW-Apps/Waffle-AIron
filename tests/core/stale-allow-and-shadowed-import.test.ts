import { describe, it, expect, afterEach } from 'vitest';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { validateProject } from '../../src/core/validation.js';
import { buildImportFamily, type ImportFamily } from '../helpers/reference-family.js';
import { runRuleFixture, defineRuleFixture } from '../rules-matrix/harness.js';

// Two advisory findings: the stale-allow advice for a component's UNUSED_METHOD allow (it moved onto
// the contract in wairon 6.0.0), and the LOCAL_SHADOWS_IMPORT notice.

describe('a component\'s stale UNUSED_METHOD allow', () => {
  const tree = (componentAllow: unknown[]) => ({
    subsystems: [{ id: 'storefront', description: 'Customer-facing shop: checkout and order intake.' }],
    components: [
      {
        id: 'checkout-portal', componentType: 'Portal',
        invokedBy: { kind: 'entry', caller: 'Customers and partner systems outside this design call it over its transport.' },
        transport: 'HTTP', description: 'Public HTTP entry for placing orders.', dependsOn: ['checkout-orchestrator'],
      },
      {
        id: 'checkout-orchestrator', componentType: 'Orchestrator',
        description: 'Validates the cart and drives order placement and cancellation.',
        lint: { allow: componentAllow },
      },
    ],
    interfaces: [
      { id: 'icheckout_portal', component: 'checkout-portal', methods: [{ name: 'placeOrder', description: 'Accept a new order from the storefront client.' }] },
      {
        id: 'icheckout_orchestrator', component: 'checkout-orchestrator',
        methods: [
          { name: 'submitOrder', description: 'Validate the cart and reserve stock for the order.' },
          { name: 'cancelOrder', description: 'Cancel a placed order and release its reserved stock.' },
        ],
      },
    ],
    implementations: [
      {
        id: 'checkout_portal_impl', contract: 'icheckout_portal',
        methods: [{ name: 'placeOrder', narrative: [{ stepNumber: 1, type: 'call', description: 'Forward the incoming order to the checkout workflow.', targetComponent: 'checkout-orchestrator', targetMethod: 'submitOrder' }] }],
      },
      {
        id: 'checkout_orchestrator_impl', contract: 'icheckout_orchestrator',
        methods: [
          { name: 'submitOrder', narrative: [{ stepNumber: 1, type: 'local', description: 'Validate the cart and reserve stock for each line item.' }] },
          { name: 'cancelOrder', narrative: [{ stepNumber: 1, type: 'local', description: 'Mark the order cancelled and release the reserved stock.' }] },
        ],
      },
    ],
  });

  const run = (allow: unknown[]) =>
    runRuleFixture(defineRuleFixture({ code: 'UNUSED_LINT_ALLOW', expectFire: true, scenario: 'A checkout orchestrator carries a component-level allow.', tree: tree(allow) as never }));

  it('is told to move to the contract, naming it and the methods that fire', () => {
    const { matching } = run([{ code: 'UNUSED_METHOD', reason: 'Cancellation is wired next sprint.' }]);
    expect(matching).toHaveLength(1);
    const msg = matching[0].message;
    expect(msg).toContain('6.0.0');
    expect(msg).toContain('icheckout_orchestrator');
    expect(msg).toContain('"cancelOrder"');
    expect(msg).toContain('at: <method>');
    expect(msg).toContain('wairon doctor --fix');
    expect(msg).not.toContain('remove the stale allow');
    expect(msg.endsWith('Its reason: Cancellation is wired next sprint.')).toBe(true);
  });

  it('still gets the old advice for any other stale allow', () => {
    const { matching } = run([{ code: 'HOLLOW_TYPE', reason: 'Placeholder.' }]);
    expect(matching).toHaveLength(1);
    expect(matching[0].message).toContain('no such finding fired this run — remove the stale allow');
    expect(matching[0].message).not.toContain('6.0.0');
  });
});

describe('LOCAL_SHADOWS_IMPORT', () => {
  let family: ImportFamily | undefined;
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
    family?.cleanup();
    family = undefined;
  });

  async function shadowedByLocal() {
    const result = await validateProject({ memberDepth: 0 } as never);
    return result.issues.filter((i) => i.code === 'IMPORT_SHADOWED_BY_LOCAL');
  }

  async function shadows(topMembers: Record<string, unknown>, localType: boolean) {
    family = buildImportFamily();
    family.setTopMembers(topMembers);
    if (localType) family.addTopType('waffler-error', [{ name: 'code', type: 'number' }]);
    setProjectRoot(family.top);
    invalidateSpecCache();
    const result = await validateProject({ memberDepth: 0 } as never);
    return result.issues.filter((i) => i.code === 'LOCAL_SHADOWS_IMPORT');
  }

  it('fires, as a notice, for a bare local name a * import also supplies', async () => {
    const found = await shadows({ shared: { source: 'shared', use: ['*'] } }, true);
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('notice');
    expect(found[0].specId).toBe('report');
    expect(found[0].message).toContain('resolves to the local waffler-error');
    expect(found[0].message).toContain('shared::waffler-error, which members.shared.use: [*] also brings in, is hidden here');
  });

  it('is silent for a named import: IMPORT_SHADOWED_BY_LOCAL fires there instead', async () => {
    expect(await shadows({ shared: { source: 'shared', use: ['waffler-error'] } }, true)).toEqual([]);
    expect(await shadowedByLocal()).toHaveLength(1);
  });

  it('is silent when nothing imports the name', async () => {
    expect(await shadows({ shared: 'shared' }, true)).toEqual([]);
  });
});

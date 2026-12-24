import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import {
  saveSpec,
  invalidateSpecCache,
  loadInterfaceSpec,
  loadComponentSpec,
  loadImplementationSpec,
} from '../../src/core/specs.js';
import { updateSpecGated } from '../../src/core/authoring.js';
import { provisionProject } from '../../src/core/provision.js';
import { narrativeStepForeignFields, stepConfigVerdict } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// Authoring after the narrative detail field retired:
//  - assertsGuarantees is a call and dispatch field only: a retype drops it and
//    names it, and a stored one on any other step is FOREIGN_STEP_FIELD;
//  - an in-place step edit that changes the description names the fields it kept;
//  - an endpoint removal the caller states is never carried forward again.
// ---------------------------------------------------------------------------

const now = '2026-12-07T00:00:00.000Z';
const roots: string[] = [];
afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function project(): void {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-depth-writing-')));
  roots.push(root);
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  setProjectRoot(root);
  provisionProject('Shop');
  saveSpec('subsystem', {
    id: 'orders', name: 'orders', description: 'orders subsystem', parentSystem: 'Shop', publicInterfaces: [], trustedLinks: [],
    status: 'complete', createdAt: now, updatedAt: now,
  } as never);
}

const component = (id: string, componentType: string, extra: Record<string, unknown> = {}): void => {
  saveSpec('component', {
    id, name: id, description: `${id} component`, subsystem: 'orders', componentType, owns: [], dependsOn: [],
    status: 'complete', createdAt: now, updatedAt: now, ...extra,
  } as never);
};

describe('assertsGuarantees is a call and dispatch field', () => {
  const call = { stepNumber: 1, description: 'Charge the card', type: 'call', targetComponent: 'charges', targetMethod: 'charge', assertsGuarantees: ['idempotent'] };

  function seed(): void {
    project();
    component('checkout', 'Orchestrator', { dependsOn: ['charges'] });
    component('charges', 'Orchestrator');
    saveSpec('interface', {
      id: 'icheckout', name: 'ICheckout', description: 'c', component: 'checkout',
      methods: [{ name: 'pay', description: 'Pays the order and answers the receipt id', params: [], returns: 'void' }],
      status: 'complete', createdAt: now, updatedAt: now,
    } as never);
    saveSpec('implementation', {
      id: 'checkout_impl', name: 'Impl', description: 'i', contract: 'icheckout',
      methods: [{ name: 'pay', narrative: [call, { stepNumber: 2, description: 'Done', type: 'return', outcome: 'success' }] }],
      status: 'complete', createdAt: now, updatedAt: now,
    } as never);
    invalidateSpecCache();
  }

  it('a retype to a step that cannot carry it drops it, and the notice names it', () => {
    seed();
    const report = updateSpecGated('implementation', 'checkout_impl', {
      methods: [{ name: 'pay', narrative: [{ stepNumber: 1, type: 'local' }] }],
    });
    invalidateSpecCache();
    const step = loadImplementationSpec('checkout_impl')!.methods[0].narrative[0] as unknown as Record<string, unknown>;
    expect(step.assertsGuarantees).toBeUndefined();
    expect(step.targetComponent).toBeUndefined();
    expect(report.notices.join('\n')).toMatch(/step 1 of "pay" was retyped call -> local:.*assertsGuarantees/);
  });

  it('a retype between call and dispatch keeps it', () => {
    seed();
    const report = updateSpecGated('implementation', 'checkout_impl', {
      methods: [{ name: 'pay', narrative: [{ stepNumber: 1, type: 'dispatch', capability: 'charge' }] }],
    }, true);
    expect(report.notices.join('\n')).not.toMatch(/assertsGuarantees.*dropped/);
  });

  it('a stored one on a step that cannot carry it is FOREIGN_STEP_FIELD; on a call it is not', () => {
    const local = { stepNumber: 1, description: 'Work', type: 'local', assertsGuarantees: ['idempotent'] } as never;
    expect(narrativeStepForeignFields(local)).toEqual(['assertsGuarantees']);
    expect(stepConfigVerdict({ narrative: [local] }).problems.map((p) => p.code)).toEqual(['FOREIGN_STEP_FIELD']);
    expect(narrativeStepForeignFields(call as never)).toEqual([]);
  });
});

describe('an in-place step edit names the fields it kept', () => {
  const steps = [
    { stepNumber: 1, label: 'charge', description: 'Charge the card', type: 'call', targetComponent: 'charges', targetMethod: 'charge', detach: true },
    { stepNumber: 2, description: 'Done', type: 'return', outcome: 'success' },
  ];

  function seed(): void {
    project();
    component('checkout', 'Orchestrator', { dependsOn: ['charges'] });
    component('charges', 'Orchestrator');
    saveSpec('interface', {
      id: 'icheckout', name: 'ICheckout', description: 'c', component: 'checkout',
      methods: [{ name: 'pay', description: 'Pays the order and answers the receipt id', params: [], returns: 'void' }],
      status: 'complete', createdAt: now, updatedAt: now,
    } as never);
    saveSpec('implementation', {
      id: 'checkout_impl', name: 'Impl', description: 'i', contract: 'icheckout',
      methods: [{ name: 'pay', narrative: steps }],
      status: 'complete', createdAt: now, updatedAt: now,
    } as never);
    invalidateSpecCache();
  }
  const edit = (step: Record<string, unknown>, dryRun = false) =>
    updateSpecGated('implementation', 'checkout_impl', { methods: [{ name: 'pay', narrative: [step] }] }, dryRun);

  it('names the fields the stored step kept when the description changes', () => {
    seed();
    const report = edit({ stepNumber: 1, description: 'Refund the card' });
    const notice = report.notices.join('\n');
    expect(notice).toMatch(/step 1 of "pay" was edited in place/);
    expect(notice).toMatch(/kept targetComponent, targetMethod, detach/);
    expect(notice).not.toMatch(/kept[^.]*label/);
  });

  it('says nothing when the description is not changed, or the edit restates the fields', () => {
    seed();
    expect(edit({ stepNumber: 1, detach: false }, true).notices.join('\n')).not.toMatch(/edited in place/);
    expect(edit({ stepNumber: 1, description: 'Refund the card', targetComponent: 'charges', targetMethod: 'charge', detach: true }, true).notices.join('\n')).not.toMatch(/edited in place/);
  });

  it('a retype names what it dropped instead, never a kept-fields notice', () => {
    seed();
    const notice = edit({ stepNumber: 1, description: 'Just note it', type: 'local' }, true).notices.join('\n');
    expect(notice).toMatch(/was retyped call -> local/);
    expect(notice).not.toMatch(/edited in place/);
  });
});

describe('an endpoint removal the caller states is honoured', () => {
  it('removes the endpoints on a Custom Portal in one write, and the transport then moves to InProcess', () => {
    project();
    component('orders_portal', 'Portal', { transport: 'Custom' });
    saveSpec('interface', {
      id: 'iorders_portal', name: 'IOrdersPortal', description: 'p', component: 'orders_portal',
      methods: [
        { name: 'place', description: 'Places an order from a cart and answers its id', params: [], returns: 'void', endpoint: { transport: 'Custom', address: 'orders.place' } },
        { name: 'cancel', description: 'Cancels an order by id and answers whether it was open', params: [], returns: 'void', endpoint: { transport: 'Custom', address: 'orders.cancel' } },
      ],
      status: 'complete', createdAt: now, updatedAt: now,
    } as never);
    invalidateSpecCache();

    updateSpecGated('interface', 'iorders_portal', {
      methods: [
        { name: 'place', unset: ['endpoint'] },
        { name: 'cancel', unset: ['endpoint'] },
      ],
    });
    invalidateSpecCache();
    // The removal stays removed: the stored file says what the write's report said.
    expect(loadInterfaceSpec('iorders_portal')!.methods.map((m) => m.endpoint)).toEqual([undefined, undefined]);

    // With nothing bound, the transport may move to one that binds no endpoint.
    const report = updateSpecGated('component', 'orders_portal', { transport: 'InProcess' });
    expect(report.written).toBe(true);
    invalidateSpecCache();
    expect(loadComponentSpec('orders_portal')!.transport).toBe('InProcess');
  });

  it('a restatement that never mentions an endpoint keeps the stored one', () => {
    project();
    component('orders_portal', 'Portal', { transport: 'Custom' });
    saveSpec('interface', {
      id: 'iorders_portal', name: 'IOrdersPortal', description: 'p', component: 'orders_portal',
      methods: [{ name: 'place', description: 'Places an order from a cart and answers its id', params: [], returns: 'void', endpoint: { transport: 'Custom', address: 'orders.place' } }],
      status: 'complete', createdAt: now, updatedAt: now,
    } as never);
    invalidateSpecCache();
    saveSpec('interface', {
      id: 'iorders_portal', name: 'IOrdersPortal', description: 'p', component: 'orders_portal',
      methods: [{ name: 'place', description: 'Places an order from a cart and answers its id', params: [], returns: 'void' }],
      status: 'complete', createdAt: now, updatedAt: now,
    } as never);
    invalidateSpecCache();
    expect(loadInterfaceSpec('iorders_portal')!.methods[0].endpoint).toEqual({ transport: 'Custom', address: 'orders.place' });
  });
});

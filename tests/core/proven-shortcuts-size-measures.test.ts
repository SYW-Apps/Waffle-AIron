import { describe, it, expect } from 'vitest';
import { runRuleFixture, defineRuleFixture, type FixtureTree } from '../rules-matrix/harness.js';

// Proven shortcuts, the size and accumulation codes: EXCESSIVE_NARRATIVE_STEPS (steps),
// NARRATIVE_COMPLEXITY (score), UNNARRATED_COMPLEXITY (complexity), EXCESSIVE_DEPENDENCIES
// (dependencies), EXCESSIVE_METHOD_PARAMS (params) and, per spec, UNUSED_METHOD and
// UNCONSUMED_TOPIC (onSpec). An allow's `while` covers the finding while each value is within
// its limit and lapses the day one is not.

const WHY = 'The reviewer judged this size once, against the claim desk as it stands today.';

const SYSTEM = {
  name: 'Assurely',
  vision: 'Property insurance platform covering quoting, underwriting, claims intake, and settlement.',
};
const CLAIMS_SUB = { id: 'claims', description: 'Claim intake, underwriting review, and settlement decisions.' };

type Issue = { code: string; message: string; specId?: string; severity: string };

function issuesOf(code: string, tree: FixtureTree): Issue[] {
  return runRuleFixture(defineRuleFixture({ code, expectFire: true, scenario: 'Proven-shortcut allow judged against a measured size on the claim desk.', tree })).issues as Issue[];
}
const of = (issues: Issue[], code: string) => issues.filter((i) => i.code === code);

// ---------------------------------------------------------------------------
// Narrative trees: one reviewClaim method whose narrative varies.
// ---------------------------------------------------------------------------

function triageTree(narrative: object[], allow: unknown, rules?: Record<string, unknown>): FixtureTree {
  return {
    system: SYSTEM,
    subsystems: [CLAIMS_SUB],
    ...(rules ? { rules } : {}),
    components: [{ id: 'claim-triage-orchestrator', componentType: 'Orchestrator', description: 'Reviews an incoming claim and decides whether it proceeds to settlement.' }],
    interfaces: [{ id: 'iclaim_triage', component: 'claim-triage-orchestrator', methods: [{ name: 'reviewClaim', description: 'Review an incoming claim against the underwriting guards.' }] }],
    implementations: [{ id: 'claim_triage_impl', contract: 'iclaim_triage', lint: { allow: [allow] }, methods: [{ name: 'reviewClaim', narrative }] }],
  } as FixtureTree;
}

const CHECKS = [
  'policy-in-force', 'coverage-window', 'deductible', 'peril-covered', 'documentation',
  'prior-claim-history', 'reserve-ceiling', 'fraud-screen', 'adjuster-assignment', 'reinsurance-notice',
  'salvage-estimate', 'subrogation-lead',
];

function guards(count: number): object[] {
  const accept = count + 1;
  const reject = count + 2;
  return [
    ...CHECKS.slice(0, count).map((check, i) => ({
      stepNumber: i + 1,
      type: 'branch',
      description: `Guard ${i + 1}: does the claim satisfy the ${check} rule?`,
      condition: `the claim satisfies the ${check} rule`,
      onTrueStep: i + 2,
      onFalseStep: reject,
    })),
    { stepNumber: accept, type: 'return', description: 'Pass the claim through to settlement.', outcome: 'success' },
    { stepNumber: reject, type: 'return', description: 'Reject the claim and record the failing guard.', outcome: 'failure' },
  ];
}

function intake(count: number): object[] {
  return Array.from({ length: count }, (_, i) => ({
    stepNumber: i + 1,
    type: 'local',
    description: `Validate intake field number ${i + 1} recorded on the submitted claim.`,
  }));
}

// ---------------------------------------------------------------------------
// Open-method tree: a realized function with `branches` independent ifs
// (cyclomatic complexity branches + 1).
// ---------------------------------------------------------------------------

function quotaSource(branches: number): string {
  const ifs = Array.from({ length: branches }, (_, i) => `  if (amount > ${i}) { charge = charge + ${i}; }`);
  return ['export function applyCharge(amount: number): number {', '  let charge = amount;', ...ifs, '  return charge;', '}', ''].join('\n');
}

function quotaTree(branches: number, allow: unknown): FixtureTree {
  return {
    subsystems: [{ id: 'quota-billing', description: 'Usage-quota charge ledger for metered plans.' }],
    components: [{ id: 'quota-ledger-store', componentType: 'Store', description: 'Ledger of usage charges per subscription.', durability: 'read-through' }],
    interfaces: [{ id: 'iquota_ledger_store', component: 'quota-ledger-store', methods: [{ name: 'applyCharge', description: 'Apply one usage charge to the subscription ledger, honoring plan discounts and clamping.', effect: 'write' }] }],
    implementations: [{
      id: 'quota_ledger_store_impl',
      contract: 'iquota_ledger_store',
      sourcePath: 'src/quota/quota-ledger-store.ts',
      lint: { allow: [allow] },
      methods: [{ name: 'applyCharge', intent: 'Applies one usage charge to the subscription ledger, honoring plan discounts, burst multipliers and regional levies, and clamping the result to the allowed range.', narrative: [] }],
    }],
    files: { 'src/quota/quota-ledger-store.ts': quotaSource(branches) },
  } as FixtureTree;
}

// ---------------------------------------------------------------------------
// Dependencies and params.
// ---------------------------------------------------------------------------

const CHECKERS = [
  { id: 'eligibility-checker', description: "Checks a patient's insurance eligibility." },
  { id: 'triage-scorer', description: 'Scores intake urgency for triage.' },
  { id: 'consent-verifier', description: 'Verifies the required consent forms are on file.' },
  { id: 'identity-matcher', description: 'Matches the patient against the registry.' },
];

function intakeTree(deps: number, allow: unknown): FixtureTree {
  const used = CHECKERS.slice(0, deps);
  return {
    system: SYSTEM,
    subsystems: [{ id: 'patient-intake', description: 'Patient intake, eligibility, and consent handling.' }],
    rules: { complexity: { maxComponentDependencies: 2 } },
    components: [
      { id: 'visit-intake-orchestrator', componentType: 'Orchestrator', description: 'Coordinates the intake flow from eligibility to consent.', dependsOn: used.map((c) => c.id), lint: { allow: [allow] } },
      ...used.map((c) => ({ id: c.id, componentType: 'Orchestrator', dependencyClass: 'pure', subsystem: 'patient-intake', description: c.description })),
    ],
  } as FixtureTree;
}

const PARAM_NAMES = ['patientId', 'slotId', 'clinicianId', 'roomId', 'insurerId'];

function bookingTree(params: number, allow: unknown): FixtureTree {
  return {
    system: SYSTEM,
    subsystems: [{ id: 'scheduling', description: 'Appointment booking and slot management for the clinic.' }],
    rules: { complexity: { maxMethodParams: 2 } },
    components: [{ id: 'appointment-orchestrator', componentType: 'Orchestrator', description: 'Coordinates the appointment booking workflow end to end.' }],
    interfaces: [{
      id: 'ischeduling_api',
      component: 'appointment-orchestrator',
      lint: { allow: [allow] },
      methods: [{ name: 'bookVisit', description: 'Book a visit for a patient.', params: PARAM_NAMES.slice(0, params).map((name) => ({ name, type: 'string' })) }],
    }],
  } as FixtureTree;
}

// ---------------------------------------------------------------------------
// Accumulation trees.
// ---------------------------------------------------------------------------

const UNUSED = ['cancelOrder', 'refundOrder', 'holdOrder', 'splitOrder', 'mergeOrders'];

/** A portal entering the orchestrator; `unused` of its methods are never called. `allowed` of them carry an allow. */
function checkoutTree(unused: number, allowed: number, limit: number): FixtureTree {
  const names = UNUSED.slice(0, unused);
  return {
    subsystems: [{ id: 'storefront', description: 'Customer-facing shop: checkout and order intake.' }],
    components: [
      { id: 'checkout-portal', componentType: 'Portal', invokedBy: { kind: 'entry', caller: 'Customers and partner systems outside this design call it over its transport.' }, transport: 'HTTP', description: 'Public HTTP entry for placing orders.', dependsOn: ['checkout-orchestrator'] },
      { id: 'checkout-orchestrator', componentType: 'Orchestrator', description: 'Validates the cart and drives order placement and cancellation.' },
    ],
    interfaces: [
      { id: 'icheckout_portal', component: 'checkout-portal', methods: [{ name: 'placeOrder', description: 'Accept a new order from the storefront client.' }] },
      {
        id: 'icheckout_orchestrator',
        component: 'checkout-orchestrator',
        lint: { allow: names.slice(0, allowed).map((at) => ({ code: 'UNUSED_METHOD', at, reason: WHY, while: { onSpec: limit } })) },
        methods: [
          { name: 'submitOrder', description: 'Validate the cart and reserve stock for the order.' },
          ...names.map((name) => ({ name, description: `Carry out ${name} on a placed order and settle its stock.` })),
        ],
      },
    ],
    implementations: [
      { id: 'checkout_portal_impl', contract: 'icheckout_portal', methods: [{ name: 'placeOrder', narrative: [{ stepNumber: 1, type: 'call', description: 'Forward the incoming order to the checkout workflow.', targetComponent: 'checkout-orchestrator', targetMethod: 'submitOrder' }] }] },
      {
        id: 'checkout_orchestrator_impl',
        contract: 'icheckout_orchestrator',
        methods: [
          { name: 'submitOrder', narrative: [{ stepNumber: 1, type: 'local', description: 'Validate the cart and reserve stock for each line item.' }] },
          ...names.map((name) => ({ name, narrative: [{ stepNumber: 1, type: 'local', description: `Apply ${name} to the stored order.` }] })),
        ],
      },
    ],
  } as FixtureTree;
}

const TOPICS = ['shipment.dispatched', 'shipment.delivered', 'shipment.returned', 'shipment.lost', 'shipment.rerouted'];

function fulfillmentTree(topics: number, allowed: number, limit: number): FixtureTree {
  const used = TOPICS.slice(0, topics);
  return {
    subsystems: [{ id: 'fulfillment', description: 'Parcel dispatch and shipment tracking.' }],
    components: [{
      id: 'fulfillment-orchestrator',
      componentType: 'Orchestrator',
      description: 'Dispatches parcels and announces shipment events.',
      emits: used.map((topic) => ({ topic, event: topic.replace(/\W/g, ''), description: `Announces ${topic}.` })),
      lint: { allow: used.slice(0, allowed).map((at) => ({ code: 'UNCONSUMED_TOPIC', at, reason: WHY, while: { onSpec: limit } })) },
    }],
    interfaces: [{ id: 'ifulfillment_orchestrator', component: 'fulfillment-orchestrator', methods: [{ name: 'dispatchParcel', description: 'Dispatch a packed parcel with the booked carrier.' }] }],
  } as FixtureTree;
}

// ---------------------------------------------------------------------------
// The per-value codes, table-driven: holding, lapsing, and a limit past the cap.
// ---------------------------------------------------------------------------

interface ValueCase {
  code: string;
  measure: string;
  cap: number;
  /** The tree at a given size, its allow stating `while: { [measure]: limit }`. */
  build: (size: number, allow: unknown) => FixtureTree;
  /** The size the allow is written for, and a larger one. */
  size: number;
  grown: number;
  /** The site the finding names, which the allow must name too. */
  at?: string;
}

const CASES: ValueCase[] = [
  { code: 'EXCESSIVE_NARRATIVE_STEPS', measure: 'steps', cap: 100, build: (n, allow) => triageTree(intake(n), allow), size: 26, grown: 27, at: 'reviewClaim' },
  { code: 'NARRATIVE_COMPLEXITY', measure: 'score', cap: 40, build: (n, allow) => triageTree(guards(n), allow), size: 10, grown: 11, at: 'reviewClaim' },
  { code: 'UNNARRATED_COMPLEXITY', measure: 'complexity', cap: 30, build: (n, allow) => quotaTree(n, allow), size: 9, grown: 10 },
  { code: 'EXCESSIVE_DEPENDENCIES', measure: 'dependencies', cap: 30, build: (n, allow) => intakeTree(n, allow), size: 3, grown: 4 },
  { code: 'EXCESSIVE_METHOD_PARAMS', measure: 'params', cap: 12, build: (n, allow) => bookingTree(n, allow), size: 3, grown: 4 },
];

const allowFor = (c: ValueCase, limit: number) => ({ code: c.code, ...(c.at ? { at: c.at } : {}), reason: WHY, while: { [c.measure]: limit } });

/** What the finding measured, read off an unallowed run (the allow names another code, so it covers nothing). */
function measuredOf(c: ValueCase, size: number): number {
  const off = { code: 'UNUSED_COMPONENT', reason: WHY };
  const fired = of(issuesOf(c.code, c.build(size, off)), c.code);
  expect(fired.length).toBeGreaterThan(0);
  const probe = c.build(size, allowFor(c, 0));
  const lapsed = of(issuesOf(c.code, probe), c.code).find((i) => new RegExp(`${c.measure} is \\d+`).test(i.message));
  expect(lapsed, `${c.code} names its measure when the limit lapses`).toBeDefined();
  return Number(new RegExp(`${c.measure} is (\\d+)`).exec(lapsed!.message)![1]);
}

describe.each(CASES)('proven shortcuts: $code measures $measure', (c) => {
  it('stays silent while the value is within the limit', () => {
    const value = measuredOf(c, c.size);
    const issues = issuesOf(c.code, c.build(c.size, allowFor(c, value)));
    expect(of(issues, c.code)).toEqual([]);
    expect(of(issues, 'UNUSED_LINT_ALLOW')).toEqual([]);
    expect(of(issues, 'LINT_ALLOW_CONDITION_INVALID')).toEqual([]);
  });

  it('lapses once the value grows past the limit, naming the allow reason and the value', () => {
    const limit = measuredOf(c, c.size);
    const issues = issuesOf(c.code, c.build(c.grown, allowFor(c, limit)));
    const fired = of(issues, c.code);
    expect(fired).toHaveLength(1);
    expect(fired[0]!.message).toContain(WHY);
    expect(fired[0]!.message).toMatch(new RegExp(`${c.measure} is ${limit + 1}, above the allow's limit of ${limit}`));
    expect(of(issues, 'UNUSED_LINT_ALLOW')).toEqual([]);
  });

  it('names a limit above the cap, and the finding still fires', () => {
    const issues = issuesOf(c.code, c.build(c.size, allowFor(c, c.cap + 1)));
    const invalid = of(issues, 'LINT_ALLOW_CONDITION_INVALID');
    expect(invalid).toHaveLength(1);
    expect(invalid[0]!.message).toContain(`outside 0 to ${c.cap}`);
    expect(of(issues, c.code).length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// The per-spec counts.
// ---------------------------------------------------------------------------

describe('proven shortcuts: UNUSED_METHOD counts the contract per spec', () => {
  it('four allowed unused methods with onSpec 4 stay silent', () => {
    const issues = issuesOf('UNUSED_METHOD', checkoutTree(4, 4, 4));
    expect(of(issues, 'UNUSED_METHOD')).toEqual([]);
    expect(of(issues, 'UNUSED_LINT_ALLOW')).toEqual([]);
    expect(of(issues, 'LINT_ALLOW_CONDITION_INVALID')).toEqual([]);
  });

  it('a fifth unused method fires itself and lapses the four allows', () => {
    const fired = of(issuesOf('UNUSED_METHOD', checkoutTree(5, 4, 4)), 'UNUSED_METHOD');
    expect(fired).toHaveLength(5);
    expect(fired.filter((i) => /onSpec is 5, above the allow's limit of 4/.test(i.message))).toHaveLength(4);
    expect(fired.filter((i) => i.message.includes(WHY))).toHaveLength(4);
  });

  it('names a limit above the cap of 20', () => {
    const issues = issuesOf('UNUSED_METHOD', checkoutTree(1, 1, 21));
    expect(of(issues, 'LINT_ALLOW_CONDITION_INVALID')[0]!.message).toContain('outside 0 to 20');
    expect(of(issues, 'UNUSED_METHOD')).toHaveLength(1);
  });
});

describe('proven shortcuts: UNCONSUMED_TOPIC counts the component per spec', () => {
  it('four allowed unconsumed topics with onSpec 4 stay silent', () => {
    const issues = issuesOf('UNCONSUMED_TOPIC', fulfillmentTree(4, 4, 4));
    expect(of(issues, 'UNCONSUMED_TOPIC')).toEqual([]);
    expect(of(issues, 'UNUSED_LINT_ALLOW')).toEqual([]);
    expect(of(issues, 'LINT_ALLOW_CONDITION_INVALID')).toEqual([]);
  });

  it('a fifth unconsumed topic fires itself and lapses the four allows', () => {
    const fired = of(issuesOf('UNCONSUMED_TOPIC', fulfillmentTree(5, 4, 4)), 'UNCONSUMED_TOPIC');
    expect(fired).toHaveLength(5);
    expect(fired.filter((i) => /onSpec is 5, above the allow's limit of 4/.test(i.message))).toHaveLength(4);
    expect(fired.filter((i) => i.message.includes(WHY))).toHaveLength(4);
  });

  it('names a limit above the cap of 20', () => {
    const issues = issuesOf('UNCONSUMED_TOPIC', fulfillmentTree(1, 1, 21));
    expect(of(issues, 'LINT_ALLOW_CONDITION_INVALID')[0]!.message).toContain('outside 0 to 20');
    expect(of(issues, 'UNCONSUMED_TOPIC')).toHaveLength(1);
  });
});

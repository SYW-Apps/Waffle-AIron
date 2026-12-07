/**
 * Open-method family (src/core/rules/narrative/open-intent.ts and
 * open-complexity.ts): how deep a method is designed is read from what is
 * written. A method with narrative steps or declared calls is binding; one with
 * neither is OPEN and is implemented against its intent.
 *
 * Documented intents pinned here:
 *  - INTENT_FLOOR (warning, one severity): an open method must specify behavior
 *    as non-trivial prose (L4 intent or L3 description). A method with written
 *    steps or declared calls is not judged by it.
 *  - UNNARRATED_COMPLEXITY (warning): an open method whose realized function
 *    measures cyclomatic complexity above the configured threshold (exact AST
 *    grade only) — real branching may not hide behind an open method.
 */
import { defineRuleFixture } from '../harness.js';

/**
 * A realized store method with genuine branching: 9 independent if-statements
 * put the cyclomatic complexity at 10, above the default threshold of 8.
 */
const COMPLEX_QUOTA_SOURCE = `export interface ChargeContext {
  plan: string;
  used: number;
  quota: number;
  burst: boolean;
  region: string;
}

export function applyCharge(ctx: ChargeContext, amount: number): number {
  let charge = amount;
  if (ctx.plan === 'free') { charge = amount; }
  if (ctx.plan === 'pro') { charge = amount * 0.9; }
  if (ctx.plan === 'enterprise') { charge = amount * 0.8; }
  if (ctx.used > ctx.quota) { charge = charge * 1.5; }
  if (ctx.burst) { charge = charge * 1.2; }
  if (ctx.region === 'eu-west') { charge = charge + 0.01; }
  if (ctx.region === 'us-east') { charge = charge + 0.02; }
  if (charge < 0) { charge = 0; }
  if (charge > 1000) { charge = 1000; }
  return charge;
}
`;

/** The same contract realized as a simple pass-through: complexity well under the threshold. */
const SIMPLE_QUOTA_SOURCE = `export interface ChargeContext {
  plan: string;
  used: number;
  quota: number;
}

export function applyCharge(ctx: ChargeContext, amount: number): number {
  let charge = amount;
  if (ctx.used > ctx.quota) { charge = charge * 1.5; }
  return charge;
}
`;

function quotaLedgerTree(source: string) {
  return {
    subsystems: [{ id: 'quota-billing', description: 'Usage-quota charge ledger for metered plans.' }],
    components: [
      {
        id: 'quota-ledger-store',
        componentType: 'Store',
        description: 'Ledger of usage charges per subscription.',
        durability: 'read-through',
      },
    ],
    interfaces: [
      {
        id: 'iquota_ledger_store',
        component: 'quota-ledger-store',
        methods: [
          {
            name: 'applyCharge',
            description: 'Apply one usage charge to the subscription ledger, honoring plan discounts and clamping.',
            effect: 'write',
          },
        ],
      },
    ],
    implementations: [
      {
        id: 'quota_ledger_store_impl',
        contract: 'iquota_ledger_store',
        sourcePath: 'src/quota/quota-ledger-store.ts',
        methods: [
          {
            name: 'applyCharge',
            intent:
              'Applies one usage charge to the subscription ledger, honoring plan discounts, burst multipliers, and regional levies, and clamping the result to the allowed range.',
            narrative: [],
          },
        ],
      },
    ],
    files: { 'src/quota/quota-ledger-store.ts': source },
  };
}

export default [
  // -------------------------------------------------------------------------
  // INTENT_FLOOR — an open method states its intent
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'INTENT_FLOOR',
    severity: 'warning',
    anchoredTo: 'parcel_label_store_impl',
    expectFire: true,
    scenario:
      'The label store method has no narrative steps and no declared calls, so it is open, and its only behavioral prose is the placeholder-thin contract description "Fetch one row."',
    tree: {
      subsystems: [{ id: 'labeling', description: 'Carrier label storage for outbound parcels.' }],
      components: [
        {
          id: 'parcel-label-store',
          componentType: 'Store',
          description: 'Stores generated carrier labels per parcel.',
          durability: 'read-through',
        },
      ],
      interfaces: [
        {
          id: 'iparcel_label_store',
          component: 'parcel-label-store',
          methods: [{ name: 'getLabel', description: 'Fetch one row.' }],
        },
      ],
      implementations: [
        {
          id: 'parcel_label_store_impl',
          contract: 'iparcel_label_store',
          methods: [{ name: 'getLabel', narrative: [] }],
        },
      ],
    },
  }),
  defineRuleFixture({
    code: 'INTENT_FLOOR',
    severity: 'warning',
    anchoredTo: 'chargeback_orchestrator_impl',
    expectFire: true,
    scenario:
      'The chargeback orchestrator method is open (no steps, no declared calls) and its stated intent is the placeholder "Refund quickly." — one severity, whatever the stereotype.',
    tree: {
      subsystems: [{ id: 'chargebacks', description: 'Card chargeback handling.' }],
      components: [
        {
          id: 'chargeback-orchestrator',
          componentType: 'Orchestrator',
          description: 'Handles inbound card chargebacks.',
        },
      ],
      interfaces: [
        {
          id: 'ichargeback_orchestrator',
          component: 'chargeback-orchestrator',
          methods: [{ name: 'resolveChargeback', description: 'Resolve one inbound card chargeback case.' }],
        },
      ],
      implementations: [
        {
          id: 'chargeback_orchestrator_impl',
          contract: 'ichargeback_orchestrator',
          methods: [
            {
              name: 'resolveChargeback',
              intent: 'Refund quickly.',
              narrative: [],
            },
          ],
        },
      ],
    },
  }),
  defineRuleFixture({
    code: 'INTENT_FLOOR',
    expectFire: false,
    reason: 'The intent prose states what the method does and how it fails, clearing the floor an implementer can be held to.',
    scenario:
      'The label store method specifies its behavior as substantive intent prose covering lookup, regeneration, and failure.',
    tree: {
      subsystems: [{ id: 'labeling', description: 'Carrier label storage for outbound parcels.' }],
      components: [
        {
          id: 'parcel-label-store',
          componentType: 'Store',
          description: 'Stores generated carrier labels per parcel.',
          durability: 'read-through',
        },
      ],
      interfaces: [
        {
          id: 'iparcel_label_store',
          component: 'parcel-label-store',
          methods: [{ name: 'getLabel', description: 'Fetch the stored carrier label for a parcel.' }],
        },
      ],
      implementations: [
        {
          id: 'parcel_label_store_impl',
          contract: 'iparcel_label_store',
          methods: [
            {
              name: 'getLabel',
              intent:
                'Fetches the stored carrier label PDF for a parcel by its id, returning a not-found outcome when no label was ever generated for it.',
              narrative: [],
            },
          ],
        },
      ],
    },
  }),
  defineRuleFixture({
    code: 'INTENT_FLOOR',
    expectFire: false,
    reason: 'The method has written steps, so it is binding: its steps are its design and the intent floor does not judge it.',
    scenario:
      'The refund orchestrator method carries a two-step narrative while its contract description is the thin "Refund it." — written steps, not prose, are what it is implemented against.',
    tree: {
      subsystems: [{ id: 'refunds', description: 'Customer refund processing.' }],
      components: [
        {
          id: 'refund-orchestrator',
          componentType: 'Orchestrator',
          description: 'Processes customer refund requests.',
        },
      ],
      interfaces: [
        {
          id: 'irefund_orchestrator',
          component: 'refund-orchestrator',
          methods: [{ name: 'issueRefund', description: 'Refund it.' }],
        },
      ],
      implementations: [
        {
          id: 'refund_orchestrator_impl',
          contract: 'irefund_orchestrator',
          methods: [
            {
              name: 'issueRefund',
              narrative: [
                { stepNumber: 1, type: 'local', description: 'Look up the captured amount for the returned order.' },
                { stepNumber: 2, type: 'return', description: 'Report the refund issued.', outcome: 'success' },
              ],
            },
          ],
        },
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // UNNARRATED_COMPLEXITY — real branching may not hide behind an open method
  // -------------------------------------------------------------------------
  defineRuleFixture({
    code: 'UNNARRATED_COMPLEXITY',
    severity: 'warning',
    anchoredTo: 'quota_ledger_store_impl',
    expectFire: true,
    scenario:
      'The quota store method is open (an intent, no steps, no declared calls), but the realized applyCharge function measures cyclomatic complexity 10 — real branching hiding behind the open method.',
    tree: quotaLedgerTree(COMPLEX_QUOTA_SOURCE),
  }),
  defineRuleFixture({
    code: 'UNNARRATED_COMPLEXITY',
    expectFire: false,
    reason: 'The realized function is a simple clamp with complexity well under the threshold, so the open method hides nothing.',
    scenario:
      'The quota store\'s realized applyCharge is a single-branch pass-through, comfortably below the unnarrated-complexity threshold.',
    tree: quotaLedgerTree(SIMPLE_QUOTA_SOURCE),
  }),
];

/**
 * LINT_ALLOW_CONDITION_INVALID (src/core/rules/integrity/lint-allows.ts): a
 * lint.allow that states a `while` (a proven shortcut) must name only measures
 * its code declares, each with a limit from zero to the measure's cap. The
 * fire fixture states a limit past the cap, the control the shortcut as it is
 * meant to be written.
 */
import { defineRuleFixture, type FixtureTree } from '../harness.js';

const WHY = 'The replenishment planner is the only caller of the stock file and uses it in a few calls.';

/** The replenishment planner reaches sqlite directly; only its implementation's allow varies. */
function replenishmentTree(allow: unknown): FixtureTree {
  return {
    system: { name: 'MediBook', vision: 'Clinic appointment booking platform covering scheduling, inventory, and partner integrations.' },
    subsystems: [{ id: 'inventory', description: 'Medical supply stock tracking for the clinic.' }],
    components: [
      { id: 'replenishment-planner', componentType: 'Orchestrator', subsystem: 'inventory', description: 'Plans nightly stock reorders from the stock file.' },
    ],
    interfaces: [
      { id: 'ireplenishment_planner', component: 'replenishment-planner', methods: [{ name: 'planReorders', description: 'Plan the nightly reorder batch.' }] },
    ],
    implementations: [
      {
        id: 'replenishment_planner_impl',
        contract: 'ireplenishment_planner',
        reaches: ['sqlite'],
        lint: { allow: [allow] },
        methods: [{ name: 'planReorders', narrative: [{ stepNumber: 1, type: 'local', description: 'Compute the reorder quantities from the stock file.' }] }],
      },
    ],
    files: { '.wai/catalogue/sqlite.yaml': 'id: sqlite\nname: sqlite\nkind: library\n' },
  } as FixtureTree;
}

export default [
  defineRuleFixture({
    code: 'LINT_ALLOW_CONDITION_INVALID',
    severity: 'warning',
    anchoredTo: 'replenishment_planner_impl',
    expectFire: true,
    scenario:
      'The replenishment planner allows its direct sqlite reach as a proven shortcut but states a callSites limit of 50, far past the cap the rule accepts.',
    tree: replenishmentTree({ code: 'EXTERNAL_ON_LOGIC_COMPONENT', reason: WHY, while: { reachers: 1, callSites: 50 } }),
  }),
  defineRuleFixture({
    code: 'LINT_ALLOW_CONDITION_INVALID',
    expectFire: false,
    reason: 'The condition names only measures the code declares, each with a limit within its cap: a shortcut the rule can prove.',
    scenario: 'The replenishment planner allows its direct sqlite reach as a proven shortcut with reachers 1 and callSites 4.',
    tree: replenishmentTree({ code: 'EXTERNAL_ON_LOGIC_COMPONENT', reason: WHY, while: { reachers: 1, callSites: 4 } }),
  }),
];

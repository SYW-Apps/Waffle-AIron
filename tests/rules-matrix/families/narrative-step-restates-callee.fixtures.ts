/**
 * Step-restates-callee family (src/core/rules/heuristic/step-restates-callee.ts).
 *
 * Documented intent pinned here:
 *  - STEP_RESTATES_CALLEE (notice): a call step says why its caller calls and
 *    what it does with the answer; what the callee does is its contract's
 *    description. A call step over 200 characters whose content words are at
 *    least half words of the callee's own contract description restates the
 *    callee, and the restated part belongs to that contract.
 */
import { defineRuleFixture } from '../harness.js';

const SYSTEM = {
  name: 'Harborline',
  vision: 'Container shipping platform covering shipment tracking, carrier rates and delay alerts.',
};

const CALLEE_DESCRIPTION =
  'Look a shipment up by its tracking number, read the latest container scan from the shipment records, and answer where the container is now with the port and the time of the last scan.';

/** A long step that retells the callee's description. */
const RESTATING_STEP =
  'Look the shipment up by its tracking number, read the latest container scan from the shipment records, and answer where the container is now with the port and the time of the last scan, so the customer sees the position.';

/** A long step that says why the caller calls: few of its words are the callee's. */
const PURPOSE_STEP =
  'The customer opens the tracking page after a delay alert and expects one clear answer, so the portal hands the number typed into the page to the lookup and then renders whatever comes back, including a refusal when nothing is known.';

function tree(stepDescription: string, targetComponent = 'shipment-lookup-orchestrator') {
  return {
    system: SYSTEM,
    subsystems: [{ id: 'tracking', description: 'Shipment tracking for customers and the operations desk.' }],
    components: [
      {
        id: 'tracking-portal',
        componentType: 'Portal',
        transport: 'Custom',
        description: 'Customer-facing API answering where a shipment is.',
        dependsOn: ['shipment-lookup-orchestrator'],
      },
      { id: 'shipment-lookup-orchestrator', componentType: 'Orchestrator', description: 'Looks a shipment up for the tracking surfaces.' },
    ],
    interfaces: [
      { id: 'itracking_portal', component: 'tracking-portal', methods: [{ name: 'trackShipment', description: 'Answer where a shipment is.' }] },
      { id: 'ishipment_lookup', component: 'shipment-lookup-orchestrator', methods: [{ name: 'trackShipment', description: CALLEE_DESCRIPTION }] },
    ],
    implementations: [
      {
        id: 'tracking_portal_impl',
        contract: 'itracking_portal',
        methods: [{
          name: 'trackShipment',
          narrative: [
            { stepNumber: 1, type: 'call', description: stepDescription, targetComponent, targetMethod: 'trackShipment' },
            { stepNumber: 2, type: 'return', description: 'Return the answer.', outcome: 'position' },
          ],
        }],
      },
    ],
  };
}

export default [
  defineRuleFixture({
    code: 'STEP_RESTATES_CALLEE',
    severity: 'notice',
    anchoredTo: 'tracking_portal_impl',
    expectFire: true,
    scenario: 'The tracking portal\'s call step retells the shipment lookup\'s own description word for word.',
    tree: tree(RESTATING_STEP),
  }),
  defineRuleFixture({
    code: 'STEP_RESTATES_CALLEE',
    expectFire: false,
    reason: 'A long step that says why the portal calls and what it does with the answer shares under half its words with the callee.',
    scenario: 'The tracking portal\'s long call step explains why it calls the lookup and what it renders afterwards.',
    tree: tree(PURPOSE_STEP),
  }),
  defineRuleFixture({
    code: 'STEP_RESTATES_CALLEE',
    expectFire: false,
    reason: 'A short step is never judged: it is under 200 characters.',
    scenario: 'The tracking portal\'s short call step repeats the lookup\'s words.',
    tree: tree('Look the shipment up by its tracking number and answer where the container is now.'),
  }),
  defineRuleFixture({
    code: 'STEP_RESTATES_CALLEE',
    expectFire: false,
    reason: 'The callee belongs to another project, whose contract descriptions this project does not compare.',
    scenario: 'The tracking portal long restating call step names a lookup of another project.',
    tree: tree(RESTATING_STEP, 'ledger::shipment-lookup'),
  }),
];

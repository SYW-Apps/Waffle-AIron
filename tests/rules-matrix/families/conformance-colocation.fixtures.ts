/**
 * COLOCATION_OUTGROWN fixtures (src/core/rules/conformance/colocation.ts) — the day a
 * guest sharing a source file grows logic of its own.
 *
 * Documented intent: in a file shared by more than one module, the module with the most
 * statements is the host and every other module a guest; a guest has outgrown the file when
 * any ONE of its methods exceeds complexity 5 or 15 statements. The number of methods never
 * counts, a pattern and its owned members are one module, and a component with no body in
 * the file is no guest.
 */
import { defineRuleFixture } from '../harness.js';

const SYSTEM = {
  name: 'MediBook',
  vision: 'Clinic appointment booking platform covering scheduling, patient records, and partner integrations.',
};

const SCHEDULING_SUB = { id: 'scheduling', description: 'Appointment booking and slot management.' };

const COMPONENTS = [
  { id: 'visit-planner-orchestrator', componentType: 'Orchestrator', subsystem: 'scheduling', description: 'Plans upcoming visits by matching requests against open slots.' },
  { id: 'slot-scorer-orchestrator', componentType: 'Orchestrator', subsystem: 'scheduling', dependencyClass: 'pure', description: 'Scores an open slot for a visit request.' },
];

const INTERFACES = [
  { id: 'ivisit_planner', component: 'visit-planner-orchestrator', methods: [{ name: 'planVisit', description: 'Plan the next visit for a patient.' }] },
  { id: 'islot_scorer', component: 'slot-scorer-orchestrator', methods: [{ name: 'scoreSlot', description: 'Score one open slot for a request.' }] },
];

const IMPLEMENTATIONS = [
  {
    id: 'visit_planner_impl',
    contract: 'ivisit_planner',
    sourcePath: 'src/scheduling/visit-planner.ts',
    methods: [{ name: 'planVisit', narrative: [{ stepNumber: 1, type: 'local', description: 'Match the request against open slots and emit a visit plan.' }] }],
  },
  {
    id: 'slot_scorer_impl',
    contract: 'islot_scorer',
    sourcePath: 'src/scheduling/visit-planner.ts',
    methods: [{ name: 'scoreSlot', narrative: [{ stepNumber: 1, type: 'local', description: 'Score the slot by its distance and clinician load.' }] }],
  },
];

/** The host: a planner with a body of real size. */
const HOST_SOURCE = [
  'export function planVisit(patientId: string, slots: string[]): string[] {',
  '  const plan: string[] = [];',
  '  let skipped = 0;',
  '  for (const slot of slots) {',
  '    if (slot.startsWith(patientId)) {',
  '      plan.push(slot);',
  '    } else {',
  '      skipped++;',
  '    }',
  '  }',
  '  if (skipped > slots.length) plan.length = 0;',
  '  return plan;',
  '}',
];

const TREE = (guestBody: string[]) => ({
  system: SYSTEM,
  subsystems: [SCHEDULING_SUB],
  components: COMPONENTS,
  interfaces: INTERFACES,
  implementations: IMPLEMENTATIONS,
  files: { 'src/scheduling/visit-planner.ts': [...HOST_SOURCE, '', ...guestBody, ''].join(String.fromCharCode(10)) },
});

export default [
  defineRuleFixture({
    code: 'COLOCATION_OUTGROWN',
    severity: 'notice',
    anchoredTo: 'slot_scorer_impl',
    expectFire: true,
    scenario:
      'The slot scorer shares the visit planner file, and its scoreSlot grew six decisions of its own in one expression: distance bands, clinician load and cancellations are branching logic that no longer fits a shortcut.',
    tree: TREE([
      'export function scoreSlot(distanceKm: number, load: number, cancelled: boolean): number {',
      '  return (distanceKm < 5 && load < 3) || (distanceKm < 10 && load < 5) || (cancelled && load < 2) ? 100 : 0;',
      '}',
    ]),
  }),
  defineRuleFixture({
    code: 'COLOCATION_OUTGROWN',
    expectFire: false,
    reason: 'The guest only forwards a value: complexity 1 and one statement, far below both limits, which is exactly what the shortcut fits.',
    scenario:
      'The slot scorer shares the visit planner file and its scoreSlot is a one-line weighting of the distance, so it has no logic of its own.',
    tree: TREE([
      'export function scoreSlot(distanceKm: number): number {',
      '  return 100 - distanceKm;',
      '}',
    ]),
  }),
];

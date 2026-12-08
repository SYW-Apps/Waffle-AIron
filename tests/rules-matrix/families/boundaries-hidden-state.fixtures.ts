/**
 * HIDDEN_STATE fixtures (src/core/rules/conformance/hidden-state.ts) — the enforcement
 * half of the fields-vs-Store criterion, statically approximated.
 *
 * Documented intent: module-scope MUTABLE bindings (`let`/`var`) in a source
 * file mapped EXCLUSIVELY to stateless logic (Orchestrators) are held state
 * hiding outside a Store. The check is deliberately conservative (documented):
 *  - exact analysis grade only;
 *  - files also mapped to a data/boundary component, or to a Supervisor or
 *    Actor (which hold runtime state by definition), are exempt (N:1 collapse);
 *  - a module-scope const container counts only when a function body writes it
 *    by name; one filled while the module loads is wiring.
 *
 * The fixtures materialize a real TypeScript source file via tree.files and
 * map it with sourcePath, so the finding is proven through the real
 * source-analysis pipeline.
 */
import { defineRuleFixture } from '../harness.js';

const SYSTEM = {
  name: 'MediBook',
  vision: 'Clinic appointment booking platform covering scheduling, patient records, and partner integrations.',
};

const SCHEDULING_SUB = { id: 'scheduling', description: 'Appointment booking and slot management.' };

const PLANNER_COMPONENT = {
  id: 'visit-planner-orchestrator',
  componentType: 'Orchestrator',
  subsystem: 'scheduling',
  description: 'Plans upcoming visits by matching requests against open slots.',
};

const PLANNER_INTERFACE = {
  id: 'ivisit_planner',
  component: 'visit-planner-orchestrator',
  methods: [{ name: 'planVisit', description: 'Plan the next visit for a patient.' }],
};

const PLANNER_IMPL = {
  id: 'visit_planner_impl',
  contract: 'ivisit_planner',
  sourcePath: 'src/scheduling/visit-planner.ts',
  methods: [
    {
      name: 'planVisit',
      narrative: [{ stepNumber: 1, type: 'local', description: 'Match the request against open slots and emit a visit plan.' }],
    },
  ],
};

export default [
  defineRuleFixture({
    code: 'HIDDEN_STATE',
    severity: 'warning',
    anchoredTo: 'visit_planner_impl',
    expectFire: true,
    scenario:
      'The visit planner orchestrator\'s source file keeps the last planned roster in a module-scope let binding, hiding held state inside a logic component instead of a Store.',
    tree: {
      system: SYSTEM,
      subsystems: [SCHEDULING_SUB],
      components: [PLANNER_COMPONENT],
      interfaces: [PLANNER_INTERFACE],
      implementations: [PLANNER_IMPL],
      files: {
        'src/scheduling/visit-planner.ts': [
          '// Visit planner — matches booking requests against open clinician slots.',
          'let lastPlannedRoster: string[] = [];',
          '',
          'export function planVisit(patientId: string): void {',
          '  lastPlannedRoster = [...lastPlannedRoster, patientId];',
          '}',
          '',
        ].join('\n'),
      },
    },
  }),
  defineRuleFixture({
    code: 'HIDDEN_STATE',
    severity: 'warning',
    anchoredTo: 'visit_planner_impl',
    expectFire: true,
    scenario:
      'The visit planner orchestrator\'s source file records each planned patient in a const-bound set that its function writes after the module loaded.',
    tree: {
      system: SYSTEM,
      subsystems: [SCHEDULING_SUB],
      components: [PLANNER_COMPONENT],
      interfaces: [PLANNER_INTERFACE],
      implementations: [PLANNER_IMPL],
      files: {
        'src/scheduling/visit-planner.ts': [
          '// Visit planner — matches booking requests against open clinician slots.',
          'const plannedPatients = new Set<string>();',
          '',
          'export function planVisit(patientId: string): void {',
          '  plannedPatients.add(patientId);',
          '}',
          '',
        ].join('\n'),
      },
    },
  }),
  defineRuleFixture({
    code: 'HIDDEN_STATE',
    expectFire: false,
    reason:
      'The module holds only a const container filled while the module loads (wiring, not held state), and no let/var module state exists.',
    scenario:
      'The visit planner orchestrator\'s source file builds its roster cache in a const-bound map while the module loads and only reads it afterwards, so no state is written after construction.',
    tree: {
      system: SYSTEM,
      subsystems: [SCHEDULING_SUB],
      components: [PLANNER_COMPONENT],
      interfaces: [PLANNER_INTERFACE],
      implementations: [PLANNER_IMPL],
      files: {
        'src/scheduling/visit-planner.ts': [
          '// Visit planner — matches booking requests against open clinician slots.',
          'const plannedRosterCache: Map<string, string[]> = new Map();',
          'plannedRosterCache.set(\'seed\', []);',
          '',
          'export function planVisit(patientId: string): void {',
          '  plannedRosterCache.get(patientId);',
          '}',
          '',
        ].join('\n'),
      },
    },
  }),
  defineRuleFixture({
    code: 'HIDDEN_STATE',
    expectFire: false,
    reason:
      'The shared file is ALSO mapped to a Store implementation, and files mapped to any data component are exempt (the documented N:1 collapse — the state is the Store\'s business).',
    scenario:
      'The visit planner file holds a module-scope let binding, but the same file also realizes the roster cache store, so the state belongs to the mapped Store.',
    tree: {
      system: SYSTEM,
      subsystems: [SCHEDULING_SUB],
      components: [
        PLANNER_COMPONENT,
        {
          id: 'roster-cache-store',
          componentType: 'Store',
          subsystem: 'scheduling',
          description: 'Holds the cached roster of planned visits.',
        },
      ],
      interfaces: [
        PLANNER_INTERFACE,
        {
          id: 'iroster_cache',
          component: 'roster-cache-store',
          methods: [{ name: 'rememberRoster', description: 'Remember the latest planned roster.' }],
        },
      ],
      implementations: [
        PLANNER_IMPL,
        {
          id: 'roster_cache_impl',
          contract: 'iroster_cache',
          sourcePath: 'src/scheduling/visit-planner.ts',
          methods: [
            {
              name: 'rememberRoster',
              narrative: [{ stepNumber: 1, type: 'local', description: 'Replace the cached roster with the newly planned one.' }],
            },
          ],
        },
      ],
      files: {
        'src/scheduling/visit-planner.ts': [
          '// Visit planner + its co-located roster cache store realization.',
          'let lastPlannedRoster: string[] = [];',
          '',
          'export function planVisit(patientId: string): void {',
          '  lastPlannedRoster = [...lastPlannedRoster, patientId];',
          '}',
          '',
          'export function rememberRoster(roster: string[]): void {',
          '  lastPlannedRoster = roster;',
          '}',
          '',
        ].join('\n'),
      },
    },
  }),
  defineRuleFixture({
    code: 'HIDDEN_STATE',
    expectFire: false,
    reason:
      'A method dialed conformance: off names generated or vendored code, so the file it names is no mapping evidence against the orchestrator — the dial is read per method, not only per implementation.',
    scenario:
      'The visit planner orchestrator realizes planVisit in a generated slot table module whose method is dialed conformance off, and that generated module keeps a module-scope let binding.',
    tree: {
      system: SYSTEM,
      subsystems: [SCHEDULING_SUB],
      components: [PLANNER_COMPONENT],
      interfaces: [PLANNER_INTERFACE],
      implementations: [
        {
          ...PLANNER_IMPL,
          methods: [
            {
              name: 'planVisit',
              sourcePath: 'src/scheduling/generated/slot-table.ts',
              conformance: 'off',
              narrative: [{ stepNumber: 1, type: 'local', description: 'Match the request against open slots and emit a visit plan.' }],
            },
          ],
        },
      ],
      files: {
        'src/scheduling/visit-planner.ts': [
          '// Visit planner — matches booking requests against open clinician slots.',
          'export const plannerName = \'visit-planner\';',
          '',
        ].join('\n'),
        'src/scheduling/generated/slot-table.ts': [
          '// GENERATED from the clinic slot schema — do not edit.',
          'let slotTable: Record<string, string> = {};',
          '',
          'export function planVisit(patientId: string): void {',
          '  slotTable[patientId] = \'next-open-slot\';',
          '}',
          '',
        ].join('\n'),
      },
    },
  }),
];

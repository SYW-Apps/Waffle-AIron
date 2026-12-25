import { describe, it, expect } from 'vitest';
import { defineRuleFixture, runRuleFixture } from '../rules-matrix/harness.js';
import { ownEntry } from '../../src/models/code-model.js';
import colocationFixtures from '../rules-matrix/families/conformance-colocation.fixtures.js';

// The code model keys a file's facts by function name in plain objects, so a
// function named like a member of the object prototype (`constructor`,
// `toString`, `hasOwnProperty`) must be read as an own entry: a plain
// `facts.functionBodies[name]` answers Object.prototype's member, a function,
// and a rule iterating it fails the whole validation run.

const PLANNER = (source: string) => ({
  system: { name: 'Parcelworks', vision: 'Ships parcels for web shops across the Benelux.' },
  subsystems: [{ id: 'routing', description: 'Delivery route planning.' }],
  components: [{ id: 'route-planner', componentType: 'Orchestrator', dependencyClass: 'pure', description: 'Plans the delivery route of a parcel.' }],
  interfaces: [{ id: 'iroute_planner', component: 'route-planner', methods: [
    { name: 'planRoute', params: [{ name: 'parcelId', type: 'string' }], returns: 'string' },
    { name: 'toString', params: [], returns: 'string' },
  ] }],
  implementations: [{
    id: 'route_planner_impl',
    contract: 'iroute_planner',
    sourcePath: 'src/routing/route-planner.ts',
    methods: [
      { name: 'planRoute', narrative: [{ stepNumber: 1, type: 'local', description: 'Plan the route for the parcel from its depot.' }] },
      { name: 'toString', narrative: [{ stepNumber: 1, type: 'local', description: 'Name the planner.' }] },
    ],
  }],
  files: { 'src/routing/route-planner.ts': source },
});

// A class whose constructor reads the clock, and module functions named toString and hasOwnProperty.
const SOURCE = [
  'export class Planner {',
  '  readonly createdAt: number;',
  '  constructor() {',
  '    this.createdAt = Date.now();',
  '  }',
  '}',
  '',
  'export function planRoute(parcelId: string): string {',
  '  return `${parcelId}@${new Planner().createdAt}`;',
  '}',
  '',
  'export function toString(): string {',
  '  return `planner ${Math.random()}`;',
  '}',
  '',
  'export function hasOwnProperty(): boolean {',
  '  return toString().length > 0;',
  '}',
  '',
].join('\n');

describe('COLOCATION_OUTGROWN with an unrealized second method named like a prototype member', () => {
  // The rule's own firing fixture: the slot scorer's scoreSlot outgrew the shared file.
  const outgrown = colocationFixtures.find((f) => f.code === 'COLOCATION_OUTGROWN' && f.expectFire)!;
  for (const second of ['describeSelf', 'toString', 'valueOf', 'hasOwnProperty']) {
    it(`fires when the guest also declares ${second}, which has no body in the file`, () => {
      const tree = structuredClone(outgrown.tree) as typeof outgrown.tree & {
        interfaces: { id: string; methods: { name: string; description?: string }[] }[];
        implementations: { id: string; methods: { name: string; narrative: unknown[] }[] }[];
      };
      tree.interfaces.find((i) => i.id === 'islot_scorer')!.methods.push({ name: second, description: 'Describe the scorer.' });
      tree.implementations.find((i) => i.id === 'slot_scorer_impl')!.methods.push({
        name: second, narrative: [{ stepNumber: 1, type: 'local', description: 'Describe the scorer by name.' }],
      });
      const run = runRuleFixture(defineRuleFixture({ ...outgrown, tree }));
      expect(run.matching.map((i) => i.specId)).toContain('slot_scorer_impl');
    });
  }
});

describe('rules over functions named like prototype members', () => {
  it('ownEntry answers only own entries', () => {
    const record: Record<string, number[]> = { planRoute: [1] };
    expect(ownEntry(record, 'planRoute')).toEqual([1]);
    for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) expect(ownEntry(record, name)).toBeUndefined();
    expect(ownEntry({ constructor: [2] } as Record<string, number[]>, 'constructor')).toEqual([2]);
  });

  it('validates a pure planner with a class constructor holding calls and functions named toString and hasOwnProperty', () => {
    const run = runRuleFixture(defineRuleFixture({
      code: 'PLATFORM_CALL_IN_LOGIC',
      severity: 'warning',
      anchoredTo: 'route_planner_impl',
      expectFire: true,
      scenario: 'The pure route planner names itself with Math.random() in a function named toString.',
      tree: PLANNER(SOURCE),
    }));
    // The read in `toString` is judged as any function's: the rule reads its sites, not Object.prototype.toString.
    const messages = run.matching.map((i) => i.message).join('\n');
    expect(messages).toContain('function "toString"');
    expect(messages).toContain('Math.random');
    // The colocated toString/hasOwnProperty functions hold one body each: no colocation finding claims two.
    expect(run.issues.filter((i) => i.code.startsWith('COLOCAT') && /toString|hasOwnProperty|constructor/.test(i.message))).toEqual([]);
  });
});

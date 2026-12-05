import { describe, it, expect } from 'vitest';
import { runRuleFixture } from '../rules-matrix/harness.js';
import type { FixtureTree, RuleFixture } from '../rules-matrix/harness.js';

// ---------------------------------------------------------------------------
// Rule catch-errors: the error a catch names against what the guarded calls
// can raise, judged only where that is a closed list (an enum, or a kinded
// value-object), never where the label is prose over an open error.
// ---------------------------------------------------------------------------

const CODE = 'CATCH_ERROR_UNDECLARED';

const TYPES = [
  { id: 'slot-failure', name: 'SlotFailure', kind: 'enum', subsystem: 'parcel-booking', description: 'Why a pickup slot could not be reserved.', values: [{ name: 'full' }, { name: 'closed' }] },
  { id: 'error-kind', kind: 'enum', subsystem: 'parcel-booking', description: 'Which kind of carrier refusal this is.', values: [{ name: 'expired' }, { name: 'refused' }] },
  {
    id: 'carrier-refusal', kind: 'value-object', subsystem: 'parcel-booking', description: 'A refusal from the carrier.', discriminator: 'kind',
    fields: [
      { name: 'kind', type: 'error-kind', description: 'Which refusal this is.' },
      { name: 'reason', type: 'string', description: 'What the carrier said.', when: ['refused'] },
    ],
  },
  { id: 'carrier-fault', kind: 'value-object', subsystem: 'parcel-booking', description: 'An open carrier fault.', fields: [{ name: 'message', type: 'string', description: 'What went wrong.' }] },
];

/** The booking orchestrator calls two carrier-gateway methods whose returns the test chooses. */
function bookingTree(reserveReturns: string, narrative: object[], releaseReturns = 'void'): FixtureTree {
  return {
    subsystems: [{ id: 'parcel-booking', description: 'Books pickup slots for outbound parcels.' }],
    components: [
      { id: 'booking-orchestrator', componentType: 'Orchestrator', description: 'Books pickups.', dependsOn: ['carrier-gateway'] },
      { id: 'carrier-gateway', componentType: 'Adapter', description: 'Talks to the carrier.' },
    ],
    interfaces: [
      {
        id: 'icarrier_gateway', component: 'carrier-gateway',
        methods: [
          { name: 'reserveSlot', description: 'Reserve a pickup slot.', returns: reserveReturns },
          { name: 'releaseSlot', description: 'Release a reserved slot.', returns: releaseReturns },
        ],
      },
      { id: 'ibooking_orchestrator', component: 'booking-orchestrator', methods: [{ name: 'bookPickup', description: 'Book one pickup.' }] },
    ],
    implementations: [{ id: 'booking_orchestrator_impl', contract: 'ibooking_orchestrator', methods: [{ name: 'bookPickup', narrative }] }],
    types: TYPES,
  };
}

const call = (stepNumber: number, method: string, catches?: object[]) => ({
  stepNumber, type: 'call', description: `Call ${method} on the carrier.`, targetComponent: 'carrier-gateway', targetMethod: method, ...(catches ? { catches } : {}),
});
const handler = (stepNumber: number) => ({ stepNumber, type: 'local', description: 'Handle the carrier error.' });
const done = (stepNumber: number) => ({ stepNumber, type: 'return', description: 'Report the pickup booked.', outcome: 'success' });

/** A call step catching `label`. */
const guardedCall = (label: string) => [call(1, 'reserveSlot', [{ error: label, step: 3 }]), done(2), handler(3), done(4)];

function fired(tree: FixtureTree) {
  const fixture = { code: CODE, expectFire: true, scenario: 'x', tree } as unknown as RuleFixture;
  return runRuleFixture(fixture).matching;
}

describe('catch-errors', () => {
  it('accepts an enum E, its values and E itself on a call catch', () => {
    for (const label of ['full', 'closed', 'slot-failure', 'SlotFailure']) {
      expect(fired(bookingTree('result<void, slot-failure>', guardedCall(label))), label).toHaveLength(0);
    }
  });

  it('reports a label that is neither E nor one of its values', () => {
    const hits = fired(bookingTree('result<void, slot-failure>', guardedCall('overbooked')));
    expect(hits).toHaveLength(1);
    expect(hits[0].severity).toBe('warning');
    expect(hits[0].specId).toBe('booking_orchestrator_impl');
    expect(hits[0].message).toContain('overbooked');
    expect(hits[0].message).toContain('"full"');
  });

  it('accepts a kind of a kinded E, and reports one that is no kind', () => {
    expect(fired(bookingTree('result<void, carrier-refusal>', guardedCall('expired')))).toHaveLength(0);
    expect(fired(bookingTree('result<void, carrier-refusal>', guardedCall('carrier-refusal')))).toHaveLength(0);
    expect(fired(bookingTree('result<void, carrier-refusal>', guardedCall('lost')))).toHaveLength(1);
  });

  it('accepts panic and any', () => {
    expect(fired(bookingTree('result<void, slot-failure>', guardedCall('panic')))).toHaveLength(0);
    expect(fired(bookingTree('result<void, slot-failure>', guardedCall('any')))).toHaveLength(0);
  });

  it('stays silent on an open E (a value-object with no discriminator)', () => {
    expect(fired(bookingTree('result<void, carrier-fault>', guardedCall('audit append failure')))).toHaveLength(0);
  });

  it('stays silent when the guarded call declares no result error', () => {
    expect(fired(bookingTree('void', guardedCall('audit append failure')))).toHaveLength(0);
  });

  it('stays silent on a try body that mixes a closed call with an open one', () => {
    const narrative = [
      { stepNumber: 1, type: 'try', description: 'Guard the booking calls.', endStep: 3, catches: [{ error: 'overbooked', step: 5 }] },
      call(2, 'reserveSlot'),
      call(3, 'releaseSlot'),
      done(4),
      handler(5),
      done(6),
    ];
    expect(fired(bookingTree('result<void, slot-failure>', narrative))).toHaveLength(0);
  });

  it('reports a try whose body calls are all closed and whose catch names none of them', () => {
    const narrative = [
      { stepNumber: 1, type: 'try', description: 'Guard the booking calls.', endStep: 3, catches: [{ error: 'overbooked', step: 5 }] },
      call(2, 'reserveSlot'),
      call(3, 'releaseSlot'),
      done(4),
      handler(5),
      done(6),
    ];
    const hits = fired(bookingTree('result<void, slot-failure>', narrative, 'result<void, carrier-refusal>'));
    expect(hits).toHaveLength(1);
    expect(hits[0].message).toContain('step 1');
    const ok = narrative.map(s => (s.type === 'try' ? { ...s, catches: [{ error: 'refused', step: 5 }] } : s));
    expect(fired(bookingTree('result<void, slot-failure>', ok, 'result<void, carrier-refusal>'))).toHaveLength(0);
  });
});

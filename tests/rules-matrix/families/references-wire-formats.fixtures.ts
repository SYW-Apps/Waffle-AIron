/**
 * WIRE_FORMAT_INVALID fixtures (src/core/rules/integrity/wire-formats.ts).
 *
 * Documented intent: a type's `wire` says how a named scalar travels on this
 * project's own wire, and an enum value's `wire` how the wire spells it. A wire
 * format no reader can honour is an error: wire on anything but a named scalar,
 * a time zone on a type holding no date or datetime, bool spellings on a type
 * holding no bool or spelling true and false alike, an `as` that is no wire
 * primitive, a regex that does not compile, or two enum values sharing one wire
 * spelling. Two values sharing a NAME with no wire stated are the enum rule's.
 */
import { defineRuleFixture } from '../harness.js';

const SYSTEM = { name: 'Parcelworks', vision: 'Ships parcels for web shops across the Benelux.' };
const SHIPPING = { id: 'shipping', description: 'Parcel intake, labels and delivery planning.' };

const deliveryDate = (wire: Record<string, unknown>) => ({
  id: 'delivery_date', kind: 'value-object', holds: 'date', fields: [], wire,
});

export default [
  defineRuleFixture({
    code: 'WIRE_FORMAT_INVALID',
    severity: 'error',
    anchoredTo: 'delivery_date',
    expectFire: true,
    scenario: 'The delivery date travels as YYYY-MM-DD text, but its declared pattern leaves a group open, so no client can compile the exported OpenAPI pattern.',
    tree: {
      system: SYSTEM,
      subsystems: [SHIPPING],
      types: [deliveryDate({ as: 'string', grammar: 'YYYY-MM-DD', regex: '^(\\d{4}-\\d{2}-\\d{2}$', example: '2026-12-14' })],
    },
  }),
  defineRuleFixture({
    code: 'WIRE_FORMAT_INVALID',
    severity: 'error',
    anchoredTo: 'fragile_flag',
    expectFire: true,
    scenario: 'The fragile flag is a bool the carrier API spells as text, but both spellings are "Y", so a reader could not tell a fragile parcel from a sturdy one.',
    tree: {
      system: SYSTEM,
      subsystems: [SHIPPING],
      types: [{ id: 'fragile_flag', kind: 'value-object', holds: 'bool', fields: [], wire: { spellings: { true: 'Y', false: 'Y' } } }],
    },
  }),
  defineRuleFixture({
    code: 'WIRE_FORMAT_INVALID',
    severity: 'error',
    anchoredTo: 'parcel_state',
    expectFire: true,
    scenario: 'The parcel state enum spells both "shipped" and "sorted" as "S" on the wire, so the tracking page could not tell a sorted parcel from a shipped one.',
    tree: {
      system: SYSTEM,
      subsystems: [SHIPPING],
      types: [{ id: 'parcel_state', kind: 'enum', fields: [], values: [{ name: 'shipped', wire: 'S' }, { name: 'sorted', wire: 'S' }, { name: 'delivered', wire: 'D' }] }],
    },
  }),
  defineRuleFixture({
    code: 'WIRE_FORMAT_INVALID',
    expectFire: false,
    reason: 'A named scalar holding a date, sent as string text with a grammar, a compiling pattern, a time zone and an example, is a wire format every reader can honour.',
    scenario: 'The delivery date travels as YYYY-MM-DD text in the Amsterdam time zone, with a pattern every client compiles.',
    tree: {
      system: SYSTEM,
      subsystems: [SHIPPING],
      types: [deliveryDate({ as: 'string', grammar: 'YYYY-MM-DD', regex: '^\\d{4}-\\d{2}-\\d{2}$', timeZone: 'Europe/Amsterdam', example: '2026-12-14' })],
    },
  }),
  defineRuleFixture({
    code: 'WIRE_FORMAT_INVALID',
    expectFire: false,
    reason: 'Each enum value has its own wire spelling, and a value stating none is spelled by its name, which no stated spelling collides with.',
    scenario: 'The parcel state enum spells "shipped" as "S" and "sorted" as "O", and "delivered" travels under its own name.',
    tree: {
      system: SYSTEM,
      subsystems: [SHIPPING],
      types: [{ id: 'parcel_state', kind: 'enum', fields: [], values: [{ name: 'shipped', wire: 'S' }, { name: 'sorted', wire: 'O' }, { name: 'delivered' }] }],
    },
  }),
  defineRuleFixture({
    code: 'WIRE_FORMAT_INVALID',
    severity: 'error',
    anchoredTo: 'wire_value',
    expectFire: true,
    scenario: 'The carrier webhook payload is held as any value, but nothing says which wire format, so no reader knows whether it is MessagePack or JSON.',
    tree: {
      system: SYSTEM,
      subsystems: [SHIPPING],
      types: [{ id: 'wire_value', kind: 'value-object', holds: 'any', fields: [] }],
    },
  }),
  defineRuleFixture({
    code: 'WIRE_FORMAT_INVALID',
    severity: 'error',
    anchoredTo: 'wire_value',
    expectFire: true,
    scenario: 'The carrier webhook payload is any MessagePack value, but also claims to travel as a string, which narrows an opaque value.',
    tree: {
      system: SYSTEM,
      subsystems: [SHIPPING],
      types: [{ id: 'wire_value', kind: 'value-object', holds: 'any', fields: [], wire: { format: 'msgpack', as: 'string' } }],
    },
  }),
  defineRuleFixture({
    code: 'WIRE_FORMAT_INVALID',
    severity: 'error',
    anchoredTo: 'delivery_date',
    expectFire: true,
    scenario: 'The delivery date names a wire format, which only an open value names; a date travels as the date it holds.',
    tree: {
      system: SYSTEM,
      subsystems: [SHIPPING],
      types: [deliveryDate({ format: 'msgpack' })],
    },
  }),
  defineRuleFixture({
    code: 'WIRE_FORMAT_INVALID',
    expectFire: false,
    reason: 'An open value naming its wire format, with nothing narrowing it, is a wire format every reader can honour.',
    scenario: 'The carrier webhook payload is any MessagePack value, and says so.',
    tree: {
      system: SYSTEM,
      subsystems: [SHIPPING],
      types: [{ id: 'wire_value', kind: 'value-object', holds: 'any', fields: [], wire: { format: 'msgpack' } }],
    },
  }),
  defineRuleFixture({
    code: 'WIRE_FORMAT_INVALID',
    severity: 'error',
    anchoredTo: 'wire_value',
    expectFire: true,
    scenario: 'The carrier webhook payload names its format "MessagePack", which a consumer pinning "msgpack" would read as another encoding.',
    tree: {
      system: SYSTEM,
      subsystems: [SHIPPING],
      types: [{ id: 'wire_value', kind: 'value-object', holds: 'any', fields: [], wire: { format: 'MessagePack' } }],
    },
  }),
];

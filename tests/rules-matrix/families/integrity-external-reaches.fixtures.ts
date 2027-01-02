/**
 * External-reach fixtures (src/core/rules/integrity/external-reaches.ts).
 *
 * Documented intents pinned here: every reach an implementation declares
 * (`reaches: [id | id@version]`) resolves in the catalogue of the project that
 * owns the implementation (`.wai/catalogue/<id>.yaml`).
 *  - EXTERNAL_SYSTEM_UNKNOWN (error): the reach names no entry of the catalogue.
 *  - EXTERNAL_VERSION_UNKNOWN (error): the reach names a version the entry does
 *    not list.
 *  - EXTERNAL_VERSION_MISSING (warning): the entry lists versions and the reach
 *    names none, since which version the code reaches is part of the decision.
 *  - EXTERNAL_CATALOGUE_INVALID (error, on the project's L0): a catalogue file
 *    that does not read as an entry.
 *  - EXTERNAL_SYSTEM_IS_OWN_CODE (warning): a reached entry that is, ignoring
 *    case and separators, the id of one of the project's own subsystems.
 */
import { defineRuleFixture, type FixtureTree } from '../harness.js';

const SYSTEM = {
  name: 'ParcelHub',
  vision: 'Parcel shipping platform that books carriers and tracks deliveries for online shops.',
};

/** The carrier catalogue entry: PostNL, with versions when the scenario needs them. */
const POSTNL = (versions: string): string => `id: postnl\nname: PostNL\nkind: api\n${versions}`;

/** A carrier adapter whose implementation reaches whatever `reaches` says, with `catalogue` files laid down. */
const carrierTree = (reaches: string[], catalogue: Record<string, string>, subsystem = 'shipping'): FixtureTree => ({
  system: SYSTEM,
  subsystems: [{ id: subsystem, description: 'Carrier booking and parcel labels.' }],
  components: [{ id: 'carrier-adapter', componentType: 'Adapter', subsystem, description: 'Books parcels with the carrier.' }],
  interfaces: [{ id: 'icarrier', component: 'carrier-adapter', methods: [{ name: 'bookParcel', description: 'Book one parcel with the carrier.' }] }],
  implementations: [{
    id: 'carrier_impl',
    contract: 'icarrier',
    reaches,
    methods: [{ name: 'bookParcel', narrative: [{ stepNumber: 1, type: 'local', description: 'Send the booking request to the carrier and keep its tracking code.' }] }],
  }],
  files: Object.fromEntries(Object.entries(catalogue).map(([file, text]) => [`.wai/catalogue/${file}`, text])),
});

const VERSIONS = 'versions:\n  - id: v4\n    status: deprecated\n  - id: v5\n    status: current\n';

export default [
  defineRuleFixture({
    code: 'EXTERNAL_SYSTEM_UNKNOWN',
    severity: 'error',
    anchoredTo: 'carrier_impl',
    expectFire: true,
    scenario: 'The carrier adapter reaches postnl, but the project\'s catalogue holds no postnl entry yet.',
    tree: carrierTree(['postnl'], { 'dhl.yaml': 'id: dhl\nname: DHL\nkind: api\n' }),
  }),
  defineRuleFixture({
    code: 'EXTERNAL_SYSTEM_UNKNOWN',
    expectFire: false,
    reason: 'The reach names an entry the catalogue holds.',
    scenario: 'The carrier adapter reaches postnl, which the project\'s catalogue lists as a partner API.',
    tree: carrierTree(['postnl'], { 'postnl.yaml': POSTNL('') }),
  }),

  defineRuleFixture({
    code: 'EXTERNAL_VERSION_UNKNOWN',
    severity: 'error',
    anchoredTo: 'carrier_impl',
    expectFire: true,
    scenario: 'The carrier adapter reaches postnl@v9, but the catalogue entry lists only v4 and v5.',
    tree: carrierTree(['postnl@v9'], { 'postnl.yaml': POSTNL(VERSIONS) }),
  }),
  defineRuleFixture({
    code: 'EXTERNAL_VERSION_UNKNOWN',
    expectFire: false,
    reason: 'The version the reach names is one the entry lists.',
    scenario: 'The carrier adapter reaches postnl@v5, which the catalogue entry lists as current.',
    tree: carrierTree(['postnl@v5'], { 'postnl.yaml': POSTNL(VERSIONS) }),
  }),

  defineRuleFixture({
    code: 'EXTERNAL_VERSION_MISSING',
    severity: 'warning',
    anchoredTo: 'carrier_impl',
    expectFire: true,
    scenario: 'The carrier adapter reaches postnl without a version although the catalogue entry lists v4 and v5.',
    tree: carrierTree(['postnl'], { 'postnl.yaml': POSTNL(VERSIONS) }),
  }),
  defineRuleFixture({
    code: 'EXTERNAL_VERSION_MISSING',
    expectFire: false,
    reason: 'An entry that lists no versions has none to name, so a bare reach is complete.',
    scenario: 'The carrier adapter reaches postnl, whose catalogue entry lists no versions.',
    tree: carrierTree(['postnl'], { 'postnl.yaml': POSTNL('') }),
  }),

  defineRuleFixture({
    code: 'EXTERNAL_CATALOGUE_INVALID',
    severity: 'error',
    anchoredTo: 'ParcelHub',
    expectFire: true,
    scenario: 'A catalogue file of the parcel project is not readable YAML, so its entry cannot be read.',
    tree: carrierTree(['postnl'], { 'postnl.yaml': POSTNL(''), 'dhl.yaml': 'id: [unclosed\n' }),
  }),
  defineRuleFixture({
    code: 'EXTERNAL_CATALOGUE_INVALID',
    expectFire: false,
    reason: 'Every catalogue file reads as an entry whose id is its file name.',
    scenario: 'The parcel project\'s catalogue holds the postnl and dhl entries, both well formed.',
    tree: carrierTree(['postnl'], { 'postnl.yaml': POSTNL(''), 'dhl.yaml': 'id: dhl\nname: DHL\nkind: api\n' }),
  }),

  defineRuleFixture({
    code: 'EXTERNAL_SYSTEM_IS_OWN_CODE',
    severity: 'warning',
    anchoredTo: 'carrier_impl',
    expectFire: true,
    scenario: 'The carrier adapter reaches a catalogue entry named shipping, which is the id of the project\'s own shipping subsystem.',
    tree: carrierTree(['shipping'], { 'shipping.yaml': 'id: shipping\nname: Shipping\nkind: library\n' }),
  }),
  defineRuleFixture({
    code: 'EXTERNAL_SYSTEM_IS_OWN_CODE',
    expectFire: false,
    reason: 'The reached entry is somebody else\'s system, named after no subsystem, member or external of the project.',
    scenario: 'The carrier adapter reaches the postnl entry, while the project\'s own subsystem is called shipping.',
    tree: carrierTree(['postnl'], { 'postnl.yaml': POSTNL('') }),
  }),
];

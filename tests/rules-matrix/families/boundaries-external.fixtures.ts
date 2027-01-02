/**
 * External-boundary fixtures (src/core/rules/heuristic/external-binding.ts and
 * external-boundaries.ts).
 *
 * Documented intents pinned here (all warnings):
 *  - EXTERNAL_ON_LOGIC_COMPONENT: only data-layer stereotypes (Adapter/Store/
 *    Registry/Index) should reach an external system directly — and a Portal,
 *    the transport seam, reaches the framework serving its endpoints, never a
 *    system a data-layer component reaches.
 *  - EXTERNAL_NAME_IN_CONTRACT: L3 contract IDENTIFIERS must stay
 *    intent-language — even on the owning component's own interface (the
 *    contract is the swap seam). Two documented identifier surfaces
 *    exercised: the method name and a param type.
 *  - EXTERNAL_LEAKAGE: references outside the declaring component's ownership
 *    tree are leakage. One pair per documented reference site: component
 *    surfaces, the shared type space (no owning exemption), interface prose,
 *    and implementation narrative. Prose INSIDE the owning scope may name the
 *    system (honest documentation) — the component-site control pins that too.
 *
 * Only the tokens of catalogue entries a design reaches are policed (no
 * hardcoded vendor lists), so each tree opts in by declaring
 * `reaches: [postgresql]` on the stock ledger store's implementation, with the
 * entry in the project's catalogue (`.wai/catalogue/postgresql.yaml`).
 *
 * A system whose name is also an ordinary word of the tree declares the
 * tokens it is matched by in its catalogue entry (`matches`): the `yaml`
 * package is named after the format every config spec talks about, so its bare
 * id would report the format as leaked vendor text. The last pair pins both
 * halves: the format word is no longer policed, a declared token still is.
 */
import { defineRuleFixture, type FixtureSpecInput, type FixtureTree, type RuleFixture } from '../harness.js';

/** The catalogue entries these trees reach: id → the entry file's extra keys. */
const CATALOGUE: Record<string, string> = {
  postgresql: '',
  express: '',
  yaml: 'matches: [yaml package, parseDocument]\n',
};

/** The tree with one catalogue file (`.wai/catalogue/<id>.yaml`) per entry its implementations reach. */
function withCatalogue(tree: FixtureTree): FixtureTree {
  const ids = new Set<string>();
  for (const impl of tree.implementations ?? []) {
    for (const reach of ((impl as { reaches?: string[] }).reaches ?? [])) ids.add(reach.split('@')[0]);
  }
  const files = Object.fromEntries([...ids].map((id) => [`.wai/catalogue/${id}.yaml`, `id: ${id}\nname: ${id}\nkind: library\n${CATALOGUE[id] ?? ''}`]));
  return { ...tree, files: { ...files, ...(tree.files ?? {}) } };
}

const fixture = (f: RuleFixture): RuleFixture => defineRuleFixture({ ...f, tree: withCatalogue(f.tree) });

const SYSTEM = {
  name: 'MediBook',
  vision: 'Clinic appointment booking platform covering scheduling, inventory, and partner integrations.',
};

const INVENTORY_SUB = { id: 'inventory', description: 'Medical supply stock tracking for the clinic.' };

const STOCK_STORE = (description: string): FixtureSpecInput => ({
  id: 'stock-ledger-store',
  componentType: 'Store',
  subsystem: 'inventory',
  description,
});

const STOCK_STORE_NEUTRAL = STOCK_STORE('Holds the stock movement ledger.');

/** The declaring L4: reaches postgresql on the stock ledger store (the system's home). */
const STOCK_LEDGER_IMPL = {
  id: 'stock_ledger_impl',
  contract: 'istock_ledger',
  reaches: ['postgresql'],
  methods: [{ name: 'recordMovement', narrative: [{ stepNumber: 1, type: 'local', description: 'Append the stock movement to the ledger.' }] }],
};

const STOCK_LEDGER_INTERFACE = {
  id: 'istock_ledger',
  component: 'stock-ledger-store',
  methods: [{ name: 'recordMovement', description: 'Append one stock movement to the ledger.' }],
};

/**
 * A config-file adapter binding the `yaml` package. Its name is also the file
 * format, so it declares the tokens that mark the package instead.
 */
const SUPPLY_CONFIG_ADAPTER: FixtureSpecInput = {
  id: 'supply-config-adapter',
  componentType: 'Adapter',
  subsystem: 'inventory',
  description: 'Reads and writes the YAML supply export, keeping its comments.',
};

const SUPPLY_CONFIG_INTERFACE = {
  id: 'isupply_config',
  component: 'supply-config-adapter',
  methods: [{ name: 'readThresholds', description: 'The reorder thresholds the supply export holds.' }],
};

const SUPPLY_CONFIG_IMPL = {
  id: 'supply_config_impl',
  contract: 'isupply_config',
  reaches: ['yaml'],
  methods: [{ name: 'readThresholds', narrative: [{ stepNumber: 1, type: 'local', description: 'Parse the YAML export with parseDocument from the yaml package.' }] }],
};

/** The booking API Portal, reaching what `reaches` says. */
const BOOKING_PORTAL: FixtureSpecInput = {
  id: 'booking-portal',
  componentType: 'Portal',
  subsystem: 'inventory',
  transport: 'HTTP',
  description: 'The supply booking HTTP API the clinic front desk calls.',
  dependsOn: ['replenishment-orchestrator'],
  invokedBy: { kind: 'entry', caller: 'The clinic front-desk web app, over HTTPS' },
};

const bookingPortalTree = (reaches: string[]) => ({
  system: SYSTEM,
  subsystems: [INVENTORY_SUB],
  components: [BOOKING_PORTAL, REPLENISH_ORCH('Plans nightly stock reorders from current levels.'), STOCK_STORE_NEUTRAL],
  interfaces: [
    STOCK_LEDGER_INTERFACE,
    { id: 'ireplenishment', component: 'replenishment-orchestrator', methods: [{ name: 'planReorders', description: 'Plan the nightly reorder batch.' }] },
    { id: 'ibooking_portal', component: 'booking-portal', methods: [{ name: 'bookSupply', description: 'Book one supply delivery.' }] },
  ],
  implementations: [
    STOCK_LEDGER_IMPL,
    { id: 'replenishment_impl', contract: 'ireplenishment', methods: [{ name: 'planReorders', narrative: [{ stepNumber: 1, type: 'local', description: 'Compute the reorder quantities from current stock levels.' }] }] },
    { id: 'booking_portal_impl', contract: 'ibooking_portal', reaches, methods: [{ name: 'bookSupply', narrative: [{ stepNumber: 1, type: 'local', description: 'Answer the booking request.' }] }] },
  ],
});

const REPLENISH_ORCH = (description: string): FixtureSpecInput => ({
  id: 'replenishment-orchestrator',
  componentType: 'Orchestrator',
  subsystem: 'inventory',
  description,
  dependsOn: ['stock-ledger-store'],
});

export default [
  // -------------------------------------------------------------------------
  // EXTERNAL_ON_LOGIC_COMPONENT
  // -------------------------------------------------------------------------
  fixture({
    code: 'EXTERNAL_ON_LOGIC_COMPONENT',
    severity: 'warning',
    anchoredTo: 'replenishment_impl',
    expectFire: true,
    scenario:
      'The replenishment orchestrator\'s implementation reaches postgresql directly, although an external system belongs behind a data-layer seam.',
    tree: {
      system: SYSTEM,
      subsystems: [INVENTORY_SUB],
      components: [REPLENISH_ORCH('Plans nightly stock reorders from current levels.'), STOCK_STORE_NEUTRAL],
      interfaces: [
        {
          id: 'ireplenishment',
          component: 'replenishment-orchestrator',
          methods: [{ name: 'planReorders', description: 'Plan the nightly reorder batch.' }],
        },
      ],
      implementations: [
        {
          id: 'replenishment_impl',
          contract: 'ireplenishment',
          reaches: ['postgresql'],
          methods: [{ name: 'planReorders', narrative: [{ stepNumber: 1, type: 'local', description: 'Compute the reorder quantities from current stock levels.' }] }],
        },
      ],
    },
  }),
  fixture({
    code: 'EXTERNAL_ON_LOGIC_COMPONENT',
    expectFire: false,
    reason: 'The external system is reached by a Store implementation — a data-layer stereotype, the documented legitimate home.',
    scenario:
      'Postgresql is reached by the stock ledger store\'s implementation while the replenishment orchestrator reaches nothing.',
    tree: {
      system: SYSTEM,
      subsystems: [INVENTORY_SUB],
      components: [REPLENISH_ORCH('Plans nightly stock reorders from current levels.'), STOCK_STORE_NEUTRAL],
      interfaces: [
        STOCK_LEDGER_INTERFACE,
        {
          id: 'ireplenishment',
          component: 'replenishment-orchestrator',
          methods: [{ name: 'planReorders', description: 'Plan the nightly reorder batch.' }],
        },
      ],
      implementations: [
        STOCK_LEDGER_IMPL,
        {
          id: 'replenishment_impl',
          contract: 'ireplenishment',
          methods: [{ name: 'planReorders', narrative: [{ stepNumber: 1, type: 'local', description: 'Compute the reorder quantities from current stock levels.' }] }],
        },
      ],
    },
  }),

  fixture({
    code: 'EXTERNAL_ON_LOGIC_COMPONENT',
    severity: 'warning',
    anchoredTo: 'booking_portal_impl',
    expectFire: true,
    scenario:
      'The implementation of the booking API Portal reaches postgresql, the system the stock ledger store already reaches, beside its web framework.',
    tree: bookingPortalTree(['express', 'postgresql']),
  }),
  fixture({
    code: 'EXTERNAL_ON_LOGIC_COMPONENT',
    expectFire: false,
    reason: 'A Portal is the transport seam: the web framework serving its endpoints is reached there.',
    scenario: 'The implementation of the booking API Portal reaches express, the web framework that serves its endpoints.',
    tree: bookingPortalTree(['express']),
  }),

  // -------------------------------------------------------------------------
  // EXTERNAL_NAME_IN_CONTRACT — method-name surface
  // -------------------------------------------------------------------------
  fixture({
    code: 'EXTERNAL_NAME_IN_CONTRACT',
    severity: 'warning',
    anchoredTo: 'istock_ledger',
    expectFire: true,
    scenario:
      'The stock ledger contract names its write method writePostgresqlRow, leaking the vendor into the swap seam of the very component that reaches the system.',
    tree: {
      system: SYSTEM,
      subsystems: [INVENTORY_SUB],
      components: [STOCK_STORE_NEUTRAL],
      interfaces: [
        {
          id: 'istock_ledger',
          component: 'stock-ledger-store',
          methods: [{ name: 'writePostgresqlRow', description: 'Append one stock movement to the ledger.' }],
        },
      ],
      implementations: [
        {
          id: 'stock_ledger_impl',
          contract: 'istock_ledger',
          reaches: ['postgresql'],
          methods: [{ name: 'writePostgresqlRow', narrative: [{ stepNumber: 1, type: 'local', description: 'Append the stock movement to the ledger.' }] }],
        },
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // EXTERNAL_NAME_IN_CONTRACT — param-type surface
  // -------------------------------------------------------------------------
  fixture({
    code: 'EXTERNAL_NAME_IN_CONTRACT',
    severity: 'warning',
    anchoredTo: 'istock_ledger',
    expectFire: true,
    scenario:
      'The stock ledger contract\'s recordMovement method takes a PostgresqlPool parameter, exposing the vendor in a contract identifier.',
    tree: {
      system: SYSTEM,
      subsystems: [INVENTORY_SUB],
      components: [STOCK_STORE_NEUTRAL],
      interfaces: [
        {
          id: 'istock_ledger',
          component: 'stock-ledger-store',
          methods: [
            {
              name: 'recordMovement',
              description: 'Append one stock movement to the ledger.',
              signature: 'recordMovement(pool: PostgresqlPool, movement: string): void',
              params: [
                { name: 'pool', type: 'PostgresqlPool' },
                { name: 'movement', type: 'string' },
              ],
            },
          ],
        },
      ],
      implementations: [STOCK_LEDGER_IMPL],
    },
  }),
  fixture({
    code: 'EXTERNAL_NAME_IN_CONTRACT',
    expectFire: false,
    reason: 'The contract identifiers speak intent language (recordMovement, string params) — the vendor stays swappable behind the seam.',
    scenario:
      'The stock ledger contract names its methods and parameters after the intent while postgresql stays reached only in the implementation.',
    tree: {
      system: SYSTEM,
      subsystems: [INVENTORY_SUB],
      components: [STOCK_STORE_NEUTRAL],
      interfaces: [
        {
          id: 'istock_ledger',
          component: 'stock-ledger-store',
          methods: [
            {
              name: 'recordMovement',
              description: 'Append one stock movement to the ledger.',
              signature: 'recordMovement(movement: string): void',
              params: [{ name: 'movement', type: 'string' }],
            },
          ],
        },
      ],
      implementations: [STOCK_LEDGER_IMPL],
    },
  }),

  // -------------------------------------------------------------------------
  // EXTERNAL_LEAKAGE — component-surface site (and the in-scope prose exemption)
  // -------------------------------------------------------------------------
  fixture({
    code: 'EXTERNAL_LEAKAGE',
    severity: 'warning',
    anchoredTo: 'replenishment-orchestrator',
    expectFire: true,
    scenario:
      'The replenishment orchestrator\'s description says it reads the PostgreSQL stock tables directly, referencing the external system outside its owning boundary.',
    tree: {
      system: SYSTEM,
      subsystems: [INVENTORY_SUB],
      components: [
        REPLENISH_ORCH('Plans reorders by reading the PostgreSQL stock tables directly each night.'),
        STOCK_STORE_NEUTRAL,
      ],
      interfaces: [STOCK_LEDGER_INTERFACE],
      implementations: [STOCK_LEDGER_IMPL],
    },
  }),
  fixture({
    code: 'EXTERNAL_LEAKAGE',
    expectFire: false,
    reason:
      'Outside components speak intent language; the owning store\'s own description naming PostgreSQL is inside the owning scope — honest documentation, not coupling (documented).',
    scenario:
      'Only the stock ledger store\'s own description mentions PostgreSQL while the replenishment orchestrator talks about stock levels.',
    tree: {
      system: SYSTEM,
      subsystems: [INVENTORY_SUB],
      components: [
        REPLENISH_ORCH('Plans nightly stock reorders from current levels.'),
        STOCK_STORE('Persists stock movements in PostgreSQL.'),
      ],
      interfaces: [STOCK_LEDGER_INTERFACE],
      implementations: [STOCK_LEDGER_IMPL],
    },
  }),

  // -------------------------------------------------------------------------
  // EXTERNAL_LEAKAGE — shared type space site (no owning exemption, documented)
  // -------------------------------------------------------------------------
  fixture({
    code: 'EXTERNAL_LEAKAGE',
    severity: 'warning',
    anchoredTo: 'stock-movement',
    expectFire: true,
    scenario:
      'The shared stock movement type carries a postgresqlRowId field, dragging a vendor-specific shape into the shared type space.',
    tree: {
      system: SYSTEM,
      subsystems: [INVENTORY_SUB],
      components: [STOCK_STORE_NEUTRAL],
      interfaces: [STOCK_LEDGER_INTERFACE],
      implementations: [STOCK_LEDGER_IMPL],
      types: [
        {
          id: 'stock-movement',
          subsystem: 'inventory',
          description: 'One stock movement in or out of the clinic supply room.',
          fields: [
            { name: 'postgresqlRowId', type: 'string', description: 'Vendor row id of the persisted movement.' },
            { name: 'quantity', type: 'number', description: 'Units moved.' },
          ],
        },
      ],
    },
  }),
  fixture({
    code: 'EXTERNAL_LEAKAGE',
    expectFire: false,
    reason: 'The shared type names its fields after the intent (ledgerRowId), keeping vendor shapes inside the owning boundary.',
    scenario:
      'The shared stock movement type identifies persisted movements by a vendor-neutral ledgerRowId field.',
    tree: {
      system: SYSTEM,
      subsystems: [INVENTORY_SUB],
      components: [STOCK_STORE_NEUTRAL],
      interfaces: [STOCK_LEDGER_INTERFACE],
      implementations: [STOCK_LEDGER_IMPL],
      types: [
        {
          id: 'stock-movement',
          subsystem: 'inventory',
          description: 'One stock movement in or out of the clinic supply room.',
          fields: [
            { name: 'ledgerRowId', type: 'string', description: 'Ledger id of the persisted movement.' },
            { name: 'quantity', type: 'number', description: 'Units moved.' },
          ],
        },
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // EXTERNAL_LEAKAGE — interface prose site (outside the owning boundary)
  // -------------------------------------------------------------------------
  fixture({
    code: 'EXTERNAL_LEAKAGE',
    severity: 'warning',
    anchoredTo: 'ireplenishment',
    expectFire: true,
    scenario:
      'The replenishment contract\'s method prose tells consumers the thresholds come from the postgresql replica, describing backend specifics outside the owning boundary.',
    tree: {
      system: SYSTEM,
      subsystems: [INVENTORY_SUB],
      components: [REPLENISH_ORCH('Plans nightly stock reorders from current levels.'), STOCK_STORE_NEUTRAL],
      interfaces: [
        STOCK_LEDGER_INTERFACE,
        {
          id: 'ireplenishment',
          component: 'replenishment-orchestrator',
          methods: [{ name: 'planReorders', description: 'Loads reorder thresholds from the postgresql replica before planning.' }],
        },
      ],
      implementations: [STOCK_LEDGER_IMPL],
    },
  }),
  fixture({
    code: 'EXTERNAL_LEAKAGE',
    expectFire: false,
    reason: 'The outside contract\'s prose describes the intent (the stock ledger), not the vendor behind it.',
    scenario:
      'The replenishment contract\'s method prose says thresholds come from the stock ledger, keeping consumers vendor-blind.',
    tree: {
      system: SYSTEM,
      subsystems: [INVENTORY_SUB],
      components: [REPLENISH_ORCH('Plans nightly stock reorders from current levels.'), STOCK_STORE_NEUTRAL],
      interfaces: [
        STOCK_LEDGER_INTERFACE,
        {
          id: 'ireplenishment',
          component: 'replenishment-orchestrator',
          methods: [{ name: 'planReorders', description: 'Loads reorder thresholds from the stock ledger before planning.' }],
        },
      ],
      implementations: [STOCK_LEDGER_IMPL],
    },
  }),

  // -------------------------------------------------------------------------
  // EXTERNAL_LEAKAGE — implementation narrative site (outside the owning boundary)
  // -------------------------------------------------------------------------
  fixture({
    code: 'EXTERNAL_LEAKAGE',
    severity: 'warning',
    anchoredTo: 'replenishment_impl',
    expectFire: true,
    scenario:
      'The replenishment implementation\'s narrative step queries the postgresql stock table by name instead of calling the owning boundary\'s intent interface.',
    tree: {
      system: SYSTEM,
      subsystems: [INVENTORY_SUB],
      components: [REPLENISH_ORCH('Plans nightly stock reorders from current levels.'), STOCK_STORE_NEUTRAL],
      interfaces: [
        STOCK_LEDGER_INTERFACE,
        {
          id: 'ireplenishment',
          component: 'replenishment-orchestrator',
          methods: [{ name: 'planReorders', description: 'Plan the nightly reorder batch.' }],
        },
      ],
      implementations: [
        STOCK_LEDGER_IMPL,
        {
          id: 'replenishment_impl',
          contract: 'ireplenishment',
          methods: [
            {
              name: 'planReorders',
              narrative: [{ stepNumber: 1, type: 'local', description: 'Query the postgresql stock table for current levels.' }],
            },
          ],
        },
      ],
    },
  }),
  fixture({
    code: 'EXTERNAL_LEAKAGE',
    expectFire: false,
    reason: 'The outside narrative speaks in terms of the stock ledger\'s intent interface, so no external-system reference leaves the boundary.',
    scenario:
      'The replenishment implementation\'s narrative fetches current levels from the stock ledger without naming the database behind it.',
    tree: {
      system: SYSTEM,
      subsystems: [INVENTORY_SUB],
      components: [REPLENISH_ORCH('Plans nightly stock reorders from current levels.'), STOCK_STORE_NEUTRAL],
      interfaces: [
        STOCK_LEDGER_INTERFACE,
        {
          id: 'ireplenishment',
          component: 'replenishment-orchestrator',
          methods: [{ name: 'planReorders', description: 'Plan the nightly reorder batch.' }],
        },
      ],
      implementations: [
        STOCK_LEDGER_IMPL,
        {
          id: 'replenishment_impl',
          contract: 'ireplenishment',
          methods: [
            {
              name: 'planReorders',
              narrative: [{ stepNumber: 1, type: 'local', description: 'Fetch current stock levels from the stock ledger.' }],
            },
          ],
        },
      ],
    },
  }),

  // -------------------------------------------------------------------------
  // EXTERNAL_LEAKAGE — a system matched by its declared tokens, not its id
  // -------------------------------------------------------------------------
  fixture({
    code: 'EXTERNAL_LEAKAGE',
    severity: 'warning',
    anchoredTo: 'replenishment_impl',
    expectFire: true,
    scenario:
      'The supply-config adapter reaches the yaml package by its API marker parseDocument, and the replenishment implementation\'s narrative re-parses the export with parseDocument itself instead of asking the adapter.',
    tree: {
      system: SYSTEM,
      subsystems: [INVENTORY_SUB],
      components: [REPLENISH_ORCH('Plans nightly reorders from the YAML supply export.'), SUPPLY_CONFIG_ADAPTER],
      interfaces: [
        SUPPLY_CONFIG_INTERFACE,
        {
          id: 'ireplenishment',
          component: 'replenishment-orchestrator',
          methods: [{ name: 'planReorders', description: 'Plan the nightly reorder batch from the YAML supply export.' }],
        },
      ],
      implementations: [
        SUPPLY_CONFIG_IMPL,
        {
          id: 'replenishment_impl',
          contract: 'ireplenishment',
          methods: [
            {
              name: 'planReorders',
              narrative: [{ stepNumber: 1, type: 'local', description: 'Re-parse the supply export with parseDocument to read its thresholds.' }],
            },
          ],
        },
      ],
    },
  }),
  fixture({
    code: 'EXTERNAL_LEAKAGE',
    expectFire: false,
    reason:
      'The catalogue entry declares the tokens it is matched by, so the format word its name shares (YAML) is no longer policed: the replenishment specs naming the YAML export reference the format, not the package.',
    scenario:
      'The supply-config adapter reaches the yaml package by its API marker parseDocument, while the replenishment orchestrator, its contract and its narrative talk about the YAML supply export through the adapter.',
    tree: {
      system: SYSTEM,
      subsystems: [INVENTORY_SUB],
      components: [REPLENISH_ORCH('Plans nightly reorders from the YAML supply export.'), SUPPLY_CONFIG_ADAPTER],
      interfaces: [
        SUPPLY_CONFIG_INTERFACE,
        {
          id: 'ireplenishment',
          component: 'replenishment-orchestrator',
          methods: [{ name: 'planReorders', description: 'Plan the nightly reorder batch from the YAML supply export.' }],
        },
      ],
      implementations: [
        SUPPLY_CONFIG_IMPL,
        {
          id: 'replenishment_impl',
          contract: 'ireplenishment',
          methods: [
            {
              name: 'planReorders',
              narrative: [{ stepNumber: 1, type: 'local', description: 'Read the thresholds the YAML supply export holds, through the supply-config adapter.' }],
            },
          ],
        },
      ],
    },
  }),
];

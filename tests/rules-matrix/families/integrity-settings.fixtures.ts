/**
 * Settings — a component declares the settings it receives when it is built
 * (docs/design/service-platform.md §1). The rules pinned here:
 *
 *  - setting-declarations (src/core/rules/integrity/setting-declarations.ts):
 *    SETTING_NAME_INVALID (a name not in the project's method casing),
 *    SETTING_NAME_DUPLICATE (two names with one name key),
 *    SETTING_SECRET_DEFAULT (a secret with a default, a notice).
 *  - setting-types (src/core/rules/integrity/setting-types.ts):
 *    SETTING_TYPE_NOT_SCALAR (an entity, a record, a collection) and
 *    SETTING_DEFAULT_INVALID (a default that does not read as the type).
 *  - setting-bindings (src/core/rules/integrity/setting-bindings.ts):
 *    SETTING_BINDING_UNKNOWN (a binding key no setting declares).
 *  - pure-logic-settings (src/core/rules/doctrine/pure-logic-settings.ts):
 *    SETTING_ON_PURE_LOGIC (pure logic takes values as parameters).
 *  - setting-citations (src/core/rules/narrative/setting-citations.ts):
 *    SETTING_UNDECLARED (a step or auth.from cites a setting the component
 *    does not declare) and SETTING_UNUSED (a declared setting nothing cites).
 *  - setting-binding-realization
 *    (src/core/rules/conformance/setting-binding-realization.ts):
 *    SETTING_BINDING_UNREALIZED (a bound name no analyzed file holds; a
 *    warning at exact grade with source roots declared).
 *
 * The scenario: a parcel-tracking service whose scan intake reads a database
 * connection, a claim timeout and a log level from its settings.
 */
import { defineRuleFixture, type FixtureTree } from '../harness.js';

interface Setting {
  name: string;
  type: string;
  default?: string;
  secret?: boolean;
  check?: string;
}

interface IntakeOptions {
  /** The scan intake's settings. */
  settings?: Setting[];
  /** The settings the intake step cites. */
  cited?: string[];
  /** The intake implementation's settingBindings. */
  bindings?: Record<string, string>;
  /** The intake's dependencyClass, when it is logic of a kind. */
  dependencyClass?: 'pure' | 'read';
  /** Extra files, and the rules config. */
  files?: Record<string, string>;
  rules?: Record<string, unknown>;
}

const DEFAULT_SETTINGS: Setting[] = [
  { name: 'databaseUrl', type: 'string', secret: true, check: 'a postgres:// URL' },
  { name: 'scanClaimTimeout', type: 'duration', default: '30s', check: 'between 1s and 5m' },
  { name: 'logLevel', type: 'log-level', default: 'info' },
];

const INTAKE_MODULE = `
export function recordScan(parcelId: string): void { void parcelId; }
export const databaseUrl = process.env.DATABASE_URL;
export const scanClaimTimeout = process.env.SCAN_CLAIM_TIMEOUT;
export const logLevel = process.env.LOG_LEVEL;
`;

/** The parcel-tracking service: one scan intake reading its settings, a log-level enum, a tenant code and a parcel entity. */
function parcelTracking(o: IntakeOptions = {}): FixtureTree {
  const settings = o.settings ?? DEFAULT_SETTINGS;
  const cited = o.cited ?? settings.map((s) => s.name);
  return {
    subsystems: [{ id: 'tracking', description: 'Parcel scan intake and tracking history for the depot network.' }],
    components: [{
      id: 'scan-intake',
      componentType: 'Orchestrator',
      ...(o.dependencyClass ? { dependencyClass: o.dependencyClass } : {}),
      description: 'Records each depot scan of a parcel into its tracking history.',
      settings,
    }],
    interfaces: [{
      id: 'iscan_intake',
      methods: [{ name: 'recordScan', description: 'Record one depot scan of a parcel.', params: [{ name: 'parcelId', type: 'string' }], returns: 'void' }],
    }],
    implementations: [{
      id: 'scan_intake_impl',
      sourcePath: 'src/tracking/scan-intake.ts',
      ...(o.bindings ? { settingBindings: o.bindings } : {}),
      methods: [{
        name: 'recordScan',
        narrative: [{
          stepNumber: 1, type: 'local',
          description: 'Claim the scan within the claim timeout and store it in the tracking database, logging at the configured level.',
          ...(cited.length ? { settings: cited } : {}),
        }],
      }],
    }],
    types: [
      { id: 'log-level', kind: 'enum', description: 'How much the intake logs.', values: [{ name: 'debug' }, { name: 'info' }, { name: 'warn' }] },
      { id: 'tenant-code', kind: 'value-object', description: 'A depot tenant\'s short code.', holds: 'string', fields: [] },
      { id: 'parcel', kind: 'entity', description: 'A parcel moving through the depot network.', fields: [{ name: 'id', type: 'string' }] },
      { id: 'carrier-payload', kind: 'value-object', description: 'Whatever a carrier webhook sends, as any MessagePack value.', holds: 'any', wire: { format: 'msgpack' }, fields: [] },
    ],
    files: { 'src/tracking/scan-intake.ts': INTAKE_MODULE, ...(o.files ?? {}) },
    ...(o.rules ? { rules: o.rules } : {}),
  };
}

export default [
  // SETTING_ON_PURE_LOGIC
  defineRuleFixture({
    code: 'SETTING_ON_PURE_LOGIC', severity: 'error', anchoredTo: 'scan-intake', expectFire: true,
    scenario: 'The scan intake is modelled as pure logic yet declares the database connection and claim timeout it reads.',
    tree: parcelTracking({ dependencyClass: 'pure' }),
  }),
  defineRuleFixture({
    code: 'SETTING_ON_PURE_LOGIC', expectFire: false,
    reason: 'Read logic may receive settings when it is built; only pure logic must take them as parameters.',
    scenario: 'The scan intake is read logic and declares the settings it receives when the composition root builds it.',
    tree: parcelTracking({ dependencyClass: 'read' }),
  }),

  // SETTING_DEFAULT_INVALID
  defineRuleFixture({
    code: 'SETTING_DEFAULT_INVALID', severity: 'error', anchoredTo: 'scan-intake', expectFire: true,
    scenario: 'The claim timeout\'s default is written in words, "30 seconds", which no duration literal reads as.',
    tree: parcelTracking({ settings: [{ name: 'scanClaimTimeout', type: 'duration', default: '30 seconds' }] }),
  }),
  defineRuleFixture({
    code: 'SETTING_DEFAULT_INVALID', severity: 'error', anchoredTo: 'scan-intake', expectFire: true,
    scenario: 'The log level defaults to "verbose", which is not one of the log-level enum\'s values.',
    tree: parcelTracking({ settings: [{ name: 'logLevel', type: 'log-level', default: 'verbose' }] }),
  }),
  defineRuleFixture({
    code: 'SETTING_DEFAULT_INVALID', expectFire: false,
    reason: 'A duration literal and an enum value name are the literal forms of their types.',
    scenario: 'The claim timeout defaults to 30s and the log level to info, one of the enum\'s values.',
    tree: parcelTracking({ settings: [{ name: 'scanClaimTimeout', type: 'duration', default: '30s' }, { name: 'logLevel', type: 'log-level', default: 'info' }] }),
  }),

  // SETTING_SECRET_DEFAULT
  defineRuleFixture({
    code: 'SETTING_SECRET_DEFAULT', severity: 'notice', anchoredTo: 'scan-intake', expectFire: true,
    scenario: 'The secret database connection string carries a development default, putting a credential in the design.',
    tree: parcelTracking({ settings: [{ name: 'databaseUrl', type: 'string', secret: true, default: 'postgres://dev:dev@localhost/tracking' }] }),
  }),
  defineRuleFixture({
    code: 'SETTING_SECRET_DEFAULT', expectFire: false,
    reason: 'A secret stays required: its value comes from the environment, never from the tree.',
    scenario: 'The secret database connection string is declared required, with no default.',
    tree: parcelTracking({ settings: [{ name: 'databaseUrl', type: 'string', secret: true }] }),
  }),

  // SETTING_NAME_DUPLICATE
  defineRuleFixture({
    code: 'SETTING_NAME_DUPLICATE', severity: 'error', anchoredTo: 'scan-intake', expectFire: true,
    scenario: 'The scan intake declares the database connection twice, once as databaseUrl and once as database_url.',
    tree: parcelTracking({ settings: [{ name: 'databaseUrl', type: 'string' }, { name: 'database_url', type: 'string' }], cited: ['databaseUrl'] }),
  }),
  defineRuleFixture({
    code: 'SETTING_NAME_DUPLICATE', expectFire: false,
    reason: 'Each setting is declared once; a distinct value gets a distinct name.',
    scenario: 'The scan intake declares the database connection and a separate read-replica connection.',
    tree: parcelTracking({ settings: [{ name: 'databaseUrl', type: 'string' }, { name: 'replicaUrl', type: 'string' }] }),
  }),

  // SETTING_NAME_INVALID
  defineRuleFixture({
    code: 'SETTING_NAME_INVALID', severity: 'warning', anchoredTo: 'scan-intake', expectFire: true,
    scenario: 'The database connection setting is named DATABASE_URL, the environment variable\'s spelling, not the project\'s method casing.',
    tree: parcelTracking({ settings: [{ name: 'DATABASE_URL', type: 'string' }] }),
  }),
  defineRuleFixture({
    code: 'SETTING_NAME_INVALID', expectFire: false,
    reason: 'The setting is named neutrally in the method casing; DATABASE_URL belongs in the implementation\'s settingBindings.',
    scenario: 'The database connection setting is named databaseUrl and bound to DATABASE_URL in code.',
    tree: parcelTracking({ settings: [{ name: 'databaseUrl', type: 'string' }], bindings: { databaseUrl: 'DATABASE_URL' } }),
  }),

  // SETTING_TYPE_NOT_SCALAR
  defineRuleFixture({
    code: 'SETTING_TYPE_NOT_SCALAR', severity: 'error', anchoredTo: 'scan-intake', expectFire: true,
    scenario: 'A setting is typed by the parcel entity, which no composition root can hand in as one value.',
    tree: parcelTracking({ settings: [{ name: 'sampleParcel', type: 'parcel' }] }),
  }),
  defineRuleFixture({
    code: 'SETTING_TYPE_NOT_SCALAR', severity: 'error', anchoredTo: 'scan-intake', expectFire: true,
    scenario: 'The depots a scan may come from are one setting typed as a list of strings.',
    tree: parcelTracking({ settings: [{ name: 'allowedDepots', type: 'list<string>' }] }),
  }),
  defineRuleFixture({
    code: 'SETTING_TYPE_NOT_SCALAR', severity: 'error', anchoredTo: 'scan-intake', expectFire: true,
    scenario: 'A setting is typed by the carrier payload, an open value: any MessagePack value is no one value a composition root hands in.',
    tree: parcelTracking({ settings: [{ name: 'samplePayload', type: 'carrier-payload' }] }),
  }),
  defineRuleFixture({
    code: 'SETTING_TYPE_NOT_SCALAR', expectFire: false,
    reason: 'A named scalar holds one primitive, and an enum is one value of a closed set: both are handed in as one value.',
    scenario: 'The intake\'s home tenant is typed by the tenant-code named scalar and its log level by the log-level enum.',
    tree: parcelTracking({ settings: [{ name: 'homeTenant', type: 'tenant-code' }, { name: 'logLevel', type: 'log-level' }] }),
  }),

  // SETTING_UNDECLARED
  defineRuleFixture({
    code: 'SETTING_UNDECLARED', severity: 'error', anchoredTo: 'scan_intake_impl', expectFire: true,
    scenario: 'The scan step cites a retry limit setting the scan intake never declares.',
    tree: parcelTracking({ cited: ['databaseUrl', 'scanClaimTimeout', 'logLevel', 'scanRetryLimit'] }),
  }),
  defineRuleFixture({
    code: 'SETTING_UNDECLARED', expectFire: false,
    reason: 'Every name the step cites is a setting its own component declares.',
    scenario: 'The scan step cites the database connection, the claim timeout and the log level, all declared on the intake.',
    tree: parcelTracking(),
  }),

  // SETTING_UNUSED
  defineRuleFixture({
    code: 'SETTING_UNUSED', severity: 'notice', anchoredTo: 'scan-intake', expectFire: true,
    scenario: 'The log level is declared and even bound in code, but no step of the intake cites it.',
    tree: parcelTracking({ cited: ['databaseUrl', 'scanClaimTimeout'], bindings: { logLevel: 'LOG_LEVEL' } }),
  }),
  defineRuleFixture({
    code: 'SETTING_UNUSED', expectFire: false,
    reason: 'A setting cited by the step that uses it is used.',
    scenario: 'The scan step cites every setting the intake declares.',
    tree: parcelTracking(),
  }),

  // SETTING_BINDING_UNKNOWN
  defineRuleFixture({
    code: 'SETTING_BINDING_UNKNOWN', severity: 'warning', anchoredTo: 'scan_intake_impl', expectFire: true,
    scenario: 'The implementation binds a metricsEndpoint setting to METRICS_URL, though the intake declares no such setting.',
    tree: parcelTracking({ bindings: { databaseUrl: 'DATABASE_URL', metricsEndpoint: 'METRICS_URL' } }),
  }),
  defineRuleFixture({
    code: 'SETTING_BINDING_UNKNOWN', expectFire: false,
    reason: 'Each binding key names a setting the component declares.',
    scenario: 'The implementation binds the database connection and the claim timeout to their environment variables.',
    tree: parcelTracking({ bindings: { databaseUrl: 'DATABASE_URL', scanClaimTimeout: 'SCAN_CLAIM_TIMEOUT' } }),
  }),

  // SETTING_BINDING_UNREALIZED
  defineRuleFixture({
    code: 'SETTING_BINDING_UNREALIZED', severity: 'warning', anchoredTo: 'scan_intake_impl', expectFire: true,
    scenario: 'The database connection is bound to TRACKING_DB_URL, but the code under the declared source root reads DATABASE_URL.',
    tree: parcelTracking({ bindings: { databaseUrl: 'TRACKING_DB_URL' }, rules: { conformance: { sourceRoots: ['src'] } } }),
  }),
  defineRuleFixture({
    code: 'SETTING_BINDING_UNREALIZED', severity: 'notice', anchoredTo: 'scan_intake_impl', expectFire: true,
    scenario: 'The same stale binding in a project that declares no source roots, where the composition root may simply not have been read.',
    tree: parcelTracking({ bindings: { databaseUrl: 'TRACKING_DB_URL' } }),
  }),
  defineRuleFixture({
    code: 'SETTING_BINDING_UNREALIZED', expectFire: false,
    reason: 'The bound name is read in the composition root, another file than the implementation\'s own: every analyzed file is searched.',
    scenario: 'The intake binds its database connection to DATABASE_URL, and the composition root under the source root reads process.env.DATABASE_URL.',
    tree: parcelTracking({
      bindings: { databaseUrl: 'DATABASE_URL' },
      rules: { conformance: { sourceRoots: ['src'] } },
      files: { 'src/main.ts': 'export const config = { databaseUrl: process.env.DATABASE_URL };\n' },
    }),
  }),
  defineRuleFixture({
    code: 'SETTING_BINDING_UNREALIZED', expectFire: false,
    reason: 'A platform key matches when its segments run inside a code key, or its last segment is a whole code name the platform reads under its section.',
    scenario: 'The connection is bound to ConnectionStrings__Tracking, and the composition root reads getConnectionString("Tracking").',
    tree: parcelTracking({
      bindings: { databaseUrl: 'ConnectionStrings__Tracking' },
      rules: { conformance: { sourceRoots: ['src'] } },
      files: { 'src/main.ts': 'declare function getConnectionString(name: string): string;\nexport const tracking = getConnectionString("Tracking");\n' },
    }),
  }),
];

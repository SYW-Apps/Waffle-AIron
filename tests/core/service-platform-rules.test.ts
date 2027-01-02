import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { buildCodeModel } from '../../src/core/source-analysis.js';
import { composeAgentBrief } from '../../src/core/agent_resolver.js';
import { isDeadlineCarrier } from '../../src/core/rules/conformance/param-conformance.js';
import { materializeFixtureProject, runRuleFixture, type FixtureTree, type RuleFixture } from '../rules-matrix/harness.js';
import type { ImplementationSpec } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// The service platform's checks (docs/design/service-platform.md §3-§5): wire
// formats, runtime mechanics and the deadline in contracts, the deadline
// carrier the parameter check sets aside, the deadline policy an implementer
// shares with its abstraction, the wire type a named scalar may be realized
// as, an enum's wire spellings in code, direct clock and randomness reads in
// logic (PLATFORM_CALL_IN_LOGIC, with the reader's clockConstructions fact),
// and the brief's wire and deadline lines.
// ---------------------------------------------------------------------------

function findings(tree: FixtureTree, code: string): { specId?: string; message: string; severity: string }[] {
  return runRuleFixture({ code, expectFire: true, scenario: 'unit', tree } as RuleFixture).matching;
}

const SYSTEM = { name: 'Parcelworks', vision: 'Ships parcels for web shops.' };
const SHIPPING = { id: 'shipping', description: 'Parcel shipping.' };

function typesTree(types: Record<string, unknown>[]): FixtureTree {
  return { system: SYSTEM, subsystems: [SHIPPING], types: types as FixtureTree['types'] };
}

describe('wire-formats (WIRE_FORMAT_INVALID)', () => {
  const scalar = (wire: Record<string, unknown>, holds = 'date') => ({ id: 'delivery_date', kind: 'value-object', holds, fields: [], wire });

  it('accepts a well-formed named scalar wire format', () => {
    expect(findings(typesTree([scalar({ as: 'string', grammar: 'YYYY-MM-DD', regex: '^\\d{4}-\\d{2}-\\d{2}$', timeZone: 'Europe/Amsterdam', example: '2026-12-14' })]), 'WIRE_FORMAT_INVALID')).toEqual([]);
  });

  it('reports wire on an entity', () => {
    const hits = findings(typesTree([{ id: 'parcel', kind: 'entity', fields: [{ name: 'id', type: 'string' }], wire: { as: 'string' } }]), 'WIRE_FORMAT_INVALID');
    expect(hits).toHaveLength(1);
    expect(hits[0].message).toMatch(/an entity/);
    expect(hits[0].severity).toBe('error');
  });

  it('reports a time zone on a scalar holding no date', () => {
    const hits = findings(typesTree([scalar({ timeZone: 'Europe/Amsterdam' }, 'string')]), 'WIRE_FORMAT_INVALID');
    expect(hits.map((h) => h.message).join('\n')).toMatch(/time zone/);
  });

  it('reports spellings on a non-bool, equal spellings, and spellings beside a non-string as', () => {
    expect(findings(typesTree([scalar({ spellings: { true: 'Y', false: 'N' } }, 'string')]), 'WIRE_FORMAT_INVALID')).toHaveLength(1);
    expect(findings(typesTree([scalar({ spellings: { true: 'Y', false: 'Y' } }, 'bool')]), 'WIRE_FORMAT_INVALID')[0].message).toMatch(/alike/);
    expect(findings(typesTree([scalar({ as: 'int', spellings: { true: 'Y', false: 'N' } }, 'bool')]), 'WIRE_FORMAT_INVALID')[0].message).toMatch(/travel as the strings/);
    expect(findings(typesTree([scalar({ as: 'string', spellings: { true: 'Y', false: 'N' } }, 'bool')]), 'WIRE_FORMAT_INVALID')).toEqual([]);
  });

  it('reports an as that is no wire primitive, and reads an alias as its primitive', () => {
    expect(findings(typesTree([scalar({ as: 'list<string>' })]), 'WIRE_FORMAT_INVALID')[0].message).toMatch(/not one of the primitives/);
    expect(findings(typesTree([scalar({ as: 'boolean' }, 'bool')]), 'WIRE_FORMAT_INVALID')).toEqual([]);
  });

  it('reports a regex that does not compile', () => {
    expect(findings(typesTree([scalar({ regex: '(\\d{4}' })]), 'WIRE_FORMAT_INVALID')[0].message).toMatch(/does not compile/);
  });

  it('reports two enum values sharing one wire spelling, a stated wire colliding with a name included', () => {
    const shared = findings(typesTree([{ id: 'parcel_state', kind: 'enum', fields: [], values: [{ name: 'shipped', wire: 'S' }, { name: 'sorted', wire: 'S' }] }]), 'WIRE_FORMAT_INVALID');
    expect(shared).toHaveLength(1);
    const collides = findings(typesTree([{ id: 'parcel_state', kind: 'enum', fields: [], values: [{ name: 'shipped', wire: 'sorted' }, { name: 'sorted' }] }]), 'WIRE_FORMAT_INVALID');
    expect(collides).toHaveLength(1);
  });

  it('leaves two values sharing a name with no wire to the enum rule', () => {
    expect(findings(typesTree([{ id: 'parcel_state', kind: 'enum', fields: [], values: [{ name: 'shipped' }, { name: 'shipped' }] }]), 'WIRE_FORMAT_INVALID')).toEqual([]);
  });
});

function contractTree(methods: Record<string, unknown>[], types: Record<string, unknown>[] = []): FixtureTree {
  return {
    system: SYSTEM,
    subsystems: [SHIPPING],
    components: [{ id: 'label-printer', componentType: 'Orchestrator' }],
    interfaces: [{ id: 'ilabel_printer', component: 'label-printer', methods }],
    types: types as FixtureTree['types'],
  };
}

describe('runtime-mechanics and signature-mechanics', () => {
  it('reports a parameter named as a runtime mechanic', () => {
    const hits = findings(contractTree([{ name: 'printLabel', params: [{ name: 'parcelId', type: 'string' }, { name: 'ct', type: 'string' }], returns: 'void' }]), 'RUNTIME_MECHANIC_IN_CONTRACT');
    expect(hits).toHaveLength(1);
    expect(hits[0].message).toMatch(/deadline/);
    const provider = findings(contractTree([{ name: 'printLabel', params: [{ name: 'service_provider', type: 'string' }], returns: 'void' }]), 'RUNTIME_MECHANIC_IN_CONTRACT');
    expect(provider[0].message).toMatch(/dependsOn/);
  });

  it('leaves a mechanic TYPE to TYPE_NOT_NEUTRAL and a domain name alone', () => {
    const tree = contractTree([{ name: 'printLabel', params: [{ name: 'cancellationToken', type: 'CancellationToken' }, { name: 'request', type: 'string' }], returns: 'void' }]);
    expect(findings(tree, 'RUNTIME_MECHANIC_IN_CONTRACT')).toEqual([]);
    expect(findings(tree, 'TYPE_NOT_NEUTRAL').length).toBeGreaterThan(0);
  });

  it('reports a deadline parameter only under policy required or optional', () => {
    const method = (policy?: string) => ({ name: 'printLabel', params: [{ name: 'parcelId', type: 'string' }, { name: 'timeout', type: 'duration' }], returns: 'void', ...(policy ? { deadline: { policy } } : {}) });
    expect(findings(contractTree([method('required')]), 'DEADLINE_RESTATED')).toHaveLength(1);
    expect(findings(contractTree([method('optional')]), 'DEADLINE_RESTATED')).toHaveLength(1);
    expect(findings(contractTree([method('none')]), 'DEADLINE_RESTATED')).toEqual([]);
    expect(findings(contractTree([method()]), 'DEADLINE_RESTATED')).toEqual([]);
  });

  it('judges a sourced method with its own deadline against its source\'s params, the mechanic at the source only', () => {
    const tree: FixtureTree = {
      system: SYSTEM,
      subsystems: [SHIPPING],
      components: [
        { id: 'label-renderer', componentType: 'Orchestrator' },
        { id: 'label-printer', componentType: 'Orchestrator', dependsOn: ['label-renderer'] },
      ],
      interfaces: [
        { id: 'ilabel_renderer', component: 'label-renderer', methods: [{ name: 'printLabel', params: [{ name: 'parcelId', type: 'string' }, { name: 'deadline', type: 'datetime' }, { name: 'cancel', type: 'bool' }], returns: 'void' }] },
        { id: 'ilabel_printer', component: 'label-printer', methods: [{ name: 'reprintLabel', signatureFrom: 'label-renderer.printLabel', deadline: { policy: 'required' } }] },
      ],
    };
    const restated = findings(tree, 'DEADLINE_RESTATED');
    expect(restated).toHaveLength(1);
    expect(restated[0].message).toMatch(/reprintLabel/);
    expect(restated[0].message).toMatch(/printLabel/);
    const mechanics = findings(tree, 'RUNTIME_MECHANIC_IN_CONTRACT');
    expect(mechanics).toHaveLength(1);
    expect(mechanics[0].message).toMatch(/method "printLabel"/);
  });

  it('judges a signature type\'s params at the type, once', () => {
    const tree = contractTree(
      [{ name: 'printLabel', signatureFrom: 'label_job' }],
      [{ id: 'label_job', kind: 'signature', fields: [], params: [{ name: 'parcelId', type: 'string' }, { name: 'ct', type: 'string' }], returns: 'void' }],
    );
    const hits = findings(tree, 'RUNTIME_MECHANIC_IN_CONTRACT');
    expect(hits).toHaveLength(1);
    expect(hits[0].specId).toBe('label_job');
    expect(hits[0].message).toMatch(/inherits/);
  });
});

describe('IMPLEMENTS_MISMATCH compares the deadline policy', () => {
  const tree = (implementerDeadline?: Record<string, unknown>): FixtureTree => ({
    system: SYSTEM,
    subsystems: [SHIPPING],
    components: [
      { id: 'parcel-carrier', componentType: 'Adapter', abstract: true },
      { id: 'dhl-carrier', componentType: 'Adapter' },
    ],
    interfaces: [
      { id: 'iparcel_carrier', component: 'parcel-carrier', methods: [{ name: 'ship', params: [{ name: 'parcelId', type: 'string' }], returns: 'void', deadline: { policy: 'required', limit: '30s' } }] },
      { id: 'idhl_carrier', component: 'dhl-carrier', implements: ['parcel-carrier'], methods: [{ name: 'ship', params: [{ name: 'parcelId', type: 'string' }], returns: 'void', ...(implementerDeadline ? { deadline: implementerDeadline } : {}) }] },
    ],
  });

  it('reports an implementer whose policy differs (absent read as none)', () => {
    const hits = findings(tree(), 'IMPLEMENTS_MISMATCH');
    expect(hits).toHaveLength(1);
    expect(hits[0].message).toMatch(/deadline required on the abstraction, none here/);
  });

  it('accepts the same policy, whatever the limit', () => {
    expect(findings(tree({ policy: 'required', limit: '5s' }), 'IMPLEMENTS_MISMATCH')).toEqual([]);
  });
});

function codeTree(
  methodDeadline: Record<string, unknown> | undefined,
  source: string,
  file = 'src/labels/printer.ts',
  injectedParams?: string[],
): FixtureTree {
  return {
    system: SYSTEM,
    subsystems: [SHIPPING],
    components: [{ id: 'label-printer', componentType: 'Orchestrator' }],
    interfaces: [{ id: 'ilabel_printer', component: 'label-printer', methods: [{ name: 'printLabel', params: [{ name: 'parcelId', type: 'string' }], returns: 'void', ...(methodDeadline ? { deadline: methodDeadline } : {}) }] }],
    implementations: [{
      id: 'label_printer_impl', contract: 'ilabel_printer', sourcePath: file,
      ...(injectedParams ? { injectedParams } : {}),
      methods: [{ name: 'printLabel', narrative: [{ stepNumber: 1, type: 'local', description: 'Render the label for the parcel.' }] }],
    }],
    files: { [file]: source },
  };
}

describe('param-conformance sets aside one deadline carrier', () => {
  it('recognises the carrier shapes and nothing else', () => {
    expect(isDeadlineCarrier({ name: 'signal', type: 'AbortSignal' })).toBe(true);
    expect(isDeadlineCarrier({ name: 'token', type: '&CancellationToken' })).toBe(true);
    expect(isDeadlineCarrier({ name: 'token', type: 'tokio_util::sync::CancellationToken' })).toBe(true);
    expect(isDeadlineCarrier({ name: 'token', type: 'System.Threading.CancellationToken' })).toBe(true);
    expect(isDeadlineCarrier({ name: 'ctx', type: 'context.Context' })).toBe(true);
    expect(isDeadlineCarrier({ name: 'ctx', type: 'Context' })).toBe(false);
    expect(isDeadlineCarrier({ name: 'ctx', type: 'HttpContext' })).toBe(false);
    expect(isDeadlineCarrier({ name: 'timeout', type: 'number' })).toBe(false);
    expect(isDeadlineCarrier({ name: 'cancellation_token' })).toBe(true);
    expect(isDeadlineCarrier({ name: 'options' })).toBe(false);
  });

  const trailingSignal = 'export function printLabel(parcelId: string, signal: AbortSignal): void {\n  void parcelId; void signal;\n}\n';

  it('does not report a trailing AbortSignal under policy optional', () => {
    expect(findings(codeTree({ policy: 'optional' }, trailingSignal), 'UNDECLARED_PARAM')).toEqual([]);
  });

  it('reports it under policy none, or with no deadline', () => {
    expect(findings(codeTree({ policy: 'none' }, trailingSignal), 'UNDECLARED_PARAM')).toHaveLength(1);
    expect(findings(codeTree(undefined, trailingSignal), 'UNDECLARED_PARAM')).toHaveLength(1);
  });

  it('accepts a leading carrier, an unannotated named one, never a request handle', () => {
    expect(findings(codeTree({ policy: 'required' }, 'export function printLabel(signal: AbortSignal, parcelId: string): void {\n  void parcelId; void signal;\n}\n'), 'UNDECLARED_PARAM')).toEqual([]);
    expect(findings(codeTree({ policy: 'required' }, 'export function printLabel(parcelId, ctx) {\n  return [parcelId, ctx];\n}\n', 'src/labels/printer.js'), 'UNDECLARED_PARAM')).toEqual([]);
    expect(findings(codeTree({ policy: 'required' }, 'export function printLabel(parcelId: string, ctx: HttpContext): void {\n  void parcelId; void ctx;\n}\n'), 'UNDECLARED_PARAM')).toHaveLength(1);
  });
});

describe('type-shape and enum-values read the wire', () => {
  const typeTree = (wire: Record<string, unknown> | undefined, source: string): FixtureTree => ({
    system: SYSTEM,
    subsystems: [SHIPPING],
    types: [{ id: 'fragile_flag', name: 'FragileFlag', kind: 'value-object', holds: 'bool', fields: [], sourcePath: 'src/labels/flags.ts', ...(wire ? { wire } : {}) }],
    files: { 'src/labels/flags.ts': source },
  });

  it('accepts a named scalar realized as its wire.as', () => {
    expect(findings(typeTree({ as: 'string', spellings: { true: 'Y', false: 'N' } }, 'export type FragileFlag = string;\n'), 'TYPE_HOLDS_MISMATCH')).toEqual([]);
    expect(findings(typeTree(undefined, 'export type FragileFlag = string;\n'), 'TYPE_HOLDS_MISMATCH')).toHaveLength(1);
  });

  const enumTree = (values: Record<string, unknown>[], source: string): FixtureTree => ({
    system: SYSTEM,
    subsystems: [SHIPPING],
    types: [{ id: 'parcel_state', name: 'ParcelState', kind: 'enum', fields: [], values, sourcePath: 'src/labels/state.ts' }],
    files: { 'src/labels/state.ts': source },
  });

  it('compares code literals with a value\'s wire spelling', () => {
    const values = [{ name: 'shipped', wire: 'S' }, { name: 'sorted', wire: 'O' }];
    const source = "export type ParcelState = 'S' | 'O';\n";
    expect(findings(enumTree(values, source), 'UNREALIZED_ENUM_VALUE')).toEqual([]);
    expect(findings(enumTree(values, source), 'UNDECLARED_ENUM_VALUE')).toEqual([]);
    // The name is accepted too, for code that keeps it and maps it at the wire.
    expect(findings(enumTree(values, "export type ParcelState = 'shipped' | 'sorted';\n"), 'UNREALIZED_ENUM_VALUE')).toEqual([]);
    expect(findings(enumTree([{ name: 'shipped' }, { name: 'sorted' }], source), 'UNREALIZED_ENUM_VALUE')).toHaveLength(1);
  });
});

describe('source analysis: clockConstructions', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
  });

  const factsOf = (source: string) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-clock-')));
    roots.push(dir);
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'plan.ts'), source);
    const impl = { id: 'plan_impl', name: 'Plan', description: 'd', contract: 'iplan', sourcePath: 'src/plan.ts', methods: [] } as unknown as ImplementationSpec;
    return buildCodeModel([impl], [], dir).files.find((f) => f.path === 'src/plan.ts')!;
  };

  it('records each no-argument new Date() per function, callbacks counting toward their function', () => {
    const facts = factsOf([
      'export function plan(days: number[]): Date[] {',
      '  const now = new Date();',
      '  const parsed = new Date(days[0]);',
      '  return days.map(() => new Date());',
      '}',
      'export function other(): number { return Date.parse("2026-01-01"); }',
    ].join('\n'));
    expect(facts.clockConstructions).toEqual({ plan: [2, 4] });
  });

  it('records nothing when an import binds Date', () => {
    const facts = factsOf("import { Date } from './calendar';\nexport function plan(): unknown { return new Date(); }\n");
    expect(facts.clockConstructions).toBeUndefined();
  });
});

function logicTree(opts: {
  dependencyClass?: string;
  componentType?: string;
  source: string;
  file?: string;
  clockPort?: boolean;
  alsoStore?: boolean;
}): FixtureTree {
  const file = opts.file ?? 'src/routing/route-planner.ts';
  const components: Record<string, unknown>[] = [
    { id: 'route-planner', componentType: opts.componentType ?? 'Orchestrator', ...(opts.dependencyClass ? { dependencyClass: opts.dependencyClass } : {}) },
  ];
  const interfaces: Record<string, unknown>[] = [{ id: 'iroute_planner', component: 'route-planner', methods: [{ name: 'planRoute', params: [{ name: 'parcelId', type: 'string' }], returns: 'string' }] }];
  const implementations: Record<string, unknown>[] = [{
    id: 'route_planner_impl', contract: 'iroute_planner', sourcePath: file,
    methods: [{ name: 'planRoute', narrative: [{ stepNumber: 1, type: 'local', description: 'Plan the route for the parcel.' }] }],
  }];
  if (opts.clockPort) {
    components.push({ id: 'system-clock', componentType: 'Adapter', variant: 'clock' });
    interfaces.push({ id: 'isystem_clock', component: 'system-clock', methods: [{ name: 'now', params: [], returns: 'datetime' }] });
  }
  if (opts.alsoStore) {
    components.push({ id: 'route-store', componentType: 'Store' });
    interfaces.push({ id: 'iroute_store', component: 'route-store', methods: [{ name: 'saveRoute', params: [{ name: 'route', type: 'string' }], returns: 'void' }] });
    implementations.push({ id: 'route_store_impl', contract: 'iroute_store', sourcePath: file, methods: [{ name: 'saveRoute', narrative: [{ stepNumber: 1, type: 'local', description: 'Keep the route.' }] }] });
  }
  return {
    system: SYSTEM,
    subsystems: [SHIPPING],
    components: components as FixtureTree['components'],
    interfaces: interfaces as FixtureTree['interfaces'],
    implementations: implementations as FixtureTree['implementations'],
    files: { [file]: opts.source },
  };
}

describe('platform-calls (PLATFORM_CALL_IN_LOGIC)', () => {
  const NOW = 'export function planRoute(parcelId: string): string {\n  return `${parcelId}@${Date.now()}`;\n}\n';

  it('reports a time read in pure logic, naming the parameter fix', () => {
    const hits = findings(logicTree({ dependencyClass: 'pure', source: NOW }), 'PLATFORM_CALL_IN_LOGIC');
    expect(hits).toHaveLength(1);
    expect(hits[0].specId).toBe('route_planner_impl');
    expect(hits[0].message).toMatch(/Date\.now \(line 2\)/);
    expect(hits[0].message).toMatch(/take the time as a parameter/);
  });

  it('reports a no-argument new Date() and leaves new Date(value) and Date.parse alone', () => {
    const constructs = 'export function planRoute(parcelId: string): string {\n  return parcelId + new Date().toISOString();\n}\n';
    expect(findings(logicTree({ dependencyClass: 'read', source: constructs }), 'PLATFORM_CALL_IN_LOGIC')[0].message).toMatch(/new Date\(\)/);
    const parses = 'export function planRoute(parcelId: string): string {\n  return parcelId + new Date(parcelId).getTime() + Date.parse(parcelId);\n}\n';
    expect(findings(logicTree({ dependencyClass: 'read', source: parses }), 'PLATFORM_CALL_IN_LOGIC')).toEqual([]);
  });

  it('reads an imported Date value-object as the project\'s own', () => {
    const own = "import { Date } from './calendar';\nexport function planRoute(parcelId: string): string {\n  return parcelId + Date.now() + new Date();\n}\n";
    expect(findings(logicTree({ dependencyClass: 'pure', source: own }), 'PLATFORM_CALL_IN_LOGIC')).toEqual([]);
  });

  it('matches a bare read by its import binding, renamed or destructured, with the randomness fix', () => {
    const imported = "import { randomUUID as newId } from 'node:crypto';\nexport function planRoute(parcelId: string): string {\n  return parcelId + newId();\n}\n";
    const hits = findings(logicTree({ dependencyClass: 'pure', source: imported }), 'PLATFORM_CALL_IN_LOGIC');
    expect(hits).toHaveLength(1);
    expect(hits[0].message).toMatch(/crypto\.randomUUID/);
    expect(hits[0].message).toMatch(/owns randomness or id generation/);
    expect(hits[0].message).not.toMatch(/depend on (a|the) clock port/);
    const required = "const { randomUUID } = require('crypto');\nexport function planRoute(parcelId) {\n  return parcelId + randomUUID();\n}\n";
    expect(findings(logicTree({ dependencyClass: 'pure', source: required, file: 'src/routing/route-planner.js' }), 'PLATFORM_CALL_IN_LOGIC')).toHaveLength(1);
    const ownFn = "import { randomUUID } from './ids';\nexport function planRoute(parcelId: string): string {\n  return parcelId + randomUUID();\n}\n";
    expect(findings(logicTree({ dependencyClass: 'pure', source: ownFn }), 'PLATFORM_CALL_IN_LOGIC')).toEqual([]);
  });

  it('judges a workflow only when a clock port exists, and names it', () => {
    expect(findings(logicTree({ source: NOW }), 'PLATFORM_CALL_IN_LOGIC')).toEqual([]);
    const hits = findings(logicTree({ source: NOW, clockPort: true }), 'PLATFORM_CALL_IN_LOGIC');
    expect(hits).toHaveLength(1);
    expect(hits[0].message).toMatch(/system-clock/);
  });

  it('exempts a file also mapped to a non-logic component', () => {
    expect(findings(logicTree({ dependencyClass: 'pure', source: NOW, alsoStore: true }), 'PLATFORM_CALL_IN_LOGIC')).toEqual([]);
  });

  it('reads Python and Rust reads through their bindings', () => {
    const py = 'import time\nfrom uuid import uuid4\n\ndef plan_route(parcel_id: str) -> str:\n    at = time.time()\n    ref = uuid4()\n    return parcel_id\n';
    const pyHits = findings(logicTree({ dependencyClass: 'pure', source: py, file: 'src/routing/route_planner.py' }), 'PLATFORM_CALL_IN_LOGIC');
    expect(pyHits).toHaveLength(1);
    expect(pyHits[0].message).toMatch(/time\.time/);
    expect(pyHits[0].message).toMatch(/uuid\.uuid4/);
    const rs = 'use rand::random;\nuse chrono::Utc;\n\npub fn plan_route(parcel_id: &str) -> String {\n    format!("{}", parcel_id);\n    let at = Utc::now();\n    let roll: u8 = random();\n    String::new()\n}\n';
    const rsHits = findings(logicTree({ dependencyClass: 'pure', source: rs, file: 'src/routing/route_planner.rs' }), 'PLATFORM_CALL_IN_LOGIC');
    expect(rsHits).toHaveLength(1);
    expect(rsHits[0].message).toMatch(/Utc::now/);
    expect(rsHits[0].message).toMatch(/rand::random/);
  });
});

describe('the brief carries the wire rules and the deadlines', () => {
  const roots: string[] = [];
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
    for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
  });

  it('lists each reached wire format in the type mapping and each deadline with its carrier', () => {
    const tree: FixtureTree = {
      system: SYSTEM,
      subsystems: [SHIPPING],
      components: [{ id: 'label-printer', componentType: 'Orchestrator' }],
      interfaces: [{
        id: 'ilabel_printer', component: 'label-printer',
        methods: [{ name: 'printLabel', params: [{ name: 'job', type: 'label_job' }], returns: 'void', deadline: { policy: 'required', limit: '30s' } }],
      }],
      implementations: [{ id: 'label_printer_impl', contract: 'ilabel_printer', sourcePath: 'src/labels/printer.ts', methods: [{ name: 'printLabel', narrative: [{ stepNumber: 1, type: 'local', description: 'Render the label.' }] }] }],
      types: [
        { id: 'label_job', kind: 'value-object', fields: [{ name: 'deliverOn', type: 'delivery_date' }, { name: 'state', type: 'parcel_state' }] },
        { id: 'delivery_date', kind: 'value-object', holds: 'date', fields: [], wire: { as: 'string', grammar: 'YYYY-MM-DD', timeZone: 'Europe/Amsterdam', example: '2026-12-14' } },
        { id: 'parcel_state', kind: 'enum', fields: [], values: [{ name: 'shipped', wire: 'S' }, { name: 'sorted' }] },
      ],
      files: { 'src/labels/printer.ts': 'export function printLabel(job: unknown): void { void job; }\n' },
    };
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-wire-brief-')));
    roots.push(dir);
    materializeFixtureProject(dir, tree);
    setProjectRoot(dir);
    invalidateSpecCache();
    const brief = composeAgentBrief('label-printer');
    expect(brief.typeMapping?.some((line) => line.includes('delivery_date') && line.includes('YYYY-MM-DD') && line.includes('Europe/Amsterdam'))).toBe(true);
    expect(brief.typeMapping?.some((line) => line.includes('parcel_state') && line.includes('`shipped` as `S`'))).toBe(true);
    expect(brief.instructions).toMatch(/## Types in typescript[\s\S]*delivery_date/);
    expect(brief.instructions).toMatch(/## Deadlines[\s\S]*ilabel_printer\.printLabel[\s\S]*required[\s\S]*30s/);
    expect(brief.instructions).toMatch(/trailing `AbortSignal`/);
    expect(brief.instructions).toMatch(/HttpContext is no deadline carrier/);
  });
});

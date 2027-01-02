import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  SystemSpecSchema,
  SubsystemSpecSchema,
  ComponentSpecSchema,
  InterfaceSpecSchema,
  ImplementationSpecSchema,
  TypeSpecSchema,
  GroupSpecSchema,
  TypeMethodSchema,
  MethodSignatureSchema,
  MethodImplementationSchema,
  NarrativeStepSchema,
  PublicInterfaceSchema,
} from '../../src/models/specs.js';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';

// ---------------------------------------------------------------------------
// Schema-field COVERAGE: no canonical field may be unreachable or losable.
//
// Each sdd_* write tool's input schema is a hand-maintained SUBSET of the
// canonical zod schema. Two failure modes follow from that, and this suite holds
// the line on both:
//
//   1. UNREACHABLE — a field exists in src/models/specs.ts that no tool can set.
//      An agent authoring through MCP simply cannot express it. Caught here
//      statically, against the tool schemas the server actually publishes
//      (listTools), not against a copy of them.
//
//   2. LOSABLE — a field the input cannot express is ERASED when the spec is
//      re-authored, because an upsert rebuilds the spec from the arguments.
//      That is how a lint.allow block disappeared and only announced itself
//      days later, when the suppressed warning came back. Caught here
//      dynamically: populate every unexpressed field, re-run the create tool
//      with minimal arguments, and require every one of them to survive.
//
// Adding a field to UPDATE_SPEC_ONLY is therefore a DECISION being recorded —
// "this field is edited through sdd_update_spec, not at create time" — and the
// dynamic half then forces it to be carried. A field that is neither expressed,
// nor listed here, nor store-managed fails the suite.
// ---------------------------------------------------------------------------

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const WAIRON_CLI = path.join(REPO_ROOT, 'src', 'cli', 'index.ts');

const now = new Date().toISOString();

function unwrapText(result: any): string {
  expect(result.isError ?? false).toBe(false);
  const first = result.content?.[0];
  expect(first?.type).toBe('text');
  return first.text as string;
}

/** Fields every store decides on write — never authored through any tool. */
const STORE_MANAGED = ['status', 'createdAt', 'updatedAt'];

type KindSpec = {
  tool: string;
  schema: z.ZodObject<z.ZodRawShape>;
  /** Fields computed by the server from other state, not authored at all. */
  derived?: string[];
  /**
   * Fields no create tool expresses: edited through sdd_update_spec, and
   * CARRIED across a re-authoring (proven by the dynamic half below).
   */
  updateSpecOnly: Record<string, string>;
  /** Nested per-method schema + the tool's method-item property source. */
  method?: { schema: z.ZodObject<z.ZodRawShape>; updateSpecOnly: Record<string, string> };
};

const KINDS: Record<string, KindSpec> = {
  system: {
    tool: 'sdd_initialize_system',
    schema: SystemSpecSchema,
    updateSpecOnly: {
      schemaVersion: 'stamped by the server; migrations own it',
      publicInterfaces: 'the project gateway surface — bound after subsystems exist',
      databases: 'declared once the data model is known',
      diagram: 'canvas presentation defaults, set from the UI',
    },
  },
  subsystem: {
    tool: 'sdd_add_subsystem',
    schema: SubsystemSpecSchema,
    // projectPath is the v5 mount form: read for `wairon upgrade`, never authored (the seam refuses it).
    derived: ['parentSystem', 'projectPath'],
    updateSpecOnly: {
      lint: 'per-spec warning suppression — an answer to a validator finding, so it is authored after validate',
      ext: 'opaque pack/tool data, never authored by hand',
    },
  },
  component: {
    tool: 'sdd_add_component',
    schema: ComponentSpecSchema,
    updateSpecOnly: {
      auth: 'Portal auth scheme, added when the surface is designed',
      patterns: 'pack-declared pattern refs, resolved against loaded packs',
      externalLinks: 'documented external URLs',
      lint: 'per-spec warning suppression — an answer to a validator finding, so it is authored after validate',
      ext: 'opaque pack/tool data, never authored by hand',
      previousIds: 'the rename trace — written only by the rename tools, unset to release the ids it holds',
    },
  },
  interface: {
    tool: 'sdd_define_interface',
    schema: InterfaceSpecSchema,
    updateSpecOnly: {
      lint: 'per-spec warning suppression — an answer to a validator finding, so it is authored after validate',
      ext: 'opaque pack/tool data, never authored by hand',
      previousIds: 'the rename trace — written only by the rename tools, unset to release the ids it holds',
    },
    method: {
      schema: MethodSignatureSchema,
      updateSpecOnly: {
        endpoint: 'bound by the dedicated sdd_set_endpoints tool',
        previousNames: 'the method rename trace — written only by renameMethod and moveMethods',
      },
    },
  },
  implementation: {
    tool: 'sdd_write_narrative',
    schema: ImplementationSpecSchema,
    updateSpecOnly: {
      lint: 'per-spec warning suppression — an answer to a validator finding, so it is authored after validate',
      ext: 'opaque pack/tool data, never authored by hand',
      previousIds: 'the rename trace — written only by the rename tools, unset to release the ids it holds',
    },
    method: { schema: MethodImplementationSchema, updateSpecOnly: {} },
  },
  type: {
    tool: 'sdd_add_type',
    schema: TypeSpecSchema,
    updateSpecOnly: {
      lint: 'per-spec warning suppression — an answer to a validator finding, so it is authored after validate',
      ext: 'opaque pack/tool data, never authored by hand',
      previousIds: 'the rename trace — written only by the rename tools, unset to release the ids it holds',
    },
    method: { schema: TypeMethodSchema, updateSpecOnly: {} },
  },
  // A type group: every authored field is expressed by sdd_add_group; `kind` is the document discriminator, always `group`.
  group: {
    tool: 'sdd_add_group',
    schema: GroupSpecSchema,
    derived: ['kind'],
    updateSpecOnly: {},
  },
};

describe('MCP write-tool schema field coverage', () => {
  let projDir: string;
  let client: Client;
  let toolProps: Record<string, Record<string, any>>;

  const getSpec = async (kind: string, id: string): Promise<any> =>
    JSON.parse(unwrapText(await client.callTool({ name: 'sdd_get_spec', arguments: { kind, id } })));

  const call = async (name: string, args: Record<string, unknown>): Promise<string> =>
    unwrapText(await client.callTool({ name, arguments: args }));

  beforeAll(async () => {
    projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-mcp-cov-'));
    fs.mkdirSync(path.join(projDir, '.wai', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(projDir, '.wai', 'project.yaml'), [
      "schemaVersion: '1.0.0'", `waironMajor: ${WAIRON_MAJOR}`,
      'name: mcp-coverage',
      'targets:',
      '  - type: claude',
      '    outputDir: .claude/agents',
      '    enabled: true',
      `createdAt: '${now}'`,
      `updatedAt: '${now}'`,
    ].join('\n'));

    client = new Client({ name: 'wairon-cov-test', version: '0.0.1' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [TSX_CLI, WAIRON_CLI, 'mcp', 'serve'],
      cwd: projDir,
      stderr: 'ignore',
    });
    await client.connect(transport);

    const listed = await client.listTools();
    toolProps = Object.fromEntries(
      listed.tools.map((t: any) => [t.name, (t.inputSchema?.properties ?? {}) as Record<string, any>]),
    );

    await call('sdd_initialize_system', { name: 'CovSystem', vision: 'field coverage', targetLanguage: 'typescript' });
    await call('sdd_add_subsystem', { id: 'cov', name: 'Coverage', description: 'Coverage bounded context' });
  }, 60_000);

  afterAll(async () => {
    try { await client?.close(); } catch { /* already gone */ }
    try { fs.rmSync(projDir, { recursive: true, force: true }); } catch { /* windows file locks */ }
  });

  // -------------------------------------------------------------------------
  // 1. UNREACHABLE — every canonical field is expressed, declared update-only,
  //    or store-managed. This is the "is anything unmapped?" alarm.
  // -------------------------------------------------------------------------
  for (const [kind, def] of Object.entries(KINDS)) {
    it(`every ${kind} field is reachable through a tool or explicitly update_spec-only`, () => {
      const expressed = Object.keys(toolProps[def.tool] ?? {});
      expect(expressed.length, `${def.tool} publishes no input schema`).toBeGreaterThan(0);

      const classified = new Set([
        ...expressed,
        ...STORE_MANAGED,
        ...(def.derived ?? []),
        ...Object.keys(def.updateSpecOnly),
      ]);
      const unclassified = Object.keys(def.schema.shape).filter((f) => !classified.has(f));

      expect(
        unclassified,
        `${kind} fields no MCP tool can set and that are not declared update_spec-only: ${unclassified.join(', ')}. `
        + `Either add them to ${def.tool}'s inputSchema, or record them in this test's UPDATE_SPEC_ONLY with the reason `
        + `— the carry-forward test below then proves a re-authoring cannot erase them.`,
      ).toEqual([]);
    });

    it(`no stale update_spec-only entry for ${kind}`, () => {
      const schemaFields = new Set(Object.keys(def.schema.shape));
      const expressed = new Set(Object.keys(toolProps[def.tool] ?? {}));
      for (const field of Object.keys(def.updateSpecOnly)) {
        expect(schemaFields.has(field), `"${field}" is listed update_spec-only but no longer exists on the ${kind} schema`).toBe(true);
        // `ext` is expressible AND always carried — the one sanctioned overlap.
        if (field === 'ext') continue;
        expect(expressed.has(field), `"${field}" is listed update_spec-only but ${def.tool} now expresses it — drop the entry`).toBe(false);
      }
    });

    if (def.method) {
      it(`every ${kind} METHOD field is reachable through ${def.tool}`, () => {
        const methodProps = (toolProps[def.tool]?.methods?.items?.properties ?? {}) as Record<string, any>;
        expect(Object.keys(methodProps).length, `${def.tool} publishes no method item schema`).toBeGreaterThan(0);
        const classified = new Set([...Object.keys(methodProps), ...Object.keys(def.method!.updateSpecOnly)]);
        const unclassified = Object.keys(def.method!.schema.shape).filter((f) => !classified.has(f));
        expect(
          unclassified,
          `${kind} method fields no MCP tool can set: ${unclassified.join(', ')}`,
        ).toEqual([]);
      });
    }
  }

  // The L5 narrative step is the biggest hand-copied schema of all — every flow
  // form, every jump field. A step field missing from the tool input is stripped
  // by the SDK before the handler ever sees it, so the narrative silently loses
  // a branch target rather than failing.
  it('every narrative STEP field is reachable through sdd_write_narrative', () => {
    const stepProps = (toolProps['sdd_write_narrative']?.methods?.items?.properties?.narrative?.items?.properties
      ?? {}) as Record<string, any>;
    expect(Object.keys(stepProps).length, 'sdd_write_narrative publishes no narrative step schema').toBeGreaterThan(0);
    const unclassified = Object.keys(NarrativeStepSchema.shape).filter((f) => !(f in stepProps));
    expect(
      unclassified,
      `narrative step fields no MCP tool can set: ${unclassified.join(', ')}. `
      + 'Add them to narrativeStepInput in src/mcp/server.ts — the MCP SDK strips unknown input keys silently.',
    ).toEqual([]);
  });

  // Stage 1 signatures: the new canonical fields are EXPRESSED by the create
  // tools — none is update_spec-only (stage-1-signatures.md, "MCP tools and the
  // re-authoring seam"). A sourced method states its source alone, so the
  // signature and returns it may leave out are optional in the tool input too.
  it('the signature fields are expressed by the create tools, never update_spec-only', () => {
    const methodProps = toolProps['sdd_define_interface']?.methods?.items ?? {};
    expect(Object.keys(methodProps.properties ?? {})).toContain('signatureFrom');
    expect(methodProps.required ?? []).not.toContain('signature');
    expect(methodProps.required ?? []).not.toContain('returns');
    const typeProps = toolProps['sdd_add_type'] ?? {};
    expect(Object.keys(typeProps)).toEqual(expect.arrayContaining(['params', 'returns']));
    expect(typeProps.kind?.enum).toContain('signature');
    const typeMethod = typeProps.methods?.items ?? {};
    expect(Object.keys(typeMethod.properties ?? {})).toContain('params');
    expect(typeMethod.required ?? []).not.toContain('signature');
    for (const def of [KINDS.interface.method!, KINDS.type, KINDS.type.method!]) {
      for (const field of ['signatureFrom', 'params', 'returns']) expect(def.updateSpecOnly[field]).toBeUndefined();
    }
  });

  // Stage 2 type grammar: the enum kind and its values are EXPRESSED by
  // sdd_add_type — never update_spec-only (stage-2-type-grammar.md, section 7).
  it('the enum kind and its values are expressed by sdd_add_type, never update_spec-only', () => {
    const typeProps = toolProps['sdd_add_type'] ?? {};
    expect(typeProps.kind?.enum).toContain('enum');
    expect(Object.keys(typeProps)).toContain('values');
    const valueItem = typeProps.values?.items ?? {};
    expect(Object.keys(valueItem.properties ?? {})).toEqual(expect.arrayContaining(['name', 'description']));
    expect(KINDS.type.updateSpecOnly.values).toBeUndefined();
  });

  // A named scalar's holds is EXPRESSED by sdd_add_type, never update_spec-only.
  it("a named scalar's holds is expressed by sdd_add_type, never update_spec-only", () => {
    const typeProps = toolProps['sdd_add_type'] ?? {};
    expect(Object.keys(typeProps)).toContain('holds');
    expect(KINDS.type.updateSpecOnly.holds).toBeUndefined();
  });

  // The service platform's fields are EXPRESSED by their create tools, never
  // update_spec-only (docs/design/service-platform.md, Implementation notes): a
  // field missing from a tool's input is stripped by the SDK before the handler
  // sees it, and a strict item schema refuses it outright.
  it('the service platform fields are expressed by their create tools, never update_spec-only', () => {
    const component = toolProps['sdd_add_component'] ?? {};
    expect(Object.keys(component)).toEqual(expect.arrayContaining(['settings', 'guards', 'errors']));
    expect(Object.keys(component.settings?.items?.properties ?? {})).toEqual(expect.arrayContaining(['name', 'type', 'default', 'check', 'secret', 'description']));
    expect(Object.keys(component.guards?.items?.properties ?? {})).toEqual(expect.arrayContaining(['component', 'method', 'auth', 'verbs']));
    expect(Object.keys(component.errors?.items?.properties ?? {})).toEqual(expect.arrayContaining(['code', 'status', 'description']));
    expect(Object.keys(component.dispatch?.items?.properties ?? {})).toContain('scopes');
    for (const field of ['settings', 'guards', 'errors']) expect(KINDS.component.updateSpecOnly[field]).toBeUndefined();

    const method = toolProps['sdd_define_interface']?.methods?.items?.properties ?? {};
    expect(Object.keys(method)).toEqual(expect.arrayContaining(['scopes', 'deadline']));
    expect(Object.keys(method.deadline?.properties ?? {})).toEqual(expect.arrayContaining(['policy', 'limit']));

    const type = toolProps['sdd_add_type'] ?? {};
    expect(Object.keys(type)).toContain('wire');
    expect(Object.keys(type.wire?.properties ?? {})).toEqual(expect.arrayContaining(['as', 'grammar', 'regex', 'timeZone', 'spellings', 'example']));
    expect(Object.keys(type.values?.items?.properties ?? {})).toContain('wire');

    const narrative = toolProps['sdd_write_narrative'] ?? {};
    expect(Object.keys(narrative)).toContain('settingBindings');
    expect(Object.keys(narrative.methods?.items?.properties ?? {})).toContain('settings');
    expect(Object.keys(narrative.methods?.items?.properties?.narrative?.items?.properties ?? {})).toContain('settings');
  });

  it('settings, guards, errors, scopes, deadline, wire and setting bindings survive their create tools', async () => {
    await call('sdd_add_component', {
      id: 'cov-gate', name: 'Coverage Gate', description: 'Admits a request by its key',
      subsystem: 'cov', componentType: 'Orchestrator', variant: 'guard',
    });
    const settings = [{ name: 'claimTimeout', type: 'duration', default: '30s', check: 'between 1s and 5m', description: 'How long a claim holds' }];
    await call('sdd_add_component', {
      id: 'cov-api', name: 'Coverage API', description: 'The guarded surface',
      subsystem: 'cov', componentType: 'Portal', transport: 'HTTP', dependsOn: ['cov-gate'],
      dispatch: [{ capability: 'report.run', component: 'cov-gate', method: 'admit', scopes: ['reports:run'] }],
      guards: [{ component: 'cov-gate', method: 'admit', auth: { scheme: 'apiKey', in: 'header', name: 'X-API-Key' } }],
      errors: [{ code: 'KEY_REJECTED', status: 401 }],
      settings,
    });
    const api = await getSpec('component', 'cov-api');
    expect(api.settings).toEqual(settings);
    expect(api.guards).toEqual([{ component: 'cov-gate', method: 'admit', auth: { scheme: 'apiKey', in: 'header', name: 'X-API-Key' } }]);
    expect(api.errors).toEqual([{ code: 'KEY_REJECTED', status: '401' }]);
    expect(api.dispatch[0].scopes).toEqual(['reports:run']);

    await call('sdd_define_interface', {
      id: 'icov-api', name: 'ICovApi', description: 'Contract', component: 'cov-api',
      methods: [{ name: 'getReport', description: 'Reads a report', params: [], returns: 'string', scopes: ['reports:read'], deadline: { policy: 'required', limit: '5s' } }],
    });
    const contract = await getSpec('interface', 'icov-api');
    expect(contract.methods[0].scopes).toEqual(['reports:read']);
    expect(contract.methods[0].deadline).toEqual({ policy: 'required', limit: '5s' });

    await call('sdd_add_type', {
      kind: 'value-object', id: 'cov-day', name: 'CovDay', subsystem: 'cov', holds: 'date',
      wire: { as: 'string', grammar: 'YYYY-MM-DD', timeZone: 'Europe/Amsterdam', example: '2026-12-14' },
    });
    expect((await getSpec('type', 'cov-day')).wire).toEqual({ as: 'string', grammar: 'YYYY-MM-DD', timeZone: 'Europe/Amsterdam', example: '2026-12-14' });

    await call('sdd_write_narrative', {
      id: 'cov_api_impl', name: 'Cov Api Impl', description: 'Impl', contract: 'icov-api',
      settingBindings: { claimTimeout: 'COV_CLAIM_TIMEOUT' },
      methods: [{ name: 'getReport', narrative: [{ description: 'Read the report within the claim timeout', type: 'local', settings: ['claimTimeout'] }] }],
    });
    const impl = await getSpec('implementation', 'cov_api_impl');
    expect(impl.settingBindings).toEqual({ claimTimeout: 'COV_CLAIM_TIMEOUT' });
    expect(impl.methods[0].narrative[0].settings).toEqual(['claimTimeout']);
  }, 120_000);

  it('the writers refuse a setting not typed by a scalar and a deadline that cannot stand', async () => {
    const refused = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const result: any = await client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      return result.content?.[0]?.text as string;
    };
    expect(await refused('sdd_add_component', {
      id: 'cov-bad-settings', name: 'Bad', description: 'A component with a list setting',
      subsystem: 'cov', componentType: 'Adapter', settings: [{ name: 'hosts', type: 'list<string>' }],
    })).toContain('SETTING_TYPE_NOT_SCALAR');
    expect(await refused('sdd_define_interface', {
      id: 'icov-gate', name: 'ICovGate', description: 'Contract', component: 'cov-gate',
      methods: [{ name: 'admit', description: 'Admits', params: [], returns: 'void', deadline: { policy: 'none', limit: '5s' } }],
    })).toContain('beside policy none');
    expect(await refused('sdd_update_spec', {
      kind: 'interface', id: 'icov-api', delta: { methods: [{ name: 'getReport', deadline: { policy: 'optional', limit: '5 seconds' } }] },
    })).toContain('no duration literal');
  }, 120_000);

  // A subsystem's publicInterfaces entry is its export table's row: an own item
  // or a re-export (from / typeDef / as). The item schema is hand-copied into
  // both tools that write it, and a field missing there is stripped by the SDK
  // before the handler sees it — a re-export would silently become an own item.
  for (const tool of ['sdd_add_subsystem', 'sdd_set_public_interfaces']) {
    it(`every publicInterfaces ENTRY field is reachable through ${tool}`, () => {
      const itemProps = (toolProps[tool]?.publicInterfaces?.items?.properties ?? {}) as Record<string, any>;
      expect(Object.keys(itemProps).length, `${tool} publishes no publicInterfaces item schema`).toBeGreaterThan(0);
      const unclassified = Object.keys(PublicInterfaceSchema.shape).filter((f) => f !== 'type' && !(f in itemProps)); // `type` is the v5 export kind, derived from the Portal's transport and no longer authored
      expect(
        unclassified,
        `publicInterfaces entry fields ${tool} cannot set: ${unclassified.join(', ')}. `
        + 'Add them to publicInterfaceItemInput in src/mcp/server.ts — the MCP SDK strips unknown input keys silently.',
      ).toEqual([]);
    });
  }

  // -------------------------------------------------------------------------
  // 2. LOSABLE — the same fields survive a minimal re-authoring, and the tool
  //    SAYS it carried them. One case per write surface.
  // -------------------------------------------------------------------------

  it('re-initializing the system carries databases, gateway interfaces and diagram defaults', async () => {
    await call('sdd_update_spec', {
      kind: 'system', id: 'system',
      delta: {
        databases: [{ id: 'maindb', name: 'Main', engine: 'postgresql' }],
        publicInterfaces: [{ as: 'pub1', name: 'Public API', details: 'the gateway', audience: 'external' }],
        diagram: { lineStyle: 'taxi', defaultView: 'architecture' },
      },
    });

    const out = await call('sdd_initialize_system', { name: 'CovSystem', vision: 'field coverage v2' });
    expect(out).toContain('Carried forward');

    const after = await getSpec('system', 'system');
    expect(after.vision).toBe('field coverage v2');                       // expressed → replaced
    expect(after.databases).toEqual([{ id: 'maindb', name: 'Main', engine: 'postgresql' }]);
    expect(after.publicInterfaces).toHaveLength(1);
    expect(after.diagram).toEqual({ lineStyle: 'taxi', defaultView: 'architecture' });
  }, 120_000);

  it('re-adding a subsystem carries lint and ext', async () => {
    await call('sdd_update_spec', {
      kind: 'subsystem', id: 'cov',
      delta: { lint: { allow: [{ code: 'UNUSED_COMPONENT', reason: 'entrypoint owned by CI' }] }, ext: { 'mypack:tier': 1 } },
    });

    const out = await call('sdd_add_subsystem', { id: 'cov', name: 'Coverage', description: 'Coverage v2' });
    expect(out).toContain('Carried forward (not expressible through this tool)');

    const after = await getSpec('subsystem', 'cov');
    expect(after.description).toBe('Coverage v2');
    expect(after.lint).toEqual({ allow: [{ code: 'UNUSED_COMPONENT', reason: 'entrypoint owned by CI' }] });
    expect(after.ext).toEqual({ 'mypack:tier': 1 });
  }, 120_000);

  it('re-adding a component carries lint, auth, variant, patterns, externalLinks and ext', async () => {
    await call('sdd_add_component', {
      id: 'cov-portal', name: 'Coverage Portal', description: 'The published surface',
      subsystem: 'cov', componentType: 'Portal', transport: 'HTTP', basePath: '/v1',
      dependsOn: ['cov-orch'],
    });
    await call('sdd_update_spec', {
      kind: 'component', id: 'cov-portal',
      delta: {
        lint: { allow: [{ code: 'UNOWNED_STORE', reason: 'deliberate standalone store' }] },
        auth: { scheme: 'bearer', bearerFormat: 'JWT' },
        variant: 'edge-portal',
        patterns: [{ id: 'gatewaypattern', version: '1.0.0' }],
        externalLinks: [{ url: 'https://example.test/spec', type: 'informative', label: 'RFC' }],
        ext: { 'mypack:priority': 'high' },
      },
    });
    const before = await getSpec('component', 'cov-portal');
    expect(before.auth).toEqual({ scheme: 'bearer', bearerFormat: 'JWT' });

    // The exact restatement that used to erase all of it: same id, no mention
    // of anything the input cannot express, and dependsOn deliberately omitted.
    const out = await call('sdd_add_component', {
      id: 'cov-portal', name: 'Coverage Portal', description: 'The published surface v2',
      subsystem: 'cov', componentType: 'Portal', transport: 'HTTP', basePath: '/v1',
    });
    expect(out).toContain('Carried forward (not expressible through this tool)');
    // …and the omission of an expressed array is reported rather than silent.
    expect(out).toContain('CLEARED by omission: dependsOn (had 1)');

    const after = await getSpec('component', 'cov-portal');
    expect(after.description).toBe('The published surface v2');
    expect(after.lint).toEqual({ allow: [{ code: 'UNOWNED_STORE', reason: 'deliberate standalone store' }] });
    expect(after.auth).toEqual({ scheme: 'bearer', bearerFormat: 'JWT' });
    expect(after.variant).toBe('edge-portal');
    expect(after.patterns).toEqual([{ id: 'gatewaypattern', version: '1.0.0' }]);
    expect(after.externalLinks).toEqual([{ url: 'https://example.test/spec', type: 'informative', label: 'RFC' }]);
    expect(after.ext).toEqual({ 'mypack:priority': 'high' });
    expect(after.dependsOn).toEqual([]);                                  // expressed → replaced, but STATED
  }, 120_000);

  it('re-defining an interface carries lint/ext and NAMES the methods it removed', async () => {
    await call('sdd_define_interface', {
      id: 'icov-portal', name: 'ICovPortal', description: 'Contract', component: 'cov-portal',
      methods: [
        { name: 'charge', description: 'Charge', signature: 'charge(id: string): void', returns: 'void' },
        { name: 'legacyPing', description: 'Probe', signature: 'legacyPing(): void', returns: 'void' },
      ],
    });
    await call('sdd_update_spec', {
      kind: 'interface', id: 'icov-portal',
      delta: { lint: { allow: [{ code: 'UNUSED_METHOD', reason: 'external tenant' }] }, ext: { 'mypack:surface': 'public' } },
    });

    const out = await call('sdd_define_interface', {
      id: 'icov-portal', name: 'ICovPortal', description: 'Contract v2', component: 'cov-portal',
      methods: [{ name: 'charge', description: 'Charge', signature: 'charge(id: string): void', returns: 'void' }],
    });
    expect(out).toContain('REMOVED by this restatement: method "legacyPing"');

    const after = await getSpec('interface', 'icov-portal');
    expect(after.lint).toEqual({ allow: [{ code: 'UNUSED_METHOD', reason: 'external tenant' }] });
    expect(after.ext).toEqual({ 'mypack:surface': 'public' });
    expect(after.methods.map((m: any) => m.name)).toEqual(['charge']);
  }, 120_000);

  // The rename traces are written only by the rename tools: a re-authoring
  // never expresses them, so it must carry them — losing one would make a
  // consumer read a rename as a delete plus an add.
  it('re-authoring carries the rename traces: previousIds on the spec, previousNames on a method', async () => {
    await call('sdd_update_spec', {
      kind: 'component', id: 'cov-portal',
      delta: { previousIds: ['cov-gate', 'cov-door'] },
    });
    await call('sdd_update_spec', {
      kind: 'interface', id: 'icov-portal',
      delta: { previousIds: ['icov-gate'], methods: [{ name: 'charge', previousNames: ['icov-gate.bill'] }] },
    });

    await call('sdd_add_component', {
      id: 'cov-portal', name: 'Coverage Portal', description: 'The published surface v3',
      subsystem: 'cov', componentType: 'Portal', transport: 'HTTP', basePath: '/v1',
    });
    const out = await call('sdd_define_interface', {
      id: 'icov-portal', name: 'ICovPortal', description: 'Contract v3', component: 'cov-portal',
      methods: [{ name: 'charge', description: 'Charge', signature: 'charge(id: string): void', returns: 'void' }],
    });
    expect(out).toContain('previousNames (charge)');

    expect((await getSpec('component', 'cov-portal')).previousIds).toEqual(['cov-gate', 'cov-door']);
    const contract = await getSpec('interface', 'icov-portal');
    expect(contract.previousIds).toEqual(['icov-gate']);
    expect(contract.methods[0].previousNames).toEqual(['icov-gate.bill']);
  }, 120_000);

  it('re-authoring an implementation carries lint/ext and NAMES the narratives it removed', async () => {
    await call('sdd_write_narrative', {
      id: 'cov_portal_impl', name: 'Cov Portal Impl', description: 'Impl', contract: 'icov-portal',
      methods: [{ name: 'charge', intent: 'Charges the customer; throws on a declined card.' }],
    });
    await call('sdd_update_spec', {
      kind: 'implementation', id: 'cov_portal_impl',
      delta: { lint: { allow: [{ code: 'CALL_STEP_UNREALIZED', reason: 'generated glue' }] }, ext: { 'mypack:wave': 2 } },
    });

    const out = await call('sdd_write_narrative', {
      id: 'cov_portal_impl', name: 'Cov Portal Impl', description: 'Impl v2', contract: 'icov-portal',
      methods: [],
    });
    expect(out).toContain('REMOVED by this restatement: method "charge" (L5 narratives included)');

    const after = await getSpec('implementation', 'cov_portal_impl');
    expect(after.lint).toEqual({ allow: [{ code: 'CALL_STEP_UNREALIZED', reason: 'generated glue' }] });
    expect(after.ext).toEqual({ 'mypack:wave': 2 });
  }, 120_000);

  it('re-adding a type carries lint/ext and NAMES the fields it removed', async () => {
    await call('sdd_add_type', {
      kind: 'entity', id: 'invoice', name: 'Invoice', subsystem: 'cov',
      fields: [
        { name: 'id', type: 'string', key: 'primary' },
        { name: 'legacyCode', type: 'string' },
      ],
    });
    await call('sdd_update_spec', {
      kind: 'type', id: 'invoice',
      delta: { lint: { allow: [{ code: 'UNUSED_TYPE', reason: 'projected into the API only' }] }, ext: { 'mypack:pii': true } },
    });

    const out = await call('sdd_add_type', {
      kind: 'entity', id: 'invoice', name: 'Invoice', subsystem: 'cov',
      fields: [{ name: 'id', type: 'string', key: 'primary' }],
    });
    expect(out).toContain('REMOVED by this restatement: member "field legacyCode"');

    const after = await getSpec('type', 'invoice');
    expect(after.lint).toEqual({ allow: [{ code: 'UNUSED_TYPE', reason: 'projected into the API only' }] });
    expect(after.ext).toEqual({ 'mypack:pii': true });
    expect(after.fields.map((f: any) => f.name)).toEqual(['id']);
  }, 120_000);

  // The two fields added for B3 are EXPRESSED by their create tools, so they
  // need no update_spec-only entry: the create tool itself carries them into the
  // stored spec. Each case stands alone so it can run in isolation.

  it("a contract method's findings survive sdd_define_interface", async () => {
    await call('sdd_add_component', {
      id: 'cov-checker', name: 'Coverage Checker', description: 'Checks coverage',
      subsystem: 'cov', componentType: 'Orchestrator',
    });
    const findings = [
      { code: 'COV_UNREALIZED', severity: 'error', summary: 'A declared code never appears in the source file' },
      { code: 'COV_SLOW', severity: 'warning', summary: 'The check took too long' },
    ];
    await call('sdd_define_interface', {
      id: 'icov-checker', name: 'ICovChecker', description: 'Contract', component: 'cov-checker',
      methods: [{ name: 'check', description: 'Check', signature: 'check(): void', returns: 'void', findings }],
    });

    const after = await getSpec('interface', 'icov-checker');
    expect(after.methods[0].findings).toEqual(findings);
  }, 120_000);

  it("a method's own sourcePath survives sdd_write_narrative", async () => {
    await call('sdd_add_component', {
      id: 'cov-runner', name: 'Coverage Runner', description: 'Runs coverage commands',
      subsystem: 'cov', componentType: 'Orchestrator',
    });
    await call('sdd_define_interface', {
      id: 'icov-runner', name: 'ICovRunner', description: 'Contract', component: 'cov-runner',
      methods: [{ name: 'run', description: 'Run', signature: 'run(): void', returns: 'void' }],
    });
    await call('sdd_write_narrative', {
      id: 'cov_runner_impl', name: 'Cov Runner Impl', description: 'Impl', contract: 'icov-runner',
      sourcePath: 'src/cov/runner.ts',
      methods: [{
        name: 'run', sourcePath: 'src/cov/commands/run.ts',
        intent: 'Runs the coverage command; throws when the command fails.',
      }],
    });

    const after = await getSpec('implementation', 'cov_runner_impl');
    expect(after.sourcePath).toBe('src/cov/runner.ts');
    expect(after.methods[0].sourcePath).toBe('src/cov/commands/run.ts');
  }, 120_000);

  it("a type's claim on code survives sdd_add_type — its own path and symbol, and each method's", async () => {
    await call('sdd_add_type', {
      kind: 'value-object', id: 'covrange', name: 'CovRange', subsystem: 'cov',
      sourcePath: 'src/cov/range.ts',
      symbol: 'CoverageRange',
      fields: [{ name: 'from', type: 'i32' }],
      methods: [{
        name: 'width', signature: 'width(): i32', returns: 'i32',
        sourcePath: 'src/cov/range-math.ts', symbol: 'coverageRangeWidth',
      }],
    });

    const after = await getSpec('type', 'covrange');
    expect(after.sourcePath).toBe('src/cov/range.ts');
    expect(after.symbol).toBe('CoverageRange');
    expect(after.methods[0].sourcePath).toBe('src/cov/range-math.ts');
    expect(after.methods[0].symbol).toBe('coverageRangeWidth');
  }, 120_000);

  // dependencyClass is EXPRESSED by sdd_add_component, so it needs no
  // update_spec-only entry — and a component delta must still carry it.
  it("a component's dependencyClass is authored by sdd_add_component and patched by sdd_update_spec", async () => {
    await call('sdd_add_component', {
      id: 'cov-verdict', name: 'Coverage Verdict', description: 'Rules on supplied coverage facts',
      subsystem: 'cov', componentType: 'Orchestrator', dependencyClass: 'pure',
    });
    expect((await getSpec('component', 'cov-verdict')).dependencyClass).toBe('pure');

    await call('sdd_update_spec', { kind: 'component', id: 'cov-verdict', delta: { dependencyClass: 'read' } });
    expect((await getSpec('component', 'cov-verdict')).dependencyClass).toBe('read');
  }, 120_000);
});

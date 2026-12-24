import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import {
  saveSystemSpec, saveSpec, saveComponentSpec, updateSpec, loadComponentSpec, invalidateSpecCache,
} from '../../src/core/specs.js';
import {
  ComponentSpecSchema, DeadlineDeclarationSchema, ErrorMappingSchema, ImplementationSpecSchema, isDurationLiteral,
  componentDesignView, implementationDesignView, interfaceDesignView, typeDesignView,
} from '../../src/models/specs.js';
import type { ComponentSpec, SubsystemSpec } from '../../src/models/index.js';
import { methodCitedSettings, settingDefaultFault } from '../../src/models/settings.js';
import { componentCanonicalTypes, parseTypePosition, typeVocabulary } from '../../src/models/type-grammar.js';

// ---------------------------------------------------------------------------
// The service platform's shared foundation (docs/design/service-platform.md):
// the model's new fields, where the approval reads them, how a delta addresses
// and orders them, and the pure readings the rules build on.
// ---------------------------------------------------------------------------

const now = '2026-12-15T10:00:00Z';

function project(guards: { component: string; method: string }[]): string {
  invalidateSpecCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-platform-'));
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', name: 'platform', projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {}, createdAt: now, updatedAt: now,
  }));
  setProjectRoot(root);
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'platform', vision: 'platform fixture', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  saveSpec('subsystem', {
    id: 'api', name: 'api', description: 'the surface', parentSystem: 'platform',
    publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now,
  } as SubsystemSpec);
  for (const id of ['g_a', 'g_b', 'g_c']) {
    saveComponentSpec({
      id, name: id, description: `guard ${id}`, subsystem: 'api', componentType: 'Orchestrator', variant: 'guard',
      dependsOn: [], owns: [], status: 'draft', createdAt: now, updatedAt: now,
    } as ComponentSpec);
  }
  saveComponentSpec({
    id: 'portal', name: 'portal', description: 'the portal', subsystem: 'api', componentType: 'Portal', transport: 'HTTP',
    dependsOn: ['g_a', 'g_b', 'g_c'], owns: [], guards, errors: [{ code: 'A', status: '401' }, { code: 'B', status: '403' }],
    status: 'draft', createdAt: now, updatedAt: now,
  } as ComponentSpec);
  invalidateSpecCache();
  return root;
}

const g = (component: string): { component: string; method: string } => ({ component, method: 'admit' });
const order = (): string[] => (loadComponentSpec('portal')!.guards ?? []).map((x) => x.component);

describe('a Portal\'s guards and errors in a delta', () => {
  let root: string;
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* win locks */ }
  });

  it('a delta restating every stored guard sets the pipeline to its order, each new guard where it places it', () => {
    root = project([g('g_a'), g('g_b')]);
    updateSpec('component', 'portal', { guards: [g('g_b'), g('g_a'), g('g_c')] });
    invalidateSpecCache();
    expect(order()).toEqual(['g_b', 'g_a', 'g_c']);
  });

  it('a partial delta keeping the stored order with its new guards after them appends', () => {
    root = project([g('g_a'), g('g_b')]);
    updateSpec('component', 'portal', { guards: [g('g_b'), g('g_c')] });
    invalidateSpecCache();
    expect(order()).toEqual(['g_a', 'g_b', 'g_c']);
  });

  it('a partial delta placing a new guard before a stored one is refused, never a silent no-op', () => {
    root = project([g('g_a'), g('g_b')]);
    expect(() => updateSpec('component', 'portal', { guards: [g('g_c'), g('g_b')] })).toThrow(/restate the whole guards list to place or reorder guards/);
    invalidateSpecCache();
    expect(order()).toEqual(['g_a', 'g_b']);
  });

  it('a guard is removed by its component and method', () => {
    root = project([g('g_a'), g('g_b')]);
    updateSpec('component', 'portal', { guards: [{ ...g('g_a'), action: 'delete' }] });
    invalidateSpecCache();
    expect(order()).toEqual(['g_b']);
  });

  it('an error mapping entry is addressed by its code', () => {
    root = project([g('g_a')]);
    updateSpec('component', 'portal', { errors: [{ code: 'B', status: '404' }] });
    invalidateSpecCache();
    expect(loadComponentSpec('portal')!.errors).toEqual([{ code: 'A', status: '401' }, { code: 'B', status: '404' }]);
  });
});

describe('the service platform model', () => {
  it('reads an error status written as a YAML number as its decimal text', () => {
    expect(ErrorMappingSchema.parse({ code: 'X', status: 404 }).status).toBe('404');
  });

  it('refuses a deadline limit that is no duration literal', () => {
    expect(DeadlineDeclarationSchema.safeParse({ policy: 'required', limit: '30s' }).success).toBe(true);
    expect(DeadlineDeclarationSchema.safeParse({ policy: 'required', limit: '30 seconds' }).success).toBe(false);
    for (const ok of ['500ms', '1.5s', '30s', '5m', '2h']) expect(isDurationLiteral(ok)).toBe(true);
    for (const bad of ['30', '5 m', '-1s', '1d', 's']) expect(isDurationLiteral(bad)).toBe(false);
  });

  it('refuses a method\'s own settings beside a narrative, as it refuses calls there', () => {
    const impl = {
      id: 'x_impl', name: 'x', description: 'd', contract: 'ix', createdAt: now, updatedAt: now,
      methods: [{ name: 'run', settings: ['limit'], narrative: [{ stepNumber: 1, description: 'go', type: 'local' }] }],
    };
    expect(ImplementationSpecSchema.safeParse(impl).success).toBe(false);
    expect(ImplementationSpecSchema.safeParse({ ...impl, methods: [{ name: 'run', settings: ['limit'] }] }).success).toBe(true);
  });

  it('places settings, guards and errors in the component design, scopes and deadline in the contract, citations in the implementation design and bindings in its linkage', () => {
    const component = { id: 'c', settings: [{ name: 'a', type: 'string' }], guards: [g('g_a')], errors: [{ code: 'A', status: '401' }] };
    expect(componentDesignView(component)).toEqual(component);
    const contract = { id: 'ic', methods: [{ name: 'm', scopes: ['s'], deadline: { policy: 'required' } }] };
    expect(interfaceDesignView(contract)).toEqual(contract);
    const impl = { id: 'i', settingBindings: { a: 'A' }, methods: [{ name: 'm', settings: ['a'] }] };
    expect(implementationDesignView(impl)).toEqual({ id: 'i', methods: [{ name: 'm', settings: ['a'] }] });
    const type = { id: 't', holds: 'date', wire: { as: 'string' }, values: [{ name: 'v', wire: 'V' }] };
    expect(typeDesignView(type)).toEqual(type);
  });

  it('parses a component with every new field', () => {
    const parsed = ComponentSpecSchema.parse({
      id: 'p', name: 'p', description: 'd', subsystem: 'api', componentType: 'Portal', createdAt: now, updatedAt: now,
      guards: [{ ...g('g_a'), auth: { scheme: 'openIdConnect', tokenAudience: 'aud' }, verbs: ['get'] }],
      errors: [{ code: 'A', status: 401 }],
      settings: [{ name: 'timeout', type: 'duration', default: '30s', secret: false }],
      dispatch: [{ capability: 'x', component: 'g_a', method: 'admit', scopes: ['x:run'] }],
    });
    expect(parsed.guards![0].auth!.tokenAudience).toBe('aud');
    expect(parsed.errors![0].status).toBe('401');
    expect(parsed.dispatch![0].scopes).toEqual(['x:run']);
  });
});

describe('settings, read', () => {
  it('cites a method\'s own settings, then each step\'s settings and setting: auth sources, once each, in order', () => {
    expect(methodCitedSettings({
      settings: ['a'],
      narrative: [
        { stepNumber: 1, description: 'x', type: 'call', settings: ['b', 'a'], auth: { from: 'setting:c' } },
        { stepNumber: 2, description: 'y', type: 'call', auth: { from: 'env:API_KEY' } },
        { stepNumber: 3, description: 'z', type: 'local', settings: ['d'] },
      ],
    })).toEqual(['a', 'b', 'c', 'd']);
  });

  it('judges a default by the held primitive\'s literal form', () => {
    expect(settingDefaultFault({ default: '30s' }, 'duration')).toBeUndefined();
    expect(settingDefaultFault({ default: '30 sec' }, 'duration')).toMatch(/duration/);
    expect(settingDefaultFault({ default: '12' }, 'int')).toBeUndefined();
    expect(settingDefaultFault({ default: '1.5' }, 'int')).toMatch(/int/);
    expect(settingDefaultFault({ default: 'yes' }, 'bool')).toMatch(/true or false/);
    expect(settingDefaultFault({ default: '2026-02-30' }, 'date')).toMatch(/calendar day/);
    expect(settingDefaultFault({ default: '2026-12-14T09:30:00Z' }, 'datetime')).toBeUndefined();
    expect(settingDefaultFault({ default: '2026-12-14T09:30:00' }, 'datetime')).toMatch(/RFC 3339/);
    expect(settingDefaultFault({}, 'int')).toBeUndefined();
    expect(settingDefaultFault({ default: 'x' }, 'my_enum')).toBeUndefined();
  });

  it('reads a component\'s setting types under the grammar, as a field\'s', () => {
    const read = componentCanonicalTypes({ id: 'c', settings: [{ name: 'on', type: 'boolean' }, { name: 'n', type: 'number' }] });
    expect(read.spec.settings).toEqual([{ name: 'on', type: 'bool' }, { name: 'n', type: 'number' }]);
    expect(read.respellings).toEqual([{ specId: 'c', kind: 'component', path: 'settings.on.type', written: 'boolean', stored: 'bool' }]);
    expect(read.problems.map((p) => [p.kind, p.path, p.code])).toEqual([['component', 'settings.n.type', 'TYPE_NOT_NEUTRAL']]);
  });
});

describe('runtime mechanics on the not-neutral list', () => {
  it('reports a cancellation token, a context handle, a DI container and an HTTP handle as not neutral', () => {
    for (const written of ['CancellationToken', 'AbortSignal', 'context.Context', 'IServiceProvider', 'HttpContext', 'IncomingMessage']) {
      expect(parseTypePosition(written, 'param').problem?.code, written).toBe('TYPE_NOT_NEUTRAL');
    }
  });

  it('never lists a name a domain type commonly takes', () => {
    const listed = Object.keys(typeVocabulary().notNeutral);
    for (const domain of ['request', 'response', 'context', 'httprequest', 'httpresponse', 'serviceprovider', 'servicecollection']) {
      expect(listed).not.toContain(domain);
    }
    expect(parseTypePosition('Context', 'param').problem).toBeNull();
  });
});

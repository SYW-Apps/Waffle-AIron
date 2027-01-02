import { describe, it, expect } from 'vitest';
import type { z } from 'zod';
import {
  ComponentSpecSchema,
  DESIGN_VIEW_FIELDS,
  InterfaceSpecSchema,
  SubsystemSpecSchema,
  interfaceDesignView,
  subsystemDesignView,
  ImplementationSpecSchema,
  MethodImplementationSchema,
  TypeMethodSchema,
  TypeSpecSchema,
  componentDesignView,
  implementationDesignView,
  typeDesignView,
  LintAllowSchema,
  lintAllowDesignView,
} from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// The design view (implementation_spec / type_spec / component_spec
// .designView): code linkage leaves the approval. Every schema field of the
// three kinds that carry linkage must be PLACED — in the design, or out of it
// as linkage — so a new field can never slip into (or out of) the approval
// silently. Add a field to a schema and this test fails until the table in
// src/models/specs.ts says which half it belongs to.
// ---------------------------------------------------------------------------

const SCHEMAS: Array<[keyof typeof DESIGN_VIEW_FIELDS, z.AnyZodObject]> = [
  ['implementation', ImplementationSpecSchema],
  ['implementationMethod', MethodImplementationSchema],
  ['type', TypeSpecSchema],
  ['typeMethod', TypeMethodSchema],
  ['component', ComponentSpecSchema],
  ['subsystem', SubsystemSpecSchema],
  ['interface', InterfaceSpecSchema],
  ['lintAllow', LintAllowSchema],
];

describe('the design view classifies every schema field', () => {
  for (const [name, schema] of SCHEMAS) {
    it(`${name}: every field is design or linkage, never both, never neither`, () => {
      const fields = Object.keys(schema.shape).sort();
      const { linkage, readiness, design } = DESIGN_VIEW_FIELDS[name];
      const placed = [...linkage, ...readiness, ...design];
      expect(new Set(placed).size, `${name} places a field twice`).toBe(placed.length);
      expect([...placed].sort(), `${name}: a schema field is unplaced (or the table names one the schema lacks)`).toEqual(fields);
    });
  }
});

const now = '2026-10-06T10:00:00.000Z';

describe('the projections drop exactly the linkage', () => {
  it('an implementation keeps its design and loses sourcePath, simPath, router, injectedParams, tiers, symbols and timestamps', () => {
    const impl = {
      id: 'x_impl', name: 'X', description: 'd', contract: 'ix', status: 'complete',
      sourcePath: 'src/x.ts', simPath: 'tests/sim/x.ts', router: 'handleX', injectedParams: ['config'], conformance: 'anchored',
      reaches: ['postgres'], previousIds: ['old_impl'], lint: { allow: [] }, ext: { 'a:b': 1 },
      methods: [{
        name: 'run', narrative: [{ stepNumber: 1, description: 'go', type: 'local' }], intent: 'i',
        sourcePath: 'src/run.ts', symbol: 'runIt', exportedVia: 'xRule', conformance: 'off', ext: { 'a:c': 2 },
      }],
      createdAt: now, updatedAt: now,
    };
    expect(implementationDesignView(impl)).toEqual({
      id: 'x_impl', name: 'X', description: 'd', contract: 'ix',
      reaches: ['postgres'], previousIds: ['old_impl'], lint: { allow: [] }, ext: { 'a:b': 1 },
      methods: [{ name: 'run', narrative: [{ stepNumber: 1, description: 'go', type: 'local' }], intent: 'i', ext: { 'a:c': 2 } }],
    });
    // Pure: the spec itself is untouched.
    expect(impl.sourcePath).toBe('src/x.ts');
    expect(impl.methods[0].symbol).toBe('runIt');
  });

  it('a type loses its sourcePath and symbol (its own and each method\'s), nothing else', () => {
    const type = {
      kind: 'entity', id: 't', name: 'T', sourcePath: 'src/t.ts', symbol: 'TT', fields: [{ name: 'a', type: 'string', optional: false }],
      methods: [{ name: 'm', signature: 'm(): bool', returns: 'bool', sourcePath: 'src/m.ts', symbol: 'tM' }],
      createdAt: now, updatedAt: now,
    };
    expect(typeDesignView(type)).toEqual({
      kind: 'entity', id: 't', name: 'T', fields: [{ name: 'a', type: 'string', optional: false }],
      methods: [{ name: 'm', signature: 'm(): bool', returns: 'bool' }],
    });
  });

  it('readiness leaves every view: a status never reaches the approval', () => {
    const status = { status: 'draft', createdAt: now, updatedAt: now };
    expect(implementationDesignView({ id: 'i', methods: [], ...status })).toEqual({ id: 'i', methods: [] });
    expect(componentDesignView({ id: 'c', componentType: 'Store', ...status })).toEqual({ id: 'c', componentType: 'Store' });
    expect(subsystemDesignView({ id: 's', parentSystem: 'x', ...status })).toEqual({ id: 's', parentSystem: 'x' });
    expect(interfaceDesignView({ id: 'ii', component: 'c', methods: [], ...status })).toEqual({ id: 'ii', component: 'c', methods: [] });
  });

  it('a sourced method is read as authored: what its source supplies never reaches the approval, its effect does', () => {
    const sourced = { name: 'load', description: 'd', signatureFrom: 'geo::tile-source.load', effect: 'read' };
    const resolved = { ...sourced, params: [{ name: 'key', type: 'geo::tile_key' }], returns: 'string', signature: 'load(key: geo::tile_key): string' };
    const own = { name: 'own', description: 'o', params: [{ name: 'x', type: 'string' }], returns: 'void', signature: 'own(x: string): void' };
    // Loaded (source filled in) and stored (as written) read the same.
    expect(interfaceDesignView({ id: 'ii', component: 'c', methods: [resolved, own] })).toEqual({ id: 'ii', component: 'c', methods: [sourced, own] });
    expect(interfaceDesignView({ id: 'ii', component: 'c', methods: [sourced, own] })).toEqual({ id: 'ii', component: 'c', methods: [sourced, own] });
    // A producer's signature change moves nothing here; the method's own effect does.
    const moved = { ...resolved, returns: 'bytes' };
    expect(interfaceDesignView({ id: 'ii', methods: [moved] })).toEqual(interfaceDesignView({ id: 'ii', methods: [resolved] }));
    expect(interfaceDesignView({ id: 'ii', methods: [{ ...resolved, effect: 'io' }] })).not.toEqual(interfaceDesignView({ id: 'ii', methods: [resolved] }));
  });

  it('an allow\'s evidence never reaches the approval; what it covers and why do', () => {
    const allow = { code: 'UNUSED_METHOD', at: 'load', reason: 'called by the CLI', evidence: ['src/cli.ts:12 calls load'] };
    const bare = { code: 'UNUSED_METHOD', at: 'load', reason: 'called by the CLI' };
    expect(lintAllowDesignView(allow)).toEqual(bare);
    const views = [implementationDesignView, typeDesignView, componentDesignView, subsystemDesignView, interfaceDesignView] as const;
    for (const view of views) {
      const measured = view({ id: 'x', lint: { allow: [allow] } } as Record<string, unknown>);
      expect(measured).toEqual(view({ id: 'x', lint: { allow: [bare] } } as Record<string, unknown>));
      expect(measured).toEqual(view({ id: 'x', lint: { allow: [{ ...allow, evidence: ['re-measured'] }] } } as Record<string, unknown>));
      expect(measured).not.toEqual(view({ id: 'x', lint: { allow: [{ ...allow, reason: 'other' }] } } as Record<string, unknown>));
    }
    // The spec itself keeps its evidence.
    expect(allow.evidence).toEqual(['src/cli.ts:12 calls load']);
  });

  it('reads a malformed stored spec without throwing (absent or non-array methods pass through)', () => {
    expect(implementationDesignView({ id: 'a', methods: 'nope', sourcePath: 'x' })).toEqual({ id: 'a', methods: 'nope' });
    expect(typeDesignView({ id: 'b' })).toEqual({ id: 'b' });
  });
});

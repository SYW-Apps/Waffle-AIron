import { describe, expect, it } from 'vitest';
import { fromOpenApi, toOpenApiSet, type OpenApiRenderContext } from '../../src/core/openapi.js';
import type { SurfaceContractEntry, SurfaceSnapshot, SurfaceTypeDef } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// Service platform marks of the OpenAPI codec (iopenapi_codec toOpenApiSet /
// fromOpenApi): the request pipeline (auth, guards, capabilities, failure
// mapping), per-verb security and scopes, deadlines and wire formats each
// written by the export and read back by the import.
// ---------------------------------------------------------------------------

const now = '2026-12-15T00:00:00.000Z';
const apiKey = { scheme: 'apiKey' as const, in: 'header' as const, name: 'X-API-Key' };
const oidc = { scheme: 'openIdConnect' as const, openIdConnectUrl: 'https://issuer/.well-known/openid-configuration', tokenAudience: 'safe-shipping' };

const failureTypes: SurfaceTypeDef[] = [
  { id: 'scan_error', name: 'ScanError', kind: 'enum', fields: [], values: [{ name: 'SCAN_NOT_FOUND' }, { name: 'SCAN_ALREADY_CLAIMED' }] },
  { id: 'key_error', name: 'KeyError', kind: 'enum', fields: [], values: [{ name: 'KEY_MISSING' }, { name: 'KEY_REVOKED' }] },
  { id: 'report_error', name: 'ReportError', kind: 'enum', fields: [], values: [{ name: 'REPORT_TOO_BIG' }] },
  { id: 'scan', name: 'Scan', kind: 'value-object', fields: [{ name: 'code', type: 'string' }] },
];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function method(name: string, verb: string, path: string, returns: string, over: Record<string, any> = {}): any {
  return { name, description: `${name}.`, signature: `${name}()`, returns, params: [], endpoint: { transport: 'HTTP', method: verb, path }, ...over };
}

function snapshot(entries: Partial<SurfaceContractEntry>[], types: SurfaceTypeDef[] = failureTypes): SurfaceSnapshot {
  return {
    projectName: 'scans', origin: 'generated', generatedAt: now,
    interfaces: entries.map(e => ({ id: 'scan_portal', name: 'Scans API', audience: 'external', type: 'REST', component: 'scan_portal', methods: [], ...e })),
    types,
  } as unknown as SurfaceSnapshot;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const docOf = (s: SurfaceSnapshot, context: OpenApiRenderContext = {}): any => JSON.parse(toOpenApiSet(s, context)[0].document);
const roundTrip = (s: SurfaceSnapshot, context: OpenApiRenderContext = {}): SurfaceSnapshot => fromOpenApi(toOpenApiSet(s, context)[0].document, 'scans');

/** A Portal with a guard pipeline and a failure mapping. */
function pipelineSnapshot(): SurfaceSnapshot {
  return snapshot([{
    auth: apiKey,
    methods: [
      method('getScan', 'GET', '/scans/:id', 'result<scan, scan_error>', { params: [{ name: 'id', type: 'string' }], scopes: ['scans:read'] }),
      method('submitScan', 'POST', '/scans', 'void', { params: [{ name: 'idToken', type: 'string' }, { name: 'code', type: 'string' }] }),
    ],
    guards: [
      { component: 'request_log', method: 'record' },
      { component: 'api_key_check', method: 'admit', auth: { ...apiKey, scopes: [{ name: 'scans:read', description: 'Read scans' }] }, failureType: 'key_error', failures: ['KEY_MISSING', 'KEY_REVOKED'] },
      { component: 'oidc_check', method: 'admit', auth: oidc, verbs: ['submitScan'] },
    ],
    errors: [
      { code: 'SCAN_NOT_FOUND', status: '404', description: 'No such scan' },
      { code: 'KEY_MISSING', status: '401' },
      { code: 'KEY_REVOKED', status: '403' },
      { code: 'SCAN_ALREADY_CLAIMED', status: '409' },
    ],
  }]);
}

describe('the request pipeline is written once on the document and read back whole', () => {
  it('x-wairon-portal-auth names the Portal\'s own scheme, and x-wairon-guards every guard in pipeline order', () => {
    const d = docOf(pipelineSnapshot());
    const portalKey = d['x-wairon-portal-auth'];
    expect(d.components.securitySchemes[portalKey]).toEqual({ type: 'apiKey', in: 'header', name: 'X-API-Key' });
    expect(d['x-wairon-guards'].map((g: { component: string }) => g.component)).toEqual(['request_log', 'api_key_check', 'oidc_check']);
    expect(d['x-wairon-guards'][1]).toMatchObject({ failureType: 'key_error', failures: ['KEY_MISSING', 'KEY_REVOKED'] });
    expect(d['x-wairon-guards'][2].verbs).toEqual(['submitScan']);
    expect(d.components.schemas.key_error).toBeDefined();
  });

  it('round trip: auth, guards (auth, verbs, failure type and values), verbSecurity and the failure mapping', () => {
    const entry = roundTrip(pipelineSnapshot()).interfaces[0];
    expect(entry.auth).toEqual(apiKey);
    expect(entry.guards).toEqual(pipelineSnapshot().interfaces[0].guards);
    expect(entry.errors).toEqual(pipelineSnapshot().interfaces[0].errors);
    expect(entry.verbSecurity?.submitScan).toEqual([{ ...apiKey, scopes: [{ name: 'scans:read', description: 'Read scans' }] }, oidc]);
  });

  it('`none` when the Portal has no auth: a guard\'s scheme is never taken for the Portal\'s', () => {
    const s = snapshot([{ methods: [method('ping', 'GET', '/ping', 'void')], guards: [{ component: 'g', method: 'admit', auth: apiKey }] }]);
    expect(docOf(s)['x-wairon-portal-auth']).toBe('none');
    const entry = roundTrip(s).interfaces[0];
    expect(entry.auth).toBeUndefined();
    expect(entry.guards?.[0].auth).toEqual(apiKey);
  });

  it('a document wairon did not write falls back to its only scheme, never the first of several', () => {
    const doc = (schemes: Record<string, unknown>) => JSON.stringify({ openapi: '3.1.0', info: { title: 'x', version: '1' }, paths: {}, components: { securitySchemes: schemes } });
    expect(fromOpenApi(doc({ A: { type: 'http', scheme: 'bearer' } }), 'x').interfaces[0].auth).toEqual({ scheme: 'bearer' });
    expect(fromOpenApi(doc({ A: { type: 'http', scheme: 'bearer' }, B: { type: 'http', scheme: 'basic' } }), 'x').interfaces[0].auth).toBeUndefined();
  });
});

describe('failure responses are attributed per operation', () => {
  it('a guard\'s failure answers with the GUARD\'s E, the verb\'s own with the verb\'s E', () => {
    const get = docOf(pipelineSnapshot()).paths['/scans/{id}'].get;
    expect(get.responses['404'].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/scan_error' });
    expect(get.responses['404'].description).toBe('No such scan');
    expect(get.responses['401'].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/key_error' });
    expect(get.responses.default.content['application/json'].schema).toEqual({ $ref: '#/components/schemas/scan_error' });
  });

  it('a verb with no result still answers its guards\' failures, and imports without result<T, E>', () => {
    const d = docOf(pipelineSnapshot());
    const post = d.paths['/scans'].post;
    expect(post.responses['403'].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/key_error' });
    expect(post.responses.default).toBeUndefined();
    const methods = roundTrip(pipelineSnapshot()).interfaces[0].methods;
    expect(methods.find(m => m.name === 'submitScan')!.returns).toBe('void');
    expect(methods.find(m => m.name === 'getScan')!.returns).toBe('result<scan, scan_error>');
  });

  it('a verb whose E is also a guard\'s failure type keeps result<T, E>, and one code several types hold is ONE $ref when they are the same type', () => {
    const s = snapshot([{
      methods: [method('getScan', 'GET', '/scans/:id', 'result<scan, key_error>', { params: [{ name: 'id', type: 'string' }] })],
      guards: [{ component: 'g', method: 'admit', failureType: 'key_error', failures: ['KEY_MISSING', 'KEY_REVOKED'] }],
      errors: [{ code: 'KEY_MISSING', status: '401' }],
    }]);
    expect(docOf(s).paths['/scans/{id}'].get.responses['401'].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/key_error' });
    expect(roundTrip(s).interfaces[0].methods[0].returns).toBe('result<scan, key_error>');
  });

  it('a code mapped to a status no operation answers is marked answered: false', () => {
    const s = snapshot([{
      methods: [method('ping', 'GET', '/ping', 'void')],
      errors: [{ code: 'NOBODY_HOLDS_ME', status: '418' }],
    }]);
    expect(docOf(s)['x-wairon-errors']).toEqual([{ code: 'NOBODY_HOLDS_ME', status: '418', answered: false }]);
    expect(roundTrip(s).interfaces[0].errors).toEqual([{ code: 'NOBODY_HOLDS_ME', status: '418' }]);
  });
});

describe('a generic dispatch Portal: x-wairon-capabilities', () => {
  function dispatchSnapshot(): SurfaceSnapshot {
    return snapshot([{
      methods: [method('invoke', 'POST', '/invoke', 'result<scan, scan_error>', { params: [{ name: 'capability', type: 'string' }] }),
        method('health', 'GET', '/health', 'void')],
      dispatch: [{ capability: 'report.run', component: 'reporter', method: 'run', description: 'Run a report', scopes: ['reports'] }],
      capabilities: [{ capability: 'report.run', failureType: 'report_error', failures: ['REPORT_TOO_BIG'], dispatchedBy: ['invoke'] }],
      guards: [{ component: 'quota', method: 'admit', verbs: ['report.run'], failureType: 'key_error', failures: ['KEY_MISSING', 'KEY_REVOKED'] }],
      errors: [{ code: 'REPORT_TOO_BIG', status: '413' }, { code: 'KEY_REVOKED', status: '429' }, { code: 'SCAN_NOT_FOUND', status: '404' }],
    }]);
  }

  it('the dispatch operations answer the capability\'s and the capability-only guard\'s failures with their own E', () => {
    const d = docOf(dispatchSnapshot());
    const invoke = d.paths['/invoke'].post;
    expect(invoke.responses['413'].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/report_error' });
    expect(invoke.responses['429'].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/key_error' });
    expect(d.paths['/health'].get.responses['413']).toBeUndefined();
    expect(d['x-wairon-capabilities']).toEqual([{
      capability: 'report.run', component: 'reporter', method: 'run', description: 'Run a report', scopes: ['reports'],
      failureType: 'report_error', failures: ['REPORT_TOO_BIG'], dispatchedBy: ['invoke'],
    }]);
  });

  it('round trip: the dispatch table (scopes included), the capability facts and the capability-only guard', () => {
    const entry = roundTrip(dispatchSnapshot()).interfaces[0];
    const source = dispatchSnapshot().interfaces[0];
    expect(entry.dispatch).toEqual(source.dispatch);
    expect(entry.capabilities).toEqual(source.capabilities);
    expect(entry.guards).toEqual(source.guards);
    expect(entry.methods.find(m => m.name === 'invoke')!.returns).toBe('result<scan, scan_error>');
  });
});

describe('security: one requirement object per verb, scopes and scheme marks', () => {
  it('several authenticating guards on one verb are ONE requirement object (AND), scopes under every declaring scheme', () => {
    const scoped = (scheme: typeof apiKey | typeof oidc) => ({ ...scheme, scopes: [{ name: 'scans:write', description: 'Write' }] });
    const s = snapshot([{
      methods: [method('submitScan', 'POST', '/scans', 'void', { scopes: ['scans:write'] })],
      guards: [{ component: 'a', method: 'admit', auth: scoped(apiKey) }, { component: 'b', method: 'admit', auth: scoped(oidc) }],
    }]);
    const d = docOf(s);
    const security = d.paths['/scans'].post.security;
    expect(security).toHaveLength(1);
    expect(Object.values(security[0])).toEqual([['scans:write'], ['scans:write']]);
    const apiKeyScheme = d.components.securitySchemes[Object.keys(security[0])[0]];
    expect(apiKeyScheme['x-wairon-scopes']).toEqual([{ name: 'scans:write', description: 'Write' }]);
    const imported = roundTrip(s).interfaces[0];
    expect(imported.methods[0].scopes).toEqual(['scans:write']);
    expect(imported.guards?.map(g => g.auth)).toEqual([scoped(apiKey), scoped(oidc)]);
  });

  it('two schemes differing only in tokenAudience are two schemes, each with its x-wairon-token-audience', () => {
    const s = snapshot([{
      auth: { scheme: 'bearer', tokenAudience: 'a' },
      methods: [method('ping', 'GET', '/ping', 'void')],
      guards: [{ component: 'g', method: 'admit', auth: { scheme: 'bearer', tokenAudience: 'b' }, verbs: ['other'] }],
    }]);
    const schemes = docOf(s).components.securitySchemes;
    expect(Object.values(schemes).map((x) => (x as Record<string, unknown>)['x-wairon-token-audience'])).toEqual(['a', 'b']);
    const entry = roundTrip(s).interfaces[0];
    expect(entry.auth).toEqual({ scheme: 'bearer', tokenAudience: 'a' });
    expect(entry.guards?.[0].auth).toEqual({ scheme: 'bearer', tokenAudience: 'b' });
  });

  it('a Portal auth\'s non-oauth2 scopes round-trip as x-wairon-scopes', () => {
    const auth = { scheme: 'bearer' as const, scopes: [{ name: 'admin', description: 'Administer' }] };
    const s = snapshot([{ auth, methods: [method('ping', 'GET', '/ping', 'void', { scopes: ['admin'] })] }]);
    expect(docOf(s).paths['/ping'].get.security).toEqual([{ BearerAuth: ['admin'] }]);
    expect(roundTrip(s).interfaces[0].auth).toEqual(auth);
  });

  it('x-wairon-credential-param is a list in scheme order when several schemes each bind one', () => {
    const s = snapshot([{
      auth: apiKey,
      methods: [method('submitScan', 'POST', '/scans', 'void', { params: [{ name: 'apiKey', type: 'string' }, { name: 'idToken', type: 'string' }, { name: 'code', type: 'string' }] })],
      guards: [{ component: 'a', method: 'admit', auth: apiKey }, { component: 'b', method: 'admit', auth: oidc }],
    }]);
    const post = docOf(s).paths['/scans'].post;
    expect(post['x-wairon-credential-param']).toEqual(['apiKey', 'idToken']);
    expect(Object.keys(post.requestBody.content['application/json'].schema.properties)).toEqual(['code']);
    expect(roundTrip(s).interfaces[0].methods[0].params?.map(p => p.name)).toEqual(['apiKey', 'idToken', 'code']);
  });
});

describe('x-wairon-deadline', () => {
  it('round-trips {policy, limit}; a limit beside none is not written', () => {
    const s = snapshot([{ methods: [
      method('a', 'GET', '/a', 'void', { deadline: { policy: 'required', limit: '30s' } }),
      method('b', 'GET', '/b', 'void', { deadline: { policy: 'none', limit: '5s' } }),
      method('c', 'GET', '/c', 'void'),
    ] }]);
    const d = docOf(s);
    expect(d.paths['/a'].get['x-wairon-deadline']).toEqual({ policy: 'required', limit: '30s' });
    expect(d.paths['/b'].get['x-wairon-deadline']).toEqual({ policy: 'none' });
    expect(d.paths['/c'].get['x-wairon-deadline']).toBeUndefined();
    const methods = roundTrip(s).interfaces[0].methods;
    expect(methods.map(m => m.deadline)).toEqual([{ policy: 'required', limit: '30s' }, { policy: 'none' }, undefined]);
  });

  it('a malformed mark is ignored, a malformed limit dropped', () => {
    const op = (deadline: unknown) => ({ get: { operationId: 'a', 'x-wairon-deadline': deadline, responses: { 204: { description: 'ok' } } } });
    const read = (deadline: unknown) => fromOpenApi(JSON.stringify({ openapi: '3.1.0', info: { title: 'x', version: '1' }, paths: { '/a': op(deadline) } }), 'x').interfaces[0].methods[0].deadline;
    expect(read({ policy: 'sometimes' })).toBeUndefined();
    expect(read('30s')).toBeUndefined();
    expect(read({ policy: 'optional', limit: '30 seconds' })).toEqual({ policy: 'optional' });
    expect(read({ policy: 'none', limit: '5s' })).toEqual({ policy: 'none' });
  });
});

describe('wire formats', () => {
  const wireTypes: SurfaceTypeDef[] = [
    { id: 'delivery_date', name: 'DeliveryDate', kind: 'value-object', fields: [], holds: 'date', wire: { as: 'string', grammar: 'YYYY-MM-DD', timeZone: 'Europe/Amsterdam', example: '2026-12-14' } },
    { id: 'plain_date', name: 'PlainDate', kind: 'value-object', fields: [], holds: 'date', wire: { grammar: 'DD-MM-YYYY', regex: '^\\d{2}-\\d{2}-\\d{4}$' } },
    { id: 'flag', name: 'Flag', kind: 'value-object', fields: [], holds: 'bool', wire: { spellings: { true: 'Y', false: 'N' } } },
    { id: 'count_text', name: 'CountText', kind: 'value-object', fields: [], holds: 'int', wire: { as: 'string', example: '42' } },
    { id: 'day', name: 'Day', kind: 'value-object', fields: [], holds: 'date' },
    { id: 'wire_value', name: 'WireValue', kind: 'value-object', fields: [], holds: 'any', wire: { format: 'msgpack', example: 'nil' } },
    { id: 'status', name: 'Status', kind: 'enum', fields: [], values: [{ name: 'OPEN', wire: 'open' }, { name: 'CLOSED' }] },
    { id: 'shape_kind', name: 'ShapeKind', kind: 'enum', fields: [], values: [{ name: 'CIRCLE', wire: 'circle' }, { name: 'SQUARE', wire: 'square' }] },
    { id: 'shape', name: 'Shape', kind: 'value-object', discriminator: 'kind', fields: [
      { name: 'kind', type: 'shape_kind' }, { name: 'radius', type: 'float', when: ['CIRCLE'] }, { name: 'side', type: 'float', when: ['SQUARE'] },
    ] },
    { id: 'parcel', name: 'Parcel', kind: 'value-object', fields: [
      { name: 'due', type: 'delivery_date' }, { name: 'planned', type: 'plain_date' }, { name: 'fragile', type: 'flag' },
      { name: 'count', type: 'count_text' }, { name: 'day', type: 'day' }, { name: 'payload', type: 'wire_value' }, { name: 'status', type: 'status' }, { name: 'shape', type: 'shape' },
    ] },
  ];
  const wireSnapshot = () => snapshot([{ methods: [method('getParcel', 'GET', '/parcel', 'parcel')] }], wireTypes);

  it('writes the wire form with its marks', () => {
    const schemas = docOf(wireSnapshot()).components.schemas;
    expect(schemas.delivery_date).toMatchObject({ type: 'string', 'x-wairon-holds': 'date', 'x-wairon-wire-as': 'string', 'x-wairon-wire-grammar': 'YYYY-MM-DD', 'x-wairon-time-zone': 'Europe/Amsterdam', example: '2026-12-14' });
    expect(schemas.delivery_date.format).toBeUndefined();
    expect(schemas.plain_date).toMatchObject({ type: 'string', 'x-wairon-holds': 'date', pattern: '^\\d{2}-\\d{2}-\\d{4}$' });
    expect(schemas.plain_date['x-wairon-wire-as']).toBeUndefined();
    expect(schemas.flag).toMatchObject({ type: 'string', enum: ['Y', 'N'], 'x-wairon-holds': 'bool', 'x-wairon-wire-spellings': { true: 'Y', false: 'N' } });
    expect(schemas.day).toEqual({ type: 'string', format: 'date', title: 'Day' });
    // An open value: any value of its wire format, so no type constrains it.
    expect(schemas.wire_value).toEqual({ 'x-wairon-holds': 'any', 'x-wairon-wire-format': 'msgpack', example: 'nil', title: 'WireValue' });
    expect(schemas.status).toMatchObject({ enum: ['open', 'CLOSED'], 'x-wairon-enum-wire': { OPEN: 'open', CLOSED: 'CLOSED' } });
    expect(Object.keys(schemas.shape.discriminator.mapping)).toEqual(['circle', 'square']);
    expect(schemas['shape.CIRCLE'].properties.kind).toEqual({ type: 'string', const: 'circle' });
  });

  it('round trip: every named scalar, enum and kinded type comes back as designed', () => {
    const types = roundTrip(wireSnapshot()).types;
    const byId = (id: string) => types.find(t => t.id === id);
    for (const id of ['delivery_date', 'plain_date', 'flag', 'count_text', 'day', 'wire_value']) {
      const source = wireTypes.find(t => t.id === id)!;
      expect(byId(id), id).toMatchObject({ holds: source.holds, ...(source.wire ? { wire: source.wire } : {}) });
      if (!source.wire) expect(byId(id)!.wire).toBeUndefined();
    }
    expect(byId('status')!.values).toEqual([{ name: 'OPEN', wire: 'open' }, { name: 'CLOSED' }]);
    expect(byId('shape_kind')!.values).toEqual([{ name: 'CIRCLE', wire: 'circle' }, { name: 'SQUARE', wire: 'square' }]);
    expect(byId('shape')!.fields).toEqual([
      { name: 'kind', type: 'shape_kind' }, { name: 'radius', type: 'float', when: ['CIRCLE'] }, { name: 'side', type: 'float', when: ['SQUARE'] },
    ]);
  });
});

describe('foreign failure types resolve through the render context by declared alias', () => {
  const pinned: SurfaceSnapshot = {
    projectName: 'auth', projectId: 'auth', origin: 'generated', generatedAt: now, interfaces: [],
    types: [{ id: 'auth_failure', name: 'AuthFailure', kind: 'enum', fields: [], values: [{ name: 'TOKEN_EXPIRED' }] }],
  } as unknown as SurfaceSnapshot;
  const foreignSnapshot = () => snapshot([{
    methods: [method('ping', 'GET', '/ping', 'void')],
    guards: [{ component: 'g', method: 'admit', failureType: 'authn::auth_failure', failureProducer: 'auth' }],
    errors: [{ code: 'TOKEN_EXPIRED', status: '401' }],
  }], [...failureTypes, { id: 'auth_failure', name: 'OwnLookalike', kind: 'enum', fields: [], values: [{ name: 'TOKEN_EXPIRED' }] }]);

  it('resolved: a component keyed <alias>.<id>, the response written with its body, failureRef beside failureType', () => {
    const d = docOf(foreignSnapshot(), { externals: new Map([['authn', pinned]]), declaredAliases: ['authn'] });
    expect(d['x-wairon-guards'][0]).toEqual({ component: 'g', method: 'admit', failureType: 'authn.auth_failure', failureRef: 'authn::auth_failure', failureProducer: 'auth' });
    expect(d.paths['/ping'].get.responses['401'].content['application/json'].schema).toEqual({ $ref: '#/components/schemas/authn.auth_failure' });
    expect(d['x-wairon-unresolved-failures']).toBeUndefined();
    const guard = fromOpenApi(toOpenApiSet(foreignSnapshot(), { externals: new Map([['authn', pinned]]), declaredAliases: ['authn'] })[0].document, 'scans').interfaces[0].guards![0];
    expect(guard).toEqual({ component: 'g', method: 'admit', failureType: 'authn::auth_failure', failureProducer: 'auth' });
  });

  it('a declared alias with no pin is unresolved — never the own type of the same name: no response, answered: false, listed', () => {
    const d = docOf(foreignSnapshot(), { declaredAliases: ['authn'] });
    expect(d['x-wairon-guards'][0]).toEqual({ component: 'g', method: 'admit', failureRef: 'authn::auth_failure', failureProducer: 'auth' });
    expect(d.paths['/ping'].get.responses['401']).toBeUndefined();
    expect(d['x-wairon-errors']).toEqual([{ code: 'TOKEN_EXPIRED', status: '401', answered: false }]);
    expect(d['x-wairon-unresolved-failures']).toEqual([{ ref: 'authn::auth_failure', of: 'guard', name: 'g.admit' }]);
    expect(roundTrip(foreignSnapshot(), { declaredAliases: ['authn'] }).interfaces[0].guards![0].failureType).toBe('authn::auth_failure');
  });

  it('a bare foreign name and an unresolvable verb E are listed too', () => {
    const s = snapshot([{
      methods: [method('ping', 'GET', '/ping', 'result<void, Missing>')],
      capabilities: [{ capability: 'x.run', failureType: 'StarImported' }],
    }]);
    expect(docOf(s)['x-wairon-unresolved-failures']).toEqual([
      { ref: 'StarImported', of: 'capability', name: 'x.run' },
      { ref: 'Missing', of: 'verb', name: 'ping' },
    ]);
  });
});

describe('several entries of one component: keyed marks, tagged operations', () => {
  it('each pipeline mark is keyed by entry id, and each operation is read into the entry its tag names', () => {
    const s = snapshot([
      { id: 'public_scans', auth: apiKey, methods: [method('getScan', 'GET', '/scans/:id', 'scan', { params: [{ name: 'id', type: 'string' }] })],
        errors: [{ code: 'SCAN_NOT_FOUND', status: '404' }] },
      { id: 'admin_scans', methods: [method('purge', 'DELETE', '/scans', 'void')],
        guards: [{ component: 'admin_check', method: 'admit', auth: oidc }] },
    ]);
    const d = docOf(s);
    expect(Object.keys(d['x-wairon-portal-auth'])).toEqual(['public_scans', 'admin_scans']);
    expect(d['x-wairon-portal-auth'].admin_scans).toBe('none');
    expect(Object.keys(d['x-wairon-guards'])).toEqual(['admin_scans']);
    expect(d['x-wairon-errors'].public_scans).toEqual([{ code: 'SCAN_NOT_FOUND', status: '404', answered: false }]);
    const imported = fromOpenApi(toOpenApiSet(s)[0].document, 'scans').interfaces;
    expect(imported.map(e => [e.id, e.methods.map(m => m.name)])).toEqual([['public_scans', ['getScan']], ['admin_scans', ['purge']]]);
    expect(imported[0].auth).toEqual(apiKey);
    expect(imported[1].auth).toBeUndefined();
    expect(imported[1].guards).toEqual([{ component: 'admin_check', method: 'admit', auth: oidc }]);
    expect(imported[1].verbSecurity).toEqual({ purge: [oidc] });
    expect(imported[0].errors).toEqual([{ code: 'SCAN_NOT_FOUND', status: '404' }]);
  });
});

describe('a guard whose auth is none', () => {
  it('names `none` in x-wairon-guards and round-trips: the verb it covers stays unsecured, never falling back to the entry auth', () => {
    const s = snapshot([{
      auth: apiKey,
      methods: [method('getScan', 'GET', '/scans/:id', 'void', { params: [{ name: 'id', type: 'string' }] }), method('ping', 'GET', '/ping', 'void')],
      guards: [{ component: 'open_gate', method: 'admit', auth: { scheme: 'none' }, verbs: ['ping'] }],
    }]);
    const d = docOf(s);
    expect(d['x-wairon-guards'][0].scheme).toBe('none');
    expect(d.components.securitySchemes.none).toBeUndefined();
    expect(d.paths['/ping'].get.security).toEqual([]);
    const entry = roundTrip(s).interfaces[0];
    expect(entry.guards?.[0].auth).toEqual({ scheme: 'none' });
    expect(entry.verbSecurity?.ping).toEqual([{ scheme: 'none' }]);
    const again = docOf(roundTrip(s));
    expect(again.paths['/ping'].get.security).toEqual([]);
    expect(again.paths['/scans/{id}'].get.security).toEqual([{ [again['x-wairon-portal-auth']]: [] }]);
  });
});

describe('method scopes are read only from a wairon export of this major', () => {
  const doc = (marked: boolean): string => JSON.stringify({
    openapi: '3.1.0', info: { title: 'x', version: '1' },
    ...(marked ? { 'x-wairon-portal-auth': 'OAuth2' } : {}),
    components: { securitySchemes: { OAuth2: { type: 'oauth2', flows: { authorizationCode: { authorizationUrl: 'https://a', tokenUrl: 'https://t', scopes: { 'scans:read': 'Read', 'scans:write': 'Write' } } } } } },
    paths: { '/scans': { get: { operationId: 'listScans', security: [{ OAuth2: ['scans:read', 'scans:write'] }], responses: { '200': { description: 'ok' } } } } },
  });

  it('an older export (no x-wairon-portal-auth) with an oauth2 Portal imports no method scopes', () => {
    const imported = fromOpenApi(doc(false), 'x').interfaces[0];
    expect(imported.auth?.scheme).toBe('oauth2');
    expect(imported.methods[0].scopes).toBeUndefined();
  });

  it('a document carrying x-wairon-portal-auth reads the requirement\'s scopes as the method\'s', () => {
    expect(fromOpenApi(doc(true), 'x').interfaces[0].methods[0].scopes).toEqual(['scans:read', 'scans:write']);
  });
});

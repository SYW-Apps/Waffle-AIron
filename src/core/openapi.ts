import * as yaml from 'js-yaml';
import {
  DURATION_LITERAL_RE,
  DeadlineDeclaration,
  DispatchBinding,
  EnumValue,
  ErrorMapping,
  MethodEffectSchema,
  MethodSignature,
  NamedOpenApiSpec,
  PortalAuth,
  SurfaceCapability,
  SurfaceContractEntry,
  SurfaceGuard,
  SurfaceSnapshot,
  SurfaceSnapshotSchema,
  SurfaceTypeDef,
  TypeExpression,
  WireFormat,
  canonicalTypeText,
  parseTypeExpression,
} from '../models/index.js';

// ---------------------------------------------------------------------------
// OpenAPI 3.1 codec (openapi_codec) — the first surface-exchange format.
// Export: a snapshot's HTTP-transport entries become an OpenAPI document,
// the embedded type closure becomes JSON-Schema components. Import: a
// 3rd-party OpenAPI document becomes an authored-origin snapshot, so a
// bespoke external API is validated like any declared surface instead of
// being trusted as prose.
// ---------------------------------------------------------------------------

/** Each primitive's JSON-Schema fragment: bytes base64, date/datetime/duration their string formats. */
const PRIMITIVE_SCHEMAS: Record<string, Record<string, unknown>> = {
  string: { type: 'string' },
  int: { type: 'integer' },
  float: { type: 'number' },
  bool: { type: 'boolean' },
  bytes: { type: 'string', contentEncoding: 'base64' },
  date: { type: 'string', format: 'date' },
  datetime: { type: 'string', format: 'date-time' },
  duration: { type: 'string', format: 'duration' },
  any: {},
  void: {},
};

/** A type position read under the grammar (as a returns may stand, so `async` and `void` read too); null when it has no reading. */
function expressionOf(typeRef: string): TypeExpression | null {
  return parseTypeExpression(typeRef.trim(), 'returns').expression;
}

/** The type id a named reference names in one set of ids, matched by local segment (billing.Invoice / billing::invoice → invoice). */
function idHit(name: string, ids: Iterable<string>): string | undefined {
  const local = name.split(/::|\./).pop()!.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return [...ids].find(id => id.toLowerCase() === local);
}

/** A component key OpenAPI accepts (`^[a-zA-Z0-9._-]+$`): a qualified id's `::` written `.`, anything else outside the set `_`. */
export function componentKey(name: string): string {
  return name.replace(/::/g, '.').replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * Where a document's named type references resolve: the snapshot's own type
 * closure, and the pinned snapshot of each external the project declares
 * (`alias::name`) or the live surface of each member. A type is identified by
 * the project that owns it and its id there, so one reached under two aliases,
 * under a member's project id, or through another producer's closure is ONE
 * component, keyed `<alias>.<id>` by the first alias the context holds its
 * project under. A scope bound to an alias resolves bare names inside that
 * producer's own closure — the names its types use for each other. Every type
 * a reference reaches is recorded, so the document renders exactly those.
 */
interface SchemaScope {
  /** The component key a reference resolves to (recording the type as reached), or undefined. */
  componentOf(name: string): string | undefined;
  /** Whether a type position names one data type with fields (an object a JSON body can be): not a scalar, collection, enum, named scalar or signature. */
  isObject(typeRef: string): boolean;
  /** The values of the enum a type position names, without recording it as reached; undefined when it names no enum. */
  enumValuesOf(typeRef: string): string[] | undefined;
  /** The enum a type position names, its values with their wire spellings, without recording it; undefined when it names no enum. */
  enumOf(typeRef: string): EnumValue[] | undefined;
  /**
   * The failure values of the type a named reference resolves to, without
   * recording it: an enum's values, a kinded value-object's discriminator
   * values, none for any other type; undefined when it does not resolve.
   */
  failureValuesOf(name: string): string[] | undefined;
  /** Whether a name's `x::` prefix is a declared alias: foreign, resolved only through that alias. */
  isForeign(name: string): boolean;
  /** Whether a bare name is exactly one of this project's own type ids. */
  isOwnId(name: string): boolean;
  /** The scope inside one external's closure. */
  within(alias: string): SchemaScope;
}

/** A type a document reached, under its component key: its definition, and the alias whose closure its own references resolve in (none for an own type). */
interface ReachedType {
  alias?: string;
  def: SurfaceTypeDef;
}

/** The registry one document's scopes share: every reached type by component key, and each type's identity → its key. */
interface SchemaRegistry {
  reached: Map<string, ReachedType>;
  keyOf: Map<string, string>;
}

/** The project a context surface stands for: its id, else its name. */
function projectIdentity(surface: SurfaceSnapshot): string {
  return surface.projectId ?? surface.projectName;
}

/** The scope of a document over its own closure and the context's surfaces; `registry` collects every type a reference reaches. */
function schemaScope(
  ownDefs: readonly SurfaceTypeDef[],
  externals: ReadonlyMap<string, SurfaceSnapshot>,
  registry: SchemaRegistry,
  alias?: string,
  declared: ReadonlySet<string> = new Set(externals.keys()),
): SchemaScope {
  const ownIds = ownDefs.map(t => t.id);
  // An external's type by its public name first (an export may rename it), else by its exact closure id, else by its local segment.
  const externalId = (pinned: SurfaceSnapshot, name: string): string | undefined => {
    const exported = (pinned.exportedTypes ?? []).find(t => t.id === name || t.id.toLowerCase() === name.toLowerCase());
    if (exported && pinned.types.some(t => t.id === exported.type)) return exported.type;
    if (pinned.types.some(t => t.id === name)) return name;
    return idHit(name, pinned.types.map(t => t.id));
  };
  // The alias a project's components are keyed by: the first the context holds it under (an alias the project declares before a member's project id).
  const aliasOf = (identity: string): string => [...externals].find(([, s]) => projectIdentity(s) === identity)?.[0] ?? identity;
  const record = (identity: string, id: string, preferred: string, reached: ReachedType): string => {
    const identityKey = `${identity}\u0000${id}`;
    const held = registry.keyOf.get(identityKey);
    if (held !== undefined) return held;
    let key = componentKey(preferred);
    for (let n = 2; registry.reached.has(key); n++) key = componentKey(`${preferred}_${n}`);
    registry.keyOf.set(identityKey, key);
    registry.reached.set(key, reached);
    return key;
  };
  const external = (from: string, name: string): string | undefined => {
    const pinned = externals.get(from);
    const id = pinned ? externalId(pinned, name) : undefined;
    if (!pinned || id === undefined) return undefined;
    const identity = projectIdentity(pinned);
    const keyAlias = aliasOf(identity);
    const surface = externals.get(keyAlias) ?? pinned;
    const def = surface.types.find(t => t.id === id) ?? pinned.types.find(t => t.id === id)!;
    return record(identity, id, `${keyAlias}.${id}`, { alias: externals.has(keyAlias) ? keyAlias : from, def });
  };
  const own = (id: string): string => record('', id, id, { def: ownDefs.find(t => t.id === id)! });
  // A prefix that is a declared alias is foreign: in the project's own scope it
  // resolves strictly through that alias (unresolved without its pin or surface),
  // never as an own type of the same local name.
  const foreignPrefix = (name: string): string | undefined => {
    const sep = name.indexOf('::');
    if (sep <= 0) return undefined;
    const prefix = name.slice(0, sep);
    return externals.has(prefix) || (alias === undefined && declared.has(prefix)) ? prefix : undefined;
  };
  // A named reference's definition and the alias whose closure holds it, recording nothing.
  const lookup = (name: string): { def: SurfaceTypeDef; from?: string } | undefined => {
    const prefix = foreignPrefix(name);
    const from = prefix ?? alias;
    if (from !== undefined) {
      const pinned = externals.get(from);
      const id = pinned ? externalId(pinned, prefix !== undefined ? name.slice(prefix.length + 2) : name) : undefined;
      return pinned && id !== undefined ? { def: pinned.types.find(t => t.id === id)!, from } : undefined;
    }
    const id = ownIds.includes(name) ? name : idHit(name, ownIds);
    return id !== undefined ? { def: ownDefs.find(t => t.id === id)! } : undefined;
  };
  // The named reference a type position stands for (`T?` read as T).
  const namedIn = (typeRef: string, applied: boolean): string | undefined => {
    const read = expressionOf(typeRef);
    const expr = read?.form === 'optional' ? read.args[0] : read;
    return expr && (expr.form === 'named' || (applied && expr.form === 'applied')) ? expr.name ?? '' : undefined;
  };
  const scope: SchemaScope = {
    componentOf(name: string): string | undefined {
      // `alias::name` names another project's export: its surface, never an own type of the same last segment.
      const prefix = foreignPrefix(name);
      if (prefix !== undefined) return externals.has(prefix) ? external(prefix, name.slice(prefix.length + 2)) : undefined;
      // A qualified id the closure holds as written (two subsystems' types of one name).
      if (alias === undefined && ownIds.includes(name)) return own(name);
      if (alias !== undefined) return external(alias, name);
      const hit = idHit(name, ownIds);
      return hit !== undefined ? own(hit) : undefined;
    },
    isObject(typeRef: string): boolean {
      // `T?` is T or nothing: an optional object is still the object a body carries.
      const name = namedIn(typeRef, true);
      const def = name !== undefined ? lookup(name)?.def : undefined;
      return !!def && def.kind !== 'enum' && def.kind !== 'signature' && def.holds === undefined;
    },
    enumValuesOf(typeRef: string): string[] | undefined {
      return scope.enumOf(typeRef)?.map(v => v.name);
    },
    enumOf(typeRef: string): EnumValue[] | undefined {
      const name = namedIn(typeRef, false);
      const def = name !== undefined ? lookup(name)?.def : undefined;
      return def?.kind === 'enum' ? def.values ?? [] : undefined;
    },
    failureValuesOf(name: string): string[] | undefined {
      const hit = lookup(name);
      if (!hit) return undefined;
      if (hit.def.kind === 'enum') return (hit.def.values ?? []).map(v => v.name);
      const field = hit.def.discriminator !== undefined ? hit.def.fields.find(f => f.name === hit.def.discriminator) : undefined;
      const inScope = hit.from !== undefined ? scope.within(hit.from) : scope;
      return field ? inScope.enumValuesOf(field.type) ?? [] : [];
    },
    isForeign(name: string): boolean {
      return foreignPrefix(name) !== undefined;
    },
    isOwnId(name: string): boolean {
      return alias === undefined && ownIds.includes(name);
    },
    within(next: string): SchemaScope {
      return schemaScope(ownDefs, externals, registry, next, declared);
    },
  };
  return scope;
}

/** The schema of one canonical expression. */
function schemaOfExpression(expr: TypeExpression, scope: SchemaScope): Record<string, unknown> {
  switch (expr.form) {
    case 'primitive':
      return { ...(PRIMITIVE_SCHEMAS[expr.name ?? ''] ?? {}) };
    case 'named':
    case 'applied': {
      // An applied generic (Page<T>) is documented as its head: JSON Schema has no type parameters.
      const hit = scope.componentOf(expr.name ?? '');
      return hit ? { $ref: `#/components/schemas/${hit}` } : { description: `Unresolved type: ${expr.name}` };
    }
    case 'list':
      return { type: 'array', items: schemaOfExpression(expr.args[0], scope) };
    case 'set':
      return { type: 'array', uniqueItems: true, items: schemaOfExpression(expr.args[0], scope) };
    case 'map': {
      const key = expr.args[0];
      // A key is string, int or an enum: an enum key names its component, an int key its digits.
      const keyHit = key.form === 'named' ? scope.componentOf(key.name ?? '') : undefined;
      const propertyNames = keyHit
        ? { propertyNames: { $ref: `#/components/schemas/${keyHit}` } }
        : key.form === 'primitive' && key.name === 'int' ? { propertyNames: { pattern: '^-?[0-9]+$' } } : {};
      return { type: 'object', ...propertyNames, additionalProperties: schemaOfExpression(expr.args[1], scope) };
    }
    case 'optional': {
      const inner = schemaOfExpression(expr.args[0], scope);
      if (Object.keys(inner).length === 0) return inner;
      // A plain typed schema admits null beside its type; a $ref or a oneOf is wrapped.
      if (typeof inner.type === 'string') return { ...inner, type: [inner.type, 'null'] };
      return { anyOf: [inner, { type: 'null' }] };
    }
    case 'union':
      return { oneOf: expr.args.map(member => schemaOfExpression(member, scope)) };
    case 'async':
      return schemaOfExpression(expr.args[0], scope);
    case 'result':
      // The success body; a failure is the operation's error response, not part of it.
      return schemaOfExpression(expr.args[0], scope);
  }
}

/**
 * Map a wairon type position to a JSON-Schema fragment, from its parsed
 * canonical expression — never by pattern. A position that is not canonical
 * is documented as unconstrained, with a description naming it; it never
 * becomes an invented object.
 */
function schemaFor(typeRef: string, scope: SchemaScope): Record<string, unknown> {
  const expr = expressionOf(typeRef);
  if (!expr) return { description: `Not a canonical type expression: ${typeRef.trim()}` };
  return schemaOfExpression(expr, scope);
}

/** Whether a returns completes with no value: `void`, `async void`, or a result whose success type is void. */
function returnsNothing(returns: string): boolean {
  const expr = expressionOf(returns);
  const awaited = expr?.form === 'async' ? expr.args[0] : expr;
  const inner = awaited?.form === 'result' ? awaited.args[0] : awaited;
  return inner?.form === 'primitive' && inner.name === 'void';
}

/** The error type of a returns that is a `result<T, E>` (awaited or not): E's expression, else null. */
function failureOf(returns: string): TypeExpression | null {
  const expr = expressionOf(returns);
  const awaited = expr?.form === 'async' ? expr.args[0] : expr;
  return awaited?.form === 'result' ? awaited.args[1] ?? null : null;
}

/** A method name that says it brings something into existence: its leading word (camelCase or snake_case). */
const CREATING_NAME = /^(?:create|add|new|register|sign_?[uU]p|place|open|insert|submit|upload|start|issue|book)(?:$|[A-Z_0-9])/;

/**
 * Whether a POST creates — and so answers 201 Created rather than 200: a
 * method whose effect is `lifecycle` (it brings an entity into existence), or
 * one whose effect is undeclared, `write` or `io` and whose name says it
 * creates (createOrder, placeOrder, signUp). Never one whose effect is `none`
 * or `read`. A POST acting on an existing resource (cancel, archive, log in)
 * answers 200: 201 promises a new resource, which a client may follow.
 */
function creates(method: MethodSignature): boolean {
  if (method.effect === 'lifecycle') return true;
  if (method.effect === 'none' || method.effect === 'read') return false;
  return CREATING_NAME.test(method.name);
}

/** The reason phrase a success response's description opens with. */
const STATUS_TEXT: Record<string, string> = { '200': 'Success', '201': 'Created', '202': 'Accepted', '203': 'Success', '204': 'Success', '206': 'Partial content' };

/**
 * The success code an HTTP operation answers by convention, when its endpoint
 * states none: 204 for a method returning nothing, 201 for a POST that
 * creates, else 200.
 */
function conventionalStatus(method: MethodSignature, httpVerb: string): number {
  const returns = method.returns ?? '';
  if (!returns || returnsNothing(returns)) return 204;
  return httpVerb === 'post' && creates(method) ? 201 : 200;
}

/** Whether a type position is `T?` — T or no value: a field or parameter that may be left out. */
function admitsNoValue(typeRef: string): boolean {
  return expressionOf(typeRef)?.form === 'optional';
}

/** A schema with a description beside it, when there is one (beside a $ref too, which OpenAPI 3.1 allows). */
function described(schema: Record<string, unknown>, description: string | undefined): Record<string, unknown> {
  // A schema that already says something (an unresolved type, a non-canonical position) keeps saying it.
  return description && schema.description === undefined ? { ...schema, description } : schema;
}

/**
 * An operation's responses: its success under the code its endpoint states
 * (`status`), else under the verb's conventional code —
 * 204 with no content for a method returning nothing, else 201 for POST and
 * 200 otherwise — and, for a `result<T, E>`, a `default` response carrying
 * E's schema: the failure the design declares, never left out.
 */
function responsesFor(method: MethodSignature, httpVerb: string, scope: SchemaScope): Record<string, unknown> {
  const returns = method.returns ?? '';
  const nothing = !returns || returnsNothing(returns);
  const stated = method.endpoint?.transport === 'HTTP' ? method.endpoint.status : undefined;
  const code = String(stated ?? conventionalStatus(method, httpVerb));
  const redirect = /^3/.test(code);
  // A redirect sends the client on with a Location header and no body; 204 and 304 carry no body by definition.
  const bodyless = nothing || redirect || code === '204';
  const responses: Record<string, unknown> = {
    [code]: {
      description: redirect
        ? `Redirect${returns && !nothing ? `: the Location header is the ${returns} the method answers` : ''}`
        : nothing ? `${STATUS_TEXT[code] ?? 'Success'}, with no content` : `${STATUS_TEXT[code] ?? 'Success'}: ${returns}`,
      ...(redirect ? { headers: { Location: { description: 'Where the client is sent', schema: { type: 'string' } } } } : {}),
      ...(bodyless ? {} : { content: { 'application/json': { schema: schemaFor(returns, scope) } } }),
    },
  };
  const failure = failureOf(returns);
  if (failure) {
    responses.default = {
      description: `The method fails with ${canonicalTypeText(failure)}`,
      content: { 'application/json': { schema: schemaOfExpression(failure, scope) } },
    };
  }
  return responses;
}

/** The description an enum component carries: one line per value, its description beside it. */
function enumDescription(values: EnumValue[]): string {
  return ['Values:', ...values.map(v => `- \`${v.name}\`${v.description ? `: ${v.description}` : ''}`)].join('\n');
}

/** An enum component's values read back: the names from `enum`, each description from the lines enumDescription writes. */
function enumValuesFrom(schema: Record<string, unknown>): EnumValue[] {
  const described = new Map<string, string>();
  if (typeof schema.description === 'string') {
    for (const line of schema.description.split('\n')) {
      const m = /^- `([^`]+)`: (.+)$/.exec(line.trim());
      if (m) described.set(m[1], m[2]);
    }
  }
  return (schema.enum as unknown[])
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .map(name => ({ name, ...(described.has(name) ? { description: described.get(name)! } : {}) }));
}

/** The wire-form marks a named scalar and an enum carry (toOpenApiSet step 7, fromOpenApi step 6). */
const WIRE = {
  holds: 'x-wairon-holds',
  as: 'x-wairon-wire-as',
  grammar: 'x-wairon-wire-grammar',
  timeZone: 'x-wairon-time-zone',
  spellings: 'x-wairon-wire-spellings',
  format: 'x-wairon-wire-format',
  enumWire: 'x-wairon-enum-wire',
} as const;

/**
 * An enum component: a string with its values as `enum`. When its values
 * state wire spellings the `enum` lists each value's spelling (its wire, else
 * its name) and `x-wairon-enum-wire` maps every value name to it.
 */
function enumComponent(t: SurfaceTypeDef): Record<string, unknown> {
  const values = t.values ?? [];
  const spelled = values.some(v => v.wire !== undefined);
  return {
    type: 'string',
    title: t.name,
    enum: values.map(v => v.wire ?? v.name),
    description: enumDescription(values),
    ...(spelled ? { [WIRE.enumWire]: Object.fromEntries(values.map(v => [v.name, v.wire ?? v.name])) } : {}),
  };
}

/**
 * A named scalar in its WIRE form (step 7, wireForm): `type` from the wire's
 * `as`, no date format under a grammar of its own, bool spellings as a string
 * `enum`, the format's marks beside it, and `x-wairon-holds` whenever the
 * written type and format do not state the primitive it holds.
 */
function scalarComponent(t: SurfaceTypeDef, scope: SchemaScope): Record<string, unknown> {
  const holds = t.holds!.trim();
  const wire = t.wire;
  // An open value: any value of its wire format, so no `type` constrains it.
  if (holds === 'any') {
    return {
      [WIRE.holds]: 'any',
      ...(wire?.format !== undefined ? { [WIRE.format]: wire.format } : {}),
      ...(wire?.example !== undefined ? { example: wire.example } : {}),
      title: t.name,
    };
  }
  if (!wire) return { ...schemaFor(holds, scope), title: t.name };
  const schema: Record<string, unknown> = wire.as !== undefined
    ? { ...(PRIMITIVE_SCHEMAS[wire.as] ?? schemaFor(wire.as, scope)) }
    : { ...schemaFor(holds, scope) };
  if (wire.grammar !== undefined && (schema.format === 'date' || schema.format === 'date-time')) delete schema.format;
  if (wire.spellings) Object.assign(schema, { type: 'string', enum: [wire.spellings.true, wire.spellings.false] });
  if (typeRefFromSchema({ type: schema.type, format: schema.format, contentEncoding: schema.contentEncoding }) !== holds) schema[WIRE.holds] = holds;
  if (wire.as !== undefined) schema[WIRE.as] = wire.as;
  if (wire.regex !== undefined) schema.pattern = wire.regex;
  if (wire.grammar !== undefined) schema[WIRE.grammar] = wire.grammar;
  if (wire.timeZone !== undefined) schema[WIRE.timeZone] = wire.timeZone;
  if (wire.spellings) schema[WIRE.spellings] = { true: wire.spellings.true, false: wire.spellings.false };
  if (wire.example !== undefined) schema.example = wire.example;
  return { ...schema, title: t.name };
}

/** A string-valued property of a schema, else undefined. */
function textOf(schema: Record<string, unknown>, key: string): string | undefined {
  return typeof schema[key] === 'string' ? schema[key] as string : undefined;
}

/** A component's wire format read back (fromOpenApi step 6, wireForm); undefined when it carries none of the marks. */
function wireFromComponent(schema: Record<string, unknown>): WireFormat | undefined {
  const raw = schema[WIRE.spellings] as Record<string, unknown> | undefined;
  const spellings = raw && typeof raw === 'object' && typeof raw.true === 'string' && typeof raw.false === 'string'
    ? { true: raw.true, false: raw.false } : undefined;
  const wire: WireFormat = {
    ...(textOf(schema, WIRE.as) !== undefined ? { as: textOf(schema, WIRE.as) } : {}),
    ...(textOf(schema, WIRE.grammar) !== undefined ? { grammar: textOf(schema, WIRE.grammar) } : {}),
    ...(textOf(schema, 'pattern') !== undefined ? { regex: textOf(schema, 'pattern') } : {}),
    ...(textOf(schema, WIRE.timeZone) !== undefined ? { timeZone: textOf(schema, WIRE.timeZone) } : {}),
    ...(spellings ? { spellings } : {}),
    ...(textOf(schema, WIRE.format) !== undefined ? { format: textOf(schema, WIRE.format) } : {}),
    ...(textOf(schema, 'example') !== undefined ? { example: textOf(schema, 'example') } : {}),
  };
  return Object.keys(wire).length ? wire : undefined;
}

/**
 * A component carrying `x-wairon-holds` or `x-wairon-wire-spellings` read back
 * as a named scalar, judged before the enum rule: it holds the marked
 * primitive (bool for spellings alone), never what its wire type states.
 */
function wireScalarFromComponent(id: string, schema: Record<string, unknown>): SurfaceTypeDef | undefined {
  const holds = textOf(schema, WIRE.holds);
  if (holds === undefined && schema[WIRE.spellings] === undefined) return undefined;
  const wire = wireFromComponent(schema);
  return { id, name: textOf(schema, 'title') ?? id, kind: 'value-object', fields: [], holds: holds ?? 'bool', ...(wire ? { wire } : {}) };
}

/** An enum's values read back: from `x-wairon-enum-wire` (names in its order, a differing spelling kept as wire), else from `enum`. */
function enumValuesRead(schema: Record<string, unknown>): EnumValue[] {
  const map = schema[WIRE.enumWire];
  if (!map || typeof map !== 'object' || Array.isArray(map)) return enumValuesFrom(schema);
  const described = new Map(enumValuesFrom({ ...schema, enum: Object.keys(map) }).map(v => [v.name, v.description]));
  return Object.entries(map as Record<string, unknown>).map(([name, spelling]) => ({
    name,
    ...(described.get(name) !== undefined ? { description: described.get(name) } : {}),
    ...(typeof spelling === 'string' && spelling !== name ? { wire: spelling } : {}),
  }));
}

/**
 * The OpenAPI path of one endpoint: the Portal's basePath joined before the
 * method's path, and every placeholder in OpenAPI's `{name}` form. A design
 * may write a placeholder as `{name}` or in the Express idiom `:name` (a
 * segment `/:name`); both are the same placeholder, so `/routes/:id` and
 * `/routes/{id}` document the same operation with `id` in the path.
 */
export function openApiPath(basePath: string | undefined, endpointPath: string): string {
  const join = (a: string, b: string): string => `${a.replace(/\/+$/, '')}/${b.replace(/^\/+/, '')}`;
  const base = basePath && basePath.trim() && basePath.trim() !== '/' ? basePath.trim() : '';
  const rootedBase = base.startsWith('/') || !base ? base : `/${base}`;
  // The Portal's root (`/` or nothing under a basePath) is the basePath itself.
  const raw = base ? (endpointPath.replace(/\/+$/, '') === '' ? rootedBase : join(rootedBase, endpointPath)) : endpointPath;
  const rooted = raw.startsWith('/') ? raw : `/${raw}`;
  return rooted.replace(/\/:([A-Za-z_][A-Za-z0-9_]*)/g, '/{$1}');
}

/**
 * The parameter names that carry a Portal's credential, by its auth scheme:
 * the bearer token, the basic credentials, the API key (by the scheme's own
 * key name too). The contract models the header as a parameter because a
 * method has no other place for it; in an OpenAPI document the security
 * scheme carries it, so documenting it again as a query or body parameter
 * would demand the token twice.
 */
const CREDENTIAL_PARAM_NAMES: Record<string, readonly string[]> = {
  bearer: ['token', 'bearer', 'bearertoken', 'accesstoken', 'authtoken', 'authorization', 'jwt', 'idtoken', 'sessiontoken'],
  oauth2: ['token', 'bearer', 'bearertoken', 'accesstoken', 'authtoken', 'authorization', 'jwt', 'idtoken'],
  openIdConnect: ['token', 'bearer', 'bearertoken', 'accesstoken', 'authtoken', 'authorization', 'jwt', 'idtoken'],
  basic: ['credentials', 'basiccredentials', 'basicauth', 'authorization'],
  apiKey: ['apikey', 'key', 'authorization'],
  custom: ['authorization', 'token', 'credentials'],
};

/** A name compared as the credential names are: lower case, letters and digits only. */
function credentialKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * The one string parameter of a method that IS the credential its Portal's
 * auth scheme binds (the first such, by name), or undefined — what the
 * document leaves out of the parameters and the body, naming it under
 * `x-wairon-credential-param` instead so a wairon reader can put it back.
 */
export function credentialParam(method: MethodSignature, auth: PortalAuth | undefined): string | undefined {
  if (!auth || auth.scheme === 'none') return undefined;
  const names = new Set(CREDENTIAL_PARAM_NAMES[auth.scheme] ?? []);
  const keyName = auth.name ? credentialKey(auth.name) : undefined;
  const isCredential = (name: string): boolean => {
    const key = credentialKey(name);
    return names.has(key) || (keyName !== undefined && key.length >= 3 && (keyName === key || keyName.endsWith(key)));
  };
  return (method.params ?? []).find((p) => p.type.trim() === 'string' && isCredential(p.name))?.name;
}

/** The parameter names an OpenAPI path template declares: its `{code}` segments. */
function pathTemplateNames(pathTemplate: string): string[] {
  const names: string[] = [];
  for (const m of pathTemplate.matchAll(/\{([^}/]+)\}/g)) names.push(m[1]);
  return names;
}

/** The method's deadline as x-wairon-deadline writes it: its policy, and its limit only when one is stated and the policy is not none. */
function deadlineMark(deadline: DeadlineDeclaration): Record<string, unknown> {
  return { policy: deadline.policy, ...(deadline.limit !== undefined && deadline.policy !== 'none' ? { limit: deadline.limit } : {}) };
}

function operationFor(method: MethodSignature, scope: SchemaScope, pipeline: EntryPipeline, table: SchemeTable): Record<string, unknown> {
  const endpoint = method.endpoint;
  const httpVerb = endpoint && endpoint.transport === 'HTTP' ? endpoint.method.toLowerCase() : 'post';
  const bodyVerbs = new Set(['post', 'put', 'patch']);
  // Step 5: the credential each scheme securing the verb binds is never a parameter as well.
  const auths = verbSchemes(pipeline.entry, method.name);
  const credentials = [...new Set(auths.map(a => credentialParam(method, a)).filter((c): c is string => c !== undefined))];
  const params = (method.params ?? []).filter((p) => !credentials.includes(p.name));

  const op: Record<string, unknown> = {
    operationId: method.name,
    summary: method.description,
    responses: { ...failureResponses(operationSources(method, scope, pipeline), pipeline), ...responsesFor(method, httpVerb, scope) },
    // Step 8: ONE requirement object, every scheme of the verb together; none securing it, an empty list.
    security: requirementFor(method, auths, table),
  };
  if (method.guarantees?.length) op['x-wairon-guarantees'] = method.guarantees;
  if (method.effect) op['x-wairon-effect'] = method.effect;
  if (method.deadline) op['x-wairon-deadline'] = deadlineMark(method.deadline);
  // Opaque pack/tool extension data — emitted verbatim so the OpenAPI form
  // round-trips everything the native YAML snapshot preserves.
  if (method.ext && Object.keys(method.ext).length) op['x-wairon-ext'] = method.ext;

  // A param the path template names (`/stats/{code}`) is a path parameter —
  // always required, the path cannot be built without it — and OpenAPI calls a
  // templated path that declares none invalid. The rest go in the query (a verb
  // without a body) or the JSON body (POST, PUT, PATCH).
  if (credentials.length) op['x-wairon-credential-param'] = credentials.length === 1 ? credentials[0] : credentials;
  const templated = new Set(endpoint && endpoint.transport === 'HTTP' ? pathTemplateNames(openApiPath(undefined, endpoint.path)) : []);
  const inPath = params.filter(p => templated.has(p.name));
  const rest = params.filter(p => !templated.has(p.name));
  const parameter = (p: (typeof params)[number], where: 'path' | 'query'): Record<string, unknown> => ({
    name: p.name,
    in: where,
    required: where === 'path' ? true : !p.optional && !admitsNoValue(p.type),
    ...(p.description ? { description: p.description } : {}),
    schema: schemaFor(p.type, scope),
  });
  const parameters = inPath.map(p => parameter(p, 'path'));
  if (rest.length) {
    const bodyParam = rest.length === 1 ? rest[0] : undefined;
    if (bodyVerbs.has(httpVerb) && bodyParam && scope.isObject(bodyParam.type)) {
      // One object-typed param IS the body, as a client sends it — never
      // wrapped under its name, an optional one or a `T?` included (the body
      // may then be left out, or sent as null); the name rides along for a reader.
      op.requestBody = {
        required: !bodyParam.optional,
        ...(bodyParam.description ? { description: bodyParam.description } : {}),
        content: { 'application/json': { schema: schemaFor(bodyParam.type, scope) } },
      };
      op['x-wairon-body-param'] = bodyParam.name;
    } else if (bodyVerbs.has(httpVerb)) {
      op.requestBody = {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: Object.fromEntries(rest.map(p => [p.name, described(schemaFor(p.type, scope), p.description)])),
              required: rest.filter(p => !p.optional && !admitsNoValue(p.type)).map(p => p.name),
            },
          },
        },
      };
    } else {
      parameters.push(...rest.map(p => parameter(p, 'query')));
    }
  }
  if (parameters.length) op.parameters = parameters;
  return op;
}

/** One closure type as a component: an enum's values, a named scalar's primitive, a signature, or an object of its fields. */
function typeComponent(t: SurfaceTypeDef, scope: SchemaScope, key: string): Record<string, unknown> {
  if (t.kind === 'enum') return enumComponent(t);
  // A named scalar is its primitive's schema under the type's name, in its wire form (step 7, wireForm).
  if (t.holds !== undefined) return scalarComponent(t, scope);
  if (t.kind === 'signature') return signatureComponent(t, scope);
  const kinds = kindsOf(t, scope, key);
  if (kinds.length) {
    // The discriminator's enum is a component of its own (reached here), named by an extension so a wairon reader types the field by it again.
    const discField = t.fields.find(f => f.name === t.discriminator);
    const enumKey = discField ? scope.componentOf(discField.type.replace(/\?$/, '')) : undefined;
    return {
      title: t.name,
      ...(enumKey !== undefined ? { [DISCRIMINATOR_ENUM_EXTENSION]: enumKey } : {}),
      oneOf: kinds.map(k => ({ $ref: `#/components/schemas/${k.key}` })),
      discriminator: {
        propertyName: t.discriminator,
        // Each kind under the one spelling it travels as: its wire, else its name.
        mapping: Object.fromEntries(kinds.map(k => [k.spelling, `#/components/schemas/${k.key}`])),
      },
    };
  }
  return {
    type: 'object',
    title: t.name,
    // A field's description travels on its property; a `T?` field may be left out, like an optional one.
    properties: Object.fromEntries(t.fields.map(f => [f.name, described(schemaFor(f.type, scope), f.description)])),
    required: t.fields.filter(f => !f.optional && !admitsNoValue(f.type)).map(f => f.name),
  };
}

/** The kinds of a kinded value-object (one naming a discriminator whose field is an enum), each with the component key its schema takes: `<type key>.<kind>`. Empty for any other type. */
function kindsOf(t: SurfaceTypeDef, scope: SchemaScope, key: string): { kind: string; key: string; spelling: string }[] {
  if (t.kind !== 'value-object' || t.discriminator === undefined) return [];
  const field = t.fields.find(f => f.name === t.discriminator);
  const values = field ? scope.enumOf(field.type) : undefined;
  return (values ?? []).map(v => ({ kind: v.name, key: componentKey(`${key}.${v.name}`), spelling: v.wire ?? v.name }));
}

/** One kind of a kinded value-object: the fields every kind carries plus those whose when names it, the discriminator property fixed to the kind's spelling. */
function kindComponent(t: SurfaceTypeDef, kind: { kind: string; spelling: string }, scope: SchemaScope): Record<string, unknown> {
  const carried = t.fields.filter(f => f.name === t.discriminator || f.when === undefined || f.when.includes(kind.kind));
  return {
    type: 'object',
    title: `${t.name}.${kind.kind}`,
    properties: Object.fromEntries(carried.map(f => [
      f.name,
      f.name === t.discriminator ? { type: 'string', const: kind.spelling } : described(schemaFor(f.type, scope), f.description),
    ])),
    required: carried.filter(f => f.name === t.discriminator || (!f.optional && !admitsNoValue(f.type))).map(f => f.name),
  };
}

/** The extension a kinded value-object's oneOf carries: the component key of the enum its discriminator is typed by. */
const DISCRIMINATOR_ENUM_EXTENSION = 'x-wairon-discriminator-enum';

/** The extension a signature type's component carries: its params and returns, for a wairon reader. */
const SIGNATURE_EXTENSION = 'x-wairon-signature';

/**
 * A signature type as a component. A function type has no JSON-Schema form
 * and no JSON value can carry a function, so the component invents no shape:
 * no `type` constraint, a description saying what it is, and its params and
 * returns under `x-wairon-signature`, which generic OpenAPI tools ignore.
 */
function signatureComponent(t: SurfaceTypeDef, scope: SchemaScope): Record<string, unknown> {
  const params = t.params ?? [];
  const returns = t.returns ?? 'any';
  const text = `(${params.map(p => `${p.name}${p.optional ? '?' : ''}: ${p.type}`).join(', ')}): ${returns}`;
  return {
    title: t.name,
    description: `A function type ${text}. A function has no JSON form, so no JSON value of this type can be sent; its params and returns are under ${SIGNATURE_EXTENSION}.`,
    [SIGNATURE_EXTENSION]: {
      // Each type twice: as wairon wrote it (what a wairon reader decodes, exactly),
      // and as a $ref or schema (what an OpenAPI reader can follow).
      params: params.map(p => ({
        name: p.name,
        type: p.type,
        schema: schemaFor(p.type, scope),
        ...(p.optional ? { optional: true } : {}),
        ...(p.description ? { description: p.description } : {}),
      })),
      returns: { type: returns, schema: schemaFor(returns, scope) },
    },
  };
}

/** A component carrying `x-wairon-signature` decoded back into a signature type; undefined for any other component. */
function signatureFromComponent(id: string, schema: Record<string, unknown>): SurfaceTypeDef | undefined {
  const raw = schema[SIGNATURE_EXTENSION];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const ext = raw as Record<string, unknown>;
  // The wairon type text when the entry carries one; else read back from its schema
  // (an empty schema is what any and void render as, so it decodes to any).
  const typeOf = (entry: Record<string, unknown>): string => {
    if (typeof entry.type === 'string' && entry.type.trim()) return entry.type;
    return typeRefFromSchema(entry.schema as Record<string, unknown> | undefined);
  };
  const params = (Array.isArray(ext.params) ? ext.params : [])
    .filter((p): p is Record<string, unknown> => !!p && typeof p === 'object' && typeof (p as { name?: unknown }).name === 'string')
    .map(p => ({
      name: p.name as string,
      type: typeOf(p),
      ...(p.optional === true ? { optional: true } : {}),
      ...(typeof p.description === 'string' ? { description: p.description } : {}),
    }));
  const returns = ext.returns && typeof ext.returns === 'object' && !Array.isArray(ext.returns)
    ? typeOf(ext.returns as Record<string, unknown>)
    : 'any';
  return { id, name: typeof schema.title === 'string' ? schema.title : id, kind: 'signature', fields: [], params, returns };
}

// ── Security: a Portal's auth → OpenAPI securitySchemes/security ─────────────

/** Map a Portal's auth to an OpenAPI securityScheme object (null for 'none'). */
function securitySchemeObject(auth: PortalAuth): Record<string, unknown> | null {
  if (auth.scheme === 'none') return null;
  const desc = auth.description ? { description: auth.description } : {};
  switch (auth.scheme) {
    case 'apiKey':
      return { type: 'apiKey', in: auth.in ?? 'header', name: auth.name ?? 'X-API-Key', ...desc };
    case 'bearer':
      return { type: 'http', scheme: 'bearer', ...(auth.bearerFormat ? { bearerFormat: auth.bearerFormat } : {}), ...desc };
    case 'basic':
      return { type: 'http', scheme: 'basic', ...desc };
    case 'oauth2': {
      const flow: Record<string, unknown> = { scopes: Object.fromEntries((auth.scopes ?? []).map(s => [s.name, s.description])) };
      if (auth.authorizationUrl) flow.authorizationUrl = auth.authorizationUrl;
      if (auth.tokenUrl) flow.tokenUrl = auth.tokenUrl;
      if (auth.refreshUrl) flow.refreshUrl = auth.refreshUrl;
      return { type: 'oauth2', flows: { [auth.flow ?? 'authorizationCode']: flow }, ...desc };
    }
    case 'openIdConnect':
      return { type: 'openIdConnect', openIdConnectUrl: auth.openIdConnectUrl ?? '', ...desc };
    case 'custom': {
      const description = auth.description ?? auth.example ?? 'Custom authentication scheme.';
      // Only where the design names the header (or query/cookie parameter)
      // the credential travels in is it an apiKey scheme: a guessed
      // `Authorization` would describe a header nobody sends.
      if (auth.name) return { type: 'apiKey', in: auth.in ?? 'header', name: auth.name, description };
      return { type: 'http', scheme: 'custom', description };
    }
    default:
      return null;
  }
}

function schemeBaseName(scheme: string): string {
  return ({ apiKey: 'ApiKeyAuth', bearer: 'BearerAuth', basic: 'BasicAuth', oauth2: 'OAuth2', openIdConnect: 'OpenIdConnect', custom: 'CustomAuth' } as Record<string, string>)[scheme] ?? 'Auth';
}

/** The marks a security scheme carries beside its OpenAPI fields. */
const SCHEME_MARKS = { tokenAudience: 'x-wairon-token-audience', scopes: 'x-wairon-scopes' } as const;

/**
 * A scheme object with its identity marks: its tokenAudience, and the scopes a
 * scheme of any kind but oauth2 offers (oauth2 writes them in its flow). Both
 * are part of what makes two schemes identical.
 */
function schemeObject(auth: PortalAuth): Record<string, unknown> | null {
  const obj = securitySchemeObject(auth);
  if (!obj) return null;
  if (auth.tokenAudience !== undefined) obj[SCHEME_MARKS.tokenAudience] = auth.tokenAudience;
  if (auth.scheme !== 'oauth2' && auth.scopes?.length) {
    obj[SCHEME_MARKS.scopes] = auth.scopes.map(s => ({ name: s.name, description: s.description }));
  }
  return obj;
}

/** The document's securitySchemes, and the key a scheme sits under (adding it the first time; none for no auth). */
interface SchemeTable {
  schemes: Record<string, unknown>;
  keyOf(auth: PortalAuth | undefined): string | undefined;
}

/** Every scheme of the pipeline once: each entry's own auth first, then every guard's and every verbSecurity scheme. */
function schemeTable(entries: readonly SurfaceContractEntry[]): SchemeTable {
  const schemes: Record<string, unknown> = {};
  const byContent = new Map<string, string>();
  const keyOf = (auth: PortalAuth | undefined): string | undefined => {
    const obj = auth ? schemeObject(auth) : null;
    if (!auth || !obj) return undefined;
    const content = JSON.stringify(obj);
    const held = byContent.get(content);
    if (held !== undefined) return held;
    let key = schemeBaseName(auth.scheme);
    for (let n = 2; schemes[key] || key === 'none'; n++) key = schemeBaseName(auth.scheme) + n;
    schemes[key] = obj;
    byContent.set(content, key);
    return key;
  };
  for (const entry of entries) keyOf(entry.auth);
  for (const entry of entries) {
    for (const guard of entry.guards ?? []) keyOf(guard.auth);
    for (const auths of Object.values(entry.verbSecurity ?? {})) for (const auth of auths) keyOf(auth);
  }
  return { schemes, keyOf };
}

/** Whether a guard runs for a verb or capability: its verbs name it, or it lists none. */
function runsFor(guard: SurfaceGuard, name: string): boolean {
  return guard.verbs === undefined || guard.verbs.includes(name);
}

/** The capability names of an entry: its dispatch table's, then any its capability facts add. */
function capabilityNames(entry: SurfaceContractEntry): string[] {
  const names = (entry.dispatch ?? []).map(b => b.capability);
  for (const c of entry.capabilities ?? []) if (!names.includes(c.capability)) names.push(c.capability);
  return names;
}

/**
 * Per verb and capability, the schemes of the authenticating guards that run
 * for it, in pipeline order — what the projector carries as verbSecurity, and
 * what an import derives from x-wairon-guards. A name no such guard covers is absent.
 */
function verbSecurityFrom(guards: readonly SurfaceGuard[], names: readonly string[]): Record<string, PortalAuth[]> {
  const out: Record<string, PortalAuth[]> = {};
  for (const name of names) {
    // As the projector derives it: a guard whose auth is `none` is listed too, so the verb reads as unsecured, not as the entry's.
    const auths = guards.filter(g => g.auth && runsFor(g, name)).map(g => g.auth!);
    if (auths.length) out[name] = auths;
  }
  return out;
}

/** The schemes that secure one verb: the entry's verbSecurity for it, else the entry's auth. */
function verbSchemes(entry: SurfaceContractEntry, verb: string): PortalAuth[] {
  const security = entry.verbSecurity ?? verbSecurityFrom(entry.guards ?? [], entry.methods.map(m => m.name));
  const listed = Object.prototype.hasOwnProperty.call(security, verb) ? security[verb] : undefined;
  if (listed) return listed.filter(a => a.scheme !== 'none');
  return entry.auth && entry.auth.scheme !== 'none' ? [entry.auth] : [];
}

/**
 * An operation's security (step 8, verbSecurity): ONE requirement object
 * holding every scheme of the verb (an AND), each listing the verb's scopes
 * its own `scopes` declares; an empty list when no scheme secures the verb.
 */
function requirementFor(method: MethodSignature, auths: readonly PortalAuth[], table: SchemeTable): Record<string, string[]>[] {
  const requirement: Record<string, string[]> = {};
  for (const auth of auths) {
    const key = table.keyOf(auth);
    if (key === undefined) continue;
    const offered = new Set((auth.scopes ?? []).map(s => s.name));
    const listed = (method.scopes ?? []).filter(s => offered.has(s));
    requirement[key] = [...new Set([...(requirement[key] ?? []), ...listed])];
  }
  return Object.keys(requirement).length ? [requirement] : [];
}

// ── The request pipeline: failure types, attribution and the document marks ──

/** The document-level pipeline marks, in the order they are written. */
const PIPELINE_MARKS = {
  portalAuth: 'x-wairon-portal-auth',
  guards: 'x-wairon-guards',
  capabilities: 'x-wairon-capabilities',
  errors: 'x-wairon-errors',
  unresolved: 'x-wairon-unresolved-failures',
} as const;

/** One failure type an operation may answer with: the values it holds and the body its responses carry. */
interface FailureSource {
  values: readonly string[];
  body: Record<string, unknown>;
}

/** A guard's or capability's failure type as the document holds it: its component key, its foreign reference, its values. */
interface ResolvedFailure {
  key?: string;
  ref?: string;
  values?: string[];
}

/** One failure type the export could not resolve, as x-wairon-unresolved-failures lists it. */
interface UnresolvedFailure {
  ref: string;
  of: 'verb' | 'guard' | 'capability';
  name: string;
}

/** One entry's pipeline as the export renders it: resolved failure types, and what it could not answer. */
interface EntryPipeline {
  entry: SurfaceContractEntry;
  guards: { guard: SurfaceGuard; failure: ResolvedFailure }[];
  capabilities: { capability: SurfaceCapability; failure: ResolvedFailure }[];
  unresolved: UnresolvedFailure[];
  answered: Set<string>;
}

/**
 * A guard's or capability's failure type resolved (step 8): an own type by
 * its values; another project's (`alias::name`, carried with no values) from
 * the render context by its alias, its values read from the resolved
 * definition; a bare foreign name, or a reference the context cannot resolve,
 * keeps its reference alone. Every resolved one is recorded as a component.
 */
function resolveFailure(failureType: string | undefined, failures: string[] | undefined, scope: SchemaScope): ResolvedFailure {
  if (failureType === undefined) return {};
  const named = expressionOf(failureType);
  const name = named?.form === 'named' ? named.name ?? failureType : failureType;
  if (failures !== undefined) return { key: scope.componentOf(name), values: failures };
  if (scope.isForeign(name)) {
    const values = scope.failureValuesOf(name);
    return values !== undefined ? { key: scope.componentOf(name), ref: failureType, values } : { ref: failureType };
  }
  if (scope.isOwnId(name)) return { key: scope.componentOf(name), values: scope.failureValuesOf(name) ?? [] };
  return { ref: failureType };
}

/** The entry's pipeline with every guard's and capability's failure type resolved (and so recorded as a component). */
function entryPipeline(entry: SurfaceContractEntry, scope: SchemaScope): EntryPipeline {
  const unresolved: UnresolvedFailure[] = [];
  const note = (failure: ResolvedFailure, of: UnresolvedFailure['of'], name: string): ResolvedFailure => {
    if (failure.ref !== undefined && failure.key === undefined) unresolved.push({ ref: failure.ref, of, name });
    return failure;
  };
  const guards = (entry.guards ?? []).map(guard => ({
    guard,
    failure: note(resolveFailure(guard.failureType, guard.failures, scope), 'guard', `${guard.component}.${guard.method}`),
  }));
  const capabilities = (entry.capabilities ?? []).map(capability => ({
    capability,
    failure: note(resolveFailure(capability.failureType, capability.failures, scope), 'capability', capability.capability),
  }));
  return { entry, guards, capabilities, unresolved, answered: new Set() };
}

/** A resolved failure type as a source of responses; none without values or a component. */
function sourceOf(failure: ResolvedFailure): FailureSource | undefined {
  return failure.key !== undefined && failure.values !== undefined
    ? { values: failure.values, body: { $ref: `#/components/schemas/${failure.key}` } }
    : undefined;
}

/** The verb's own failure type E as a source, noting it unresolved when its named type does not resolve. */
function verbFailureSource(method: MethodSignature, scope: SchemaScope, pipeline: EntryPipeline): FailureSource | undefined {
  const failure = failureOf(method.returns ?? '');
  if (!failure) return undefined;
  const body = schemaOfExpression(failure, scope);
  if (failure.form !== 'named') return { values: [], body };
  const values = scope.failureValuesOf(failure.name ?? '');
  if (body.$ref === undefined || values === undefined) {
    const ref = failure.name ?? canonicalTypeText(failure);
    if (!pipeline.unresolved.some(u => u.of === 'verb' && u.name === method.name)) pipeline.unresolved.push({ ref, of: 'verb', name: method.name });
    return undefined;
  }
  return { values, body };
}

/**
 * The failure types one operation answers by (step 8, attribution per
 * operation): its verb's own E, the guards that run for it and, on a dispatch
 * operation, the capabilities it dispatches and the guards that run only for
 * capabilities it dispatches.
 */
function operationSources(method: MethodSignature, scope: SchemaScope, pipeline: EntryPipeline): FailureSource[] {
  const verbs = new Set(pipeline.entry.methods.map(m => m.name));
  const dispatched = pipeline.capabilities
    .filter(c => c.capability.dispatchedBy === undefined || c.capability.dispatchedBy.includes(method.name));
  const dispatchedNames = new Set(dispatched.map(c => c.capability.capability));
  const capabilityOnly = (g: SurfaceGuard): boolean =>
    g.verbs !== undefined && !g.verbs.some(v => verbs.has(v)) && g.verbs.some(v => dispatchedNames.has(v));
  const guards = pipeline.guards.filter(g => runsFor(g.guard, method.name) || capabilityOnly(g.guard));
  return [
    verbFailureSource(method, scope, pipeline),
    ...guards.map(g => sourceOf(g.failure)),
    ...dispatched.map(c => sourceOf(c.failure)),
  ].filter((s): s is FailureSource => s !== undefined);
}

/**
 * Each mapped failure value this operation's sources hold, as a response
 * under its status (HTTP only) whose body is the type that holds it: one $ref,
 * or a oneOf of the distinct types several hold. Records each answered code.
 */
function failureResponses(sources: readonly FailureSource[], pipeline: EntryPipeline): Record<string, unknown> {
  const byStatus = new Map<string, { descriptions: string[]; bodies: Map<string, Record<string, unknown>> }>();
  for (const mapping of pipeline.entry.errors ?? []) {
    if (!/^[45]\d\d$/.test(mapping.status)) continue;
    const holders = sources.filter(s => s.values.includes(mapping.code));
    if (!holders.length) continue;
    pipeline.answered.add(mapping.code);
    const at = byStatus.get(mapping.status) ?? { descriptions: [] as string[], bodies: new Map<string, Record<string, unknown>>() };
    at.descriptions.push(mapping.description ?? `Fails with ${mapping.code}`);
    for (const h of holders) at.bodies.set(JSON.stringify(h.body), h.body);
    byStatus.set(mapping.status, at);
  }
  return Object.fromEntries([...byStatus].map(([status, at]) => {
    const bodies = [...at.bodies.values()];
    const schema = bodies.length === 1 ? bodies[0] : { oneOf: bodies };
    return [status, { description: at.descriptions.join(' '), content: { 'application/json': { schema } } }];
  }));
}

/** One guard as x-wairon-guards writes it. */
function guardMark(g: EntryPipeline['guards'][number], table: SchemeTable): Record<string, unknown> {
  // A guard whose auth is `none` names `none`, as x-wairon-portal-auth does (no scheme is ever keyed `none`).
  const scheme = g.guard.auth?.scheme === 'none' ? 'none' : table.keyOf(g.guard.auth);
  return {
    component: g.guard.component,
    method: g.guard.method,
    ...(scheme !== undefined ? { scheme } : {}),
    ...(g.guard.verbs !== undefined ? { verbs: g.guard.verbs } : {}),
    ...failureMark(g.failure, g.guard.failureProducer, g.guard.failures),
  };
}

/** A failure type's facts on a guard or capability mark: its component key, its foreign reference and producer, its values. */
function failureMark(failure: ResolvedFailure, producer: string | undefined, failures: string[] | undefined): Record<string, unknown> {
  return {
    ...(failure.key !== undefined ? { failureType: failure.key } : {}),
    ...(failure.ref !== undefined ? { failureRef: failure.ref } : {}),
    ...(producer !== undefined ? { failureProducer: producer } : {}),
    ...(failures !== undefined && failure.ref === undefined ? { failures } : {}),
  };
}

/** The dispatch table as x-wairon-capabilities writes it: each binding joined with its capability's facts, in table order. */
function capabilitiesMark(pipeline: EntryPipeline): Record<string, unknown>[] {
  return capabilityNames(pipeline.entry).map(name => {
    const binding = (pipeline.entry.dispatch ?? []).find(b => b.capability === name);
    const fact = pipeline.capabilities.find(c => c.capability.capability === name);
    return {
      capability: name,
      ...(binding ? { component: binding.component, method: binding.method } : {}),
      ...(binding?.description !== undefined ? { description: binding.description } : {}),
      ...(binding?.scopes !== undefined ? { scopes: binding.scopes } : {}),
      ...(fact ? failureMark(fact.failure, fact.capability.failureProducer, fact.capability.failures) : {}),
      ...(fact?.capability.dispatchedBy !== undefined ? { dispatchedBy: fact.capability.dispatchedBy } : {}),
    };
  });
}

/** One entry's pipeline marks as a lone entry writes them (step 8, and step 9 unresolvedCodes); a mark the entry has nothing for is left out. */
function pipelineMarks(pipeline: EntryPipeline, table: SchemeTable): Record<string, unknown> {
  const { entry } = pipeline;
  const marks: Record<string, unknown> = { [PIPELINE_MARKS.portalAuth]: table.keyOf(entry.auth) ?? 'none' };
  if (pipeline.guards.length) marks[PIPELINE_MARKS.guards] = pipeline.guards.map(g => guardMark(g, table));
  if (entry.dispatch?.length || entry.capabilities?.length) marks[PIPELINE_MARKS.capabilities] = capabilitiesMark(pipeline);
  if (entry.errors) {
    marks[PIPELINE_MARKS.errors] = entry.errors.map(e => ({
      ...e,
      ...(pipeline.answered.has(e.code) ? {} : { answered: false }),
    }));
  }
  if (pipeline.unresolved.length) marks[PIPELINE_MARKS.unresolved] = pipeline.unresolved;
  return marks;
}

/** The pipeline marks of a document: each in its single form for one entry, else an object keyed by entry id. */
function documentMarks(pipelines: readonly EntryPipeline[], table: SchemeTable): Record<string, unknown> {
  const perEntry = pipelines.map(p => [p.entry.id, pipelineMarks(p, table)] as const);
  if (perEntry.length === 1) return perEntry[0][1];
  const out: Record<string, unknown> = {};
  for (const mark of Object.values(PIPELINE_MARKS)) {
    const keyed = perEntry.filter(([, marks]) => marks[mark] !== undefined).map(([id, marks]) => [id, marks[mark]]);
    if (keyed.length) out[mark] = Object.fromEntries(keyed);
  }
  return out;
}

function httpEntriesOf(snapshot: SurfaceSnapshot): SurfaceContractEntry[] {
  return snapshot.interfaces.filter(e =>
    e.type === 'REST' || e.methods.some(m => m.endpoint?.transport === 'HTTP'));
}

/** What a rendering knows beyond the snapshot: the pinned externals its types name, and the project's declared version. */
export interface OpenApiRenderContext {
  /** Each declared external's pinned snapshot, by alias: where `alias::name` in a schema resolves. */
  externals?: ReadonlyMap<string, SurfaceSnapshot>;
  /** The project's declared version (its package manifest), for `info.version`. */
  version?: string;
  /**
   * Every alias the project declares — its externals and its members — whether
   * or not a pin or surface is held for it. An `x::name` whose prefix is one of
   * them is foreign and resolves only through that alias; any other `x::name`
   * keeps the own-type resolution. Absent: only the keys of externals count.
   */
  declaredAliases?: readonly string[];
}

/**
 * Two operations of one document on the same verb and path: an OpenAPI
 * document holds one operation per path and verb, so rendering would drop one
 * of them from what reads as the whole surface. Refused, naming both.
 */
class OpenApiRouteCollisionError extends Error {
  constructor(portal: string, first: string, second: string, route: string) {
    super(`Cannot render the OpenAPI document of "${portal}": "${first}" and "${second}" both bind ${route} (placeholders compared by position) — `
      + 'an OpenAPI document holds one operation per path and verb, so one of them would be dropped from the document. '
      + 'Bind each to its own route (sdd_set_endpoints; `wairon validate` reports it as ENDPOINT_ROUTE_DUPLICATE). Nothing was written.');
    this.name = 'OpenApiRouteCollisionError';
  }
}

/** Render ONE OpenAPI document from a chosen subset of entries: one portal's, for toOpenApiSet. */
function renderDoc(
  snapshot: SurfaceSnapshot,
  entries: SurfaceContractEntry[],
  context: OpenApiRenderContext,
  opts: { title?: string } = {},
): Record<string, unknown> {
  const table = schemeTable(entries);
  const registry: SchemaRegistry = { reached: new Map(), keyOf: new Map() };
  const externals = context.externals ?? new Map<string, SurfaceSnapshot>();
  const declared = new Set([...(context.declaredAliases ?? []), ...externals.keys()]);
  const scope = schemaScope(snapshot.types, externals, registry, undefined, declared);
  // Every guard's and capability's failure type is resolved, and so rendered, whatever operations exist.
  const pipelines = entries.map(entry => entryPipeline(entry, scope));

  const paths: Record<string, Record<string, unknown>> = {};
  // Every operation by verb and path, placeholders compared by position: OpenAPI
  // reads `/a/{id}` and `/a/{code}` as one templated path.
  const taken = new Map<string, string>();
  for (const pipeline of pipelines) {
    const entry = pipeline.entry;
    for (const method of entry.methods) {
      const endpoint = method.endpoint;
      if (!endpoint || endpoint.transport !== 'HTTP') continue;
      // The Portal's basePath is part of every path, and `:name` reads as `{name}`.
      const p = openApiPath(entry.basePath, endpoint.path);
      const route = `${endpoint.method.toUpperCase()} ${p.replace(/\{[^}]*\}/g, '{}').replace(/(.)\/$/, '$1')}`;
      const holder = taken.get(route);
      if (holder !== undefined) throw new OpenApiRouteCollisionError(opts.title ?? snapshot.projectName, holder, method.name, `${endpoint.method.toUpperCase()} ${p}`);
      taken.set(route, method.name);
      paths[p] = paths[p] ?? {};
      paths[p][endpoint.method.toLowerCase()] = {
        tags: [entry.id],
        ...operationFor(method, scope, pipeline, table),
      };
    }
  }

  // Exactly the types the operations reach, and the ones those name in turn —
  // an external's resolved inside its own producer's closure — each once: a
  // type the document never references is no component of it.
  const schemas: Record<string, unknown> = {};
  for (let more = true; more;) {
    more = false;
    for (const [key, { alias, def }] of [...registry.reached]) {
      if (Object.prototype.hasOwnProperty.call(schemas, key)) continue;
      more = true;
      const inScope = alias !== undefined ? scope.within(alias) : scope;
      schemas[key] = typeComponent(def, inScope, key);
      // A kinded value-object's kinds are components of their own, which its oneOf and discriminator mapping name.
      for (const kind of kindsOf(def, inScope, key)) schemas[kind.key] = kindComponent(def, kind, inScope);
    }
  }

  const components: Record<string, unknown> = {};
  if (Object.keys(schemas).length) components.schemas = schemas;
  if (Object.keys(table.schemes).length) components.securitySchemes = table.schemes;

  // The basePath is in every path; the document names it once more so a
  // wairon reader can take it back off. `servers` is deployment, which the
  // design does not model, so the document declares none.
  const basePaths = [...new Set(entries.map(e => e.basePath).filter((b): b is string => !!b && b.trim() !== '/'))];

  return {
    openapi: '3.1.0',
    info: {
      title: opts.title ?? snapshot.projectName,
      version: context.version ?? snapshot.version ?? '0.0.0',
      ...(snapshot.stateId ? { 'x-wairon-state-id': snapshot.stateId } : {}),
      'x-wairon-origin': snapshot.origin,
      'x-wairon-generated-at': snapshot.generatedAt,
    },
    ...(basePaths.length === 1 ? { 'x-wairon-base-path': basePaths[0] } : {}),
    // Steps 8-9: the whole request pipeline, once, on the document.
    ...documentMarks(pipelines, table),
    paths,
    ...(Object.keys(components).length ? { components } : {}),
  };
}

/**
 * One named OpenAPI document PER PUBLIC PORTAL, partitioned by the backing portal
 * component. A project that models a single gateway portal yields one spec; three
 * separate portals yield three — never merged. Each carries its own paths (the
 * portal's basePath joined in) and its own securitySchemes/security; a type of
 * a pinned external resolves from its pinned snapshot, and `info.version` is the
 * project's declared version when the context gives one.
 */
export function toOpenApiSet(snapshot: SurfaceSnapshot, context: OpenApiRenderContext = {}): NamedOpenApiSpec[] {
  const byPortal = new Map<string, SurfaceContractEntry[]>();
  const order: string[] = [];
  for (const entry of httpEntriesOf(snapshot)) {
    if (!byPortal.has(entry.component)) { byPortal.set(entry.component, []); order.push(entry.component); }
    byPortal.get(entry.component)!.push(entry);
  }
  return order.map(portalId => {
    const entries = byPortal.get(portalId)!;
    const name = entries[0]?.name ?? portalId;
    return { portalId, name, document: JSON.stringify(renderDoc(snapshot, entries, context, { title: name }), null, 2) };
  });
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export function isOpenApiDocument(body: string): boolean {
  try {
    const parsed = yaml.load(body) as Record<string, unknown> | null;
    return !!parsed && typeof parsed === 'object' && typeof (parsed as { openapi?: unknown }).openapi === 'string';
  } catch {
    return false;
  }
}

/** Whether a schema is the `{type: "null"}` member of a null-admitting anyOf / oneOf. */
function isNullSchema(schema: unknown): boolean {
  return !!schema && typeof schema === 'object' && (schema as Record<string, unknown>).type === 'null';
}

/** Whether a canonical text is a union at its top level (a `|` outside every `<...>` and `(...)`). */
function isTopLevelUnion(text: string): boolean {
  let depth = 0;
  for (const ch of text) {
    if (ch === '<' || ch === '(') depth++;
    else if (ch === '>' || ch === ')') depth--;
    else if (ch === '|' && depth === 0) return true;
  }
  return false;
}

/**
 * A JSON-Schema fragment read back into its canonical type expression's text:
 * integer int, number float, boolean bool; a string of format date, date-time
 * or duration its primitive, a base64 string bytes; an array list, or with
 * uniqueItems set; additionalProperties map; a null-admitting schema `T?`; a
 * oneOf of $refs a union; a $ref its component; anything else any.
 */
function typeRefFromSchema(schema: Record<string, unknown> | undefined): string {
  if (!schema || typeof schema !== 'object') return 'any';
  const ref = schema.$ref;
  if (typeof ref === 'string') return ref.split('/').pop() ?? 'any';
  for (const key of ['anyOf', 'oneOf'] as const) {
    const members = schema[key];
    if (!Array.isArray(members) || members.length === 0) continue;
    const nullable = members.some(isNullSchema);
    const texts = members.filter(m => !isNullSchema(m)).map(m => typeRefFromSchema(m as Record<string, unknown>));
    if (texts.length === 0 || texts.includes('any')) return 'any';
    const text = texts.join(' | ');
    if (!nullable) return text;
    // A union (several members here, or one member that is itself a oneOf) wears its parentheses under `?`.
    return isTopLevelUnion(text) ? `(${text})?` : `${text}?`;
  }
  const t = schema.type;
  if (Array.isArray(t)) {
    const types = t.filter((x): x is string => typeof x === 'string');
    const nonNull = types.filter(x => x !== 'null');
    if (nonNull.length !== 1) return 'any';
    const inner = typeRefFromSchema({ ...schema, type: nonNull[0] });
    return types.includes('null') && inner !== 'any' ? `${inner}?` : inner;
  }
  if (t === 'array') {
    const elem = typeRefFromSchema(schema.items as Record<string, unknown> | undefined);
    return schema.uniqueItems === true ? `set<${elem}>` : `list<${elem}>`;
  }
  if (t === 'integer') return 'int';
  if (t === 'number') return 'float';
  if (t === 'boolean') return 'bool';
  if (t === 'string') {
    if (schema.format === 'date') return 'date';
    if (schema.format === 'date-time') return 'datetime';
    if (schema.format === 'duration') return 'duration';
    if (schema.contentEncoding === 'base64' || schema.format === 'byte' || schema.format === 'binary') return 'bytes';
    return 'string';
  }
  if (t === 'object' || t === undefined) {
    const additional = schema.additionalProperties;
    if (additional && typeof additional === 'object') {
      const names = schema.propertyNames as Record<string, unknown> | undefined;
      const key = names && typeof names.$ref === 'string' ? typeRefFromSchema(names)
        : names && typeof names.pattern === 'string' && names.pattern.includes('[0-9]') ? 'int' : 'string';
      return `map<${key}, ${typeRefFromSchema(additional as Record<string, unknown>)}>`;
    }
    if (additional === true) return 'map<string, any>';
  }
  return 'any';
}

/** The JSON-Schema types a primitive renders as: a component of one of them, without properties, is a named scalar. */
const SCALAR_SCHEMA_TYPES = new Set(['string', 'integer', 'number', 'boolean']);

/** An inline anonymous enum has no name to become a type: it reads as string, its values named in the description. */
function inlineEnumNote(schema: Record<string, unknown> | undefined): string | undefined {
  if (!schema || schema.$ref !== undefined || !Array.isArray(schema.enum)) return undefined;
  const values = schema.enum.filter((v): v is string | number => typeof v === 'string' || typeof v === 'number');
  return values.length ? `One of: ${values.join(', ')}.` : undefined;
}

/** A description and an inline-enum note, joined. */
function describedWith(description: string | undefined, note: string | undefined): { description?: string } {
  const text = [description, note].filter((x): x is string => !!x).join(' ');
  return text ? { description: text } : {};
}

/**
 * A property or parameter read back: optional when the document does not
 * require it — unless its type is `T?`, whose `?` already says it may be left
 * out (what the export writes a `T?` as).
 */
function leftOut(required: boolean, type: string): { optional?: true } {
  return required || type.endsWith('?') ? {} : { optional: true };
}

/** The success code a document answers with, kept as the endpoint's `status` when it is not the one the export's convention would pick. */
function statedStatus(code: string | undefined, method: MethodSignature, verb: string): { status?: number } {
  if (code === undefined || !/^[23]\d\d$/.test(code)) return {};
  return Number(code) === conventionalStatus(method, verb) ? {} : { status: Number(code) };
}

/**
 * Reconstruct a PortalAuth from an OpenAPI securityScheme (round-trips
 * toOpenApiSet): its x-wairon-token-audience its tokenAudience and, for any
 * kind but oauth2 (whose flow carries them), its x-wairon-scopes its offered scopes.
 */
function authFromSecurityScheme(scheme: Record<string, unknown>): PortalAuth | undefined {
  const auth = schemeAuth(scheme);
  if (!auth) return undefined;
  const audience = textOf(scheme, SCHEME_MARKS.tokenAudience);
  const scopes = Array.isArray(scheme[SCHEME_MARKS.scopes]) ? scheme[SCHEME_MARKS.scopes] as unknown[] : undefined;
  return {
    ...auth,
    ...(audience !== undefined ? { tokenAudience: audience } : {}),
    ...(auth.scheme !== 'oauth2' && scopes ? { scopes: scopesFrom(scopes) } : {}),
  };
}

/** An x-wairon-scopes payload read back: each {name, description} with a string name. */
function scopesFrom(raw: unknown[]): { name: string; description: string }[] {
  return raw
    .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object' && typeof (s as { name?: unknown }).name === 'string')
    .map(s => ({ name: s.name as string, description: typeof s.description === 'string' ? s.description : '' }));
}

/** A securityScheme's OpenAPI fields read back into a PortalAuth. */
function schemeAuth(scheme: Record<string, unknown>): PortalAuth | undefined {
  const desc = typeof scheme.description === 'string' ? { description: scheme.description } : {};
  if (scheme.type === 'apiKey') {
    return {
      scheme: 'apiKey',
      ...(scheme.in === 'header' || scheme.in === 'query' || scheme.in === 'cookie' ? { in: scheme.in } : {}),
      ...(typeof scheme.name === 'string' ? { name: scheme.name } : {}),
      ...desc,
    };
  }
  if (scheme.type === 'http') {
    if (scheme.scheme === 'bearer') return { scheme: 'bearer', ...(typeof scheme.bearerFormat === 'string' ? { bearerFormat: scheme.bearerFormat } : {}), ...desc };
    if (scheme.scheme === 'basic') return { scheme: 'basic', ...desc };
    if (scheme.scheme === 'custom') return { scheme: 'custom', ...desc };
  }
  if (scheme.type === 'oauth2') {
    const flows = (scheme.flows ?? {}) as Record<string, Record<string, unknown>>;
    const flowKey = Object.keys(flows)[0];
    const f = flows[flowKey] ?? {};
    return {
      scheme: 'oauth2',
      ...(flowKey === 'authorizationCode' || flowKey === 'clientCredentials' || flowKey === 'implicit' || flowKey === 'password' ? { flow: flowKey } : {}),
      ...(typeof f.authorizationUrl === 'string' ? { authorizationUrl: f.authorizationUrl } : {}),
      ...(typeof f.tokenUrl === 'string' ? { tokenUrl: f.tokenUrl } : {}),
      ...(typeof f.refreshUrl === 'string' ? { refreshUrl: f.refreshUrl } : {}),
      scopes: Object.entries((f.scopes ?? {}) as Record<string, string>).map(([name, description]) => ({ name, description })),
      ...desc,
    };
  }
  if (scheme.type === 'openIdConnect') {
    return { scheme: 'openIdConnect', openIdConnectUrl: typeof scheme.openIdConnectUrl === 'string' ? scheme.openIdConnectUrl : '', ...desc };
  }
  return undefined;
}

/** The component key a `$ref` names (its last path segment). */
function refKey(ref: unknown): string | undefined {
  return typeof ref === 'string' ? ref.split('/').pop() : undefined;
}

/** The one value a discriminator property is fixed to in an object schema (`const`, or a single-value `enum`). */
function fixedValue(property: unknown): string | undefined {
  if (!property || typeof property !== 'object') return undefined;
  const p = property as Record<string, unknown>;
  if (typeof p.const === 'string') return p.const;
  return Array.isArray(p.enum) && p.enum.length === 1 && typeof p.enum[0] === 'string' ? p.enum[0] : undefined;
}

type ReadKinded = { type: SurfaceTypeDef; enumType?: SurfaceTypeDef; folded: string[] };

/** An enum component's wire spellings mapped back to the value names they spell (its x-wairon-enum-wire inverted). */
function spelledNames(schema: Record<string, unknown> | undefined): Map<string, string> {
  const map = schema?.[WIRE.enumWire];
  if (!map || typeof map !== 'object' || Array.isArray(map)) return new Map();
  return new Map(Object.entries(map as Record<string, unknown>)
    .filter((e): e is [string, string] => typeof e[1] === 'string')
    .map(([name, spelling]) => [spelling, name]));
}

/**
 * A component that is a oneOf of object schemas (inline or $ref) under a
 * discriminator, read as a kinded value-object with the enum of its kinds. The
 * kinds come from the mapping's keys, else from each member's fixed
 * discriminator value. Undefined for any other shape (so it is read as before).
 */
function kindedFromComponent(id: string, schema: Record<string, unknown>, schemas: Record<string, Record<string, unknown>>): ReadKinded | undefined {
  // An enum component the document already holds with exactly these kinds is reused, never minted twice.
  const existingEnum = (kindNames: string[]): string | undefined => {
    const wanted = [...kindNames].sort().join(' ');
    return Object.entries(schemas).find(([, s]) => s.type === 'string' && Array.isArray(s.enum)
      && s.enum.filter((v): v is string => typeof v === 'string').sort().join(' ') === wanted && s.enum.length === kindNames.length)?.[0];
  };
  const disc = schema.discriminator as Record<string, unknown> | undefined;
  if (!Array.isArray(schema.oneOf) || schema.oneOf.length === 0 || !disc || typeof disc.propertyName !== 'string') return undefined;
  const prop = disc.propertyName;
  const mapping = disc.mapping && typeof disc.mapping === 'object' ? disc.mapping as Record<string, unknown> : undefined;
  const resolve = (member: unknown): { schema: Record<string, unknown>; key?: string } | undefined => {
    if (!member || typeof member !== 'object') return undefined;
    const key = refKey((member as Record<string, unknown>).$ref);
    const target = key !== undefined ? schemas[key] : member as Record<string, unknown>;
    return target && typeof target === 'object' && target.properties && typeof target.properties === 'object' ? { schema: target, key } : undefined;
  };
  const kinds: { kind: string; schema: Record<string, unknown>; key?: string }[] = [];
  if (mapping && Object.keys(mapping).length > 0) {
    for (const [kind, ref] of Object.entries(mapping)) {
      const key = refKey(ref);
      const target = key !== undefined ? resolve({ $ref: `#/components/schemas/${key}` }) : undefined;
      if (!target) return undefined;
      kinds.push({ kind, schema: target.schema, key });
    }
  } else {
    for (const member of schema.oneOf) {
      const target = resolve(member);
      const kind = target ? fixedValue((target.schema.properties as Record<string, unknown>)[prop]) : undefined;
      if (!target || kind === undefined) return undefined;
      kinds.push({ kind, schema: target.schema, key: target.key });
    }
  }
  if (new Set(kinds.map(k => k.kind)).size !== kinds.length) return undefined;

  const requiredOf = (k: { schema: Record<string, unknown> }) => new Set((k.schema.required as string[] | undefined) ?? []);
  const order: string[] = [prop];
  for (const k of kinds) for (const name of Object.keys(k.schema.properties as object)) if (!order.includes(name)) order.push(name);
  // The enum component the document names for the discriminator wins; else one with exactly these kinds; else a new one.
  const named = typeof schema['x-wairon-discriminator-enum'] === 'string' ? schema['x-wairon-discriminator-enum'] : undefined;
  const namedSchema = named !== undefined ? schemas[named] : undefined;
  const reused = namedSchema && namedSchema.type === 'string' && Array.isArray(namedSchema.enum) ? named : existingEnum(kinds.map(k => k.kind));
  // A kind written under its wire spelling reads back as the value it spells (the enum's x-wairon-enum-wire).
  const spelled = reused !== undefined ? spelledNames(schemas[reused]) : new Map<string, string>();
  for (const k of kinds) k.kind = spelled.get(k.kind) ?? k.kind;
  const enumId = reused ?? `${id}_${prop}`;
  const title = typeof schema.title === 'string' ? schema.title : id;
  const fields = order.map(name => {
    if (name === prop) return { name, type: enumId };
    const carrying = kinds.filter(k => name in (k.schema.properties as object));
    const first = (carrying[0].schema.properties as Record<string, Record<string, unknown>>)[name];
    const type = typeRefFromSchema(first);
    const optionalSomewhere = carrying.some(k => !requiredOf(k).has(name) && !type.endsWith('?'));
    return {
      name,
      type,
      ...(optionalSomewhere ? { optional: true as const } : {}),
      ...(carrying.length < kinds.length ? { when: carrying.map(k => k.kind) } : {}),
      ...(typeof first?.description === 'string' ? { description: first.description } : {}),
    };
  });
  return {
    type: { id, name: title, kind: 'value-object', discriminator: prop, fields } as SurfaceTypeDef,
    enumType: reused ? undefined : { id: enumId, name: `${title}${prop.charAt(0).toUpperCase()}${prop.slice(1)}`, kind: 'enum', fields: [], values: kinds.map(k => ({ name: k.kind })) } as SurfaceTypeDef,
    folded: kinds.flatMap(k => (k.key !== undefined ? [k.key] : [])),
  };
}

/** Every component key a $ref names anywhere in the document except inside a kinded component's own oneOf. */
function referencedKeys(node: unknown, skipOneOf: Set<unknown>, into: Set<string>): void {
  if (Array.isArray(node)) { for (const n of node) referencedKeys(n, skipOneOf, into); return; }
  if (!node || typeof node !== 'object') return;
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === '$ref') { const key = refKey(v); if (key) into.add(key); continue; }
    if (k === 'oneOf' && skipOneOf.has(v)) continue;
    referencedKeys(v, skipOneOf, into);
  }
}

/** A loose JSON object as the import reads it. */
type Json = Record<string, unknown>;

/** Whether a value is a plain object (not an array). */
function isRecord(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** The strings of a value that should be a list of them; undefined when it is no list. */
function stringsOf(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : undefined;
}

/** The JSON body schema of a response or request body. */
function jsonBodyOf(body: unknown): Json | undefined {
  const content = isRecord(body) && isRecord(body.content) ? body.content['application/json'] : undefined;
  return isRecord(content) && isRecord(content.schema) ? content.schema : undefined;
}

/** Steps 1-3: parse and structurally validate the document, refusing one that is not OpenAPI. */
function parseDocument(document: string): Json {
  let parsed: Json;
  try {
    parsed = yaml.load(document) as Json;
  } catch (e) {
    throw new Error(`Invalid surface document: not parseable as JSON/YAML (${e instanceof Error ? e.message : String(e)})`);
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.openapi !== 'string' || typeof parsed.paths !== 'object') {
    throw new Error('Invalid surface document: missing OpenAPI "openapi"/"paths" structure.');
  }
  return parsed;
}

/** The document's pipeline marks, read per entry: keyed by entry id when several entries of one component share the document. */
interface DocumentMarks {
  keyed: boolean;
  /** A document wairon wrote with a pipeline: it carries x-wairon-guards or x-wairon-errors. */
  wairon: boolean;
  get(mark: string, entryId: string): unknown;
}

function documentMarksOf(parsed: Json): DocumentMarks {
  const singleForm = (mark: string, value: unknown): boolean =>
    mark === PIPELINE_MARKS.portalAuth ? typeof value === 'string' : Array.isArray(value);
  const keyed = Object.values(PIPELINE_MARKS).some(m => isRecord(parsed[m]) && !singleForm(m, parsed[m]));
  return {
    keyed,
    wairon: parsed[PIPELINE_MARKS.guards] !== undefined || parsed[PIPELINE_MARKS.errors] !== undefined,
    get: (mark, entryId) => {
      const value = parsed[mark];
      return keyed ? (isRecord(value) ? value[entryId] : undefined) : value;
    },
  };
}

type ReadParam = { name: string; type: string; optional?: boolean; description?: string };

/** The parameters an operation's x-wairon-credential-param names (one, or a list in scheme order), put back first. */
function credentialParamsOf(op: Json): ReadParam[] {
  const raw = op['x-wairon-credential-param'];
  const names = typeof raw === 'string' ? [raw] : stringsOf(raw) ?? [];
  return names.map(name => ({ name, type: 'string' }));
}

/** An operation's params: the credentials first, then its parameters, then its body (one named param, or one per property). */
function paramsOf(op: Json): ReadParam[] {
  const params = credentialParamsOf(op);
  for (const p of (op.parameters as Json[] | undefined) ?? []) {
    if (typeof p.name !== 'string') continue;
    const schema = p.schema as Json | undefined;
    const type = typeRefFromSchema(schema);
    params.push({
      name: p.name,
      type,
      ...leftOut(p.required === true, type),
      ...describedWith(typeof p.description === 'string' ? p.description : undefined, inlineEnumNote(schema)),
    });
  }
  return [...params, ...bodyParamsOf(op)];
}

/** The body read back: the one param x-wairon-body-param names, else one param per property of an object body. */
function bodyParamsOf(op: Json): ReadParam[] {
  const requestBody = isRecord(op.requestBody) ? op.requestBody : undefined;
  const bodySchema = jsonBodyOf(requestBody);
  if (!requestBody || !bodySchema) return [];
  const bodyParam = typeof op['x-wairon-body-param'] === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(op['x-wairon-body-param']) ? op['x-wairon-body-param'] : undefined;
  if (bodyParam !== undefined) {
    // The one object param that IS the body, under the name the extension carries.
    return [{
      name: bodyParam,
      type: typeRefFromSchema(bodySchema),
      ...(requestBody.required === false ? { optional: true } : {}),
      ...(typeof requestBody.description === 'string' ? { description: requestBody.description } : {}),
    }];
  }
  const props = (bodySchema.properties ?? {}) as Record<string, Json>;
  const required = new Set((bodySchema.required as string[] | undefined) ?? []);
  if (!Object.keys(props).length) return [{ name: 'body', type: typeRefFromSchema(bodySchema) }];
  return Object.entries(props).map(([pname, pschema]) => {
    const type = typeRefFromSchema(pschema);
    return {
      name: pname,
      type,
      ...leftOut(required.has(pname), type),
      ...describedWith(typeof pschema.description === 'string' ? pschema.description : undefined, inlineEnumNote(pschema)),
    };
  });
}

/**
 * An operation's returns: its first 2xx (else 3xx) success, as `result<T, E>`
 * when it also declares a failure response with a JSON body. In a wairon
 * export E is read from the `default` alone (step 8), so a guard's or
 * capability's failure response never becomes the verb's E.
 */
function returnsOf(responses: Record<string, Json>, wairon: boolean): { returns: string; successCode?: string } {
  const successCode = Object.keys(responses).filter((c) => /^2\d\d$/.test(c)).sort()[0]
    ?? Object.keys(responses).filter((c) => /^3\d\d$/.test(c)).sort()[0];
  const responseSchema = successCode !== undefined ? jsonBodyOf(responses[successCode]) : undefined;
  const candidates = wairon ? ['default'] : ['default', ...Object.keys(responses).filter((c) => /^[45](\d\d|XX)$/i.test(c)).sort()];
  const failureCode = candidates.find((c) => jsonBodyOf(responses[c]) !== undefined);
  const success = responseSchema ? typeRefFromSchema(responseSchema) : 'void';
  const returns = failureCode !== undefined ? `result<${success}, ${typeRefFromSchema(jsonBodyOf(responses[failureCode]))}>` : success;
  return { returns, successCode };
}

/** An operation's x-wairon-deadline read back: a policy of required, optional or none, a duration limit only beside a policy that is not none; a malformed mark is ignored. */
function deadlineOf(op: Json): DeadlineDeclaration | undefined {
  const raw = op['x-wairon-deadline'];
  if (!isRecord(raw) || (raw.policy !== 'required' && raw.policy !== 'optional' && raw.policy !== 'none')) return undefined;
  const limit = typeof raw.limit === 'string' && DURATION_LITERAL_RE.test(raw.limit) && raw.policy !== 'none' ? raw.limit : undefined;
  return { policy: raw.policy, ...(limit !== undefined ? { limit } : {}) };
}

/** An operation's security as the export writes it: ONE requirement object (several alternatives read from the first). */
function requirementOf(op: Json): Record<string, string[]> | undefined {
  const security = op.security;
  if (!Array.isArray(security) || !isRecord(security[0])) return undefined;
  return Object.fromEntries(Object.entries(security[0]).map(([key, scopes]) => [key, stringsOf(scopes) ?? []]));
}

/** The scopes listed under any scheme of the requirement, each once. */
function scopesOf(requirement: Record<string, string[]> | undefined): string[] {
  return [...new Set(Object.values(requirement ?? {}).flat())];
}

/** One operation read back, with the entry its tag names and its security requirement. */
interface ReadOperation {
  method: MethodSignature;
  tag?: string;
  requirement?: Record<string, string[]>;
}

/** Step 4: one operation mapped to a contract method. */
function readOperation(verb: string, rawPath: string, op: Json, wairon: boolean, scopesRead: boolean): ReadOperation {
  const name = typeof op.operationId === 'string' && /^[a-zA-Z0-9_]+$/.test(op.operationId)
    ? op.operationId
    : `${verb}_${rawPath.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')}`;
  const params = paramsOf(op);
  const { returns, successCode } = returnsOf((op.responses ?? {}) as Record<string, Json>, wairon);
  // The x-wairon-* keys toOpenApiSet emits, read back so an OpenAPI exchange keeps
  // the contract the native snapshot does; each optional, a malformed one ignored.
  const guarantees = (stringsOf(op['x-wairon-guarantees']) ?? []).filter(g => g.length > 0);
  const effectRead = MethodEffectSchema.safeParse(op['x-wairon-effect']);
  const effect = effectRead.success ? effectRead.data : undefined;
  // Opaque by doctrine — preserved verbatim, never validated beyond "is a map".
  const ext = isRecord(op['x-wairon-ext']) ? op['x-wairon-ext'] : undefined;
  const deadline = deadlineOf(op);
  const requirement = requirementOf(op);
  // Only a wairon export of this major (it carries x-wairon-portal-auth) lists a verb's own scopes; an older export listed every offered scope.
  const scopes = scopesRead ? scopesOf(requirement) : [];
  const method: MethodSignature = {
    name,
    description: typeof op.summary === 'string' ? op.summary : (typeof op.description === 'string' ? op.description : name),
    signature: `${name}(${params.map(p => `${p.name}: ${p.type}`).join(', ')}): ${returns}`,
    returns,
    params,
    endpoint: { transport: 'HTTP', method: verb.toUpperCase() as 'GET', path: rawPath, ...statedStatus(successCode, { name, returns, ...(effect ? { effect } : {}) } as MethodSignature, verb) },
    ...(guarantees.length ? { guarantees } : {}),
    ...(effect ? { effect } : {}),
    ...(ext ? { ext } : {}),
    ...(scopes.length ? { scopes } : {}),
    ...(deadline ? { deadline } : {}),
  } as MethodSignature;
  const tag = Array.isArray(op.tags) && typeof op.tags[0] === 'string' ? op.tags[0] : undefined;
  return { method, tag, requirement };
}

/** Every operation of the document, its path taken back off the basePath the document names. */
function readOperations(parsed: Json, basePath: string | undefined, wairon: boolean): ReadOperation[] {
  const read: ReadOperation[] = [];
  const scopesRead = parsed[PIPELINE_MARKS.portalAuth] !== undefined;
  for (const [documentPath, ops] of Object.entries(parsed.paths as Record<string, Json>)) {
    const rawPath = basePath && documentPath.startsWith(basePath) && documentPath.length > basePath.length
      ? documentPath.slice(basePath.replace(/\/+$/, '').length) || '/'
      : documentPath;
    for (const [verb, opRaw] of Object.entries(ops ?? {})) {
      if (!['get', 'post', 'put', 'delete', 'patch', 'options', 'head'].includes(verb)) continue;
      read.push(readOperation(verb, rawPath, (opRaw ?? {}) as Json, wairon, scopesRead));
    }
  }
  return read;
}

/** Steps 5-6: the type closure from the component schemas, each with its wire form. */
function readTypes(schemas: Record<string, Json>, parsed: Json): SurfaceTypeDef[] {
  const types: SurfaceTypeDef[] = [];
  const kindedReads = new Map<string, ReadKinded>();
  for (const [id, schema] of Object.entries(schemas)) {
    const read = kindedFromComponent(id, schema, schemas);
    if (read) kindedReads.set(id, read);
  }
  // A kind's own component is folded into its kinded parent unless something else names it.
  const referenced = new Set<string>();
  referencedKeys(parsed, new Set([...kindedReads.keys()].map(id => schemas[id].oneOf)), referenced);
  const foldedAway = new Set<string>();
  for (const read of kindedReads.values()) for (const key of read.folded) if (!referenced.has(key) && !kindedReads.has(key)) foldedAway.add(key);
  for (const [id, schema] of Object.entries(schemas)) {
    if (foldedAway.has(id)) continue;
    const kinded = kindedReads.get(id);
    if (kinded) {
      types.push(kinded.type);
      if (kinded.enumType) types.push(kinded.enumType);
      continue;
    }
    types.push(typeFromComponent(id, schema));
  }
  return types;
}

/** One component that is no kinded value-object read back: a signature, a wire scalar, an enum, a named scalar, else a data type. */
function typeFromComponent(id: string, schema: Json): SurfaceTypeDef {
  const title = typeof schema.title === 'string' ? schema.title : id;
  const signature = signatureFromComponent(id, schema);
  if (signature) return signature;
  // Judged before the enum rule: a bool's spellings are written as a string `enum`.
  const wireScalar = wireScalarFromComponent(id, schema);
  if (wireScalar) return wireScalar;
  // A named string component carrying `enum` is an enum type.
  if (schema.type === 'string' && Array.isArray(schema.enum)) return { id, name: title, kind: 'enum', fields: [], values: enumValuesRead(schema) };
  // A named component whose schema is one primitive's is a named scalar holding it, with any wire marks it carries.
  if (typeof schema.type === 'string' && SCALAR_SCHEMA_TYPES.has(schema.type) && schema.properties === undefined) {
    const wire = wireFromComponent(schema);
    return { id, name: title, kind: 'value-object', fields: [], holds: typeRefFromSchema(schema), ...(wire ? { wire } : {}) };
  }
  const props = (schema.properties ?? {}) as Record<string, Json>;
  const required = new Set((schema.required as string[] | undefined) ?? []);
  return {
    id,
    name: title,
    kind: 'value-object',
    fields: Object.entries(props).map(([fname, fschema]) => {
      const type = typeRefFromSchema(fschema);
      return {
        name: fname,
        type,
        ...leftOut(required.has(fname), type),
        ...(typeof fschema.description === 'string' ? { description: fschema.description } : {}),
      };
    }),
  };
}

/** What reading one entry's pipeline needs of the document. */
interface PipelineRead {
  parsed: Json;
  marks: DocumentMarks;
  schemes: Record<string, Json>;
}

/**
 * Step 7: the key of the entry's own scheme: the one x-wairon-portal-auth
 * names (`none`: no auth). Only a document carrying neither that mark nor
 * x-wairon-guards falls back to its document-wide requirement, else its only scheme.
 */
function portalAuthKey(read: PipelineRead, entryId: string): string | undefined {
  const mark = read.marks.get(PIPELINE_MARKS.portalAuth, entryId);
  if (typeof mark === 'string') return mark === 'none' || !isRecord(read.schemes[mark]) ? undefined : mark;
  if (read.parsed[PIPELINE_MARKS.guards] !== undefined) return undefined;
  const documentWide = requirementOf(read.parsed);
  const named = documentWide ? Object.keys(documentWide)[0] : undefined;
  if (named !== undefined && isRecord(read.schemes[named])) return named;
  const keys = Object.keys(read.schemes);
  return keys.length === 1 ? keys[0] : undefined;
}

/** The PortalAuth a scheme key names, or undefined. */
function authOfKey(read: PipelineRead, key: unknown): PortalAuth | undefined {
  return typeof key === 'string' && isRecord(read.schemes[key]) ? authFromSecurityScheme(read.schemes[key]) : undefined;
}

/** A guard's or capability's failure facts read back: a failureRef as written (with its producer, no values), else its failureType key and failures. */
function failureFactsOf(mark: Json): Pick<SurfaceGuard, 'failureType' | 'failureProducer' | 'failures'> {
  const ref = textOf(mark, 'failureRef');
  const key = textOf(mark, 'failureType');
  const producer = textOf(mark, 'failureProducer');
  const failures = stringsOf(mark.failures);
  return {
    ...((ref ?? key) !== undefined ? { failureType: ref ?? key } : {}),
    ...(producer !== undefined ? { failureProducer: producer } : {}),
    ...(ref === undefined && failures !== undefined ? { failures } : {}),
  };
}

/** Step 8: x-wairon-guards rebuilt, every guard in pipeline order; undefined without the mark. */
function guardsOf(read: PipelineRead, entryId: string): SurfaceGuard[] | undefined {
  const raw = read.marks.get(PIPELINE_MARKS.guards, entryId);
  if (!Array.isArray(raw)) return undefined;
  return raw.filter(isRecord).filter(g => typeof g.component === 'string' && typeof g.method === 'string').map(g => {
    const auth: PortalAuth | undefined = g.scheme === 'none' ? { scheme: 'none' } : authOfKey(read, g.scheme);
    const verbs = stringsOf(g.verbs);
    return {
      component: g.component as string,
      method: g.method as string,
      ...(auth ? { auth } : {}),
      ...(verbs !== undefined ? { verbs } : {}),
      ...failureFactsOf(g),
    };
  });
}

/** Step 8: x-wairon-capabilities rebuilt into the dispatch table and the capabilities' facts. */
function capabilitiesOf(read: PipelineRead, entryId: string): { dispatch?: DispatchBinding[]; capabilities?: SurfaceCapability[] } {
  const raw = read.marks.get(PIPELINE_MARKS.capabilities, entryId);
  if (!Array.isArray(raw)) return {};
  const marks = raw.filter(isRecord).filter(c => typeof c.capability === 'string');
  const bound = (c: Json): boolean => typeof c.component === 'string' && typeof c.method === 'string';
  const dispatch = marks.filter(bound).map(c => ({
    capability: c.capability as string,
    component: c.component as string,
    method: c.method as string,
    ...(typeof c.description === 'string' ? { description: c.description } : {}),
    ...(stringsOf(c.scopes) !== undefined ? { scopes: stringsOf(c.scopes) } : {}),
  }));
  const factKeys = ['failureType', 'failureRef', 'failureProducer', 'failures', 'dispatchedBy'];
  const capabilities = marks.filter(c => !bound(c) || factKeys.some(k => c[k] !== undefined)).map(c => ({
    capability: c.capability as string,
    ...failureFactsOf(c),
    ...(stringsOf(c.dispatchedBy) !== undefined ? { dispatchedBy: stringsOf(c.dispatchedBy) } : {}),
  }));
  return { ...(dispatch.length ? { dispatch } : {}), ...(capabilities.length ? { capabilities } : {}) };
}

/** Steps 8-9: x-wairon-errors as the entry's failure mapping, each entry as carried with its `answered` note dropped. */
function errorsOf(read: PipelineRead, entryId: string): ErrorMapping[] | undefined {
  const raw = read.marks.get(PIPELINE_MARKS.errors, entryId);
  if (!Array.isArray(raw)) return undefined;
  return raw.filter(isRecord)
    .filter(e => typeof e.code === 'string' && (typeof e.status === 'string' || typeof e.status === 'number'))
    .map(e => ({ code: e.code as string, status: String(e.status), ...(typeof e.description === 'string' ? { description: e.description } : {}) }));
}

/**
 * The entry's verbSecurity: derived from its guards when the document carries
 * x-wairon-guards; else each operation whose requirement names schemes other
 * than the entry's own auth records those schemes as its verb's security.
 */
function verbSecurityOf(read: PipelineRead, ops: readonly ReadOperation[], guards: SurfaceGuard[] | undefined, names: string[], authKey: string | undefined): Record<string, PortalAuth[]> {
  if (guards) return verbSecurityFrom(guards, names);
  const out: Record<string, PortalAuth[]> = {};
  for (const { method, requirement } of ops) {
    const keys = Object.keys(requirement ?? {});
    if (!keys.length || (keys.length === 1 && keys[0] === authKey)) continue;
    const auths = keys.map(k => authOfKey(read, k)).filter((a): a is PortalAuth => a !== undefined);
    if (auths.length) out[method.name] = auths;
  }
  return out;
}

/** Steps 7-9: one entry's request pipeline read back from the document-level marks. */
function pipelineOf(read: PipelineRead, entryId: string, ops: readonly ReadOperation[]): Partial<SurfaceContractEntry> {
  const authKey = portalAuthKey(read, entryId);
  const auth = authOfKey(read, authKey);
  const guards = guardsOf(read, entryId);
  const { dispatch, capabilities } = capabilitiesOf(read, entryId);
  const names = [...ops.map(o => o.method.name), ...capabilityNames({ dispatch, capabilities } as SurfaceContractEntry)];
  const verbSecurity = verbSecurityOf(read, ops, guards, names, authKey);
  const errors = errorsOf(read, entryId);
  return {
    ...(auth ? { auth } : {}),
    ...(guards?.length ? { guards } : {}),
    ...(dispatch ? { dispatch } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(Object.keys(verbSecurity).length ? { verbSecurity } : {}),
    ...(errors ? { errors } : {}),
  };
}

/** The entries the document holds, each with its operations: one, or one per entry id the keyed marks and the tags name. */
function entryOperations(marks: DocumentMarks, parsed: Json, ops: readonly ReadOperation[], projectName: string): Map<string, ReadOperation[]> {
  const byEntry = new Map<string, ReadOperation[]>();
  if (!marks.keyed) return byEntry.set(`${projectName}-api`, [...ops]);
  for (const mark of Object.values(PIPELINE_MARKS)) {
    if (isRecord(parsed[mark])) for (const id of Object.keys(parsed[mark] as Json)) if (!byEntry.has(id)) byEntry.set(id, []);
  }
  for (const op of ops) {
    const id = op.tag !== undefined && byEntry.has(op.tag) ? op.tag : [...byEntry.keys()][0];
    byEntry.get(id)!.push(op);
  }
  return byEntry;
}

export function fromOpenApi(document: string, projectName: string): SurfaceSnapshot {
  const parsed = parseDocument(document);
  const info = (parsed.info ?? {}) as Json;
  // A wairon document joins its Portal's basePath into every path and names
  // it once: taken back off, so the contract reads as it was designed.
  const basePath = typeof parsed['x-wairon-base-path'] === 'string' ? parsed['x-wairon-base-path'] : undefined;
  const marks = documentMarksOf(parsed);
  const ops = readOperations(parsed, basePath, marks.wairon);
  const components = isRecord(parsed.components) ? parsed.components : {};
  const schemas = (isRecord(components.schemas) ? components.schemas : {}) as Record<string, Json>;
  const types = readTypes(schemas, parsed);
  const read: PipelineRead = { parsed, marks, schemes: (isRecord(components.securitySchemes) ? components.securitySchemes : {}) as Record<string, Json> };

  // Step 10: one entry per entry id (one for a lone entry), each with its own pipeline.
  const interfaces: SurfaceContractEntry[] = [...entryOperations(marks, parsed, ops, projectName)].map(([id, entryOps]) => ({
    id,
    name: typeof info.title === 'string' ? info.title : projectName,
    audience: 'external',
    type: 'REST',
    component: `${projectName}-api`,
    methods: entryOps.map(o => o.method),
    details: typeof info.description === 'string' ? info.description : `Imported OpenAPI surface of ${projectName}.`,
    ...(typeof info.version === 'string' ? { version: info.version } : {}),
    ...pipelineOf(read, id, entryOps),
    ...(basePath ? { basePath } : {}),
  }));

  return SurfaceSnapshotSchema.parse({
    projectName,
    origin: 'authored',
    ...(typeof info.version === 'string' ? { version: info.version } : {}),
    generatedAt: new Date().toISOString(),
    interfaces,
    types,
  });
}

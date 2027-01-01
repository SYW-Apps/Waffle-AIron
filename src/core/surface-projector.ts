import {
  SurfaceSnapshot,
  SurfaceSnapshotSchema,
  SurfaceContractEntry,
  SurfaceTypeDef,
  SURFACE_AUDIENCES,
  TypeSpec,
  ComponentSpec,
  InterfaceSpec,
  ResolvedExport,
  writtenTypeRefs,
  matchTypeRef,
  methodTypeRefs,
  isTypeVocabulary,
  canonicalTypeRef,
  parseTypeExpression,
  effectiveProjectId,
  WHOLE_TABLE_CAPABILITY,
  SurfaceGuard,
  SurfaceCapability,
  PortalAuth,
  ImplementationSpec,
  ProjectConfig,
  MethodSignature,
} from '../models/index.js';
import {
  loadSystemSpec,
  loadComponentSpecs,
  loadInterfaceSpecs,
  loadTypeSpecs,
  computeStateId,
  resolveProjectExports,
  loadImplementationSpecs,
  loadProjectConfig,
} from './adapters/surfaces-core.js';
import { lastSegment } from './surfaces-shared.js';

// ---------------------------------------------------------------------------
// Projection (surface_projector)
// ---------------------------------------------------------------------------

/** Ascending reach rank of an audience level; unknown levels rank as 'instance'. */
export function audienceRank(audience: string | undefined): number {
  const idx = (SURFACE_AUDIENCES as readonly string[]).indexOf(audience ?? 'instance');
  return idx === -1 ? (SURFACE_AUDIENCES as readonly string[]).indexOf('instance') : idx;
}

export function stateIdString(): string {
  const s = computeStateId();
  return `${s.algorithm}:${s.digest}`;
}

/** A type's qualified id: its subsystem-qualified id when it has an owner, else its id. */
function qualifiedTypeId(spec: TypeSpec): string {
  return spec.subsystem && !spec.id.startsWith(`${spec.subsystem}::`) ? `${spec.subsystem}::${spec.id}` : spec.id;
}

/**
 * Transitive type closure: every type reachable from the exported method
 * signatures (params + returns) and from the exported types, following field
 * type references. The snapshot must be self-contained — types are the one
 * sanctioned cross-boundary "internal", so a consumer's type resolution has
 * to work without the producing tree.
 *
 * Types are gathered by QUALIFIED id: two subsystems that each own a type of
 * one name both arrive, where keying on the bare id kept whichever matched
 * first and silently dropped the other. The first keeps its id; a later one
 * with the same id is written under its qualified id, so no two definitions
 * in one snapshot share an id.
 */
function computeTypeClosure(entries: SurfaceContractEntry[], types: TypeSpec[], exported: TypeSpec[] = [], ownFailureRefs: readonly string[] = []): SurfaceTypeDef[] {
  const included = new Map<string, TypeSpec>();
  const queue: string[] = [];

  const include = (spec: TypeSpec): void => {
    const key = qualifiedTypeId(spec);
    if (included.has(key)) return;
    included.set(key, spec);
    queue.push(key);
  };
  const enqueueRef = (ref: string): void => {
    if (isTypeVocabulary(ref)) return;
    for (const spec of types) {
      if (matchTypeRef(ref, qualifiedTypeId(spec))) include(spec);
    }
  };

  for (const spec of exported) include(spec);
  for (const entry of entries) {
    for (const m of entry.methods) {
      for (const ref of methodTypeRefs(m)) enqueueRef(ref);
    }
  }
  // Every guard and capability failure type this project owns: the body a mapped failure answers with.
  for (const ref of ownFailureRefs) enqueueRef(ref);
  while (queue.length) {
    const spec = included.get(queue.shift()!)!;
    // The named types each parsed type expression references (type_expression.namedRefs).
    for (const field of spec.fields) {
      for (const ref of writtenTypeRefs(field.type, 'field')) enqueueRef(ref);
    }
    // A signature type's closure runs through its params and returns, as a data type's runs through its fields.
    for (const param of spec.params ?? []) {
      for (const ref of writtenTypeRefs(param.type, 'signature-param')) enqueueRef(ref);
    }
    if (spec.returns) {
      for (const ref of writtenTypeRefs(spec.returns, 'signature-returns')) enqueueRef(ref);
    }
  }

  const usedIds = new Set<string>();
  return [...included.entries()].map(([qualified, t]) => {
    const id = usedIds.has(t.id) ? qualified : t.id;
    usedIds.add(id);
    const describe = <V extends { name: string; type: string; description?: string; optional?: boolean; previousNames?: string[]; when?: string[] }>(v: V) => ({
      name: v.name,
      type: v.type,
      ...(v.description ? { description: v.description } : {}),
      ...(v.optional ? { optional: true } : {}),
      // A kinded type's field travels with the kinds that carry it — part of the shape, digested.
      ...(v.when && v.when.length > 0 ? { when: [...v.when] } : {}),
      // A renamed field (or signature param) travels with its rename trace —
      // provenance, outside every digest — so a consumer reads the rename.
      ...formerlyOf(v.previousNames, v.name),
    });
    return {
      id,
      name: t.name,
      kind: t.kind,
      fields: t.fields.map(describe),
      // A signature type travels complete: its params and returns with it.
      ...(t.kind === 'signature'
        ? { params: (t.params ?? []).map(describe), returns: t.returns ?? 'any' }
        : {}),
      // An enum travels with its values, in declared order.
      ...(t.kind === 'enum'
        ? { values: (t.values ?? []).map(v => ({ name: v.name, ...(v.description ? { description: v.description } : {}), ...(v.wire !== undefined ? { wire: v.wire } : {}) })) }
        : {}),
      // A named scalar travels with the primitive it holds, and its wire format whole.
      ...(t.holds !== undefined ? { holds: t.holds } : {}),
      ...(t.wire !== undefined ? { wire: { ...t.wire } } : {}),
      // A kinded value-object travels with its discriminator field.
      ...(t.discriminator !== undefined ? { discriminator: t.discriminator } : {}),
      // Its own methods (checked constructors, pure operations) travel with it — carried, never digested.
      ...(t.methods && t.methods.length
        ? { methods: t.methods.map((m) => ({ name: m.name, signature: m.signature, ...(m.params ? { params: m.params.map(describe) } : {}), returns: m.returns, ...(m.description ? { description: m.description } : {}) })) }
        : {}),
      // A renamed type travels with its rename trace — provenance, outside every digest.
      ...formerlyOf(t.previousIds, t.id),
    };
  });
}

/**
 * A rename trace as a snapshot carries it (`formerly`): the former names, each
 * by its last segment, deduplicated in order, without the current name; no
 * field at all when nothing was renamed. Provenance, never signature — it
 * enters neither memberDigest nor contentDigest, so carrying it moves no pin.
 */
function formerlyOf(trace: readonly string[] | undefined, current: string): { formerly?: string[] } {
  const now = lastSegment(current);
  const names = [...new Set((trace ?? []).map(lastSegment))].filter((n) => n !== now);
  return names.length ? { formerly: names } : {};
}

/** One component export as a contract entry: the canonical target's contract, under its public name. */
function contractEntry(entry: ResolvedExport, comp: ComponentSpec, interfaces: InterfaceSpec[]): SurfaceContractEntry {
  const methods = interfaces
    .filter(i => i.component === comp.id && (!entry.interface || i.id === entry.interface))
    .flatMap(i => i.methods)
    // The loaded tree carries every method resolved: a sourced method already
    // holds its source's params and returns inline, so the snapshot drops the
    // signatureFrom — it names no producer-internal method. A rename trace
    // travels as `formerly` (each former key's method name), which no digest
    // reads: a renamed method moves no digest beyond the name it changed.
    .map(({ signatureFrom: _source, effectInherited: _mark, previousNames: trace, deadline, scopes, ...method }) => ({
      ...method,
      // The deadline policy as the method states it (digested); its limit only under required or optional (carried).
      ...(deadline ? { deadline: deadline.policy === 'none' ? { policy: deadline.policy } : { ...deadline } } : {}),
      // The method's scopes on every entry, an abstract Portal's and an extension point's included (carried).
      ...(scopes && scopes.length ? { scopes: [...scopes] } : {}),
      ...formerlyOf(trace?.map((key) => key.slice(key.lastIndexOf('.') + 1)), method.name),
    }));
  // The entry's own rename trace: the former public names, when the public
  // name is the one the narrowed interface's (else the component's) id gives —
  // an export renamed with `as` keeps its public name through a rename.
  const named = entry.interface ? interfaces.find((i) => i.id === entry.interface) : comp;
  const derived = lastSegment(entry.interface ?? comp.id) === entry.publicName;
  return {
    id: entry.publicName,
    name: entry.name ?? comp.name,
    audience: entry.audience ?? 'instance',
    type: entry.type ?? 'Custom',
    component: comp.id,
    methods,
    ...(comp.dispatch && comp.dispatch.length ? { dispatch: comp.dispatch } : {}),
    // Project the backing Portal's auth + basePath so the codec can emit
    // OpenAPI security + per-portal servers self-contained from the snapshot.
    ...(comp.auth && comp.auth.scheme !== 'none' ? { auth: comp.auth } : {}),
    ...(comp.basePath ? { basePath: comp.basePath } : {}),
    // The backing Portal's transport and abi, so a consumer tells a library
    // (InProcess, called directly) from a network or local surface, and the
    // entry's role (call, the default, or implement). Carried, never digested:
    // a pin taken before they were carried lacks them and reads as derived,
    // never as drifted (contentDigest and memberDigest leave them out).
    ...(comp.componentType === 'Portal' && comp.transport ? { transport: comp.transport } : {}),
    ...(comp.componentType === 'Portal' && comp.abi ? { abi: comp.abi } : {}),
    ...(entry.role ? { role: entry.role } : {}),
    details: entry.details ?? '',
    ...(entry.version ? { version: entry.version } : {}),
    ...(entry.stability ? { stability: entry.stability } : {}),
    componentType: comp.componentType,
    ...(entry.interface ? { interface: entry.interface } : {}),
    ...(derived ? formerlyOf(named?.previousIds, entry.publicName) : {}),
  };
}

// ---------------------------------------------------------------------------
// The request pipeline (step 11): guards, verb security, failure mapping and
// dispatch capabilities, copied as carried facts onto each Portal entry.
// ---------------------------------------------------------------------------

/** What the configuration says about the aliases a foreign failure type is spelled by (step 10). */
interface AliasBook {
  /** Every alias the project declares: its externals' and its members'. */
  declared: ReadonlySet<string>;
  /** A declared external's alias → the producer project id its declaration names. */
  producers: ReadonlyMap<string, string>;
  /** A bare name an explicit `use` list names → the alias that list belongs to (never `*`). */
  used: ReadonlyMap<string, string>;
}

/** Step 10: the configuration's externals and members as the projector spells foreign types by them. */
function aliasBook(config: ProjectConfig | null | undefined): AliasBook {
  const declared = new Set<string>();
  const producers = new Map<string, string>();
  const used = new Map<string, string>();
  const imports = (alias: string, names: readonly string[] | undefined): void => {
    for (const name of names ?? []) if (name !== '*' && !used.has(name)) used.set(name, alias);
  };
  for (const [alias, decl] of Object.entries(config?.externals ?? {})) {
    declared.add(alias);
    producers.set(alias, decl.project ?? alias);
    imports(alias, decl.use);
  }
  for (const [alias, decl] of Object.entries(config?.members ?? {})) {
    declared.add(alias);
    if (typeof decl !== 'string') imports(alias, decl.use);
  }
  return { declared, producers, used };
}

/** The failure type E a returns text names (`result<T, E>`, async or not), as written. */
function failureTypeOf(returns: string | undefined): string | undefined {
  if (!returns) return undefined;
  let expr = parseTypeExpression(returns, 'returns').expression;
  if (expr?.form === 'async') expr = expr.args[0] ?? null;
  if (expr?.form !== 'result') return undefined;
  const err = expr.args[1];
  return err?.form === 'named' && err.name ? err.name : undefined;
}

/** The own type spec a reference names, matched as the closure matches it. */
function ownTypeOf(ref: string, types: readonly TypeSpec[]): TypeSpec | undefined {
  return types.find((t) => matchTypeRef(ref, qualifiedTypeId(t)));
}

/** An own failure type's values: an enum's, or a kinded value-object's discriminator enum's, in declared order. */
function failureValuesOf(spec: TypeSpec, types: readonly TypeSpec[]): string[] | undefined {
  if (spec.kind === 'enum') return (spec.values ?? []).map((v) => v.name);
  if (!spec.discriminator) return undefined;
  const field = spec.fields.find((f) => f.name === spec.discriminator);
  const expr = field ? parseTypeExpression(field.type, 'field').expression : null;
  const named = expr?.form === 'named' && expr.name ? ownTypeOf(expr.name, types) : undefined;
  return named?.kind === 'enum' ? (named.values ?? []).map((v) => v.name) : undefined;
}

/** A failure type's carried facts, and whether this project owns it (it then enters the closure). */
type FailureFacts = Pick<SurfaceGuard, 'failureType' | 'failures' | 'failureProducer'> & { own?: string };

/**
 * A guard's or capability's failure type as the surface carries it: an own
 * type with its values; another project's by reference only — `alias::name`
 * as written, a bare name an explicit `use` list names spelled with that
 * alias, an external's producer id beside it — and a bare name nothing
 * explains kept bare.
 */
function failureFacts(written: string | undefined, types: readonly TypeSpec[], book: AliasBook): FailureFacts {
  if (!written) return {};
  const cut = written.indexOf('::');
  const prefix = cut === -1 ? undefined : written.slice(0, cut);
  const foreign = (alias: string, ref: string): FailureFacts => ({
    failureType: ref,
    ...(book.producers.has(alias) ? { failureProducer: book.producers.get(alias)! } : {}),
  });
  if (prefix !== undefined && book.declared.has(prefix)) return foreign(prefix, written);
  const own = ownTypeOf(written, types);
  if (own) {
    const failures = failureValuesOf(own, types);
    return { failureType: written, ...(failures ? { failures } : {}), own: written };
  }
  const alias = cut === -1 ? book.used.get(written) : undefined;
  return alias !== undefined ? foreign(alias, `${alias}::${written}`) : { failureType: written };
}

/** The contract method a component's interfaces declare under a name. */
function contractMethod(componentId: string, name: string, interfaces: readonly InterfaceSpec[]): MethodSignature | undefined {
  const same = (id: string): boolean => id === componentId || lastSegment(id) === lastSegment(componentId);
  return interfaces.filter((i) => same(i.component)).flatMap((i) => i.methods).find((m) => m.name === name);
}

/** Whether a guard runs for a verb or capability: it states no verbs, or lists the name. */
function runsFor(verbs: readonly string[] | undefined, name: string): boolean {
  return verbs === undefined || verbs.length === 0 || verbs.includes(name);
}

/** The Portal's own verbs whose narratives dispatch a capability, or route through the whole table. */
function dispatchedBy(comp: ComponentSpec, capability: string, verbs: readonly string[], interfaces: readonly InterfaceSpec[], impls: readonly ImplementationSpec[]): string[] {
  const contracts = new Set(interfaces.filter((i) => i.component === comp.id).map((i) => i.id));
  const routes = (step: { type: string; targetComponent?: string; capability?: string }): boolean =>
    step.type === 'dispatch'
    && (step.targetComponent === undefined || lastSegment(step.targetComponent) === lastSegment(comp.id))
    && (step.capability === capability || step.capability === WHOLE_TABLE_CAPABILITY);
  const out = impls.filter((impl) => contracts.has(impl.contract))
    .flatMap((impl) => impl.methods ?? [])
    .filter((m) => verbs.includes(m.name) && (m.narrative ?? []).some(routes))
    .map((m) => m.name);
  return [...new Set(out)];
}

/** What step 11 reads beside the entry and its Portal. */
interface PipelineReads {
  interfaces: readonly InterfaceSpec[];
  types: readonly TypeSpec[];
  impls: readonly ImplementationSpec[];
  book: AliasBook;
  /** Collects every own guard or capability failure type, for the closure (step 12). */
  ownFailures: string[];
}

/** The entry's guards, each narrowed to the entry's verbs and capabilities; one running for none is left out. */
function surfaceGuards(comp: ComponentSpec, names: readonly string[], reads: PipelineReads): SurfaceGuard[] {
  const out: SurfaceGuard[] = [];
  for (const guard of comp.guards ?? []) {
    const narrowed = guard.verbs?.length ? guard.verbs.filter((v) => names.includes(v)) : undefined;
    if (narrowed && narrowed.length === 0) continue;
    const { own, ...facts } = failureFacts(failureTypeOf(contractMethod(guard.component, guard.method, reads.interfaces)?.returns), reads.types, reads.book);
    if (own) reads.ownFailures.push(own);
    out.push({ component: guard.component, method: guard.method, ...(guard.auth ? { auth: { ...guard.auth } } : {}), ...(narrowed ? { verbs: narrowed } : {}), ...facts });
  }
  return out;
}

/** Per verb or capability, the auth of each authenticating guard that runs for it, in pipeline order. */
function verbSecurityOf(comp: ComponentSpec, names: readonly string[]): Record<string, PortalAuth[]> {
  const out: Record<string, PortalAuth[]> = {};
  for (const name of names) {
    const schemes = (comp.guards ?? []).filter((g) => g.auth && runsFor(g.verbs, name)).map((g) => ({ ...g.auth! }));
    if (schemes.length > 0) out[name] = schemes;
  }
  return out;
}

/** Whether a Portal uses the request pipeline: it declares `errors` or `guards` (step 12). */
function usesPipeline(comp: ComponentSpec): boolean {
  return (comp.errors?.length ?? 0) > 0 || (comp.guards?.length ?? 0) > 0;
}

/** One SurfaceCapability per dispatch entry: its bound method's failure type and values, and the verbs that dispatch it. */
function surfaceCapabilities(comp: ComponentSpec, entry: SurfaceContractEntry, reads: PipelineReads): SurfaceCapability[] {
  const verbs = entry.methods.map((m) => m.name);
  return (entry.dispatch ?? []).map((binding) => {
    const { own, ...facts } = failureFacts(failureTypeOf(contractMethod(binding.component, binding.method, reads.interfaces)?.returns), reads.types, reads.book);
    // Step 12: a capability failure type joins the closure only when the Portal has a failure mapping (errors or guards).
    if (own && usesPipeline(comp)) reads.ownFailures.push(own);
    const by = dispatchedBy(comp, binding.capability, verbs, reads.interfaces, reads.impls);
    return { capability: binding.capability, ...facts, ...(by.length ? { dispatchedBy: by } : {}) };
  });
}

/**
 * Step 11: the backing Portal's request pipeline facts on its entry — guards,
 * verbSecurity, errors and capabilities. An abstract or non-Portal target
 * carries none of them (its methods' scopes are step 7's).
 */
function withPipeline(entry: SurfaceContractEntry, comp: ComponentSpec, reads: PipelineReads): SurfaceContractEntry {
  if (comp.componentType !== 'Portal' || comp.abstract) return entry;
  const names = [...entry.methods.map((m) => m.name), ...(entry.dispatch ?? []).map((d) => d.capability)];
  const guards = surfaceGuards(comp, names, reads);
  const verbSecurity = verbSecurityOf(comp, names);
  const capabilities = surfaceCapabilities(comp, entry, reads);
  return {
    ...entry,
    ...(guards.length ? { guards } : {}),
    ...(Object.keys(verbSecurity).length ? { verbSecurity } : {}),
    ...(comp.errors && comp.errors.length ? { errors: comp.errors.map((e) => ({ ...e })) } : {}),
    ...(capabilities.length ? { capabilities } : {}),
  };
}

/** Step 10: the bound project's configuration, or none when it has none or it fails its schema (reported elsewhere). */
function readProjectConfig(): ProjectConfig | null {
  try {
    return loadProjectConfig() ?? null;
  } catch {
    return null;
  }
}

/**
 * Project the own tree's resolved L0 export table into a contract-grade
 * snapshot. `maxAudience` is the consumer's distance class: an entry is
 * included when its declared reach covers that distance (rank(entry) >=
 * rank(maxAudience)). The family ceiling 'project' therefore includes
 * everything. Every re-export was followed to its canonical target by the
 * export index, so each entry carries its target's contract under its public
 * name, and a consumer never walks the producer's chain.
 */
export function projectOwnSurface(maxAudience: string, ownHttpPortals = false): SurfaceSnapshot {
  // Step 1: the L0 (its name keys the snapshot).
  const system = loadSystemSpec();
  if (!system) {
    throw new Error('Cannot project a surface: the L0 system spec is missing.');
  }
  // Steps 2-5: the resolved table and the specs its targets name.
  const table = resolveProjectExports();
  const components = loadComponentSpecs();
  const interfaces = loadInterfaceSpecs();
  const types = loadTypeSpecs();

  // Step 6: the entries at or below the audience ceiling.
  const floor = audienceRank(maxAudience);
  const visible = table.entries.filter(e => audienceRank(e.audience ?? 'instance') >= floor);

  // Steps 7-8: each component entry's canonical contract, with its auth and basePath.
  const entries: SurfaceContractEntry[] = [];
  for (const entry of visible) {
    if (entry.kind !== 'component') continue;
    const comp = components.find(c => c.id === entry.component);
    if (comp) entries.push(contractEntry(entry, comp, interfaces));
  }
  // Step 8b (a service document only): every HTTP Portal of the project's own,
  // exported or not. The L0 export table says what OTHER wairon projects may
  // consume; a project's own API document describes what its HTTP callers —
  // browsers, other services — send, which no export governs. An unexported
  // Portal is the project's alone, so it is in only at the `project` ceiling:
  // a document shared at a wider audience carries what the table shares there.
  if (ownHttpPortals && floor <= audienceRank('project')) {
    for (const comp of components) {
      // The bound project's own Portals only: a member's (a qualified id) is that project's API.
      if (comp.componentType !== 'Portal' || comp.transport !== 'HTTP' || comp.id.includes('::') || entries.some((e) => e.component === comp.id)) continue;
      const own: ResolvedExport = { publicName: comp.id, kind: 'component', source: comp.subsystem, component: comp.id, componentType: comp.componentType, type: 'REST', audience: 'project', via: [] };
      entries.push(contractEntry(own, comp, interfaces));
    }
  }

  // Step 9: the implementations, for the dispatch steps that route a capability.
  const impls = loadImplementationSpecs();
  // Step 10: the configuration, read before the pipeline facts are copied.
  const config = readProjectConfig();
  // Step 11: each Portal entry's request pipeline facts.
  const reads: PipelineReads = { interfaces, types, impls, book: aliasBook(config), ownFailures: [] };
  const piped = entries.map((entry) => {
    const comp = components.find((c) => c.id === entry.component);
    return comp ? withPipeline(entry, comp, reads) : entry;
  });

  // Step 12: exported types listed apart, and the closure over both (own guard and capability failure types with them).
  const exportedTypes = visible.filter(e => e.kind === 'type');
  const exportedSpecs = exportedTypes
    .map(e => types.find(t => t.id === e.typeDef && (t.subsystem ?? e.source) === e.source))
    .filter((t): t is TypeSpec => !!t);
  const closure = computeTypeClosure(piped, types, exportedSpecs, reads.ownFailures);
  const closureIdOf = (e: ResolvedExport): string => {
    const spec = types.find(t => t.id === e.typeDef && (t.subsystem ?? e.source) === e.source);
    if (!spec) return String(e.typeDef);
    return closure.some(d => d.id === qualifiedTypeId(spec)) ? qualifiedTypeId(spec) : spec.id;
  };

  // Steps 13-14: the project's id, the StateId, and the stamp — with the
  // producer's targetLanguage, what a consumer in another language judges a
  // native-ABI library call against.
  const projectId = config ? effectiveProjectId(config) ?? undefined : undefined;
  const targetLanguage = system.targetLanguage?.trim().toLowerCase();
  // The public names the L0 declares that no longer resolve (a named
  // re-export whose source dropped or renamed the item): provenance a
  // consumer that used one is told, outside every digest.
  const unresolvedExports = table.problems
    .filter((p) => p.kind === 'invalid' && p.publicName !== undefined && p.source !== undefined
      && !table.entries.some((e) => e.publicName === p.publicName))
    .map((p) => ({ id: p.publicName!, source: p.source!, ...(p.renamedTo ? { renamedTo: p.renamedTo } : {}) }));
  return canonicalReferences(SurfaceSnapshotSchema.parse({
    projectName: system.name,
    ...(projectId ? { projectId } : {}),
    ...(targetLanguage ? { targetLanguage } : {}),
    origin: 'generated',
    stateId: stateIdString(),
    generatedAt: new Date().toISOString(),
    interfaces: piped,
    types: closure,
    ...(exportedTypes.length
      ? { exportedTypes: exportedTypes.map(e => ({ id: e.publicName, type: closureIdOf(e), audience: e.audience ?? 'instance' })) }
      : {}),
    ...(unresolvedExports.length ? { unresolvedExports } : {}),
  }));
}

/**
 * The snapshot with every type reference inside it — parameter and return
 * types, the display signature, and every closure field — written in its
 * canonical form (surface_snapshot.canonicalTypeRef), never as the author
 * spelled it: restating a reference in another legal spelling changes no byte.
 */
function canonicalReferences(snapshot: SurfaceSnapshot): SurfaceSnapshot {
  const canon = (expr: string): string => canonicalTypeRef(snapshot, expr);
  return {
    ...snapshot,
    interfaces: snapshot.interfaces.map((entry) => ({
      ...entry,
      methods: entry.methods.map((m) => ({
        ...m,
        // Rebuilt from the structured params when it has them: a parameter's
        // NAME is never a type position, so one spelled like a type
        // (`order_id: order_id`) keeps its name.
        signature: m.params?.length
          ? `${m.name}(${m.params.map((p) => `${p.name}${p.optional ? '?' : ''}: ${canon(p.type)}`).join(', ')}): ${canon(m.returns)}`
          : canon(m.signature),
        returns: canon(m.returns),
        ...(m.params ? { params: m.params.map((p) => ({ ...p, type: canon(p.type) })) } : {}),
      })),
      // A guard's or capability's failure type: an own one canonical, a foreign one kept as written.
      ...(entry.guards ? { guards: entry.guards.map((g) => (g.failureType ? { ...g, failureType: canon(g.failureType) } : g)) } : {}),
      ...(entry.capabilities ? { capabilities: entry.capabilities.map((c) => (c.failureType ? { ...c, failureType: canon(c.failureType) } : c)) } : {}),
    })),
    types: snapshot.types.map((def) => ({
      ...def,
      fields: def.fields.map((f) => ({ ...f, type: canon(f.type) })),
      ...(def.params ? { params: def.params.map((p) => ({ ...p, type: canon(p.type) })) } : {}),
      ...(def.returns !== undefined ? { returns: canon(def.returns) } : {}),
      ...(def.methods ? { methods: def.methods.map((m) => ({ ...m, returns: canon(m.returns), ...(m.params ? { params: m.params.map((p) => ({ ...p, type: canon(p.type) })) } : {}) })) } : {}),
    })),
  };
}

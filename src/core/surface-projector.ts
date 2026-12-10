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
} from '../models/index.js';
import {
  loadSystemSpec,
  loadComponentSpecs,
  loadInterfaceSpecs,
  loadTypeSpecs,
  computeStateId,
  resolveProjectExports,
} from './adapters/surfaces-core.js';
import { boundProjectId, lastSegment } from './surfaces-shared.js';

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
function computeTypeClosure(entries: SurfaceContractEntry[], types: TypeSpec[], exported: TypeSpec[] = []): SurfaceTypeDef[] {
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
        ? { values: (t.values ?? []).map(v => ({ name: v.name, ...(v.description ? { description: v.description } : {}) })) }
        : {}),
      // A named scalar travels with the primitive it holds.
      ...(t.holds !== undefined ? { holds: t.holds } : {}),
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
    .map(({ signatureFrom: _source, previousNames: trace, ...method }) => ({
      ...method,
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

  // Step 9: exported types listed apart, and the closure over both.
  const exportedTypes = visible.filter(e => e.kind === 'type');
  const exportedSpecs = exportedTypes
    .map(e => types.find(t => t.id === e.typeDef && (t.subsystem ?? e.source) === e.source))
    .filter((t): t is TypeSpec => !!t);
  const closure = computeTypeClosure(entries, types, exportedSpecs);
  const closureIdOf = (e: ResolvedExport): string => {
    const spec = types.find(t => t.id === e.typeDef && (t.subsystem ?? e.source) === e.source);
    if (!spec) return String(e.typeDef);
    return closure.some(d => d.id === qualifiedTypeId(spec)) ? qualifiedTypeId(spec) : spec.id;
  };

  // Steps 10-12: the project's id, the StateId, and the stamp — with the
  // producer's targetLanguage, what a consumer in another language judges a
  // native-ABI library call against.
  const projectId = boundProjectId();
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
    interfaces: entries,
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

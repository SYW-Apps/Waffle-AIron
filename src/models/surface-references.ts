import { createHash } from 'crypto';
import { ownEntry } from './code-model.js';
import { SURFACE_AUDIENCES, type MethodSignature, type PortalAuth, type SurfaceCapability, type SurfaceContractEntry, type SurfaceGuard, type SurfaceSnapshot, type SurfaceTypeDef } from './specs.js';
import { extractTypeIdentifiers, matchTypeRef, methodTypeRefs, nameKey } from './type-references.js';
import { canonicalTypeText, isTypeVocabulary, parseTypeExpression, type TypeExpression } from './type-grammar.js';
import { canonicalize } from '../utils/canonical-json.js';

// ---------------------------------------------------------------------------
// Cross-tree references resolved against stored surface snapshots: the
// resolution verdict and the snapshot and contract-entry behaviour it is
// decided with.
// ---------------------------------------------------------------------------

/**
 * How a cross-tree reference fared against the stored surface snapshots
 * (surface_ref_resolution).
 *
 * `ambiguous` is a verdict of its own, not a kind of resolution: several
 * snapshots expose the name with different contracts and the reference does not
 * single one out, so no declared contract may judge the edge.
 */
export type SurfaceRefResolution =
  | { kind: 'resolved'; snapshot: SurfaceSnapshot; entry: SurfaceContractEntry }
  | { kind: 'ambiguous'; providers: string[] }
  | { kind: 'unresolved' };

/**
 * surface_snapshot.isProvidedBy — whether the named provider published this
 * snapshot. A snapshot's key is its projectName: the family surface is keyed by
 * the parent system name and a sibling's by `<systemName>::<subsystemId>`, so a
 * reference names a sibling by its subsystem id and the family surface or a
 * foreign import by its name.
 */
export function isProvidedBy(snapshot: Pick<SurfaceSnapshot, 'projectName'>, provider: string): boolean {
  return snapshot.projectName === provider || snapshot.projectName.split('::').pop() === provider;
}

/**
 * surface_contract_entry.sameContract — two entries carry the same contract
 * when they front the same component with the same methods and the same
 * dispatch table, so whichever of them judges an edge, the verdict is the same.
 * Snapshots carry a component's local name, so that is what identifies it.
 */
export function sameContract(a: SurfaceContractEntry, b: SurfaceContractEntry): boolean {
  return a.component.split('::').pop() === b.component.split('::').pop()
    && JSON.stringify(a.methods) === JSON.stringify(b.methods)
    && JSON.stringify(a.dispatch ?? []) === JSON.stringify(b.dispatch ?? []);
}

/**
 * surface_ref_resolution.ambiguityMessage — the message for an ambiguous
 * resolution: the subject clause leading up to the reference (e.g.
 * `Component "invoice-client" depends on`), the providers whose contracts
 * disagree, and the remedy. Every rule that resolves references reports it under
 * SURFACE_REF_AMBIGUOUS itself, so the finding reads the same on every kind of
 * edge.
 */
export function ambiguityMessage(resolution: SurfaceRefResolution, subject: string, ref: string): string {
  const providers = resolution.kind === 'ambiguous' ? resolution.providers : [];
  const local = ref.split('::').filter(seg => seg && seg !== 'super').pop() ?? ref;
  return `${subject} cross-tree component "${ref}", which the surface snapshots of ${providers.map((p) => `"${p}"`).join(', ')} expose with different contracts — the reference matches more than one declared contract, so none of them can judge it. Name the provider it means (super::<provider>::${local}), or remove the snapshot that no longer applies.`;
}

// ---------------------------------------------------------------------------
// Pinned-external digests: what a lock records, and what a status compares.
// ---------------------------------------------------------------------------

function sha256(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

/** An identifier inside a type expression: a name, optionally qualified by `::` or `.` segments. */
const TYPE_IDENTIFIER = /(?:::)?[A-Za-z0-9_][A-Za-z0-9_-]*(?:(?:::|\.)[A-Za-z0-9_][A-Za-z0-9_-]*)*/g;

/** The closure type one identifier names, compared by nameKey; the one exact key match when several suffix-match. */
function closureTypeOf(snapshot: SurfaceSnapshot, identifier: string): SurfaceTypeDef | undefined {
  const segments = identifier.replace(/^::/, '').split(/::|\./).filter(Boolean);
  const own = new Set([snapshot.projectId, snapshot.projectName].filter((s): s is string => !!s).map(nameKey));
  // A prefix naming this snapshot's own project is its own spelling of a local name.
  const local = segments.length > 1 && own.has(nameKey(segments[0])) ? segments.slice(1) : segments;
  const ref = local.join('::');
  const matches = snapshot.types.filter((def) => matchTypeRef(ref, def.id));
  if (matches.length === 1) return matches[0];
  const exact = matches.find((def) => nameKey(def.id) === nameKey(ref));
  if (exact || matches.length > 0) return exact;
  // `orders.order`: a subsystem-qualified spelling of a local record the
  // closure holds unqualified (the projector qualifies an id only when two
  // subsystems share it). A `::` spelling names another project — never this.
  if (local.length === 2 && !identifier.includes('::')) {
    const unqualified = snapshot.types.filter((def) => !def.id.includes('::') && !def.id.includes('.') && nameKey(def.id) === nameKey(local[1]));
    if (unqualified.length === 1) return unqualified[0];
  }
  return undefined;
}

/** The expression with every named reference rewritten through `rename`, the structure kept. */
function renamedRefs(expr: TypeExpression, rename: (name: string) => string): TypeExpression {
  const args = expr.args.map((a) => renamedRefs(a, rename));
  return expr.form === 'named' || expr.form === 'applied' ? { ...expr, name: rename(expr.name!), args } : { ...expr, args };
}

/**
 * surface_snapshot.canonicalTypeRef — a type expression rewritten into the one
 * spelling a digest may see: parsed under the type grammar and answered as its
 * canonical text, so an alias and its canonical spelling digest alike, with
 * every named reference rewritten in place — an identifier naming a type of
 * this snapshot's closure (bare, or prefixed with this snapshot's own project
 * id, compared by nameKey) becomes that type's id; anything else — another
 * project's name, which a snapshot cannot resolve on its own — is kept as
 * written. A text that does not parse (a prose signature) is kept as written,
 * identifier by identifier, as before the grammar: wairon's own vocabulary
 * lower-cased, closure types by id. Pure: the snapshot is the whole input.
 */
export function canonicalTypeRef(snapshot: SurfaceSnapshot, typeExpr: string): string {
  const rename = (identifier: string): string => closureTypeOf(snapshot, identifier)?.id ?? identifier;
  const parse = parseTypeExpression(typeExpr, 'returns');
  if (parse.expression) return canonicalTypeText(renamedRefs(parse.expression, rename));
  return typeExpr.replace(TYPE_IDENTIFIER, (identifier) => {
    if (!/[A-Za-z]/.test(identifier)) return identifier;
    if (isTypeVocabulary(identifier)) return identifier.toLowerCase();
    return rename(identifier);
  });
}

/**
 * A type definition's shape: what a caller depends on, never its prose; every
 * field type canonical. An enum's shape is its kind and its value names in
 * declared order, so adding, removing or reordering a value moves it. A
 * named scalar's shape is its kind and the primitive it holds.
 */
function typeShape(snapshot: SurfaceSnapshot, def: SurfaceTypeDef): unknown {
  return {
    id: def.id,
    kind: def.kind,
    fields: sortedBy(def.fields, (f) => f.name)
      .map((f) => ({
        name: f.name,
        type: canonicalTypeRef(snapshot, f.type),
        optional: f.optional === true,
        // On a kinded type, the kinds that carry the field (a set: order never moves the digest).
        ...(f.when && f.when.length > 0 ? { when: [...f.when].sort() } : {}),
      })),
    ...(def.discriminator !== undefined ? { discriminator: def.discriminator } : {}),
    // A signature's shape: its params' types and optionality in order (never their names, as a method's), and its returns.
    ...(def.kind === 'signature'
      ? {
        params: (def.params ?? []).map((p) => ({ type: canonicalTypeRef(snapshot, p.type), optional: p.optional === true })),
        returns: canonicalTypeRef(snapshot, def.returns ?? 'unknown'),
      }
      : {}),
    // An enum value's wire spelling joins its name when it states one; a value without one hashes as before.
    ...(def.kind === 'enum' ? { values: (def.values ?? []).map((v) => (v.wire !== undefined ? { name: v.name, wire: v.wire } : v.name)) } : {}),
    ...(def.holds !== undefined ? { holds: canonicalTypeRef(snapshot, def.holds) } : {}),
    ...(def.wire !== undefined && wireShape(def.wire) !== undefined ? { wire: wireShape(def.wire) } : {}),
  };
}

/** A wire format as a digest reads it: every stated part but its example; none when the example was all it stated. */
function wireShape(wire: NonNullable<SurfaceTypeDef['wire']>): Record<string, unknown> | undefined {
  const { example: _example, ...shape } = wire;
  return Object.keys(shape).length > 0 ? shape : undefined;
}

/** Every type expression a closure type names: its fields', and a signature's params' and returns. */
function typeDefExprs(def: SurfaceTypeDef): string[] {
  return [
    ...def.fields.map((f) => f.type),
    ...(def.params ?? []).map((p) => p.type),
    ...(def.returns !== undefined ? [def.returns] : []),
  ];
}

/**
 * The shapes of every closure type the given type expressions name,
 * transitively, sorted by id — found by CANONICAL id, never by the suffix
 * match, so a reference re-spelled inside the producer finds the same type.
 */
function closureShapes(snapshot: SurfaceSnapshot, exprs: string[]): unknown[] {
  const byId = new Map(snapshot.types.map((def) => [def.id, def] as const));
  const seen = new Map<string, SurfaceTypeDef>();
  const queue = exprs.flatMap((expr) => extractTypeIdentifiers(canonicalTypeRef(snapshot, expr)));
  while (queue.length) {
    const def = byId.get(queue.shift()!);
    if (!def || seen.has(def.id)) continue;
    seen.set(def.id, def);
    for (const expr of typeDefExprs(def)) queue.push(...extractTypeIdentifiers(canonicalTypeRef(snapshot, expr)));
  }
  return [...seen.keys()].sort().map((id) => typeShape(snapshot, seen.get(id)!));
}

/** A method's signature as a caller depends on it: parameter types and optionality in order, never their names; every type canonical. */
function methodShape(snapshot: SurfaceSnapshot, method: MethodSignature): unknown {
  return {
    name: method.name,
    params: method.params && method.params.length > 0
      ? method.params.map((p) => ({ type: canonicalTypeRef(snapshot, p.type), optional: p.optional === true }))
      : canonicalTypeRef(snapshot, method.signature),
    returns: canonicalTypeRef(snapshot, method.returns),
    // The deadline policy is the method's shape; an absent deadline reads as none and hashes as before.
    ...(deadlinePolicy(method) !== 'none' ? { deadline: deadlinePolicy(method) } : {}),
  };
}

/** A method's deadline policy, an absent deadline read as none. */
function deadlinePolicy(method: MethodSignature): string {
  return method.deadline?.policy ?? 'none';
}

/** A copy sorted by a key. */
function sortedBy<T>(list: readonly T[], key: (t: T) => string): T[] {
  return [...list].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/**
 * surface_snapshot.contentDigest — sha256 over the snapshot's canonical
 * CONTRACT, never over how its references are spelled: the public names with
 * each entry's stereotype, transport, auth kind, dispatch bindings and method
 * shapes, the exported types and the closure's type shapes — every type
 * expression passed through canonicalTypeRef, every list in a fixed order —
 * with provenance (stateId, generatedAt, origin) and prose (descriptions,
 * groups, display names) left out. Re-pinning an unchanged contract never
 * moves it. The lock's `digest`, and what EXTERNAL_DRIFTED compares.
 */
export function contentDigest(snapshot: SurfaceSnapshot): string {
  const contract = {
    interfaces: sortedBy(snapshot.interfaces, (e) => e.id).map((e) => ({
      id: e.id,
      componentType: e.componentType ?? null,
      type: e.type,
      auth: e.auth?.scheme ?? null,
      dispatch: sortedBy(e.dispatch ?? [], (b) => `${b.capability} ${b.method}`).map((b) => ({ capability: b.capability, method: b.method })),
      methods: sortedBy(e.methods, (m) => m.name).map((m) => methodShape(snapshot, m)),
    })),
    exportedTypes: sortedBy(snapshot.exportedTypes ?? [], (t) => t.id).map((t) => ({ id: t.id, type: t.type })),
    types: sortedBy(snapshot.types, (t) => t.id).map((t) => typeShape(snapshot, t)),
  };
  return sha256(canonicalize(contract));
}

/** A value as a fact compares it: its canonical JSON, or '' when absent. */
function factValue(value: unknown): string {
  return value === undefined || value === null ? '' : canonicalize(value);
}

// ---------------------------------------------------------------------------
// The request pipeline as a pin carries it: guards, verb security, failure
// mapping, scopes, capabilities and deadline limits — carried facts, never
// digested, so carriedFactChanges and surfaceChanges read them here.
// ---------------------------------------------------------------------------

/** The verbs and dispatch capabilities of an entry, verbs first. */
function pipelineNames(entry: SurfaceContractEntry): string[] {
  return [...entry.methods.map((m) => m.name), ...(entry.dispatch ?? []).map((d) => d.capability)];
}

/** The schemes that secure a verb or capability: its guards' (verbSecurity), else the entry's auth. */
function securityOf(entry: SurfaceContractEntry, name: string): PortalAuth[] {
  return ownEntry(entry.verbSecurity, name) ?? (entry.auth ? [entry.auth] : []);
}

/** Schemes as a fact compares them: each scheme with its token audience. */
function schemesFact(schemes: readonly PortalAuth[]): unknown {
  return schemes.map((s) => ({ scheme: s.scheme, tokenAudience: s.tokenAudience ?? null }));
}

/** Schemes as a changelog shows them: `apiKey and openIdConnect`, or `nothing`. */
function shownSchemes(schemes: readonly PortalAuth[]): string {
  const named = schemes.filter((s) => s.scheme !== 'none').map((s) => s.scheme);
  return named.length ? named.join(' and ') : 'nothing';
}

/** A guard as a pin names it: its component's local name and its method. */
function guardKey(guard: SurfaceGuard): string {
  return `${guard.component.split('::').pop()}.${guard.method}`;
}

/** The guards that run for a verb or capability, in pipeline order. */
function guardsRunningFor(entry: SurfaceContractEntry, name: string): string[] {
  return (entry.guards ?? []).filter((g) => !g.verbs || g.verbs.length === 0 || g.verbs.includes(name)).map(guardKey);
}

/** A failure type reference's local name. */
function localName(ref: string): string {
  const at = ref.lastIndexOf('::');
  return at === -1 ? ref : ref.slice(at + 2);
}

/**
 * Whether two carried failure type references name the same type: by producer
 * and local name when BOTH carry a failureProducer (an alias respelling of one
 * producer is no change), else as written.
 */
function sameFailureType(a: Pick<SurfaceGuard, 'failureType' | 'failureProducer'>, b: Pick<SurfaceGuard, 'failureType' | 'failureProducer'>): boolean {
  if (a.failureProducer && b.failureProducer && a.failureType && b.failureType) {
    return a.failureProducer === b.failureProducer && localName(a.failureType) === localName(b.failureType);
  }
  return (a.failureType ?? '') === (b.failureType ?? '');
}

/** A failure type reference as a changelog shows it, its producer named when it carries one. */
function shownFailureType(f: Pick<SurfaceGuard, 'failureType' | 'failureProducer'>, withProducer: boolean): string {
  if (!f.failureType) return 'no failure type';
  return withProducer && f.failureProducer ? `${f.failureType} from project ${f.failureProducer}` : f.failureType;
}

/** The status each failure code of an entry's mapping answers. */
function statusByCode(entry: SurfaceContractEntry): Map<string, string> {
  return new Map((entry.errors ?? []).map((e) => [e.code, e.status] as const));
}

/** The keys both lists hold, in the first list's order. */
function common<T>(a: readonly T[], b: readonly T[]): T[] {
  return a.filter((x) => b.includes(x));
}

/** The pipeline facts of one entry a pinned snapshot holds differently from the live one, each named where it sits. */
function pipelineFactChanges(pinned: SurfaceContractEntry, live: SurfaceContractEntry): string[] {
  const id = pinned.id;
  const changes: string[] = [];
  const differs = (label: string, a: unknown, b: unknown): void => {
    if (factValue(a) !== factValue(b)) changes.push(label);
  };
  differs(`token audience of ${id}`, pinned.auth?.tokenAudience, live.auth?.tokenAudience);
  for (const name of common(pipelineNames(pinned), pipelineNames(live))) {
    differs(`security of ${id}.${name}`, schemesFact(securityOf(pinned, name)), schemesFact(securityOf(live, name)));
    differs(`guards of ${id}.${name}`, guardsRunningFor(pinned, name), guardsRunningFor(live, name));
  }
  const pinnedGuards = (pinned.guards ?? []).map(guardKey);
  const liveGuards = (live.guards ?? []).map(guardKey);
  differs(`guard order of ${id}`, common(pinnedGuards, liveGuards), common(liveGuards, pinnedGuards));
  for (const key of common(pinnedGuards, liveGuards)) {
    const a = (pinned.guards ?? []).find((g) => guardKey(g) === key)!;
    const b = (live.guards ?? []).find((g) => guardKey(g) === key)!;
    differs(`scheme of guard ${id}:${key}`, a.auth ? schemesFact([a.auth]) : undefined, b.auth ? schemesFact([b.auth]) : undefined);
    if (!sameFailureType(a, b)) changes.push(`failure type of guard ${id}:${key} (${shownFailureType(a, true)} → ${shownFailureType(b, true)})`);
    differs(`failure values of guard ${id}:${key}`, a.failures, b.failures);
  }
  const was = statusByCode(pinned);
  const now = statusByCode(live);
  for (const code of new Set([...was.keys(), ...now.keys()])) {
    if (was.get(code) !== now.get(code)) changes.push(`failure mapping of ${id}.${code} (${was.get(code) ?? 'unmapped'} → ${now.get(code) ?? 'unmapped'})`);
  }
  changes.push(...capabilityFactChanges(pinned, live));
  return changes;
}

/** The capability facts of one entry a pinned snapshot holds differently: scopes, failure type and values, dispatching verbs. */
function capabilityFactChanges(pinned: SurfaceContractEntry, live: SurfaceContractEntry): string[] {
  const changes: string[] = [];
  const at = (capability: string): string => `capability ${pinned.id}:${capability}`;
  for (const binding of pinned.dispatch ?? []) {
    const nowBinding = live.dispatch?.find((b) => b.capability === binding.capability);
    if (!nowBinding) continue;
    if (factValue(binding.scopes ?? []) !== factValue(nowBinding.scopes ?? [])) changes.push(`scopes of ${at(binding.capability)}`);
  }
  for (const cap of pinned.capabilities ?? []) {
    const now = live.capabilities?.find((c) => c.capability === cap.capability);
    if (!now) continue;
    if (!sameFailureType(cap, now)) changes.push(`failure type of ${at(cap.capability)} (${shownFailureType(cap, true)} → ${shownFailureType(now, true)})`);
    if (factValue(cap.failures) !== factValue(now.failures)) changes.push(`failure values of ${at(cap.capability)}`);
    if (factValue(cap.dispatchedBy) !== factValue(now.dispatchedBy)) changes.push(`dispatching verbs of ${at(cap.capability)}`);
  }
  return changes;
}

/** One changelog row on an entry: its member when it sits on a verb, and what changed. */
interface PipelineRow {
  member?: string;
  detail: string;
}

/** Scopes added and removed between two lists, as rows a client acts on. */
function scopeRows(subject: string, was: readonly string[] | undefined, now: readonly string[] | undefined, member?: string): PipelineRow[] {
  const before = was ?? [];
  const after = now ?? [];
  return [
    ...after.filter((s) => !before.includes(s)).map((s) => ({ ...(member ? { member } : {}), detail: `${subject} now requires scope "${s}"` })),
    ...before.filter((s) => !after.includes(s)).map((s) => ({ ...(member ? { member } : {}), detail: `${subject} no longer requires scope "${s}"` })),
  ];
}

/** A deadline policy move, worded for a client: must now pass one, may pass one, or passes one no longer. */
function deadlinePolicyRow(name: string, was: MethodSignature, now: MethodSignature): string | null {
  const before = deadlinePolicy(was);
  const after = deadlinePolicy(now);
  if (before === after) return null;
  if (after === 'required') return `${name} now requires a deadline (was ${before})`;
  if (after === 'optional') return `${name} now takes an optional deadline (was ${before})`;
  return `${name} no longer takes a deadline (was ${before})`;
}

/** The method-level pipeline rows: scopes and the deadline limit (the policy is judged with the signature). */
function methodPipelineRows(was: MethodSignature, now: MethodSignature): PipelineRow[] {
  const rows = scopeRows(now.name, was.scopes, now.scopes, now.name);
  const limitWas = was.deadline?.limit;
  const limitNow = now.deadline?.limit;
  if ((limitWas ?? '') !== (limitNow ?? '')) {
    rows.push({ member: now.name, detail: `deadline limit of ${now.name} is now ${limitNow ?? 'none'} instead of ${limitWas ?? 'none'}` });
  }
  return rows;
}

/** A verb or capability as a row names it. */
function shownName(entry: SurfaceContractEntry, name: string): string {
  return entry.methods.some((m) => m.name === name) ? name : `capability "${name}"`;
}

/** Which names of an entry a guard runs for. */
function coveredBy(guard: SurfaceGuard, names: readonly string[]): string[] {
  return names.filter((n) => !guard.verbs || guard.verbs.length === 0 || guard.verbs.includes(n));
}

/** Rows for guards added, removed, narrowed, widened, reordered and re-schemed. */
function guardRows(before: SurfaceContractEntry, after: SurfaceContractEntry): PipelineRow[] {
  const rows: PipelineRow[] = [];
  const names = [...new Set([...pipelineNames(before), ...pipelineNames(after)])];
  const was = (before.guards ?? []).map(guardKey);
  const now = (after.guards ?? []).map(guardKey);
  for (const g of after.guards ?? []) {
    const key = guardKey(g);
    if (!was.includes(key)) {
      rows.push({ detail: `guard ${key} added to the pipeline (runs before ${g.verbs?.length ? g.verbs.join(', ') : 'every verb'})` });
      continue;
    }
    const old = (before.guards ?? []).find((x) => guardKey(x) === key)!;
    const a = coveredBy(old, names);
    const b = coveredBy(g, names);
    for (const n of b.filter((x) => !a.includes(x))) rows.push({ detail: `guard ${key} now runs before ${shownName(after, n)}` });
    for (const n of a.filter((x) => !b.includes(x))) rows.push({ detail: `guard ${key} no longer runs before ${shownName(before, n)}` });
    if ((old.auth?.scheme ?? 'none') !== (g.auth?.scheme ?? 'none')) rows.push({ detail: `guard ${key} now authenticates by ${g.auth?.scheme ?? 'nothing'} (was ${old.auth?.scheme ?? 'nothing'})` });
    else if (g.auth && (old.auth?.tokenAudience ?? '') !== (g.auth.tokenAudience ?? '')) rows.push({ detail: `guard ${key} ${g.auth.scheme} token audience is now "${g.auth.tokenAudience ?? 'none'}" (was "${old.auth?.tokenAudience ?? 'none'}")` });
    if (!sameFailureType(old, g)) rows.push({ detail: `guard ${key} now fails with ${failureMove(old, g)}` });
  }
  for (const key of was.filter((k) => !now.includes(k))) rows.push({ detail: `guard ${key} removed from the pipeline` });
  if (factValue(common(was, now)) !== factValue(common(now, was))) rows.push({ detail: `guards reordered: ${now.join(', ')}` });
  return rows;
}

/** A failure type that moved, as `new (was old)`, naming both producers when the local name stayed. */
function failureMove(was: Pick<SurfaceGuard, 'failureType' | 'failureProducer'>, now: Pick<SurfaceGuard, 'failureType' | 'failureProducer'>): string {
  const producers = !!(was.failureProducer && now.failureProducer && was.failureType && now.failureType);
  if (producers && localName(was.failureType!) === localName(now.failureType!)) {
    return `${now.failureType} from project ${now.failureProducer} (was from ${was.failureProducer})`;
  }
  return `${shownFailureType(now, producers)} (was ${shownFailureType(was, producers)})`;
}

/** Rows for each verb's and capability's security that moved, and the entry's own token audience. */
function securityRows(before: SurfaceContractEntry, after: SurfaceContractEntry): PipelineRow[] {
  const rows: PipelineRow[] = [];
  if (after.auth && before.auth?.scheme === after.auth.scheme && (before.auth.tokenAudience ?? '') !== (after.auth.tokenAudience ?? '')) {
    rows.push({ detail: `${after.auth.scheme} token audience is now "${after.auth.tokenAudience ?? 'none'}" (was "${before.auth.tokenAudience ?? 'none'}")` });
  }
  for (const name of common(pipelineNames(after), pipelineNames(before))) {
    const a = shownSchemes(securityOf(before, name));
    const b = shownSchemes(securityOf(after, name));
    const verb = after.methods.some((m) => m.name === name);
    if (a !== b) rows.push({ ...(verb ? { member: name } : {}), detail: `${shownName(after, name)} is now secured by ${b} instead of ${a}` });
  }
  return rows;
}

/** Rows for each failure code whose mapped status moved, was added or was removed. */
function mappingRows(before: SurfaceContractEntry, after: SurfaceContractEntry): PipelineRow[] {
  const was = statusByCode(before);
  const now = statusByCode(after);
  const rows: PipelineRow[] = [];
  for (const code of new Set([...was.keys(), ...now.keys()])) {
    const a = was.get(code);
    const b = now.get(code);
    if (a === b) continue;
    rows.push({ detail: a === undefined ? `${code} now answers ${b} (was unmapped)` : b === undefined ? `${code} is no longer mapped (was ${a})` : `${code} now answers ${b} instead of ${a}` });
  }
  return rows;
}

/** Rows for each capability's scopes, failure type and dispatching verbs. */
function capabilityRows(before: SurfaceContractEntry, after: SurfaceContractEntry): PipelineRow[] {
  const rows: PipelineRow[] = [];
  for (const binding of after.dispatch ?? []) {
    const old = before.dispatch?.find((b) => b.capability === binding.capability);
    if (old) rows.push(...scopeRows(`capability "${binding.capability}"`, old.scopes, binding.scopes));
  }
  for (const cap of after.capabilities ?? []) {
    const old = before.capabilities?.find((c) => c.capability === cap.capability);
    if (!old) continue;
    if (!sameFailureType(old, cap)) rows.push({ detail: `capability "${cap.capability}" now fails with ${failureMove(old, cap)}` });
    if (factValue(old.dispatchedBy) !== factValue(cap.dispatchedBy)) {
      const shown = (c: SurfaceCapability): string => (c.dispatchedBy?.length ? c.dispatchedBy.join(', ') : 'every verb');
      rows.push({ detail: `capability "${cap.capability}" now dispatched by ${shown(cap)} (was ${shown(old)})` });
    }
  }
  return rows;
}

/** A snapshot with one method's deadline read back to another's: the shape a policy row leaves to the signature judgement. */
function withDeadlineOf(snapshot: SurfaceSnapshot, entryIndex: number, methodIndex: number, source: MethodSignature): SurfaceSnapshot {
  return {
    ...snapshot,
    interfaces: snapshot.interfaces.map((e, i) => (i !== entryIndex ? e : {
      ...e,
      methods: e.methods.map((m, j) => {
        if (j !== methodIndex) return m;
        const { deadline: _deadline, ...rest } = m;
        return source.deadline ? { ...rest, deadline: source.deadline } : rest;
      }),
    })),
  };
}

/** Every pipeline row of an entry kept between two snapshots, beside its methods' own. */
function pipelineRows(before: SurfaceContractEntry, after: SurfaceContractEntry): PipelineRow[] {
  return [...guardRows(before, after), ...securityRows(before, after), ...mappingRows(before, after), ...capabilityRows(before, after)];
}

/** A failure type's values as a snapshot's closure holds them: an enum's, or a kinded type's discriminator enum's. */
function closureFailureValues(snapshot: SurfaceSnapshot, def: SurfaceTypeDef): string[] | undefined {
  if (def.kind === 'enum') return (def.values ?? []).map((v) => v.name);
  const field = def.discriminator ? def.fields.find((f) => f.name === def.discriminator) : undefined;
  const ids = field ? extractTypeIdentifiers(canonicalTypeRef(snapshot, field.type)) : [];
  const enumDef = snapshot.types.find((t) => ids.includes(t.id) && t.kind === 'enum');
  return enumDef ? (enumDef.values ?? []).map((v) => v.name) : undefined;
}

/**
 * Rows for an own guard or capability failure type no exported type's or
 * method's row names: a value gained or lost, or another change of its shape —
 * so a content digest a guard-only closure type moved always has a row.
 * Judged with the traced renames undone.
 */
function ownFailureTypeRows(newer: SurfaceSnapshot, undone: SurfaceSnapshot, older: SurfaceSnapshot): { name: string; detail: string }[] {
  const exported = new Set([...(newer.exportedTypes ?? []), ...(older.exportedTypes ?? [])].map((t) => t.type));
  const reached = new Set([
    ...newer.interfaces.flatMap((e) => e.methods.flatMap((m) => closureIds(newer, m))),
    ...older.interfaces.flatMap((e) => e.methods.flatMap((m) => closureIds(older, m))),
  ]);
  const rows: { name: string; detail: string }[] = [];
  const said = new Set<string>();
  for (const entry of newer.interfaces) {
    const carriers = [...(entry.guards ?? []), ...(entry.capabilities ?? [])];
    for (const carrier of carriers) {
      const id = carrier.failureType;
      if (!id || carrier.failureProducer || said.has(id) || exported.has(id) || reached.has(id)) continue;
      const index = newer.types.findIndex((d) => d.id === id);
      if (index === -1) continue;
      const was = older.types.find((d) => d.id === undone.types[index].id);
      said.add(id);
      // A type the older closure did not hold moved the digest by arriving: say so.
      if (!was) {
        rows.push({ name: entry.id, detail: `failure type ${id} added to the closure` });
        continue;
      }
      const now = undone.types[index];
      const a = closureFailureValues(older, was) ?? [];
      const b = closureFailureValues(undone, now) ?? [];
      const moved = [...b.filter((v) => !a.includes(v)).map((v) => `failure type ${id} gained value ${v}`), ...a.filter((v) => !b.includes(v)).map((v) => `failure type ${id} lost value ${v}`)];
      if (moved.length === 0 && canonicalize(closureShapes(older, [was.id])) !== canonicalize(closureShapes(undone, [now.id]))) moved.push(`failure type ${id} changed shape`);
      for (const detail of moved) rows.push({ name: entry.id, detail });
    }
  }
  // An own failure type the newer closure no longer holds moved the digest by leaving.
  const left = new Set<string>();
  for (const entry of older.interfaces) {
    for (const carrier of [...(entry.guards ?? []), ...(entry.capabilities ?? [])]) {
      const id = carrier.failureType;
      if (!id || carrier.failureProducer || left.has(id) || exported.has(id) || reached.has(id)) continue;
      if (!older.types.some((d) => d.id === id) || undone.types.some((d) => d.id === id)) continue;
      left.add(id);
      rows.push({ name: entry.id, detail: `failure type ${id} left the closure` });
    }
  }
  return rows;
}

/**
 * surface_snapshot.carriedFactChanges — the carried facts a pinned snapshot
 * holds differently from the live one, each named where it sits: per public
 * entry its export kind, transport, abi, role, stereotype, basePath, auth
 * scheme and rename trace, per contract method its effect and rename trace,
 * per type its rename trace, the producer's id and targetLanguage, and the
 * names it declares but no longer resolves. Facts no digest reads, which the
 * rules judge from a pin (LANGUAGE_BRIDGE_MISSING reads the abi), so a pin
 * whose content digest is unchanged can still be stale. Prose and provenance
 * are never a fact. Empty when the snapshot says what the producer says now.
 */
export function carriedFactChanges(pinned: SurfaceSnapshot, live: SurfaceSnapshot): string[] {
  const changes: string[] = [];
  const differs = (label: string, a: unknown, b: unknown): void => {
    if (factValue(a) !== factValue(b)) changes.push(label);
  };
  differs("the producer's id", pinned.projectId, live.projectId);
  differs('targetLanguage', pinned.targetLanguage, live.targetLanguage);
  const liveEntries = new Map(live.interfaces.map((e) => [e.id, e] as const));
  for (const entry of pinned.interfaces) {
    const now = liveEntries.get(entry.id);
    // A name gone from the live table is a used-name verdict (removed or renamed), never a carried fact.
    if (!now) continue;
    differs(`export kind of ${entry.id}`, entry.type, now.type);
    differs(`transport of ${entry.id}`, entry.transport, now.transport);
    differs(`abi of ${entry.id}`, entry.abi, now.abi);
    differs(`role of ${entry.id}`, entry.role, now.role);
    differs(`stereotype of ${entry.id}`, entry.componentType, now.componentType);
    differs(`basePath of ${entry.id}`, entry.basePath, now.basePath);
    differs(`auth of ${entry.id}`, entry.auth?.scheme, now.auth?.scheme);
    differs(`rename trace of ${entry.id}`, entry.formerly, now.formerly);
    // The request pipeline: guards, verb and capability security, failure mapping, capabilities.
    changes.push(...pipelineFactChanges(entry, now));
    const liveMethods = new Map(now.methods.map((m) => [m.name, m] as const));
    for (const method of entry.methods) {
      const nowMethod = liveMethods.get(method.name);
      if (!nowMethod) continue;
      differs(`effect of ${entry.id}.${method.name}`, method.effect, nowMethod.effect);
      differs(`scopes of ${entry.id}.${method.name}`, method.scopes?.length ? method.scopes : undefined, nowMethod.scopes?.length ? nowMethod.scopes : undefined);
      // The policy is digested; the limit under it only carried, so a moved limit is named with where it went.
      if ((method.deadline?.limit ?? '') !== (nowMethod.deadline?.limit ?? '')) {
        changes.push(`deadline limit of ${entry.id}.${method.name} (${method.deadline?.limit ?? 'none'} → ${nowMethod.deadline?.limit ?? 'none'})`);
      }
      // The wire endpoint a hand-written client spells: no digest reads it, so
      // a moved route is a carried fact, named with where it went. A pin that
      // recorded no endpoint (an older pin, or a verb bound since) moves nothing.
      if (method.endpoint && factValue(method.endpoint) !== factValue(nowMethod.endpoint)) {
        changes.push(`endpoint of ${entry.id}.${method.name} (${shownEndpoint(method.endpoint)} → ${shownEndpoint(nowMethod.endpoint)})`);
      }
      differs(`rename trace of ${entry.id}.${method.name}`, method.formerly, nowMethod.formerly);
      // A parameter's name is no part of a signature digest, so a rename never
      // breaks a caller — but the pin still spells the old name: named with
      // the new one, as a renamed method is.
      for (const r of paramRenames(method, nowMethod)) {
        changes.push(`parameter "${r.from}" of ${entry.id}.${method.name} (renamed to "${r.to}")`);
      }
    }
  }
  const liveTypes = new Map(live.types.map((t) => [t.id, t] as const));
  for (const def of pinned.types) {
    const now = liveTypes.get(def.id);
    if (!now) continue;
    differs(`rename trace of ${def.id}`, def.formerly, now.formerly);
    for (const r of fieldRenames(def, now)) changes.push(`field "${r.from}" of ${def.id} (renamed to "${r.to}")`);
    // A type's own methods are carried for bindings, never digested: a change is a stale pin.
    const methods = (d: SurfaceTypeDef): unknown => (d.methods ?? []).map((m) => ({ name: m.name, params: (m.params ?? []).map((p) => ({ type: p.type, optional: p.optional === true })), returns: m.returns }));
    differs(`methods of ${def.id}`, def.methods?.length ? methods(def) : undefined, now.methods?.length ? methods(now) : undefined);
  }
  const unresolved = (snapshot: SurfaceSnapshot): unknown => [...(snapshot.unresolvedExports ?? [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  differs('the unresolved re-exports', unresolved(pinned), unresolved(live));
  return changes;
}

/**
 * surface_snapshot.memberDigest — sha256 over one used member of one public
 * name, canonicalized so only what a caller depends on moves it: a contract
 * method's signature, a capability's binding and bound method, or an exported
 * type's shape, each followed by the shapes of every type in its transitive
 * closure. Null when the name or the member is not in the snapshot — a
 * removed member, never a pass.
 */
export function memberDigest(snapshot: SurfaceSnapshot, publicName: string, member: string): string | null {
  if (member === 'type') {
    const exported = snapshot.exportedTypes?.find((t) => t.id === publicName);
    if (!exported) return null;
    const def = snapshot.types.find((t) => t.id === exported.type);
    if (!def) return null;
    return sha256(canonicalize({ type: typeShape(snapshot, def), closure: closureShapes(snapshot, [def.id]) }));
  }
  const entry = snapshot.interfaces.find((e) => e.id === publicName);
  if (!entry) return null;
  if (member.startsWith('capability:')) {
    const binding = entry.dispatch?.find((b) => b.capability === member.slice('capability:'.length));
    if (!binding) return null;
    const bound = entry.methods.find((m) => m.name === binding.method);
    return sha256(canonicalize({
      binding: { capability: binding.capability, method: binding.method },
      method: bound ? methodShape(snapshot, bound) : null,
      closure: bound ? closureShapes(snapshot, methodTypeRefs(bound)) : [],
    }));
  }
  const method = entry.methods.find((m) => m.name === member);
  if (!method) return null;
  return sha256(canonicalize({ method: methodShape(snapshot, method), closure: closureShapes(snapshot, methodTypeRefs(method)) }));
}

/** What moved on one public name (or one of its members) between two snapshots of one producer's surface. */
export type SurfaceChangeKind = 'added' | 'removed' | 'renamed' | 'changed';

/**
 * surface_change — one entry of a public-surface changelog: a public name (and
 * the member, for a contract method) that was added, removed, renamed (from
 * the former name the rename trace records) or changed in signature, with a
 * one-line reading. What a producer writes release notes from.
 */
export interface SurfaceChange {
  kind: SurfaceChangeKind;
  /** The public name, as the newer surface spells it (the older one for a removal). */
  name: string;
  /** The contract method, for a change inside a contract; absent for the name as a whole. */
  member?: string;
  /** The former name a rename was traced from. */
  from?: string;
  /** What changed, said in one line. */
  detail: string;
}

/** A contract method's signature as a changelog shows it. */
function shownSignature(method: MethodSignature): string {
  // Structured params are read as they are: each parameter under its own
  // name, never a prose signature whose names a canonicalizer may have
  // mistaken for types (`order_id: order_id`).
  const derived = `${method.name}(${(method.params ?? []).map((p) => `${p.name}${p.optional ? '?' : ''}: ${p.type}`).join(', ')}): ${method.returns}`;
  return (method.params?.length ? derived : method.signature) || derived;
}

/** The facts of a contract entry a consumer's pin carries beside its digests, as (label, before, after). */
function entryFacts(before: SurfaceContractEntry, after: SurfaceContractEntry): [string, unknown, unknown][] {
  return [
    ['export kind', before.type, after.type],
    ['transport', before.transport, after.transport],
    ['abi', before.abi, after.abi],
    ['role', before.role, after.role],
    ['stereotype', before.componentType, after.componentType],
    ['basePath', before.basePath, after.basePath],
    ['auth', before.auth?.scheme, after.auth?.scheme],
  ];
}

/** One name a rename trace carries forward: the former name and the current one. */
export interface TracedRename {
  from: string;
  to: string;
}

/**
 * surface_snapshot.fieldRenames — the fields of one type renamed between an
 * older and a newer definition of it, per the newer one's rename trace
 * (`formerly`): a field the older definition had that the newer lacks, which a
 * newer field's trace names. Pure.
 */
export function fieldRenames(was: SurfaceTypeDef, now: SurfaceTypeDef): TracedRename[] {
  return tracedRenames(was.fields, now.fields, (f) => f.formerly);
}

/**
 * The parameters of one contract method renamed between two snapshots of it,
 * per the newer method's parameter rename trace (`previousNames`). Pure.
 */
function paramRenames(was: MethodSignature, now: MethodSignature): TracedRename[] {
  return tracedRenames(was.params ?? [], now.params ?? [], (p) => p.previousNames);
}

/** The names `now` carries forward from `was` by its trace: each old name gone from `now` that a new name's trace holds. */
function tracedRenames<T extends { name: string }>(was: readonly T[], now: readonly T[], trace: (t: T) => readonly string[] | undefined): TracedRename[] {
  const before = new Set(was.map((x) => x.name));
  const after = new Set(now.map((x) => x.name));
  const out: TracedRename[] = [];
  for (const x of now) {
    if (before.has(x.name)) continue;
    const from = (trace(x) ?? []).find((n) => before.has(n) && !after.has(n));
    if (from !== undefined) out.push({ from, to: x.name });
  }
  return out;
}

/** A type definition with the given field renames undone: what a rename-only change reads back as. */
function withFieldsRenamedBack(def: SurfaceTypeDef, renames: readonly TracedRename[]): SurfaceTypeDef {
  const back = new Map(renames.map((r) => [r.to, r.from] as const));
  return { ...def, fields: def.fields.map((f) => (back.has(f.name) ? { ...f, name: back.get(f.name)! } : f)) };
}

/** field_rename_reading — the field renames inside a used member's closure, and whether they are its whole change. */
export interface FieldRenameReading {
  /** Each rename, read `field "<type>.<old>" renamed to "<new>"`. */
  renames: string[];
  /** Whether undoing the renames gives back the pinned member digest exactly. */
  renameOnly: boolean;
}

/**
 * surface_snapshot.fieldRenamesSince — every field rename inside the closure
 * of one used member between a pinned snapshot and the live one, as
 * `<type>.<old> → <new>` readings, and whether undoing them leaves the
 * member's digest exactly as pinned (a rename and nothing else). Empty
 * when no field of its closure was renamed. Pure.
 */
export function fieldRenamesSince(pinned: SurfaceSnapshot, live: SurfaceSnapshot, publicName: string, member: string, pinnedDigest: string): FieldRenameReading {
  const pinnedDefs = new Map(pinned.types.map((d) => [d.id, d] as const));
  const renames: string[] = [];
  const undone = new Map<string, SurfaceTypeDef>();
  for (const def of live.types) {
    const was = pinnedDefs.get(def.id);
    if (!was) continue;
    const moved = fieldRenames(was, def);
    if (moved.length === 0) continue;
    for (const r of moved) renames.push(`field "${def.id}.${r.from}" renamed to "${r.to}"`);
    undone.set(def.id, withFieldsRenamedBack(def, moved));
  }
  if (renames.length === 0) return { renames, renameOnly: false };
  const back: SurfaceSnapshot = { ...live, types: live.types.map((d) => undone.get(d.id) ?? d) };
  return { renames, renameOnly: memberDigest(back, publicName, member) === pinnedDigest };
}

/** field_change_reading — the field-level changes inside a used member's closure, and whether they are its whole change. */
export interface FieldChangeReading {
  /** Each traced rename, read `field "<type>.<old>" renamed to "<new>"`. */
  renames: string[];
  /** Each field added to a closure type the pin held, read `field "<type>.<name>" added`. */
  added: string[];
  /** Each field gone from a closure type with no trace naming it, read `field "<type>.<name>" removed`. */
  removed: string[];
  /** Whether undoing the renames, dropping the added fields and restoring the removed ones gives back the pinned member digest exactly. */
  fieldsOnly: boolean;
}

/** The closure type ids one used member reaches in a snapshot: a contract method's (a capability's bound method's), or an exported type's. */
function memberClosureIds(snapshot: SurfaceSnapshot, publicName: string, member: string): string[] {
  if (member === 'type') {
    const exported = snapshot.exportedTypes?.find((t) => t.id === publicName);
    const def = exported ? snapshot.types.find((t) => t.id === exported.type) : undefined;
    return def ? closureOfDef(snapshot, def) : [];
  }
  const entry = snapshot.interfaces.find((e) => e.id === publicName);
  const name = member.startsWith('capability:') ? entry?.dispatch?.find((b) => b.capability === member.slice('capability:'.length))?.method : member;
  const method = entry?.methods.find((m) => m.name === name);
  return method ? closureIds(snapshot, method) : [];
}

/**
 * surface_snapshot.fieldChangesSince — every field change inside the live
 * closure of one used member since a pinned snapshot: the renames its trace
 * records (as fieldRenamesSince reads them), and each field ADDED to or
 * REMOVED from a closure type the pin held under the same id — so a consumer
 * reads the new field by name instead of "its shape changed" — and whether
 * those field changes are the whole change. Pure.
 */
export function fieldChangesSince(pinned: SurfaceSnapshot, live: SurfaceSnapshot, publicName: string, member: string, pinnedDigest: string): FieldChangeReading {
  const pinnedDefs = new Map(pinned.types.map((d) => [d.id, d] as const));
  const closure = new Set(memberClosureIds(live, publicName, member));
  const renames: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  const restored = new Map<string, SurfaceTypeDef>();
  for (const def of live.types) {
    const was = pinnedDefs.get(def.id);
    if (!was) continue;
    const moved = fieldRenames(was, def);
    for (const r of moved) renames.push(`field "${def.id}.${r.from}" renamed to "${r.to}"`);
    let back = moved.length ? withFieldsRenamedBack(def, moved) : def;
    // Added and removed fields are read inside the member's own closure only:
    // another type's change is another member's.
    if (closure.has(def.id)) {
      const before = new Set(was.fields.map((f) => f.name));
      const after = new Set(back.fields.map((f) => f.name));
      const fresh = back.fields.filter((f) => !before.has(f.name));
      const gone = was.fields.filter((f) => !after.has(f.name));
      for (const f of fresh) added.push(`field "${def.id}.${f.name}" added`);
      for (const f of gone) removed.push(`field "${def.id}.${f.name}" removed`);
      if (fresh.length || gone.length) back = { ...back, fields: [...back.fields.filter((f) => before.has(f.name)), ...gone] };
    }
    if (back !== def) restored.set(def.id, back);
  }
  if (renames.length === 0 && added.length === 0 && removed.length === 0) return { renames, added, removed, fieldsOnly: false };
  const undone: SurfaceSnapshot = { ...live, types: live.types.map((d) => restored.get(d.id) ?? d) };
  return { renames, added, removed, fieldsOnly: memberDigest(undone, publicName, member) === pinnedDigest };
}

/** A method's wire endpoint as a changelog shows it: an HTTP verb and path (with its stated status), another transport's address fields, or none. */
function shownEndpoint(endpoint: MethodSignature['endpoint']): string {
  if (!endpoint) return 'none';
  if (endpoint.transport === 'HTTP') return `${endpoint.method} ${endpoint.path}${endpoint.status !== undefined ? ` (answers ${endpoint.status})` : ''}`;
  const { transport, ...address } = endpoint as Record<string, unknown>;
  return `${String(transport)} ${Object.entries(address).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${String(v)}`).join(' ')}`;
}

/** A carried fact as a changelog shows it: its value, or none. */
function shownFact(value: unknown): string {
  return value === undefined || value === null || value === '' ? 'none' : typeof value === 'string' ? value : canonicalize(value);
}

/**
 * An effect as a changelog shows it: its value, or `undeclared` — never
 * `none`, which is a declared effect of its own (pure), so a newly declared
 * `effect: none` reads `undeclared → none`, not as a no-op.
 */
function shownEffect(value: unknown): string {
  return value === undefined || value === null || value === '' ? 'undeclared' : shownFact(value);
}

/** A type's own methods as a pin compares them: names, param types and optionality, returns. */
function typeMethods(def: SurfaceTypeDef): unknown {
  return def.methods?.length ? def.methods.map((m) => ({ name: m.name, params: (m.params ?? []).map((p) => ({ type: p.type, optional: p.optional === true })), returns: m.returns })) : undefined;
}

/** The type ids a method's signature reaches, its closure included. */
function closureIds(snapshot: SurfaceSnapshot, method: MethodSignature): string[] {
  const byId = new Map(snapshot.types.map((def) => [def.id, def] as const));
  const seen = new Set<string>();
  const queue = methodTypeRefs(method).flatMap((expr) => extractTypeIdentifiers(canonicalTypeRef(snapshot, expr)));
  while (queue.length) {
    const def = byId.get(queue.shift()!);
    if (!def || seen.has(def.id)) continue;
    seen.add(def.id);
    for (const expr of typeDefExprs(def)) queue.push(...extractTypeIdentifiers(canonicalTypeRef(snapshot, expr)));
  }
  return [...seen].sort();
}

/** The closure type ids a type definition reaches, itself included, sorted. */
function closureOfDef(snapshot: SurfaceSnapshot, def: SurfaceTypeDef): string[] {
  const byId = new Map(snapshot.types.map((d) => [d.id, d] as const));
  const seen = new Set<string>();
  const queue = [def.id];
  while (queue.length) {
    const next = byId.get(queue.shift()!);
    if (!next || seen.has(next.id)) continue;
    seen.add(next.id);
    for (const expr of typeDefExprs(next)) queue.push(...extractTypeIdentifiers(canonicalTypeRef(snapshot, expr)));
  }
  return [...seen].sort();
}

/**
 * Every traced rename of the newer closure against the older, per type id:
 * the type's own (`type "old" renamed to "new"`) and each of its fields'
 * (`field "type.old" renamed to "new"`).
 */
function closureRenames(newer: SurfaceSnapshot, older: SurfaceSnapshot): Map<string, string[]> {
  const olderDefs = new Map(older.types.map((d) => [d.id, d] as const));
  const newerIds = new Set(newer.types.map((d) => d.id));
  const notes = new Map<string, string[]>();
  for (const def of newer.types) {
    const traced = olderDefs.has(def.id) ? undefined : (def.formerly ?? []).find((f) => olderDefs.has(f) && !newerIds.has(f));
    const was = olderDefs.get(def.id) ?? (traced !== undefined ? olderDefs.get(traced) : undefined);
    if (!was) continue;
    const said = [
      ...(traced !== undefined ? [`renamed type "${traced}" → "${def.id}"`] : []),
      ...fieldRenames(was, def).map((r) => `renamed field "${def.id}.${r.from}" → "${r.to}"`),
    ];
    if (said.length > 0) notes.set(def.id, said);
  }
  return notes;
}

/** The renames a set of closure ids carries, in id order. */
function renamesIn(ids: string[], notes: Map<string, string[]>): string[] {
  return ids.flatMap((id) => notes.get(id) ?? []);
}

/**
 * The closure ids a method reaches THROUGH one of the surface's own
 * unexported records: every type an unexported type it names (directly, or
 * through another such record) embeds, exported or not. An exported type the
 * method names directly is not one: its own row names its change, and a
 * record the surface exports carries its own row too — but one embedded in a
 * local record (`order.total: money`) changes this verb's wire shape, and no
 * other row names the verb.
 */
function carriedThroughOwnRecords(snapshot: SurfaceSnapshot, method: MethodSignature, exported: ReadonlySet<string>): Set<string> {
  const byId = new Map(snapshot.types.map((def) => [def.id, def] as const));
  const carried = new Set<string>();
  const expanded = new Set<string>();
  const queue = methodTypeRefs(method).flatMap((expr) => extractTypeIdentifiers(canonicalTypeRef(snapshot, expr))).filter((id) => byId.has(id) && !exported.has(id));
  while (queue.length) {
    const id = queue.shift()!;
    if (expanded.has(id)) continue;
    expanded.add(id);
    for (const expr of typeDefExprs(byId.get(id)!)) {
      for (const child of extractTypeIdentifiers(canonicalTypeRef(snapshot, expr))) {
        if (!byId.has(child)) continue;
        carried.add(child);
        if (!exported.has(child)) queue.push(child);
      }
    }
  }
  return carried;
}

/**
 * The renames a newer closure's trace carries for the types that replaced a
 * spelling the older signature still writes: each such type's own rename and
 * each of its fields' — so a signature that reads differently only because a
 * renamed type took its former name's place says what moved inside it (the
 * field a client reads), not only the type swap.
 */
function tracedRenamesBehind(older: SurfaceSnapshot, newer: SurfaceSnapshot, was: MethodSignature, now: MethodSignature): string[] {
  const written = new Set(methodTypeRefs(was).flatMap((expr) => expr.match(TYPE_IDENTIFIER) ?? []).map((token) => token.replace(/^::/, '')));
  const olderDefs = new Map(older.types.map((d) => [d.id, d] as const));
  const out: string[] = [];
  for (const id of closureIds(newer, now)) {
    const def = newer.types.find((d) => d.id === id)!;
    const from = (def.formerly ?? []).find((f) => written.has(f) && !written.has(def.id));
    if (from === undefined) continue;
    out.push(`type "${from}" renamed to "${def.id}"`);
    // Against the older definition when the older side expanded it; else every field the trace carries.
    const olderDef = olderDefs.get(from);
    const renamed = olderDef
      ? fieldRenames(olderDef, def)
      : def.fields.flatMap((field) => (field.formerly ?? []).filter((f) => !def.fields.some((x) => x.name === f)).slice(-1).map((f) => ({ from: f, to: field.name })));
    for (const r of renamed) out.push(`field "${def.id}.${r.from}" renamed to "${r.to}"`);
  }
  return out;
}

/**
 * How a method whose digest moved changed: its signature, when it reads
 * differently; else the types it names whose shape moved — null when every one
 * of them is an exported type whose own shape change the changelog lists.
 */
function signatureChange(older: SurfaceSnapshot, newer: SurfaceSnapshot, was: MethodSignature, now: MethodSignature, undoneNow: MethodSignature = now): string | null {
  // A rename is its own row: the signature reads differently only when it
  // still does with the method's own name and the traced renames undone.
  if (shownSignature(was) !== shownSignature(underName(undoneNow, was.name))) {
    const behind = tracedRenamesBehind(older, newer, was, now);
    return `signature ${shownSignature(was)} → ${shownSignature(now)}${behind.length ? ` (${behind.join('; ')})` : ''}`;
  }
  const oldDefs = new Map(older.types.map((d) => [d.id, d] as const));
  const newDefs = new Map(newer.types.map((d) => [d.id, d] as const));
  const ids = [...new Set([...closureIds(older, was), ...closureIds(newer, now)])].sort();
  const moved = ids.filter((id) => {
    const a = oldDefs.get(id);
    const b = newDefs.get(id);
    return !a || !b || canonicalize(typeShape(older, a)) !== canonicalize(typeShape(newer, b));
  });
  const exported = new Set([...(newer.exportedTypes ?? []), ...(older.exportedTypes ?? [])].map((t) => t.type));
  // An exported type reached through an own unexported record is this verb's to name: no other row names the verb.
  const carried = carriedThroughOwnRecords(newer, now, exported);
  const unlisted = moved.filter((id) => !exported.has(id) || carried.has(id));
  if (moved.length > 0 && unlisted.length === 0) return null;
  const named = (unlisted.length > 0 ? unlisted : moved).map((id) => `"${id}"`).join(', ');
  return named ? `signature reads the same, but a type it names changed shape: ${named}` : 'signature reads the same, but a type it names changed shape';
}

/** A method read under another name: its name, and the name its prose signature opens with. */
function underName(method: MethodSignature, name: string): MethodSignature {
  if (method.name === name) return method;
  const signature = typeof method.signature === 'string' && method.signature.startsWith(`${method.name}(`)
    ? `${name}${method.signature.slice(method.name.length)}`
    : method.signature;
  return { ...method, name, ...(signature !== undefined ? { signature } : {}) } as MethodSignature;
}

/**
 * A newer snapshot with every traced rename against an older one undone: each
 * closure type renamed per its trace (`formerly`) read back under its old id,
 * each reference to another project's type that only changed alias
 * (`a::name` → `b::name`, the same local name) read under the older
 * spelling, and each field renamed per its trace read back under its old
 * name — so a rename is counted once, as its rename, and never again as a
 * shape change of everything that names it. Pure.
 */
function withRenamesUndone(newer: SurfaceSnapshot, older: SurfaceSnapshot): SurfaceSnapshot {
  const olderIds = new Set(older.types.map((d) => d.id));
  const newerIds = new Set(newer.types.map((d) => d.id));
  const back = new Map<string, string>();
  for (const def of newer.types) {
    if (olderIds.has(def.id)) continue;
    const from = (def.formerly ?? []).find((n) => olderIds.has(n) && !newerIds.has(n));
    if (from !== undefined) back.set(def.id, from);
  }
  // Every qualified identifier each side spells, for alias respellings.
  const spelled = (snapshot: SurfaceSnapshot): Set<string> => {
    const out = new Set<string>(snapshot.types.map((d) => d.id).filter((id) => id.includes('::')));
    const add = (text: unknown): void => {
      if (typeof text !== 'string') return;
      for (const token of text.match(TYPE_IDENTIFIER) ?? []) if (token.includes('::')) out.add(token.replace(/^::/, ''));
    };
    for (const e of snapshot.interfaces) for (const m of e.methods) { for (const p of m.params ?? []) add(p.type); add(m.returns); add(m.signature); }
    for (const d of snapshot.types) { for (const x of d.fields) add(x.type); for (const p of d.params ?? []) add(p.type); add(d.returns); add(d.holds); }
    return out;
  };
  const was = spelled(older);
  const now = spelled(newer);
  const local = (id: string): string => id.slice(id.lastIndexOf('::') + 2);
  for (const id of now) {
    if (was.has(id) || back.has(id)) continue;
    const candidates = [...was].filter((w) => !now.has(w) && local(w) === local(id));
    if (candidates.length === 1) back.set(id, candidates[0]);
  }
  const respell = <T>(text: T): T => (typeof text === 'string' && back.size > 0
    ? text.replace(TYPE_IDENTIFIER, (token) => {
      const bare = token.replace(/^::/, '');
      const to = back.get(bare);
      return to === undefined ? token : `${token.startsWith('::') ? '::' : ''}${to}`;
    }) as T
    : text);
  const olderDefs = new Map(older.types.map((d) => [d.id, d] as const));
  const types = newer.types.map((d) => {
    const id = back.get(d.id) ?? d.id;
    const respelled: SurfaceTypeDef = {
      ...d,
      id,
      fields: d.fields.map((x) => ({ ...x, type: respell(x.type) })),
      ...(d.params ? { params: d.params.map((p) => ({ ...p, type: respell(p.type) })) } : {}),
      ...(d.returns !== undefined ? { returns: respell(d.returns) } : {}),
      ...(d.holds !== undefined ? { holds: respell(d.holds) } : {}),
    };
    const was = olderDefs.get(id);
    return was ? withFieldsRenamedBack(respelled, fieldRenames(was, respelled)) : respelled;
  });
  return {
    ...newer,
    types,
    interfaces: newer.interfaces.map((e) => ({
      ...e,
      methods: e.methods.map((m) => ({
        ...m,
        ...(m.params ? { params: m.params.map((p) => ({ ...p, type: respell(p.type) })) } : {}),
        returns: respell(m.returns),
        ...(typeof m.signature === 'string' ? { signature: respell(m.signature) } : {}),
      })),
    })),
    ...(newer.exportedTypes ? { exportedTypes: newer.exportedTypes.map((t) => ({ ...t, type: back.get(t.type) ?? t.type })) } : {}),
  };
}

/**
 * surface_snapshot.changesSince — what one producer's public surface changed
 * from an older snapshot of it to this one: each public name (contract entry
 * or exported type) added, removed, renamed per the newer snapshot's rename
 * trace (`formerly`), or changed — its audience, or a type's shape — and
 * inside each contract kept, each method added, removed, renamed per its
 * trace, or changed in signature (memberDigest). Prose and provenance are
 * never a change. Sorted by name, then member. Pure.
 */
export function surfaceChanges(newer: SurfaceSnapshot, older: SurfaceSnapshot): SurfaceChange[] {
  const out: SurfaceChange[] = [];
  const oldEntries = new Map(older.interfaces.map((e) => [e.id, e] as const));
  const oldTypes = new Map((older.exportedTypes ?? []).map((t) => [t.id, t] as const));
  const consumed = new Set<string>();
  // Every row past a rename is judged with the traced renames undone.
  const undone = withRenamesUndone(newer, older);
  const notes = closureRenames(newer, older);
  const formerOf = (formerly: string[] | undefined, has: (n: string) => boolean): string | undefined =>
    (formerly ?? []).find((f) => has(f) && !consumed.has(f));
  // Contract entries: added, renamed, changed member by member.
  newer.interfaces.forEach((entry, entryIndex) => {
    let before = oldEntries.get(entry.id);
    if (!before) {
      const from = formerOf(entry.formerly, (n) => oldEntries.has(n) && !newer.interfaces.some((e) => e.id === n));
      if (from === undefined) {
        out.push({ kind: 'added', name: entry.id, detail: `added: ${entry.type} contract with ${entry.methods.length} method(s), audience ${entry.audience}` });
        return;
      }
      consumed.add(from);
      before = oldEntries.get(from)!;
      out.push({ kind: 'renamed', name: entry.id, from, detail: `renamed from "${from}"` });
    }
    if (before.audience !== entry.audience) out.push({ kind: 'changed', name: entry.id, detail: `audience ${before.audience} → ${entry.audience}` });
    // Every other fact a consumer's pin carries and is drifted by.
    for (const [label, was, now] of entryFacts(before, entry)) {
      if (factValue(was) !== factValue(now)) out.push({ kind: 'changed', name: entry.id, detail: `${label} ${shownFact(was)} → ${shownFact(now)}` });
    }
    // The request pipeline: guards, security, failure mapping and capabilities, worded for a client.
    for (const row of pipelineRows(before, entry)) out.push({ kind: 'changed', name: entry.id, ...row });
    const oldMethods = new Map(before.methods.map((m) => [m.name, m] as const));
    const usedOld = new Set<string>();
    // The methods whose signatures moved only through the same renames of
    // types the surface exports under no name: one row per set of renames.
    const embeddedBy = new Map<string, string[]>();
    entry.methods.forEach((method, methodIndex) => {
      let was = oldMethods.get(method.name);
      if (!was) {
        const from = (method.formerly ?? []).find((f) => oldMethods.has(f) && !entry.methods.some((m) => m.name === f));
        if (from === undefined) {
          out.push({ kind: 'added', name: entry.id, member: method.name, detail: `method added: ${shownSignature(method)}` });
          return;
        }
        was = oldMethods.get(from)!;
        out.push({ kind: 'renamed', name: entry.id, member: method.name, from, detail: `method renamed from "${from}"` });
      }
      usedOld.add(was.name);
      // A deadline POLICY move is a row of its own, judged before the
      // signature; the policy is then read back to the older one, so it never
      // falls into the "a type it names changed shape" fallback.
      const policyRow = deadlinePolicyRow(method.name, was, method);
      if (policyRow !== null) out.push({ kind: 'changed', name: entry.id, member: method.name, detail: policyRow });
      const shapeNewer = policyRow !== null ? withDeadlineOf(newer, entryIndex, methodIndex, was) : newer;
      const shapeUndone = policyRow !== null ? withDeadlineOf(undone, entryIndex, methodIndex, was) : undone;
      const shapeMethod = shapeNewer.interfaces[entryIndex].methods[methodIndex];
      const a = memberDigest(older, before.id, was.name);
      const b = memberDigest(shapeNewer, entry.id, method.name);
      // A rename alone moves the digest's name, and a traced type or field
      // rename the shapes of its closure: compare under the old names.
      const undoneMethod = shapeUndone.interfaces[entryIndex].methods[methodIndex];
      const underOld = (snapshot: SurfaceSnapshot, m: MethodSignature): string | null => memberDigest({ ...snapshot, interfaces: snapshot.interfaces.map((e, i) => (i !== entryIndex ? e : { ...e, id: before!.id, methods: e.methods.map((x) => (x === m ? underName(x, was!.name) : x)) })) }, before!.id, was!.name);
      const sameShape = a === b || underOld(shapeNewer, shapeMethod) === a || underOld(shapeUndone, undoneMethod) === a;
      // The method's scopes and deadline limit: carried facts a client acts on.
      for (const row of methodPipelineRows(was, method)) out.push({ kind: 'changed', name: entry.id, ...row });
      if (!sameShape) {
        const changed = signatureChange(older, shapeUndone, was, shapeMethod, undoneMethod);
        if (changed !== null) out.push({ kind: 'changed', name: entry.id, member: method.name, detail: changed });
      } else if (a !== b) {
        // Moved only through renames of types it names: said on the method when
        // no row of this surface lists them (a type it exports under no name —
        // another project's type expanded into it).
        const exported = new Set((newer.exportedTypes ?? []).map((t) => t.type));
        // An exported type the verb reaches only through an own unexported record is said here too.
        const carried = carriedThroughOwnRecords(newer, method, exported);
        const embedded = renamesIn(closureIds(newer, method).filter((id) => !exported.has(id) || carried.has(id)), notes);
        if (embedded.length > 0) {
          const key = embedded.join('; ');
          embeddedBy.set(key, [...(embeddedBy.get(key) ?? []), method.name]);
        }
      }
      for (const r of paramRenames(was, method)) {
        out.push({ kind: 'renamed', name: entry.id, member: method.name, from: r.from, detail: `parameter "${r.from}" renamed to "${r.to}"` });
      }
      if (factValue(was.effect) !== factValue(method.effect)) {
        out.push({ kind: 'changed', name: entry.id, member: method.name, detail: `effect ${shownEffect(was.effect)} → ${shownEffect(method.effect)}` });
      }
      // The wire endpoint is part of a Portal's published surface: a moved path,
      // verb or stated status is the change every HTTP client breaks on.
      if (factValue(was.endpoint) !== factValue(method.endpoint)) {
        out.push({ kind: 'changed', name: entry.id, member: method.name, detail: `endpoint ${shownEndpoint(was.endpoint)} → ${shownEndpoint(method.endpoint)}` });
      }
    });
    for (const [renames, methods] of embeddedBy) {
      out.push(methods.length === 1
        ? { kind: 'changed', name: entry.id, member: methods[0], detail: `signature reads the same, but it names renamed types: ${renames}` }
        : { kind: 'changed', name: entry.id, detail: `${methods.length} methods (${methods.join(', ')}): signatures read the same, but they name renamed types: ${renames}` });
    }
    for (const m of before.methods) {
      if (!usedOld.has(m.name)) out.push({ kind: 'removed', name: entry.id, member: m.name, detail: `method removed: ${shownSignature(m)}` });
    }
  });
  // Exported types: added, renamed, changed in shape.
  for (const t of newer.exportedTypes ?? []) {
    let before = oldTypes.get(t.id);
    if (!before) {
      const def = newer.types.find((d) => d.id === t.type);
      const gone = (n: string): boolean => oldTypes.has(n) && !(newer.exportedTypes ?? []).some((x) => x.id === n);
      // Traced (the definition's rename trace), or the same definition under a new public name.
      const from = formerOf(def?.formerly, gone)
        ?? (older.exportedTypes ?? []).find((x) => x.type === t.type && gone(x.id) && !consumed.has(x.id))?.id;
      if (from === undefined) {
        out.push({ kind: 'added', name: t.id, detail: `type added (${def?.kind ?? 'type'}), audience ${t.audience}` });
        continue;
      }
      consumed.add(from);
      before = oldTypes.get(from)!;
      out.push({ kind: 'renamed', name: t.id, from, detail: `type renamed from "${from}"` });
    }
    // The rows this type gets from here on, so a reorder is said only when it is the only one.
    const rowsBefore = out.length;
    if (before.audience !== t.audience) out.push({ kind: 'changed', name: t.id, detail: `audience ${before.audience} → ${t.audience}` });
    const a = memberDigest(older, before.id, 'type');
    const b = memberDigest(newer, t.id, 'type');
    const oldDef = older.types.find((d) => d.id === before!.type);
    const newDef = newer.types.find((d) => d.id === t.type);
    // A field renamed with a trace reads as the rename, with its new name —
    // beside the type's own rename, never folded into it.
    const renames = oldDef && newDef ? fieldRenames(oldDef, newDef) : [];
    for (const r of renames) out.push({ kind: 'renamed', name: t.id, member: r.to, from: r.from, detail: `field "${r.from}" renamed to "${r.to}"` });
    if (a !== b) {
      // Judged with every traced rename undone: the anonymous shape row stays
      // only for what the renames do not explain, and a type whose shape moved
      // only through renames it embeds says which.
      if (memberDigest(undone, t.id, 'type') !== a) {
        out.push({ kind: 'changed', name: t.id, detail: 'type shape changed (fields, values, held primitive or a type it names)' });
      } else if (renames.length === 0 && newDef) {
        const embedded = renamesIn(closureOfDef(newer, newDef).filter((id) => id !== newDef.id), notes);
        if (embedded.length > 0) out.push({ kind: 'changed', name: t.id, detail: `embeds ${embedded.join('; ')}` });
      }
    }
    // A type's own methods are carried for bindings, never digested: a change drifts a pin.
    if (oldDef && newDef && factValue(typeMethods(oldDef)) !== factValue(typeMethods(newDef))) out.push({ kind: 'changed', name: t.id, detail: 'type methods changed (a method added, removed, or its params or returns)' });
    // Same field names and shapes declared in another order: the digest sorts fields, so no pin
    // moves, but a positional encoding follows declaration order. Judged with the traced field
    // renames undone, and only when no other row was written for this type.
    if (oldDef && newDef && out.length === rowsBefore) {
      const was = oldDef.fields.map((f) => f.name);
      const now = withFieldsRenamedBack(newDef, renames).fields.map((f) => f.name);
      if (was.length === now.length && new Set(was).size === was.length && now.every((n) => was.includes(n)) && now.some((n, i) => n !== was[i])) {
        out.push({ kind: 'changed', name: t.id, detail: 'field order changed; a consumer that encodes by position must follow' });
      }
    }
  }
  // An own guard or capability failure type no other row names: its values or its shape.
  for (const row of ownFailureTypeRows(newer, undone, older)) out.push({ kind: 'changed', ...row });
  // The producer's targetLanguage: what a consumer in another language bridges to.
  if (factValue(older.targetLanguage) !== factValue(newer.targetLanguage)) {
    out.push({ kind: 'changed', name: newer.projectId ?? newer.projectName, detail: `targetLanguage ${shownFact(older.targetLanguage)} → ${shownFact(newer.targetLanguage)}` });
  }
  // Whatever the older surface had that the newer neither keeps nor renamed.
  for (const e of older.interfaces) {
    if (!newer.interfaces.some((x) => x.id === e.id) && !consumed.has(e.id)) out.push({ kind: 'removed', name: e.id, detail: `removed: ${e.type} contract with ${e.methods.length} method(s)` });
  }
  for (const t of older.exportedTypes ?? []) {
    if (!(newer.exportedTypes ?? []).some((x) => x.id === t.id) && !consumed.has(t.id)) out.push({ kind: 'removed', name: t.id, detail: 'type removed' });
  }
  // No row twice: the same change reached along two paths is one change.
  const seen = new Set<string>();
  const unique = out.filter((c) => {
    const key = JSON.stringify([c.kind, c.name, c.member ?? '', c.from ?? '', c.detail]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique.sort((x, y) => (x.name === y.name ? ((x.member ?? '') < (y.member ?? '') ? -1 : (x.member ?? '') > (y.member ?? '') ? 1 : 0) : x.name < y.name ? -1 : 1));
}

// ---------------------------------------------------------------------------
// surface_snapshot.narrowTo — a snapshot as a consumer reading at an audience
// may see it, by the projector's audience rule.
// ---------------------------------------------------------------------------

/** Ascending reach rank of an audience (the projector's rule): an unknown level ranks as instance. */
function reachRank(audience: string | undefined): number {
  const idx = (SURFACE_AUDIENCES as readonly string[]).indexOf(audience ?? 'instance');
  return idx === -1 ? (SURFACE_AUDIENCES as readonly string[]).indexOf('instance') : idx;
}

/** The own failure types an entry's pipeline names (the projector closes over them): its guards', and its capabilities' when it maps failures. */
function entryFailureRefs(entry: SurfaceContractEntry): string[] {
  const own = (f: Pick<SurfaceGuard, 'failureType' | 'failureProducer'>): string[] => (f.failureType !== undefined && f.failureProducer === undefined ? [f.failureType] : []);
  const pipelined = (entry.errors?.length ?? 0) > 0 || (entry.guards?.length ?? 0) > 0;
  return [
    ...(entry.guards ?? []).flatMap(own),
    ...(pipelined ? (entry.capabilities ?? []).flatMap(own) : []),
  ];
}

/**
 * surface_snapshot.narrowTo — the snapshot as a consumer reading at `audience`
 * may see it: every entry and exported type exported to an audience narrower
 * than `audience` is dropped, and the type closure is recomputed from what is
 * kept (a type only a dropped entry reached leaves with it); stamped with
 * `audience`. A snapshot holding nothing narrower is answered unchanged. Equal,
 * for every audience, to projecting the same design live at that audience.
 * Pure.
 */
export function narrowTo(snapshot: SurfaceSnapshot, audience: string): SurfaceSnapshot {
  const floor = reachRank(audience);
  const kept = (e: { audience?: string }): boolean => reachRank(e.audience ?? 'instance') >= floor;
  const interfaces = snapshot.interfaces.filter(kept);
  const exportedTypes = (snapshot.exportedTypes ?? []).filter(kept);
  if (interfaces.length === snapshot.interfaces.length && exportedTypes.length === (snapshot.exportedTypes ?? []).length) return snapshot;
  // The closure, recomputed from the kept entries' signatures, their own failure types and the kept exported types.
  const byId = new Map(snapshot.types.map((def) => [def.id, def] as const));
  const reached = new Set<string>();
  const queue: string[] = [
    ...exportedTypes.map((t) => t.type),
    ...interfaces.flatMap((e) => [...e.methods.flatMap((m) => methodTypeRefs(m)), ...entryFailureRefs(e)])
      .flatMap((expr) => extractTypeIdentifiers(canonicalTypeRef(snapshot, expr))),
  ];
  while (queue.length) {
    const def = byId.get(queue.shift()!);
    if (!def || reached.has(def.id)) continue;
    reached.add(def.id);
    for (const expr of typeDefExprs(def)) queue.push(...extractTypeIdentifiers(canonicalTypeRef(snapshot, expr)));
  }
  const { exportedTypes: _exported, ...rest } = snapshot;
  return {
    ...rest,
    interfaces,
    types: snapshot.types.filter((def) => reached.has(def.id)),
    ...(exportedTypes.length > 0 ? { exportedTypes } : {}),
    audience,
  };
}

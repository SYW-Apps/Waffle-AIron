// ---------------------------------------------------------------------------
// reference_resolver — the one resolver for `alias::name` and a bare imported
// name. Over the sources its caller gathers it answers from, in order: the own
// id, a producer the scan read live, a pinned input with its lock entry, a
// part's parent excerpt, a foreign surface snapshot. A declared alias resolves
// only through its own source. It also decides which pins count. Pure: it
// reads nothing, its callers hand it the sources. Names compare by
// reference_resolution.nameKey, as local resolution does.
// ---------------------------------------------------------------------------

import type { ExportKind, ResolvedExport, ResolvedExportTable } from '../models/exports.js';
import type { AliasSource, ReferenceAnswer, ReferenceSources } from '../models/references.js';
import type { InputsLock, PinnedExternal, SurfaceContractEntry, SurfaceSnapshot, SurfaceTypeExport } from '../models/specs.js';
import { isProvidedBy, sameContract } from '../models/surface-references.js';
import { nameKey } from '../models/type-references.js';

/** What a snapshot exposes under one name: a contract entry or an exported type. */
interface SnapshotMatch {
  snapshot: SurfaceSnapshot;
  entry?: SurfaceContractEntry;
  exportedType?: SurfaceTypeExport;
}

/** One supplier of a bare name: the alias whose own source holds it, and what it landed on. */
interface Supplier {
  source: AliasSource;
  explicit: boolean;
  answer: ReferenceAnswer;
}

/**
 * reference_resolver.resolve — answer one reference, `alias::name` or a bare
 * name the referrer imports, from the sources in the one order: own, live,
 * pinned, excerpt, foreign.
 */
export function resolve(ref: string, sources: ReferenceSources, kind?: ExportKind): ReferenceAnswer {
  // Step 1: split at the first `::` into a head and a name.
  const at = ref.indexOf('::');
  // Step 2: is it a bare name?
  if (at < 0) {
    // Steps 3-4: answer the import step's answer.
    return resolveImport(ref, sources, kind);
  }
  const head = ref.slice(0, at);
  const name = ref.slice(at + 2);
  // Step 5: does the head name the referrer's own id?
  if (head === sources.ownId) {
    // Step 6: the own export table.
    return tableAnswer(ref, name, sources.ownTable, kind, 'own', sources.ownId);
  }
  // Step 7: does the head name an alias the referrer declares?
  const alias = sources.aliases.find((a) => a.alias === head);
  if (!alias) {
    // Steps 8-9: a head that is no declared alias may name a foreign snapshot's provider.
    return resolveForeign(name, head, sources, kind);
  }
  // Step 10: each alias answers through its own source only.
  return aliasAnswer(ref, name, alias, sources, kind);
}

/** resolve step 10: which source the alias holds, and its answer (steps 11-15). */
function aliasAnswer(ref: string, name: string, alias: AliasSource, sources: ReferenceSources, kind?: ExportKind): ReferenceAnswer {
  switch (aliasState(alias)) {
    case 'part':
      // Step 11: a part names no namespace.
      return {
        ref, binding: 'unresolved', source: 'none', alias: alias.alias,
        hint: `"${alias.alias}" is a part of this project, so its specs are this project's own: write the local id "${name}"`,
      };
    case 'live':
      // Step 12: the live table's public names.
      return { ...tableAnswer(ref, name, alias.table!, kind, 'live', alias.table!.owner), alias: alias.alias };
    case 'pinned':
      // Step 13: the pinned snapshot with its lock entry.
      return pinnedAnswer(ref, name, alias, kind);
    case 'unpinned':
      // Step 14: no pin — unpinned with the problem when every step was gathered, else outside.
      return unpinnedAnswer(ref, alias, sources);
    default:
      // Step 15: a `../` member or path external the scan did not reach.
      return { ref, binding: 'outside', source: 'none', alias: alias.alias };
  }
}

/** The source an alias holds: a part, a live table, a pinned kind with or without a pin, or none in reach. */
function aliasState(alias: AliasSource): 'part' | 'live' | 'pinned' | 'unpinned' | 'outside' {
  if (alias.part) return 'part';
  if (alias.table) return 'live';
  if (alias.pinnedKind) return holdsPin(alias) ? 'pinned' : 'unpinned';
  return 'outside';
}

/** Whether a pinned-kind alias holds a pin: a lock entry with the snapshot it names. */
function holdsPin(alias: AliasSource): boolean {
  return alias.pin?.entry !== undefined && alias.pin.snapshot !== undefined;
}

/** An export table's public names, narrowed by kind: exported to the canonical target, else unexported. */
function tableAnswer(ref: string, name: string, table: ResolvedExportTable, kind: ExportKind | undefined, source: 'own' | 'live', producer: string): ReferenceAnswer {
  const key = nameKey(name);
  const found = table.entries.find((e) => (kind === undefined || e.kind === kind) && nameKey(e.publicName) === key);
  if (!found) return { ref, binding: 'unexported', source, producer, target: name };
  return { ref, binding: 'exported', source, producer, publicName: found.publicName, target: targetOf(found), export: found };
}

/** The canonical target id an export entry binds: its component, or its type. */
function targetOf(entry: ResolvedExport): string | undefined {
  return entry.kind === 'type' ? entry.typeDef : entry.component;
}

/** A pinned alias's snapshot: its contract entries for kind component, its exported types for kind type, both when omitted. */
function pinnedAnswer(ref: string, name: string, alias: AliasSource, kind?: ExportKind): ReferenceAnswer {
  const pin = alias.pin!;
  const found = snapshotMatch(pin.snapshot!, name, kind);
  const base = { ref, source: 'pinned' as const, alias: alias.alias, producer: pin.project };
  // The snapshot answered either way: a reader may still look for a type its shapes carry.
  if (!found) return { ...base, binding: 'unexported', snapshot: pin.snapshot };
  return { ...base, binding: 'exported', ...matchFields(found) };
}

/** An alias of a pinned kind holding no pin. */
function unpinnedAnswer(ref: string, alias: AliasSource, sources: ReferenceSources): ReferenceAnswer {
  if (!sources.complete) return { ref, binding: 'outside', source: 'none', alias: alias.alias };
  return { ref, binding: 'unpinned', source: 'none', alias: alias.alias, ...(alias.pin?.project ? { producer: alias.pin.project } : {}), problem: pinProblem(alias) };
}

/** Why a pinned-kind alias holds no pin, as pins decided it. */
function pinProblem(alias: AliasSource): string {
  return alias.pin?.problem ?? neverPinned(alias.alias);
}

/** The first thing a snapshot exposes under a name, narrowed by kind (a contract before a type). */
function snapshotMatch(snapshot: SurfaceSnapshot, name: string, kind?: ExportKind): SnapshotMatch | undefined {
  const key = nameKey(name);
  if (kind !== 'type') {
    const entry = snapshot.interfaces.find((e) => nameKey(e.id) === key);
    if (entry) return { snapshot, entry };
  }
  if (kind !== 'component') {
    const exportedType = (snapshot.exportedTypes ?? []).find((t) => nameKey(t.id) === key);
    if (exportedType) return { snapshot, exportedType };
  }
  return undefined;
}

/** The answer fields a snapshot match carries: the public name, the entry or exported type, and the snapshot. */
function matchFields(found: SnapshotMatch): Partial<ReferenceAnswer> {
  return {
    publicName: found.entry?.id ?? found.exportedType!.id,
    ...(found.entry ? { entry: found.entry } : { exportedType: found.exportedType }),
    snapshot: found.snapshot,
  };
}

/**
 * reference_resolver.pins — which declared pinned-kind aliases hold a pin:
 * each alias with its lock entry and the snapshot that entry names, or the
 * problem. A snapshot file without a lock entry is not a pin.
 */
export function pins(declared: Record<string, string>, lock: InputsLock | null, snapshots: Record<string, SurfaceSnapshot>): PinnedExternal[] {
  const out: PinnedExternal[] = [];
  // Step 1: each declared pinned-kind alias, in declaration order.
  for (const [alias, project] of Object.entries(declared)) {
    // Step 2: does the inputs lock hold an entry for the alias (an own key)?
    const entry = ownGet(lock?.externals, alias);
    if (!entry) {
      // Step 3 (never): never pinned; step 4: next alias.
      out.push({ alias, project, problem: neverPinned(alias) });
      continue;
    }
    // Step 5 (file): was the snapshot the entry names read?
    const snapshot = ownGet(snapshots, alias);
    if (!snapshot) {
      // Step 6 (missing): the snapshot file missing or unreadable; step 7: next alias.
      out.push({ alias, project: entry.project, entry, problem: `the pinned snapshot ${entry.snapshot} is missing or unreadable (re-pin with \`wairon externals pin\`)` });
      continue;
    }
    // Step 8 (held): the entry and the snapshot.
    out.push({ alias, project: entry.project, entry, snapshot });
    // Step 9 (pinned): end of the alias.
  }
  // Step 10: the pinned inputs in declaration order.
  return out;
}

/** The problem a never-pinned alias carries. */
function neverPinned(alias: string): string {
  return `the external "${alias}" was never pinned (run \`wairon externals pin\`)`;
}

/** A record's own value under a key, never one its prototype supplies. */
function ownGet<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record !== undefined && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

/**
 * reference_resolver.resolveImport — the import step of resolve, for a bare
 * name: the suppliers among the referrer's imports (an explicit name beating a
 * `*`), each looked up in its own alias's source only, then a part's parent
 * excerpt, then the foreign step.
 */
export function resolveImport(name: string, sources: ReferenceSources, kind?: ExportKind): ReferenceAnswer {
  // Step 1: the suppliers of the name, an explicit one beating a `*` one.
  const suppliers = suppliersOf(name, sources, kind);
  // Step 2: how many suppliers hold it?
  if (suppliers.length === 1) {
    // Step 3: exported through that supplier's alias.
    return suppliers[0].answer;
  }
  if (suppliers.length > 1) {
    // Step 4: ambiguous, naming the suppliers.
    return { ref: name, binding: 'ambiguous', source: 'none', providers: suppliers.map((s) => s.source.alias) };
  }
  const unheld = unheldImport(name, sources);
  if (unheld) {
    // Step 5: an import names an alias whose source is not held.
    return unheldAnswer(name, unheld, sources);
  }
  // Step 6: a part opened alone — does its parent's pinned excerpt hold a spec of that id?
  const parentSpec = excerptSpec(name, sources);
  if (parentSpec !== undefined) {
    // Step 7: local, from the parent's excerpt.
    return { ref: name, binding: 'local', source: 'excerpt', producer: sources.excerpt!.project, parentSpec };
  }
  // Steps 8-9: the foreign step, contracts only for a bare name; an unresolved answer carries the hint.
  return withHint(resolveForeign(name, null, sources, 'component'), name, sources, kind);
}

/** resolveImport step 1: each import naming the name (or `*`) whose own source holds it; the explicit ones when any. */
function suppliersOf(name: string, sources: ReferenceSources, kind?: ExportKind): Supplier[] {
  const all: Supplier[] = [];
  for (const source of sources.aliases) {
    const explicit = importsByName(source, name);
    if (!explicit && !source.uses.includes('*')) continue;
    const answer = supplierAnswer(name, source, kind);
    if (answer) all.push({ source, explicit, answer });
  }
  const explicit = all.filter((s) => s.explicit);
  return explicit.length > 0 ? explicit : all;
}

/** Whether an alias's `use` names the bare name explicitly. */
function importsByName(source: AliasSource, name: string): boolean {
  const key = nameKey(name);
  return source.uses.some((u) => u !== '*' && nameKey(u) === key);
}

/** A supplier's own source answering the name: its live table, or its pin; undefined when it does not hold it. */
function supplierAnswer(name: string, source: AliasSource, kind?: ExportKind): ReferenceAnswer | undefined {
  const state = aliasState(source);
  if (state !== 'live' && state !== 'pinned') return undefined;
  const answer = state === 'live'
    ? { ...tableAnswer(name, name, source.table!, kind, 'live', source.table!.owner), alias: source.alias }
    : pinnedAnswer(name, name, source, kind);
  return answer.binding === 'exported' ? answer : undefined;
}

/** An import naming the name (or `*`) whose alias's source is not held. */
function unheldImport(name: string, sources: ReferenceSources): AliasSource | undefined {
  return sources.aliases.find((a) => (importsByName(a, name) || a.uses.includes('*')) && aliasState(a) !== 'live' && aliasState(a) !== 'pinned');
}

/** resolveImport step 5: unpinned for a pinned kind when every step was gathered, else outside. */
function unheldAnswer(name: string, alias: AliasSource, sources: ReferenceSources): ReferenceAnswer {
  if (alias.pinnedKind) return unpinnedAnswer(name, alias, sources);
  return { ref: name, binding: 'outside', source: 'none', alias: alias.alias };
}

/** The parent's spec of that id in a part's pinned excerpt, compared by nameKey. */
function excerptSpec(name: string, sources: ReferenceSources): unknown {
  const key = nameKey(name);
  return sources.excerpt?.specs.find((s) => typeof s.id === 'string' && nameKey(s.id) === key);
}

/** resolveImport step 8: an unresolved answer names a declared alias whose source exports the name without importing it. */
function withHint(answer: ReferenceAnswer, name: string, sources: ReferenceSources, kind?: ExportKind): ReferenceAnswer {
  if (answer.binding !== 'unresolved') return answer;
  for (const source of sources.aliases) {
    if (importsByName(source, name) || source.uses.includes('*')) continue;
    const found = supplierAnswer(name, source, kind);
    if (found?.publicName) return { ...answer, hint: `"${source.alias}" exports "${found.publicName}" without importing it: add it to its use (use: [${found.publicName}])` };
  }
  return answer;
}

/**
 * reference_resolver.resolveForeign — the foreign step of resolve: the
 * foreign surface snapshots exposing the name, only those of the given
 * provider when one is named.
 */
export function resolveForeign(name: string, provider: string | null, sources: ReferenceSources, kind?: ExportKind): ReferenceAnswer {
  const ref = provider !== null ? `${provider}::${name}` : name;
  // Step 1: the foreign snapshots exposing the name, narrowed by kind and provider.
  const matches = sources.foreign
    .filter((s) => provider === null || isProvidedBy(s, provider))
    .map((s) => snapshotMatch(s, name, kind))
    .filter((m): m is SnapshotMatch => m !== undefined);
  // Step 2: what do the matches say?
  if (matches.length === 0) {
    // Step 3: unresolved.
    return { ref, binding: 'unresolved', source: 'none' };
  }
  if (agree(matches)) {
    // Step 4: exported, source foreign, the alias being the provider.
    const [first] = matches;
    return { ref, binding: 'exported', source: 'foreign', alias: first.snapshot.projectName, producer: first.snapshot.projectId ?? first.snapshot.projectName, ...matchFields(first) };
  }
  // Step 5: ambiguous, naming the providers whose contracts disagree.
  return { ref, binding: 'ambiguous', source: 'foreign', providers: [...new Set(matches.map((m) => m.snapshot.projectName))] };
}

/** Whether foreign matches agree: one provider, or every match the same contract or type. */
function agree(matches: SnapshotMatch[]): boolean {
  const [first] = matches;
  if (matches.every((m) => m.snapshot.projectName === first.snapshot.projectName)) return true;
  return matches.every((m) => sameExport(m, first));
}

/** Two matches carry the same contract, or the same type definition. */
function sameExport(a: SnapshotMatch, b: SnapshotMatch): boolean {
  if (a.entry && b.entry) return sameContract(a.entry, b.entry);
  if (a.exportedType && b.exportedType) return JSON.stringify(typeDefOf(a)) === JSON.stringify(typeDefOf(b));
  return false;
}

/** The definition an exported type names in its snapshot's type closure. */
function typeDefOf(match: SnapshotMatch): unknown {
  return match.snapshot.types.find((t) => t.id === match.exportedType!.type);
}

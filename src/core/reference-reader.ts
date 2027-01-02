import * as path from 'path';
import { aiPathsAt } from '../config/paths.js';
import type { ExportKind, ResolvedExportTable } from '../models/exports.js';
import type { ProjectNode, ResolvedExternal } from '../models/project-family.js';
import type { AliasSection, AliasSource, ReferenceAnswer, ReferenceSources } from '../models/references.js';
import type { InputsLock, ParentExcerpt, PinnedExternal, SurfaceSnapshot } from '../models/specs.js';
import { getProjectRoot } from '../utils/fs.js';
import { externalsRepository } from './externals.js';
import { pins, resolve } from './reference-resolver.js';
import { graph, loadInterfaceSpecs, resolveProjectExports, type PinnedSpecRead } from './specs.js';
import { surfaceRepository } from './surface-repository.js';

// ---------------------------------------------------------------------------
// reference_reader (sdd_core) — gathers what the bound project may read for a
// cross-project reference (its own and live export tables, its inputs lock,
// pins and parent excerpt, its foreign surface snapshots) and asks the pure
// reference resolver. Every read that decides a reference goes through here:
// one reference, the lock-gated pins, a pinned spec, an extension point's
// methods. A read Orchestrator: nothing is cached or written.
// ---------------------------------------------------------------------------

/** A git, hosted or staged member or external: judged against its pin, never read live. */
function isPinnedKind(external: ResolvedExternal | undefined): boolean {
  return external !== undefined && (external.sourceKind === 'git' || external.sourceKind === 'hosted' || external.stage !== undefined);
}

/** A git, hosted or staged member or external: judged against its pin, never read live. */
function pinnedKindAliases(node: ProjectNode | null): Record<string, string> {
  const declared: Record<string, string> = {};
  for (const ext of node?.externals ?? []) {
    if (isPinnedKind(ext)) declared[ext.alias] = ext.project;
  }
  return declared;
}

/** The inputs lock, or the reason it cannot be read (a lock that fails its schema pins nothing). */
function readLockOrProblem(): { lock: InputsLock | null; problem?: string } {
  try {
    return { lock: externalsRepository.readLock() };
  } catch (e) {
    return { lock: null, problem: `the inputs lock cannot be read: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * reference_reader.pinnedInputs — the bound project's pinned inputs as the
 * reference resolver decides them: each git or hosted member or external with
 * its lock entry and the snapshot that entry names, or the problem.
 */
export function pinnedInputs(): PinnedExternal[] {
  // Step 1: the graph's pinned-kind aliases, each with the producer id its declaration names.
  const declared = pinnedKindAliases(graph().nodes.find((n) => n.namespace === '') ?? null);
  // Step 2: the inputs lock.
  const { lock, problem } = readLockOrProblem();
  const snapshots: Record<string, SurfaceSnapshot> = {};
  // Step 3: for each pinned-kind alias.
  for (const alias of Object.keys(declared)) {
    // Step 4: its snapshot file, absent when missing or unreadable.
    const snapshot = externalsRepository.readSnapshot(alias);
    if (snapshot) snapshots[alias] = snapshot;
  }
  // Step 5: which of them hold a pin.
  const decided = pins(declared, lock, snapshots);
  // Step 6: the pinned inputs (an unreadable lock is the problem of every alias it would have pinned).
  return problem ? decided.map((p) => (p.entry ? p : { ...p, problem })) : decided;
}

/** One alias of the bound root as the resolver reads it. */
function aliasSourceOf(node: ProjectNode, alias: string, pinned: PinnedExternal[]): AliasSource {
  const part = node.parts.some((p) => p.alias === alias);
  const external = node.externals.find((e) => e.alias === alias);
  const pinnedKind = !part && isPinnedKind(external);
  const key = node.aliases.get(alias);
  const table: ResolvedExportTable | undefined = !part && !pinnedKind && key !== undefined && key !== '' ? resolveProjectExports(key) : undefined;
  const pin = pinned.find((p) => p.alias === alias);
  return {
    alias,
    part,
    pinnedKind,
    ...(table ? { table } : {}),
    ...(pinnedKind && pin ? { pin } : {}),
    uses: node.imports.find((i) => i.alias === alias)?.use ?? [],
    section: sectionOf(node, alias, part, external),
  };
}

/** The project.yaml section an alias is declared under: its import's, else a part's or a member's `members`, an external's `externals`. */
function sectionOf(node: ProjectNode, alias: string, part: boolean, external: ResolvedExternal | undefined): AliasSection {
  const declared = node.imports.find((i) => i.alias === alias)?.section;
  if (declared) return declared;
  return !part && external?.role === 'external' ? 'externals' : 'members';
}

/** Every alias the bound root declares: parts, members and externals, in declaration order. */
function declaredAliases(node: ProjectNode): string[] {
  return [...new Set([
    ...node.parts.map((p) => p.alias),
    ...node.imports.map((i) => i.alias),
    ...node.aliases.keys(),
    ...node.externals.map((e) => e.alias),
  ])];
}

/** A part opened alone: the parent's pinned excerpt, counted only with the lock's parent entry. */
function partExcerpt(): ParentExcerpt | undefined {
  // Step 5: the inputs lock for the parent's entry (only a part's lock holds one).
  const entry = readLockOrProblem().lock?.parent;
  if (!entry) return undefined;
  // Step 6: the parent's pinned excerpt, as a pin counts: with its entry.
  const excerpt = externalsRepository.readExcerpt(entry.project);
  return excerpt && excerpt.project === entry.project ? excerpt : undefined;
}

/**
 * reference_reader.referenceSources — everything the bound project may read
 * for a cross-project reference, gathered once and complete.
 */
export function referenceSources(): ReferenceSources {
  // Step 1: the graph: the id, the aliases and their `use` imports.
  const node = graph().nodes.find((n) => n.namespace === '') ?? null;
  // Step 2: the own L0 table and the live tables of the producers the scan read.
  const ownTable = resolveProjectExports();
  // Step 3: the pinned inputs, lock-gated, onto their aliases.
  const pinned = pinnedInputs();
  const aliases = node ? declaredAliases(node).map((alias) => aliasSourceOf(node, alias, pinned)) : [];
  // Steps 4-6: a part opened alone reads its parent's pinned excerpt.
  const excerpt = partExcerpt();
  // Step 7: the foreign surface snapshots under .wai/surfaces/.
  const foreign = surfaceRepository.listSnapshots();
  // Step 8: the sources, marked complete.
  return { ownId: node?.id ?? '', ownTable, aliases, ...(excerpt ? { excerpt } : {}), foreign, complete: true };
}

/**
 * reference_reader.resolveReference — one cross-project reference of the
 * bound project, answered by the resolver over every source.
 */
export function resolveReference(ref: string, kind?: ExportKind): ReferenceAnswer {
  // Step 1: the bound project's sources, complete.
  const sources = referenceSources();
  // Steps 2-3: the resolver's answer.
  return resolve(ref, sources, kind);
}

/** The kind a spec read asks the resolver for: a contract for a component or an interface, a type for a type. */
function exportKindOf(kind: string | undefined): ExportKind | undefined {
  if (kind === 'type') return 'type';
  return kind === 'component' || kind === 'interface' ? 'component' : undefined;
}

/** The pin's record a read carries beside its entry: the alias, the producer, the snapshot file and its StateId. */
function pinnedBase(alias: string, answer: ReferenceAnswer): Omit<PinnedSpecRead, 'kind' | 'id' | 'spec'> {
  const root = getProjectRoot();
  const file = path.relative(root, path.join(aiPathsAt(root).root(), 'externals', `${alias}.yaml`)).split(path.sep).join('/');
  const stateId = answer.snapshot?.stateId;
  return { alias, project: answer.producer ?? '', file, ...(stateId !== undefined ? { stateId } : {}) };
}

/**
 * reference_reader.readPinnedSpec — a spec of an EXTERNAL read from the pin
 * this project holds of it, by `alias::name`; null when the alias is no
 * declared external, it holds no pin, or the pin holds no such name.
 */
export function readPinnedSpec(kind: string | undefined, id: string): PinnedSpecRead | null {
  const at = id.indexOf('::');
  if (at <= 0) return null;
  const alias = id.slice(0, at);
  const name = id.slice(at + 2);
  // A member's alias is no external: its specs are read under its key.
  if (!graph().nodes.find((n) => n.namespace === '')?.externals.some((e) => e.alias === alias && e.role === 'external')) return null;
  const answer = resolveReference(id, exportKindOf(kind));
  if (answer.source !== 'pinned' || !answer.snapshot) return null;
  const base = pinnedBase(alias, answer);
  if (answer.entry) return { ...base, kind: 'interface', id: answer.entry.id, spec: answer.entry };
  if (kind !== undefined && kind !== 'type') return null;
  const definition = pinnedTypeDefinition(answer.snapshot, answer.exportedType?.id ?? name);
  return definition ? { ...base, kind: 'type', id: answer.exportedType?.id ?? name, ...definition } : null;
}

/** The definition a pinned snapshot holds for the type it exports under `name`, else one its shapes carry. */
function pinnedTypeDefinition(snapshot: SurfaceSnapshot, name: string): { spec: unknown; carriedBy?: string[] } | undefined {
  // An exported type by its public name.
  const exported = (snapshot.exportedTypes ?? []).find((t) => t.id === name);
  if (exported) {
    const def = snapshot.types.find((t) => t.id === exported.type);
    return def ? { spec: def } : undefined;
  }
  // Else a type the pinned shapes carry: by its closure id, or the local segment of exactly one.
  const def = carriedType(snapshot, name);
  return def ? { spec: def, carriedBy: carriersOf(snapshot, def.id) } : undefined;
}

/** A type of the snapshot's closure by its id, or by the local segment of exactly one id. */
function carriedType(snapshot: SurfaceSnapshot, name: string): SurfaceSnapshot['types'][number] | undefined {
  const segment = (id: string): string => (id.includes('::') ? id.slice(id.lastIndexOf('::') + 2) : id);
  const bySegment = snapshot.types.filter((t) => segment(t.id) === name);
  return snapshot.types.find((t) => t.id === name) ?? (bySegment.length === 1 ? bySegment[0] : undefined);
}

/** The public names whose pinned shapes reach the type `target`. */
function carriersOf(snapshot: SurfaceSnapshot, target: string): string[] {
  const byId = new Map(snapshot.types.map((d) => [d.id, d] as const));
  const tokens = (text: string | undefined): string[] => (text ?? '').match(/[A-Za-z0-9_][A-Za-z0-9_-]*(?:::[A-Za-z0-9_-]+)*/g) ?? [];
  const reaches = (start: string[]): boolean => {
    const seen = new Set<string>();
    const queue = [...start];
    while (queue.length > 0) {
      const next = byId.get(queue.shift()!);
      if (!next || seen.has(next.id)) continue;
      if (next.id === target) return true;
      seen.add(next.id);
      for (const f of next.fields) queue.push(...tokens(f.type));
      for (const p of next.params ?? []) queue.push(...tokens(p.type));
      queue.push(...tokens(next.returns));
    }
    return false;
  };
  return [
    ...snapshot.interfaces.filter((e) => reaches(e.methods.flatMap((m) => [...(m.params ?? []).map((p) => p.type), m.returns ?? ''].flatMap(tokens)))).map((e) => e.id),
    ...(snapshot.exportedTypes ?? []).filter((t) => reaches([t.type])).map((t) => t.id),
  ];
}

/**
 * reference_reader.extensionPointMethods — the method names an `alias::name`
 * extension point declares, resolved as the owner's gate resolves it; null
 * when it binds to no exported contract of role implement.
 */
export function extensionPointMethods(ref: string): string[] | null {
  if (ref.indexOf('::') <= 0) return null;
  const answer = resolveReference(ref, 'component');
  if (answer.binding !== 'exported') return null;
  if (answer.source === 'live') return liveContractMethods(answer);
  if (answer.source !== 'pinned' && answer.source !== 'foreign') return null;
  const entry = answer.entry;
  if (!entry || entry.role !== 'implement') return null;
  return entry.methods.map((m) => m.name).filter((n): n is string => typeof n === 'string');
}

/** A live entry's exported contract methods: the narrowed interface it names, else every contract of its component. */
function liveContractMethods(answer: ReferenceAnswer): string[] | null {
  const entry = answer.export;
  if (!entry || entry.role !== 'implement' || !entry.component) return null;
  return loadInterfaceSpecs()
    .filter((i) => i.component === entry.component && (entry.interface === undefined || i.id === entry.interface))
    .flatMap((i) => i.methods.map((m) => m.name));
}

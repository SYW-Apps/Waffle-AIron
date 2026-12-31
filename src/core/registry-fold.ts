import * as path from 'path';
import { files } from '../io/index.js';
import {
  deleteSpec,
  invalidateSpecCache,
  snapshotSpecFiles,
  loadComponentSpecs,
  loadImplementationSpecs,
  loadInterfaceSpecs,
  loadSubsystemSpecs,
  loadSystemSpec,
  loadTypeSpecs,
  moveMethods,
  rewriteSpecRefs,
  saveSpec,
  type RefPosition,
} from './specs.js';
import { keptRegistries } from '../models/index.js';
import { getProjectRoot } from '../utils/fs.js';
import type { ComponentSpec, ImplementationSpec, InterfaceSpec, LintAllow } from '../models/index.js';
import type { WritableSpecKind } from './specs.js';

// ---------------------------------------------------------------------------
// core_orchestrator.foldWriteRegistries — the 7.0 retirement of the Registry
// as a write path. A Registry is a directory of live things a Supervisor
// keeps; one that writes a Store is folded into that Store: its methods move
// there (moveMethods carries narratives, intents, findings and code linkage
// and retargets every caller), every other reference follows, and its specs
// go. Each Registry is folded whole or refused whole.
// ---------------------------------------------------------------------------

/** One write-path Registry folded into its Store, planned or written (folded_registry). */
export interface FoldedRegistry {
  registry: string;
  store: string;
  methods: string[];
  retargeted: string[];
  joined: string[];
  deleted: string[];
  mentions: string[];
}

/** The plan, or the result, of folding every write-path Registry (registry_fold). */
export interface RegistryFold {
  applied: boolean;
  folded: FoldedRegistry[];
  refused: string[];
}

/** The component fields the fold knows how to carry onto the Store, or drop with the Registry. */
const MERGED_FIELDS: ReadonlySet<string> = new Set([
  'id', 'name', 'description', 'subsystem', 'group', 'componentType', 'owns', 'dependsOn',
  'settings', 'lint', 'status', 'createdAt', 'updatedAt', 'previousIds',
]);

/** Whether a component field holds anything: an empty list or object is the schema's default, not content. */
function holds(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value as object).length > 0;
  return true;
}

/** A dependency a Store may hold: another Store, an Adapter, or pure logic. */
function storeMayHold(dep: ComponentSpec): boolean {
  return dep.componentType === 'Store' || dep.componentType === 'Adapter'
    || (dep.componentType === 'Orchestrator' && dep.dependencyClass === 'pure');
}


/** The Store a write-path Registry folds into, or why none is decidable. */
function storeOf(registry: ComponentSpec, owner: ComponentSpec | undefined, byId: Map<string, ComponentSpec>): string | { why: string } {
  const stores = registry.dependsOn.filter((d) => byId.get(d)?.componentType === 'Store');
  if (stores.length === 1) return stores[0];
  if (stores.length > 1) return { why: `it depends on ${stores.length} Stores (${stores.join(', ')}), so which one holds its records is not decidable — keep one dependency and fold again` };
  const members = (owner?.owns ?? []).filter((m) => byId.get(m)?.componentType === 'Store');
  if (members.length === 1) return members[0];
  return { why: members.length === 0
    ? 'it depends on no Store and no Repository owning it holds one, so there is no Store to fold into'
    : `its Repository "${owner!.id}" owns ${members.length} Stores (${members.join(', ')}), so which one holds its records is not decidable — depend on one and fold again` };
}

/** The component that owns `memberId`, the first to claim it, or undefined. */
function byOwner(byId: Map<string, ComponentSpec>, memberId: string): string | undefined {
  return [...byId.values()].find((c) => c.owns.includes(memberId))?.id;
}

/** The implementation realizing the Store's receiving contract (`i<store>`, else its first), or undefined. */
function storeImplementation(storeId: string, contracts: InterfaceSpec[], implementations: ImplementationSpec[]): ImplementationSpec | undefined {
  const receiving = contracts.find((c) => c.component === storeId && c.id === `i${storeId}`) ?? contracts.find((c) => c.component === storeId);
  return receiving ? implementations.find((i) => i.contract === receiving.id) : undefined;
}

/**
 * Why the Registry's implementation-level linkage cannot all be kept on the
 * Store's implementation, or undefined when it can. The Store's implementation
 * holds one integration harness (simPath), one default conformance tier and
 * one opaque `ext`, and each applies to every method it realizes:
 *  - simPath: the Registry's is carried where the Store's names none (a
 *    harness may cover several components); two distinct ones are refused;
 *  - conformance and ext: never carried, since that would change what applies
 *    to the Store's own methods, so they must already agree (unset counts).
 * Joined lists (reaches, injectedParams) never conflict.
 */
function linkageConflict(
  store: ComponentSpec,
  contracts: InterfaceSpec[],
  implementations: ImplementationSpec[],
  leaving: ImplementationSpec[],
): string | undefined {
  if (leaving.length === 0) return undefined;
  const target = storeImplementation(store.id, contracts, implementations);
  const targetName = target ? `"${target.id}"` : `"${store.id}" (no implementation yet)`;
  const conflicts: string[] = [];
  const differ = (field: 'simPath' | 'conformance' | 'ext', label: string, unsetCounts: boolean): void => {
    // Each distinct value, with the implementations naming it.
    const values = new Map<string, string[]>();
    const add = (value: unknown, who: string): void => {
      if (!holds(value) && !unsetCounts) return;
      const key = holds(value) ? JSON.stringify(value) : '';
      values.set(key, [...(values.get(key) ?? []), who]);
    };
    add(target ? (target as Record<string, unknown>)[field] : undefined, targetName);
    for (const impl of leaving) add((impl as Record<string, unknown>)[field], `"${impl.id}"`);
    if (values.size <= 1) return;
    const named = [...values].map(([v, who]) => {
      const what = v === '' ? 'none' : field === 'ext' ? 'its own' : JSON.parse(v);
      return `${who.join(', ')}: ${what}`;
    });
    conflicts.push(`${label} differ (${named.join('; ')})`);
  };
  differ('simPath', 'the integration harnesses (simPath)', false);
  differ('conformance', 'the default conformance tiers', true);
  differ('ext', 'the ext data', true);
  if (conflicts.length === 0) return undefined;
  return `its implementation's linkage cannot all be kept on its Store's, which holds one of each: ${conflicts.join(', and ')} — folding would drop one unnamed, so reconcile them by hand (one harness covering both, one tier, one ext) and fold again`;
}

/** Why the Registry cannot be folded into `store`, or undefined when it can. */
function refusal(
  registry: ComponentSpec,
  store: ComponentSpec,
  byId: Map<string, ComponentSpec>,
  contracts: InterfaceSpec[],
  implementations: ImplementationSpec[],
): string | undefined {
  if (registry.owns.length > 0) return `it owns members (${registry.owns.join(', ')}), which no building block may`;
  const carried = Object.keys(registry).filter((k) => !MERGED_FIELDS.has(k) && holds((registry as Record<string, unknown>)[k]));
  if (carried.length > 0) return `it carries ${carried.join(', ')}, which the fold does not merge onto a Store — move or remove ${carried.length === 1 ? 'it' : 'them'} first`;
  const registryOwner = byOwner(byId, registry.id);
  const storeOwner = byOwner(byId, store.id);
  if (registryOwner && storeOwner && registryOwner !== storeOwner) {
    return `its owner "${registryOwner}" would come to own its Store "${store.id}", which "${storeOwner}" already owns — a block has one owner (SHARED_OWNED_MEMBER): give the Store one owner first`;
  }
  // A standalone Store the owner would come to own becomes private to it: a
  // component outside the owner that depends on it would then reach a member
  // it may not (VISIBILITY_VIOLATION, or SUPERVISION_STATE_INTRUSION).
  if (registryOwner && !storeOwner) {
    const inside = new Set([registry.id, registryOwner, ...(byId.get(registryOwner)?.owns ?? [])]);
    const outside = [...byId.values()].filter((c) => !inside.has(c.id) && c.dependsOn.includes(store.id)).map((c) => c.id);
    if (outside.length > 0) {
      return `its owner "${registryOwner}" would come to own its Store "${store.id}", which ${outside.map((id) => `"${id}"`).join(', ')} also depend${outside.length === 1 ? 's' : ''} on — a member of "${registryOwner}" is private to it (VISIBILITY_VIOLATION or SUPERVISION_STATE_INTRUSION): route those dependants through the owner first`;
    }
  }
  if (registry.subsystem !== store.subsystem) return `it lives in subsystem "${registry.subsystem}" and its Store "${store.id}" in "${store.subsystem}"`;
  const others = registry.dependsOn.filter((d) => d !== store.id);
  // The Store sits in the Registry's subsystem, so an edge the Registry holds
  // crosses no other boundary when the Store holds it: only the stereotype is judged.
  const illegal = others.filter((d) => { const dep = byId.get(d); return !dep || !storeMayHold(dep); });
  if (illegal.length > 0) {
    return `it depends on ${illegal.map((d) => `"${d}" (${byId.get(d)?.componentType ?? 'unresolved'})`).join(', ')}, which a Store may not hold (only another Store, an Adapter or pure logic) — move that work to the workflow that calls it first`;
  }
  const own = contracts.filter((c) => c.component === registry.id);
  if (own.some((c) => holds((c as Record<string, unknown>).implements))) return 'its contract implements an abstraction, which its Store does not';
  // An implementation's own code linkage beyond its file, injections, reaches
  // and harness belongs to one component's realization: never merged.
  for (const impl of implementations.filter((i) => own.some((c) => c.id === i.contract))) {
    const linked = (['bindings', 'router', 'settingBindings'] as const).filter((k) => holds((impl as Record<string, unknown>)[k]));
    if (linked.length > 0) return `its implementation "${impl.id}" carries ${linked.join(', ')}, which the fold does not merge onto the Store's implementation`;
  }
  // Implementation-level linkage the Store's implementation holds one of: two
  // distinct values cannot both be kept, so the fold is refused for the author
  // to reconcile rather than keeping one and dropping the other unnamed.
  const linkage = linkageConflict(store, contracts, implementations, implementations.filter((i) => own.some((c) => c.id === i.contract)));
  if (linkage) return linkage;
  const methods = own.flatMap((c) => c.methods.map((m) => m.name));
  const twice = methods.filter((m, i) => methods.indexOf(m) !== i);
  if (twice.length > 0) return `two of its contracts declare ${[...new Set(twice)].join(', ')}`;
  const declared = new Set(contracts.filter((c) => c.component === store.id).flatMap((c) => c.methods.map((m) => m.name)));
  const clash = methods.filter((m) => declared.has(m));
  if (clash.length > 0) return `"${store.id}" already declares ${clash.map((m) => `"${m}"`).join(', ')} — rename one side first (sdd_rename_method)`;
  const held = new Map((store.settings ?? []).map((s) => [s.name, JSON.stringify(s)]));
  const settingClash = (registry.settings ?? [])
    .filter((s) => held.has(s.name) && held.get(s.name) !== JSON.stringify(s))
    .map((s) => s.name);
  if (settingClash.length > 0) return `"${store.id}" already declares the setting${settingClash.length === 1 ? '' : 's'} ${settingClash.join(', ')}`;
  return undefined;
}

/**
 * The tree a plan reads for its next Registry: the view as a planned fold of
 * `registry` into `store` writes it — the Registry gone, every dependsOn and
 * owns naming it naming the Store (duplicates and a self-dependency dropped),
 * the Store holding the joined dependencies and the settings it lacks, and its
 * receiving contract the Registry's methods. So a plan refuses exactly what
 * the write, reading the tree the earlier folds left, refuses.
 */
function planFold(view: { components: ComponentSpec[]; contracts: InterfaceSpec[]; implementations: ImplementationSpec[] }, registry: ComponentSpec, store: string, joined: string[]): void {
  // The implementations first, while the contracts still say which are the
  // Registry's: they go, and the Store's receiving one takes the harness the
  // write carries onto it (so the next Registry's harness is judged against it).
  const leavingContracts = new Set(view.contracts.filter((c) => c.component === registry.id).map((c) => c.id));
  const leaving = view.implementations.filter((i) => leavingContracts.has(i.contract));
  const harness = leaving.find((i) => i.simPath)?.simPath;
  const target = storeImplementation(store, view.contracts, view.implementations);
  view.implementations = view.implementations.filter((i) => !leavingContracts.has(i.contract));
  if (harness && target && !target.simPath) {
    view.implementations = view.implementations.map((i) => (i === target ? { ...i, simPath: harness } : i));
  } else if (!target && leaving.length > 0) {
    // The method move creates the Store's implementation; it carries the harness.
    const receiving = view.contracts.find((c) => c.component === store && c.id === `i${store}`) ?? view.contracts.find((c) => c.component === store);
    view.implementations.push({ id: `${store}_impl`, contract: receiving?.id ?? `i${store}`, methods: [], ...(harness ? { simPath: harness } : {}) } as unknown as ImplementationSpec);
  }
  const retarget = (ids: string[], self: string): string[] => unique(ids.map((d) => (d === registry.id ? store : d))).filter((d) => d !== self);
  view.components = view.components.filter((c) => c.id !== registry.id).map((c) => {
    const next = { ...c, dependsOn: retarget(c.dependsOn, c.id), owns: retarget(c.owns, c.id) };
    if (c.id !== store) return next;
    return { ...next, dependsOn: unique([...next.dependsOn, ...joined]), settings: [...(c.settings ?? []), ...missing(c.settings ?? [], registry.settings ?? [])] };
  });
  const arriving = view.contracts.filter((c) => c.component === registry.id).flatMap((c) => c.methods);
  const receiving = view.contracts.find((c) => c.component === store && c.id === `i${store}`) ?? view.contracts.find((c) => c.component === store);
  view.contracts = view.contracts.filter((c) => c.component !== registry.id).map((c) => (c === receiving ? { ...c, methods: [...c.methods, ...arriving] } : c));
  if (!receiving && arriving.length > 0) view.contracts.push({ id: `i${store}`, component: store, methods: arriving } as InterfaceSpec);
}

/** The project configuration's file, which the method move rewrites when it rekeys the debt register. */
const configFile = (): string => path.join(getProjectRoot(), '.wai', 'project.yaml');

/**
 * core_orchestrator.snapshotTree — the bytes of every spec file of the bound
 * tree and of its .wai/project.yaml, keyed by path: what a fold's failed write
 * puts back.
 */
export function snapshotTree(): Map<string, string> {
  const snapshot = snapshotSpecFiles();
  if (files.exists(configFile())) snapshot.set(configFile(), files.readText(configFile()));
  return snapshot;
}

/** The entries of `add` that `list` does not already hold, compared whole: a rerun after a failed write adds nothing twice. */
function missing<T>(list: T[], add: T[]): T[] {
  const held = new Set(list.map((x) => JSON.stringify(x)));
  return add.filter((x) => !held.has(JSON.stringify(x)));
}

/**
 * core_orchestrator.restoreSpecTree — put the spec tree and the project
 * configuration back as `before` held them: every file whose bytes differ
 * is written back (its folder made again when the fold removed it), every
 * spec file `before` does not hold is removed, and the loader's cache is
 * dropped so the next read sees the restored tree. Answers how many files
 * it put back or removed.
 */
export function restoreSpecTree(before: Map<string, string>): number {
  const now = snapshotTree();
  let restored = 0;
  for (const [file, text] of before) {
    if (now.get(file) === text) continue;
    files.ensureDir(path.dirname(file));
    files.writeText(file, text);
    restored += 1;
  }
  for (const file of now.keys()) {
    if (before.has(file)) continue;
    files.removeFileIfPresent(file);
    restored += 1;
  }
  invalidateSpecCache();
  return restored;
}

/** Every spec of the bound tree, with the kind and id a write addresses it by. */
function everySpec(): { kind: WritableSpecKind; id: string; spec: any }[] {
  const out: { kind: WritableSpecKind; id: string; spec: any }[] = [];
  const system = loadSystemSpec();
  if (system) out.push({ kind: 'system', id: system.name, spec: system });
  for (const spec of loadSubsystemSpecs()) out.push({ kind: 'subsystem', id: spec.id, spec });
  for (const spec of loadComponentSpecs()) out.push({ kind: 'component', id: spec.id, spec });
  for (const spec of loadInterfaceSpecs()) out.push({ kind: 'interface', id: spec.id, spec });
  for (const spec of loadImplementationSpecs()) out.push({ kind: 'implementation', id: spec.id, spec });
  for (const spec of loadTypeSpecs()) out.push({ kind: 'type', id: spec.id, spec });
  return out.filter((s) => !s.id.includes('::'));
}

/** Retarget one lint allow list's sites and covered units from the Registry to the Store; true when anything changed. */
function retargetAllows(allows: LintAllow[] | undefined, from: string, to: string): boolean {
  let changed = false;
  for (const allow of allows ?? []) {
    if (allow.at === from) { allow.at = to; changed = true; }
    if (allow.covers) {
      const next = allow.covers.map((u) => (u === from ? to : u.startsWith(`${from}.`) ? `${to}${u.slice(from.length)}` : u));
      if (next.some((u, i) => u !== allow.covers![i])) { allow.covers = next; changed = true; }
    }
  }
  return changed;
}

/**
 * What the method move left on the Registry's contracts and implementations,
 * carried onto the Store's receiving contract and its implementation before
 * those specs go: the lint allows keyed on no moved method, and the
 * implementation-level code linkage its moved methods are realized under —
 * the injected parameters and the reaches (each joined), and the integration
 * harness (simPath) when the Store's implementation names none (two distinct
 * ones are refused before the fold starts).
 */
function carryLeftovers(gone: ReadonlySet<string>, storeId: string): void {
  const contracts = loadInterfaceSpecs();
  const implementations = loadImplementationSpecs();
  const receiving = contracts.find((c) => c.component === storeId && c.id === `i${storeId}`) ?? contracts.find((c) => c.component === storeId);
  const realizing = receiving ? implementations.find((i) => i.contract === receiving.id) : undefined;
  const carry = (from: { lint?: { allow?: LintAllow[] } }[], to: any, kind: WritableSpecKind): void => {
    if (!to) return;
    const left = missing(to.lint?.allow ?? [], from.flatMap((s) => s.lint?.allow ?? []));
    if (left.length === 0) return;
    const next = structuredClone(to);
    next.lint = { ...(next.lint ?? {}), allow: [...(next.lint?.allow ?? []), ...structuredClone(left)] };
    saveSpec(kind, next);
  };
  carry(contracts.filter((c) => gone.has(c.id)) as never, receiving, 'interface');
  const left = implementations.filter((i) => gone.has(i.id));
  carry(left as never, realizing, 'implementation');
  if (!realizing) return;
  const current = loadImplementationSpecs().find((i) => i.id === realizing.id) ?? realizing;
  const next = structuredClone(current) as ImplementationSpec & Record<string, unknown>;
  let changed = false;
  for (const key of ['injectedParams', 'reaches'] as const) {
    const joined = unique([...((next[key] as string[] | undefined) ?? []), ...left.flatMap((i) => ((i as Record<string, unknown>)[key] as string[] | undefined) ?? [])]);
    if (joined.length > ((next[key] as string[] | undefined) ?? []).length) { next[key] = joined as never; changed = true; }
  }
  // One harness: the refusal saw to it that the Registry's and the Store's never
  // differ, so the Registry's is carried only where the Store names none. (The
  // default conformance tier and ext are refused unless they already agree.)
  const harness = left.find((i) => i.simPath)?.simPath;
  if (harness && !next.simPath) { next.simPath = harness; changed = true; }
  if (changed) saveSpec('implementation', next);
}

/** A list without repeats, keeping the first occurrence. */
const unique = (list: string[]): string[] => [...new Set(list)];

/**
 * Retarget every reference the method move did not follow, merge the
 * Registry's dependencies, settings and component lint allows onto the Store,
 * and, with `write`, save each spec that changed; answer the specs retargeted.
 */
function retargetReferences(registry: ComponentSpec, storeId: string, joined: string[], gone: ReadonlySet<string>, write: boolean): string[] {
  const retargeted: string[] = [];
  const remap = (ref: string, position: RefPosition): string =>
    (ref === registry.id && (position === 'component' || position === 'entity-class' || position === 'auth-source') ? storeId : ref);
  for (const { kind, id, spec } of everySpec()) {
    if (kind !== 'system' && kind !== 'subsystem' && kind !== 'type' && gone.has(id)) continue;
    const subject = structuredClone(spec);
    let changed = rewriteSpecRefs(subject, remap);
    if (retargetAllows(subject.lint?.allow, registry.id, storeId)) changed = true;
    for (const method of subject.methods ?? []) if (retargetAllows(method?.lint?.allow, registry.id, storeId)) changed = true;
    if (kind === 'component') {
      const dependsOn = unique((subject.dependsOn ?? []) as string[]).filter((d) => d !== id);
      const owns = unique((subject.owns ?? []) as string[]);
      if (dependsOn.length !== (subject.dependsOn ?? []).length || owns.length !== (subject.owns ?? []).length) changed = true;
      subject.dependsOn = dependsOn;
      subject.owns = owns;
      if (id === storeId) {
        subject.dependsOn = unique([...subject.dependsOn, ...joined]);
        const settings = missing(subject.settings ?? [], registry.settings ?? []);
        if (settings.length > 0) subject.settings = [...(subject.settings ?? []), ...structuredClone(settings)];
        const carried = structuredClone(registry.lint?.allow ?? []);
        retargetAllows(carried, registry.id, storeId);
        const allows = missing(subject.lint?.allow ?? [], carried);
        if (allows.length > 0) subject.lint = { ...(subject.lint ?? {}), allow: [...(subject.lint?.allow ?? []), ...allows] };
        if (joined.some((d) => !(spec.dependsOn ?? []).includes(d)) || settings.length > 0 || allows.length > 0) changed = true;
      }
    }
    if (!changed) continue;
    if (write) saveSpec(kind, subject);
    retargeted.push(`${kind} ${id}`);
  }
  return retargeted;
}

/**
 * core_orchestrator.retargetFolded — every reference the method move did not
 * follow, retargeted from the Registry to its Store: with `apply`, what the
 * move left on the Registry's contracts and implementations (`gone`) carried
 * onto the Store's first, then each spec saved; without it, only planned.
 * Answers the specs retargeted, as "<kind> <id>".
 */
export function retargetFolded(registry: string, store: string, joined: string[], gone: string[], apply: boolean): string[] {
  // Step 1: the Registry as it stands (the move left its component in place).
  const spec = loadComponentSpecs().find((c) => c.id === registry);
  if (!spec) return [];
  const leaving = new Set(gone);
  // Steps 2-3: with apply, the leftovers of its contracts and implementations first.
  if (apply) carryLeftovers(leaving, store);
  // Steps 4-7: each referrer, retargeted and, with apply, saved; step 8 answers them.
  return retargetReferences(spec, store, joined, leaving, apply);
}

/**
 * core_orchestrator.foldWriteRegistries — plan, and with `apply` write, the
 * fold of every write-path Registry of the bound project's own tree into its
 * Store. Each Registry folds whole or not at all: a write that fails puts the
 * spec tree back as it stood before that Registry's fold and refuses it.
 * Idempotent; without apply nothing is written.
 */
export function foldWriteRegistries(apply: boolean): RegistryFold {
  // Steps 1-3: the tree as stored.
  const components = loadComponentSpecs();
  const contracts = loadInterfaceSpecs();
  const implementations = loadImplementationSpecs();
  const byId = new Map(components.map((c) => [c.id, c]));

  // Step 4: the write-path Registries of the bound project's own tree, in id
  // order: one that depends on a Store (a Supervisor keeping it or not), or
  // that a Repository owns and no Supervisor keeps.
  // The one reading of which Registries a Supervisor keeps, registry-shape's too.
  const kept = new Set(components.flatMap((c) => keptRegistries(c, components, contracts, implementations)));
  const ownerOf = (id: string): ComponentSpec | undefined => components.find((c) => c.owns.includes(id));
  const candidates = components
    .filter((c) => !c.id.includes('::') && c.componentType === 'Registry' && c.abstract !== true)
    .filter((c) => c.dependsOn.some((d) => byId.get(d)?.componentType === 'Store') || (ownerOf(c.id)?.componentType === 'Repository' && !kept.has(c.id)))
    .sort((a, b) => a.id.localeCompare(b.id));

  // Step 5: the tree a plan reads — the stored one, with each planned fold
  // applied as the write would apply it, so a plan refuses what the write refuses.
  const view = { components, contracts, implementations };
  const folded: FoldedRegistry[] = [];
  const refused: string[] = [];

  // Step 6: each Registry on its own, read from the tree as the folds before it left it.
  for (const candidate of candidates) {
    const liveComponents = apply ? loadComponentSpecs() : view.components;
    const liveContracts = apply ? loadInterfaceSpecs() : view.contracts;
    const liveImplementations = apply ? loadImplementationSpecs() : view.implementations;
    const live = new Map(liveComponents.map((c) => [c.id, c]));
    const registry = live.get(candidate.id) ?? candidate;

    // Steps 7-10: its Store, or why it is refused.
    const store = storeOf(registry, liveComponents.find((c) => c.owns.includes(registry.id)), live);
    const why = typeof store === 'string'
      ? refusal(registry, live.get(store)!, live, liveContracts, liveImplementations)
      : store.why;
    if (why !== undefined || typeof store !== 'string') {
      refused.push(`${registry.id}: ${why}`);
      continue;
    }

    const ownContracts = liveContracts.filter((c) => c.component === registry.id);
    const methods = ownContracts.flatMap((c) => c.methods.map((m) => m.name));
    const ownImplementations = liveImplementations.filter((i) => ownContracts.some((c) => c.id === i.contract));
    const joined = registry.dependsOn.filter((d) => d !== store && !(live.get(store)!.dependsOn.includes(d)));
    const deleted = [
      `component ${registry.id}`,
      ...ownContracts.map((c) => `interface ${c.id}`),
      ...ownImplementations.map((i) => `implementation ${i.id}`),
    ];
    const gone = new Set([registry.id, ...ownContracts.map((c) => c.id), ...ownImplementations.map((i) => i.id)]);

    // Steps 11-12: before the first write, the bytes of every spec file and of the project configuration.
    const before = apply ? snapshotTree() : undefined;
    let mentions: string[] = [];
    let retargeted: string[] = [];
    // Steps 13-19: the move (14), the retargeting (15) and the deletes (16-18), as one unit.
    try {
      if (methods.length > 0) {
        const report = moveMethods(registry.id, store, methods, undefined, !apply);
        if (report.refusals.length > 0) throw new Error(`the method move refused it (${report.refusals.join('; ')})`);
        mentions = report.mentions;
      }
      retargeted = retargetFolded(registry.id, store, joined, [...gone], apply);
      if (apply) {
        for (const impl of ownImplementations) deleteSpec('implementation', impl.id);
        for (const contract of ownContracts) deleteSpec('interface', contract.id);
        deleteSpec('component', registry.id);
      }
    } catch (e) {
      // Steps 20-23: a refusal of the mover, or a failed write: the tree goes
      // back to the bytes it held before this Registry's fold.
      const message = e instanceof Error ? e.message : String(e);
      const restored = before ? restoreSpecTree(before) : 0;
      refused.push(`${registry.id}: ${message}${restored > 0 ? `; the ${restored} file(s) it had changed were put back as they stood before this fold` : ''}`);
      continue;
    }

    // Step 24: the record, and, in a plan, the fold applied to the view the next Registry reads.
    if (!apply) planFold(view, registry, store, joined);
    folded.push({
      registry: registry.id,
      store,
      methods,
      retargeted,
      joined,
      deleted,
      mentions: mentions.filter((m) => !gone.has(m)),
    });
  }

  // Step 25.
  return { applied: apply, folded, refused };
}

import { files } from '../io/index.js';
import * as path from 'path';
import {
  loadSystemSpec,
  loadSubsystemSpecs,
  loadComponentSpecs,
  loadInterfaceSpecs,
  loadImplementationSpecs,
  loadTypeSpecs,
  loadGroupSpecs,
  groupChain,
  resolveProjectExports,
  graph,
} from './specs.js';
import type { ValidationIssue } from './validation.js';
import { deriveTypeSignature, familyNode, parseTypeExpression, typeIsMany, writtenTypeRefs, isOwnComponentEntry, matchTypeRef, qualifiedTypeId, refTail, methodTypeRefs, relationHealth, typeOwnerComponent, type ExternalStatus, type ProjectNode, type ProjectRelations, type RelationHealth } from '../models/index.js';
import { buildDrawioXml, buildExcalidrawScene } from './diagram-export.js';

// ---------------------------------------------------------------------------
// Interactive architecture canvas — a self-contained single-page app with
// C4-style scoped navigation.
//
// One HTML file, zero network: Cytoscape.js is vendored inline, and the
// export builders (buildDrawioXml / buildExcalidrawScene) are serialized
// verbatim from their TypeScript modules — in-browser exports use the
// CURRENT view and positions (main canvas AND narrative flowcharts).
//
// Navigation model: a VIEW renders exactly one scope's direct children —
// System → top-level subsystems → a subsystem's children (nested subsystems
// + components) → a pattern's members, infinitely deep by ownership.
// Double-click drills in; the breadcrumb navigates back out. "Internals"
// previews each child's own children inside its box WITH their relations
// (micro-layered). "Externals" shows ghost references to out-of-scope
// dependencies. Per-view layout rearrangements persist in localStorage.
//
// SCOPE NOTE (deliberate, revisit in the canvas-engine epic): the model
// projects structure + contracts + flow. Newer component-level semantics —
// durability, emits/subscribesTo event topology, ext maps, method effect
// tags, type invariants, narrative step labels — are NOT projected yet;
// omitting a field here means "not visualized", never "not persisted".
//
// ---------------------------------------------------------------------------

/** How current the findings a drawn view carries are: the gate's answer for the tree as it is now,
 *  the last answer while the gate runs again after a change, or none yet. */
export type FindingsState = 'current' | 'stale' | 'pending';

export interface CanvasModel {
  system: {
    name: string;
    vision?: string;
    targetLanguage?: string;
    databases?: { id: string; name: string; engine: string; description?: string; tables?: string[] }[];
    diagram?: { lineStyle?: 'bezier' | 'straight' | 'taxi'; defaultView?: 'architecture' | 'types' | 'databases' | 'network'; showDatabases?: boolean };
  };
  generatedAt: string;
  /** How current the drawn findings are; absent means current. */
  findingsState?: FindingsState;
  subsystems: {
    id: string;
    name: string;
    description: string;
    targetLanguage?: string;
    status?: string;
    trustedLinks: { subsystem: string; reason: string }[];
    /** The subsystems group this subsystem sits in (absent when ungrouped); presentation only. */
    group?: string;
    /** The group ids from the top-level group down to `group`. */
    groupPath?: string[];
    /** A member project's node (stage 3): its id is the member's key, its name the
     *  alias its parent declares it under; the member's specs hang under it. */
    project?: boolean;
    /** Hosted (stage 7): a member project node's record id, present only when the
     *  caller may read that record — the web app links the node to its page. */
    recordId?: string;
    /** Stage 8: the storage badge of a subsystem a PART holds (it is this
     *  project's own subsystem, stored elsewhere) — `part <alias> · contained`,
     *  `… · ../admin`, `… · git a1b2c3d` — or of a referenced project node. */
    storage?: string;
    /** A declared external that is no project of the family, drawn as a
     *  project node of its own (dashed) that its consumption edges land on. */
    external?: boolean;
    /** Opt-in deep expansion: with Internals on, this subsystem's box renders
     *  its WHOLE subtree (nested boundary boxes + leaf tiles + direct relation
     *  lines) instead of one layer. Never set by buildCanvasModel — the hosted
     *  environment adapter stamps it on unit-derived frames. Absent ⇒ the
     *  engine behaves exactly as before. */
    deepInternals?: boolean;
  }[];
  components: {
    id: string;
    name: string;
    description: string;
    subsystem: string;
    componentType: string;
    transport?: string;
    status?: string;
    public: boolean;
    /** The L0 gateway entry id this component backs (the OpenAPI operation tag),
     *  present only for a component published in the system's public surface. */
    apiTag?: string;
    /** An abstraction (`abstract: true`): drawn with an «abstract» mark, no change of grouping or layout. */
    abstract?: boolean;
    /** The components group this component sits in (absent when ungrouped); presentation only. */
    group?: string;
    /** The group ids from the top-level group down to `group`. */
    groupPath?: string[];
    owner?: string;
    owns: string[];
    dependsOn: string[];
    interfaces: {
      id: string;
      name: string;
      description: string;
      methods: {
        name: string;
        description: string;
        signature: string;
        returns: string;
        params?: { name: string; type: string; optional?: boolean }[];
        /** Where the method takes its params and returns from, shown beside its signature ("from X"). */
        signatureFrom?: string;
        endpoint?: unknown;
        guarantees?: string[];
      }[];
    }[];
    narratives: {
      method: string;
      /** The implementation (L4 id) the narrative belongs to, for the reference a reviewer copies. */
      implementation?: string;
      steps: {
        n: number;
        text: string;
        /** The step's one-line title, when it has one: the flowchart box shows it in place of the kind's own text. */
        title?: string;
        kind: string;
        call?: { component: string; method: string };
        // flow config (present per kind; names kept short — this JSON ships inline in the HTML)
        cond?: string;
        onTrue?: number;
        onFalse?: number;
        on?: string;
        cases?: { value: string; step: number }[];
        defaultStep?: number;
        loopKind?: string;
        over?: string;
        end?: number;
        catches?: { error: string; step: number }[];
        fin?: number;
        to?: number;
        /** parallel: arm entry steps (contiguous ordered sub-regions of the body). */
        branches?: { step: number; name?: string }[];
        /** call/dispatch: fire-and-forget — failure does not propagate to this flow. */
        detach?: boolean;
        outcome?: string;
        err?: string;
      }[];
    }[];
    /** Opaque external references surfaced on the canvas element (see ExternalLinkSchema).
     *  wairon never fetches them; an `implementation` link is the external source-of-record. */
    externalLinks?: { url: string; type: string; label?: string }[];
    /** The source files the component's implementations name, project-relative as written, each with the contract methods realized there and `sharedWith`, the other components of the project whose implementations name the same file (a pattern's own members left out); absent when none. The canvas offers them to the developer's editor on the local development server only; a shared snapshot leaves them out. */
    sources?: { file: string; methods: string[]; sharedWith?: string[] }[];
    /** Open methods: specified as intent prose instead of steps. */
    intents: { method: string; text: string }[];
  }[];
  /** `consumption`: the edge's ends lie in different projects (or it lands on a
   *  referenced or external project node); `relation`: the CanvasRelation it
   *  takes its health from, present only when the model carries relations.
   *  `kind`: the strongest form the dependency is stated in — `depends` (a
   *  dependsOn entry), `calls` (a narrative call or register step with no
   *  dependsOn beside it), `uses` (a component naming a type another project
   *  owns), `declared` (a project declaring a member or external no other edge
   *  between the two shows), `implements` (a component's contract naming a local
   *  abstraction it realizes; a relation of the design, never folded into another
   *  kind). Absent reads as `depends`. */
  edges: { from: string; to: string; cross: boolean; consumption?: boolean; relation?: string; kind?: CanvasEdgeKind }[];
  /** Relation health, one per consumer→producer pair the edges connect. PRESENT
   *  only when health was computed (empty when nothing is consumed); ABSENT when
   *  it was not — then consumption edges are drawn neutral, "not checked". */
  relations?: CanvasRelation[];
  types: {
    id: string;
    name: string;
    kind: string;
    subsystem?: string;
    fields: { name: string; type: string; optional?: boolean; key?: string; references?: string; when?: string[] }[];
    /** A kinded value-object's discriminator field — marked in its field rows. */
    discriminator?: string;
    methods: { name: string; signature: string; returns: string; description?: string }[];
    /** A signature type's derived text, `(a: T, b?: U): R` — drawn in place of a field list. */
    signature?: string;
    /** An enum's values in declared order — drawn in place of a field list. */
    values?: { name: string; description?: string }[];
    /** A named scalar's primitive — drawn compactly beside its name, with no field rows and no edges. */
    holds?: string;
    /** An open value's wire format (holds any) — drawn beside what it holds. */
    wireFormat?: string;
    /** Interface methods whose params/returns reference this type (usage trace). */
    usedBy: { component: string; method: string }[];
    componentClass?: string;
    database?: string;
    table?: string;
    linkedEntity?: string;
    /** The type group this type sits in (absent for an ungrouped type); presentation only, the type id stays bare and global. */
    group?: string;
    /** The group ids from the top-level group down to `group`, so a client folds containers without walking the tree. */
    groupPath?: string[];
  }[];
  /**
   * The type group tree, parents before children: each group with the types it
   * holds directly (typeCount) and through its descendants (descendantTypeCount).
   * Absent when the tree has no groups.
   */
  typeGroups?: {
    id: string;
    name: string;
    description?: string;
    parent?: string;
    subsystem?: string;
    groupPath: string[];
    typeCount: number;
    descendantTypeCount: number;
  }[];
  /**
   * The groups that hold subsystems or components, parents before children: each
   * with its home subsystem (a components group, or a subsystems group homed in
   * one), parent, chain (top-level group down to itself), intent and responsibility.
   * The canvas draws each as one node on the view that holds it. Absent when none.
   */
  groups?: {
    id: string;
    name: string;
    holds: 'subsystems' | 'components';
    subsystem?: string;
    parent?: string;
    chain: string[];
    intent?: string;
    responsibility?: string;
  }[];
  /** Type → type references derived from field type strings (ERD edges). */
  typeEdges: { from: string; to: string; field: string; card: '1' | '0..1' | '*' }[];
  /** Data-coupling edges: a component depends on another subsystem's data
   *  (uses a type it owns), pointed at that subsystem's published portal. */
  dataEdges: { from: string; to: string }[];
  issues: { severity: string; code: string; message: string; specId?: string }[];
}

/**
 * A node per member project of the graph, keyed by the member's key so the
 * engine's containment (`key::…`) hangs the member's specs under it. It shows
 * the alias the member is declared under, and the description its parent's
 * declaration gives it (a `members` entry), or its own
 * name. Ids stay honest: a subsystem `billing::billing`
 * keeps that id and shows its own name.
 */
function memberProjectNodes(): CanvasModel['subsystems'] {
  const family = graph();
  const top = family.nodes.find((n) => n.namespace === '')?.directory;
  // A member in a `../` sibling checkout is composed like a contained one; its badge says where it is stored.
  const sibling = (dir: string): boolean => top !== undefined && path.relative(top, dir).startsWith('..');
  const contained = family.nodes
    .filter((n) => n.namespace !== '')
    .map((n) => ({
      id: n.namespace,
      name: n.mountAlias ?? n.namespace,
      description: n.memberDescription ?? n.name ?? '',
      trustedLinks: [],
      project: true,
      ...(sibling(n.directory) ? { storage: storageBadge('path', n.directory, undefined) } : {}),
    }));
  // Stage 8: a referenced project member (a git or hosted source) is a project
  // node too — composition decides what is drawn, storage only how it is
  // labelled. Its specs are not read here: it is drawn from outside.
  const rootExternals = family.nodes.find((n) => n.namespace === '')?.externals ?? [];
  const referenced = rootExternals
    .filter((e) => e.role === 'member')
    .map((e) => ({ id: e.alias, name: e.alias, description: '', trustedLinks: [], project: true, storage: storageBadge(e.sourceKind === 'family' ? 'contained' : e.sourceKind, e.directory, e.commit) }));
  // A declared external that is no project of the family (a `../` path outside
  // it, git or hosted) is an external project node of its own, so peers that
  // only consume each other still show their relations.
  const taken = new Set([...contained, ...referenced].map((n) => n.id));
  const external = rootExternals
    .filter((e) => e.role !== 'member' && e.sourceKind !== 'family' && !taken.has(e.alias))
    .map((e) => ({ id: e.alias, name: e.alias, description: e.project === e.alias ? '' : `project ${e.project}`, trustedLinks: [], project: true, external: true, storage: storageBadge(e.sourceKind, e.directory, e.commit) }));
  return [...contained, ...referenced, ...external];
}

/** How a member's storage reads on its badge: contained, its sibling path, or git and its short commit. */
function storageBadge(storage: string, directory: string | undefined, commit: string | undefined): string {
  if (storage === 'git') return `git ${commit ? commit.slice(0, 7) : ''}`.trim();
  if (storage === 'hosted') return 'hosted';
  if (storage === 'unresolved') return 'unresolved';
  if (storage === 'path') return directory ? `../${directory.split(/[\\/]/).pop()}` : 'sibling';
  return 'contained';
}

/** Stage 8: each part subsystem's badge — the part's alias and its storage. */
function partBadges(): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of graph().nodes.find((n) => n.namespace === '')?.parts ?? []) {
    const badge = `part ${part.alias} · ${storageBadge(part.storage, part.directory, part.commit)}`;
    for (const sub of part.subsystems) out.set(sub, badge);
  }
  return out;
}

/** How strongly a canvas edge's dependency is stated, strongest first. */
export type CanvasEdgeKind = 'depends' | 'calls' | 'uses' | 'declared' | 'implements';
// `implements` never competes with the dependency kinds: it is kept as its own edge (see addEdge).
const EDGE_KIND_RANK: Record<CanvasEdgeKind, number> = { depends: 3, calls: 2, uses: 1, declared: 0, implements: -1 };

/**
 * canvas_relation — one consumer-project-to-producer-project relation as the
 * canvas draws it: the health every consumption edge between the two takes,
 * and the detail a reader sees on hover or in the details panel.
 */
export interface CanvasRelation {
  /** `<consumer>→<producer>`: the key a consumption edge names in its `relation`. */
  id: string;
  /** The consuming project's key ('' for the bound root). */
  consumer: string;
  /** The alias the consumer reaches the producer under. */
  producer: string;
  health: RelationHealth;
  /** The uses that are NOT unchanged, with their state and why. */
  uses: { name: string; state: string; detail?: string }[];
  /** How many uses compared unchanged. */
  unchanged: number;
  pinnedCommit?: string;
  pinnedDigest?: string;
  comparedAt: string;
  /** Why the relation is unavailable, when it is. */
  detail?: string;
}

/** What one use is called on the canvas: `publicName`, or `publicName.member`. */
function useLabel(use: ExternalStatus['uses'][number]): string {
  if (use.publicName === undefined) return use.member ?? '(the external)';
  return use.member === undefined || use.member === 'type' ? use.publicName : `${use.publicName}.${use.member}`;
}

/** One consumer's status drawn as a CanvasRelation. */
function relationFrom(id: string, consumer: string, producer: string, status: ExternalStatus, comparedAt: string): CanvasRelation {
  const changed = status.uses.filter((u) => u.state !== 'unchanged');
  const health = relationHealth(status);
  return {
    id, consumer, producer, health,
    uses: changed.map((u) => ({ name: useLabel(u), state: u.state, ...(u.detail !== undefined ? { detail: u.detail } : {}) })),
    unchanged: status.uses.length - changed.length,
    ...(status.pinnedCommit !== undefined ? { pinnedCommit: status.pinnedCommit } : {}),
    ...(status.pinnedDigest !== undefined ? { pinnedDigest: status.pinnedDigest } : {}),
    comparedAt,
    ...(health === 'unavailable' && status.detail !== undefined ? { detail: status.detail } : {}),
  };
}

/** The consumer's status for one producer: by the alias it reaches it under, or — a family producer — by its project. */
function statusFor(entry: ProjectRelations, consumer: string, producer: { alias?: string; node?: ProjectNode }): ExternalStatus | undefined {
  const { alias, node } = producer;
  return entry.externals.find((s) => (alias !== undefined && s.alias === alias)
    || (node !== undefined && ((node.parent === consumer && s.alias === node.mountAlias) || (s.sourceKind === 'family' && node.id !== undefined && s.project === node.id))));
}

/**
 * Step 6 of build: each consumer-to-producer pair the consumption edges connect
 * becomes one CanvasRelation, and each consumption edge names it. A pair the
 * relations do not answer is unavailable with the reason — never ok.
 */
function nameRelations(edges: CanvasModel['edges'], relations: ProjectRelations[], outsideIds: Set<string>, ownerOf: (id: string) => string): CanvasRelation[] {
  const family = graph();
  const now = new Date().toISOString();
  const out = new Map<string, CanvasRelation>();
  for (const edge of edges) {
    if (!edge.consumption) continue;
    const consumer = ownerOf(edge.from);
    // The producer: a referenced or external node by its alias, else the project owning the target.
    const node = outsideIds.has(edge.to) ? undefined : familyNode(family, ownerOf(edge.to)) ?? undefined;
    const alias = outsideIds.has(edge.to) ? edge.to : undefined;
    const entry = relations.find((r) => r.project === consumer);
    const status = entry && !entry.detail ? statusFor(entry, consumer, { alias, node }) : undefined;
    const producer = status?.alias ?? alias ?? (node?.parent === consumer ? node.mountAlias : undefined) ?? node?.id ?? ownerOf(edge.to);
    const id = `${consumer}→${producer}`;
    if (!out.has(id)) {
      out.set(id, status
        ? relationFrom(id, consumer, producer, status, entry!.comparedAt)
        : {
          id, consumer, producer, health: 'unavailable', uses: [], unchanged: 0, comparedAt: entry?.comparedAt ?? now,
          detail: entry?.detail ?? (entry ? `the consumer's statuses name no producer "${producer}"` : 'the consumer\'s statuses were not read'),
        });
    }
    edge.relation = id;
  }
  return [...out.values()];
}

export function buildCanvasModel(issues: ValidationIssue[] = [], relations?: ProjectRelations[]): CanvasModel {
  const system = loadSystemSpec();
  const subsystems = loadSubsystemSpecs();
  const components = loadComponentSpecs();
  const interfaces = loadInterfaceSpecs();
  const implementations = loadImplementationSpecs();

  const componentIds = new Set(components.map(c => c.id));
  const publicComponents = new Set<string>();
  for (const sub of subsystems) {
    // Own component entries only: a re-export names another subsystem's component.
    for (const pi of sub.publicInterfaces.filter(isOwnComponentEntry)) {
      if (pi.component) publicComponents.add(pi.component);
    }
  }
  // The project OpenAPI tags each operation with the public name its portal is
  // exported under. Map the canonical target → that name, read from the
  // resolved export table (the resolver's name, not the raw L0 entry's), so a
  // portal's "View OpenAPI" can deep-link straight to its section.
  const apiTagOf = new Map<string, string>();
  if (system) {
    for (const entry of resolveProjectExports().entries) {
      if (entry.kind === 'component' && entry.component && !apiTagOf.has(entry.component)) {
        apiTagOf.set(entry.component, entry.publicName);
      }
    }
  }

  // Ownership nests only under a pattern, as the validator records it: a block
  // that lists owns but is no pattern contains nothing, so what it lists renders
  // as components of their own.
  const patternTypes = new Set(['Repository', 'FeatureComponent', 'RouterComponent']);
  const ownerOf = new Map<string, string>();
  for (const comp of components) {
    if (!patternTypes.has(comp.componentType)) continue;
    for (const memberId of comp.owns) {
      if (componentIds.has(memberId)) ownerOf.set(memberId, comp.id);
    }
  }

  // Colocation: which components name each source file, so a file two modules
  // live in is marked on both. A pattern and the members it owns are one module.
  const componentOfContract = new Map(interfaces.map(i => [i.id, i.component]));
  const namedBy = new Map<string, Set<string>>();
  for (const impl of implementations) {
    const owner = componentOfContract.get(impl.contract);
    if (!owner) continue;
    const files = [impl.sourcePath, ...impl.methods.map(m => m.sourcePath ?? impl.sourcePath)];
    for (const file of files) {
      if (!file) continue;
      const set = namedBy.get(file) ?? new Set<string>();
      set.add(owner);
      namedBy.set(file, set);
    }
  }
  const moduleOf = (id: string): string => ownerOf.get(id) ?? id;
  const sharedWithOf = (comp: { id: string }, file: string): string[] =>
    [...(namedBy.get(file) ?? [])].filter(id => id !== comp.id && moduleOf(id) !== moduleOf(comp.id)).sort();

  // Step 7: every group of the bound tree. A subsystem or component naming a group of its own kind
  // carries `group` and `groupPath`; a name no group declares is drawn ungrouped (the groups rule reports it).
  const allGroupSpecs = loadGroupSpecs().filter((g) => !g.id.includes('::'));
  const groupChains = new Map(allGroupSpecs.map((g) => [g.id, groupChain(g, allGroupSpecs)] as const));
  const memberGroupOf = (group: string | undefined, holds: 'subsystems' | 'components'): { group: string; groupPath: string[] } | undefined => {
    const held = group === undefined ? undefined : allGroupSpecs.find((g) => g.id === group);
    return held && held.holds === holds ? { group: held.id, groupPath: groupChains.get(held.id)! } : undefined;
  };

  const modelComponents: CanvasModel['components'] = components.map(comp => {
    const compInterfaces = interfaces.filter(i => i.component === comp.id);
    const contractIds = new Set(compInterfaces.map(i => i.id));
    const impls = implementations.filter(im => contractIds.has(im.contract));
    const narratives: CanvasModel['components'][number]['narratives'] = [];
    const intents: CanvasModel['components'][number]['intents'] = [];
    const sourceMethods = new Map<string, string[]>();
    const noteSource = (file: string | undefined, method: string): void => {
      if (!file) return;
      const list = sourceMethods.get(file) ?? [];
      if (!list.includes(method)) list.push(method);
      sourceMethods.set(file, list);
    };
    for (const impl of impls) {
      if (impl.sourcePath && !sourceMethods.has(impl.sourcePath)) sourceMethods.set(impl.sourcePath, []);
      for (const m of impl.methods) {
        noteSource(m.sourcePath ?? impl.sourcePath, m.name);
        if (!m.narrative.length) {
          if (m.intent) intents.push({ method: m.name, text: m.intent });
          continue;
        }
        narratives.push({
          method: m.name,
          implementation: impl.id,
          steps: m.narrative.map(s => ({
            n: s.stepNumber,
            text: s.description,
            ...(s.title ? { title: s.title } : {}),
            kind: s.type,
            ...(s.type === 'call' && s.targetComponent && s.targetMethod
              ? { call: { component: s.targetComponent, method: s.targetMethod } }
              : {}),
            // Register (runtime-callback handoff) carries its target like a
            // call step — rendered as an edge, labeled by its own kind.
            ...(s.type === 'register' && s.targetComponent && s.targetMethod
              ? { call: { component: s.targetComponent, method: s.targetMethod } }
              : {}),
            ...(s.type === 'dispatch' && s.targetComponent && s.capability
              ? { call: { component: s.targetComponent, method: `⟨${s.capability}⟩` } }
              : {}),
            ...(s.condition ? { cond: s.condition } : {}),
            ...(s.onTrueStep !== undefined ? { onTrue: s.onTrueStep } : {}),
            ...(s.onFalseStep !== undefined ? { onFalse: s.onFalseStep } : {}),
            ...(s.on ? { on: s.on } : {}),
            ...(s.cases && s.cases.length ? { cases: s.cases } : {}),
            ...(s.defaultStep !== undefined ? { defaultStep: s.defaultStep } : {}),
            ...(s.loopKind ? { loopKind: s.loopKind } : {}),
            ...(s.over ? { over: s.over } : {}),
            ...(s.endStep !== undefined ? { end: s.endStep } : {}),
            ...(s.catches && s.catches.length ? { catches: s.catches } : {}),
            ...(s.finallyStep !== undefined ? { fin: s.finallyStep } : {}),
            ...(s.toStep !== undefined ? { to: s.toStep } : {}),
            ...(s.branches && s.branches.length
              ? { branches: s.branches.map(b => ({ step: b.step, ...(b.name ? { name: b.name } : {}) })) }
              : {}),
            ...(s.detach ? { detach: true } : {}),
            ...(s.outcome ? { outcome: s.outcome } : {}),
            ...(s.error ? { err: s.error } : {}),
          })),
        });
      }
    }
    return {
      id: comp.id,
      name: comp.name,
      description: comp.description,
      subsystem: comp.subsystem,
      componentType: comp.componentType,
      ...(comp.transport ? { transport: comp.transport } : {}),
      ...(comp.status ? { status: comp.status } : {}),
      public: publicComponents.has(comp.id),
      ...(apiTagOf.has(comp.id) ? { apiTag: apiTagOf.get(comp.id) } : {}),
      ...(comp.abstract ? { abstract: true } : {}),
      ...memberGroupOf(comp.group, 'components'),
      ...(ownerOf.has(comp.id) ? { owner: ownerOf.get(comp.id) } : {}),
      owns: comp.owns.filter(o => componentIds.has(o)),
      dependsOn: comp.dependsOn,
      ...(comp.externalLinks && comp.externalLinks.length ? { externalLinks: comp.externalLinks } : {}),
      ...(sourceMethods.size > 0 ? { sources: [...sourceMethods].map(([file, methods]) => { const sharedWith = sharedWithOf(comp, file); return { file, methods, ...(sharedWith.length > 0 ? { sharedWith } : {}) }; }) } : {}),
      interfaces: compInterfaces.map(i => ({
        id: i.id,
        name: i.name,
        description: i.description,
        methods: i.methods.map(m => ({
          name: m.name,
          description: m.description,
          signature: m.signature,
          returns: m.returns,
          ...(m.params && m.params.length ? { params: m.params } : {}),
          ...(m.signatureFrom ? { signatureFrom: m.signatureFrom } : {}),
          ...(m.endpoint ? { endpoint: m.endpoint } : {}),
          ...(m.guarantees && m.guarantees.length ? { guarantees: m.guarantees } : {}),
        })),
      })),
      narratives,
      intents,
    };
  });

  // Step 3: one project node per member, its specs contained under its key;
  // each part's subsystems stay this project's own, badged with their storage.
  const projectNodes = memberProjectNodes();
  const badges = partBadges();

  const componentSub = new Map(components.map(c => [c.id, c.subsystem]));
  const edges: CanvasModel['edges'] = [];
  // Referenced and external project nodes: drawn from outside, their specs not in the model.
  const outsideIds = new Set(projectNodes.filter((p) => p.storage !== undefined).map((p) => p.id));
  const family = graph();
  const owners = family.owners;
  const ownerOfSpec = (id: string): string => owners.get(id) ?? '';
  const projectNodeIds = new Set(projectNodes.map((p) => p.id));
  const familyByKey = new Map(family.nodes.map((n) => [n.namespace, n] as const));
  // The project a drawn node belongs to: a spec's owner, or a project node's own key.
  const projectOfNode = (id: string): string => (componentIds.has(id) ? ownerOfSpec(id) : projectNodeIds.has(id) ? id : ownerOfSpec(id));
  // The emitted node a target written in `project`'s specs lands on: a
  // component, else — an `alias::` target — the component under the member
  // the alias names, else that project's node.
  const resolveTarget = (target: string, project: string): string | undefined => {
    if (componentIds.has(target)) return target;
    const cut = target.indexOf('::');
    if (cut < 0) {
      const local = project ? `${project}::${target}` : '';
      return local && componentIds.has(local) ? local : undefined;
    }
    const alias = target.slice(0, cut), rest = target.slice(cut + 2);
    const key = familyByKey.get(project)?.aliases.get(alias);
    if (key !== undefined) {
      const id = key ? `${key}::${rest}` : rest;
      if (componentIds.has(id)) return id;
      if (projectNodeIds.has(key)) return key;
    }
    return projectNodeIds.has(alias) && alias !== project ? alias : undefined;
  };
  const pairAt = new Map<string, number>();
  // One edge per drawn pair, keeping the strongest form the dependency is stated in.
  const addEdge = (from: string, to: string, kind: CanvasEdgeKind): void => {
    if (from === to) return;
    // An implements edge is its own relation: one per pair, apart from any dependency between the same two.
    const key = kind === 'implements' ? `${from}=>${to}#implements` : `${from}=>${to}`;
    const at = pairAt.get(key);
    if (at !== undefined) {
      if (EDGE_KIND_RANK[kind] > EDGE_KIND_RANK[edges[at].kind ?? 'depends']) edges[at].kind = kind;
      return;
    }
    const fromSub = componentSub.get(from), toSub = componentSub.get(to);
    pairAt.set(key, edges.length);
    edges.push({
      from,
      to,
      cross: fromSub === undefined || toSub === undefined || fromSub !== toSub,
      ...(outsideIds.has(to) || projectOfNode(from) !== projectOfNode(to) ? { consumption: true } : {}),
      kind,
    });
  };
  for (const comp of components) {
    for (const depId of comp.dependsOn) {
      // A consumption edge to a referenced or external project (stage 8): it lands on the project node.
      const alias = depId.includes('::') ? depId.split('::')[0] : '';
      if (outsideIds.has(alias) && !componentIds.has(depId)) {
        addEdge(comp.id, alias, 'depends');
        continue;
      }
      if (!componentIds.has(depId)) continue;
      addEdge(comp.id, depId, 'depends');
    }
  }
  // `calls`: a narrative call or register step whose target resolves to a drawn node.
  for (const comp of modelComponents) {
    const project = ownerOfSpec(comp.id);
    for (const narrative of comp.narratives) {
      for (const step of narrative.steps) {
        if (!step.call || (step.kind !== 'call' && step.kind !== 'register')) continue;
        const target = resolveTarget(step.call.component, project);
        if (target) addEdge(comp.id, target, 'calls');
      }
    }
  }

  // `implements`: from the component of each contract to each LOCAL abstraction it names
  // (an `alias::name` extension point of another project is no node of this canvas).
  for (const iface of interfaces) {
    const raw: unknown = iface.implements;
    const named: string[] = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
    for (const entry of named) {
      // An `alias::name` entry is another project's; a contained member's own entry reads as its
      // key (`member::name`) once the loader binds it, and is local to the contract's own project.
      if (entry.includes('::') && !(componentIds.has(entry) && ownerOfSpec(entry) === ownerOfSpec(iface.component))) continue;
      const target = resolveTarget(entry, ownerOfSpec(iface.component));
      if (target && componentIds.has(target) && componentIds.has(iface.component)) addEdge(iface.component, target, 'implements');
    }
  }

  // Types + ERD reference edges (field type strings → defined types)
  const typeSpecs = loadTypeSpecs();
  // Step 7: the type group tree. A type naming a group no spec declares is drawn ungrouped
  // (the type-groups rule reports it); a broken or cyclic chain is cut where it breaks.
  // The types view folds by the groups that hold types; groups of subsystems and components are not type groups and are left out here.
  const groupSpecs = allGroupSpecs.filter((g) => (g.holds ?? 'types') === 'types');
  const knownGroups = new Set(groupSpecs.map((g) => g.id));
  const pathOfGroup = new Map(groupSpecs.map((g) => [g.id, groupChain(g, groupSpecs)] as const));
  // Usage trace: every interface method whose params/returns reference a type.
  // Each method's references are parsed once, not once per type.
  const methodRefs = interfaces.flatMap((intf) => intf.methods.map((m) => ({ component: intf.component, method: m.name, refs: methodTypeRefs(m) })));
  // The types indexed by the last segment of their qualified id: a reference can only match a type
  // whose last segment is its own, so each lookup compares a handful of candidates, not every type.
  // Each bucket keeps the types' order, so the first match is the one a scan of every type finds.
  const qualifiedOf = new Map(typeSpecs.map((t) => [t, qualifiedTypeId(t)] as const));
  const typesByTail = new Map<string, (typeof typeSpecs)[number][]>();
  for (const t of typeSpecs) {
    const tail = refTail(qualifiedOf.get(t)!);
    if (tail === undefined) continue;
    const bucket = typesByTail.get(tail);
    if (bucket) bucket.push(t);
    else typesByTail.set(tail, [t]);
  }
  const typesMatching = (ref: string): (typeof typeSpecs)[number][] => {
    const tail = refTail(ref);
    const bucket = tail === undefined ? undefined : typesByTail.get(tail);
    return bucket ? bucket.filter((t) => matchTypeRef(ref, qualifiedOf.get(t)!)) : [];
  };
  const firstTypeMatching = (ref: string): (typeof typeSpecs)[number] | undefined => {
    const tail = refTail(ref);
    const bucket = tail === undefined ? undefined : typesByTail.get(tail);
    return bucket?.find((t) => matchTypeRef(ref, qualifiedOf.get(t)!));
  };
  // Each type's users, in method order, each method once: one pass over the methods' references.
  const usedByOf = new Map<(typeof typeSpecs)[number], { seen: Set<string>; out: { component: string; method: string }[] }>();
  for (const { component, method, refs } of methodRefs) {
    const k = `${component}#${method}`;
    for (const ref of refs) {
      for (const t of typesMatching(ref)) {
        let users = usedByOf.get(t);
        if (!users) usedByOf.set(t, (users = { seen: new Set(), out: [] }));
        if (!users.seen.has(k)) { users.seen.add(k); users.out.push({ component, method }); }
      }
    }
  }
  const usedByFor = (t: (typeof typeSpecs)[number]): { component: string; method: string }[] => usedByOf.get(t)?.out ?? [];

  // `uses`: a component naming, in its params or returns, a type another
  // project of the family (or a declared external) owns lands on that project's node.
  const typeOwnerProject = (ref: string): string | undefined => {
    const t = firstTypeMatching(ref);
    return t ? ownerOfSpec(t.id) : undefined;
  };
  for (const { component, refs } of methodRefs) {
    const project = ownerOfSpec(component);
    for (const ref of refs) {
      let target: string | undefined;
      const cut = ref.indexOf('::');
      if (cut > 0) {
        const alias = ref.slice(0, cut);
        const key = familyByKey.get(project)?.aliases.get(alias);
        if (key !== undefined && key !== project && projectNodeIds.has(key)) target = key;
        else if (key === undefined && outsideIds.has(alias) && alias !== project) target = alias;
      }
      if (target === undefined) {
        const owner = typeOwnerProject(ref);
        if (owner !== undefined && owner !== project && projectNodeIds.has(owner)) target = owner;
      }
      if (target !== undefined) addEdge(component, target, 'uses');
    }
  }
  // `declared`: a drawn project to each member or external it declares, when
  // no other edge between the two projects already shows the relation.
  const shown = new Set(edges.map((e) => `${projectOfNode(e.from)}=>${projectOfNode(e.to)}`));
  for (const node of family.nodes) {
    if (!node.namespace || !projectNodeIds.has(node.namespace)) continue;
    const declared = new Set<string>(node.members.filter((k) => projectNodeIds.has(k)));
    for (const ext of node.externals) {
      const key = node.aliases.get(ext.alias);
      if (key !== undefined && projectNodeIds.has(key)) declared.add(key);
      else {
        const byId = family.nodes.find((n) => n.id === ext.project && n.namespace && projectNodeIds.has(n.namespace));
        if (byId) declared.add(byId.namespace);
        else if (projectNodeIds.has(ext.alias)) declared.add(ext.alias);
      }
    }
    for (const target of declared) {
      if (target === node.namespace || shown.has(`${node.namespace}=>${target}`)) continue;
      addEdge(node.namespace, target, 'declared');
    }
  }
  // Step 6: the passed-in relation health, drawn without being judged here.
  const canvasRelations = relations === undefined ? undefined : nameRelations(edges, relations, outsideIds, projectOfNode);

  const modelTypes: CanvasModel['types'] = typeSpecs.map(t => ({
    id: t.id,
    name: t.name,
    kind: t.kind,
    ...(t.subsystem ? { subsystem: t.subsystem } : {}),
    fields: t.fields.map(f => ({
      name: f.name,
      type: f.type,
      ...(f.optional ? { optional: true } : {}),
      ...(f.key ? { key: f.key } : {}),
      ...(f.references ? { references: f.references } : {}),
      ...(f.when && f.when.length > 0 ? { when: [...f.when] } : {}),
    })),
    ...(t.discriminator !== undefined ? { discriminator: t.discriminator } : {}),
    methods: t.methods.map(m => ({ name: m.name, signature: m.signature, returns: m.returns, ...(m.description ? { description: m.description } : {}) })),
    ...(t.kind === 'signature' ? { signature: deriveTypeSignature(t) } : {}),
    ...(t.kind === 'enum'
      ? { values: (t.values ?? []).map(v => ({ name: v.name, ...(v.description ? { description: v.description } : {}) })) }
      : {}),
    ...(t.holds !== undefined ? { holds: t.holds } : {}),
    ...(t.holds !== undefined && t.wire?.format !== undefined ? { wireFormat: t.wire.format } : {}),
    usedBy: usedByFor(t),
    ...(typeOwnerComponent(t, ownerOfSpec(t.id)) ? { componentClass: typeOwnerComponent(t, ownerOfSpec(t.id)) } : {}),
    ...(t.database ? { database: t.database } : {}),
    ...(t.table ? { table: t.table } : {}),
    ...(t.linkedEntity ? { linkedEntity: t.linkedEntity } : {}),
    ...(t.group && knownGroups.has(t.group) ? { group: t.group, groupPath: pathOfGroup.get(t.group)! } : {}),
  }));
  const typeGroups: NonNullable<CanvasModel['typeGroups']> = [...groupSpecs]
    .sort((a, b) => (pathOfGroup.get(a.id)!.length - pathOfGroup.get(b.id)!.length) || (a.id < b.id ? -1 : 1))
    .map((g) => ({
      id: g.id,
      name: g.name,
      ...(g.description ? { description: g.description } : {}),
      ...(g.parent ? { parent: g.parent } : {}),
      ...(g.subsystem ? { subsystem: g.subsystem } : {}),
      groupPath: pathOfGroup.get(g.id)!,
      typeCount: modelTypes.filter((t) => t.group === g.id).length,
      descendantTypeCount: modelTypes.filter((t) => t.groupPath?.includes(g.id)).length,
    }));
  // The groups that hold subsystems or components, parents before children.
  const memberGroups: NonNullable<CanvasModel['groups']> = allGroupSpecs
    .filter((g) => g.holds === 'subsystems' || g.holds === 'components')
    .sort((a, b) => (groupChains.get(a.id)!.length - groupChains.get(b.id)!.length) || (a.id < b.id ? -1 : 1))
    .map((g) => ({
      id: g.id,
      name: g.name,
      holds: g.holds as 'subsystems' | 'components',
      ...(g.subsystem ? { subsystem: g.subsystem } : {}),
      ...(g.parent ? { parent: g.parent } : {}),
      chain: groupChains.get(g.id)!,
      ...(g.intent ? { intent: g.intent } : {}),
      ...(g.responsibility ? { responsibility: g.responsibility } : {}),
    }));
  // Multiplicity is read from the field's parsed type expression, never by
  // pattern: a list, set or map holds many (type_expression.isMany); an
  // optional field or a `T?` type is 0..1; anything else is 1.
  const multiplicity = (field: { type: string; optional?: boolean }): '1' | '0..1' | '*' => {
    const expression = parseTypeExpression(field.type, 'field').expression;
    if (expression && typeIsMany(expression)) return '*';
    return field.optional || expression?.form === 'optional' ? '0..1' : '1';
  };
  const typeEdges: CanvasModel['typeEdges'] = [];
  for (const t of typeSpecs) {
    for (const field of t.fields) {
      const refs = new Set<string>(writtenTypeRefs(field.type, 'field'));
      if (field.references) {
        const refStr = field.references;
        refs.add(refStr);
        if (refStr.includes('.')) {
          const parts = refStr.split('.');
          parts.pop(); // remove field/column name if present
          refs.add(parts.join('.'));
        }
      }

      for (const ref of refs) {
        const target = firstTypeMatching(ref);
        // No edge to an enum or a named scalar: each is a value domain, not an entity relation.
        if (target && target.id !== t.id && target.kind !== 'enum' && target.holds === undefined) {
          const card = multiplicity(field);
          if (!typeEdges.some(e => e.from === t.id && e.to === target.id && e.field === field.name)) {
            typeEdges.push({ from: t.id, to: target.id, field: field.name, card });
          }
        }
      }
    }
  }

  // Data-coupling edges: a component that USES a type owned by another subsystem
  // depends on that subsystem's data — represented as a dependency on the owner
  // subsystem's published portal (its front door). Shared (system-level) types
  // have no owner, so imply no directional coupling. Rendered only under the toggle.
  const portalOf = new Map<string, string>();
  for (const sub of subsystems) {
    for (const pi of sub.publicInterfaces.filter(isOwnComponentEntry)) {
      if (pi.component && !portalOf.has(sub.id)) portalOf.set(sub.id, pi.component);
    }
  }
  const dataEdges: { from: string; to: string }[] = [];
  const dataSeen = new Set<string>();
  const addData = (from: string, ownerSub?: string): void => {
    if (!from || !ownerSub) return;
    const fromSub = componentSub.get(from);
    if (!fromSub || fromSub === ownerSub) return; // same subsystem — not coupling
    const target = portalOf.get(ownerSub);
    if (!target || target === from) return;
    const key = `${from}=>${target}`;
    if (dataSeen.has(key)) return;
    dataSeen.add(key);
    dataEdges.push({ from, to: target });
  };
  const typeSubOf = new Map<string, string | undefined>(typeSpecs.map(t => [t.id, t.subsystem]));
  for (const mt of modelTypes) {
    if (!mt.subsystem) continue;
    for (const u of mt.usedBy) addData(u.component, mt.subsystem);
  }
  for (const te of typeEdges) {
    const fromSub = typeSubOf.get(te.from), toSub = typeSubOf.get(te.to);
    if (fromSub && toSub && fromSub !== toSub) {
      const src = portalOf.get(fromSub);
      if (src) addData(src, toSub);
    }
  }

  return {
    system: {
      name: system?.name ?? 'System',
      ...(system?.vision ? { vision: system.vision } : {}),
      ...(system?.targetLanguage ? { targetLanguage: system.targetLanguage } : {}),
      ...(system?.databases ? { databases: system.databases } : {}),
      ...(system?.diagram ? { diagram: system.diagram } : {}),
    },
    generatedAt: new Date().toISOString(),
    subsystems: [
      ...projectNodes,
      ...subsystems.map(s => ({
        id: s.id,
        name: s.name,
        description: s.description,
        ...(s.targetLanguage ? { targetLanguage: s.targetLanguage } : {}),
        ...(s.status ? { status: s.status } : {}),
        trustedLinks: s.trustedLinks ?? [],
        ...(badges.has(s.id) ? { storage: badges.get(s.id) } : {}),
        ...memberGroupOf(s.group, 'subsystems'),
      })),
    ],
    components: modelComponents,
    edges,
    ...(canvasRelations !== undefined ? { relations: canvasRelations } : {}),
    types: modelTypes,
    ...(typeGroups.length > 0 ? { typeGroups } : {}),
    ...(memberGroups.length > 0 ? { groups: memberGroups } : {}),
    typeEdges,
    dataEdges,
    issues: issues.map(i => ({
      severity: i.severity,
      code: i.code,
      message: i.message,
      ...(i.specId ? { specId: i.specId } : {}),
    })),
  };
}

/** Embed arbitrary JSON safely inside a <script> block. */
function embedJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/** The vendored cytoscape bundle, shipped with wairon's templates. */
function loadCytoscapeLib(): string {
  const candidates = [
    path.resolve(__dirname, '..', 'templates', 'canvas', 'cytoscape.min.js'), // src/core & dist/cli
    path.resolve(__dirname, 'templates', 'canvas', 'cytoscape.min.js'),       // dist (library entry)
  ];
  for (const p of candidates) {
    if (files.exists(p)) {
      return files.readText(p).replace(/<\/script/gi, '<\\/script');
    }
  }
  throw new Error('Vendored cytoscape bundle not found (templates/canvas/cytoscape.min.js) — the wairon installation is incomplete.');
}

export function renderCanvasHtml(model: CanvasModel): string {
  const title = `${model.system.name} — architecture canvas`;
  return CANVAS_TEMPLATE
    .replace('__TITLE__', () => escapeHtml(title))
    .replace('__SYSTEM_NAME__', () => escapeHtml(model.system.name))
    .replace('__SYSTEM_NAME__', () => escapeHtml(model.system.name))
    .replace('__GENERATED_AT__', () => escapeHtml(model.generatedAt))
    .replace('__CYTOSCAPE_LIB__', () => loadCytoscapeLib())
    .replace('__DRAWIO_FN__', () => buildDrawioXml.toString())
    .replace('__EXCALIDRAW_FN__', () => buildExcalidrawScene.toString())
    .replace('__MODEL_JSON__', () => embedJson(model));
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// The inline script avoids template literals so this outer file stays simple.
const CANVAS_TEMPLATE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>__TITLE__</title>
<style>
/* SYW Apps Standardized Global CSS (inlined for offline use) */
:root {
  --syw-cyan: #22ddff;
  --syw-purple: #8b5cf6;
  --syw-yellow: #ddff22;
  --syw-amber: #f59e0b;
  --syw-bg: #0a0a0f;
  --syw-deep-space: linear-gradient(135deg, #0f172a 0%, #1e1b4b 50%, #312e81 100%);
  --syw-surface: rgba(13, 27, 42, 0.95);
  --syw-primary-gradient: linear-gradient(135deg, #22ddff 0%, #8b5cf6 100%);
  --syw-secondary-gradient: linear-gradient(135deg, #fbbf24 0%, #f59e0b 100%);
  --syw-surface-gradient: linear-gradient(135deg, rgba(13, 27, 42, 0.95) 0%, rgba(27, 38, 59, 0.98) 100%);
  --syw-glow: 0 0 20px rgba(34, 221, 255, 0.3);
  --syw-deep-shadow: 0 8px 32px rgba(0, 0, 0, 0.4);
}
.syw-gradient-text { background: var(--syw-primary-gradient); -webkit-background-clip: text; -webkit-text-fill-color: transparent; background-clip: text; display: inline-block; }
* { box-sizing: border-box; }

body[data-theme="syw"] {
  --bg: var(--syw-bg);
  --chrome: #0e1a2b;
  --chrome-border: rgba(34, 221, 255, 0.22);
  --ink: #e8ecf3;
  --dim: #9db0c7;
  --line: rgba(255,255,255,0.12);
  --input-bg: rgba(255,255,255,0.07);
  --hover-bg: rgba(34, 221, 255, 0.12);
  --accent: var(--syw-cyan);
  --card: rgba(255,255,255,0.05);
  --danger: #ff6b81; --warn: #f59e0b;
}
body[data-theme="light"] {
  --bg: #f2f5f8;
  --chrome: #ffffff;
  --chrome-border: #cfd8e1;
  --ink: #1f2328;
  --dim: #4d5761;
  --line: #dde4ea;
  --input-bg: #f1f4f7;
  --hover-bg: rgba(74, 125, 207, 0.10);
  --accent: #3465b4;
  --card: #f7fafc;
  --danger: #c22f3e; --warn: #9a6a00;
}
body { margin:0; position:relative; background:var(--bg); color:var(--ink); font:13px/1.45 "Inter", system-ui, "Segoe UI", sans-serif; overflow:hidden; }
body[data-theme="syw"] { background-image: var(--syw-deep-space); background-attachment: fixed; }

/* Floating header: the toolbar hovers over a FULL-BLEED canvas (blueprint-
   designer style) instead of reserving a solid top bar. It anchors to the body
   (position:relative there) and yields to the details panel when that is open. */
header { display:flex; align-items:center; gap:10px; padding:0 14px; height:52px; background:var(--chrome); border:1px solid var(--chrome-border); border-radius:12px; box-shadow:var(--syw-deep-shadow); position:absolute; top:10px; left:12px; right:12px; z-index:20; overflow-x:auto; scrollbar-width:thin; }
body:not(.panel-closed) header { right:calc(var(--panel-width, 380px) + 19px); }
/* Responsive overflow: on a narrow header the toolbar buttons must stay
   REACHABLE (scroll) rather than wrapping off the right edge. Groups keep their
   own shape; nothing shrinks below its content width. */
header > * { flex:0 0 auto; }
header .toolbar, header .tabs, header .grp { display:flex; align-items:center; gap:6px; flex:0 0 auto; }
header .brand { font-weight:800; font-size:17px; letter-spacing:.02em; }
#crumbs { display:flex; align-items:center; gap:4px; max-width:34vw; overflow-x:auto; white-space:nowrap; scrollbar-width:thin; }
#crumbs .crumb { border:none; background:transparent; color:var(--dim); cursor:pointer; font:inherit; font-size:12.5px; padding:4px 7px; border-radius:7px; }
#crumbs .crumb:hover { background:var(--hover-bg); color:var(--ink); }
#crumbs .crumb.cur { color:var(--ink); font-weight:700; cursor:default; }
#crumbs .sep { color:var(--dim); font-size:11px; }
header .divider { width:1px; height:24px; background:var(--line); margin:0 2px; }
header input[type="search"] { padding:6px 10px; border:1px solid var(--chrome-border); border-radius:8px; width:170px; font:inherit; background:var(--input-bg); color:var(--ink); }
header input[type="search"]::placeholder { color:var(--dim); }
.switch { display:inline-flex; align-items:center; gap:6px; cursor:pointer; color:var(--dim); font-size:12px; white-space:nowrap; user-select:none; padding:5px 8px; border-radius:8px; }
.switch:hover { background:var(--hover-bg); color:var(--ink); }
.switch input { accent-color:var(--accent); margin:0; }
.tbtn { border:1px solid var(--chrome-border); background:var(--input-bg); color:var(--ink); padding:6px 11px; border-radius:8px; cursor:pointer; font:inherit; font-size:12px; white-space:nowrap; }
.tbtn:hover { background:var(--hover-bg); border-color:var(--accent); }
.spacer { flex:1; }
.seg { display:flex; border:1px solid var(--chrome-border); border-radius:8px; overflow:hidden; }
.seg button { border:none; background:transparent; color:var(--dim); padding:5px 11px; cursor:pointer; font:inherit; font-size:12px; }
.seg button.active { background:var(--accent); color:#fff; font-weight:700; }

.dropdown { position:relative; }
/* Fixed (viewport-anchored) + JS-positioned on open, so the menu overlays the
   whole page and is NEVER clipped by the header's overflow-x:auto (or, in the
   embedded canvas, the app's scroll container) — which would otherwise trap it
   inside the canvas and force a scrollbar. Position is set in wireDropdown. */
.dropdown .menu { display:none; position:fixed; max-height:calc(100vh - 80px); overflow-y:auto; background:var(--chrome); border:1px solid var(--chrome-border); border-radius:10px; box-shadow:var(--syw-deep-shadow); min-width:200px; padding:6px; z-index:120; }
/* Child combinator, deliberately: a dropdown moved INTO the "⋯" overflow menu
   must not auto-open when the More dropdown opens (a descendant selector would
   match every nested menu under .dropdown.open). */
.dropdown.open > .menu { display:block; }
.dropdown .menu button { display:block; width:100%; text-align:left; border:none; background:transparent; color:var(--ink); padding:8px 10px; border-radius:7px; cursor:pointer; font:inherit; font-size:12.5px; }
.dropdown .menu button:hover { background:var(--hover-bg); }
.dropdown .menu .hint { display:block; color:var(--dim); font-size:10.5px; }
/* Header controls collapsed into the "⋯" overflow menu: whole items (buttons
   or nested dropdowns) stack vertically; a nested dropdown's own menu still
   opens fixed-positioned over the page. */
#moreMenu .dropdown { display:block; width:100%; }
#moreMenu .dropdown > .tbtn, #moreMenu > .tbtn { display:block; width:100%; text-align:left; border:none; background:transparent; margin:2px 0; }
#moreMenu .dropdown > .tbtn:hover, #moreMenu > .tbtn:hover { background:var(--hover-bg); }
/* Staged header compaction (responsive only, never persisted): compact
   stand-ins for the search input, the mode tabs, and the ancestor crumbs.
   All hidden at full width, so a roomy header renders exactly as before. */
#searchBtn { position:relative; }
#searchBtn.hasq::after { content:''; position:absolute; top:3px; right:3px; width:7px; height:7px; border-radius:50%; background:var(--accent); }
.search-menu { min-width:210px; padding:8px; }
.search-menu input[type="search"] { width:100%; }
#modeMenu button.active { background:var(--accent); color:#fff; font-weight:700; }
#crumbs .dropdown { display:inline-flex; }
#crumbs .crumbmore { font-weight:700; }

/* Settings panel — toggle switches */
.settings-menu { min-width:266px; }
.swrow { display:flex; align-items:center; justify-content:space-between; gap:16px; padding:7px 9px; border-radius:8px; cursor:pointer; user-select:none; }
.swrow:hover { background:var(--hover-bg); }
.swrow .lbl { font-size:12.5px; color:var(--ink); line-height:1.3; }
.swrow .lbl .sub { display:block; color:var(--dim); font-size:10.5px; font-weight:400; }
.selectWrap { position:relative; width:100%; }
.selectWrap::after { content:'\\25BE'; position:absolute; right:10px; top:50%; transform:translateY(-50%); color:var(--dim); pointer-events:none; font-size:10px; }
.selectControl { width:100%; appearance:none; -webkit-appearance:none; background:var(--input-bg); color:var(--ink); border:1px solid var(--chrome-border); border-radius:7px; padding:6px 30px 6px 9px; font-size:11.5px; font-family:inherit; outline:none; color-scheme:dark; }
.selectControl:hover { border-color:var(--accent); background:var(--hover-bg); }
.selectControl:focus { border-color:var(--accent); box-shadow:0 0 0 2px color-mix(in srgb, var(--accent) 28%, transparent); }
.selectControl option { background:var(--chrome); color:var(--ink); }
body[data-theme="light"] .selectControl { color-scheme:light; }
.toggle { position:relative; display:inline-block; width:36px; height:20px; flex:0 0 auto; }
.toggle input { position:absolute; opacity:0; width:0; height:0; margin:0; }
.toggle .track { position:absolute; inset:0; background:var(--input-bg); border:1px solid var(--chrome-border); border-radius:20px; transition:background .15s, border-color .15s; }
.toggle .track::after { content:''; position:absolute; top:2px; left:2px; width:14px; height:14px; background:var(--dim); border-radius:50%; transition:transform .15s, background .15s; }
.toggle input:checked + .track { background:var(--accent); border-color:var(--accent); }
.toggle input:checked + .track::after { transform:translateX(16px); background:#fff; }

#wrap { display:flex; height:100vh; }
#stage { flex:1; min-width:0; position:relative; }
#cy { position:absolute; inset:0; }
.legend { position:absolute; left:12px; bottom:12px; background:var(--chrome); border:1px solid var(--chrome-border); border-radius:10px; padding:8px 12px; font-size:11px; color:var(--dim); z-index:5; pointer-events:none; }
.legend .sw { display:inline-block; width:10px; height:10px; border-radius:3px; margin-right:4px; vertical-align:-1px; border:1.5px solid; }
.refbar { position:absolute; left:50%; bottom:14px; transform:translateX(-50%); display:none; align-items:center; gap:8px; background:var(--chrome); border:1px solid var(--chrome-border); border-radius:8px; padding:4px 6px 4px 10px; font-size:11px; color:var(--dim); z-index:6; max-width:80%; }
.refbar code { color:var(--ink); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.reltip { position:absolute; display:none; background:var(--chrome); border:1px solid var(--chrome-border); border-radius:8px; padding:6px 10px; font-size:11px; color:var(--dim); white-space:pre; z-index:6; pointer-events:none; max-width:520px; overflow:hidden; }
/* Stage overlays clear the floating header (52px + 10px top + 10px gap). The
   header hides in presentation mode, where they return to the top edge. */
.viewhint { position:absolute; top:72px; left:12px; color:var(--dim); font-size:11px; background:var(--chrome); border:1px solid var(--chrome-border); border-radius:9px; padding:5px 10px; z-index:5; pointer-events:none; }
body.presentation .viewhint { top:10px; }
#typesWarn { position:absolute; top:72px; left:50%; transform:translateX(-50%); color:var(--ink); font-size:12px; background:var(--chrome); border:1px solid var(--warn); border-radius:9px; padding:6px 12px; z-index:6; max-width:72vw; box-shadow:var(--syw-deep-shadow); display:none; }
#typesWarn button { margin-left:8px; }

#panelResizer { flex:0 0 7px; cursor:col-resize; background:var(--chrome); border-left:1px solid var(--chrome-border); border-right:1px solid var(--line); z-index:11; position:relative; }
#panelResizer::after { content:''; position:absolute; top:50%; left:50%; width:2px; height:48px; transform:translate(-50%, -50%); border-radius:2px; background:var(--dim); opacity:.45; }
#panelResizer:hover::after, body.resizing-panel #panelResizer::after { background:var(--accent); opacity:1; }
#panel { width:var(--panel-width, 380px); flex:0 0 var(--panel-width, 380px); border-left:1px solid var(--chrome-border); background:var(--chrome); overflow-y:auto; z-index:10; }
body.panel-closed #panel, body.panel-closed #panelResizer { display:none; }
body.resizing-panel { cursor:col-resize; user-select:none; }
body.resizing-panel #cy { pointer-events:none; }
body:not(.panel-closed) #panelToggle { background:var(--accent); color:#fff; border-color:var(--accent); font-weight:700; }
#changesBtn[aria-pressed="true"] { background:var(--accent); color:#fff; border-color:var(--accent); font-weight:700; }
#reachBtn[aria-pressed="true"] { background:var(--accent); color:#fff; border-color:var(--accent); font-weight:700; }
#changesBtn .tcount { display:inline-block; min-width:16px; padding:0 5px; margin-left:4px; border-radius:999px; background:var(--input-bg); color:var(--warn, #d97706); font-size:10.5px; font-weight:700; text-align:center; }
#changesBtn[aria-pressed="true"] .tcount { background:rgba(255,255,255,.22); color:#fff; }
#panel .head { padding:16px 18px 10px; border-bottom:1px solid var(--line); }
#panel .head h2 { font-size:16px; margin:0 0 6px; }
#panel .body { padding:12px 18px 30px; }
#panel .chip { display:inline-block; padding:2px 9px; border-radius:11px; font-size:11px; border:1px solid var(--chrome-border); margin:0 4px 5px 0; background:var(--input-bg); color:var(--ink); }
#panel .chip[data-kind] { cursor:pointer; }
#panel .chip[data-kind]:hover { border-color:var(--accent); background:var(--hover-bg); }
#panel .desc { color:var(--dim); margin:8px 0 2px; }
#panel .openbtn { margin:6px 0 0; }
#panel [hidden] { display:none !important; }
#panel .ptabs { display:flex; gap:2px; margin:6px 18px 8px; padding:2px; border:1px solid var(--line); border-radius:8px; background:var(--input-bg); }
#panel .ptab { flex:1; border:none; border-radius:6px; background:transparent; color:var(--dim); font:inherit; font-size:12px; font-weight:700; line-height:1.2; padding:5px 8px; cursor:pointer; transition:background .12s, color .12s; }
#panel .ptab:hover { color:var(--ink); background:var(--hover-bg); }
#panel .ptab:focus-visible { outline:2px solid var(--accent); outline-offset:1px; }
#panel .ptab.on { color:var(--ink); background:var(--chrome); box-shadow:0 0 0 1px var(--accent) inset, 0 1px 2px rgba(0,0,0,.18); }
#panel .actions .openbtn { margin:0 0 8px; }
#panel .actions .tbtn { display:block; width:100%; text-align:left; white-space:normal; word-break:break-all; padding:8px 12px; }
#panel .actions .tbtn.primary { background:var(--accent); border-color:var(--accent); color:#fff; font-weight:700; }
#panel .actions .actlabel { margin:14px 0 6px; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.05em; color:var(--dim); }
#panel .actions .actlabel:first-child { margin-top:0; }
#panel .actions .actnote { margin:-4px 0 8px 2px; font-size:11px; color:var(--dim); }
#panel .actions .pstatus { margin:0 0 10px; padding:8px 10px; border:1px solid var(--line); border-radius:8px; background:var(--card); font-size:12px; color:var(--dim); }
#panel details { border:1px solid var(--line); border-radius:10px; margin:10px 0; background:var(--card); overflow:hidden; }
#panel summary { cursor:pointer; padding:9px 12px; font-size:11.5px; font-weight:700; text-transform:uppercase; letter-spacing:.05em; color:var(--dim); user-select:none; display:flex; align-items:center; gap:8px; }
#panel summary:hover { color:var(--ink); background:var(--hover-bg); }
#panel summary .count { margin-left:auto; font-weight:600; background:var(--input-bg); border:1px solid var(--line); border-radius:9px; padding:0 7px; font-size:10.5px; }
#panel details > .inner { padding:4px 12px 12px; }
#panel .method { border:1px solid var(--line); border-radius:8px; padding:8px 10px; margin:8px 0; background:var(--chrome); }
#panel .method .mname { font-weight:700; display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
#panel .method .mname .grow { flex:1; }
#panel .method code { font-size:11px; word-break:break-all; color:var(--dim); display:block; margin-top:3px; }
#panel .method .mdesc { color:var(--dim); font-size:12px; margin-top:3px; }
#panel .flowbtn, #flowSteps .flowbtn, .refbar .flowbtn { border:1px solid var(--chrome-border); background:var(--input-bg); color:var(--accent); font-size:10.5px; padding:2px 8px; border-radius:7px; cursor:pointer; }
#panel .flowbtn:hover, #flowSteps .flowbtn:hover, .refbar .flowbtn:hover { background:var(--hover-bg); }
#flowSteps .flowbtn { margin-left:8px; }
#panel .issue { border-left:3px solid var(--danger); padding:6px 9px; margin:6px 0; background:var(--card); font-size:12px; border-radius:0 7px 7px 0; }
#panel .issue.warning { border-left-color:var(--warn); }
#panel .issue.notice { border-left-color:var(--accent); }
body.hlOn .edgeOverlay, body.hlOn .edgeFlow { opacity:.3; }
#panel .issue .sev { font-size:10px; color:var(--dim); text-transform:uppercase; letter-spacing:.04em; margin-left:6px; }
#panel .issue code { font-size:10.5px; color:var(--dim); }
#panel .issue[data-find-kind] { cursor:pointer; }
#panel .issue[data-find-kind]:hover { background:var(--hover-bg); }
#panel .issue .where { font-size:10px; color:var(--dim); margin-left:6px; }

/* Presentation mode = the canvas page, focused: the header chrome and legend
   are hidden, but the details panel stays TOGGLE-ABLE (the current settings are
   still applied). It does NOT force browser fullscreen (F11) — exiting is one
   step, not two. */
body.presentation header, body.presentation .legend { display:none; }
/* Embed mode (?_embed=true): the canvas is rendered inside the wairon web app's
   own chrome, so its redundant brand mark is hidden — the interactive toolbar
   (views, search, settings) stays. Keeps the iframe from showing a second logo. */
body.embed header .brand { display:none; }
/* Embedded in the web UI: the app owns the brand + theme, so hide the canvas's
   own brand mark and Theme toggle (the host drives the canvas theme). */
body.embed #themeBtn { display:none; }
/* The details panel hides by default in presentation, but the floating details
   toggle brings it back without leaving presentation mode. */
body.presentation #panel, body.presentation #panelResizer { display:none; }
body.presentation.show-details #panel { display:block; }
body.presentation.show-details #panelResizer { display:block; }
body.presentation #wrap { height:100vh; }
#exitPresent, #presentDetails { display:none; position:fixed; top:10px; z-index:100; border:1px solid var(--chrome-border); background:var(--chrome); color:var(--ink); border-radius:9px; padding:7px 13px; cursor:pointer; opacity:0.06; transition:opacity .15s ease; font:inherit; }
#exitPresent { right:10px; }
#presentDetails { right:190px; }
#exitPresent:hover, #presentDetails:hover { opacity:1; box-shadow:var(--syw-glow); }
body.presentation #exitPresent, body.presentation #presentDetails { display:block; }

@media (max-width: 860px) {
  #wrap { position:relative; }
  #panel { position:absolute; top:0; right:0; bottom:0; width:min(var(--panel-width, 360px), calc(100vw - 44px)); flex-basis:auto; box-shadow:var(--syw-deep-shadow); }
  #panelResizer { position:absolute; top:0; bottom:0; right:min(var(--panel-width, 360px), calc(100vw - 44px)); width:7px; flex-basis:auto; box-shadow:-3px 0 10px rgba(0,0,0,.18); }
  /* The panel overlays the stage here, so the floating header keeps full width. */
  body:not(.panel-closed) header { right:12px; }
}

#flowModal { display:none; position:fixed; inset:0; background:rgba(4,6,12,0.6); backdrop-filter:blur(3px); z-index:80; align-items:center; justify-content:center; }
#flowModal.open { display:flex; }
#flowModal .box { width:min(880px, 92vw); height:min(660px, 88vh); background:var(--chrome); border:1px solid var(--chrome-border); border-radius:14px; box-shadow:var(--syw-deep-shadow); display:flex; flex-direction:column; overflow:hidden; }
#flowModal .bar { display:flex; align-items:center; gap:10px; padding:10px 14px; border-bottom:1px solid var(--line); }
#flowModal .bar .crumbf { font-weight:700; font-size:13px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
#flowModal .bar .crumbf .dimc { color:var(--dim); font-weight:400; }
#flowCy { flex:1; }
#flowSteps { flex:1; display:none; overflow-y:auto; padding:16px 22px; }
#flowModal.steps #flowCy { display:none; }
#flowModal.steps #flowSteps { display:block; }
#flowSteps .fstep { border:1px solid var(--line); border-radius:9px; background:var(--card); padding:9px 12px; margin:8px 0; font-size:12.5px; }
#flowSteps .fstep .num { display:inline-block; min-width:22px; font-weight:700; color:var(--accent); }
#flowSteps .fstep .call { color:var(--dim); }
#flowSteps .fstep .call.drillstep { color:var(--accent); cursor:pointer; text-decoration:underline; }
#flowSteps .fstep .call.drillstep:hover { opacity:.82; }
#flowModal .hintbar { padding:6px 14px; color:var(--dim); font-size:11px; border-top:1px solid var(--line); }
</style>
</head>
<body data-theme="syw">
<header id="hdr">
  <span class="brand syw-gradient-text">wairon</span>
  <div class="seg" id="modeSeg" title="Switch between the component architecture, the type ERD, or the database schemas">
    <button data-vm="components" class="active">Components</button>
    <button data-vm="types">Types</button>
    <button data-vm="databases">Databases</button>
    <button data-vm="network" style="display:none" title="The derived network view: declared networks, gateways, outside and the allowed flows">Network</button>
  </div>
  <div class="dropdown" id="modeDd" style="display:none">
    <button class="tbtn" id="modeBtn" title="Switch between the component architecture, the type ERD, or the database schemas">Components ▾</button>
    <div class="menu" id="modeMenu"></div>
  </div>
  <nav id="crumbs"></nav>
  <span class="divider"></span>
  <input id="search" type="search" placeholder="Search this view…">
  <div class="dropdown" id="searchDd" style="display:none">
    <button class="tbtn" id="searchBtn" title="Search this view">🔍</button>
    <div class="menu search-menu" id="searchMenu"></div>
  </div>
  <div class="seg" id="typesDetailSeg" style="display:none" title="ERD detail level">
    <button data-td="full">Full</button>
    <button data-td="fields">Fields</button>
    <button data-td="keys">Keys</button>
    <button data-td="names">Names</button>
  </div>
  <span class="spacer"></span>
  <div class="dropdown" id="settingsDd">
    <button class="tbtn" id="settingsBtn" title="View options">⚙ View ▾</button>
    <div class="menu settings-menu" id="settingsMenu">
      <label class="swrow">
        <span class="lbl">Internals<span class="sub">preview each box's children + relations</span></span>
        <span class="toggle"><input type="checkbox" id="internalsToggle"><span class="track"></span></span>
      </label>
      <label class="swrow">
        <span class="lbl">Externals<span class="sub">out-of-scope dependencies as ghosts</span></span>
        <span class="toggle"><input type="checkbox" id="externalsToggle" checked><span class="track"></span></span>
      </label>
      <label class="swrow">
        <span class="lbl">Data coupling<span class="sub">who uses another subsystem's types (dashed)</span></span>
        <span class="toggle"><input type="checkbox" id="dataCouplingToggle"><span class="track"></span></span>
      </label>
      <label class="swrow">
        <span class="lbl">Issues (<span id="issueCount"></span>)<span class="sub">overlay validation findings</span></span>
        <span class="toggle"><input type="checkbox" id="issuesToggle"><span class="track"></span></span>
      </label>
      <label class="swrow">
        <span class="lbl">Rearrange<span class="sub">drag boxes to fine-tune the layout</span></span>
        <span class="toggle"><input type="checkbox" id="dragToggle"><span class="track"></span></span>
      </label>
      <div class="swrow" style="flex-direction:column;align-items:flex-start;gap:6px;padding:8px 12px 10px;border-top:1px solid var(--line);">
        <span class="lbl" style="padding:0">Line Style<span class="sub" style="margin-top:2px">Choose how relationship lines are routed</span></span>
        <span class="selectWrap">
        <select id="lineStyleSelect" class="selectControl">
          <option value="bezier">Curved Bezier</option>
          <option value="straight">Straight Lines</option>
          <option value="taxi">Orthogonal Corners</option>
        </select>
        </span>
      </div>
      <label class="swrow">
        <span class="lbl">Busy boxes<span class="sub">lines into a box many use as short stubs; hover or select to see them</span></span>
        <span class="toggle"><input type="checkbox" id="busyToggle"><span class="track"></span></span>
      </label>
      <div class="swrow" style="flex-direction:column;align-items:flex-start;gap:6px;padding:8px 12px 10px;">
        <span class="lbl" style="padding:0">Busy from<span class="sub" style="margin-top:2px">how many lines into one box make it busy</span></span>
        <span class="selectWrap">
        <select id="busyAtSelect" class="selectControl">
          <option value="5">5 lines</option>
          <option value="8">8 lines</option>
          <option value="12">12 lines</option>
          <option value="20">20 lines</option>
        </select>
        </span>
      </div>
    </div>
  </div>
  <button class="tbtn" id="changesBtn" style="display:none" aria-pressed="false" title="Dim everything but the components changed since the approval">Changes only<span class="tcount" id="changesCount"></span></button>
  <button class="tbtn" id="reachBtn" aria-pressed="false" title="Selecting a box focuses everything it reaches by following its links, callers dimmed">Reach</button>
  <button class="tbtn" id="fitBtn" title="Fit graph to view">Fit</button>
  <button class="tbtn" id="resetBtn" title="Discard this view's saved rearrangement">Reset layout</button>
  <button class="tbtn" id="panelToggle" title="Show or hide the details sidebar">Details</button>
  <div class="dropdown" id="layoutDd">
    <button class="tbtn" id="layoutBtn" title="Choose the auto-layout algorithm">Layout: Layered ▾</button>
    <div class="menu">
      <button id="layoutLayered">Layered <span class="hint">dependency columns (default)</span></button>
      <button id="layoutTopdown">Top-down <span class="hint">entrypoints on top, each call one row lower</span></button>
      <button id="layoutForce">Force <span class="hint">physics relaxation — untangles crossings</span></button>
      <button id="layoutConcentric">Concentric <span class="hint">most-referenced in the centre, rings outward</span></button>
      <button id="layoutGrid">Grid <span class="hint">compact wrapped rows</span></button>
    </div>
  </div>
  <div class="dropdown" id="exportDd">
    <button class="tbtn" id="exportBtn">Export ▾</button>
    <div class="menu">
      <button id="expPng">PNG image <span class="hint">this view, high-res</span></button>
      <button id="expDrawio">draw.io file <span class="hint">this view, editable, current layout</span></button>
      <button id="expExcalidraw">Excalidraw file <span class="hint">this view, editable, current layout</span></button>
    </div>
  </div>
  <button class="tbtn" id="themeBtn" title="Toggle theme">◐ Theme</button>
  <button class="tbtn" id="presentBtn" title="Presentation mode (hides menus)">⛶ Present</button>
  <div class="dropdown" id="moreDd" style="display:none">
    <button class="tbtn" id="moreBtn" title="More options">⋯</button>
    <div class="menu" id="moreMenu"></div>
  </div>
</header>
<div id="wrap">
  <div id="stage">
    <div id="cy"></div>
    <div class="viewhint" id="viewHint"></div>
    <div id="typesWarn"></div>
    <div class="legend" id="legend"></div>
    <div class="reltip" id="relTip"></div>
    <div class="refbar" id="refBar"></div>
  </div>
  <div id="panelResizer" title="Drag to resize details sidebar"></div>
  <div id="panel"></div>
</div>
<button id="presentDetails">Details</button>
<button id="exitPresent">✕ Exit presentation</button>
<div id="flowModal">
  <div class="box">
    <div class="bar">
      <button class="tbtn" id="flowBack" title="Back to the calling narrative">← Back</button>
      <span class="crumbf" id="flowCrumb"></span>
      <span class="spacer"></span>
      <div class="seg" id="flowModeSeg">
        <button data-fm="flow" class="active">Flow</button>
        <button data-fm="steps">Steps</button>
      </div>
      <button class="tbtn" id="flowErrToggle" title="Hide the paths only reachable through error handling (catch regions, propagated throws)">Hide error paths</button>
      <div class="dropdown" id="flowExportDd">
        <button class="tbtn" id="flowExportBtn">Export ▾</button>
        <div class="menu">
          <button id="flowExpPng">PNG image</button>
          <button id="flowExpDrawio">draw.io file</button>
          <button id="flowExpExcalidraw">Excalidraw file</button>
        </div>
      </div>
      <button class="tbtn" id="flowClose">✕</button>
    </div>
    <div id="flowCy"></div>
    <div id="flowSteps"></div>
    <div class="hintbar">Narrative (L5) — double-click a call step to drill into the target method; Back returns to the caller.</div>
  </div>
</div>
<script>__CYTOSCAPE_LIB__</script>
<script>
var MODEL = __MODEL_JSON__;
</script>
<script>
(function () {
  'use strict';
  var buildDrawioXml = __DRAWIO_FN__;
  var buildExcalidrawScene = __EXCALIDRAW_FN__;

  var store = (typeof localStorage !== 'undefined') ? localStorage : null;
  var inBrowser = (typeof window !== 'undefined');
  var STORE_KEY = 'wairon:canvas2:' + MODEL.system.name;

  // Embed mode: when the canvas is iframed inside the wairon web app
  // (?_embed=true), hide its own brand mark so the app's chrome isn't doubled.
  if (inBrowser && document.body && new URLSearchParams(window.location.search).get('_embed') === 'true') {
    document.body.classList.add('embed');
  }

  // ---- indexes -------------------------------------------------------------
  var compById = {};
  MODEL.components.forEach(function (c) { compById[c.id] = c; });
  var subById = {};
  MODEL.subsystems.forEach(function (s) { subById[s.id] = s; });
  var issuesBySpec = {};
  MODEL.issues.forEach(function (i) {
    if (!i.specId) return;
    (issuesBySpec[i.specId] = issuesBySpec[i.specId] || []).push(i);
  });
  document.getElementById('issueCount').textContent =
    MODEL.issues.filter(function (i) { return i.severity === 'error'; }).length + 'e/' +
    MODEL.issues.filter(function (i) { return i.severity === 'warning'; }).length + 'w/' +
    MODEL.issues.filter(function (i) { return i.severity === 'notice'; }).length + 'n';
  // A node is marked failing only for an error or a warning; one that holds
  // only notices gets its own quieter mark, never the failing one.
  function issueMark(id) {
    var list = state.showIssues && issuesBySpec[id];
    if (!list) return '';
    return list.some(function (i) { return i.severity !== 'notice'; }) ? ' hasIssue' : ' hasNotice';
  }

  var PATTERN_TYPES = { Repository:1, FeatureComponent:1, RouterComponent:1 };
  function stereoClass(t) {
    if (t === 'Portal' || t === 'Observer') return 'entry';
    if (t === 'Query') return 'query';
    if (t === 'Store' || t === 'Index' || t === 'Registry') return 'data';
    if (t === 'Adapter') return 'adapter';
    if (PATTERN_TYPES[t]) return 'patternLeaf';
    return 'logic';
  }
  var CN = function (id) { return 'c~' + id; };
  var SN = function (id) { return 's~' + id; };
  var IN = function (kind, id) { return 'i~' + kind + '~' + id; };
  var GN = function (id) { return 'g~' + id; };

  // ---- groups of subsystems and components ---------------------------------------
  // A group is presentation only: one node on the view that holds it, opened into a view of its
  // members and child groups. Every member and edge exists as without groups, one click deeper.
  var groupById = {};
  (MODEL.groups || []).forEach(function (g) { groupById[g.id] = g; });
  // The group ids from the top-level group down to the one an entry sits in; empty when it is
  // ungrouped, its group is unknown or holds another kind, or is homed elsewhere than the entry.
  function entryGroupChain(entry) {
    var spec = entry.kind === 'subsystem' ? subById[entry.id] : entry.kind === 'component' ? compById[entry.id] : null;
    if (!spec || !spec.group || spec.owner) return [];
    var g = groupById[spec.group];
    if (!g || g.holds !== (entry.kind === 'subsystem' ? 'subsystems' : 'components')) return [];
    var home;
    if (entry.kind === 'subsystem') { var cutG = entry.id.lastIndexOf('::'); home = cutG < 0 ? null : entry.id.slice(0, cutG); }
    else home = spec.subsystem || null;
    return (g.subsystem || null) === home ? (spec.groupPath || g.chain) : [];
  }
  function groupAbove(gid) {
    var g = groupById[gid];
    return g ? g.chain.slice(0, -1) : [];
  }
  function groupHomeOf(g) { return g.subsystem ? { kind: 'subsystem', id: g.subsystem } : { kind: 'system', id: null }; }

  // ---- ownership hierarchy ----------------------------------------------------
  function topSubsystems() {
    return MODEL.subsystems.filter(function (s) { return s.id.indexOf('::') < 0; });
  }
  function childSubsOf(subId) {
    var prefix = subId + '::';
    return MODEL.subsystems.filter(function (s) {
      return s.id.indexOf(prefix) === 0 && s.id.slice(prefix.length).indexOf('::') < 0;
    });
  }
  function childCompsOf(subId) {
    return MODEL.components.filter(function (c) { return c.subsystem === subId && !c.owner; });
  }
  // Only a pattern contains members.
  function memberCompsOf(compId) {
    var c = compById[compId];
    return c && PATTERN_TYPES[c.componentType] ? c.owns.map(function (id) { return compById[id]; }).filter(Boolean) : [];
  }
  function plainChildrenOf(scope) {
    var out = [];
    if (scope.kind === 'system') {
      topSubsystems().forEach(function (s) { out.push({ kind: 'subsystem', id: s.id }); });
    } else if (scope.kind === 'subsystem') {
      childSubsOf(scope.id).forEach(function (s) { out.push({ kind: 'subsystem', id: s.id }); });
      childCompsOf(scope.id).forEach(function (c) { out.push({ kind: 'component', id: c.id }); });
    } else if (scope.kind === 'component') {
      memberCompsOf(scope.id).forEach(function (c) { out.push({ kind: 'component', id: c.id }); });
    }
    return out;
  }
  // A group's own view: the members that sit directly in it and the groups directly under it.
  function groupKidsOf(g) {
    var out = [];
    plainChildrenOf(groupHomeOf(g)).forEach(function (e) {
      var chain = entryGroupChain(e);
      if (chain.length && chain[chain.length - 1] === g.id) out.push(e);
    });
    (MODEL.groups || []).forEach(function (x) {
      if (x.chain.length === g.chain.length + 1 && x.chain[x.chain.length - 2] === g.id) out.push({ kind: 'group', id: x.id });
    });
    return out;
  }
  function childrenOf(scope) {
    var out;
    if (scope.kind === 'group') {
      out = groupById[scope.id] ? groupKidsOf(groupById[scope.id]) : [];
    } else {
      out = plainChildrenOf(scope);
      if (scope.kind === 'system' || scope.kind === 'subsystem') {
        out = out.filter(function (e) { return entryGroupChain(e).length === 0; });
        (MODEL.groups || []).forEach(function (g) {
          if (g.chain.length === 1 && (g.subsystem || null) === (scope.kind === 'system' ? null : scope.id)) out.push({ kind: 'group', id: g.id });
        });
      }
    }
    out.forEach(function (e) {
      e.hasKids = e.kind === 'group'
        ? groupKidsOf(groupById[e.id]).length > 0
        : e.kind === 'subsystem'
          ? (childSubsOf(e.id).length + childCompsOf(e.id).length) > 0
          : memberCompsOf(e.id).length > 0;
    });
    return out;
  }
  // Every subsystem and component sitting in a group or beneath it (never the groups themselves).
  function groupMemberEntries(gid) {
    var out = [];
    MODEL.subsystems.forEach(function (s) { if (entryGroupChain({ kind: 'subsystem', id: s.id }).indexOf(gid) >= 0) out.push({ kind: 'subsystem', id: s.id }); });
    MODEL.components.forEach(function (c) { if (entryGroupChain({ kind: 'component', id: c.id }).indexOf(gid) >= 0) out.push({ kind: 'component', id: c.id }); });
    return out;
  }
  // The findings of a group's members (a subsystem member brings its components' with it), so a
  // closed group never hides what is wrong inside it.
  function groupIssuesOf(gid) {
    var list = [];
    groupMemberEntries(gid).forEach(function (m) {
      (issuesBySpec[m.id] || []).forEach(function (i) { list.push(i); });
      MODEL.components.forEach(function (c) {
        var inside = m.kind === 'subsystem'
          ? (c.subsystem === m.id || (c.subsystem || '').indexOf(m.id + '::') === 0)
          : ownerChainOf(c).indexOf(m.id) >= 0;
        if (inside) (issuesBySpec[c.id] || []).forEach(function (i) { list.push(i); });
      });
    });
    return list;
  }
  function groupIssueMark(gid) {
    if (!state.showIssues) return '';
    var list = groupIssuesOf(gid);
    if (!list.length) return '';
    return list.some(function (i) { return i.severity !== 'notice'; }) ? ' hasIssue' : ' hasNotice';
  }
  function groupCountLabel(gid) {
    var g = groupById[gid], n = groupMemberEntries(gid).length;
    var unit = g && g.holds === 'subsystems' ? 'subsystem' : 'component';
    return n + ' ' + unit + (n === 1 ? '' : 's');
  }
  function subsystemChainOf(comp) {
    var segs = comp.subsystem.split('::');
    var out = [];
    for (var i = 1; i <= segs.length; i++) out.push(segs.slice(0, i).join('::'));
    return out;
  }
  function ownerChainOf(comp) {
    var out = [];
    var cur = comp;
    while (cur && cur.owner) { out.unshift(cur.owner); cur = compById[cur.owner]; }
    return out;
  }
  // The child of a scope that holds a component: with groups, the closed group node on the way down.
  function childOfScopeContaining(compId, scope) {
    if (scope.kind === 'group') {
      var g = groupById[scope.id];
      var inHome = g ? plainChildContaining(compId, groupHomeOf(g)) : null;
      if (!inHome) return null;
      var chain = entryGroupChain(inHome), at = chain.indexOf(g.id);
      if (at < 0) return null;
      return at === chain.length - 1 ? inHome : { kind: 'group', id: chain[at + 1] };
    }
    var child = plainChildContaining(compId, scope);
    if (child && (scope.kind === 'system' || scope.kind === 'subsystem')) {
      var top = entryGroupChain(child);
      if (top.length) return { kind: 'group', id: top[0] };
    }
    return child;
  }
  function plainChildContaining(compId, scope) {
    var c = compById[compId];
    // A consumption edge may land on a referenced project's node itself (stage 8).
    if (!c) return scope.kind === 'system' && subById[compId] ? { kind: 'subsystem', id: compId } : null;
    var subs = subsystemChainOf(c);
    var owners = ownerChainOf(c);
    if (scope.kind === 'system') {
      return { kind: 'subsystem', id: subs[0] };
    }
    if (scope.kind === 'subsystem') {
      var idx = subs.indexOf(scope.id);
      if (idx < 0) return null;
      if (idx < subs.length - 1) return { kind: 'subsystem', id: subs[idx + 1] };
      return { kind: 'component', id: owners.length ? owners[0] : c.id };
    }
    var chain = owners.concat([c.id]);
    var pos = chain.indexOf(scope.id);
    if (pos < 0 || pos === chain.length - 1) return null;
    return { kind: 'component', id: chain[pos + 1] };
  }
  function anchorNodeId(entry) { return entry.kind === 'subsystem' ? SN(entry.id) : entry.kind === 'group' ? GN(entry.id) : CN(entry.id); }
  // What encloses an entry, nearest first: its groups, then the subsystem, owner or home it lives in, and so on up (never the system).
  function contextsAbove(entry) {
    var out = [];
    var chain = entry.kind === 'group' ? groupAbove(entry.id) : entryGroupChain(entry);
    for (var gi = chain.length - 1; gi >= 0; gi--) out.push({ kind: 'group', id: chain[gi] });
    var up = null;
    if (entry.kind === 'group') {
      var hg = groupById[entry.id];
      if (hg && hg.subsystem) up = { kind: 'subsystem', id: hg.subsystem };
    } else if (entry.kind === 'subsystem') {
      var cutU = entry.id.lastIndexOf('::');
      if (cutU >= 0) up = { kind: 'subsystem', id: entry.id.slice(0, cutU) };
    } else {
      var uc = compById[entry.id];
      if (uc) up = uc.owner ? { kind: 'component', id: uc.owner } : { kind: 'subsystem', id: uc.subsystem };
    }
    if (up) {
      out.push(up);
      contextsAbove(up).forEach(function (x) { out.push(x); });
    }
    return out;
  }
  function nameOf(entry) {
    if (entry.kind === 'group') { var gd = groupById[entry.id]; return gd ? gd.name : entry.id; }
    if (entry.kind === 'subsystem') { var s = subById[entry.id]; return s ? s.name + (s.storage ? '\\n\\u29C9 ' + s.storage : '') : entry.id; }
    var c = compById[entry.id]; return c ? c.name : entry.id;
  }

  // ---- persisted state -------------------------------------------------------
  var saved = { positionsByView: {}, theme: 'syw' };
  try { if (store && store.getItem(STORE_KEY)) saved = JSON.parse(store.getItem(STORE_KEY)) || saved; } catch (e) { /* ignore */ }

  var diagramConfig = MODEL.system.diagram || {};
  var showDatabaseTab = diagramConfig.showDatabases !== false;
  var configuredLineStyle = ['bezier', 'straight', 'taxi'].indexOf(diagramConfig.lineStyle) >= 0 ? diagramConfig.lineStyle : 'bezier';
  var defaultViewKind = diagramConfig.defaultView === 'types' ? 'types' : (diagramConfig.defaultView === 'databases' && showDatabaseTab ? 'databases' : 'system');

  // Stage J: a deep link (opts.initialRoute) seeds the initial view directly so a
  // refresh / shared URL renders the right scope with NO root-first flash. Parsed
  // by the same resolver as openRoute (hoisted below). No onViewChange fires for
  // this initial seed.
  var initialView = { kind: defaultViewKind, id: null };
  if (typeof opts !== 'undefined' && opts && typeof opts.initialRoute === 'string' && opts.initialRoute.length) {
    initialView = resolveRoute(opts.initialRoute);
  }

  var state = {
    view: initialView,
    internals: typeof saved.internals === 'boolean' ? saved.internals : false,
    externals: typeof saved.externals === 'boolean' ? saved.externals : true,
    dataCoupling: typeof saved.dataCoupling === 'boolean' ? saved.dataCoupling : false,
    busyStubs: typeof saved.busyStubs === 'boolean' ? saved.busyStubs : true,
    busyAt: [5, 8, 12, 20].indexOf(saved.busyAt) >= 0 ? saved.busyAt : 8,
    // The overlay's first-visit default is the host's showIssues option (off for a standalone file or a
    // shared page, on for the local development server); once the reader has used the toggle, theirs wins.
    issuesChosen: saved.issuesChosen === true || saved.showIssues === true,
    showIssues: (saved.issuesChosen === true || saved.showIssues === true) && typeof saved.showIssues === 'boolean'
      ? saved.showIssues
      : (typeof opts !== 'undefined' && !!opts && opts.showIssues === true),
    query: '',
    selected: null,
    selectedKind: null,
    theme: (typeof opts !== 'undefined' && opts && opts.theme) ? (opts.theme === 'light' ? 'light' : 'syw') : (saved.theme === 'light' ? 'light' : 'syw'),
    typesDetail: ['full', 'fields', 'keys', 'names'].indexOf(saved.typesDetail) >= 0 ? saved.typesDetail : 'full',
    typesRenderAll: false,
    layout: ['layered', 'topdown', 'force', 'concentric', 'grid'].indexOf(saved.layout) >= 0 ? saved.layout : 'layered',
    lineStyle: ['bezier', 'straight', 'taxi'].indexOf(saved.lineStyle) >= 0 ? saved.lineStyle : configuredLineStyle,
    panelOpen: typeof saved.panelOpen === 'boolean' ? saved.panelOpen : !(inBrowser && window.innerWidth < 900),
    panelWidth: typeof saved.panelWidth === 'number' ? saved.panelWidth : 380,
  };
  // Set by buildTypeElements when the ERD is degraded for performance (huge
  // scopes); consumed by renderTypesNotice to explain the level-of-detail.
  var typesNotice = '';
  // Review marks and copy references (host hooks, dev page only): the component ids the changes under
  // review touch, and the reference builders + clipboard hook. Without the hooks no copy button shows.
  var changedSet = {};
  if (typeof opts !== 'undefined' && opts && opts.changedComponents) opts.changedComponents.forEach(function (id) { changedSet[id] = true; });
  // The toolbar's "Changes only" toggle (host hook, dev page only): shown while changes are marked.
  var CHANGES_TOGGLE = !!(typeof opts !== 'undefined' && opts && opts.changesToggle);
  var changesOnly = false;
  // The highest open agent-review finding severity per component (the dev page's review), drawn as a dot.
  var findingMarkSet = {};
  var REFS = (typeof opts !== 'undefined' && opts && opts.refs && typeof opts.onCopyRef === 'function') ? opts.refs : null;
  // Stage J: true while openRoute is applying a URL-driven view change, so the
  // onViewChange callback is suppressed and we do not loop URL -> engine -> URL.
  var applyingRoute = false;

  function viewKey() {
    // 'types2' + detail level: table sizes differ per detail, and the prefix
    // bump invalidates layouts saved for the old compact type boxes. The layout
    // strategy is part of the key so a manual rearrange is remembered per layout.
    if (state.view.kind === 'types' || state.view.kind === 'databases') return 'types2:' + (state.view.id || 'root') + ':' + state.typesDetail + ':' + state.layout;
    return state.view.kind + ':' + (state.view.id || 'root') + (state.internals ? '+i' : '') + ':' + state.layout;
  }
  function persist() {
    if (!store) return;
    try {
      store.setItem(STORE_KEY, JSON.stringify({
        positionsByView: saved.positionsByView || {},
        theme: state.theme,
        typesDetail: state.typesDetail,
        layout: state.layout,
        lineStyle: state.lineStyle,
        panelOpen: state.panelOpen,
        panelWidth: state.panelWidth,
        internals: state.internals,
        externals: state.externals,
        dataCoupling: state.dataCoupling,
        busyStubs: state.busyStubs,
        busyAt: state.busyAt,
        showIssues: state.showIssues,
        issuesChosen: state.issuesChosen,
      }));
    } catch (e) { /* non-fatal */ }
  }

  // ---- details panel sizing -------------------------------------------------
  var PANEL_MIN = 260;
  var PANEL_MAX = 620;
  var panelToggle = document.getElementById('panelToggle');
  var panelResizer = document.getElementById('panelResizer');

  function panelMaxWidth() {
    if (!inBrowser) return PANEL_MAX;
    var room = window.innerWidth <= 860 ? window.innerWidth - 44 : window.innerWidth - 320;
    return Math.max(PANEL_MIN, Math.min(PANEL_MAX, room));
  }
  function clampPanelWidth(width) {
    return Math.max(PANEL_MIN, Math.min(panelMaxWidth(), Math.round(width || 380)));
  }
  function resizeCanvasSoon() {
    setTimeout(function () {
      if (typeof cy !== 'undefined' && cy && cy.resize) cy.resize();
    }, 60);
  }
  function applyPanelState(skipPersist) {
    state.panelWidth = clampPanelWidth(state.panelWidth);
    if (document.documentElement && document.documentElement.style) {
      document.documentElement.style.setProperty('--panel-width', state.panelWidth + 'px');
    }
    if (document.body.classList) document.body.classList[state.panelOpen ? 'remove' : 'add']('panel-closed');
    if (panelToggle) {
      if (panelToggle.setAttribute) panelToggle.setAttribute('aria-expanded', state.panelOpen ? 'true' : 'false');
      panelToggle.title = state.panelOpen ? 'Hide the details sidebar' : 'Show the details sidebar';
    }
    if (!skipPersist) persist();
    resizeCanvasSoon();
  }
  applyPanelState(true);
  if (panelToggle && panelToggle.addEventListener) {
    panelToggle.addEventListener('click', function () {
      state.panelOpen = !state.panelOpen;
      applyPanelState(false);
    });
  }
  if (panelResizer && panelResizer.addEventListener) {
    panelResizer.addEventListener('mousedown', function (ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      state.panelOpen = true;
      applyPanelState(false);
      if (document.body.classList) document.body.classList.add('resizing-panel');
      function move(mev) {
        var next = inBrowser ? window.innerWidth - mev.clientX : state.panelWidth;
        state.panelWidth = clampPanelWidth(next);
        if (document.documentElement && document.documentElement.style) {
          document.documentElement.style.setProperty('--panel-width', state.panelWidth + 'px');
        }
        resizeCanvasSoon();
      }
      function done() {
        if (document.body.classList) document.body.classList.remove('resizing-panel');
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', done);
        persist();
      }
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', done);
    });
  }
  if (inBrowser && window.addEventListener) {
    window.addEventListener('resize', function () { applyPanelState(false); });
  }

  function matches(entry) {
    if (!state.query) return true;
    var q = state.query.toLowerCase();
    if (entry.id.toLowerCase().indexOf(q) >= 0 || nameOf(entry).toLowerCase().indexOf(q) >= 0) return true;
    // A closed group holds what matches: it stays lit while a member does.
    return entry.kind === 'group' && groupMemberEntries(entry.id).some(function (m) {
      return m.id.toLowerCase().indexOf(q) >= 0 || nameOf(m).toLowerCase().indexOf(q) >= 0;
    });
  }

  // ---- themes (solid fills, WCAG AA text contrast) ------------------------------
  var THEMES = {
    light: {
      pageEdge: '#5f6b78', weakEdge: '#9aa3ad', edgeText: '#3d4650', cross: '#b3261e', ink: '#1a1f24',
      subFill: '#e9eef4', subStroke: '#8195aa', subText: '#122a44',
      patFill: '#eef1f5', patStroke: '#5f6b78',
      innerFill: '#dbe3ec', innerStroke: '#8195aa', innerText: '#1a1f24',
      ghostFill: '#eceff2', ghostStroke: '#7d8a97', ghostText: '#414b55',
      typeE: { fill: '#e6efd8', stroke: '#4e6b23', text: '#22300d' },
      typeV: { fill: '#ecdff3', stroke: '#6e4288', text: '#2d1740' },
      proxyIn: { fill: '#d5eef8', stroke: '#14708f' },
      proxyOut: { fill: '#f7e8cd', stroke: '#8a6116' },
      stereo: {
        entry:   { fill: '#dcebff', stroke: '#2f5fa8', text: '#0f2a4d' },
        logic:   { fill: '#ece2fb', stroke: '#6d3fbf', text: '#2a1650' },
        data:    { fill: '#f7ecd0', stroke: '#8a6116', text: '#3d2c05' },
        query:   { fill: '#f3dcc8', stroke: '#a0521d', text: '#3b1d08' },
        adapter: { fill: '#dcf2e4', stroke: '#2e7d4f', text: '#0e3320' },
        patternLeaf: { fill: '#eef1f5', stroke: '#5f6b78', text: '#1a1f24' },
      },
      issue: '#b3261e', selGlow: '#3465b4', bgLabel: '#f2f5f8', png: '#f2f5f8',
      relOk: '#2e7d4f', relDrift: '#8a6116', relBad: '#b3261e', relUnknown: '#5f6b78', warn: '#9a6a00',
    },
    syw: {
      pageEdge: '#7c8ca3', weakEdge: '#5b6679', edgeText: '#aebdd2', cross: '#ff6b81', ink: '#eef2f8',
      subFill: '#101f33', subStroke: '#3ec5e8', subText: '#7fe7ff',
      patFill: '#1b2740', patStroke: '#93a1b8',
      innerFill: '#243a5c', innerStroke: '#6b7c96', innerText: '#eef2f8',
      ghostFill: '#16202f', ghostStroke: '#5d6b80', ghostText: '#aab8cc',
      typeE: { fill: '#1e3317', stroke: '#8fd14f', text: '#e2f5cf' },
      typeV: { fill: '#321a3d', stroke: '#c084fc', text: '#f0dcff' },
      proxyIn: { fill: '#0d3b4a', stroke: '#22ddff' },
      proxyOut: { fill: '#3b2a10', stroke: '#f59e0b' },
      stereo: {
        entry:   { fill: '#0d2b4d', stroke: '#22ddff', text: '#d8f6ff' },
        logic:   { fill: '#2a2052', stroke: '#a78bfa', text: '#eae2ff' },
        data:    { fill: '#3a2c10', stroke: '#f59e0b', text: '#ffe9c2' },
        query:   { fill: '#3f2418', stroke: '#fdba74', text: '#ffedd5' },
        adapter: { fill: '#0f3323', stroke: '#34d399', text: '#d3f8e6' },
        patternLeaf: { fill: '#1b2740', stroke: '#93a1b8', text: '#eef2f8' },
      },
      issue: '#ff6b81', selGlow: '#22ddff', bgLabel: '#0a0a0f', png: '#0a0a0f',
      relOk: '#34d399', relDrift: '#f59e0b', relBad: '#ff6b81', relUnknown: '#93a1b8', warn: '#f59e0b',
    },
  };

  // A finding-severity dot as an image (a filled circle with a light ring, critical drawn larger).
  function sevDotImage(color) {
    return 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><circle cx="6" cy="6" r="4.6" fill="' + color + '" stroke="#ffffff" stroke-width="1.4"/></svg>');
  }
  function buildStyle(t) {
    var routingStyle = state.lineStyle === 'taxi'
      ? { 'curve-style': 'taxi', 'taxi-direction': 'horizontal', 'taxi-turn': 54, 'taxi-turn-min-distance': 34 }
      : state.lineStyle === 'straight'
        ? { 'curve-style': 'straight' }
        : { 'curve-style': 'unbundled-bezier', 'control-point-distances': [78], 'control-point-weights': [0.48] };
    var routedStyle = state.lineStyle === 'bezier'
      ? { 'control-point-distances': 'data(cpDist)', 'control-point-weights': 'data(cpWeight)' }
      : state.lineStyle === 'taxi'
        ? { 'taxi-turn': 'data(taxiTurn)' }
        : {};
    return [
      { selector: 'node', style: {
        shape: 'round-rectangle', width: 'data(w)', height: 'data(h)',
        label: 'data(label)', 'text-wrap': 'wrap', 'text-max-width': 'data(tw)',
        'font-family': 'Inter, system-ui, sans-serif', 'font-size': 11, color: t.ink,
        'text-valign': 'center', 'text-halign': 'center', 'border-width': 1.5,
      }},
      { selector: '.entry', style: { 'background-color': t.stereo.entry.fill, 'border-color': t.stereo.entry.stroke, color: t.stereo.entry.text } },
      { selector: '.logic', style: { 'background-color': t.stereo.logic.fill, 'border-color': t.stereo.logic.stroke, color: t.stereo.logic.text } },
      { selector: '.data', style: { 'background-color': t.stereo.data.fill, 'border-color': t.stereo.data.stroke, color: t.stereo.data.text } },
      { selector: '.query', style: { 'background-color': t.stereo.query.fill, 'border-color': t.stereo.query.stroke, color: t.stereo.query.text } },
      { selector: '.adapter', style: { 'background-color': t.stereo.adapter.fill, 'border-color': t.stereo.adapter.stroke, color: t.stereo.adapter.text } },
      { selector: '.patternLeaf', style: { 'background-color': t.stereo.patternLeaf.fill, 'border-color': t.stereo.patternLeaf.stroke, color: t.stereo.patternLeaf.text, 'border-style': 'dashed' } },
      { selector: '.subsysBox', style: { 'background-color': t.subFill, 'border-color': t.subStroke, color: t.subText, 'font-weight': 'bold', 'font-size': 12.5 } },
      { selector: '.groupBox', style: { 'border-style': 'double', 'border-width': 4 } },
      { selector: 'node.public', style: { 'border-width': 3.5 } },
      { selector: ':parent', style: { 'text-valign': 'top', 'text-halign': 'center', 'font-size': 12, 'font-weight': 'bold', 'text-margin-y': -5, padding: '10px', 'background-opacity': 1 } },
      { selector: '.inner', style: { 'background-color': t.innerFill, 'border-color': t.innerStroke, 'border-width': 1.2, 'font-size': 9.5, color: t.innerText } },
      { selector: '.ghost', style: { 'background-color': t.ghostFill, 'border-color': t.ghostStroke, 'border-style': 'dotted', color: t.ghostText, 'font-size': 10 } },
      { selector: '.typeEntity', style: { 'background-color': t.typeE.fill, 'border-color': t.typeE.stroke, color: t.typeE.text, 'text-halign': 'center', 'font-size': 10.5 } },
      { selector: '.typeValue', style: { 'background-color': t.typeV.fill, 'border-color': t.typeV.stroke, color: t.typeV.text, 'border-style': 'dashed', 'font-size': 10.5 } },
      { selector: '.typeBox', style: { 'background-opacity': 0.18, padding: '0px', 'border-width': 1.8 } },
      { selector: '.typeHead', style: { 'font-weight': 'bold', 'font-size': 11 } },
      { selector: '.typeRow', style: { 'background-color': t.innerFill, 'border-color': t.innerStroke, 'border-width': 0.5, color: t.innerText, 'font-size': 10, 'text-justification': 'left', shape: 'rectangle' } },
      { selector: '.typePlain', style: { 'font-weight': 'bold' } },
      { selector: 'edge.typeref', style: { width: 1.4, 'line-style': 'solid' } },
      { selector: 'edge.erd', style: { 'source-label': '1', 'target-label': 'data(tcard)', 'source-text-offset': 16, 'target-text-offset': 22, 'font-size': 9.5, color: t.edgeText } },
      { selector: 'edge.fieldhl', style: { 'line-color': t.selGlow, 'target-arrow-color': t.selGlow, width: 2.6 } },
      { selector: '.proxyExt', style: { 'font-size': 12, 'border-width': 1.6 } },
      { selector: '.proxyIn', style: { 'background-color': t.proxyIn.fill, 'border-color': t.proxyIn.stroke, color: t.proxyIn.stroke } },
      { selector: '.proxyOut', style: { 'background-color': t.proxyOut.fill, 'border-color': t.proxyOut.stroke, color: t.proxyOut.stroke } },
      { selector: 'edge.revealEdge', style: { 'line-color': t.selGlow, 'target-arrow-color': t.selGlow, 'line-style': 'dashed', width: 2.4, opacity: 0.95 } },
      { selector: 'edge', style: Object.assign({}, routingStyle, {
        width: 1.8, 'line-color': t.pageEdge, 'line-opacity': 0,
        'target-arrow-shape': 'triangle', 'target-arrow-color': t.pageEdge, 'arrow-scale': 0.9,
        label: 'data(lbl)', 'font-size': 10, color: t.edgeText,
        'text-background-color': t.bgLabel, 'text-background-opacity': 0.85, 'text-rotation': 'autorotate',
      })},
      { selector: 'edge.routed', style: routedStyle },
      { selector: 'edge.cross', style: { width: 2.2 } },
      { selector: 'edge.datacoupling', style: {
        'line-color': t.typeV.stroke, 'target-arrow-color': t.typeV.stroke, 'line-style': 'dashed',
        width: 1.8, 'arrow-scale': 0.85, label: 'data(lbl)', 'font-size': 9, color: t.typeV.stroke,
        'text-background-color': t.bgLabel, 'text-background-opacity': 0.85, 'text-rotation': 'autorotate',
      }},
      { selector: 'edge.bundle', style: { width: 4.5, opacity: 0.7 } },
      { selector: 'edge.toghost', style: { 'line-style': 'dashed', opacity: 0.75 } },
      { selector: 'edge.inneredge', style: { width: 1.1, 'arrow-scale': 0.6, opacity: 0.8 } },
      // Relation health on consumption edges: the health colour replaces the
      // boundary-hop colour, and unavailable is dotted as well as grey, so the
      // state never rests on colour alone (the glyph is the edge's label).
      { selector: 'edge.rel-unchecked', style: { 'line-color': t.pageEdge, 'target-arrow-color': t.pageEdge } },
      { selector: 'edge.rel-ok', style: { 'line-color': t.relOk, 'target-arrow-color': t.relOk } },
      { selector: 'edge.rel-drifted', style: { 'line-color': t.relDrift, 'target-arrow-color': t.relDrift } },
      { selector: 'edge.rel-incompatible', style: { 'line-color': t.relBad, 'target-arrow-color': t.relBad } },
      { selector: 'edge.rel-unavailable', style: { 'line-color': t.relUnknown, 'target-arrow-color': t.relUnknown, 'line-style': 'dotted' } },
      // An edge's kind sets its weight: a type use thinner and grey, a bare
      // declaration thin, grey and dotted (after health, so the weight wins).
      { selector: 'edge.k-uses', style: { width: 1.1, 'arrow-scale': 0.7, 'line-color': t.weakEdge, 'target-arrow-color': t.weakEdge } },
      { selector: 'edge.k-declared', style: { width: 1, 'arrow-scale': 0.65, 'line-color': t.weakEdge, 'target-arrow-color': t.weakEdge, 'line-style': 'dotted' } },
      // An implements edge is a UML realization: dashed, and the hollow head is drawn by the line overlay.
      { selector: 'edge.k-implements', style: { width: 1.4, 'line-style': 'dashed', 'line-color': t.pageEdge, 'target-arrow-color': t.pageEdge } },
      // An abstraction: an italic name and an «abstract» tag (the label), the box otherwise unchanged.
      { selector: '.abstractNode', style: { 'font-style': 'italic' } },
      { selector: '.extProject', style: { 'border-style': 'dashed' } },
      { selector: 'edge.stubHover', style: { 'line-color': t.selGlow, 'target-arrow-color': t.selGlow, width: 2.6, opacity: 1, 'z-compound-depth': 'top' } },
      { selector: '.hlDim', style: { opacity: 0.18 } },
      { selector: '.dimmed', style: { opacity: 0.13 } },
      { selector: '.hasIssue', style: { 'border-color': t.issue, 'border-style': 'dashed', 'border-width': 3 } },
      // Notices only: the node keeps its own border colour and width (no layout
      // nudge), drawn dotted so it reads as noted rather than failing.
      { selector: '.hasNotice', style: { 'border-style': 'dotted' } },
      // A component the changes under review touch: a quiet amber halo beneath the box (an underlay,
      // so geometry never moves), distinct from the cyan/blue selection overlay.
      { selector: '.changedNode', style: { 'underlay-color': t.warn, 'underlay-opacity': 0.34, 'underlay-padding': 5, 'underlay-shape': 'round-rectangle' } },
      // The highest open agent-review finding on a component: a small dot in the box's top-right corner (a
      // background image, so geometry never moves). Critical and error red, warning amber, note grey.
      { selector: '.sevDot', style: { 'background-width': 11, 'background-height': 11, 'background-position-x': '100%', 'background-position-y': '0%', 'background-offset-x': -4, 'background-offset-y': 4, 'background-fit': 'none', 'background-clip': 'none', 'background-image-opacity': 1 } },
      { selector: '.sevDot.sev-critical', style: { 'background-image': sevDotImage(t.relBad) } },
      { selector: '.sevDot.sev-error', style: { 'background-image': sevDotImage(t.relBad) } },
      { selector: '.sevDot.sev-warning', style: { 'background-image': sevDotImage(t.warn) } },
      { selector: '.sevDot.sev-note', style: { 'background-image': sevDotImage(t.relUnknown) } },
      // Overlay only (no border) — a border changes node geometry, which nudges
      // the compound parent and makes hover flicker; overlay never affects layout.
      { selector: '.sel', style: { 'overlay-color': t.selGlow, 'overlay-opacity': 0.34, 'overlay-padding': 6 } },
      { selector: '.hoverhl', style: { 'overlay-color': t.selGlow, 'overlay-opacity': 0.2, 'overlay-padding': 6 } },
      { selector: '.edgeEnd', style: { 'overlay-color': t.selGlow, 'overlay-opacity': 0.3, 'overlay-padding': 7 } },
      // Focus mode: on selection, the picked element's edges are lifted above
      // every box and recoloured, while unrelated elements recede — so a single
      // block's relations read clearly even in a dense graph.
      { selector: '.defocus', style: { opacity: 0.08 } },
      { selector: 'edge.edgeFocus', style: {
        'line-color': t.selGlow, 'target-arrow-color': t.selGlow, 'source-arrow-color': t.selGlow,
        width: 3.6, opacity: 1, 'z-compound-depth': 'top', 'z-index': 9999,
        'text-background-opacity': 1,
      }},
      // Directional focus: outgoing (this element depends on →) vs incoming
      // (← something depends on this element) get distinct colours.
      { selector: 'edge.edgeOut', style: {
        'line-color': t.selGlow, 'target-arrow-color': t.selGlow, 'source-arrow-color': t.selGlow,
        width: 3.6, opacity: 1, 'z-compound-depth': 'top', 'z-index': 9999, 'text-background-opacity': 1,
      }},
      { selector: 'edge.edgeIn', style: {
        'line-color': t.warn, 'target-arrow-color': t.warn, 'source-arrow-color': t.warn,
        width: 3.6, opacity: 1, 'z-compound-depth': 'top', 'z-index': 9998, 'text-background-opacity': 1,
      }},
      // A focused line keeps the weight its kind gives it, only lifted.
      { selector: 'edge.k-uses.edgeFocus, edge.k-uses.edgeOut, edge.k-uses.edgeIn', style: { width: 1.8 } },
      { selector: 'edge.k-declared.edgeFocus, edge.k-declared.edgeOut, edge.k-declared.edgeIn', style: { width: 1.5 } },
      { selector: 'edge.busy', style: { 'text-opacity': 0, events: 'no' } },
      { selector: 'edge.busy.edgeFocus, edge.busy.edgeOut, edge.busy.edgeIn, edge.busy.stubHover', style: { 'text-opacity': 1 } },
      { selector: 'node.typeCluster', style: {
        'background-color': t.subFill, 'border-color': t.subStroke, color: t.subText,
        'font-weight': 'bold', 'font-size': 12, 'border-width': 2, 'text-wrap': 'wrap',
      }},
      // A box that holds boxes keeps its border and name here, but its fill is
      // painted by the edge overlay, under the lines (containerFill): drawn here,
      // above the overlay, it would hide every line inside it.
      { selector: ':parent', style: { 'background-opacity': 0 } },
    ];
  }

  // ---- relation health (consumption edges) ----------------------------------
  // The model carries relations only when health was computed; without them a
  // consumption edge is drawn neutral and the legend says it was not checked —
  // never green for something nobody compared.
  var HAS_RELATIONS = Array.isArray(MODEL.relations);
  var REL_BY_ID = {};
  (MODEL.relations || []).forEach(function (r) { REL_BY_ID[r.id] = r; });
  var HEALTH_RANK = { ok: 1, drifted: 2, unavailable: 3, incompatible: 4 };
  var HEALTH_GLYPH = { ok: '\\u2713', drifted: '\\u0394', incompatible: '\\u2715', unavailable: '?' };
  var HAS_CONSUMPTION = MODEL.edges.some(function (e) { return !!e.consumption; });
  var HAS_WEAK = MODEL.edges.some(function (e) { return e.kind === 'uses' || e.kind === 'declared'; });
  var HAS_IMPLEMENTS = MODEL.edges.some(function (e) { return e.kind === 'implements'; });
  function edgeHealth(edge) {
    var r = edge.relation ? REL_BY_ID[edge.relation] : null;
    return r ? r.health : (HAS_RELATIONS ? 'unavailable' : null);
  }
  // Where edges fold into one, the worst health wins.
  function worseHealth(a, b) {
    if (!a) return b;
    if (!b) return a;
    return HEALTH_RANK[b] > HEALTH_RANK[a] ? b : a;
  }
  function relationsComparedAt() {
    var at = null;
    (MODEL.relations || []).forEach(function (r) { if (!at || r.comparedAt < at) at = r.comparedAt; });
    return at;
  }
  function shortPin(r) {
    if (r.pinnedCommit) return r.pinnedCommit.slice(0, 7);
    return r.pinnedDigest ? r.pinnedDigest.replace(/^[a-z0-9-]+:/, '').slice(0, 12) : '';
  }
  function relationName(r) { return (r.consumer || 'this project') + ' \\u2192 ' + r.producer; }
  function relationText(r) {
    var lines = [relationName(r) + ': ' + HEALTH_GLYPH[r.health] + ' ' + r.health];
    r.uses.forEach(function (u) { lines.push('  ' + u.name + ' \\u2014 ' + u.state + (u.detail ? ': ' + u.detail : '')); });
    if (r.unchanged) lines.push('  ' + r.unchanged + ' use' + (r.unchanged === 1 ? '' : 's') + ' unchanged');
    if (r.detail) lines.push('  ' + r.detail);
    var pin = shortPin(r);
    lines.push((pin ? 'pinned ' + pin + ' \\u00B7 ' : '') + 'compared ' + r.comparedAt);
    return lines.join('\\n');
  }
  function relationHtml(r) {
    var pin = shortPin(r);
    return '<div class="method"><div class="mname">' + esc(relationName(r)) + '<span class="grow"></span><span class="chip">' + HEALTH_GLYPH[r.health] + ' ' + esc(r.health) + '</span></div>'
      + r.uses.map(function (u) { return '<div class="mdesc">' + esc(u.name) + ' \\u2014 ' + esc(u.state) + (u.detail ? ': ' + esc(u.detail) : '') + '</div>'; }).join('')
      + (r.unchanged ? '<div class="mdesc">' + r.unchanged + ' use' + (r.unchanged === 1 ? '' : 's') + ' unchanged</div>' : '')
      + (r.detail ? '<div class="mdesc">' + esc(r.detail) + '</div>' : '')
      + '<div class="mdesc">' + (pin ? 'pinned ' + esc(pin) + ' \\u00B7 ' : '') + 'compared ' + esc(r.comparedAt) + '</div></div>';
  }
  // The relations whose consumption edges start or land inside a node.
  function relationsTouching(sid) {
    var seen = {}, out = [];
    var inside = function (x) {
      var c = compById[x];
      return x === sid || x.indexOf(sid + '::') === 0 || !!(c && (c.subsystem === sid || c.subsystem.indexOf(sid + '::') === 0));
    };
    MODEL.edges.forEach(function (e) {
      if (!e.relation || seen[e.relation] || !(inside(e.to) || inside(e.from))) return;
      seen[e.relation] = true;
      if (REL_BY_ID[e.relation]) out.push(REL_BY_ID[e.relation]);
    });
    return out;
  }
  // The one legend row, only when the model has a consumption edge.
  function relationLegend(t) {
    if (!HAS_CONSUMPTION) return '';
    if (!HAS_RELATIONS) return '<br>relations: <span style="color:' + t.pageEdge + '">health not checked</span>';
    var at = relationsComparedAt();
    return '<br>relations: <span style="color:' + t.relOk + '">\\u2713 ok</span>&nbsp; <span style="color:' + t.relDrift + '">\\u0394 drifted</span>&nbsp; '
      + '<span style="color:' + t.relBad + '">\\u2715 incompatible</span>&nbsp; <span style="color:' + t.relUnknown + '">? unavailable (dotted)</span>'
      + (at ? '&nbsp; \\u00B7 as of ' + esc(at) : '');
  }
  // A project's own page, only through the host's open-project hook (the web
  // app): never in a standalone file or on a shared page, which have none.
  function openProjectButton(s) {
    if (!s.recordId || typeof opts === 'undefined' || !opts || typeof opts.onOpenProject !== 'function') return '';
    if (opts.currentProjectId && opts.currentProjectId === s.recordId) return '';
    return '<div class="openbtn"><button class="tbtn" data-openproject-id="' + esc(s.recordId) + '">Open project \\u2197</button></div>';
  }

  function renderLegend() {
    var t = THEMES[state.theme];
    var sw = function (c) { return '<span class="sw" style="background:' + esc(c.fill) + ';border-color:' + esc(c.stroke) + '"></span>'; };
    document.getElementById('legend').innerHTML =
      sw({ fill: t.subFill, stroke: t.subStroke }) + 'Subsystem&nbsp; ' +
      sw(t.stereo.entry) + 'Portal/Observer&nbsp; ' + sw(t.stereo.logic) + 'Logic&nbsp; ' +
      sw(t.stereo.data) + 'Data&nbsp; ' + sw(t.stereo.query) + 'Query&nbsp; ' + sw(t.stereo.adapter) + 'Adapter&nbsp; ' +
      sw(t.stereo.patternLeaf) + 'Pattern&nbsp; ' +
      sw({ fill: t.ghostFill, stroke: t.ghostStroke }) + 'External&nbsp; ' +
      sw(t.proxyIn) + '\\u21E0 in-port&nbsp; ' + sw(t.proxyOut) + '\\u21E2 out-port&nbsp; — bold border = published · ' +
      '<span style="color:' + t.cross + '">red</span> = boundary hop · double-click = open<br>' +
      'on select: <span style="color:' + t.selGlow + '">\\u2192 depends on</span>&nbsp; <span style="color:' + t.warn + '">\\u2190 used by</span>' +
      (state.dataCoupling ? '&nbsp; · &nbsp;<span style="color:' + t.typeV.stroke + '">- - \\u25B8 uses models</span>' : '') +
      (HAS_IMPLEMENTS ? '<br><span style="color:' + t.pageEdge + '">- - \u25B7 dashed, hollow head</span> = implements an abstraction' : '') +
      (HAS_WEAK ? '<br><span style="color:' + t.weakEdge + '">thin grey</span> = uses a type of that project · <span style="color:' + t.weakEdge + '">\u00B7\u00B7\u00B7 dotted</span> = declared, nothing used yet' : '') +
      relationLegend(t) +
      (Object.keys(changedSet).length ? '<br><span style="color:' + t.warn + '">\\u25A3 amber halo</span> = touched by the changes under review' : '') +
      (Object.keys(findingMarkSet).length ? '<br><span style="color:' + t.relBad + '">\\u25CF</span> <span style="color:' + t.warn + '">\\u25CF</span> <span style="color:' + t.relUnknown + '">\\u25CF</span> dot = the highest open agent-review finding (error, warning, note)' : '');
  }

  // ---- view layout ---------------------------------------------------------------
  var BOX_W = 200, BOX_H = 56, SUBBOX_W = 230, SUBBOX_H = 84, GAP_X = 110, GAP_Y = 34;
  var INNER_W = 130, INNER_H = 36, INNER_GAPX = 26, INNER_GAPY = 12, HEAD_H = 34, PADI = 14;

  // ---- deep expansion (opt-in via subsystem.deepInternals) -------------------
  // When Internals is on and a subsystem record carries deepInternals:true, its
  // box renders its WHOLE subtree instead of one layer: deep-flagged child
  // subsystems become NESTED boundary boxes (recursing, defensively capped),
  // every other child renders as a fixed leaf tile that is never expanded
  // further. Sizes are computed bottom-up (a nested container tile takes its
  // recursive {w,h}); positions are emitted top-down by accumulating parent
  // top-left offsets. Relations between concrete visible endpoints are drawn
  // as ONE direct line each by buildDeepContext — crossing nested boundaries
  // on purpose (the full org overview of project relations); only relations
  // that cannot resolve to two concrete endpoints keep today's port machinery,
  // and ONLY at the outermost box. Without the flag this whole path is inert
  // and the classic one-layer innerLayout runs unchanged.
  var DEEP_MAX_DEPTH = 6;
  function isDeepId(subId) {
    var s = subById[subId];
    return !!(s && s.deepInternals);
  }
  // The DEEPEST visible tile representing compId inside the deep-expanded box
  // rooted at rootSubId: descend deep-flagged containers (the same expansion
  // rule as deepContainerLayout) until the containing child is a leaf tile.
  // Returns the child entry { kind, id } (its node id is IN(kind, id)).
  function deepLeafFor(compId, rootSubId) {
    var subId = rootSubId, depth = 1;
    for (;;) {
      var child = childOfScopeContaining(compId, { kind: 'subsystem', id: subId });
      if (!child) return null;
      if (child.kind === 'subsystem' && isDeepId(child.id) && depth < DEEP_MAX_DEPTH) {
        subId = child.id; depth += 1;
        continue;
      }
      return child;
    }
  }
  // One deep container's DIRECT children, placed with PER-TILE sizes (nested
  // containers take their recursive size; leaves stay INNER_W x INNER_H). The
  // placement mirrors innerLayout's strategy switch, generalised to variable
  // tile sizes. Tiles are centres relative to THIS container's top-left corner
  // (content sits right of PADI, below the HEAD_H label band); nested tiles
  // are relative to their own container, so emission accumulates offsets.
  function deepContainerLayout(subId, depth) {
    var kids = childrenOf({ kind: 'subsystem', id: subId });
    if (!kids.length) {
      // An EMPTY deep subsystem still shows as a (min-size) boundary box.
      return { tiles: [], w: INNER_W + 2 * PADI, h: HEAD_H + PADI };
    }
    var scope = { kind: 'subsystem', id: subId };
    var kidKey = function (k) { return k.kind + ':' + k.id; };
    var size = {};
    kids.forEach(function (k) {
      if (k.kind === 'subsystem' && isDeepId(k.id) && depth < DEEP_MAX_DEPTH) {
        var nested = deepContainerLayout(k.id, depth + 1);
        size[kidKey(k)] = { w: nested.w, h: nested.h, sub: nested };
      } else {
        size[kidKey(k)] = { w: INNER_W, h: INNER_H, sub: null };
      }
    });
    // Intra-container edges lifted to DIRECT children — for LAYOUT ONLY (the
    // drawn lines come from buildDeepContext's direct pass, never per level).
    var intra = {};
    MODEL.edges.forEach(function (edge) {
      var a = childOfScopeContaining(edge.from, scope);
      var b = childOfScopeContaining(edge.to, scope);
      if (!a || !b) return;
      var ak = a.kind + ':' + a.id, bk = b.kind + ':' + b.id;
      if (edge.kind === 'implements') return; // a relation of the design: never moves a box
      if (!size[ak] || !size[bk] || ak === bk) return;
      intra[ak + '=>' + bk] = 1;
    });
    // Depth over the links between the direct children (render step 3).
    var dIds = kids.map(kidKey), dByKey = {}, dLinks = [];
    kids.forEach(function (k) { dByKey[kidKey(k)] = k; });
    Object.keys(intra).forEach(function (ek) { var cut = ek.indexOf('=>'); dLinks.push({ src: ek.slice(0, cut), tgt: ek.slice(cut + 2) }); });
    var layer = callDepths(dIds, dLinks, function (key) { return isEntrypoint(dByKey[key]); });
    var dDeg = linkCounts(dIds, dLinks);
    var dSize = function (key) { return { w: size[key].w, h: size[key].h }; };
    var tiles = [], contentW = 0, contentH = 0;
    if (state.layout === 'grid') {
      // Row packing by ACTUAL tile size (the fixed per-column grid assumed
      // uniform tiles), most-linked first; the target row width follows the
      // tile count, widened to at least the widest single tile.
      var gsorted = kids.slice().sort(function (a, b) { return (dDeg[kidKey(b)] - dDeg[kidKey(a)]) || (a.id < b.id ? -1 : 1); });
      var target = Math.max(1, Math.ceil(Math.sqrt(kids.length))) * (INNER_W + INNER_GAPX);
      kids.forEach(function (k) { var s0 = size[kidKey(k)]; if (s0.w > target) target = s0.w; });
      var gx = 0, gy = 0, rowH = 0;
      gsorted.forEach(function (k) {
        var s = size[kidKey(k)];
        if (gx > 0 && gx + s.w > target) { gx = 0; gy += rowH + INNER_GAPY; rowH = 0; }
        tiles.push({ kid: k, x: gx + s.w / 2, y: gy + s.h / 2, w: s.w, h: s.h, sub: s.sub });
        gx += s.w + INNER_GAPX;
        if (s.h > rowH) rowH = s.h;
        if (gx - INNER_GAPX > contentW) contentW = gx - INNER_GAPX;
        if (gy + rowH > contentH) contentH = gy + rowH;
      });
    } else {
      var rel;
      if (state.layout === 'concentric' || state.layout === 'force') {
        rel = concentricPositions(dIds, function (key) { return dDeg[key] || 0; }, dSize, 1, function (key) { return layer[key] || 0; }, dLinks);
      } else {
        var deepRows = state.layout === 'topdown';
        rel = depthPositions(dIds, dLinks, layer, dSize, deepRows, deepRows ? 24 : INNER_GAPX, deepRows ? 16 : INNER_GAPY).pos;
      }
      // Normalise by the tiles' BOUNDING BOX (not just the centres) so a wide
      // nested container on the rim still clears the container's left/top pad.
      var minL = Infinity, minT = Infinity;
      kids.forEach(function (k) {
        var s1 = size[kidKey(k)], p1 = rel[kidKey(k)] || { x: 0, y: 0 };
        if (p1.x - s1.w / 2 < minL) minL = p1.x - s1.w / 2;
        if (p1.y - s1.h / 2 < minT) minT = p1.y - s1.h / 2;
      });
      if (minL === Infinity) { minL = 0; minT = 0; }
      kids.forEach(function (k) {
        var s2 = size[kidKey(k)], p2 = rel[kidKey(k)] || { x: 0, y: 0 };
        var cx = p2.x - minL, cyy = p2.y - minT;
        tiles.push({ kid: k, x: cx, y: cyy, w: s2.w, h: s2.h, sub: s2.sub });
        if (cx + s2.w / 2 > contentW) contentW = cx + s2.w / 2;
        if (cyy + s2.h / 2 > contentH) contentH = cyy + s2.h / 2;
      });
    }
    tiles.forEach(function (t) { t.x += PADI; t.y += HEAD_H; });
    return { tiles: tiles, w: contentW + 2 * PADI, h: HEAD_H + contentH + PADI };
  }
  // Top-level deep box: the recursive interior plus today's port machinery at
  // the OUTERMOST box only (buildDeepContext supplies which relations still
  // need ports; stubs run port <-> the DEEPEST visible leaf tile). Returns the
  // same shape as innerLayout, plus deep:true so emission recurses.
  function deepLayout(entry, portRec) {
    var box = deepContainerLayout(entry.id, 1);
    var parentId = anchorNodeId(entry);
    var pBaseIn = 'p~in~' + parentId + '~', pBaseOut = 'p~out~' + parentId + '~';
    var extIn = portRec ? portRec.extIn : {}, extOut = portRec ? portRec.extOut : {};
    var inIds = Object.keys(extIn).sort(), outIds = Object.keys(extOut).sort();
    var hasIn = inIds.length > 0, hasOut = outIds.length > 0;
    var PROXY_W = 22, PROXY_H = 22, PROXY_GAP = 8;
    var shift = hasIn ? PROXY_W + INNER_GAPX : 0;
    var tiles = box.tiles;
    if (shift) tiles.forEach(function (t) { t.x += shift; });
    var w = box.w + shift + (hasOut ? PROXY_W + INNER_GAPX : 0);
    if (w < SUBBOX_W) w = SUBBOX_W;
    var stackMax = Math.max(inIds.length, outIds.length);
    var h = Math.max(box.h, HEAD_H + stackMax * PROXY_H + Math.max(0, stackMax - 1) * PROXY_GAP + PADI);
    var midY = HEAD_H + Math.max(0, (h - HEAD_H - PADI) / 2);
    function stackPorts(ids, recs, base, cx, dir) {
      var total = ids.length * PROXY_H + Math.max(0, ids.length - 1) * PROXY_GAP;
      var y0 = Math.max(HEAD_H + PROXY_H / 2, midY - total / 2 + PROXY_H / 2);
      return ids.map(function (eid, i) {
        var km = recs[eid].kids, klist = [];
        Object.keys(km).forEach(function (key) { klist.push(km[key]); });
        return { id: base + eid, extId: eid, dir: dir, kids: klist, raws: Object.keys(recs[eid].raws), x: cx, y: y0 + i * (PROXY_H + PROXY_GAP), w: PROXY_W, h: PROXY_H };
      });
    }
    return {
      deep: true,
      tiles: tiles,
      edges: portRec ? Object.keys(portRec.stubs).map(function (k) { return portRec.stubs[k]; }) : [],
      proxies: stackPorts(inIds, extIn, pBaseIn, PADI + PROXY_W / 2, 'in')
        .concat(stackPorts(outIds, extOut, pBaseOut, w - PADI - PROXY_W / 2, 'out')),
      w: w,
      h: h,
    };
  }
  // View-level deep context (null unless Internals is on AND at least one
  // in-view entry is deep-flagged — the classic path never sees it): which
  // top-level entries are deep-expanded; every relation drawn as a DIRECT
  // concrete line (deduped per src=>tgt pair); the per-top-pair count used to
  // suppress aggregated edges whose constituents are ALL drawn directly; and
  // the port records for relations that keep today's port semantics.
  function buildDeepContext(scope, entries) {
    if (!state.internals) return null;
    var deepByAnchor = {}, any = false;
    entries.forEach(function (e) {
      if (e.kind === 'subsystem' && isDeepId(e.id)) { deepByAnchor[anchorNodeId(e)] = e; any = true; }
    });
    if (!any) return null;
    var entryByAnchor = {};
    entries.forEach(function (e) { entryByAnchor[e.kind + ':' + e.id] = e; });
    // A relation endpoint's DIRECT-line node in this view: the deepest leaf
    // tile inside a deep-expanded entry, or a top-level component box ITSELF.
    // null = this endpoint keeps aggregated/port semantics (interiors of
    // non-deep entries, out-of-scope counterparts).
    function directEnd(compId) {
      var child = childOfScopeContaining(compId, scope);
      var entry = child && entryByAnchor[child.kind + ':' + child.id];
      if (!entry) return null;
      var aid = anchorNodeId(entry);
      if (deepByAnchor[aid]) {
        var leaf = deepLeafFor(compId, entry.id);
        return leaf ? { node: IN(leaf.kind, leaf.id), top: aid, deep: true } : null;
      }
      if (entry.kind === 'component' && entry.id === compId) return { node: aid, top: aid, deep: false };
      return null;
    }
    var direct = {}, directTopCount = {}, ports = {};
    function portRec(aid) { return ports[aid] = ports[aid] || { extIn: {}, extOut: {}, stubs: {} }; }
    MODEL.edges.forEach(function (edge) {
      if (edge.kind === 'implements') return; // drawn between the boxes of a view, never as a deep leaf line
      var a = directEnd(edge.from), b = directEnd(edge.to);
      if (a && b && (a.deep || b.deep) && a.node !== b.node) {
        // Drawn as ONE direct line — never ALSO as ports/stubs (dedupe rule).
        var key = a.node + '=>' + b.node;
        if (!direct[key]) direct[key] = { src: a.node, tgt: b.node, cross: false, aTop: a.top, bTop: b.top };
        if (edge.cross) direct[key].cross = true;
        if (a.top !== b.top) {
          var tk = a.top + '=>' + b.top;
          directTopCount[tk] = (directTopCount[tk] || 0) + 1;
        }
        return;
      }
      // Not a direct line: keep today's port semantics on any deep box with
      // exactly one endpoint inside its subtree, stubbed to the deepest leaf.
      var ac = childOfScopeContaining(edge.from, scope);
      var bc = childOfScopeContaining(edge.to, scope);
      var aEnt = ac && entryByAnchor[ac.kind + ':' + ac.id];
      var bEnt = bc && entryByAnchor[bc.kind + ':' + bc.id];
      var aAid = aEnt ? anchorNodeId(aEnt) : null;
      var bAid = bEnt ? anchorNodeId(bEnt) : null;
      if (aAid === bAid) return; // internal to one entry, or neither in scope
      if (aAid && deepByAnchor[aAid]) {
        var leafA = deepLeafFor(edge.from, aEnt.id);
        if (leafA) {
          var recA = portRec(aAid);
          var ro = recA.extOut[edge.to] = recA.extOut[edge.to] || { kids: {}, raws: {} };
          ro.kids[leafA.kind + ':' + leafA.id] = leafA;
          ro.raws[edge.from] = 1;
          var poId = 'p~out~' + aAid + '~' + edge.to;
          recA.stubs[IN(leafA.kind, leafA.id) + '=>' + poId] = { src: IN(leafA.kind, leafA.id), tgt: poId, stub: true };
        }
      }
      if (bAid && deepByAnchor[bAid]) {
        var leafB = deepLeafFor(edge.to, bEnt.id);
        if (leafB) {
          var recB = portRec(bAid);
          var ri = recB.extIn[edge.from] = recB.extIn[edge.from] || { kids: {}, raws: {} };
          ri.kids[leafB.kind + ':' + leafB.id] = leafB;
          ri.raws[edge.to] = 1;
          var piId = 'p~in~' + bAid + '~' + edge.from;
          recB.stubs[piId + '=>' + IN(leafB.kind, leafB.id)] = { src: piId, tgt: IN(leafB.kind, leafB.id), stub: true };
        }
      }
    });
    return { deepByAnchor: deepByAnchor, direct: direct, directTopCount: directTopCount, ports: ports };
  }

  // Micro-layout for a container's direct children when Internals is on:
  // layered mini columns + intra-container edges. Each external relation gets
  // its own small PORT node INSIDE the container (one per external
  // counterpart; incoming left, outgoing right). Children connect to ports
  // with short edges that never leave the box — the real cross-boundary line
  // is only revealed on hover, or pinned while the port is selected.
  function innerLayout(entry, deepCtx) {
    // Deep-flagged subsystems take the recursive path (deepCtx exists only
    // when Internals is on and the view has deep entries — see buildElements).
    if (deepCtx && entry.kind === 'subsystem' && deepCtx.deepByAnchor[anchorNodeId(entry)]) {
      return deepLayout(entry, deepCtx.ports[anchorNodeId(entry)]);
    }
    var kids = state.internals && entry.hasKids ? childrenOf({ kind: entry.kind, id: entry.id }) : [];
    if (!kids.length) return null;
    var scope = { kind: entry.kind, id: entry.id };
    var kidAnchor = {};
    kids.forEach(function (k) { kidAnchor[k.kind + ':' + k.id] = k; });
    var parentId = anchorNodeId(entry);
    var pBaseIn = 'p~in~' + parentId + '~', pBaseOut = 'p~out~' + parentId + '~';
    var edges = {};
    var extIn = {}, extOut = {};
    MODEL.edges.forEach(function (edge) {
      var a = childOfScopeContaining(edge.from, scope);
      var b = childOfScopeContaining(edge.to, scope);
      var aKid = a && kidAnchor[a.kind + ':' + a.id];
      var bKid = b && kidAnchor[b.kind + ':' + b.id];
      if (aKid && bKid) {
        if (a.kind === b.kind && a.id === b.id) return;
        edges[IN(a.kind, a.id) + '=>' + IN(b.kind, b.id)] = { src: IN(a.kind, a.id), tgt: IN(b.kind, b.id) };
      } else if (aKid && !bKid) {
        // raws = raw ids on OUR side of the relation — they key the matching
        // port inside the counterpart's container (port-to-port reveal).
        var ro = extOut[edge.to] = extOut[edge.to] || { kids: {}, raws: {} };
        ro.kids[a.kind + ':' + a.id] = a;
        ro.raws[edge.from] = 1;
        edges[IN(a.kind, a.id) + '=>' + pBaseOut + edge.to] = { src: IN(a.kind, a.id), tgt: pBaseOut + edge.to, stub: true };
      } else if (!aKid && bKid) {
        var ri = extIn[edge.from] = extIn[edge.from] || { kids: {}, raws: {} };
        ri.kids[b.kind + ':' + b.id] = b;
        ri.raws[edge.to] = 1;
        edges[pBaseIn + edge.from + '=>' + IN(b.kind, b.id)] = { src: pBaseIn + edge.from, tgt: IN(b.kind, b.id), stub: true };
      }
    });
    // Depth over the links between the children (render step 3).
    var kidKey = function (k) { return IN(k.kind, k.id); };
    var ids = kids.map(kidKey), byKey = {};
    kids.forEach(function (k) { byKey[kidKey(k)] = k; });
    var innerLinks = [];
    Object.keys(edges).forEach(function (ek) { var e = edges[ek]; if (byKey[e.src] && byKey[e.tgt]) innerLinks.push({ src: e.src, tgt: e.tgt }); });
    var layer = callDepths(ids, innerLinks, function (id) { return isEntrypoint(byKey[id]); });
    var ideg = linkCounts(ids, innerLinks);
    var inIds = Object.keys(extIn).sort(), outIds = Object.keys(extOut).sort();
    var hasIn = inIds.length > 0, hasOut = outIds.length > 0;
    var PROXY_W = 22, PROXY_H = 22, PROXY_GAP = 8;
    // Inner tile placement mirrors the diagram's chosen layout (ports still flank
    // the box on the left/right): Layered's depth columns, Top-down's depth rows,
    // Grid's rows by link count, Concentric's rings; Force approximates with
    // Concentric (a physics sim can't run inside a build-time sub-layout).
    var leftPad = PADI + (hasIn ? PROXY_W + INNER_GAPX : 0);
    var tiles = [], x, maxH, rel;
    var tileSize = function () { return { w: INNER_W, h: INNER_H }; };
    if (state.layout === 'grid') {
      rel = {};
      var per = Math.max(1, Math.ceil(Math.sqrt(ids.length)));
      ids.slice().sort(function (a, b) { return (ideg[b] - ideg[a]) || (a < b ? -1 : 1); }).forEach(function (id, idx) { rel[id] = { x: (idx % per) * (INNER_W + INNER_GAPX), y: Math.floor(idx / per) * (INNER_H + INNER_GAPY) }; });
    } else if (state.layout === 'concentric' || state.layout === 'force') {
      rel = concentricPositions(ids, function (id) { return ideg[id] || 0; }, tileSize, 1, function (id) { return layer[id] || 0; }, innerLinks);
    } else {
      var innerRows = state.layout === 'topdown';
      rel = depthPositions(ids, innerLinks, layer, tileSize, innerRows, innerRows ? 24 : INNER_GAPX, innerRows ? 16 : INNER_GAPY).pos;
    }
    var minX = Infinity, minY = Infinity;
    ids.forEach(function (id) { var p = rel[id] || { x: 0, y: 0 }; if (p.x < minX) minX = p.x; if (p.y < minY) minY = p.y; });
    if (minX === Infinity) { minX = 0; minY = 0; }
    tiles = ids.map(function (id) { var p = rel[id] || { x: 0, y: 0 }; return { kid: byKey[id], x: leftPad + (p.x - minX) + INNER_W / 2, y: HEAD_H + (p.y - minY) + INNER_H / 2 }; });
    var maxRight = leftPad + INNER_W, maxBottom = HEAD_H + INNER_H;
    tiles.forEach(function (t) { maxRight = Math.max(maxRight, t.x + INNER_W / 2); maxBottom = Math.max(maxBottom, t.y + INNER_H / 2); });
    x = maxRight + INNER_GAPX;
    maxH = maxBottom + INNER_GAPY;
    var stackMax = Math.max(inIds.length, outIds.length);
    maxH = Math.max(maxH, HEAD_H + stackMax * PROXY_H + Math.max(0, stackMax - 1) * PROXY_GAP + INNER_GAPY);
    var midY = HEAD_H + Math.max(0, (maxH - HEAD_H - INNER_GAPY) / 2);
    var outX = x;
    if (hasOut) x += PROXY_W + INNER_GAPX;
    function stackPorts(ids, recs, base, cx, dir) {
      var total = ids.length * PROXY_H + Math.max(0, ids.length - 1) * PROXY_GAP;
      var y0 = Math.max(HEAD_H + PROXY_H / 2, midY - total / 2 + PROXY_H / 2);
      return ids.map(function (eid, i) {
        var km = recs[eid].kids, klist = [];
        Object.keys(km).forEach(function (key) { klist.push(km[key]); });
        return { id: base + eid, extId: eid, dir: dir, kids: klist, raws: Object.keys(recs[eid].raws), x: cx, y: y0 + i * (PROXY_H + PROXY_GAP), w: PROXY_W, h: PROXY_H };
      });
    }
    return {
      tiles: tiles,
      edges: Object.keys(edges).map(function (k) { return edges[k]; }),
      proxies: stackPorts(inIds, extIn, pBaseIn, PADI + PROXY_W / 2, 'in')
        .concat(stackPorts(outIds, extOut, pBaseOut, outX + PROXY_W / 2, 'out')),
      w: Math.max(x - INNER_GAPX + PADI, entry.kind !== 'component' ? SUBBOX_W : BOX_W),
      h: maxH - INNER_GAPY + PADI,
    };
  }

  function sizeOf(entry, inner) {
    if (inner) return { w: inner.w, h: inner.h };
    return entry.kind !== 'component' ? { w: SUBBOX_W, h: SUBBOX_H } : { w: BOX_W, h: BOX_H };
  }

  function viewEdges(scope, entries, edgeList) {
    edgeList = edgeList || MODEL.edges;
    var entryByAnchor = {};
    entries.forEach(function (e) { entryByAnchor[e.kind + ':' + e.id] = e; });
    var agg = {}, ghosts = {};
    edgeList.forEach(function (edge) {
      var a = childOfScopeContaining(edge.from, scope);
      var b = childOfScopeContaining(edge.to, scope);
      var aIn = a && entryByAnchor[a.kind + ':' + a.id];
      var bIn = b && entryByAnchor[b.kind + ':' + b.id];
      if (!aIn && !bIn) return;
      var src, tgt, ghost = false;
      if (aIn && bIn) {
        if (a.kind === b.kind && a.id === b.id) return;
        src = anchorNodeId(a); tgt = anchorNodeId(b);
      } else if (state.externals) {
        ghost = true;
        if (aIn) {
          var ext = externalAnchorFor(edge.to, scope);
          if (!ext) return;
          ghosts[ext.gid] = ext;
          src = anchorNodeId(a); tgt = ext.gid;
        } else {
          var ext2 = externalAnchorFor(edge.from, scope);
          if (!ext2) return;
          ghosts[ext2.gid] = ext2;
          src = ext2.gid; tgt = anchorNodeId(b);
        }
      } else {
        return;
      }
      // An implements edge is kept apart from any dependency between the same two boxes; a closed
      // group's node takes one edge per outside endpoint and kind, each labelled with its count.
      var key = src + '=>' + tgt + (edge.kind === 'implements' ? '#implements'
        : ((a && a.kind === 'group') || (b && b.kind === 'group')) ? '#' + (edge.kind || 'depends') : '');
      if (!agg[key]) agg[key] = { src: src, tgt: tgt, n: 0, cross: false, ghost: ghost };
      agg[key].n++;
      // Folded edges keep their strongest kind.
      var kind = edge.kind || 'depends';
      if (!agg[key].kind || KIND_RANK[kind] > KIND_RANK[agg[key].kind]) agg[key].kind = kind;
      if (edge.cross) agg[key].cross = true;
      if (edge.consumption) {
        agg[key].consumption = true;
        agg[key].health = worseHealth(agg[key].health, edgeHealth(edge));
        if (edge.relation) {
          var rels = agg[key].rels || (agg[key].rels = []);
          if (rels.indexOf(edge.relation) < 0) rels.push(edge.relation);
        }
      }
    });
    return { agg: agg, ghosts: ghosts };
  }

  var KIND_RANK = { depends: 3, calls: 2, uses: 1, declared: 0, implements: -1 };
  function externalAnchorFor(compId, scope) {
    var c = compById[compId];
    // An edge landing on a project node: outside a system view it is a ghost of that node.
    if (!c) return subById[compId] ? { gid: 'x~subsystem~' + compId, kind: 'subsystem', id: compId, label: nameOf({ kind: 'subsystem', id: compId }) } : null;
    var contexts = scope.kind === 'system' ? [] : contextsAbove(scope);
    contexts.push({ kind: 'system', id: null });
    for (var k = 0; k < contexts.length; k++) {
      var child = childOfScopeContaining(compId, contexts[k]);
      if (child) {
        return { gid: 'x~' + child.kind + '~' + child.id, kind: child.kind, id: child.id, label: nameOf(child) };
      }
    }
    return null;
  }

  // ---- Types (ERD) view ------------------------------------------------------
  function typeMatches(t) {
    if (!state.query) return true;
    var q = state.query.toLowerCase();
    return t.id.toLowerCase().indexOf(q) >= 0 || t.name.toLowerCase().indexOf(q) >= 0;
  }
  // Types visible in the current ERD scope: the focused subsystem's own (and
  // nested) types, plus only the system-level SHARED types those own types
  // actually reference — NOT the entire shared library. (Including all shared
  // types flooded a small subsystem's scope so it re-clustered and its single
  // own type was unreachable.) Unscoped = all.
  var SHARED_KEY = '\\u2014 shared \\u2014';
  function databaseAllowsType(t) {
    if (!t.database) return false;
    if (!MODEL.system.databases || !MODEL.system.databases.length) return true;
    var db = MODEL.system.databases.find(function (d) { return d.id === t.database; });
    if (!db || !db.tables || !db.tables.length) return true;
    return db.tables.indexOf(t.id) >= 0 || db.tables.indexOf(t.table || t.id) >= 0;
  }
  // A type-group scope is the home it lives in, then the group chain beneath it, joined by GSEP
  // ('home@@platform@@runtime'); a trailing '~' means the types sitting exactly at that level
  // (the ungrouped ones of a home, or a group's own types beside its child groups).
  var GSEP = '@@';
  function splitScope(sid) {
    var i = sid ? sid.indexOf(GSEP) : -1;
    if (i < 0) return { home: sid, chain: [], own: false };
    var chain = sid.slice(i + GSEP.length).split(GSEP);
    var own = chain[chain.length - 1] === '~';
    if (own) chain.pop();
    return { home: sid.slice(0, i), chain: chain, own: own };
  }
  function underChain(t, chain, own) {
    var gp = t.groupPath || [];
    if (gp.length < chain.length) return false;
    for (var i = 0; i < chain.length; i++) if (gp[i] !== chain[i]) return false;
    return own ? gp.length === chain.length : true;
  }
  function typesInScope() {
    var sid = state.view.id;
    if (sid && sid.indexOf(GSEP) >= 0 && state.view.kind === 'types') {
      var gs = splitScope(sid);
      return MODEL.types.filter(function (t) {
        var inHome = gs.home === SHARED_KEY ? !t.subsystem : (t.subsystem === gs.home || (t.subsystem && t.subsystem.indexOf(gs.home + '::') === 0));
        return inHome && underChain(t, gs.chain, gs.own);
      });
    }
    if (state.view.kind === 'databases') {
      return MODEL.types.filter(function (t) {
        if (!databaseAllowsType(t)) return false;
        if (sid) {
          return t.database === sid || t.subsystem === sid || (t.subsystem && t.subsystem.indexOf(sid + '::') === 0);
        }
        return true;
      });
    }
    if (!sid) return MODEL.types;
    // The shared-library cluster scopes to the system-level (unowned) types.
    if (sid === SHARED_KEY) return MODEL.types.filter(function (t) { return !t.subsystem; });
    var own = {};
    MODEL.types.forEach(function (t) {
      if (t.subsystem === sid || (t.subsystem && t.subsystem.indexOf(sid + '::') === 0)) own[t.id] = 1;
    });
    var sharedRef = {};
    MODEL.typeEdges.forEach(function (e) {
      if (own[e.from] && !own[e.to]) sharedRef[e.to] = 1;
      if (own[e.to] && !own[e.from]) sharedRef[e.from] = 1;
    });
    return MODEL.types.filter(function (t) {
      return own[t.id] || (!t.subsystem && sharedRef[t.id]);
    });
  }

  // ERD proper: each type is a compound TABLE — header row + one child node
  // per field (marker | name | type), so relation edges anchor at the exact
  // field they originate from. Detail levels: full (+methods), fields, keys
  // (PK/U/FK rows only), names (headers + aggregated dependency lines).
  // Level-of-detail thresholds: a system can have 1000+ types, and a full
  // compound table per type (header + a node per field) melts the renderer.
  // Above CLUSTER_AT we draw a subsystem-cluster overview (a handful of nodes,
  // drill in for detail); above NAMES_AT we force header-only boxes. The user
  // can override to force full detail (accepting the cost) via the banner.
  var TYPES_CLUSTER_AT = 400, TYPES_NAMES_AT = 120;

  // Size-aware concentric placement shared by the component view and the ERD.
  // Rank by degree (references); the most-connected sit toward the centre. A
  // ring's radius is derived from the ACTUAL node sizes it must hold (so it is
  // only as spacious as needed, and dense rings grow), and a tied innermost tier
  // becomes a proper ring rather than a pile at the centre — only a lone top
  // node truly sits at (0,0). With links (the component views, render step 3) a
  // ring first takes its order (rankFn: entrypoints toward the top), then each
  // box takes the slot nearest the average angle of the boxes it links with,
  // swept outward and inward, and a ring grows until no two boxes overlap by
  // their width and height where they stand. Without links (the ERD) the
  // placement is as it always was. Returns { id: {x, y} } (centres).
  function concentricPositions(ids, degFn, sizeFn, aspectX, rankFn, links) {
    aspectX = aspectX || 1; // >1 widens the rings into landscape ellipses
    if (!ids.length) return {};
    var sorted = ids.slice().sort(function (a, b) { return (degFn(b) - degFn(a)) || (a < b ? -1 : 1); });
    var rings = [], idx = 0;
    if (sorted.length === 1 || degFn(sorted[0]) > degFn(sorted[1])) { rings.push([sorted[0]]); idx = 1; }
    var rn = rings.length;
    while (idx < sorted.length) {
      var cap = Math.max(6, rn * 8);
      rings.push(sorted.slice(idx, idx + cap));
      idx += cap; rn++;
    }
    var RING_GAP = 80, ARC_GAP = 70;
    // Each ring: its radius by the chord and ring-gap rules, and its slot angles.
    var radii = [], slots = [], order = [], dims = [], prevRadius = 0, prevMaxDim = 0;
    rings.forEach(function (members, ri) {
      var maxDim = 0, maxW = 0;
      members.forEach(function (id) { var s = sizeFn(id); if (Math.max(s.w, s.h) > maxDim) maxDim = Math.max(s.w, s.h); if (s.w > maxW) maxW = s.w; });
      var n = members.length, radius;
      if (ri === 0 && n === 1) radius = 0;
      else {
        // Chord constraint: adjacent nodes on the ring must clear each other's
        // width, so the radius is derived from the actual node width — not an
        // arc-length estimate (which under-sizes small rings and overlaps).
        var chordR = n >= 2 ? (maxW + ARC_GAP) / (2 * Math.sin(Math.PI / n)) : 0;
        radius = Math.max(chordR, prevRadius + prevMaxDim / 2 + maxDim / 2 + RING_GAP);
      }
      var angs = [], ord = members.slice();
      if (rankFn) {
        // Flow order: sort the ring by rank (entrypoints first) and lay it out
        // from TOP to BOTTOM on both sides — so entrypoints sit at the top and
        // leaves at the bottom, at the same density (no new overlap).
        ord.sort(function (a, b) { return (rankFn(a) - rankFn(b)) || (a < b ? -1 : 1); });
        var mL = Math.ceil(n / 2), mR = n - mL;
        for (var i = 0; i < n; i++) {
          angs.push((i % 2 === 0)
            ? -Math.PI / 2 - ((i / 2) + 0.5) / mL * Math.PI          // left column, top → bottom
            : -Math.PI / 2 + (((i - 1) / 2) + 0.5) / Math.max(1, mR) * Math.PI); // right column
        }
      } else {
        for (var k = 0; k < n; k++) angs.push(n === 1 ? -Math.PI / 2 : (k / n) * 2 * Math.PI - Math.PI / 2);
      }
      radii.push(radius); slots.push(angs); order.push(ord); dims.push(maxDim);
      prevRadius = radius; prevMaxDim = maxDim;
    });
    var ang = {}, ringOf = {};
    order.forEach(function (ord, ri) { ord.forEach(function (id, i) { ang[id] = slots[ri][i]; ringOf[id] = ri; }); });
    if (links && links.length) {
      var nb = {};
      ids.forEach(function (id) { nb[id] = []; });
      links.forEach(function (l) {
        if (!nb[l.src] || !nb[l.tgt] || l.src === l.tgt) return;
        nb[l.src].push(l.tgt); nb[l.tgt].push(l.src);
      });
      var norm = function (a) { while (a <= -Math.PI) a += 2 * Math.PI; while (a > Math.PI) a -= 2 * Math.PI; return a; };
      // One ring: boxes take its slots one at a time, the box with the most placed
      // neighbours first (a neighbour on another ring, or on this ring once it has
      // its slot; the centre box has no angle), each the free slot nearest the
      // average angle of those neighbours — or, with none, nearest its own angle.
      var arrange = function (ri) {
        var members = order[ri], n = members.length;
        if (n < 2 || radii[ri] === 0) return;
        var free = slots[ri].slice(), done = {}, inRing = {};
        members.forEach(function (id) { inRing[id] = true; });
        var anchorsOf = function (id) {
          var list = [];
          nb[id].forEach(function (o) {
            if (radii[ringOf[o]] === 0 || (inRing[o] && !done[o])) return;
            list.push(ang[o]);
          });
          return list;
        };
        for (var k = 0; k < n; k++) {
          var pick = null, pickAnchors = null;
          for (var m = 0; m < n; m++) {
            var id = members[m];
            if (done[id]) continue;
            var an = anchorsOf(id);
            if (pick === null || an.length > pickAnchors.length || (an.length === pickAnchors.length && nb[id].length > nb[pick].length)) { pick = id; pickAnchors = an; }
          }
          var want = ang[pick];
          if (pickAnchors.length) {
            var sx = 0, sy = 0;
            pickAnchors.forEach(function (a) { sx += Math.cos(a); sy += Math.sin(a); });
            if (sx || sy) want = Math.atan2(sy, sx);
          }
          var bi = 0;
          for (var j = 1; j < free.length; j++) if (Math.abs(norm(free[j] - want)) < Math.abs(norm(free[bi] - want))) bi = j;
          ang[pick] = free[bi];
          free.splice(bi, 1);
          done[pick] = true;
        }
      };
      for (var pass = 0; pass < 3; pass++) {
        if (pass % 2 === 0) for (var a1 = 0; a1 < rings.length; a1++) arrange(a1);
        else for (var a2 = rings.length - 1; a2 >= 0; a2--) arrange(a2);
      }
    }
    var pos = {};
    var put = function (ri, radius) {
      order[ri].forEach(function (id) { pos[id] = { x: Math.cos(ang[id]) * radius * aspectX, y: Math.sin(ang[id]) * radius }; });
    };
    if (!links || !links.length) {
      order.forEach(function (ord, ri) { put(ri, radii[ri]); });
      return pos;
    }
    // Grow each ring, inside out, until none of its boxes overlaps a box placed so
    // far by width and height where it stands on the ellipse.
    var GAP_X = 30, GAP_Y = 18, placed = [];
    var clash = function (members) {
      for (var i = 0; i < members.length; i++) {
        var a = members[i], pa = pos[a], sa = sizeFn(a);
        for (var j = 0; j < placed.length + i; j++) {
          var b = j < placed.length ? placed[j] : members[j - placed.length];
          if (b === a) continue;
          var pb = pos[b], sb = sizeFn(b);
          if (Math.abs(pa.x - pb.x) < (sa.w + sb.w) / 2 + GAP_X && Math.abs(pa.y - pb.y) < (sa.h + sb.h) / 2 + GAP_Y) return true;
        }
      }
      return false;
    };
    var lastR = 0, lastDim = 0;
    order.forEach(function (members, ri) {
      var radius = radii[ri];
      if (ri > 0 && radius > 0) radius = Math.max(radius, lastR + lastDim / 2 + dims[ri] / 2 + RING_GAP);
      put(ri, radius);
      for (var g = 0; g < 60 && radius > 0 && clash(members); g++) { radius *= 1.08; put(ri, radius); }
      members.forEach(function (id) { placed.push(id); });
      lastR = radius; lastDim = dims[ri];
    });
    return pos;
  }

  // ---- depth ordering (render step 3) ---------------------------------------------
  // Call depth over a view's links ({src, tgt} between ids, implements left out by the
  // caller): an entrypoint (isEntry, or a box no link enters) is depth 0, every other box
  // one below the deepest box linking into it, a cycle broken where it closes.
  function callDepths(ids, links, isEntry) {
    var into = {}, depth = {};
    ids.forEach(function (id) { into[id] = []; });
    links.forEach(function (l) { if (into[l.tgt] && into[l.src] && l.src !== l.tgt) into[l.tgt].push(l.src); });
    function calc(id, stack) {
      if (depth[id] !== undefined) return depth[id];
      if (stack[id]) return 0;
      if (isEntry(id)) { depth[id] = 0; return 0; }
      stack[id] = 1;
      var d = 0;
      into[id].forEach(function (s) { d = Math.max(d, calc(s, stack) + 1); });
      delete stack[id];
      depth[id] = d;
      return d;
    }
    ids.forEach(function (id) { calc(id, {}); });
    return depth;
  }
  // Order each depth's boxes and give each its centre along the cross axis (y for
  // Layered's columns, x for Top-down's rows). A link skipping depths takes a lane
  // placeholder in each depth it skips, so the line routers find a gap there. Each box
  // moves toward the average position of the boxes it links with, swept down and up:
  // first the order (crossings), then the centres (a shared box centred under its
  // callers). crossSize(id) is the box's extent along the cross axis. Answers
  // { pos: { id: centre from 0 }, extent }.
  var LANE_W = 26;
  function orderDepths(ids, links, depth, crossSize, gap) {
    var layers = [], size = {}, up = {}, down = {}, maxD = 0;
    ids.forEach(function (id) { var d = depth[id] || 0; if (d > maxD) maxD = d; size[id] = crossSize(id); });
    for (var d0 = 0; d0 <= maxD; d0++) layers.push([]);
    ids.slice().sort().forEach(function (id) { layers[depth[id] || 0].push(id); });
    function join(a, b) { (down[a] = down[a] || []).push(b); (up[b] = up[b] || []).push(a); }
    var seen = {}, lanes = 0;
    links.forEach(function (l) {
      var a = l.src, b = l.tgt;
      if (depth[a] === undefined || depth[b] === undefined || a === b) return;
      if (depth[a] > depth[b]) { var t = a; a = b; b = t; }
      var da = depth[a], db = depth[b];
      if (da === db || seen[a + '=>' + b]) return;
      seen[a + '=>' + b] = 1;
      var prev = a;
      for (var k = da + 1; k < db; k++) {
        var lane = '~lane' + (lanes++);
        size[lane] = LANE_W; layers[k].push(lane); join(prev, lane); prev = lane;
      }
      join(prev, b);
    });
    var frac = {};
    function reindex(L) { L.forEach(function (id, i) { frac[id] = (i + 0.5) / L.length; }); }
    layers.forEach(reindex);
    function sweep(L, nb) {
      var key = {}, at = {};
      L.forEach(function (id, i) {
        at[id] = i;
        var ns = nb[id] || [];
        if (!ns.length) { key[id] = frac[id]; return; }
        var s = 0; ns.forEach(function (n) { s += frac[n]; }); key[id] = s / ns.length;
      });
      L.sort(function (a, b) { return (key[a] - key[b]) || (at[a] - at[b]); });
      reindex(L);
    }
    // Crossings between depth d and d+1 (every link joins neighbouring depths once lanes are in).
    var ix = {};
    function reix() { layers.forEach(function (L) { L.forEach(function (id, i) { ix[id] = i; }); }); }
    function crossingsBetween(d) {
      var es = [];
      layers[d].forEach(function (a) { (down[a] || []).forEach(function (b) { es.push([ix[a], ix[b]]); }); });
      var c = 0;
      for (var i = 0; i < es.length; i++) for (var j = i + 1; j < es.length; j++) if ((es[i][0] - es[j][0]) * (es[i][1] - es[j][1]) < 0) c++;
      return c;
    }
    function crossings() { reix(); var c = 0; for (var d = 0; d < maxD; d++) c += crossingsBetween(d); return c; }
    var best = crossings(), bestLayers = layers.map(function (L) { return L.slice(); });
    function keepBest() {
      var c = crossings();
      if (c < best) { best = c; bestLayers = layers.map(function (L) { return L.slice(); }); }
    }
    // Sweep down and up, keeping the order with the fewest crossings seen.
    for (var it = 0; it < 12 && best > 0; it++) {
      for (var i1 = 1; i1 <= maxD; i1++) sweep(layers[i1], up);
      keepBest();
      for (var i2 = maxD - 1; i2 >= 0; i2--) sweep(layers[i2], down);
      keepBest();
    }
    layers = bestLayers;
    // Then swap neighbouring boxes while a swap lowers the crossings on either side of their depth.
    var around = function (d) { return (d > 0 ? crossingsBetween(d - 1) : 0) + (d < maxD ? crossingsBetween(d) : 0); };
    var improved = best > 0;
    for (var tp = 0; improved && tp < 4; tp++) {
      improved = false;
      for (var dd = 0; dd <= maxD; dd++) {
        var L = layers[dd];
        for (var k = 0; k + 1 < L.length; k++) {
          reix();
          var before = around(dd);
          var tmp = L[k]; L[k] = L[k + 1]; L[k + 1] = tmp;
          reix();
          if (around(dd) < before) improved = true;
          else { tmp = L[k]; L[k] = L[k + 1]; L[k + 1] = tmp; }
        }
      }
    }
    layers.forEach(reindex);
    var pos = {};
    layers.forEach(function (L) { var c = 0; L.forEach(function (id) { pos[id] = c + size[id] / 2; c += size[id] + gap; }); });
    function sep(L, i) { return (size[L[i - 1]] + size[L[i]]) / 2 + gap; }
    function place(L, nb) {
      if (!L.length) return;
      var want = L.map(function (id) {
        var ns = nb[id] || [];
        if (!ns.length) return pos[id];
        var s = 0; ns.forEach(function (n) { s += pos[n]; }); return s / ns.length;
      });
      var lo = [], hi = [], n = L.length, i;
      for (i = 0; i < n; i++) lo[i] = i ? Math.max(want[i], lo[i - 1] + sep(L, i)) : want[i];
      for (i = n - 1; i >= 0; i--) hi[i] = i < n - 1 ? Math.min(want[i], hi[i + 1] - sep(L, i + 1)) : want[i];
      var x = [];
      for (i = 0; i < n; i++) x[i] = (lo[i] + hi[i]) / 2;
      for (i = 1; i < n; i++) x[i] = Math.max(x[i], x[i - 1] + sep(L, i));
      L.forEach(function (id, j) { pos[id] = x[j]; });
    }
    for (var p = 0; p < 3; p++) {
      for (var j1 = 1; j1 <= maxD; j1++) place(layers[j1], up);
      for (var j2 = maxD - 1; j2 >= 0; j2--) place(layers[j2], down);
    }
    for (var j3 = 1; j3 <= maxD; j3++) place(layers[j3], up);
    var min = Infinity, max = -Infinity;
    Object.keys(pos).forEach(function (id) { min = Math.min(min, pos[id] - size[id] / 2); max = Math.max(max, pos[id] + size[id] / 2); });
    if (min === Infinity) { min = 0; max = 0; }
    var out = {};
    ids.forEach(function (id) { out[id] = pos[id] - min; });
    return { pos: out, extent: max - min };
  }
  // Place boxes by depth on the main axis and orderDepths on the cross axis.
  // flow = rows (Top-down) when 'rows', columns (Layered) otherwise. sizeFn(id) -> {w,h}.
  // Answers { pos: { id: {x, y} } (centres from 0,0), w, h }.
  function depthPositions(ids, links, depth, sizeFn, rows, gapMain, gapCross) {
    var ord = orderDepths(ids, links, depth, function (id) { var s = sizeFn(id); return rows ? s.w : s.h; }, gapCross);
    var band = {}, maxD = 0;
    ids.forEach(function (id) {
      var d = depth[id] || 0, s = sizeFn(id), m = rows ? s.h : s.w;
      if (d > maxD) maxD = d;
      if (!band[d] || m > band[d]) band[d] = m;
    });
    var start = {}, c = 0;
    for (var d = 0; d <= maxD; d++) { start[d] = c; c += (band[d] || 0) + (band[d] ? gapMain : 0); }
    var mainExtent = Math.max(0, c - gapMain), pos = {};
    ids.forEach(function (id) {
      var d2 = depth[id] || 0, mid = start[d2] + (band[d2] || 0) / 2;
      pos[id] = rows ? { x: ord.pos[id], y: mid } : { x: mid, y: ord.pos[id] };
    });
    return { pos: pos, w: rows ? ord.extent : mainExtent, h: rows ? mainExtent : ord.extent };
  }
  // An entrypoint by kind: a Portal or an Observer (a box no link enters is one by depth).
  function isEntrypoint(entry) {
    if (!entry || entry.kind !== 'component') return false;
    var c = compById[entry.id];
    return !!(c && (c.componentType === 'Portal' || c.componentType === 'Observer'));
  }
  // Link count per id over the links (implements left out by the caller).
  function linkCounts(ids, links) {
    var n = {};
    ids.forEach(function (id) { n[id] = 0; });
    links.forEach(function (l) { if (n[l.src] !== undefined) n[l.src]++; if (n[l.tgt] !== undefined) n[l.tgt]++; });
    return n;
  }

  // A group cluster's caption: the group's name, or "(ungrouped)" / "(own types)" for the '~' level.
  function groupLabel(key) {
    var sc = splitScope(key);
    if (key.indexOf(GSEP) < 0) return key;
    if (sc.own) return sc.chain.length ? '(own types)' : '(ungrouped)';
    var id = sc.chain[sc.chain.length - 1];
    var g = (MODEL.typeGroups || []).filter(function (x) { return x.id === id; })[0];
    return g ? g.name : id;
  }
  // Collapse the in-scope types into one node per child subsystem (or, in a scope
  // the subsystem tier cannot split, per group), with aggregated cross-cluster
  // reference edges — the whole system as a small, fast, navigable map. Returns
  // null if it wouldn't reduce to >1 cluster.
  function buildTypeClusters(list) {
    var scopeId = state.view.id;
    function keyOf(t) {
      var sub = t.subsystem || '';
      if (!sub) return '\\u2014 shared \\u2014';
      if (!scopeId) return sub.split('::')[0];
      if (sub === scopeId) return scopeId;
      if (sub.indexOf(scopeId + '::') === 0) return scopeId + '::' + sub.slice(scopeId.length + 2).split('::')[0];
      return sub.split('::')[0];
    }
    var groups = {}, order = [], clusterOf = {};
    list.forEach(function (t) {
      var k = keyOf(t); clusterOf[t.id] = k;
      if (!groups[k]) { groups[k] = 0; order.push(k); }
      groups[k]++;
    });
    // Subsystem tier first; a scope it cannot split (one home, or a project with no
    // subsystem at all) clusters by the group chain instead: the home's top-level
    // groups and its ungrouped types, a group opening into its child groups and its own types.
    if (order.length < 2) {
      var sc = splitScope(scopeId);
      var home = sc.home || SHARED_KEY;
      var depth = sc.chain.length;
      groups = {}; order = []; clusterOf = {};
      var anyGroup = false;
      list.forEach(function (t) {
        var gp = t.groupPath || [];
        if (gp.length > depth) anyGroup = true;
        var k = gp.length > depth ? home + GSEP + sc.chain.concat([gp[depth]]).join(GSEP) : home + GSEP + sc.chain.concat(['~']).join(GSEP);
        clusterOf[t.id] = k;
        if (!groups[k]) { groups[k] = 0; order.push(k); }
        groups[k]++;
      });
      if (!anyGroup || order.length < 2) return null;
    }
    var agg = {};
    MODEL.typeEdges.forEach(function (e) {
      var a = clusterOf[e.from], b = clusterOf[e.to];
      if (a === undefined || b === undefined || a === b) return;
      var key = a + '=>' + b; agg[key] = (agg[key] || 0) + 1;
    });
    var out = [], keys = order.slice().sort();
    var per = Math.max(1, Math.ceil(Math.sqrt(keys.length)));
    keys.forEach(function (k, i) {
      var nm = subById[k] ? subById[k].name : groupLabel(k);
      out.push({
        data: { id: 'TC~' + k, label: nm + '\\n' + groups[k] + ' types', w: 210, h: 66, tw: 192, clusterKey: k },
        position: { x: (i % per) * 300, y: Math.floor(i / per) * 150 }, classes: 'typeCluster',
      });
    });
    var ei = 0;
    Object.keys(agg).forEach(function (key) {
      var pr = key.split('=>');
      out.push({ data: { id: 'tc' + (ei++), source: 'TC~' + pr[0], target: 'TC~' + pr[1], lbl: agg[key] > 1 ? String(agg[key]) : '' }, classes: 'typeref' });
    });
    return out;
  }

  function buildTypeElements() {
    var eles = [];
    var det = state.typesDetail;
    var list = typesInScope();
    typesNotice = '';
    if (!state.typesRenderAll) {
      if (list.length > TYPES_CLUSTER_AT) {
        var clustered = buildTypeClusters(list);
        if (clustered) { typesNotice = 'cluster:' + list.length; return clustered; }
      }
      if (list.length > TYPES_NAMES_AT && det !== 'names') { det = 'names'; typesNotice = 'names:' + list.length; }
    }
    var inList = {};
    list.forEach(function (t) { inList[t.id] = 1; });

    var CARD_RANK = { '1': 0, '0..1': 1, '*': 2 };
    var fkBy = {}, aggRefs = {};
    MODEL.typeEdges.forEach(function (e) {
      if (!inList[e.from] || !inList[e.to]) return;
      (fkBy[e.from] = fkBy[e.from] || {})[e.field] = e;
      var key = e.from + '=>' + e.to;
      if (!aggRefs[key]) aggRefs[key] = { from: e.from, to: e.to, card: e.card || '1' };
      else if (CARD_RANK[e.card] > CARD_RANK[aggRefs[key].card]) aggRefs[key].card = e.card;
    });

    function markerOf(t, f) {
      if (f.key === 'primary') return 'PK';
      if (f.key === 'unique') return 'U';
      if (fkBy[t.id] && fkBy[t.id][f.name]) return 'FK';
      return '';
    }
    function visibleFields(t) {
      if (det === 'names' || t.values || t.holds) return [];
      if (det === 'keys') return t.fields.filter(function (f) { return markerOf(t, f) !== ''; });
      return t.fields;
    }
    function rowText(t, f) {
      var m = markerOf(t, f);
      // A kinded type marks its discriminator field and, on a field only some kinds carry, the kinds.
      return (m ? '[' + m + '] ' : '') + f.name + (f.optional ? '?' : '') + ': ' + f.type
        + (t.discriminator === f.name ? ' (kind)' : '')
        + (f.when && f.when.length ? ' \\u00B7 when ' + f.when.join(', ') : '');
    }

    var groups = {}, groupIds = [];
    list.forEach(function (t) {
      var g = t.subsystem || '\\u2014 shared \\u2014';
      if (!groups[g]) { groups[g] = []; groupIds.push(g); }
      groups[g].push(t);
    });
    groupIds.sort();
    var multi = groupIds.length > 1;

    var layer = {};
    function calc(id, stack) {
      if (layer[id] !== undefined) return layer[id];
      if (stack[id]) return 0;
      stack[id] = 1;
      var l = 0;
      Object.keys(aggRefs).forEach(function (k) {
        var r = aggRefs[k];
        if (r.to !== id) return;
        l = Math.max(l, calc(r.from, stack) + 1);
      });
      delete stack[id];
      layer[id] = l;
      return l;
    }
    list.forEach(function (t) { calc(t.id, {}); });

    var ROW_H = 20, TH_H = 26, X_GAP = 170, Y_GAP = 60, GROUP_GAP = 130;
    var rowIds = {};

    // Table geometry, independent of placement — so a layout strategy can size
    // tables before choosing anchors.
    function tableShape(t) {
      var fields = visibleFields(t);
      var meths = det === 'full' ? t.methods : [];
      // A signature type is drawn with its derived text in place of a field list.
      var sig = t.signature && det !== 'names' ? t.signature : '';
      // An enum is drawn with its values in place of a field list.
      var vals = t.values && det !== 'names' ? t.values : [];
      // A named scalar is drawn compactly: its name and the primitive it holds.
      var head = t.name + (t.holds ? ' = ' + t.holds + (t.wireFormat ? ' (' + t.wireFormat + ')' : '') : '') + '  \\u00AB' + t.kind + '\\u00BB';
      var rows = (sig ? [sig] : []).concat(vals.map(function (v) { return '\\u2022 ' + v.name; }))
        .concat(fields.map(function (f) { return rowText(t, f); }))
        .concat(meths.map(function (m) { return '\\u0192 ' + m.name + '(): ' + m.returns; }));
      var longest = head.length + 4;
      rows.forEach(function (r) { if (r.length > longest) longest = r.length; });
      var plain = rows.length === 0;
      var pw = Math.max(170, head.length * 6.8 + 26);
      var W = Math.max(210, Math.min(400, longest * 6.6 + 30));
      return { fields: fields, meths: meths, sig: sig, vals: vals, head: head, plain: plain, w: plain ? pw : W, h: plain ? 40 : TH_H + (sig ? ROW_H : 0) + vals.length * ROW_H + fields.length * ROW_H + meths.length * ROW_H };
    }

    // Emit one type table with its top-left at (ax, ay); returns its size.
    function emitTable(t, ax, ay, parentId) {
      var sh = tableShape(t);
      var kindCls = t.kind === 'entity' ? 'typeEntity' : 'typeValue';
      var dim = !typeMatches(t);
      var extra = (dim ? ' dimmed' : '')
        + issueMark(t.id)
        + (state.selectedKind === 'type' && state.selected === t.id ? ' sel' : '');
      if (sh.plain) {
        eles.push({
          data: { id: 'T~' + t.id, parent: parentId, label: sh.head, w: sh.w, h: 40, tw: sh.w - 12 },
          position: { x: ax + sh.w / 2, y: ay + 20 }, classes: 'typePlain ' + kindCls + extra,
        });
        return sh;
      }
      eles.push({ data: { id: 'T~' + t.id, parent: parentId, label: '' }, classes: 'typeBox ' + kindCls + extra });
      eles.push({
        data: { id: 'TH~' + t.id, parent: 'T~' + t.id, label: sh.head, w: sh.w, h: TH_H, tw: sh.w - 12 },
        position: { x: ax + sh.w / 2, y: ay + TH_H / 2 }, classes: 'typeHead ' + kindCls + (dim ? ' dimmed' : ''), grabbable: false,
      });
      var ry = ay + TH_H;
      if (sh.sig) {
        eles.push({
          data: { id: 'TS~' + t.id, parent: 'T~' + t.id, label: sh.sig, w: sh.w, h: ROW_H, tw: sh.w - 14 },
          position: { x: ax + sh.w / 2, y: ry + ROW_H / 2 }, classes: 'typeRow methRow' + (dim ? ' dimmed' : ''), grabbable: false,
        });
        ry += ROW_H;
      }
      sh.vals.forEach(function (v, vi) {
        eles.push({
          data: { id: 'TV~' + t.id + '~' + vi, parent: 'T~' + t.id, label: '\\u2022 ' + v.name, w: sh.w, h: ROW_H, tw: sh.w - 14 },
          position: { x: ax + sh.w / 2, y: ry + ROW_H / 2 }, classes: 'typeRow' + (dim ? ' dimmed' : ''), grabbable: false,
        });
        ry += ROW_H;
      });
      sh.fields.forEach(function (f) {
        var rid = 'TF~' + t.id + '~' + f.name;
        rowIds[rid] = 1;
        eles.push({
          data: { id: rid, parent: 'T~' + t.id, label: rowText(t, f), w: sh.w, h: ROW_H, tw: sh.w - 14 },
          position: { x: ax + sh.w / 2, y: ry + ROW_H / 2 }, classes: 'typeRow' + (fkBy[t.id] && fkBy[t.id][f.name] ? ' fkRow' : '') + (dim ? ' dimmed' : ''), grabbable: false,
        });
        ry += ROW_H;
      });
      sh.meths.forEach(function (m, mi) {
        eles.push({
          data: { id: 'TM~' + t.id + '~' + mi, parent: 'T~' + t.id, label: '\\u0192 ' + m.name + '(): ' + m.returns, w: sh.w, h: ROW_H, tw: sh.w - 14 },
          position: { x: ax + sh.w / 2, y: ry + ROW_H / 2 }, classes: 'typeRow methRow' + (dim ? ' dimmed' : ''), grabbable: false,
        });
        ry += ROW_H;
      });
      return sh;
    }

    // ERD placement follows the layout picker: Layered keeps the grouped
    // dependency columns; Grid wraps tables into rows (no single giant column);
    // Concentric rings the most-referenced types toward the centre.
    var deg = {};
    list.forEach(function (t) { deg[t.id] = 0; });
    Object.keys(aggRefs).forEach(function (k) { var r = aggRefs[k]; if (deg[r.from] !== undefined) deg[r.from]++; if (deg[r.to] !== undefined) deg[r.to]++; });
    var byDegree = function (a, b) { return (deg[b.id] - deg[a.id]) || (a.id < b.id ? -1 : 1); };
    var erdLayout = state.layout === 'grid' ? 'grid' : (state.layout === 'concentric' || state.layout === 'force') ? 'concentric' : 'layered';

    if (erdLayout === 'grid') {
      var target = Math.max(1000, Math.ceil(Math.sqrt(list.length)) * 300);
      var gx = 0, gy = 0, rowH = 0;
      list.slice().sort(byDegree).forEach(function (t) {
        var s = tableShape(t);
        if (gx > 0 && gx + s.w > target) { gx = 0; gy += rowH + Y_GAP; rowH = 0; }
        emitTable(t, gx, gy, undefined);
        gx += s.w + X_GAP;
        if (s.h > rowH) rowH = s.h;
      });
    } else if (erdLayout === 'concentric') {
      var sizeById = {};
      list.forEach(function (t) { sizeById[t.id] = tableShape(t); });
      var cpos = concentricPositions(
        list.map(function (t) { return t.id; }),
        function (id) { return deg[id] || 0; },
        function (id) { return sizeById[id]; },
        1.7, // widen into a landscape ellipse — screens are horizontal
        function (id) { return layer[id] || 0; } // upstream types toward the top
      );
      list.forEach(function (t) {
        var s = sizeById[t.id], p = cpos[t.id] || { x: 0, y: 0 };
        emitTable(t, p.x - s.w / 2, p.y - s.h / 2, undefined);
      });
    } else {
      var groupY = 0;
      groupIds.forEach(function (g) {
        var gid = 'TG~' + g;
        if (multi) eles.push({ data: { id: gid, label: g }, classes: 'subsysBox' });
        var cols = {};
        groups[g].forEach(function (t) { var l = layer[t.id] || 0; (cols[l] = cols[l] || []).push(t); });
        var colKeys = Object.keys(cols).map(Number).sort(function (a, b) { return a - b; });
        var x = 0, groupH = 0;
        colKeys.forEach(function (ck) {
          var col = cols[ck].sort(function (a, b) { return a.id < b.id ? -1 : 1; });
          var y = groupY, colW = 230;
          col.forEach(function (t) {
            var s = emitTable(t, x, y, multi ? gid : undefined);
            y += s.h + Y_GAP;
            if (s.w > colW) colW = s.w;
          });
          groupH = Math.max(groupH, y - groupY);
          x += colW + X_GAP;
        });
        groupY += groupH + GROUP_GAP;
      });
    }

    var i = 0;
    var typeById = {};
    MODEL.types.forEach(function (t) { typeById[t.id] = t; });
    var dimEdge = function (from, to) {
      return state.query && (!typeMatches(typeById[from] || { id: from, name: '' }) || !typeMatches(typeById[to] || { id: to, name: '' }));
    };
    if (det === 'names') {
      // Header-only mode: plain aggregated dependency lines, no ERD labels.
      Object.keys(aggRefs).forEach(function (k) {
        var r = aggRefs[k];
        eles.push({ data: { id: 'te' + (i++), source: 'T~' + r.from, target: 'T~' + r.to, lbl: '' }, classes: 'typeref plain' + (dimEdge(r.from, r.to) ? ' dimmed' : '') });
      });
    } else {
      // One relation line per field, anchored AT that field's row, with
      // UML multiplicity on the ends (1 at the owner, card at the target).
      MODEL.typeEdges.forEach(function (e) {
        if (!inList[e.from] || !inList[e.to]) return;
        var rowId = 'TF~' + e.from + '~' + e.field;
        eles.push({
          data: {
            id: 'te' + (i++), source: rowIds[rowId] ? rowId : 'T~' + e.from, target: 'T~' + e.to,
            lbl: '', tcard: e.card || '1', ffrom: e.from, ffield: e.field,
          },
          classes: 'typeref erd' + (dimEdge(e.from, e.to) ? ' dimmed' : ''),
        });
      });
    }
    return eles;
  }

  function buildElements() {
    var scope = state.view;
    if (scope.kind === 'types' || scope.kind === 'databases') return buildTypeElements();
    var entries = childrenOf(scope);
    var eles = [];
    var deepCtx = buildDeepContext(scope, entries);
    var ve = viewEdges(scope, entries);
    // Data-coupling overlay: same scoping pipeline, a different edge source.
    var vd = state.dataCoupling ? viewEdges(scope, entries, MODEL.dataEdges) : { agg: {}, ghosts: {} };
    Object.keys(vd.ghosts).forEach(function (g) { if (!ve.ghosts[g]) ve.ghosts[g] = vd.ghosts[g]; });
    var inners = {};
    entries.forEach(function (e) { inners[anchorNodeId(e)] = innerLayout(e, deepCtx); });

    // Deep-mode recursive tile emission: a nested container becomes a cytoscape
    // compound parent (no explicit position — a compound derives its bounds
    // from its children); leaves and EMPTY containers are plain positioned
    // nodes. ox/oy = the emitting container's absolute top-left; tile.x/y are
    // centres relative to it, so offsets accumulate top-down. Search dimming
    // propagates the TOP entry's dim to the whole subtree.
    function emitDeepTiles(tiles, parentNodeId, ox, oy, dimCls) {
      tiles.forEach(function (tile) {
        var ax = ox + tile.x, ay = oy + tile.y;
        if (tile.sub) {
          var nid = SN(tile.kid.id);
          var selCls = state.selectedKind === 'subsystem' && state.selected === tile.kid.id ? ' sel' : '';
          var nested = {
            data: { id: nid, parent: parentNodeId, label: nameOf(tile.kid), w: tile.w, h: tile.h, tw: tile.w - 16 },
            classes: 'subsysBox' + (tile.sub.tiles.length ? ' drillable' : '') + dimCls + selCls,
          };
          if (!tile.sub.tiles.length) nested.position = { x: ax, y: ay };
          eles.push(nested);
          emitDeepTiles(tile.sub.tiles, nid, ax - tile.w / 2, ay - tile.h / 2, dimCls);
        } else {
          eles.push({
            data: { id: IN(tile.kid.kind, tile.kid.id), parent: parentNodeId, label: nameOf(tile.kid), w: INNER_W, h: INNER_H, tw: INNER_W - 10 },
            position: { x: ax, y: ay },
            classes: 'inner' + dimCls,
          });
        }
      });
    }

    // Resolve a port's reveal target(s) in THIS view. Preference order: the
    // MATCHING PORT inside the counterpart's container (a port-to-port line
    // both endpoints share), then the counterpart's container box, then a
    // ghost node when externals are shown.
    var entryAnchors = {};
    entries.forEach(function (e2) { entryAnchors[anchorNodeId(e2)] = 1; });
    function resolvePortTargets(px) {
      var child = childOfScopeContaining(px.extId, scope);
      if (child && entryAnchors[anchorNodeId(child)]) {
        var cAid = anchorNodeId(child);
        var cInner = inners[cAid];
        if (cInner && cInner.proxies) {
          var base = (px.dir === 'out' ? 'p~in~' : 'p~out~') + cAid + '~';
          var have = {};
          cInner.proxies.forEach(function (q) { have[q.id] = 1; });
          var hits = [];
          (px.raws || []).forEach(function (r) { if (have[base + r]) hits.push(base + r); });
          if (hits.length) return hits;
        }
        return [cAid];
      }
      if (state.externals) {
        var ext = externalAnchorFor(px.extId, scope);
        if (ext && ve.ghosts[ext.gid]) return [ext.gid];
      }
      return [];
    }

    // The view's links (render step 3): its drawn lines except implements.
    var anchorIds = entries.map(function (e) { return anchorNodeId(e); });
    var viewLinks = [];
    Object.keys(ve.agg).forEach(function (k) {
      var edge = ve.agg[k];
      if (edge.kind !== 'implements') viewLinks.push({ src: edge.src, tgt: edge.tgt });
    });
    var entryByAnchor = {};
    entries.forEach(function (e) { entryByAnchor[anchorNodeId(e)] = e; });
    var layerOf = callDepths(anchorIds, viewLinks, function (id) { return isEntrypoint(entryByAnchor[id]); });
    // Anchor sizes + link count, for the layout strategies.
    var sizeByAnchor = {};
    entries.forEach(function (e) { var aid = anchorNodeId(e); sizeByAnchor[aid] = sizeOf(e, inners[aid]); });
    var degByAnchor = linkCounts(anchorIds, viewLinks);

    // Top-level anchor placement follows the layout picker. Top-down, Layered,
    // Concentric and Grid are computed here (as presets); Force seeds from the
    // depth columns and is relaxed by cytoscape's physics layout afterwards in
    // positionView().
    var posByAnchor = {}, x = 0;
    if (state.layout === 'concentric') {
      var cpos = concentricPositions(
        anchorIds,
        function (id) { return degByAnchor[id] || 0; },
        function (id) { return sizeByAnchor[id]; },
        1.7, // widen into a landscape ellipse — screens are horizontal
        function (id) { return layerOf[id] || 0; }, // entrypoints (depth 0) toward the top
        viewLinks
      );
      entries.forEach(function (e) {
        var aid = anchorNodeId(e), s = sizeByAnchor[aid], p = cpos[aid] || { x: 0, y: 0 };
        posByAnchor[aid] = { x: p.x, y: p.y, w: s.w, h: s.h };
        if (p.x + s.w / 2 > x) x = p.x + s.w / 2;
      });
    } else if (state.layout === 'grid') {
      var gsorted = entries.slice().sort(function (a, b) { return (degByAnchor[anchorNodeId(b)] - degByAnchor[anchorNodeId(a)]) || (a.id < b.id ? -1 : 1); });
      var target = Math.max(900, Math.ceil(Math.sqrt(entries.length)) * 320);
      var gx = 0, gy = 0, rowH = 0;
      gsorted.forEach(function (e) {
        var aid = anchorNodeId(e), s = sizeByAnchor[aid];
        if (gx > 0 && gx + s.w > target) { gx = 0; gy += rowH + GAP_Y; rowH = 0; }
        posByAnchor[aid] = { x: gx + s.w / 2, y: gy + s.h / 2, w: s.w, h: s.h };
        gx += s.w + GAP_X; if (s.h > rowH) rowH = s.h;
        if (gx > x) x = gx;
      });
    } else if (state.layout === 'layered' || state.layout === 'topdown') {
      // Depth columns (Layered) or rows (Top-down), each ordered by the average
      // position of the boxes it links with.
      var rows = state.layout === 'topdown';
      var dpos = depthPositions(anchorIds, viewLinks, layerOf, function (id) { return sizeByAnchor[id]; }, rows,
        rows ? 70 : GAP_X, rows ? 40 : GAP_Y);
      entries.forEach(function (e) {
        var aid = anchorNodeId(e), s = sizeByAnchor[aid], p = dpos.pos[aid];
        posByAnchor[aid] = { x: p.x, y: p.y, w: s.w, h: s.h };
      });
      x = dpos.w;
    } else {
      var cols = {};
      entries.forEach(function (e) { var l = layerOf[anchorNodeId(e)] || 0; (cols[l] = cols[l] || []).push(e); });
      var colKeys = Object.keys(cols).map(Number).sort(function (a, b) { return a - b; });
      // Force seeds from a DIAGONAL cascade — each dependency layer starts lower,
      // so cose relaxes from an entrypoints-top-left → leaves-bottom-right flow.
      var cascade = 130, colIdx = 0;
      colKeys.forEach(function (ck) {
        var col = cols[ck].sort(function (a, b) { return a.id < b.id ? -1 : 1; });
        var colW = 0, y = colIdx * cascade;
        col.forEach(function (e) { colW = Math.max(colW, sizeByAnchor[anchorNodeId(e)].w); });
        col.forEach(function (e) {
          var aid = anchorNodeId(e), s = sizeByAnchor[aid];
          posByAnchor[aid] = { x: x + colW / 2, y: y + s.h / 2, w: s.w, h: s.h };
          y += s.h + GAP_Y;
        });
        x += colW + GAP_X;
        colIdx++;
      });
    }

    entries.forEach(function (e) {
      var aid = anchorNodeId(e);
      var p = posByAnchor[aid];
      var inner = inners[aid];
      var dim = state.query && !matches(e);
      var classes, label;
      var isPub = e.kind === 'component' && compById[e.id] && compById[e.id].public;
      if (e.kind === 'group') {
        classes = 'subsysBox groupBox';
        label = nameOf(e) + '\\n' + groupCountLabel(e.id) + (e.hasKids && !inner ? '\\n\\u25B8 open' : '');
      } else if (e.kind === 'subsystem') {
        classes = 'subsysBox' + (subById[e.id] && subById[e.id].external ? ' extProject' : '');
        label = nameOf(e) + (e.hasKids && !inner ? '\\n\\u25B8 open' : '');
      } else {
        var c = compById[e.id];
        classes = stereoClass(c.componentType);
        label = c.name + '\\n\\u00AB' + (c.abstract ? 'abstract ' : '') + c.componentType +(c.transport ? '/' + c.transport : '') + '\\u00BB' + (e.hasKids && !inner ? ' \\u25B8' : '');
      }
      classes += (e.hasKids ? ' drillable' : '') + (isPub ? ' public' : '') + (e.kind === 'component' && compById[e.id] && compById[e.id].abstract ? ' abstractNode' : '')
        + (dim ? ' dimmed' : '')
        + (e.kind === 'group' ? groupIssueMark(e.id) : issueMark(e.id))
        + (state.selectedKind === e.kind && state.selected === e.id ? ' sel' : '');
      if (inner) {
        var boxNode = { data: { id: aid, label: e.kind === 'subsystem' ? nameOf(e) : nameOf(e), w: p.w, h: p.h, tw: p.w - 16 }, classes: classes };
        // An EMPTY deep boundary box has no children, so it is NOT a compound
        // parent — it needs (and honours) an explicit position and size.
        if (inner.deep && !inner.tiles.length && !(inner.proxies && inner.proxies.length)) boxNode.position = { x: p.x, y: p.y };
        eles.push(boxNode);
        if (inner.deep) {
          emitDeepTiles(inner.tiles, aid, p.x - p.w / 2, p.y - p.h / 2, dim ? ' dimmed' : '');
        } else {
          inner.tiles.forEach(function (tile) {
            eles.push({
              data: {
                id: IN(tile.kid.kind, tile.kid.id), parent: aid,
                label: nameOf(tile.kid), w: INNER_W, h: INNER_H, tw: INNER_W - 10,
              },
              position: { x: p.x - p.w / 2 + tile.x, y: p.y - p.h / 2 + tile.y },
              classes: 'inner' + (tile.kid.kind === 'component' && compById[tile.kid.id] && compById[tile.kid.id].abstract ? ' abstractNode' : '') + (dim ? ' dimmed' : ''),
            });
          });
        }
        (inner.proxies || []).forEach(function (px) {
          eles.push({
            data: {
              id: px.id, parent: aid, label: px.dir === 'in' ? '\\u21E0' : '\\u21E2',
              w: px.w, h: px.h, tw: px.w,
              extId: px.extId, dir: px.dir,
              rvTargets: resolvePortTargets(px), rvDir: px.dir,
              viaKids: px.kids.map(function (k2) { return { kind: k2.kind, id: k2.id, label: nameOf(k2) }; }),
            },
            position: { x: p.x - p.w / 2 + px.x, y: p.y - p.h / 2 + px.y },
            classes: 'proxyExt ' + (px.dir === 'in' ? 'proxyIn' : 'proxyOut')
              + (dim ? ' dimmed' : '')
              + (state.selectedKind === 'external' && state.selected === px.id ? ' sel' : ''),
          });
        });
        inner.edges.forEach(function (ie, k) {
          eles.push({ data: { id: aid + '-ie' + k, source: ie.src, target: ie.tgt, lbl: '' }, classes: 'inneredge' + (ie.stub ? ' toghost' : '') + (dim ? ' dimmed' : '') });
        });
      } else {
        eles.push({ data: { id: aid, label: label, w: p.w, h: p.h, tw: p.w - 14 }, position: { x: p.x, y: p.y }, classes: classes });
      }
    });

    // Externals are placed TOWARD the in-scope node(s) they connect to — on the
    // perimeter of the graph bounds in that direction — so the connecting line is
    // short and doesn't cut across the diagram. Falls back to left(incoming) /
    // right(outgoing) when the connection is dead-centre or unknown.
    var ghostDir = {}, ghostConn = {};
    var conn = function (gid, other) {
      var p = posByAnchor[other];
      if (!p) return;
      var gc = ghostConn[gid] = ghostConn[gid] || { sx: 0, sy: 0, n: 0 };
      gc.sx += p.x; gc.sy += p.y; gc.n++;
    };
    [ve.agg, vd.agg].forEach(function (aggMap) {
      Object.keys(aggMap).forEach(function (k) {
        var e = aggMap[k];
        if (ve.ghosts[e.src]) { ghostDir[e.src] = (ghostDir[e.src] || 0) | 1; conn(e.src, e.tgt); }
        if (ve.ghosts[e.tgt]) { ghostDir[e.tgt] = (ghostDir[e.tgt] || 0) | 2; conn(e.tgt, e.src); }
      });
    });
    var bMinX = Infinity, bMaxX = -Infinity, bMinY = Infinity, bMaxY = -Infinity;
    Object.keys(posByAnchor).forEach(function (aid) {
      var p = posByAnchor[aid];
      if (p.x - p.w / 2 < bMinX) bMinX = p.x - p.w / 2;
      if (p.x + p.w / 2 > bMaxX) bMaxX = p.x + p.w / 2;
      if (p.y - p.h / 2 < bMinY) bMinY = p.y - p.h / 2;
      if (p.y + p.h / 2 > bMaxY) bMaxY = p.y + p.h / 2;
    });
    if (bMinX === Infinity) { bMinX = 0; bMaxX = 0; bMinY = 0; bMaxY = 0; }
    var GHW = 170, GHH = 46, GH_GAP = 90;
    var ccx = (bMinX + bMaxX) / 2, ccy = (bMinY + bMaxY) / 2;
    var halfW = (bMaxX - bMinX) / 2 + GHW / 2 + GH_GAP, halfH = (bMaxY - bMinY) / 2 + GHH / 2 + GH_GAP;
    var placedGhosts = [];
    Object.keys(ve.ghosts).sort().forEach(function (gid) {
      var g = ve.ghosts[gid], incoming = (ghostDir[gid] || 2) & 1, gc = ghostConn[gid];
      var dx = gc && gc.n ? gc.sx / gc.n - ccx : 0, dy = gc && gc.n ? gc.sy / gc.n - ccy : 0;
      if (dx === 0 && dy === 0) { dx = incoming ? -1 : 1; dy = 0; } // fallback: in=left, out=right
      var len = Math.sqrt(dx * dx + dy * dy) || 1, ux = dx / len, uy = dy / len;
      var t = Math.min(ux !== 0 ? halfW / Math.abs(ux) : Infinity, uy !== 0 ? halfH / Math.abs(uy) : Infinity);
      placedGhosts.push({ gid: gid, g: g, x: ccx + ux * t, y: ccy + uy * t });
    });
    // Separate any externals that landed on top of each other.
    for (var gIter = 0; gIter < 40; gIter++) {
      var gMoved = false;
      for (var ga = 0; ga < placedGhosts.length; ga++) {
        for (var gb = ga + 1; gb < placedGhosts.length; gb++) {
          var pa = placedGhosts[ga], pb = placedGhosts[gb];
          var ddx = pb.x - pa.x, ddy = pb.y - pa.y;
          var ox = (GHW + 24) - Math.abs(ddx), oy = (GHH + 14) - Math.abs(ddy);
          if (ox > 0 && oy > 0) {
            if (ox <= oy) { var sx = (ddx === 0 ? (ga < gb ? -1 : 1) : (ddx > 0 ? 1 : -1)) * ox / 2; pa.x -= sx; pb.x += sx; }
            else { var sy = (ddy === 0 ? -1 : (ddy > 0 ? 1 : -1)) * oy / 2; pa.y -= sy; pb.y += sy; }
            gMoved = true;
          }
        }
      }
      if (!gMoved) break;
    }
    placedGhosts.forEach(function (pp) {
      posByAnchor[pp.gid] = { x: pp.x, y: pp.y, w: GHW, h: GHH };
      eles.push({
        data: { id: pp.gid, label: pp.g.label + '\\n(external)', w: GHW, h: GHH, tw: GHW - 14, extKind: pp.g.kind, extId: pp.g.id },
        position: { x: pp.x, y: pp.y },
        classes: 'ghost',
      });
    });

    function pointInRect(p, r) {
      return p.x >= r.l && p.x <= r.r && p.y >= r.t && p.y <= r.b;
    }
    function orient(a, b, c) {
      var v = (b.y - a.y) * (c.x - b.x) - (b.x - a.x) * (c.y - b.y);
      return Math.abs(v) < 0.0001 ? 0 : (v > 0 ? 1 : 2);
    }
    function onSeg(a, b, c) {
      return b.x <= Math.max(a.x, c.x) && b.x >= Math.min(a.x, c.x)
        && b.y <= Math.max(a.y, c.y) && b.y >= Math.min(a.y, c.y);
    }
    function segsCross(a, b, c, d) {
      var o1 = orient(a, b, c), o2 = orient(a, b, d), o3 = orient(c, d, a), o4 = orient(c, d, b);
      if (o1 !== o2 && o3 !== o4) return true;
      return (o1 === 0 && onSeg(a, c, b)) || (o2 === 0 && onSeg(a, d, b))
        || (o3 === 0 && onSeg(c, a, d)) || (o4 === 0 && onSeg(c, b, d));
    }
    function segmentHitsRect(a, b, rect) {
      if (pointInRect(a, rect) || pointInRect(b, rect)) return true;
      var tl = { x: rect.l, y: rect.t }, tr = { x: rect.r, y: rect.t };
      var br = { x: rect.r, y: rect.b }, bl = { x: rect.l, y: rect.b };
      return segsCross(a, b, tl, tr) || segsCross(a, b, tr, br)
        || segsCross(a, b, br, bl) || segsCross(a, b, bl, tl);
    }
    function routeHash(s) {
      var h = 0;
      for (var hi = 0; hi < s.length; hi++) h = ((h << 5) - h + s.charCodeAt(hi)) | 0;
      return Math.abs(h);
    }
    function routeData(src, tgt, routeKey) {
      var a = posByAnchor[src], b = posByAnchor[tgt];
      var hash = routeHash(routeKey || (src + '>' + tgt));
      var laneStep = hash % 4;
      var laneSign = (hash % 8) < 4 ? 1 : -1;
      if (!a || !b) {
        return { cpDist: laneSign * (78 + laneStep * 8), cpWeight: 0.48, taxiTurn: laneSign * (54 + laneStep * 20) };
      }
      var dx = b.x - a.x, dy = b.y - a.y;
      var len = Math.sqrt(dx * dx + dy * dy) || 1;
      var nx = -dy / len, ny = dx / len;
      var mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      var hits = 0, side = 0, margin = 54;
      Object.keys(posByAnchor).forEach(function (id) {
        if (id === src || id === tgt) return;
        var p = posByAnchor[id];
        var rect = { l: p.x - p.w / 2 - margin, r: p.x + p.w / 2 + margin, t: p.y - p.h / 2 - margin, b: p.y + p.h / 2 + margin };
        if (!segmentHitsRect({ x: a.x, y: a.y }, { x: b.x, y: b.y }, rect)) return;
        hits++;
        var obstacleSide = ((p.x - mid.x) * nx + (p.y - mid.y) * ny) >= 0 ? -1 : 1;
        side += obstacleSide;
      });
      if (!hits) {
        return { cpDist: laneSign * (78 + laneStep * 8), cpWeight: 0.48, taxiTurn: laneSign * (54 + laneStep * 20) };
      }
      var sign = side === 0 ? laneSign : (side > 0 ? 1 : -1);
      return {
        cpDist: sign * Math.min(280, 132 + hits * 44 + laneStep * 10),
        cpWeight: 0.5,
        taxiTurn: sign * Math.min(170, 74 + hits * 22 + laneStep * 20),
      };
    }

    var dimmedAnchors = {};
    entries.forEach(function (e) { if (state.query && !matches(e)) dimmedAnchors[anchorNodeId(e)] = true; });

    // Deep mode: ONE direct line per related pair of concrete visible nodes —
    // leaf tiles at any depth and/or top-level component boxes (deduped by
    // buildDeepContext). These lines cross nested boundaries on purpose.
    if (deepCtx) {
      var ddi = 0;
      Object.keys(deepCtx.direct).sort().forEach(function (key) {
        var d = deepCtx.direct[key];
        var ddim = state.query && (dimmedAnchors[d.aTop] || dimmedAnchors[d.bTop]);
        eles.push({
          data: { id: 'dd' + (ddi++), source: d.src, target: d.tgt, lbl: '' },
          classes: 'inneredge' + (d.cross ? ' cross' : '') + (ddim ? ' dimmed' : ''),
        });
      });
    }

    var i = 0;
    Object.keys(ve.agg).forEach(function (key) {
      var e = ve.agg[key];
      // Prefer the leaf lines: drop an aggregated container edge whose
      // constituent relations were ALL drawn as direct deep lines above.
      if (deepCtx && deepCtx.directTopCount[key] >= e.n) return;
      var bundle = e.n > 1;
      var dim = state.query && (dimmedAnchors[e.src] || dimmedAnchors[e.tgt]);
      var route = routeData(e.src, e.tgt, key);
      // A consumption edge carries its relation's health: the glyph at its middle,
      // its colour (and line, dotted when unavailable) by class. A bare
      // declaration uses nothing yet, so it carries no glyph.
      var glyph = e.health && e.kind !== 'declared' ? HEALTH_GLYPH[e.health] : '';
      var relCls = e.consumption ? 'rel rel-' + (e.health || 'unchecked') + ' ' : '';
      if (e.kind === 'uses' || e.kind === 'declared' || e.kind === 'implements') relCls += 'k-' + e.kind + ' ';
      eles.push({
        data: { id: 'e' + (i++), source: e.src, target: e.tgt, ekind: e.kind, lbl: (bundle ? e.n + ' links' : '') + (glyph ? (bundle ? ' ' : '') + glyph : ''), rels: (e.rels || []).join('|'), cpDist: route.cpDist, cpWeight: route.cpWeight, taxiTurn: route.taxiTurn },
        classes: 'routed ' + (e.cross ? 'cross ' : '') + (bundle ? 'bundle ' : '') + (e.ghost ? 'toghost ' : '') + relCls + (dim ? 'dimmed' : ''),
      });
    });

    // Data-coupling overlay edges (dashed, distinct) — only where there is NO
    // logical dependency already, so it reveals the otherwise-hidden coupling.
    if (state.dataCoupling) {
      var di = 0;
      Object.keys(vd.agg).forEach(function (key) {
        if (ve.agg[key]) return;
        var e = vd.agg[key];
        var dim = state.query && (dimmedAnchors[e.src] || dimmedAnchors[e.tgt]);
        var route = routeData(e.src, e.tgt, key);
        eles.push({
          data: { id: 'de' + (di++), source: e.src, target: e.tgt, lbl: e.n > 1 ? e.n + ' \\u00d7 models' : 'models', cpDist: route.cpDist, cpWeight: route.cpWeight, taxiTurn: route.taxiTurn },
          classes: 'routed datacoupling' + (e.ghost ? ' toghost' : '') + (dim ? ' dimmed' : ''),
        });
      });
    }

    return eles;
  }

  // ---- cytoscape init ----------------------------------------------------------
  var WHEEL_SENSITIVITY = 2;
  // The faster wheel is deliberate: cytoscape's warning about a custom wheel sensitivity is muted
  // while a graph is created, and its other warnings stay on.
  function quietCytoscape(options) {
    var muted = typeof cytoscape.warnings === 'function';
    if (muted) cytoscape.warnings(false);
    try { return cytoscape(options); } finally { if (muted) cytoscape.warnings(true); }
  }
  document.body.setAttribute('data-theme', state.theme);
  renderLegend();

  var cy = quietCytoscape({
    container: document.getElementById('cy'),
    elements: buildElements(),
    style: buildStyle(THEMES[state.theme]),
    layout: { name: 'preset' },
    minZoom: 0.05,
    maxZoom: 4,
    // Faster wheel zoom than cytoscape's default, which feels sluggish on a mouse wheel.
    wheelSensitivity: WHEEL_SENSITIVITY,
    boxSelectionEnabled: false,
    autounselectify: true,
  });
  cy.autolock(true);
  // ---- edge overlay ------------------------------------------------------------
  // Cytoscape keeps every edge's geometry, label and hit area, but its own line is
  // hidden (line-opacity 0): the overlay below the boxes draws each line itself, so
  // a line is a translucent tube with chevrons inside showing its direction, a
  // boundary hop a thin red stripe through it, and an orthogonal line hops another.
  // ---- busy boxes ------------------------------------------------------------
  // A box many lines go into (a shared adapter everything uses) is a web of
  // lines however they are routed. From state.busyAt lines on (View: Busy
  // boxes), each line into it is drawn as a short stub at its source, labelled
  // with the box; selecting or hovering either end draws it in full again.
  function busyTargets() {
    var out = {};
    if (!state.busyStubs) return out;
    var count = {};
    cy.edges().forEach(function (e) {
      if (!e.visible() || e.source().id() === e.target().id()) return;
      var t = e.target().id();
      count[t] = (count[t] || 0) + 1;
    });
    Object.keys(count).forEach(function (t) { if (count[t] >= state.busyAt) out[t] = true; });
    return out;
  }
  var edgeOverlay = (function () {
    var host = document.getElementById('cy');
    var canvas = document.createElement('canvas');
    // Without a drawing surface (a headless run) there is nothing to draw on.
    if (!canvas || !canvas.getContext || !host || !host.insertBefore || typeof window === 'undefined') {
      return { draw: function () {}, drawInto: function () {}, startFlow: function () {}, stopFlow: function () {} };
    }
    canvas.className = 'edgeOverlay';
    canvas.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:0;';
    host.insertBefore(canvas, host.firstChild);
    var cache = { refs: [], paths: [] };
    function quad(out, x0, y0, cx, cy2, x1, y1) {
      for (var k = 1; k <= 12; k++) {
        var t = k / 12, u = 1 - t;
        out.push({ x: u * u * x0 + 2 * u * t * cx + t * t * x1, y: u * u * y0 + 2 * u * t * cy2 + t * t * y1 });
      }
    }
    // Each corner of a polyline replaced by a curve of the given radius (clamped to half of each leg).
    function rounded(pts, radii) {
      var out = [pts[0]];
      for (var k = 1; k < pts.length - 1; k++) {
        var a = pts[k - 1], c = pts[k], b = pts[k + 1];
        var la = Math.hypot(c.x - a.x, c.y - a.y), lb = Math.hypot(b.x - c.x, b.y - c.y);
        var r = Math.min(radii[k - 1] || radii[radii.length - 1] || 0, la / 2, lb / 2);
        if (r < 1) { out.push(c); continue; }
        var p0 = { x: c.x + (a.x - c.x) * r / la, y: c.y + (a.y - c.y) * r / la };
        var p1 = { x: c.x + (b.x - c.x) * r / lb, y: c.y + (b.y - c.y) * r / lb };
        out.push(p0);
        quad(out, p0.x, p0.y, c.x, c.y, p1.x, p1.y);
      }
      out.push(pts[pts.length - 1]);
      return out;
    }
    function pathOf(edge) {
      var rs = edge._private.rscratch;
      var p = rs && rs.allpts;
      if (!p || p.length < 4 || isNaN(p[0]) || rs.badLine) return null;
      var pts = [{ x: p[0], y: p[1] }];
      var curved = rs.edgeType === 'bezier' || rs.edgeType === 'multibezier' || rs.edgeType === 'self' || rs.edgeType === 'compound';
      var i;
      if (curved) { for (i = 2; i + 3 < p.length; i += 4) quad(pts, p[i - 2], p[i - 1], p[i], p[i + 1], p[i + 2], p[i + 3]); }
      else { for (i = 2; i + 1 < p.length; i += 2) pts.push({ x: p[i], y: p[i + 1] }); }
      if (!curved && rs.isRound && pts.length > 2) pts = rounded(pts, rs.radii || []);
      var tip = typeof rs.arrowEndX === 'number' && !isNaN(rs.arrowEndX) ? { x: rs.arrowEndX, y: rs.arrowEndY } : null;
      // Every orthogonal line hops, a straight run between two facing boxes too.
      return { pts: pts, tip: tip, ortho: !curved && state.lineStyle === 'taxi' };
    }
    // Where a horizontal run of one orthogonal line crosses a vertical run of
    // another, the horizontal one hops. Lines that share an end box do not hop
    // each other: they meet there on purpose. Lines drawn on top of each other
    // hop together, so a hop never leaves a straight line running under it.
    function hopsFor(list) {
      var vert = [], rows = {};
      list.forEach(function (it, li) {
        it.hops = {};
        if (!it.path || !it.path.ortho || it.busy) return;
        var q = it.path.pts;
        for (var k = 1; k < q.length; k++) {
          var a = q[k - 1], b = q[k];
          if (Math.abs(b.x - a.x) < 0.5 && Math.abs(b.y - a.y) > 1) {
            vert.push({ li: li, x: b.x, y1: Math.min(a.y, b.y), y2: Math.max(a.y, b.y) });
          } else if (Math.abs(b.y - a.y) < 0.5 && Math.abs(b.x - a.x) > 1) {
            var row = Math.round(b.y);
            (rows[row] = rows[row] || []).push({ li: li, k: k, y: b.y, x1: Math.min(a.x, b.x), x2: Math.max(a.x, b.x), xs: [] });
          }
        }
      });
      var inside = function (h, x) { return x > h.x1 + 7 && x < h.x2 - 7; };
      Object.keys(rows).forEach(function (row) {
        rows[row].forEach(function (h) {
          var it = list[h.li];
          vert.forEach(function (v) {
            if (v.li === h.li) return;
            var o = list[v.li];
            if (o.src === it.src || o.src === it.tgt || o.tgt === it.src || o.tgt === it.tgt) return;
            if (inside(h, v.x) && h.y > v.y1 + 7 && h.y < v.y2 - 7) h.xs.push(v.x);
          });
        });
      });
      Object.keys(rows).forEach(function (row) {
        var near = (rows[row - 1] || []).concat(rows[row], rows[+row + 1] || []);
        rows[row].forEach(function (h) {
          var xs = h.xs.slice();
          near.forEach(function (o) {
            if (o === h || Math.abs(o.y - h.y) >= 1) return;
            o.xs.forEach(function (x) { if (inside(h, x)) xs.push(x); });
          });
          if (!xs.length) return;
          xs.sort(function (a, b) { return a - b; });
          list[h.li].hops[h.k] = xs.filter(function (x, n) { return n === 0 || x - xs[n - 1] > 0.5; });
        });
      });
    }
    // The bridges over a run's crossings (ascending x): crossings closer than a
    // hop's width share one bridge, and a bridge keeps clear of the run's ends.
    function hopSpans(xs, R, x1, x2) {
      var lo = Math.min(x1, x2) + R, hi = Math.max(x1, x2) - R;
      if (hi < lo) return [];
      var spans = [];
      xs.forEach(function (x) {
        var c = clamp(x, lo, hi), last = spans[spans.length - 1];
        if (last && c - last[1] < 2 * R + 4) last[1] = c;
        else spans.push([c, c]);
      });
      return spans;
    }
    function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
    function items() {
      var edges = cy.edges();
      var same = cache.refs.length === edges.length;
      var refs = [];
      edges.forEach(function (e, idx) {
        var r = e._private.rscratch && e._private.rscratch.allpts;
        refs.push(r);
        if (same && cache.refs[idx] !== r) same = false;
      });
      var busyKey = state.busyStubs + ':' + state.busyAt;
      if (same && cache.list && cache.lineStyle === state.lineStyle && cache.busyKey === busyKey) return cache.list;
      var list = [], busy = busyTargets();
      edges.forEach(function (e) {
        list.push({ edge: e, src: e.data('source'), tgt: e.data('target'), path: pathOf(e), busy: !!busy[e.data('target')] });
      });
      hopsFor(list);
      cache = { refs: refs, list: list, lineStyle: state.lineStyle, busyKey: busyKey };
      return list;
    }
    function rgba(c, a) { return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + a + ')'; }
    // A line's path, bridging the lines it crosses: a half circle of radius R over
    // one crossing, rising, running level and coming down over several close ones.
    function trace(ctx, it, R) {
      var q = it.path.pts;
      ctx.moveTo(q[0].x, q[0].y);
      for (var k = 1; k < q.length; k++) {
        var xs = it.hops && it.hops[k];
        if (xs) {
          var dir = q[k].x > q[k - 1].x ? 1 : -1, y = q[k].y;
          var spans = hopSpans(xs, R, q[k - 1].x, q[k].x);
          if (dir < 0) spans.reverse();
          spans.forEach(function (s) {
            var a = dir > 0 ? s[0] : s[1], b = dir > 0 ? s[1] : s[0];
            ctx.lineTo(a - dir * R, y);
            if (dir > 0) {
              ctx.arc(a, y, R, Math.PI, 1.5 * Math.PI, false);
              ctx.lineTo(b, y - R);
              ctx.arc(b, y, R, 1.5 * Math.PI, 2 * Math.PI, false);
            } else {
              ctx.arc(a, y, R, 0, -0.5 * Math.PI, true);
              ctx.lineTo(b, y - R);
              ctx.arc(b, y, R, -0.5 * Math.PI, -Math.PI, true);
            }
          });
        }
        ctx.lineTo(q[k].x, q[k].y);
      }
    }
    var GAP = 22;
    // Chevrons along the line, pointing its way. On a straight horizontal or
    // vertical run they sit on one grid across the page, so lines sharing a run
    // show one row of chevrons; elsewhere they follow on from the last one.
    function chevrons(ctx, it, arm, R) {
      var q = it.path.pts, carry = GAP * 0.5, grid = state.lineStyle !== 'bezier';
      var mark = function (px, py, ux, uy) {
        ctx.moveTo(px - ux * arm - uy * arm, py - uy * arm + ux * arm);
        ctx.lineTo(px, py);
        ctx.lineTo(px - ux * arm + uy * arm, py - uy * arm - ux * arm);
      };
      for (var k = 1; k < q.length; k++) {
        var a = q[k - 1], b = q[k];
        var dx = b.x - a.x, dy = b.y - a.y, len = Math.sqrt(dx * dx + dy * dy);
        if (len < 0.001) continue;
        var ux = dx / len, uy = dy / len;
        var axisX = Math.abs(dy) < 0.5, axisY = Math.abs(dx) < 0.5;
        if (grid && (axisX || axisY) && len > arm * 2) {
          var from = axisX ? a.x : a.y, to = axisX ? b.x : b.y, sgn = to > from ? 1 : -1;
          var spans = it.hops && it.hops[k] ? hopSpans(it.hops[k], R, a.x, b.x) : [];
          var c = sgn > 0 ? Math.ceil((from + arm) / GAP) * GAP : Math.floor((from - arm) / GAP) * GAP;
          for (; sgn > 0 ? c <= to - arm * 0.5 : c >= to + arm * 0.5; c += sgn * GAP) {
            var onHop = spans.some(function (s) { return c > s[0] - R - arm && c < s[1] + R + arm; });
            if (onHop) continue;
            mark(axisX ? c : a.x, axisX ? a.y : c, ux, uy);
          }
          carry = GAP * 0.5;
          continue;
        }
        var s = carry;
        while (s < len) { mark(a.x + ux * s, a.y + uy * s, ux, uy); s += GAP; }
        carry = s - len;
      }
    }
    // How a line looks: a translucent tube as wide as its weight, chevrons inside.
    // The first BUSY_LEN of a line, its arrowhead just past the end.
    var BUSY_LEN = 44;
    function stubOf(it) {
      var q = it.path.pts, out = [q[0]], acc = 0;
      for (var k = 1; k < q.length; k++) {
        var a = q[k - 1], b = q[k], d = Math.hypot(b.x - a.x, b.y - a.y);
        if (d > 0.001 && acc + d >= BUSY_LEN) {
          var f = (BUSY_LEN - acc) / d, g = Math.min(1, (BUSY_LEN + 9 - acc) / d);
          out.push({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f });
          return { edge: it.edge, src: it.src, tgt: it.tgt, hops: {}, path: { pts: out, tip: { x: a.x + (b.x - a.x) * g, y: a.y + (b.y - a.y) * g }, ortho: it.path.ortho } };
        }
        out.push(b);
        acc += d;
      }
      return null;
    }
    // A box's name: the first line of its label.
    function labelOf(n) { return String(n.data('label') || n.id()).split(String.fromCharCode(10))[0]; }
    function look(it) {
      var e = it.edge;
      if (!it.path || !e.visible()) return null;
      var op = e.effectiveOpacity();
      if (op <= 0.001) return null;
      var w = e.pstyle('width').pfValue, ls = e.pstyle('line-style').value;
      var tube = Math.min(13, Math.max(4, w * 4));
      var full = !it.busy || e.hasClass('stubHover') || e.hasClass('edgeFocus') || e.hasClass('edgeOut') || e.hasClass('edgeIn') || e.hasClass('revealEdge');
      var stub = full ? null : stubOf(it);
      return { it: stub || it, stubTo: stub ? labelOf(e.target()) : null, e: e, op: op, w: w, tube: tube, color: e.pstyle('line-color').value,
        arrow: e.pstyle('target-arrow-color').value, dash: ls === 'dotted' ? 'dot' : ls === 'dashed' ? 'dash' : '' };
    }
    // The tubes of one tier: lines of one look are stroked as one shape, so an
    // overlap shows as one tube instead of a darker one.
    function tubes(ctx, looks, z) {
      var groups = {};
      looks.forEach(function (l) {
        var key = l.color.join(',') + '|' + l.tube.toFixed(1) + '|' + l.op.toFixed(2) + '|' + l.dash;
        (groups[key] = groups[key] || []).push(l);
      });
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      Object.keys(groups).forEach(function (key) {
        var g = groups[key], l0 = g[0];
        // Far out the chevrons are gone, so the tube carries the line alone.
        // A dotted line keeps a solid, fainter tube; its dots run down the middle.
        ctx.strokeStyle = rgba(l0.color, l0.op * (z >= 0.3 ? (l0.dash === 'dot' ? 0.2 : 0.34) : 0.6));
        ctx.lineWidth = l0.tube;
        ctx.setLineDash(l0.dash === 'dash' ? [l0.tube * 1.4, l0.tube * 1.1] : []);
        ctx.beginPath();
        g.forEach(function (l) { trace(ctx, l.it, l.tube / 2 + 3); });
        ctx.stroke();
      });
      ctx.setLineDash([]);
    }
    function marks(ctx, l, z, theme) {
      var e = l.e, it = l.it, R = l.tube / 2 + 3;
      // A boundary hop: a thin red stripe through the tube. A type use or a bare
      // declaration always joins two projects, so the stripe would say nothing there.
      if (e.hasClass('cross') && !e.hasClass('k-uses') && !e.hasClass('k-declared')) {
        ctx.strokeStyle = theme.cross;
        ctx.globalAlpha = l.op * 0.9;
        ctx.lineWidth = 1;
        ctx.beginPath();
        trace(ctx, it, R);
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
      if (l.dash === 'dot') {
        ctx.strokeStyle = rgba(l.color, l.op * 0.8);
        ctx.lineWidth = 1.2;
        ctx.setLineDash([1.2, 3.4]);
        ctx.beginPath();
        trace(ctx, it, R);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      var realization = e.hasClass('k-implements');
      if (z >= 0.3 && !realization) {
        ctx.strokeStyle = rgba(l.color, l.op * 0.95);
        ctx.lineWidth = Math.max(1.2, l.w * 0.8);
        ctx.beginPath();
        chevrons(ctx, it, l.tube * 0.3, R);
        ctx.stroke();
      }
      // The arrowhead, from where the line ends to the tip at the box.
      var q = it.path.pts, end = q[q.length - 1], tip = it.path.tip;
      if (tip && e.pstyle('target-arrow-shape').value !== 'none') {
        var ax = tip.x - end.x, ay = tip.y - end.y, al = Math.sqrt(ax * ax + ay * ay);
        if (al > 0.5) {
          var hw = Math.max(al * 0.55, l.tube * 0.55), nx = -ay / al, ny = ax / al;
          ctx.fillStyle = realization ? theme.bgLabel : rgba(l.arrow, l.op * 0.9);
          ctx.beginPath();
          ctx.moveTo(tip.x, tip.y);
          ctx.lineTo(end.x + nx * hw, end.y + ny * hw);
          ctx.lineTo(end.x - nx * hw, end.y - ny * hw);
          ctx.closePath();
          ctx.fill();
          if (realization) {
            // UML realization: a hollow triangle, outlined solid.
            ctx.strokeStyle = rgba(l.arrow, l.op * 0.95);
            ctx.lineWidth = Math.max(1.2, l.w * 0.9);
            ctx.stroke();
          }
        }
      }
      if (l.stubTo && z >= 0.3) {
        var p = it.path.tip || end, prev = q[q.length - 1], dx = p.x - prev.x, dy = p.y - prev.y;
        var horizontal = Math.abs(dx) >= Math.abs(dy);
        ctx.fillStyle = rgba(l.color, l.op * 0.95);
        ctx.font = '600 9px system-ui, sans-serif';
        ctx.textBaseline = 'middle';
        ctx.textAlign = horizontal ? (dx >= 0 ? 'left' : 'right') : 'center';
        var tx = p.x + (horizontal ? (dx >= 0 ? 4 : -4) : 0), ty = p.y + (horizontal ? 0 : (dy >= 0 ? 8 : -8));
        // A label that would overlap one already drawn is left out: the stub still
        // shows, and selecting its box draws the line in full.
        var tw = ctx.measureText(l.stubTo).width;
        var box = { l: horizontal ? (dx >= 0 ? tx : tx - tw) : tx - tw / 2, t: ty - 6, w: tw, h: 12 };
        var hit = stubLabels.some(function (o) { return box.l < o.l + o.w && o.l < box.l + box.w && box.t < o.t + o.h && o.t < box.t + box.h; });
        if (!hit) {
          stubLabels.push(box);
          ctx.fillText(l.stubTo, tx, ty);
        }
      }
    }
    // The fills of the boxes that hold boxes, outermost first, so the lines
    // drawn after them show on top. Their border and name stay with the graph.
    function containerFill(n) { return n.hasClass('typeBox') ? 0.18 : 1; }
    function containers(ctx) {
      var list = [];
      cy.nodes(':parent').forEach(function (n) {
        if (!n.visible()) return;
        var op = n.effectiveOpacity() * containerFill(n);
        if (op <= 0.001) return;
        list.push({ n: n, depth: n.ancestors().length, op: op });
      });
      list.sort(function (a, b) { return a.depth - b.depth; });
      list.forEach(function (c) {
        var bw = c.n.pstyle('border-width').pfValue || 0;
        var bb = c.n.boundingBox({ includeLabels: false, includeOverlays: false });
        var x = bb.x1 + bw / 2, y = bb.y1 + bw / 2, w = bb.w - bw, h = bb.h - bw;
        if (!(w > 0 && h > 0)) return;
        var r = Math.min(w / 4, h / 4, 8);
        var rgb = c.n.pstyle('background-color').value;
        ctx.globalAlpha = c.op;
        ctx.fillStyle = 'rgb(' + rgb.join(',') + ')';
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.arcTo(x + w, y, x + w, y + h, r);
        ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r);
        ctx.arcTo(x, y, x + w, y, r);
        ctx.closePath();
        ctx.fill();
      });
      ctx.globalAlpha = 1;
    }
    var stubLabels = [];
    function paint(ctx, z) {
      stubLabels = [];
      containers(ctx);
      var theme = THEMES[state.theme];
      var list = items();
      // Receding lines first, lifted ones last; per tier the tubes, then what sits in them.
      var low = [], mid = [], top = [];
      list.forEach(function (it) {
        var l = look(it);
        if (!l) return;
        var e = it.edge;
        if (e.hasClass('defocus') || e.hasClass('dimmed')) low.push(l);
        else if (e.hasClass('stubHover') || e.hasClass('edgeFocus') || e.hasClass('edgeOut') || e.hasClass('edgeIn') || e.hasClass('revealEdge')) top.push(l);
        else mid.push(l);
      });
      ctx.lineJoin = 'round';
      [low, mid, top].forEach(function (tier) {
        tubes(ctx, tier, z);
        ctx.lineCap = 'round';
        tier.forEach(function (l) { marks(ctx, l, z, theme); });
      });
    }
    function draw() {
      var w = host.clientWidth, h = host.clientHeight, dpr = window.devicePixelRatio || 1;
      var cw = Math.round(w * dpr), ch = Math.round(h * dpr);
      if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
      var ctx = canvas.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, cw, ch);
      var z = cy.zoom(), pan = cy.pan();
      ctx.setTransform(dpr * z, 0, 0, dpr * z, dpr * pan.x, dpr * pan.y);
      paint(ctx, z);
    }
    cy.on('render', draw);
    // Draws the lines into an export: bb is the model box the image covers, scale its pixels per unit.
    function drawInto(ctx, bb, scale) {
      ctx.save();
      ctx.setTransform(scale, 0, 0, scale, -bb.x1 * scale, -bb.y1 * scale);
      paint(ctx, scale);
      ctx.restore();
    }
    // ---- selection flow ----------------------------------------------------
    // While an element is selected, a glowing dot runs along each of its lines in
    // their direction: every incoming line first, then every outgoing one, then
    // again. Its own canvas above the lines, redrawn per frame for those lines
    // only; it stops when nothing is selected, waits while the page is hidden,
    // and never starts when the reader asks for reduced motion.
    var dots = document.createElement('canvas');
    dots.className = 'edgeFlow';
    dots.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:0;';
    host.insertBefore(dots, canvas.nextSibling);
    var reduce = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    var RUN = 1500, REST = 250;
    var flow = null, frame = 0;
    // A path's points with their running lengths, so a fraction maps to a point.
    function measured(pts) {
      var acc = [0];
      for (var k = 1; k < pts.length; k++) acc.push(acc[k - 1] + Math.hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y));
      return { pts: pts, acc: acc, len: acc[acc.length - 1] };
    }
    function pointAt(m, f) {
      var s = m.len * f, k = 1;
      while (k < m.acc.length - 1 && m.acc[k] < s) k++;
      var seg = m.acc[k] - m.acc[k - 1] || 1, t = (s - m.acc[k - 1]) / seg;
      var a = m.pts[k - 1], b = m.pts[k];
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    }
    function pathsFor(eles) {
      var byEdge = {};
      items().forEach(function (it) { if (it.path) byEdge[it.edge.id()] = it; });
      var out = [];
      eles.forEach(function (e) {
        var it = byEdge[e.id()];
        if (!it || !e.visible()) return;
        var pts = it.path.tip ? it.path.pts.concat([it.path.tip]) : it.path.pts;
        var m = measured(pts);
        if (m.len > 1) out.push(m);
      });
      return out;
    }
    function clearDots() {
      var ctx = dots.getContext('2d');
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, dots.width, dots.height);
    }
    function glow(ctx, x, y, color, dpr) {
      var r = 9 * dpr;
      var g = ctx.createRadialGradient(x, y, 0, x, y, r);
      g.addColorStop(0, 'rgba(255,255,255,0.95)');
      g.addColorStop(0.25, color);
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    function tick(now) {
      frame = 0;
      if (!flow) return;
      if (document.hidden) { flow.paused = true; return; }
      if (!flow.t0) flow.t0 = now;
      // The lines move with every relayout or route: re-read them when the drawn geometry changes.
      if (flow.cacheList !== cache.list) { flow.cacheList = items(); flow.inP = pathsFor(flow.inE); flow.outP = pathsFor(flow.outE); }
      var phases = [];
      if (flow.inP.length) phases.push({ paths: flow.inP, color: THEMES[state.theme].warn });
      if (flow.outP.length) phases.push({ paths: flow.outP, color: THEMES[state.theme].selGlow });
      if (!phases.length) { clearDots(); return; }
      var cycle = RUN + REST, t = (now - flow.t0) % (cycle * phases.length);
      var ph = phases[Math.floor(t / cycle)], f = (t % cycle) / RUN;
      var w = host.clientWidth, h = host.clientHeight, dpr = window.devicePixelRatio || 1;
      var cw = Math.round(w * dpr), ch = Math.round(h * dpr);
      if (dots.width !== cw || dots.height !== ch) { dots.width = cw; dots.height = ch; }
      clearDots();
      if (f <= 1) {
        var ctx = dots.getContext('2d'), z = cy.zoom(), pan = cy.pan();
        // Ease in and out, so a dot leaves and arrives gently.
        var e2 = f < 0.5 ? 2 * f * f : 1 - Math.pow(-2 * f + 2, 2) / 2;
        ph.paths.forEach(function (m) {
          var p = pointAt(m, e2);
          var x = (p.x * z + pan.x) * dpr, y = (p.y * z + pan.y) * dpr;
          if (x < -20 || y < -20 || x > cw + 20 || y > ch + 20) return;
          glow(ctx, x, y, ph.color, dpr);
        });
      }
      frame = requestAnimationFrame(tick);
    }
    function stopFlow() {
      flow = null;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      clearDots();
    }
    function startFlow(inE, outE) {
      stopFlow();
      if (reduce && reduce.matches) return;
      if (!inE.length && !outE.length) return;
      flow = { inE: inE, outE: outE, inP: [], outP: [], cacheList: null, t0: 0 };
      frame = requestAnimationFrame(tick);
    }
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && flow && flow.paused && !frame) { flow.paused = false; flow.t0 = 0; frame = requestAnimationFrame(tick); }
    });
    if (reduce && reduce.addEventListener) reduce.addEventListener('change', function () { if (reduce.matches) stopFlow(); });
    return { draw: draw, drawInto: drawInto, startFlow: startFlow, stopFlow: stopFlow };
  })();
  // ---- edge router ---------------------------------------------------------------
  // Curved and orthogonal lines are routed around the boxes: each line leaves its
  // source and enters its target on the side facing the other end, at its own port,
  // and finds the cheapest orthogonal path through the gaps between boxes (length,
  // plus a cost per bend and for running along a channel another line already uses).
  // Lines that still share a channel are then spread apart, so no two lines with
  // different ends run on top of each other. Orthogonal draws the path; curved draws
  // a smooth curve through its bends. Straight lines are not routed.
  var edgeRouter = (function () {
    var MARGIN = 26, STUB = 30, BEND = 46, SHARE = 0.9, LANE = 16, PAD = 10, MAX_NODES = 220, NEAR_COST = 5;
    function rectOf(n) {
      var bb = n.boundingBox({ includeLabels: false, includeOverlays: false });
      return { l: bb.x1, r: bb.x2, t: bb.y1, b: bb.y2, cx: (bb.x1 + bb.x2) / 2, cy: (bb.y1 + bb.y2) / 2, w: bb.w, h: bb.h };
    }
    // The side of a facing b: right/left when there is a horizontal gap, else bottom/top.
    function sideToward(a, b) {
      var gapX = Math.abs(b.cx - a.cx) - (a.w + b.w) / 2;
      var gapY = Math.abs(b.cy - a.cy) - (a.h + b.h) / 2;
      if (gapX >= gapY) return b.cx >= a.cx ? 'r' : 'l';
      return b.cy >= a.cy ? 'b' : 't';
    }
    var NORMAL = { r: { x: 1, y: 0 }, l: { x: -1, y: 0 }, b: { x: 0, y: 1 }, t: { x: 0, y: -1 } };
    function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
    // The coordinate along a side (y on a left or right side, x on a top or bottom one).
    function along(r, side) { return side === 't' || side === 'b' ? r.cx : r.cy; }
    function sideRange(r, side) { return side === 't' || side === 'b' ? [r.l, r.r] : [r.t, r.b]; }
    // Ports. A line whose two boxes face each other with room to spare runs
    // straight across. A leaving end sits at the point of its side nearest the
    // box at the line's other end, where a straight line would leave; the lines
    // arriving on a side share one trunk port at its middle. The ends on one side
    // are then spread a lane apart without crossing: ordered by the direction
    // their other end lies in, so the line to the steepest corner leaves nearest
    // that corner.
    function assignPorts(jobs, obstacles) {
      var place = function (r, side, c) {
        var n = NORMAL[side];
        var p = side === 't' || side === 'b' ? { x: c, y: side === 't' ? r.t : r.b } : { x: side === 'l' ? r.l : r.r, y: c };
        return { port: p, stub: { x: p.x + n.x * STUB, y: p.y + n.y * STUB } };
      };
      jobs.forEach(function (j) {
        j.straight = null;
        var facing = (j.sSide === 'r' && j.tSide === 'l') || (j.sSide === 'l' && j.tSide === 'r') ||
          (j.sSide === 'b' && j.tSide === 't') || (j.sSide === 't' && j.tSide === 'b');
        if (!facing) return;
        var a = sideRange(j.sr, j.sSide), b = sideRange(j.tr, j.tSide);
        var lo = Math.max(a[0], b[0]) + PAD, hi = Math.min(a[1], b[1]) - PAD;
        if (hi < lo) return;
        var c = clamp(along(j.tr, j.tSide), lo, hi);
        var ps = place(j.sr, j.sSide, c).stub, pt = place(j.tr, j.tSide, c).stub;
        // Only when nothing stands between the two.
        if (segClear(ps, pt, obstacles)) j.straight = c;
      });
      var bySide = {};
      jobs.forEach(function (j) {
        [{ jobs: [j], end: 's', box: j.src, r: j.sr, side: j.sSide, far: [j.tr] }, { jobs: [j], end: 't', box: j.tgt, r: j.tr, side: j.tSide, far: [j.sr] }].forEach(function (e) {
          (bySide[e.box + '|' + e.side] = bySide[e.box + '|' + e.side] || []).push(e);
        });
      });
      Object.keys(bySide).forEach(function (key) {
        var list = bySide[key], side = list[0].side, r = list[0].r, n = NORMAL[side];
        var range = sideRange(r, side), lo = range[0] + PAD, hi = range[1] - PAD;
        // Lines arriving on one side flow the same way, into one trunk: they share
        // one port and run together, so a box many lines use takes them as one.
        // A straight line keeps its own end.
        var ends = list.filter(function (e) { return e.end === 's' || e.jobs[0].straight !== null; });
        var arriving = list.filter(function (e) { return e.end === 't' && e.jobs[0].straight === null; });
        if (arriving.length) {
          ends.push({ end: 't', jobs: arriving.map(function (e) { return e.jobs[0]; }), far: arriving.map(function (e) { return e.far[0]; }), trunk: true });
        }
        ends.forEach(function (e) {
          var slope = 0, want = 0;
          e.far.forEach(function (o) {
            var reach = Math.max(1, (o.cx - r.cx) * n.x + (o.cy - r.cy) * n.y);
            slope += (along(o, side) - along(r, side)) / reach;
            want += clamp(along(o, side), lo, hi);
          });
          e.slope = slope / e.far.length;
          e.want = e.trunk ? clamp(along(r, side), lo, hi) : e.jobs[0].straight !== null ? e.jobs[0].straight : want / e.far.length;
        });
        ends.sort(function (a, b) { return a.slope - b.slope || a.want - b.want; });
        var gap = ends.length > 1 ? Math.min(LANE, (hi - lo) / (ends.length - 1)) : 0;
        // Forward: each end at its wish or a lane past the one before; back: within the side.
        ends.forEach(function (e, k) { e.at = k ? Math.max(e.want, ends[k - 1].at + gap) : e.want; });
        for (var k = ends.length - 1; k >= 0; k--) ends[k].at = Math.min(ends[k].at, k < ends.length - 1 ? ends[k + 1].at - gap : hi);
        ends.forEach(function (e) {
          e.at = clamp(e.at, lo, hi);
          var p = place(r, side, e.at);
          e.jobs.forEach(function (j) {
            if (e.end === 's') { j.sPort = p.port; j.sStub = p.stub; } else { j.tPort = p.port; j.tStub = p.stub; }
          });
        });
      });
    }
    function uniqSorted(a) {
      a.sort(function (x, y) { return x - y; });
      var out = [];
      a.forEach(function (v) { if (!out.length || Math.abs(out[out.length - 1] - v) > 0.5) out.push(v); });
      return out;
    }
    // The routing grid: every box's inflated edges, every stub, and the middle of every gap.
    function buildGrid(obstacles, jobs) {
      var xs = [], ys = [];
      obstacles.forEach(function (o) { xs.push(o.l - MARGIN, o.r + MARGIN); ys.push(o.t - MARGIN, o.b + MARGIN); });
      jobs.forEach(function (j) { xs.push(j.sStub.x, j.tStub.x); ys.push(j.sStub.y, j.tStub.y); });
      xs = uniqSorted(xs); ys = uniqSorted(ys);
      var mx = [], my = [], i;
      for (i = 1; i < xs.length; i++) if (xs[i] - xs[i - 1] > 2 * LANE) mx.push((xs[i] + xs[i - 1]) / 2);
      for (i = 1; i < ys.length; i++) if (ys[i] - ys[i - 1] > 2 * LANE) my.push((ys[i] + ys[i - 1]) / 2);
      xs = uniqSorted(xs.concat(mx)); ys = uniqSorted(ys.concat(my));
      var W = xs.length, H = ys.length;
      // 2 = through a box, 1 = through the clearance around one (allowed, at a cost), 0 = free.
      var inside = function (x, y) {
        var level = 0;
        for (var k = 0; k < obstacles.length; k++) {
          var o = obstacles[k];
          if (x > o.l - 2 && x < o.r + 2 && y > o.t - 2 && y < o.b + 2) return 2;
          if (x > o.l - MARGIN + 0.5 && x < o.r + MARGIN - 0.5 && y > o.t - MARGIN + 0.5 && y < o.b + MARGIN - 0.5) level = 1;
        }
        return level;
      };
      var blocked = new Uint8Array(W * H);
      var blockR = new Uint8Array(W * H), blockD = new Uint8Array(W * H);
      for (var yi = 0; yi < H; yi++) {
        for (var xi = 0; xi < W; xi++) {
          var id = yi * W + xi;
          blocked[id] = inside(xs[xi], ys[yi]);
          if (xi + 1 < W) blockR[id] = inside((xs[xi] + xs[xi + 1]) / 2, ys[yi]);
          if (yi + 1 < H) blockD[id] = inside(xs[xi], (ys[yi] + ys[yi + 1]) / 2);
        }
      }
      var xIndex = {}, yIndex = {};
      xs.forEach(function (v, k) { xIndex[Math.round(v * 2)] = k; });
      ys.forEach(function (v, k) { yIndex[Math.round(v * 2)] = k; });
      return { xs: xs, ys: ys, W: W, H: H, blocked: blocked, blockR: blockR, blockD: blockD, xIndex: xIndex, yIndex: yIndex, usage: new Map() };
    }
    function nearestIndex(arr, v) {
      var best = 0;
      for (var k = 1; k < arr.length; k++) if (Math.abs(arr[k] - v) < Math.abs(arr[best] - v)) best = k;
      return best;
    }
    // A binary heap of [cost, state].
    function Heap() { this.a = []; }
    Heap.prototype.push = function (c, s) {
      var a = this.a; a.push([c, s]);
      var i = a.length - 1;
      while (i > 0) { var p = (i - 1) >> 1; if (a[p][0] <= a[i][0]) break; var t = a[p]; a[p] = a[i]; a[i] = t; i = p; }
    };
    Heap.prototype.pop = function () {
      var a = this.a, top = a[0], last = a.pop();
      if (a.length) {
        a[0] = last;
        var i = 0;
        for (;;) {
          var l = 2 * i + 1, r = l + 1, m = i;
          if (l < a.length && a[l][0] < a[m][0]) m = l;
          if (r < a.length && a[r][0] < a[m][0]) m = r;
          if (m === i) break;
          var t = a[m]; a[m] = a[i]; a[i] = t; i = m;
        }
      }
      return top;
    };
    var DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
    function dirOfSide(side) { return side === 'r' ? 0 : side === 'b' ? 1 : side === 'l' ? 2 : 3; }
    // The cheapest orthogonal path from the source stub to the target stub.
    function search(g, j) {
      var sx = nearestIndex(g.xs, j.sStub.x), sy = nearestIndex(g.ys, j.sStub.y);
      var tx = nearestIndex(g.xs, j.tStub.x), ty = nearestIndex(g.ys, j.tStub.y);
      var W = g.W, N = W * g.H;
      // One set of arrays per grid, reused by every line: a state counts only when
      // stamped by this search, so nothing is cleared between searches.
      if (!g.best) { g.best = new Float64Array(N * 4); g.from = new Int32Array(N * 4); g.seen = new Uint32Array(N * 4); g.run = 0; }
      var run = ++g.run, seen = g.seen, best = g.best, from = g.from;
      var costOf = function (st) { return seen[st] === run ? best[st] : Infinity; };
      var heap = new Heap();
      var startDir = dirOfSide(j.sSide), endDir = (dirOfSide(j.tSide) + 2) % 4;
      var s0 = (sy * W + sx) * 4 + startDir;
      best[s0] = 0; from[s0] = -1; seen[s0] = run;
      var h = function (xi, yi) { return Math.abs(g.xs[xi] - g.xs[tx]) + Math.abs(g.ys[yi] - g.ys[ty]); };
      heap.push(h(sx, sy), s0);
      var goal = -1, guard = 0;
      while (heap.a.length && guard++ < 400000) {
        var top = heap.pop(), st = top[1];
        var cell = st >> 2, dir = st & 3, xi = cell % W, yi = (cell - xi) / W;
        var cost = costOf(st);
        if (top[0] > cost + h(xi, yi) + 0.001) continue;
        if (xi === tx && yi === ty) { goal = st; break; }
        for (var d = 0; d < 4; d++) {
          if (d === (dir + 2) % 4) continue;
          var nx = xi + DX[d], ny = yi + DY[d];
          if (nx < 0 || ny < 0 || nx >= W || ny >= g.H) continue;
          var ncell = ny * W + nx;
          var isEnd = nx === tx && ny === ty;
          if (g.blocked[ncell] === 2 && !isEnd) continue;
          var seg = d === 0 ? g.blockR[cell] : d === 2 ? g.blockR[ncell] : d === 1 ? g.blockD[cell] : g.blockD[ncell];
          if (seg === 2) continue;
          var len = Math.abs(g.xs[nx] - g.xs[xi]) + Math.abs(g.ys[ny] - g.ys[yi]);
          if (seg === 1 || g.blocked[ncell] === 1) len *= NEAR_COST;
          // A grid edge's number: its lower cell, twice, plus one when it runs down.
          var used = g.usage.get(Math.min(cell, ncell) * 2 + (d & 1));
          var share = 0;
          if (used) used.forEach(function (u) { if (u !== j.tgt && u !== j.src) share++; });
          var c = cost + len * (1 + SHARE * Math.min(share, 3)) + (d !== dir ? BEND : 0);
          if (isEnd && d !== endDir) c += BEND;
          var ns = ncell * 4 + d;
          if (c < costOf(ns)) { best[ns] = c; from[ns] = st; seen[ns] = run; heap.push(c + h(nx, ny), ns); }
        }
      }
      if (goal < 0) return null;
      var cells = [];
      for (var s = goal; s >= 0; s = from[s]) cells.push(s >> 2);
      cells.reverse();
      for (var k = 1; k < cells.length; k++) {
        var a = cells[k - 1], b = cells[k];
        // A stubbed line is drawn in full only on demand: it takes no channel space.
        if (j.busy) break;
        var ukey = Math.min(a, b) * 2 + (Math.abs(a - b) === W ? 1 : 0);
        if (!g.usage.has(ukey)) g.usage.set(ukey, new Set());
        g.usage.get(ukey).add(j.tgt);
      }
      return cells.map(function (c) { var x = c % W; return { x: g.xs[x], y: g.ys[(c - x) / W] }; });
    }
    function simplify(pts) {
      var out = [];
      pts.forEach(function (p) {
        if (out.length && Math.abs(out[out.length - 1].x - p.x) < 0.01 && Math.abs(out[out.length - 1].y - p.y) < 0.01) return;
        out.push({ x: p.x, y: p.y });
        while (out.length >= 3) {
          var a = out[out.length - 3], b = out[out.length - 2], c = out[out.length - 1];
          var col = (Math.abs(a.x - b.x) < 0.01 && Math.abs(b.x - c.x) < 0.01) || (Math.abs(a.y - b.y) < 0.01 && Math.abs(b.y - c.y) < 0.01);
          if (!col) break;
          out.splice(out.length - 2, 1);
        }
      });
      return out;
    }
    // Lines whose runs lie on the same channel line and overlap are spread across it.
    // Runs that end at the same box from the same direction may stay together.
    function nudge(routes, obstacles) {
      ['v', 'h'].forEach(function (axis) {
        var runs = [];
        routes.forEach(function (r, ri) {
          var p = r.pts;
          for (var k = 2; k < p.length - 1; k++) {
            var a = p[k - 1], b = p[k];
            var vertical = Math.abs(a.x - b.x) < 0.01;
            if ((axis === 'v') !== vertical) continue;
            var c = vertical ? a.x : a.y;
            var lo = vertical ? Math.min(a.y, b.y) : Math.min(a.x, b.x), hi = vertical ? Math.max(a.y, b.y) : Math.max(a.x, b.x);
            runs.push({ ri: ri, k: k, c: c, lo: lo, hi: hi, tgt: r.tgt, other: vertical ? (p[k + 1] ? p[k + 1].x : b.x) : (p[k + 1] ? p[k + 1].y : b.y) });
          }
        });
        var byC = {};
        runs.forEach(function (r) { (byC[Math.round(r.c * 2)] = byC[Math.round(r.c * 2)] || []).push(r); });
        Object.keys(byC).forEach(function (key) {
          var list = byC[key].sort(function (a, b) { return a.lo - b.lo; });
          // Clusters of overlapping runs.
          var clusters = [], cur = null, curHi = -Infinity;
          list.forEach(function (r) {
            if (cur && r.lo < curHi - 1) { cur.push(r); curHi = Math.max(curHi, r.hi); }
            else { cur = [r]; clusters.push(cur); curHi = r.hi; }
          });
          clusters.forEach(function (cl) {
            if (cl.length < 2) return;
            var lanes = {};
            cl.forEach(function (r) { (lanes[r.tgt] = lanes[r.tgt] || []).push(r); });
            var keys = Object.keys(lanes).sort(function (a, b) { return lanes[a][0].other - lanes[b][0].other; });
            if (keys.length < 2) return;
            // One lane apart, or closer when the boxes beside the channel leave less room.
            var c0 = cl[0].c, lo = Infinity, hi = -Infinity, room = Infinity;
            cl.forEach(function (r) { lo = Math.min(lo, r.lo); hi = Math.max(hi, r.hi); });
            obstacles.forEach(function (o) {
              var a = axis === 'v' ? o.t : o.l, b = axis === 'v' ? o.b : o.r;
              if (b <= lo || a >= hi) return;
              var near = axis === 'v' ? o.l : o.t, far = axis === 'v' ? o.r : o.b;
              if (far <= c0) room = Math.min(room, c0 - far);
              else if (near >= c0) room = Math.min(room, near - c0);
            });
            var lane = Math.min(LANE, Math.max(5, 2 * (room - 7) / (keys.length - 1)));
            keys.forEach(function (lk, idx) {
              var off = (idx - (keys.length - 1) / 2) * lane;
              lanes[lk].forEach(function (r) {
                var p = routes[r.ri].pts;
                if (axis === 'v') { p[r.k - 1].x += off; p[r.k].x += off; }
                else { p[r.k - 1].y += off; p[r.k].y += off; }
              });
            });
          });
        });
      });
    }
    // ---- curved: a smooth curve through the routed path ------------------------
    // A box's clearance (CLEAR) is kept free where there is room; a narrow gap
    // between two boxes may still be passed, closer (HARD), at a cost (NEAR), so
    // a line takes the gap instead of a long way round the whole column.
    var CLEAR = 16, HARD = 5, NEAR = 2.5;
    function segClear(a, b, obstacles, pad) {
      var P = pad === undefined ? CLEAR : pad;
      for (var k = 0; k < obstacles.length; k++) {
        var o = obstacles[k];
        var r = { l: o.l - P, r: o.r + P, t: o.t - P, b: o.b + P };
        // Liang-Barsky clip of the segment against the rectangle.
        var t0 = 0, t1 = 1, dx = b.x - a.x, dy = b.y - a.y;
        var p = [-dx, dx, -dy, dy], q = [a.x - r.l, r.r - a.x, a.y - r.t, r.b - a.y];
        var hit = true;
        for (var i = 0; i < 4; i++) {
          if (Math.abs(p[i]) < 1e-9) { if (q[i] < 0) { hit = false; break; } continue; }
          var t = q[i] / p[i];
          if (p[i] < 0) { if (t > t1) { hit = false; break; } if (t > t0) t0 = t; }
          else { if (t < t0) { hit = false; break; } if (t < t1) t1 = t; }
        }
        if (hit && t1 - t0 > 1e-6) return false;
      }
      return true;
    }
    function inAny(p, obstacles, pad) {
      for (var k = 0; k < obstacles.length; k++) {
        var o = obstacles[k];
        if (p.x > o.l - pad && p.x < o.r + pad && p.y > o.t - pad && p.y < o.b + pad) return true;
      }
      return false;
    }
    // Centripetal Catmull-Rom through the waypoints, sampled.
    function spline(w) {
      var out = [w[0]];
      for (var i = 0; i < w.length - 1; i++) {
        var p0 = w[i - 1] || { x: 2 * w[0].x - w[1].x, y: 2 * w[0].y - w[1].y };
        var p1 = w[i], p2 = w[i + 1];
        var p3 = w[i + 2] || { x: 2 * w[w.length - 1].x - w[w.length - 2].x, y: 2 * w[w.length - 1].y - w[w.length - 2].y };
        var d = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        var n = Math.max(2, Math.ceil(d / 14));
        var t01 = Math.pow(Math.hypot(p1.x - p0.x, p1.y - p0.y), 0.5) || 1;
        var t12 = Math.pow(d, 0.5) || 1;
        var t23 = Math.pow(Math.hypot(p3.x - p2.x, p3.y - p2.y), 0.5) || 1;
        var m1x = (p2.x - p1.x + t12 * ((p1.x - p0.x) / t01 - (p2.x - p0.x) / (t01 + t12)));
        var m1y = (p2.y - p1.y + t12 * ((p1.y - p0.y) / t01 - (p2.y - p0.y) / (t01 + t12)));
        var m2x = (p2.x - p1.x + t12 * ((p3.x - p2.x) / t23 - (p3.x - p1.x) / (t12 + t23)));
        var m2y = (p2.y - p1.y + t12 * ((p3.y - p2.y) / t23 - (p3.y - p1.y) / (t12 + t23)));
        for (var s = 1; s <= n; s++) {
          var t = s / n, t2 = t * t, t3 = t2 * t;
          var h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t, h01 = -2 * t3 + 3 * t2, h11 = t3 - t2;
          out.push({ x: h00 * p1.x + h10 * m1x + h01 * p2.x + h11 * m2x, y: h00 * p1.y + h10 * m1y + h01 * p2.y + h11 * m2y, leg: i });
        }
      }
      return out;
    }
    // Curved lines take the shortest way around the boxes: a visibility graph over
    // the corners of every box (with clearance), searched per line, then a smooth
    // curve through the corners it passes. A corner several lines pass is taken a
    // little wider by each, so curves keep their distance instead of stacking.
    var CORNER = 28, SPREAD = 7, CORNER_STEPS = [CORNER, 18, 10];
    function cornerGraph(obstacles) {
      var nodes = [];
      obstacles.forEach(function (o) {
        [[-1, -1], [1, -1], [1, 1], [-1, 1]].forEach(function (d) {
          // As far out as the neighbouring boxes leave room for.
          for (var i = 0; i < CORNER_STEPS.length; i++) {
            var off = CORNER_STEPS[i];
            var p = { x: (d[0] < 0 ? o.l : o.r) + d[0] * off, y: (d[1] < 0 ? o.t : o.b) + d[1] * off, dx: d[0], dy: d[1], uses: 0 };
            if (!inAny(p, obstacles, HARD)) { nodes.push(p); break; }
          }
        });
      });
      var vis = nodes.map(function () { return []; });
      for (var a = 0; a < nodes.length; a++) {
        for (var b = a + 1; b < nodes.length; b++) {
          var d = linkCost(nodes[a], nodes[b], obstacles);
          if (d >= 0) { vis[a].push([b, d]); vis[b].push([a, d]); }
        }
      }
      return { nodes: nodes, vis: vis };
    }
    // The cost of a straight leg: its length, more where it passes a box closer
    // than its clearance; -1 where it would touch one.
    function linkCost(a, b, obstacles) {
      if (!segClear(a, b, obstacles, HARD)) return -1;
      var d = Math.hypot(a.x - b.x, a.y - b.y);
      return segClear(a, b, obstacles) ? d : d * NEAR;
    }
    function anyAngle(cg, from, to, obstacles) {
      if (segClear(from, to, obstacles)) return [];
      var N = cg.nodes.length, S = N, T = N + 1;
      var dist = new Float64Array(N + 2).fill(Infinity), prev = new Int32Array(N + 2).fill(-1), done = new Uint8Array(N + 2);
      var startLinks = [], endLinks = [];
      cg.nodes.forEach(function (p, k) {
        var ds = linkCost(from, p, obstacles), dt = linkCost(p, to, obstacles);
        if (ds >= 0) startLinks.push([k, ds]);
        if (dt >= 0) endLinks.push([k, dt]);
      });
      var endOf = {};
      endLinks.forEach(function (l) { endOf[l[0]] = l[1]; });
      var heap = new Heap();
      dist[S] = 0; heap.push(0, S);
      // Straight across, passing close: allowed at its cost, against the way round.
      var direct = linkCost(from, to, obstacles);
      if (direct >= 0) { dist[T] = direct; prev[T] = S; heap.push(direct, T); }
      while (heap.a.length) {
        var top = heap.pop(), u = top[1];
        if (done[u]) continue;
        done[u] = 1;
        if (u === T) break;
        var links = u === S ? startLinks : cg.vis[u];
        for (var i = 0; i < links.length; i++) {
          var v = links[i][0], c = dist[u] + links[i][1] + (cg.nodes[v].uses * SPREAD);
          if (c < dist[v]) { dist[v] = c; prev[v] = u; heap.push(c, v); }
        }
        if (u !== S && endOf[u] !== undefined && dist[u] + endOf[u] < dist[T]) { dist[T] = dist[u] + endOf[u]; prev[T] = u; heap.push(dist[T], T); }
      }
      if (prev[T] < 0) return null;
      var path = [];
      for (var x = prev[T]; x !== S && x >= 0; x = prev[x]) path.push(x);
      path.reverse();
      return path.map(function (k) {
        var p = cg.nodes[k], off = p.uses * SPREAD;
        p.uses++;
        return { x: p.x + p.dx * off, y: p.y + p.dy * off };
      });
    }
    function curveRoute(j, cg, obstacles) {
      var mid = anyAngle(cg, j.sStub, j.tStub, obstacles);
      var w = [j.sPort, j.sStub].concat(mid || [], [j.tStub, j.tPort]);
      var sm = spline(w);
      for (var s = 1; s < sm.length - 1; s++) {
        // A curve that swings into a box falls back to the straight legs through the same corners.
        if (inAny(sm[s], obstacles, 1)) return w;
      }
      return sm;
    }
    // From the routed (and spread) polyline: keep only the waypoints a straight
    // line cannot skip without touching a box, then curve through them. Where the
    // curve cuts a box's corner, the skipped route points come back in.
    function curvePath(pts, obstacles) {
      if (pts.length < 3) return pts;
      var n = pts.length, keep = [0, 1];
      var i = 1;
      while (i < n - 2) {
        var j = n - 2;
        while (j > i + 1 && !segClear(pts[i], pts[j], obstacles)) j--;
        keep.push(j);
        i = j;
      }
      if (keep[keep.length - 1] !== n - 2) keep.push(n - 2);
      keep.push(n - 1);
      keep = keep.filter(function (v, k) { return k === 0 || v !== keep[k - 1]; });
      for (var round = 0; round < 4; round++) {
        var w = keep.map(function (k) { return pts[k]; });
        var sm = spline(w);
        var bad = -1;
        // The kept leg the first sample inside a box falls on.
        for (var s = 1; s < sm.length - 1; s++) {
          if (inAny(sm[s], obstacles, 2)) { bad = sm[s].leg; break; }
        }
        if (bad < 0) return sm;
        var a = keep[bad], b = keep[Math.min(bad + 1, keep.length - 1)];
        if (b - a < 2) return pts;
        keep.splice(bad + 1, 0, Math.floor((a + b) / 2));
      }
      return pts;
    }
    function apply() {
      var mode = state.lineStyle;
      var busy = busyTargets();
      cy.batch(function () { cy.edges().forEach(function (e) { e.toggleClass('busy', !!busy[e.target().id()]); }); });
      var edges = cy.edges().filter(function (e) { return e.visible() && e.source().id() !== e.target().id(); });
      var leaves = cy.nodes().filter(function (n) { return n.visible(); });
      if (mode === 'straight' || leaves.length > MAX_NODES) {
        cy.batch(function () { edges.forEach(function (e) { e.removeStyle(); }); });
        return;
      }
      var rects = {};
      leaves.forEach(function (n) { rects[n.id()] = rectOf(n); });
      var jobs = [];
      edges.forEach(function (e) {
        var sr = rects[e.source().id()], tr = rects[e.target().id()];
        if (!sr || !tr) return;
        jobs.push({ edge: e, src: e.source().id(), tgt: e.target().id(), sr: sr, tr: tr, sSide: sideToward(sr, tr), tSide: sideToward(tr, sr), busy: !!busy[e.target().id()] });
      });
      // Obstacles: every box except compound boxes, which lines may enter.
      var obstacles = [];
      leaves.forEach(function (n) { if (!n.isParent()) obstacles.push(rects[n.id()]); });
      // A side whose way out runs straight into a neighbouring box (a tight stack)
      // gives way to the other side facing the far end.
      var blockedOut = function (r, side) {
        var n = NORMAL[side];
        var p = side === 'l' || side === 'r' ? { x: side === 'l' ? r.l : r.r, y: r.cy } : { x: r.cx, y: side === 't' ? r.t : r.b };
        var q = { x: p.x + n.x * (STUB + 2), y: p.y + n.y * (STUB + 2) };
        return obstacles.some(function (o) { return o !== r && q.x > o.l - 3 && q.x < o.r + 3 && q.y > o.t - 3 && q.y < o.b + 3; });
      };
      var otherSide = function (a, b, side) {
        if (side === 'l' || side === 'r') return b.cy >= a.cy ? 'b' : 't';
        return b.cx >= a.cx ? 'r' : 'l';
      };
      jobs.forEach(function (j) {
        if (blockedOut(j.sr, j.sSide)) j.sSide = otherSide(j.sr, j.tr, j.sSide);
        if (blockedOut(j.tr, j.tSide)) j.tSide = otherSide(j.tr, j.sr, j.tSide);
      });
      assignPorts(jobs, obstacles);
      var g = buildGrid(obstacles, jobs);
      jobs.sort(function (a, b) {
        return (Math.abs(a.sPort.x - a.tPort.x) + Math.abs(a.sPort.y - a.tPort.y)) - (Math.abs(b.sPort.x - b.tPort.x) + Math.abs(b.sPort.y - b.tPort.y));
      });
      var routes = [];
      jobs.forEach(function (j) {
        var mid = search(g, j);
        var pts = mid ? [j.sPort].concat(mid, [j.tPort]) : [j.sPort, j.sStub, j.tStub, j.tPort];
        // The search snaps to the grid: keep the stubs straight out of their ports.
        pts = simplify(pts);
        routes.push({ job: j, tgt: j.tgt, pts: pts });
      });
      nudge(routes.filter(function (r) { return !r.job.busy; }), obstacles);
      if (mode === 'bezier') {
        var cg = cornerGraph(obstacles);
        routes.forEach(function (r) { r.pts = curveRoute(r.job, cg, obstacles); });
      }
      cy.batch(function () {
        routes.forEach(function (r) {
          var j = r.job, p = r.pts, e = j.edge;
          var s = j.sPort, t = j.tPort;
          var vx = t.x - s.x, vy = t.y - s.y, l2 = vx * vx + vy * vy;
          if (l2 < 1) { e.removeStyle(); return; }
          var l = Math.sqrt(l2), nx = -vy / l, ny = vx / l;
          var ws = [], ds = [];
          for (var k = 1; k < p.length - 1; k++) {
            var dx = p[k].x - s.x, dy = p[k].y - s.y;
            ws.push(((dx * vx + dy * vy) / l2).toFixed(4));
            ds.push((dx * nx + dy * ny).toFixed(2));
          }
          if (!ws.length) { ws.push('0.5'); ds.push('0'); }
          var srcC = e.source().position(), tgtC = e.target().position();
          var st = {
            'edge-distances': 'endpoints',
            'source-endpoint': (s.x - srcC.x).toFixed(2) + 'px ' + (s.y - srcC.y).toFixed(2) + 'px',
            'target-endpoint': (t.x - tgtC.x).toFixed(2) + 'px ' + (t.y - tgtC.y).toFixed(2) + 'px',
          };
          // Orthogonal draws the route itself; curved draws the sampled curve through it.
          st['curve-style'] = 'segments';
          st['segment-weights'] = ws.join(' ');
          st['segment-distances'] = ds.join(' ');
          e.style(st);
        });
      });
    }
    var timer = null;
    function schedule() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () { timer = null; apply(); }, 30);
    }
    return { apply: apply, schedule: schedule };
  })();
  edgeRouter.schedule();
  var pinnedProxy = null;
  // ---- fit to view ------------------------------------------------------------
  // Fits the design into the part of the canvas the floating chrome leaves free:
  // below the toolbar and view hint, above the legend. Until the reader pans or
  // zooms, a canvas that changes size (an embedding frame settling, the panel
  // opening) fits again.
  var autoFit = false, fitting = false;
  function freeArea() {
    var host = cy.container();
    if (!host || !host.getBoundingClientRect) return { w: cy.width(), h: cy.height(), top: 0, bottom: 0 };
    var hr = host.getBoundingClientRect();
    var top = 0, bottom = 0;
    var below = function (id) {
      var el = document.getElementById(id);
      if (!el || !el.getBoundingClientRect) return;
      var r = el.getBoundingClientRect();
      if (r.height > 0 && r.bottom > hr.top && r.top < hr.top + hr.height / 2) top = Math.max(top, r.bottom - hr.top);
    };
    below('hdr');
    below('viewHint');
    var lg = document.getElementById('legend');
    if (lg && lg.getBoundingClientRect) {
      var lr = lg.getBoundingClientRect();
      if (lr.height > 0 && lr.top < hr.bottom && lr.bottom > hr.top + hr.height / 2) bottom = hr.bottom - lr.top;
    }
    return { w: hr.width, h: hr.height, top: top, bottom: bottom };
  }
  function fitView(pad) {
    pad = pad === undefined ? 40 : pad;
    cy.resize();
    var eles = cy.elements(':visible');
    if (!eles.length) return;
    var a = inBrowser ? freeArea() : { w: cy.width(), h: cy.height(), top: 0, bottom: 0 };
    var x0 = pad, y0 = a.top + pad * 0.5, aw = a.w - pad * 2, ah = a.h - a.bottom - y0 - pad * 0.5;
    fitting = true;
    try {
      // Too little room left by the chrome: fit to the whole canvas instead.
      if (aw < 80 || ah < 80) { cy.fit(eles, pad); return; }
      var bb = eles.boundingBox();
      var z = Math.max(cy.minZoom(), Math.min(cy.maxZoom(), Math.min(aw / (bb.w || 1), ah / (bb.h || 1))));
      cy.viewport({ zoom: z, pan: { x: x0 + (aw - bb.w * z) / 2 - bb.x1 * z, y: y0 + (ah - bb.h * z) / 2 - bb.y1 * z } });
    } finally {
      fitting = false;
      autoFit = true;
    }
  }
  cy.on('pan zoom', function () { if (!fitting) autoFit = false; });
  if (inBrowser && typeof ResizeObserver !== 'undefined' && cy.container()) {
    var fitTimer = null;
    new ResizeObserver(function () {
      if (!autoFit) return;
      if (fitTimer) clearTimeout(fitTimer);
      fitTimer = setTimeout(function () { fitTimer = null; if (autoFit) fitView(); }, 80);
    }).observe(cy.container());
  }
  positionView(true);
  renderCrumbs();
  renderViewHint();

  // NOTE: lift autolock globally instead of lock-juggling per node — with
  // autolock on, n.locked() is true for EVERY node, so restoring it would
  // set individual locks that survive rearrange mode (frozen tiles that no
  // longer follow their dragged parent).
  function applySavedPositions() {
    var pos = (saved.positionsByView || {})[viewKey()] || {};
    var wasAuto = cy.autolock();
    if (wasAuto) cy.autolock(false);
    cy.nodes().forEach(function (n) {
      if (!n.isParent() && pos[n.id()]) n.position(pos[n.id()]);
    });
    if (wasAuto) cy.autolock(true);
  }
  function harvestPositions() {
    var all = saved.positionsByView || {};
    var pos = all[viewKey()] || {};
    cy.nodes().forEach(function (n) { if (!n.isParent()) pos[n.id()] = { x: n.position('x'), y: n.position('y') }; });
    all[viewKey()] = pos;
    saved.positionsByView = all;
    persist();
  }
  // Cytoscape's built-in layouts for the component view (self-contained — no
  // layout extension). Force is seeded from the layered positions so it
  // untangles crossings deterministically instead of reshuffling each rebuild.
  // Only Force (cose) is a native cytoscape layout now — Concentric and Grid are
  // computed as size-aware presets in buildElements. Cose is tuned to account for
  // the large box sizes (nodeDimensionsIncludeLabels + high repulsion/overlap and
  // long ideal edges) so nodes spread out instead of clumping and overlapping.
  function nativeLayoutOptions() {
    return {
      name: 'cose', animate: false, randomize: false, padding: 60,
      nodeDimensionsIncludeLabels: true,
      nodeRepulsion: function () { return 400000; },
      nodeOverlap: 80,
      idealEdgeLength: function () { return 200; },
      edgeElasticity: function () { return 120; },
      gravity: 0.15, componentSpacing: 200, nestingFactor: 1.2,
      numIter: 1500, coolingFactor: 0.96, initialTemp: 240,
    };
  }
  // Post-layout overlap removal: cose is isotropic, so wide-but-short boxes still
  // overlap horizontally even when vertically clear. Separate every overlapping
  // pair along its axis of LEAST overlap (horizontal overlaps resolve
  // horizontally), honouring per-axis gaps — so wide nodes get real horizontal
  // clearance without inflating the (already fine) vertical spacing.
  function resolveOverlaps(gapX, gapY) {
    var arr = cy.nodes().orphans().toArray();
    for (var iter = 0; iter < 80; iter++) {
      var moved = false;
      for (var i = 0; i < arr.length; i++) {
        for (var j = i + 1; j < arr.length; j++) {
          var a = arr[i], b = arr[j];
          var ba = a.boundingBox(), bb = b.boundingBox();
          var dx = (bb.x1 + bb.x2) / 2 - (ba.x1 + ba.x2) / 2;
          var dy = (bb.y1 + bb.y2) / 2 - (ba.y1 + ba.y2) / 2;
          var ox = (ba.w + bb.w) / 2 + gapX - Math.abs(dx);
          var oy = (ba.h + bb.h) / 2 + gapY - Math.abs(dy);
          if (ox > 0 && oy > 0) {
            if (ox <= oy) {
              var sx = (dx === 0 ? (i < j ? -1 : 1) : (dx > 0 ? 1 : -1)) * ox / 2;
              a.position('x', a.position('x') - sx); b.position('x', b.position('x') + sx);
            } else {
              var sy = (dy === 0 ? -1 : (dy > 0 ? 1 : -1)) * oy / 2;
              a.position('y', a.position('y') - sy); b.position('y', b.position('y') + sy);
            }
            moved = true;
          }
        }
      }
      if (!moved) break;
    }
  }
  function runNativeLayout() {
    if (state.layout !== 'force') return; // concentric/grid are presets from buildElements
    var wasAuto = cy.autolock();
    if (wasAuto) cy.autolock(false);
    try {
      cy.layout(nativeLayoutOptions()).run();
      resolveOverlaps(56, 20);
      // Widen the result into landscape (screens are horizontal). Stretching only
      // x, around the centre, after overlap removal never re-introduces overlaps.
      var ns = cy.nodes().orphans();
      if (ns.length > 1) {
        var bb = ns.boundingBox(), cx = (bb.x1 + bb.x2) / 2;
        ns.forEach(function (n) { n.position('x', cx + (n.position('x') - cx) * 1.6); });
      }
    } catch (e) { /* layout unavailable */ }
    if (wasAuto) cy.autolock(true);
  }
  // Position the current view: run the chosen algorithm for a fresh component
  // view (the ERD is pre-anchored by buildElements per strategy), then let any
  // saved manual rearrangement win on top.
  function positionView(fit) {
    var sv = (saved.positionsByView || {})[viewKey()];
    var hasSaved = sv && Object.keys(sv).length > 0;
    if (state.view.kind !== 'types' && state.layout !== 'layered' && !hasSaved) runNativeLayout();
    applySavedPositions();
    if (fit) fitView();
    if (typeof edgeRouter !== 'undefined' && edgeRouter) edgeRouter.schedule();
    applyChangedMarks();
    applyFindingMarks();
    applyHighlight();
  }
  // The node a component shows as in this view: itself, its inner tile, or (when it sits inside a box this
  // view shows closed) the box that holds it; none when the view does not draw it.
  function nodeForComponent(id) {
    var n = cy.getElementById(CN(id));
    if (!n.length) n = cy.getElementById(IN('component', id));
    if (!n.length && compById[id] && state.view.kind !== 'types' && state.view.kind !== 'databases') {
      var holder = childOfScopeContaining(id, state.view);
      if (holder) n = cy.getElementById(anchorNodeId(holder));
    }
    return n;
  }
  // Mark the components the changes under review touch: the node itself, its inner tile, or (when it sits
  // inside a box this view shows closed) the box that holds it, so no change hides behind a drill.
  function applyChangedMarks() {
    if (typeof cy === 'undefined' || !cy) return;
    cy.nodes().removeClass('changedNode');
    Object.keys(changedSet).forEach(function (id) {
      var n = nodeForComponent(id);
      if (n.length) n.addClass('changedNode');
    });
  }
  // Mark each component's highest open finding with a dot: on the node, its inner tile, or the closed box
  // holding it (the highest severity among the components a box holds wins).
  var SEV_RANK = { note: 0, warning: 1, error: 2, critical: 3 };
  function applyFindingMarks() {
    if (typeof cy === 'undefined' || !cy) return;
    cy.nodes().removeClass('sevDot sev-critical sev-error sev-warning sev-note');
    var best = {};
    Object.keys(findingMarkSet).forEach(function (id) {
      var sev = findingMarkSet[id];
      if (!(sev in SEV_RANK)) return;
      var n = nodeForComponent(id);
      if (!n.length) return;
      var key = n.id();
      if (!best[key] || SEV_RANK[sev] > SEV_RANK[best[key].sev]) best[key] = { n: n, sev: sev };
    });
    Object.keys(best).forEach(function (key) { best[key].n.addClass('sevDot sev-' + best[key].sev); });
  }
  function setFindingSeverities(marks) {
    findingMarkSet = {};
    Object.keys(marks || {}).forEach(function (id) { findingMarkSet[id] = marks[id]; });
    applyFindingMarks();
    renderLegend();
  }
  function setChangedComponents(ids) {
    changedSet = {};
    (ids || []).forEach(function (id) { changedSet[id] = true; });
    applyChangedMarks();
    if (changesOnly) setChangesOnly(true);
    applyHighlight();
    renderLegend();
    renderChangesButton();
  }
  // Host highlight (the dev page's "Changes only"): these components, the boxes that hold them and what they
  // hold stay; everything else recedes, and the lines with it. null shows everything again.
  var highlightSet = null;
  function applyHighlight() {
    if (typeof cy === 'undefined' || !cy) return;
    var on = !!highlightSet;
    if (document.body && document.body.classList) { if (on) document.body.classList.add('hlOn'); else document.body.classList.remove('hlOn'); }
    cy.batch(function () {
      cy.nodes().removeClass('hlDim');
      if (!on) return;
      var keep = {};
      Object.keys(highlightSet).forEach(function (id) {
        var n = nodeForComponent(id);
        if (!n.length) return;
        n.forEach(function (x) {
          keep[x.id()] = true;
          x.ancestors().forEach(function (a) { keep[a.id()] = true; });
          x.descendants().forEach(function (d) { keep[d.id()] = true; });
        });
      });
      // A box's opacity carries to what it holds: dim only the outermost box that is not kept.
      cy.nodes().forEach(function (n) {
        var p = n.parent();
        if (!keep[n.id()] && (!p.length || keep[p.id()])) n.addClass('hlDim');
      });
    });
  }
  function setHighlight(ids) {
    if (ids) {
      highlightSet = {};
      ids.forEach(function (id) { highlightSet[id] = true; });
    } else {
      highlightSet = null;
    }
    applyHighlight();
  }
  // "Changes only": the marked components stay, the rest recedes. It turns itself off when no change is marked.
  function setChangesOnly(on) {
    var ids = Object.keys(changedSet);
    changesOnly = !!on && CHANGES_TOGGLE && ids.length > 0;
    if (changesOnly) {
      highlightSet = {};
      ids.forEach(function (id) { highlightSet[id] = true; });
    } else {
      highlightSet = null;
    }
    applyHighlight();
    renderChangesButton();
  }
  function renderChangesButton() {
    var b = document.getElementById('changesBtn');
    if (!b) return;
    var n = Object.keys(changedSet).length;
    if (!CHANGES_TOGGLE || !n) {
      if (changesOnly) { changesOnly = false; highlightSet = null; applyHighlight(); }
      b.style.display = 'none';
      return;
    }
    b.style.display = '';
    if (b.setAttribute) b.setAttribute('aria-pressed', changesOnly ? 'true' : 'false');
    b.title = changesOnly ? 'Show every component again' : 'Dim everything but the components changed since the approval';
    var c = document.getElementById('changesCount');
    if (c) c.textContent = String(n);
  }
  (function () {
    var b = document.getElementById('changesBtn');
    if (!b || !b.addEventListener) return;
    b.addEventListener('click', function () {
      setChangesOnly(!changesOnly);
      if (typeof opts !== 'undefined' && opts && typeof opts.onChangesOnly === 'function') opts.onChangesOnly(changesOnly);
    });
    renderChangesButton();
  })();
  // Copy references: a small bar over the canvas names the selected component or dependsOn line and copies it.
  function copyButton(text, label) {
    if (!REFS || !text) return '';
    return '<button class="flowbtn" data-copy-ref="' + esc(text) + '" title="Copy: ' + esc(text) + '">' + (label || 'copy ref') + '</button>';
  }
  function wireCopyButtons(root) {
    var btns = root.querySelectorAll('[data-copy-ref]');
    for (var i = 0; i < btns.length; i++) {
      (function (b) {
        b.addEventListener('click', function (ev) {
          if (ev && ev.stopPropagation) ev.stopPropagation();
          opts.onCopyRef(b.getAttribute('data-copy-ref'));
          var was = b.getAttribute('data-label') || b.textContent;
          b.setAttribute('data-label', was);
          b.textContent = 'copied';
          setTimeout(function () { b.textContent = was; }, 1200);
        });
      })(btns[i]);
    }
  }
  function showRefBar(text) {
    var bar = document.getElementById('refBar');
    if (!bar) return;
    if (!REFS || !text) { bar.style.display = 'none'; bar.innerHTML = ''; return; }
    bar.innerHTML = '<code>' + esc(text) + '</code>' + copyButton(text);
    bar.style.display = 'flex';
    wireCopyButtons(bar);
  }
  function componentOfNode(n) {
    var raw = n.id();
    if (raw.indexOf('c~') === 0) return compById[raw.slice(2)] ? raw.slice(2) : null;
    if (raw.indexOf('i~component~') === 0) return compById[raw.slice(12)] ? raw.slice(12) : null;
    return null;
  }
  function edgeRef(edge) {
    if (!REFS) return '';
    var k = edge.data('ekind');
    if (k !== 'depends' && k !== 'calls') return '';
    var a = componentOfNode(edge.source()), b = componentOfNode(edge.target());
    return a && b ? REFS.edge(a, b, k === 'calls' ? 'calls' : 'dependsOn') : '';
  }
  function rebuild(fit) {
    pinnedProxy = null;
    // The flow animation holds the focused element sets of the view being torn
    // down: stop it before the elements go, or its dots replay on whatever
    // lines of the new view share those edge ids. A selection that survives the
    // rebuild re-applies its own focus below.
    if (typeof edgeOverlay !== 'undefined' && edgeOverlay) edgeOverlay.stopFlow();
    cy.batch(function () {
      cy.elements().remove();
      cy.add(buildElements());
    });
    positionView(fit);
    // A selected port survives a rebuild (e.g. issue toggle) if it still
    // exists; otherwise (Internals off) drop the selection cleanly.
    if (state.selectedKind === 'external') {
      if (cy.getElementById(state.selected).length) { pinnedProxy = state.selected; showPinned(); }
      else { state.selectedKind = null; state.selected = null; renderPanel(); }
    }
    renderCrumbs();
    renderViewHint();
    renderTypesNotice();
    updateHeaderSegs();
    if (state.selectedKind && state.selectedKind !== 'external') {
      var rfn = nodeForRef(state.selectedKind, state.selected);
      if (rfn.length) applyFocus(rfn);
    }
  }

  function harvestLayout() {
    var boxes = {}, subs = {}, groups = {};
    cy.nodes().forEach(function (n) {
      var id = n.id();
      var bb = n.boundingBox({ includeLabels: false, includeOverlays: false });
      var box = { x: bb.x1, y: bb.y1, w: bb.w, h: bb.h };
      if (id.indexOf('s~') === 0) subs[id.slice(2)] = { x: box.x, y: box.y, w: box.w, h: box.h, collapsed: true };
      else if (id.indexOf('c~') === 0) boxes[id.slice(2)] = box;
      else if (id.indexOf('g~') === 0) groups[id.slice(2)] = box;
    });
    return { boxes: boxes, subs: subs, groups: groups };
  }

  // Resolve a spec reference to whatever node represents it in the CURRENT view:
  // the exact node, its inner tile, or the visible child-of-scope containing it.
  function nodeForRef(kind, id) {
    if (kind === 'type') return cy.getElementById('T~' + id);
    if (kind === 'external') return cy.getElementById(id);
    var direct = cy.getElementById(anchorNodeId({ kind: kind, id: id }));
    if (direct.length) return direct;
    var tile = cy.getElementById(IN(kind, id));
    if (tile.length) return tile;
    if (kind === 'subsystem' || kind === 'group') {
      // Inside a group this view shows closed: the group node stands for it.
      var gch = kind === 'group' ? groupAbove(id) : entryGroupChain({ kind: kind, id: id });
      for (var gk = gch.length - 1; gk >= 0; gk--) {
        var gnode = cy.getElementById(GN(gch[gk]));
        if (gnode.length) return gnode;
      }
    }
    if (kind === 'component') {
      var child = childOfScopeContaining(id, state.view);
      if (child) {
        var anchor = cy.getElementById(anchorNodeId(child));
        if (anchor.length) return anchor;
      }
      var ghost = cy.getElementById('x~component~' + id);
      if (ghost.length) return ghost;
    } else {
      var g2 = cy.getElementById('x~subsystem~' + id);
      if (g2.length) return g2;
    }
    return cy.collection();
  }

  // ---- navigation -----------------------------------------------------------
  function crumbPath() {
    var path = [{ kind: 'system', id: null, label: MODEL.system.name }];
    var v = state.view;
    if (v.kind === 'databases') {
      var dpath = [{ kind: 'databases', id: null, label: MODEL.system.name }];
      if (v.id) {
        var dsegs = v.id.split('::');
        for (var di = 1; di <= dsegs.length; di++) {
          var dsid = dsegs.slice(0, di).join('::');
          dpath.push({ kind: 'databases', id: dsid, label: nameOf({ kind: 'subsystem', id: dsid }) });
        }
      }
      dpath[dpath.length - 1].label += ' \\u00B7 Databases';
      return dpath;
    }
    if (v.kind === 'types') {
      // Breadcrumbs stay in TYPES mode when walking up — a subsystem's types
      // lead to the PARENT'S types, not the parent's components. The header
      // Components/Types toggle remains the explicit way to change mode.
      var tpath = [{ kind: 'types', id: null, label: MODEL.system.name }];
      if (v.id) {
        var tsegs = v.id.split('::');
        for (var ti = 1; ti <= tsegs.length; ti++) {
          var tsid = tsegs.slice(0, ti).join('::');
          tpath.push({ kind: 'types', id: tsid, label: nameOf({ kind: 'subsystem', id: tsid }) });
        }
      }
      // Keep the ERD legible in the trail by tagging the current scope.
      tpath[tpath.length - 1].label += ' \\u00B7 Types (ERD)';
      return tpath;
    }
    // Each scope on the way down, outermost first: subsystems, the groups they sit in, owner patterns.
    if (v.kind === 'subsystem' || v.kind === 'group' || (v.kind === 'component' && compById[v.id])) {
      contextsAbove(v).reverse().concat([{ kind: v.kind, id: v.id }]).forEach(function (cx) {
        path.push({ kind: cx.kind, id: cx.id, label: nameOf(cx) });
      });
    }
    return path;
  }
  // Crumb compaction (compaction stage 5) is a RENDER MODE, not marker-based
  // reparenting: renderCrumbs rebuilds #crumbs' innerHTML on every navigation,
  // so nodes physically moved elsewhere would be destroyed by the next render.
  // The header-compaction stage toggles crumbsCompact and re-renders; compact
  // keeps the CURRENT scope visible and folds the ancestors into an ordered
  // "\\u2026" dropdown (document order, root first) whose entries navigate
  // exactly like the crumbs they replace.
  var crumbsCompact = false;
  var lastCrumbsHtml; // no initializer: the boot render at cy-init time precedes this line
  // Set by the header-compaction IIFE: crumb re-renders change the header's
  // CONTENT width without resizing #hdr itself (it is edge-anchored), so the
  // ResizeObserver never fires for them — renderCrumbs nudges a reflow here.
  var headerReflowHook = null;
  function crumbBtnHtml(p, cur) {
    return '<button class="crumb' + (cur ? ' cur' : '') + '" data-ck="' + esc(p.kind) + '" data-ci="' + esc(p.id || '') + '">' + esc(p.label) + '</button>';
  }
  function renderCrumbs() {
    var el = document.getElementById('crumbs');
    var path = crumbPath();
    var html;
    if (crumbsCompact && path.length > 1) {
      html = '<span class="dropdown" id="crumbDd">'
        + '<button class="crumb crumbmore" id="crumbMoreBtn" title="Show the collapsed ancestor path">\\u2026</button>'
        + '<span class="menu" id="crumbMenu">'
        + path.slice(0, path.length - 1).map(function (p) {
          return '<button data-ck="' + esc(p.kind) + '" data-ci="' + esc(p.id || '') + '">' + esc(p.label) + '</button>';
        }).join('')
        + '</span></span>'
        + '<span class="sep">\\u203A</span>'
        + crumbBtnHtml(path[path.length - 1], true);
    } else {
      html = path.map(function (p, i) {
        var cur = i === path.length - 1;
        return crumbBtnHtml(p, cur) + (cur ? '' : '<span class="sep">\\u203A</span>');
      }).join('');
    }
    // No-op renders keep the already-wired nodes (and an open "\\u2026" menu)
    // intact — and don't churn the reflow scheduler while a search query types.
    if (html === lastCrumbsHtml) return;
    lastCrumbsHtml = html;
    el.innerHTML = html;
    var btns = el.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      (function (b) {
        if (!b.getAttribute('data-ck')) return; // the "\\u2026" trigger toggles, never navigates
        b.addEventListener('click', function () {
          navigateTo(b.getAttribute('data-ck'), b.getAttribute('data-ci') || null);
        });
      })(btns[i]);
    }
    if (crumbsCompact && path.length > 1) wireDropdown('crumbDd', 'crumbMoreBtn');
    if (headerReflowHook) headerReflowHook();
  }
  function renderViewHint() {
    if (state.view.kind === 'types' || state.view.kind === 'databases') {
      var scoped = typesInScope().length;
      var label = state.view.kind === 'databases' ? 'database tables' : 'types (ERD';
      document.getElementById('viewHint').textContent = 'View: ' + scoped + ' ' + label
        + (state.view.id ? ', ' + state.view.id + ' + shared' : '') + (state.view.kind === 'databases' ? '' : ')') + ' \\u00B7 '
        + (state.typesDetail === 'names' ? 'dependency lines' : 'relation lines anchor at their field \\u00B7 double-click an FK row to jump to its type');
      return;
    }
    var n = childrenOf(state.view).length;
    var what = state.view.kind === 'system' ? 'top-level subsystems'
      : state.view.kind === 'subsystem' ? 'children of this subsystem' : state.view.kind === 'group' ? 'members of this group' : 'members of this pattern';
    document.getElementById('viewHint').textContent = 'View: ' + n + ' ' + what + ' \\u00B7 double-click a box to open it';
  }
  function navigateTo(kind, id) {
    if (state.view.kind === kind && state.view.id === id) return;
    state.view = { kind: kind, id: id };
    state.selected = null;
    state.selectedKind = null;
    state.typesRenderAll = false; // a fresh scope re-evaluates the LOD budget
    rebuild(true);
    renderPanel();
    notifyViewChange();
  }

  // ---- Stage J: URL <-> view routing ----------------------------------------
  // The canvas navigation lives in the URL path (refresh-safe + shareable). A
  // route is the string AFTER /canvas/<project>: '' = system root; a '/'-joined
  // NAMESPACE (e.g. 'a/b') that resolves against the model to a subsystem or a
  // component; or the 'types'/'databases' view modes with an optional scope.
  // A segment is the '::' namespace with '/' as separator, each part encoded.
  function encSeg(s) { return encodeURIComponent(String(s)); }
  function routeOf(view) {
    if (!view) return '';
    var k = view.kind;
    if (k === 'system') return '';
    if (k === 'types' || k === 'databases') {
      return view.id ? k + '/' + view.id.split('::').map(encSeg).join('/') : k;
    }
    if (k === 'subsystem') {
      return view.id ? view.id.split('::').map(encSeg).join('/') : '';
    }
    if (k === 'group') return view.id ? encSeg(view.id) : '';
    if (k === 'component') {
      // A component's full namespace path IS its id: a chained subproject carries
      // the subsystem prefix in the id (a::b::comp), a flat project uses the bare
      // id (comp). Serializing comp.id split on '::' round-trips exactly via the
      // compById lookup in resolveRoute. Owner-pattern nesting is deliberately NOT
      // encoded (ownership is a separate axis; comp.id does not embed the owner).
      var c = compById[view.id];
      var full = c ? c.id : view.id;
      return full.split('::').map(encSeg).join('/');
    }
    return '';
  }
  function resolveRoute(routeStr) {
    var parts = String(routeStr || '').split('/').filter(function (s) { return s.length > 0; }).map(decodeURIComponent);
    if (!parts.length) return { kind: 'system', id: null };
    // NOTE: a subsystem literally named 'types'/'databases' is SHADOWED by these
    // view-mode routes (acceptable — the modes own those first segments).
    if (parts[0] === 'types') {
      return { kind: 'types', id: parts.length > 1 ? parts.slice(1).join('::') : null };
    }
    if (parts[0] === 'databases') {
      if (!showDatabaseTab) return { kind: 'system', id: null };
      return { kind: 'databases', id: parts.length > 1 ? parts.slice(1).join('::') : null };
    }
    var joined = parts.join('::');
    if (subById[joined]) return { kind: 'subsystem', id: joined };
    if (compById[joined]) return { kind: 'component', id: joined };
    if (groupById[joined]) return { kind: 'group', id: joined };
    return { kind: 'system', id: null }; // unknown id -> fall back to the root
  }
  // Apply a route (URL -> engine) WITHOUT echoing back through onViewChange.
  function openRoute(routeStr) {
    var v = resolveRoute(routeStr);
    if (state.view.kind === v.kind && state.view.id === v.id) return;
    applyingRoute = true;
    try {
      state.view = { kind: v.kind, id: v.id };
      state.selected = null;
      state.selectedKind = null;
      state.typesRenderAll = false;
      rebuild(true);
      renderPanel();
    } finally {
      applyingRoute = false;
    }
  }
  // Notify the embedder (engine -> URL) of the current view; suppressed while a
  // route is being applied so the URL is not driven in a loop.
  function notifyViewChange() {
    if (applyingRoute) return;
    if (typeof opts !== 'undefined' && opts && typeof opts.onViewChange === 'function') {
      try { opts.onViewChange(routeOf(state.view)); } catch (e) { /* ignore */ }
    }
  }
  // Explain (and offer to override) a performance-degraded ERD.
  function renderTypesNotice() {
    var el = document.getElementById('typesWarn');
    if (!el) return;
    if ((state.view.kind !== 'types' && state.view.kind !== 'databases') || !typesNotice) { el.style.display = 'none'; el.innerHTML = ''; return; }
    var cut = typesNotice.indexOf(':');
    var mode = typesNotice.slice(0, cut), count = typesNotice.slice(cut + 1);
    var msg = mode === 'cluster'
      ? '\\u26A0 ' + count + ' types \\u2014 showing a subsystem overview so it stays fast. Double-click a group to open its types.'
      : '\\u26A0 ' + count + ' types \\u2014 showing names only so it stays fast. Drill into a subsystem for fields, or';
    el.innerHTML = msg + '<button class="tbtn" id="typesAllBtn">Render full detail anyway</button>';
    el.style.display = 'block';
    var b = document.getElementById('typesAllBtn');
    if (b) b.addEventListener('click', function () { state.typesRenderAll = true; rebuild(true); });
  }

  // ---- interactions -----------------------------------------------------------
  function idOf(node) {
    var raw = node.id();
    if (raw.indexOf('p~') === 0) return { proxy: true, id: raw };
    if (raw.indexOf('x~') === 0) return { ghost: true, kind: node.data('extKind'), id: node.data('extId') };
    if (raw.indexOf('TC~') === 0) return { cluster: true, id: raw.slice(3) };
    if (raw.indexOf('TG~') === 0) return { group: true, id: raw };
    if (raw.indexOf('TH~') === 0) return { kind: 'type', id: raw.slice(3) };
    if (raw.indexOf('TM~') === 0) return { kind: 'type', id: raw.slice(3, raw.lastIndexOf('~')) };
    if (raw.indexOf('TF~') === 0) {
      var trest = raw.slice(3);
      var tcut = trest.lastIndexOf('~');
      return { kind: 'type', id: trest.slice(0, tcut), field: trest.slice(tcut + 1) };
    }
    if (raw.indexOf('T~') === 0) return { kind: 'type', id: raw.slice(2) };
    if (raw.indexOf('i~') === 0) {
      var rest = raw.slice(2);
      var sep = rest.indexOf('~');
      return { inner: true, kind: rest.slice(0, sep), id: rest.slice(sep + 1) };
    }
    if (raw.indexOf('g~') === 0) return { kind: 'group', id: raw.slice(2) };
    return { kind: raw.charAt(0) === 's' ? 'subsystem' : 'component', id: raw.slice(2) };
  }

  // Port reveal: the selected (pinned) port and a hovered port each draw
  // their own cross-boundary lines in independent namespaces, so both can be
  // visible at the same time.
  // Reveal edge ids are canonical by ENDPOINTS (not by which port initiated),
  // so the two ports of one relation share a single line — hovering one end
  // of an already-pinned relation adds nothing instead of stacking a twin.
  function revealEdgesFor(node, cls) {
    var targets = node.data('rvTargets') || [];
    var dir = node.data('rvDir');
    var adds = [];
    targets.forEach(function (tid) {
      if (!cy.getElementById(tid).length) return;
      var src = dir === 'out' ? node.id() : tid;
      var tgt = dir === 'out' ? tid : node.id();
      var eid = 'rv~' + cls + '~' + src + '~' + tgt;
      if (cy.getElementById(eid).length) return;
      if (cls === 'revealHover' && cy.getElementById('rv~revealPin~' + src + '~' + tgt).length) return;
      adds.push({ group: 'edges', data: { id: eid, source: src, target: tgt }, classes: 'revealEdge ' + cls });
    });
    if (adds.length) cy.add(adds);
  }
  function showPinned() {
    cy.remove('.revealPin');
    if (!pinnedProxy) return;
    var pn = cy.getElementById(pinnedProxy);
    if (pn.length) revealEdgesFor(pn, 'revealPin');
  }
  function clearReveal() {
    cy.remove('.revealEdge');
  }
  // Port hover reveals the cross-boundary line; the general node-hover below
  // handles the per-node highlight and stub edges.
  cy.on('mouseover', 'node.proxyExt', function (ev) {
    cy.remove('.revealHover');
    if (ev.target.id() !== pinnedProxy) revealEdgesFor(ev.target, 'revealHover');
  });
  cy.on('mouseout', 'node.proxyExt', function () { cy.remove('.revealHover'); });

  // Hover-highlight the SPECIFIC node under the cursor (inner tiles/ports
  // included), GUARDED so a stationary/oscillating pointer over the same node
  // doesn't re-thrash classes (which flickered). Container boxes are skipped —
  // you hover their children, not the box — and it never touches the selection.
  var hoveredNode = null;
  function setHover(n) {
    var nid = n && n.length ? n.id() : null;
    if ((hoveredNode ? hoveredNode.id() : null) === nid) return; // unchanged — no churn
    if (hoveredNode && hoveredNode.length) { hoveredNode.removeClass('hoverhl'); hoveredNode.connectedEdges('.inneredge').removeClass('stubHover'); }
    hoveredNode = null;
    if (n && n.length && !n.isParent()) {
      var t = idOf(n);
      if (!(t.group || t.cluster)) {
        n.addClass('hoverhl');
        n.connectedEdges('.inneredge').addClass('stubHover');
        hoveredNode = n;
      }
    }
  }
  cy.on('mouseover', 'node', function (ev) { setHover(ev.target); });
  cy.on('mouseout', 'node', function (ev) { if (hoveredNode && hoveredNode.id() === ev.target.id()) setHover(null); });

  // Relation health: hovering a consumption edge shows its relation(s) — which
  // uses changed or were removed, why one could not be compared, the pin and
  // when it was compared; tapping it shows the same in the details panel.
  function relationsOfEdge(edge) {
    return (edge.data('rels') || '').split('|').filter(Boolean).map(function (rid) { return REL_BY_ID[rid]; }).filter(Boolean);
  }
  cy.on('mouseover', 'edge.rel', function (ev) {
    var tip = document.getElementById('relTip');
    var rels = relationsOfEdge(ev.target);
    tip.textContent = rels.length ? rels.map(relationText).join('\\n\\n') : 'relation health not checked';
    var at = ev.renderedPosition || { x: 0, y: 0 };
    tip.style.left = (at.x + 12) + 'px';
    tip.style.top = (at.y + 12) + 'px';
    tip.style.display = 'block';
  });
  cy.on('mouseout', 'edge.rel', function () { document.getElementById('relTip').style.display = 'none'; });
  cy.on('tap', 'edge', function (ev) {
    var ids = ev.target.is('.rel') ? (ev.target.data('rels') || '') : '';
    if (ids) select('relation', ids, false);
    else select(null, null, false);
    focusEdge(ev.target);
    showRefBar(edgeRef(ev.target));
  });

  cy.on('tap', 'node', function (ev) {
    var t = idOf(ev.target);
    if (t.group) return;
    if (t.cluster) { select(null, null, false); return; }
    if (t.proxy) {
      // Ports are real nodes: selecting one pins its cross-boundary line and
      // shows the external counterpart's details in the sidebar.
      cy.remove('.revealHover');
      if (pinnedProxy === t.id) { pinnedProxy = null; showPinned(); select(null, null, false); }
      else { pinnedProxy = t.id; showPinned(); select('external', t.id, false); }
      return;
    }
    if (pinnedProxy) { pinnedProxy = null; clearReveal(); }
    select(t.kind, t.id, false);
    // Tapping a field row also spotlights the relation line leaving it.
    if (t.kind === 'type' && t.field) {
      cy.edges().removeClass('fieldhl');
      cy.edges().filter(function (e) { return e.data('ffrom') === t.id && e.data('ffield') === t.field; }).addClass('fieldhl');
    }
  });
  cy.on('tap', function (ev) {
    if (ev.target === cy) {
      if (pinnedProxy) { pinnedProxy = null; clearReveal(); }
      select(null, null, false);
    }
  });
  cy.on('dbltap', 'node', function (ev) {
    var t = idOf(ev.target);
    if (t.proxy || t.group) return;
    // Optional host hook (web UI): double-clicking a leaf component node hands the
    // id back to the embedder (e.g. the environment view opens that project's
    // canvas). The opts object only exists when the engine is mounted as a module;
    // in the standalone export it is undefined, so this is inert there.
    if (typeof opts !== 'undefined' && opts && opts.onNodeOpen && t.kind === 'component') {
      opts.onNodeOpen('component', t.id);
      return;
    }
    if (t.cluster) { navigateTo('types', t.id); return; }
    if (t.kind === 'type') {
      // Double-clicking an FK field row jumps to the referenced type.
      if (t.field) {
        var fe = null;
        MODEL.typeEdges.forEach(function (e) { if (!fe && e.from === t.id && e.field === t.field) fe = e; });
        if (fe) select('type', fe.to, true);
      }
      return;
    }
    if (t.ghost) {
      state.view = parentViewOf(t.kind, t.id);
      rebuild(true);
      notifyViewChange();
      select(t.kind, t.id, true);
      return;
    }
    var hasKids = t.kind === 'group'
      ? childrenOf({ kind: 'group', id: t.id }).length > 0
      : t.kind === 'subsystem'
        ? (childSubsOf(t.id).length + childCompsOf(t.id).length) > 0
        : memberCompsOf(t.id).length > 0;
    if (hasKids) { navigateTo(t.kind, t.id); return; }
    // A project node with nothing to drill into (a referenced or external one):
    // its own page through the host's open-project hook when it carries a
    // record id, else its details panel — its storage and its relations.
    var ps = t.kind === 'subsystem' ? subById[t.id] : null;
    if (ps && ps.project) {
      if (ps.recordId && typeof opts !== 'undefined' && opts && typeof opts.onOpenProject === 'function') { opts.onOpenProject(ps.recordId); return; }
      select('subsystem', t.id, false);
    }
  });
  cy.on('dragfree', 'node', function () { harvestPositions(); edgeRouter.schedule(); });

  function parentViewOf(kind, id) {
    var gup = kind === 'group' ? groupAbove(id) : entryGroupChain({ kind: kind, id: id });
    if (gup.length) return { kind: 'group', id: gup[gup.length - 1] };
    if (kind === 'group') return groupById[id] ? groupHomeOf(groupById[id]) : { kind: 'system', id: null };
    if (kind === 'subsystem') {
      var segs = id.split('::');
      return segs.length > 1 ? { kind: 'subsystem', id: segs.slice(0, -1).join('::') } : { kind: 'system', id: null };
    }
    var c = compById[id];
    if (c && c.owner) return { kind: 'component', id: c.owner };
    return c ? { kind: 'subsystem', id: c.subsystem } : { kind: 'system', id: null };
  }

  // While the search input is compacted behind the magnifier icon (compaction
  // stage 3), a non-empty query must stay discoverable — mark the icon with an
  // accent dot. The class is kept in sync on every query edit; the dot is only
  // ever visible while the compact icon itself is.
  function updateSearchBadge() {
    var b = document.getElementById('searchBtn');
    if (b && b.classList) b.classList[state.query ? 'add' : 'remove']('hasq');
  }
  document.getElementById('search').addEventListener('input', function (ev) { state.query = ev.target.value.trim(); updateSearchBadge(); rebuild(false); });
  updateSearchBadge();
  // Sync each View toggle's checkbox from the (possibly persisted) state, then
  // persist on change so the choices survive a refresh (see persist()/saved).
  document.getElementById('internalsToggle').checked = state.internals;
  document.getElementById('internalsToggle').addEventListener('change', function (ev) { state.internals = ev.target.checked; persist(); rebuild(true); });
  document.getElementById('externalsToggle').checked = state.externals;
  document.getElementById('externalsToggle').addEventListener('change', function (ev) { state.externals = ev.target.checked; persist(); rebuild(true); });
  document.getElementById('dataCouplingToggle').checked = state.dataCoupling;
  document.getElementById('dataCouplingToggle').addEventListener('change', function (ev) { state.dataCoupling = ev.target.checked; persist(); renderLegend(); rebuild(true); });
  document.getElementById('busyToggle').checked = state.busyStubs;
  document.getElementById('busyToggle').addEventListener('change', function (ev) { state.busyStubs = ev.target.checked; persist(); edgeRouter.schedule(); });
  document.getElementById('busyAtSelect').value = String(state.busyAt);
  document.getElementById('busyAtSelect').addEventListener('change', function (ev) { state.busyAt = Number(ev.target.value); persist(); edgeRouter.schedule(); });
  document.getElementById('issuesToggle').checked = state.showIssues;
  document.getElementById('issuesToggle').addEventListener('change', function (ev) { state.showIssues = ev.target.checked; state.issuesChosen = true; persist(); rebuild(false); renderPanel(); });
  document.getElementById('dragToggle').addEventListener('change', function (ev) { cy.autolock(!ev.target.checked); });
  // Mode seg: Components ⇄ Types. Entering Types keeps the current subsystem
  // scope, so a subsystem's own types (plus shared ones) show scoped.
  function typesScopeFromView() {
    if (state.view.kind === 'subsystem') return state.view.id;
    if (state.view.kind === 'group') return groupById[state.view.id] ? groupById[state.view.id].subsystem || null : null;
    if (state.view.kind === 'component') {
      var c = compById[state.view.id];
      return c ? c.subsystem : null;
    }
    if (state.view.kind === 'types' || state.view.kind === 'databases') return state.view.id;
    return null;
  }
  (function () {
    var seg = document.getElementById('modeSeg');
    var btns = seg.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      (function (b) {
        if (b.getAttribute('data-vm') === 'databases' && !showDatabaseTab) {
          b.style.display = 'none';
        }
        // The network view is the host's (the web app's /canvas/<project>/network):
        // shown only when the host can open it.
        var canOpenNetwork = typeof opts !== 'undefined' && opts && typeof opts.onOpenNetwork === 'function';
        if (b.getAttribute('data-vm') === 'network' && canOpenNetwork) b.style.display = '';
        b.addEventListener('click', function () {
          var vm = b.getAttribute('data-vm');
          if (vm === 'network' && canOpenNetwork) opts.onOpenNetwork();
          else if (vm === 'databases' && showDatabaseTab) navigateTo('databases', typesScopeFromView());
          else if (vm === 'types') navigateTo('types', typesScopeFromView());
          else if (vm === 'components') navigateTo(state.view.id ? 'subsystem' : 'system', state.view.id || null);
        });
      })(btns[i]);
    }
  })();
  (function () {
    var seg = document.getElementById('typesDetailSeg');
    var btns = seg.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      (function (b) {
        b.addEventListener('click', function () {
          state.typesDetail = b.getAttribute('data-td');
          persist();
          if (state.view.kind === 'types' || state.view.kind === 'databases') rebuild(true);
          else updateHeaderSegs();
        });
      })(btns[i]);
    }
  })();
  // Compaction stage 4 replaces the mode tabs with one dropdown trigger; its
  // label must follow the CURRENT mode. updateHeaderSegs runs on every rebuild,
  // so a mode change made while compact re-labels the trigger immediately.
  function updateModeBtn() {
    var b = document.getElementById('modeBtn');
    if (!b) return;
    var lbl = state.view.kind === 'types' ? 'Types' : state.view.kind === 'databases' ? 'Databases' : 'Components';
    b.textContent = lbl + ' \\u25BE';
  }
  function updateHeaderSegs() {
    var seg = document.getElementById('modeSeg');
    var btns = seg.querySelectorAll('button');
    if (!btns.length) {
      // Compaction stage 4 moved the real tab buttons into the mode dropdown —
      // keep driving THEIR active classes there (they move back node-identical).
      var mm = document.getElementById('modeMenu');
      if (mm && mm.querySelectorAll) btns = mm.querySelectorAll('button');
    }
    for (var i = 0; i < btns.length; i++) {
      var vm = btns[i].getAttribute('data-vm');
      var active = vm === 'components'
        ? (state.view.kind !== 'types' && state.view.kind !== 'databases')
        : vm === state.view.kind;
      if (btns[i].classList) btns[i].classList[active ? 'add' : 'remove']('active');
    }
    updateModeBtn();
    var td = document.getElementById('typesDetailSeg');
    td.style.display = (state.view.kind === 'types' || state.view.kind === 'databases') ? '' : 'none';
    var tbs = td.querySelectorAll('button');
    for (var j = 0; j < tbs.length; j++) {
      if (tbs[j].classList) tbs[j].classList[tbs[j].getAttribute('data-td') === state.typesDetail ? 'add' : 'remove']('active');
    }
  }
  (function () {
    var lSelect = document.getElementById('lineStyleSelect');
    if (lSelect) {
      lSelect.value = state.lineStyle;
      lSelect.addEventListener('change', function (ev) {
        state.lineStyle = ev.target.value;
        persist();
        cy.style(buildStyle(THEMES[state.theme]));
        edgeRouter.schedule();
      });
    }
  })();
  document.getElementById('fitBtn').addEventListener('click', function () { fitView(); });
  document.getElementById('resetBtn').addEventListener('click', function () {
    var all = saved.positionsByView || {};
    delete all[viewKey()];
    saved.positionsByView = all;
    persist();
    rebuild(true);
  });

  document.getElementById('themeBtn').addEventListener('click', function () {
    state.theme = state.theme === 'syw' ? 'light' : 'syw';
    document.body.setAttribute('data-theme', state.theme);
    cy.style(buildStyle(THEMES[state.theme]));
    edgeRouter.schedule();
    renderLegend();
    persist();
  });

  // Presentation mode is CSS-only — it does NOT trigger browser F11 fullscreen,
  // so exiting is a single step (the ✕ button), not "exit F11 then exit
  // presentation". The details panel stays reachable via a floating toggle, so
  // presentation is "the canvas focused with the current settings", not a
  // stripped view.
  function setPresentation(on) {
    if (document.body.classList) {
      document.body.classList[on ? 'add' : 'remove']('presentation');
      if (!on) document.body.classList.remove('show-details');
    }
    setTimeout(function () { fitView(); }, 60);
  }
  document.getElementById('presentBtn').addEventListener('click', function () { setPresentation(true); });
  document.getElementById('exitPresent').addEventListener('click', function () { setPresentation(false); });
  document.getElementById('presentDetails').addEventListener('click', function () {
    if (document.body.classList) document.body.classList.toggle('show-details');
    setTimeout(function () { fitView(); }, 60);
  });

  // Anchor a fixed dropdown menu just under its button, right-aligned, clamped to
  // the viewport. Fixed positioning means it floats over the whole page and is
  // never clipped by the header's overflow (or the embedded canvas's scroll box).
  function positionDropdownMenu(dd, btn) {
    var menu = dd.querySelector ? dd.querySelector('.menu') : null;
    if (!menu || !btn.getBoundingClientRect || typeof window === 'undefined') return;
    var r = btn.getBoundingClientRect();
    menu.style.top = (r.bottom + 6) + 'px';
    menu.style.left = 'auto';
    // Right-aligned to the trigger, but never pushed off the LEFT edge — the
    // compact search / crumb triggers (header compaction) sit on the header's
    // left side, where a 200px menu right-aligned to a narrow button would clip.
    var right = Math.max(6, window.innerWidth - r.right);
    var mw = menu.getBoundingClientRect ? menu.getBoundingClientRect().width : 0;
    if (mw && window.innerWidth - right - mw < 6) right = Math.max(6, window.innerWidth - mw - 6);
    menu.style.right = right + 'px';
  }
  function wireDropdown(ddId, btnId) {
    var dd = document.getElementById(ddId);
    var btn = document.getElementById(btnId);
    btn.addEventListener('click', function (ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      if (!dd.classList) return;
      var opening = !dd.classList.contains('open');
      dd.classList.toggle('open');
      if (opening) positionDropdownMenu(dd, btn);
    });
    return dd;
  }
  var dd = wireDropdown('exportDd', 'exportBtn');
  var fdd = wireDropdown('flowExportDd', 'flowExportBtn');
  var ldd = wireDropdown('layoutDd', 'layoutBtn');
  var sdd = wireDropdown('settingsDd', 'settingsBtn');
  var mdd = wireDropdown('moreDd', 'moreBtn');
  // Compact stand-ins (header compaction stages 3-4): the search panel and the
  // mode-tab dropdown are ordinary dropdowns; their triggers stay hidden until
  // their compaction stage shows them, so wiring them here is inert at full width.
  var qdd = wireDropdown('searchDd', 'searchBtn');
  var vdd = wireDropdown('modeDd', 'modeBtn');
  // Opening the compact search panel focuses the REAL input (stage 3 moves the
  // node, never clones it, so its input listener keeps driving state.query).
  // Registered after wireDropdown's toggle, so 'open' reflects the new state.
  document.getElementById('searchBtn').addEventListener('click', function () {
    if (String(qdd.className || '').indexOf('open') >= 0) {
      var inp = document.getElementById('search');
      if (inp && inp.focus) inp.focus();
    }
  });
  // Keep the settings panel open while flipping switches (clicks inside it don't
  // bubble to the document-level close handler).
  (function () {
    var m = document.getElementById('settingsMenu');
    if (m && m.addEventListener) m.addEventListener('click', function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); });
    // Same for the floating search panel: clicking into the input must not
    // bubble to the document-level close handler and shut the panel mid-typing.
    var sm = document.getElementById('searchMenu');
    if (sm && sm.addEventListener) sm.addEventListener('click', function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); });
  })();

  // Layout picker: choose the auto-layout algorithm. Components use cytoscape's
  // native layouts; the ERD maps them onto its table-anchor strategies.
  var LAYOUT_LABEL = { layered: 'Layered', topdown: 'Top-down', force: 'Force', concentric: 'Concentric', grid: 'Grid' };
  function updateLayoutBtn() {
    var b = document.getElementById('layoutBtn');
    if (b) b.textContent = 'Layout: ' + (LAYOUT_LABEL[state.layout] || 'Layered') + ' \\u25BE';
  }
  function setLayout(name) {
    if (!LAYOUT_LABEL[name] || state.layout === name) { if (ldd.classList) ldd.classList.remove('open'); return; }
    state.layout = name;
    persist();
    updateLayoutBtn();
    if (ldd.classList) ldd.classList.remove('open');
    rebuild(true);
  }
  Object.keys(LAYOUT_LABEL).forEach(function (name) {
    var b = document.getElementById('layout' + name.charAt(0).toUpperCase() + name.slice(1));
    if (b && b.addEventListener) b.addEventListener('click', function () { setLayout(name); });
  });
  updateLayoutBtn();

  // The compact crumb dropdown (compaction stage 5) is re-created by every
  // compact crumb render, so it is looked up per close instead of captured.
  function closeCrumbDd() {
    var cdd = document.getElementById('crumbDd');
    if (cdd && cdd.classList) cdd.classList.remove('open');
  }
  if (document.addEventListener) {
    document.addEventListener('click', function () {
      if (dd.classList) dd.classList.remove('open');
      if (fdd.classList) fdd.classList.remove('open');
      if (ldd.classList) ldd.classList.remove('open');
      if (sdd.classList) sdd.classList.remove('open');
      if (mdd && mdd.classList) mdd.classList.remove('open');
      if (qdd && qdd.classList) qdd.classList.remove('open');
      if (vdd && vdd.classList) vdd.classList.remove('open');
      closeCrumbDd();
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        var modal = document.getElementById('flowModal');
        if (modal.classList && String(modal.className).indexOf('open') >= 0) { closeFlow(); return; }
        setPresentation(false);
        if (dd.classList) dd.classList.remove('open');
        if (qdd && qdd.classList) qdd.classList.remove('open');
        if (vdd && vdd.classList) vdd.classList.remove('open');
        closeCrumbDd();
      }
    });
  }

  // ── Responsive header compaction → ordered stages ─────────────────────────
  // When the floating header no longer fits its controls, standard reusable
  // COMPACTION BEHAVIORS apply progressively — each stage only while the row
  // still overflows — and restore in REVERSE order when space returns:
  //   1. trailing buttons fold into the "⋯" menu (least-used first, one by one)
  //   2. the View dropdown folds in after them
  //   3. the search input compacts to a 🔍 icon + floating panel
  //   4. the mode tabs compact to one current-mode dropdown
  //   5. ancestor crumbs compact into an ordered "…" dropdown
  // Stages 1-2 move whole items (listeners survive reparenting) with a hidden
  // placeholder pinning each item's original spot for restore; stage 5 is a
  // render mode (renderCrumbs rebuilds its innerHTML, so reparenting would not
  // survive navigation). Nothing here is persisted — compaction is purely
  // responsive to the available width.
  (function () {
    if (typeof window === 'undefined') return;
    var hdr = document.getElementById('hdr');
    var moreDd = document.getElementById('moreDd');
    var moreMenu = document.getElementById('moreMenu');
    if (!hdr || !moreDd || !moreMenu || !hdr.getBoundingClientRect) return;
    // Collapse order = least-used first. A dropdown trigger moves with its
    // WRAPPER (the .dropdown div) so its own menu keeps working from the More
    // menu (menus are fixed-positioned at the trigger's rect).
    var COLLAPSE = ['themeBtn', 'resetBtn', 'exportBtn', 'layoutBtn', 'presentBtn', 'fitBtn', 'reachBtn', 'changesBtn', 'panelToggle'];
    var markers = {};
    function movableFor(id) {
      var el = document.getElementById(id);
      if (!el) return null;
      var p = el.parentNode;
      if (p && p.className && String(p.className).indexOf('dropdown') >= 0 && p !== moreMenu) return p;
      return el;
    }
    function markerFor(id, el) {
      if (!markers[id]) {
        var m = document.createElement('span');
        m.style.display = 'none';
        el.parentNode.insertBefore(m, el);
        markers[id] = m;
      }
      return markers[id];
    }
    // Fold stage (the classic behavior): move items into the "⋯" menu ONE per
    // apply() call — the reflow loop keeps a stage active until it reports no
    // further progress, preserving the original per-button granularity.
    function foldStage(ids) {
      var folded = [];
      return {
        apply: function () {
          while (folded.length < ids.length) {
            var id = ids[folded.length];
            var el = movableFor(id);
            if (!el || el === moreDd || el.parentNode === moreMenu) { folded.push({ el: null, marker: null }); continue; }
            var m = markerFor(id, el);
            // A dropdown moved while open would strand its fixed-positioned menu.
            if (el.classList) el.classList.remove('open');
            moreDd.style.display = '';
            moreMenu.appendChild(el);
            folded.push({ el: el, marker: m });
            return true;
          }
          return false;
        },
        restore: function () {
          for (var i = folded.length - 1; i >= 0; i--) {
            var it = folded[i];
            if (it.el && it.marker && it.marker.parentNode) it.marker.parentNode.insertBefore(it.el, it.marker);
          }
          folded = [];
        },
      };
    }
    // Stage 3: the search input compacts behind a 🔍 icon; the REAL input node
    // MOVES into the floating panel (fixed-positioned by the same helper as
    // every dropdown menu), so its input listener keeps driving state.query.
    function searchStage() {
      var on = false;
      return {
        apply: function () {
          if (on) return false;
          var inp = document.getElementById('search');
          var ddw = document.getElementById('searchDd');
          var menu = document.getElementById('searchMenu');
          if (!inp || !ddw || !menu) return false;
          menu.appendChild(inp);
          ddw.style.display = '';
          on = true;
          return true;
        },
        restore: function () {
          if (!on) return;
          on = false;
          var inp = document.getElementById('search');
          var ddw = document.getElementById('searchDd');
          if (inp && ddw && ddw.parentNode) ddw.parentNode.insertBefore(inp, ddw);
          if (ddw) { ddw.style.display = 'none'; if (ddw.classList) ddw.classList.remove('open'); }
        },
      };
    }
    // Stage 4: the mode tabs collapse into ONE dropdown labelled with the
    // current mode. The REAL tab buttons move into its menu (listeners and
    // active styling survive); updateHeaderSegs keeps the trigger label in
    // sync when the mode changes while compact.
    function modeStage() {
      var moved = [];
      return {
        apply: function () {
          if (moved.length) return false;
          var seg = document.getElementById('modeSeg');
          var ddw = document.getElementById('modeDd');
          var menu = document.getElementById('modeMenu');
          if (!seg || !ddw || !menu) return false;
          var btns = seg.querySelectorAll('button');
          if (!btns.length) return false;
          for (var i = 0; i < btns.length; i++) moved.push(btns[i]);
          for (var j = 0; j < moved.length; j++) menu.appendChild(moved[j]);
          seg.style.display = 'none';
          ddw.style.display = '';
          updateModeBtn();
          return true;
        },
        restore: function () {
          if (!moved.length) return;
          var seg = document.getElementById('modeSeg');
          var ddw = document.getElementById('modeDd');
          for (var i = 0; i < moved.length; i++) seg.appendChild(moved[i]);
          moved = [];
          seg.style.display = '';
          if (ddw) { ddw.style.display = 'none'; if (ddw.classList) ddw.classList.remove('open'); }
        },
      };
    }
    // Stage 5: crumb compaction is a render-mode toggle consulted by
    // renderCrumbs itself — see crumbsCompact there. Never reparenting.
    function crumbStage() {
      return {
        apply: function () {
          if (crumbsCompact) return false;
          crumbsCompact = true;
          renderCrumbs();
          return true;
        },
        restore: function () {
          if (!crumbsCompact) return;
          crumbsCompact = false;
          renderCrumbs();
        },
      };
    }
    // Ordered compaction stages: applied first-to-last only while the header
    // overflows, restored last-to-first when space returns.
    var STAGES = [
      foldStage(COLLAPSE),        // 1: trailing buttons → "⋯" menu
      foldStage(['settingsBtn']), // 2: the View dropdown folds in too
      searchStage(),              // 3: search input → 🔍 + floating panel
      modeStage(),                // 4: mode tabs → current-mode dropdown
      crumbStage(),               // 5: ancestor crumbs → "…" dropdown
    ];
    // Signed fit measure in px: positive = overflowing, negative = headroom.
    // The header is a flex row whose ONLY flex:1 child is the .spacer, so the
    // spacer's rendered width IS the free space -- it grows to absorb all slack
    // and collapses to 0 the instant the row is full. That makes a right-edge
    // measurement useless (the spacer keeps the trailing controls pinned to the
    // right padding at every width, so their edge always reads as a bare fit),
    // and scrollWidth clamps at clientWidth so it can't report headroom either.
    // So take headroom from the spacer's own (fractional) width, and true
    // overflow from scrollWidth - clientWidth (only ever > 0 once the spacer has
    // already collapsed to 0). The two terms are mutually exclusive.
    function overflowPx() {
      var spacer = hdr.querySelector('.spacer');
      var slack = spacer ? spacer.getBoundingClientRect().width : 0;
      return (hdr.scrollWidth - hdr.clientWidth) - slack;
    }
    var inReflow = false;
    function reflow() {
      // Not laid out (hidden tab, non-browser DOM) — measuring would misfire.
      var box = hdr.getBoundingClientRect();
      if (!box || box.width <= 0) return;
      inReflow = true;
      try {
        // The floating search panel must survive a reflow cycle: restore-all
        // would close it (and reparenting blurs the input), so capture its
        // open/focus state up front and reinstate it after the stage walk.
        var ddw = document.getElementById('searchDd');
        var inp = document.getElementById('search');
        var searchOpen = !!(ddw && String(ddw.className || '').indexOf('open') >= 0);
        var searchFocus = false;
        try {
          var ae = (typeof ROOT !== 'undefined' && ROOT ? ROOT : document).activeElement;
          searchFocus = !!(ae && inp && ae === inp);
        } catch (e) { /* stubbed DOM */ }
        // Restore every stage in REVERSE order, then re-apply progressively
        // while the row still overflows (idempotent).
        for (var i = STAGES.length - 1; i >= 0; i--) STAGES[i].restore();
        moreDd.style.display = 'none';
        hdr.scrollLeft = 0;
        // Demand a few px of headroom, not a bare fit — the marginal-fit widths
        // are exactly where the phantom scrollbar appeared. Every apply()
        // changes the very widths being measured, but restore-all + a strictly
        // forward stage walk make the outcome a pure function of the current
        // width, and reflow never reschedules itself (renderCrumbs' nudge is
        // suppressed via inReflow, and #hdr's own box never changes here), so
        // boundary widths settle in ONE pass instead of oscillating.
        var si = 0;
        var guard = 0;
        var bound = COLLAPSE.length + STAGES.length + 8;
        while (overflowPx() > -8 && si < STAGES.length && guard < bound) {
          guard++;
          if (!STAGES[si].apply()) si++;
        }
        if (searchOpen || searchFocus) {
          var compactNow = ddw && ddw.style && ddw.style.display !== 'none';
          if (compactNow && searchOpen) {
            if (ddw.classList) ddw.classList.add('open');
            positionDropdownMenu(ddw, document.getElementById('searchBtn'));
          }
          if (searchFocus && inp && inp.focus) inp.focus();
        }
      } finally {
        inReflow = false;
      }
    }
    var raf = null;
    var defer = window.requestAnimationFrame
      ? window.requestAnimationFrame.bind(window)
      : window.setTimeout.bind(window);
    function schedule() {
      if (raf !== null) return;
      raf = defer(function () { raf = null; reflow(); });
    }
    // Crumb re-renders change the header's content width without resizing #hdr
    // itself — renderCrumbs nudges a reflow through this hook (no-op mid-reflow).
    headerReflowHook = function () { if (!inReflow) schedule(); };
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(schedule).observe(hdr);
    } else if (window.addEventListener) {
      window.addEventListener('resize', schedule);
    }
    schedule();
  })();
  function fileBase() {
    var scope = state.view.kind === 'types' ? 'types'
      : state.view.id ? state.view.id.replace(/::/g, '-') : 'system';
    return (String(MODEL.system.name) + '-' + scope).replace(/\\s+/g, '-').toLowerCase();
  }
  function downloadText(name, text, mime) {
    if (!inBrowser) return;
    var blob = new Blob([text], { type: mime });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
  }
  function downloadPng(cyInst, name) {
    if (!inBrowser) return;
    var save = function (uri) {
      var a = document.createElement('a');
      a.href = uri; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
    };
    if (cyInst !== cy) { save(cyInst.png({ full: true, scale: 2, bg: THEMES[state.theme].png })); return; }
    // The main canvas draws its lines in the edge overlay: compose them under the boxes.
    var bb = cy.elements().boundingBox();
    var img = new Image();
    img.onload = function () {
      var out = document.createElement('canvas');
      out.width = img.width; out.height = img.height;
      var ctx = out.getContext('2d');
      ctx.fillStyle = THEMES[state.theme].png;
      ctx.fillRect(0, 0, out.width, out.height);
      edgeOverlay.drawInto(ctx, bb, img.width / (bb.w || 1));
      ctx.drawImage(img, 0, 0);
      save(out.toDataURL('image/png'));
    };
    img.src = cy.png({ full: true, scale: 2 });
  }
  // Types (ERD) view exports through the same builders via a synthetic model.
  function typesExportModel() {
    var list = typesInScope();
    var inScope = {};
    list.forEach(function (t) { inScope[t.id] = 1; });
    var comps = list.map(function (t) {
      return { id: t.id, name: t.name, subsystem: 'types', componentType: t.kind === 'entity' ? 'Entity' : 'ValueObject', public: false, owns: [] };
    });
    var seen = {};
    var edges = [];
    MODEL.typeEdges.forEach(function (e) {
      if (!inScope[e.from] || !inScope[e.to]) return;
      var k = e.from + '=>' + e.to;
      if (seen[k]) return;
      seen[k] = 1;
      edges.push({ from: e.from, to: e.to, cross: false });
    });
    return {
      system: { name: MODEL.system.name },
      generatedAt: MODEL.generatedAt,
      subsystems: [{ id: 'types', name: MODEL.system.name + ' — types' }],
      components: comps,
      edges: edges,
    };
  }
  function typesHarvestLayout() {
    var boxes = {};
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    cy.nodes().forEach(function (n) {
      if (n.id().indexOf('T~') !== 0) return;
      var bb = n.boundingBox({ includeLabels: false, includeOverlays: false });
      boxes[n.id().slice(2)] = { x: bb.x1, y: bb.y1, w: bb.w, h: bb.h };
      minX = Math.min(minX, bb.x1); minY = Math.min(minY, bb.y1);
      maxX = Math.max(maxX, bb.x2); maxY = Math.max(maxY, bb.y2);
    });
    return { boxes: boxes, subs: { types: { x: minX - 24, y: minY - 42, w: (maxX - minX) + 48, h: (maxY - minY) + 66, collapsed: false } } };
  }
  function currentExport() {
    if (state.view.kind === 'types') return { model: typesExportModel(), layout: typesHarvestLayout() };
    var layout = harvestLayout();
    var closed = Object.keys(layout.groups);
    if (closed.length === 0) return { model: MODEL, layout: layout };
    // The view as drawn: each closed group node, and each edge onto a member it
    // hides folded onto it, one per outside end and kind.
    function endOf(compId) {
      if (layout.boxes[compId]) return { id: compId, group: false };
      var n = nodeForRef('component', compId);
      if (n && n.length && n.id().indexOf('g~') === 0) return { id: n.id().slice(2), group: true };
      return null;
    }
    var seen = {}, edges = [];
    MODEL.edges.forEach(function (e) {
      var a = endOf(e.from), b = endOf(e.to);
      if (!a || !b || (a.group === b.group && a.id === b.id)) return;
      if (!a.group && !b.group) { edges.push(e); return; }
      var key = (a.group ? 'g:' : 'c:') + a.id + '|' + (b.group ? 'g:' : 'c:') + b.id + '|' + (e.kind || '');
      if (seen[key]) return;
      seen[key] = true;
      edges.push({ from: a.id, to: b.id, cross: e.cross, kind: e.kind, fromGroup: a.group, toGroup: b.group });
    });
    var groups = closed.filter(function (id) { return groupById[id]; }).map(function (id) {
      var g = groupById[id];
      return { id: id, name: g.name, holds: g.holds, members: groupKidsOf(g).length };
    });
    return { model: Object.assign({}, MODEL, { groups: groups, edges: edges }), layout: layout };
  }
  document.getElementById('expPng').addEventListener('click', function () { downloadPng(cy, fileBase() + '.png'); });
  document.getElementById('expDrawio').addEventListener('click', function () {
    var ex = currentExport();
    downloadText(fileBase() + '.drawio', buildDrawioXml(ex.model, ex.layout), 'application/xml');
  });
  document.getElementById('expExcalidraw').addEventListener('click', function () {
    var ex = currentExport();
    downloadText(fileBase() + '.excalidraw', buildExcalidrawScene(ex.model, ex.layout), 'application/json');
  });

  // ---- narrative modal (Flow + Steps modes) --------------------------------------
  var flowCy = null;
  var flowStack = [];
  var flowMode = 'flow';
  var flowHideErr = false;
  function narrativeFor(compId, method) {
    var c = compById[compId];
    if (!c) return null;
    for (var i = 0; i < c.narratives.length; i++) {
      if (c.narratives[i].method === method) return c.narratives[i];
    }
    return null;
  }
  // Intent prose (an open method's alternative to written steps).
  function intentFor(compId, method) {
    var c = compById[compId];
    if (!c || !c.intents) return null;
    for (var i = 0; i < c.intents.length; i++) {
      if (c.intents[i].method === method) return c.intents[i].text;
    }
    return null;
  }
  // The method's L3 contract (signature/description/returns) if declared.
  function methodInfo(compId, method) {
    var c = compById[compId];
    if (!c) return null;
    for (var i = 0; i < c.interfaces.length; i++) {
      var ms = c.interfaces[i].methods;
      for (var j = 0; j < ms.length; j++) {
        if (ms[j].name === method) return { intf: c.interfaces[i], m: ms[j] };
      }
    }
    return null;
  }
  // A call target is "openable" when we can show SOMETHING for it: a step
  // narrative, an intent paragraph, or at least its contract. This lets the user
  // drill into intent-only / contract-only methods (see the explanation there),
  // not just fully-narrated ones.
  function openable(compId, method) {
    return !!(narrativeFor(compId, method) || intentFor(compId, method) || methodInfo(compId, method));
  }
  function flowTitle() {
    var top = flowStack[flowStack.length - 1];
    return top.comp + '.' + top.method;
  }
  function renderFlowCrumb() {
    document.getElementById('flowCrumb').innerHTML = flowStack.map(function (f, i) {
      var s = esc(f.comp + '.' + f.method + '()');
      return i === flowStack.length - 1 ? s : '<span class="dimc">' + s + ' → </span>';
    }).join('');
    document.getElementById('flowBack').style.display = flowStack.length > 1 ? '' : 'none';
  }
  function drillFlow(comp, method) {
    flowStack.push({ comp: comp, method: method });
    renderFlowModal();
  }
  // Shared flow-graph derivation: one node per step plus semantic edges
  // (seq | true | false | case | default | enter | exit | back | error |
  // finally | jump). Both the modal renderer and the exports consume it.
  function buildFlowGraph(narrative) {
    var steps = (narrative ? narrative.steps.slice() : []).sort(function (a, b) { return a.n - b.n; });
    var byN = {}, nums = [];
    steps.forEach(function (s) { byN[s.n] = s; nums.push(s.n); });
    var idx = {};
    nums.forEach(function (n, i) { idx[n] = i; });
    function nextOf(n) { var i = idx[n]; return i !== undefined && i + 1 < nums.length ? nums[i + 1] : null; }

    // Region depth (loop/try/parallel bodies) → indentation; loop body ends
    // flow back to their header instead of falling through.
    var depth = {}, open = [], loopEnd = {};
    steps.forEach(function (s) {
      while (open.length && open[open.length - 1] < s.n) open.pop();
      depth[s.n] = open.length;
      if ((s.kind === 'loop' || s.kind === 'try' || s.kind === 'parallel') && s.end !== undefined) open.push(s.end);
      if (s.kind === 'loop' && s.end !== undefined) loopEnd[s.end] = s.n;
    });

    // Parallel fan-out/join: arms are contiguous ordered sub-regions of the
    // body; an arm's LAST step continues at the region's JOIN bar (a virtual
    // node, id 'j'+header), never into its neighbor arm. Built outermost-first
    // (ascending header) so a nested parallel whose endStep is an outer arm
    // end resolves its continuation through the outer mapping — mirrors the
    // validator's stepGraph() fallNext generalization.
    var joins = [];         // [{id, header, end, arms}] — virtual join-bar nodes
    var virtualNode = {};   // non-step node ids (join bars, detached ghosts)
    var armEndJoin = {};    // arm-end step → the join id it flows into
    var joinCont = {};      // join id → what runs after the region (step or outer join)
    function fallNext(n) { return armEndJoin[n] !== undefined ? armEndJoin[n] : nextOf(n); }
    steps.forEach(function (p) {
      if (p.kind !== 'parallel' || p.end === undefined || !(p.branches && p.branches.length >= 2)) return;
      var jid = 'j' + p.n;
      var pEntries = p.branches.map(function (b) { return b.step; }).sort(function (a, b) { return a - b; });
      joinCont[jid] = fallNext(p.end);
      joins.push({ id: jid, header: p.n, end: p.end, arms: pEntries.length });
      virtualNode[jid] = 1;
      for (var ai = 0; ai < pEntries.length; ai++) {
        var armEnd = ai + 1 < pEntries.length ? prevOf(pEntries[ai + 1]) : p.end;
        if (armEnd !== null && armEnd >= pEntries[ai]) armEndJoin[armEnd] = jid;
      }
    });

    // Detached (fire-and-forget) calls: the callee hangs OFF the flow as a
    // ghost node reached by a dashed open arrow, while the caller's own lane
    // continues immediately — failure does not propagate back.
    var detached = [];
    steps.forEach(function (s) {
      if (!s.detach || !(s.kind === 'call' || s.kind === 'dispatch') || !s.call) return;
      var did = 'd' + s.n;
      detached.push({ id: did, from: s.n, comp: s.call.component, method: s.call.method });
      virtualNode[did] = 1;
    });

    // Lanes: structured-flowchart X assignment. Loop/try bodies, branch
    // then-blocks, and switch case blocks shift into their own lane, so the
    // alternate path (false / default / loop-exit) continues straight down
    // an EMPTY main lane instead of cutting through the block's nodes.
    // Nested structures shift additively.
    var laneAdd = nums.map(function () { return 0; });
    function prevOf(n) { var i = idx[n]; return i !== undefined && i > 0 ? nums[i - 1] : null; }
    function shiftSpan(a, b, amt) {
      if (a === null || a === undefined || b === null || b === undefined) return;
      var i = idx[a], j = idx[b];
      if (i === undefined || j === undefined || j < i) return;
      for (var k = i; k <= j; k++) laneAdd[k] += amt;
    }
    steps.forEach(function (s) {
      if ((s.kind === 'loop' || s.kind === 'try') && s.end !== undefined) {
        shiftSpan(nextOf(s.n), s.end, 1);
      }
      if (s.kind === 'branch' && s.onFalse !== undefined && s.onFalse > s.n) {
        var thenStart = s.onTrue !== undefined ? s.onTrue : nextOf(s.n);
        if (thenStart !== null && thenStart > s.n && thenStart < s.onFalse) {
          shiftSpan(thenStart, prevOf(s.onFalse), 1);
        }
      }
      if (s.kind === 'switch') {
        var starts = (s.cases || []).map(function (cse) { return cse.step; })
          .filter(function (n2) { return n2 > s.n && byN[n2]; })
          .sort(function (a, b) { return a - b; });
        // Each case block gets its own lane (a staircase); a block ends
        // where the next case (or the default target) starts. The default
        // path stays in the main lane — the straight-down continuation.
        var bound = s.defaultStep !== undefined && s.defaultStep > s.n ? s.defaultStep : null;
        starts.forEach(function (cs, ci) {
          var endN = ci + 1 < starts.length ? prevOf(starts[ci + 1])
            : (bound !== null && bound > cs ? prevOf(bound) : null);
          if (endN !== null && endN >= cs) shiftSpan(cs, endN, ci + 1);
        });
      }
      if (s.kind === 'parallel' && s.end !== undefined && s.branches && s.branches.length >= 2) {
        // One lane per arm: arm 0 stays under the fan-out bar; each further
        // arm shifts into its own lane, side by side (like case blocks).
        var armStarts = s.branches.map(function (b) { return b.step; })
          .filter(function (n2) { return byN[n2]; })
          .sort(function (a, b) { return a - b; });
        armStarts.forEach(function (as2, ai) {
          if (ai === 0) return;
          var aEnd = ai + 1 < armStarts.length ? prevOf(armStarts[ai + 1]) : s.end;
          if (aEnd !== null && aEnd >= as2) shiftSpan(as2, aEnd, ai);
        });
      }
    });
    var lane = {};
    nums.forEach(function (n, i) { lane[n] = laneAdd[i]; });

    var edges = [];
    function E(a, b, kind, label) { if (b !== null && b !== undefined && (byN[b] || virtualNode[b])) edges.push({ from: a, to: b, kind: kind, label: label || '' }); }
    steps.forEach(function (s) {
      var n = s.n;
      switch (s.kind) {
        case 'branch':
          E(n, s.onTrue !== undefined ? s.onTrue : fallNext(n), 'true', 'true');
          E(n, s.onFalse, 'false', 'false');
          break;
        case 'switch':
          (s.cases || []).forEach(function (cse) { E(n, cse.step, 'case', cse.value); });
          E(n, s.defaultStep !== undefined ? s.defaultStep : fallNext(n), 'default', 'default');
          break;
        case 'loop':
          E(n, nextOf(n), 'enter', s.loopKind === 'doWhile' ? 'do' : '');
          if (s.end !== undefined) {
            E(s.end, n, 'back', s.loopKind === 'doWhile' ? 'while ' + (s.cond || '') : '\\u27F3');
            E(n, fallNext(s.end), 'exit', 'done');
          }
          break;
        case 'try':
          E(n, nextOf(n), 'seq');
          (s.catches || []).forEach(function (cc) { E(n, cc.step, 'error', cc.error); });
          if (s.fin !== undefined) E(n, s.fin, 'finally', 'finally');
          break;
        case 'parallel':
          // Fan-out: the header bar forks to EVERY arm entry; the implicit
          // join (all arms complete) is the virtual bar wired up below.
          (s.branches || []).forEach(function (br) { E(n, br.step, 'fork', br.name || ''); });
          break;
        case 'jump':
          E(n, s.to, 'jump');
          break;
        case 'return':
        case 'throw':
          break;
        default:
          // Fall-through — except a loop body end (flows back to its header)
          // and an arm end (flows into the join bar, never the neighbor arm).
          if (loopEnd[n] === undefined) E(n, fallNext(n), armEndJoin[n] !== undefined ? 'join' : 'seq');
          // A call's own catch edges, drawn like a try's.
          if (s.kind === 'call') (s.catches || []).forEach(function (cc) { E(n, cc.step, 'error', cc.error); });
      }
    });
    // Join bars continue at the step after the region (or the outer join);
    // detached ghosts hang off their firing step with an annotated open arrow.
    joins.forEach(function (j) { E(j.id, joinCont[j.id], 'seq'); });
    detached.forEach(function (d) { E(d.from, d.id, 'detached', 'detached'); });
    return { steps: steps, edges: edges, depth: depth, lane: lane, first: nums.length ? nums[0] : null, joins: joins, detached: detached };
  }

  // "Hide error paths": drop everything only reachable through error edges —
  // catch regions, their throws — leaving the pure happy-path flow.
  function pruneErrorPaths(graph) {
    if (graph.first === null) return graph;
    var adj = {};
    graph.edges.forEach(function (e) {
      if (e.kind === 'error') return;
      (adj[e.from] = adj[e.from] || []).push(e.to);
    });
    var keep = {}, stack = [graph.first];
    while (stack.length) {
      var n = stack.pop();
      if (keep[n]) continue;
      keep[n] = 1;
      (adj[n] || []).forEach(function (m) { if (!keep[m]) stack.push(m); });
    }
    return {
      steps: graph.steps.filter(function (s) { return keep[s.n]; }),
      edges: graph.edges.filter(function (e) { return e.kind !== 'error' && keep[e.from] && keep[e.to]; }),
      depth: graph.depth,
      lane: graph.lane,
      first: graph.first,
      // Join bars and detached ghosts are NOT error paths — they survive the
      // toggle whenever their region/firing step does.
      joins: (graph.joins || []).filter(function (j) { return keep[j.id]; }),
      detached: (graph.detached || []).filter(function (d) { return keep[d.id]; }),
    };
  }

  function flowStepLabel(s) {
    // A title replaces only the text the kind gives; the number, the mark and a call's catch suffix stay.
    var t = s.title;
    switch (s.kind) {
      case 'branch': return s.n + '. \\u25C7 ' + (t || s.cond || s.text);
      case 'switch': return s.n + '. \\u25C7 ' + (t || 'switch ' + (s.on || s.text));
      case 'loop': return s.n + '. \\u27F3 ' + (t || (s.loopKind === 'doWhile' ? 'do' : (s.loopKind || 'forEach')) + (s.over ? ' ' + s.over : s.cond ? ' while ' + s.cond : ''));
      case 'try': return s.n + '. \\u26E8 try \\u2014 ' + (t || s.text);
      case 'parallel': return s.n + '. \\u2225 ' + (t || s.text);
      case 'jump': return s.n + '. \\u21B7 ' + (t || s.text);
      case 'register': return s.n + '. \\u27F2 register \\u2014 ' + (t || s.text);
      case 'call': return s.n + '. ' + (t || s.text) + (s.catches || []).map(function (c) { return ' \\u2014 on ' + c.error + ' \\u2192 ' + c.step; }).join('');
      case 'return': return s.n + '. \\u23CE ' + (t || 'return' + (s.outcome ? ' \\u2014 ' + s.outcome : ''));
      case 'throw': return s.n + '. \\u26A1 ' + (t || 'throw' + (s.err ? ' ' + s.err : ''));
      default: return s.n + '. ' + (t || s.text);
    }
  }

  // A flowchart box has a fixed row height, so its text is wrapped and clamped
  // to the lines that fit: an approximate width per character at the node's
  // font size, words wrapped greedily, the cut marked with an ellipsis. The
  // full text shows on hover and in the Steps view.
  var FLOW_CHAR_PX = 6.4;
  function flowWrap(text, widthPx, maxLines) {
    var perLine = Math.max(8, Math.floor(widthPx / FLOW_CHAR_PX));
    var words = String(text).split(/\\s+/).filter(function (w) { return w.length > 0; });
    var lines = [];
    var line = '';
    var cut = false;
    for (var i = 0; i < words.length; i++) {
      var w = words[i];
      while (w.length > perLine) {
        if (line) { lines.push(line); line = ''; }
        lines.push(w.slice(0, perLine)); w = w.slice(perLine);
      }
      var next = line ? line + ' ' + w : w;
      if (next.length > perLine) { lines.push(line); line = w; } else { line = next; }
      if (lines.length >= maxLines) { cut = true; break; }
    }
    if (!cut && line) lines.push(line);
    if (lines.length > maxLines) { lines = lines.slice(0, maxLines); cut = true; }
    if (cut && lines.length) {
      var last = lines[lines.length - 1];
      if (last.length > perLine - 1) last = last.slice(0, perLine - 1);
      lines[lines.length - 1] = last.replace(/[\\s,.;:\\u2014-]+$/, '') + '\\u2026';
    }
    return { text: lines.join('\\n'), lines: Math.max(1, lines.length), cut: cut };
  }
  function renderFlowGraph() {
    var top = flowStack[flowStack.length - 1];
    var c = compById[top.comp];
    var narrative = narrativeFor(top.comp, top.method);
    var t = THEMES[state.theme];

    var graph = buildFlowGraph(narrative);
    if (flowHideErr) graph = pruneErrorPaths(graph);

    var eles = [];
    eles.push({ data: { id: 'start', label: (c ? c.name : top.comp) + '.' + top.method + '()', w: 280, h: 44, tw: 260 }, position: { x: 0, y: 0 }, classes: 'flowstart' });
    var rowOf = {};
    graph.steps.forEach(function (s2, i2) { rowOf[s2.n] = i2 + 1; });
    var joinByHeader = {};
    (graph.joins || []).forEach(function (j2) { joinByHeader[j2.header] = j2; });
    graph.steps.forEach(function (s, i) {
      var id = 'n' + s.n;
      // Register steps render like calls (target edge + label) — the label
      // itself says "register", keeping the handoff visually distinct.
      var isCall = (s.kind === 'call' || s.kind === 'dispatch' || s.kind === 'register') && !!s.call;
      // A detached call's target renders as a separate ghost node (below), so
      // the step node itself stays plain and undrillable.
      var isDetached = isCall && !!s.detach;
      var callable = isCall && !isDetached && openable(s.call.component, s.call.method);
      var isCond = s.kind === 'branch' || s.kind === 'switch' || s.kind === 'loop';
      var callLine = isCall && !isDetached ? '\\u2192 ' + s.call.component + '.' + s.call.method + '()' + (callable ? '  \\u21B4' : '') : '';
      var fullLabel = flowStepLabel(s) + (callLine ? '\\n' + callLine : '');
      // Wrapped and clamped to the lines a row holds (3 for the step, 1 for the call target).
      var textW = isCond ? 210 : 280;
      var stepText = flowWrap(flowStepLabel(s), textW, 3);
      var callText = callLine ? flowWrap(callLine, textW, 1) : null;
      var label = stepText.text + (callText ? '\\n' + callText.text : '');
      var lineCount = stepText.lines + (callText ? callText.lines : 0);
      var cls = s.kind === 'branch' || s.kind === 'switch' ? 'flowcond'
        : s.kind === 'loop' ? 'flowloop'
        : s.kind === 'try' ? 'flowtry'
        : s.kind === 'parallel' ? 'flowfork'
        : s.kind === 'return' ? 'flowend'
        : s.kind === 'throw' ? 'flowthrow'
        : s.kind === 'jump' ? 'flowjumpn'
        : isCall ? 'flowcall' : 'flowlocal';
      // A parallel header renders as a fan-out BAR spanning its arm lanes
      // (label above); its implicit join bar is added after the loop.
      var jinfo = s.kind === 'parallel' ? joinByHeader[s.n] : undefined;
      var laneN = graph.lane[s.n] || 0;
      eles.push({
        data: {
          id: id, label: label, full: (stepText.cut || (callText && callText.cut) || s.title) ? fullLabel + (s.title ? '\\n' + s.text : '') : '',
          w: jinfo ? 344 * (jinfo.arms - 1) + 320 : isCond ? 320 : 300,
          // Tall enough for the wrapped lines (14px each), within the 92px row.
          h: jinfo ? 16 : Math.min(80, Math.max(isCall ? 58 : isCond ? 64 : 46, 18 + lineCount * 14)),
          tw: jinfo ? 344 * (jinfo.arms - 1) + 280 : isCond ? 210 : 280,
          callComp: isCall ? s.call.component : '', callMethod: isCall ? s.call.method : '',
        },
        // Rows keep code order (Y); lanes give branches/cases/arms their own
        // column (X), wide enough that side-by-side nodes never overlap.
        position: { x: jinfo ? (laneN + (jinfo.arms - 1) / 2) * 344 : laneN * 344, y: (i + 1) * 92 },
        classes: cls + (callable ? ' drill' : ''),
      });
    });
    // Implicit join bars: one per parallel region, spanning the arm lanes just
    // below the body's last row — all arms complete before flow continues.
    (graph.joins || []).forEach(function (j) {
      // A pruned/dangling endStep must not orphan the bar's edges — park it
      // after the last kept row instead of dropping it.
      var rEnd = rowOf[j.end] !== undefined ? rowOf[j.end] : graph.steps.length;
      var laneJ = graph.lane[j.header] || 0;
      var barW = 344 * (j.arms - 1) + 320;
      eles.push({
        data: { id: 'n' + j.id, label: 'join \\u2014 all ' + j.arms + ' arms', w: barW, h: 16, tw: barW - 40 },
        position: { x: (laneJ + (j.arms - 1) / 2) * 344, y: rEnd * 92 + 46 },
        classes: 'flowjoin',
      });
    });
    // Detached-call ghosts: the callee sits OFF the flow lane, reached by a
    // dashed open arrow labeled "detached" — failure does not propagate back.
    (graph.detached || []).forEach(function (d) {
      if (rowOf[d.from] === undefined) return;
      var dCallable = openable(d.comp, d.method);
      eles.push({
        data: {
          id: 'n' + d.id,
          label: d.comp + '.' + d.method + '()' + (dCallable ? '  \\u21B4' : '') + '\\ndetached \\u2014 fire & forget',
          w: 260, h: 52, tw: 240, callComp: d.comp, callMethod: d.method,
        },
        position: { x: ((graph.lane[d.from] || 0)) * 344 + 330, y: rowOf[d.from] * 92 },
        classes: 'flowdetach' + (dCallable ? ' drill' : ''),
      });
    });
    // No L5 narrative for the opened method: instead of an empty chart, show
    // its intent paragraph (or contract description) as a single note node, so a
    // drilled-in intent-only / contract-only method still explains itself.
    if (!narrative) {
      var noteText = intentFor(top.comp, top.method);
      var miN = methodInfo(top.comp, top.method);
      if (!noteText && miN) noteText = miN.m.description + (miN.m.returns ? '  \\u2192 returns ' + miN.m.returns : '');
      eles.push({ data: { id: 'intentNote', label: noteText || 'No narrative or intent recorded for this method.', w: 380, h: 120, tw: 340 }, position: { x: 0, y: 120 }, classes: 'flowintent' });
      eles.push({ data: { id: 'fe-intent', source: 'start', target: 'intentNote', lbl: '' } });
    }
    if (graph.first !== null) eles.push({ data: { id: 'fe-start', source: 'start', target: 'n' + graph.first, lbl: '' } });
    graph.edges.forEach(function (e, i) {
      var cls = e.kind === 'error' ? 'fErr'
        : e.kind === 'back' ? 'fBack'
        : e.kind === 'false' ? 'fAlt'
        : e.kind === 'jump' || e.kind === 'finally' ? 'fJump'
        : e.kind === 'case' || e.kind === 'default' ? 'fAlt'
        : e.kind === 'fork' ? 'fFork'
        : e.kind === 'join' ? 'fJoin'
        : e.kind === 'detached' ? 'fDetach'
        : e.kind === 'exit' ? 'fAlt' : '';
      eles.push({ data: { id: 'fe' + i, source: 'n' + e.from, target: 'n' + e.to, lbl: e.label }, classes: cls });
    });

    var style = [
      { selector: 'node', style: { shape: 'round-rectangle', width: 'data(w)', height: 'data(h)', label: 'data(label)', 'text-wrap': 'wrap', 'text-max-width': 'data(tw)', 'font-size': 11, 'font-family': 'Inter, system-ui, sans-serif', color: t.ink, 'text-valign': 'center', 'border-width': 1.5 } },
      { selector: '.flowstart', style: { 'background-color': t.stereo.entry.fill, 'border-color': t.stereo.entry.stroke, color: t.stereo.entry.text, 'font-weight': 'bold' } },
      { selector: '.flowlocal', style: { 'background-color': t.innerFill, 'border-color': t.innerStroke, color: t.innerText } },
      { selector: '.flowcall', style: { 'background-color': t.stereo.logic.fill, 'border-color': t.stereo.logic.stroke, color: t.stereo.logic.text } },
      { selector: '.flowcond', style: { shape: 'round-diamond', 'background-color': t.stereo.data.fill, 'border-color': t.stereo.data.stroke, color: t.stereo.data.text } },
      { selector: '.flowloop', style: { shape: 'round-diamond', 'background-color': t.stereo.adapter.fill, 'border-color': t.stereo.adapter.stroke, color: t.stereo.adapter.text } },
      { selector: '.flowtry', style: { 'background-color': t.innerFill, 'border-color': t.issue, 'border-style': 'dashed', color: t.innerText } },
      { selector: '.flowend', style: { shape: 'round-rectangle', 'background-color': t.stereo.entry.fill, 'border-color': t.stereo.entry.stroke, color: t.stereo.entry.text, 'border-width': 2.5 } },
      { selector: '.flowthrow', style: { shape: 'round-rectangle', 'background-color': t.ghostFill, 'border-color': t.issue, color: t.issue, 'border-width': 2.5 } },
      { selector: '.flowjumpn', style: { 'background-color': t.ghostFill, 'border-color': t.ghostStroke, 'border-style': 'dotted', color: t.ghostText } },
      // Parallel fan-out/join bars (UML activity style): solid slim bars; the
      // fork carries the step label above it, the join a small caption below.
      { selector: '.flowfork', style: { 'background-color': t.ink, 'border-color': t.ink, color: t.ink, 'text-valign': 'top', 'text-margin-y': -6, 'font-weight': 'bold' } },
      { selector: '.flowjoin', style: { 'background-color': t.ink, 'border-color': t.ink, color: t.edgeText, 'text-valign': 'bottom', 'text-margin-y': 6, 'font-size': 9.5 } },
      // Detached-call ghost: visibly off the flow, no failure propagation.
      { selector: '.flowdetach', style: { 'background-color': t.ghostFill, 'border-color': t.ghostStroke, 'border-style': 'dashed', color: t.ghostText, 'font-style': 'italic' } },
      { selector: '.flowintent', style: { shape: 'round-rectangle', width: 'label', height: 'label', padding: '16px', 'background-color': t.ghostFill, 'border-color': t.ghostStroke, 'border-style': 'dashed', color: t.innerText, 'text-max-width': 340, 'text-wrap': 'wrap', 'font-size': 11.5, 'text-valign': 'center', 'text-halign': 'center', 'font-style': 'italic' } },
      { selector: '.drill', style: { 'border-width': 2.5 } },
      { selector: 'edge', style: { 'curve-style': 'bezier', width: 1.6, 'line-color': t.pageEdge, 'target-arrow-shape': 'triangle', 'target-arrow-color': t.pageEdge, label: 'data(lbl)', 'font-size': 9.5, color: t.edgeText, 'text-background-color': t.bgLabel, 'text-background-opacity': 0.85, 'text-rotation': 'autorotate' } },
      // Long edges (false/case/exit, jumps, error paths) route orthogonally:
      // down the source's lane, one horizontal turn just above the target
      // row (where the corridor between rows is guaranteed free), then into
      // the target — instead of a straight line cutting through the nodes
      // stacked in between.
      { selector: 'edge.fAlt', style: { 'line-style': 'dashed', 'curve-style': 'taxi', 'taxi-direction': 'downward', 'taxi-turn': -34, 'taxi-turn-min-distance': 10 } },
      { selector: 'edge.fBack', style: { 'line-style': 'dashed', 'curve-style': 'unbundled-bezier', 'control-point-distances': [-70], 'control-point-weights': [0.5] } },
      { selector: 'edge.fErr', style: { 'line-style': 'dashed', 'curve-style': 'taxi', 'taxi-direction': 'downward', 'taxi-turn': -34, 'taxi-turn-min-distance': 10, 'line-color': t.issue, 'target-arrow-color': t.issue, color: t.issue } },
      { selector: 'edge.fJump', style: { 'line-style': 'dotted', 'curve-style': 'taxi', 'taxi-direction': 'downward', 'taxi-turn': -34, 'taxi-turn-min-distance': 10 } },
      // Fork fan-out is a first-class flow edge (slightly heavier); the join
      // collectors route orthogonally down their own (empty) lane corridor.
      { selector: 'edge.fFork', style: { width: 2.2 } },
      { selector: 'edge.fJoin', style: { width: 2.2, 'curve-style': 'taxi', 'taxi-direction': 'downward', 'taxi-turn': -34, 'taxi-turn-min-distance': 10 } },
      // Detached: dashed OPEN arrow — fire-and-forget, no failure propagation.
      { selector: 'edge.fDetach', style: { 'line-style': 'dashed', 'target-arrow-shape': 'vee' } },
    ];

    if (!flowCy) {
      flowCy = quietCytoscape({ container: document.getElementById('flowCy'), elements: eles, style: style, layout: { name: 'preset' }, wheelSensitivity: WHEEL_SENSITIVITY, boxSelectionEnabled: false, autounselectify: true });
      // Flowcharts are fixed documentation — never rearrangeable.
      flowCy.autolock(true);
      // Drill on DOUBLE-click only — single taps in a dense flowchart are
      // too easy to land accidentally.
      flowCy.on('dbltap', 'node.drill', function (ev) {
        var d = ev.target.data();
        drillFlow(d.callComp, d.callMethod);
      });
      // A clamped step shows its whole text on hover.
      flowCy.on('mouseover', 'node', function (ev) {
        var full = ev.target.data('full');
        var host = document.getElementById('flowCy');
        if (host) host.title = full || '';
      });
      flowCy.on('mouseout', 'node', function () {
        var host = document.getElementById('flowCy');
        if (host) host.title = '';
      });
    } else {
      flowCy.batch(function () { flowCy.elements().remove(); flowCy.add(eles); });
      flowCy.style(style);
    }
    flowCy.fit(undefined, 30);
  }
  function flowStepText(s) {
    switch (s.kind) {
      case 'branch': return '\\u25C7 if ' + (s.cond || s.text) + (s.onFalse !== undefined ? ' \\u2014 else \\u2192 ' + s.onFalse : '');
      case 'switch': return '\\u25C7 switch on ' + (s.on || s.text) + ' \\u2014 ' + (s.cases || []).map(function (c) { return c.value + ' \\u2192 ' + c.step; }).join(', ') + (s.defaultStep !== undefined ? ', default \\u2192 ' + s.defaultStep : '');
      case 'loop': return '\\u27F3 ' + (s.loopKind || 'forEach') + (s.over ? ' ' + s.over : '') + (s.cond ? ' while ' + s.cond : '') + (s.end !== undefined ? ' (body \\u2192 ' + s.end + ')' : '');
      case 'try': return '\\u26E8 try (body \\u2192 ' + s.end + ')' + (s.catches || []).map(function (c) { return ' \\u2014 on ' + c.error + ' \\u2192 ' + c.step; }).join('') + (s.fin !== undefined ? ' \\u2014 finally \\u2192 ' + s.fin : '');
      case 'parallel': return '\\u2225 parallel \\u2014 arms ' + (s.branches || []).map(function (b) { return (b.name ? b.name + ' ' : '') + '\\u2192 ' + b.step; }).join(', ') + (s.end !== undefined ? ' (join after ' + s.end + ')' : '');
      case 'jump': return '\\u21B7 \\u2192 step ' + s.to + (s.text ? ' \\u2014 ' + s.text : '');
      case 'return': return '\\u23CE return' + (s.outcome ? ' \\u2014 ' + s.outcome : '') + (s.text ? ' (' + s.text + ')' : '');
      case 'throw': return '\\u26A1 throw' + (s.err ? ' ' + s.err : '') + (s.text ? ' \\u2014 ' + s.text : '');
      case 'call': return s.text + (s.catches || []).map(function (c) { return ' \\u2014 on ' + c.error + ' \\u2192 ' + c.step; }).join('');
      default: return s.text;
    }
  }
  function renderFlowSteps() {
    var top = flowStack[flowStack.length - 1];
    var narrative = narrativeFor(top.comp, top.method);
    var el = document.getElementById('flowSteps');
    if (!narrative) {
      // No step-by-step narrative — show the method's contract + intent prose so
      // a drilled-in intent-only / contract-only method still explains itself.
      var intent = intentFor(top.comp, top.method);
      var mi = methodInfo(top.comp, top.method);
      var parts = ['<div class="fstep" style="opacity:.7">No step-by-step narrative \\u2014 showing intent / contract:</div>'];
      if (mi) {
        parts.push('<div class="fstep"><code>' + escText(mi.m.signature) + '</code>' + (mi.m.signatureFrom ? ' from <code>' + escText(mi.m.signatureFrom) + '</code>' : '') + '</div>');
        parts.push('<div class="fstep">' + escText(mi.m.description) + (mi.m.returns ? ' \\u2014 returns ' + escText(mi.m.returns) : '') + '</div>');
      }
      if (intent) parts.push('<div class="fstep" style="font-style:italic">' + escText(intent) + '</div>');
      if (!mi && !intent) parts.push('<div class="fstep">No intent or contract recorded for this method.</div>');
      el.innerHTML = parts.join('');
      return;
    }
    var html = narrative.steps.map(function (s) {
      var callHtml = '';
      if (s.call) {
        var callable = openable(s.call.component, s.call.method);
        callHtml = ' \\u2192 <span class="call' + (callable ? ' drillstep' : '') + '" data-dc="' + esc(s.call.component) + '" data-dm="' + esc(s.call.method) + '">'
          + esc(s.call.component + '.' + s.call.method + '()') + (callable ? ' \\u21B4' : '') + '</span>'
          + (s.detach ? ' <span style="opacity:.72">\\u21E2 detached \\u2014 fire &amp; forget</span>' : '');
      }
      var stepRef = REFS ? REFS.step(narrative.implementation || top.comp, top.method, s.n, s.call ? s.call.component : undefined, s.call ? s.call.method : undefined) : '';
      return '<div class="fstep">' + (s.title ? '<div class="ftitle" style="font-weight:600">' + esc(s.title) + '</div>' : '') + '<span class="num">' + s.n + '.</span> ' + escText(flowStepText(s)) + callHtml + (stepRef ? ' ' + copyButton(stepRef, 'copy ref') : '') + '</div>';
    }).join('');
    el.innerHTML = html;
    wireCopyButtons(el);
    // Single click on the styled step link drills in (it looks like a hyperlink,
    // so it behaves like one). The flowchart graph keeps double-click, since a
    // single tap in a dense chart is too easy to land accidentally.
    var drills = el.querySelectorAll('.drillstep');
    for (var i = 0; i < drills.length; i++) {
      (function (d) {
        d.addEventListener('click', function () { drillFlow(d.getAttribute('data-dc'), d.getAttribute('data-dm')); });
      })(drills[i]);
    }
  }
  function escText(s) { return esc(s); }
  function renderFlowModal() {
    renderFlowCrumb();
    renderFlowGraph();
    renderFlowSteps();
    var modal = document.getElementById('flowModal');
    if (modal.classList) modal.classList[flowMode === 'steps' ? 'add' : 'remove']('steps');
  }
  function openFlow(compId, method, mode) {
    flowStack = [{ comp: compId, method: method }];
    flowMode = mode || 'flow';
    var seg = document.getElementById('flowModeSeg');
    var btns = seg.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      if (btns[i].classList) btns[i].classList[btns[i].getAttribute('data-fm') === flowMode ? 'add' : 'remove']('active');
    }
    var modal = document.getElementById('flowModal');
    if (modal.classList) modal.classList.add('open');
    renderFlowModal();
    setTimeout(function () { if (flowCy) { flowCy.resize(); flowCy.fit(undefined, 30); } }, 60);
  }
  function closeFlow() {
    var modal = document.getElementById('flowModal');
    if (modal.classList) { modal.classList.remove('open'); modal.classList.remove('steps'); }
  }
  document.getElementById('flowClose').addEventListener('click', closeFlow);
  document.getElementById('flowBack').addEventListener('click', function () { if (flowStack.length > 1) { flowStack.pop(); renderFlowModal(); } });
  document.getElementById('flowErrToggle').addEventListener('click', function () {
    flowHideErr = !flowHideErr;
    var b = document.getElementById('flowErrToggle');
    b.textContent = flowHideErr ? 'Show error paths' : 'Hide error paths';
    if (!flowStack.length) return;
    renderFlowGraph();
    if (flowCy) flowCy.fit(undefined, 30);
  });
  (function () {
    var seg = document.getElementById('flowModeSeg');
    var btns = seg.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      (function (b) {
        b.addEventListener('click', function () {
          flowMode = b.getAttribute('data-fm');
          for (var j = 0; j < btns.length; j++) {
            if (btns[j].classList) btns[j].classList[btns[j] === b ? 'add' : 'remove']('active');
          }
          renderFlowModal();
          setTimeout(function () { if (flowCy && flowMode === 'flow') { flowCy.resize(); flowCy.fit(undefined, 30); } }, 60);
        });
      })(btns[i]);
    }
  })();

  // Flow exports: build a small synthetic model so the same draw.io/Excalidraw
  // builders produce editable flowcharts (using the flow's current positions).
  function flowExportModel() {
    var top = flowStack[flowStack.length - 1];
    var narrative = narrativeFor(top.comp, top.method) || { steps: [] };
    var graph = buildFlowGraph(narrative);
    if (flowHideErr) graph = pruneErrorPaths(graph);
    var comps = [], edges = [];
    comps.push({ id: 'start', name: flowTitle() + '()', subsystem: 'flow', componentType: 'Start', public: false, owns: [] });
    graph.steps.forEach(function (s) {
      var name = flowStepLabel(s) + (s.call && !s.detach ? ' \\u2192 ' + s.call.component + '.' + s.call.method + '()' : '');
      comps.push({ id: 'n' + s.n, name: name, subsystem: 'flow', componentType: (s.kind === 'call' || s.kind === 'dispatch' || s.kind === 'register') ? 'Call' : 'Step', public: false, owns: [] });
    });
    // Virtual flow nodes (join bars, detached-call ghosts) export as plain
    // steps so the editable diagrams keep the fan-out/join and detachment.
    (graph.joins || []).forEach(function (j) {
      comps.push({ id: 'n' + j.id, name: '\\u2225 join \\u2014 all ' + j.arms + ' arms', subsystem: 'flow', componentType: 'Step', public: false, owns: [] });
    });
    (graph.detached || []).forEach(function (d) {
      comps.push({ id: 'n' + d.id, name: d.comp + '.' + d.method + '() \\u2014 detached', subsystem: 'flow', componentType: 'Call', public: false, owns: [] });
    });
    if (graph.first !== null) edges.push({ from: 'start', to: 'n' + graph.first, cross: false });
    graph.edges.forEach(function (e) {
      edges.push({ from: 'n' + e.from, to: 'n' + e.to, cross: e.kind === 'error' });
    });
    return {
      system: { name: MODEL.system.name },
      generatedAt: MODEL.generatedAt,
      subsystems: [{ id: 'flow', name: flowTitle() + '()' }],
      components: comps,
      edges: edges,
    };
  }
  function flowHarvestLayout() {
    var boxes = {};
    var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    flowCy.nodes().forEach(function (n) {
      var bb = n.boundingBox({ includeLabels: false, includeOverlays: false });
      boxes[n.id()] = { x: bb.x1, y: bb.y1, w: bb.w, h: bb.h };
      minX = Math.min(minX, bb.x1); minY = Math.min(minY, bb.y1);
      maxX = Math.max(maxX, bb.x2); maxY = Math.max(maxY, bb.y2);
    });
    var subs = { flow: { x: minX - 24, y: minY - 42, w: (maxX - minX) + 48, h: (maxY - minY) + 66, collapsed: false } };
    return { boxes: boxes, subs: subs };
  }
  function flowFileBase() { return flowTitle().replace(/[^a-zA-Z0-9_.-]/g, '-') + '-flow'; }
  document.getElementById('flowExpPng').addEventListener('click', function () { if (flowCy) downloadPng(flowCy, flowFileBase() + '.png'); });
  document.getElementById('flowExpDrawio').addEventListener('click', function () {
    if (flowCy) downloadText(flowFileBase() + '.drawio', buildDrawioXml(flowExportModel(), flowHarvestLayout()), 'application/xml');
  });
  document.getElementById('flowExpExcalidraw').addEventListener('click', function () {
    if (flowCy) downloadText(flowFileBase() + '.excalidraw', buildExcalidrawScene(flowExportModel(), flowHarvestLayout()), 'application/json');
  });

  // ---- detail sidebar -------------------------------------------------------------
  var panel = document.getElementById('panel');
  // Spec text (names, ids, prose) is written by whoever may edit the design, so
  // every piece of it built into HTML goes through esc — quotes included, since
  // much of it lands inside attribute values.
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function chip(label, kind, target) {
    return '<span class="chip" data-kind="' + kind + '" data-id="' + esc(target) + '">' + esc(label) + '</span>';
  }
  function staticChip(label) { return '<span class="chip">' + esc(label) + '</span>'; }
  // Resolve a signature type reference (possibly wrapped: Foo[], Array<Foo>)
  // to a defined type id, for click-through from method cards into the ERD.
  function typeIdFor(ref) {
    if (!ref) return null;
    var r = String(ref).toLowerCase();
    for (var i = 0; i < MODEL.types.length; i++) {
      var t2 = MODEL.types[i];
      if (r === t2.id.toLowerCase() || r === t2.name.toLowerCase()) return t2.id;
    }
    for (var j = 0; j < MODEL.types.length; j++) {
      var t3 = MODEL.types[j];
      if (t3.name.length > 2 && r.indexOf(t3.name.toLowerCase()) >= 0) return t3.id;
    }
    return null;
  }
  function typeRefHtml(ref) {
    var tid = typeIdFor(ref);
    return tid ? chip(ref, 'type', tid) : esc(ref);
  }
  function section(title, count, inner, open) {
    if (count === 0) return '';
    return '<details' + (open ? ' open' : '') + '><summary>' + esc(title)
      + (count !== null ? '<span class="count">' + count + '</span>' : '') + '</summary><div class="inner">' + inner + '</div></details>';
  }
  function issueHtml(list) {
    return list.map(function (i) {
      return '<div class="issue ' + esc(i.severity) + '"><code>' + esc(i.code) + '</code><span class="sev">' + esc(i.severity) + '</span><br>' + esc(i.message) + '</div>';
    }).join('');
  }

  // Focus mode: lift the selected element's own edges above everything and let
  // the rest recede, so its relations read clearly in a busy graph.
  function clearFocus() {
    cy.elements().removeClass('defocus edgeFocus edgeOut edgeIn edgeEnd');
    if (typeof edgeOverlay !== 'undefined' && edgeOverlay) edgeOverlay.stopFlow();
  }
  // Reach (render step 3): the selected box (with what it holds), every box it reaches by following
  // links (drawn lines but implements) in their direction, transitively, and the lines between them
  // stay; everything else recedes, callers included. The travelling dot runs along every line kept.
  function applyReach(core) {
    var reached = core, frontier = core, lines = cy.collection();
    for (var guard = 0; frontier.length && guard < 10000; guard++) {
      var out = frontier.connectedEdges().filter(function (e) {
        return frontier.contains(e.source()) && !e.hasClass('k-implements') && !e.hasClass('datacoupling') && !e.hasClass('revealEdge');
      });
      lines = lines.union(out);
      var next = out.targets().not(reached);
      // A box reached through a line onto a port or a container keeps what it holds out of it.
      reached = reached.union(next);
      frontier = next;
    }
    var keep = reached.union(lines);
    keep = keep.union(reached.ancestors());
    cy.elements().addClass('defocus');
    keep.removeClass('defocus');
    lines.addClass('edgeOut');
    if (typeof edgeOverlay !== 'undefined' && edgeOverlay) edgeOverlay.startFlow(cy.collection(), lines);
  }
  var reachOn = false;
  function renderReachButton() {
    var b = document.getElementById('reachBtn');
    if (!b) return;
    if (b.setAttribute) b.setAttribute('aria-pressed', reachOn ? 'true' : 'false');
    b.title = reachOn
      ? 'Selecting a box focuses its direct neighbours again'
      : 'Selecting a box focuses everything it reaches by following its links, callers dimmed';
  }
  function setReach(on) {
    reachOn = !!on;
    renderReachButton();
    if (state.selected && (state.selectedKind === 'component' || state.selectedKind === 'subsystem' || state.selectedKind === 'group')) {
      var node = nodeForRef(state.selectedKind, state.selected);
      if (node.length) applyFocus(node);
    }
  }
  (function () {
    var b = document.getElementById('reachBtn');
    if (!b || !b.addEventListener) return;
    b.addEventListener('click', function () { setReach(!reachOn); });
    renderReachButton();
  })();
  // A clicked line: it and the two boxes it joins stand out, everything else recedes.
  function focusEdge(edge) {
    clearFocus();
    var ends = edge.connectedNodes();
    var keep = edge.union(ends).union(ends.ancestors());
    cy.elements().addClass('defocus');
    keep.removeClass('defocus');
    edge.addClass('edgeFocus');
    ends.addClass('edgeEnd');
  }
  function applyFocus(node) {
    clearFocus();
    if (!node || !node.length) return;
    var core = node;
    if (node.isParent && node.isParent()) core = core.union(node.descendants());
    if (reachOn) { applyReach(core); return; }
    var edges = core.connectedEdges();
    // A top-level box focuses its EXTERNAL relations (not its own internal
    // wiring); an inner tile or a port focuses the edges WITHIN its boundary too.
    if (!(node.isChild && node.isChild())) edges = edges.not('.inneredge');
    if (!edges.length) return; // isolated node — nothing to spotlight
    var reveal = edges.filter('.revealEdge');   // keep visible, keep its own style
    var colorable = edges.not('.revealEdge');
    var keep = core.union(edges).union(edges.connectedNodes());
    keep = keep.union(keep.ancestors());
    cy.elements().addClass('defocus');
    keep.removeClass('defocus');
    // Colour by direction: outgoing (this → dependency) vs incoming (← dependent).
    var outE = colorable.filter(function (e) { return core.contains(e.source()) && !core.contains(e.target()); });
    var inE = colorable.filter(function (e) { return core.contains(e.target()) && !core.contains(e.source()); });
    outE.addClass('edgeOut').removeClass('defocus');
    inE.addClass('edgeIn').removeClass('defocus');
    colorable.not(outE).not(inE).addClass('edgeFocus').removeClass('defocus');
    reveal.removeClass('defocus');
    if (typeof edgeOverlay !== 'undefined' && edgeOverlay) edgeOverlay.startFlow(inE, outE);
  }

  // The Findings panel: EVERY finding of the model, errors first, then warnings, then notices - including one
  // naming no spec (a spec that failed to load, a project-level finding), which no node carries. A finding that
  // names a drawn spec focuses that node on click (opening the view that holds it).
  function findingKind(specId) {
    if (!specId) return null;
    if (compById[specId]) return 'component';
    if (subById[specId]) return 'subsystem';
    for (var t = 0; t < MODEL.types.length; t++) if (MODEL.types[t].id === specId) return 'type';
    return null;
  }
  function findingsHtml() {
    var rank = { error: 0, warning: 1, notice: 2 };
    var sorted = MODEL.issues.slice().sort(function (a, b) {
      var ra = rank[a.severity] === undefined ? 3 : rank[a.severity];
      var rb = rank[b.severity] === undefined ? 3 : rank[b.severity];
      return ra - rb;
    });
    return sorted.map(function (i) {
      var kind = findingKind(i.specId);
      var where = kind ? '' : '<span class="where">' + (i.specId ? esc(i.specId) + ' \u00B7 ' : '') + 'project</span>';
      return '<div class="issue ' + esc(i.severity) + '"' + (kind ? ' data-find-kind="' + kind + '" data-find-id="' + esc(i.specId) + '"' : '') + '>'
        + '<code>' + esc(i.code) + '</code><span class="sev">' + esc(i.severity) + '</span>' + where + '<br>' + esc(i.message) + '</div>';
    }).join('');
  }
  function focusFinding(kind, id) {
    if (kind !== 'type' && !nodeForRef(kind, id).length) {
      var scope;
      if (kind === 'component') {
        scope = compById[id] && compById[id].subsystem ? { kind: 'subsystem', id: compById[id].subsystem } : { kind: 'system', id: null };
      } else {
        var cut = id.lastIndexOf('::');
        scope = cut >= 0 ? { kind: 'subsystem', id: id.slice(0, cut) } : { kind: 'system', id: null };
      }
      var inGroup = kind === 'component' || kind === 'subsystem' ? entryGroupChain({ kind: kind, id: id }) : [];
      state.view = inGroup.length ? { kind: 'group', id: inGroup[inGroup.length - 1] } : scope;
      state.typesRenderAll = false;
      rebuild(true);
      notifyViewChange();
    }
    select(kind, id, true);
  }
  function select(kind, id, focus) {
    // Selecting a type from a component view (param chip, "Used by" chip…)
    // switches into the ERD first, keeping the current subsystem scope.
    if (kind === 'type' && state.view.kind !== 'types' && state.view.kind !== 'databases') {
      state.view = { kind: 'types', id: typesScopeFromView() };
      rebuild(true);
      notifyViewChange();
    } else if (kind === 'component' && (state.view.kind === 'types' || state.view.kind === 'databases')) {
      var c = compById[id];
      state.view = { kind: 'subsystem', id: c ? c.subsystem : null };
      rebuild(true);
      notifyViewChange();
    }
    state.selectedKind = kind;
    state.selected = id;
    cy.nodes().removeClass('sel');
    cy.edges().removeClass('fieldhl');
    if (id) {
      var node = kind === 'relation' ? cy.collection() : nodeForRef(kind, id);
      if (node.length) {
        node.addClass('sel');
        applyFocus(node);
        if (focus) cy.animate({ center: { eles: node }, duration: 250 });
      } else { clearFocus(); }
    } else { clearFocus(); }
    renderPanel();
    showRefBar(kind === 'component' && compById[id] && REFS ? REFS.component(compById[id].subsystem, id) : '');
  }

  function openViewButton(kind, id, hasKids) {
    if (!hasKids) return '';
    return '<div class="openbtn"><button class="tbtn" data-open-kind="' + kind + '" data-open-id="' + esc(id) + '">\\u25B8 Open as view</button></div>';
  }

  // ---- OpenAPI affordance ---------------------------------------------------
  // A component "exposes an API" when any of its contract methods carries an HTTP
  // endpoint. The details panel offers a "View OpenAPI" button that opens the
  // project's rendered surface: in the web app via the host hook (opts.onOpenApi),
  // on a served shared page as a sibling path (/share/<token>/openapi). In a
  // downloaded standalone file (file://) there is no server, so it is hidden.
  function componentExposesApi(c) {
    return (c.interfaces || []).some(function (i) {
      return (i.methods || []).some(function (m) { return m.endpoint && m.endpoint.transport === 'HTTP'; });
    });
  }
  function openApiSiblingHref() {
    if (typeof window === 'undefined' || !/^https?:$/.test(window.location.protocol)) return null;
    return window.location.pathname.replace(/\\/$/, '') + '/openapi';
  }
  function openApiAllowed() {
    // A host with no OpenAPI page to open (the static demo) turns the affordance off.
    if (typeof opts !== 'undefined' && opts && opts.hideOpenApi) return false;
    return (typeof opts !== 'undefined' && opts && opts.onOpenApi) || openApiSiblingHref() !== null;
  }
  // The OpenAPI document is a PROJECT-level artifact (the whole project's external
  // gateway surface), so the affordance is offered up the whole hierarchy where
  // it is contextually relevant: a portal that exposes HTTP, its subsystem, and
  // the project root — each opens the same project surface.
  function subsystemExposesApi(sid) {
    return MODEL.components.some(function (x) {
      return (x.subsystem === sid || (x.subsystem || '').indexOf(sid + '::') === 0) && componentExposesApi(x);
    });
  }
  function projectExposesApi() {
    return MODEL.components.some(componentExposesApi);
  }
  // tag = the component's L0 gateway entry id (its section in the combined spec),
  // so a portal deep-links straight to its own operations; a subsystem/project
  // passes '' and opens the whole combined document.
  // Host-provided project actions (the dev page's approval cockpit): opts.projectActions(ref) answers
  // null or { status, actions: [{ id, label, primary }] } for the system root or a member project.
  function projectActionsHtml(ref) {
    if (typeof opts === 'undefined' || !opts || typeof opts.projectActions !== 'function') return '';
    var pa = null;
    try { pa = opts.projectActions(ref); } catch (e) { pa = null; }
    if (!pa) return '';
    var h = '<div class="actlabel">Project</div>' + (pa.status ? '<div class="pstatus">' + esc(pa.status) + '</div>' : '');
    (pa.actions || []).forEach(function (a) {
      h += '<div class="openbtn"><button class="tbtn' + (a.primary ? ' primary' : '') + '" data-projaction-id="' + esc(a.id) + '" data-projaction-kind="' + esc(ref.kind) + '"'
        + (ref.alias ? ' data-projaction-alias="' + esc(ref.alias) + '"' : '') + '>' + esc(a.label) + '</button></div>';
    });
    return h;
  }
  // The chosen tab survives selections (not reloads).
  var panelTab = 'details';
  function openApiButton(exposes, tag) {
    if (!exposes || !openApiAllowed()) return '';
    return '<div class="openbtn"><button class="tbtn" data-openapi-tag="' + esc(tag || '') + '">\\u25A4 View OpenAPI \\u2197</button></div>';
  }
  // "Open in Specs" — deep-links the focused spec into the hosted Specs value
  // editor via a host hook (opts.onOpenSpec). Hidden when no host provides it
  // (standalone file, shared page): those have no editor to open. kind is the
  // spec layer, id its qualified spec id.
  function openSpecButton(kind, id) {
    if (typeof opts === 'undefined' || !opts || typeof opts.onOpenSpec !== 'function') return '';
    return '<div class="openbtn"><button class="tbtn" data-openspec-kind="' + kind + '" data-openspec-id="' + esc(id) + '">\\u270E Open in Specs \\u2197</button></div>';
  }

  // Host-provided panel extras (the dev page's agent review): opts.panelExtras(focus, mount) draws a section at
  // the end of the details pane for what the panel shows (focus: { kind, id, scope } or null). It may return a
  // cleanup, run before the next draw and when the canvas is torn down.
  var panelExtrasCleanup = null;
  function renderPanelExtras(focus) {
    if (typeof opts === 'undefined' || !opts || typeof opts.panelExtras !== 'function') return;
    var pane = panel.querySelector('[data-pane="details"]');
    if (!pane) return;
    var mount = document.createElement('div');
    mount.className = 'pextras';
    pane.appendChild(mount);
    try {
      var cleanup = opts.panelExtras(focus, mount);
      if (typeof cleanup === 'function') panelExtrasCleanup = cleanup;
    } catch (e) { /* ignore */ }
  }

  function renderPanel() {
    var head = '', body = '', acts = '', projRef = null, rootPanel = false;
    // With nothing selected, describe the CURRENT VIEW SCOPE rather than the
    // root system — so drilling into a subsystem/component shows that scope's
    // details, and the breadcrumb still walks back up to the parent.
    var focusKind = state.selectedKind, focusId = state.selected, scopeFocus = false;
    if (!focusKind) {
      scopeFocus = true;
      if (state.view.kind === 'subsystem') { focusKind = 'subsystem'; focusId = state.view.id; }
      else if (state.view.kind === 'component') { focusKind = 'component'; focusId = state.view.id; }
      else if (state.view.kind === 'group') { focusKind = 'group'; focusId = state.view.id; }
      else if (state.view.kind === 'types' && state.view.id) { focusKind = 'subsystem'; focusId = state.view.id; }
    }
    if (focusKind === 'component' && compById[focusId]) {
      var c = compById[focusId];
      head = '<h2>' + esc(c.name) + '</h2>'
        + staticChip('\\u00AB' + (c.abstract ? 'abstract ' : '') + c.componentType + (c.transport ? '/' + c.transport : '') + '\\u00BB')
        + (c.public ? staticChip('published') : '')
        + (c.status ? staticChip(c.status) : '')
        + (scopeFocus ? staticChip('current view') : '')
        + chip(c.subsystem, 'subsystem', c.subsystem);
      acts += (scopeFocus ? '' : openViewButton('component', c.id, c.owns.length > 0))
        + openApiButton(componentExposesApi(c), c.id)
        + openSpecButton('component', c.id);

      var linkedTypes = MODEL.types.filter(function (t) { return t.componentClass === c.id; });
      body += '<p class="desc">' + esc(c.description) + '</p>';

      var extHtml = '';
      if (c.externalLinks && c.externalLinks.length) {
        extHtml = section('External links', c.externalLinks.length, c.externalLinks.map(function (l) {
          var label = l.label || l.url;
          var tag = l.type === 'implementation' ? staticChip('source') : '';
          var lu = String(l.url).toLowerCase();
          var local = ['http://localhost', 'http://127.0.0.1'].some(function (p) { return lu.indexOf(p) === 0 && (lu.length === p.length || ':/?#'.indexOf(lu.charAt(p.length)) >= 0); });
          if (lu.indexOf('https://') !== 0 && !local) {
            return '<div class="method">' + tag + esc(label) + ' <span class="desc">(unsafe link not shown)</span></div>';
          }
          return '<div class="method">' + tag + '<a href="' + esc(l.url) + '" target="_blank" rel="noopener" style="color:var(--accent);word-break:break-all">' + esc(label) + ' \\u2197</a></div>';
        }).join(''), true);
      }

      // Source files: only where a host can open them (opts.onOpenSource, the dev page); never on a shared page, a downloaded file or hosted.
      if (c.sources && c.sources.length && typeof opts !== 'undefined' && opts && typeof opts.onOpenSource === 'function') {
        acts += '<div class="actlabel">Source files</div>' + c.sources.map(function (s) {
          return '<div class="openbtn"><button class="tbtn" data-opensource-file="' + esc(s.file) + '" title="Open in editor">\\u270E ' + esc(s.file) + '</button></div>'
            + ((s.sharedWith && s.sharedWith.length) ? '<div class="actnote">shared with ' + s.sharedWith.map(esc).join(', ') + '</div>' : '')
            + ((s.methods && s.methods.length) ? '<div class="actnote">' + s.methods.map(esc).join(', ') + '</div>' : '');
        }).join('');
      }

      var depInner = (c.dependsOn.length ? c.dependsOn.map(function (d) { return chip(d, 'component', d); }).join('') : '<span class="desc">none</span>')
        + (c.owns.length ? '<div style="margin-top:8px"><b style="font-size:11px">Owns:</b><br>' + c.owns.map(function (d) { return chip(d, 'component', d); }).join('') + '</div>' : '');
      body += section('Dependencies', c.dependsOn.length + c.owns.length, depInner, true);

      // Methods: contracts + narratives unified — each method card links to its
      // narrative (flowchart or numbered steps) instead of dumping steps inline.
      var methodCount = 0;
      var intfInner = c.interfaces.map(function (intf) {
        methodCount += intf.methods.length;
        return '<div style="margin:6px 0 2px"><b>' + esc(intf.name) + '</b> <code style="font-size:10.5px;display:inline">' + esc(intf.id) + '</code></div>'
          + intf.methods.map(function (m) {
            var hasNarr = !!narrativeFor(c.id, m.name);
            var mIntent = null;
            (c.intents || []).forEach(function (x) { if (x.method === m.name) mIntent = x.text; });
            return '<div class="method"><div class="mname">' + esc(m.name) + '<span class="grow"></span>'
              + (REFS ? copyButton(REFS.method(c.id, m.name)) : '')
              + (hasNarr
                ? '<button class="flowbtn" data-flow-comp="' + esc(c.id) + '" data-flow-method="' + esc(m.name) + '" data-flow-mode="flow">flow \\u25F7</button>'
                  + '<button class="flowbtn" data-flow-comp="' + esc(c.id) + '" data-flow-method="' + esc(m.name) + '" data-flow-mode="steps">steps</button>'
                : mIntent
                  ? '<span class="chip">intent</span>'
                  : '<span class="chip" style="opacity:.6">no narrative</span>')
              + '</div>'
              + '<code>' + esc(m.signature) + '</code>'
              + (m.signatureFrom ? '<div class="mdesc">signature from <code style="display:inline">' + esc(m.signatureFrom) + '</code></div>' : '')
              + '<div class="mdesc">' + esc(m.description) + ' \\u2014 returns ' + typeRefHtml(m.returns) + '</div>'
              + (mIntent && !hasNarr ? '<div class="mdesc" style="font-style:italic">' + esc(mIntent) + '</div>' : '')
              + (m.params ? '<div class="mdesc">params: ' + m.params.map(function (p) { return esc(p.name) + ': ' + typeRefHtml(p.type); }).join(', ') + '</div>' : '')
              + (m.endpoint ? '<code>' + esc(JSON.stringify(m.endpoint)) + '</code>' : '')
              + (m.guarantees ? '<div style="margin-top:4px">' + m.guarantees.map(staticChip).join('') + '</div>' : '')
              + '</div>';
          }).join('');
      }).join('');
      // narratives without a matching contract method (edge case) still reachable
      var orphanNarrs = c.narratives.filter(function (n) {
        return !c.interfaces.some(function (intf) { return intf.methods.some(function (m) { return m.name === n.method; }); });
      });
      if (orphanNarrs.length) {
        intfInner += orphanNarrs.map(function (n) {
          return '<div class="method"><div class="mname">' + esc(n.method) + '() <span class="grow"></span>'
            + '<button class="flowbtn" data-flow-comp="' + esc(c.id) + '" data-flow-method="' + esc(n.method) + '" data-flow-mode="flow">flow \\u25F7</button>'
            + '<button class="flowbtn" data-flow-comp="' + esc(c.id) + '" data-flow-method="' + esc(n.method) + '" data-flow-mode="steps">steps</button>'
            + '</div><div class="mdesc">narrative without a contract method</div></div>';
        }).join('');
      }
      if (c.interfaces.length || orphanNarrs.length) body += section('Methods', methodCount + orphanNarrs.length, intfInner, true);
      body += section('Linked types', linkedTypes.length, linkedTypes.map(function (t) { return chip(t.id, 'type', t.id); }).join(' '), true);
      body += extHtml;

      var iss = issuesBySpec[c.id];
      if (iss) body += section('Validation issues', iss.length, issueHtml(iss), true);
    } else if (focusKind === 'external') {
      var pn2 = cy.getElementById(state.selected);
      var pd = pn2.length ? pn2.data() : null;
      if (pd) {
        var xt = compById[pd.extId];
        head = '<h2>' + esc(xt ? xt.name : pd.extId) + '</h2>'
          + staticChip(pd.dir === 'in' ? '\\u21E0 external caller' : 'external dependency \\u21E2')
          + (xt ? staticChip('\\u00AB' + xt.componentType + (xt.transport ? '/' + xt.transport : '') + '\\u00BB') : '')
          + (xt ? chip(xt.subsystem, 'subsystem', xt.subsystem) : '');
        body += '<p class="desc">' + (pd.dir === 'in'
          ? 'Lives outside this box and depends on something inside it. The dashed line shows the actual cross-boundary link while this port is selected.'
          : 'A dependency of this box\\u2019s internals that lives outside it. The dashed line shows the actual cross-boundary link while this port is selected.') + '</p>';
        if (xt) {
          body += section('External component', null,
            chip(xt.id, 'component', xt.id) + '<div class="mdesc">' + esc(xt.description) + '</div>', true);
        }
        var via = pd.viaKids || [];
        if (via.length) {
          body += section(pd.dir === 'in' ? 'Enters through' : 'Used by (inside this box)', via.length,
            via.map(function (v) { return chip(v.label, v.kind, v.id); }).join(''), true);
        }
      }
    } else if (focusKind === 'relation') {
      var rl = String(focusId).split('|').map(function (rid) { return REL_BY_ID[rid]; }).filter(Boolean);
      head = '<h2>' + esc(rl.length === 1 ? relationName(rl[0]) : rl.length + ' relations') + '</h2>' + staticChip('relation');
      body += rl.map(relationHtml).join('');
    } else if (focusKind === 'type') {
      var ty = null;
      MODEL.types.forEach(function (t2) { if (t2.id === focusId) ty = t2; });
      if (ty) {
        head = '<h2>' + esc(ty.name) + '</h2>' + staticChip('\\u00AB' + ty.kind + '\\u00BB')
          + (ty.subsystem ? chip(ty.subsystem, 'subsystem', ty.subsystem) : staticChip('system-level shared'));
        acts += openSpecButton('type', ty.id);
        
        if (ty.componentClass) {
          head += '<div style="margin-top:6px"><b style="font-size:11px">Class Component:</b> ' + chip(ty.componentClass, 'component', ty.componentClass) + '</div>';
        }
        if (ty.database) {
          var dbName = ty.database;
          if (MODEL.system.databases) {
            var dbSpec = MODEL.system.databases.find(function(d) { return d.id === ty.database; });
            if (dbSpec) dbName = dbSpec.name;
          }
          head += '<div style="margin-top:6px"><b style="font-size:11px">Database Table:</b> ' + staticChip(dbName + '.' + (ty.table || ty.id)) + '</div>';
        }
        if (ty.linkedEntity) {
          head += '<div style="margin-top:6px"><b style="font-size:11px">Linked System Entity:</b> ' + chip(ty.linkedEntity, 'type', ty.linkedEntity) + '</div>';
        }
        var mappingTables = MODEL.types.filter(function (t) { return t.linkedEntity === ty.id; });
        if (mappingTables.length) {
          head += '<div style="margin-top:6px"><b style="font-size:11px">Database Table Mapping:</b> '
            + mappingTables.map(function (t) { return chip(t.id, 'type', t.id); }).join(' ')
            + '</div>';
        }

        var fieldsInner = ty.fields.length
          ? ty.fields.map(function (f) {
              var fk = null;
              MODEL.typeEdges.forEach(function (e2) { if (!fk && e2.from === ty.id && e2.field === f.name) fk = e2; });
              var keyLabel = f.key === 'primary' ? 'PK' : f.key === 'unique' ? 'unique' : f.key === 'foreign' ? 'FK' : '';
              if (!keyLabel && f.references) keyLabel = 'FK';
              
              var refHtml = '';
              if (f.references) {
                var targetTypeId = f.references.split('.')[0];
                var targetExists = MODEL.types.some(function(t) { return t.id === targetTypeId; });
                refHtml = '<div class="mdesc">References: ' + (targetExists ? chip(f.references, 'type', targetTypeId) : esc(f.references)) + '</div>';
              } else if (fk) {
                refHtml = '<div class="mdesc">FK \\u2192 ' + chip(fk.to + ' [' + (fk.card || '1') + ']', 'type', fk.to) + '</div>';
              }

              return '<div class="method"><div class="mname">' + esc(f.name)
                + (keyLabel ? ' <span class="chip">' + keyLabel + '</span>' : '')
                + (f.optional ? ' <span class="chip" style="opacity:.7">optional</span>' : '')
                + (ty.discriminator === f.name ? ' <span class="chip">discriminator</span>' : '')
                + (f.when && f.when.length ? ' <span class="chip" style="opacity:.7">when ' + esc(f.when.join(', ')) + '</span>' : '')
                + '</div><code>' + esc(f.type) + '</code>'
                + refHtml
                + '</div>';
            }).join('')
          : '<span class="desc">no fields</span>';
        if (ty.signature) {
          body += section('Signature', 1, '<div class="method"><code>' + esc(ty.signature) + '</code></div>', true);
        } else if (ty.holds) {
          body += section('Holds', 1, '<div class="method"><code>' + esc(ty.holds) + '</code>'
            + '<div class="mdesc">A named scalar: one ' + esc(ty.holds) + ' under this name.</div></div>', true);
        } else if (ty.values) {
          body += section('Values', ty.values.length, ty.values.length
            ? ty.values.map(function (v) {
                return '<div class="method"><div class="mname">' + esc(v.name) + '</div>'
                  + (v.description ? '<div class="mdesc">' + esc(v.description) + '</div>' : '')
                  + '</div>';
              }).join('')
            : '<span class="desc">no values</span>', true);
        } else {
          body += section('Fields', ty.fields.length, fieldsInner, true);
        }
        if (ty.usedBy && ty.usedBy.length) {
          body += section('Used by methods', ty.usedBy.length, ty.usedBy.map(function (u) {
            return chip(u.component + '.' + u.method + '()', 'component', u.component);
          }).join(''), true);
        }
        if (ty.methods.length) {
          body += section('Methods (pure intrinsic)', ty.methods.length, ty.methods.map(function (m2) {
            return '<div class="method"><div class="mname">' + esc(m2.name) + '</div><code>' + esc(m2.signature) + '</code><div class="mdesc">' + esc(m2.description || '') + ' \\u2014 returns <code style="display:inline">' + esc(m2.returns) + '</code></div></div>';
          }).join(''), true);
        }
        var refsOut = MODEL.typeEdges.filter(function (e2) { return e2.from === ty.id; });
        var refsIn = MODEL.typeEdges.filter(function (e2) { return e2.to === ty.id; });
        if (refsOut.length || refsIn.length) {
          var refInner = (refsOut.length ? '<div class="mdesc"><b>References:</b></div>' + refsOut.map(function (e2) { return chip(e2.to + ' \\u00B7 ' + e2.field + ' [' + (e2.card || '1') + ']', 'type', e2.to); }).join('') : '')
            + (refsIn.length ? '<div class="mdesc" style="margin-top:6px"><b>Referenced by:</b></div>' + refsIn.map(function (e2) { return chip(e2.from + ' \\u00B7 ' + e2.field + ' [' + (e2.card || '1') + ']', 'type', e2.from); }).join('') : '');
          body += section('Relations', refsOut.length + refsIn.length, refInner, true);
        }
        var issT = issuesBySpec[ty.id];
        if (issT) body += section('Validation issues', issT.length, issueHtml(issT), true);
      }
    } else if (focusKind === 'group' && groupById[focusId]) {
      var gr = groupById[focusId];
      var grKids = childrenOf({ kind: 'group', id: gr.id });
      head = '<h2>' + esc(gr.name) + '</h2>' + staticChip(gr.holds + ' group') + staticChip(groupCountLabel(gr.id))
        + (scopeFocus ? staticChip('current view') : '');
      acts += scopeFocus ? '' : openViewButton('group', gr.id, grKids.length > 0);
      if (gr.intent) body += '<p class="desc"><b>Intent.</b> ' + esc(gr.intent) + '</p>';
      if (gr.responsibility) body += '<p class="desc"><b>Responsibility.</b> ' + esc(gr.responsibility) + '</p>';
      body += section('Members', grKids.length, grKids.map(function (k) { return chip(nameOf(k), k.kind, k.id); }).join(''), true);
      var grIssues = groupIssuesOf(gr.id);
      if (grIssues.length) body += section('Validation issues in members', grIssues.length, issueHtml(grIssues), true);
    } else if (focusKind === 'subsystem' && subById[focusId]) {
      var s = subById[focusId];
      var subKids = childSubsOf(s.id).length + childCompsOf(s.id).length;
      head = '<h2>' + esc(s.name) + '</h2>' + staticChip('subsystem')
        + (s.targetLanguage ? staticChip(s.targetLanguage) : '')
        + (s.status ? staticChip(s.status) : '')
        + (scopeFocus ? staticChip('current view') : '')
        + (s.project ? staticChip(s.external ? 'external project' : 'project') : '')
        + (s.storage ? staticChip(s.storage) : '');
      // A member project's portals are not in THIS project's OpenAPI document: no button for it.
      acts += (scopeFocus ? '' : openViewButton('subsystem', s.id, subKids > 0))
        + openApiButton(!s.project && subsystemExposesApi(s.id), '')
        + openSpecButton('subsystem', s.id)
        + openProjectButton(s);
      if (s.project) projRef = { kind: 'member', alias: s.name };
      body += '<p class="desc">' + esc(s.description) + '</p>';
      var nodeRels = relationsTouching(s.id);
      if (nodeRels.length) body += section('Relations', nodeRels.length, nodeRels.map(relationHtml).join(''), true);
      else if (s.project && HAS_CONSUMPTION && !HAS_RELATIONS) body += section('Relations', null, '<span class="desc">relation health was not checked</span>', true);
      var subs2 = childSubsOf(s.id);
      body += section('Nested subsystems', subs2.length, subs2.map(function (s2) { return chip(s2.id, 'subsystem', s2.id); }).join(''), true);
      var comps = childCompsOf(s.id);
      body += section('Components', comps.length, comps.map(function (c2) { return chip(c2.id, 'component', c2.id); }).join(''), true);
      body += section('Trusted links (fast lanes)', s.trustedLinks.length, s.trustedLinks.map(function (t2) {
        return '<div class="method">' + chip(t2.subsystem, 'subsystem', t2.subsystem) + '<div class="mdesc">' + esc(t2.reason) + '</div></div>';
      }).join(''), true);
      var iss2 = issuesBySpec[s.id];
      if (iss2) body += section('Validation issues', iss2.length, issueHtml(iss2), true);
    } else {
      head = '<h2>' + esc(MODEL.system.name) + '</h2>'
        + (MODEL.system.targetLanguage ? staticChip(MODEL.system.targetLanguage) : '')
        + staticChip(MODEL.subsystems.length + ' subsystems')
        + staticChip(MODEL.components.length + ' components');
      acts += (MODEL.types.length ? '<div class="openbtn"><button class="tbtn" id="openTypesBtn">\\u25B8 Types (ERD) \\u2014 ' + MODEL.types.length + '</button></div>' : '')
        + openApiButton(projectExposesApi(), '');
      projRef = { kind: 'system' };
      if (MODEL.system.vision) body += '<p class="desc">' + esc(MODEL.system.vision) + '</p>';
      body += '<p class="desc">Each view shows one scope\\u2019s direct children \\u2014 double-click a box (or use \\u201COpen as view\\u201D) to drill in, and the breadcrumb to come back. Derived from <code style="display:inline">.wai/specs/</code>.</p>';
      rootPanel = true;
    }
    if (MODEL.issues.length) body += section('Findings', MODEL.issues.length, findingsHtml(), rootPanel);
    var actHtml = acts + (projRef ? projectActionsHtml(projRef) : '');
    var hasActs = actHtml !== '';
    var tab = hasActs && panelTab === 'actions' ? 'actions' : 'details';
    if (panelExtrasCleanup) { try { panelExtrasCleanup(); } catch (e) { /* ignore */ } panelExtrasCleanup = null; }
    panel.innerHTML = '<div class="head">' + head + '</div>'
      + (hasActs ? '<div class="ptabs" role="tablist"><button class="ptab' + (tab === 'details' ? ' on' : '') + '" data-ptab="details">Details</button>'
        + '<button class="ptab' + (tab === 'actions' ? ' on' : '') + '" data-ptab="actions">Actions</button></div>' : '')
      + '<div class="body" data-pane="details"' + (tab === 'details' ? '' : ' hidden') + '>' + body + '</div>'
      + (hasActs ? '<div class="body actions" data-pane="actions"' + (tab === 'actions' ? '' : ' hidden') + '>' + actHtml + '</div>' : '');
    renderPanelExtras(focusKind && focusId ? { kind: focusKind, id: focusId, scope: scopeFocus } : null);

    var ptabs = panel.querySelectorAll('[data-ptab]');
    for (var pti = 0; pti < ptabs.length; pti++) {
      (function (b) {
        b.addEventListener('click', function () {
          panelTab = b.getAttribute('data-ptab') === 'actions' ? 'actions' : 'details';
          var allTabs = panel.querySelectorAll('[data-ptab]');
          for (var a1 = 0; a1 < allTabs.length; a1++) allTabs[a1].className = 'ptab' + (allTabs[a1].getAttribute('data-ptab') === panelTab ? ' on' : '');
          var panes = panel.querySelectorAll('[data-pane]');
          for (var a2 = 0; a2 < panes.length; a2++) panes[a2].hidden = panes[a2].getAttribute('data-pane') !== panelTab;
        });
      })(ptabs[pti]);
    }
    var pacts = panel.querySelectorAll('[data-projaction-id]');
    for (var pai = 0; pai < pacts.length; pai++) {
      (function (b) {
        b.addEventListener('click', function () {
          if (typeof opts === 'undefined' || !opts || typeof opts.onProjectAction !== 'function') return;
          var alias = b.getAttribute('data-projaction-alias');
          opts.onProjectAction(b.getAttribute('data-projaction-kind') === 'member' ? { kind: 'member', alias: alias } : { kind: 'system' }, b.getAttribute('data-projaction-id'));
        });
      })(pacts[pai]);
    }

    var navs = panel.querySelectorAll('[data-kind]');
    for (var i = 0; i < navs.length; i++) {
      (function (n) {
        n.addEventListener('click', function () { select(n.getAttribute('data-kind'), n.getAttribute('data-id'), true); });
        n.addEventListener('mouseenter', function () {
          var node = nodeForRef(n.getAttribute('data-kind'), n.getAttribute('data-id'));
          if (node.length) node.addClass('hoverhl');
        });
        n.addEventListener('mouseleave', function () { cy.nodes().removeClass('hoverhl'); });
      })(navs[i]);
    }
    var finds = panel.querySelectorAll('[data-find-kind]');
    for (var fi = 0; fi < finds.length; fi++) {
      (function (f) {
        f.addEventListener('click', function () { focusFinding(f.getAttribute('data-find-kind'), f.getAttribute('data-find-id')); });
      })(finds[fi]);
    }
    var opens = panel.querySelectorAll('[data-open-kind]');
    for (var k = 0; k < opens.length; k++) {
      (function (b) {
        b.addEventListener('click', function () { navigateTo(b.getAttribute('data-open-kind'), b.getAttribute('data-open-id')); });
      })(opens[k]);
    }
    var typesOpen = document.getElementById('openTypesBtn');
    if (typesOpen && typesOpen.addEventListener && panel.innerHTML.indexOf('openTypesBtn') >= 0) {
      typesOpen.addEventListener('click', function () { navigateTo('types', null); });
    }
    var oapis = panel.querySelectorAll('[data-openapi-tag]');
    for (var oi = 0; oi < oapis.length; oi++) {
      (function (b) {
        b.addEventListener('click', function () {
          var tag = b.getAttribute('data-openapi-tag') || '';
          if (typeof opts !== 'undefined' && opts && opts.onOpenApi) { opts.onOpenApi(tag); return; }
          var href = openApiSiblingHref();
          if (href) window.open(href + (tag ? '#/' + tag : ''), '_blank', 'noopener');
        });
      })(oapis[oi]);
    }
    var osrcs = panel.querySelectorAll('[data-opensource-file]');
    for (var oi2 = 0; oi2 < osrcs.length; oi2++) {
      (function (b) {
        b.addEventListener('click', function () {
          if (typeof opts !== 'undefined' && opts && typeof opts.onOpenSource === 'function') {
            opts.onOpenSource(b.getAttribute('data-opensource-file') || '');
          }
        });
      })(osrcs[oi2]);
    }
    var ospecs = panel.querySelectorAll('[data-openspec-kind]');
    for (var si = 0; si < ospecs.length; si++) {
      (function (b) {
        b.addEventListener('click', function () {
          if (typeof opts !== 'undefined' && opts && typeof opts.onOpenSpec === 'function') {
            opts.onOpenSpec(b.getAttribute('data-openspec-kind'), b.getAttribute('data-openspec-id') || '');
          }
        });
      })(ospecs[si]);
    }
    var oprojs = panel.querySelectorAll('[data-openproject-id]');
    for (var opi = 0; opi < oprojs.length; opi++) {
      (function (b) {
        b.addEventListener('click', function () {
          if (typeof opts !== 'undefined' && opts && typeof opts.onOpenProject === 'function') opts.onOpenProject(b.getAttribute('data-openproject-id'));
        });
      })(oprojs[opi]);
    }
    wireCopyButtons(panel);
    var flows = panel.querySelectorAll('[data-flow-comp]');
    for (var j = 0; j < flows.length; j++) {
      (function (b) {
        b.addEventListener('click', function (ev) {
          if (ev && ev.stopPropagation) ev.stopPropagation();
          openFlow(b.getAttribute('data-flow-comp'), b.getAttribute('data-flow-method'), b.getAttribute('data-flow-mode') || 'flow');
        });
      })(flows[j]);
    }
  }

  renderPanel();
  // Stage G: a deep link may focus a component and/or open a method's narrative
  // modal once the seeded view + DOM + cy graph exist. The host parses the URL hash
  // into opts.initialSelect / opts.initialFlow — both carry the component id, so this
  // works whether the seeded view is the component itself or its parent subsystem
  // (a leaf component has no meaningful "inside", so Specs deep-links open the parent
  // and focus the component here).
  (function () {
    if (typeof opts === 'undefined' || !opts) return;
    var f = opts.initialFlow, s = opts.initialSelect;
    var focusComp = (f && f.comp) || (s && s.comp);
    if (focusComp && compById[focusComp]) {
      try { select('component', focusComp, true); } catch (e) { /* ignore */ }
    }
    if (f && f.comp && f.method && compById[f.comp]) {
      try { openFlow(f.comp, f.method, f.mode === 'steps' ? 'steps' : 'flow'); } catch (e) { /* ignore */ }
    }
  })();
})();
</script>
</body>
</html>
`;

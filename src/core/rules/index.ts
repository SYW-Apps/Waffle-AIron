import { shippedSkillTemplates } from '../skill-slots.js';
import {
  SystemSpec,
  SubsystemSpec,
  ComponentSpec,
  InterfaceSpec,
  ImplementationSpec,
  TypeSpec,
  GroupSpec,
  RulesConfig,
  MethodSignature,
  ComplexityRuleConfig,
  DocumentationRuleConfig,
  NamingRuleConfig,
  SurfaceSnapshot,
  SurfaceRefResolution,
  CodeModel,
  isTypeVocabulary,
  resolveTypeRef as resolveTypeRefOver,
  isOwnComponentEntry,
  nameKey,
  type AuthoredReference,
  type PinnedExternal,
  type ReferenceResolution,
} from '../../models/index.js';
import type { ExportKind, ResolvedExportTable } from '../../models/exports.js';
import type { AliasSource, ReferenceAnswer, ReferenceSources } from '../../models/references.js';
import type { TypeRefResolution } from '../../models/type-references.js';
import { createHash } from 'crypto';
import { canonicalize } from '../../utils/canonical-json.js';
import type { ValidationIssue } from '../validation.js';
import { emptyExtensions, LoadedExtensions } from '../extensions.js';
import type { VariantDef } from '../variants.js';
import type { DeclaredMember, PackRequirement, PackSelection, ProjectIdentity } from '../../models/project.js';
import { BUILTIN_AGENT_ROLES } from '../../models/practices.js';
import type { CarriedFindingEntry, FindingParts, RuleMeasure } from './types.js';
import { implementsChain } from './read-model.js';
import {
  ArchProfile,
  BUILTIN_PROFILES,
  RuleContext,
  SddRule,
  Severity,
  type IssueSeverity,
  type CodeIndex,
  type DependencyEdges,
  type ImportGraph,
  type OwnershipIndex,
  type RealizationIndex,
  type ResolvedMethod,
  type SpecId,
} from './types.js';
import path from 'node:path';
import { buildCodeIndex, buildDependencyEdges, buildImplementationMethods, buildImportGraph, buildOwnershipIndex, buildRealizationIndex, buildSpecIds } from './read-model.js';
import { SDD_RULES, retiredIssueCodes, knownIssueCodes } from './repository.js';
import { lintAllowsRule } from './integrity/lint-allows.js';
import { depthGate } from './depth-gate.js';
import { lintAllowConditionProblems, lintAllowLapsedMeasures } from './types.js';
import { emptyCodeModel } from '../source-analysis.js';
import { methodCasingOf as projectMethodCasingOf } from './method-casing.js';
import { verbSecurityOf as pipelineVerbSecurityOf } from './request-pipeline.js';

export * from './types.js';

// The built-in rule set lives with the rule repository that registers it; it
// stays published on this barrel so the public surface is unchanged.
export { SDD_RULES };

/**
 * The full rule sequence for a validation run: built-ins, then extension-pack
 * rules, with the lint-allows audit LAST so it also sees every allow the pack
 * rules consumed (otherwise a suppressed pack warning reads as a stale allow).
 */
export function composeRuleSequence(extraRules: SddRule[] = []): SddRule[] {
  const base = SDD_RULES.filter(r => r !== lintAllowsRule);
  return [...base, ...extraRules, lintAllowsRule];
}

// Design depth — which layers a project/subsystem COMMITS to designing. The
// gate and its one table of expectation codes live in depth-gate.ts, shared by
// addIssue (which skips a gated code) and the lint-allows audit (which reads
// an allow the gate keeps from being judged as unjudged, not unused).

/** min(severity, warning) on the rank off < notice < warning < error. */
function atMostWarning(severity: IssueSeverity): IssueSeverity {
  return severity === 'error' ? 'warning' : severity;
}

// Completeness rules downgrade to warnings while the surrounding specs are
// still draft/design — the tree is allowed to be unfinished, not inconsistent.
// The downgrade is min(default, warning), so a notice is never raised by it.
const COMPLETENESS_RULES = new Set([
  'MISSING_IMPLEMENTATION_METHOD',
  'INTENT_FLOOR',
  'MISSING_ENDPOINT',
  'ENDPOINT_TRANSPORT_MISMATCH',
  'MISSING_PORTAL_TRANSPORT',
  'UNEXPECTED_IMPLEMENTATION_METHOD',
  'ORPHANED_SUBSYSTEM',
  'PUBLIC_INTERFACE_UNBOUND',
  // Structural conformance: a draft tree is allowed to name code that does
  // not exist yet — the findings gate only once the specs claim completeness.
  'MISSING_SOURCE_PATH',
  'MISSING_TYPE_SOURCE_PATH',
  'METHOD_SOURCE_PATH_MISSING',
  'MISSING_SOURCE_FILE',
  'SOURCE_FILE_PLANNED',
  'SOURCE_PATH_ESCAPES_ROOT',
  'UNREALIZED_METHOD',
  'UNREALIZED_FINDING',
  'CONFORMANCE_ANALYSIS_SKIPPED',
  'UNDECLARED_DEPENDENCY',
  'UNREALIZED_DEPENDENCY',
  'IMPORT_BYPASSES_PORTAL',
  // Detail sufficiency reads the realized code like the conformance family
  // does — a draft tree is allowed to disagree with its code.
  'UNNARRATED_COMPLEXITY',
  // Invariant assertions are narrative completeness — a draft tree may not
  // have written its write-path narratives yet.
  'UNASSERTED_INVARIANT',
  // Call-step realization reads the realized code — a draft tree is allowed
  // to disagree with its code.
  'CALL_STEP_UNREALIZED',
  // Integration-sim gate: a draft tree may not have written its harness yet.
  'MISSING_INTEGRATION_SIM',
  'SIM_FILE_MISSING',
  'UNWIRED_INTEGRATION_SIM',
]);

export interface ScopeFilterOptions {
  components: ComponentSpec[];
  interfaces: InterfaceSpec[];
  implementations: ImplementationSpec[];
  types: TypeSpec[];
  scopeSubsystem?: string;
}

/**
 * Scope filter for granular (per-subsystem) validation — shared by the rule
 * context and the loader-issue filtering that runs before rules.
 */
export function makeScopeFilter(opts: ScopeFilterOptions): (specId: string) => boolean {
  const { components, interfaces, implementations, types, scopeSubsystem } = opts;
  return (specId: string): boolean => {
    if (!scopeSubsystem) return true;
    if (specId === scopeSubsystem) return true;

    const comp = components.find(c => c.id === specId);
    if (comp) return comp.subsystem === scopeSubsystem || comp.subsystem.startsWith(`${scopeSubsystem}::`);

    const intf = interfaces.find(i => i.id === specId);
    if (intf) {
      const parentComp = components.find(c => c.id === intf.component);
      return parentComp ? (parentComp.subsystem === scopeSubsystem || parentComp.subsystem.startsWith(`${scopeSubsystem}::`)) : false;
    }

    const impl = implementations.find(i => i.id === specId);
    if (impl) {
      const contractIntf = interfaces.find(i => i.id === impl.contract);
      if (contractIntf) {
        const parentComp = components.find(c => c.id === contractIntf.component);
        return parentComp ? (parentComp.subsystem === scopeSubsystem || parentComp.subsystem.startsWith(`${scopeSubsystem}::`)) : false;
      }
      return false;
    }

    const t = types.find(type => type.id === specId);
    if (t) return t.subsystem === scopeSubsystem || (t.subsystem ? t.subsystem.startsWith(`${scopeSubsystem}::`) : specId.startsWith(`${scopeSubsystem}::`));

    if (specId.startsWith(`${scopeSubsystem}::`)) return true;

    return false;
  };
}

/**
 * Normalize a user-supplied language name onto the language-table key (ts →
 * typescript, js or node → javascript, rs → rust, py → python, c# or dotnet →
 * csharp, golang → go, else lowercased) — the form targetLanguageFor answers in.
 */
function normalizeLanguage(lang: string): string {
  const l = lang.toLowerCase().trim();
  if (l === 'ts' || l === 'typescript') return 'typescript';
  if (l === 'js' || l === 'javascript' || l === 'node' || l === 'nodejs') return 'javascript';
  if (l === 'rs' || l === 'rust') return 'rust';
  if (l === 'py' || l === 'python') return 'python';
  if (l === 'c#' || l === 'cs' || l === 'csharp' || l === 'dotnet') return 'csharp';
  if (l === 'golang' || l === 'go') return 'go';
  return l;
}

export interface BuildContextOptions {
  system: SystemSpec;
  subsystems: SubsystemSpec[];
  components: ComponentSpec[];
  interfaces: InterfaceSpec[];
  implementations: ImplementationSpec[];
  types: TypeSpec[];
  /** The loaded type groups with the files they and the grouped types were read from (see RuleContext.groups); absent on a candidate run. */
  groups?: GroupSpec[];
  groupFiles?: Record<string, string>;
  typeFiles?: Record<string, string>;
  componentFiles?: Record<string, string>;
  interfaceFiles?: Record<string, string>;
  implementationFiles?: Record<string, string>;
  subsystemFiles?: Record<string, string>;
  rules?: RulesConfig;
  projectType: string;
  scopeSubsystem?: string;
  /** Loaded extension packs (pack profiles/languages/rules); empty when absent. */
  extensions?: LoadedExtensions;
  /** Loaded component-variant registry (dynamic layer on top of packs); empty when absent. */
  variants?: VariantDef[];
  /** The project's by-name pack selections (legacy path refs excluded); empty when absent. */
  packSelections?: PackSelection[];
  /** The bound project's own composition.requirePolicies; empty when absent. */
  packRequirements?: PackRequirement[];
  /** Stored surface snapshots for cross-tree/remote reference resolution. */
  surfaceSnapshots?: SurfaceSnapshot[];
  /** The validated root's identity against its lock (see RuleContext.projectIdentity); absent when none was resolved. */
  projectIdentity?: ProjectIdentity;
  /** The bound root's declared members (see RuleContext.declaredMembers); absent when its configuration is unreadable. */
  declaredMembers?: DeclaredMember[];
  /** Each project's catalogue of external systems, keyed by the project's key ('' for the bound root); absent projects read as empty. */
  catalogues?: ReadonlyMap<string, import('../../models/external-systems.js').CatalogueRead>;
  /** The bound project's own network declaration (see RuleContext.network); absent when it declares none. */
  network?: import('../../models/project.js').NetworkDeclaration;
  /** The bound project's practice selection (see RuleContext.practiceSelection); absent when it selects none. */
  practiceSelection?: import('../../models/project.js').PracticeSelection;
  /** The resolved export tables (see RuleContext.exportTables); absent when none were gathered. */
  exportTables?: import('../../models/exports.js').ResolvedExportTable[];
  /** The project graph of the run's scan (see RuleContext.projectFamily); absent on a candidate run. */
  projectFamily?: import('../../models/project-family.js').ProjectFamily;
  /** The export usage of every connected project pair (see RuleContext.exportUsages); absent on a candidate run. */
  exportUsages?: import('../../models/exports.js').ExportUsage[];
  /** What the loader's signature resolution recorded (see RuleContext.signatureFacts); absent on a candidate run. */
  signatureFacts?: import('../signature-sources.js').SignatureFacts;
  /** What the loader's type canonicalisation recorded (see RuleContext.typeSpellingFacts); absent on a candidate run. */
  typeSpellingFacts?: import('../../models/type-grammar.js').TypeSpellingFacts;
  /** The bound project's declared externals with their lock entries and pinned snapshots (see RuleContext.pinnedExternals). */
  pinnedExternals?: PinnedExternal[];
  /** Everything the bound project may read for a cross-project reference, gathered once (see RuleContext.referenceSources); absent on a candidate run. */
  referenceSources?: ReferenceSources;
  /**
   * The one reference resolver the validator registers (validator_core_adapter.resolveWith),
   * pure and in-process: every reference query of the context answers through it over
   * referenceSources. Absent on a candidate run, which then resolves no cross-project reference.
   */
  resolveWith?: (ref: string, sources: ReferenceSources, kind?: ExportKind) => ReferenceAnswer;
  /** The binding modules the implementations name, as read (see RuleContext.bindingModules); absent on a candidate run. */
  bindingModules?: import('../binding-modules.js').BindingModule[];
  /** Each live member projected at the approval it is judged against, by alias (see RuleContext.memberApprovedSurfaces). */
  memberApprovedSurfaces?: Record<string, SurfaceSnapshot>;
  /** Source-code model for structural conformance; empty when not built. */
  codeModel?: CodeModel;
  /** The writer's round-trip dry-run findings for the in-scope specs, gathered by the caller (see RuleContext.roundTripIssues). */
  roundTripIssues: ValidationIssue[];
  /** Every code the registered rules and loaded declarative assertions can report, gathered by the caller (see RuleContext.knownIssueCodes). */
  knownIssueCodes: Set<string>;
  /** Every code a registered rule has retired, gathered by the caller (see RuleContext.retiredIssueCodes); the registered rules' own when omitted. */
  retiredIssueCodes?: Set<string>;
  /** Each known code's default severity, gathered by the caller beside knownIssueCodes (see RuleContext.severityOf); a loaded assertion's own severity is added here. */
  issueCodeSeverities?: Map<string, Severity>;
  /** The measures each known code declares, gathered by the caller beside knownIssueCodes (see RuleContext.issueCodeMeasures); the registered rules' own when omitted. */
  issueCodeMeasures?: Map<string, RuleMeasure[]>;
  /** Every code a registered rule declares CARRYABLE, gathered by the caller (see RuleContext.carryableIssueCodes). */
  carryableIssueCodes?: Set<string>;
  /** Collector the context's addIssue pushes into. */
  issues: ValidationIssue[];
}

export function buildRuleContext(opts: BuildContextOptions): RuleContext {
  const { system, subsystems, components, interfaces, implementations, types, rules, projectType, scopeSubsystem, issues } = opts;
  const extensions = opts.extensions ?? emptyExtensions();

  const componentMap = new Map(components.map(c => [c.id, c]));
  const interfaceMap = new Map(interfaces.map(i => [i.id, i]));
  const subsystemIds = new Set(subsystems.map(s => s.id));
  const componentIds = new Set(components.map(c => c.id));
  const interfaceIds = new Set(interfaces.map(i => i.id));

  const interfacesByComponent = new Map<string, InterfaceSpec[]>();
  for (const intf of interfaces) {
    const list = interfacesByComponent.get(intf.component);
    if (list) list.push(intf);
    else interfacesByComponent.set(intf.component, [intf]);
  }
  const implementationsByContract = new Map<string, ImplementationSpec[]>();
  for (const impl of implementations) {
    const list = implementationsByContract.get(impl.contract);
    if (list) list.push(impl);
    else implementationsByContract.set(impl.contract, [impl]);
  }

  // A subsystem's published public surface: the component ids its OWN
  // publicInterfaces entries bind. Cross-subsystem dependencies may only
  // target these — a re-export is a name, not a licence to depend on the
  // target, which is still reached through its owning subsystem.
  const publicSet = new Map<string, Set<string>>();
  for (const sub of subsystems) {
    publicSet.set(
      sub.id,
      new Set(sub.publicInterfaces.filter(isOwnComponentEntry).map(pi => pi.component).filter((c): c is string => !!c)),
    );
  }

  // The Adapters a subsystem publishes as shared: an own entry that says
  // shared whose component is an Adapter. Every one is in publicSet too;
  // public-surface-shared judges the entries that name anything else.
  const sharedSet = new Map<string, Set<string>>();
  for (const sub of subsystems) {
    sharedSet.set(
      sub.id,
      new Set(
        sub.publicInterfaces
          .filter(pi => isOwnComponentEntry(pi) && pi.shared === true)
          .map(pi => pi.component)
          .filter((c): c is string => !!c && componentMap.get(c)?.componentType === 'Adapter'),
      ),
    );
  }

  const surfaceSnapshots = opts.surfaceSnapshots ?? [];

  const isSpecInScope = makeScopeFilter({ components, interfaces, implementations, types, scopeSubsystem });

  // ---- design depth resolution --------------------------------------------
  // specId → owning subsystem, so a finding can be judged under the depth of
  // the subsystem it belongs to (project default otherwise).
  const subsystemOfSpec = new Map<string, string>();
  for (const s of subsystems) subsystemOfSpec.set(s.id, s.id);
  for (const c of components) subsystemOfSpec.set(c.id, c.subsystem);
  for (const i of interfaces) {
    const comp = componentMap.get(i.component);
    if (comp) subsystemOfSpec.set(i.id, comp.subsystem);
  }
  for (const im of implementations) {
    const contract = interfaceMap.get(im.contract);
    const comp = contract ? componentMap.get(contract.component) : undefined;
    if (comp) subsystemOfSpec.set(im.id, comp.subsystem);
  }
  for (const t of types) {
    if (t.subsystem) subsystemOfSpec.set(t.id, t.subsystem);
  }

  const profileDepth = (profileName: string | undefined): import('../../models/index.js').DesignDepth | undefined =>
    profileName ? extensions.profiles[profileName]?.rules?.designDepth : undefined;

  const effectiveDesignDepth = (subsystemId: string | undefined): import('../../models/index.js').DesignDepth => {
    const sub = subsystemId ? subsystems.find(s => s.id === subsystemId) : undefined;
    return sub?.designDepth
      ?? rules?.designDepth
      ?? profileDepth(sub?.profile)
      ?? profileDepth(projectType)
      ?? 'implementations';
  };
  // The depth gate: one table, read by addIssue and by the lint-allows audit.
  const gate = depthGate((specId) => effectiveDesignDepth(specId ? subsystemOfSpec.get(specId) : undefined));

  const isComponentDraft = (compId: string): boolean => {
    const comp = componentMap.get(compId);
    if (!compId || !comp) return false;
    if (comp.status === 'draft' || comp.status === 'design') return true;

    const sub = subsystems.find(s => s.id === comp.subsystem);
    if (sub && (sub.status === 'draft' || sub.status === 'design')) return true;

    return false;
  };

  const isImplementationDraft = (impl: ImplementationSpec): boolean => {
    if (impl.status === 'draft' || impl.status === 'design') return true;
    const contract = interfaceMap.get(impl.contract);
    if (!contract) return false;
    return contract.status === 'draft' || contract.status === 'design' || isComponentDraft(contract.component);
  };

  const getComponentProfile = (compId: string): ArchProfile => {
    const comp = componentMap.get(compId);
    if (!comp) return 'backend';
    const sub = subsystems.find(s => s.id === comp.subsystem);
    if (sub && sub.profile) {
      return sub.profile;
    }
    if ((BUILTIN_PROFILES as readonly string[]).includes(projectType) || projectType in extensions.profiles) {
      return projectType;
    }
    return 'backend';
  };

  const targetLanguageFor =(subsystemId: string | undefined): string | undefined => {
    if (subsystemId) {
      const sub = subsystems.find(s => s.id === subsystemId);
      if (sub?.targetLanguage) return normalizeLanguage(sub.targetLanguage);
    }
    return system.targetLanguage ? normalizeLanguage(system.targetLanguage) : undefined;
  };

  // ---- the bound project, its members, its imports and its pins -------------
  //
  // The owner's gate (stage 4): everything below is read from the bound
  // project's own files — its scan (its own specs and the export tables of the
  // members it contains), its configuration's `use` imports, its externals lock
  // and its pinned snapshots. Nothing above the bound root is consulted, and no
  // name is ever matched family-wide.

  const family = opts.projectFamily;
  const pinnedExternals = opts.pinnedExternals ?? [];
  const memberKeys: string[] = family ? family.nodes.filter((n) => n.namespace !== '').map((n) => n.namespace) : [];
  /** The member that owns a key: its owner in the graph, else the longest member key prefixing it. */
  const memberOf = (key: string): string | undefined => {
    const owner = family?.owners.get(key);
    if (owner !== undefined) return owner === '' ? undefined : owner;
    let best: string | undefined;
    for (const k of memberKeys) {
      if ((key === k || key.startsWith(`${k}::`)) && (!best || k.length > best.length)) best = k;
    }
    return best;
  };

  const isInChainedSubproject = (subsystemId: string): boolean => memberOf(subsystemId) !== undefined;
  /** rule_context.projectOf — '' for the bound project, else the contained member owning the key. */
  const projectOf = (specId: string): string => memberOf(specId) ?? '';
  /** rule_context.catalogueOf — the catalogue of the project owning a spec key; empty when none was read. */
  const catalogueOf = (specId: string): import('../../models/external-systems.js').CatalogueRead =>
    opts.catalogues?.get(projectOf(specId)) ?? { folder: '', entries: [], problems: [] };
  /** rule_context.externalSystemOf — the entry of that catalogue with this id, matched exactly. */
  const externalSystemOf = (specId: string, id: string) => catalogueOf(specId).entries.find((e) => e.id === id);
  /**
   * Whether a finding's spec is one a contained member owns: its owner in the
   * graph, else a key strictly under a member's key. A member's own key names
   * the bound project's declaration of it (a member entry),
   * which this project's gate judges.
   */
  const ownedByMember = (specId: string): boolean => {
    const owner = family?.owners.get(specId);
    if (owner !== undefined) return owner !== '';
    return memberKeys.some((k) => specId.startsWith(`${k}::`));
  };

  const boundNode = family?.nodes.find((n) => n.namespace === '');
  const ownerId = boundNode?.id ?? '';
  /** rule_context.partFolderOf — the folder of the bound root's part holding the key, relative to the bound root; undefined when none does. */
  const partFolderOf = (specId: string): string | undefined => {
    if (!boundNode) return undefined;
    const part = boundNode.parts.find((p) => p.directory !== undefined && p.specIds.includes(specId));
    if (!part?.directory) return undefined;
    const rel = path.relative(boundNode.directory, part.directory).split(path.sep).join('/');
    return rel === '' || rel.startsWith('..') || path.isAbsolute(rel) ? undefined : rel;
  };
  const nodeOf = (key: string | undefined) => (key === undefined ? undefined : family?.nodes.find((n) => n.namespace === key));
  const projectTableOf = (key: string): ResolvedExportTable | undefined =>
    (opts.exportTables ?? []).find((t) => t.level === 'project' && t.owner === key && key !== '');
  const digestOf = (value: unknown): string => `sha256:${createHash('sha256').update(canonicalize(value)).digest('hex')}`;

  // Every reference query below answers through the one reference resolver the
  // validator registered (validator_core_adapter.resolveWith), bound to the
  // reference sources it gathered once: the context resolves nothing itself and
  // does no I/O. A run that registered none (a candidate run) answers every
  // query unresolved.
  const sources = opts.referenceSources;
  const resolver = opts.resolveWith;
  /** One reference answered by the registered resolver over the gathered sources. */
  const answer = (ref: string, kind?: ExportKind): ReferenceAnswer =>
    sources && resolver ? resolver(ref, sources, kind) : { ref, binding: 'unresolved', source: 'none' };
  /** An alias of the bound project as the resolver reads it. */
  const aliasSourceOf = (alias: string | undefined): AliasSource | undefined =>
    alias === undefined ? undefined : sources?.aliases.find((a) => a.alias === alias);
  /** The project.yaml section an alias is declared under. */
  const sectionOf = (alias: string): 'externals' | 'members' =>
    boundNode?.imports.find((i) => i.alias === alias)?.section ?? (boundNode?.aliases.has(alias) ? 'members' : 'externals');
  /** Whether an alias's `use` names a bare name explicitly, rather than through `*`. */
  const importsByName = (alias: string, name: string): boolean =>
    (aliasSourceOf(alias)?.uses ?? []).some((u) => u !== '*' && nameKey(u) === nameKey(name));
  /** How each supplying alias imports a bare name: `alias (by name)` or `alias (by *)`. */
  const viaOf = (aliases: string[], name: string): string =>
    aliases.map((a) => `${a} (${importsByName(a, name) ? 'by name' : 'by *'})`).join(', ');

  /**
   * rule_context.importHint — when the resolver's unresolved answer carries a
   * hint, the `use` line it names, as `<section>.<alias>.use: [<publicName>]`:
   * the first declared alias that does not import the name and whose own
   * source exports it, as the resolver reads that alias. Null when the answer
   * carries no hint.
   */
  const importHint = (name: string): string | null => {
    const found = answer(name);
    if (found.binding !== 'unresolved' || !found.hint) return null;
    for (const source of sources?.aliases ?? []) {
      if (source.uses.includes('*') || importsByName(source.alias, name)) continue;
      const via = answer(`${source.alias}::${name}`);
      if (via.binding === 'exported' && via.publicName) return `${sectionOf(source.alias)}.${source.alias}.use: [${via.publicName}]`;
    }
    return found.hint;
  };

  /** The `alias::publicName (<section>.<alias>.use: [*])` a `*` import of this alias supplies for a bare name; null when it does not. */
  const globImport = (alias: string, name: string): string | null => {
    const source = aliasSourceOf(alias);
    if (!source?.uses.includes('*') || importsByName(alias, name)) return null;
    const found = answer(`${alias}::${name}`);
    if (found.binding !== 'exported' || !found.publicName) return null;
    return `${alias}::${found.publicName} (${sectionOf(alias)}.${alias}.use: [*])`;
  };

  /** rule_context.importOfName — the import the resolver binds a bare name through, when a `*` supplies it. */
  const importOfName = (name: string): string | null => {
    const found = answer(name);
    if (found.binding === 'exported' && (found.source === 'live' || found.source === 'pinned') && found.alias) return globImport(found.alias, name);
    if (found.binding === 'ambiguous' && found.source === 'none') {
      for (const alias of found.providers ?? []) {
        const glob = globImport(alias, name);
        if (glob) return glob;
      }
    }
    return null;
  };

  /** The bound project's own types — the only ones a bare name resolves to locally. */
  const ownTypes = types.filter((t) => memberOf(t.id) === undefined);
  const authoredTypeRefs = new Set((family?.authoredReferences ?? [])
    .filter((r) => r.position === 'type' && r.binding !== 'local' && memberOf(r.specId) === undefined)
    .map((r) => r.authored));

  /**
   * rule_context.resolveTypeRef — the referrer's subsystem first, over the bound project's own types.
   * Another project's type is never a bare name's candidate: it is reached as alias::name or through
   * a `use` import, which the import resolution judges.
   */
  const resolveTypeRef = (ref: string, from?: string): TypeRefResolution => resolveTypeRefOver(ref, from, ownTypes);

  const isTypeResolved = (ref: string, generics: Set<string>, from?: string): boolean => {
    const refLower = ref.toLowerCase();
    if (isTypeVocabulary(refLower)) return true;
    if (generics.has(refLower)) return true;
    // Local first: the bound project's own types, compared by nameKey per segment.
    // An ambiguous match counts as resolved here: the type-ref-scope rule reports it once.
    if (resolveTypeRefOver(ref, from, ownTypes).outcome !== 'none') return true;
    const [, ...rest] = ref.split(/::|\./);
    if (!rest.length) {
      // A bare name through the imports, as the resolver binds it; any answer
      // but unresolved is project-boundaries' single finding (or no finding at
      // all). A foreign snapshot answers contracts only, never a type.
      const found = answer(ref, 'type');
      return found.binding !== 'unresolved' && found.source !== 'foreign';
    }
    // A `::` reference the scan recorded as leaving the project is project-boundaries' to judge.
    if (ref.includes('::') && authoredTypeRefs.has(ref)) return true;
    // The dotted form names a subsystem's type: a first segment that is an
    // alias, not a subsystem, does not resolve — another project is reached
    // only as `alias::name`, and a dotted spelling left behind by a boundary
    // move must never pass silently (aliasSpelling names the replacement).
    return false;
  };

  /** rule_context.aliasSpelling — the `alias::publicName` a dotted `alias.name` must be written as; null otherwise. */
  const aliasSpelling = (ref: string): string | null => {
    const segments = ref.split('.');
    if (segments.length !== 2 || ref.includes('::')) return null;
    const [first, name] = segments;
    if (subsystems.some((s) => nameKey(s.id.split('::').pop()!) === nameKey(first) && memberOf(s.id) === undefined)) return null;
    if (!aliasSourceOf(first)) return null;
    const found = answer(`${first}::${name}`, 'type');
    return found.binding === 'exported' && found.publicName ? `${first}::${found.publicName}` : null;
  };

  /**
   * The reference the resolver is asked, as written; a wairon 5 form (a
   * leading `::`, `super::` or a member path) is read as the provider and name
   * it ends in, which is how it names a foreign snapshot.
   */
  const asked = (ref: string): string => {
    const segments = ref.split('::').filter((seg) => seg && seg !== 'super');
    if (segments.length <= 2 && !ref.startsWith('::') && !ref.startsWith('super::')) return ref;
    return segments.slice(-2).join('::');
  };

  // rule_context.resolveSurfaceRef — the contract entry a reference leaving the
  // bound project lands on: the resolver's answer as a contract. A declared but
  // unpinned alias never falls through to a foreign snapshot.
  const resolveSurfaceRef = (ref: string): SurfaceRefResolution => {
    const found = answer(asked(ref), 'component');
    if (found.binding === 'exported' && found.entry && found.snapshot) return { kind: 'resolved', snapshot: found.snapshot, entry: found.entry };
    if (found.binding === 'ambiguous' && found.source === 'foreign') return { kind: 'ambiguous', providers: found.providers ?? [] };
    return { kind: 'unresolved' };
  };

  // Every reference the scan recorded, by spec, position and either its text or its bound key.
  const authoredIndex = new Map<string, AuthoredReference>();
  for (const r of family?.authoredReferences ?? []) {
    for (const text of [r.authored, r.resolved]) {
      const k = `${r.specId}\u0000${r.position}\u0000${text}`;
      if (!authoredIndex.has(k)) authoredIndex.set(k, r);
    }
  }

  type ResolutionBase = Pick<ReferenceResolution, 'owner' | 'callSite'>;
  const isDeprecatedForm = (r: AuthoredReference): boolean => r.form === 'leading' || r.form === 'super' || r.form === 'path';
  /** The digest of the input an answer was judged against: the pin's content digest, or a live table's. */
  const inputDigestOf = (found: ReferenceAnswer): { inputDigest?: string } => {
    if (found.source === 'pinned') {
      const digest = aliasSourceOf(found.alias)?.pin?.entry?.digest;
      return digest ? { inputDigest: digest } : {};
    }
    const table = found.source === 'live' ? aliasSourceOf(found.alias)?.table : undefined;
    return table ? { inputDigest: digestOf(table.entries) } : {};
  };

  /** An exported answer as a resolved outcome. */
  const resolvedFrom = (r: AuthoredReference, found: ReferenceAnswer, base: ResolutionBase): ReferenceResolution => {
    const canonicalTarget = `${found.producer ?? found.alias}::${found.publicName}`;
    if (found.source === 'foreign') return { ...base, outcome: 'resolved', canonicalTarget, reason: `"${r.authored}" lands on a foreign surface snapshot` };
    if (r.form === 'import') {
      return {
        ...base, outcome: 'resolved', canonicalTarget, ...inputDigestOf(found), importedVia: viaOf([found.alias!], r.authored),
        reason: `"${r.authored}" is the public name "${found.publicName}" imported through "${found.alias}"`,
      };
    }
    return {
      ...base, outcome: 'resolved', canonicalTarget, ...inputDigestOf(found),
      reason: found.source === 'pinned'
        ? `"${r.authored}" lands on the public name "${found.publicName}" of the pinned snapshot of "${found.producer}"`
        : `"${r.authored}" lands on the public name "${found.publicName}" of project "${found.producer}"`,
    };
  };

  /** An unexported answer as a missing outcome. */
  const missingFrom = (r: AuthoredReference, found: ReferenceAnswer, kind: ExportKind, base: ResolutionBase): ReferenceResolution => {
    const name = r.authored.split('::').pop()!;
    const digest = inputDigestOf(found);
    return {
      ...base, outcome: 'missing', canonicalTarget: `${found.producer ?? found.alias}::${name}`, ...digest,
      reason: found.source === 'pinned'
        ? `the pinned snapshot of "${found.producer}" (digest ${digest.inputDigest ?? 'unknown'}) exports no ${kind === 'type' ? 'type' : 'public name'} "${name}"`
        : `project "${found.producer}" exports no public name for "${r.authored}" in its live L0 table`,
    };
  };

  /** An ambiguous answer: two imports supplying one bare name, or foreign snapshots that disagree. */
  const ambiguousFrom = (r: AuthoredReference, found: ReferenceAnswer, base: ResolutionBase): ReferenceResolution => {
    const providers = found.providers ?? [];
    if (found.source === 'foreign') {
      return { ...base, outcome: 'ambiguous', canonicalTarget: r.authored, reason: `the foreign snapshots of ${providers.map((p) => `"${p}"`).join(', ')} expose "${r.authored}" with different contracts` };
    }
    const via = viaOf(providers, r.authored);
    return { ...base, outcome: 'ambiguous', canonicalTarget: r.authored, importedVia: via, reason: `two imports supply the bare name "${r.authored}": ${via}` };
  };

  /** An alias holding no pin: never a pass, never reported per reference (EXTERNAL_UNPINNED names the alias once). */
  const unpinnedFrom = (r: AuthoredReference, found: ReferenceAnswer, base: ResolutionBase): ReferenceResolution => ({
    ...base, outcome: 'unpinned', canonicalTarget: r.authored,
    ...(r.form === 'import' && found.alias ? { importedVia: viaOf([found.alias], r.authored) } : {}),
    reason: found.problem ?? `the external "${found.alias}" holds no pin (run \`wairon externals pin\`)`,
  });

  /** An alias whose producer the scan did not reach: a member or path producer absent on disk. */
  const absentFrom = (r: AuthoredReference, found: ReferenceAnswer, base: ResolutionBase): ReferenceResolution => {
    const alias = found.alias ?? r.authored.split('::')[0];
    const reason = r.form === 'import'
      ? `the import through "${alias}" has nothing to be judged against: its producer is absent on disk, so its export table cannot be read`
      : `the ${sectionOf(alias) === 'members' ? 'member' : 'external'} "${alias}" is absent on disk, so its export table cannot be read`;
    return { ...base, outcome: 'unavailable', canonicalTarget: r.authored, reason };
  };

  /** A reference that lands nowhere: a deprecated form naming no alias, or a first segment that is nothing declared. */
  const nowhereFrom = (r: AuthoredReference, base: ResolutionBase, deprecatedOutcome: 'forbidden' | 'unavailable'): ReferenceResolution => {
    if (isDeprecatedForm(r)) {
      return deprecatedOutcome === 'unavailable'
        ? { ...base, outcome: 'unavailable', canonicalTarget: r.authored, reason: `the deprecated form "${r.authored}" reaches above this project, and no alias of it names its target — run \`wairon upgrade\`` }
        : {
          ...base, outcome: 'forbidden', canonicalTarget: r.authored,
          reason: `"${r.authored}" is a wairon 5 reference form (a leading \`::\`, \`super::\` or member path); wairon 6 reads \`local_id\` and \`alias::name\` — \`wairon upgrade\` rewrites a tree wairon 5 wrote`,
        };
    }
    return {
      ...base, outcome: 'forbidden', canonicalTarget: r.authored,
      reason: `the first segment of "${r.authored}" is none of this project's subsystems, aliases or foreign providers${r.form === 'alias' ? ` — declare "${r.authored.split('::')[0]}" as an external (sdd_add_external) or a member to reach it` : ''}`,
    };
  };

  /**
   * A reference the scan left outside or unresolved, answered by the one
   * resolver over the gathered sources and mapped onto an outcome; null when it
   * stays inside the bound project or is no cross-project reference at all.
   */
  const resolverOutcome = (r: AuthoredReference, base: ResolutionBase, scanUnresolved: boolean): ReferenceResolution | null => {
    if (r.form === 'import' && scanUnresolved) return null;
    const kind: ExportKind = r.position === 'type' ? 'type' : 'component';
    const found = answer(asked(r.authored), kind);
    switch (found.binding) {
      case 'exported':
        return resolvedFrom(r, found, base);
      case 'unexported':
        return missingFrom(r, found, kind, base);
      case 'ambiguous':
        return ambiguousFrom(r, found, base);
      case 'unpinned':
        return unpinnedFrom(r, found, base);
      case 'outside':
        return absentFrom(r, found, base);
      case 'unresolved':
        // A bare name no import supplies is the unresolved-reference finding's, with its hint.
        if (r.form === 'import') return null;
        return nowhereFrom(r, base, scanUnresolved ? 'forbidden' : 'unavailable');
      default:
        return null;
    }
  };

  /** The owner's resolution of one recorded reference, before any severity; null for one that stays inside the project. */
  const resolutionOf = (r: AuthoredReference): ReferenceResolution | null => {
    const base = { owner: ownerId, callSite: `${r.specId} (${r.position})` };
    const producer = nodeOf(r.producer);
    const producerId = producer?.id ?? r.producer ?? '';
    const liveDigest = (): { inputDigest?: string } => {
      const table = r.producer !== undefined ? projectTableOf(r.producer) : undefined;
      return table ? { inputDigest: digestOf(table.entries) } : {};
    };
    switch (r.binding) {
      case 'local':
        return null;
      case 'exported':
        if (r.producer === '' || r.producer === undefined) return null;
        return {
          ...base, outcome: 'resolved', canonicalTarget: `${producerId}::${r.publicName}`, ...liveDigest(),
          reason: `"${r.authored}" lands on the public name "${r.publicName}" of project "${producerId}"`,
          ...(r.importedVia ? { importedVia: r.importedVia } : {}),
        };
      case 'unexported':
        return {
          ...base, outcome: 'missing', canonicalTarget: `${producerId}::${r.resolved.split('::').pop()}`, ...liveDigest(),
          reason: `project "${producerId}" exports no public name for "${r.authored}" in its live L0 table`,
        };
      case 'undeclared':
        return {
          ...base, outcome: 'forbidden', canonicalTarget: `${producerId}::${r.resolved.split('::').pop()}`,
          reason: `"${r.authored}" reaches project "${producerId}", which this project declares neither as a member nor as an external`,
        };
      case 'ambiguous':
        return {
          ...base, outcome: 'ambiguous', canonicalTarget: r.authored, importedVia: r.importedVia,
          reason: `two imports supply the bare name "${r.authored}": ${r.importedVia}`,
        };
      case 'unresolved':
        return resolverOutcome(r, base, true);
      case 'outside':
      case 'unpinned':
        return resolverOutcome(r, base, false);
      default:
        return null;
    }
  };

  const resolveCrossProject = (specId: string, position: string, reference: string): ReferenceResolution | null => {
    if (memberOf(specId) !== undefined) return null;
    const r = authoredIndex.get(`${specId}\u0000${position}\u0000${reference}`);
    return r ? resolutionOf(r) : null;
  };

  // ---- contract methods, rule configs and the type vocabulary ---------------

  // Memoized: eight rules ask for this per dispatch binding or per narrative
  // step, and rebuilding the array each time was pure waste. The answer is a
  // read-only view every caller treats as one.
  const contractMethods = new Map<string, MethodSignature[]>();
  const interfaceMethodsOf = (compId: string): MethodSignature[] => {
    const cached = contractMethods.get(compId);
    if (cached) return cached;
    const out: MethodSignature[] = [];
    for (const intf of interfacesByComponent.get(compId) ?? []) {
      out.push(...intf.methods);
    }
    contractMethods.set(compId, out);
    return out;
  };
  const { abstractionsOf, implementersOf } = implementsChain(componentMap, interfaces, projectOf);

  /** The pack profile governing a subsystem: its own profile, else the project type (an empty profile is no profile). */
  const profileDefFor = (subsystemId?: string) => {
    const sub = subsystemId ? subsystems.find(s => s.id === subsystemId) : undefined;
    const profile = sub?.profile || projectType;
    return extensions.profiles[profile];
  };

  // The pack profile supplies the base and the project's own explicit config
  // is applied LAST, so a project's setting wins over an installed pack's —
  // the same precedence sddRuleSeverity resolves a few lines below.
  const complexityConfigFor = (subsystemId?: string): ComplexityRuleConfig | undefined => {
    const projectComp = rules?.complexity;
    const packDef = profileDefFor(subsystemId);

    if (packDef?.rules?.complexity) {
      return { ...packDef.rules.complexity, ...projectComp };
    }
    return projectComp;
  };

  const documentationConfigFor = (subsystemId?: string): DocumentationRuleConfig | undefined => {
    const projectDoc = rules?.documentation;
    const packDef = profileDefFor(subsystemId);

    if (packDef?.rules?.documentation) {
      return { ...packDef.rules.documentation, ...projectDoc };
    }
    return projectDoc;
  };

  const namingConfigFor = (subsystemId?: string): NamingRuleConfig | undefined => {
    const projectNaming = rules?.naming;
    const packDef = profileDefFor(subsystemId);

    if (packDef?.rules?.naming) {
      return {
        ...packDef.rules.naming,
        ...projectNaming,
        stereotypes: {
          ...(packDef.rules.naming.stereotypes ?? {}),
          ...(projectNaming?.stereotypes ?? {}),
        },
      };
    }
    return projectNaming;
  };

  const isBuiltinType = (ref: string): boolean => isTypeVocabulary(ref);

  const getRuleSeverity = (
    ruleCode: string,
    defaultSeverity: Severity,
    isDraftContext?: boolean,
    subsystemId?: string,
  ): IssueSeverity | 'off' => {
    // Explicit project config wins over everything — including setting a code
    // to `notice`, or raising one from notice to warning or error.
    if (rules?.sddRuleSeverity?.[ruleCode]) {
      return rules.sddRuleSeverity[ruleCode];
    }
    // Then the governing pack profile's severity overrides — the mechanism a
    // platform pack (e.g. a low-code profile) uses to auto-apply its doctrine
    // to every subsystem running under it, scoped to those subsystems only.
    // An empty profile is no profile, as in profileDefFor: the project type governs.
    const sub = subsystemId ? subsystems.find(s => s.id === subsystemId) : undefined;
    const profileSeverity = extensions.profiles[sub?.profile || projectType]?.rules?.sddRuleSeverity?.[ruleCode];
    if (profileSeverity) {
      return profileSeverity;
    }
    // The draft downgrade is min(default, warning): it softens an error, and it
    // never RAISES anything — a notice stays a notice in draft context, and
    // nothing becomes one by being draft.
    if (isDraftContext && COMPLETENESS_RULES.has(ruleCode)) {
      return atMostWarning(defaultSeverity);
    }
    return defaultSeverity;
  };

  // Per-spec lint suppressions — wairon's #[allow(...)]. Collected from every
  // spec kind that carries a `lint` block; addIssue consults them AFTER
  // severity resolution: a matching allow silences a WARNING or a NOTICE, while an error
  // still surfaces (architecture violations are never locally suppressible —
  // the allow is only marked used so it isn't flagged as stale).
  //
  // A MATCH is site-for-site, in the conformance debt register's own
  // vocabulary: a finding that carries `parts` is covered only by an allow
  // naming that same `parts.at`, and a finding that carries none only by an
  // allow naming no site either. Keyed by code and spec alone — as it was —
  // one allow silenced every occurrence a rule reported there, which on
  // wairon's own tree made 14 of 46 suppressed findings invisible to the allow
  // that named them. Several allows may now share a code on one spec, so the
  // lookup holds a LIST; the first with the matching site wins and a second
  // one for it can never match, which the audit reports as stale.
  const lintAllows: RuleContext['lintAllows'] = [];
  const allowLookup = new Map<string, Map<string, RuleContext['lintAllows'][number][]>>();
  const collectAllows = (specId: string, lint?: { allow: { code: string; at?: string; covers?: string[]; while?: Record<string, number>; reason: string }[] }): void => {
    for (const a of lint?.allow ?? []) {
      const entry = { specId, code: a.code, at: a.at, covers: a.covers, ...(a.while ? { while: a.while } : {}), reason: a.reason, used: false };
      lintAllows.push(entry);
      if (!allowLookup.has(specId)) allowLookup.set(specId, new Map());
      const forSpec = allowLookup.get(specId)!;
      const forCode = forSpec.get(a.code) ?? [];
      forCode.push(entry);
      forSpec.set(a.code, forCode);
    }
  };
  // Where this run's findings landed, per spec and code — filled by addIssue
  // before any suppression, read by the lint-allows audit.
  const sitesSeen = new Map<string, { sites: Set<string>; unsited: boolean; errored: boolean }>();
  const sitesReported = (specId: string, code: string): { sites: string[]; unsited: boolean; errored: boolean } => {
    const seen = sitesSeen.get(`${specId}\u0000${code}`);
    return { sites: [...(seen?.sites ?? [])], unsited: seen?.unsited ?? false, errored: seen?.errored ?? false };
  };
  // Each known code's default severity — the caller's gathering, with every
  // loaded assertion's own — resolved the way addIssue resolves a finding
  // outside draft context.
  const codeDefaults = new Map<string, Severity>(opts.issueCodeSeverities ?? []);
  for (const a of opts.extensions?.assertions ?? []) {
    if (!codeDefaults.has(a.fullCode)) codeDefaults.set(a.fullCode, a.severity);
  }
  const severityOf = (code: string, specId: string): IssueSeverity | 'off' | undefined => {
    const defaultSeverity = codeDefaults.get(code);
    if (!defaultSeverity) return undefined;
    return getRuleSeverity(code, defaultSeverity, false, subsystemOfSpec.get(specId));
  };

  for (const s of subsystems) collectAllows(s.id, s.lint);
  for (const c of components) collectAllows(c.id, c.lint);
  for (const i of interfaces) collectAllows(i.id, i.lint);
  for (const im of implementations) collectAllows(im.id, im.lint);
  for (const t of types) collectAllows(t.id, t.lint);

  // The conformance debt register — wairon's counterpart to the frozen
  // `unclaimed` list, for findings about code a spec DOES claim. Flattened
  // here from the reason groups the config holds, so every entry carries the
  // kind and the reason that explain it; addIssue consults it AFTER the lint
  // allows, so an allow and an entry can never both claim one finding (the
  // entry is then reported stale, which is the truth: it carries nothing).
  const carriedFindings: CarriedFindingEntry[] = [];
  const carriedLookup = new Map<string, CarriedFindingEntry>();
  const carriedKey = (spec: string, code: string, at: string): string => `${spec}\u0000${code}\u0000${at}`;
  for (const group of rules?.conformance?.carried ?? []) {
    for (const f of group.findings ?? []) {
      const entry: CarriedFindingEntry = {
        kind: group.kind,
        why: group.why,
        code: f.code,
        spec: f.spec,
        at: f.at,
        covers: f.covers ?? [],
        fired: false,
        seen: new Set<string>(),
      };
      carriedFindings.push(entry);
      // A second entry for the same finding never matches, so it can never
      // carry anything; the audit names the duplicate for what it is.
      const key = carriedKey(f.spec, f.code, f.at);
      if (!carriedLookup.has(key)) carriedLookup.set(key, entry);
    }
  }

  // The measures each known code declares: the caller's gathering, else the
  // registered rules' own.
  const issueCodeMeasures: Map<string, RuleMeasure[]> = opts.issueCodeMeasures ?? new Map(knownIssueCodes().filter((rc) => rc.measures?.length).map((rc) => [rc.code, rc.measures!]));

  const addIssue = (
    defaultSeverity: Severity,
    code: string,
    message: string,
    specId?: string,
    isDraftContext?: boolean,
    resolution?: ReferenceResolution,
    parts?: FindingParts,
    target?: string,
    measured?: Record<string, number>,
  ): void => {
    // A finding on a spec a contained member owns is that member's own gate's,
    // judged under its own configuration — never this project's.
    if (specId && ownedByMember(specId)) return;
    if (scopeSubsystem && specId && !isSpecInScope(specId)) {
      return;
    }
    const owner = specId ? subsystemOfSpec.get(specId) : undefined;
    // Design-depth gate (before severity resolution): expectation codes below
    // the effective depth are skipped entirely — the team declared it does
    // not design that layer, so nothing at that layer can be "missing".
    if (gate.depthUnjudged(code, specId) !== null) return;
    const severity = getRuleSeverity(code, defaultSeverity, isDraftContext, owner);
    if (severity === 'off') return;
    let text = message;
    // What this finding said about where it landed, recorded before anything
    // can silence it: the audit needs the sites of the findings an allow did
    // NOT match to tell a stale allow from a merely coarse one.
    if (specId) {
      const key = `${specId}\u0000${code}`;
      let seen = sitesSeen.get(key);
      if (!seen) sitesSeen.set(key, (seen = { sites: new Set<string>(), unsited: false, errored: false }));
      if (parts) seen.sites.add(parts.at);
      else seen.unsited = true;
      if (severity === 'error') seen.errored = true;
    }
    // The allow, matched on the finding's IDENTITY rather than its code alone.
    // An allow covers one occurrence: the site it names, and — where the
    // finding aggregates — the units it lists. A unit it does not list is a
    // decision nobody took, so the finding still fires and says which.
    let allowClaimed = false;
    if (specId) {
      // An allow whose `while` the lint-allows audit refuses covers nothing, and
      // is reported there for what it is — it never matches, so it is never
      // also reported as unused.
      const allow = (allowLookup.get(specId)?.get(code) ?? [])
        .find(a => (parts ? a.at === parts.at : a.at === undefined)
          && lintAllowConditionProblems(a, issueCodeMeasures.get(code)).length === 0);
      const lapsed = allow ? lintAllowLapsedMeasures(allow, measured) : [];
      if (allow && lapsed.length > 0) {
        // A proven shortcut whose condition stopped holding: the finding is
        // reported again, naming what grew.
        allow.used = true;
        allowClaimed = true;
        text = `${text} A lint.allow covered this site as a proven shortcut (${allow.reason}), but its condition no longer holds — ${lapsed.map(l => `${l.name} is ${l.value}, above the allow's limit of ${l.limit}`).join('; ')}. Return to the full shape, or re-decide the shortcut with a reason that is true now.`;
      } else if (allow) {
        allow.used = true;
        allowClaimed = true;
        const grew = (parts?.covers ?? []).filter(unit => !(allow.covers ?? []).includes(unit));
        if (grew.length === 0) {
          if (severity !== 'error') return;
        } else {
          text = `${text} A lint.allow covers this site, but not ${grew.length} part(s) of it — ${grew.map(u => `"${u}"`).join('; ')} ${grew.length === 1 ? 'is' : 'are'} new. Decide on them: add them to the allow's \`covers\` with a reason that is actually true, or fix them.`;
        }
      }
    }
    // The conformance debt register, consulted with the finding's IDENTITY
    // rather than its prose. An entry carries the warning only when it lists
    // EVERY unit the finding reports: a crossing or a step the entry does not
    // name is growth, and growth is exactly what a register must not absorb —
    // so the finding still fires, and its message says which units are new.
    // Errors are never carried, for the reason an allow never silences one; a
    // notice is carried like a warning, because a register entry for a code
    // the project set to notice still names a finding that fired — reporting
    // it stale would be a false warning about a true entry.
    // An allow that claimed this site is the end of it: the two mechanisms
    // make different claims, and one finding is never both "wrong by design"
    // and "right but unpaid" — the entry is then reported stale, which is the
    // truth, because it carries nothing.
    if (specId && parts && severity !== 'error' && !allowClaimed) {
      const entry = carriedLookup.get(carriedKey(specId, code, parts.at));
      if (entry) {
        entry.fired = true;
        const listed = new Set(entry.covers);
        const grew: string[] = [];
        for (const unit of parts.covers ?? []) {
          if (listed.has(unit)) entry.seen.add(unit);
          else grew.push(unit);
        }
        if (grew.length === 0) return;
        text = `${text} The conformance debt register carries this finding, but not ${grew.length} part(s) of it — ${grew.map(u => `"${u}"`).join('; ')} ${grew.length === 1 ? 'is' : 'are'} new. Fix them, or add them to the entry's \`covers\` with a reason that is actually true.`;
      }
    }
    // Carry the draft/design provenance onto the issue (only when true, to keep
    // issues clean) so command-level policy can classify draft-related warnings
    // without re-deriving spec status. The rule stays fully emitted/visible.
    // A finding about a cross-project reference carries its resolution, the
    // structured answer decided before this severity.
    issues.push({
      severity,
      code,
      message: text,
      specId,
      ...(isDraftContext ? { draftContext: true } : {}),
      ...(resolution ? { resolution } : {}),
      ...(target ? { target } : {}),
      ...(parts ? { at: parts.at } : {}),
    });
  };

  // ---- the shared derived read model ---------------------------------------
  // Four indexes rules used to rebuild for themselves, each derived once on
  // first ask (read-model.ts holds the semantics). The import graph is keyed
  // by its closed path set, because resolution is string matching AGAINST that
  // set: the graph dependency conformance accuses from (component-mapped exact
  // files only) is a different graph from the one an integration harness is
  // walked over (every analyzed path), and they must not be confused.
  let codeIndexMemo: CodeIndex | undefined;
  const codeIndex = (): CodeIndex => (codeIndexMemo ??= buildCodeIndex(ctx.codeModel));
  let realizationMemo: RealizationIndex | undefined;
  const realizationIndex = (): RealizationIndex => (realizationMemo ??= buildRealizationIndex(ctx));
  const importGraphs = new Map<string, ImportGraph>();
  const importGraph = (paths?: Set<string>): ImportGraph => {
    const universe = paths ?? codeIndex().paths;
    const key = `${universe.size}\u0000${[...universe].join('\u0000')}`;
    let graph = importGraphs.get(key);
    if (!graph) {
      graph = buildImportGraph(codeIndex(), universe);
      importGraphs.set(key, graph);
    }
    return graph;
  };
  let ownershipMemo: OwnershipIndex | undefined;
  const ownershipIndex = (): OwnershipIndex => (ownershipMemo ??= buildOwnershipIndex(ctx));
  let dependencyEdgesMemo: DependencyEdges | undefined;
  const dependencyEdges = (): DependencyEdges => (dependencyEdgesMemo ??= buildDependencyEdges(ctx));
  let specIdsMemo: SpecId[] | undefined;
  const specIds = (): SpecId[] => (specIdsMemo ??= buildSpecIds(ctx));
  const methodCasingOf = (specId: string): string => projectMethodCasingOf(ctx, specId);
  const verbSecurityOf = (component: string, method: string, fromSubsystem?: string) => pipelineVerbSecurityOf(ctx, component, method, fromSubsystem);
  let implementationMethodsMemo: ResolvedMethod[] | undefined;
  const implementationMethods = (): ResolvedMethod[] => (implementationMethodsMemo ??= buildImplementationMethods(ctx));

  const ctx: RuleContext = {
    system,
    subsystems,
    components,
    interfaces,
    implementations,
    types,
    rules,
    projectType,
    scopeSubsystem,
    componentMap,
    interfaceMap,
    subsystemIds,
    componentIds,
    interfaceIds,
    publicSet,
    sharedSet,
    interfacesByComponent,
    implementationsByContract,
    isComponentDraft,
    isImplementationDraft,
    getComponentProfile,
    isTypeResolved,
    resolveTypeRef,
    aliasSpelling,
    targetLanguageFor,
    isSpecInScope,
    isInChainedSubproject,
    projectOf,
    catalogueOf,
    externalSystemOf,
    resolveSurfaceRef,
    resolveCrossProject,
    importHint,
    importOfName,
    interfaceMethodsOf,
    abstractionsOf,
    implementersOf,
    partFolderOf,
    codeIndex,
    realizationIndex,
    importGraph,
    ownershipIndex,
    dependencyEdges,
    specIds,
    implementationMethods,
    complexityConfigFor,
    documentationConfigFor,
    namingConfigFor,
    methodCasingOf,
    verbSecurityOf,
    isBuiltinType,
    ext: { profiles: extensions.profiles, languages: extensions.languages, patterns: extensions.patterns, practices: extensions.practices ?? [], guarantees: extensions.guarantees, externalSystemPackages: extensions.externalSystemPackages ?? {}, assertions: extensions.assertions, packSelections: opts.packSelections ?? [], selectionFailures: extensions.selectionFailures ?? [], packRequirements: opts.packRequirements ?? [] },
    variants: opts.variants ?? [],
    surfaceSnapshots,
    ...(opts.projectIdentity ? { projectIdentity: opts.projectIdentity } : {}),
    ...(opts.declaredMembers ? { declaredMembers: opts.declaredMembers } : {}),
    ...(opts.network ? { network: opts.network } : {}),
    ...(opts.practiceSelection ? { practiceSelection: opts.practiceSelection } : {}),
    knownRoles: BUILTIN_AGENT_ROLES,
    skillTemplates: shippedSkillTemplates(),
    // Each scanned project's L0 language, from the project graph's nodes.
    ...(family
      ? { projectLanguages: new Map(family.nodes.filter((n) => n.targetLanguage).map((n) => [n.namespace, normalizeLanguage(n.targetLanguage!)] as const)) }
      : {}),
    ...(opts.groups ? { groups: opts.groups, groupFiles: opts.groupFiles ?? {}, typeFiles: opts.typeFiles ?? {}, componentFiles: opts.componentFiles ?? {}, interfaceFiles: opts.interfaceFiles ?? {}, implementationFiles: opts.implementationFiles ?? {}, subsystemFiles: opts.subsystemFiles ?? {} } : {}),
    ...(opts.exportTables ? { exportTables: opts.exportTables } : {}),
    ...(opts.projectFamily ? { projectFamily: opts.projectFamily } : {}),
    ...(opts.exportUsages ? { exportUsages: opts.exportUsages } : {}),
    ...(opts.signatureFacts ? { signatureFacts: opts.signatureFacts } : {}),
    ...(opts.typeSpellingFacts ? { typeSpellingFacts: opts.typeSpellingFacts } : {}),
    pinnedExternals,
    ...(sources ? { referenceSources: sources } : {}),
    ...(opts.bindingModules ? { bindingModules: opts.bindingModules } : {}),
    ...(opts.memberApprovedSurfaces ? { memberApprovedSurfaces: opts.memberApprovedSurfaces } : {}),
    codeModel: opts.codeModel ?? emptyCodeModel(),
    roundTripIssues: opts.roundTripIssues,
    lintAllows,
    sitesReported,
    depthUnjudged: (code, specId) => gate.depthUnjudged(code, specId),
    severityOf,
    defaultSeverityOf: (code) => codeDefaults.get(code),
    knownIssueCodes: opts.knownIssueCodes,
    retiredIssueCodes: opts.retiredIssueCodes ?? retiredIssueCodes(),
    ruleCodes: knownIssueCodes(),
    issueCodeMeasures,
    carriedFindings,
    carryableIssueCodes: opts.carryableIssueCodes ?? new Set<string>(),
    addIssue,
  };
  return ctx;
}

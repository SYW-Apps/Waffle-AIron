import * as path from 'path';
import {
  ComponentSpecSchema,
  ImplementationSpecSchema,
  InterfaceSpecSchema,
  MethodImplementationSchema,
  MethodSignatureSchema,
  GroupSpecSchema,
  SubsystemSpecSchema,
  SystemSpecSchema,
  TypeMethodSchema,
  TypeSpecSchema,
  deriveMethodSignature,
  isDurationLiteral,
  storedMethodSignature,
  storedTypeMethod,
  type StoredInterfaceSpec,
  type StoredTypeSpec,
  type ComponentSpec,
  type GroupSpec,
  type ImplementationSpec,
  type InterfaceSpec,
  type MethodImplementation,
  type SpecStatus,
  type SubsystemSpec,
  type SystemSpec,
  type TypeSpec,
  groupPlacementProblem,
  specIndexRetiredBy,
  specIndexReferencesTo,
  specIndexSubtreeOf,
  specIndexMethodReferences,
  type SpecRef,
  type SpecReference,
} from '../models/specs.js';
import {
  componentCanonicalTypes,
  HOLDABLE_PRIMITIVES,
  holdsOpenValue,
  interfaceCanonicalTypes,
  parseTypePosition,
  typeCanonicalTypes,
  type TypeExpression,
  type TypeCanonicalization,
  type TypeExpressionProblem,
  type TypeRespelling,
  isTypeVocabulary,
  widthNotices,
} from '../models/type-grammar.js';
import { fitsMethodCasing, methodCasingFor, type RulesConfig } from '../models/project.js';
import { identifierProblem, reservedWordProblem } from '../models/identifiers.js';
import { castingVoters, ownContractMethodNames, ownTypeMethodNames, siblingIndex } from '../models/method-names.js';
import type { CallersToReview, MethodMoveReport, SpecChangeReport, SpecIndex, SpecWriteHooks, WritableSpecKind } from './specs.js';
import type { SpecMove } from './provision.js';
import type { ExportUse } from '../models/exports.js';
import type { ExternalConsumer } from '../models/project-family.js';
import { qualifiedTypeId, resolveTypeRef } from '../models/type-references.js';
// authoring_core_adapter and authoring_validator_adapter — every hop out of the
// seam lands on the adapter's own module, which re-exports the provider's
// portal by identity. The seam is a peer of sdd_core and sdd_validator, and a
// peer reaches another subsystem through what that subsystem publishes.
import {
  crossProjectWriteRefusal,
  deleteSpec as coreDeleteSpec,
  loadComponentSpecs,
  loadImplementationSpecs,
  loadProjectConfig,
  loadSpec,
  moveMethods as coreMoveMethods,
  moveSpec as coreMoveSpec,
  publishedUsesOf,
  rehearsalCopy,
  discardRehearsal,
  loadProjectExtensions,
  saveSpec,
  scanAllSpecs,
  updateSpec,
  extensionPointMethods,
} from './adapters/authoring-core.js';
import { validateComponentCandidate, introducedFindings, findTestsReferencing, implementsProblem, validateProject, listRules, findReferences } from './adapters/authoring-validator.js';
import type { TestsToRevisit } from './validation.js';
import { formatCandidateRefusal, type CandidateVerdict } from '../models/candidate.js';
import { resolveNarrativeLabels } from './narrative-labels.js';
import { getProjectRoot, runWithProjectRoot } from '../utils/fs.js';

// ---------------------------------------------------------------------------
// The AUTHORING seam — gated spec writes, shared by every access path.
//
// wairon is one backend behind four doors: the local CLI, the local stdio MCP
// server, the hosted web interface, and the hosted MCP/API. Which door you came
// through decides authentication and transport, never behaviour. So a rule about
// what may be written belongs HERE, above the store and above the rule engine,
// where every door reuses it — not in a transport handler, where the next door
// would have to reimplement it and would eventually reimplement it differently.
//
// Every write an AUTHOR makes enters here: a whole spec restated (writeSpec), a
// delta (updateSpecGated), a method move (moveMethods), a delete (deleteSpec).
// Only mechanical writes stay on the store — status promotion at lock, layout
// normalization, migrations, doctor repairs, renames and subproject relocation —
// because they change identity or bookkeeping, not what a spec says.
//
// Layering, and why it is this way round:
//
//   access paths (cli / mcp / hosted http)  ->  authoring  ->  specs + rules
//
// `core/specs.ts` stays a dumb store: core/validation.ts (the rule engine's
// entry point) already reads it, so a store that imported the rule engine
// back would close an import cycle. This module sits above both and owns the
// composition, injecting the gate through SpecWriteHooks. That also keeps
// MECHANICAL writes ungated by construction — status promotion, layout
// normalization, and migrations call the store directly and are unaffected,
// which is what lets a spec authored before a rule existed still load and
// still be repaired.
// ---------------------------------------------------------------------------

/** One spec of any level, as stored and as restated. */
type Spec = SystemSpec | SubsystemSpec | ComponentSpec | InterfaceSpec | ImplementationSpec | TypeSpec | GroupSpec;

/**
 * sdd_authoring::SpecRestatement — a whole spec as a create tool states it,
 * together with WHICH fields the tool could state.
 *
 * A create is an upsert: on an existing id it re-authors in place, replacing
 * what the input expresses and carrying forward what it cannot express. The
 * write cannot be judged without knowing the difference between a field left
 * out and a field the door has no way to say — and only the door knows its own
 * input schema, so it passes that knowledge here.
 */
export interface SpecRestatement {
  /** system, subsystem, component, interface, implementation or type. */
  kind: WritableSpecKind;
  /** The spec as the caller stated it, before anything is carried into it. */
  spec: Spec;
  /** The spec-level fields this caller's input can express. */
  fields: string[];
  /** The per-method fields this caller's input can express (interface, implementation). */
  memberFields?: string[];
  /** The lifecycle status the caller stated; absent keeps the stored one, draft for a new spec. */
  status?: SpecStatus;
  /** Answer what the write would do — refused exactly as the write would be — and write nothing. */
  dryRun?: boolean;
}

/** sdd_authoring::SpecParent — the spec a restatement cannot be written without. */
export interface SpecParent {
  /** system, subsystem, component or interface. */
  kind: WritableSpecKind;
  /** The parent's id as the child names it; "system" for the L0 singleton. */
  id: string;
}

/** sdd_authoring::SpecRestatementApplication — a restatement applied to the stored spec, before any judgement or write. */
export interface SpecRestatementApplication {
  /** The candidate: carried, createdAt kept, parent-derived fields set, status written. */
  spec: Spec;
  /** The status the candidate is written at; absent for a kind that carries none. */
  status?: SpecStatus;
  /** Set when nothing may be written, as the sentence that says why and how to proceed. */
  refusal?: string;
  /** True when a spec already held the id. */
  replacedExisting: boolean;
  /** What a re-authoring did beyond what the input says; empty for a new spec. */
  notices: string[];
  /** The methods the candidate changes or removes against the stored spec. */
  changedMethods: string[];
  /** Each type position of the candidate whose written text was an alias, now holding its canonical spelling. */
  respellings: TypeRespelling[];
}

/** sdd_authoring::SpecDeletion — what a delete answers with, as data. */
export interface SpecDeletion {
  kind: WritableSpecKind;
  id: string;
  /** True when the spec and its subtree were removed; false on a dry run and when no spec held the id. */
  deleted: boolean;
  /** True when the caller asked only for the plan: nothing was removed. */
  dryRun: boolean;
  /** Every spec the deletion removes (or would), innermost first and the addressed spec last. */
  removed: SpecRef[];
  /** Every reference a spec outside the removed set holds to it: what a forced deletion leaves dangling. */
  references: SpecReference[];
  /** The tests that encode a method this deletion removed. */
  testsToRevisit: TestsToRevisit[];
  /**
   * Every public name of the bound project's export tables a consumer reaches
   * what the deletion removes through, read before anything goes. Empty when
   * nothing removed is published.
   */
  published: ExportUse[];
  /**
   * What the deletion leaves that the tree does not report now, rehearsed on a copy:
   * `<severity> <CODE> [spec] message`. Absent when findingsChecked is false; empty when the rehearsal found none.
   */
  findings?: string[];
  /** True when the rehearsal ran and findings is the complete delta. */
  findingsChecked: boolean;
  /** The consumers whose specs reach a published name on a member it carries. Filled by the door that read them. */
  breaks?: ExternalConsumer[];
  /** False when the project declares no test roots: an empty testsToRevisit then means not searched. Absent when no method went. */
  testsSearched?: boolean;
  /** Each `owns` entry naming a removed spec that the deletion dropped from its owner (would drop, on a dry run). */
  released?: SpecReference[];
}

/**
 * sdd_authoring::SpecWriteReceipt — what a whole-spec write answers with.
 *
 * A create is an UPSERT, so "added" and "re-authored in place" are two outcomes
 * of the same call; this says which in a field, because a caller that has to
 * read English to find out is a caller that eventually stops checking.
 */
export interface SpecWriteReceipt {
  kind: WritableSpecKind;
  /** The id the spec is stored under; "system" for the L0 singleton. */
  id: string;
  name: string;
  replacedExisting: boolean;
  /** The lifecycle status written; absent for the L0, which carries none. */
  status?: SpecStatus;
  /** Carried, removed and cleared fields, placement notices and the gate's notice-severity findings — one per entry. */
  notices: string[];
  /** The gate's warning-severity findings, each `<CODE>: <message>`. */
  warnings: string[];
  /**
   * Each type position the write normalised: what the input wrote against the
   * canonical spelling stored. Aliases are accepted, never refused; this list
   * is how an author learns the canonical form. Empty when every position was
   * already canonical.
   */
  respellings: TypeRespelling[];
  /** The tests that encode a method this write changed or removed. */
  testsToRevisit: TestsToRevisit[];
  /** True when the caller asked what the write would do: every judgement ran and nothing was written. */
  dryRun?: boolean;
  /** Each implementation method entry a contract restatement removed with a method it dropped, as `<implementation>.<method>`. */
  cascaded?: string[];
  /** For each contract method whose signature the restatement changed, the callers to review. Information only. */
  callersToReview?: CallersToReview[];
  /**
   * The design findings a write touching an abstraction brings, read off a
   * rehearsal on a copy of the tree, as `<severity> <CODE> [spec] message`.
   * Information only: never refusing. Absent when no rehearsal ran.
   */
  findings?: string[];
  /** True when a rehearsal ran and succeeded (findings, possibly empty, is its answer); false when the findings this write brings were not checked. */
  findingsChecked: boolean;
}

/**
 * The project's configuration, as the settings a write is judged and reported
 * with: the severity overrides (so `sddRuleSeverity` disarms a gate exactly as
 * it disarms validate), the project type, and — through `rules.conformance` —
 * the test roots a change report searches.
 */
function candidateOptions(): { rules?: RulesConfig; projectType?: string } {
  // The adapter answers null for an uninitialized or unreadable project, so the
  // gate judges at the default severities rather than failing the write closed.
  const config = loadProjectConfig();
  return config ? { rules: config.rules, projectType: config.projectType } : {};
}

/**
 * Intrinsic warnings and notices, as the notice strings the authoring surfaces
 * already return. A notice-severity finding says so, so it is never read as a
 * warning.
 */
function noticesFrom(verdict: CandidateVerdict): { warnings: string[]; notices: string[] } {
  return {
    warnings: verdict.warnings.map(w => `${w.code}: ${w.message}`),
    notices: verdict.notices.map(n => `${n.code} (notice): ${n.message}`),
  };
}

/** Both lists as the one list a write hook returns (the store splits it again by shape). */
function flatFindings(found: { warnings: string[]; notices: string[] }): string[] {
  return [...found.warnings, ...found.notices];
}

/**
 * The write-boundary gate for components, as an injectable hook.
 *
 * Judges the MERGED spec, because that is the only form in which the spec the
 * caller will actually get exists — a delta on its own cannot tell you the
 * resulting componentType, and it is the resulting componentType that decides
 * whether a field belongs.
 */
export function componentCandidateGate(
  options: { rules?: RulesConfig; projectType?: string } = candidateOptions(),
  storedOwner?: string,
  stored?: Spec | null,
  points?: Map<string, string[] | null>,
): SpecWriteHooks {
  return {
    gate: (kind, merged) => {
      refuseUnknownOwner(kind, merged as { subsystem?: string }, storedOwner);
      refuseGroupPlacement(kind, merged);
      refuseGroupMembership(kind, merged, (stored as { group?: string } | null | undefined)?.group);
      // The merge is over the spec as STORED, so a sourced method carries only
      // its source: params or returns beside it are ones the delta stated.
      const restated = kind === 'interface' ? restatedSources((merged as { methods?: unknown }).methods) : [];
      if (restated.length) throw new Error(`${restatedSourceRefusal(String((merged as { id?: string }).id), restated)} Nothing was written.`);
      // A type position the delta WROTE that is not canonical is refused; one
      // the stored spec already held is not judged, so it stays repairable.
      const written = deltaWrittenTypeProblems(kind, merged, stored ?? null);
      if (written.length) throw new Error(`${typeProblemRefusal(kind, String((merged as { id?: string }).id), written)} Nothing was written.`);
      // What the add and define tools refuse in a setting's type or a method's deadline, judged on what the delta wrote.
      const designRefusal = designFieldRefusal(kind, merged, stored ?? null);
      if (designRefusal !== undefined) throw new Error(designRefusal);
      // A method, parameter or field name the delta introduced, judged as writeSpec judges one.
      const names = introducedNameProblems(kind, merged, stored ?? null, points);
      if (names.length) throw new Error(nameRefusal(kind, String((merged as { id?: string }).id), names));
      if (kind !== 'component' && kind !== 'interface') return;
      const notices: string[] = [];
      if (kind === 'component') {
        const verdict = validateComponentCandidate(merged as ComponentSpec, options);
        if (verdict.errors.length) throw new Error(formatCandidateRefusal(verdict));
        notices.push(...flatFindings(noticesFrom(verdict)));
      }
      // The doctrine edges and route collisions the merged spec introduces in its tree.
      return [...notices, ...flatFindings(judgeInTree(kind, merged as ComponentSpec | InterfaceSpec, options))];
    },
  };
}

/**
 * A group whose parent does not exist, lives in another home or would close a
 * loop is refused before anything reaches disk (the type-groups rule's three
 * errors, asked of the merged group against the groups of the tree).
 */
function refuseGroupPlacement(kind: WritableSpecKind, merged: unknown): void {
  if (kind !== 'group') return;
  const home = merged as GroupSpec;
  if (home.holds === 'components' && (home.subsystem === undefined || home.subsystem === '')) {
    throw new Error(`group-home: group "${home.id}" holds components, so it is homed in the one subsystem they belong to — name it as subsystem. Nothing was written.`);
  }
  if (home.holds === 'subsystems' && home.subsystem !== undefined && home.subsystem !== '') {
    throw new Error(`group-home: group "${home.id}" holds subsystems, which sit at the system — a subsystems group has no home subsystem. Nothing was written.`);
  }
  const problem = groupPlacementProblem(merged as GroupSpec, scanAllSpecs({ memberDepth: 0 }).groups);
  if (problem) throw new Error(`${problem.code}: ${problem.message}. Nothing was written.`);
}

/** A method as the name check reads it: its name and its parameters' names. */
interface NamedMethod { name?: unknown; params?: { name?: unknown }[] }

/**
 * writeSpec steps 13-16 and the update hook: every method, parameter and field
 * name an interface or a type candidate INTRODUCES — one the stored spec does
 * not already hold, so a spec carrying an older name can still be edited —
 * judged by the identifier grammar (identifier.problemAs), the target
 * language's reserved words (identifier.reservedIn), uniqueness in its place,
 * and, for a new contract method of a contract that implements no other
 * project's extension point, the project's method casing — exactly what the
 * rename tools refuse, so define and rename accept the same names. Answers one
 * sentence per problem; empty when every name is acceptable.
 */
/** The `implements` entries of a contract that name another project's extension point (`alias::name`). */
function aliasEntries(implemented: string | readonly string[] | undefined): string[] {
  return (Array.isArray(implemented) ? implemented : implemented === undefined ? [] : [implemented])
    .filter((e): e is string => typeof e === 'string' && e.includes('::'));
}

/**
 * writeSpec step 10 / updateSpecGated step 12: the method names each
 * `alias::name` entry of `implements` declares, read through the core
 * adapter (null for an entry that resolves to no extension point) — the
 * entries the candidate (and its stored version) holds, and those of the
 * project's other contracts, whose dictated methods vote no more than the
 * candidate's do.
 */
function extensionPointsOf(implementsLists: (string | readonly string[] | undefined)[]): Map<string, string[] | null> {
  const points = new Map<string, string[] | null>();
  const others = scanAllSpecs({ memberDepth: 0 }).interfaces.map((i) => i.implements);
  for (const entry of [...implementsLists, ...others].flatMap(aliasEntries)) {
    if (!points.has(entry)) points.set(entry, extensionPointMethods(entry));
  }
  return points;
}

function introducedNameProblems(kind: WritableSpecKind, candidate: unknown, stored: Spec | null, points?: Map<string, string[] | null>): string[] {
  if ((kind !== 'interface' && kind !== 'type') || !candidate || typeof candidate !== 'object') return [];
  const spec = candidate as { component?: string; subsystem?: string; implements?: string | string[]; methods?: NamedMethod[]; fields?: { name?: unknown }[] };
  const held = stored as { methods?: NamedMethod[]; fields?: { name?: unknown }[] } | null;
  // Step 14: the effective target language (reserved words) and the project's
  // method casing — naming_rule_config.methodCasingFor over its own contract
  // method names, this candidate in place of its stored version. The names
  // this write introduces (the store does not hold them yet) never vote for
  // themselves: they decide only when the project's other methods hold no
  // multi-word name. A stored name the candidate restates keeps voting. The
  // target language plays no part.
  const owner = kind === 'interface' ? (spec.component ? (loadSpec('component', spec.component) as ComponentSpec | null)?.subsystem : undefined) : spec.subsystem;
  const language = ((owner ? (loadSpec('subsystem', owner) as SubsystemSpec | null)?.targetLanguage : undefined)
    ?? (loadSpec('system', 'system') as SystemSpec | null)?.targetLanguage)?.trim().toLowerCase() || undefined;
  const candidateId = (candidate as { id?: string }).id;
  const writing = kind === 'interface' && Array.isArray(spec.methods)
    ? spec.methods.map((m) => m?.name).filter((n): n is string => typeof n === 'string' && !held?.methods?.some((h) => h?.name === n))
    : [];
  // Exactly the methods an `alias::name` entry declares are exempt and do not
  // vote: per method, the contract's other methods follow the project's casing.
  const declared = points ?? extensionPointsOf([spec.implements, (stored as { implements?: string | string[] } | null)?.implements]);
  const dictated = (implemented: string | readonly string[] | undefined, method: string): boolean =>
    aliasEntries(implemented).some((e) => (declared.get(e) ?? []).includes(method));
  const contracts = kind === 'interface'
    ? [...scanAllSpecs({ memberDepth: 0 }).interfaces.filter((i) => i.id !== candidateId),
      { ...(spec as InterfaceSpec), methods: (Array.isArray(spec.methods) ? spec.methods : []).filter((m) => typeof m?.name === 'string' && !writing.includes(m.name)) } as InterfaceSpec]
    : scanAllSpecs({ memberDepth: 0 }).interfaces;
  // The project's own types' methods vote too; a type candidate's names it introduces do not
  // (they decide only when no other method holds a multi-word name, as a contract's do).
  const typeWriting = kind === 'type' && Array.isArray(spec.methods)
    ? new Set(spec.methods.map((m) => m?.name).filter((n): n is string => typeof n === 'string' && !held?.methods?.some((h) => h?.name === n)))
    : new Set<string>();
  const voters = [...writing.filter((n) => !dictated(spec.implements, n)), ...typeWriting];
  const types = kind === 'type'
    ? [...scanAllSpecs({ memberDepth: 0 }).types.filter((t) => t.id !== candidateId), { id: candidateId ?? '', methods: Array.isArray(spec.methods) ? spec.methods : [] }]
    : scanAllSpecs({ memberDepth: 0 }).types;
  const own = [
    ...ownContractMethodNames(contracts, (contract, method) => dictated(contract.implements, method)),
    ...ownTypeMethodNames(types, (typeId, method) => typeId === candidateId && typeWriting.has(method)),
  ];
  const casing = methodCasingFor(loadProjectConfig()?.rules?.naming, castingVoters(own, voters));
  const problems: string[] = [];
  const judge = (name: unknown, what: 'method' | 'param' | 'field', where: string, isNew: boolean): void => {
    if (typeof name !== 'string' || !isNew) return;
    const problem = identifierProblem(name, what) ?? reservedWordProblem(name, what, language, casing);
    if (problem) problems.push(`${where}: ${problem}`);
  };
  const duplicates = (names: unknown[], where: string): void => {
    const seen = new Set<string>();
    for (const n of names) {
      if (typeof n !== 'string') continue;
      if (seen.has(n)) problems.push(`${where}: "${n}" is declared twice — a lookup by name would bind one of them at random`);
      seen.add(n);
    }
  };
  // Step 15: methods (with their parameters) and fields, each against the stored one of its name.
  const methods = Array.isArray(spec.methods) ? spec.methods : [];
  duplicates(methods.map((m) => m?.name), `${kind} "${(candidate as { id?: string }).id}"`);
  for (const m of methods) {
    const before = held?.methods?.find((h) => h?.name === m?.name);
    judge(m?.name, 'method', `method "${String(m?.name)}"`, !before);
    // A new contract or type method is judged in the project's method casing (a contract's
    // methods an `alias::name` extension point declares are the producer's to name).
    if (!before && typeof m?.name === 'string' && (kind === 'type' || !dictated(spec.implements, m.name))
      && identifierProblem(m.name, 'method') === null && !fitsMethodCasing(m.name, casing)) {
      problems.push(`method "${m.name}": not an identifier in this project's method casing (${casing}) — sdd_rename_method refuses it the same way`);
    }
    const params = Array.isArray(m?.params) ? m.params : [];
    duplicates(params.map((p) => p?.name), `the parameters of method "${String(m?.name)}"`);
    for (const p of params) judge(p?.name, 'param', `parameter "${String(p?.name)}" of method "${String(m?.name)}"`, !before?.params?.some((h) => h?.name === p?.name));
  }
  const fields = Array.isArray(spec.fields) ? spec.fields : [];
  duplicates(fields.map((f) => f?.name), `the fields of type "${(candidate as { id?: string }).id}"`);
  for (const f of fields) judge(f?.name, 'field', `field "${String(f?.name)}"`, !held?.fields?.some((h) => h?.name === f?.name));
  return problems;
}

/** The sentence a name problem is refused with (invalid-name). */
function nameRefusal(kind: WritableSpecKind, id: string, problems: string[]): string {
  return `invalid-name: ${kind} "${id}" introduces ${problems.length === 1 ? 'a name' : 'names'} the tree cannot hold — ${problems.join('; ')}. Nothing was written.`;
}

/** An interface's or a type's type positions read under the grammar; null for any other kind. */
function canonicalTypesOf(kind: WritableSpecKind, spec: unknown): TypeCanonicalization<unknown> | null {
  if (!spec || typeof spec !== 'object') return null;
  if (kind === 'interface') return interfaceCanonicalTypes(spec as StoredInterfaceSpec);
  if (kind === 'type') return typeCanonicalTypes(spec as StoredTypeSpec);
  if (kind === 'component') return componentCanonicalTypes(spec as ComponentSpec);
  return null;
}

/** A setting as the design checks read it. */
type StatedSetting = { name?: unknown; type?: unknown };

/**
 * The settings of a component candidate typed by this project's OWN type that
 * is no primitive scalar, named scalar or enum (SETTING_TYPE_NOT_SCALAR, as the
 * gate's setting-types rule judges it): a collection, a union, an optional, any
 * or void, or an own entity, record, kinded value-object or signature. A
 * setting the stored spec already holds with the same type is not judged (a
 * delta judges only what it WROTE). Another project's type (`alias::name`, or a
 * bare name no own type holds, which a `use` import may supply) and an
 * ambiguous bare name are left to the gate. One sentence per setting.
 */
function settingTypeProblems(candidate: unknown, stored: Spec | null): string[] {
  const component = candidate as { subsystem?: string; settings?: StatedSetting[] };
  if (!Array.isArray(component?.settings) || component.settings.length === 0) return [];
  const held = new Map(((stored as { settings?: StatedSetting[] } | null)?.settings ?? []).map((s) => [s?.name, s?.type]));
  let types: StoredTypeSpec[] | undefined;
  const problems: string[] = [];
  for (const setting of component.settings) {
    if (typeof setting?.type !== 'string' || held.get(setting.name) === setting.type) continue;
    const expression = parseTypePosition(setting.type, 'field').expression;
    if (!expression) continue; // not canonical: the grammar's refusal says it
    const what = settingTypeFault(expression, component.subsystem, () => (types ??= scanAllSpecs({ memberDepth: 0 }).types as StoredTypeSpec[]));
    if (what) problems.push(`setting "${String(setting.name)}" is typed ${setting.type}, ${what}`);
  }
  return problems;
}

/** Why a setting's parsed type is no scalar, or undefined when it is one (or is not this project's to judge). */
function settingTypeFault(expression: TypeExpression, from: string | undefined, types: () => StoredTypeSpec[]): string | undefined {
  if (expression.form === 'primitive') {
    return HOLDABLE_PRIMITIVES.includes(expression.name ?? '') ? undefined : `and ${expression.name} holds no value a setting can take`;
  }
  if (expression.form !== 'named') return `a ${expression.form} type, not one value`;
  const ref = expression.name ?? '';
  if (ref.includes('::')) return undefined;
  const all = types();
  const resolved = resolveTypeRef(ref, from, all);
  if (resolved.outcome !== 'resolved' || resolved.type === undefined) return undefined;
  const type = all.find((t) => t.id === resolved.type && t.subsystem === from) ?? all.find((t) => t.id === resolved.type);
  if (!type) return undefined;
  if (type.kind === 'enum') return undefined;
  if (type.kind === 'value-object' && type.holds !== undefined && type.discriminator === undefined) {
    return holdsOpenValue(type.holds) ? 'which is an open value (any value of its wire format), not one value' : undefined;
  }
  const shape = type.kind === 'entity' ? 'an entity' : type.kind === 'signature' ? 'a signature type'
    : type.discriminator !== undefined ? 'a kinded value-object' : 'a record';
  return `which is ${shape}, not one value`;
}

/**
 * The contract methods of an interface candidate whose deadline the writer
 * refuses: a limit that is no duration literal, a policy that is not required,
 * optional or none, or a limit beside policy none (a method that takes no
 * deadline has no bound to state). A method whose stored deadline is the same
 * is not judged (a delta judges only what it WROTE). One sentence per method.
 */
function deadlineProblems(candidate: unknown, stored: Spec | null): string[] {
  const methods = (candidate as { methods?: { name?: unknown; deadline?: { policy?: unknown; limit?: unknown } }[] })?.methods;
  if (!Array.isArray(methods)) return [];
  const before = new Map(((stored as { methods?: { name?: unknown; deadline?: unknown }[] } | null)?.methods ?? []).map((m) => [m?.name, JSON.stringify(m?.deadline)]));
  const problems: string[] = [];
  for (const method of methods) {
    const deadline = method?.deadline;
    if (!deadline || typeof deadline !== 'object' || before.get(method.name) === JSON.stringify(deadline)) continue;
    const where = `method "${String(method.name)}"`;
    if (!['required', 'optional', 'none'].includes(String(deadline.policy))) {
      problems.push(`${where}: the deadline policy "${String(deadline.policy)}" is not required, optional or none`);
    }
    if (deadline.limit !== undefined && (typeof deadline.limit !== 'string' || !isDurationLiteral(deadline.limit))) {
      problems.push(`${where}: the deadline limit "${String(deadline.limit)}" is no duration literal — write a number and a unit of ms, s, m or h, with no space (500ms, 30s, 5m, 2h)`);
    }
    if (deadline.policy === 'none' && deadline.limit !== undefined) {
      problems.push(`${where}: a limit beside policy none — a method that takes no deadline has no bound to state; drop the limit, or make the policy required or optional`);
    }
  }
  return problems;
}

/**
 * What the add and define tools refuse in the design fields a delta shares with
 * them — a setting not typed by a scalar, a deadline that cannot stand — as
 * one refusal sentence, or undefined when nothing is refused.
 */
function designFieldRefusal(kind: WritableSpecKind, candidate: unknown, stored: Spec | null): string | undefined {
  const id = String((candidate as { id?: string })?.id);
  if (kind === 'component') {
    const settings = settingTypeProblems(candidate, stored);
    if (settings.length) {
      return `SETTING_TYPE_NOT_SCALAR: component "${id}" — ${settings.join('; ')}. A setting holds one value: type it by a primitive scalar `
        + `(${HOLDABLE_PRIMITIVES.join(', ')}), a named scalar or an enum, or declare one setting per value. Nothing was written.`;
    }
  }
  if (kind === 'interface') {
    const deadlines = deadlineProblems(candidate, stored);
    if (deadlines.length) return `Refusing to write interface "${id}": ${deadlines.join('; ')}. Nothing was written.`;
  }
  return undefined;
}

/**
 * The type positions of a merged spec that are not canonical and that the
 * delta wrote: every problem the merged spec holds that the stored spec does
 * not hold at the same path with the same text.
 */
function deltaWrittenTypeProblems(kind: WritableSpecKind, merged: unknown, stored: Spec | null): TypeExpressionProblem[] {
  const now = canonicalTypesOf(kind, merged)?.problems ?? [];
  if (now.length === 0) return [];
  const before = new Set((canonicalTypesOf(kind, stored)?.problems ?? []).map((p) => `${p.path}|${p.written}`));
  return now.filter((p) => !before.has(`${p.path}|${p.written}`));
}

/**
 * The sentence a non-canonical type position is refused with: each position,
 * its code, what is wrong and what to write instead. Aliases are never here:
 * they are respelled and reported, not refused.
 */
function typeProblemRefusal(kind: WritableSpecKind, id: string, problems: TypeExpressionProblem[]): string {
  const lines = problems.map((p) => `${p.code} at ${p.path}: ${p.detail}${p.replacement ? ` — write ${p.replacement} instead` : ''}.`);
  // Only a form that names no replacement has no canonical spelling to point to.
  const closing = problems.some((p) => !p.replacement) ? '; these forms have no canonical spelling.' : '.';
  return `Refusing to write ${kind} "${id}": ${problems.length === 1 ? 'a type position is' : `${problems.length} type positions are`} not in the `
    + `neutral type grammar. ${lines.join(' ')} Aliases (string[], T | null, boolean, Promise<T>, ...) are accepted and respelled${closing}`;
}

/** A stated method as the signature checks read it. */
type StatedMethod = { name?: unknown; signatureFrom?: unknown; params?: unknown; returns?: unknown; signature?: unknown };

/**
 * The interface methods that name a signatureFrom and ALSO state params or
 * returns (SIGNATURE_SOURCE_RESTATED): the source supplies both, so stating
 * them beside it says the contract twice. Judged on each method alone.
 */
function restatedSources(methods: unknown): string[] {
  if (!Array.isArray(methods)) return [];
  return (methods as StatedMethod[])
    .filter((m) => m && typeof m === 'object' && m.signatureFrom !== undefined && (m.params !== undefined || m.returns !== undefined))
    .map((m) => String(m.name));
}

/** The sentence a restated source is refused with — what is wrong and both ways out. */
function restatedSourceRefusal(id: string, methods: string[]): string {
  return `SIGNATURE_SOURCE_RESTATED: interface "${id}" — ${methods.map((n) => `"${n}"`).join(', ')} `
    + `${methods.length === 1 ? 'names' : 'name'} a signatureFrom and also ${methods.length === 1 ? 'states' : 'state'} params or returns. `
    + 'The source supplies them: state the signatureFrom alone, or the params and returns alone. To adopt a source on a '
    + 'method that states its own, unset its params and returns in the same delta.';
}

/** The methods that state neither params, a signatureFrom nor a prose signature — nothing says what they take. */
function unsignedMethods(methods: unknown): string[] {
  if (!Array.isArray(methods)) return [];
  return (methods as StatedMethod[])
    .filter((m) => m && typeof m === 'object' && m.signatureFrom === undefined && m.params === undefined
      && (typeof m.signature !== 'string' || m.signature.trim() === ''))
    .map((m) => String(m.name));
}

/**
 * Every params-bearing, unsourced method of the candidate given the text its
 * params derive, IN PLACE — the door's text is never taken. Answers a notice
 * naming each stated text that differed from the derived one.
 */
function deriveStatedTexts(kind: WritableSpecKind, candidate: Record<string, any>): string[] {
  if ((kind !== 'interface' && kind !== 'type') || !Array.isArray(candidate.methods)) return [];
  const differed: string[] = [];
  candidate.methods = candidate.methods.map((m: Record<string, any>) => {
    if (!m || typeof m !== 'object' || m.signatureFrom !== undefined || !Array.isArray(m.params)) return m;
    const derived = deriveMethodSignature(m as { name: string; params: [] });
    if (derived === undefined) return m;
    if (typeof m.signature === 'string' && m.signature !== derived) differed.push(`"${m.name}": stated "${m.signature}", written "${derived}"`);
    return { ...m, signature: derived };
  });
  return differed.length === 0 ? [] : [
    `Signature text derived from params, not taken as stated — ${differed.join('; ')}. A method with params shows the text its params derive.`,
  ];
}

/**
 * A stored spec in the form its file holds — what a restatement carries from
 * and is compared with: a sourced method keeps only its source, a params-bearing
 * method its derived text. The loader resolves sources into what it answers, and
 * carrying those resolved params into a restatement would state them twice.
 */
function storedForm(kind: WritableSpecKind, spec: Spec | null): Spec | null {
  if (!spec) return spec;
  if (kind === 'interface') {
    const intf = spec as InterfaceSpec;
    return { ...intf, methods: intf.methods.map((m) => storedMethodSignature(m)) } as Spec;
  }
  if (kind === 'type') {
    const type = spec as TypeSpec;
    return { ...type, methods: type.methods.map((m) => storedTypeMethod(m)) } as Spec;
  }
  return spec;
}

/**
 * Refuse a component or a type whose owning subsystem a delta CHANGED to one the
 * tree does not have — the same refusal a create gets for an unknown parent. An
 * owner the delta leaves alone is not judged: a spec already pointing at a
 * missing subsystem must still be repairable by the update that fixes it.
 */
function refuseUnknownOwner(kind: WritableSpecKind, merged: { subsystem?: string }, storedOwner?: string): void {
  if (kind !== 'component' && kind !== 'type' && kind !== 'group') return;
  const owner = merged.subsystem;
  if (!owner || owner === storedOwner) return;
  if (loadSpec('subsystem', owner)) return;
  throw new Error(crossProjectWriteRefusal([{ kind: 'subsystem', id: owner }], 'sdd_update_spec', undefined, true) ?? `${MISSING_PARENT[kind]!(owner)} Nothing was written.`);
}

// ---------------------------------------------------------------------------
// Re-authoring semantics: REPLACE what the input expresses, CARRY what it cannot
//
// Every create tool is an UPSERT: calling it with an id that already exists
// rewrites that spec. Each tool's input is a hand-maintained SUBSET of the
// canonical schema (src/models/specs.ts), so any field the input cannot express
// — lint.allow, ext, a Portal's auth, variant, patterns, externalLinks, the
// system's databases, a method's endpoint — would be erased by a restatement
// that never mentioned it. That loss is silent: the tool answers "Successfully
// added", and a suppressed warning coming back days later is the only tell.
//
// So the write carries forward everything the input does not express, and says
// so. The complementary half matters just as much: for fields the input DOES
// express, replace stays the contract — an author who restates a spec means the
// restatement. But a restatement that empties something is REPORTED, because
// "the array I forgot to repeat is now gone" is precisely the accident this seam
// exists to catch.
//
// The store cannot make this call: it receives a whole spec object and cannot
// distinguish "the caller cleared this" from "the caller never mentioned it".
// Only the door, where an argument is observably absent, can tell those apart —
// so the door states its field list (SpecRestatement.fields) and the rules that
// read it live here, once, for every door.
//
// tests/mcp/schema-field-coverage.test.ts holds the invariant that no canonical
// field escapes this seam: every one is expressed, carried, or store-managed.
// ---------------------------------------------------------------------------

/** Fields the STORE decides on every write — never carried here, never reported. */
const STORE_MANAGED_FIELDS = new Set(['status', 'updatedAt']);

/**
 * Fields carried whenever the input omits them, EVEN THOUGH the input could have
 * expressed them. `ext` is opaque pack/tool data the authoring agent does not own
 * and has no way to know it must restate — the schema promises it is "preserved
 * verbatim", and replace semantics would break that promise on every re-author.
 */
const ALWAYS_CARRIED_FIELDS = new Set(['ext']);

/** The kinds whose specs keep a rename trace (previousIds). */
const TRACED_KINDS: ReadonlySet<WritableSpecKind> = new Set(['component', 'interface', 'implementation', 'type']);

/** The lifecycle statuses, weakest first. */
const STATUS_ORDER: readonly SpecStatus[] = ['draft', 'design', 'complete'];

/** The kinds that carry a lifecycle status; the L0 has none. */
const STATUSED_KINDS: ReadonlySet<WritableSpecKind> = new Set(['subsystem', 'component', 'interface', 'implementation', 'type']);

/** The sentence a restatement is refused with when its parent is absent. */
const MISSING_PARENT: Partial<Record<WritableSpecKind, (parentId: string) => string>> = {
  subsystem: () => 'System spec must be initialized (sdd_initialize_system) first.',
  component: (id) => `Parent subsystem "${id}" does not exist.`,
  interface: (id) => `Component "${id}" does not exist.`,
  implementation: (id) => `Interface contract "${id}" does not exist.`,
  type: (id) => `Owning subsystem "${id}" does not exist — name a subsystem the tree has, or omit subsystem for a system-level value object.`,
  group: (id) => `Home subsystem "${id}" does not exist — name a subsystem the tree has, or omit subsystem for a group homed at the system (the shared types folder, or subsystems).`,
};

/** How a re-authoring notice names the spec, and what a removed member drags with it. */
const REWRITE_LABEL: Record<WritableSpecKind, string> = {
  system: 'System spec',
  subsystem: 'Subsystem',
  component: 'Component',
  interface: 'Interface',
  implementation: 'Implementation',
  type: 'Type',
  group: 'Group',
};

/**
 * spec_restatement.parent — the spec this one cannot be written without: the
 * L0 for a subsystem, the subsystem a component names, the component an
 * interface names, the contract an implementation names, and the subsystem a
 * type names as its owner. None for the L0 itself and for a type that names no
 * subsystem — a system-level value object belongs to no subsystem, so there is
 * nothing to refuse it for. A type's subsystem is an ownership label rather
 * than a container, but a label naming a subsystem the tree does not have owns
 * the type to nothing, which is the same mistake a component under an unknown
 * subsystem is.
 */
export function restatementParent(restatement: SpecRestatement): SpecParent | null {
  const spec = restatement.spec as Record<string, any>;
  switch (restatement.kind) {
    case 'subsystem':      return { kind: 'system', id: 'system' };
    case 'component':      return { kind: 'subsystem', id: spec.subsystem };
    case 'interface':      return { kind: 'component', id: spec.component };
    case 'implementation': return { kind: 'interface', id: spec.contract };
    case 'type':
    case 'group':          return typeof spec.subsystem === 'string' && spec.subsystem !== '' ? { kind: 'subsystem', id: spec.subsystem } : null;
    default:               return null;
  }
}

/**
 * spec_restatement.applyTo — what this restatement becomes over the stored
 * spec, computed without touching disk: the status, the candidate with every
 * unexpressed field carried and createdAt kept, the fields derived from the
 * parent, every narrative *Label resolved, and the notices naming what was
 * carried, removed and cleared. It REFUSES instead when the parent is absent,
 * when the stated status would lower the stored one, or when a label does not
 * resolve. A new spec carries nothing and raises no notices.
 */
export function applyRestatement(
  restatement: SpecRestatement,
  loaded: Spec | null,
  parent: SystemSpec | SubsystemSpec | ComponentSpec | InterfaceSpec | null,
): SpecRestatementApplication {
  // The stored spec as its file holds it: a sourced method carries only its source.
  const existing = storedForm(restatement.kind, loaded);
  const replacedExisting = existing !== null;
  const parentRef = restatementParent(restatement);
  if (parentRef && !parent) return refused(restatement, replacedExisting, MISSING_PARENT[restatement.kind]!(parentRef.id));
  const status = statusForCreate(restatement, existing);
  if ('refusal' in status) return refused(restatement, replacedExisting, status.refusal);

  const candidate = JSON.parse(JSON.stringify(restatement.spec)) as Record<string, any>;
  if (restatement.kind === 'subsystem') candidate.parentSystem = (parent as SystemSpec).name;
  const carried = carryInto(restatement, existing, candidate);
  const cleared = clearedByOmission(existing, candidate, restatement.fields);
  stampLifecycle(candidate, existing, status.status);

  // A new method may not take a name its own contract retired (name-retired).
  if (restatement.kind === 'interface') {
    const retired = retiredMethodNames(existing, candidate);
    if (retired) return refused(restatement, replacedExisting, `${retired} Nothing was written.`);
  }

  // A source stated beside params or returns, and a method stating nothing it
  // takes, are refused; a params-bearing method's text is derived, not taken.
  if (restatement.kind === 'interface') {
    const restated = restatedSources(candidate.methods);
    if (restated.length) return refused(restatement, replacedExisting, `${restatedSourceRefusal(String(candidate.id), restated)} Nothing was written.`);
  }
  const unsigned = restatement.kind === 'interface' || restatement.kind === 'type' ? unsignedMethods(candidate.methods) : [];
  if (unsigned.length) {
    return refused(restatement, replacedExisting,
      `Refusing to write ${restatement.kind} "${String(candidate.id)}": ${unsigned.map((n) => `"${n}"`).join(', ')} `
      + `${unsigned.length === 1 ? 'states' : 'state'} neither params${restatement.kind === 'interface' ? ', a signatureFrom' : ''} nor a prose signature, `
      + 'so nothing says what the method takes. A method that takes nothing states `params: []`. Nothing was written.');
  }
  // A NEW type whose id is type vocabulary could never be named by a bare reference.
  if (restatement.kind === 'type' && !existing && typeof candidate.id === 'string' && isTypeVocabulary(candidate.id)) {
    return refused(restatement, replacedExisting,
      `TYPE_NAME_SHADOWED_BY_VOCABULARY: type "${candidate.id}" cannot be created — ${candidate.id} is type vocabulary, so no bare reference could name it. `
      + 'Pick another id (a name for what the type means, not for how it is stored). Nothing was written.');
  }
  // Every type position read under the grammar: an alias is respelled and
  // reported, a position with no canonical spelling refused with its replacement.
  const types = canonicalTypesOf(restatement.kind, candidate);
  if (types && types.problems.length) {
    return refused(restatement, replacedExisting, `${typeProblemRefusal(restatement.kind, String(candidate.id), types.problems)} Nothing was written.`);
  }
  if (types) Object.assign(candidate, types.spec);
  // A setting not typed by a scalar, and a deadline that cannot stand: everything the input states is judged.
  const designRefusal = designFieldRefusal(restatement.kind, candidate, null);
  if (designRefusal !== undefined) return refused(restatement, replacedExisting, designRefusal);
  const derivedNotices = deriveStatedTexts(restatement.kind, candidate);

  const labelErrors = resolveLabelsOf(restatement.kind, candidate);
  if (labelErrors.length) {
    return refused(restatement, replacedExisting, `Unresolved narrative label references — nothing was saved:\n- ${labelErrors.join('\n- ')}`);
  }
  const parsed = parseCandidate(restatement.kind, candidate);
  if ('refusal' in parsed) return refused(restatement, replacedExisting, parsed.refusal);
  return {
    spec: parsed.spec,
    ...(status.status ? { status: status.status } : {}),
    replacedExisting,
    notices: [...(existing ? rewriteNotices(restatement.kind, existing, candidate, carried, cleared) : []), ...derivedNotices, ...widthNotices(types?.respellings ?? [])],
    changedMethods: changedMethodsOf(restatement.kind, existing, candidate),
    respellings: types?.respellings ?? [],
  };
}

/** The canonical schema each writable kind is stored through. */
const SPEC_SCHEMA = {
  system: SystemSpecSchema,
  subsystem: SubsystemSpecSchema,
  component: ComponentSpecSchema,
  interface: InterfaceSpecSchema,
  implementation: ImplementationSpecSchema,
  type: TypeSpecSchema,
  group: GroupSpecSchema,
} as const;

/**
 * The candidate parsed through its kind's canonical schema, so a NEW spec
 * arrives with the defaults for every list and flag the door did not state —
 * a door that states only the fields it owns gets the same spec as one that
 * states everything — or the refusal naming what does not parse.
 *
 * The candidate is in LOAD form: an id reference inside a chained subproject
 * is namespace-qualified (`billing::invoice_portal`), which the writer schema
 * refuses because the store relativizes it on the way to disk. So every string
 * carrying `::` is masked with a token the id schema accepts for the parse and
 * restored afterwards: the parse judges the shape and fills the defaults, and
 * never rewrites a reference the store still has to relativize.
 */
function parseCandidate(kind: WritableSpecKind, candidate: Record<string, unknown>): { spec: Spec } | { refusal: string } {
  const masked = new Map<string, string>();
  const mask = (value: unknown): unknown => {
    if (typeof value === 'string') {
      if (!value.includes('::')) return value;
      const token = `nsref_${masked.size}_masked`;
      masked.set(token, value);
      return token;
    }
    if (Array.isArray(value)) return value.map(mask);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mask(v)]));
    return value;
  };
  const restore = (value: unknown): unknown => {
    if (typeof value === 'string') return masked.get(value) ?? value;
    if (Array.isArray(value)) return value.map(restore);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, restore(v)]));
    return value;
  };
  const result = SPEC_SCHEMA[kind].safeParse(mask(candidate));
  if (result.success) return { spec: restore(result.data) as Spec };
  const id = kind === 'system' ? 'system' : String(candidate.id);
  const issues = result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
  return {
    refusal: `Refusing to write ${kind} "${id}": the spec it would become does not parse — ${issues}. `
      + 'Nothing was written. State the missing or malformed field and call again.',
  };
}

/** An application that may not be written, carrying the sentence that says why. */
function refused(restatement: SpecRestatement, replacedExisting: boolean, refusal: string): SpecRestatementApplication {
  return { spec: restatement.spec, refusal, replacedExisting, notices: [], changedMethods: [], respellings: [] };
}

/**
 * The status the restatement WRITES — the one the spec will actually hold — or
 * the refusal that stops it.
 *
 * `status` absent answers the status already stored, or 'draft' for a spec that
 * does not exist yet: a new spec is born draft and a re-authored one keeps what
 * it had. A stated status is written as stated, unless it would take the spec
 * backwards, which is refused by name rather than applied or silently ignored —
 * the store cannot tell a stated 'draft' from a default one, so only this seam
 * can hold that a restatement never reopens a frozen spec. A kind without a
 * lifecycle status answers none.
 */
function statusForCreate(
  restatement: SpecRestatement,
  existing: Spec | null,
): { status?: SpecStatus } | { refusal: string } {
  if (!STATUSED_KINDS.has(restatement.kind)) return {};
  const stated = restatement.status;
  // A stored status the lifecycle does not know (a legacy value) is no status
  // to keep and none to be lowered from: it reads as "nothing held".
  const stored = (existing as { status?: SpecStatus } | null)?.status;
  const held = stored !== undefined && STATUS_ORDER.includes(stored) ? stored : undefined;
  // A new spec is born draft; an existing one keeps what it holds — a type written before types
  // carried a status holds none, and a restatement that states none keeps it that way.
  if (stated === undefined) return held !== undefined ? { status: held } : existing !== null && restatement.kind === 'type' ? {} : { status: 'draft' };
  if (held === undefined || STATUS_ORDER.indexOf(stated) >= STATUS_ORDER.indexOf(held)) return { status: stated };
  const label = `${restatement.kind} "${(restatement.spec as { id: string }).id}"`;
  return {
    refusal:
      `Refusing to re-author ${label} at status "${stated}": it is stored at "${held}", and a create tool `
      + 'never lowers a spec\'s status — a restatement that reopened a frozen spec would undo a lock without '
      + `saying so. Nothing was written. To reopen it deliberately, use sdd_update_spec with `
      + `{"status": "${stated}"}; to keep the level it has, leave status out.`,
  };
}

/**
 * Carry every unexpressed field from the stored spec into the candidate — per
 * method first, keyed by name, when the door states its member fields — and
 * answer with the carried names in the order a reader wants them: createdAt,
 * then each method's, then the spec's own.
 */
function carryInto(restatement: SpecRestatement, existing: Spec | null, candidate: Record<string, any>): string[] {
  if (!existing) return [];
  const carried: string[] = ['createdAt'];
  if (restatement.memberFields && Array.isArray(candidate.methods)) {
    const stored: Record<string, unknown>[] = (existing as { methods?: Record<string, unknown>[] }).methods ?? [];
    for (const method of candidate.methods as Record<string, unknown>[]) {
      const prev = stored.find((p) => p.name === method.name);
      for (const field of carryUnexpressed(prev, method, restatement.memberFields)) carried.push(`${field} (${String(method.name)})`);
    }
  }
  // A method's rename trace is carried whatever the door expresses: a
  // re-authoring that states the method again never drops the names it retired.
  if (restatement.kind === 'interface' && !restatement.memberFields && Array.isArray(candidate.methods)) {
    const stored: Record<string, unknown>[] = (existing as { methods?: Record<string, unknown>[] }).methods ?? [];
    for (const method of candidate.methods as Record<string, unknown>[]) {
      const prev = stored.find((p) => p.name === method.name);
      if (prev?.previousNames === undefined || method.previousNames !== undefined) continue;
      method.previousNames = prev.previousNames;
      carried.push(`previousNames (${String(method.name)})`);
    }
    // And each parameter's, on a method stated again under its name: a
    // parameter stated under its current name keeps the names it retired.
    for (const method of candidate.methods as Record<string, unknown>[]) {
      const prev = stored.find((p) => p.name === method.name);
      const prevParams = Array.isArray(prev?.params) ? (prev!.params as Record<string, unknown>[]) : [];
      for (const param of Array.isArray(method.params) ? (method.params as Record<string, unknown>[]) : []) {
        const before = prevParams.find((p) => p.name === param.name);
        if (before?.previousNames === undefined || param.previousNames !== undefined) continue;
        param.previousNames = before.previousNames;
        carried.push(`previousNames (param ${String(method.name)}.${String(param.name)})`);
      }
    }
  }
  // A field's rename trace likewise: re-defining a type states its fields
  // again, and a field stated under its current name keeps the names it retired.
  if (restatement.kind === 'type' && Array.isArray(candidate.fields)) {
    const stored: Record<string, unknown>[] = (existing as { fields?: Record<string, unknown>[] }).fields ?? [];
    for (const field of candidate.fields as Record<string, unknown>[]) {
      const prev = stored.find((p) => p.name === field.name);
      if (prev?.previousNames === undefined || field.previousNames !== undefined) continue;
      field.previousNames = prev.previousNames;
      carried.push(`previousNames (field ${String(field.name)})`);
    }
  }
  // createdAt is kept by stampLifecycle and named first above, never carried as data.
  carried.push(...carryUnexpressed(existing as Record<string, unknown>, candidate, [...restatement.fields, 'createdAt']));
  return carried;
}

/**
 * The refusal for an interface restatement that states a NEW method under a
 * name one of its own methods retired — `<interface>.<name>` in that method's
 * previousNames — or undefined. A consumer holding the old key would read the
 * new method as the renamed one; unsetting the holder's previousNames releases
 * the name.
 */
function retiredMethodNames(existing: Spec | null, candidate: Record<string, any>): string | undefined {
  const id = String(candidate.id);
  const storedNames = new Set(((existing as { methods?: { name: string }[] } | null)?.methods ?? []).map((m) => m.name));
  const methods = (Array.isArray(candidate.methods) ? candidate.methods : []) as { name: string; previousNames?: string[] }[];
  const holders = [...methods, ...((existing as { methods?: { name: string; previousNames?: string[] }[] } | null)?.methods ?? [])];
  for (const method of methods) {
    if (storedNames.has(method.name)) continue;
    const holder = holders.find((m) => m !== method && (m.previousNames ?? []).includes(`${id}.${method.name}`));
    if (holder) {
      return `Refusing to write interface "${id}": name-retired — the new method "${method.name}" takes a name this contract retired `
        + `("${holder.name}" lists "${id}.${method.name}" in its previousNames). Unsetting that previousNames releases the name.`;
    }
  }
  return undefined;
}

/**
 * Copy every field the input cannot express from the previous version onto the
 * spec about to be written. MUTATES `next`; returns the carried field names.
 * Driven by the door's own field list, so a field added to a tool starts being
 * replaced, and a field added only to the canonical schema starts being carried.
 */
function carryUnexpressed(
  existing: Record<string, unknown> | null | undefined,
  next: Record<string, unknown>,
  expressed: readonly string[],
): string[] {
  if (!existing) return [];
  const carried: string[] = [];
  for (const [field, value] of Object.entries(existing)) {
    if (value === undefined) continue;
    if (STORE_MANAGED_FIELDS.has(field)) continue;
    if (expressed.includes(field) && !ALWAYS_CARRIED_FIELDS.has(field)) continue;
    if (next[field] !== undefined) continue;
    next[field] = value;
    carried.push(field);
  }
  return carried;
}

function isEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'string') return value.trim() === '';
  if (typeof value === 'object') return Object.keys(value as object).length === 0;
  return false;
}

/**
 * Expressed fields this restatement emptied. Never rewrites anything — replace
 * is the contract for what the input CAN say; this only makes the loss visible.
 */
function clearedByOmission(
  existing: Spec | null,
  next: Record<string, unknown>,
  expressed: readonly string[],
): string[] {
  if (!existing) return [];
  const stored = existing as Record<string, unknown>;
  const cleared: string[] = [];
  for (const field of expressed) {
    const before = stored[field];
    if (STORE_MANAGED_FIELDS.has(field) || ALWAYS_CARRIED_FIELDS.has(field)) continue;
    if (isEmptyValue(before) || !isEmptyValue(next[field])) continue;
    cleared.push(Array.isArray(before) ? `${field} (had ${before.length})` : field);
  }
  return cleared;
}

/** createdAt kept from the stored spec, updatedAt now, and the resolved status written. */
function stampLifecycle(candidate: Record<string, any>, existing: Spec | null, status: SpecStatus | undefined): void {
  const now = new Date().toISOString();
  candidate.createdAt = existing?.createdAt ?? now;
  candidate.updatedAt = now;
  if (status) candidate.status = status;
  else delete candidate.status;
}

/**
 * method_implementation.resolveLabels over every method of an implementation:
 * symbolic *Label references resolve to step numbers IN PLACE before the spec
 * is saved, and whatever does not resolve is answered so the whole write can
 * be refused.
 */
function resolveLabelsOf(kind: WritableSpecKind, candidate: Record<string, any>): string[] {
  if (kind !== 'implementation') return [];
  const methods = (candidate.methods ?? []) as { name: string; narrative?: Record<string, any>[] }[];
  return methods.flatMap((m) => resolveNarrativeLabels(m.name, m.narrative ?? []));
}

/** Named members present before and absent now — methods dropped by a restatement. */
function removedByName(
  before: ReadonlyArray<{ name: string }> | undefined,
  after: ReadonlyArray<{ name: string }> | undefined,
): string[] {
  if (!before?.length) return [];
  const kept = new Set((after ?? []).map((m) => m.name));
  return before.map((m) => m.name).filter((n) => !kept.has(n));
}

/**
 * The re-authoring notices, in the order a reader wants them: what happened,
 * what survived, what was deleted, what was emptied.
 */
function rewriteNotices(
  kind: WritableSpecKind,
  existing: Spec,
  candidate: Record<string, any>,
  carried: string[],
  cleared: string[],
): string[] {
  const named = kind === 'system' ? (existing as SystemSpec).name : String(candidate.id);
  const notices = [`${REWRITE_LABEL[kind]} "${named}" already existed — re-authored in place; this input REPLACES what it expresses.`];
  if (carried.length) notices.push(`Carried forward (not expressible through this tool): ${carried.join(', ')}.`);
  const removal = removalNotice(kind, existing, candidate);
  if (removal) notices.push(removal);
  if (cleared.length) {
    notices.push(
      `CLEARED by omission: ${cleared.join(', ')} — the argument was not repeated, so the previous value is gone. `
      + 'Use sdd_update_spec if you meant to leave it untouched.',
    );
  }
  return notices;
}

/** The members a restatement removed, as the one notice that names them — or none. */
function removalNotice(kind: WritableSpecKind, existing: Spec, candidate: Record<string, any>): string | undefined {
  const before = existing as { methods?: { name: string }[]; fields?: { name: string }[] };
  let removed: string[] = [];
  let noun = 'method';
  let suffix = '';
  if (kind === 'interface' || kind === 'implementation') {
    removed = removedByName(before.methods, candidate.methods);
    suffix = kind === 'interface' ? ' (endpoint bindings included)' : ' (L5 narratives included)';
  } else if (kind === 'type') {
    removed = [
      ...removedByName(before.fields, candidate.fields).map((n) => `field ${n}`),
      ...removedByName(before.methods, candidate.methods).map((n) => `method ${n}`),
    ];
    noun = 'member';
  }
  if (!removed.length) return undefined;
  return `REMOVED by this restatement: ${removed.length === 1 ? noun : `${noun}s`} ${removed.map((n) => `"${n}"`).join(', ')}`
    + `${suffix} — absent from the input, so no longer in the spec. `
    + 'Restate them to keep them, or use sdd_update_spec to edit one member at a time.';
}

/** The canonical schema a method of each kind is stored through — what "unchanged" is judged in. */
const METHOD_SCHEMA = {
  interface: MethodSignatureSchema,
  implementation: MethodImplementationSchema,
  type: TypeMethodSchema,
} as const;

/**
 * The methods the candidate changes or removes against the stored spec — the
 * subject of the tests-to-revisit search. A candidate method is read through the
 * same schema the stored one was, so a restatement that says the same thing in
 * a different shape (a key left undefined, a default spelled out) is no change.
 */
function changedMethodsOf(kind: WritableSpecKind, existing: Spec | null, candidate: Record<string, any>): string[] {
  if (!existing || !(kind in METHOD_SCHEMA)) return [];
  const schema = METHOD_SCHEMA[kind as keyof typeof METHOD_SCHEMA];
  const stored = ((existing as { methods?: { name: string }[] }).methods ?? []);
  const next = (candidate.methods ?? []) as { name: string }[];
  return stored
    .filter((method) => {
      const restated = next.find((m) => m.name === method.name);
      if (!restated) return true;
      const parsed = schema.safeParse(restated);
      return !parsed.success || canonical(parsed.data) !== canonical(method);
    })
    .map((method) => method.name);
}

/** A value as a key-sorted string with undefined dropped — equality that ignores spelling. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => a.localeCompare(b)))
    : v));
}

/**
 * The effects in force a write of a contract moved without stating them, one
 * notice each: the contract as it stood before the write against the one read
 * back where the write was made, both as the loader resolves them. A write
 * decides nothing about an effect a method only inherits, so its author is told
 * what became of it. A method only one of the two holds is not compared, and
 * neither is one the write gives an effect (`given`: the methods it states).
 */
function movedEffects(before: Spec | null, after: Spec | null, given: ReadonlyArray<Record<string, unknown>>): string[] {
  const contract = (before as InterfaceSpec | null)?.id;
  const stated = new Set(given.filter((m) => m.effect !== undefined && m.effect !== null).map((m) => m.name));
  const now = new Map(((after as InterfaceSpec | null)?.methods ?? []).map((m) => [m.name, m.effect] as const));
  const said = (effect: string | undefined): string => (effect === undefined ? 'no effect in force' : `\`${effect}\``);
  return ((before as InterfaceSpec | null)?.methods ?? []).flatMap(({ name, effect }) => {
    if (!now.has(name) || now.get(name) === effect || stated.has(name)) return [];
    const advice = effect === undefined
      ? 'State `effect` on the method where another one should hold.'
      : `To keep it, state \`effect: ${effect}\` on the method.`;
    return [`The effect of ${contract}.${name} moves from ${said(effect)} to ${said(now.get(name))}, which this write does not state. ${advice}`];
  });
}

/** What a dry run says of a contract's effects when its rehearsal failed: nothing was read back to compare. */
const EFFECTS_NOT_COMPARED = 'The rehearsal of this write failed, so the effects in force before and after it were not compared.';

/**
 * Write a whole spec as a create tool states it, at any level, through the gate
 * (authoring_orchestrator.writeSpec; the portal method is this same function).
 *
 * On an existing id it re-authors in place: what the input expresses is
 * replaced, what it cannot express is carried and named, what an omission
 * cleared and a restatement removed is named, and the stored status is never
 * lowered. A refused status, a missing parent, an unresolved label or an
 * intrinsic error throws before anything touches disk. The receipt carries the
 * tests a changed or removed method invalidated — a contract redefined through
 * a create invalidates its tests exactly as the same change through a delta.
 */
export function writeSpec(restatement: SpecRestatement): SpecWriteReceipt {
  // Step 1: the settings a component is judged with, and the test roots.
  const bound = candidateOptions();
  const id = restatement.kind === 'system' ? 'system' : (restatement.spec as { id: string }).id;
  const parentRef = restatementParent(restatement);
  // Steps 2-4: a spec, or a parent, of another project is that project's to write.
  const localOf = (ref: string): string => (ref.includes('::') ? ref.slice(ref.lastIndexOf('::') + 2) : ref);
  const namedParent = parentRef && typeof parentRef.id === 'string' && parentRef.kind !== 'system' ? { kind: parentRef.kind, id: parentRef.id } : null;
  const call = `${CREATE_TOOL[restatement.kind]} ${localOf(id)}${namedParent ? ` (${namedParent.kind} ${localOf(namedParent.id)})` : ''}`;
  const foreign = crossProjectWriteRefusal([{ kind: restatement.kind, id }, ...(namedParent ? [namedParent] : [])], CREATE_TOOL[restatement.kind], call);
  if (foreign !== undefined) throw new Error(foreign);
  // ...and every name it turns into a path is an id, before any path is built.
  const pathNames = pathBoundNames(restatement, id, parentRef);
  const notAnId = pathNames.find((n) => idPathProblem(n.value) !== null);
  // ...and a component's or subsystem's group is one the tree holds, of the right kind and home.
  if (!notAnId) refuseGroupMembership(restatement.kind, restatement.spec, (loadSpec(restatement.kind, id) as { group?: string } | null)?.group);
  // ...and a group's own id is no folder name the spec tree reserves: its folder would collide with one.
  if (!notAnId && restatement.kind === 'group' && RESERVED_GROUP_IDS.has(localOf(id).toLowerCase())) {
    throw new Error(`invalid-name: group "${localOf(id)}" is a folder name the spec tree reserves (${[...RESERVED_GROUP_IDS].join(', ')}), and its folder would collide with it — choose another id. Nothing was written.`);
  }
  if (notAnId) {
    throw new Error(
      `not-an-id: the ${notAnId.what} "${notAnId.value}" cannot name a spec — ${idPathProblem(notAnId.value)}. `
      + 'A spec id, and the subsystem, component or contract a spec is written under, become folder and file names: '
      + 'each is a plain id (letters, digits, "-" and "_", qualified by "::"), never a path. Nothing was written.',
    );
  }
  // Step 5: the parent the restatement cannot be written without — one the
  // bound project does not hold is refused with the boundary's sentence:
  // another project's when only a member holds that bare id, else missing.
  const parent = parentRef ? loadSpec(parentRef.kind, parentRef.id) : null;
  if (namedParent && !parent) {
    const absent = crossProjectWriteRefusal([namedParent], CREATE_TOOL[restatement.kind], call, true);
    if (absent !== undefined) throw new Error(absent);
  }
  // Step 6: the spec this restatement re-authors, if one holds the id.
  const existing = loadSpec(restatement.kind, id);
  // Steps 7-9: an id given to a NEW spec must not be one a renamed spec of
  // its kind retired (spec_index.retiredBy; a type within its owner).
  if (!existing && TRACED_KINDS.has(restatement.kind)) {
    const spec = restatement.spec as { id: string; subsystem?: string };
    const key = restatement.kind === 'type' ? qualifiedTypeId(spec) : spec.id;
    const holder = specIndexRetiredBy(scanAllSpecs({ memberDepth: 0 }), restatement.kind, key);
    if (holder) {
      throw new Error(
        `id-retired: ${restatement.kind} "${spec.id}" is listed in the previousIds of "${holder}", which was renamed from it. `
        + 'Left alone, a consumer holding the old key would read the new spec as the renamed one. Unsetting the holder\'s previousIds '
        + '(sdd_update_spec with {"unset": ["previousIds"]}) releases the id, at the cost that such a consumer reads a delete and an add. Nothing was written.',
      );
    }
  }
  // Step 10: what the restatement becomes over it.
  const application = applyRestatement(restatement, existing, parent as SystemSpec | SubsystemSpec | ComponentSpec | InterfaceSpec | null);
  // Steps 11-12: a refusal stops the write before anything reaches disk.
  if (application.refusal !== undefined) throw new Error(application.refusal);
  // Steps 10-13: the method names each `alias::name` entry of an interface
  // candidate's `implements` declares, then the method, parameter and field
  // names the candidate introduces.
  const points = restatement.kind === 'interface'
    ? extensionPointsOf([(application.spec as { implements?: string | string[] }).implements, (existing as { implements?: string | string[] } | null)?.implements])
    : undefined;
  const names = introducedNameProblems(restatement.kind, application.spec, existing, points);
  if (names.length) throw new Error(nameRefusal(restatement.kind, id, names));
  // ...and the legacy mount form, before anything is judged or written.
  refuseMountForm(restatement.kind, application.spec);
  // A group's parent, home and loop, judged against the groups of the tree.
  refuseGroupPlacement(restatement.kind, application.spec);
  // Steps 13-14: the intrinsic judgement, for the one kind judged at the boundary.
  const intrinsic = restatement.kind === 'component' ? judgeComponent(application.spec as ComponentSpec, bound) : { warnings: [], notices: [] };
  // Step 14: the doctrine edges, boundary edges and route collisions it introduces in its tree.
  const inTree = judgeInTree(restatement.kind, application.spec as ComponentSpec | InterfaceSpec, bound);
  const gateWarnings = [...intrinsic.warnings, ...inTree.warnings];
  const gateNotices = [...intrinsic.notices, ...inTree.notices];
  // Steps 15-17: a re-authored contract dropping methods takes their
  // implementation entries with it, and is refused while others name one.
  let cascade: MethodCascade[] = [];
  if (restatement.kind === 'interface' && existing) {
    const dropped = removedByName((existing as InterfaceSpec).methods, (application.spec as InterfaceSpec).methods);
    if (dropped.length > 0) {
      const removal = methodRemoval(scanAllSpecs({ memberDepth: 0 }), id, (application.spec as InterfaceSpec).component, dropped);
      if (removal.references.length > 0) throw new Error(methodReferencedRefusal(id, removal.referenced, removal.references));
      cascade = removal.cascade;
    }
  }
  // Steps 19-27: a dry run, and a write touching an abstraction (its findings land on
  // specs it does not name), is rehearsed on a copy; reported, never refusing.
  const rehearsal = restatement.dryRun || touchesAbstraction(restatement.kind, existing, application.spec)
    ? rehearseWrite(['error', 'warning'], bound, () => {
      persistCandidate(restatement.kind, application.spec);
      // Step 25: a contract read back from the copy, as the write leaves it.
      return restatement.kind === 'interface' ? loadSpec(restatement.kind, id) : null;
    })
    : undefined;
  const findingsField = rehearsal?.ran
    ? { findings: rehearsal.added.map((f) => f.text), findingsChecked: true }
    : { findingsChecked: false };
  // Step 26: the callers of a contract method whose signature the restatement changes.
  const callers = restatement.kind === 'interface' && existing
    ? callersToReviewOf(existing as InterfaceSpec, application.spec as InterfaceSpec)
    : [];
  const callersField = callers.length > 0 ? { callersToReview: callers } : {};
  // Steps 19-20: the tests this write invalidates, each placed in its file.
  const testsToRevisit = testsInvalidatedBy(restatement.kind, id, application.changedMethods, [existing, application.spec], bound);
  const cascaded = cascade.map((c) => `${c.implementation}.${c.method}`);
  const name = (application.spec as { name: string }).name;
  const status = application.status ? { status: application.status } : {};
  // A re-authored contract names each effect in force the write moves without stating it.
  const reauthored = restatement.kind === 'interface' && existing !== null;
  const given = reauthored ? (restatement.spec as { methods?: Record<string, unknown>[] }).methods ?? [] : [];
  // Steps 20-21: a dry run answers the receipt the write would give.
  if (restatement.dryRun) {
    const compared = rehearsal?.ran ? movedEffects(existing as Spec | null, rehearsal.result ?? null, given) : [EFFECTS_NOT_COMPARED];
    return {
      kind: restatement.kind, id, name, replacedExisting: application.replacedExisting, ...status,
      notices: [...gateNotices, ...application.notices, ...cascadeNotices(cascade, true), ...(reauthored ? compared : [])],
      warnings: gateWarnings,
      respellings: application.respellings, testsToRevisit, ...(cascaded.length > 0 ? { cascaded } : {}), ...callersField, ...findingsField, dryRun: true,
    };
  }
  // Step 22: to disk.
  const persisted = persistCandidate(restatement.kind, application.spec);
  // Step 23: the dropped methods' implementation entries go with them.
  for (const [implementation, methods] of groupCascade(cascade)) {
    updateSpec('implementation', implementation, { methods: methods.map((m) => ({ name: m, action: 'delete' })) });
  }
  // Step 36: a re-authored contract read back from the tree, for the effects the write moved.
  const effects = reauthored ? movedEffects(existing as Spec | null, loadSpec(restatement.kind, id), given) : [];
  // Step 37: the receipt.
  return {
    kind: restatement.kind, id, name, replacedExisting: application.replacedExisting, ...status,
    notices: [...gateNotices, ...persisted.notices, ...application.notices, ...cascadeNotices(cascade, false), ...effects],
    warnings: gateWarnings,
    respellings: application.respellings, testsToRevisit, ...(cascaded.length > 0 ? { cascaded } : {}), ...callersField, ...findingsField,
  };
}

/** One `::`-segment of a name a write turns into a path. */
const ID_SEGMENT = /^[A-Za-z0-9_-]+$/;

/**
 * Why a name cannot become a folder or file name, or null: a path separator,
 * a `.` or `..` segment, or any character outside letters, digits, `-` and `_`
 * in one of its `::`-segments.
 */
function idPathProblem(value: string): string | null {
  const segments = value.split('::');
  const named = value.startsWith('::') ? segments.slice(1) : segments;
  const bad = named.find((s) => !ID_SEGMENT.test(s));
  if (bad === undefined) return null;
  if (/[\\/]/.test(bad)) return `"${bad}" holds a path separator`;
  if (bad.includes('.')) return `"${bad}" holds a dot`;
  return bad === '' ? 'it has an empty segment' : `"${bad}" holds a character outside letters, digits, "-" and "_"`;
}

/** Every name a restatement turns into a path: its own id, the parent it is written under, a type's group. */
function pathBoundNames(restatement: SpecRestatement, id: string, parentRef: SpecParent | null): { what: string; value: string }[] {
  const out: { what: string; value: string }[] = [];
  if (restatement.kind !== 'system' && typeof id === 'string') out.push({ what: `${restatement.kind} id`, value: id });
  if (parentRef && typeof parentRef.id === 'string' && parentRef.kind !== 'system') out.push({ what: `${parentRef.kind} it is written under`, value: parentRef.id });
  const group = (restatement.spec as { group?: unknown }).group;
  if ((restatement.kind === 'type' || restatement.kind === 'component' || restatement.kind === 'subsystem') && typeof group === 'string' && group !== '') {
    out.push({ what: `${restatement.kind} group`, value: group });
  }
  return out;
}

/**
 * writeSpec step 3 and the update gate: the group a component or subsystem
 * names must be one the tree holds, holding the kind (components for a
 * component, subsystems for a subsystem) and, for a component, homed in the
 * component's own subsystem. Refused before any path is built; a group the
 * stored spec already named and the delta leaves alone is not judged, so a
 * spec naming a missing group stays repairable.
 */
/** Folder names the spec tree reserves, which a group's folder would collide with (compared without case). */
const RESERVED_GROUP_IDS: ReadonlySet<string> = new Set(['types', 'components', 'interfaces', 'implementations', 'subsystems']);

function refuseGroupMembership(kind: WritableSpecKind, spec: unknown, storedGroup?: string): void {
  if (kind !== 'component' && kind !== 'subsystem') return;
  const member = spec as { id?: string; group?: string; subsystem?: string };
  if (member.group === undefined || member.group === '' || member.group === storedGroup) return;
  const holds = kind === 'component' ? 'components' : 'subsystems';
  const group = scanAllSpecs({ memberDepth: 0 }).groups.find((g) => g.id === member.group);
  const head = `${kind} "${member.id}" names the group "${member.group}"`;
  if (!group) throw new Error(`unknown-group: ${head}, which no group declares — define it first (sdd_add_group), or omit group. Nothing was written.`);
  if ((group.holds ?? 'types') !== holds) {
    throw new Error(`group-holds-mismatch: ${head}, which holds ${group.holds ?? 'types'}, not ${holds} — name a group holding ${holds}. Nothing was written.`);
  }
  if (kind === 'component' && (group.subsystem ?? '') !== (member.subsystem ?? '')) {
    throw new Error(`group-holds-mismatch: ${head}, which is homed in ${group.subsystem ? `subsystem "${group.subsystem}"` : 'the system'}, not in the component's subsystem "${member.subsystem}" — a components group is homed in one subsystem. Nothing was written.`);
  }
  if (kind === 'subsystem' && group.subsystem !== undefined && group.subsystem !== '') {
    throw new Error(`group-holds-mismatch: ${head}, which is homed in subsystem "${group.subsystem}" — a subsystems group is homed at the system. Nothing was written.`);
  }
}

/** The create tool each kind is written by: the call a project-boundary refusal names. */
const CREATE_TOOL: Record<WritableSpecKind, string> = {
  system: 'sdd_initialize_system',
  subsystem: 'sdd_add_subsystem',
  component: 'sdd_add_component',
  interface: 'sdd_define_interface',
  implementation: 'sdd_write_narrative',
  type: 'sdd_add_type',
  group: 'sdd_add_group',
};

/** One implementation method entry a contract method's removal takes with it. */
interface MethodCascade {
  implementation: string;
  method: string;
}

/** What removing contract methods takes with it, and what still names them. */
interface MethodRemoval {
  /** The removed methods no other contract of the component still declares: what references and exports lose. */
  referenced: string[];
  /** Every reference a spec that stays holds to one of them (spec_index.methodReferencesTo). */
  references: SpecReference[];
  /** The implementation entries realizing a removed method on this contract: they go with it. */
  cascade: MethodCascade[];
}

/**
 * The removal of `removed` from contract `contract` of `component`, read in
 * the index: the implementation entries realizing them go with them (a
 * narrative means nothing without its contract method), so a reference from
 * inside one of those entries is no reference left behind; a method another
 * contract of the component still declares is no removal to its callers.
 */
function methodRemoval(index: SpecIndex, contract: string, component: string, removed: string[]): MethodRemoval {
  const realizing = index.implementations.filter((impl) => impl.contract === contract);
  const stillDeclared = (m: string): boolean => index.interfaces.some((i) => i.component === component && i.id !== contract && i.methods.some((x) => x.name === m));
  const referenced = removed.filter((m) => !stillDeclared(m));
  const inside = (r: SpecReference): boolean => r.kind === 'implementation' && realizing.some((impl) => impl.id === r.id)
    && removed.some((m) => r.position === `methods.${m}` || r.position.startsWith(`methods.${m}.`));
  const references = referenced.length === 0 ? [] : specIndexMethodReferences(index, component, referenced).filter((r) => !inside(r));
  const cascade = realizing.flatMap((impl) => removed
    .filter((m) => impl.methods.some((x) => x.name === m))
    .map((m) => ({ implementation: impl.id, method: m })));
  return { referenced, references, cascade };
}

/** The refusal of a method removal that would leave references dangling: every one, and the way on. */
function methodReferencedRefusal(contract: string, removed: string[], references: SpecReference[]): string {
  return `Refusing to remove ${removed.length === 1 ? 'method' : 'methods'} ${removed.map((m) => `"${m}"`).join(', ')} from contract "${contract}": `
    + `specs that stay still hold ${references.length === 1 ? 'a reference' : `${references.length} references`} to ${removed.length === 1 ? 'it' : 'them'} — the invalid method references validate would report:\n`
    + `${references.map((r) => `- ${r.kind} "${r.id}" (${r.position}) -> ${r.target.kind} "${r.target.id}"`).join('\n')}\n`
    + 'Edit those specs first — retarget or remove each call. Nothing was written.';
}

/** The cascade grouped by implementation, in the order it was planned. */
function groupCascade(cascade: MethodCascade[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const c of cascade) out.set(c.implementation, [...(out.get(c.implementation) ?? []), c.method]);
  return out;
}

/** One notice naming what a contract method's removal took (or, on a dry run, would take) with it. */
function cascadeNotices(cascade: MethodCascade[], dryRun: boolean): string[] {
  if (cascade.length === 0) return [];
  return [`Cascaded: ${dryRun ? 'would remove' : 'removed'} the implementation ${cascade.length === 1 ? 'entry' : 'entries'} ${cascade.map((c) => `"${c.implementation}.${c.method}"`).join(', ')} with ${cascade.length === 1 ? 'its' : 'their'} contract method — a narrative realizes its contract method and means nothing without it.`];
}

/**
 * Judge a component candidate — the spec that will actually be written, carried
 * fields included, so retyping a Portal carries its auth into the judgement
 * instead of letting it vanish unseen. Throws the formatted refusal on an error;
 * answers the warnings as notices.
 */
function judgeComponent(candidate: ComponentSpec, options: { rules?: RulesConfig; projectType?: string }): { warnings: string[]; notices: string[] } {
  const verdict = validateComponentCandidate(candidate, options);
  if (verdict.errors.length) throw new Error(formatCandidateRefusal(verdict));
  return noticesFrom(verdict);
}

/**
 * The in-tree judgement of a component or contract about to be written: the
 * doctrine edges and route collisions it would introduce. An error refuses
 * the write — the same codes and messages validate gives, before anything
 * reaches disk, exactly as an intrinsic error is refused — and a code the
 * project tuned down comes back as notices. Any other kind is not judged.
 */
function judgeInTree(kind: WritableSpecKind, candidate: ComponentSpec | InterfaceSpec, options: { rules?: RulesConfig; projectType?: string }): { warnings: string[]; notices: string[] } {
  const verdict = introducedFindings(kind, candidate, options);
  if (verdict.errors.length) {
    throw new Error(
      `Refused: writing ${kind} "${candidate.id}" would introduce ${verdict.errors.length === 1 ? 'an error' : `${verdict.errors.length} errors`} validate reports — `
      + 'an edge whose two blocks forbid it, or a route another method already binds:\n'
      + `${verdict.errors.map((e) => `- ${e.code}: ${e.message}`).join('\n')}\n\n`
      + 'Nothing was written. Route the dependency the way the message names, or bind the method to a route of its own.',
    );
  }
  return noticesFrom(verdict);
}

/**
 * Persist the candidate through the store — refusing, before anything reaches
 * disk, a subsystem that names a projectPath: that is the legacy mount form,
 * and a member is declared in project.yaml `members` instead.
 */
function persistCandidate(kind: WritableSpecKind, spec: Spec): { notices: string[] } {
  refuseMountForm(kind, spec);
  // Step 15: the store's write, collecting its placement notices.
  return { notices: saveSpec(kind, spec) };
}

/** Refuse, before anything reaches disk, a subsystem that names a projectPath: the legacy mount form. */
function refuseMountForm(kind: WritableSpecKind, spec: Spec): void {
  // Step 13: a subsystem naming a projectPath is a member declaration, not a subsystem.
  const projectPath = kind === 'subsystem' ? (spec as SubsystemSpec).projectPath : undefined;
  if (projectPath !== undefined && projectPath.trim() !== '') {
    // Step 14: refuse, naming the subsystem and the replacement.
    const id = (spec as SubsystemSpec).id;
    throw new Error(
      `mount form refused: subsystem "${id}" names a projectPath ("${projectPath}"), which is the legacy L1 mount form — `
      + 'wairon never writes it. A member project is declared in project.yaml `members`: use sdd_add_member '
      + `(or \`wairon member add ${id} ${projectPath}\`), which scaffolds the member project and declares it.`,
    );
  }
}

/**
 * The tests that encode the named methods, when the project declares test roots.
 * Each method is searched by the code name and in the file that realize it
 * (searchedMethods), so a test importing a same-named function from another
 * module is not one of its tests (F75).
 */
function testsInvalidatedBy(
  kind: WritableSpecKind,
  id: string,
  methods: string[],
  specs: (Spec | null)[],
  options: { rules?: RulesConfig },
  written: Record<string, any>[] = [],
): TestsToRevisit[] {
  return testsSearchedFor([testSearchOf(kind, id, methods, specs, written)], options);
}

/** One spec's share of a test search: its methods as searchedMethods reads them, and each one's siblings by stored name. */
interface TestSearch {
  methods: SearchedMethod[];
  siblings: Map<string, Set<string>>;
}

/** The test search for the named methods of one spec (searchedMethods), with their siblings (siblingNamesOfSpec). */
function testSearchOf(kind: WritableSpecKind, id: string, methods: string[], specs: (Spec | null)[], written: Record<string, any>[] = []): TestSearch {
  return { methods: searchedMethods(kind, id, methods, specs, written), siblings: siblingNamesOfSpec(kind, id, methods, specs) };
}

/**
 * The tests that encode the methods of every given search, in ONE search:
 * siblingNames keyed by stored name, and where methods of several contracts
 * or types share a stored name, the intersection of their sibling sets under
 * that key, so no owner's sibling drops another owner's name.
 */
function testsSearchedFor(searches: TestSearch[], options: { rules?: RulesConfig }): TestsToRevisit[] {
  const testRoots = options.rules?.conformance?.testRoots ?? [];
  const methods = searches.flatMap((s) => s.methods);
  if (methods.length === 0 || testRoots.length === 0) return [];
  const siblingNames = new Map<string, Set<string>>();
  for (const search of searches) {
    for (const [name, set] of search.siblings) {
      const held = siblingNames.get(name);
      siblingNames.set(name, held ? new Set([...held].filter((n) => set.has(n))) : new Set(set));
    }
  }
  const found = findTestsReferencing(methods, getProjectRoot(), testRoots, siblingNames);
  return withoutSpecCode(found, specCodeFiles());
}

/**
 * Each named method's siblings, keyed by its stored name, by the one set rule
 * (naming_rule_config.methodCodeNames siblingNames): the same-file siblings of
 * its contract (or type), each realization read on its own — for a contract,
 * one set per implementation realizing it, intersected under the shared key;
 * for an implementation, its own rows over its contract's methods; for a type,
 * its own methods. The contract is read from the latest of the given specs
 * that holds methods (what the write holds); an implementation's or a type's
 * rows are the latest spec's followed by the stored one's, the first row per
 * name winning — so a merged row wins, and a row the write removed or moved
 * is still placed in the file the stored spec named.
 */
function siblingNamesOfSpec(kind: WritableSpecKind, id: string, names: string[], specs: (Spec | null)[]): Map<string, Set<string>> {
  type Named = { name: string; symbol?: string; sourcePath?: string };
  type Held = { methods: Named[]; contract?: string; sourcePath?: string };
  const holding = specs.filter((spec) => Array.isArray((spec as { methods?: unknown } | null)?.methods)) as unknown as Held[];
  const latest = holding[holding.length - 1];
  const stored = holding[0];
  const rows: Named[] = latest ? [...latest.methods, ...(stored?.methods ?? [])] : [];
  let contract: Named[] | undefined;
  let realizations: { methods: Named[]; sourcePath?: string }[] = [];
  if (kind === 'interface') {
    contract = latest?.methods;
    realizations = loadImplementationSpecs().filter((impl) => impl.contract === id);
  } else if (kind === 'implementation') {
    const contractId = latest?.contract;
    contract = contractId ? (loadSpec('interface', contractId) as { methods?: Named[] } | null)?.methods : undefined;
    realizations = latest ? [{ methods: rows, sourcePath: latest.sourcePath }] : [];
  } else if (kind === 'type') {
    contract = latest?.methods;
    realizations = latest ? [{ methods: rows, sourcePath: latest.sourcePath }] : [];
  }
  const out = new Map<string, Set<string>>();
  if (!contract) return out;
  // One index per realization: every named method's set from one pass.
  const indexes = (realizations.length > 0 ? realizations : [{ methods: [] as Named[] }])
    .map((r) => siblingIndex(contract, r.methods, { defaultFile: r.sourcePath }));
  for (const name of names) {
    const sets = indexes.map((index) => index.of(name));
    out.set(name, sets.reduce((held, set) => new Set([...held].filter((n) => set.has(n)))));
  }
  return out;
}

/** Every file a spec names as code: an implementation's, a method's or a type's sourcePath. */
function specCodeFiles(): string[] {
  const index = scanAllSpecs({ memberDepth: 0 });
  const holders = [...index.implementations, ...index.types];
  return holders.flatMap((h) => [h.sourcePath, ...(h.methods ?? []).map((m) => (m as { sourcePath?: string }).sourcePath)])
    .filter((p): p is string => typeof p === 'string' && p !== '');
}

/**
 * The tests with every file a spec names as code taken out of both lists: a
 * file that is the design's own code is never a test, even when a declared
 * test root overlaps the source. An entry left with no file is dropped.
 */
export function withoutSpecCode(found: TestsToRevisit[], codeFiles: readonly string[]): TestsToRevisit[] {
  if (codeFiles.length === 0) return found;
  const root = getProjectRoot();
  const code = new Set(codeFiles.map((p) => path.resolve(root, p)));
  const isCode = (file: string): boolean => code.has(path.resolve(root, file));
  return found
    .map((t) => ({ ...t, imported: t.imported.filter((f) => !isCode(f)), mentioned: t.mentioned.filter((f) => !isCode(f)) }))
    .filter((t) => t.imported.length > 0 || t.mentioned.length > 0 || t.indiscriminate);
}

/**
 * One entry per method and symbol: a method a deletion takes from a contract
 * and its implementation together is listed once, with the files of both.
 */
export function eachMethodOnce(entries: TestsToRevisit[]): TestsToRevisit[] {
  const merged = new Map<string, TestsToRevisit>();
  for (const e of entries) {
    const key = `${e.method}\0${e.symbol}`;
    const held = merged.get(key);
    if (!held) { merged.set(key, { ...e, imported: [...e.imported], mentioned: [...e.mentioned] }); continue; }
    held.imported = [...new Set([...held.imported, ...e.imported])];
    held.mentioned = [...new Set([...held.mentioned, ...e.mentioned])].filter((f) => !held.imported.includes(f));
    held.indiscriminate = held.indiscriminate || e.indiscriminate;
  }
  return [...merged.values()];
}

/** A spec's methods as the search reads them — every kind that has any names them the same way. */
type SearchedMethod = Pick<MethodImplementation, 'name' | 'symbol' | 'sourcePath'>;

/**
 * Each method as the test search needs it: the code name it is realized under
 * and the file realizing it. For an implementation or a type, the method's own
 * entry in the given specs — the stored one before the restated one — its
 * `symbol`, and its own sourcePath, else the spec's. For a contract, every
 * implementation realizing it that carries the method, each with the symbol
 * and file it realizes the method under, since a contract method's tests
 * import the realization. A code name the write itself states (a delta's
 * `symbol`) wins. A method no spec places in a file is searched by name alone,
 * exactly as every method was before the search learned modules.
 */
function searchedMethods(
  kind: WritableSpecKind,
  id: string,
  names: string[],
  specs: (Spec | null)[],
  written: Record<string, any>[],
): SearchedMethod[] {
  const stated = (name: string): string | undefined => written.find((m) => m?.name === name)?.symbol;
  if (kind === 'interface') {
    const realizations = loadImplementationSpecs().filter((impl) => impl.contract === id);
    return names.flatMap((name) => {
      const found: SearchedMethod[] = realizations.flatMap((impl) => impl.methods
        .filter((m) => m.name === name)
        .map((m) => ({ name, symbol: stated(name) ?? m.symbol, sourcePath: m.sourcePath ?? impl.sourcePath })));
      return found.length > 0 ? found : [{ name, symbol: stated(name) }];
    });
  }
  return names.map((name) => {
    const holders = specs
      .map((spec) => {
        const holder = spec as { sourcePath?: string; methods?: { name: string; symbol?: string; sourcePath?: string }[] } | null;
        const method = holder?.methods?.find((m) => m.name === name);
        return method ? { method, file: method.sourcePath ?? holder?.sourcePath } : null;
      })
      .filter((h): h is NonNullable<typeof h> => h !== null);
    const symbol = stated(name) ?? holders.map((h) => h.method.symbol).find((s) => s !== undefined);
    // A method no given spec holds yet (a delta adding it) is realized in the
    // spec's own default file, when the spec names one.
    const sourcePath = holders.map((h) => h.file).find((f) => f !== undefined)
      ?? specs.map((spec) => (spec as { sourcePath?: string } | null)?.sourcePath).find((f) => f !== undefined);
    return { name, symbol, sourcePath };
  });
}

/**
 * Delete one spec of the named kind together with everything it contains, and
 * report what went (authoring_orchestrator.deleteSpec; the portal method is
 * this same function).
 *
 * Deleting only the addressed document left a subsystem's components, a
 * component's contract, implementation and owned members, orphaned under a
 * container that no longer existed, and answered "Successfully deleted". A
 * container's content means nothing without it, so the deletion takes its
 * subtree (spec_index.subtreeOf). A spec OUTSIDE that set still referencing
 * it is an invalid reference the deletion itself would introduce — an error
 * validate reports — so the deletion is refused, naming each one, exactly as
 * the gate refuses every other write that introduces an error; `force`
 * deletes anyway and answers the references it left, for a staged teardown.
 * `dryRun` answers the same plan and removes nothing. The tests a removed
 * method encodes are found first, while the implementations placing them
 * still exist. The L0 cannot be deleted.
 */
export function deleteSpec(kind: WritableSpecKind, id: string, dryRun?: boolean, force?: boolean): SpecDeletion {
  // Steps 1-3: a spec of another project is deleted from that project's own
  // root — refused for a dry run exactly as for the deletion.
  const foreign = crossProjectWriteRefusal([{ kind, id }], 'sdd_delete_spec');
  if (foreign !== undefined) throw new Error(foreign);
  // Steps 2-3: the L0 is the root every other spec hangs from.
  if (kind === 'system') {
    throw new Error('Refusing to delete the L0 System spec: it is the root every other spec hangs from, and is never deleted. Nothing was deleted.');
  }
  // Steps 4-6: a qualified id keeps the single-document delete: its subtree is not this project's to plan.
  if (kind !== 'type' && id.includes('::')) {
    // A dry run is refused by the core as the deletion would be.
    const deleted = coreDeleteSpec(kind, id, dryRun);
    if (!deleted && loadSpec(kind, id) === null) throw new Error(crossProjectWriteRefusal([{ kind, id }], 'sdd_delete_spec', undefined, true) ?? missingRefusal(kind, id, scanAllSpecs({ memberDepth: 0 }), undefined));
    return { kind, id, deleted: deleted && !dryRun, dryRun: dryRun === true, removed: [{ kind, id }], references: [], testsToRevisit: [], published: [], findingsChecked: false };
  }
  // Step 4: the settings the rehearsal is judged with, and the test roots the report searches.
  const bound = candidateOptions();
  // Steps 5-6: the bound tree's own specs, and the L0 whose export table may name them.
  const index = scanAllSpecs({ memberDepth: 0 });
  const system = loadSpec('system', 'system') as SystemSpec | null;
  // Steps 10-12: what the deletion takes; an id nothing holds is refused with what it might have meant.
  const removed = specIndexSubtreeOf(index, kind, id);
  if (removed.length === 0) {
    // Another project's when only a member holds that bare id; else missing, with what it might have meant.
    const absent = crossProjectWriteRefusal([{ kind, id }], 'sdd_delete_spec', undefined, true);
    throw new Error(absent !== undefined && !absent.startsWith('spec-missing:') ? absent : missingRefusal(kind, id, index, absent));
  }
  // Step 13 (spec step 10): what stays behind still naming it. An `owns` entry
  // naming a removed component is set apart as released: the deletion drops it
  // from its owner, so it neither dangles nor refuses.
  const allReferences = specIndexReferencesTo(index, removed, system);
  const isRelease = (r: SpecReference): boolean => r.kind === 'component' && r.position === 'owns' && r.target.kind === 'component';
  const released = allReferences.filter(isRelease);
  const references = allReferences.filter((r) => !isRelease(r));
  /** Drop each released entry from its owner (a no-op for an owner that no longer lists it). */
  const dropReleased = (dry?: boolean): void => {
    const byOwner = new Map<string, Set<string>>();
    for (const r of released) {
      if (!byOwner.has(r.id)) byOwner.set(r.id, new Set());
      byOwner.get(r.id)!.add(r.target.id);
    }
    for (const [owner, members] of byOwner) {
      const stored = loadSpec('component', owner) as ComponentSpec | null;
      // A plain-value list in a delta appends and keeps: each released entry is removed by name.
      const dropped = (stored?.owns ?? []).filter((m) => members.has(m));
      if (stored && dropped.length > 0) updateSpec('component', owner, { owns: dropped.map((value) => ({ value, action: 'delete' })) }, undefined, dry);
    }
  };
  const releasedField = released.length > 0 ? { released } : {};
  // Steps 11-12: what the core refuses (a part read from git, a hosted request's
  // reach) is refused here, for a dry run as for the deletion, before anything is
  // rehearsed or removed.
  for (const ref of removed) coreDeleteSpec(ref.kind as WritableSpecKind, ref.id, true);
  dropReleased(true);
  // Step 14: every public name a consumer reaches what goes through, read before anything goes.
  const published = publishedUsesOf(removed, []);
  // Steps 15-17: the tests the removed methods encode, found while their realizations still exist.
  // One search over every removed method: a stored name several removed
  // contracts or types share keys the intersection of their sibling sets.
  let tookMethods = false;
  const testsToRevisit = eachMethodOnce(testsSearchedFor(removed.flatMap((ref) => {
    const spec = specOf(index, ref);
    const methods = ((spec as { methods?: { name: string }[] } | null)?.methods ?? []).map((m) => m.name);
    // A contract, implementation or type with no method left may still have a module tests import.
    if (ref.kind === 'interface' || ref.kind === 'implementation' || ref.kind === 'type') tookMethods = true;
    return ref.kind === 'interface' || ref.kind === 'implementation' || ref.kind === 'type'
      ? [testSearchOf(ref.kind, ref.id, methods, [spec as Spec | null])]
      : [];
  }), bound));
  // Steps 15-23: the deletion rehearsed on a copy — what it leaves that the tree does
  // not report now. One that fails names nothing and the deletion goes on.
  const rehearsal = rehearseWrite(['error', 'warning', 'notice'], bound, () => {
    for (const ref of removed) coreDeleteSpec(ref.kind as WritableSpecKind, ref.id);
    dropReleased();
  });
  const findingsField = rehearsal.ran
    ? { findings: rehearsal.added.map((f) => f.text), findingsChecked: true }
    : { findingsChecked: false };
  // Whether tests were searched: a project with no test roots searches none, so an empty list then is not "none found".
  const searched = tookMethods ? { testsSearched: (bound.rules?.conformance?.testRoots ?? []).length > 0 } : {};
  // Steps 25-26: the plan alone.
  if (dryRun) return { kind, id, deleted: false, dryRun: true, removed, references, testsToRevisit, published, ...findingsField, ...searched, ...releasedField };
  // Steps 27-28: references a deletion would leave dangling refuse it, unless forced.
  if (references.length > 0 && !force) throw new Error(referencedRefusal(kind, id, references));
  // Innermost first, so a container goes after its content.
  for (const ref of removed) coreDeleteSpec(ref.kind as WritableSpecKind, ref.id);
  dropReleased();
  return { kind, id, deleted: true, dryRun: false, removed, references, testsToRevisit, published, ...findingsField, ...searched, ...releasedField };
}

/**
 * The refusal of a deletion whose id no spec of the kind holds: the boundary's
 * shared missing sentence, then what the id might have meant — the kind of
 * spec that does hold it, the subsystem::id form of a type written with a dot,
 * and the ids the kind does hold.
 */
function missingRefusal(kind: WritableSpecKind, id: string, index: SpecIndex, sentence: string | undefined): string {
  const pools: Record<string, ReadonlyArray<{ id: string; subsystem?: string }>> = {
    subsystem: index.subsystems, component: index.components, interface: index.interfaces,
    implementation: index.implementations, type: index.types, group: index.groups,
  };
  const hints: string[] = [];
  const elsewhere = Object.keys(pools).filter((k) => k !== kind && pools[k].some((s) => s.id === id));
  if (elsewhere.length > 0) hints.push(`"${id}" is ${elsewhere.map((k) => `a ${k}`).join(' and ')} — pass kind "${elsewhere[0]}"`);
  const dot = id.lastIndexOf('.');
  if (kind === 'type' && dot > 0 && index.types.some((t) => t.id === id.slice(dot + 1))) {
    hints.push(`a type is addressed by its bare id, or as <subsystem>::<id> — "${id.slice(dot + 1)}" or "${id.slice(0, dot)}::${id.slice(dot + 1)}"`);
  }
  const known = pools[kind].map((s) => (kind === 'type' ? qualifiedTypeId(s as TypeSpec) : s.id)).sort();
  const listed = known.length === 0 ? `This project has no ${kind} at all.`
    : `Its ${kind}s: ${known.slice(0, 12).join(', ')}${known.length > 12 ? `, … (${known.length} in all)` : ''}.`;
  const missing = sentence ?? `spec-missing: this project has no ${kind} "${id}". Nothing was written.`;
  return `${missing}${hints.length > 0 ? ` ${hints.join('; ')}.` : ''} ${listed}`;
}

/** The stored spec a SpecRef names in the index; null when none does. */
function specOf(index: SpecIndex, ref: SpecRef): Spec | null {
  const pool: ReadonlyArray<{ id: string }> = ref.kind === 'subsystem' ? index.subsystems
    : ref.kind === 'component' ? index.components
      : ref.kind === 'interface' ? index.interfaces
        : ref.kind === 'implementation' ? index.implementations
          : ref.kind === 'type' ? index.types
            : ref.kind === 'group' ? index.groups : [];
  return (pool.find((s) => s.id === ref.id) as Spec | undefined) ?? null;
}

/** The refusal of a deletion that would leave references dangling: every one, and the two ways on. */
function referencedRefusal(kind: WritableSpecKind, id: string, references: SpecReference[]): string {
  return `Refusing to delete ${kind} "${id}": ${references.length === 1 ? 'a spec that stays still references' : `specs that stay still hold ${references.length} references to`} what the deletion removes — `
    + 'the invalid references validate would report:\n'
    + `${references.map((r) => `- ${r.kind} "${r.id}" (${r.position}) -> ${r.target.kind} "${r.target.id}"`).join('\n')}\n`
    + 'Edit those specs first, or pass force: true to delete anyway and leave them dangling. Nothing was deleted; dryRun lists the whole plan.';
}

/**
 * Patch an existing spec through the same gate. An update can introduce a
 * misplaced field just as easily as a create can — and unlike a create, it can
 * also change the componentType out from under fields that were legal before.
 *
 * Answers with a SpecChangeReport: exactly what changed, which of the delta's
 * paths changed nothing, or that nothing did and nothing was written. A caller
 * that cannot tell those apart eventually ships an edit it never made.
 *
 * `dryRun` runs the whole write, this gate included, and answers with the report
 * it would have produced without touching disk — so "what will this delta do to
 * a 200-step narrative" is a question that can be asked before it is answered
 * by the file.
 *
 * A write that changed or deleted a METHOD also names the tests that encode it,
 * when the project declares test roots. The change that creates the collision
 * is the one that reports it: a spec pass that rewrites a contract and says
 * nothing is how a brief comes to promise green tests it has already broken.
 */
export function updateSpecGated(
  kind: WritableSpecKind,
  id: string,
  delta: Record<string, any>,
  dryRun?: boolean,
  tool = 'sdd_update_spec',
): SpecChangeReport {
  // A list-valued field a delta states as another shape is refused before any
  // read, naming the shape it takes: nothing is written.
  if (delta && typeof delta === 'object' && delta.methods !== undefined && delta.methods !== null && !Array.isArray(delta.methods)) {
    throw new Error(
      'delta.methods must be a list of methods, each { name, ... } (a method named there merges into the stored one by name), not '
      + (typeof delta.methods === 'object' ? 'an object' : 'a ' + typeof delta.methods) + '. Nothing was written. '
      + 'Restate it as [{ "name": "<method>", ... }], and remove one with { "name": "<method>", "action": "delete" }.',
    );
  }
  // Step 1: the bound project's configuration — the severities and project
  // type the judgement uses, and the test roots the report searches. A project
  // that has none is judged on the defaults and searches nothing.
  const bound = candidateOptions();
  // Steps 2-4: a spec of another project is updated from that project's own root.
  // — and one it does not hold is refused with the boundary's sentence too.
  const foreign = crossProjectWriteRefusal([{ kind, id }], tool, undefined, true);
  if (foreign !== undefined) throw new Error(foreign);
  // Step 5: the spec as it stands — the owner the judgement compares against,
  // the contract methods a delta may remove, and, when a test search may
  // follow, a method the delta deletes placed in its file and named by its
  // code name, which only the version that still held it can answer.
  const testRoots = bound.rules?.conformance?.testRoots ?? [];
  const stored = loadSpec(kind, id);
  // Steps 6-11: a delta removing contract methods takes their implementation
  // entries with it, and is refused while other specs still name one.
  const removedMethods = kind === 'interface' ? methodsDeltaRemoves(stored as InterfaceSpec | null, delta) : [];
  let cascade: MethodCascade[] = [];
  let published: ExportUse[] = [];
  if (removedMethods.length > 0) {
    const removal = methodRemoval(scanAllSpecs({ memberDepth: 0 }), id, (stored as InterfaceSpec).component, removedMethods);
    if (removal.references.length > 0) throw new Error(methodReferencedRefusal(id, removal.referenced, removal.references));
    cascade = removal.cascade;
    published = publishedUsesOf([], removal.referenced.map((m) => `${id}.${m}`));
  }
  // Step 12: for a contract, the method names each `alias::name` entry of
  // `implements` declares — the stored contract's and the delta's.
  const points = kind === 'interface'
    ? extensionPointsOf([(stored as { implements?: string | string[] } | null)?.implements, delta?.implements])
    : undefined;
  // Step 13: the judgement as a write hook over those same settings.
  const judged = componentCandidateGate(bound, (stored as { subsystem?: string } | null)?.subsystem, stored as Spec | null, points);
  // The merged spec the judgement sees, kept for the signature comparison below (a dry run included).
  let merged: Spec | null = null;
  const gate: SpecWriteHooks = { ...judged, gate: (k, m) => { merged = m as Spec; return judged.gate?.(k, m); } };
  // The contract as the rehearsal left it, read back from the copy (step 20).
  let onCopy: Spec | null = null;
  // Steps 14-23: a write touching an abstraction lands findings on specs it does
  // not name; rehearsed on a copy, they are reported, never refusing.
  const rehearsal = dryRun === true || touchesAbstraction(kind, stored, delta)
    ? rehearseWrite(['error', 'warning'], bound, () => {
      // Step 19: the copy takes the write as the real one does, the removed
      // methods' implementation entries included, so the findings judge the
      // tree the write leaves.
      const rehearsed = updateSpec(kind, id, delta, { ...judged }, false);
      if (rehearsed.changes.length > 0) {
        for (const [implementation, methods] of groupCascade(cascade)) {
          updateSpec('implementation', implementation, { methods: methods.map((m) => ({ name: m, action: 'delete' })) }, undefined, false);
        }
      }
      if (kind === 'interface') onCopy = loadSpec(kind, id);
      return rehearsed;
    })
    : undefined;
  const findings = rehearsal?.ran ? rehearsal.added.map((f) => f.text) : undefined;
  // Step 24: apply the delta with the hook injected, so the judgement runs on
  // the merged spec at the last point before anything reaches disk.
  const report = updateSpec(kind, id, delta, gate, dryRun);
  if (findings !== undefined) report.findings = findings;
  report.findingsChecked = findings !== undefined;

  // Step 25: the effects in force a contract's write moved without stating them,
  // read back where the write was made: the copy in a dry run, else the tree.
  if (kind === 'interface' && report.changes.length > 0) {
    const written: Record<string, unknown>[] = Array.isArray(delta?.methods) ? delta.methods : [];
    if (dryRun === true && !rehearsal?.ran) report.notices.push(EFFECTS_NOT_COMPARED);
    else report.notices.push(...movedEffects(stored as Spec | null, dryRun === true ? onCopy : loadSpec(kind, id), written));
  }

  // Steps 14-15: the removed methods' implementation entries go in the same
  // write — a dry run says which would.
  if (cascade.length > 0 && report.changes.length > 0) {
    for (const [implementation, methods] of groupCascade(cascade)) {
      updateSpec('implementation', implementation, { methods: methods.map((m) => ({ name: m, action: 'delete' })) }, undefined, dryRun);
    }
    report.cascaded = cascade.map((c) => `${c.implementation}.${c.method}`);
    report.notices.push(...cascadeNotices(cascade, dryRun === true));
  }
  if (published.length > 0 && report.changes.length > 0) report.published = published;

  // Step 16: a Portal's transport change names its impact on the Adapters that
  // call it — in a dry run too, before anything is written.
  if (kind === 'component' && typeof delta?.transport === 'string' && report.changes.some((c) => c.path === 'transport')) {
    report.notices.push(...adapterTransportImpact(id, delta.transport));
  }

  // Step 17: a contract's `implements` the delta writes — a dry run included,
  // before anything is written — says what validate will say of it.
  if (kind === 'interface' && delta?.implements !== undefined) {
    const stated: unknown[] = Array.isArray(delta.implements) ? delta.implements : [delta.implements];
    for (const entry of stated) {
      const problem = typeof entry === 'string' ? implementsProblem(entry) : null;
      if (problem) report.notices.push(`${problem} (validate reports it once this is written)`);
    }
  }

  // Steps 18-19: the callers of a contract method whose signature this write changed.
  if (kind === 'interface' && merged !== null && report.changes.length > 0) {
    const callers = callersToReviewOf(stored as InterfaceSpec | null, merged as InterfaceSpec);
    if (callers.length > 0) report.callersToReview = callers;
  }

  // Step 20: did this write invalidate any test?
  const changed = changedMethods(report);
  if (changed.length > 0 && testRoots.length > 0) {
    // Steps 21-22: search them by the code name and the file realizing each.
    const written: Record<string, any>[] = Array.isArray(delta?.methods) ? delta.methods : [];
    // The siblings are read from the merged spec (stored + delta): its rows first, then the stored
    // ones, so a row the delta removed or moved is still placed in the file the stored spec named.
    report.testsToRevisit = testsInvalidatedBy(kind, id, changed, [stored, merged as Spec | null], bound, written);
  }

  // Step 31: a write that changed code linkage says the code findings it may bring are not judged here.
  if (report.changes.some((c) => changesLinkage(c))) {
    report.notices.push(
      'This write changed code linkage (' + CODE_LINKAGE_FIELDS.join(', ') + '): the code findings it may bring are not judged here — '
      + 'sdd_validate_tree judges them, since no rehearsal holds the code.',
    );
  }

  // Step 23.
  return report;
}

/** The fields that say where a design is realized in code: outside the approved design, and judged against the code. */
const CODE_LINKAGE_FIELDS = ['sourcePath', 'symbol', 'exportedVia', 'injectedParams', 'router', 'bindings', 'simPath'] as const;

/** Whether one change of an update touches a code-linkage field: the field at the path's end, or inside an added/removed element. */
function changesLinkage(change: { path: string; after?: string; before?: string }): boolean {
  const segments = change.path.split(/[.\[\]]+/).filter((s) => s.length > 0);
  if (CODE_LINKAGE_FIELDS.some((f) => segments.includes(f))) return true;
  // A whole method added or removed carries its linkage inside the summarized value.
  // Only a whole element (a JSON object) is read, by a JSON key: prose that merely
  // names a field, in a re-wrapped description, is not a linkage change.
  const whole = (change as { change?: string }).change;
  if (whole !== 'added' && whole !== 'removed') return false;
  const text = `${change.after ?? ''} ${change.before ?? ''}`.trim();
  return segments.includes('methods') && text.startsWith('{') && CODE_LINKAGE_FIELDS.some((f) => text.includes(`"${f}":`));
}

/** Cap on the callers one changed method lists; the total says how many there were. */
const CALLERS_LISTED = 10;

type SignatureView = {
  params: { name: string; type: string; optional: boolean }[];
  returns: string;
  from?: string;
};

/** A contract method as its signature is compared: a sourced one by its source alone. */
function signatureView(m: { params?: { name: string; type: string; optional?: boolean }[]; returns?: string; signatureFrom?: string }): SignatureView {
  if (m.signatureFrom) return { params: [], returns: '', from: m.signatureFrom };
  return { params: (m.params ?? []).map((p) => ({ name: p.name, type: p.type, optional: p.optional === true })), returns: m.returns ?? '' };
}

/** What changed between two signatures in one line, or null when the signature is the same. */
function signatureChange(before: SignatureView, after: SignatureView): string | null {
  if (before.from !== after.from) return `signature source changed ${before.from ?? 'stated'} -> ${after.from ?? 'stated'}`;
  const parts: string[] = [];
  const named = (xs: SignatureView['params'], n: string) => xs.find((p) => p.name === n);
  for (const p of after.params) if (!named(before.params, p.name)) parts.push(`added parameter "${p.name}"${p.optional ? ' (optional)' : ''}`);
  for (const p of before.params) if (!named(after.params, p.name)) parts.push(`removed parameter "${p.name}"`);
  for (const p of after.params) {
    const was = named(before.params, p.name);
    if (!was) continue;
    if (was.type !== p.type) parts.push(`parameter "${p.name}" retyped ${was.type} -> ${p.type}`);
    if (was.optional !== p.optional) parts.push(`parameter "${p.name}" made ${p.optional ? 'optional' : 'required'}`);
  }
  const kept = (xs: SignatureView['params'], other: SignatureView['params']) => xs.filter((p) => named(other, p.name)).map((p) => p.name).join(',');
  if (parts.length === 0 && kept(before.params, after.params) !== kept(after.params, before.params)) parts.push('parameters reordered');
  if (before.returns !== after.returns) {
    const later = (r: string) => r.trim().startsWith('async ');
    const completes = later(before.returns) === later(after.returns) ? '' : (later(after.returns) ? ' (completes later now)' : ' (no longer completes later)');
    parts.push(`returns ${before.returns || 'unstated'} -> ${after.returns || 'unstated'}${completes}`);
  }
  return parts.length > 0 ? parts.join('; ') : null;
}

/**
 * Steps 18-19 of updateSpecGated and step 18 of writeSpec: for each contract
 * method whose signature the write changes, the callers to review — the
 * calling specs (an abstraction's callers included, since they reach the
 * method through it), then the code sites. Information only: a lookup that
 * fails names no callers, and nothing here ever refuses or fails a write.
 */
function callersToReviewOf(before: InterfaceSpec | null, after: InterfaceSpec): CallersToReview[] {
  if (!before) return [];
  const out: CallersToReview[] = [];
  for (const method of after.methods ?? []) {
    const was = before.methods?.find((m) => m.name === method.name);
    if (!was) continue;
    const change = signatureChange(signatureView(was), signatureView(method));
    if (change === null) continue;
    const { callers, restating } = callersOf(before.component, method.name, [...(before.implements ?? []), ...(after.implements ?? [])]);
    // Each contract below restating the method with the signature the stored contract held will report IMPLEMENTS_MISMATCH.
    const later: string[] = [];
    const implementers = restating
      .filter((id) => id !== before.id)
      .filter((id) => {
        const heldSpec = loadSpec('interface', id) as InterfaceSpec | null;
        const held = heldSpec?.methods?.find((m) => m.name === method.name);
        if (held === undefined || signatureChange(signatureView(was), signatureView(held)) !== null) return false;
        // A contract implementing the edited component directly reports now; one further down, once the level above is restated.
        if (!(heldSpec?.implements ?? []).includes(before.component)) later.push(`${id}.${method.name}`);
        return true;
      })
      .map((id) => `${id}.${method.name}`);
    if (callers.length === 0 && implementers.length === 0) continue;
    out.push({
      method: `${before.component}.${method.name}`, change, callers: callers.slice(0, CALLERS_LISTED), total: callers.length,
      ...(implementers.length > 0 ? { implementers } : {}),
      ...(later.length > 0 ? { implementersLater: later } : {}),
    });
  }
  return out;
}

/** The callers of <component>.<method> and of the same method on each abstraction it implements: specs first, then code sites. */
function callersOf(component: string, method: string, abstractions: string[]): { callers: string[]; restating: string[] } {
  const specs = new Set<string>();
  const restating = new Set<string>();
  const sites = new Set<string>();
  const impls = loadImplementationSpecs();
  const contracts = new Map<string, string>();
  const componentOf = (implId: string): string => {
    const impl = impls.find((i) => i.id === implId);
    if (!impl) return implId;
    if (!contracts.has(impl.contract)) contracts.set(impl.contract, (loadSpec('interface', impl.contract) as { component?: string } | null)?.component ?? implId);
    return contracts.get(impl.contract)!;
  };
  for (const owner of [component, ...new Set(abstractions)]) {
    const found = findReferences(`${owner}.${method}`, false);
    if (!found.target) continue;
    for (const ref of found.references) {
      if (ref.kind === 'call-step' && ref.fromSpec) specs.add(ref.fromMember ? `${componentOf(ref.fromSpec)}.${ref.fromMember}` : componentOf(ref.fromSpec));
      else if (ref.kind === 'code-call' && ref.file) sites.add(ref.line !== undefined ? `${ref.file}:${ref.line}` : ref.file);
      else if (ref.kind === 'implements' && ref.fromSpec && owner === component) restating.add(ref.fromSpec);
    }
  }
  return { callers: [...specs, ...sites], restating: [...restating] };
}

/**
 * The contract methods a delta removes from the stored contract: an element
 * naming one with a delete marker, or the method list emptied (`[]`, or an
 * unset of `methods`). A marker naming a method the contract does not hold
 * removes nothing — the store refuses it, naming the methods it does.
 */
function methodsDeltaRemoves(stored: InterfaceSpec | null, delta: Record<string, any>): string[] {
  const held = (stored?.methods ?? []).map((m) => m.name);
  if (held.length === 0 || !delta || typeof delta !== 'object') return [];
  const methods = delta.methods;
  if ((Array.isArray(methods) && methods.length === 0) || (Array.isArray(delta.unset) && delta.unset.includes('methods'))) return held;
  if (!Array.isArray(methods)) return [];
  return methods
    .filter((m: any) => m && typeof m === 'object' && (m.action === 'delete' || m.remove === true) && held.includes(m.name))
    .map((m: any) => String(m.name));
}

/**
 * Step 16 of updateSpecGated: each Adapter that states a transport other than
 * the Portal's new one and calls it (dependsOn, or a call, register or
 * dispatch step of its implementation) — the ADAPTER_TRANSPORT_MISMATCH the
 * change raises there, with the way out.
 */
function adapterTransportImpact(portal: string, transport: string): string[] {
  const components = loadComponentSpecs();
  if (components.find((c) => c.id === portal)?.componentType !== 'Portal') return [];
  const names = (ref: string | undefined): boolean => ref === portal || (ref !== undefined && ref.endsWith(`::${portal}`));
  const calledByStep = new Set<string>();
  for (const impl of loadImplementationSpecs()) {
    const owner = (loadSpec('interface', impl.contract) as { component?: string } | null)?.component;
    if (owner === undefined) continue;
    const steps = impl.methods.flatMap((m) => m.narrative ?? []);
    if (steps.some((s) => (s.type === 'call' || s.type === 'register' || s.type === 'dispatch') && names(s.targetComponent))) calledByStep.add(owner);
  }
  return components
    .filter((c) => c.componentType === 'Adapter' && c.transport !== undefined && c.transport !== transport)
    .filter((c) => (c.dependsOn ?? []).some(names) || calledByStep.has(c.id))
    .map((c) => `ADAPTER_TRANSPORT_MISMATCH would follow: Adapter "${c.id}" states transport "${c.transport}" and calls "${portal}", whose transport becomes "${transport}" — state "${transport}" on "${c.id}", or unset its transport so it follows the Portal.`);
}

/**
 * The methods this write changed or deleted — the search's subject.
 *
 * The change report addresses them by PATH (`methods.<name>`, and everything
 * under it), which is the one place both a rewritten method and a deleted one
 * appear. Their code name and file come from the spec as it stood and from
 * what the delta states (searchedMethods).
 */
function changedMethods(report: SpecChangeReport): string[] {
  const named = new Set<string>();
  for (const change of report.changes) {
    const [field, name] = change.path.split('.');
    if (field === 'methods' && name) named.add(name);
  }
  return [...named];
}

/**
 * The write-boundary judgement for a METHOD MOVE, with both halves.
 *
 * `gate` refuses the resulting components at the write boundary exactly as the
 * candidate gate does. `assess` answers the same question about a candidate
 * home WITHOUT throwing, so the store — which holds the tree and can enumerate
 * the candidates — can rank them instead of driving a search on caught
 * exceptions.
 *
 * Beyond the intrinsic rules it reads the project's dependency ceiling, because
 * that is the rule a move actually trips: a method moves with the collaborators
 * its narrative calls, and the natural home is regularly the component that
 * cannot afford them. The SOURCE is exempt from the ceiling — a component that
 * already exceeds it must still be able to give methods away, and refusing that
 * would lock exactly the component this feature exists to relieve.
 */
export function methodMoveGate(source: string): SpecWriteHooks {
  // The config read sits HERE, in the builder's own body, so the orchestrator's
  // step 1 (authoring_core_adapter.loadProjectConfig) is a call this file's
  // reader can actually see. Hiding it inside the returned closures — the shape
  // componentCandidateGate uses, which claims no config read — would leave that
  // step claiming a call nothing realizes.
  const bound = candidateOptions();
  return {
    gate: (kind, merged) => {
      if (kind !== 'component') return;
      const { codes, verdict, ceiling } = judgeMoveHome(merged as ComponentSpec, source, bound);
      if (codes.length === 0) return flatFindings(noticesFrom(verdict));
      throw new Error(
        `${codes.join(', ')} refuses "${(merged as ComponentSpec).id}" as the home for these methods. `
        + (verdict.errors.length
          ? formatCandidateRefusal(verdict)
          : `It would reach ${(merged as ComponentSpec).dependsOn?.length ?? 0} dependencies against a ceiling of ${ceiling}.`),
      );
    },
    assess: (kind, merged) => (kind === 'component' ? judgeMoveHome(merged as ComponentSpec, source, bound).codes : []),
  };
}

/**
 * The rule codes that refuse one component as a home for the moved methods,
 * with the verdict they came from — the one judgement both halves of the hook
 * answer with, so `gate` and `assess` can never disagree about the same spec.
 */
function judgeMoveHome(
  component: ComponentSpec,
  source: string,
  options: { rules?: RulesConfig; projectType?: string },
): { codes: string[]; verdict: CandidateVerdict; ceiling?: number } {
  const ceiling = options.rules?.complexity?.maxComponentDependencies;
  const verdict = validateComponentCandidate(component, options);
  const codes = verdict.errors.map((e) => e.code);
  if (component.id !== source && ceiling !== undefined && (component.dependsOn?.length ?? 0) > ceiling) {
    codes.push('EXCESSIVE_DEPENDENCIES');
  }
  return { codes: [...new Set(codes)], verdict, ceiling };
}

/**
 * Move methods from one component to another as ONE gated write.
 *
 * The judgement is the point. A rename changes identity and can stay
 * mechanical; a move changes which component owns behaviour, which is exactly
 * what the stereotype and dependency rules judge. On a refusal nothing is
 * written and the report names the rule plus where the methods could live
 * instead — because a refusal that only names the rule leaves the caller to
 * search for a legal home by hand, which is the hand labour this replaces.
 */
export function moveMethods(
  from: string,
  to: string,
  methods: string[],
  dryRun?: boolean,
): MethodMoveReport {
  // Steps 1-3: a component of another project is that project's to change.
  const foreign = crossProjectWriteRefusal(
    [{ kind: 'component', id: from }, { kind: 'component', id: to }],
    'sdd_move_methods',
    `sdd_move_methods ${from.split('::').pop()} ${to.split('::').pop()} [${methods.join(', ')}]`,
    true,
  );
  if (foreign !== undefined) throw new Error(foreign);
  // Steps 4-5: the settings the move is judged with, and the judgement as a hook over them.
  const bound = candidateOptions();
  const gate = methodMoveGate(from);
  // Steps 6-13: the move rehearsed on a copy of the tree, errors and warnings.
  const rehearsal = rehearseWrite(['error', 'warning'], bound, () => coreMoveMethods(from, to, methods, gate, false));
  // Steps 14-15: a move that could not be rehearsed is refused, a dry run exactly as the move.
  if (!rehearsal.ran) throw rehearsal.failure;
  const rehearsed = rehearsal.result!;
  const added = rehearsal.added;
  const findings = added.map((f) => f.text);
  // Steps 16-17: a rule refused the move on the copy.
  if (rehearsed.refusals.length > 0) return { ...rehearsed, dryRun: dryRun === true };
  // Steps 18-19: a move that would leave a new error is refused, dry run or not.
  const errors = added.filter((f) => f.severity === 'error');
  if (errors.length > 0) {
    return {
      ...rehearsed,
      moved: false,
      edits: [],
      repointed: 0,
      refusals: errors.map((e) => e.text.replace(/^error /, '')),
      notices: [...rehearsed.notices, 'Nothing was written.'],
      summary: `Refused: moving ${methods.join(', ')} from "${from}" to "${to}" would leave ${errors.length === 1 ? 'an error' : `${errors.length} errors`} validate reports — rehearsed in a copy of the tree. Nothing was written.`,
      dryRun: dryRun === true,
      findings,
    };
  }
  // Steps 20-21: a dry run answers the rehearsal.
  // The rehearsal wrote its copy; to the caller each edit is one the real move would write.
  if (dryRun) {
    return {
      ...rehearsed,
      moved: false,
      dryRun: true,
      findings,
      notices: [...rehearsed.notices, MOVED_CODE_UNJUDGED],
      edits: rehearsed.edits.map((e) => ({ ...e, written: false, dryRun: true })),
      summary: rehearsed.summary.replace(/^Moved /, 'Dry run, nothing written: moving ').replace(/ written(?=[,.])/, ' to write').replace(/ re-pointed/, ' to re-point'),
    };
  }
  // Steps 22-23: the move, written once for real, saying the code findings it may bring are not judged here.
  const moved = coreMoveMethods(from, to, methods, gate, dryRun);
  return { ...moved, findings, notices: moved.moved ? [...moved.notices, MOVED_CODE_UNJUDGED] : moved.notices };
}

/** The notice a method move carries: the moved methods name no file at their new home, and no rehearsal holds the code. */
const MOVED_CODE_UNJUDGED =
  'The moved methods name no source file of their own at their new home: the code findings this may bring (METHOD_SOURCE_PATH_MISSING, '
  + 'UNREALIZED_METHOD) are not judged here, since no rehearsal holds the code. Set each moved method\'s sourcePath on the '
  + 'destination implementation (code linkage, no re-lock), then sdd_validate_tree judges them.';

/**
 * Move a component or a type to another subsystem as ONE gated write
 * (authoring_orchestrator.moveSpec; the portal method is this same function).
 *
 * A move is a placement change, not a rename: every id stays, so references
 * by id stay too, while what names the old subsystem follows — the core does
 * that. What only this seam can do is judge it: a component moved away from
 * its collaborators turns every edge to them into a cross-subsystem edge, and
 * one into a non-Portal is an error no later write can cure. So the moved
 * components are judged in their tree WITH their new subsystem, together, and
 * the move is refused with the rule's own words before anything is written; a
 * curable boundary finding rides along as a notice. A type carries no edges
 * and is moved without judgement.
 */
export function moveSpec(kind: WritableSpecKind, id: string, subsystem?: string, dryRun?: boolean, together?: string[], parent?: string): SpecMove {
  // The addressed spec first, then each one moving with it, once each.
  const ids = [...new Set([id, ...(together ?? [])])];
  // Steps 1-3: every spec, and the subsystem they move to, are the bound project's own.
  // A moved spec the bound project does not hold is refused with the
  // boundary's sentence; the destination subsystem is judged by the move.
  const foreign = crossProjectWriteRefusal(ids.map((sid) => ({ kind, id: sid })), 'sdd_move_spec', undefined, true)
    ?? crossProjectWriteRefusal(subsystem ? [{ kind: 'subsystem', id: subsystem }] : [], 'sdd_move_spec');
  if (foreign !== undefined) throw new Error(foreign);
  // Step 4: the settings the move is judged with, in its tree and in the rehearsal.
  const bound = candidateOptions();
  // Steps 5-6: types carry no edges — each is planned first, so one refused type refuses them all.
  if (kind !== 'component') {
    for (const sid of ids) coreMoveSpec(kind, sid, subsystem, true, parent);
    return rehearsedMove(kind, id, ids, subsystem, dryRun === true, [], bound, parent);
  }
  // Step 5: what moves, refused exactly as the move would be — a member a
  // listed pattern owns moves with its owner, so it is not moved on its own.
  const owners = ids.filter((sid) => !ids.some((other) => other !== sid && ownsTransitively(other, sid)));
  const plans = owners.map((sid) => coreMoveSpec(kind, sid, subsystem, true));
  const plan = foldMoves(plans, true);
  // Step 7: every moved component as stored, with its new subsystem, all at once.
  const moving = plan.moved
    .filter((ref) => ref.kind === 'component')
    .map((ref) => loadSpec('component', ref.id) as ComponentSpec | null)
    .filter((spec): spec is ComponentSpec => spec !== null)
    .map((spec) => ({ ...spec, subsystem: plan.to }));
  // Steps 8-10: the design findings the move introduces, the moved components together.
  const [first, ...rest] = moving;
  const verdict = first ? introducedFindings('component', first, bound, rest) : { errors: [], warnings: [], notices: [] };
  if (verdict.errors.length > 0) {
    const left = collaboratorsLeftBehind(moving.map((c) => c.id), plans.map((p) => p.from));
    const named = ids.length > 1 ? `components ${ids.map((sid) => `"${sid}"`).join(', ')}` : `component "${id}"`;
    throw new Error(
      `Refused: moving ${named} to subsystem "${plan.to}" would introduce ${verdict.errors.length === 1 ? 'an error' : `${verdict.errors.length} errors`} validate reports — `
      + 'a forbidden edge between two blocks, or an edge into another subsystem whose target is not a Portal:\n'
      + `${verdict.errors.map((e) => `- ${e.code}: ${e.message}`).join('\n')}\n\n`
      + 'Nothing was written. Route each such dependency through a client Adapter calling the other subsystem\'s Portal, or move its collaborators with it'
      + (left.length > 0
        ? ` in the same call — together: [${[...ids.filter((sid) => sid !== id), ...left].map((sid) => `"${sid}"`).join(', ')}] moves ${left.map((sid) => `"${sid}"`).join(', ')} along and judges the whole set as one move (dryRun first shows the plan).`
        : '.'),
    );
  }
  // Step 11: a curable boundary finding rides along.
  const notices = flatFindings(noticesFrom(verdict));
  // Steps 11-24: rehearsed, then (unless a dry run) written, with the gate's notices.
  return rehearsedMove(kind, id, owners, subsystem, dryRun === true, notices, bound, parent);
}

/**
 * Whether a write touches an abstraction, whose findings land on specs the
 * write does not name: a contract that implements one or belongs to an
 * abstract component, or a component that is, was or becomes abstract — read
 * off the stored spec and what the write states.
 */
function touchesAbstraction(kind: string, stored: unknown, written: unknown): boolean {
  const views = [stored, written].filter((v): v is Record<string, unknown> => v !== null && typeof v === 'object');
  if (kind === 'component') return views.some((v) => v.abstract === true);
  if (kind !== 'interface') return false;
  if (views.some((v) => (Array.isArray(v.implements) ? v.implements.length > 0 : typeof v.implements === 'string' && v.implements !== ''))) return true;
  const owner = views.map((v) => v.component).find((c): c is string => typeof c === 'string' && c !== '');
  return owner !== undefined && (loadSpec('component', owner) as ComponentSpec | null)?.abstract === true;
}

/** A finding of the rehearsal: its severity, code and spec, and its message with the copy's folder read as the project's. */
interface RehearsedFinding { severity: string; key: string; text: string }

/**
 * The findings `after` reports that `before` did not. Each is matched first by
 * its whole message, and only the rest by count of code and spec: counting
 * alone would name an older finding of the same code on the same spec in place
 * of a new one, and leave the new one out.
 */
function findingsAdded(before: RehearsedFinding[], after: RehearsedFinding[]): RehearsedFinding[] {
  const textsLeft = new Map<string, { key: string; count: number }>();
  for (const f of before) {
    const held = textsLeft.get(f.text);
    if (held) held.count++;
    else textsLeft.set(f.text, { key: f.key, count: 1 });
  }
  const unmatched: RehearsedFinding[] = [];
  for (const f of after) {
    const held = textsLeft.get(f.text);
    if (held && held.count > 0) held.count--;
    else unmatched.push(f);
  }
  // A finding whose message changed with the write (a count, a moved path) is still the older one.
  const keysLeft = new Map<string, number>();
  for (const { key, count } of textsLeft.values()) if (count > 0) keysLeft.set(key, (keysLeft.get(key) ?? 0) + count);
  const added: RehearsedFinding[] = [];
  for (const f of unmatched) {
    const left = keysLeft.get(f.key) ?? 0;
    if (left > 0) keysLeft.set(f.key, left - 1);
    else added.push(f);
  }
  return added;
}

/** A rehearsal's answer: what the write answered on the copy and the findings it brings, or why it did not run. */
interface Rehearsed<T> {
  result: T | undefined;
  added: RehearsedFinding[];
  ran: boolean;
  /** What ended the rehearsal, its message naming the project's folder, never the copy's. */
  failure?: unknown;
}

/**
 * A message of the copy read as the project's: the bound project's copy first,
 * then the other projects the copy carries, which lie under the same folder of
 * their drive.
 */
function asProjectPaths(text: string, copy: string, root: string): string {
  const named = text.split(copy).join(root);
  const drive = path.parse(root).root;
  // Counted in folders, not compared by name: a short name in one spelling is a long one in the other.
  const depth = path.relative(drive, root).split(path.sep).filter(Boolean).length;
  if (depth === 0) return named;
  const driveCopy = copy.split(path.sep).slice(0, -depth).join(path.sep) + path.sep;
  return named.split(driveCopy).join(drive);
}

/**
 * Rehearse a write in a private copy of the bound tree: judge the copy before
 * and after `act` (code-judging findings set aside, the given severities kept)
 * and answer what `act` returned with the findings it brings (findingsAdded).
 * The packs, the rule set and the settings are read at the real root and handed
 * to the judgements, which load nothing from the copy. A rehearsal that fails,
 * a copy that could not be made included, names nothing.
 */
function rehearseWrite<T>(severities: string[], settings: { rules?: RulesConfig; projectType?: string }, act: () => T): Rehearsed<T> {
  const root = getProjectRoot();
  const extensions = loadProjectExtensions();
  const codeCodes = new Set(listRules().filter((r) => r.judges === 'code').flatMap((r) => r.codes.map((c) => c.code)));
  let copy: string | undefined;
  try {
    const made = rehearsalCopy();
    copy = made;
    return runWithProjectRoot(made, () => {
      const judged = (): RehearsedFinding[] => validateProject({ rules: settings.rules, projectType: settings.projectType, extensions, rehearsal: true }).issues
        .filter((i) => severities.includes(i.severity) && !codeCodes.has(i.code))
        .map((i) => ({
          severity: i.severity,
          key: `${i.severity}|${i.code}|${i.specId ?? ''}`,
          text: `${i.severity} ${i.code}${i.specId ? ` [${i.specId}]` : ''} ${asProjectPaths(i.message, made, root).replace(/\.\s*$/, '')}`,
        }));
      const before = judged();
      const result = act();
      return { result: result as T | undefined, added: findingsAdded(before, judged()), ran: true };
    });
  } catch (error) {
    if (copy !== undefined && error instanceof Error) error.message = asProjectPaths(error.message, copy, root);
    const failure = copy === undefined
      ? new Error(`The write could not be rehearsed: no copy of the tree could be made (${error instanceof Error ? error.message : String(error)}). Nothing was written.`)
      : error;
    return { result: undefined, added: [], ran: false, failure };
  } finally {
    if (copy !== undefined) discardRehearsal(copy);
  }
}

/**
 * Steps 11-24 of moveSpec: rehearse the move in a private copy of the bound
 * tree — written there, the copy judged before and after — then answer the
 * rehearsal as the plan (a dry run), refuse a move that leaves a new error or
 * could not be rehearsed, or write it for real. The report carries the files
 * and references the move writes, and the design errors and warnings it brings.
 */
function rehearsedMove(
  kind: WritableSpecKind,
  id: string,
  ids: string[],
  subsystem: string | undefined,
  dryRun: boolean,
  notices: string[],
  settings: { rules?: RulesConfig; projectType?: string },
  parent?: string,
): SpecMove {
  // Steps 11-18.
  const rehearsal = rehearseWrite(['error', 'warning'], settings, () => ids.map((sid) => coreMoveSpec(kind, sid, subsystem, false, parent)));
  // Steps 19-20: nothing is written that was not rehearsed.
  if (!rehearsal.ran) throw rehearsal.failure;
  const reports = rehearsal.result!;
  const added = rehearsal.added;
  const findings = added.map((f) => f.text);
  // Steps 20-21: a move that leaves a new error is refused — a dry run exactly as the move.
  const errors = added.filter((f) => f.severity === 'error');
  if (errors.length > 0) {
    throw new Error(
      `Refused: moving ${kind} ${ids.length > 1 ? ids.map((sid) => `"${sid}"`).join(', ') : `"${id}"`} to ${subsystem ? `subsystem "${subsystem}"` : 'system level'} would leave ${errors.length === 1 ? 'an error' : `${errors.length} errors`} validate reports — the move was rehearsed in a copy of the tree:\n`
      + `${errors.map((e) => `- ${e.text}`).join('\n')}\n\nNothing was written.`,
    );
  }
  // Steps 22-23: a dry run answers the rehearsal.
  if (dryRun) {
    const plan = foldMoves(reports, true);
    return { ...plan, notices: [...plan.notices, ...notices], findings };
  }
  // Steps 24-25: written for real, one move after another — the set was judged and rehearsed whole.
  const report = foldMoves(ids.map((sid) => coreMoveSpec(kind, sid, subsystem, false, parent)), false);
  return { ...report, notices: [...report.notices, ...notices], findings };
}

/** Whether the component `owner` owns `member`, directly or through a member it owns. */
function ownsTransitively(owner: string, member: string): boolean {
  const seen = new Set<string>();
  const visit = (cid: string): boolean => {
    if (seen.has(cid)) return false;
    seen.add(cid);
    const owns = (loadSpec('component', cid) as ComponentSpec | null)?.owns ?? [];
    return owns.includes(member) || owns.some(visit);
  };
  return visit(owner);
}

/**
 * The components of the subsystems a refused move leaves that hold an edge
 * into or out of the moved set: the collaborators `together` would take along.
 */
function collaboratorsLeftBehind(moved: string[], from: string[]): string[] {
  const movedSet = new Set(moved);
  const sources = new Set(from);
  const all = scanAllSpecs({ memberDepth: 0 }).components;
  const components = all.filter((c) => sources.has(c.subsystem) && !movedSet.has(c.id));
  const movedSpecs = all.filter((c) => movedSet.has(c.id));
  const linked = components.filter((c) => (c.dependsOn ?? []).some((d) => movedSet.has(d))
    || movedSpecs.some((m) => (m.dependsOn ?? []).includes(c.id)));
  // A member a pattern owns goes with its owner: name the owner.
  const owned = new Set(components.flatMap((c) => c.owns ?? []));
  return [...new Set(linked.map((c) => (owned.has(c.id) ? components.find((o) => (o.owns ?? []).includes(c.id))?.id ?? c.id : c.id)))].sort();
}

/** Several moves as one report: the addressed spec's identity, every spec moved, every spec rewritten. */
function foldMoves(moves: SpecMove[], dryRun: boolean): SpecMove {
  const [first] = moves;
  return {
    ...first,
    moved: moves.flatMap((m) => m.moved),
    rewritten: [...new Set(moves.flatMap((m) => m.rewritten))],
    notices: moves.flatMap((m) => m.notices),
    files: [...new Set(moves.flatMap((m) => m.files ?? []))],
    references: moves.flatMap((m) => m.references ?? []),
    ...(dryRun ? { dryRun: true } : {}),
  };
}

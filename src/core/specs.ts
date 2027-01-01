import { files as ioFiles, gitHead } from '../io/index.js';
import * as path from 'path';
import { z } from 'zod';
import type { WaiPaths } from '../config/paths.js';
import { unparsedSpecSentence } from '../models/unparsed-spec.js';
import { projectConfigRepository } from '../config/project-config.js';
import {
  declaredExternals,
  declaredMembers,
  type MemberDeclarationFault,
  effectiveProjectId,
  ladderProblems,
  parseProjectConfigDocument,
  type StageDeclaration,
  stageLadder,
  type MemberKind,
  type MemberStorage,
  type PartOf,
  type ProjectConfig,
  type PackSelection,
  type ProjectProfileSelection,
  type ExternalDeclaration,
  type ExternalSource,
  type NetworkDeclaration,
  type RulesChange,
  type RulesRevision,
  type DebtChange,
  type DebtRevision,
  type ProjectChange,
  type ProjectRevision,
} from '../models/project.js';
import { ensureDir, pathExists, getProjectRoot, renamePath, runWithProjectRoot, getRequestParentReach, currentRootBinding, getHostedLookup, stagesPlaced, getWriteReach, writeReachPermits, getRequestSessionId, boundOlderConfigReading, configDocumentAsRead, type OlderConfigReading, type WriteReach } from '../utils/fs.js';
import type { RootRelease } from '../utils/root-release.js';
import { computeStateId, stateIdEquals, type StateId } from './statehash.js';
import { canonicalize } from '../utils/canonical-json.js';
import { readLockRecord, writeLockRecord as persistLockRecord, type LockRecord } from './lockfile.js';
// icore_orchestrator readLockRecord: the lock store's read, bound by identity and
// published here so the approval portal forwards to this component, never the store.
export { readLockRecord };
import { canonicalPath, commitAcross, forgetSpecDocuments, forgetSpecDocumentsUnder, inspectLock as inspectLockFile, listSpecFiles, lockTree as lockTreeFile, materializeCommit, readSpecFile, readSpecText, readTreeDocument, specPathExists, specPathsAt, specsDirAt, touchTree as touchTreeFile, specFileIdentity, readWindowMark, removeSpecFile, releaseRoot as releaseRootFiles, treeSignature, unlockTree as unlockTreeFile, writeSpecFile, type TreeLockState } from './spec-files.js';
// git_source_adapter: a git part is read from the content-addressed fetch cache at its pinned commit (stage 8).
import * as gitSource from './adapters/git-source.js';
import * as crypto from 'crypto';
import { SpecWriteConflictError, WaironError } from '../utils/errors.js';
// TYPE-ONLY, and it has to be: the report NAMES the tests a write invalidated,
// while the search that finds them belongs to the validator. A runtime import
// here would be the store reaching into the rule engine that already reads it
// — the cycle `authoring` exists to keep open.
import type { TestsToRevisit } from './source-analysis.js';
import { rekeyAnchor, type CarriedRekey, type IdentityRename } from '../models/identity-rename.js';
import {
  SystemSpec,
  SystemSpecSchema,
  SubsystemSpec,
  SubsystemSpecSchema,
  ComponentSpec,
  ComponentSpecSchema,
  InterfaceSpec,
  InterfaceSpecSchema,
  ImplementationSpec,
  ImplementationSpecSchema,
  TypeSpec,
  TypeSpecSchema,
  GroupSpec,
  GroupSpecSchema,
  type GroupMemberKind,
  type PortalGuard,
  parseTypeExpression,
  canonicalTypeText,
  type TypeExpression,
  SpecStatus,
  SurfaceSnapshot,
  SurfaceSnapshotSchema,
  splitNamespace,
  type LintAllow,
  // One `calls` entry read apart into the component it names and the method on
  // it, so the reference table below can rewrite either half.
  parseDeclaredCall,
  MethodSignature,
  MethodImplementation,
  // The ONE per-type step-field table (models/step-config.ts). The writer
  // rebuilds a retyped step against it; the narrative-step-config rule judges
  // a stored step against the same table, so neither can drift from the other.
  STEP_TYPE_FIELDS,
  STEP_LABEL_TWINS,
  stepFieldsFor,
  // The bare-name reading of stage 4's imports: one nameKey, the local type
  // match, and the type identifiers a spec names.
  isTypeVocabulary,
  nameKey,
  typeMatchesRef,
  qualifiedTypeId,
  refTail,
  methodTypeRefs,
  methodGenericParameters,
  interfaceGenericParameters,
  typeGenericParameters,
  fieldTypeRefs,
  signatureTypeRefs,
  storedMethodSignature,
  storedTypeMethod,
  deriveMethodSignature,
  // The neutral type grammar: the scan, the writer and the delta update read
  // every spec's type positions through the same two type methods.
  componentCanonicalTypes,
  interfaceCanonicalTypes,
  typeCanonicalTypes,
  widthNotices,
  emptyTypeSpellingFacts,
  type TypeRespelling,
  type TypeSpellingFacts,
  type StoredInterfaceSpec,
  type StoredTypeSpec,
  type ProjectRelations,
  v5FormsIn,
  type V5FormHolder,
  type SpecRef,
} from '../models/index.js';
import { methodCitedSettings, settingOfAuthSource } from '../models/settings.js';
import type { SpecWrite } from '../models/spec-write.js';
import type { TypedSpecKind } from '../models/type-grammar.js';
import type { ValidationIssue } from './validation.js';
import { resolveNarrativeLabels } from './narrative-labels.js';
import {
  buildGraphModel,
  renderDiagram as renderArchitectureDiagram,
  renderTypeDiagrams as renderArchitectureTypeDiagrams,
  familyMembers as architectureFamilyMembers,
  type FamilyMember,
  type DiagramFormat,
  type TypeDiagram,
} from './diagram.js';
// The export index is an owned face of this Repository: the facade forwards
// its two reads 1:1 (spec_loader resolveSubsystemExports / resolveProjectExports).
import { resolveProjectExportTable, resolveSubsystemExportTable, exportUsageOf, pinnedUsageOf, followProducerRenames } from './export-index.js';
// The pure export resolver the scan resolves every project's tables through,
// before it binds any `alias::name` against them.
import { resolveProjectTable, resolveSubsystemTables } from './exports.js';
import type { ExportUsage, ExportUse, ResolvedExport, ResolvedExportTable } from '../models/exports.js';
import {
  keyIn,
  landReference,
  type AuthoredReference,
  type MemberRefusalCause,
  type ProjectFamily,
  type ProjectNode,
  type ProjectFamilyProblem,
  type ReadableProject,
  type ReferenceBinding,
  type ReferenceEdit,
} from '../models/project-family.js';
// The project family index is an owned face of this Repository: the facade
// forwards its graph 1:1 (spec_loader graph).
import { projectFamilyGraph } from './project-family.js';
import type { ExternalConsumer } from '../models/project-family.js';
import type { WebGraphModel } from '../server/types.js';
// The pure signature resolver the scan runs last, once every reference of the
// family is bound: sourced methods filled, every params-bearing method's text derived.
import { resolveTree, type SignatureFacts } from './signature-sources.js';
import * as referenceResolver from './reference-resolver.js';
import type { AliasSection, AliasSource, ReferenceAnswer, ReferenceSources } from '../models/references.js';
import { InputsLockSchema, type InputsLock, type PinnedExternal } from '../models/specs.js';
import { dict, ownGet } from '../utils/own.js';

// ---------------------------------------------------------------------------
// Spec workspace
//
// All spec-tree state (index cache, loader issues, freshness signature, root
// subsystem set) lives on a SpecWorkspace instance keyed by project root.
// Nested subproject resolution asks for the CHILD's workspace instead of
// temporarily overriding a global project root — the override juggling that
// used to live here was the main source of namespacing regressions.
//
// The module-level functions at the bottom keep the historical flat API and
// delegate to the workspace of the current project root.
// ---------------------------------------------------------------------------

/** duplicate_type_spec — the second half of a duplicate type id: its `subsystem::id` address, its file and the parsed type. */
export interface DuplicateTypeSpec {
  id: string;
  file: string;
  spec: TypeSpec;
}

/** spec_index — the bound tree as one scan read it: every spec by kind, and the file each is stored in. */
export interface SpecIndex {
  subsystems: SubsystemSpec[];
  components: ComponentSpec[];
  interfaces: InterfaceSpec[];
  implementations: ImplementationSpec[];
  types: TypeSpec[];
  groups: GroupSpec[];
  paths: {
    subsystem: Record<string, string>;
    component: Record<string, string>;
    interface: Record<string, string>;
    implementation: Record<string, string>;
    type: Record<string, string>;
    group: Record<string, string>;
  };
  /**
   * The second halves of duplicate type ids, keyed by `subsystem::id`, each to its
   * absolute file path: a second TYPE whose subsystem differs from the kept one's.
   * They stay out of every model list (no lint, no resolution) and are reached by
   * their qualified id.
   */
  duplicates: Record<string, string>;
  /** What the scan's signature resolution recorded: each signatureFrom it met and how it resolved, and each stored text its params contradict. */
  signatures: SignatureFacts;
  /**
   * What the scan's type canonicalisation recorded: each stored type position
   * that is an alias of its canonical spelling, and each that is not canonical
   * at all. The loaded interfaces and types hold canonical text, so this is the
   * only place the stored spellings are still visible.
   */
  typeSpellings: TypeSpellingFacts;
}

// spec_index.retiredBy is pure and lives with the trace schemas
// (models/specs.ts), so every subsystem holding an index asks it alike.
export { specIndexRetiredBy } from '../models/specs.js';

/**
 * spec_scan_options — how deep a scan reads into chained subprojects
 * (`memberDepth` absent reads every level, 0 the bound project alone, n that
 * many levels), and whether a scan held a moment ago is compared with the disk
 * first (`fresh`): what a gate asks for, so a change made outside wairon just
 * before it is judged.
 */
export interface SpecScanOptions {
  memberDepth?: number;
  fresh?: boolean;
}

/** legacy_spec_file — a spec file stored under a legacy (undotted) name, and the name the current layout expects. */
export interface LegacySpecFile {
  path: string;
  expected: string;
}

/**
 * scanned_project_root — what one scan read at one project root, beyond the
 * specs it put in the index: its key and where it sits among its family's
 * members, its own L0 (never merged into the index), its configuration, its
 * alias table, its resolved export tables, the keys of the specs it declared,
 * and every reference with `::` its authors wrote, as bound. The raw material
 * of the project graph and the export tables, and what the writer relativizes
 * a save against.
 */
export interface ScannedProjectRoot {
  /** '' for the bound root, else its effective project id (or its alias path when the id is taken or missing). */
  namespace: string;
  /** The key of the root that declares this one as a member. */
  parent?: string;
  /** The alias its parent declares it under. */
  mountAlias?: string;
  /** True when the parent declares it under `externals` with a path source: a live scan node judged for validity, never a member. */
  pathExternal?: true;
  /** What its parent's declaration says the member is (the `members` description). */
  memberDescription?: string;
  /** The root directory, absolute. */
  directory: string;
  /** The root's own L0, its export entries keyed into its key; null when it has none. */
  system: SystemSpec | null;
  /** The root's configuration, read through that root's binding; null when unreadable. */
  config: ProjectConfig | null;
  /** alias → the key of the project it names in this scan (members and family externals). */
  aliases: Map<string, string>;
  /** The root's L0 export table, resolved once in the scan. */
  exports: ResolvedExportTable;
  /** Each of the root's subsystems' L1 export tables, by subsystem key. */
  subsystemExports: Map<string, ResolvedExportTable>;
  /** The keys of every spec this root's files declared. */
  specIds: string[];
  /** Every reference with `::` this root's files wrote, as bound. */
  authoredReferences: AuthoredReference[];
  /** The family problems the scan met at this root: its identity, its members, its duplicate keys. */
  problems: ProjectFamilyProblem[];
  /** The parts this root declares (stage 8), in declaration order: its own subsystems stored elsewhere. */
  parts: ScannedPart[];
  /**
   * The referenced project members this root declares (stage 8): a `../` or
   * git source whose content is a project's, located where it is stored — the
   * sibling checkout, or the fetch cache at its pinned commit — and never read
   * into this root. A hosted member is located by the hosting server instead.
   */
  referenced: ScannedPart[];
}

/** Whether, and from where, a part's files could be read. */
export type PartAvailability = 'live' | 'cache' | 'unavailable';

/**
 * scanned_part — one part of a project as the scan read it (stage 8): where
 * its files came from and which of the declaring project's specs they hold. A
 * part is not a project root — no key, no alias table, no L0, no export table
 * — so it is recorded on the root that declares it, and every spec it holds is
 * keyed under that root exactly as if the files lay in the root's own specs
 * folder (part-is-the-parents-subsystem).
 */
export interface ScannedPart {
  /** The `members` key the declaring project gives it. */
  alias: string;
  /** contained | path | git: where its files live (a part is never a hosted record). */
  storage: MemberStorage;
  /** The directory its specs were read from, absolute; absent when it could not be read. */
  directory?: string;
  /** git: the pinned commit; contained or path: the head of the work tree holding it, when in one. Provenance only. */
  commit?: string;
  /** What a non-contained part's own configuration says it belongs to; null for a contained part and for one that declares none. */
  partOf: PartOf | null;
  /** The keys of the subsystems its files declare. */
  subsystems: string[];
  /** The keys of every spec its files declare, under the declaring root's key. */
  specIds: string[];
  /** sha256:… over its spec documents in canonical form, keyed by their path inside the part (storage-independent). */
  contentDigest?: string;
  availability: PartAvailability;
  /**
   * Why it is unavailable: the contained or sibling directory is absent, or the
   * git commit is not cached and could not be fetched. (A git source with no
   * pinned commit is a declaration problem, MEMBER_DECLARATION_INVALID, never
   * an unavailable part.)
   */
  reason?: string;
}

/**
 * Thrown when a write would land in a part fetched from git (stage 8): its
 * files are the fetch cache's, read-only — it is edited in its own repository
 * and taken in by `wairon member update`.
 */
export class PartReadOnly extends WaironError {
  constructor(message: string) {
    super(message);
    this.name = 'PartReadOnly';
  }
}

/** The kinds of spec document the store writes. */
type SpecDocumentKind = 'system' | 'subsystem' | 'component' | 'interface' | 'implementation' | 'type' | 'group';

/**
 * Thrown inside a hosted request when a write would change a spec of a
 * subsystem the request may not change (a hosted subsystem rule), or a spec of
 * no subsystem when the request may not write the project — before anything is
 * written, naming every subsystem the write would have touched and the rung
 * that decided each.
 */
export class SubsystemWriteDenied extends WaironError {
  constructor(message: string) {
    super(message);
    this.name = 'SubsystemWriteDenied';
  }
}

/**
 * Thrown by an in-place rewrite (spec_file_store.rewriteInPlace) before anything
 * changes, naming each spec it cannot take: a write that save would place in
 * another file or follow with a move of a folder (a new spec, another id,
 * another group, a component whose subsystem or `owns` changes), a delete of
 * the L0, or a spec the call names twice. Such a write goes through save, one
 * at a time.
 */
export class RewriteNotInPlace extends WaironError {
  constructor(message: string) {
    super(message);
    this.name = 'RewriteNotInPlace';
  }
}

/** One owner a spec write lands in: a project root and the subsystem owning the spec (null: none). */
export interface SpecWriteOwner {
  root: string;
  /** The project's id, for the refusal's wording. */
  project: string;
  subsystemId: string | null;
}

/** The owners the write reach refuses, in words; empty when every owner is permitted. */
function deniedOwners(reach: WriteReach, owners: SpecWriteOwner[]): string[] {
  const seen = new Set<string>();
  const denied: string[] = [];
  for (const o of owners) {
    const key = `${path.resolve(o.root)}|${o.subsystemId ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (writeReachPermits(reach, o.root, o.subsystemId)) continue;
    const rule = o.subsystemId === null ? undefined
      : reach.subsystems.find((s) => s.subsystemId === o.subsystemId && path.resolve(s.root) === path.resolve(o.root));
    denied.push(o.subsystemId === null
      ? `project "${o.project}" itself (a spec of no subsystem, decided at the project rung)`
      : `subsystem "${o.subsystemId}" of project "${o.project}" (decided by ${rule?.decidedBy ?? 'the project rung: no project:write on the project, and no setting on this subsystem'})`);
  }
  return denied;
}

/** The grant that would let the refused write through, said after the refusal (one subsystem: its exact command). */
function grantHint(reach: WriteReach, owners: SpecWriteOwner[]): string {
  const refused = owners.filter((o) => !writeReachPermits(reach, o.root, o.subsystemId));
  const one = refused.length > 0 && refused.every((o) => o.project === refused[0].project && o.subsystemId === refused[0].subsystemId) ? refused[0] : undefined;
  const command = one === undefined
    ? '`wairon host permission set --user <user> --capability project:write --project <project> [--subsystem <subsystem>]`'
    : `\`wairon host permission set --user <user> --capability project:write --project ${one.project}${one.subsystemId === null ? '' : ` --subsystem ${one.subsystemId}`}\``;
  return ` A write there needs project:write on it, which an administrator of the project grants: ${command}.`;
}

/** Refuse, writing nothing, when the current hosted request may not change every owner named. Outside a hosted request nothing is judged. */
export function assertSpecWritesPermitted(owners: SpecWriteOwner[], what: string): void {
  const reach = getWriteReach();
  if (!reach) return;
  const denied = deniedOwners(reach, owners);
  if (denied.length === 0) return;
  throw new SubsystemWriteDenied(
    `SubsystemWriteDenied: ${what} would change ${denied.length === 1 ? 'a spec' : 'specs'} this request may not change — `
    + `${denied.join('; ')}. Nothing was written.${grantHint(reach, owners)}`,
  );
}

/**
 * Top-level keys older writers stamped on every spec file and the schema no
 * longer reads: harmless, and no author meant anything by them.
 */
const TOLERATED_KEYS: ReadonlySet<string> = new Set(['schemaVersion']);

/** What an unknown key most likely meant, by `<kind>.<key>`: said beside the finding. */
const UNKNOWN_KEY_HINTS: Readonly<Record<string, string>> = {
  'system.exports': 'The L0 export table is `publicInterfaces` (sdd_set_public_interfaces writes it).',
  'system.export': 'The L0 export table is `publicInterfaces` (sdd_set_public_interfaces writes it).',
  'subsystem.exports': 'A subsystem publishes through `publicInterfaces`.',
  'component.type': 'A component\'s stereotype is `componentType`.',
  'implementation.technologies': 'wairon 7 retired `technologies`: an implementation declares `reaches`, catalogue entry ids, and each external system is described once in the catalogue (.wai/catalogue). Run `wairon doctor --fix` to rewrite it.',
  'implementation.detail': 'wairon 7 retired the narrative `detail` dial: how deep a method is designed is read from what is written (steps or declared calls bind, neither is open). Run `wairon doctor --fix` to drop it.',
  'implementation.methods.detail': 'wairon 7 retired the narrative `detail` dial: how deep a method is designed is read from what is written (steps or declared calls bind, neither is open). Run `wairon doctor --fix` to drop it.',
  'type.methods.effect': 'A type method is pure by definition and declares no effect.',
  'implementation.symbol': 'A symbol names the code realizing ONE contract method: set it on that method (`methods[].symbol`).',
};

/**
 * The keys of `raw` that `parsed` (its schema's reading) no longer carries,
 * appended to `out` as `path: value`. Follows an object the schema kept, and
 * an array element by element when the schema kept every element.
 */
function unknownKeysIn(raw: unknown, parsed: unknown, at: string, out: string[]): void {
  if (Array.isArray(raw)) {
    if (!Array.isArray(parsed) || parsed.length !== raw.length) return;
    raw.forEach((item, i) => unknownKeysIn(item, parsed[i], `${at}[${i}]`, out));
    return;
  }
  if (!raw || typeof raw !== 'object' || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const keyPath = at ? `${at}.${key}` : key;
    if (!(key in (parsed as Record<string, unknown>))) {
      out.push(`${keyPath}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
      continue;
    }
    unknownKeysIn(value, (parsed as Record<string, unknown>)[key], keyPath, out);
  }
}

function emptyIndex(): SpecIndex {
  return {
    subsystems: [],
    components: [],
    interfaces: [],
    implementations: [],
    types: [],
    groups: [],
    // No prototype: an id that is also a prototype name (constructor) is a key like any other.
    paths: {
      subsystem: dict<string>(),
      component: dict<string>(),
      interface: dict<string>(),
      implementation: dict<string>(),
      type: dict<string>(),
      group: dict<string>(),
    },
    duplicates: dict<string>(),
    signatures: { sources: [], staleTexts: [] },
    typeSpellings: emptyTypeSpellingFacts(),
  };
}

/** A stored spec document as written, or null when there is none or it does not read as an object. */
function storedDocument(file: string): Record<string, unknown> | null {
  if (!specPathExists(file)) return null;
  try {
    const doc = readSpecFile(file);
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The wairon 5 forms a stored document holds, which the loader refuses: each
 * as a sentence naming the form and what wairon 6 reads instead.
 */
function refusedV5Forms(holder: V5FormHolder, doc: unknown): string[] {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return [];
  return v5FormsIn(holder, doc as Record<string, unknown>);
}

/** Refuse a stored document holding a wairon 5 form as a load error, naming each form. */
function refuseV5Forms(holder: V5FormHolder, doc: unknown): void {
  const forms = refusedV5Forms(holder, doc);
  if (forms.length > 0) throw new Error(`${forms.join('; ')} — \`wairon upgrade\` rewrites it`);
}

/** True when `file` is the same as, or nested under, directory `dir`. */
function isWithin(dir: string, file: string): boolean {
  const d = path.resolve(dir);
  const f = path.resolve(file);
  return f === d || f.startsWith(d + path.sep);
}

// ---------------------------------------------------------------------------
// projectPath chaining containment (Fix B2)
//
// A subsystem's `projectPath` is resolved with path.resolve, which honors
// absolute paths and ../ traversal. Left unchecked, a chained subproject could
// escape the bound project root and federate — and, via a code pack living
// there, execute — another tenant's spec tree. The single invariant enforced
// everywhere a projectPath is written or resolved: the child directory must
// stay strictly within its OWNING project root — the project that declares the
// mount, not whichever root the tree happens to be loaded from, so one
// declaration is accepted or refused identically from every root — both
// lexically and as the filesystem resolves it (through links). Empty/undefined
// projectPath is not chaining and is never checked here (callers skip it).
// ---------------------------------------------------------------------------

/** A chained directory's identity for cycle detection: reached through a link, it is still the same directory. */
function chainDirKey(dir: string): string {
  return canonicalPath(dir) ?? path.resolve(dir);
}

/**
 * Whether a subproject's already-resolved child directory escapes `projectRoot`,
 * the root of the project that DECLARES the mount; `resolvedChildDir` is
 * resolved by the caller against that same project. An absolute `projectPath`, a
 * `../`-escape, or a path that leaves the root through a link fails. Each hop is
 * contained by its own declaring project, which is itself contained, so no chain
 * however deep leaves the bound root.
 */
function projectPathEscapesRoot(
  projectRoot: string,
  projectPath: string,
  resolvedChildDir: string,
): boolean {
  if (path.isAbsolute(projectPath) || !isWithin(projectRoot, resolvedChildDir)) return true;
  const root = canonicalPath(projectRoot);
  const child = canonicalPath(resolvedChildDir);
  return root === null || child === null || !isWithin(root, child);
}

/**
 * Assert a subsystem `projectPath` resolves strictly within `projectRoot`, and
 * return the resolved absolute child directory. Throws a clear Error naming the
 * offending path when `projectPath` is absolute, `../`-escapes the root, or
 * leaves it through a link. Applied on every write/setter path that persists a
 * projectPath; the load-time loader uses projectPathEscapesRoot directly (it
 * collects issues, not throws).
 */
export function assertContainedProjectPath(projectRoot: string, projectPath: string): string {
  const root = path.resolve(projectRoot);
  const resolved = path.resolve(root, projectPath);
  if (projectPathEscapesRoot(root, projectPath, resolved)) {
    throw new Error(
      `projectPath "${projectPath}" must resolve within the project root "${root}", but resolves ` +
        `to "${resolved}"; absolute, ../-escaping and link-escaping paths are rejected so a chained ` +
        `subproject is always contained by its parent.`,
    );
  }
  return resolved;
}

/**
 * The detected membership context of a project root: which parent project
 * declares this tree as a member. Produced by a filesystem walk-up (never
 * configured), so it reflects where the tree ACTUALLY sits.
 */
export interface ChainingParentRef {
  /** Absolute root directory of the parent project that declares this project's root as a member. */
  parentRoot: string;
  /** The alias the parent declares this project under: its `members` key. */
  alias: string;
}

/** One member a project declares, as read before its directory is looked at. */
interface MemberDeclarationRead {
  alias: string;
  /** The location as written, relative to the declaring root (a git source's URL for git). */
  path: string;
  /** contained | path | git | hosted (stage 8). */
  storage: MemberStorage;
  /** The source parsed. */
  source?: ExternalSource;
  /** The `as` the declaration asserts. */
  as?: string;
  /** The declaration's `use`. */
  use: string[];
  /** Decided from the member's content by the scan (stage 8). */
  kind?: MemberKind;
  description?: string;
  /** Why the declaration is not followed. */
  problem?: string;
  /** Which part of the declaration failed, read from its structure: what its problem is routed by. */
  fault?: MemberDeclarationFault;
  /** True for a path external read live as a scan node: judged for validity, never a member. */
  pathExternal?: boolean;
}

/**
 * A root's configuration: its .wai/project.yaml read through the file store, put
 * through the reading of older configurations a caller bound for its run when
 * one is (as the configuration store puts it), and read as a configuration (the
 * schema with its defaults); null when it has none or it fails its schema.
 */
function configAt(dir: string): ProjectConfig | null {
  try {
    const file = specPathsAt(dir).projectConfig();
    if (!specPathExists(file)) return null;
    return parseProjectConfigDocument(configDocumentAsRead(readTreeDocument(file)));
  } catch {
    return null;
  }
}

/** A root's .wai/project.yaml exactly as YAML produced it, or null when there is none or it cannot be read. */
function rawConfigAt(dir: string): Record<string, unknown> | null {
  try {
    const document = readTreeDocument(specPathsAt(dir).projectConfig());
    return document && typeof document === 'object' && !Array.isArray(document) ? document as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * Whether a member's root holds PROJECT content (stage 8): its configuration
 * declares an id, its specs hold an L0, or it carries a lock. Anything else is
 * a part. What a member is follows from this, never from a declaration.
 */
function projectContentAt(dir: string): boolean {
  const paths = specPathsAt(dir);
  if (specPathExists(path.join(specsDirAt(dir), '.index.yaml'))) return true;
  if (specPathExists(path.join(paths.root(), 'lock.json'))) return true;
  return rawConfigAt(dir)?.id !== undefined;
}

/**
 * Whether a root's own externals lock pins a member as a referenced PROJECT
 * (stage 8): what an uncached member's kind falls back to offline.
 */
function pinnedAsMember(dir: string, alias: string): boolean {
  try {
    const lock = readTreeDocument(path.join(specPathsAt(dir).root(), 'inputs.lock.yaml')) as { externals?: Record<string, { role?: string }> } | null;
    return ownGet(lock?.externals, alias)?.role === 'member';
  } catch {
    return false;
  }
}

/**
 * Whether a member's project is followed and composed live by the scan: one
 * contained in the declaring root, or a `../` sibling checkout beside it — a
 * folder of the same family on disk, read where it is, never through a pin.
 * A git member (the fetch cache at its pinned commit) and a hosted one stay
 * referenced. A hosted instance never reads a `../` source: there its root is
 * unavailable before this is asked.
 */
function followsLive(decl: { storage: MemberStorage }): boolean {
  return decl.storage === 'contained' || decl.storage === 'path';
}

/** The fields a part's configuration must not declare: they are a project's (stage 8). */
const PART_FORBIDDEN_FIELDS = ['members', 'externals', 'rules', 'extensions', 'composition', 'targets', 'network'];

/** Where a part's configuration is edited: the file on disk, or — for a git part — in which repository. */
function whereToEdit(decl: { storage: MemberStorage; source?: ExternalSource }, dir: string): string {
  if (decl.storage === 'git') {
    const inside = decl.source?.dir ? `${decl.source.dir.replace(/\\/g, '/')}/.wai/project.yaml` : '.wai/project.yaml';
    return `in ${inside} of the repository ${decl.source?.git} (commit there, then move this project's pin with \`wairon member update\`)`;
  }
  return `in ${path.join(dir, '.wai', 'project.yaml')}`;
}

/**
 * The finding for a non-contained part whose configuration names no parent:
 * exactly which line to add, and in which file or repository.
 */
function missingPartOfDetail(decl: { alias: string; storage: MemberStorage; source?: ExternalSource }, dir: string, parentId: string | undefined): string {
  const project = parentId ?? '<this project\'s id>';
  return `the part "${decl.alias}" is stored outside this project and does not say what it is a part of — add the line \`partOf: { project: ${project} }\` ${whereToEdit(decl, dir)}, so it can say what it belongs to when it is opened alone`;
}

/**
 * A part's content digest: sha256 over its spec documents in canonical form,
 * keyed by their path inside the part — so it does not move when the part's
 * storage does (storage-is-orthogonal).
 */
function contentDigestOf(dir: string, files: string[]): string {
  const documents: Record<string, unknown> = {};
  for (const file of files) {
    let document: unknown = null;
    try {
      document = readSpecFile(file);
    } catch {
      document = null;
    }
    documents[path.relative(dir, file).split(path.sep).join('/')] = document;
  }
  return `sha256:${crypto.createHash('sha256').update(canonicalize(documents)).digest('hex')}`;
}

/**
 * The members a root declares: its `members` entries, in declaration order; an
 * alias also declared under `externals` is not followed.
 */
function memberDeclarationsAt(dir: string): MemberDeclarationRead[] {
  const config = configAt(dir);
  return (config ? declaredMembers(config) : []).map((member): MemberDeclarationRead => ({
    alias: member.alias,
    path: member.path ?? member.source.path ?? member.source.git ?? member.source.hosted ?? '',
    storage: member.storage,
    source: member.source,
    ...(member.as !== undefined ? { as: member.as } : {}),
    use: member.use,
    ...(member.description !== undefined ? { description: member.description } : {}),
    ...(member.problem ? { problem: member.problem } : {}),
    ...(member.fault !== undefined ? { fault: member.fault } : {}),
  }));
}

/**
 * Walk UP from a project root to find a PARENT wairon project that declares it
 * as a member — a `members` entry of its configuration that resolves to this
 * exact root. Returns the parent root with the alias, or null when this is a top-level
 * root.
 *
 * Only a member the ancestor itself would follow counts: its path stays within
 * that ancestor's own root. `ceiling`, when given, bounds the walk — no
 * directory above it is probed. Request-scoped callers go through
 * resolveChainingParent, which supplies both the ceiling and the reach gate.
 */
export function findChainingParent(childRoot: string, ceiling?: string): ChainingParentRef | null {
  let childResolved: string;
  try {
    childResolved = path.resolve(childRoot);
  } catch {
    return null;
  }
  const bound = ceiling ? path.resolve(ceiling) : undefined;
  let dir = path.dirname(childResolved);
  for (let hops = 0; hops < 32; hops++) {
    if (bound && !isWithin(bound, dir)) break;
    if (pathExists(specPathsAt(dir).specsDir()) || pathExists(specPathsAt(dir).projectConfig())) {
      for (const member of memberDeclarationsAt(dir)) {
        if (member.problem || member.storage !== 'contained' || member.path.trim() === '') continue;
        try {
          const memberDir = path.resolve(dir, member.path);
          if (chainDirKey(memberDir) === chainDirKey(childResolved) && !projectPathEscapesRoot(dir, member.path, memberDir)) {
            return { parentRoot: dir, alias: member.alias };
          }
        } catch {
          /* a malformed path is not our member */
        }
      }
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/** Why a whole-tree walk cannot follow a member. */
export type ChainedRootSkipReason = 'escapes' | 'missing' | 'cyclic' | 'too-deep';

/**
 * Every member beneath a project root (ispec_index.inspectChainedRoots): the
 * roots a whole-tree walk follows, and the members it cannot.
 */
export interface ChainedRootsInspection {
  /** Project-relative POSIX roots in walk order, parents before their own members. */
  roots: string[];
  /** Members that cannot be followed: the member's key, its alias and form (always `members`), its path as declared, and why. */
  skipped: { mount: string; alias: string; form: 'members'; projectPath: string; reason: ChainedRootSkipReason }[];
  /**
   * Project-relative POSIX folders of every contained part in walk order: a
   * contained member holding no project content whose folder holds a .wai.
   * Apart from roots, because a part is not a project root.
   */
  parts: string[];
}

/**
 * Walk DOWN from a project root over every member beneath it, exactly as the
 * scan recurses: each path resolved against the project that declares it and
 * contained by that project's root. A member that escapes its project, points at a missing
 * directory, forms a cycle, or nests past the walk bound is reported in
 * `skipped` rather than silently dropped. A directory two members reach is
 * listed once.
 */
export function inspectChainedRoots(rootDir: string = getProjectRoot()): ChainedRootsInspection {
  const root = path.resolve(rootDir);
  const inspection: ChainedRootsInspection = { roots: [], skipped: [], parts: [] };
  const listed = new Set<string>();

  const walk = (projectDir: string, prefix: string, ancestors: ReadonlySet<string>, depth: number): void => {
    for (const member of memberDeclarationsAt(projectDir)) {
      const key = prefix ? `${prefix}::${member.alias}` : member.alias;
      // A referenced member (a `../`, git or hosted source) is no chained root (stage 8).
      if (member.storage !== 'contained') continue;
      let childDir: string;
      try {
        childDir = path.resolve(projectDir, member.path);
      } catch {
        continue; // malformed path — not a resolvable member
      }
      if (member.problem && !path.isAbsolute(member.path)) continue;
      let reason: ChainedRootSkipReason | undefined;
      if (projectPathEscapesRoot(projectDir, member.path, childDir)) reason = 'escapes';
      else if (ancestors.has(chainDirKey(childDir))) reason = 'cyclic';
      else if (!specPathExists(childDir)) reason = 'missing';
      else if (depth >= 32) reason = 'too-deep'; // the bound on chain depth
      if (reason) {
        inspection.skipped.push({ mount: key, alias: member.alias, form: 'members', projectPath: member.path, reason });
        continue;
      }
      const dirKey = chainDirKey(childDir);
      // A part is its declaring project's own subsystems, not a root of its own
      // (stage 8): listed apart when its folder holds a .wai, never walked into
      // (a part declares no members).
      if (!projectContentAt(childDir)) {
        if (!listed.has(dirKey) && specPathExists(specPathsAt(childDir).root())) {
          listed.add(dirKey);
          inspection.parts.push(path.relative(root, childDir).split(path.sep).join('/'));
        }
        continue;
      }
      if (listed.has(dirKey)) continue;
      listed.add(dirKey);
      inspection.roots.push(path.relative(root, childDir).split(path.sep).join('/'));
      walk(childDir, key, new Set([...ancestors, dirKey]), depth + 1);
    }
  };

  walk(root, '', new Set([chainDirKey(root)]), 0);
  return inspection;
}

// ---------------------------------------------------------------------------
// References: the positions a spec names other specs in.
//
// ONE table of positions drives the scan's binding and the writer's inverse,
// so the two can never disagree about where a reference lives. The loader
// rewrites the positions below into in-memory keys; the raw positions
// (trustedLinks, declared calls, auth sources, type names) stay as written
// and are only recorded.
// ---------------------------------------------------------------------------

/** The spec kinds whose references the scan binds. */
type ReferenceKind = 'subsystem' | 'component' | 'interface' | 'implementation' | 'type' | 'group';

/** Rewrites one reference at one position. */
type ReferenceMapper = (position: string, value: string) => string;

/**
 * A signatureFrom read as a method source: the head before its last dot (the
 * component) and the tail after it (the method); null when the value has no
 * dot to split at, which only a type reference can be. Whether the head
 * really names a component is the reader's question — the scan binds it as
 * one when it does, and keeps the value as a type reference when it does not.
 */
export function signatureSourceParts(value: string): { head: string; tail: string } | null {
  const dot = value.lastIndexOf('.');
  if (dot <= 0 || dot === value.length - 1) return null;
  return { head: value.slice(0, dot), tail: value.slice(dot + 1) };
}

/** A signatureFrom with its head passed through `map` at position `signatureFrom`; a value with no head is untouched. */
function mapSignatureSource(value: string, map: ReferenceMapper): string {
  const parts = signatureSourceParts(value);
  if (!parts) return value;
  const head = map('signatureFrom', parts.head);
  return head === parts.head ? value : `${head}.${parts.tail}`;
}

/**
 * A path to a type-expression slot of a stored spec: dotted field names, each
 * list field walked element by element (`methods.params.type` is the type of
 * every parameter of every method).
 */
export type TypeExpressionPath =
  | 'methods.params.type' | 'methods.returns' | 'methods.signature' | 'methods.signatureFrom'
  | 'fields.type' | 'params.type' | 'returns' | 'settings.type';

/**
 * The type-expression positions — ONE list of where a spec writes a type
 * string. Every reader and writer of a type position walks it (the scan's raw
 * and bare references, the respelling writer, the canonical re-save, a boundary
 * move's crossings), so a position added here is read and respelled
 * everywhere at once, and one left out is missed everywhere at once — which the
 * reference-position test enumerates against the schemas. An interface
 * method's `signatureFrom` is a type position only when it names no
 * `component.method` source; its readers decide that per value.
 */
export const TYPE_EXPRESSION_PATHS: Readonly<Record<TypedSpecKind, readonly TypeExpressionPath[]>> = {
  interface: ['methods.params.type', 'methods.returns', 'methods.signature', 'methods.signatureFrom'],
  type: ['fields.type', 'params.type', 'returns', 'methods.params.type', 'methods.returns', 'methods.signature'],
  component: ['settings.type'],
};

/** One type-expression slot of a document: the object holding it, its key, its path, and the method it belongs to. */
export interface TypeExpressionSlot {
  holder: Record<string, any>;
  key: string;
  path: TypeExpressionPath;
  method?: Record<string, any>;
}

/** Every string slot of `doc` at a type-expression path of its kind (TYPE_EXPRESSION_PATHS), in table order. */
export function typeExpressionSlots(kind: string, doc: unknown): TypeExpressionSlot[] {
  const out: TypeExpressionSlot[] = [];
  const paths = kind === 'interface' || kind === 'type' || kind === 'component' ? TYPE_EXPRESSION_PATHS[kind] : [];
  const walk = (node: unknown, segments: string[], at: TypeExpressionPath, method: Record<string, any> | undefined): void => {
    if (!node || typeof node !== 'object') return;
    const holder = node as Record<string, any>;
    const [head, ...rest] = segments;
    if (rest.length === 0) {
      if (typeof holder[head] === 'string') out.push({ holder, key: head, path: at, ...(method ? { method } : {}) });
      return;
    }
    const next = holder[head];
    const items = Array.isArray(next) ? next : next && typeof next === 'object' ? [next] : [];
    for (const item of items) walk(item, rest, at, head === 'methods' ? item : method);
  };
  for (const at of paths) walk(doc, at.split('.'), at, undefined);
  return out;
}

/**
 * A spec with every bound reference passed through `map` (the spec's own id untouched).
 *
 * The write path calls this BEFORE the schema fills its defaults, so a list the
 * schema defaults to [] may be absent here — a delta's new element that left
 * it out, or an `unset` that removed it. Absent reads as empty, as the schema
 * will read it; it is never a reason to throw.
 */
function mapSpecReferences<T>(kind: ReferenceKind, spec: T, map: ReferenceMapper, anotherProjects: (entry: string) => boolean = hasQualifier): T {
  switch (kind) {
    case 'subsystem': {
      const s = spec as unknown as SubsystemSpec;
      return {
        ...s,
        ...(s.group !== undefined ? { group: map('group', s.group) } : {}),
        publicInterfaces: (s.publicInterfaces ?? []).map((p) => ({
          ...p,
          ...(p.component !== undefined ? { component: map('publicInterfaces', p.component) } : {}),
          ...(p.interface !== undefined ? { interface: map('publicInterfaces', p.interface) } : {}),
          ...(p.typeDef !== undefined ? { typeDef: map('publicInterfaces', p.typeDef) } : {}),
          ...(p.from !== undefined ? { from: map('publicInterfaces', p.from) } : {}),
          ...(p.consumers ? { consumers: p.consumers.map((c) => map('publicInterfaces', c)) } : {}),
        })),
        ...(s.lifecycle ? { lifecycle: s.lifecycle.map((le) => ({ ...le, component: map('lifecycle', le.component) })) } : {}),
      } as unknown as T;
    }
    case 'component': {
      const c = spec as unknown as ComponentSpec;
      return {
        ...c,
        subsystem: map('subsystem', c.subsystem),
        ...(c.group !== undefined ? { group: map('group', c.group) } : {}),
        owns: (c.owns ?? []).map((o) => map('owns', o)),
        dependsOn: (c.dependsOn ?? []).map((d) => map('dependsOn', d)),
        ...(c.dispatch ? { dispatch: c.dispatch.map((b) => ({ ...b, component: map('dispatch', b.component) })) } : {}),
      } as unknown as T;
    }
    case 'interface': {
      const i = spec as unknown as InterfaceSpec;
      return {
        ...i,
        component: map('contract', i.component),
        // A local implements entry is a component reference like a dependsOn.
        // An `alias::name` entry is another project's extension point: raw, never
        // bound to a component key, resolved by its authored text.
        // The write path calls this before the schema reads a single string as a list.
        ...(i.implements ? { implements: ([] as string[]).concat(i.implements).map((e) => (anotherProjects(e) ? e : map('implements', e))) } : {}),
        // A method source's head is a component reference; a value with no
        // head is a raw type position the mapper is never asked about.
        ...(i.methods?.some((m) => m.signatureFrom !== undefined) ? {
          methods: i.methods.map((m) => (m.signatureFrom !== undefined
            ? { ...m, signatureFrom: mapSignatureSource(m.signatureFrom, map) }
            : m)),
        } : {}),
      } as unknown as T;
    }
    case 'implementation': {
      const impl = spec as unknown as ImplementationSpec;
      return {
        ...impl,
        contract: map('contract', impl.contract),
        methods: (impl.methods ?? []).map((m) => ({
          ...m,
          narrative: (m.narrative ?? []).map((step) => (step.targetComponent !== undefined
            ? { ...step, targetComponent: map('narrative', step.targetComponent) }
            : step)),
        })),
      } as unknown as T;
    }
    case 'type': {
      const t = spec as unknown as TypeSpec;
      return {
        ...t,
        ...(t.subsystem !== undefined ? { subsystem: map('subsystem', t.subsystem) } : {}),
        ...(t.group !== undefined ? { group: map('group', t.group) } : {}),
      } as unknown as T;
    }
    case 'group':
      return spec;
  }
}

/** Whether an authored `implements` entry carries a project qualifier: another project's `alias::name`. */
const hasQualifier = (entry: string): boolean => entry.includes('::');

/** A type string's identifiers that carry `::` (a leading `::` and `super::` included). */
function qualifiedTypeNames(typeStr: string | undefined): string[] {
  const out: string[] = [];
  for (const m of (typeStr ?? '').matchAll(/(?:^|[^A-Za-z0-9_:-])((?:::)?[A-Za-z0-9_][A-Za-z0-9_-]*(?:::[A-Za-z0-9_][A-Za-z0-9_-]*)+)/g)) {
    if (m[1].includes('::')) out.push(m[1]);
  }
  return out;
}

/** The type reference of an asserted invariant (`<type-ref>.<invariant-id>`, split at its last dot); undefined when it has none. */
function invariantTypeRef(ref: string): string | undefined {
  const at = ref.lastIndexOf('.');
  return at > 0 && at < ref.length - 1 ? ref.slice(0, at) : undefined;
}

/** An asserted invariant with its type reference passed through `map`, its invariant id kept. */
function mapInvariantRef(ref: string, map: ReferenceMapper): string {
  const typeRef = invariantTypeRef(ref);
  if (typeRef === undefined || !typeRef.includes('::')) return ref;
  const next = map('type', typeRef);
  return next === typeRef ? ref : `${next}${ref.slice(typeRef.length)}`;
}

/** The references a spec names in positions the loader leaves raw — recorded only when they carry `::`. */
function rawReferences(kind: ReferenceKind, spec: unknown): { position: string; value: string }[] {
  const out: { position: string; value: string }[] = [];
  const add = (position: string, value: string | undefined): void => {
    if (value && value.includes('::')) out.push({ position, value });
  };
  switch (kind) {
    case 'subsystem':
      for (const link of (spec as SubsystemSpec).trustedLinks ?? []) add('trustedLinks', link.subsystem);
      break;
    case 'component':
      // A component's setting types (settings[].type): type positions like a field's.
      typeSlotReferences(kind, spec).forEach((t) => add('type', t));
      break;
    case 'interface':
    case 'type':
      typeSlotReferences(kind, spec).forEach((t) => add('type', t));
      // The extension point a contract realizes: another project's export.
      if (kind === 'interface') for (const entry of (spec as InterfaceSpec).implements ?? []) add('implements', entry);
      break;
    case 'implementation':
      for (const m of (spec as ImplementationSpec).methods) {
        for (const entry of m.calls ?? []) add('calls', parseDeclaredCall(entry)?.compId);
        for (const step of m.narrative) {
          const source = (step as { auth?: { from?: string } }).auth?.from;
          if (typeof source === 'string' && source.startsWith(COMPONENT_AUTH_SOURCE)) add('auth', source.slice(COMPONENT_AUTH_SOURCE.length));
          // An asserted invariant's type reference is a type position the loader leaves raw.
          for (const ref of step.assertsInvariants ?? []) add('type', invariantTypeRef(ref));
        }
      }
      break;
    default:
      break;
  }
  return out;
}

/**
 * The qualified names (`::` forms) every type-expression slot of an interface
 * or a type writes, in table order. A display signature is read for the names
 * its structured params and returns do not already carry — a type method's
 * prose signature is its only statement of its parameter types — and a
 * signatureFrom only when it names no `component.method` source.
 */
function typeSlotReferences(kind: string, spec: unknown): string[] {
  const out: string[] = [];
  const structured = new Set<string>();
  const slots = typeExpressionSlots(kind, spec);
  for (const slot of slots) {
    const value = slot.holder[slot.key] as string;
    if (slot.path === 'methods.signature') continue;
    if (slot.path === 'methods.signatureFrom') {
      if (!signatureSourceParts(value)) out.push(value);
      continue;
    }
    for (const name of qualifiedTypeNames(value)) {
      out.push(name);
      structured.add(name);
    }
  }
  for (const slot of slots.filter((s) => s.path === 'methods.signature')) {
    for (const name of qualifiedTypeNames(slot.holder[slot.key] as string)) {
      if (structured.has(name)) continue;
      structured.add(name);
      out.push(name);
    }
  }
  return out;
}

/** The positions whose bare names may be bound through a `use` import (stage 4): collaborators. */
const IMPORTABLE_POSITIONS = new Set(['dependsOn', 'dispatch', 'narrative']);

/**
 * The bare names (no `::`) a spec writes in positions the loader leaves raw
 * and an import may supply: every type identifier of an interface method or a
 * type field, builtins and generic parameters excepted, and every declared-call
 * target. Each name once per spec and position.
 */
function bareRawReferences(kind: ReferenceKind, spec: unknown): { position: string; value: string }[] {
  const out: { position: string; value: string }[] = [];
  const seen = new Set<string>();
  const add = (position: string, value: string | undefined, generics: ReadonlySet<string> = new Set()): void => {
    if (!value || value.includes('::') || isTypeVocabulary(value) || generics.has(value.toLowerCase())) return;
    const k = `${position}|${value}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ position, value });
  };
  const lower = (set: Set<string>): Set<string> => new Set([...set].map((g) => g.toLowerCase()));
  switch (kind) {
    case 'interface': {
      const intf = spec as InterfaceSpec;
      const own = lower(interfaceGenericParameters(intf));
      for (const m of intf.methods) {
        const generics = new Set([...own, ...lower(methodGenericParameters(m))]);
        for (const ref of methodTypeRefs(m)) add('type', ref, generics);
      }
      break;
    }
    case 'type': {
      const t = spec as TypeSpec;
      for (const f of t.fields) for (const ref of fieldTypeRefs(t, f.type)) add('type', ref);
      for (const ref of signatureTypeRefs(t)) add('type', ref);
      // A type method's params and returns — or, without params, its prose signature — as the type rules read them.
      const own = lower(typeGenericParameters(t));
      for (const m of t.methods ?? []) {
        const generics = new Set([...own, ...lower(methodGenericParameters(m))]);
        for (const ref of methodTypeRefs(m)) add('type', ref, generics);
      }
      break;
    }
    case 'implementation':
      for (const m of (spec as ImplementationSpec).methods) {
        for (const entry of m.calls ?? []) add('calls', parseDeclaredCall(entry)?.compId);
      }
      break;
    default:
      break;
  }
  return out;
}

/**
 * Each qualified name inside a type string passed through `map`, the rest of
 * the string untouched: the `::` forms, and the dotted `project.name` form a
 * self-prefixed reference is written in (stage 4 records it; stage 3's
 * re-save missed it). A name the mapper does not know comes back as it was.
 */
export function respellTypeNames(typeStr: string, map: (name: string) => string): string {
  return mapTypeNames(typeStr, (_position, name) => map(name))!;
}

/** mapTypeNames, by position: each qualified name inside a type string passed through `map`. */
function mapTypeNames(typeStr: string | undefined, map: ReferenceMapper): string | undefined {
  if (typeStr === undefined) return undefined;
  return typeStr.replace(
    /(^|[^A-Za-z0-9_:.-])((?:::)?[A-Za-z0-9_][A-Za-z0-9_-]*(?:(?:::[A-Za-z0-9_][A-Za-z0-9_-]*)+|(?:\.[A-Za-z0-9_][A-Za-z0-9_-]*)+))/g,
    (_m, lead: string, name: string) => `${lead}${map('type', name)}`,
  );
}

/**
 * A component whose `dependsOn` and `owns` name each target once, in
 * first-written order. The same object when neither list repeats a target.
 */
function withUniqueTargets(spec: ComponentSpec): ComponentSpec {
  const unique = (list: string[] | undefined): string[] | undefined => (list ? [...new Set(list)] : list);
  const dependsOn = unique(spec.dependsOn);
  const owns = unique(spec.owns);
  if (dependsOn?.length === spec.dependsOn?.length && owns?.length === spec.owns?.length) return spec;
  return { ...spec, dependsOn, owns } as ComponentSpec;
}

/**
 * Every reference position of one STORED spec document, rewritten in place
 * through `map` by position — the positions the scan records an
 * AuthoredReference at (the bound ones of mapSpecReferences and the raw ones
 * of mapRawReferences), plus an L0 export entry's `from`, `component`,
 * `interface` and `typeDef`. A type position is read token by token, the
 * display signature beside it included. A field the document does not hold is
 * skipped: this reads the file as written, before any schema default.
 */
function respellStoredReferences(kind: string, doc: Record<string, unknown>, map: ReferenceMapper): void {
  const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter((v) => v && typeof v === 'object') : []);
  const at = (holder: Record<string, unknown>, key: string, position: string): void => {
    if (typeof holder[key] === 'string') holder[key] = map(position, holder[key] as string);
  };
  const each = (holder: Record<string, unknown>, key: string, position: string): void => {
    const values = holder[key];
    if (Array.isArray(values)) holder[key] = values.map((v) => (typeof v === 'string' ? map(position, v) : v));
  };
  // An L0 entry's legacy `subsystem` is its `from`, as the loader reads it.
  const published = (entries: unknown): void => {
    for (const e of list(entries)) {
      for (const key of ['from', 'subsystem', 'component', 'interface', 'typeDef']) at(e, key, 'publicInterfaces');
      each(e, 'consumers', 'publicInterfaces');
    }
  };
  switch (kind) {
    case 'system':
      published(doc.publicInterfaces);
      break;
    case 'subsystem':
      at(doc, 'group', 'group');
      published(doc.publicInterfaces);
      for (const le of list(doc.lifecycle)) at(le, 'component', 'lifecycle');
      for (const link of list(doc.trustedLinks)) at(link, 'subsystem', 'trustedLinks');
      break;
    case 'component':
      at(doc, 'subsystem', 'subsystem');
      at(doc, 'group', 'group');
      each(doc, 'owns', 'owns');
      each(doc, 'dependsOn', 'dependsOn');
      for (const b of list(doc.dispatch)) at(b, 'component', 'dispatch');
      typedSlots('component', doc, map);
      break;
    case 'interface':
      at(doc, 'component', 'contract');
      // What a contract realizes (a local abstraction or another project's extension point), a raw
      // position: a list, or a single string as an older file stores it.
      at(doc, 'implements', 'implements');
      each(doc, 'implements', 'implements');
      typedSlots('interface', doc, map);
      break;
    case 'implementation':
      at(doc, 'contract', 'contract');
      for (const m of list(doc.methods)) {
        for (const step of list(m.narrative)) {
          at(step, 'targetComponent', 'narrative');
          if (Array.isArray(step.assertsInvariants)) {
            step.assertsInvariants = step.assertsInvariants.map((ref: unknown) => (typeof ref === 'string' ? mapInvariantRef(ref, map) : ref));
          }
          const auth = step.auth as Record<string, unknown> | undefined;
          if (auth && typeof auth.from === 'string' && auth.from.startsWith(COMPONENT_AUTH_SOURCE)) {
            auth.from = `${COMPONENT_AUTH_SOURCE}${map('auth', auth.from.slice(COMPONENT_AUTH_SOURCE.length))}`;
          }
        }
        if (Array.isArray(m.calls)) {
          m.calls = m.calls.map((entry: unknown) => {
            const call = typeof entry === 'string' ? parseDeclaredCall(entry) : null;
            const next = call ? map('calls', call.compId) : undefined;
            return call && next !== call.compId ? `${next}.${call.methodName}` : entry;
          });
        }
      }
      break;
    case 'type':
      at(doc, 'subsystem', 'subsystem');
      at(doc, 'group', 'group');
      typedSlots('type', doc, map);
      break;
    default:
      break;
  }
}

/**
 * Every type-expression slot of a document (TYPE_EXPRESSION_PATHS) passed
 * through `map` token by token, in place. A signatureFrom that names a
 * `component.method` source has its component head mapped instead.
 */
function typedSlots(kind: TypedSpecKind, doc: Record<string, unknown>, map: ReferenceMapper): void {
  for (const slot of typeExpressionSlots(kind, doc)) {
    const value = slot.holder[slot.key] as string;
    slot.holder[slot.key] = slot.path === 'methods.signatureFrom' && signatureSourceParts(value)
      ? mapSignatureSource(value, map)
      : mapTypeNames(value, map);
  }
}

/**
 * A spec with every reference at a raw position (rawReferences) passed through
 * `map` — the inverse table of rawReferences, used where a raw reference is
 * rewritten into its canonical text. An interface method's display signature
 * follows its parameter and return types, token by token.
 */
function mapRawReferences<T>(kind: ReferenceKind, spec: T, map: ReferenceMapper): T {
  switch (kind) {
    case 'subsystem': {
      const s = spec as unknown as SubsystemSpec;
      return { ...s, trustedLinks: (s.trustedLinks ?? []).map((l) => ({ ...l, subsystem: map('trustedLinks', l.subsystem) })) } as unknown as T;
    }
    case 'component':
    case 'interface':
    case 'type': {
      // Every type-expression slot (TYPE_EXPRESSION_PATHS), on a copy. A type
      // source is a raw type position; a method source's head is bound, never raw.
      const copy = JSON.parse(JSON.stringify(spec)) as Record<string, unknown>;
      for (const slot of typeExpressionSlots(kind, copy)) {
        const value = slot.holder[slot.key] as string;
        if (slot.path === 'methods.signatureFrom' && signatureSourceParts(value)) continue;
        slot.holder[slot.key] = mapTypeNames(value, map);
      }
      // An `alias::name` implements entry is raw too: the extension point of another project.
      if (kind === 'interface' && Array.isArray(copy.implements)) {
        copy.implements = copy.implements.map((e: unknown) => (typeof e === 'string' && hasQualifier(e) ? map('implements', e) : e));
      }
      return copy as unknown as T;
    }
    case 'implementation': {
      const impl = spec as unknown as ImplementationSpec;
      return {
        ...impl,
        methods: impl.methods.map((m) => ({
          ...m,
          ...(m.calls ? {
            calls: m.calls.map((entry) => {
              const call = parseDeclaredCall(entry);
              const next = call ? map('calls', call.compId) : undefined;
              return call && next !== call.compId ? `${next}.${call.methodName}` : entry;
            }),
          } : {}),
          narrative: m.narrative.map((authored) => {
            const step = authored.assertsInvariants
              ? { ...authored, assertsInvariants: authored.assertsInvariants.map((ref) => mapInvariantRef(ref, map)) }
              : authored;
            const source = (step as { auth?: { from?: string } }).auth?.from;
            if (typeof source !== 'string' || !source.startsWith(COMPONENT_AUTH_SOURCE)) return step;
            const auth = (step as { auth: Record<string, unknown> }).auth;
            return { ...step, auth: { ...auth, from: `${COMPONENT_AUTH_SOURCE}${map('auth', source.slice(COMPONENT_AUTH_SOURCE.length))}` } };
          }),
        })),
      } as unknown as T;
    }
    default:
      return spec;
  }
}

/**
 * A chained subproject's implementation file paths (sourcePath, each method's
 * sourcePath, simPath) are relative to ITS root: the loader reads them against
 * it, and the member's own gate checks them there.
 * A path authored through a parent — relative to the authoring root — that
 * lands inside the member is re-expressed against the member root. Any other
 * path is taken as already member-relative (as every loaded one is) and kept
 * verbatim, so load → save stays a fixpoint.
 */
function childRelativeFilePaths(spec: ImplementationSpec, authoringRoot: string, childRoot: string): ImplementationSpec {
  const reexpress = (p: string): string => {
    if (path.isAbsolute(p)) return p;
    const rel = path.relative(childRoot, path.resolve(authoringRoot, p));
    const inside = rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
    return inside ? rel.replace(/\\/g, '/') : p;
  };
  return {
    ...spec,
    ...(spec.sourcePath ? { sourcePath: reexpress(spec.sourcePath) } : {}),
    ...(spec.simPath ? { simPath: reexpress(spec.simPath) } : {}),
    ...(spec.bindings ? { bindings: spec.bindings.map(reexpress) } : {}),
    methods: spec.methods.map((m) => (m.sourcePath ? { ...m, sourcePath: reexpress(m.sourcePath) } : m)),
  };
}

/**
 * An implementation's file paths — sourcePath, each method's sourcePath,
 * simPath — re-expressed from the root that holds the part in memory to the
 * part's own root (stage 8), where its file reads them: the inverse of the
 * scan's normalization, inside the part or not.
 */
function partRelativeFilePaths(spec: ImplementationSpec, authoringRoot: string, partRoot: string): ImplementationSpec {
  const reexpress = (p: string): string =>
    (path.isAbsolute(p) ? p : (path.relative(partRoot, path.resolve(authoringRoot, p)) || '.').split(path.sep).join('/'));
  return {
    ...spec,
    ...(spec.sourcePath ? { sourcePath: reexpress(spec.sourcePath) } : {}),
    ...(spec.simPath ? { simPath: reexpress(spec.simPath) } : {}),
    ...(spec.bindings ? { bindings: spec.bindings.map(reexpress) } : {}),
    methods: spec.methods.map((m) => (m.sourcePath ? { ...m, sourcePath: reexpress(m.sourcePath) } : m)),
  };
}

/**
 * A type's file paths — its sourcePath and each method's — re-expressed from
 * the root that holds the part in memory to the part's own root, exactly as
 * partRelativeFilePaths does an implementation's.
 */
function partRelativeTypePaths(spec: StoredTypeSpec, authoringRoot: string, partRoot: string): StoredTypeSpec {
  const reexpress = (p: string): string =>
    (path.isAbsolute(p) ? p : (path.relative(partRoot, path.resolve(authoringRoot, p)) || '.').split(path.sep).join('/'));
  return {
    ...spec,
    ...(spec.sourcePath ? { sourcePath: reexpress(spec.sourcePath) } : {}),
    ...(spec.methods ? { methods: spec.methods.map((m) => (m.sourcePath ? { ...m, sourcePath: reexpress(m.sourcePath) } : m)) } : {}),
  } as StoredTypeSpec;
}

// ---------------------------------------------------------------------------
// The scan without position: its per-root working state and the pure steps of
// its three phases (tables, then binding). The workspace owns the I/O half.
// ---------------------------------------------------------------------------

/** One reference with `::` set aside in phase one, bound in phase three. */
interface PendingReference {
  kind: ReferenceKind;
  specKey: string;
  position: string;
  authored: string;
  /** A position the loader leaves raw: recorded, never rewritten. */
  raw: boolean;
}

/** One root as the scan works on it. */
interface RawRoot {
  record: ScannedProjectRoot;
  /** The alias path from the bound root ('' for it): the key of a member whose id is taken or missing. */
  aliasPath: string;
  dir: string;
  /** Its specs: as written in phase one, keyed and bound after. */
  index: SpecIndex;
  members: MemberDeclarationRead[];
  /** Each followed member's alias → its key. */
  memberKeys: Map<string, string>;
  rawSystem: SystemSpec | null;
  localSubsystems: Set<string>;
  pending: PendingReference[];
  /** Every bare name set aside in phase one because it names no spec of the root: bound through the root's `use` imports in phase three. */
  pendingImports: PendingReference[];
}

function emptyExportTable(owner: string, level: 'subsystem' | 'project'): ResolvedExportTable {
  return { owner, level, entries: [], problems: [] };
}

/** A root's effective project id, when its configuration yields one. */
function idOf(raw: RawRoot): string | undefined {
  return raw.record.config ? effectiveProjectId(raw.record.config) ?? undefined : undefined;
}

/** A key's local id in the project keyed `project`. */
function localOf(project: string, key: string): string {
  return project && key.startsWith(`${project}::`) ? key.slice(project.length + 2) : key;
}

/** The first alias a root declares for a producer key. */
function aliasFor(raw: RawRoot, producer: string): string | undefined {
  for (const [alias, key] of raw.record.aliases) if (key === producer) return alias;
  return undefined;
}

/** The in-memory key an export entry binds to: its component, or its type. */
function exportedKey(entry: ResolvedExport): string | undefined {
  return entry.kind === 'type' ? entry.typeDef : entry.component;
}

/** A root as reference reading sees it. */
function readableOf(raw: RawRoot): ReadableProject {
  const id = idOf(raw);
  return {
    namespace: raw.record.namespace,
    ...(raw.record.parent !== undefined ? { parent: raw.record.parent } : {}),
    ...(id !== undefined ? { id } : {}),
    aliases: raw.record.aliases,
    declaredAliases: new Set([
      ...raw.members.map((m) => m.alias),
      ...(raw.record.config ? Object.keys(raw.record.config.externals ?? {}) : []),
    ]),
    subsystems: raw.localSubsystems,
  };
}

/**
 * A root's own L0 keyed into its key: `from` against its subsystems (an alias
 * of a member or external stays as written), `component`, `interface` and
 * `typeDef` against their source — an item re-exported from another project is
 * a public name there and stays as written.
 */
function keyedSystem(system: SystemSpec | null, key: string, subsystems: ReadonlySet<string>): SystemSpec | null {
  if (!system || !key) return system;
  return {
    ...system,
    publicInterfaces: system.publicInterfaces?.map((e) => {
      const source = e.from ?? e.subsystem;
      const fromProject = source !== undefined && !subsystems.has(source);
      const item = (value: string | undefined): string | undefined =>
        value === undefined || fromProject || value.includes('::') ? value : keyIn(key, value);
      const src = (value: string | undefined): string | undefined =>
        value === undefined || !subsystems.has(value) ? value : keyIn(key, value);
      return {
        ...e,
        ...(e.from !== undefined ? { from: src(e.from) } : {}),
        ...(e.subsystem !== undefined ? { subsystem: src(e.subsystem) } : {}),
        ...(e.component !== undefined ? { component: item(e.component) } : {}),
        ...(e.interface !== undefined ? { interface: item(e.interface) } : {}),
        ...(e.typeDef !== undefined ? { typeDef: item(e.typeDef) } : {}),
      };
    }),
  };
}

/** A type expression with every named reference rewritten through `rename`; a text that does not parse is kept. */
function referrerSpelling(text: string | undefined, rename: (name: string) => string): string | undefined {
  if (text === undefined) return undefined;
  const parsed = parseTypeExpression(text, 'returns');
  if (!parsed.expression) return text;
  const walk = (expr: TypeExpression): TypeExpression => {
    const args = expr.args.map(walk);
    return (expr.form === 'named' || expr.form === 'applied') && !isTypeVocabulary(expr.name!) ? { ...expr, name: rename(expr.name!), args } : { ...expr, args };
  };
  return canonicalTypeText(walk(parsed.expression));
}

/** One export method spelled as the referrer writes it: every named type through `rename`, no source of its own. */
function spelledForReferrer(method: MethodSignature, rename: (name: string) => string): MethodSignature {
  const { signatureFrom: _source, effectInherited: _mark, ...rest } = method;
  return {
    ...rest,
    returns: referrerSpelling(method.returns, rename) ?? method.returns,
    ...(method.params ? { params: method.params.map((p) => ({ ...p, type: referrerSpelling(p.type, rename) ?? p.type })) } : {}),
  };
}

/**
 * The git and hosted members and externals a root declares, and its staged
 * externals whatever their source (a staged producer is composed from its pin,
 * never read live), each with the producer id its declaration names (parts are
 * no producers).
 */
function pinnedKindDeclarations(raw: RawRoot): Record<string, string> {
  const config = raw.record.config;
  const declared: Record<string, string> = {};
  if (!config) return declared;
  for (const e of declaredExternals(config)) {
    if (!e.problem && (e.sourceGit !== undefined || e.sourceHosted !== undefined || e.stage !== undefined)) declared[e.alias] = e.project;
  }
  for (const m of declaredMembers(config)) {
    if (m.problem || raw.members.some((d) => d.kind === 'part' && d.alias === m.alias)) continue;
    if (m.storage === 'git' || m.storage === 'hosted') declared[m.alias] = m.alias;
  }
  return declared;
}

/** A root's inputs lock read through the file store; null when absent or unreadable (a scan never fails on it). */
function readRootInputsLock(raw: RawRoot): InputsLock | null {
  const file = path.join(specPathsAt(raw.dir).root(), 'inputs.lock.yaml');
  try {
    if (!specPathExists(file)) return null;
    const parsed = InputsLockSchema.safeParse(readTreeDocument(file) ?? {});
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** A root's pinned snapshot file of one alias read through the file store; absent when missing or unreadable. */
function readRootSnapshot(raw: RawRoot, alias: string): SurfaceSnapshot | undefined {
  const file = path.join(specPathsAt(raw.dir).root(), 'externals', `${alias}.yaml`);
  try {
    return specPathExists(file) ? SurfaceSnapshotSchema.parse(readTreeDocument(file)) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Step 22: per root, its inputs lock and its .wai/externals snapshot files,
 * and which of its git and hosted members and externals hold a pin, as
 * reference_resolver.pins decides it (a snapshot counts only with its lock
 * entry).
 */
function rootPins(raw: RawRoot): PinnedExternal[] {
  const declared = pinnedKindDeclarations(raw);
  const snapshots: Record<string, SurfaceSnapshot> = {};
  for (const alias of Object.keys(declared)) {
    const snapshot = readRootSnapshot(raw, alias);
    if (snapshot) snapshots[alias] = snapshot;
  }
  return referenceResolver.pins(declared, readRootInputsLock(raw), snapshots);
}

/**
 * The methods of other projects' export entries a signatureFrom may name, per
 * referring root: `<namespace>|<alias>::<public name>.<method>` → the method,
 * its named types written as the referrer spells them (`<alias>::<public
 * name>`). A pinned input's entries come from the root's own pinned snapshot
 * (.wai/externals/<alias>.yaml), counted only as reference_resolver.pins
 * decided (a snapshot with its lock entry); a contained member's from its
 * live L0 table. A method that names a source of its own is left out: sources
 * do not chain.
 */
function exportMethodsOf(raws: RawRoot[], pinsOf: ReadonlyMap<string, PinnedExternal[]>): Map<string, MethodSignature> {
  const out = new Map<string, MethodSignature>();
  const byKey = new Map(raws.map((r) => [r.record.namespace, r] as const));
  const last = (id: string): string => id.split('::').pop()!.split('.').pop()!;
  for (const raw of raws) {
    const ns = raw.record.namespace;
    // A contained member's live L0 entries.
    for (const [alias, key] of raw.record.aliases) {
      const producer = byKey.get(key);
      const table = producer?.record.exports;
      if (!producer || !table) continue;
      const typeNames = new Map<string, string>();
      for (const e of table.entries) if (e.kind === 'type' && e.typeDef) typeNames.set(last(e.typeDef), e.publicName);
      const rename = (name: string): string => `${alias}::${typeNames.get(last(name)) ?? last(name)}`;
      for (const entry of table.entries) {
        if (entry.kind !== 'component' || !entry.component) continue;
        const contracts = producer.index.interfaces.filter((i) => (entry.interface ? i.id === entry.interface : i.component === entry.component));
        for (const method of contracts.flatMap((i) => i.methods)) {
          if (method.signatureFrom !== undefined) continue;
          out.set(`${ns}|${alias}::${entry.publicName}.${method.name}`, spelledForReferrer(method, rename));
        }
      }
    }
    // A pinned input's entries: only a snapshot with its lock entry counts (step 22).
    for (const pin of pinsOf.get(ns) ?? []) {
      const snapshot = pin.snapshot;
      if (!pin.entry || !snapshot || raw.record.aliases.has(pin.alias)) continue;
      const publicOf = new Map((snapshot.exportedTypes ?? []).map((t) => [t.type, t.id] as const));
      const closure = new Set(snapshot.types.map((t) => t.id));
      const rename = (name: string): string => (closure.has(name) ? `${pin.alias}::${publicOf.get(name) ?? last(name)}` : name);
      for (const entry of snapshot.interfaces) {
        for (const method of entry.methods) {
          out.set(`${ns}|${pin.alias}::${entry.id}.${method.name}`, spelledForReferrer(method as MethodSignature, rename));
        }
      }
    }
  }
  return out;
}

/**
 * Phase two: every root's L1 tables and L0 table through the pure export
 * resolver, each after the producers its L0 re-exports from; a producer met
 * again on its own resolution path is handed on as null (a named cycle).
 */
function resolveFamilyTables(raws: RawRoot[]): void {
  const byKey = new Map(raws.map((r) => [r.record.namespace, r] as const));
  const done = new Set<string>();
  const resolving = new Set<string>();
  const resolve = (raw: RawRoot): ResolvedExportTable | null => {
    const key = raw.record.namespace;
    if (done.has(key)) return raw.record.exports;
    if (resolving.has(key)) return null;
    resolving.add(key);
    try {
      const { subsystems, components, interfaces, types } = raw.index;
      // Step 10: the root's L1 tables.
      const subsystemTables = resolveSubsystemTables(subsystems, components, interfaces, types);
      // Step 11: the L0 table, after every producer its entries name.
      const producerTables = new Map<string, ResolvedExportTable | null>();
      const audienceOf = new Map<string, string>();
      for (const e of raw.record.system?.publicInterfaces ?? []) {
        const source = e.from ?? e.subsystem;
        const producerKey = source !== undefined ? raw.record.aliases.get(source) : undefined;
        if (producerKey === undefined || producerTables.has(producerKey)) continue;
        const producer = byKey.get(producerKey);
        producerTables.set(producerKey, producer ? resolve(producer) : null);
        audienceOf.set(producerKey, 'project');
      }
      raw.record.subsystemExports = subsystemTables;
      raw.record.exports = resolveProjectTable(raw.record.system, subsystems, components, interfaces, types, subsystemTables, {
        namespace: key,
        aliases: raw.record.aliases,
        producerTables,
        audienceOf,
      });
      // A re-export of a name its producer renamed is told the new name.
      followProducerRenames(raw.record.exports, (source) => {
        const key = raw.record.aliases.get(source);
        const producer = key !== undefined ? byKey.get(key) : undefined;
        return producer?.record.exports ? { table: producer.record.exports, specs: producer.index } : undefined;
      });
      done.add(key);
      return raw.record.exports;
    } finally {
      resolving.delete(key);
    }
  };
  raws.forEach((raw) => resolve(raw));
}

/**
 * Steps 20-21: the scan sources of one root, as the reference resolver reads
 * them: its id and own L0 table, and each alias it declares (a part; a member
 * or external with the live table the scan resolved, or a pinned kind) with
 * its `use` imports. No pins, no excerpt, no foreign snapshots, not complete:
 * a pinned kind or a producer out of reach stays outside, for the owner's
 * gate to resolve against its pin.
 */
function scanSources(raw: RawRoot, raws: RawRoot[]): ReferenceSources {
  const config = raw.record.config;
  const source = (alias: string, pinnedKind: boolean, uses: string[], section: AliasSection): AliasSource => {
    const part = raw.members.some((m) => m.kind === 'part' && m.alias === alias);
    const key = part || pinnedKind ? undefined : raw.record.aliases.get(alias);
    const table = key === undefined ? undefined : raws.find((r) => r.record.namespace === key)?.record.exports;
    return { alias, part, pinnedKind: !part && pinnedKind, ...(table ? { table } : {}), uses: part ? [] : uses, section };
  };
  const aliases = config ? [
    ...declaredMembers(config).filter((m) => !m.problem).map((m) => source(m.alias, m.storage === 'git' || m.storage === 'hosted', m.use, 'members')),
    ...declaredExternals(config).filter((e) => !e.problem).map((e) => source(e.alias, e.sourceGit !== undefined || e.sourceHosted !== undefined || e.stage !== undefined, e.use, 'externals')),
  ] : [];
  return { ownId: idOf(raw) ?? '', ownTable: raw.record.exports, aliases, foreign: [], complete: false };
}

/** What binding one authored reference answers: the value kept in memory, and the reference recorded. */
interface BoundAuthored {
  value: string;
  reference?: Omit<AuthoredReference, 'specId' | 'position'>;
}

/**
 * Step 13: bind one reference with `::` written in `raw` — local first, then
 * by form — and say what it bound to, the value the loader keeps in memory,
 * and the text the writer would emit for it. Every alias form goes to the
 * reference resolver with the root's scan sources (step 20).
 */
function bindAuthored(
  raw: RawRoot,
  raws: RawRoot[],
  readables: ReadableProject[],
  authored: string,
  sources: ReferenceSources = scanSources(raw, raws),
): BoundAuthored {
  const key = raw.record.namespace;
  const landing = landReference(readables, authored, key);
  // Step 20: the alias form, answered by the reference resolver over the scan sources.
  if (landing.form === 'alias') return aliasBinding(raw, authored, referenceResolver.resolve(authored, sources));
  if (landing.kind === 'outside' || landing.kind === 'unresolved') {
    return { value: authored, reference: { authored, form: landing.form, binding: landing.kind, resolved: authored } };
  }
  // A subsystem segment of the referring project qualifies a local item.
  if (!landing.form) return { value: keyIn(key, authored) };
  const producer = raws.find((r) => r.record.namespace === landing.project)!;
  const target = keyIn(landing.project, landing.name);
  const entries = producer.record.exports.entries;
  if (landing.project === key) {
    return { value: target, reference: { authored, form: landing.form, binding: 'local', resolved: target, producer: key, rewrite: landing.name } };
  }
  const alias = aliasFor(raw, landing.project);
  const entry = entries.find((e) => e.publicName === landing.name && exportedKey(e) === target)
    ?? entries.find((e) => exportedKey(e) === target);
  const aliasText = alias ?? idOf(producer);
  const binding: ReferenceBinding = alias !== undefined ? (entry ? 'exported' : 'unexported') : 'undeclared';
  return {
    value: target,
    reference: {
      authored, form: landing.form, binding, resolved: target, producer: landing.project,
      ...(entry && binding === 'exported' ? { publicName: entry.publicName } : {}),
      ...(aliasText ? { rewrite: `${aliasText}::${entry?.publicName ?? landing.name}` } : {}),
    },
  };
}

/** The producer key an answer landed in: the referring root itself for the own step, else the key its alias names. */
function answerProducerKey(raw: RawRoot, answer: ReferenceAnswer): string | undefined {
  if (answer.source === 'own') return raw.record.namespace;
  return answer.alias !== undefined ? raw.record.aliases.get(answer.alias) : undefined;
}

/**
 * Step 20 for one alias form: a producer the scan read binds exported (to its
 * entry's canonical target) or unexported (to its spec of that local id); a
 * part's alias, a pinned kind or a producer out of reach keeps the text as
 * written (unresolved with the hint, or outside).
 */
function aliasBinding(raw: RawRoot, authored: string, answer: ReferenceAnswer): BoundAuthored {
  const producer = answerProducerKey(raw, answer);
  if ((answer.binding === 'exported' || answer.binding === 'unexported') && producer !== undefined) {
    const name = authored.slice(authored.indexOf('::') + 2);
    const resolved = (answer.export && exportedKey(answer.export)) ?? keyIn(producer, name);
    return {
      value: resolved,
      reference: {
        authored, form: 'alias', binding: answer.binding, resolved, producer,
        ...(answer.binding === 'exported' && answer.publicName ? { publicName: answer.publicName } : {}), rewrite: authored,
      },
    };
  }
  return { value: authored, reference: { authored, form: 'alias', binding: answer.binding, resolved: authored, ...(answer.hint ? { hint: answer.hint } : {}) } };
}

/**
 * Step 21 for one bare name: bound through the reference resolver with the
 * root's scan sources, the suppliers taken from its imports only (an explicit
 * name beating a `*`): one supplier binds exported, two are ambiguous, an
 * import of a producer the scan did not read keeps it as written (outside),
 * otherwise it is unresolved with the hint the resolver gives.
 */
function bindImport(raw: RawRoot, sources: ReferenceSources, p: PendingReference): { value: string; reference: AuthoredReference } {
  const local = keyIn(raw.record.namespace, p.authored);
  const base = { specId: p.specKey, position: p.position, authored: p.authored, form: 'import' as const };
  const answer = referenceResolver.resolve(p.authored, sources, p.position === 'type' ? 'type' : 'component');
  const producer = answerProducerKey(raw, answer);
  if (answer.binding === 'exported' && answer.source === 'live' && producer !== undefined) {
    const target = (answer.export && exportedKey(answer.export)) ?? local;
    const key = nameKey(p.authored);
    const byName = sources.aliases.some((a) => a.alias === answer.alias && a.uses.some((u) => u !== '*' && nameKey(u) === key));
    return {
      value: target,
      reference: {
        ...base, binding: 'exported', resolved: target, producer, ...(answer.publicName ? { publicName: answer.publicName } : {}),
        rewrite: p.authored, importedVia: `${answer.alias} (${byName ? 'by name' : 'by *'})`,
      },
    };
  }
  const via = answer.providers?.join(', ') ?? answer.alias;
  return {
    value: local,
    reference: { ...base, binding: answer.binding, resolved: local, ...(via ? { importedVia: via } : {}), ...(answer.hint ? { hint: answer.hint } : {}) },
  };
}

/** Phase three at one root: bind every reference set aside, record it, and put the bound value in the spec. */
/**
 * The text one type position of an interface or a type holds, addressed by the
 * path a respelling names (methods.save.params.key, methods.save.returns,
 * fields.createdAt, params.listener, returns); undefined when the spec no
 * longer holds it.
 */
function typePositionText(spec: Record<string, any>, at: string): string | undefined {
  const [head, name, member, param] = at.split('.');
  const named = (list: unknown, key: string | undefined): Record<string, any> | undefined =>
    (Array.isArray(list) ? list.find((x) => x?.name === key) : undefined);
  if (head === 'returns') return spec.returns;
  if (head === 'params') return named(spec.params, name)?.type;
  if (head === 'fields') return named(spec.fields, name)?.type;
  if (head !== 'methods') return undefined;
  const method = named(spec.methods, name);
  return member === 'returns' ? method?.returns : named(method?.params, param)?.type;
}

/**
 * The text every params-bearing method of every root derives from its params
 * AS THE FILE SPELLS THEM, keyed `<interface|type>|<spec key>|<method>` — what
 * step 23 compares a stale stored text against, so a text that differs only
 * because its params are stored in alias spellings is not reported twice. A
 * sourced method stores no text and is left out.
 */
function writtenSignatureTexts(raws: RawRoot[]): Map<string, string> {
  const texts = new Map<string, string>();
  const record = (kind: 'interface' | 'type', specId: string, methods: ReadonlyArray<Parameters<typeof deriveMethodSignature>[0] & { signatureFrom?: string }>): void => {
    for (const m of methods) {
      if (m.signatureFrom !== undefined) continue;
      const derived = deriveMethodSignature(m);
      if (derived !== undefined) texts.set(`${kind}|${specId}|${m.name}`, derived);
    }
  };
  for (const raw of raws) {
    for (const intf of raw.index.interfaces) record('interface', intf.id, intf.methods ?? []);
    for (const type of raw.index.types) record('type', type.id, type.methods ?? []);
  }
  return texts;
}

/**
 * spec_index_impl.listProjectRoots step 18 — every root's interfaces and types
 * read under the type grammar (interface_spec.canonicalTypes,
 * type_spec.canonicalTypes), in place on the root's index: each structured
 * type position respelled to its canonical text in memory, so every consumer
 * reads one spelling. Run on the specs as read, before any reference is
 * bound, so a respelling compares the file's own text. Answers the stored
 * aliases and the positions that are not canonical, located by spec and path.
 */
function canonicalizeRootTypes(raws: RawRoot[]): TypeSpellingFacts {
  const facts = emptyTypeSpellingFacts();
  for (const raw of raws) {
    raw.index.interfaces = raw.index.interfaces.map((intf) => {
      const read = interfaceCanonicalTypes(intf);
      facts.respellings.push(...read.respellings);
      facts.problems.push(...read.problems);
      return read.spec;
    });
    raw.index.types = raw.index.types.map((type) => {
      const read = typeCanonicalTypes(type);
      facts.respellings.push(...read.respellings);
      facts.problems.push(...read.problems);
      return read.spec;
    });
    // A component's setting types (settings[].type), read as a field's are.
    raw.index.components = raw.index.components.map((component) => {
      const read = componentCanonicalTypes(component);
      facts.respellings.push(...read.respellings);
      facts.problems.push(...read.problems);
      return read.spec;
    });
  }
  return facts;
}

function bindRootReferences(raw: RawRoot, raws: RawRoot[], readables: ReadableProject[]): void {
  const bound = new Map<string, Map<string, string>>();
  // Steps 20-21: the root's scan sources, gathered once for every reference it writes.
  const sources = scanSources(raw, raws);
  for (const p of raw.pending) {
    const { value, reference } = bindAuthored(raw, raws, readables, p.authored, sources);
    if (reference) raw.record.authoredReferences.push({ specId: p.specKey, position: p.position, ...reference });
    if (p.raw) continue;
    const perSpec = bound.get(p.specKey) ?? new Map<string, string>();
    perSpec.set(`${p.position}|${p.authored}`, value);
    bound.set(p.specKey, perSpec);
  }
  // Step 21: every bare name set aside, bound through the resolver over the root's imports.
  for (const p of raw.pendingImports) {
    const { value, reference } = bindImport(raw, sources, p);
    raw.record.authoredReferences.push(reference);
    if (p.raw || reference.binding !== 'exported') continue;
    const perSpec = bound.get(p.specKey) ?? new Map<string, string>();
    perSpec.set(`${p.position}|${keyIn(raw.record.namespace, p.authored)}`, value);
    bound.set(p.specKey, perSpec);
  }
  if (bound.size === 0) return;
  const rebind = <T extends { id: string }>(kind: ReferenceKind, spec: T): T => {
    const perSpec = bound.get(spec.id);
    return perSpec ? mapSpecReferences(kind, spec, (position, value) => perSpec.get(`${position}|${value}`) ?? value) : spec;
  };
  const index = raw.index;
  index.subsystems = index.subsystems.map((s) => rebind('subsystem', s));
  index.components = index.components.map((c) => rebind('component', c));
  index.interfaces = index.interfaces.map((i) => rebind('interface', i));
  index.implementations = index.implementations.map((m) => rebind('implementation', m));
  index.types = index.types.map((t) => rebind('type', t));
}

// ---------------------------------------------------------------------------
// Pure structural helpers
// ---------------------------------------------------------------------------

/**
 * The pattern component that owns `id` via its `owns` list (at most one — the
 * SHARED_OWNED_MEMBER rule forbids two owners), or null. An owned member nests
 * physically under its owner because the owner owns its *implementation*; an
 * interface/port reference uses `dependsOn` and stays a flat sibling instead.
 */
function findOwner(id: string, components: ComponentSpec[]): ComponentSpec | null {
  const { localId } = splitNamespace(id);
  return components.find((c) => {
    const { localId: cLocalId } = splitNamespace(c.id);
    if (cLocalId === localId) return false;
    return (c.owns ?? []).some(ownedId => {
      const { localId: ownedLocalId } = splitNamespace(ownedId);
      return ownedLocalId === localId;
    });
  }) ?? null;
}

/** Whether two paths name the same place (case-insensitively on Windows). */
function samePlace(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** Whether a flat-layout folder holds spec files at any depth: a group nests them in folders of its chain. */
function holdsSpecFiles(dir: string): boolean {
  return listSpecFiles(dir).length > 0;
}

function moveComponentFolder(fromDir: string, toDir: string): boolean {
  if (path.normalize(fromDir) === path.normalize(toDir)) return false;
  if (!ioFiles.exists(fromDir) || ioFiles.exists(toDir)) return false; // don't clobber
  ensureDir(path.dirname(toDir));
  renamePath(fromDir, toDir);
  return true;
}

/**
 * Validate a spec object against its schema before it is written to disk, so a
 * malformed delta (e.g. via sdd_update_spec) fails loudly instead of writing a
 * corrupt file that only surfaces on the next scan. Returns the parsed value
 * (with schema defaults applied).
 */
/** One rendering for writer-schema refusals — shared by parseOrThrow and the dry-run so validate-time output is byte-comparable with the mid-write error it predicts. */
function formatZodIssues(error: z.ZodError): string {
  return error.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}

function parseOrThrow<S extends z.ZodTypeAny>(schema: S, value: unknown, kind: string, id: string): z.infer<S> {
  const res = schema.safeParse(value);
  if (!res.success) {
    throw new Error(`Refusing to write invalid ${kind} spec "${id}": ${formatZodIssues(res.error)}`);
  }
  return res.data;
}

// Freshness signature over file paths + mtimes + sizes, so a long-running
// process (the MCP server) notices external YAML edits.
const SIGNATURE_TTL_MS = 2000;

/**
 * The code-linkage lists of an implementation a delta REPLACES rather than
 * merges: injectedParams states the realization's leading (and trailing)
 * parameters in order, bindings its binding modules — each the code's reality
 * stated whole, where an entry left over from an earlier statement is itself a
 * finding (UNUSED_INJECTED_PARAM, BINDING_UNREAD). A removal marker still
 * merges, removing one value and keeping the rest.
 */
const REPLACED_LINKAGE_LISTS: ReadonlySet<string> = new Set(['injectedParams', 'bindings']);

/** The top-level field of a spec a reference position sits under, for a change report's path. */
function respelledField(kind: string, position: string): string {
  switch (position) {
    case 'narrative':
    case 'calls':
    case 'auth':
      return 'methods';
    case 'type':
      return kind === 'type' ? 'fields' : 'methods';
    case 'contract':
      return kind === 'interface' ? 'component' : 'contract';
    default:
      return position;
  }
}

/**
 * What a no-change answer says of a list the delta restated with stored
 * elements left out: lists upsert, so what it leaves out is kept — and the
 * one way to remove an element is a delete marker beside its name.
 */
function omittedListNotices(kind: string, stored: Record<string, any>, delta: Record<string, unknown>): string[] {
  const out: string[] = [];
  const fields = kind === 'type' ? ['methods', 'fields'] : kind === 'interface' || kind === 'implementation' ? ['methods'] : [];
  for (const field of fields) {
    const given = delta[field];
    if (!Array.isArray(given) || given.length === 0) continue;
    const named = new Set(given.map((e) => (e && typeof e === 'object' ? (e as { name?: unknown }).name : undefined)).filter((n): n is string => typeof n === 'string'));
    const kept = (Array.isArray(stored[field]) ? stored[field] : []).map((e: { name?: unknown }) => e?.name).filter((n: unknown): n is string => typeof n === 'string' && !named.has(n));
    if (kept.length === 0) continue;
    out.push(
      `${field}: the delta left out ${kept.map((n: string) => `"${n}"`).join(', ')}, and a list delta upserts — what it leaves out is kept, never removed. `
      + `To remove one, name it with a delete marker: {"${field}": [{"name": "${kept[0]}", "action": "delete"}]}.`,
    );
  }
  return out;
}

/** One `::`-segment of an id a path is built from: letters, digits, `-` and `_`, never a separator or a dot. */
const PATH_SAFE_SEGMENT = /^[A-Za-z0-9_-]+$/;

/**
 * Why an id cannot be turned into a path, or null when it can: every
 * `::`-segment (a leading `::` aside) is letters, digits, `-` and `_` — no
 * path separator, no `.` or `..` segment, nothing a filesystem reads as a step
 * out of the folder the id is placed in.
 */
function pathSafeIdProblem(id: string): string | null {
  if (typeof id !== 'string' || id === '') return 'it is empty';
  const segments = id.split('::');
  const named = id.startsWith('::') ? segments.slice(1) : segments;
  const bad = named.find((s) => !PATH_SAFE_SEGMENT.test(s));
  if (bad === undefined) return null;
  if (/[\\/]/.test(bad)) return `"${bad}" holds a path separator`;
  if (bad === '' ) return 'it has an empty segment';
  if (/^\.+$/.test(bad) || bad.includes('.')) return `"${bad}" holds a dot`;
  return `"${bad}" holds a character outside letters, digits, "-" and "_"`;
}

/** Refuse, before any path is built, an id that is not path-safe (pathSafeIdProblem). */
function assertPathSafe(id: string, what: string): void {
  const problem = pathSafeIdProblem(id);
  if (problem !== null) {
    throw new Error(`not-an-id: the ${what} id "${id}" cannot name a spec — ${problem}. An id becomes a folder or a file name, so it is a plain id (letters, digits, "-" and "_", qualified by "::"), never a path. Nothing was written.`);
  }
}

/** Whether a document found at an id's path is stored under exactly that id (its last segment), case included. */
function storedUnder(storedId: unknown, askedId: string): boolean {
  return typeof storedId !== 'string' || storedId === askedId.split('::').pop();
}

// ---------------------------------------------------------------------------
// Status promotion types (see collectPromotableSpecs)
// ---------------------------------------------------------------------------

export type SpecKind = 'subsystem' | 'component' | 'interface' | 'implementation';

export interface PromotableSpec {
  kind: SpecKind;
  id: string;
  /** The current (pre-promotion) status — captured so callers can revert. */
  status: SpecStatus;
}

/**
 * Options for the spec save functions.
 * `allowStatusDemotion`: by default a re-save carrying status 'draft' does NOT
 * demote an existing 'design'/'complete' spec (the add tools always pass
 * 'draft', and re-adding must not silently reopen a locked spec). An explicit
 * status change via sdd_update_spec sets this to make deliberate demotion work.
 */
export interface SaveSpecOptions {
  allowStatusDemotion?: boolean;
  /**
   * Keep the existing `updatedAt` instead of re-stamping it — for a MECHANICAL
   * re-save that changes no authored content (the lock's status promotion).
   * Stamping there claimed the spec had been edited, so freezing a tree was
   * indistinguishable from designing it in a diff, and every lock dirtied two
   * lines per spec where the status flip alone is one.
   */
  preserveUpdatedAt?: boolean;
  /**
   * Interface writes only: the methods whose wire endpoint the caller states
   * the removal of (an update that unsets it). A restatement that never
   * mentions an endpoint keeps the stored one; a removal the caller asked for
   * is never carried forward again.
   */
  removedEndpoints?: ReadonlySet<string>;
}

/** The methods that held a wire endpoint in `before` and hold none in `after`: the removals an update stated. */
function removedEndpointsOf(before: Record<string, any>, after: Record<string, any>): ReadonlySet<string> {
  const kept = new Map<string, boolean>((after.methods ?? []).map((m: any) => [m.name as string, m.endpoint !== undefined && m.endpoint !== null]));
  const removed = new Set<string>();
  for (const m of before.methods ?? []) {
    if (m.endpoint !== undefined && m.endpoint !== null && kept.get(m.name) === false) removed.add(m.name);
  }
  return removed;
}

/**
 * Hooks an AUTHORING caller injects into a write.
 *
 * `gate` sees the fully merged spec immediately before it is persisted, and
 * throws to refuse the write. It exists as an injected hook rather than a direct
 * call because the spec store must not depend on the rule engine —
 * core/validation.ts (the rule engine's entry point) already reads this
 * module, so importing the validator here would close an import cycle.
 * Inversion keeps the dependency pointing one way and keeps mechanical
 * re-saves (status promotion, layout normalization, migrations) ungated: they
 * pass no hooks and behave exactly as before, which matters because a spec
 * that predates a rule must stay loadable and repairable.
 *
 * Return notices to surface alongside the write's own.
 */
export interface SpecWriteHooks {
  gate?(
    kind: 'system' | 'subsystem' | 'component' | 'interface' | 'implementation' | 'type' | 'group',
    merged: Record<string, any>,
  ): string[] | void;
  /**
   * Judge a spec the same way `gate` does but ANSWER with the rule codes
   * instead of throwing, so a caller can ask whether a shape WOULD be legal
   * without attempting the write.
   *
   * This exists for the move's alternatives search. The store holds the tree
   * and can enumerate candidate homes; the gate holds the judgement; neither
   * can answer "where could these methods live" alone. Driving that search
   * through `gate` would mean running it on caught exceptions — a search whose
   * control flow is a throw per candidate, where a genuine bug in the gate is
   * indistinguishable from a refusal.
   */
  assess?(
    kind: 'system' | 'subsystem' | 'component' | 'interface' | 'implementation' | 'type' | 'group',
    merged: Record<string, any>,
  ): string[];
}

/** The kinds `updateSpec` addresses — every level of the tree, and the type group tree beside it. */
export type WritableSpecKind =
  'system' | 'subsystem' | 'component' | 'interface' | 'implementation' | 'type' | 'group';

/** One stored spec of any level — what the kind-generic load answers and save takes. */
type StoredSpec = SystemSpec | SubsystemSpec | ComponentSpec | InterfaceSpec | ImplementationSpec | TypeSpec | GroupSpec;

/**
 * group_spec.chain — the ids from the top-level group down to `group`,
 * following `parent` through `all`. A parent that is not in `all` ends the walk
 * at the last known group, and a walk that meets a group twice ends where it
 * would have repeated, so a cycle is cut rather than followed. Pure over the
 * groups handed in; the folder of a group is this chain's ids joined under its
 * home's folder for what it holds (the types folder, the system's specs folder, a subsystem's folder).
 */
export function groupChain(group: GroupSpec, all: readonly GroupSpec[]): string[] {
  const byId = new Map(all.map((g) => [g.id, g] as const));
  const chain: string[] = [group.id];
  const seen = new Set<string>([group.id]);
  let at: GroupSpec = group;
  while (at.parent !== undefined) {
    const up = byId.get(at.parent);
    if (up === undefined || seen.has(up.id)) break;
    chain.unshift(up.id);
    seen.add(up.id);
    at = up;
  }
  return chain;
}

/**
 * group_spec.cycles — whether following `parent` from `group`, through `all`,
 * reaches `group` again. Pure over the groups handed in.
 */
export function groupCycles(group: GroupSpec, all: readonly GroupSpec[]): boolean {
  const byId = new Map(all.map((g) => [g.id, g] as const));
  const seen = new Set<string>();
  let at: string | undefined = group.parent;
  while (at !== undefined && !seen.has(at)) {
    if (at === group.id) return true;
    seen.add(at);
    at = byId.get(at)?.parent;
  }
  return false;
}


/** The zod schema of each writable kind: what a delta's keys are checked against and a write is parsed with. */
const SPEC_SCHEMAS = {
  system: SystemSpecSchema,
  subsystem: SubsystemSpecSchema,
  component: ComponentSpecSchema,
  interface: InterfaceSpecSchema,
  implementation: ImplementationSpecSchema,
  type: TypeSpecSchema,
  group: GroupSpecSchema,
} as const;

/** What a write did at one path of a stored spec. */
export type SpecChangeKind = 'set' | 'added' | 'removed' | 'cleared' | 'renumbered' | 'relocated' | 'reordered';

/**
 * ONE change a write made to a stored spec, addressed by a dotted path with
 * names and indexes: `methods.createMember.narrative.step 7.type`,
 * `dependsOn`, `description`.
 */
export interface SpecChange {
  path: string;
  /**
   * `set` a value, `added` a key/element, `removed` one, `cleared` a list. A
   * narrative is compared by step identity, so it adds two more: `renumbered`,
   * a run of unchanged steps an insert or delete shifted (before and after name
   * the ranges), and `relocated`, a jump field that followed its target.
   */
  change: SpecChangeKind;
  /** The previous value, summarized; absent when there was none. */
  before?: string;
  /** The new value, summarized; absent when there is none. */
  after?: string;
}

/**
 * The answer to an authoring write: exactly what changed, or that nothing did.
 *
 * A write that changes nothing writes nothing — `written` is false, the file's
 * `updatedAt` is untouched, and `summary` says so. Reporting success for a
 * write that changed nothing is how a typo'd delta ("dependson", a method-level
 * `unset` that no-opped) read as a completed edit for a whole session.
 */
/**
 * pinned_spec_read — a spec of another project read from the pinned snapshot
 * this project holds of it: the pin's record, read-only, never a spec of
 * this tree and never written back.
 */
export interface PinnedSpecRead {
  /** The external's alias the read went through. */
  alias: string;
  /** The producer project the alias names. */
  project: string;
  /** interface for a contract entry, type for an exported type. */
  kind: 'interface' | 'type';
  /** The public name read. */
  id: string;
  /** The pinned snapshot file, project-relative. */
  file: string;
  /** The producer's StateId the pin was taken at, when recorded. */
  stateId?: string;
  /** The snapshot's entry exactly as pinned. */
  spec: unknown;
  /**
   * Set for a type the producer does not export under its own name, read from
   * the closure its pinned shapes carry: the public names whose shapes reach it.
   */
  carriedBy?: string[];
}

/**
 * project_system_read — the L0 an `alias::name` id names, read for
 * sdd_get_spec: a member project's own L0 as stored at its root, or the reason
 * no L0 answers (a part, an external whose pin holds only its exports, a name
 * the member's L0 does not go by, a prefix that is no alias). Read-only.
 */
export interface ProjectSystemRead {
  /** The alias (or the project id) the read went through; '' for this project's own L0. */
  alias: string;
  /** The project the alias names; '' when it names none. */
  project: string;
  /** The member's root, or the external's pinned snapshot, relative to the bound project. */
  root: string;
  /** What the id names: this project's own L0, a member project, a part, an external, or nothing known. */
  source: 'own' | 'member' | 'part' | 'external' | 'unknown';
  /** The member's L0 exactly as stored; absent when no L0 answers. */
  spec?: SystemSpec;
  /** An external's exported public names, as its pin records them. */
  exports?: string[];
  /** Why no L0 answers; absent exactly when spec is set. */
  problem?: string;
}

/**
 * sdd_core::CallersToReview — the callers of one contract method whose
 * signature a write changed. Information only: never a finding, never a gate.
 */
export interface CallersToReview {
  /** The changed contract method, as `<component>.<method>`. */
  method: string;
  /** What changed in its signature, in one line. */
  change: string;
  /** Up to ten callers: calling specs as `<component>.<method>`, then code sites as `path:line`. */
  callers: string[];
  /** How many callers the lookup found; more than `callers` lists when it was capped. */
  total: number;
  /** For a method of an abstraction: each contract implementing it, at any depth, that restates the old signature, as `<contract>.<method>`. */
  implementers?: string[];
  /** The part of `implementers` further down a chain: each reports IMPLEMENTS_MISMATCH only after the level above is restated. */
  implementersLater?: string[];
}

export interface SpecChangeReport {
  kind: WritableSpecKind;
  id: string;
  /** False when the merged spec equals what is stored: nothing reached disk. */
  written: boolean;
  /**
   * True when the caller asked what the delta would do and nothing was written.
   * `written` is false for a dry run exactly as it is for a delta that changed
   * nothing, and only this field tells the two apart.
   */
  dryRun: boolean;
  /** Every change the write made; empty exactly when `written` is false. */
  changes: SpecChange[];
  /**
   * Every path the delta named that the write did not act on, each with why: a
   * key the level's schema drops (a nested typo the permissive delta cannot
   * refuse), or a value the stored spec already held. Named rather than
   * stripped — a key silently dropped is how a typo reads as a completed edit.
   */
  ineffective: string[];
  /** Store placement notices, the gate's notice-severity findings, step references a renumbering left behind, and delta notices. */
  notices: string[];
  /** The gate's warning-severity findings, each `<CODE>: <message>`. */
  warnings: string[];
  /**
   * Each type position of the merged spec the write normalised (or, on a dry
   * run, would): what the delta or the stored file wrote against the canonical
   * spelling stored. Empty when every position was already canonical, and on a
   * write that changes nothing.
   */
  respellings: TypeRespelling[];
  /** One line for people. */
  summary: string;
  /**
   * The tests that encode a method this write changed or deleted, one entry per
   * such method. Empty when the write touched no method, when the project
   * declares no test roots, or when nothing references them.
   *
   * This is what a spec pass never said: eight hosted tests once encoded
   * behaviour a committed spec had changed, and a brief that said "keep
   * existing tests green" collided with the spec because nothing listed them.
   * The write that creates the collision is the one that reports it.
   */
  testsToRevisit: TestsToRevisit[];
  /**
   * Keys the stored document on disk carries that its level's schema does not
   * know — read from the raw file, since the parse already discarded them —
   * which this write drops (or, on a dry run, would drop), each as
   * `path: value` (`status: draft` on an L0). Absent when there are none, and
   * on a write that changes nothing, because nothing is re-serialized then.
   */
  strippedKeys?: string[];
  /**
   * Each implementation method entry the write removed with a contract method
   * it removed, as `<implementation>.<method>` (on a dry run, would remove).
   * Absent when the write removed no contract method.
   */
  cascaded?: string[];
  /**
   * Every public name a consumer reaches a contract method this write removed
   * through, read before the write. Absent when no removed method is published.
   */
  published?: ExportUse[];
  /** The consumers whose specs call a removed method on a published name. Filled by the door that read them. */
  breaks?: ExternalConsumer[];
  /**
   * True when `published` names the methods whose wire endpoint the write
   * moved (sdd_set_endpoints), not methods it removed: a client spelling the
   * old route breaks until it follows. Filled by the door that read them.
   */
  rerouted?: boolean;
  /**
   * For each contract method whose signature this write changed (or, on a dry
   * run, would change), the callers to review. Information only. Absent when no
   * signature changed or nothing calls it.
   */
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
 * One component considered as a home for a set of moved methods, and what
 * putting them there would cost (method_move_candidate).
 *
 * Produced when a move is refused: a refusal that only says which rule fired
 * leaves the caller to work out where the methods CAN live, which is the search
 * this type answers. Ranked by `newDependencies` length, so the cheapest legal
 * home is first.
 */
export interface MethodMoveCandidate {
  /** The candidate component's id. */
  component: string;
  /** True when the methods could move here with no rule refusing it. */
  legal: boolean;
  /**
   * The dependencies this component does not have yet but the moved methods
   * call. Empty when it already reaches everything they need — the cheapest
   * possible home.
   */
  newDependencies: string[];
  /** What this component's dependency count would become after the move, counting `newDependencies`. */
  dependencyCount: number;
  /**
   * The project's `maxComponentDependencies` at the time of the answer, so
   * `dependencyCount` can be read without looking up the config.
   */
  dependencyLimit: number;
  /** The rule codes that would refuse the move into this component. Empty exactly when `legal` is true. */
  refusals: string[];
}

/**
 * The answer to a method move (method_move_report): what moved, every reference
 * that was re-pointed to follow it, and — when a rule refused the move — which
 * rule and where the methods could live instead.
 *
 * A move is several gated writes at once (both contracts, both implementations,
 * the target component, and every caller whose steps name the old home), so
 * `edits` carries one SpecChangeReport per spec touched rather than one flat
 * change list. Either all of them land or none do: a partial move leaves callers
 * pointing at a method that is no longer there.
 */
export interface MethodMoveReport {
  /**
   * True only when the methods now live on `to` and every edit reached disk.
   * False for a refusal and for a dry run alike; `refusals` and `dryRun` tell
   * those apart.
   */
  moved: boolean;
  /** The component the methods were taken from. */
  from: string;
  /** The component asked to receive them. */
  to: string;
  /** The method names the caller asked to move, in the order given. */
  methods: string[];
  /** One report per spec the move touched. Empty when the move was refused. */
  edits: SpecChangeReport[];
  /**
   * How many references were re-pointed to follow the methods, across every
   * kind that names a component: narrative `call`, `register` and `dispatch`
   * steps by their targetComponent, dispatch-table bindings, lifecycle
   * entrypoints, and `calls` entries by their `<component>.<method>` string.
   */
  repointed: number;
  /**
   * The rule codes that refused the move, each with what it judged. Empty
   * exactly when nothing refused it; a non-empty list means nothing reached disk.
   */
  refusals: string[];
  /**
   * Where these methods could live instead, cheapest legal home first,
   * including `to` itself so its shortfall can be read beside the others.
   * Populated only on a refusal.
   */
  alternatives: MethodMoveCandidate[];
  /** What the caller should know but nothing refused. */
  notices: string[];
  /** One line for people. */
  summary: string;
  /** True when the caller asked what the move would do and nothing was written. */
  dryRun: boolean;
  /**
   * Ids of the specs whose prose still names the old home, and wire endpoint
   * bindings that keep it. Nothing here was rewritten.
   */
  mentions: string[];
  /**
   * The specs the move created to receive the methods, each named with its kind
   * and id — `i<to>` for a target that declared no contract, `<to>_impl` for a
   * receiving contract no implementation realized — and, for an implementation,
   * the sourcePath it inherited. Empty when the target already had both, and on
   * a refusal; a dry run names what it would create.
   */
  created: string[];
  /**
   * Every edit to the debt register (.wai/project.yaml rules.conformance.carried)
   * the move made — or, on a dry run, would make: an entry anchored at a moved
   * method on the spec it left now anchors on the spec it arrived in, and a
   * covered `<from>.<method>` unit names `<to>.<method>`. Empty on a refusal.
   */
  carried: CarriedRekey[];
  /**
   * The design findings the move brings, read off a rehearsal on a copy of the
   * tree: each error and warning the result reports that the tree does not now,
   * as `<severity> <CODE> [spec] message`. Empty when it brings none or the
   * rehearsal could not run.
   */
  findings?: string[];
  /**
   * When the source is a Portal: each entry of its failure mapping whose code a
   * moved verb's own failure type held and no failure type this project owns,
   * still on the source, holds — as `<portal>: <code> → <status>`, naming the
   * moved verb. A heads-up of a likely ERROR_CODE_UNKNOWN; the entry stays.
   */
  strandedErrors?: string[];
  /**
   * The settings the move leaves out of step: each a moved method cites that
   * the target does not declare, and each source setting a moved method cited
   * that no method left on the source cites (with any settingBindings entry left
   * for it). Nothing is declared or removed automatically.
   */
  strandedSettings?: string[];
}

// ---------------------------------------------------------------------------
// The reference-field table — ONE list of where a spec names another spec.
//
// A component id and a method name are not written in one place. They sit in a
// component's dependsOn, owns and dispatch table; a subsystem's lifecycle
// entrypoints and published interfaces; the system's published interfaces; an
// interface's component and parameter types; an implementation's contract, its
// narrative targets, its `component:` credential sources and its `calls`
// entries; and an entity's componentClass and field types.
//
// Every operation that MOVES an identity has to walk that list, and the list is
// the part that goes stale: a kind added here and missed there leaves a dangling
// reference nobody finds until a later validate. So it is written once, and the
// operations differ only in their remap. `renameComponent` and `renameMethod`
// (core/provision.ts) drive it over raw files; `moveMethods` drives it over the
// typed store, because a move must be able to compute every edit before writing
// any of them.
//
// The rename traces (`previousIds` on a spec, `previousNames` on a contract
// method) are deliberately NOT in this table: they name keys that no longer
// exist, so no remap may rewrite them and no binding may qualify them. The
// loader and the writer carry them verbatim.
// ---------------------------------------------------------------------------

/** Where in a spec a reference sits, which is what decides how a remap should read it. */
export type RefPosition = 'component' | 'entity-class' | 'auth-source' | 'interface' | 'type' | 'method';

/** The `auth.from` prefix that makes a credential source a component reference. */
export const COMPONENT_AUTH_SOURCE = 'component:';

/** The level a spec file holds. */
export type SpecRefKind = 'system' | 'subsystem' | 'component' | 'interface' | 'implementation' | 'type';

/**
 * What a spec object holds, read from its shape as the loader reads it;
 * undefined for an object holding no spec at all. The order is the loader's: a
 * component and a subsystem are recognized before an interface, whose
 * `component` field a component spec would otherwise answer to.
 */
export function specKind(raw: any): SpecRefKind | undefined {
  if ('componentType' in raw) return 'component';
  if ('parentSystem' in raw) return 'subsystem';
  if ('vision' in raw) return 'system';
  if ('component' in raw && Array.isArray(raw.methods)) return 'interface';
  if ('contract' in raw && Array.isArray(raw.methods)) return 'implementation';
  if ('kind' in raw && Array.isArray(raw.fields)) return 'type';
  // A signature type carries params and returns instead of fields, and an enum
  // values instead, and a named scalar holds; a file written by hand may leave
  // its empty fields list out.
  if (raw.kind === 'signature' || raw.kind === 'enum') return 'type';
  if ('kind' in raw && typeof raw.holds === 'string') return 'type';
  return undefined;
}

/**
 * Rewrite every reference field of ONE spec object, in place, through `remap`;
 * answers whether anything changed.
 *
 * A method position is read with the component it hangs off — a dispatch
 * binding's and a lifecycle entrypoint's method, a narrative step's
 * targetMethod, and the method half of a `calls` entry — so a remap can
 * retarget the method of exactly one component. A component position is read
 * the same way round, with the method it serves where there is one, so a remap
 * can move exactly the methods it is moving and leave that component's other
 * references alone. Both halves are read as the spec WROTE them, before either
 * is rewritten.
 */
export function rewriteSpecRefs(
  raw: any,
  remap: (ref: string, position: RefPosition, owner?: string) => string,
): boolean {
  if (!raw || typeof raw !== 'object') return false;
  let changed = false;

  /** Rewrite `holder[key]` in place when it holds a reference. */
  const rewrite = (holder: any, key: string | number, position: RefPosition, owner?: string): void => {
    const ref = holder?.[key];
    if (typeof ref !== 'string') return;
    const next = remap(ref, position, owner);
    if (next !== ref) {
      holder[key] = next;
      changed = true;
    }
  };
  /** Rewrite the method name at `holder[key]`, read against the component `owner` names. */
  const rewriteMethod = (holder: any, key: string, owner: unknown): void => {
    const name = holder?.[key];
    if (typeof name !== 'string' || typeof owner !== 'string') return;
    const next = remap(name, 'method', owner);
    if (next !== name) {
      holder[key] = next;
      changed = true;
    }
  };
  /** A component/method pair, rewritten as one: the method against the component, then the component against the method. */
  const rewritePair = (holder: any, componentKey: string, methodKey: string): void => {
    const component = holder?.[componentKey];
    const method = holder?.[methodKey];
    rewriteMethod(holder, methodKey, component);
    rewrite(holder, componentKey, 'component', typeof method === 'string' ? method : undefined);
  };
  /** The entries of a list field; none when the field holds no list. */
  const entries = (list: unknown): any[] => (Array.isArray(list) ? list : []);
  /** Rewrite each reference a list field holds. */
  const rewriteEach = (list: unknown, position: RefPosition): void => {
    entries(list).forEach((_, i) => rewrite(list, i, position));
  };
  /** A published interface names the component realizing it and, optionally, its contract. */
  const rewritePublished = (list: unknown): void => {
    for (const published of entries(list)) {
      rewrite(published, 'component', 'component');
      rewrite(published, 'interface', 'interface');
    }
  };

  const kind = specKind(raw);
  if (kind === 'component') {
    rewriteEach(raw.dependsOn, 'component');
    rewriteEach(raw.owns, 'component');
    // A Portal's dispatch table carries component refs of its own, each with
    // the method that component serves the capability with.
    for (const binding of entries(raw.dispatch)) rewritePair(binding, 'component', 'method');
    // A Portal's request pipeline names each guard component with the method
    // it runs, and each guard's verbs name methods of the Portal itself.
    for (const guard of entries(raw.guards)) {
      rewritePair(guard, 'component', 'method');
      entries(guard?.verbs).forEach((_, i) => rewriteMethod(guard.verbs, String(i), raw.id));
    }
  } else if (kind === 'subsystem') {
    // Lifecycle entrypoints name components (same-subsystem by rule, but
    // rewrite defensively so a legacy/misdeclared tree can't silently dangle
    // across a migration) and the method the runtime invokes at that phase.
    for (const entrypoint of entries(raw.lifecycle)) rewritePair(entrypoint, 'component', 'method');
    rewritePublished(raw.publicInterfaces);
  } else if (kind === 'system') {
    rewritePublished(raw.publicInterfaces);
  } else if (kind === 'interface') {
    rewrite(raw, 'component', 'component');
    // A local implements entry names an abstraction as a component, a single string or a list
    // entry; an `alias::name` entry is another project's, which no local id equals.
    if (typeof raw.implements === 'string') rewrite(raw, 'implements', 'component');
    else rewriteEach(raw.implements, 'component');
    for (const method of entries(raw.methods)) {
      for (const param of entries(method?.params)) rewrite(param, 'type', 'type');
      // A signatureFrom is read both ways, as its resolver reads it: as a
      // `component.method` pair (a remap retargets the half it matches), and,
      // when that leaves it alone, as a type reference.
      const source = method?.signatureFrom;
      if (typeof source !== 'string') continue;
      const parts = signatureSourceParts(source);
      const name = parts ? remap(parts.tail, 'method', parts.head) : undefined;
      const component = parts ? remap(parts.head, 'component', parts.tail) : undefined;
      const next = parts && (component !== parts.head || name !== parts.tail)
        ? `${component}.${name}`
        : remap(source, 'type');
      if (next !== source) {
        method.signatureFrom = next;
        changed = true;
      }
    }
  } else if (kind === 'implementation') {
    rewrite(raw, 'contract', 'interface');
    for (const method of entries(raw.methods)) {
      for (const step of entries(method?.narrative)) {
        // A call, register or dispatch step names the method on its target.
        rewritePair(step, 'targetComponent', 'targetMethod');
        // A credential source names its component after the component: prefix.
        const source = step?.auth?.from;
        if (typeof source === 'string' && source.startsWith(COMPONENT_AUTH_SOURCE)) {
          const id = source.slice(COMPONENT_AUTH_SOURCE.length);
          const next = remap(id, 'auth-source');
          if (next !== id) {
            step.auth.from = `${COMPONENT_AUTH_SOURCE}${next}`;
            changed = true;
          }
        }
      }
      // `calls` is the narrative-less spelling of a call, and names the same
      // pair in one string. A reference that reads differently is still a
      // reference: left out of this table it dangles exactly as a step would.
      entries(method?.calls).forEach((entry: unknown, i: number) => {
        if (typeof entry !== 'string') return;
        const call = parseDeclaredCall(entry);
        if (!call) return;
        const component = remap(call.compId, 'component', call.methodName);
        const name = remap(call.methodName, 'method', call.compId);
        if (component === call.compId && name === call.methodName) return;
        method.calls[i] = `${component}.${name}`;
        changed = true;
      });
    }
  } else if (kind === 'type') {
    rewrite(raw, 'componentClass', 'entity-class');
    for (const field of entries(raw.fields)) rewrite(field, 'type', 'type');
    for (const param of entries(raw.params)) rewrite(param, 'type', 'type');
    rewrite(raw, 'returns', 'type');
    for (const method of entries(raw.methods)) {
      for (const param of entries(method?.params)) rewrite(param, 'type', 'type');
    }
  }

  return changed;
}

/** A value as a change report shows it: compact, and never a wall of YAML. */
function summarizeValue(value: unknown, whole = false): string {
  if (value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
  return !whole && text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

/**
 * The identity key for an element of a delta-mergeable array, or null when the
 * array has no per-element identity (a list of plain strings like `owns` or
 * `guarantees`, where wholesale replacement is the only sane semantic).
 *
 * This table is what makes the documented contract true. Arrays used to be
 * upserted only if they were explicitly listed below; everything else fell to
 * wholesale replacement, so a delta naming ONE element silently deleted every
 * element it did not mention — the same data loss already fixed for `dispatch`
 * and `lifecycle`, still live for trustedLinks, invariants, patterns, lint
 * allows, boundaries, and global requirements. Keyed here rather than guessed,
 * with a name/id fallback so a future array field inherits upsert semantics
 * instead of silently regressing to destructive replace.
 */
function identityKeyOf(field: string, item: unknown): string | null {
  if (item === null || typeof item !== 'object') return null; // string lists: replace wholesale
  const o = item as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
  switch (field) {
    case 'publicInterfaces':   return publicInterfaceKey(o);
    case 'dispatch':           return str(o.capability);
    case 'lifecycle':          return `${String(o.phase)} ${String(o.component)} ${String(o.method)}`;
    case 'emits':
    case 'subscribesTo':       return `${String(o.topic)} ${o.event === undefined ? '' : String(o.event)}`;
    case 'trustedLinks':       return str(o.subsystem);
    // lint.allow: an allow is one decision about one OCCURRENCE, so several
    // may share a code on one spec, each naming its own site. Keyed by code
    // alone a delta for one site would overwrite its neighbours.
    case 'allow':              return `${String(o.code)} ${o.at === undefined ? '' : String(o.at)}`;
    case 'findings':           return str(o.code);       // an interface method's findings
    // A Portal's failure mapping: one code answers one status.
    case 'errors':             return str(o.code);
    // A Portal's request pipeline: a guard is its component's method, run once in its place.
    case 'guards':             return str(o.component) && str(o.method) ? `${String(o.component)}.${String(o.method)}` : null;
    case 'invariants':         return str(o.id);
    case 'patterns':           return str(o.id);
    case 'boundaries':         return str(o.name);
    case 'globalRequirements': return str(o.description);
    case 'databases':          return str(o.id) ?? str(o.name);
    // A flow step's own arrays, addressed by the thing the author named them
    // for. Their `step` is a RELOCATABLE number, never an identity — a switch
    // case is the value it matches and a catch clause is the error it catches,
    // and both survive the renumbering that moves their target. (A parallel
    // arm falls to the default: named, it merges by name; unnamed, it carries
    // no identity at all and the list replaces wholesale, which is the same
    // rule everywhere else.)
    case 'cases':              return str(o.value);
    case 'catches':            return str(o.error);
    default:                   return str(o.name) ?? str(o.id);
  }
}

/**
 * A published interface's identity: the component it is bound to (and the
 * interface, when it names one). An entry NOT YET BOUND — the design-first state
 * a subsystem is authored in before its components exist — names no component,
 * so it is identified by the only thing it does say, its details.
 * Keyed by component + interface alone, every unbound entry shared one identity
 * and a delta naming one of them folded it into the first.
 *
 * Binding an unbound entry therefore changes its identity: a delta that adds a
 * component adds a bound entry beside the unbound one, which stays until it is
 * deleted by its details.
 */
function publicInterfaceKey(o: Record<string, unknown>): string | null {
  const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
  // A re-export or a type export is addressed by its source, item and name:
  // two re-exports of one component from different sources are two entries.
  const from = str(o.from);
  const typeDef = str(o.typeDef);
  if (from || typeDef) {
    const item = typeDef ? `type ${typeDef}` : str(o.component) ?? '*';
    const narrowed = str(o.interface) ? `.${String(o.interface)}` : '';
    const renamed = str(o.as) ? ` as ${String(o.as)}` : '';
    return `${from ? `${from}:` : ''}${item}${narrowed}${renamed}`;
  }
  const component = str(o.component);
  if (component) return str(o.interface) ? `${component}.${String(o.interface)}` : component;
  // Not yet bound: the details (the export kind is derived from the Portal's transport and is no longer authored).
  if (typeof o.details === 'string') return o.details;
  return null;
}

/**
 * The identity a CHANGE REPORT addresses an array element by: the merge's own
 * identity where it has one, and the step number for a narrative — so a
 * changed step reads as `narrative.step 7.type` rather than a bare index.
 */
function reportIdentityOf(field: string, item: unknown): string | null {
  if (item !== null && typeof item === 'object') {
    const step = (item as Record<string, unknown>).stepNumber;
    if (field === 'narrative' && typeof step === 'number') return `step ${step}`;
  }
  return identityKeyOf(field, item);
}

/**
 * Every difference between the stored spec and the one a write would persist,
 * as addressed paths. Arrays whose elements carry an identity are matched by
 * it, so a reordered list is not reported as a rewrite; everything else is
 * compared as a value.
 */
export function specChanges(before: unknown, after: unknown, prefix = '', whole = false): SpecChange[] {
  const at = (key: string): string => (prefix ? `${prefix}.${key}` : key);
  const isPlain = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);

  if (Array.isArray(before) && Array.isArray(after)) {
    if (after.length === 0 && before.length > 0) {
      return [{ path: prefix, change: 'cleared', before: summarizeValue(before, whole) }];
    }
    // A narrative is compared by step identity, never by position: an insert
    // renumbers every later step, which is not a rewrite of every later step.
    if ((prefix.split('.').pop() ?? prefix) === 'narrative'
      && [...before, ...after].every(i => i !== null && typeof i === 'object' && !Array.isArray(i))) {
      return narrativeChanges(before as Rec[], after as Rec[], prefix, whole);
    }
    const field = prefix.split('.').pop() ?? prefix;
    // A list of plain values (a requirement written as text or as its
    // description alike) is compared value by value: a mixed edit reads as the
    // values it added and removed, never as the whole list "set" and truncated.
    const plainKeys = (list: unknown[]): (string | null)[] => list.map((v) => plainReportKey(field, v));
    const beforePlain = plainKeys(before);
    const afterPlain = plainKeys(after);
    if ([...beforePlain, ...afterPlain].every((k) => k !== null) && (before.length > 0 || after.length > 0)) {
      if (JSON.stringify(before) === JSON.stringify(after)) return [];
      const changes: SpecChange[] = [];
      before.forEach((item, i) => {
        if (!afterPlain.includes(beforePlain[i])) changes.push({ path: prefix, change: 'removed', before: summarizeValue(item, whole) });
      });
      after.forEach((item, i) => {
        if (!beforePlain.includes(afterPlain[i])) changes.push({ path: prefix, change: 'added', after: summarizeValue(item, whole) });
      });
      // An entry kept under its text whose own fields moved (a boundary given a description).
      before.forEach((item, i) => {
        const match = after[afterPlain.indexOf(beforePlain[i])];
        if (field === 'boundaries' && match !== undefined) changes.push(...specChanges(item, match, at(String(beforePlain[i])), whole));
      });
      changes.push(...reorderOf(prefix, beforePlain as string[], afterPlain as string[], whole));
      // The same values in the same order, written in another form (text and { description }).
      if (changes.length === 0) changes.push({ path: prefix, change: 'set', before: summarizeValue(before, whole), after: summarizeValue(after, whole) });
      return changes;
    }
    const identified = [...before, ...after].every(i => reportIdentityOf(field, i) !== null);
    if (!identified) {
      return JSON.stringify(before) === JSON.stringify(after)
        ? []
        : [{ path: prefix, change: 'set', before: summarizeValue(before, whole), after: summarizeValue(after, whole) }];
    }
    const keyOf = (i: unknown): string => String(reportIdentityOf(field, i));
    const changes: SpecChange[] = [];
    for (const item of before) {
      const match = after.find(a => keyOf(a) === keyOf(item));
      if (match === undefined) changes.push({ path: at(keyOf(item)), change: 'removed', before: itemExcerpt(field, item, whole) });
      else changes.push(...specChanges(item, match, at(keyOf(item)), whole));
    }
    for (const item of after) {
      if (!before.some(b => keyOf(b) === keyOf(item))) {
        changes.push({ path: at(keyOf(item)), change: 'added', after: itemExcerpt(field, item, whole) });
      }
    }
    // Matched by identity, a moved element is not a rewrite — but the move
    // itself is an edit, and is said once for the list.
    if (field !== 'narrative') changes.push(...reorderOf(prefix, before.map(keyOf), after.map(keyOf), whole));
    return changes;
  }

  if (isPlain(before) && isPlain(after)) {
    const changes: SpecChange[] = [];
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const b = before[key];
      const a = after[key];
      if (b === undefined && a !== undefined) changes.push({ path: at(key), change: 'added', after: summarizeValue(a, whole) });
      else if (b !== undefined && a === undefined) changes.push({ path: at(key), change: 'removed', before: summarizeValue(b, whole) });
      else changes.push(...specChanges(b, a, at(key), whole));
    }
    return changes;
  }

  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  // Two long texts are shown from just before where they differ: cut at the
  // same 120 characters from the start, an edit late in a description read as
  // two identical summaries.
  if (typeof before === 'string' && typeof after === 'string') {
    const [b, a] = whole ? [before, after] : differingWindow(before, after);
    return [{ path: prefix, change: 'set', before: summarizeValue(b, whole), after: summarizeValue(a, whole) }];
  }
  return [{ path: prefix, change: 'set', before: summarizeValue(before, whole), after: summarizeValue(after, whole) }];
}

/**
 * A whole element a change report adds or removes, shown compactly. A narrative
 * step keeps its number, type, label and every jump field ahead of its prose, so
 * a cut excerpt never hides where a branch goes; any other element is summarized as is.
 */
function itemExcerpt(field: string, item: unknown, whole = false): string {
  if (field !== 'narrative' || item === null || typeof item !== 'object' || Array.isArray(item)) return summarizeValue(item, whole);
  const step = item as Record<string, unknown>;
  if (typeof step.stepNumber !== 'number') return summarizeValue(item, whole);
  const head: Record<string, unknown> = {};
  for (const key of ['stepNumber', 'type', 'label']) if (step[key] !== undefined) head[key] = step[key];
  for (const [key, value] of Object.entries(step)) {
    if (/Step$/.test(key) && typeof value === 'number') head[key] = value;
  }
  const rest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(step)) {
    if (key in head) continue;
    rest[key] = !whole && key === 'description' && typeof value === 'string' && value.length > 40 ? `${value.slice(0, 37)}...` : value;
  }
  return summarizeValue({ ...head, ...rest }, whole);
}

/**
 * The L0 lists whose entries are written as text or as an object, with the
 * object's field that text is: the two forms of one entry share one identity.
 */
const TEXT_ENTRY_KEY: Readonly<Record<string, string>> = { globalRequirements: 'description', boundaries: 'name' };

/** The text of an entry written as an object in one of those lists; null for anything else. */
function textEntryOf(field: string, value: unknown): string | null {
  const key = Object.prototype.hasOwnProperty.call(TEXT_ENTRY_KEY, field) ? TEXT_ENTRY_KEY[field] : undefined;
  if (key === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const text = (value as Record<string, unknown>)[key];
  return typeof text === 'string' ? text : null;
}

/** The identity a change report compares a plain-value list by: the value as text, a requirement or a boundary object by its text. */
function plainReportKey(field: string, value: unknown): string | null {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  return textEntryOf(field, value);
}

/** A `reordered` change when the elements both lists hold appear in another order; none otherwise. */
function reorderOf(path: string, before: string[], after: string[], whole = false): SpecChange[] {
  const kept = before.filter((k) => after.includes(k));
  const keptAfter = after.filter((k) => before.includes(k));
  if (kept.length < 2 || kept.every((k, i) => k === keptAfter[i])) return [];
  return [{ path, change: 'reordered', before: summarizeValue(kept, whole), after: summarizeValue(keptAfter, whole) }];
}

/** Two texts from shortly before their first difference, each marked as cut when it is. */
function differingWindow(before: string, after: string): [string, string] {
  if (before.length <= 120 && after.length <= 120) return [before, after];
  let at = 0;
  while (at < before.length && at < after.length && before[at] === after[at]) at++;
  const start = Math.max(0, at - 40);
  return start === 0 ? [before, after] : [`...${before.slice(start)}`, `...${after.slice(start)}`];
}

// ---------------------------------------------------------------------------
// Narrative changes by step IDENTITY.
//
// A narrative is numbered by position, so one inserted step renumbers every
// step after it and shifts every jump that points past it. Compared by number,
// inserting one step into a 97-step narrative read as 124 changes — each later
// step "set" to its predecessor's description, type and target — which buried
// the one line that mattered and made a real accidental rewrite impossible to
// spot beside it. Steps are matched by what they ARE instead: first by their
// content with every number left out, then (between those anchors) by the same
// description, label or call target, and a same-sized leftover run position by
// position — an edit in place. What is left over was added or removed.
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>;

/** The numeric jump fields a step can set directly. */
const STEP_JUMP_FIELDS = ['onTrueStep', 'onFalseStep', 'defaultStep', 'endStep', 'finallyStep', 'toStep'] as const;
/** The lists whose entries each carry a jump `step`, with the field that names an entry. */
const STEP_JUMP_LISTS = [['cases', 'value'], ['catches', 'error'], ['branches', 'name']] as const;

/** Every jump a step sets, keyed by the dotted field it sits in. */
function jumpsOf(step: Rec): Map<string, number> {
  const jumps = new Map<string, number>();
  for (const field of STEP_JUMP_FIELDS) {
    if (typeof step[field] === 'number') jumps.set(field, step[field] as number);
  }
  for (const [list, name] of STEP_JUMP_LISTS) {
    const entries = step[list];
    if (!Array.isArray(entries)) continue;
    entries.forEach((entry: Rec, i) => {
      if (entry && typeof entry.step === 'number') jumps.set(`${list}.${String(entry[name] ?? i)}.step`, entry.step);
    });
  }
  return jumps;
}

/** A step with its own number and every jump number left out: what it says, not where it sits. */
function withoutNumbers(step: Rec): Rec {
  const out: Rec = { ...step };
  delete out.stepNumber;
  for (const field of STEP_JUMP_FIELDS) delete out[field];
  for (const [list] of STEP_JUMP_LISTS) {
    if (Array.isArray(out[list])) {
      out[list] = (out[list] as Rec[]).map((entry) => {
        if (!entry || typeof entry !== 'object') return entry;
        const { step: _step, ...rest } = entry;
        return rest;
      });
    }
  }
  return out;
}

/** A value serialized with sorted keys, so two equal steps compare equal whatever order they were written in. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, (v as Rec)[k]]))
    : v));
}

/** Monotonic index pairs of a longest common subsequence under `same`. */
function commonRun<A, B>(a: A[], b: B[], same: (x: A, y: B) => boolean): [number, number][] {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table = new Uint32Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * cols + j] = same(a[i], b[j])
        ? table[(i + 1) * cols + j + 1] + 1
        : Math.max(table[(i + 1) * cols + j], table[i * cols + j + 1]);
    }
  }
  const pairs: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (same(a[i], b[j])) { pairs.push([i, j]); i++; j++; }
    else if (table[(i + 1) * cols + j] >= table[i * cols + j + 1]) i++;
    else j++;
  }
  return pairs;
}

/** Two steps that are recognisably the same step, one of them edited: same description, label or call target. */
function recognisablySame(a: Rec, b: Rec): boolean {
  if (typeof a.description === 'string' && a.description === b.description) return true;
  if (typeof a.label === 'string' && a.label === b.label) return true;
  return typeof a.targetComponent === 'string' && a.type === b.type
    && a.targetComponent === b.targetComponent && a.targetMethod === b.targetMethod;
}

/**
 * Pair the steps of two narratives by identity: exact content first, then
 * recognisably-same steps between those anchors, then equal-sized leftover
 * runs position by position. Answers ascending (old index, new index) pairs.
 */
function pairSteps(before: Rec[], after: Rec[]): [number, number][] {
  const keysBefore = before.map((s) => canonicalJson(withoutNumbers(s)));
  const keysAfter = after.map((s) => canonicalJson(withoutNumbers(s)));
  const anchors = commonRun(keysBefore, keysAfter, (x, y) => x === y);
  const pairs: [number, number][] = [];
  // Each gap between two anchors (and before the first / after the last).
  const bounds: [number, number][] = [[-1, -1], ...anchors, [before.length, after.length]];
  for (let g = 0; g < bounds.length - 1; g++) {
    const [oi, ni] = bounds[g];
    const [oj, nj] = bounds[g + 1];
    const gapBefore = before.slice(oi + 1, oj).map((step, k) => ({ step, at: oi + 1 + k }));
    const gapAfter = after.slice(ni + 1, nj).map((step, k) => ({ step, at: ni + 1 + k }));
    const similar = commonRun(gapBefore, gapAfter, (x, y) => recognisablySame(x.step, y.step))
      .map(([x, y]) => [gapBefore[x].at, gapAfter[y].at] as [number, number]);
    // Between the similar pairs, a run left over on both sides at the same
    // length is an edit in place; any other leftover is an insert or delete.
    const inner: [number, number][] = [[oi, ni], ...similar, [oj, nj]];
    for (let k = 0; k < inner.length - 1; k++) {
      const [a0, b0] = inner[k];
      const [a1, b1] = inner[k + 1];
      if (a1 - a0 === b1 - b0) for (let d = 1; d < a1 - a0; d++) pairs.push([a0 + d, b0 + d]);
      if (k < inner.length - 2) pairs.push(inner[k + 1]);
    }
    if (g < bounds.length - 2) pairs.push(bounds[g + 1]);
  }
  return pairs.sort((x, y) => x[0] - y[0]);
}

/** A step's number, or its 1-based position when it carries none. */
function numberOf(step: Rec, index: number): number {
  return typeof step.stepNumber === 'number' ? step.stepNumber : index + 1;
}

/** Contiguous runs of numbers shifted by the same amount, as `steps a-b`. */
function renumberedRuns(moves: [number, number][]): { from: string; to: string }[] {
  const runs: { from: string; to: string }[] = [];
  const range = (a: number, b: number): string => (a === b ? `step ${a}` : `steps ${a}-${b}`);
  let start = 0;
  for (let k = 1; k <= moves.length; k++) {
    const continues = k < moves.length
      && moves[k][0] === moves[k - 1][0] + 1
      && moves[k][1] - moves[k][0] === moves[start][1] - moves[start][0];
    if (continues) continue;
    const [firstOld, firstNew] = moves[start];
    const [lastOld, lastNew] = moves[k - 1];
    runs.push({ from: range(firstOld, lastOld), to: range(firstNew, lastNew) });
    start = k;
  }
  return runs;
}

/** The prose fields of a step that may name another step by number. */
const STEP_PROSE_FIELDS = ['description', 'condition', 'outcome', 'over'] as const;

/**
 * The step numbers a prose names in digits: `step 6`, `steps 7 and 8`, `steps 7-9`
 * (each number written, a range by its two ends).
 */
function stepNumbersNamed(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/\bsteps?\s+(\d+(?:\s*(?:,|and|-|\u2013|to)\s*\d+)*)/gi)) {
    for (const n of m[1].matchAll(/\d+/g)) out.push(Number(n[0]));
  }
  return [...new Set(out)];
}

/**
 * The step references a renumbering left pointing at a moved or removed step:
 * for each method whose steps an insert or delete moved, the prose it still
 * carries as stored (a text the write itself rewrote names the final numbering)
 * that writes a step number whose step now has another number or is gone. One
 * notice per reference; the text is never rewritten.
 */
export function stepReferenceNotices(before: unknown, after: unknown): string[] {
  const methodsOf = (spec: unknown): Rec[] => {
    const list = (spec as { methods?: unknown } | null)?.methods;
    return Array.isArray(list) ? list.filter((m): m is Rec => m !== null && typeof m === 'object') : [];
  };
  const out: string[] = [];
  const stored = methodsOf(before);
  for (const method of methodsOf(after)) {
    const was = stored.find((m) => m.name === method.name);
    const oldSteps = was?.narrative;
    const newSteps = method.narrative;
    if (!Array.isArray(oldSteps) || !Array.isArray(newSteps)) continue;
    const pairs = pairSteps(oldSteps as Rec[], newSteps as Rec[]);
    const oldToNew = new Map<number, number>();
    for (const [o, n] of pairs) oldToNew.set(numberOf((oldSteps as Rec[])[o], o), numberOf((newSteps as Rec[])[n], n));
    const moved = pairs.length < oldSteps.length || pairs.length < newSteps.length || [...oldToNew].some(([o, n]) => o !== n);
    if (!moved) continue;
    const oldNumbers = new Set((oldSteps as Rec[]).map((s, i) => numberOf(s, i)));
    for (const [o, n] of pairs) {
      const was0 = (oldSteps as Rec[])[o];
      const now = (newSteps as Rec[])[n];
      const at = numberOf(now, n);
      for (const field of STEP_PROSE_FIELDS) {
        const text = now[field];
        if (typeof text !== 'string' || was0[field] !== text) continue;
        for (const named of stepNumbersNamed(text)) {
          if (!oldNumbers.has(named)) continue;
          const landed = oldToNew.get(named);
          if (landed === named) continue;
          out.push(`${String(method.name)} step ${at} ${field} names step ${named}, which ${landed === undefined ? 'was removed' : `is now step ${landed}`} \u2014 a reference to check.`);
        }
      }
    }
  }
  return out;
}

/** The warnings among a hook's lines (`<CODE>: <message>`), apart from the notices (`<CODE> (notice): ...` and free text). */
export function splitGateLines(lines: readonly string[]): { warnings: string[]; notices: string[] } {
  const warnings: string[] = [];
  const notices: string[] = [];
  for (const line of lines) (/^[A-Z][A-Z0-9_]*: /.test(line) ? warnings : notices).push(line);
  return { warnings, notices };
}

/**
 * Every change between two versions of one narrative, by step identity: steps
 * added and removed, each run of unchanged steps an insert or delete shifted
 * (`renumbered`), each jump that merely followed its target (`relocated`), and
 * the field changes of a step that was really edited.
 */
function narrativeChanges(before: Rec[], after: Rec[], prefix: string, whole = false): SpecChange[] {
  const pairs = pairSteps(before, after);
  const oldToNew = new Map<number, number>();
  for (const [o, n] of pairs) oldToNew.set(numberOf(before[o], o), numberOf(after[n], n));
  const pairedOld = new Set(pairs.map(([o]) => o));
  const pairedNew = new Set(pairs.map(([, n]) => n));

  const removed: SpecChange[] = before.flatMap((step, o) => (pairedOld.has(o) ? [] : [{
    path: `${prefix}.step ${numberOf(step, o)}`, change: 'removed' as const, before: itemExcerpt('narrative', step, whole),
  }]));
  const added: SpecChange[] = after.flatMap((step, n) => (pairedNew.has(n) ? [] : [{
    path: `${prefix}.step ${numberOf(step, n)}`, change: 'added' as const, after: itemExcerpt('narrative', step, whole),
  }]));

  const edited: SpecChange[] = [];
  const relocated: SpecChange[] = [];
  const moves: [number, number][] = [];
  for (const [o, n] of pairs) {
    const oldNumber = numberOf(before[o], o);
    const newNumber = numberOf(after[n], n);
    const at = oldNumber === newNumber ? `${prefix}.step ${newNumber}` : `${prefix}.step ${newNumber} (was ${oldNumber})`;
    edited.push(...specChanges(withoutNumbers(before[o]), withoutNumbers(after[n]), at, whole));
    const oldJumps = jumpsOf(before[o]);
    const newJumps = jumpsOf(after[n]);
    for (const field of new Set([...oldJumps.keys(), ...newJumps.keys()])) {
      const was = oldJumps.get(field);
      const now = newJumps.get(field);
      if (was === now) continue;
      if (was === undefined) edited.push({ path: `${at}.${field}`, change: 'added', after: String(now) });
      else if (now === undefined) edited.push({ path: `${at}.${field}`, change: 'removed', before: String(was) });
      else if (oldToNew.get(was) === now) relocated.push({ path: `${at}.${field}`, change: 'relocated', before: String(was), after: String(now) });
      else edited.push({ path: `${at}.${field}`, change: 'set', before: String(was), after: String(now) });
    }
    // A moved step that was also edited already reads as `step N (was M)`;
    // only the untouched ones make up the renumbered runs.
    if (oldNumber !== newNumber && !edited.some((c) => c.path.startsWith(`${at}.`))) moves.push([oldNumber, newNumber]);
  }
  const renumbered: SpecChange[] = renumberedRuns(moves).map(({ from, to }) => ({
    path: prefix, change: 'renumbered', before: from, after: to,
  }));
  return [...removed, ...added, ...edited, ...renumbered, ...relocated];
}

/**
 * The delta's own verbs, at every depth — addressing and instructions, never
 * content, so they are never judged as paths that "had no effect".
 */
const DELTA_VERBS = new Set(['action', 'remove', 'captureJumps']);

/**
 * A jump field's symbolic twin. It resolves into its numeric field during the
 * merge and is gone from the stored spec afterwards, which is an effect, not a
 * silent drop.
 */
const JUMP_LABEL_TWINS = new Set([
  'onTrueLabel', 'onFalseLabel', 'defaultLabel', 'endLabel', 'finallyLabel', 'toLabel',
]);

/** Array fields whose elements carry a `label` twin rather than a `label` field. */
const LABEL_TWIN_CONTAINERS = new Set(['cases', 'catches', 'branches']);

/**
 * The KEY NAMES an array field's elements are matched by — the same table
 * `identityKeyOf` reads values from. A delta restates them to ADDRESS an
 * element, so restating one unchanged is addressing, not a failed edit.
 */
function identityFieldsOf(field: string): string[] {
  switch (field) {
    case 'dispatch':           return ['capability'];
    // Bound: component + interface; not yet bound: type + details.
    // Re-exports and type exports: from + item + interface + as.
    case 'publicInterfaces':   return ['component', 'interface', 'type', 'details', 'from', 'typeDef', 'as'];
    case 'lifecycle':          return ['phase', 'component', 'method'];
    case 'emits':
    case 'subscribesTo':       return ['topic', 'event'];
    case 'trustedLinks':       return ['subsystem'];
    case 'allow':              return ['code', 'at'];
    case 'findings':           return ['code'];
    case 'invariants':
    case 'patterns':           return ['id'];
    case 'boundaries':         return ['name'];
    case 'globalRequirements': return ['description'];
    case 'databases':          return ['id', 'name'];
    case 'cases':              return ['value'];
    case 'catches':            return ['error'];
    case 'narrative':          return ['stepNumber'];
    default:                   return ['name', 'id'];
  }
}

/**
 * A delta with every null/undefined field removed from every object in it, at
 * every depth (array elements kept, each cleaned). Null and undefined mean "no
 * change" in a delta; removing them before the merge is what makes that true
 * below the top level too, where the element merge spreads the delta over the
 * stored element and a present-but-empty key would otherwise replace it.
 */
export function withoutAbsentFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutAbsentFields);
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
    if (field === undefined || field === null) continue;
    out[key] = withoutAbsentFields(field);
  }
  return out;
}

/** Whether a delta element carries an insert/delete marker — its paths do not compare. */
function carriesEditMarker(item: unknown): boolean {
  if (item === null || typeof item !== 'object') return false;
  const o = item as Record<string, unknown>;
  return o.action !== undefined || o.remove !== undefined;
}

/**
 * The sentence for a delta that writes `signature` on a method that has params:
 * the text is derived from params and returns on every write, so the stated
 * one is never kept. Null for any other key, or when the stated text is the
 * derived one.
 */
function derivedSignatureText(key: string, written: unknown, method: unknown): string | null {
  if (key !== 'signature' || typeof method !== 'object' || method === null) return null;
  const m = method as Record<string, unknown>;
  if (!Array.isArray(m.params) || typeof m.signature !== 'string' || m.signature === written) return null;
  return `derived from params and returns: "${m.signature}"; change those instead`;
}

/**
 * Every path the delta named that the write did not act on.
 *
 * The delta arrives as a permissive record BY DESIGN — the shapes nest further
 * than any schema at the tool boundary should restate — so the top-level
 * unknown-key refusal cannot reach a typo one level down. `methods[0].descriptoin`
 * merges, is stripped by the level's schema on write, and is never mentioned:
 * the same silent drop, one depth lower. This names it instead.
 *
 * Judged against the spec the write would PERSIST and the one it replaced, both
 * read through the level's canonical schema, so a key the writer drops shows up
 * as missing and a value the stored spec already held shows up as already held.
 * Narrative arrays carrying an insert or delete are skipped whole: renumbering
 * moves every step, so a path through them proves nothing either way.
 */
export function ineffectiveDeltaPaths(
  delta: Record<string, unknown>,
  merged: Record<string, any>,
  stored: Record<string, any>,
  respellings?: ReadonlyArray<{ written: string; stored: string }>,
): string[] {
  const out: string[] = [];
  const isPlain = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  const at = (prefix: string, key: string): string => (prefix ? `${prefix}.${key}` : key);
  const say = (path: string, why: string): void => { out.push(`${path} — ${why}`); };

  const walkValue = (d: unknown, m: unknown, s: unknown, path: string, field: string): void => {
    if (Array.isArray(d)) {
      // A plain-list element written as `{ value }` with no edit marker is that
      // value, as the merge reads it: compare the value, not the wrapper.
      d = d.map((x) => (isPlain(x) && Object.keys(x).length === 1 && typeof x.value === 'string' ? x.value : x));
    }
    if (Array.isArray(d)) {
      if (!Array.isArray(m)) { say(path, 'the level does not have this field, so the write dropped it'); return; }
      // A narrative whose delta inserts or deletes renumbers everything after
      // the mutation point; no path through it can be compared honestly.
      if (field === 'narrative' && d.some(carriesEditMarker)) return;
      // A list of plain values merges value by value: each value named must be
      // in the written list, and one every value of which was held already
      // changed nothing.
      const plain = d.filter((x) => typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean');
      if (plain.length > 0) {
        const text = (v: unknown): string => plainReportKey(field, v) ?? JSON.stringify(v);
        const holds = (list: unknown, x: unknown): boolean => Array.isArray(list) && list.some((y) => text(y) === String(x));
        // A list the write reordered was acted on: its values were held, their order was not.
        const order = (list: unknown): string[] => (Array.isArray(list) ? list.map(text) : []);
        if (plain.some((x) => !holds(m, x))) say(path, 'the level does not keep this value, so the write dropped it');
        else if (plain.every((x) => holds(s, x)) && d.every((x) => plain.includes(x)) && same(order(m), order(s))) {
          // A shorter list is no request to drop the rest: list values merge.
          const unnamed = order(s).filter((y) => !plain.some((x) => String(x) === y));
          say(path, unnamed.length > 0
            ? `the stored spec already held every value named; a list delta adds values and never drops one, so ${unnamed.map((y) => `"${y}"`).join(', ')} stay${unnamed.length === 1 ? 's' : ''} — to drop one, send { value: "<entry>", action: "delete" }`
            : 'the stored spec already held this value');
        }
        if (d.every((x) => plain.includes(x) || carriesEditMarker(x))) return;
      }
      for (const element of d) {
        if (carriesEditMarker(element)) continue;      // its own refusals and notices cover it
        if (plain.includes(element)) continue;           // judged above, value by value
        // A requirement (or a boundary) written as text and one written as an object
        // are one entry: both spellings are matched by their text.
        const identityOf = (v: unknown): string | null => plainReportKey(field, v) ?? reportIdentityOf(field, v);
        const key = identityOf(element);
        if (key === null) {                             // no identity: compared as written
          if (!same(m, d)) say(path, 'the level does not keep this value, so the write dropped it');
          else if (same(s, d)) say(path, 'the stored spec already held this value');
          return;
        }
        const mMatch = (m as unknown[]).find(i => identityOf(i) === key);
        const sMatch = Array.isArray(s) ? s.find(i => identityOf(i) === key) : undefined;
        if (mMatch === undefined) { say(at(path, key), 'the write did not store this element'); continue; }
        if (!isPlain(mMatch)) continue;                  // stored as text: the text is all there is to compare
        walk(element as Record<string, unknown>, mMatch, sMatch, at(path, key), field);
      }
      return;
    }
    if (isPlain(d)) {
      if (!isPlain(m)) { say(path, 'the level does not have this field, so the write dropped it'); return; }
      walk(d, m, s, path, field);
      return;
    }
    // A type position the write respelled to its canonical form was stored, in that form.
    const respelled = typeof d === 'string' && typeof m === 'string'
      && (respellings ?? []).some((r) => r.written === d && r.stored === m);
    if (!same(m, d) && !respelled) say(path, 'the write did not store it — the level\'s schema does not keep this value');
    else if (same(s, d) || (respelled && same(s, m))) say(path, 'the stored spec already held this value');
  };

  function walk(d: Record<string, unknown>, m: unknown, s: unknown, path: string, container: string): void {
    for (const [key, value] of Object.entries(d)) {
      if (DELTA_VERBS.has(key) || JUMP_LABEL_TWINS.has(key)) continue;
      if (key === 'label' && LABEL_TWIN_CONTAINERS.has(container)) continue;
      if (identityFieldsOf(container).includes(key)) continue;   // addressing, not content
      // `unset` is a verb whose effect IS observable: the field it names must
      // have been there and must be gone.
      if (key === 'unset') {
        for (const name of Array.isArray(value) ? value : []) {
          if (typeof name !== 'string') continue;
          // A list the schema defaults comes back as [] once unset: that is the
          // removal, not a failure of it (and an empty list held nothing to remove).
          const present = (v: unknown): boolean => v !== undefined && !(Array.isArray(v) && v.length === 0);
          const had = isPlain(s) && present(s[name]);
          const still = isPlain(m) && present(m[name]);
          if (!had) say(at(path, name), 'the stored spec, as wairon reads it, has no such field to unset (a key only its file holds goes with the next write that changes this spec)');
          else if (still) say(at(path, name), 'unset did not remove it');
        }
        continue;
      }
      // null/undefined mean "no change" by contract — never a failed edit.
      if (value === undefined || value === null) continue;
      const here = at(path, key);
      const mValue = isPlain(m) ? m[key] : undefined;
      const sValue = isPlain(s) ? s[key] : undefined;
      if (mValue === undefined) { say(here, 'the level does not have this field, so the write dropped it'); continue; }
      if (derivedSignatureText(key, value, m)) { say(here, derivedSignatureText(key, value, m)!); continue; }
      walkValue(value, mValue, sValue, here, key);
    }
  }

  walk(delta, merged, stored, '', '');
  return out;
}

// ---------------------------------------------------------------------------
// SpecWorkspace
// ---------------------------------------------------------------------------

export class SpecWorkspace {
  readonly rootDir: string;
  readonly paths: WaiPaths;

  private cachedIndex: SpecIndex | null = null;
  private cachedDepth: number | null = null;
  /**
   * The reading of older configurations the cached scan was made under, or
   * null: the same files read differently under another, so a scan is never
   * served to a read bound to another one than its own.
   */
  private cachedReading: OlderConfigReading | null = null;
  private cachedSpecDirs: string[] = [];
  private cachedSignature: string | null = null;
  private lastSignatureCheckMs = 0;
  /** The mark of the read window the cached scan was made or last compared under: while the window keeps it, the scan stands unasked. */
  private comparedAtMark: number | null = null;
  /**
   * Each spec document the last scan read, with its identity as read (inode,
   * size, mtime and ctime, as statIdentity spells them): what the cached
   * signature signs it by. Null after a full invalidation.
   */
  private cachedIdentities: Map<string, string> | null = null;
  /** The identities the running scan read. */
  private scanIdentities = new Map<string, string>();
  private scanVisitedSpecDirs: string[] = [];
  private scanVisitedConfigFiles: string[] = [];
  private cachedConfigFiles: string[] = [];
  /**
   * The build-input files the scan read: each root's inputs lock and its pinned
   * snapshots. A pin is written in-process by the same caller that reads the
   * tree next (`wairon lock` pins what it owes, then captures the identity),
   * so these few files are re-checked on every cache hit, not once per TTL.
   */
  private scanVisitedInputFiles: string[] = [];
  private cachedInputFiles: string[] = [];
  private cachedInputSignature: string | null = null;
  private cachedRoots: ScannedProjectRoot[] = [];
  private cachedRawRoots: RawRoot[] = [];
  private cachedReadables: ReadableProject[] = [];
  private cachedOwners: Map<string, string> | null = null;
  private carryIndex: Map<string, string[]> | null = null;
  /** Set while normalizeReferences writes: every reference in its canonical form, no authored text carried. */
  private carryDisabled = false;
  /**
   * Set while an in-place rewrite runs: the index it read before its first
   * change is served as it is (no signature re-check, no rescan), a save's
   * drop of the index is held back until the rewrite drops it once at its end,
   * and no save runs its layout pass.
   */
  private holdingIndex = false;
  loaderIssues: ValidationIssue[] = [];

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
    this.paths = specPathsAt(this.rootDir);
  }

  /**
   * The next scan re-verifies the tree's file signature whatever the TTL says.
   * Called when the bound project root switches to this workspace: a caller that
   * just bound a root reads it as it is NOW, even if another process changed it
   * a moment after this workspace last looked.
   */
  expireFreshness(): void {
    this.lastSignatureCheckMs = 0;
  }

  invalidate(): void {
    this.dropIndex();
    this.cachedIdentities = null;
    this.cachedSignature = null;
    this.lastSignatureCheckMs = 0;
  }

  /**
   * After a save through this process: drop the scanned index, so the next
   * read rescans and sees the save. The rescan verifies every document on disk
   * again by its whole identity (a racy one by its bytes), so a file another
   * process rewrote a moment before the save is read afresh; an unchanged one
   * is answered from its kept parse without being read or parsed again, and a
   * document the save wrote, moved or removed was forgotten as it was written.
   */
  dropIndexAfterSave(): void {
    // An in-place rewrite drops its held index once, at its end.
    if (this.holdingIndex) return;
    this.forgetScan();
  }

  /** Drop the scan and its signature: the next read scans again, an unchanged document answered from its kept parse. */
  private forgetScan(): void {
    this.dropIndex();
    this.cachedSignature = null;
  }

  /** Whether the cached scan was made under another reading of older configurations than the one bound now. */
  private madeUnderAnotherReading(): boolean {
    return this.cachedIndex !== null && this.cachedReading !== boundOlderConfigReading();
  }

  /** The diagnostics of the last scan. They are the scan's own: one made under another reading is made again first. */
  issuesOfScan(): ValidationIssue[] {
    if (this.madeUnderAnotherReading()) this.scanAll({ memberDepth: this.cachedDepth ?? undefined });
    return this.loaderIssues;
  }

  /**
   * Record what a single spec read met. The diagnostics are the scan's: one the scan (or an earlier
   * read) already recorded for the same spec adds nothing, so an issue is reported once however
   * often its spec is read.
   */
  private noteReadIssue(found: ValidationIssue): void {
    if (this.loaderIssues.some((i) => i.code === found.code && i.specId === found.specId)) return;
    this.loaderIssues.push(found);
  }

  private dropIndex(): void {
    this.cachedIndex = null;
    this.cachedDepth = null;
    this.cachedSpecDirs = [];
    this.cachedConfigFiles = [];
    this.cachedInputFiles = [];
    this.cachedInputSignature = null;
    this.cachedRoots = [];
    this.cachedRawRoots = [];
    this.cachedReadables = [];
    this.cachedOwners = null;
    this.carryIndex = null;
  }

  // -------------------------------------------------------------------------
  // Scanning
  // -------------------------------------------------------------------------

  scanAll(options?: SpecScanOptions): SpecIndex {
    const maxDepth = options?.memberDepth ?? Infinity;
    // A scan made under another reading of older configurations never answers, whatever the TTL and the signature say.
    if (this.madeUnderAnotherReading()) this.forgetScan();
    // An in-place rewrite holds the index it read before its first change: its own writes never trigger a rescan part way.
    if (this.holdingIndex && this.cachedIndex && this.cachedDepth === maxDepth) return this.cachedIndex;
    // Inside a read window, a scan made or compared with the disk under the window's mark stands:
    // nothing was written since, so a gate that binds many roots in turn compares each tree once.
    const mark = readWindowMark();
    if (this.cachedIndex && this.cachedDepth === maxDepth && mark !== null && this.comparedAtMark === mark) return this.cachedIndex;
    if (this.cachedIndex && this.cachedDepth === maxDepth) {
      // Cache hit — but the files may have been edited externally (hand edits,
      // another process) since we scanned. Re-verify via mtime signature at
      // most once per TTL, or now for a caller that asked for a fresh scan.
      const inputsMoved = treeSignature([], this.cachedInputFiles) !== this.cachedInputSignature;
      const now = Date.now();
      if (!inputsMoved && !options?.fresh && now - this.lastSignatureCheckMs <= SIGNATURE_TTL_MS) return this.cachedIndex;
      this.lastSignatureCheckMs = now;
      if (!inputsMoved && treeSignature(this.cachedSpecDirs, this.cachedConfigFiles) === this.cachedSignature) {
        this.comparedAtMark = mark;
        return this.cachedIndex;
      }
      this.invalidate();
    }

    this.loaderIssues = [];
    this.cachedDepth = maxDepth;
    this.cachedReading = boundOlderConfigReading();
    this.scanVisitedSpecDirs = [];
    this.scanVisitedConfigFiles = [];
    this.scanVisitedInputFiles = [];
    // Every scan verifies every document on disk, and the freshness window starts again.
    const scanStartMs = Date.now();
    this.scanIdentities = new Map();

    const scan = this.scanFamily(maxDepth);
    this.cachedIndex = scan.index;
    this.cachedRoots = scan.raws.map((raw) => raw.record);
    this.cachedReadables = scan.readables;
    this.cachedRawRoots = scan.raws;
    this.carryIndex = null;
    this.cachedOwners = null;
    this.cachedSpecDirs = this.scanVisitedSpecDirs;
    this.cachedConfigFiles = this.scanVisitedConfigFiles;
    this.cachedIdentities = this.scanIdentities;
    this.cachedSignature = treeSignature(this.cachedSpecDirs, this.cachedConfigFiles, this.cachedIdentities);
    this.cachedInputFiles = this.scanVisitedInputFiles;
    this.cachedInputSignature = treeSignature([], this.cachedInputFiles);
    this.lastSignatureCheckMs = scanStartMs;
    this.comparedAtMark = mark;
    return this.cachedIndex;
  }

  /**
   * What the last scan read: every spec folder it walked (each project's and
   * part's specs folder, wherever its configuration puts it) and the
   * configuration and build-input files beside them, and whether the scan
   * still stands for a read made now: made under the reading of older
   * configurations bound now, and all of it still as the scan read it — the
   * cache-hit test of the index (the tree's file signature against the one
   * taken as each document was read), run now. Empty and not standing before
   * a scan.
   */
  scannedInputs(): ScanInputs {
    const standing = this.cachedIndex !== null
      && !this.madeUnderAnotherReading()
      && this.cachedSignature !== null
      && treeSignature(this.cachedSpecDirs, this.cachedConfigFiles) === this.cachedSignature
      && treeSignature([], this.cachedInputFiles) === this.cachedInputSignature;
    return { dirs: [...this.cachedSpecDirs], files: [...this.cachedConfigFiles, ...this.cachedInputFiles], standing };
  }

  /**
   * The id a scan-time loader issue is anchored to: the refused spec's own id
   * when the file got far enough to carry one, else its name on disk (the
   * containing directory in the nested layout, where every file is `.index` /
   * `.interface`), keyed under its project exactly as the scan keys the spec
   * itself — so scoping a validate to a member keeps it.
   */
  private loaderIssueSpecId(file: string, rawId: string | undefined, key: string): string {
    const stem = path.basename(file, '.yaml');
    const local = rawId ?? (stem.startsWith('.') ? path.basename(path.dirname(file)) : stem);
    return keyIn(key, local);
  }

  /**
   * ispec_index.listProjectRoots, uncached — the scan without position.
   * Phase one reads every root (the bound root and each member it declares,
   * either form) and keys its declarations by project id; phase two resolves
   * every root's export tables through the pure export resolver, producers
   * first; phase three binds every reference with `::` through the referring
   * root's alias table. Nothing is folded into another root's namespace.
   */
  private scanFamily(maxDepth: number): { index: SpecIndex; raws: RawRoot[]; readables: ReadableProject[] } {
    // Steps 1-8: phase one, every root read and keyed, members followed.
    const raws: RawRoot[] = [];
    const taken = new Set<string>();
    this.readRoot(this.rootDir, null, undefined, new Set([chainDirKey(this.rootDir)]), maxDepth, 0, raws, taken);
    this.followPathExternals(raws, taken, maxDepth);
    raws.forEach((raw) => this.keyRoot(raw));
    raws.forEach((raw) => this.bindAliases(raw, raws));
    const readables = raws.map((raw) => readableOf(raw));
    // Steps 9-11: phase two, every root's tables, producers before consumers.
    resolveFamilyTables(raws);
    // The text each params-bearing method's params derive as the file spells
    // them, read before step 18 respells them (step 24 compares against it).
    const writtenTexts = writtenSignatureTexts(raws);
    // Step 18: before any reference is bound, every root's type positions read
    // under the grammar — respelled in memory, the stored spellings kept as facts.
    const typeSpellings = canonicalizeRootTypes(raws);
    // Steps 19-21: phase three, every reference bound through the reference resolver.
    raws.forEach((raw) => bindRootReferences(raw, raws, readables));
    // Steps 14-15: the index, every root's specs under their keys.
    const index = emptyIndex();
    for (const raw of raws) {
      index.subsystems.push(...raw.index.subsystems);
      index.components.push(...raw.index.components);
      index.interfaces.push(...raw.index.interfaces);
      index.implementations.push(...raw.index.implementations);
      index.types.push(...raw.index.types);
      index.groups.push(...raw.index.groups);
      for (const kind of Object.keys(index.paths) as (keyof SpecIndex['paths'])[]) Object.assign(index.paths[kind], raw.index.paths[kind]);
      Object.assign(index.duplicates, raw.index.duplicates);
    }
    // Step 22: per root, the pins a signatureFrom may name, as the resolver decides them.
    const pinsOf = new Map(raws.map((raw) => [raw.record.namespace, rootPins(raw)] as const));
    // Step 23: once every reference of the family is bound, its signatures —
    // sourced methods filled, every params-bearing method's text derived; the
    // facts kept on the index, the one place the stored form stays visible.
    // Every root's authored references go with them, so an `alias::` signature
    // type lands where the scan bound it, as every other type reference does.
    // Other projects' export entries a signatureFrom may name (`alias::name.method`):
    // each root's pinned inputs and its contained members' live L0 entries.
    const signatures = resolveTree(index.interfaces, index.components, index.types, raws.flatMap((r) => r.record.authoredReferences), exportMethodsOf(raws, pinsOf));
    index.interfaces = signatures.interfaces;
    index.types = signatures.types;
    // Step 24: a stored text stale only because its params are stored in alias
    // spellings is the type-spelling facts' to report, not a second finding.
    index.signatures = {
      ...signatures.facts,
      staleTexts: signatures.facts.staleTexts.filter((stale) => writtenTexts.get(`${stale.kind}|${stale.specId}|${stale.method}`) !== stale.stored),
    };
    index.typeSpellings = typeSpellings;
    return { index, raws, readables };
  }

  /**
   * Phase one at one root: record it, key it, read its configuration, its L0,
   * its member declarations and every spec document as written, then follow
   * each member it declares (containment decided against THIS root).
   */
  private readRoot(
    dir: string,
    parent: RawRoot | null,
    member: MemberDeclarationRead | undefined,
    ancestors: ReadonlySet<string>,
    maxDepth: number,
    depth: number,
    raws: RawRoot[],
    taken: Set<string>,
  ): void {
    // Step 2: the root's configuration, through its own binding.
    const config = configAt(dir);
    this.scanVisitedConfigFiles.push(specPathsAt(dir).projectConfig());
    // The root's build inputs the scan reads: its inputs lock and each declared external's pinned snapshot.
    this.scanVisitedInputFiles.push(path.join(specPathsAt(dir).root(), 'inputs.lock.yaml'));
    if (config) {
      for (const declared of declaredExternals(config)) {
        if (!declared.problem) this.scanVisitedInputFiles.push(path.join(specPathsAt(dir).root(), 'externals', `${declared.alias}.yaml`));
      }
      for (const declared of declaredMembers(config)) {
        if (!declared.problem && (declared.storage === 'git' || declared.storage === 'hosted')) this.scanVisitedInputFiles.push(path.join(specPathsAt(dir).root(), 'externals', `${declared.alias}.yaml`));
      }
    }
    // The bound root's configuration keys its schema does not know: the parse
    // drops them, so a misspelt setting (`requireCod`) would silently do nothing.
    if (!parent && config) this.reportUnknownConfigKeys(specPathsAt(dir).projectConfig(), rawConfigAt(dir), config);
    const id = config ? effectiveProjectId(config) : null;
    // Step 5: the key — '' for the bound root, else the effective id unless a
    // member already holds it, then the alias path.
    const aliasPath = parent && member ? keyIn(parent.aliasPath, member.alias) : '';
    const key = !parent ? '' : (id && !taken.has(id) ? id : aliasPath);
    if (key) taken.add(key);
    if (!parent && id) taken.add(id);
    const record: ScannedProjectRoot = {
      namespace: key,
      ...(parent ? { parent: parent.record.namespace } : {}),
      ...(member ? { mountAlias: member.alias } : {}),
      ...(member?.pathExternal ? { pathExternal: true as const } : {}),
      ...(member?.description !== undefined ? { memberDescription: member.description } : {}),
      directory: path.resolve(dir),
      system: null,
      config,
      aliases: new Map(),
      exports: emptyExportTable(key, 'project'),
      subsystemExports: new Map(),
      specIds: [],
      authoredReferences: [],
      problems: [],
      parts: [],
      referenced: [],
    };
    const raw: RawRoot = {
      record, aliasPath, dir: path.resolve(dir), index: emptyIndex(), members: [],
      memberKeys: new Map(), rawSystem: null, localSubsystems: new Set(), pending: [], pendingImports: [],
    };
    raws.push(raw);
    // Step 4: every spec document as written, and the root's own L0.
    this.readRootSpecs(raw);
    // Step 3: the member declarations — the `members` entries.
    raw.members = memberDeclarationsAt(dir);
    // Steps 6-11 (stage 8): what each member is, from its content; each part
    // read into THIS root before anything is keyed or bound — its specs are
    // the root's own, at every depth bound.
    for (const decl of raw.members) this.readMemberKind(raw, decl);
    if (depth >= maxDepth) return;
    // Steps 13-14: follow each project member stored in reach — contained, or
    // a `../` sibling checkout, which composes exactly as a contained one (a
    // part is the root's own; a git or hosted project member is referenced,
    // judged against its pin).
    for (const decl of raw.members) {
      if (decl.kind === 'part' || !followsLive(decl)) continue;
      // One the scan could not open (a hosted instance never reads a `../` source) stays referenced, unavailable.
      if (raw.record.referenced.some((r) => r.alias === decl.alias)) continue;
      const childDir = this.followableMember(raw, decl, ancestors, raws);
      if (!childDir) continue;
      const before = raws.length;
      this.readRoot(childDir, raw, decl, new Set([...ancestors, chainDirKey(childDir)]), maxDepth, depth + 1, raws, taken);
      raw.memberKeys.set(decl.alias, raws[before].record.namespace);
    }
  }

  /**
   * Step 6 (round 9): the path EXTERNALS (`../x`) of every root read so far,
   * followed exactly like a `../` sibling project member — a node of the scan
   * read live from its own root, composed live and never through a pin. A git
   * or hosted external is not read. It runs after every member is followed, so
   * a folder some root declares as a member is one node, not two; a path
   * producer's own members and externals are followed in turn.
   */
  private followPathExternals(raws: RawRoot[], taken: Set<string>, maxDepth: number): void {
    // `raws` grows as producers are read: each is visited in its turn.
    for (let i = 0; i < raws.length; i++) {
      const raw = raws[i];
      const depth = this.depthOf(raw, raws);
      if (depth >= maxDepth) continue;
      for (const decl of this.pathExternalsOf(raw, raws)) {
        const childDir = path.resolve(raw.dir, decl.path);
        // An earlier external of this root may have read the folder since the list was taken
        // (an ancestor's members): one node, its alias keyed to it.
        const readBefore = raws.find((r) => chainDirKey(r.dir) === chainDirKey(childDir));
        if (readBefore) {
          raw.memberKeys.set(decl.alias, readBefore.record.namespace);
          continue;
        }
        const before = raws.length;
        this.readRoot(childDir, raw, decl, this.ancestorKeysOf(raw, raws, childDir), maxDepth, depth + 1, raws, taken);
        raw.memberKeys.set(decl.alias, raws[before].record.namespace);
      }
    }
  }

  /** Whether a path external lies on the walk from the bound root to this root. */
  private reachedThroughPathExternal(raw: RawRoot, raws: readonly RawRoot[]): boolean {
    for (let at: RawRoot | undefined = raw; at; ) {
      if (at.record.pathExternal) return true;
      const parent: string | undefined = at.record.parent;
      at = parent === undefined ? undefined : raws.find((r) => r.record.namespace === parent);
    }
    return false;
  }

  /** How many roots lie between this one and the bound root. */
  private depthOf(raw: RawRoot, raws: readonly RawRoot[]): number {
    let depth = 0;
    for (let at: RawRoot | undefined = raw; at && at.record.parent !== undefined; depth++) {
      const parent: string | undefined = at.record.parent;
      at = raws.find((r) => r.record.namespace === parent);
    }
    return depth;
  }

  /** The directories on the walk from the bound root to this root, and a directory about to be read below it. */
  private ancestorKeysOf(raw: RawRoot, raws: readonly RawRoot[], below: string): Set<string> {
    const keys = new Set([chainDirKey(below)]);
    for (let at: RawRoot | undefined = raw; at; ) {
      keys.add(chainDirKey(at.dir));
      const parent: string | undefined = at.record.parent;
      at = parent === undefined ? undefined : raws.find((r) => r.record.namespace === parent);
    }
    return keys;
  }

  /**
   * The path externals of a root the scan follows, each as the member
   * declaration it reads as: usable declarations whose folder exists and is not
   * already read by this scan. A missing folder is left unread — its
   * references are judged unavailable (EXTERNAL_CHECK_UNAVAILABLE). A staged
   * path external is not followed: like a git one, it is composed from its pin
   * at the version its stage holds, never read live.
   */
  private pathExternalsOf(raw: RawRoot, raws: readonly RawRoot[]): MemberDeclarationRead[] {
    const config = raw.record.config;
    if (!config || getHostedLookup() !== null) return [];
    const out: MemberDeclarationRead[] = [];
    for (const decl of declaredExternals(config)) {
      if (decl.problem || decl.sourcePath === undefined || decl.stage !== undefined || raw.memberKeys.has(decl.alias)) continue;
      const dir = path.resolve(raw.dir, decl.sourcePath);
      const key = chainDirKey(dir);
      if (raws.some((r) => chainDirKey(r.dir) === key) || !specPathExists(dir)) continue;
      out.push({ alias: decl.alias, path: decl.sourcePath, storage: 'path', source: { path: decl.sourcePath }, use: decl.use, kind: 'project', pathExternal: true });
    }
    return out;
  }

  /**
   * Whether a member can be followed, recording why not: a declaration with a
   * problem, an escaping path, a directory already on the walk, a missing one.
   * Every loader issue carries the member's key. A directory already on the
   * walk is a containment loop only when member declarations alone led here:
   * when a path external led the walk to this root (a member using its own
   * parent), the member is a project the walk already holds, met again through
   * this root's containment of it — no issue, read once, its alias keyed to it.
   */
  private followableMember(raw: RawRoot, decl: MemberDeclarationRead, ancestors: ReadonlySet<string>, raws: readonly RawRoot[]): string | null {
    const memberKey = keyIn(raw.record.namespace, decl.alias);
    // A declaration with a problem was routed at step 3 and is never followed.
    if (decl.problem) return null;
    const childDir = path.resolve(raw.dir, decl.path);
    // A `../` sibling leaves the root by its declaration: only a contained path is held to it.
    if (decl.storage !== 'path' && projectPathEscapesRoot(raw.dir, decl.path, childDir)) {
      this.loaderIssues.push({
        severity: 'error',
        code: 'PROJECTPATH_ESCAPE',
        message: `Subproject path "${decl.path}" declared by member "${memberKey}" escapes the root of the project declaring it, "${raw.dir}" (resolves to "${childDir}"); absolute, ../-escaping and link-escaping paths are rejected. Skipping this subproject.`,
        specId: memberKey,
      });
      this.refusedMember(raw, decl.alias, `its path "${decl.path}" escapes the root of the project declaring it (PROJECTPATH_ESCAPE)`, 'loader', 'PROJECTPATH_ESCAPE');
      return null;
    }
    if (ancestors.has(chainDirKey(childDir))) {
      const held = this.reachedThroughPathExternal(raw, raws) ? raws.find((r) => chainDirKey(r.dir) === chainDirKey(childDir)) : undefined;
      if (held) {
        raw.memberKeys.set(decl.alias, held.record.namespace);
        return null;
      }
      this.loaderIssues.push({
        severity: 'error',
        code: 'CIRCULAR_SUBPROJECT_REFERENCE',
        message: `Circular reference detected: Member "${memberKey}" refers to subproject "${childDir}" which is already loaded.`,
        specId: memberKey,
      });
      this.refusedMember(raw, decl.alias, `it refers to "${childDir}", which is already on the walk: a containment loop (CIRCULAR_SUBPROJECT_REFERENCE)`, 'loader', 'CIRCULAR_SUBPROJECT_REFERENCE');
      return null;
    }
    // A project this scan already read through another route (a path external naming the
    // same folder, a sibling another root declares) is one node: read once, its alias keyed to it.
    const readBefore = raws.find((r) => chainDirKey(r.dir) === chainDirKey(childDir));
    if (readBefore) {
      raw.memberKeys.set(decl.alias, readBefore.record.namespace);
      return null;
    }
    if (!specPathExists(childDir)) {
      // No loader issue (stage 4 retires SUBPROJECT_NOT_FOUND): a family run
      // reports the absent member, and the declaring project's own gate reports
      // its references into it as unavailable.
      raw.record.problems.push({
        kind: 'member-absent',
        id: decl.alias,
        projects: [raw.record.namespace],
        detail: `the member "${decl.alias}" declared at "${decl.path}" has no directory there`,
      });
      return null;
    }
    return childDir;
  }

  /** Read every spec document of one root as written. */
  private readRootSpecs(raw: RawRoot): void {
    const projectPaths = specPathsAt(raw.dir);
    const systemYaml = path.normalize(projectPaths.specsSystem());
    if (specPathExists(systemYaml)) {
      try {
        const doc = readSpecFile(systemYaml);
        // A wairon 5 form in a member's L0 is a load error (the bound root's is reported by systemSpecProblem).
        const refused = refusedV5Forms('system', doc);
        if (refused.length > 0) {
          if (raw.record.namespace !== '') {
            this.loaderIssues.push({
              severity: 'error', code: 'SCHEMA_VALIDATION_ERROR',
              message: `The L0 System spec "${systemYaml}" cannot be read: ${refused.join('; ')}.`,
              specId: keyIn(raw.record.namespace, 'system'),
            });
          }
          raw.rawSystem = null;
        } else {
          raw.rawSystem = SystemSpecSchema.parse(doc);
          this.reportUnknownKeys(systemYaml, 'system', doc, raw.rawSystem, keyIn(raw.record.namespace, 'system'));
        }
      } catch {
        raw.rawSystem = null; // the bound root's L0 is reported by the loader's own read
      }
    }
    this.readSpecDocuments(raw, projectPaths.specsDir(), systemYaml, raw.dir);
  }

  // -------------------------------------------------------------------------
  // Stage 8: what a member is, and reading a part into its parent
  // -------------------------------------------------------------------------

  /** A family problem the scan met at this root about one of its members. */
  private memberProblem(raw: RawRoot, kind: 'part-unavailable' | 'kind-mismatch', alias: string, detail: string): void {
    raw.record.problems.push({ kind, id: alias, projects: [raw.record.namespace], detail });
  }

  /**
   * A member declaration the scan refused or skipped, recorded as a
   * member-refused family problem with its cause — once per declaration — so
   * the family walk sees a declaration it cannot open rather than none.
   */
  private refusedMember(raw: RawRoot, alias: string, detail: string, cause: MemberRefusalCause, loaderCode?: string, fault?: MemberDeclarationFault): void {
    if (raw.record.problems.some((p) => p.kind === 'member-refused' && p.id === alias)) return;
    raw.record.problems.push({ kind: 'member-refused', id: alias, projects: [raw.record.namespace], detail, cause, ...(loaderCode ? { loaderCode } : {}), ...(fault ? { fault } : {}) });
  }

  /**
   * Step 6 at one member: decide what it is FROM ITS CONTENT — its root
   * declaring an id, holding an L0 or carrying a lock makes it a project,
   * anything else a part; a hosted source is a project — and read each part
   * into the root (steps 7-11). An asserted `as` the content contradicts is a
   * kind-mismatch, and the content still decides. A contained member whose
   * directory is absent, escapes or loops is left undecided: following it
   * reports why, exactly as before stage 8.
   */
  private readMemberKind(raw: RawRoot, decl: MemberDeclarationRead): void {
    const asserted = decl.as;
    if (decl.problem) {
      this.reportDeclarationProblem(raw, decl);
      return;
    }
    if (decl.storage === 'hosted') {
      decl.kind = 'project';
      return;
    }
    const located = this.memberRoot(raw, decl);
    if (located === null) return;
    if ('unavailable' in located) {
      // An uncached project member falls back to its pin (stage 8): asserted, or pinned as a member.
      if (asserted === 'project' || pinnedAsMember(raw.dir, decl.alias)) {
        decl.kind = 'project';
        raw.record.referenced.push({ alias: decl.alias, storage: decl.storage, partOf: null, subsystems: [], specIds: [], availability: 'unavailable', reason: located.unavailable });
        return;
      }
      decl.kind = 'part';
      this.memberProblem(raw, 'part-unavailable', decl.alias, located.unavailable);
      raw.record.parts.push({ alias: decl.alias, storage: decl.storage, partOf: null, subsystems: [], specIds: [], availability: 'unavailable', reason: located.unavailable });
      return;
    }
    const kind = projectContentAt(located.dir) ? 'project' : 'part';
    decl.kind = kind;
    if (asserted !== undefined && asserted !== kind) {
      this.memberProblem(raw, 'kind-mismatch', decl.alias, `the member "${decl.alias}" is asserted \`as: ${asserted}\`, but its content makes it a ${kind}: ${kind === 'project'
        ? 'its tree declares an id, holds an L0 or carries a lock — drop the `as`, or remove that content with `wairon member demote`'
        : 'its tree declares no id, holds no L0 and carries no lock — drop the `as`, or create the project content with `wairon member promote`'}`);
    }
    if (kind === 'part') this.readPart(raw, decl, located.dir, located.commit);
    else if (!followsLive(decl)) this.recordReferenced(raw, decl, located.dir, located.commit);
  }

  /**
   * A referenced project member (stage 8): where its root is — the sibling
   * checkout or the fetch cache at its pinned commit — for the family run and
   * the externals plane to open; nothing of it is read into this root.
   */
  private recordReferenced(raw: RawRoot, decl: MemberDeclarationRead, dir: string, commit: string | undefined): void {
    const provenance = commit ?? (decl.storage === 'path' ? commitAcross(raw.dir, dir) : undefined);
    raw.record.referenced.push({
      alias: decl.alias, storage: decl.storage, directory: dir, ...(provenance ? { commit: provenance } : {}),
      partOf: null, subsystems: [], specIds: [], availability: decl.storage === 'git' ? 'cache' : 'live',
    });
  }

  /**
   * Where a member's root is on disk: the contained directory (undecided —
   * null — when it escapes or is absent, so following it reports why), the
   * `../` sibling directory, or a git member's pinned commit materialized in
   * the fetch cache — or why it cannot be read.
   */
  private memberRoot(raw: RawRoot, decl: MemberDeclarationRead): { dir: string; commit?: string } | { unavailable: string } | null {
    // A hosted project's roots are isolated (stage 8): it reaches another root
    // only by a `hosted:` source, so a `../` or git source is never read there.
    if ((decl.storage === 'git' || decl.storage === 'path') && getHostedLookup() !== null) {
      return { unavailable: `the member "${decl.alias}" is declared with a ${decl.storage === 'git' ? 'git' : '`../` sibling'} source, which a hosted instance does not read: a hosted project reaches another root only by a \`hosted:\` source` };
    }
    if (decl.storage === 'git') {
      const url = decl.source?.git ?? '';
      const commit = decl.source?.commit;
      if (!commit) return { unavailable: `the git part "${decl.alias}" (${url}) has no pinned commit` };
      try {
        // Step 9: the pinned commit in the fetch cache — a cached commit needs no network.
        return { dir: materializeCommit(url, commit, decl.source?.dir), commit };
      } catch (e) {
        return { unavailable: `the git part "${decl.alias}" (${url} at ${commit}) cannot be read: ${e instanceof Error ? e.message : String(e)}` };
      }
    }
    const dir = path.resolve(raw.dir, decl.path);
    if (decl.storage === 'path') {
      return specPathExists(dir) ? { dir } : { unavailable: `the part "${decl.alias}" declared at "${decl.path}" has no directory there (${dir})` };
    }
    // Contained: the containment guard, lexically and through links.
    if (projectPathEscapesRoot(raw.dir, decl.path, dir)) return null;
    if (!specPathExists(dir)) {
      return decl.as === 'part' ? { unavailable: `the part "${decl.alias}" declared at "${decl.path}" has no directory there` } : null;
    }
    return { dir };
  }

  /**
   * Step 3: one routing rule for a member declaration with a problem, read
   * from which part of the declaration failed (its structure), never from the
   * problem's words: an inner `..` is the loader's PROJECTPATH_ESCAPE (cause
   * loader); a hosted source asserted `as: part` is a kind-mismatch (cause
   * routed); every other problem is cause declaration, which the
   * member-declarations rule reports as MEMBER_DECLARATION_INVALID. Never a
   * part-unavailable. Each is also recorded as a member-refused family problem,
   * and the declaration is not followed.
   */
  private reportDeclarationProblem(raw: RawRoot, decl: MemberDeclarationRead): void {
    const problem = decl.problem!;
    const memberKey = keyIn(raw.record.namespace, decl.alias);
    if (decl.fault === 'escape') {
      this.loaderIssues.push({
        severity: 'error',
        code: 'PROJECTPATH_ESCAPE',
        message: `Member "${memberKey}": ${problem.replace(/^the member "[^"]*": /, '')}; skipping it.`,
        specId: memberKey,
      });
      this.refusedMember(raw, decl.alias, problem, 'loader', 'PROJECTPATH_ESCAPE', decl.fault);
      return;
    }
    if (decl.fault === 'hosted-part') {
      this.memberProblem(raw, 'kind-mismatch', decl.alias, problem);
      this.refusedMember(raw, decl.alias, problem, 'routed', undefined, decl.fault);
      return;
    }
    if (decl.fault === 'externals') {
      raw.record.problems.push({ kind: 'alias-conflict', id: decl.alias, projects: [raw.record.namespace], detail: problem });
    }
    this.refusedMember(raw, decl.alias, problem, 'declaration', undefined, decl.fault);
  }

  /**
   * Steps 10-11 for one part: judge what its configuration says (a contained
   * part needs none; a non-contained one must name this root as its partOf;
   * neither may declare project fields), refuse a `use` on it, read every spec
   * document it holds into THIS root's index — keyed exactly as the root's
   * own, a key the root or another part already declares a duplicate-spec —
   * and record the ScannedPart with its content digest.
   */
  private readPart(raw: RawRoot, decl: MemberDeclarationRead, dir: string, commit: string | undefined): void {
    const paths = specPathsAt(dir);
    this.scanVisitedConfigFiles.push(paths.projectConfig());
    const config = configAt(dir);
    const partOf = config?.partOf ?? null;
    this.judgePartConfiguration(raw, decl, dir, partOf, rawConfigAt(dir));
    if (decl.use.length > 0) {
      this.memberProblem(raw, 'kind-mismatch', decl.alias, `the member "${decl.alias}" is a part, and its \`use\` imports nothing: a part's names are already this project's own — drop the \`use\``);
    }
    const files = this.readSpecDocuments(raw, paths.specsDir(), null, dir);
    const provenance = commit ?? (decl.storage === 'path' ? commitAcross(raw.dir, dir) : undefined);
    raw.record.parts.push({
      alias: decl.alias,
      storage: decl.storage,
      directory: dir,
      ...(provenance ? { commit: provenance } : {}),
      partOf,
      subsystems: [],
      specIds: [],
      contentDigest: contentDigestOf(dir, files),
      availability: decl.storage === 'git' ? 'cache' : 'live',
    });
  }

  /** Whether a part's configuration says what the part is and nothing a project says. */
  private judgePartConfiguration(raw: RawRoot, decl: MemberDeclarationRead, dir: string, partOf: PartOf | null, document: Record<string, unknown> | null): void {
    const fields = document ? PART_FORBIDDEN_FIELDS.filter((f) => document[f] !== undefined) : [];
    if (fields.length > 0) {
      this.memberProblem(raw, 'kind-mismatch', decl.alias, `the part "${decl.alias}" declares ${fields.map((f) => `\`${f}\``).join(', ')} without the id that would make it a project ${whereToEdit(decl, dir)} — add the id (\`wairon member promote ${decl.alias}\`), or move those fields to this project's configuration: a part is governed by its parent's`);
    }
    const ownId = idOf(raw);
    if (decl.storage === 'contained') {
      if (partOf !== null) {
        this.memberProblem(raw, 'kind-mismatch', decl.alias, `the contained part "${decl.alias}" declares \`partOf\` ${whereToEdit(decl, dir)}, which only a part stored outside its parent needs — delete that configuration: its parent finds it`);
      }
      return;
    }
    if (partOf === null) {
      this.memberProblem(raw, 'kind-mismatch', decl.alias, missingPartOfDetail(decl, dir, ownId));
    } else if (ownId !== undefined && partOf.project !== ownId) {
      this.memberProblem(raw, 'kind-mismatch', decl.alias, `the part "${decl.alias}" says it is a part of "${partOf.project}", but "${ownId}" declares it — correct \`partOf.project\` to "${ownId}" ${whereToEdit(decl, dir)}`);
    }
  }

  /**
   * A spec file's keys its schema does not know — which the parse drops, so
   * they would mean nothing without a word — reported as UNKNOWN_SPEC_KEY,
   * once per file.   */
  private reportUnknownKeys(file: string, kind: string, doc: unknown, parsed: unknown, specId: string): void {
    const unknown: string[] = [];
    unknownKeysIn(doc, parsed, '', unknown);
    const keys = unknown.map((entry) => entry.slice(0, entry.indexOf(':')))
      .filter((key) => !TOLERATED_KEYS.has(key));
    if (keys.length === 0) return;
    const hint = [...new Set(keys.map((key) => UNKNOWN_KEY_HINTS[`${kind}.${key.replace(/\[\d+\]/g, '')}`]).filter(Boolean))];
    this.loaderIssues.push({
      severity: 'warning',
      code: 'UNKNOWN_SPEC_KEY',
      message: `Spec file "${file}" holds ${keys.length === 1 ? 'a key' : 'keys'} its ${kind} schema does not know, which ${keys.length === 1 ? 'is' : 'are'} ignored: ${keys.join(', ')}. `
        + `${hint.length ? `${hint.join(' ')} ` : ''}Remove ${keys.length === 1 ? 'it' : 'them'}, or move what ${keys.length === 1 ? 'it means' : 'they mean'} into a field the schema has — a spec edited through the sdd_* tools never holds one.`,
      specId,
    });
  }

  /**
   * The bound root's .wai/project.yaml keys its schema does not know, reported
   * as UNKNOWN_CONFIG_KEY (a warning): the configuration's parse drops them, so
   * a misspelt setting would otherwise silently configure nothing.
   */
  private reportUnknownConfigKeys(file: string, raw: Record<string, unknown> | null, config: ProjectConfig): void {
    if (!raw) return;
    const unknown: string[] = [];
    unknownKeysIn(raw, config, '', unknown);
    const keys = unknown.map((entry) => entry.slice(0, entry.indexOf(':')));
    if (keys.length === 0) return;
    this.loaderIssues.push({
      severity: 'warning',
      code: 'UNKNOWN_CONFIG_KEY',
      message: `"${file}" holds ${keys.length === 1 ? 'a setting' : 'settings'} wairon does not know, which ${keys.length === 1 ? 'is' : 'are'} ignored: ${keys.join(', ')}. `
        + 'Check the spelling against docs/cli.md (configuration) — a misspelt setting configures nothing.',
    });
  }

  /**
   * Read every spec document under a specs directory into a root's index, as
   * written: the root's own (`systemYaml` is its L0, skipped here) or a part's
   * (stage 8). Each implementation's file paths are re-expressed from
   * `baseDir` — the folder holding them — against the root. Answers the files
   * read, for a part's content digest.
   */
  private readSpecDocuments(raw: RawRoot, specsDir: string, systemYaml: string | null, baseDir: string): string[] {
    const key = raw.record.namespace;
    // Track every visited specs dir (even absent ones, so their later creation
    // is picked up) for the freshness signature.
    this.scanVisitedSpecDirs.push(specsDir);
    if (!specPathExists(specsDir)) return [];
    const index = raw.index;
    // The first declaration of a key in one root stays; a second is a duplicate.
    const keep = <T extends { id: string }>(kind: keyof SpecIndex['paths'], list: T[], spec: T, file: string): void => {
      const first = index.paths[kind][spec.id];
      if (first !== undefined) {
        // Two types of different subsystems: the second stays addressable by its `subsystem::id`.
        const keptSubsystem = kind === 'type' ? (list.find((s) => s.id === spec.id) as { subsystem?: string } | undefined)?.subsystem : undefined;
        const otherSubsystem = kind === 'type' ? (spec as { subsystem?: string }).subsystem : undefined;
        const split = keptSubsystem !== undefined && otherSubsystem !== undefined && keptSubsystem !== otherSubsystem;
        if (split) index.duplicates[`${otherSubsystem}::${spec.id}`] = file;
        raw.record.problems.push({
          kind: 'duplicate-spec',
          id: keyIn(key, spec.id),
          projects: [key],
          detail: `"${spec.id}" is declared by two ${kind} files of one project: "${first}" and "${file}"`,
          ...(split ? { qualifiedIds: [`${keptSubsystem}::${spec.id}`, `${otherSubsystem}::${spec.id}`] } : {}),
        });
        return;
      }
      list.push(spec);
      index.paths[kind][spec.id] = file;
    };
    const files: string[] = [];
    for (const file of listSpecFiles(specsDir)) {
      if (systemYaml !== null && path.normalize(file) === systemYaml) continue;
      files.push(file);
      let detectedType = 'spec';
      // The refused spec's own id, once the file got far enough to have one.
      let rawId: string | undefined;
      let rawComponent: string | undefined;
      try {
        const doc = readSpecFile(file);
        const identity = specFileIdentity(file);
        if (identity !== undefined) this.scanIdentities.set(file, identity);
        if (doc === null || typeof doc !== 'object') {
          this.loaderIssues.push({
            severity: 'error',
            code: 'INVALID_YAML',
            message: `Spec file "${file}" is not a valid YAML object or is empty.`,
            specId: this.loaderIssueSpecId(file, undefined, key),
          });
          continue;
        }
        const idField = (doc as { id?: unknown }).id;
        if (typeof idField === 'string' && idField) rawId = idField;
        const componentField = (doc as { component?: unknown }).component;
        if (typeof componentField === 'string' && componentField) rawComponent = componentField;
        if ('parentSystem' in doc) {
          detectedType = 'subsystem';
          refuseV5Forms('subsystem', doc);
          const parsed = SubsystemSpecSchema.parse(doc);
          this.reportUnknownKeys(file, 'subsystem', doc, parsed, keyIn(key, parsed.id));
          keep('subsystem', index.subsystems, parsed, file);
        } else if ('componentType' in doc) {
          detectedType = 'component';
          refuseV5Forms('component', doc);
          const parsed = ComponentSpecSchema.parse(doc);
          this.reportUnknownKeys(file, 'component', doc, parsed, keyIn(key, parsed.id));
          keep('component', index.components, parsed, file);
        } else if ('component' in doc) {
          detectedType = 'interface';
          refuseV5Forms('interface', doc);
          const parsed = InterfaceSpecSchema.parse(doc);
          this.reportUnknownKeys(file, 'interface', doc, parsed, keyIn(key, parsed.id));
          keep('interface', index.interfaces, parsed, file);
        } else if ('contract' in doc) {
          detectedType = 'implementation';
          const parsed = ImplementationSpecSchema.parse(doc);
          this.reportUnknownKeys(file, 'implementation', doc, parsed, keyIn(key, parsed.id));
          // Every source file the implementation names, its own and each
          // method's, is normalized against the root of the project holding it.
          const normalizeSourcePath = (p: string): string =>
            path.relative(raw.dir, path.resolve(baseDir, p)).replace(/\\/g, '/');
          if (parsed.sourcePath) parsed.sourcePath = normalizeSourcePath(parsed.sourcePath);
          for (const method of parsed.methods) {
            if (method.sourcePath) method.sourcePath = normalizeSourcePath(method.sourcePath);
          }
          // A part's simulation harness is named from the part's root too.
          if (baseDir !== raw.dir && parsed.simPath) parsed.simPath = normalizeSourcePath(parsed.simPath);
          // And its binding modules, named like its source files.
          if (parsed.bindings) parsed.bindings = parsed.bindings.map(normalizeSourcePath);
          keep('implementation', index.implementations, parsed, file);
        } else if ('kind' in doc) {
          if ((doc as { kind?: unknown }).kind === 'group') {
            detectedType = 'group';
            keep('group', index.groups, GroupSpecSchema.parse(doc), file);
          } else {
            detectedType = 'type';
            const parsed = TypeSpecSchema.parse(doc);
            this.reportUnknownKeys(file, 'type', doc, parsed, keyIn(key, parsed.id));
            // A part's type names its files from the part's root, as its
            // implementations do: normalized against the project holding it.
            if (baseDir !== raw.dir) {
              const normalizeSourcePath = (p: string): string =>
                (path.isAbsolute(p) ? p : path.relative(raw.dir, path.resolve(baseDir, p)).split(path.sep).join('/'));
              if (parsed.sourcePath) parsed.sourcePath = normalizeSourcePath(parsed.sourcePath);
              for (const method of parsed.methods ?? []) {
                if (method.sourcePath) method.sourcePath = normalizeSourcePath(method.sourcePath);
              }
            }
            keep('type', index.types, parsed, file);
          }
        }
        if (detectedType === 'spec') {
          this.loaderIssues.push({
            severity: 'error',
            code: 'UNKNOWN_SPEC_TYPE',
            message: `Spec file "${file}" does not match any recognized L1-L4 schema structure.`,
            specId: this.loaderIssueSpecId(file, rawId, key),
          });
        }
      } catch (e: any) {
        this.loaderIssues.push({
          severity: 'error',
          code: 'SCHEMA_VALIDATION_ERROR',
          // A schema refusal reads as `path: message` per issue, never zod's JSON dump.
          message: `Failed to parse ${detectedType === 'spec' ? '' : `${detectedType} `}spec "${file}": ${e instanceof z.ZodError ? formatZodIssues(e) : e.message || String(e)}`,
          specId: this.loaderIssueSpecId(file, rawId, key),
          // Structured, so references into this spec are folded, not matched on text.
          unparsed: { kind: detectedType, id: this.loaderIssueSpecId(file, rawId, key), ...(detectedType === 'interface' && rawComponent ? { component: keyIn(key, rawComponent) } : {}) },
        });
      }
    }
    return files;
  }

  /**
   * Steps 5-6 at one root: key every declaration under the root's key, bind
   * every local reference (no `::`) inside the root, and set aside every
   * reference with `::` exactly as written for phase three.
   */
  private keyRoot(raw: RawRoot): void {
    const key = raw.record.namespace;
    const index = raw.index;
    raw.localSubsystems = new Set(index.subsystems.map((s) => s.id));
    // Step 6: a bare name binds locally when it names a spec of the root
    // (compared by nameKey, as local resolution always has); every other bare
    // name in an importable position is set aside for the imports.
    const localKeys = new Set([
      ...index.subsystems, ...index.components, ...index.interfaces,
      ...index.implementations, ...index.types, ...index.groups,
    ].map((s) => nameKey(s.id.split('::').pop()!)));
    const rawTypes = index.types;
    // The root's types by the last segment of their qualified id: a reference
    // matches a type only when their last segments are equal, so each bare type
    // name is compared with that one bucket, never with every type of the root.
    const typesByTail = new Map<string, TypeSpec[]>();
    for (const t of rawTypes) {
      const tail = refTail(qualifiedTypeId(t));
      if (tail === undefined) continue;
      const bucket = typesByTail.get(tail);
      if (bucket) bucket.push(t);
      else typesByTail.set(tail, [t]);
    }
    const localTypeMatches = (ref: string): boolean => {
      const tail = refTail(ref);
      return tail !== undefined && (typesByTail.get(tail)?.some((t) => typeMatchesRef(t, ref)) ?? false);
    };
    // A signatureFrom's head binds as a component only when it names one: local
    // first, then `alias::component` through phase three. Anything else is a
    // type reference (`billing.change_listener`), which stays as written.
    const localComponents = new Set(index.components.map((c) => nameKey(c.id.split('::').pop()!)));
    const bindLocal = (kind: ReferenceKind, specKey: string): ReferenceMapper => (position, value) => {
      if (position === 'signatureFrom' && !value.includes('::') && !localComponents.has(nameKey(value))) return value;
      if (value.includes('::')) {
        raw.pending.push({ kind, specKey, position, authored: value, raw: false });
        return value;
      }
      if (IMPORTABLE_POSITIONS.has(position) && !localKeys.has(nameKey(value))) {
        raw.pendingImports.push({ kind, specKey, position, authored: value, raw: false });
      }
      return keyIn(key, value);
    };
    const keyed = <T extends { id: string }>(kind: ReferenceKind, spec: T): T => {
      const specKey = keyIn(key, spec.id);
      for (const r of rawReferences(kind, spec)) raw.pending.push({ kind, specKey, position: r.position, authored: r.value, raw: true });
      // Raw positions read per identifier: a bare type name no local type
      // matches, and a bare declared-call target no local spec names.
      for (const r of bareRawReferences(kind, spec)) {
        if (r.position === 'type') {
          if (r.value.includes('.') || localTypeMatches(r.value)) continue;
        } else if (localKeys.has(nameKey(r.value))) continue;
        raw.pendingImports.push({ kind, specKey, position: r.position, authored: r.value, raw: true });
      }
      return { ...mapSpecReferences(kind, spec, bindLocal(kind, specKey)), id: specKey };
    };
    index.subsystems = index.subsystems.map((s) => keyed('subsystem', s));
    index.components = index.components.map((c) => keyed('component', c));
    index.interfaces = index.interfaces.map((i) => keyed('interface', i));
    index.implementations = index.implementations.map((m) => keyed('implementation', m));
    index.types = index.types.map((t) => keyed('type', t));
    index.groups = index.groups.map((g) => keyed('group', g));
    if (key) {
      for (const kind of Object.keys(index.paths) as (keyof SpecIndex['paths'])[]) {
        index.paths[kind] = dict(Object.entries(index.paths[kind]).map(([id, file]) => [keyIn(key, id), file] as const));
      }
    }
    raw.record.specIds = [
      ...index.subsystems, ...index.components, ...index.interfaces,
      ...index.implementations, ...index.types, ...index.groups,
    ].map((s) => s.id);
    raw.record.problems.forEach((p) => { if (p.kind === 'duplicate-spec' && p.id && !p.id.includes('::') && key) p.id = keyIn(key, p.id); });
    if (key) index.duplicates = dict(Object.entries(index.duplicates).map(([id, file]) => [keyIn(key, id), file] as const));
    raw.record.system = keyedSystem(raw.rawSystem, key, raw.localSubsystems);
    // Step 11: each part's spec keys — the root's own keys whose files the part holds.
    for (const part of raw.record.parts) {
      if (part.directory === undefined) continue;
      const dir = part.directory;
      const held = (kind: keyof SpecIndex['paths']): string[] =>
        Object.entries(index.paths[kind]).filter(([, file]) => isWithin(dir, file)).map(([id]) => id);
      part.subsystems = held('subsystem');
      part.specIds = (Object.keys(index.paths) as (keyof SpecIndex['paths'])[]).flatMap(held);
    }
  }

  /**
   * The root's alias table: each member it followed, and each declared
   * external whose producer the scan read — by source.path, else by the one
   * project of the family answering to its id.
   */
  private bindAliases(raw: RawRoot, raws: RawRoot[]): void {
    for (const [alias, memberKey] of raw.memberKeys) raw.record.aliases.set(alias, memberKey);
    if (!raw.record.config) return;
    for (const decl of declaredExternals(raw.record.config)) {
      // A git, hosted or staged external is never read by the scan: it is judged through its pin, whatever else answers to its id.
      if (decl.problem || raw.record.aliases.has(decl.alias) || decl.sourceGit !== undefined || decl.sourceHosted !== undefined || decl.stage !== undefined) continue;
      const others = raws.filter((r) => r !== raw);
      let producer: RawRoot | undefined;
      if (decl.sourcePath !== undefined) {
        const at = chainDirKey(path.resolve(raw.dir, decl.sourcePath));
        producer = others.find((r) => chainDirKey(r.dir) === at && idOf(r) === decl.project);
      } else {
        const holders = others.filter((r) => idOf(r) === decl.project);
        if (holders.length === 1) producer = holders[0];
      }
      if (producer) raw.record.aliases.set(decl.alias, producer.record.namespace);
    }
  }

  /** ispec_index.listProjectRoots — the project roots the current scan read, bound root first. */
  listProjectRoots(): ScannedProjectRoot[] {
    this.scanAll();
    return this.cachedRoots;
  }

  /**
   * ispec_index.holdsDesign — whether the bound root holds anything to
   * approve: a subsystem, a type (flat, grouped or in a subsystem), an L0
   * export entry, or a direct member project (a part's specs are this root's
   * own subsystems and types). False only for an L0 with nothing below it.
   */
  holdsDesign(): boolean {
    // Step 1: the root's own subsystems and types, whatever their layout.
    const scan = this.scanAll();
    const bound = this.cachedRoots.find((r) => r.namespace === '');
    const own = new Set(bound?.specIds ?? []);
    if (scan.subsystems.some((s) => own.has(s.id)) || scan.types.some((t) => own.has(t.id))) return true;
    // Step 2: the L0's export table.
    if ((bound?.system?.publicInterfaces ?? []).length > 0) return true;
    // Step 3: a direct member project, read into the scan or only referenced.
    if (this.cachedRoots.some((r) => r.parent === '' && r.mountAlias !== undefined)) return true;
    return (bound?.referenced ?? []).length > 0;
  }

  // -------------------------------------------------------------------------
  // Stage 8: a spec's home
  // -------------------------------------------------------------------------

  /** The part whose folder holds a file (stage 8), with the declaration it was read under; null when none does. */
  partHolding(file: string): { part: ScannedPart; source?: ExternalSource } | null {
    this.scanAll();
    for (const raw of this.cachedRawRoots) {
      for (const part of raw.record.parts) {
        if (part.directory === undefined || !isWithin(part.directory, file)) continue;
        return { part, source: raw.members.find((m) => m.alias === part.alias)?.source };
      }
    }
    return null;
  }

  /**
   * spec_file_store.save step 2-4 (stage 8): the home a typed writer resolved is
   * refused before anything is written when it lies in a part fetched from
   * git — its files are the fetch cache's, read-only.
   */
  /**
   * Whether the contracts and implementations named can each be written where they live: refuses (PartReadOnly,
   * naming the part) one that lives in a part fetched from git, before anything is written. A write guard a
   * multi-spec edit asks up front, so a refusal never lands after its first write.
   */
  assertContractsWritable(targets: { kind: 'interface' | 'implementation'; id: string }[]): void {
    for (const t of targets) {
      const spec = this.load(t.kind, t.id) as { id: string; component?: string; contract?: string } | null;
      if (!spec) continue;
      this.assertHomeWritable(t.kind === 'interface' ? this.getInterfacePath(spec.id, spec.component!) : this.getImplementationPath(spec.id, spec.contract!));
    }
  }

  private assertHomeWritable(file: string): void {
    const held = this.readOnlyPartHolding(file);
    if (!held) return;
    throw new PartReadOnly(
      `The spec file ${file} belongs to the part "${held.part.alias}", fetched from git (${held.source?.git ?? 'its repository'} at ${held.part.commit ?? 'its pinned commit'}): `
      + 'a git part is read-only here. Edit it in its own repository, commit it there, and take it in with `wairon member update '
      + `${held.part.alias}\`. Nothing was written.`,
    );
  }

  /** The git part (its files the fetch cache's, read-only) whose folder holds a file; null when the file is writable. */
  private readOnlyPartHolding(file: string): { part: ScannedPart; source?: ExternalSource } | null {
    const held = this.partHolding(file);
    return held?.part.storage === 'git' ? held : null;
  }

  /**
   * spec_file_store.save step 5 / delete step 2: inside a hosted request, may the
   * request change this spec? Judged against the request's write reach with the
   * home's project root and the spec's owning subsystem — the document written
   * and, when a stored document is replaced or removed, the one stored (a
   * component moved out of a subsystem changes that subsystem too). Outside a
   * hosted request nothing is judged.
   */
  private assertHomeInReach(file: string, kind: SpecDocumentKind, document: unknown): void {
    if (!getWriteReach()) return;
    const { owners, shown } = this.homeOwners(file, kind, document);
    assertSpecWritesPermitted(owners, `writing ${kind} spec ${shown}`);
  }

  /**
   * The owners a write or delete at one home changes — the document written
   * (when one is) and the document stored there — with the home's path
   * relative to its project root (forward slashes), as a refusal names it.
   */
  private homeOwners(file: string, kind: SpecDocumentKind, document: unknown): { owners: SpecWriteOwner[]; shown: string } {
    const raw = this.homeRootOf(file);
    const owners: SpecWriteOwner[] = [];
    if (document !== null) owners.push(this.documentOwner(raw, kind, document));
    if (pathExists(file)) {
      try {
        owners.push(this.documentOwner(raw, kind, readSpecFile(file)));
      } catch {
        // An unreadable stored document names no owner beyond the one written.
      }
    }
    // The spec's path relative to its project root (forward slashes): the refusal names the file, never the server's folders.
    return { owners, shown: path.relative(raw.dir, file).split(path.sep).join('/') };
  }

  /** The project root a spec file is homed under: the root whose specs folder, or one of whose parts' folders, holds it (deepest wins). */
  private homeRootOf(file: string): { dir: string; namespace: string; project: string } {
    this.scanAll();
    let best: RawRoot | undefined;
    let depth = -1;
    for (const raw of this.cachedRawRoots) {
      const homes = [specPathsAt(raw.dir).specsDir(), ...raw.record.parts.map((p) => p.directory).filter((d): d is string => d !== undefined)];
      for (const home of homes) {
        if (isWithin(home, file) && path.resolve(home).length > depth) {
          best = raw;
          depth = path.resolve(home).length;
        }
      }
    }
    if (!best) return { dir: this.rootDir, namespace: '', project: path.basename(this.rootDir) };
    return { dir: best.dir, namespace: best.record.namespace, project: idOf(best) ?? (best.record.namespace || path.basename(best.dir)) };
  }

  /**
   * The owner of one spec DOCUMENT as stored in its root (its references local
   * to that root): a subsystem is its own, a component or type names its
   * subsystem, an interface or implementation follows its component; the L0, a
   * system-level type and a type group belong to no subsystem.
   */
  private documentOwner(root: { dir: string; namespace: string; project: string }, kind: SpecDocumentKind, document: unknown): SpecWriteOwner {
    const doc = (document ?? {}) as Record<string, unknown>;
    const local = (v: unknown): string | null => (typeof v === 'string' && v ? splitNamespace(v).localId : null);
    const key = (v: unknown): string | null => (typeof v === 'string' && v ? keyIn(root.namespace, splitNamespace(v).localId) : null);
    let subsystemId: string | null = null;
    if (kind === 'subsystem') subsystemId = local(doc.id);
    else if (kind === 'component' || kind === 'type') subsystemId = local(doc.subsystem);
    else if (kind === 'interface') subsystemId = this.componentSubsystem(key(doc.component));
    else if (kind === 'implementation') {
      const contract = key(doc.contract);
      subsystemId = this.componentSubsystem(contract ? this.loadInterfaceSpec(contract)?.component ?? null : null);
    }
    return { root: root.dir, project: root.project, subsystemId };
  }

  /** The local id of a component's subsystem, by the component's key; null when no such component is stored. */
  private componentSubsystem(componentKey: string | null): string | null {
    if (!componentKey) return null;
    const subsystem = this.loadComponentSpec(componentKey)?.subsystem;
    return subsystem ? splitNamespace(subsystem).localId : null;
  }

  /**
   * The owner of one IN-MEMORY spec (its references keys, as the loader binds
   * them) — what a multi-spec write (a rename, a method move) judges before its
   * first write. `staged` answers a spec the write itself creates.
   */
  specOwner(kind: string, spec: { id?: string; subsystem?: string; component?: string; contract?: string } | null, staged?: (kind: string, id: string) => { component?: string } | undefined): SpecWriteOwner {
    this.scanAll();
    const id = kind === 'system' ? '' : String(spec?.id ?? '');
    const namespace = (kind === 'system' ? '' : this.ownerKeyOf(id)) ?? '';
    const raw = this.cachedRawRoots.find((r) => r.record.namespace === namespace);
    const root = raw ? { dir: raw.dir, project: idOf(raw) ?? (namespace || path.basename(raw.dir)) } : { dir: this.rootDir, project: path.basename(this.rootDir) };
    const localOfKey = (v: string | undefined | null): string | null => (v ? splitNamespace(v).localId : null);
    let subsystemId: string | null = null;
    if (kind === 'subsystem') subsystemId = localOfKey(id);
    else if (kind === 'component' || kind === 'type') subsystemId = localOfKey(spec?.subsystem);
    else if (kind === 'interface') subsystemId = this.componentSubsystem(spec?.component ?? null);
    else if (kind === 'implementation' && spec?.contract) {
      const component = this.loadInterfaceSpec(spec.contract)?.component ?? staged?.('interface', spec.contract)?.component ?? null;
      subsystemId = this.componentSubsystem(component);
    }
    return { root: root.dir, project: root.project, subsystemId };
  }

  /** The file store's write, at a home the writer resolved — a part's folder included, a git part's refused. */
  private writeHome(file: string, document: unknown, kind: SpecDocumentKind): void {
    this.assertHomeWritable(file);
    this.assertHomeInReach(file, kind, document);
    try {
      writeSpecFile(file, document);
    } catch (e) {
      // Another session wrote the file since this one read it: drop every
      // cached read, so the next attempt starts from the tree as it stands.
      if (e instanceof SpecWriteConflictError) storeInvalidateCache();
      throw e;
    }
  }

  /**
   * The file store's delete, pruning up to the specs folder the file lives in
   * (its part's, for a part's file). A dry run is refused exactly as the
   * deletion would be, answers whether the document is there and removes nothing.
   */
  private removeHome(file: string, kind: SpecDocumentKind, dryRun?: boolean): boolean {
    this.assertHomeWritable(file);
    this.assertHomeInReach(file, kind, null);
    if (dryRun) return pathExists(file);
    const part = this.partHolding(file)?.part;
    return removeSpecFile(file, part?.directory ? specPathsAt(part.directory).specsDir() : this.paths.specsDir());
  }

  // -------------------------------------------------------------------------
  // Namespace / member resolution
  // -------------------------------------------------------------------------

  /** A member's key → its project root, as the scan recorded it; null for a key no followed member has. */
  resolveSubprojectForNamespace(namespace: string): string | null {
    const root = this.rootCovering(namespace);
    return root ? root.directory : null;
  }

  /** The deepest member key that prefixes a key: the project whose files hold that spec. */
  getSubprojectPrefix(qualifiedId: string): string | null {
    let deepest: string | null = null;
    for (const root of this.listProjectRoots()) {
      if (!root.namespace || !qualifiedId.startsWith(`${root.namespace}::`)) continue;
      if (deepest === null || root.namespace.length > deepest.length) deepest = root.namespace;
    }
    return deepest;
  }

  /**
   * Whether a stored key may answer a path built for `id`: it is in the same
   * project (the same deepest member key, '' for the bound project's own).
   */
  private inHomeOf(key: string, id: string): boolean {
    const home = this.getSubprojectPrefix(key) ?? '';
    const wanted = this.getSubprojectPrefix(id) ?? '';
    return home === wanted;
  }

  /** The member root whose key is the namespace, or its longest prefix. */
  private rootCovering(namespace: string): ScannedProjectRoot | null {
    let best: ScannedProjectRoot | null = null;
    for (const root of this.listProjectRoots()) {
      if (!root.namespace) continue;
      if (namespace !== root.namespace && !namespace.startsWith(`${root.namespace}::`)) continue;
      if (!best || root.namespace.length > best.namespace.length) best = root;
    }
    return best;
  }

  /** The root that owns a key: the one that declared it, else the one whose key is its longest prefix; '' for a bare id. */
  private ownerKeyOf(key: string): string | null {
    if (!this.cachedOwners) {
      this.cachedOwners = new Map();
      for (const root of this.listProjectRoots()) for (const id of root.specIds) if (!this.cachedOwners.has(id)) this.cachedOwners.set(id, root.namespace);
    }
    const owner = this.cachedOwners.get(key);
    if (owner !== undefined) return owner;
    // A key lies in a member only strictly under its key: a bare `billing` is
    // the bound root's own id even where a member is keyed `billing`.
    const covering = this.getSubprojectPrefix(key);
    if (covering) return covering;
    return key.includes('::') ? null : '';
  }

  /**
   * Bind one reference written in the project `rootKey` the way the scan binds
   * it: a bare id is local, `alias::name` goes through the alias table to the
   * producer's public name, a deprecated form lands nowhere.
   * The write-side twin of phase three, for a delta written with local names.
   */
  bindReference(rootKey: string, reference: string): string {
    if (!reference.includes('::')) return keyIn(rootKey, reference);
    this.scanAll();
    const raw = this.cachedRawRoots.find((r) => r.record.namespace === rootKey);
    if (!raw) return reference;
    return bindAuthored(raw, this.cachedRawRoots, this.cachedReadables, reference).value;
  }

  /**
   * Write one in-memory reference back relative to the project owning the
   * spec — the exact inverse of the scan's binding. With `carry`, a value that
   * still equals what the scan bound its authored text to is written back as
   * authored, byte for byte. Otherwise: a key in the owning project is bare,
   * a key in another project is `alias::publicName`, anything else as it came.
   * Never `super::`, a leading `::` or a member path.
   */
  private writeReference(from: string, specKey: string, position: string, value: string, carry: Map<string, number> | null): string {
    if (carry) {
      const authored = this.carriedAuthoredText(specKey, position, value, carry);
      if (authored !== undefined) return authored;
    }
    const owner = this.ownerKeyOf(value);
    if (owner === null) return value;
    if (owner === from) return localOf(owner, value);
    const target = this.cachedRawRoots.find((r) => r.record.namespace === owner);
    const referrer = this.cachedRawRoots.find((r) => r.record.namespace === from);
    if (!target || !referrer) return value;
    const alias = aliasFor(referrer, owner) ?? idOf(target);
    if (!alias) return value;
    const entry = target.record.exports.entries.find((e) => exportedKey(e) === value);
    return `${alias}::${entry?.publicName ?? localOf(owner, value)}`;
  }

  /**
   * The authored text the scan bound to this value at this position of this
   * spec, when it did. Two texts that bound to one value (`super::x` and
   * `::a::x` side by side) are carried in the order they were written, one
   * each: `used` counts the ones this spec's write already spent.
   */
  private carriedAuthoredText(specKey: string, position: string, value: string, used: Map<string, number>): string | undefined {
    if (!this.carryIndex) {
      this.carryIndex = new Map();
      for (const root of this.cachedRoots) {
        for (const ref of root.authoredReferences) {
          const k = `${ref.specId}|${ref.position}|${ref.resolved}`;
          this.carryIndex.set(k, [...(this.carryIndex.get(k) ?? []), ref.authored]);
        }
      }
    }
    const k = `${specKey}|${position}|${value}`;
    const texts = this.carryIndex.get(k);
    if (!texts) return undefined;
    const n = used.get(k) ?? 0;
    used.set(k, n + 1);
    return texts[Math.min(n, texts.length - 1)];
  }

  /** A spec written back relative to the project that owns it: its own id local, every reference through writeReference. */
  private relativizeSpec<T extends { id: string }>(kind: ReferenceKind, spec: T, carry = true): T {
    this.scanAll();
    const from = this.getSubprojectPrefix(spec.id) ?? '';
    const carrying = carry && !this.carryDisabled ? new Map<string, number>() : null;
    // A signatureFrom's head is written back only when the scan bound it as a
    // component; a type reference stays as it came, exactly as it was read.
    const components = new Set(this.scanAll().components.map((c) => c.id));
    // An implements entry with `::` is another project's extension point, except the key
    // the loader bound a local entry of this project's own component to.
    const anotherProjects = (entry: string): boolean => hasQualifier(entry) && !(components.has(entry) && this.ownerKeyOf(entry) === from);
    const mapped = mapSpecReferences(kind, spec, (position, value) => (position === 'signatureFrom' && !components.has(value)
      ? value
      : this.writeReference(from, spec.id, position, value, carrying)), anotherProjects);
    // A local id never carries `::`: a subsystem-qualified own id is written by its last segment.
    return { ...mapped, id: localOf(from, spec.id).split('::').pop()! };
  }

  /**
   * The keys an `alias::name` read lands on when no spec holds the id as
   * written: the id bound through the bound project's alias table as a write
   * binds it (a public name to the member's key), and the member's own key for
   * a name it does not export — so a read resolves the form the guide
   * prescribes exactly as a write resolves it to refuse. None for a bare id.
   */
  private aliasedReadKeys(id: string): string[] {
    if (!id.includes('::') || pathSafeIdProblem(id) !== null) return [];
    const out: string[] = [];
    try {
      const bound = this.bindReference('', id);
      if (bound !== id) out.push(bound);
    } catch { /* an id the binder cannot read lands nowhere */ }
    const at = id.indexOf('::');
    const namespace = this.cachedRawRoots[0]?.record.aliases.get(id.slice(0, at));
    if (namespace !== undefined && namespace !== '' && this.rootCovering(namespace) !== null) out.push(`${namespace}::${id.slice(at + 2)}`);
    return [...new Set(out)];
  }

  /**
   * The references a delta writes in ANOTHER TEXT than the stored spec holds
   * at the same position while both bind to one target (core_orchestrator
   * updateSpec step 14): the stored file's authored texts read per position,
   * the delta's read the same way, and a delta text the position does not hold
   * whose binding equals a stored text's binding is a respelling of it.
   */
  private referenceRespellingsOf(kind: WritableSpecKind, id: string, delta: Record<string, unknown>): { position: string; from: string; to: string }[] {
    if (kind === 'system') return [];
    const file = this.storedFileOf(kind, id);
    if (!file || !specPathExists(file)) return [];
    let stored: Record<string, unknown>;
    try {
      stored = JSON.parse(JSON.stringify(readSpecFile(file))) as Record<string, unknown>;
    } catch {
      return [];
    }
    const held = new Map<string, Set<string>>();
    respellStoredReferences(kind, stored, (position, value) => {
      held.set(position, (held.get(position) ?? new Set<string>()).add(value));
      return value;
    });
    const written: { position: string; value: string }[] = [];
    respellStoredReferences(kind, JSON.parse(JSON.stringify(delta)) as Record<string, unknown>, (position, value) => {
      written.push({ position, value });
      return value;
    });
    const prefix = this.writePrefixFor(id);
    const bind = (value: string): string => {
      try {
        return this.bindReference(prefix, value);
      } catch {
        return value;
      }
    };
    const out: { position: string; from: string; to: string }[] = [];
    for (const w of written) {
      const texts = held.get(w.position);
      if (!texts || texts.has(w.value)) continue;
      const target = bind(w.value);
      const from = [...texts].find((s) => s !== w.value && bind(s) === target);
      if (from !== undefined && !out.some((o) => o.position === w.position && o.from === from)) out.push({ position: w.position, from, to: w.value });
    }
    return out;
  }

  /**
   * A change report's values in the spelling the write STORES: each reference
   * another project provides — compared on its bound form (`geo-sdk::distance_portal`)
   * — echoed as the text the delta wrote, else the text the stored file holds
   * (`geo::distance`), so the report never names an internal id the file does
   * not carry. Changes naming no such reference come back as they were.
   */
  private echoAsAuthored(kind: WritableSpecKind, id: string, delta: Record<string, unknown>, changes: SpecChange[]): SpecChange[] {
    if (kind === 'system') return changes;
    const prefix = this.writePrefixFor(id);
    const spelled = new Map<string, string>();
    const learn = (doc: Record<string, unknown>): void => {
      respellStoredReferences(kind, doc, (_position, value) => {
        if (value.includes('::')) {
          try {
            const bound = this.bindReference(prefix, value);
            if (bound !== value && !spelled.has(bound)) spelled.set(bound, value);
          } catch { /* a text the binder cannot read is echoed as it is */ }
        }
        return value;
      });
    };
    learn(JSON.parse(JSON.stringify(delta)) as Record<string, unknown>);
    const file = this.storedFileOf(kind, id);
    if (file && pathExists(file)) {
      try { learn(JSON.parse(JSON.stringify(readSpecFile(file))) as Record<string, unknown>); } catch { /* unreadable: echo as compared */ }
    }
    if (spelled.size === 0) return changes;
    const boundIds = [...spelled.keys()].sort((a, b) => b.length - a.length);
    const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, (c) => `\\${c}`);
    const pattern = new RegExp(`(?<![A-Za-z0-9_:-])(?:${boundIds.map(escape).join('|')})(?![A-Za-z0-9_-]|::)`, 'g');
    const echo = (text: string | undefined): string | undefined => (text === undefined ? text : text.replace(pattern, (bound) => spelled.get(bound) ?? bound));
    return changes.map((c) => ({ ...c, ...(c.before !== undefined ? { before: echo(c.before) } : {}), ...(c.after !== undefined ? { after: echo(c.after) } : {}) }));
  }

  /**
   * spec_loader.readProjectSystem — the L0 a system id names, and the one
   * place that decides it. A bare id names this project's own L0 when it is
   * `system`, the L0's name or the project id. An `alias::name` (or
   * `project-id::name`) id names a member project's own L0, read from its root
   * as stored (its export table included), when the name is `system`, the
   * member's L0 name or its project id. Otherwise it answers the reason no L0
   * answers — a name the L0 does not go by, a part (whose subsystems are this
   * project's own, under this project's L0), an external (its L0 is not held
   * here; its exports are read by `alias::name`, a pinned spec read, so no pin
   * is read here), or a prefix that is no alias — and never one project's L0
   * under another's id. Read-only, never cached.
   */
  readProjectSystem(id: string): ProjectSystemRead {
    this.scanAll();
    const bound = this.cachedRawRoots[0];
    const at = id.lastIndexOf('::');
    if (at <= 0) return this.ownSystemRead(id, bound);
    const head = id.slice(0, at);
    const namespace = bound?.record.aliases.get(head) ?? head;
    const root = this.listProjectRoots().find((r) => r.namespace !== '' && r.namespace === namespace);
    if (root) return this.memberSystemRead(root, head, id.slice(at + 2), bound?.dir ?? this.rootDir);
    return this.unreadSystem(head, id, bound);
  }

  /** The bound project's own L0, when the id is one of its names. */
  private ownSystemRead(id: string, bound: RawRoot | undefined): ProjectSystemRead {
    const system = this.loadSystemSpec();
    const project = (bound ? idOf(bound) : undefined) ?? system?.name ?? '';
    const base = { alias: '', project, root: '.', source: 'own' as const };
    if (!system) return { ...base, problem: 'this project has no readable L0' };
    const names = [...new Set(['system', system.name, ...(project ? [project] : [])])];
    if (!names.includes(id)) {
      return { ...base, problem: `no L0 is named "${id}": this project's L0 is read as ${names.map((n) => `"${n}"`).join(' or ')}, and a member project's as "<alias>::system"` };
    }
    return { ...base, spec: system };
  }

  /** A member project's own L0, read from its root as stored, when the name is one it goes by. */
  private memberSystemRead(root: ScannedProjectRoot, head: string, name: string, boundDir: string): ProjectSystemRead {
    const alias = root.mountAlias ?? head;
    const project = root.namespace;
    const rel = path.relative(boundDir, root.directory).split(path.sep).join('/') || '.';
    const base = { alias, project, root: rel, source: 'member' as const };
    const file = specPathsAt(root.directory).specsSystem();
    let system: SystemSpec | null = null;
    try {
      system = specPathExists(file) ? SystemSpecSchema.parse(readSpecFile(file)) : null;
    } catch (e) {
      return { ...base, problem: `the member "${alias}" (project ${project}) has an L0 that cannot be read: ${String((e as Error)?.message ?? e).split('\n')[0]}` };
    }
    if (!system) return { ...base, problem: `the member "${alias}" (project ${project}) declares no L0 of its own` };
    const names = [...new Set(['system', system.name, project])];
    if (!names.includes(name)) {
      return { ...base, problem: `"${head}::${name}" names no L0: the member "${alias}" (project ${project}) has its L0 read as ${names.map((n) => `"${head}::${n}"`).join(' or ')}` };
    }
    return { ...base, spec: system };
  }

  /** Why a prefix that names no followed member answers no L0: a part, an external, or nothing known. */
  private unreadSystem(head: string, id: string, bound: RawRoot | undefined): ProjectSystemRead {
    if (bound?.record.parts.some((p) => p.alias === head)) {
      return { alias: head, project: idOf(bound) ?? '', root: '.', source: 'part', problem: `"${head}" is a part of this project: its subsystems are this project's own and it has no L0 of its own — read this project's L0 as "system"` };
    }
    // A declared external: its L0 is not held here. Its pin, as reference_resolver.pins decides it, is read only for the names it lists.
    const declared = bound?.record.config ? declaredExternals(bound.record.config).find((d) => d.alias === head) : undefined;
    if (declared) {
      const snapshot = bound ? rootPins(bound).find((p) => p.alias === head)?.snapshot : undefined;
      const exports = snapshot ? [...snapshot.interfaces.map((e) => e.id), ...(snapshot.exportedTypes ?? []).map((t) => t.id)] : [];
      const named = !snapshot ? ' — it holds no pin' : exports.length > 0 ? ` — its pin exports (${exports.join(', ')})` : ' — its pin exports nothing';
      return {
        alias: head, project: declared.project, root: '.', source: 'external', ...(snapshot ? { exports } : {}),
        problem: `"${head}" is an external of this project: its L0 is not held here${named}; read each as "${head}::<name>" (a pinned spec read)`,
      };
    }
    return { alias: head, project: '', root: '.', source: 'unknown', problem: `"${head}" is no member, part or external of this project, so "${id}" names no L0 — this project's own L0 is read as "system"` };
  }

  // -------------------------------------------------------------------------
  // Path builders
  //
  // Every id a path is built from must be path-safe FIRST: a subsystem, a
  // component, a contract, an implementation or a type id becomes a folder or
  // a file name, and one carrying a separator or a `..` segment would build a
  // path out of the tree — into another project's specs. Refused here, before
  // any path exists, whichever write asked.
  // -------------------------------------------------------------------------

  getSubsystemPath(id: string): string {
    assertPathSafe(id, 'subsystem');
    const index = this.scanAll();
    if (index.paths.subsystem[id]) {
      return index.paths.subsystem[id];
    }
    if (id.includes('::')) {
      const parts = id.split('::');
      const childProj = this.resolveSubprojectForNamespace(parts.slice(0, -1).join('::'));
      if (childProj) {
        return workspaceFor(childProj).getSubsystemPath(parts[parts.length - 1]);
      }
    }

    // A bare id is the bound project's own: ids are per project, so one a
    // member also holds names a NEW local subsystem, never the member's file.
    const suffix = `::${id}`;
    const matches = Object.keys(index.paths.subsystem).filter(key => key.endsWith(suffix) && this.inHomeOf(key, id));
    if (matches.length === 1) {
      return index.paths.subsystem[matches[0]];
    }

    if (holdsSpecFiles(this.paths.specsSubsystemsDir())) {
      return path.join(this.paths.specsSubsystemsDir(), `${id}.yaml`);
    }
    return path.join(this.paths.specsDir(), id, '.index.yaml');
  }

  getComponentPath(id: string, subsystemId?: string): string {
    assertPathSafe(id, 'component');
    if (subsystemId !== undefined) assertPathSafe(subsystemId, 'subsystem');
    const index = this.scanAll();
    if (index.paths.component[id]) {
      return index.paths.component[id];
    }

    if (id.includes('::')) {
      const parts = id.split('::');
      const childProj = this.resolveSubprojectForNamespace(parts.slice(0, -1).join('::'));
      if (childProj) {
        const remainingId = parts[parts.length - 1];
        const remainingSubsystem = subsystemId ? subsystemId.split('::').pop() : undefined;
        return workspaceFor(childProj).getComponentPath(remainingId, remainingSubsystem);
      }
    }

    // Owned members nest one level deep inside their owning pattern's folder
    // (patterns never own patterns, so it is exactly one level). The owner is
    // one of the id's own project: a member's Repository owning a component
    // of the same local id is another project's, and its folder is not a home.
    // In the flat layout an owned member's file sits beside its owner's, in the
    // folder the owner's group chain names (spec_index.componentPath step 3).
    const owner = findOwner(id, index.components.filter((c) => this.inHomeOf(c.id, id)));
    if (owner) {
      const ownerPath = index.paths.component[owner.id];
      if (ownerPath && ownerPath.endsWith('.index.yaml')) {
        return path.join(path.dirname(ownerPath), id, '.index.yaml');
      }
      if (ownerPath) return path.join(path.dirname(ownerPath), `${id}.yaml`);
    }

    if (subsystemId) {
      const subPath = this.getSubsystemPath(subsystemId);
      const subDir = path.dirname(subPath);
      if (subPath.endsWith('.index.yaml')) {
        return path.join(subDir, id, '.index.yaml');
      }
    }

    if (holdsSpecFiles(this.paths.specsComponentsDir())) {
      return path.join(this.paths.specsComponentsDir(), `${id}.yaml`);
    }

    const targetSubsystem = subsystemId || 'default';
    return path.join(this.paths.specsDir(), targetSubsystem, id, '.index.yaml');
  }

  getInterfacePath(id: string, componentId?: string): string {
    assertPathSafe(id, 'interface');
    if (componentId !== undefined) assertPathSafe(componentId, 'component');
    const index = this.scanAll();
    if (index.paths.interface[id]) {
      return index.paths.interface[id];
    }

    if (id.includes('::')) {
      const parts = id.split('::');
      const childProj = this.resolveSubprojectForNamespace(parts.slice(0, -1).join('::'));
      if (childProj) {
        const remainingId = parts[parts.length - 1];
        const remainingComponent = componentId ? componentId.split('::').pop() : undefined;
        return workspaceFor(childProj).getInterfacePath(remainingId, remainingComponent);
      }
    }

    if (componentId && componentId.includes('::')) {
      const parts = componentId.split('::');
      const childProj = this.resolveSubprojectForNamespace(parts.slice(0, -1).join('::'));
      if (childProj) {
        const remainingComponent = parts[parts.length - 1];
        return workspaceFor(childProj).getInterfacePath(id, remainingComponent);
      }
    }

    if (componentId) {
      const compPath = this.getComponentPath(componentId);
      const compDir = path.dirname(compPath);
      if (compPath.endsWith('.index.yaml')) {
        return path.join(compDir, '.interface.yaml');
      }
    }

    if (holdsSpecFiles(this.paths.specsInterfacesDir())) {
      return path.join(this.paths.specsInterfacesDir(), ...this.contractGroupSegments(componentId), `${id}.yaml`);
    }

    const targetComponent = componentId || 'default';
    return path.join(this.paths.specsDir(), 'default', targetComponent, '.interface.yaml');
  }

  getImplementationPath(id: string, contractId?: string): string {
    assertPathSafe(id, 'implementation');
    if (contractId !== undefined) assertPathSafe(contractId, 'interface');
    const index = this.scanAll();
    if (index.paths.implementation[id]) {
      return index.paths.implementation[id];
    }

    if (id.includes('::')) {
      const parts = id.split('::');
      const childProj = this.resolveSubprojectForNamespace(parts.slice(0, -1).join('::'));
      if (childProj) {
        const remainingId = parts[parts.length - 1];
        const remainingContract = contractId ? contractId.split('::').pop() : undefined;
        return workspaceFor(childProj).getImplementationPath(remainingId, remainingContract);
      }
    }

    if (contractId && contractId.includes('::')) {
      const parts = contractId.split('::');
      const childProj = this.resolveSubprojectForNamespace(parts.slice(0, -1).join('::'));
      if (childProj) {
        const remainingContract = parts[parts.length - 1];
        return workspaceFor(childProj).getImplementationPath(id, remainingContract);
      }
    }

    if (contractId) {
      const intfPath = this.getInterfacePath(contractId);
      const intfDir = path.dirname(intfPath);
      if (intfPath.endsWith('.interface.yaml')) {
        return path.join(intfDir, '.implementation.yaml');
      }
    }

    if (holdsSpecFiles(this.paths.specsImplementationsDir())) {
      const contract = contractId ? this.scanAll().interfaces.find((i) => i.id === contractId) : undefined;
      return path.join(this.paths.specsImplementationsDir(), ...this.contractGroupSegments(contract?.component), `${id}.yaml`);
    }

    const targetContract = contractId ? contractId.replace(/^i/, '') : 'default';
    return path.join(this.paths.specsDir(), 'default', targetContract, '.implementation.yaml');
  }

  /** The folder names from the top-level group down to a group of the tree; empty for no group or one the tree does not hold. */
  private groupSegments(groupId: string | undefined): string[] {
    if (groupId === undefined || groupId === '') return [];
    const groups = this.scanAll().groups;
    const { localId } = splitNamespace(groupId);
    const group = groups.find((g) => g.id === groupId) ?? groups.find((g) => splitNamespace(g.id).localId === localId);
    return group ? groupChain(group, groups).map((id) => splitNamespace(id).localId) : [];
  }

  /** The group folders a component's flat contract or implementation file sits in (the component's group chain; an owned member's owner's). */
  private contractGroupSegments(componentId: string | undefined): string[] {
    if (componentId === undefined) return [];
    return this.groupSegments(this.placingGroup(componentId));
  }

  /** The group whose folder a component's flat files sit in: its owner's for a pattern's owned member, else its own. */
  private placingGroup(componentId: string): string | undefined {
    const index = this.scanAll();
    const owner = findOwner(componentId, index.components.filter((c) => this.inHomeOf(c.id, componentId)));
    return (owner ?? index.components.find((c) => c.id === componentId))?.group;
  }

  /** The specs folder of the root (the bound project or the part) holding a file. */
  private specsFolderHolding(file: string): string {
    const part = this.partHolding(file)?.part;
    return part?.directory ? specPathsAt(part.directory).specsDir() : this.paths.specsDir();
  }

  /** The flat-layout folder of one kind in the root holding a file. */
  private flatFolderHolding(file: string, kind: 'subsystems' | 'components' | 'interfaces' | 'implementations'): string {
    const part = this.partHolding(file)?.part;
    const at = part?.directory ? specPathsAt(part.directory) : this.paths;
    return kind === 'subsystems' ? at.specsSubsystemsDir()
      : kind === 'components' ? at.specsComponentsDir()
        : kind === 'interfaces' ? at.specsInterfacesDir() : at.specsImplementationsDir();
  }

  /**
   * spec_index.subsystemPath, step 2 and 5 for a write: where the subsystem's
   * file belongs given the group it names. A recorded file that sits where its
   * STORED group places it follows a regroup (or leaving a group); one that
   * sits elsewhere keeps its place, and a new subsystem is placed in its
   * group's folder.
   */
  private subsystemWritePath(spec: SubsystemSpec): string {
    const base = this.getSubsystemPath(spec.id);
    if (spec.id.includes('::')) return base;
    const index = this.scanAll();
    const recorded = index.paths.subsystem[spec.id];
    const nested = base.endsWith('.index.yaml');
    const specsRoot = recorded ? this.specsFolderHolding(recorded) : this.paths.specsDir();
    const flatRoot = recorded ? this.flatFolderHolding(recorded, 'subsystems') : this.paths.specsSubsystemsDir();
    const place = (group: string | undefined): string => (nested
      ? path.join(specsRoot, ...this.groupSegments(group), spec.id, '.index.yaml')
      : path.join(flatRoot, ...this.groupSegments(group), `${spec.id}.yaml`));
    return this.regroupedPath(recorded, base, index.subsystems.find((s) => s.id === spec.id)?.group, spec.group, place);
  }

  /** The component's counterpart: where its own file (nested: its folder's index) belongs given the group it names. */
  private componentWritePath(spec: ComponentSpec): string {
    const base = this.getComponentPath(spec.id, spec.subsystem);
    if (spec.id.includes('::')) return base;
    const index = this.scanAll();
    // An owned member nests in its owner's folder whatever its group.
    if (findOwner(spec.id, index.components.filter((c) => this.inHomeOf(c.id, spec.id)))) return base;
    const recorded = index.paths.component[spec.id];
    const stored = index.components.find((c) => c.id === spec.id);
    const nested = base.endsWith('.index.yaml');
    const flatRoot = recorded ? this.flatFolderHolding(recorded, 'components') : this.paths.specsComponentsDir();
    const place = (group: string | undefined, subsystem: string): string => {
      if (!nested) return path.join(flatRoot, ...this.groupSegments(group), `${spec.id}.yaml`);
      const subPath = this.getSubsystemPath(subsystem);
      const subDir = subPath.endsWith('.index.yaml') ? path.dirname(subPath) : path.join(this.paths.specsDir(), subsystem || 'default');
      return path.join(subDir, ...this.groupSegments(group), spec.id, '.index.yaml');
    };
    return this.regroupedPath(recorded, base, stored?.group, spec.group, (g) => place(g, g === spec.group ? spec.subsystem : (stored?.subsystem ?? spec.subsystem)));
  }

  /**
   * The placement a spec's write answers: a new spec, or one sitting where its
   * stored group places it, goes where the group it now names places it; a
   * file sitting anywhere else keeps its recorded place (the groups rule
   * reports it, and doctor --fix moves it).
   */
  private regroupedPath(recorded: string | undefined, base: string, storedGroup: string | undefined, group: string | undefined, place: (group: string | undefined) => string): string {
    if (recorded === undefined) return samePlace(base, place(undefined)) ? place(group) : base;
    return samePlace(recorded, place(storedGroup)) ? place(group) : recorded;
  }

  /** Move a component's file to a new placement: the whole folder (nested: component, contract, implementation and owned members), or the file and its contract files (flat). */
  private relocateComponent(spec: ComponentSpec, recorded: string, target: string): void {
    this.assertHomeWritable(recorded);
    this.assertHomeWritable(target);
    if (ioFiles.exists(target)) throw new Error(`Refusing to move component "${spec.id}" to ${path.relative(this.rootDir, target)}: another file already holds it.`);
    if (recorded.endsWith('.index.yaml')) {
      const from = path.dirname(recorded);
      const to = path.dirname(target);
      if (ioFiles.exists(to)) throw new Error(`Refusing to move component "${spec.id}" to ${path.relative(this.rootDir, to)}: that folder already exists.`);
      ensureDir(path.dirname(to));
      renamePath(from, to);
      this.pruneEmptyFolders(path.dirname(from), this.specsFolderHolding(recorded));
    } else {
      // A pattern's owned members that sat beside it move with it (spec_file_store.save step 8).
      const index = this.scanAll();
      const members = (spec.owns ?? [])
        .map((m) => splitNamespace(m).localId)
        .filter((m) => m !== spec.id && this.inHomeOf(spec.id, m))
        .map((m) => ({ id: m, file: index.paths.component[m] }))
        .filter((m): m is { id: string; file: string } => m.file !== undefined && !m.file.endsWith('.index.yaml') && samePlace(path.dirname(m.file), path.dirname(recorded)));
      const memberMoves = members.map((m) => ({ id: m.id, from: m.file, to: path.join(path.dirname(target), path.basename(m.file)) }));
      for (const move of memberMoves) {
        this.assertHomeWritable(move.to);
        if (ioFiles.exists(move.to)) throw new Error(`Refusing to move component "${move.id}" with its owner "${spec.id}" to ${path.relative(this.rootDir, move.to)}: another file already holds it.`);
      }
      ensureDir(path.dirname(target));
      renamePath(recorded, target);
      for (const move of memberMoves) renamePath(move.from, move.to);
      this.pruneEmptyFolders(path.dirname(recorded), this.flatFolderHolding(recorded, 'components'));
      dropScannedIndexes();
      for (const move of memberMoves) this.placeContractFiles(move.id, this.groupSegments(spec.group));
    }
    dropScannedIndexes();
    this.placeContractFiles(spec.id, this.groupSegments(spec.group));
  }

  /** Remove each emptied folder from `at` upward, stopping at (and keeping) `stop`. */
  private pruneEmptyFolders(at: string, stop: string): void {
    const root = path.resolve(stop);
    let dir = path.resolve(at);
    while (dir !== root && dir.startsWith(root) && ioFiles.exists(dir) && ioFiles.list(dir).length === 0) {
      ioFiles.removeEmptyDir(dir);
      dir = path.dirname(dir);
    }
  }

  /**
   * A component's flat contract and implementation files follow its group:
   * interfaces/<chain>/<id>.yaml and implementations/<chain>/<id>.yaml. A
   * nested one (.interface.yaml, .implementation.yaml) travels with the folder.
   */
  private placeContractFiles(componentId: string, segments: string[]): void {
    const index = this.scanAll();
    const contracts = index.interfaces.filter((i) => i.component === componentId);
    const moves: Array<{ from: string; to: string; stop: string }> = [];
    const plan = (file: string | undefined, kind: 'interfaces' | 'implementations'): void => {
      if (file === undefined || path.basename(file).startsWith('.')) return;
      const root = this.flatFolderHolding(file, kind);
      if (!isWithin(root, file)) return;
      const to = path.join(root, ...segments, path.basename(file));
      if (!samePlace(file, to)) moves.push({ from: file, to, stop: root });
    };
    for (const contract of contracts) plan(index.paths.interface[contract.id], 'interfaces');
    const ids = new Set(contracts.map((c) => c.id));
    for (const impl of index.implementations.filter((m) => ids.has(m.contract))) plan(index.paths.implementation[impl.id], 'implementations');
    for (const move of moves) {
      this.assertHomeWritable(move.to);
      if (ioFiles.exists(move.to)) throw new Error(`Refusing to move ${path.relative(this.rootDir, move.from)} to ${path.relative(this.rootDir, move.to)}: another file already holds it.`);
    }
    for (const move of moves) {
      ensureDir(path.dirname(move.to));
      renamePath(move.from, move.to);
      this.pruneEmptyFolders(path.dirname(move.from), move.stop);
    }
    if (moves.length > 0) dropScannedIndexes();
  }

  /** Move a subsystem's file to a new placement: its whole folder (nested), or its file (flat). */
  private relocateSubsystem(id: string, recorded: string, target: string): void {
    this.assertHomeWritable(recorded);
    this.assertHomeWritable(target);
    if (ioFiles.exists(target)) throw new Error(`Refusing to move subsystem "${id}" to ${path.relative(this.rootDir, target)}: another file already holds it.`);
    if (recorded.endsWith('.index.yaml')) {
      const from = path.dirname(recorded);
      const to = path.dirname(target);
      if (ioFiles.exists(to)) throw new Error(`Refusing to move subsystem "${id}" to ${path.relative(this.rootDir, to)}: that folder already exists.`);
      ensureDir(path.dirname(to));
      renamePath(from, to);
      this.pruneEmptyFolders(path.dirname(from), this.specsFolderHolding(recorded));
    } else {
      ensureDir(path.dirname(target));
      renamePath(recorded, target);
      this.pruneEmptyFolders(path.dirname(recorded), this.flatFolderHolding(recorded, 'subsystems'));
    }
    dropScannedIndexes();
  }

  getTypePath(id: string, subsystemId?: string, group?: string): string {
    assertPathSafe(id, 'type');
    if (subsystemId !== undefined && subsystemId !== '') assertPathSafe(subsystemId, 'subsystem');
    if (group !== undefined && group !== '') assertPathSafe(group, 'group');
    const index = this.scanAll();
    if (index.paths.type[id]) return index.paths.type[id];

    if (id.includes('::')) {
      const parts = id.split('::');
      const childProj = this.resolveSubprojectForNamespace(parts.slice(0, -1).join('::'));
      if (childProj) {
        const remainingId = parts[parts.length - 1];
        const remainingSubsystem = subsystemId ? subsystemId.split('::').pop() : undefined;
        const remainingGroup = group ? group.split('::').pop() : undefined;
        return workspaceFor(childProj).getTypePath(remainingId, remainingSubsystem, remainingGroup);
      }
    }

    if (subsystemId && subsystemId.includes('::')) {
      const parts = subsystemId.split('::');
      const childProj = this.resolveSubprojectForNamespace(parts.slice(0, -1).join('::'));
      if (childProj) {
        const remainingSubsystem = parts[parts.length - 1];
        const remainingGroup = group ? group.split('::').pop() : undefined;
        return workspaceFor(childProj).getTypePath(id, remainingSubsystem, remainingGroup);
      }
    }

    const { localId: plainId } = splitNamespace(id);
    const targetGroup = group || index.types.find((t) => t.id === id || t.id === plainId)?.group;
    if (targetGroup) {
      const { localId: plainGroup } = splitNamespace(targetGroup);
      const groupPath = ownGet(index.paths.group, targetGroup) || ownGet(index.paths.group, plainGroup);
      if (groupPath) {
        const localId = id.split('::').pop()!;
        return path.join(path.dirname(groupPath), `${localId}.yaml`);
      }
    }

    let localId = id;
    if (id.includes('::')) {
      const parts = id.split('::');
      localId = parts[parts.length - 1];
      if (!subsystemId) {
        subsystemId = parts.slice(0, -1).join('::');
      }
    }

    if (subsystemId) {
      const subPath = this.getSubsystemPath(subsystemId);
      const subDir = path.dirname(subPath);
      if (subPath.endsWith('.index.yaml')) {
        return path.join(subDir, 'types', `${localId}.yaml`);
      }
    }
    return path.join(this.paths.specsTypesDir(), `${localId}.yaml`);
  }

  /**
   * Where a type with no group lives: its subsystem's types/ folder (nested layout), else the shared
   * types dir of the tree that holds `stored` — a part's own, for a type a part holds, so clearing a
   * group never moves a file out of its part.
   */
  private ungroupedTypePath(id: string, subsystemId: string | undefined, stored: string): string {
    const localId = id.split('::').pop()!;
    const sub = subsystemId || (id.includes('::') ? id.split('::').slice(0, -1).join('::') : undefined);
    if (sub) {
      const subPath = this.getSubsystemPath(sub);
      if (subPath.endsWith('.index.yaml')) return path.join(path.dirname(subPath), 'types', `${localId}.yaml`);
    }
    const part = this.partHolding(stored)?.part;
    const typesDir = part?.directory ? specPathsAt(part.directory).specsTypesDir() : this.paths.specsTypesDir();
    return path.join(typesDir, `${localId}.yaml`);
  }

  getGroupPath(id: string, subsystemId?: string, parentId?: string, holds?: GroupMemberKind): string {
    const index = this.scanAll();
    const { localId: plainId } = splitNamespace(id);
    if (index.paths.group[id]) return index.paths.group[id];
    if (index.paths.group[plainId]) return index.paths.group[plainId];

    if (id.includes('::')) {
      const parts = id.split('::');
      const childProj = this.resolveSubprojectForNamespace(parts.slice(0, -1).join('::'));
      if (childProj) {
        const remainingId = parts[parts.length - 1];
        const remainingSubsystem = subsystemId ? subsystemId.split('::').pop() : undefined;
        return workspaceFor(childProj).getGroupPath(remainingId, remainingSubsystem);
      }
    }

    if (subsystemId && subsystemId.includes('::')) {
      const parts = subsystemId.split('::');
      const childProj = this.resolveSubprojectForNamespace(parts.slice(0, -1).join('::'));
      if (childProj) {
        const remainingSubsystem = parts[parts.length - 1];
        return workspaceFor(childProj).getGroupPath(id, remainingSubsystem);
      }
    }

    // A child group sits inside its parent's folder: the folder chain mirrors the parent chain.
    if (parentId !== undefined && parentId !== '') {
      const parentIndex = index.paths.group[parentId];
      if (parentIndex) return path.join(path.dirname(parentIndex), id.split('::').pop()!, '.index.yaml');
    }
    // A group of components or subsystems sits in its home's folder for what it holds, not in a types folder.
    if (holds === 'components' || holds === 'subsystems') {
      return path.join(this.groupHomeFolder(holds, subsystemId), id.split('::').pop()!, '.index.yaml');
    }

    let localId = id;
    if (id.includes('::')) {
      const parts = id.split('::');
      localId = parts[parts.length - 1];
      if (!subsystemId) {
        subsystemId = parts.slice(0, -1).join('::');
      }
    }

    if (subsystemId) {
      const subPath = this.getSubsystemPath(subsystemId);
      const subDir = path.dirname(subPath);
      if (subPath.endsWith('.index.yaml')) {
        return path.join(subDir, 'types', localId, '.index.yaml');
      }
    }
    return path.join(this.paths.specsTypesDir(), localId, '.index.yaml');
  }

  // -------------------------------------------------------------------------
  // Level 0: System
  // -------------------------------------------------------------------------

  loadSystemSpec(): SystemSpec | null {
    const p = this.paths.specsSystem();
    if (!specPathExists(p)) return null;
    const problem = this.systemSpecProblem();
    if (problem === null) return SystemSpecSchema.parse(readSpecFile(p));
    // One line that says what is wrong, said once however often the L0 is read.
    const message = `The L0 System spec (.wai/specs/.index.yaml) cannot be read: ${problem}. Restore it from version control (\`git checkout -- .wai/specs/.index.yaml\`) or fix it by hand.`;
    if (!this.loaderIssues.some((i) => i.specId === 'system' && i.message === message)) {
      this.loaderIssues.push({ severity: 'error', code: 'SCHEMA_VALIDATION_ERROR', message, specId: 'system' });
    }
    return null;
  }

  /**
   * Why the L0 file that is there cannot be read as an L0, in one line —
   * empty, null, not YAML, or failing its schema (each complaint as
   * `path: message`) — or null when it reads (or is absent).
   */
  systemSpecProblem(): string | null {
    const p = this.paths.specsSystem();
    if (!specPathExists(p)) return null;
    let raw: unknown;
    try {
      raw = readSpecFile(p);
    } catch (e) {
      const first = String((e as Error)?.message ?? e).split('\n')[0];
      return `it is not valid YAML (${first})`;
    }
    if (raw === undefined || raw === null || raw === '') {
      const text = readSpecText(p) ?? '';
      return text.trim() === '' ? 'the file is empty' : 'it holds null, not an L0 mapping';
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) return `it holds ${Array.isArray(raw) ? 'a list' : `a ${typeof raw}`}, not an L0 mapping`;
    const parsed = SystemSpecSchema.safeParse(raw);
    if (parsed.success) {
      // A wairon 5 form in the L0 (an export entry's type, id or subsystem) is refused.
      const v5 = refusedV5Forms('system', raw);
      return v5.length > 0 ? v5.join('; ') : null;
    }
    return parsed.error.issues.map((i) => `${i.path.length ? i.path.join('.') : '(the document)'}: ${i.message}`).join('; ');
  }

  saveSystemSpec(spec: SystemSpec): void {
    const p = this.paths.specsSystem();
    // The L0 belongs to no subsystem: inside a hosted request it is judged at the project rung.
    this.assertHomeInReach(p, 'system', spec);
    refuseV5Forms('system', spec);
    ensureDir(path.dirname(p));
    writeSpecFile(p, parseOrThrow(SystemSpecSchema, spec, 'system', spec.name));
    dropScannedIndexes();
  }

  // -------------------------------------------------------------------------
  // Level 1: Subsystems
  // -------------------------------------------------------------------------

  loadSubsystemSpecs(): SubsystemSpec[] {
    return this.scanAll().subsystems;
  }

  loadSubsystemSpec(id: string): SubsystemSpec | null {
    const index = this.scanAll();
    const cached = index.subsystems.find((s) => s.id === id);
    if (cached) return cached;
    const aliased = this.aliasedReadKeys(id).map((key) => index.subsystems.find((s) => s.id === key)).find((s) => s !== undefined);
    if (aliased) return aliased;
    // An id that is no path-safe id names no file: never a path out of the tree.
    if (pathSafeIdProblem(id) !== null) return null;

    const p = this.getSubsystemPath(id);
    if (!specPathExists(p)) return null;
    try {
      const raw = readSpecFile(p);
      refuseV5Forms('subsystem', raw);
      const parsed = SubsystemSpecSchema.parse(raw);
      // A case-insensitive filesystem finds `Links` for `links`: only the exact id is that spec.
      return storedUnder(parsed.id, id) ? parsed : null;
    } catch (e: any) {
      this.noteReadIssue({
        severity: 'error',
        code: 'SCHEMA_VALIDATION_ERROR',
        message: `Failed to parse subsystem spec "${id}": ${e.message || String(e)}`,
        specId: id,
      });
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Write-pipeline preparation — the single serialization path shared by the
  // real saves and dryRunSerializeSpecs, so the round-trip check can never
  // drift from what a write would actually do.
  // ---------------------------------------------------------------------------

  /**
   * The key of the project whose files hold a spec: the deepest member key
   * prefixing it, else the bound root (''). THE single derivation for the whole
   * write pipeline — every prepare*ForWrite and every ancillary relativization
   * uses it, so the dry-run check and the real saves cannot drift apart.
   */
  writePrefixFor(qualifiedId: string): string {
    return this.getSubprojectPrefix(qualifiedId) ?? '';
  }

  prepareSubsystemForWrite(spec: SubsystemSpec): SubsystemSpec {
    return this.relativizeSpec('subsystem', spec);
  }

  prepareComponentForWrite(spec: ComponentSpec): ComponentSpec {
    return this.relativizeSpec('component', spec);
  }

  /**
   * spec_file_store.saveInterfaceSpec steps 1-2: every method in its stored form
   * (method_signature.storedForm — the text a method's params derive, nothing
   * a signatureFrom supplies), then every reference written back relative to
   * the owning project.
   */
  prepareInterfaceForWrite(spec: InterfaceSpec | StoredInterfaceSpec): StoredInterfaceSpec {
    // Every type position canonical (a position that is not canonical is
    // written as it stands), then each method's text derived from them.
    const canonical = interfaceCanonicalTypes(spec).spec;
    const stored = { ...canonical, methods: (canonical.methods ?? []).map((m) => storedMethodSignature(m)) };
    return this.relativizeSpec('interface', stored as InterfaceSpec) as StoredInterfaceSpec;
  }

  prepareImplementationForWrite(spec: ImplementationSpec, carry = true): ImplementationSpec {
    const relative = this.relativizeSpec('implementation', spec, carry);
    // A member's implementation lives in the member's tree, where its file
    // paths are read against the member root.
    const member = this.getSubprojectPrefix(spec.id);
    const memberRoot = member ? this.resolveSubprojectForNamespace(member) : null;
    if (memberRoot) return childRelativeFilePaths(relative, this.rootDir, memberRoot);
    // A part's implementation (stage 8) names its files from the part's root.
    const partDir = this.partHolding(this.getImplementationPath(spec.id, spec.contract))?.part.directory;
    return partDir ? partRelativeFilePaths(relative, this.rootDir, partDir) : relative;
  }

  /**
   * A type written in its stored form — every type position canonical (one
   * that is not canonical written as it stands), every params-bearing method's
   * text derived from them — relative to the owning project.
   */
  prepareTypeForWrite(spec: TypeSpec | StoredTypeSpec): StoredTypeSpec {
    const canonical = typeCanonicalTypes(spec).spec;
    const stored = { ...canonical, methods: (canonical.methods ?? []).map((m) => storedTypeMethod(m)) };
    const relative = this.relativizeSpec('type', stored as TypeSpec) as StoredTypeSpec;
    // A part's type (stage 8) names its files from the part's root, as its
    // implementations do: the inverse of the scan's normalization.
    const partDir = this.partHolding(this.getTypePath(spec.id, spec.subsystem, (spec as { group?: string }).group))?.part.directory;
    return partDir ? partRelativeTypePaths(relative, this.rootDir, partDir) : relative;
  }

  prepareGroupForWrite(spec: GroupSpec): GroupSpec {
    return this.relativizeSpec('group', spec);
  }

  /**
   * Re-serialize every loaded spec through the exact write pipeline the save
   * paths use — same relativization, same schema — without touching disk.
   * Returns one ROUNDTRIP_SERIALIZATION issue per spec the writer would
   * refuse, so validate reports at validate time every refusal that lock's
   * status promotion or any later save would otherwise raise mid-write.
   * `include` (when given) skips out-of-scope specs BEFORE the expensive
   * clone+parse, so scoped validation pays scoped cost.
   */
  dryRunSerializeSpecs(include?: (specId: string) => boolean): ValidationIssue[] {
    const issues: ValidationIssue[] = [];
    const index = this.scanAll();
    const inScope = include ?? ((): boolean => true);

    const check = (kind: string, id: string, result: z.ZodSafeParseResult<unknown>): void => {
      if (result.success) return;
      issues.push({
        severity: 'error',
        code: 'ROUNDTRIP_SERIALIZATION',
        message: `${kind} spec "${id}" cannot be re-serialized through the writer schema (any save or lock would refuse it): ${formatZodIssues(result.error)}`,
        specId: id,
      });
    };

    for (const sub of index.subsystems) {
      if (!inScope(sub.id)) continue;
      check('subsystem', sub.id, SubsystemSpecSchema.safeParse(this.prepareSubsystemForWrite(sub)));
    }
    for (const comp of index.components) {
      if (!inScope(comp.id)) continue;
      check('component', comp.id, ComponentSpecSchema.safeParse(this.prepareComponentForWrite(comp)));
    }
    for (const intf of index.interfaces) {
      if (!inScope(intf.id)) continue;
      check('interface', intf.id, InterfaceSpecSchema.safeParse(this.prepareInterfaceForWrite(intf)));
    }
    for (const impl of index.implementations) {
      if (!inScope(impl.id)) continue;
      check('implementation', impl.id, ImplementationSpecSchema.safeParse(this.prepareImplementationForWrite(impl)));
    }
    for (const t of index.types) {
      if (!inScope(t.id)) continue;
      check('type', t.id, TypeSpecSchema.safeParse(this.prepareTypeForWrite(t)));
    }
    for (const g of index.groups) {
      if (!inScope(g.id)) continue;
      check('group', g.id, GroupSpecSchema.safeParse(this.prepareGroupForWrite(g)));
    }
    return issues;
  }

  /**
   * The subsystem writer behind save('subsystem', ...). Private: the generic
   * save is the one write door, and a subsystem is never a mount — the
   * authoring seam refuses a projectPath before anything reaches here.
   */
  private writeSubsystemSpec(spec: SubsystemSpec, opts?: SaveSpecOptions): void {
    // A legacy mount (projectPath) or an authored export `type` is a wairon 5 form: never written.
    refuseV5Forms('subsystem', spec);
    const recorded = this.scanAll().paths.subsystem[spec.id];
    const p = this.subsystemWritePath(spec);
    // A subsystem given another group (or none) takes its whole folder along, in this one write.
    if (recorded !== undefined && !samePlace(recorded, p)) this.relocateSubsystem(spec.id, recorded, p);
    this.assertHomeWritable(p);
    ensureDir(path.dirname(p));

    const { prefix } = splitNamespace(spec.id);
    // ALWAYS strip: an external subsystem's members carry the subsystem's own
    // id prefix even when the subsystem itself is mounted at the root (empty
    // prefix) — skipping the strip there wrote qualified member ids the
    // schema refuses, blocking lock.
    let specToWrite = this.prepareSubsystemForWrite(spec);

    if (prefix) {
      const childProj = this.resolveSubprojectForNamespace(prefix);
      if (childProj) {
        const childSystem = workspaceFor(childProj).loadSystemSpec();
        if (childSystem) {
          specToWrite = {
            ...specToWrite,
            parentSystem: childSystem.name,
          };
        }
      }
    }

    // A flat external subsystem carries projectPath ONLY in its parent mount.
    // getSubsystemPath routes a bare id whose realization lives in a subproject to
    // the child file; never write projectPath there or the child becomes a mount
    // that recurses into itself (e.g. a bulk re-save touching every subsystem).
    if (!spec.id.includes('::') && specToWrite.projectPath && !isWithin(this.paths.specsDir(), p)) {
      specToWrite = { ...specToWrite, projectPath: undefined };
    }

    const existing = this.loadSubsystemSpec(spec.id);
    if (existing) {
      specToWrite.createdAt = existing.createdAt;
      // The same no-demotion guard its four sibling savers have had all along.
      // Without it, re-authoring a subsystem through a create tool — which
      // always states 'draft' — quietly reopened a frozen one, taking its whole
      // subtree back into draft context with it. A deliberate demotion still
      // works: the caller says so with allowStatusDemotion.
      if (!opts?.allowStatusDemotion && existing.status && (!spec.status || spec.status === 'draft')) {
        specToWrite.status = existing.status;
      }
    }
    specToWrite.updatedAt = opts?.preserveUpdatedAt && existing?.updatedAt ? existing.updatedAt : new Date().toISOString();
    this.writeHome(p, parseOrThrow(SubsystemSpecSchema, specToWrite, 'subsystem', spec.id), 'subsystem');
    dropScannedIndexes();
  }

  deleteSubsystemSpec(id: string, dryRun?: boolean): boolean {
    const p = this.getSubsystemPath(id);
    if (!this.removeHome(p, 'subsystem', dryRun)) return false;
    if (!dryRun) dropScannedIndexes();
    return true;
  }

  // -------------------------------------------------------------------------
  // Level 2: Components
  // -------------------------------------------------------------------------

  loadComponentSpecs(): ComponentSpec[] {
    return this.scanAll().components;
  }

  loadComponentSpec(id: string): ComponentSpec | null {
    const index = this.scanAll();
    const spec = index.components.find((c) => c.id === id);
    if (spec) return spec;
    const aliased = this.aliasedReadKeys(id).map((key) => index.components.find((c) => c.id === key)).find((c) => c !== undefined);
    if (aliased) return aliased;
    if (pathSafeIdProblem(id) !== null) return null;

    const p = this.getComponentPath(id);
    if (!specPathExists(p)) return null;
    try {
      const raw = readSpecFile(p) as Record<string, unknown>;
      if (!storedUnder(raw.id, id)) return null;
      refuseV5Forms('component', raw);
      return ComponentSpecSchema.parse(raw);
    } catch (e: any) {
      this.noteReadIssue({
        severity: 'error',
        code: 'SCHEMA_VALIDATION_ERROR',
        message: `Failed to parse component spec "${id}": ${e.message || String(e)}`,
        specId: id,
      });
      return null;
    }
  }

  /** Returns non-fatal placement notices (see saveTypeSpec) — empty when there is nothing to clarify. */
  saveComponentSpec(spec: ComponentSpec, opts?: SaveSpecOptions): string[] {
    const notices: string[] = [];
    const recorded = this.scanAll().paths.component[spec.id];
    const p = this.componentWritePath(spec);
    // A component given another group (or none) takes its contract and implementation along, in this one write.
    if (recorded !== undefined && !samePlace(recorded, p)) this.relocateComponent(spec, recorded, p);
    this.assertHomeWritable(p);
    ensureDir(path.dirname(p));

    const specToWrite = this.prepareComponentForWrite(spec);
    // A retired stereotype is a wairon 5 form: never written.
    refuseV5Forms('component', { componentType: specToWrite.componentType });

    const existing = this.loadComponentSpec(spec.id);
    if (existing) {
      specToWrite.createdAt = existing.createdAt;
      if (!opts?.allowStatusDemotion && existing.status && (!spec.status || spec.status === 'draft')) {
        specToWrite.status = existing.status;
      }
    }
    // The nested layout normalizes folders after the write; the flat legacy
    // layout keeps the file where it is — say so when the subsystem changed,
    // or a re-add reads as "the parameter was ignored".
    const subsystemChanged = existing
      && existing.subsystem !== spec.subsystem
      && splitNamespace(existing.subsystem).localId !== splitNamespace(spec.subsystem).localId;
    if (subsystemChanged && !p.endsWith('.index.yaml')) {
      notices.push(
        `component "${spec.id}" already exists at ${path.relative(this.rootDir, p)} — the flat layout re-saves in place and never relocates the file. `
        + `The subsystem field is now "${spec.subsystem}" (was "${existing.subsystem}").`,
      );
    }
    specToWrite.updatedAt = opts?.preserveUpdatedAt && existing?.updatedAt ? existing.updatedAt : new Date().toISOString();
    const componentOut = parseOrThrow(ComponentSpecSchema, specToWrite, 'component', spec.id);
    this.writeHome(p, componentOut, 'component');
    dropScannedIndexes();
    // Keep the physical layout in sync with ownership: nest owned members under
    // their pattern, and move anything an `owns` change has displaced. An
    // in-place rewrite never runs it: it takes no write that would move a folder.
    if (!this.holdingIndex) this.normalizeComponentLayout();
    return notices;
  }

  deleteComponentSpec(id: string, dryRun?: boolean): boolean {
    const p = this.getComponentPath(id);
    if (!this.removeHome(p, 'component', dryRun)) return false;
    if (!dryRun) dropScannedIndexes();
    return true;
  }

  /** The directory a component's folder should live in, given current ownership. */
  private desiredComponentDir(comp: ComponentSpec, index: SpecIndex, ownerOf: (comp: ComponentSpec) => ComponentSpec | null): string | null {
    const currentPath = index.paths.component[comp.id];
    // Only the nested-tree layout is normalized (skip the legacy flat components/ dir).
    if (!currentPath || !currentPath.endsWith('.index.yaml')) return null;
    if (comp.id.includes('::')) return null;
    // A git part's layout is its repository's: its files are never moved here.
    if (this.partHolding(currentPath)?.part.storage === 'git') return null;

    // Only an owner of the component's own project: a member's pattern owning
    // a component of the same local id never draws a local folder into it.
    const owner = ownerOf(comp);
    if (owner) {
      const ownerPath = index.paths.component[owner.id];
      if (ownerPath && ownerPath.endsWith('.index.yaml')) {
        // The owner (a pattern) lives flat under its subsystem; the member nests inside it.
        const ownerSubDir = path.dirname(this.getSubsystemPath(owner.subsystem));
        return path.join(ownerSubDir, ...this.groupSegments(owner.group), owner.id, comp.id);
      }
    }
    // Patterns, standalone blocks, and shared (interface-referenced) blocks stay flat under their subsystem, inside their group's folders.
    const subDir = path.dirname(this.getSubsystemPath(comp.subsystem));
    return path.join(subDir, ...this.groupSegments(comp.group), comp.id);
  }

  /**
   * Move component folders so the physical tree mirrors ownership: each owned
   * member sits inside its pattern's folder, everything else flat under its
   * subsystem. Idempotent — only misplaced folders move. Returns the ids moved.
   * The interface.yaml / implementation.yaml travel with the folder.
   */
  normalizeComponentLayout(): string[] {
    const index = this.scanAll();
    const moved: string[] = [];
    // Each component's owner, found once per pass: per (home, owned local id) the first
    // component of that home owning it, other than one of the same local id — exactly
    // what findOwner answers over the home's components, without re-filtering the whole
    // family for every component (quadratic, and minutes per save on a large family).
    const homeOf = new Map<string, string>();
    for (const c of index.components) homeOf.set(c.id, this.getSubprojectPrefix(c.id) ?? '');
    const owners = new Map<string, ComponentSpec>();
    for (const c of index.components) {
      const ownerLocal = splitNamespace(c.id).localId;
      for (const ownedId of c.owns ?? []) {
        const ownedLocal = splitNamespace(ownedId).localId;
        if (ownedLocal === ownerLocal) continue;
        const key = `${homeOf.get(c.id)}\u0000${ownedLocal}`;
        if (!owners.has(key)) owners.set(key, c);
      }
    }
    const ownerOf = (comp: ComponentSpec): ComponentSpec | null => {
      const { localId } = splitNamespace(comp.id);
      const owner = owners.get(`${homeOf.get(comp.id) ?? ''}\u0000${localId}`);
      // findOwner skips a candidate whose own local id is the component's.
      return owner && splitNamespace(owner.id).localId !== localId ? owner : null;
    };
    for (const comp of index.components) {
      const currentPath = index.paths.component[comp.id];
      if (!currentPath) continue;
      const desiredDir = this.desiredComponentDir(comp, index, ownerOf);
      if (!desiredDir) continue;
      if (moveComponentFolder(path.dirname(currentPath), desiredDir)) moved.push(comp.id);
    }
    if (moved.length) dropScannedIndexes();
    return moved;
  }

  // -------------------------------------------------------------------------
  // Level 3: Interfaces
  // -------------------------------------------------------------------------

  loadInterfaceSpecs(): InterfaceSpec[] {
    return this.scanAll().interfaces;
  }

  loadInterfaceSpec(id: string): InterfaceSpec | null {
    const index = this.scanAll();
    const spec = index.interfaces.find((i) => i.id === id);
    if (spec) return spec;
    const aliased = this.aliasedReadKeys(id).map((key) => index.interfaces.find((i) => i.id === key)).find((i) => i !== undefined);
    if (aliased) return aliased;
    if (pathSafeIdProblem(id) !== null) return null;

    const p = this.getInterfacePath(id);
    if (!specPathExists(p)) return null;
    try {
      const raw = readSpecFile(p) as Record<string, unknown>;
      if (!storedUnder(raw.id, id)) return null;
      refuseV5Forms('interface', raw);
      // A file the scan did not index is resolved alone, against the index's components and types.
      return resolveTree([interfaceCanonicalTypes(InterfaceSpecSchema.parse(raw)).spec], index.components, index.types).interfaces[0];
    } catch (e: any) {
      this.noteReadIssue({
        severity: 'error',
        code: 'SCHEMA_VALIDATION_ERROR',
        message: `Failed to parse interface spec "${id}": ${e.message || String(e)}`,
        specId: id,
      });
      return null;
    }
  }

  /**
   * Refuse a write that would land on a file already holding a DIFFERENT spec.
   *
   * In the nested layout a spec's path is derived from its parent — a component
   * for an interface, a contract for an implementation — and the spec's own id
   * is not part of it (see getInterfacePath / getImplementationPath, which take
   * the id but ignore it once the parent resolves). So a second id bound to the
   * same parent resolves to the SAME file.
   *
   * Left unguarded that is silent data loss, and doubly invisible: the caller's
   * `existing` lookup is by the NEW id, finds nothing, and every re-author
   * notice ("REMOVED …", the carry-forward seam) stays quiet. An agent renaming
   * an interface by defining a new one destroys the old contract, its
   * narratives and its lint.allows, and is told "Successfully defined".
   */
  private assertPathHoldsNoOtherSpec(p: string, id: string, kind: string, parentLabel: string): void {
    if (!pathExists(p)) return;
    let occupantId: string | undefined;
    try {
      occupantId = (readSpecFile(p) as { id?: string } | null)?.id;
    } catch {
      return; // unreadable/legacy — the write is the repair
    }
    if (!occupantId) return;
    // A namespaced read of the same spec is not a different spec.
    if (occupantId === id || splitNamespace(occupantId).localId === splitNamespace(id).localId) return;
    throw new Error(
      `Cannot write ${kind} "${id}": ${parentLabel} is already ${kind === 'interface' ? 'served by' : 'implemented by'} `
      + `"${occupantId}" at ${path.relative(this.rootDir, p)}, and both ids resolve to that one file. `
      + `Re-author "${occupantId}" instead, or delete it first if you meant to replace it.`,
    );
  }

  /** Returns non-fatal placement notices (see saveTypeSpec) — empty when there is nothing to clarify. */
  saveInterfaceSpec(spec: InterfaceSpec, opts?: SaveSpecOptions): string[] {
    const notices: string[] = [];
    const p = this.getInterfacePath(spec.id, spec.component);
    this.assertPathHoldsNoOtherSpec(p, spec.id, 'interface', `component "${spec.component}"`);
    this.assertHomeWritable(p);
    ensureDir(path.dirname(p));

    const specToWrite = this.prepareInterfaceForWrite(spec);

    const existing = this.loadInterfaceSpec(spec.id);
    if (existing && existing.component !== spec.component
      && splitNamespace(existing.component).localId !== splitNamespace(spec.component).localId) {
      notices.push(
        `interface "${spec.id}" already exists at ${path.relative(this.rootDir, p)} — re-saving updates the component binding field in place `
        + `(now "${spec.component}", was "${existing.component}") and never moves the file.`,
      );
    }
    if (existing) {
      specToWrite.createdAt = existing.createdAt;
      if (!opts?.allowStatusDemotion && existing.status && (!spec.status || spec.status === 'draft')) {
        specToWrite.status = existing.status;
      }
      // Preserve endpoint bindings for matching methods that don't carry their own,
      // unless the caller stated the endpoint's removal.
      for (const m of specToWrite.methods) {
        if (m.endpoint) continue;
        const existingMethod = existing.methods.find(x => x.name === m.name);
        if (existingMethod && existingMethod.endpoint && !opts?.removedEndpoints?.has(m.name)) {
          m.endpoint = existingMethod.endpoint;
        }
      }
    }
    specToWrite.updatedAt = opts?.preserveUpdatedAt && existing?.updatedAt ? existing.updatedAt : new Date().toISOString();
    const parsedOut = parseOrThrow(InterfaceSpecSchema, specToWrite, 'interface', spec.id);
    // A single implements entry stored as a plain string stays one: the written form is kept.
    let keepsString = false;
    if (parsedOut.implements?.length === 1 && pathExists(p)) {
      try { keepsString = typeof (readSpecFile(p) as { implements?: unknown }).implements === 'string'; } catch { /* unreadable: written as a list */ }
    }
    const interfaceOut = keepsString ? { ...parsedOut, implements: parsedOut.implements![0] } : parsedOut;
    this.writeHome(p, interfaceOut as typeof parsedOut, 'interface');
    dropScannedIndexes();
    return notices;
  }

  deleteInterfaceSpec(id: string, dryRun?: boolean): boolean {
    const p = this.getInterfacePath(id);
    if (!this.removeHome(p, 'interface', dryRun)) return false;
    if (!dryRun) dropScannedIndexes();
    return true;
  }

  // -------------------------------------------------------------------------
  // Level 4: Implementations
  // -------------------------------------------------------------------------

  loadImplementationSpecs(): ImplementationSpec[] {
    return this.scanAll().implementations;
  }

  loadImplementationSpec(id: string): ImplementationSpec | null {
    const index = this.scanAll();
    const spec = index.implementations.find((impl) => impl.id === id);
    if (spec) return spec;
    const aliased = this.aliasedReadKeys(id).map((key) => index.implementations.find((impl) => impl.id === key)).find((impl) => impl !== undefined);
    if (aliased) return aliased;
    if (pathSafeIdProblem(id) !== null) return null;

    const p = this.getImplementationPath(id);
    if (!specPathExists(p)) return null;
    try {
      const raw = readSpecFile(p) as Record<string, unknown>;
      if (!storedUnder(raw.id, id)) return null;
      return ImplementationSpecSchema.parse(raw);
    } catch (e: any) {
      this.noteReadIssue({
        severity: 'error',
        code: 'SCHEMA_VALIDATION_ERROR',
        message: `Failed to parse implementation spec "${id}": ${e.message || String(e)}`,
        specId: id,
      });
      return null;
    }
  }

  /** Returns non-fatal placement notices (see saveTypeSpec) — empty when there is nothing to clarify. */
  saveImplementationSpec(spec: ImplementationSpec, opts?: SaveSpecOptions): string[] {
    const notices: string[] = [];
    const p = this.getImplementationPath(spec.id, spec.contract);
    this.assertPathHoldsNoOtherSpec(p, spec.id, 'implementation', `contract "${spec.contract}"`);
    this.assertHomeWritable(p);
    ensureDir(path.dirname(p));

    const specToWrite = this.prepareImplementationForWrite(spec);

    const existing = this.loadImplementationSpec(spec.id);
    if (existing && existing.contract !== spec.contract
      && splitNamespace(existing.contract).localId !== splitNamespace(spec.contract).localId) {
      notices.push(
        `implementation "${spec.id}" already exists at ${path.relative(this.rootDir, p)} — re-saving updates the contract binding field in place `
        + `(now "${spec.contract}", was "${existing.contract}") and never moves the file.`,
      );
    }
    if (existing) {
      specToWrite.createdAt = existing.createdAt;
      if (!opts?.allowStatusDemotion && existing.status && (!spec.status || spec.status === 'draft')) {
        specToWrite.status = existing.status;
      }
    }
    specToWrite.updatedAt = opts?.preserveUpdatedAt && existing?.updatedAt ? existing.updatedAt : new Date().toISOString();
    this.writeHome(p, parseOrThrow(ImplementationSpecSchema, specToWrite, 'implementation', spec.id), 'implementation');
    dropScannedIndexes();
    return notices;
  }

  deleteImplementationSpec(id: string, dryRun?: boolean): boolean {
    const p = this.getImplementationPath(id);
    if (!this.removeHome(p, 'implementation', dryRun)) return false;
    if (!dryRun) dropScannedIndexes();
    return true;
  }

  // -------------------------------------------------------------------------
  // Types (entities / value objects)
  // -------------------------------------------------------------------------

  loadTypeSpecs(): TypeSpec[] {
    return this.scanAll().types;
  }

  /** The second half of every duplicate type id the scan recorded (the model lists leave them out), with its file. */
  loadDuplicateTypeSpecs(): DuplicateTypeSpec[] {
    const out: DuplicateTypeSpec[] = [];
    for (const [id, file] of Object.entries(this.scanAll().duplicates)) {
      const doc = storedDocument(file);
      if (doc) out.push({ id, file, spec: TypeSpecSchema.parse(doc) as TypeSpec });
    }
    return out;
  }

  loadTypeSpec(id: string): TypeSpec | null {
    const scan = this.scanAll();
    const types = scan.types;
    // `subsystem::id` names the type of that subsystem: the kept one, or the second half of a duplicate id.
    const at = id.indexOf('::');
    if (at > 0) {
      const subsystem = id.slice(0, at);
      const local = id.slice(at + 2);
      if (scan.subsystems.some((s) => s.id === subsystem)) {
        const kept = types.find((t) => t.id === local && t.subsystem === subsystem);
        if (kept) return kept;
        const file = scan.duplicates[id];
        if (file !== undefined && !types.some((t) => t.id === id)) {
          const doc = storedDocument(file);
          if (doc) return TypeSpecSchema.parse(doc) as TypeSpec;
        }
      }
    }
    return types.find((t) => t.id === id)
      ?? this.aliasedReadKeys(id).map((key) => types.find((t) => t.id === key)).find((t) => t !== undefined)
      ?? null;
  }

  /**
   * Returns non-fatal placement notices (empty when there is nothing to
   * clarify): the flat legacy layout records subsystem ownership as a FIELD
   * while the file stays in the shared types/ directory, and a re-save never
   * relocates an existing file — both are by design, but silent they read as
   * "the subsystem parameter was ignored".
   */
  saveTypeSpec(spec: TypeSpec, opts?: SaveSpecOptions): string[] {
    const notices: string[] = [];
    const existing = this.loadTypeSpec(spec.id);
    // A save that states no group REMOVES it (the documented unset / omission); the group is never carried over from the stored type.
    const stored = this.getTypePath(spec.id, spec.subsystem, spec.group || undefined);
    // A type leaving a DECLARED group takes its file out of that group's folder, to the home an ungrouped type has.
    const leftGroupIndex = existing && existing.group && !spec.group
      ? (this.scanAll().paths.group[existing.group] ?? this.scanAll().paths.group[splitNamespace(existing.group).localId])
      : undefined;
    const leavingTarget = leftGroupIndex && path.resolve(path.dirname(leftGroupIndex)) === path.resolve(path.dirname(stored))
      ? this.ungroupedTypePath(spec.id, spec.subsystem, stored)
      : undefined;
    // A type that joins another group takes its file along: beside the group's index, as a new type is placed.
    const regrouped = existing !== null && existing !== undefined && spec.group !== undefined && spec.group !== '' && spec.group !== existing.group;
    const groupIndex = regrouped ? this.scanAll().paths.group[spec.group!] : undefined;
    const target = groupIndex ? path.join(path.dirname(groupIndex), `${spec.id.split('::').pop()}.yaml`) : undefined;
    // The file must move, and another file already holds its new home: refused before anything is written, never left behind.
    for (const destination of [leavingTarget, target]) {
      if (destination === undefined || path.resolve(destination) === path.resolve(stored) || !ioFiles.exists(destination)) continue;
      throw new Error(
        `Refusing to move type "${spec.id}" ${leavingTarget !== undefined ? `out of group "${existing!.group}"` : `into group "${spec.group}"`}: `
        + `its file ${path.relative(this.rootDir, stored)} would move to ${path.relative(this.rootDir, destination)}, which already holds another file. `
        + 'Rename or remove that file, then save again.',
      );
    }
    const leaving = leavingTarget !== undefined && path.resolve(leavingTarget) !== path.resolve(stored);
    const relocating = leaving || (target !== undefined && path.resolve(target) !== path.resolve(stored));
    const p = leaving ? leavingTarget! : relocating ? target! : stored;
    this.assertHomeWritable(p);
    ensureDir(path.dirname(p));

    const subsystemChanged = existing
      && (existing.subsystem ?? '') !== (spec.subsystem ?? '')
      && splitNamespace(existing.subsystem ?? '').localId !== splitNamespace(spec.subsystem ?? '').localId;
    if (subsystemChanged) {
      notices.push(
        `type "${spec.id}" already exists at ${path.relative(this.rootDir, p)} — re-saving updates fields in place and never relocates the file. `
        + `The subsystem field is now "${spec.subsystem ?? '(none)'}" (was "${existing.subsystem ?? '(none)'}").`,
      );
    }
    if (spec.subsystem && (!existing || subsystemChanged)
      && !this.getSubsystemPath(spec.subsystem).endsWith('.index.yaml')) {
      notices.push(
        `flat layout: type "${spec.id}" is recorded under subsystem "${spec.subsystem}" via its subsystem field, `
        + `and the file lives in the shared types/ directory — per-subsystem type folders exist only in the nested layout `
        + `(subsystem indexes as .index.yaml). The subsystem parameter took effect: ownership is the field, not the folder.`,
      );
    }

    const specToWrite = this.prepareTypeForWrite(spec);

    if (existing) {
      specToWrite.createdAt = existing.createdAt;
    }
    specToWrite.updatedAt = opts?.preserveUpdatedAt && existing?.updatedAt ? existing.updatedAt : new Date().toISOString();
    this.writeHome(p, parseOrThrow(TypeSpecSchema, specToWrite, 'type', spec.id), 'type');
    if (relocating && ioFiles.exists(stored)) {
      this.removeHome(stored, 'type');
      notices.push(leaving
        ? `type "${spec.id}" left group "${existing!.group}": its file is now ${path.relative(this.rootDir, p)}.`
        : `type "${spec.id}" moved to group "${spec.group}": its file is now ${path.relative(this.rootDir, p)}.`);
    }
    dropScannedIndexes();
    return notices;
  }

  deleteTypeSpec(id: string, dryRun?: boolean): boolean {
    const spec = this.loadTypeSpec(id);
    const p = this.getTypePath(id, spec?.subsystem, spec?.group);
    if (!this.removeHome(p, 'type', dryRun)) return false;
    if (!dryRun) dropScannedIndexes();
    return true;
  }

  // -------------------------------------------------------------------------
  // Groups (folders/categories for types)
  // -------------------------------------------------------------------------

  loadGroupSpecs(): GroupSpec[] {
    return this.scanAll().groups;
  }

  loadGroupSpec(id: string): GroupSpec | null {
    return this.scanAll().groups.find((g) => g.id === id) ?? null;
  }

  saveGroupSpec(spec: GroupSpec, opts?: SaveSpecOptions): void {
    const existing = this.loadGroupSpec(spec.id);
    let p = this.getGroupPath(spec.id, spec.subsystem, spec.parent, spec.holds);
    // A group given another parent or home takes its whole folder along (its members and child groups).
    if (existing && ((existing.parent ?? '') !== (spec.parent ?? '') || (existing.subsystem ?? '') !== (spec.subsystem ?? ''))) {
      const target = this.plannedGroupIndex(spec);
      if (path.resolve(target) !== path.resolve(p)) {
        this.moveGroupFolder(p, target);
        p = target;
      }
    }
    this.assertHomeWritable(p);
    ensureDir(path.dirname(p));

    const specToWrite = this.prepareGroupForWrite(spec);

    if (existing) {
      specToWrite.createdAt = existing.createdAt;
    }
    specToWrite.updatedAt = opts?.preserveUpdatedAt && existing?.updatedAt ? existing.updatedAt : new Date().toISOString();
    this.writeHome(p, parseOrThrow(GroupSpecSchema, specToWrite, 'group', spec.id), 'group');
    dropScannedIndexes();
  }

  deleteGroupSpec(id: string, dryRun?: boolean): boolean {
    const p = this.getGroupPath(id);
    if (!this.removeHome(p, 'group', dryRun)) return false;
    if (!dryRun) dropScannedIndexes();
    return true;
  }

  /** The types folder a home keeps its groups and grouped types in: a nested subsystem's own, else the project's shared one. */
  typesFolderOf(home?: string): string {
    if (home) {
      const subPath = this.getSubsystemPath(home);
      if (subPath.endsWith('.index.yaml')) return path.join(path.dirname(subPath), 'types');
    }
    return this.paths.specsTypesDir();
  }

  /**
   * The folder a home keeps the groups of one kind in, at the top: the types
   * folder (types), the subsystem's folder or the flat components folder
   * (components), the specs folder or the flat subsystems folder (subsystems).
   */
  groupHomeFolder(holds: GroupMemberKind | undefined, home?: string): string {
    if (holds === 'subsystems') {
      return holdsSpecFiles(this.paths.specsSubsystemsDir()) ? this.paths.specsSubsystemsDir() : this.paths.specsDir();
    }
    if (holds === 'components') {
      const subPath = home ? this.getSubsystemPath(home) : undefined;
      if (subPath !== undefined && subPath.endsWith('.index.yaml')) return path.dirname(subPath);
      if (holdsSpecFiles(this.paths.specsComponentsDir())) return this.paths.specsComponentsDir();
      return path.join(this.paths.specsDir(), home || 'default');
    }
    return this.typesFolderOf(home);
  }

  /** Where a group's index belongs: under its parent's folder, else at the top of its home's folder for what it holds. */
  plannedGroupIndex(spec: Pick<GroupSpec, 'id' | 'parent' | 'subsystem' | 'holds'>): string {
    const parentIndex = spec.parent ? this.scanAll().paths.group[spec.parent] : undefined;
    if (parentIndex) return path.join(path.dirname(parentIndex), spec.id, '.index.yaml');
    return path.join(this.groupHomeFolder(spec.holds, spec.subsystem), spec.id, '.index.yaml');
  }

  /** The ids of a group and of every group beneath it. */
  private groupAndBelow(id: string): Set<string> {
    const groups = this.scanAll().groups;
    return new Set(groups.filter((g) => g.id === id || groupChain(g, groups).includes(id)).map((g) => g.id));
  }

  /** Settle what a moved or renamed group folder leaves outside it: each member component's flat contract files follow its group. */
  private settleGroupMembers(groupIds: Set<string>): void {
    const index = this.scanAll();
    for (const c of index.components) {
      const placing = this.placingGroup(c.id);
      if (placing !== undefined && groupIds.has(placing)) this.placeContractFiles(c.id, this.groupSegments(placing));
    }
  }

  /** Move a group's folder (its index, its types and its child groups) to where another index would sit; refuses to clobber or to move a folder into itself. */
  private moveGroupFolder(fromIndex: string, toIndex: string): void {
    const fromDir = path.dirname(fromIndex);
    const toDir = path.dirname(toIndex);
    this.assertHomeWritable(fromIndex);
    this.assertHomeWritable(toIndex);
    if (path.normalize(fromDir) === path.normalize(toDir)) return;
    const rel = path.relative(fromDir, toDir);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      throw new Error(`Refusing to move the group folder ${fromDir} into itself (${toDir}).`);
    }
    if (ioFiles.exists(toDir) && ioFiles.list(toDir).length > 0) {
      throw new Error(`Refusing to move the group folder ${fromDir}: ${toDir} already holds files.`);
    }
    if (ioFiles.exists(toDir)) ioFiles.removeEmptyDir(toDir);
    ensureDir(path.dirname(toDir));
    renamePath(fromDir, toDir);
    // The folder the group left, and each parent that leaves empty, goes too.
    let at = path.dirname(fromDir);
    // The specs folder the group left: the project's, or the part's it sat in.
    const leftPart = this.partHolding(fromIndex)?.part.directory;
    const root = path.resolve(leftPart ? specPathsAt(leftPart).specsDir() : this.paths.specsDir());
    while (path.resolve(at) !== root && path.resolve(at).startsWith(root) && ioFiles.exists(at) && ioFiles.list(at).length === 0) {
      ioFiles.removeEmptyDir(at);
      at = path.dirname(at);
    }
    dropScannedIndexes();
  }

  /**
   * Restate the home (subsystem) of groups whose folder moved with their
   * ancestor, in place: only that key of each document changes, so a move
   * stays placement (updatedAt and everything else kept).
   */
  restateGroupHomes(ids: string[], subsystem: string | undefined): void {
    const index = this.scanAll();
    for (const id of ids) {
      const file = index.paths.group[id];
      if (!file) continue;
      const doc = readSpecFile(file) as Record<string, unknown> | null;
      if (!doc || doc.subsystem === subsystem) continue;
      if (subsystem === undefined) delete doc.subsystem;
      else doc.subsystem = subsystem;
      this.writeHome(file, doc, 'group');
    }
    dropScannedIndexes();
  }

  /**
   * Rename a group: its folder, the group of every type naming it and the
   * parent of every child group follow the new id. Each rewritten document
   * keeps everything but that key (a rename retargets, it edits nothing else).
   */
  renameGroup(id: string, newId: string): string[] {
    const index = this.scanAll();
    const file = index.paths.group[id];
    const group = index.groups.find((g) => g.id === id);
    if (!file || !group) throw new Error(`No group "${id}".`);
    const newIndex = path.join(path.dirname(path.dirname(file)), newId, '.index.yaml');
    const below = this.groupAndBelow(id);
    // The members naming the group: types, components or subsystems, by what it holds.
    const members: Array<{ kind: 'type' | 'component' | 'subsystem'; id: string }> = [
      ...index.types.filter((t) => t.group === id).map((t) => ({ kind: 'type' as const, id: t.id })),
      ...index.components.filter((c) => c.group === id).map((c) => ({ kind: 'component' as const, id: c.id })),
      ...index.subsystems.filter((s) => s.group === id).map((s) => ({ kind: 'subsystem' as const, id: s.id })),
    ];
    const childIds = index.groups.filter((g) => g.parent === id).map((g) => g.id);
    this.moveGroupFolder(file, newIndex);
    const retarget = (target: string | undefined, key: 'group' | 'parent', kind: SpecDocumentKind): void => {
      if (!target) return;
      const doc = readSpecFile(target) as Record<string, unknown> | null;
      if (!doc) return;
      doc[key] = newId;
      this.writeHome(target, doc, kind);
    };
    // The renamed group's own document, now beside the new id.
    const doc = readSpecFile(newIndex) as Record<string, unknown> | null;
    if (doc) {
      doc.id = newId;
      this.writeHome(newIndex, doc, 'group');
    }
    dropScannedIndexes();
    const after = this.scanAll();
    const retargeted: string[] = [];
    for (const member of members) {
      retarget(after.paths[member.kind][member.id], 'group', member.kind);
      retargeted.push(member.id);
    }
    for (const childId of childIds) {
      retarget(after.paths.group[childId], 'parent', 'group');
      retargeted.push(childId);
    }
    dropScannedIndexes();
    // A components group's flat contract files follow its new chain.
    this.settleGroupMembers(new Set([...below].map((g) => (g === id ? newId : g))));
    return retargeted;
  }

  /**
   * spec_file_store.moveGroup — write a group at its new placement, its folder
   * (its types and the groups beneath it) moving along, then restate the home
   * of each group beneath it. Placement, not an edit: updatedAt is kept.
   */
  moveGroup(spec: GroupSpec, beneath: string[]): void {
    this.saveGroupSpec(spec, { preserveUpdatedAt: true });
    this.restateGroupHomes(beneath, spec.subsystem);
    if (spec.holds === 'components') this.restateMemberHomes(this.groupAndBelow(spec.id), spec.subsystem);
    this.settleGroupMembers(this.groupAndBelow(spec.id));
  }

  /** A components group moved to another subsystem: each member component's own subsystem is restated in place, nothing else touched. */
  private restateMemberHomes(groupIds: Set<string>, subsystem: string | undefined): void {
    if (subsystem === undefined) return;
    const index = this.scanAll();
    for (const c of index.components) {
      const file = index.paths.component[c.id];
      if (!file || c.group === undefined || !groupIds.has(c.group) || c.subsystem === subsystem) continue;
      const doc = readSpecFile(file) as Record<string, unknown> | null;
      if (!doc) continue;
      doc.subsystem = subsystem;
      this.writeHome(file, doc, 'component');
    }
    dropScannedIndexes();
  }

  // -------------------------------------------------------------------------
  // Kind-generic access (spec_index.load, spec_file_store.save / delete)
  //
  // The one place a kind held as DATA becomes the typed loader, writer or
  // delete of that kind. Every caller that holds the kind as a value — the
  // gated whole-spec write, a delete by kind, the delta update, the method
  // move — used to repeat this switch, and each copy could drift from the
  // others (one of them once forgot which kinds a status is written for).
  // -------------------------------------------------------------------------

  /** One stored spec of the named kind, or null. The L0 is a singleton: its id is informational. */
  load(kind: WritableSpecKind, id: string): StoredSpec | null {
    switch (kind) {
      case 'system':         return this.loadSystemSpec();
      case 'subsystem':      return this.loadSubsystemSpec(id);
      case 'component':      return this.loadComponentSpec(id);
      case 'interface':      return this.loadInterfaceSpec(id);
      case 'implementation': return this.loadImplementationSpec(id);
      case 'type':           return this.loadTypeSpec(id);
      case 'group':          return this.loadGroupSpec(id);
    }
  }

  /**
   * spec_change_report.strippedKeys — every key the stored document of one
   * spec carries on disk that its level's schema does not know, each as
   * `path: value`. Read from the RAW file: the parsed spec has already lost
   * them. Nested objects are followed where the schema kept the object, and
   * arrays element by element where it kept every element.
   */
  strippedKeysOf(kind: WritableSpecKind, id: string): string[] {
    const stored = this.storedReading(kind, id);
    if (!stored) return [];
    const out: string[] = [];
    unknownKeysIn(stored.raw, stored.parsed, '', out);
    return out;
  }

  /** One stored spec file, raw and as its level's schema reads it; null when there is none or it does not parse. */
  private storedReading(kind: WritableSpecKind, id: string): { raw: unknown; parsed: unknown } | null {
    const file = kind === 'system' ? this.paths.specsSystem() : this.scanAll().paths[kind][id];
    if (!file || !pathExists(file)) return null;
    let raw: unknown;
    try {
      raw = readSpecFile(file);
    } catch {
      return null;
    }
    const parsed = SPEC_SCHEMAS[kind].safeParse(raw);
    return parsed.success ? { raw, parsed: parsed.data } : null;
  }

  /**
   * The keys a delta's `unset` names, at the top level or on a method, that the
   * stored FILE holds and the level's schema does not know (an implementation's
   * retired `detail`). The parsed spec never held them, so the merge cannot see
   * their removal: each is named with the path its change is reported at, the
   * path strippedKeys would name it by, and the value the file holds.
   */
  private leftoverUnsets(kind: WritableSpecKind, id: string, delta: Record<string, unknown>): { path: string; filePath: string; value: unknown }[] {
    const out: { path: string; filePath: string; value: unknown }[] = [];
    const stored = this.storedReading(kind, id);
    if (!stored) return out;
    type Doc = Record<string, unknown>;
    const collect = (unset: unknown, raw: Doc | undefined, parsed: Doc | undefined, at: string, fileAt: string): void => {
      if (!Array.isArray(unset) || !raw || !parsed) return;
      for (const name of new Set(unset)) {
        if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(raw, name)) continue;
        if (Object.prototype.hasOwnProperty.call(parsed, name)) continue;
        out.push({ path: `${at}${name}`, filePath: `${fileAt}${name}`, value: raw[name] });
      }
    };
    const raw = stored.raw as Doc;
    const parsed = stored.parsed as Doc;
    collect(delta.unset, raw, parsed, '', '');
    const rawMethods = Array.isArray(raw.methods) ? (raw.methods as Doc[]) : [];
    const parsedMethods = Array.isArray(parsed.methods) ? (parsed.methods as Doc[]) : [];
    for (const item of Array.isArray(delta.methods) ? (delta.methods as Doc[]) : []) {
      const index = rawMethods.findIndex((m) => m?.name === item?.name);
      if (index < 0 || item.action === 'delete' || item.remove === true) continue;
      collect(item.unset, rawMethods[index], parsedMethods[index], `methods.${String(item.name)}.`, `methods[${index}].`);
    }
    return out;
  }

  /**
   * Persist one spec through the typed writer of its kind, answering with that
   * writer's placement notices (none for the L0 and a subsystem). A draft or
   * status-less save keeps the stored status, exactly as the typed writers do.
   */
  save(kind: WritableSpecKind, spec: StoredSpec): string[] {
    return this.saveOfKind(kind, spec);
  }

  /** The typed writer of a kind, with the caller's save options — the delta update and the move state a demotion. */
  private saveOfKind(kind: WritableSpecKind, spec: StoredSpec, opts?: SaveSpecOptions): string[] {
    switch (kind) {
      case 'system':         this.saveSystemSpec(spec as SystemSpec); return [];
      case 'subsystem':      this.writeSubsystemSpec(spec as SubsystemSpec, opts); return [];
      case 'component':      return this.saveComponentSpec(spec as ComponentSpec, opts);
      case 'interface':      return this.saveInterfaceSpec(spec as InterfaceSpec, opts);
      case 'implementation': return this.saveImplementationSpec(spec as ImplementationSpec, opts);
      case 'type':           return this.saveTypeSpec(spec as TypeSpec, opts);
      case 'group':          this.saveGroupSpec(spec as GroupSpec, opts); return [];
    }
  }

  /** Delete one spec document of the named kind; false when none was stored. The L0 cannot be deleted. */
  delete(kind: WritableSpecKind, id: string, dryRun?: boolean): boolean {
    switch (kind) {
      case 'system':
        throw new Error('The L0 system spec cannot be deleted: it is the root every other spec hangs from.');
      case 'subsystem':      return this.deleteSubsystemSpec(id, dryRun);
      case 'component':      return this.deleteComponentSpec(id, dryRun);
      case 'interface':      return this.deleteInterfaceSpec(id, dryRun);
      case 'implementation': return this.deleteImplementationSpec(id, dryRun);
      case 'type':           return this.deleteTypeSpec(id, dryRun);
      case 'group':          return this.deleteGroupSpec(id, dryRun);
    }
  }

  /**
   * spec_file_store.rewriteInPlace — rewrite many specs where they stand and
   * delete others under ONE scan of the tree: every home is resolved from the
   * index read before the first change, held for the whole call; each delete
   * and write goes through the same typed writer as delete and save (never
   * save's layout pass), deletes first; the index is dropped once at the end,
   * a failure part way included. Refused before anything changes: a write that
   * is not in place or is a group's, a delete of any kind but interface,
   * implementation or type or of a spec the index does not hold,
   * a spec named twice, a home in a git part, a spec outside a hosted request's
   * write reach. Not all or nothing. Answers every write's placement notices.
   */
  rewriteSpecsInPlace(writes: SpecWrite[], deletes: SpecRef[]): string[] {
    // Step 1: one index read for the whole call, held until step 11.
    const index = this.scanAll();
    this.holdingIndex = true;
    try {
      // Steps 2-3: every write in place and no group, every delete an interface, implementation or type — else refused before anything changes.
      const homes = this.inPlaceHomes(index, writes, deletes);
      // Steps 4-5: no home read-only or outside a hosted request's write reach — else refused before anything changes.
      this.assertHomesWritable(homes);
      const notices: string[] = [];
      // Steps 6-7: each delete through the typed delete.
      for (const ref of deletes) this.delete(ref.kind, ref.id);
      // Steps 8-10: each write serialized through the typed writer of its kind, at its resolved home.
      for (const write of writes) notices.push(...this.saveOfKind(write.kind, write.spec));
      // Step 12: every write's placement notices.
      return notices;
    } finally {
      // Step 11: drop the index once, a failure included, before anything is re-raised.
      this.holdingIndex = false;
      dropScannedIndexes();
    }
  }

  /**
   * rewriteInPlace steps 2-3: each write's and delete's home from the held
   * index, or RewriteNotInPlace naming every spec the rewrite cannot take.
   */
  private inPlaceHomes(index: SpecIndex, writes: SpecWrite[], deletes: SpecRef[]): { file: string; kind: SpecDocumentKind; document: unknown; label: string }[] {
    const refusals: string[] = [];
    const homes: { file: string; kind: SpecDocumentKind; document: unknown; label: string }[] = [];
    const named = new Map<string, string>();
    const once = (kind: string, id: string, as: string): boolean => {
      const key = `${kind}\u0000${kind === 'system' ? '' : id}`;
      const before = named.get(key);
      named.set(key, as);
      if (before === undefined) return true;
      refusals.push(`${kind} "${id}" is named twice (${before} and ${as}): each spec is written or deleted once`);
      return false;
    };
    const groupOf = (g: string | undefined): string => g ?? '';
    for (const ref of deletes) {
      const label = `${ref.kind} "${ref.id}"`;
      if (!once(ref.kind, ref.id, 'a delete')) continue;
      if (ref.kind === 'system') {
        refusals.push('the L0 system spec cannot be deleted: it is the root every other spec hangs from');
        continue;
      }
      if (ref.kind !== 'interface' && ref.kind !== 'implementation' && ref.kind !== 'type') {
        refusals.push(`${label} cannot be deleted in place: removing a ${ref.kind} changes where the specs it held belong, which save's layout pass would follow — delete it on its own`);
        continue;
      }
      const file = ownGet(index.paths[ref.kind], ref.id);
      if (file === undefined) {
        refusals.push(`${label} is not a spec the tree holds, so there is nothing to delete`);
        continue;
      }
      homes.push({ file, kind: ref.kind, document: null, label });
    }
    for (const write of writes) {
      const id = write.kind === 'system' ? 'system' : (write.spec as { id: string }).id;
      const label = `${write.kind} "${id}"`;
      if (!once(write.kind, id, 'a write')) continue;
      if (write.kind === 'group') {
        refusals.push(`${label} is a group, whose folder holds its members: a group write goes through save`);
        continue;
      }
      const held = write.kind === 'system'
        ? (this.loadSystemSpec() !== null ? this.paths.specsSystem() : undefined)
        : ownGet(index.paths[write.kind], id);
      if (held === undefined) {
        refusals.push(`${label} is not a spec the tree holds: a new spec goes through save`);
        continue;
      }
      if (write.kind === 'component') {
        const spec = write.spec as ComponentSpec;
        const stored = index.components.find((c) => c.id === id)!;
        const owns = (c: ComponentSpec): string => [...new Set(c.owns ?? [])].sort().join('\u0000');
        if (stored.subsystem !== spec.subsystem) refusals.push(`${label} changes its subsystem ("${stored.subsystem}" to "${spec.subsystem}"), which moves its folder`);
        if (groupOf(stored.group) !== groupOf(spec.group)) refusals.push(`${label} changes its group, which moves its folder`);
        if (owns(stored) !== owns(spec)) refusals.push(`${label} changes what it owns, which moves its owned members' folders`);
      } else if (write.kind === 'type') {
        const stored = index.types.find((t) => t.id === id)!;
        if (groupOf(stored.group) !== groupOf((write.spec as TypeSpec).group)) refusals.push(`${label} changes its group, which moves its file`);
      }
      const file = this.saveHomeOf(write.kind, write.spec);
      if (!samePlace(file, held)) {
        refusals.push(`${label} would be written to ${path.relative(this.rootDir, file)}, not where it stands (${path.relative(this.rootDir, held)})`);
        continue;
      }
      homes.push({ file, kind: write.kind, document: write.kind === 'system' ? write.spec : this.prepareForKind(write.kind, write.spec), label });
    }
    if (refusals.length > 0) {
      throw new RewriteNotInPlace(
        `RewriteNotInPlace: an in-place rewrite takes only specs the tree holds, written where they stand — ${refusals.join('; ')}. `
        + 'A write that moves or creates a spec goes through save, and such a delete through delete, one at a time. Nothing was written.',
      );
    }
    return homes;
  }

  /** The home save resolves for a write of one kind (save step 2), read from the held index. */
  private saveHomeOf(kind: WritableSpecKind, spec: SpecWrite['spec']): string {
    switch (kind) {
      case 'system':         return this.paths.specsSystem();
      case 'subsystem':      return this.subsystemWritePath(spec as SubsystemSpec);
      case 'component':      return this.componentWritePath(spec as ComponentSpec);
      case 'interface':      return this.getInterfacePath((spec as InterfaceSpec).id, (spec as InterfaceSpec).component);
      case 'implementation': return this.getImplementationPath((spec as ImplementationSpec).id, (spec as ImplementationSpec).contract);
      case 'type':           return this.getTypePath((spec as TypeSpec).id, (spec as TypeSpec).subsystem, (spec as TypeSpec).group || undefined);
      case 'group': {
        const group = spec as unknown as GroupSpec;
        const stored = this.loadGroupSpec(group.id);
        // A group given another parent or home takes its folder along: never in place.
        if (stored && ((stored.parent ?? '') !== (group.parent ?? '') || (stored.subsystem ?? '') !== (group.subsystem ?? ''))) return this.plannedGroupIndex(group);
        return this.getGroupPath(group.id, group.subsystem, group.parent, group.holds);
      }
    }
  }

  /**
   * rewriteInPlace steps 4-5: refuse the whole call before anything changes
   * when any home lies in a git part (PartReadOnly) or outside a hosted
   * request's write reach (SubsystemWriteDenied), naming each spec.
   */
  private assertHomesWritable(homes: { file: string; kind: SpecDocumentKind; document: unknown; label: string }[]): void {
    const readOnly = homes.flatMap((h) => {
      const held = this.readOnlyPartHolding(h.file);
      return held ? [`${h.label} belongs to the part "${held.part.alias}", fetched from git (${held.source?.git ?? 'its repository'} at ${held.part.commit ?? 'its pinned commit'})`] : [];
    });
    if (readOnly.length > 0) {
      throw new PartReadOnly(
        `PartReadOnly: an in-place rewrite would change specs a git part holds — ${readOnly.join('; ')}: a git part is read-only here. `
        + 'Edit it in its own repository, commit it there, and take it in with `wairon member update <alias>`. Nothing was written.',
      );
    }
    if (!getWriteReach()) return;
    const owners = homes.flatMap((h) => this.homeOwners(h.file, h.kind, h.document).owners);
    assertSpecWritesPermitted(owners, `rewriting ${homes.map((h) => h.label).join(', ')} in place`);
  }

  /**
   * spec_file_store.normalizeReferences (writeCanonicalReferences) — re-save one spec with every reference
   * the loader binds in its canonical form (bare when it lands in the owning
   * project, `alias::publicName` elsewhere), targets unchanged. Refuses before
   * writing when a reference carries a deprecated form and bound outside or
   * unresolved, since no canonical text exists for it. Writes only when the
   * text changes, and answers whether it did; the stamp and the lock are
   * never touched.
   */
  writeCanonicalReferences(kind: string, id: string): boolean {
    const refKind = kind as WritableSpecKind;
    if (!['subsystem', 'component', 'interface', 'implementation', 'type'].includes(kind)) {
      throw new Error(`Cannot normalize the references of a "${kind}": only a subsystem, component, interface, implementation or type holds bound references.`);
    }
    const spec = this.load(refKind, id);
    if (!spec) throw new Error(`Cannot normalize the references of ${kind} "${id}": no such spec.`);
    const bound = new Set(['publicInterfaces', 'lifecycle', 'subsystem', 'owns', 'dependsOn', 'dispatch', 'contract', 'narrative', 'group']);
    const stuck = this.cachedRoots
      .flatMap((r) => r.authoredReferences)
      .filter((r) => r.specId === id && bound.has(r.position) && r.form !== 'alias' && (r.binding === 'outside' || r.binding === 'unresolved'));
    if (stuck.length > 0) {
      throw new Error(
        `Refusing to normalize ${kind} "${id}": ${stuck.map((r) => `"${r.authored}" (${r.position}, ${r.binding})`).join(', ')} `
        + 'carries a deprecated form with no canonical text — its target is out of the scan\'s reach or nothing names it.',
      );
    }
    const asStored = JSON.stringify(this.prepareForKind(refKind, spec));
    // The raw positions stay as written in memory: each one the scan recorded
    // a canonical text for is rewritten to it here, token by token.
    const rawRewrites = new Map(this.cachedRoots
      .flatMap((r) => r.authoredReferences)
      .filter((r) => r.specId === id && !bound.has(r.position) && r.rewrite !== undefined && r.rewrite !== r.authored)
      .map((r) => [`${r.position}|${r.authored}`, r.rewrite!] as const));
    const rewritten = rawRewrites.size === 0 ? spec
      : mapRawReferences(refKind as ReferenceKind, spec, (position, value) => rawRewrites.get(`${position}|${value}`) ?? value);
    // dependsOn and owns are sets: two authored texts that bound one target
    // (a member path and a leading `::` form, say) collapse to one entry once
    // both are written canonically, first-written position kept.
    const rawRewritten = refKind === 'component' ? withUniqueTargets(rewritten as ComponentSpec) : rewritten;
    this.carryDisabled = true;
    try {
      // Both sides are prepared forms, which derive every method's text from
      // its params — so a stored text a raw rewrite left stale (its params
      // respelled, its text not) is compared with the file itself, or the
      // re-save that writes the derived text would never happen.
      const prepared = this.prepareForKind(refKind, rawRewritten);
      if (JSON.stringify(prepared) === asStored && !this.storedTextsStale(refKind, id, prepared)) return false;
      this.saveOfKind(refKind, rawRewritten, { preserveUpdatedAt: true });
    } finally {
      this.carryDisabled = false;
    }
    return true;
  }

  /**
   * spec_file_store.rewriteReferences (respellReferences) — respell references at parsed positions
   * of one spec: each edit replaces exactly its `from` at its position in the
   * STORED document (the authored text, never the bound in-memory value, whose
   * keys are the scan's), and nothing else in the document moves. Refuses the
   * whole spec, writing nothing, when an edit's `from` is not at its position.
   * Writes through the file store only when the text changed; the lock is
   * never touched.
   */
  respellReferences(kind: string, id: string, edits: ReferenceEdit[]): boolean {
    if (!['system', 'subsystem', 'component', 'interface', 'implementation', 'type'].includes(kind)) {
      throw new Error(`Cannot rewrite the references of a "${kind}": only a system, subsystem, component, interface, implementation or type holds references.`);
    }
    if (edits.length === 0) return false;
    const file = this.storedFileOf(kind, id);
    if (!file || !pathExists(file)) throw new Error(`Cannot rewrite the references of ${kind} "${id}": no such spec is stored.`);
    const stored = readSpecFile(file);
    const document = JSON.parse(JSON.stringify(stored)) as Record<string, unknown>;
    const found = new Set<ReferenceEdit>();
    const respell: ReferenceMapper = (position, value) => {
      const edit = edits.find((e) => e.position === position && e.from === value);
      if (!edit) return value;
      found.add(edit);
      return edit.to;
    };
    respellStoredReferences(kind, document, respell);
    // An edit whose text already reads `to` at its position was applied before: idempotent, never refused.
    const applied = new Set<ReferenceEdit>();
    respellStoredReferences(kind, JSON.parse(JSON.stringify(stored)) as Record<string, unknown>, (position, value) => {
      for (const e of edits) if (!found.has(e) && e.position === position && e.to === value) applied.add(e);
      return value;
    });
    const missing = edits.filter((e) => !found.has(e) && !applied.has(e));
    if (missing.length > 0) {
      throw new Error(
        `Refusing to rewrite the references of ${kind} "${id}": ${missing.map((e) => `"${e.from}" (${e.position})`).join(', ')} `
        + `is not at its position any more, so the plan was made against a different tree — nothing was written. Plan again.`,
      );
    }
    if (JSON.stringify(document) === JSON.stringify(stored)) return false;
    // A method's text is derived from its params: a respelled param or returns
    // type moves the text with it, as any save writes it.
    if (kind === 'interface' || kind === 'type') deriveMergedTexts(kind, document);
    this.writeHome(file, document, kind as SpecDocumentKind);
    dropScannedIndexes();
    return true;
  }

  /**
   * Whether the stored file of one interface or type holds a method text its
   * prepared form re-derives differently: the text a raw rewrite of its params
   * left behind.
   */
  private storedTextsStale(kind: WritableSpecKind, id: string, prepared: unknown): boolean {
    if (kind !== 'interface' && kind !== 'type') return false;
    const file = this.storedFileOf(kind, id);
    if (!file || !pathExists(file)) return false;
    const stored = readSpecFile(file) as { methods?: { name?: unknown; signature?: unknown }[] } | null;
    const storedText = new Map((stored?.methods ?? []).filter((m) => m && typeof m === 'object').map((m) => [m.name, m.signature] as const));
    const methods = ((prepared as { methods?: { name: string; signature?: string }[] }).methods ?? []);
    return methods.some((m) => m.signature !== undefined && storedText.has(m.name) && storedText.get(m.name) !== m.signature);
  }

  /** The file holding one stored spec, by its in-memory key from the bound root; a system by its project's key. */
  private storedFileOf(kind: string, id: string): string | undefined {
    const index = this.scanAll();
    if (kind !== 'system') return index.paths[kind as keyof SpecIndex['paths']]?.[id];
    const key = id === 'system' ? '' : id;
    const root = this.cachedRawRoots.find((r) => r.record.namespace === key);
    return root ? specPathsAt(root.dir).specsSystem() : undefined;
  }

  /** The write preparation of one kind: what the typed writer serializes. */
  private prepareForKind(kind: WritableSpecKind, spec: StoredSpec): unknown {
    switch (kind) {
      case 'subsystem':      return this.prepareSubsystemForWrite(spec as SubsystemSpec);
      case 'component':      return this.prepareComponentForWrite(spec as ComponentSpec);
      case 'interface':      return this.prepareInterfaceForWrite(spec as InterfaceSpec);
      case 'implementation': return this.prepareImplementationForWrite(spec as ImplementationSpec);
      case 'type':           return this.prepareTypeForWrite(spec as TypeSpec);
      default:               return spec;
    }
  }

  // -------------------------------------------------------------------------
  // Spec status promotion (draft/design → complete)
  // -------------------------------------------------------------------------

  /** Every spec whose status is not yet 'complete', with its current status captured. */
  collectPromotableSpecs(scopeSubsystem?: string): PromotableSpec[] {
    const out: PromotableSpec[] = [];
    const subsystems = this.loadSubsystemSpecs();
    const components = this.loadComponentSpecs();
    const interfaces = this.loadInterfaceSpecs();
    const implementations = this.loadImplementationSpecs();

    const isSpecInSubsystemScope = (specSubsystem: string | undefined): boolean => {
      if (!scopeSubsystem) return true;
      if (!specSubsystem) return false;
      return specSubsystem === scopeSubsystem || specSubsystem.startsWith(`${scopeSubsystem}::`);
    };

    for (const s of subsystems) {
      if (s.status !== 'complete' && (!scopeSubsystem || s.id === scopeSubsystem || s.id.startsWith(scopeSubsystem + '::'))) {
        out.push({ kind: 'subsystem', id: s.id, status: (s.status ?? 'complete') as SpecStatus });
      }
    }
    for (const c of components) {
      if (c.status !== 'complete' && isSpecInSubsystemScope(c.subsystem)) {
        out.push({ kind: 'component', id: c.id, status: (c.status ?? 'complete') as SpecStatus });
      }
    }
    for (const i of interfaces) {
      if (i.status !== 'complete') {
        const comp = components.find(c => c.id === i.component);
        if (comp && isSpecInSubsystemScope(comp.subsystem)) {
          out.push({ kind: 'interface', id: i.id, status: (i.status ?? 'complete') as SpecStatus });
        }
      }
    }
    for (const m of implementations) {
      if (m.status !== 'complete') {
        const intf = interfaces.find(i => i.id === m.contract);
        const comp = intf ? components.find(c => c.id === intf.component) : null;
        if (comp && isSpecInSubsystemScope(comp.subsystem)) {
          out.push({ kind: 'implementation', id: m.id, status: (m.status ?? 'complete') as SpecStatus });
        }
      }
    }
    return out;
  }

  /** Set a single spec's status (bumps updatedAt). Caller invalidates the cache. */
  /**
   * Flip one spec's lifecycle status, changing nothing else — the lock's freeze.
   *
   * `preserveUpdatedAt` because this is MECHANICAL: no authored content moves,
   * so re-stamping updatedAt would claim an edit that never happened and make a
   * freeze read like a design change in review.
   */
  applySpecStatus(kind: SpecKind, id: string, status: SpecStatus): void {
    const keepStamp: SaveSpecOptions = { preserveUpdatedAt: true };
    switch (kind) {
      case 'subsystem':      { const s = this.loadSubsystemSpec(id);      if (s) this.writeSubsystemSpec({ ...s, status }, keepStamp); break; }
      case 'component':      { const s = this.loadComponentSpec(id);      if (s) this.saveComponentSpec({ ...s, status }, keepStamp); break; }
      case 'interface':      { const s = this.loadInterfaceSpec(id);      if (s) this.saveInterfaceSpec({ ...s, status }, keepStamp); break; }
      case 'implementation': { const s = this.loadImplementationSpec(id); if (s) this.saveImplementationSpec({ ...s, status }, keepStamp); break; }
    }
  }

  /**
   * Snapshot the raw bytes of every spec file under .wai/specs. Paired with
   * restoreSpecFiles() to give a byte-exact revert — used by `wairon lock` to
   * dry-run a promotion (write 'complete' → validate → restore) without leaving
   * any change behind if validation fails or the user cancels.
   */
  /**
   * ispec_index.signatureFacts — what the current scan's signature resolution
   * recorded: every signatureFrom met and how it resolved, and every stored
   * text its params contradict. Read from the cached scan, rescanning first
   * when the tree changed.
   */
  signatureFacts(): SignatureFacts {
    // Step 1: serve the workspace scan, rescanning when the file signature no
    // longer holds (this index's own listProjectRoots, named as its type).
    const index: SpecWorkspace = this;
    index.listProjectRoots();
    // Step 2: the facts the scan kept on the index.
    return this.cachedIndex!.signatures;
  }

  /**
   * A delta's merged spec with every type position canonical, IN PLACE (an
   * interface or a type; nothing else holds type positions). Answers the
   * respellings the write applies: each alias the merge holds — written by the
   * delta — and each alias the stored file still holds at a position the merge
   * kept, which the scan recorded and the save rewrites with it. A position
   * that is not canonical stays as written.
   */
  private canonicalizeMerged(kind: WritableSpecKind, merged: Record<string, any>): TypeRespelling[] {
    if (kind !== 'interface' && kind !== 'type') return [];
    const read = kind === 'interface'
      ? interfaceCanonicalTypes(merged as unknown as StoredInterfaceSpec)
      : typeCanonicalTypes(merged as unknown as StoredTypeSpec);
    Object.assign(merged, read.spec);
    const respelled = new Set(read.respellings.map((r) => r.path));
    const fromFile = this.scanAll().typeSpellings.respellings.filter((r) => r.specId === merged.id && r.kind === kind
      && !respelled.has(r.path) && typePositionText(merged, r.path) === r.stored);
    return [...read.respellings, ...fromFile];
  }

  /**
   * ispec_index.typeSpellingFacts — what the current scan's type
   * canonicalisation recorded: every stored type position that is an alias of
   * its canonical spelling, and every one that is not canonical at all. Read
   * from the cached scan, rescanning first when the tree changed.
   */
  typeSpellingFacts(): TypeSpellingFacts {
    // Step 1: serve the workspace scan, rescanning when the file signature no longer holds.
    const index: SpecWorkspace = this;
    index.listProjectRoots();
    // Step 2: the facts the scan kept on the index.
    return this.cachedIndex!.typeSpellings;
  }

  snapshotSpecFiles(): Map<string, string> {
    const index = this.scanAll();
    const snapshot = new Map<string, string>();
    const files = new Set<string>();

    const sysPath = this.paths.specsSystem();
    if (specPathExists(sysPath)) {
      files.add(path.resolve(sysPath));
    }

    for (const group of Object.values(index.paths)) {
      for (const file of Object.values(group)) {
        files.add(path.resolve(file));
      }
    }

    for (const file of files) {
      const text = readSpecText(file);
      if (text !== null) snapshot.set(file, text);
    }

    return snapshot;
  }

  // -------------------------------------------------------------------------
  // Legacy layout detection
  // -------------------------------------------------------------------------

  findLegacySpecFiles(): { path: string; expected: string }[] {
    const specsDir = this.paths.specsDir();
    if (!specPathExists(specsDir)) return [];
    const files = listSpecFiles(specsDir);
    const legacy: { path: string; expected: string }[] = [];
    for (const f of files) {
      const base = path.basename(f);
      const dir = path.dirname(f);
      if (base === 'system.yaml') {
        legacy.push({ path: f, expected: path.join(dir, '.index.yaml') });
      } else if (base === 'subsystem.yaml') {
        legacy.push({ path: f, expected: path.join(dir, '.index.yaml') });
      } else if (base === 'component.yaml') {
        legacy.push({ path: f, expected: path.join(dir, '.index.yaml') });
      } else if (base === 'group.yaml') {
        legacy.push({ path: f, expected: path.join(dir, '.index.yaml') });
      } else if (base === 'interface.yaml') {
        legacy.push({ path: f, expected: path.join(dir, '.interface.yaml') });
      } else if (base === 'implementation.yaml') {
        legacy.push({ path: f, expected: path.join(dir, '.implementation.yaml') });
      }
    }
    return legacy;
  }

  /**
   * The spec files stored under the specs folder while it holds no L0 (no
   * `.index.yaml` at its root, nor a legacy `system.yaml`), as paths from the
   * project root with POSIX separators, sorted. Empty when the L0 is there or
   * nothing is. A tree whose root was deleted is not an empty tree: these are
   * the files every reader of it would silently stop judging.
   */
  findOrphanedSpecFiles(): string[] {
    const specsDir = this.paths.specsDir();
    if (!pathExists(specsDir)) return [];
    // An L0 that is there but does not read as one (empty, null, not YAML,
    // failing its schema) leaves the tree as unjudged as a deleted one.
    const l0 = this.paths.specsSystem();
    const readable = (pathExists(l0) && this.systemSpecProblem() === null) || pathExists(path.join(specsDir, 'system.yaml'));
    if (readable) return [];
    const root = this.paths.root();
    const projectRoot = path.dirname(root);
    return listSpecFiles(specsDir)
      .filter((f) => path.resolve(f) !== path.resolve(l0))
      .map((f) => path.relative(projectRoot, f).split(path.sep).join('/'))
      .sort();
  }

  // -------------------------------------------------------------------------
  // Granular delta updates (sdd_update_spec)
  // -------------------------------------------------------------------------

  /**
   * Apply a delta to one stored spec, in this ORDER — the order is the contract,
   * because every stage below can see what the stage above left:
   *
   *  1. LOAD the stored spec for the addressed kind and id; a spec that does
   *     not exist refuses, and a mis-selected `system` kind refuses by name.
   *  2. REFUSE unknown delta keys, whole. A key the level's schema does not
   *     know is dropped on write, so the edit would report a success it never
   *     performed.
   *  3. QUALIFY the delta's id-bearing references against the spec's namespace,
   *     BEFORE the merge — post-merge a bare id is ambiguous.
   *  4. MERGE. Identity-keyed arrays upsert element by element and honour their
   *     delete markers, at every depth. Narrative step deltas apply in ASCENDING
   *     stepNumber order, each against the numbering the earlier entries of the
   *     same delta left behind — delete step 3 and step 7 becomes step 6, so a
   *     second delete written as 7 addresses what used to be step 8. That is why
   *     a delete may restate the step's `label` or `description` as a guard, and
   *     why labels are the reliable way to name a jump target. Inserts and
   *     deletes relocate every STORED jump field in the same narrative around
   *     them; a jump the delta itself writes is already in the numbering the
   *     whole delta leaves behind, so none of its later steps moves it. A new
   *     implementation method with no narrative is intent-level ([]); a
   *     step whose `type` changes is REBUILT for its new type, keeping its
   *     description and label.
   *  5. UNSET the fields the delta names, at the level each `unset` sits in.
   *  6. RESOLVE symbolic `*Label` references against the MERGED numbering — after
   *     the merge, so a delta may anchor on a label that only pre-existing steps
   *     carry, and a label in the delta retargets the stored numeric jump it
   *     twins. An unresolved reference aborts the whole update.
   *  7. COMPARE with what is stored, both read through the level's canonical
   *     schema. Equal means nothing is written and `written` is false. The same
   *     comparison names every delta path the write did NOT act on — one the
   *     schema drops at a depth the permissive delta cannot refuse, one the
   *     stored spec already held, an `unset` that removed nothing.
   *  8. GATE the merged spec through the caller's hook. A DRY RUN stops here
   *     and answers with the report it would have produced — after the gate, so
   *     it accounts for a write that would really be accepted, and before the
   *     stamp, so not one byte of the stored file moves.
   *  9. STAMP updatedAt and SAVE.
   *
   * Returns the change report, whose `notices` carry the non-fatal effects (an
   * insert whose position was a jump target, so the relocated jumps now bypass
   * the inserted step; the fields a retype dropped) — empty when the merge had
   * nothing to say.
   */
  /**
   * core_orchestrator.updateSpec's stage step: the merged spec prepared for its
   * level's writer and parsed through the writer schema, and its home checked
   * as the save checks it (a git part's file is read-only; a hosted request's
   * write reach). Throws the save's own refusal; writes nothing.
   */
  private stageWrite(kind: WritableSpecKind, spec: Record<string, any>, id: string): void {
    const schema = SPEC_SCHEMAS[kind];
    const document = parseOrThrow(schema, this.prepareForKind(kind, spec as StoredSpec), kind, id);
    const home = kind === 'system' ? this.paths.specsSystem()
      : kind === 'subsystem' ? this.getSubsystemPath(spec.id)
        : kind === 'component' ? this.getComponentPath(spec.id, spec.subsystem)
          : kind === 'interface' ? this.getInterfacePath(spec.id, spec.component)
            : kind === 'implementation' ? this.getImplementationPath(spec.id, spec.contract)
              : kind === 'group' ? this.getGroupPath(spec.id, spec.subsystem)
                : this.getTypePath(spec.id, spec.subsystem, spec.group);
    this.assertHomeWritable(home);
    this.assertHomeInReach(home, kind, document);
  }

  /**
   * Why a delta may not be applied because it changes WHICH spec this is or
   * WHERE it lives — its id, its createdAt, a component's or a type's
   * subsystem, a contract's component, an implementation's contract — by
   * value or by `unset`; undefined when it changes none of them. A value equal
   * to the stored one is a restatement, not a change. Setting a subsystem is
   * still the repair of a spec whose stored owner the tree does not have (or a
   * system-level type adopting one): there is nothing to move it from.
   */
  private identityEditRefusal(kind: WritableSpecKind, stored: Record<string, unknown>, delta: Record<string, unknown>): string | undefined {
    const unset = new Set(Array.isArray(delta.unset) ? (delta.unset as unknown[]).filter((f): f is string => typeof f === 'string') : []);
    const local = (value: unknown): string | undefined => (typeof value === 'string' ? splitNamespace(value).localId : undefined);
    const changes = (field: string): boolean => unset.has(field)
      || (delta[field] !== undefined && delta[field] !== null && local(delta[field]) !== local(stored[field]));
    const renamedBy: Partial<Record<WritableSpecKind, string>> = {
      component: 'rename it with sdd_rename_component, which moves its contract and implementation with it and rewrites every reference',
      type: 'rename it with sdd_rename_type, which rewrites every reference',
      interface: 'rename it with sdd_rename_spec (kind interface), which rewrites every implementation\'s contract and every export entry naming it',
      implementation: 'rename it with sdd_rename_spec (kind implementation), which moves its file and keys its findings to the new id',
      subsystem: 'no tool renames a subsystem yet',
    };
    if (kind !== 'system' && changes('id')) {
      return `"id" is the spec's identity, not a field a delta edits — a delta would write a second ${kind} beside this one and leave every reference on the old id; ${renamedBy[kind]}.`;
    }
    if (changes('createdAt')) {
      return '"createdAt" records when the spec was first written, and the store keeps it; a delta does not edit it.';
    }
    if ((kind === 'component' || kind === 'type') && changes('subsystem')) {
      const owner = typeof stored.subsystem === 'string' ? stored.subsystem : undefined;
      // A stray (an owner the tree does not have) is repaired, not moved. A
      // system-level type adopting a subsystem IS a move: its file, its
      // references and its exports follow its owner.
      if ((owner !== undefined && this.loadSubsystemSpec(owner) !== null) || (kind === 'type' && owner === undefined)) {
        return `"subsystem" is where the ${kind} lives, not a field a delta edits — a delta would rewrite the field and leave the file, its references and its published entries behind; move it with sdd_move_spec (kind ${kind}), which moves ${kind === 'component' ? 'the component with the members it owns, its contracts and implementations, and re-homes its export entries and lifecycle entrypoints' : 'the type\'s file, its export entries and every reference qualified by its subsystem'}.`;
      }
    }
    if (kind === 'interface' && changes('component')) {
      return '"component" is the component this contract belongs to, not a field a delta edits — move its methods to another component with sdd_move_methods, which carries their implementations and re-points every caller.';
    }
    if (kind === 'implementation' && changes('contract')) {
      return '"contract" is the contract this implementation realizes, not a field a delta edits — move methods between components with sdd_move_methods, which carries their implementation entries with them.';
    }
    return undefined;
  }

  /**
   * core_orchestrator.crossProjectWriteRefusal — the project boundary of every
   * authored write, and the one sentence a write refusing an id it cannot
   * write answers with. A target lives in another project when its key carries
   * a member project's prefix (a stored spec read through this tree, or an
   * `alias::name` the bound alias table binds to a member), or when its first
   * segment is an external's alias: refused as living in another project,
   * naming which one and how it is changed there. With `existing`, a target
   * the write needs to exist is also refused when the bound project does not
   * hold it — as living in another project when only a member holds that bare
   * id (a bare id stays the bound project's own; the sentence only says where
   * it lives), else as missing. Undefined when every target passes. A legacy
   * L1 mount keeps its old cross-tree writes. Reads only.
   */
  crossProjectWriteRefusal(
    targets: ReadonlyArray<{ kind: string; id: string }>,
    tool: string,
    call?: string,
    existing?: boolean,
  ): string | undefined {
    const localOf = (id: string): string => (id.includes('::') ? id.slice(id.lastIndexOf('::') + 2) : id);
    const callFor = (kind: string, id: string): string => call ?? `${tool} ${kind} ${localOf(id)}`;
    for (const target of targets) {
      // Steps 1-2: the L0 is the bound project's own.
      if (target.kind === 'system' || typeof target.id !== 'string') continue;
      const writable = ['subsystem', 'component', 'interface', 'implementation', 'type'].includes(target.kind);
      if (target.id.includes('::')) {
        // Step 3: the key it lives under, and the member covering it.
        const stored = writable ? (this.load(target.kind as WritableSpecKind, target.id) as { id?: string } | null)?.id : undefined;
        const key = stored ?? this.bindReference('', target.id);
        const alias = target.id.slice(0, target.id.indexOf('::'));
        const aliased = this.cachedRawRoots[0]?.record.aliases.get(alias);
        const named = this.getSubprojectPrefix(key) ?? this.getSubprojectPrefix(target.id)
          ?? (aliased !== undefined && this.rootCovering(aliased) !== null ? aliased : null);
        // Members are keyed by project id at any depth, so "outer::inner::x" (a member project of a member
        // project) names the project "inner" — not the first hop. The project that holds the spec is the
        // deepest one any trailing run of the typed id addresses.
        // A deeper project counts only inside the one the id names first, so a later segment that merely
        // spells some other project's id never redirects the sentence.
        const deeper = this.deepestProjectNamed(target.id);
        const namedDir = named === null ? null : this.rootCovering(named)?.directory ?? null;
        const deeperDir = deeper === null ? null : this.rootCovering(deeper)?.directory ?? null;
        const member = deeper !== null && (namedDir === null
          || (deeperDir !== null && isWithin(namedDir, deeperDir)))
          ? deeper : named;
        // Step 4: a member project.
        if (member !== null) {
          // Held under the id as written, else under the one spec the member spells another way (letter case, or its name).
          const qualified = stored ?? (writable ? this.spelledAs(target.kind, `${member}::${localOf(target.id)}`) : undefined) ?? target.id;
          // Step 5.
          return this.foreignSpecSentence(qualified, [member], callFor(target.kind, qualified));
        }
        // Step 6: an external's alias names a project this one only reads through its pin.
        const externals = this.cachedRawRoots[0]?.record.config?.externals ?? {};
        if (Object.prototype.hasOwnProperty.call(externals, alias)) {
          const producer = (externals as Record<string, { project?: string } | null>)[alias]?.project ?? alias;
          return this.foreignSpecSentence(target.id, [], callFor(target.kind, target.id), { alias, producer });
        }
      }
      // Steps 7-9: a target the write needs that the bound project does not hold.
      if (!existing || !writable || this.holds(target.kind as WritableSpecKind, target.id)) continue;
      const holders = target.id.includes('::') ? [] : this.membersHolding(target.kind as WritableSpecKind, target.id);
      if (holders.length > 0) {
        return this.foreignSpecSentence(target.id, holders, callFor(target.kind, target.id), undefined,
          ` This project has no ${target.kind} "${target.id}" of its own: a bare id always names this project's own spec.`);
      }
      return missingSpecSentence(target.kind, target.id);
    }
    // Step 10.
    return undefined;
  }

  /**
   * The key of the deepest member project an id addresses: the id read from
   * its first hop, and from each later hop, since a member project of a member
   * project is keyed by its own project id. Null when no member covers it.
   */
  private deepestProjectNamed(id: string): string | null {
    const segments = id.split('::');
    let deepest: { key: string; depth: number } | null = null;
    for (let from = 0; from < segments.length - 1; from++) {
      const key = this.getSubprojectPrefix(segments.slice(from).join('::'));
      const root = key === null ? null : this.rootCovering(key);
      if (key === null || root === null) continue;
      const depth = root.directory.length;
      if (deepest === null || depth > deepest.depth) deepest = { key, depth };
    }
    return deepest?.key ?? null;
  }

  /**
   * The boundary's sentence for a qualified id the boundary passed but a write
   * still cannot take: the member covering it (else its first segment) as the project.
   */
  foreignSpecRefusal(id: string, call: string): string {
    return this.foreignSpecSentence(id, [this.getSubprojectPrefix(id) ?? id.slice(0, Math.max(0, id.indexOf('::')))], call);
  }

  /** Whether the bound tree holds the spec — a type also as <its subsystem>::<id>. */
  private holds(kind: WritableSpecKind, id: string): boolean {
    if (this.load(kind, id) !== null) return true;
    if (kind !== 'type' || !id.includes('::')) return false;
    const cut = id.lastIndexOf('::');
    return this.scanAll().types.some((t) => t.id === id.slice(cut + 2) && t.subsystem === id.slice(0, cut));
  }

  /**
   * The one spec of the kind, in the same project as `id`, whose local id
   * differs from the written one only in letter case or whose name is the
   * written one — the id that project spells; undefined when there is none,
   * or more than one.
   */
  spelledAs(kind: string, id: string): string | undefined {
    if (!['subsystem', 'component', 'interface', 'implementation', 'type'].includes(kind)) return undefined;
    const cut = id.lastIndexOf('::');
    const prefix = cut < 0 ? '' : id.slice(0, cut + 2);
    const local = id.slice(prefix.length);
    const index = this.scanAll();
    const listed: { id: string; name?: string }[] = kind === 'subsystem' ? index.subsystems
      : kind === 'component' ? index.components
        : kind === 'interface' ? index.interfaces
          : kind === 'implementation' ? index.implementations
            : index.types;
    const found = listed.filter((spec) => {
      if (!spec.id.startsWith(prefix)) return false;
      const own = spec.id.slice(prefix.length);
      if (own.includes('::')) return false;
      return own.toLowerCase() === local.toLowerCase() || spec.name === local;
    });
    return found.length === 1 && found[0].id !== id ? found[0].id : undefined;
  }

  /**
   * The member projects (by key) that hold a spec of this kind under a bare
   * id.
   */
  private membersHolding(kind: WritableSpecKind, id: string): string[] {
    if (kind === 'system') return [];
    const index = this.scanAll();
    const listed: { id: string }[] = kind === 'subsystem' ? index.subsystems
      : kind === 'component' ? index.components
        : kind === 'interface' ? index.interfaces
          : kind === 'implementation' ? index.implementations
            : index.types;
    const holders = new Set<string>();
    for (const spec of listed) {
      const member = this.getSubprojectPrefix(spec.id);
      if (member === null) continue;
      const rest = spec.id.slice(member.length + 2);
      if (rest === id || (kind === 'type' && rest.endsWith(`::${id}`) && !rest.slice(0, -(id.length + 2)).includes('::'))) holders.add(member);
    }
    return [...holders].sort();
  }

  /**
   * The one sentence a write answers for a spec another project holds: that
   * it lives in another project, which one, and how it is changed there — a
   * member from a session opened in its own folder, with the exact call; an
   * external is read-only here, changed by its producer from its own root.
   */
  private foreignSpecSentence(
    id: string,
    members: string[],
    call: string,
    external?: { alias: string; producer: string },
    note = '',
  ): string {
    const open = `open a session in that folder (its own guide and .mcp.json — run \`wairon generate\` and \`wairon mcp install --backend claude\` there first if it has none) and call ${call} there.`;
    const placed = (member: string): string => {
      const dir = this.resolveSubprojectForNamespace(member);
      const folder = dir ? path.relative(this.rootDir, dir).split(path.sep).join('/') || '.' : undefined;
      return `"${member}"${folder ? ` at ${folder}` : ''}`;
    };
    const where = external
      ? `It belongs to "${external.producer}", the project this one declares as the external "${external.alias}": it is read-only here — this project reads it only through its pin — and its owner changes it from that project's own root with ${call}.`
      : members.length === 1
        ? `It belongs to the member project ${placed(members[0])}: ${open}`
        : `It belongs to the member projects ${members.map(placed).join(' and ')}: for the one you mean, ${open}`;
    return `chained-spec: "${id}" lives in another project, and a project's specs are changed only from its own root. ${where}${note} Nothing was written.`;
  }

  updateSpec(
    kind: WritableSpecKind,
    id: string,
    delta: Record<string, any>,
    hooks?: SpecWriteHooks,
    dryRun = false,
  ): SpecChangeReport {
    const notices: string[] = [];
    // The L0 is a singleton — its id is informational to the load. The delta
    // merges onto the spec as STORED: a sourced method carries only its
    // signatureFrom, never the params and returns the scan resolved into it,
    // so a delta that leaves such a method alone cannot write them back.
    const result = storedFormOf(kind, this.load(kind, id));

    if (!result) {
      // The boundary's sentence: another project's when only a member holds the id, else missing.
      throw new Error((kind === 'system' ? undefined : this.crossProjectWriteRefusal([{ kind, id }], 'sdd_update_spec', undefined, true))
        ?? missingSpecSentence(kind, id, kind === 'system' ? 'Initialize it with sdd_initialize_system first.' : undefined));
    }

    // A spec of a member project is written from that project's own root, as
    // every other write tool refuses it: from here the write would change a
    // design the member approves on its own, unnoticed until its lock-check.
    if (kind !== 'system') {
      // A member declared in `members` is its own project.
      const refusal = this.crossProjectWriteRefusal([{ kind, id: String((result as { id?: string }).id ?? id) }], 'sdd_update_spec');
      if (refusal !== undefined) throw new Error(refusal);
    }

    // The L0 is a singleton and its load ignores the id — reject a mismatched
    // id loudly so a mis-selected kind can't silently rewrite the system spec.
    if (kind === 'system' && id && id !== 'system' && id !== (result as SystemSpec).name) {
      throw new Error(
        `kind "system" targets the singleton L0 spec (system name "${(result as SystemSpec).name}") — pass id "system" or the system name, got "${id}". For a subsystem, use kind "subsystem".`,
      );
    }

    // A delta key the canonical schema does not know is a typo, not a field.
    // The delta arrives as a permissive z.record, so an unknown key sails
    // through the tool boundary, gets merged into the spec object, and is then
    // stripped by the spec schema on write — leaving "Successfully updated",
    // an unchanged tree, and a clean validate. `dependson` for `dependsOn` was
    // reported exactly this way: the edit never happened and nothing said so.
    const deltaSchema = SPEC_SCHEMAS[kind];
    const knownKeys = new Set(Object.keys(deltaSchema.shape));
    // `unset` is a delta-only verb, not a spec field.
    knownKeys.add('unset');
    const unknownKeys = Object.keys(delta ?? {}).filter((k) => !knownKeys.has(k));
    if (unknownKeys.length > 0) {
      const near = (k: string): string => {
        const norm = k.toLowerCase().replace(/[_\-\s]/g, '');
        const hit = [...knownKeys].find((v) => v.toLowerCase().replace(/[_\-\s]/g, '') === norm);
        return hit ? ` (did you mean "${hit}"?)` : '';
      };
      throw new Error(
        `Refusing to update ${kind} "${id}": unknown field(s) `
        + `${unknownKeys.map((k) => `"${k}"${near(k)}`).join(', ')}. `
        + 'An unknown key is dropped on write, so the edit would report success and change nothing. '
        + `Known fields: ${[...knownKeys].sort().join(', ')}.`,
      );
    }

    // A delta edits what a spec SAYS, never which spec it is or where it
    // lives. Merged and saved, a new `id` wrote a second spec beside the first
    // and a new `subsystem` moved the folder, each leaving every reference
    // behind and reporting "1 change" — so identity and placement are refused
    // here, naming the tool that owns the change.
    const identityRefusal = this.identityEditRefusal(kind, result as Record<string, unknown>, delta ?? {});
    if (identityRefusal) throw new Error(`Refusing to update ${kind} "${id}": ${identityRefusal} Nothing was written.`);

    // Flow-step jump fields relocate with renumbering, exactly like an
    // assembler relocating addresses: inserts/deletes shift every jump field
    // in the SAME narrative that points at or beyond the mutation point.
    const JUMP_FIELDS = ['onTrueStep', 'onFalseStep', 'defaultStep', 'endStep', 'finallyStep', 'toStep'] as const;
    const JUMP_LIST_FIELDS = ['cases', 'catches', 'branches'] as const;

    // captureInsertTarget: ENTRY jumps pointing exactly at the insertion point
    // stay put, so they land on the inserted step instead of following the
    // shifted original ("execute this first" insert semantics). endStep is a
    // region TAIL (last step of a loop/try body), not an entry: capturing it
    // would shrink the region and evict its original last step, so it always
    // relocates with the body.
    //
    // Only STORED jumps relocate. A jump the delta itself writes — on an
    // inserted step, an appended one, or an in-place edit — names its target in
    // the numbering the WHOLE delta leaves behind, after all of its inserts and
    // deletes, which is the numbering its step addresses already use (they
    // apply in ascending order, each against what the earlier ones left). It is
    // pinned when it is merged, and no later insert or delete of the same delta
    // moves it: relocating it was how a branch inserted together with a later
    // step came out pointing one step too far.
    const isPinned = (step: any, field: string): boolean =>
      step?.[DELTA_JUMP_PINS] instanceof Set && step[DELTA_JUMP_PINS].has(field);
    const isPinnedEntry = (entry: any): boolean => entry?.[DELTA_JUMP_PINS] === true;

    const relocateJumps = (step: any, shiftFrom: number, deltaN: number, captureInsertTarget = false): any => {
      const hit = (v: number, isRegionTail = false) =>
        (deltaN > 0 ? ((captureInsertTarget && !isRegionTail) ? v > shiftFrom : v >= shiftFrom) : v > shiftFrom);
      const out = { ...step };
      for (const f of JUMP_FIELDS) {
        if (isPinned(step, f)) continue;
        if (typeof out[f] === 'number' && hit(out[f], f === 'endStep')) out[f] = out[f] + deltaN;
      }
      for (const lf of JUMP_LIST_FIELDS) {
        if (Array.isArray(out[lf])) {
          out[lf] = out[lf].map((c: any) =>
            !isPinnedEntry(c) && typeof c?.step === 'number' && hit(c.step) ? { ...c, step: c.step + deltaN } : c,
          );
        }
      }
      return out;
    };

    /** The STORED jump fields of a step naming `target` — a pinned jump names a final-numbering step, not this one. */
    const jumpRefsTo = (step: any, target: number): string[] => {
      const refs: string[] = [];
      for (const f of JUMP_FIELDS) if (step[f] === target && !isPinned(step, f)) refs.push(f);
      for (const lf of JUMP_LIST_FIELDS) {
        (Array.isArray(step[lf]) ? step[lf] : []).forEach((c: any, i: number) => {
          if (c?.step === target && !isPinnedEntry(c)) refs.push(`${lf}[${i}].step`);
        });
      }
      return refs;
    };

    /**
     * A step delta with every numeric jump it states pinned (see above): the
     * step-level fields by name, each cases/catches/branches entry on itself,
     * so the pin survives the identity merge that spreads an entry over its
     * stored counterpart.
     */
    const pinDeltaJumps = (deltaStep: any, carried?: Set<string>): any => {
      const pins = new Set<string>(carried ?? []);
      for (const f of JUMP_FIELDS) if (typeof deltaStep[f] === 'number') pins.add(f);
      const out: any = { ...deltaStep };
      for (const lf of JUMP_LIST_FIELDS) {
        if (!Array.isArray(out[lf])) continue;
        out[lf] = out[lf].map((c: any) =>
          (c && typeof c === 'object' && typeof c.step === 'number' ? { ...c, [DELTA_JUMP_PINS]: true } : c));
      }
      out[DELTA_JUMP_PINS] = pins;
      return out;
    };

    /** The step as it is stored: no pin left on it or on its entries. */
    const unpinned = (step: any): any => {
      const out: any = { ...step };
      delete out[DELTA_JUMP_PINS];
      for (const lf of JUMP_LIST_FIELDS) {
        if (!Array.isArray(out[lf])) continue;
        out[lf] = out[lf].map((c: any) => {
          if (!c || typeof c !== 'object' || !(DELTA_JUMP_PINS in c)) return c;
          const entry = { ...c };
          delete entry[DELTA_JUMP_PINS];
          return entry;
        });
      }
      return out;
    };

    // -----------------------------------------------------------------------
    // Delta intent guards
    //
    // Every keyed array here upserts: find by identity, merge if found, else
    // append. That makes a MISADDRESSED delta indistinguishable from an
    // addition — editing `compile_manifest_body` when the contract says
    // `compileManifestBody` silently added a fourth method, and the only
    // signal was an UNEXPECTED_IMPLEMENTATION_METHOD warning at a later
    // validate (a warning, not an error, while the spec is draft).
    //
    // The same shape made malformed delete markers silent no-ops: `action:
    // "remove"` or `remove: "true"` match no delete branch, get stripped on
    // write, and the caller is told it succeeded while nothing was removed.
    //
    // Genuine additions still append — refusing those would make update_spec
    // unable to add anything. What is refused is the pair of cases that can
    // only be mistakes: an identity that near-misses an existing one, and a
    // delete that addressed nothing.
    // -----------------------------------------------------------------------

    /** Identity with case and separators removed — how a near-miss is spotted. */
    const normalizeIdentity = (k: unknown): string =>
      String(k ?? '').toLowerCase().replace(/[_\-\s]/g, '');

    /**
     * `unset` is a delta verb at EVERY level, not only the spec's own fields.
     *
     * It used to be read off the top-level delta alone. Nested, it was neither
     * a field nor a verb: it merged onto the element as data, the writer schema
     * stripped it, and the tool answered "Successfully updated" for a spec it
     * had left exactly as it found it. A method's `symbol`, a param's default,
     * a step's `label` could be set and never cleared — with no way to tell
     * from the answer that the edit had not happened.
     */
    const unsetFieldsOf = (item: any): string[] => (Array.isArray(item?.unset)
      ? (item.unset as unknown[]).filter((f): f is string => typeof f === 'string')
      : []);

    /** An element merged from `delta` onto `existing`, with its `unset` honoured and the verb dropped. */
    const withUnset = (merged: any, deltaItem: any): any => {
      const fields = unsetFieldsOf(deltaItem);
      const out = { ...merged };
      delete out.unset;
      for (const field of fields) delete out[field];
      return out;
    };

    /** Refuse markers that look like a delete but match no delete branch. */
    const assertDeltaMarkers = (item: any, label: string): void => {
      if (!item || typeof item !== 'object') return;
      if ('remove' in item && typeof item.remove !== 'boolean') {
        throw new Error(
          `Refusing to update ${label}: "remove" must be the boolean true, got ${JSON.stringify(item.remove)}. `
          + 'A non-boolean is ignored, which would leave the element in place while reporting success.',
        );
      }
      if ('action' in item && item.action !== 'add' && item.action !== 'delete') {
        throw new Error(
          `Refusing to update ${label}: unknown action ${JSON.stringify(item.action)} — expected "add" or "delete". `
          + 'An unknown verb is ignored, which would leave the element in place while reporting success.',
        );
      }
    };

    /**
     * An unmatched delta element is an addition — unless it is a delete that
     * addressed nothing, or its identity differs from an existing one only by
     * case or separators, which is a typo far more often than a sibling.
     */
    const assertUnmatchedIsAnAddition = (
      deltaItem: any, key: unknown, existingKeys: unknown[], label: string,
    ): void => {
      if (deltaItem?.remove === true || deltaItem?.action === 'delete') {
        throw new Error(
          `Refusing to delete ${label} "${String(key)}": nothing with that identity exists. `
          + (existingKeys.length ? `Present: ${existingKeys.map(String).join(', ')}.` : 'The collection is empty.'),
        );
      }
      const near = existingKeys.find(
        (k) => String(k) !== String(key) && normalizeIdentity(k) === normalizeIdentity(key),
      );
      if (near !== undefined) {
        throw new Error(
          `Refusing to add ${label} "${String(key)}": "${String(near)}" already exists and differs only in case or `
          + 'separators. Use the existing identity to edit it, or pick a name that is not a near-duplicate.',
        );
      }
    };

    /**
     * A list of plain values — owns, dependsOn, guarantees, previousNames, a
     * catalogue entry's matches, the L0's requirements written as text — MERGES like
     * every other list (F-r6 M1). It used to be replaced wholesale, so a delta
     * naming one requirement silently deleted every other one while the tool
     * promised that arrays upsert. Now each value the delta names that the
     * list does not hold is appended, every value it holds is kept, and a
     * value leaves only by an explicit removal marker `{ value, action:
     * 'delete' }` (or `remove: true`) — a requirement also by `{ description,
     * action: 'delete' }`, since a requirement written as text and one written
     * as `{ description }` are the same requirement, and a boundary likewise by
     * its name. `[]` still clears.
     */
    const isPlainValue = (v: unknown): v is string | number | boolean =>
      typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
    /** A requirement or a boundary written as an object: its text is its identity. */
    const isTextEntry = (field: string, v: unknown): boolean => textEntryOf(field, v) !== null;
    /** A removal (or addition) marker addressing a plain value: `{ value, action?, remove? }`. */
    const isValueMarker = (v: unknown): boolean =>
      !!v && typeof v === 'object' && !Array.isArray(v) && isPlainValue((v as Record<string, unknown>).value)
      // Only the marker's own keys: a switch case carries `value` too, and is an element, not a marker.
      && Object.keys(v as Record<string, unknown>).every((k) => k === 'value' || k === 'action' || k === 'remove');
    /** The identity a plain-value list matches by: the value as text, a requirement or a boundary object by its text. */
    const plainKeyOf = (field: string, v: unknown): string | null => {
      if (isPlainValue(v)) return String(v);
      if (isValueMarker(v)) return String((v as Record<string, unknown>).value);
      return textEntryOf(field, v);
    };
    /** Whether a stored list and a delta for it are a list of plain values (requirements and boundaries: text or objects). */
    const isPlainValueList = (field: string, stored: unknown, delta: unknown[]): boolean => {
      if (stored !== undefined && !Array.isArray(stored)) return false;
      const before = (stored ?? []) as unknown[];
      const plain = (v: unknown): boolean => isPlainValue(v) || isTextEntry(field, v);
      if (!before.every(plain)) return false;
      if (!delta.every((d) => plain(d) || isValueMarker(d))) return false;
      // A list of requirement objects with a delta of them is the identified merge's already.
      if (field !== 'globalRequirements') return delta.some((d) => isPlainValue(d) || isValueMarker(d)) || before.some(isPlainValue);
      return true;
    };
    /** A plain-value list merged: values the delta names appended when absent, a marked value removed, nothing else lost. */
    const mergePlainValues = (field: string, stored: unknown[], delta: unknown[]): unknown[] => {
      const out = [...stored];
      for (const deltaItem of delta) {
        const key = plainKeyOf(field, deltaItem);
        if (key === null) continue;
        assertDeltaMarkers(deltaItem, `${field} value "${key}"`);
        const isDelete = !!deltaItem && typeof deltaItem === 'object'
          && ((deltaItem as Record<string, unknown>).remove === true || (deltaItem as Record<string, unknown>).action === 'delete');
        const at = out.findIndex((v) => plainKeyOf(field, v) === key);
        if (isDelete) {
          if (at < 0) {
            throw new Error(
              `Refusing to delete ${field} value "${key}": the list does not hold it. `
              + (out.length ? `It holds: ${out.map((v) => `"${plainKeyOf(field, v)}"`).join(', ')}.` : 'The list is empty.'),
            );
          }
          out.splice(at, 1);
          continue;
        }
        if (at >= 0) {
          // Held already: restating a value never loses or duplicates it. A
          // boundary restated with a description takes it, whichever form it
          // is stored in; one that states nothing more stays as it is.
          if (field !== 'boundaries' || !isTextEntry(field, deltaItem)) continue;
          const held = isPlainValue(out[at]) ? { name: String(out[at]) } : (out[at] as Record<string, unknown>);
          const { action, remove, ...stated } = deltaItem as Record<string, unknown>;
          const next = withUnset({ ...held, ...stated }, deltaItem);
          if (!isPlainValue(out[at]) || Object.keys(next).length > 1) out[at] = next;
          continue;
        }
        // An entry written as an object that says no more than its text, beside
        // entries that are all text, is stored as text, the form its siblings
        // take — never the one object in a list of strings. Anywhere else it
        // stays as written.
        if (isValueMarker(deltaItem)) out.push((deltaItem as Record<string, unknown>).value);
        else if (isTextEntry(field, deltaItem)) {
          const { action, remove, unset, ...stated } = deltaItem as Record<string, unknown>;
          const written = field === 'globalRequirements' ? { description: stated.description } : stated;
          const textOnly = stored.length > 0 && stored.every(isPlainValue) && Object.keys(written).length === 1;
          out.push(textOnly ? key : written);
        } else out.push(deltaItem);
      }
      return out;
    };

    /**
     * A list the delta restates with EXACTLY its stored elements — the same
     * identities, none added, none removed, no marker — in another order takes
     * the delta's order. Under upsert a restated element merges in place, so a
     * reorder used to be a silent no-op answered "the delta matches what is
     * stored"; the order of requirements, boundaries or reaches is design
     * (priority, reading order), and a delta that states one is an edit. An
     * element the delta adds still appends: the order follows the delta only
     * when the delta names the whole list.
     */
    const inDeltaOrder = (field: string, stored: unknown[], delta: unknown[], merged: unknown[]): unknown[] => {
      if (field === 'guards') return guardsInDeltaOrder(stored, delta, merged);
      if (delta.length < 2 || delta.length !== stored.length || merged.length !== stored.length) return merged;
      if (delta.some(carriesEditMarker)) return merged;
      const plain = [...stored, ...delta].every((v) => isPlainValue(v) || isTextEntry(field, v));
      const keyOf = (v: unknown): string | null => (plain ? plainKeyOf(field, v) : identityKeyOf(field, v));
      const order = delta.map(keyOf);
      if (order.some((k) => k === null) || new Set(order).size !== order.length) return merged;
      const byKey = new Map(merged.map((m) => [keyOf(m), m] as const));
      if (byKey.size !== merged.length || !order.every((k) => byKey.has(k))) return merged;
      return order.map((k) => byKey.get(k));
    };

    /**
     * A Portal's guards are an ORDERED pipeline: which guard rejects first
     * decides the failure a client sees, so a delta never places a guard
     * silently. A delta restating every stored guard (with or without new
     * ones) sets the pipeline to its order exactly, each new guard where it
     * places it (stored [A, B] with [B, A, C] gives [B, A, C]). One restating
     * only some stored guards is accepted when it keeps their stored relative
     * order and lists every new guard after them: the new guards append. Any
     * other partial delta is refused, never a silent no-op. A delete marker
     * places nothing: its guard leaves, and the rest is judged without it.
     */
    const guardsInDeltaOrder = (stored: unknown[], delta: unknown[], merged: unknown[]): unknown[] => {
      const keyOf = (v: unknown): string | null => identityKeyOf('guards', v);
      const isDelete = (v: unknown): boolean => {
        const o = v as { remove?: unknown; action?: unknown } | null;
        return !!o && typeof o === 'object' && (o.remove === true || o.action === 'delete');
      };
      const deleted = new Set(delta.filter(isDelete).map(keyOf));
      const order = delta.filter((d) => !isDelete(d)).map(keyOf);
      if (order.some((k) => k === null) || new Set(order).size !== order.length) return merged;
      const kept = stored.map(keyOf).filter((k) => !deleted.has(k));
      const byKey = new Map(merged.map((m) => [keyOf(m), m] as const));
      // The whole pipeline restated: the delta's order is the pipeline's.
      if (kept.every((k) => order.includes(k)) && byKey.size === order.length && order.every((k) => byKey.has(k))) {
        return order.map((k) => byKey.get(k));
      }
      // A partial delta: its restated guards in their stored relative order, every new guard after them.
      const restated = order.filter((k) => kept.includes(k));
      const firstNew = order.findIndex((k) => !kept.includes(k));
      const newAfter = firstNew === -1 || order.slice(firstNew).every((k) => !kept.includes(k));
      const keepsOrder = restated.every((k, i) => i === 0 || kept.indexOf(restated[i - 1]) < kept.indexOf(k));
      if (newAfter && keepsOrder) return merged;
      throw new Error(
        `Refusing the guards delta: it restates only some of the stored guards (${kept.join(', ')}) and `
        + `${keepsOrder ? 'places a new guard before or between them' : 'lists them out of their stored order'} (${order.join(', ')}) — `
        + 'restate the whole guards list to place or reorder guards.',
      );
    };

    /**
     * Refuse an add or delete marker in a list that would be REPLACED by the
     * delta, because its elements and the delta's cannot be matched: the marker
     * would be stripped, the element it names kept, and every element the delta
     * does not name lost, under a report of success.
     */
    const assertNoLostMarker = (field: string, stored: unknown[], delta: unknown[]): void => {
      const marked = delta.find(carriesEditMarker);
      if (marked === undefined) return;
      const textList = stored.length > 0 && stored.every(isPlainValue);
      throw new Error(
        `Refusing the ${field} delta: ${JSON.stringify(marked)} names no entry of this list by a key it is matched by. `
        + (textList
          ? `The list holds plain values: remove one with { value: "<entry>", action: "delete" }. It holds: ${stored.map((v) => `"${String(v)}"`).join(', ')}.`
          : 'Its entries carry no identity a delta can address: restate the whole list as it should be, without a marker.'),
      );
    };

    /** Keys whose merge the enclosing level performs itself, so the generic one must not. */
    const NO_NESTED_MERGE: ReadonlySet<string> = new Set(['ext', 'narrative', 'unset']);

    /**
     * One element merged over its stored counterpart, with the identity promise
     * held one level DOWN.
     *
     * Arrays upsert by identity — that is the documented contract, and it was
     * true only of a spec's own top-level fields. An array INSIDE an element
     * fell to the shallow spread: a delta naming ONE of a method's `params`
     * replaced the whole list and silently deleted the rest, and a delta
     * retargeting ONE of a try step's `catches` dropped every other clause.
     * The same data loss the top level was fixed for, one level down, with the
     * tool still promising otherwise.
     */
    const mergeElement = (existing: any, deltaItem: any): any => {
      const out: Record<string, any> = { ...existing, ...deltaItem };
      if (!existing || typeof existing !== 'object' || !deltaItem || typeof deltaItem !== 'object') return out;
      for (const [key, value] of Object.entries(deltaItem as Record<string, unknown>)) {
        if (NO_NESTED_MERGE.has(key) || !Array.isArray(value) || value.length === 0) continue;
        const before = (existing as Record<string, unknown>)[key];
        if (before !== undefined && !Array.isArray(before)) continue;
        // An absent stored array still merges, into nothing: that is what keeps
        // a delete marker addressed at an empty collection a refusal rather than
        // a marker the writer strips while reporting success.
        const stored = Array.isArray(before) ? before : [];
        if (isPlainValueList(key, stored, value)) {
          out[key] = inDeltaOrder(key, stored, value, mergePlainValues(key, stored, value));
          continue;
        }
        if (!isIdentifiedArray(key, stored, value)) {
          assertNoLostMarker(key, stored, value);
          continue;
        }
        out[key] = inDeltaOrder(key, stored, value, mergeIdentifiedArray(key, stored, value));
      }
      return out;
    };

    /**
     * A `*Label` in a step delta RETARGETS the numeric jump it twins.
     *
     * The stored narrative keeps plain numbers, so a delta that repointed a
     * jump symbolically merged its label onto the OLD number and label
     * resolution then saw both and refused the write as a contradiction
     * ("sets both onFalseStep=2 and onFalseLabel=... — they disagree"). In a
     * delta the number is what is stored and the label is the new intent, so
     * the stored twin gives way. A delta that sets BOTH itself is a genuine
     * contradiction and is still refused.
     */
    const retargetByLabel = (merged: any, deltaStep: any): any => {
      const out = { ...merged };
      for (const [stepField, labelField] of Object.entries(STEP_LABEL_TWINS)) {
        if (deltaStep?.[labelField] !== undefined && deltaStep?.[stepField] === undefined) delete out[stepField];
      }
      for (const key of ['cases', 'catches'] as const) {
        const deltaEntries = deltaStep?.[key];
        if (!Array.isArray(deltaEntries) || !Array.isArray(out[key])) continue;
        const retargeted = new Set(
          deltaEntries
            .filter((e: any) => e?.label !== undefined && e?.step === undefined)
            .map((e: any) => identityKeyOf(key, e))
            .filter((k): k is string => k !== null),
        );
        if (!retargeted.size) continue;
        out[key] = out[key].map((e: any) => {
          const k = identityKeyOf(key, e);
          if (k === null || !retargeted.has(k)) return e;
          const { step, ...rest } = e;
          return rest;
        });
      }
      return out;
    };

    /**
     * A step whose `type` changed is REBUILT for its new type: every field the
     * new type cannot carry is dropped, and the human's own content — the
     * description, the label other steps address it by — is kept.
     *
     * A delta that retypes AND sets a field the new type cannot carry is
     * refused rather than quietly stripped: dropping a stored leftover is
     * cleaning up after the old type, dropping what the caller just wrote is
     * ignoring them.
     */
    const rebuildOnRetype = (stored: any, deltaStep: any, merged: any, methodName: string): any => {
      const newType = merged?.type;
      if (typeof newType !== 'string' || stored?.type === newType) return merged;
      if (!Object.prototype.hasOwnProperty.call(STEP_TYPE_FIELDS, newType)) return merged; // unknown type: the schema names it
      const allowed = stepFieldsFor(newType);
      const stated = Object.keys(deltaStep).filter(
        (k) => k !== 'type' && deltaStep[k] !== undefined && !allowed.has(k),
      );
      if (stated.length) {
        throw new Error(
          `Refusing to retype narrative step ${stored.stepNumber} of "${methodName}" from "${stored.type}" to `
          + `"${newType}": the same delta sets ${stated.map((f) => `"${f}"`).join(', ')}, which a ${newType} step `
          + 'cannot carry. Drop those keys, or retype to a step type that carries them.',
        );
      }
      const out: Record<string, any> = {};
      const dropped: string[] = [];
      for (const [key, value] of Object.entries(merged as Record<string, unknown>)) {
        if (allowed.has(key)) out[key] = value;
        else dropped.push(key);
      }
      if (dropped.length) {
        notices.push(
          `Narrative step ${stored.stepNumber} of "${methodName}" was retyped ${stored.type} -> ${newType}: `
          + `${dropped.join(', ')} dropped — a ${newType} step cannot carry `
          + `${dropped.length === 1 ? 'it' : 'them'}. Its description and label are kept.`,
        );
      }
      return out;
    };

    /**
     * An in-place step edit that changes the description keeps every other field
     * the stored step held and the delta did not restate: a step delta merges
     * into the step that holds its number, so a restatement that moves content
     * between numbers would otherwise keep a field written for different
     * content, silently. The kept fields are named so the author can check them.
     */
    const noteKeptFields = (stored: any, deltaStep: any, merged: any, methodName: string): void => {
      if (typeof deltaStep.description !== 'string' || deltaStep.description === stored.description) return;
      if (merged?.type !== stored?.type) return; // a retype names what it dropped
      const unset = new Set(Array.isArray(deltaStep.unset) ? deltaStep.unset : []);
      const kept = Object.keys(stored).filter((key) =>
        !['stepNumber', 'type', 'label', 'description'].includes(key)
        && Object.prototype.hasOwnProperty.call(merged, key)
        && stored[key] !== undefined && stored[key] !== null
        && !(Array.isArray(stored[key]) && stored[key].length === 0)
        && deltaStep[key] === undefined && !unset.has(key));
      if (kept.length === 0) return;
      notices.push(
        `Narrative step ${stored.stepNumber} of "${methodName}" was edited in place: its description changed, and it kept `
        + `${kept.join(', ')} from the stored step because the delta did not restate ${kept.length === 1 ? 'it' : 'them'}. `
        + 'A step delta merges into the step that holds its number — if the content moved, restate or unset what no longer fits.',
      );
    };

    const mergeNarrative = (methodName: string, existingSteps: any[], deltaSteps: any[]): any[] => {
      let steps = [...existingSteps];
      const sortedDeltas = [...deltaSteps].sort((a, b) => a.stepNumber - b.stepNumber);
      for (const deltaStep of sortedDeltas) {
        const stepNum = deltaStep.stepNumber;

        // The markers a STEP delta may carry. The keyed arrays have refused a
        // malformed marker since the intent guards went in; narrative steps,
        // which carry two more verbs than any of them, were skipped. `remove:
        // "true"`, `action: "remove"` and a `captureJumps` on anything but an
        // insert all match no branch, are stripped on write, and leave the
        // caller told a step was removed or captured over a narrative left
        // exactly as it was.
        if (typeof stepNum !== 'number') {
          throw new Error(
            `Refusing to update the narrative of "${methodName}": a step delta must carry the "stepNumber" `
            + `it addresses, got ${JSON.stringify(stepNum ?? null)}.`,
          );
        }
        if ('remove' in deltaStep && typeof deltaStep.remove !== 'boolean') {
          throw new Error(
            `Refusing to update narrative step ${stepNum} of "${methodName}": "remove" must be the boolean true, `
            + `got ${JSON.stringify(deltaStep.remove)}. A non-boolean is ignored, which would leave the step in `
            + 'place while reporting success.',
          );
        }
        if ('action' in deltaStep && deltaStep.action !== 'insert' && deltaStep.action !== 'delete') {
          throw new Error(
            `Refusing to update narrative step ${stepNum} of "${methodName}": unknown action `
            + `${JSON.stringify(deltaStep.action)} — expected "insert" or "delete", or no action at all to edit the `
            + 'step in place. An unknown verb is ignored, which would report success for an edit never made.',
          );
        }
        if ('captureJumps' in deltaStep && deltaStep.action !== 'insert') {
          throw new Error(
            `Refusing to update narrative step ${stepNum} of "${methodName}": "captureJumps" only means anything on `
            + 'an inserted step — it decides whether jumps aimed at that number follow the shifted original or land '
            + 'on the new step. On any other delta it is ignored.',
          );
        }

        if (deltaStep.action === 'delete' || deltaStep.remove === true) {
          const idx = steps.findIndex(s => s.stepNumber === stepNum);
          if (idx !== -1) {
            const victim = steps[idx];

            // IDENTITY guard. Step deltas apply in ascending order against the
            // numbering earlier entries of the same delta left behind, so a
            // delete written for step 7 after a delete of step 3 addresses what
            // used to be step 8. A delete may restate the step's label or
            // description; restated, it must match, which is the only way that
            // slip is ever noticed. Both were ignored outright before.
            for (const field of ['label', 'description'] as const) {
              if (deltaStep[field] === undefined) continue;
              if (victim[field] !== deltaStep[field]) {
                throw new Error(
                  `Refusing to delete narrative step ${stepNum}: the delta states ${field} `
                  + `${JSON.stringify(deltaStep[field])}, but step ${stepNum} holds `
                  + `${JSON.stringify(victim[field] ?? null)}. Step deltas apply in ascending order against the `
                  + 'numbering earlier entries of the same delta left behind, so a later delete can address a '
                  + 'step that has already moved.',
                );
              }
            }

            // REGION guard. A loop, try or parallel header owns the steps
            // between it and its endStep. Deleting the header alone left that
            // body standing with nothing looping, guarding or forking it — a
            // narrative that still validates and no longer means what it says,
            // reported as a clean one-step delete.
            if (typeof victim.endStep === 'number') {
              const body = steps.filter(s => s.stepNumber > stepNum && s.stepNumber <= victim.endStep);
              if (body.length) {
                const span = body.length === 1
                  ? `step ${body[0].stepNumber}`
                  : `steps ${body[0].stepNumber}-${body[body.length - 1].stepNumber}`;
                throw new Error(
                  `Cannot delete narrative step ${stepNum}: it is a ${victim.type} header and ${span} `
                  + `${body.length === 1 ? 'is' : 'are'} still its body. Deleting it would leave them in place `
                  + `with no ${victim.type} around them — a change of meaning nothing later reports. Dissolve the `
                  + `region first: retype step ${stepNum} to a type that carries no region (the region fields are `
                  + 'dropped and reported), then delete it.',
                );
              }
            }

            const referrers = steps
              .filter(s => s.stepNumber !== stepNum)
              .map(s => ({ n: s.stepNumber, refs: jumpRefsTo(s, stepNum) }))
              .filter(r => r.refs.length > 0);
            if (referrers.length) {
              throw new Error(
                `Cannot delete narrative step ${stepNum}: it is a jump target of step(s) `
                + referrers.map(r => `${r.n} (${r.refs.join(', ')})`).join(', ')
                + '. Retarget or delete the referring steps first.',
              );
            }
            steps.splice(idx, 1);
            steps = steps.map(s => relocateJumps(
              s.stepNumber > stepNum ? { ...s, stepNumber: s.stepNumber - 1 } : s,
              stepNum,
              -1,
            ));
          } else {
            // A delete that addressed nothing was a silent no-op: the marker is
            // stripped on write and the caller is told the update succeeded. A
            // keyed array has refused this since the intent guards went in; a
            // narrative step, which is the collection whose numbering MOVES
            // under the delta, did not.
            const present = steps.length
              ? ` — it has steps ${steps[0].stepNumber}-${steps[steps.length - 1].stepNumber}`
              : ' — it has no steps';
            throw new Error(
              `Refusing to delete narrative step ${stepNum}: this narrative has no step ${stepNum}${present}. `
              + 'Step deltas apply in ascending order against the numbering earlier entries of the same delta '
              + 'left behind, so a later delete can address a step that has already moved.',
            );
          }
        } else if (deltaStep.action === 'insert') {
          // The inserted step's own jump fields are taken as-is: they refer
          // to the POST-insert numbering the author is creating. Existing
          // jumps AT the insertion point follow their old referent to N+1 by
          // default (assembler-style relocation) — captureJumps: true keeps
          // them on N so they hit the inserted step first.
          const capture = deltaStep.captureJumps === true;
          if (!capture) {
            const incoming = steps
              .map(s => ({ n: s.stepNumber, refs: jumpRefsTo(s, stepNum) }))
              .filter(r => r.refs.length > 0);
            if (incoming.length) {
              notices.push(
                `Inserted step ${stepNum} was a jump target: `
                + incoming.map(r => `step ${r.n} (${r.refs.join(', ')})`).join(', ')
                + ` now target the shifted original step ${stepNum + 1} and BYPASS the inserted step — it is only reached by fall-through.`
                + ` If those jumps should hit the new step first, insert with "captureJumps": true or retarget them.`,
              );
            }
          }
          steps = steps.map(s => relocateJumps(
            s.stepNumber >= stepNum ? { ...s, stepNumber: s.stepNumber + 1 } : s,
            stepNum,
            1,
            capture,
          ));
          const { action, remove, captureJumps, ...cleanStep } = deltaStep;
          steps.push(withUnset(pinDeltaJumps(cleanStep), deltaStep));
        } else {
          const idx = steps.findIndex(s => s.stepNumber === stepNum);
          if (idx !== -1) {
            const { action, remove, ...rawStep } = deltaStep;
            const stored = steps[idx];
            const cleanStep = pinDeltaJumps(rawStep, stored[DELTA_JUMP_PINS]);
            const merged = withUnset(retargetByLabel(mergeElement(stored, cleanStep), cleanStep), deltaStep);
            // A rebuild copies only the fields the new type carries, so the pins ride over explicitly.
            const rebuilt = rebuildOnRetype(stored, rawStep, merged, methodName);
            noteKeptFields(stored, rawStep, rebuilt, methodName);
            rebuilt[DELTA_JUMP_PINS] = cleanStep[DELTA_JUMP_PINS];
            steps[idx] = rebuilt;
          } else {
            const { action, remove, ...cleanStep } = deltaStep;
            steps.push(withUnset(pinDeltaJumps(cleanStep), deltaStep));
          }
        }
      }
      return steps.map(unpinned).sort((a, b) => a.stepNumber - b.stepNumber);
    };

    /**
     * Opaque `ext` maps key-merge at EVERY level. Spec-level ext already does
     * (mergeDelta's object recursion); a METHOD-level ext delta went through
     * the shallow method spread instead, clobbering the whole map. This mirrors
     * mergeDelta's semantics for a plain data map — delta keys win, absent keys
     * survive, nested objects merge, arrays replace, null/undefined skipped —
     * without mergeDelta's named-key special cases (ext content is opaque; a
     * pack key spelled "methods" must never trigger the methods merge).
     */
    const isPlainObject = (v: unknown): v is Record<string, unknown> =>
      typeof v === 'object' && v !== null && !Array.isArray(v);
    const mergeExt = (existing: any, delta: any): any => {
      if (!isPlainObject(existing) || !isPlainObject(delta)) return delta ?? existing;
      const res: Record<string, unknown> = { ...existing };
      for (const [key, value] of Object.entries(delta)) {
        if (value === undefined || value === null) continue;
        res[key] = isPlainObject(value) && isPlainObject(res[key]) ? mergeExt(res[key], value) : value;
      }
      return res;
    };

    const mergeMethods = (existingMethods: any[], deltaMethods: any[]): any[] => {
      const merged = [...existingMethods];
      for (const deltaMethod of deltaMethods) {
        assertDeltaMarkers(deltaMethod, `method "${deltaMethod?.name}"`);
        const idx = merged.findIndex(m => m.name === deltaMethod.name);
        if (idx !== -1) {
          if (deltaMethod.remove === true || deltaMethod.action === 'delete') {
            merged.splice(idx, 1);
          } else {
            const existingMethod = merged[idx];
            let narrative = existingMethod.narrative ? [...existingMethod.narrative] : [];
            if (deltaMethod.narrative !== undefined && deltaMethod.narrative !== null && !Array.isArray(deltaMethod.narrative)) {
              throw new Error(
                `Refusing to update implementation method "${String(deltaMethod.name)}": its "narrative" must be a list `
                + `of step deltas, got ${JSON.stringify(deltaMethod.narrative)}.`,
              );
            }
            if (Array.isArray(deltaMethod.narrative)) {
              // `[]` clears the list it names, at this level too: fed to the
              // step merge it means "upsert no steps", which left the narrative
              // in place and reported success for a write that did nothing.
              narrative = deltaMethod.narrative.length === 0
                ? []
                : mergeNarrative(String(deltaMethod.name), narrative, deltaMethod.narrative);
            }
            const { narrative: _, ...cleanMethod } = deltaMethod;
            merged[idx] = withUnset({
              ...mergeElement(existingMethod, cleanMethod),
              ...(deltaMethod.ext !== undefined ? { ext: mergeExt(existingMethod.ext, deltaMethod.ext) } : {}),
              narrative,
            }, deltaMethod);
          }
        } else {
          assertUnmatchedIsAnAddition(deltaMethod, deltaMethod.name, merged.map(m => m.name), 'method');
          merged.push(withUnset(newMethodOf(deltaMethod), deltaMethod));
        }
      }
      return merged;
    };

    /**
     * A method the delta ADDS, in the shape every stored method has.
     *
     * A stored implementation method always carries `narrative` (the schema
     * defaults it to []), and the write path reads it as a list before the
     * schema ever sees the spec. A new method the delta gave no narrative
     * reached that read as `undefined` and the write died with a raw TypeError.
     * Absent means what the schema already says it means — no steps, an
     * intent-level method — so it is filled in as []. A narrative that is
     * present but not a list is a mistake, not an omission, and is refused by
     * name.
     */
    const newMethodOf = (deltaMethod: any): any => {
      if (kind !== 'implementation') return deltaMethod;
      if (deltaMethod.narrative === undefined || deltaMethod.narrative === null) return { ...deltaMethod, narrative: [] };
      if (!Array.isArray(deltaMethod.narrative)) {
        throw new Error(
          `Refusing to add implementation method "${String(deltaMethod.name)}": its "narrative" must be a list of steps, `
          + `got ${JSON.stringify(deltaMethod.narrative)}. Leave it out (or pass []) for an intent-level method.`,
        );
      }
      return deltaMethod;
    };

    const mergeNamedArray = (existing: any[], delta: any[]): any[] => {
      const merged = [...existing];
      for (const deltaItem of delta) {
        assertDeltaMarkers(deltaItem, `entry "${deltaItem?.name}"`);
        const idx = merged.findIndex(item => item.name === deltaItem.name);
        if (idx !== -1) {
          if (deltaItem.remove === true || deltaItem.action === 'delete') {
            merged.splice(idx, 1);
          } else {
            // Nested identity-keyed arrays upsert through mergeElement: an
            // interface method's findings by code and its params by name, like
            // lint.allow one level up. An empty list still clears outright.
            merged[idx] = withUnset({
              ...mergeElement(merged[idx], deltaItem),
              ...(deltaItem.ext !== undefined ? { ext: mergeExt(merged[idx].ext, deltaItem.ext) } : {}),
            }, deltaItem);
          }
        } else {
          assertUnmatchedIsAnAddition(deltaItem, deltaItem.name, merged.map(i => i.name), 'entry');
          merged.push(withUnset(deltaItem, deltaItem));
        }
      }
      return merged;
    };

    // Upsert-by-key for arrays whose elements have no `name`/`id`: dispatch
    // bindings key on capability, lifecycle entrypoints on phase+component+
    // method. Without this they fell to the wholesale-replace branch and a
    // one-entry delta silently erased the rest of the table.
    const mergeKeyedArray = (existing: any[], delta: any[], keyOf: (item: any) => string): any[] => {
      const merged = [...existing];
      for (const deltaItem of delta) {
        assertDeltaMarkers(deltaItem, `entry "${keyOf(deltaItem)}"`);
        const idx = merged.findIndex(item => keyOf(item) === keyOf(deltaItem));
        if (idx !== -1) {
          if (deltaItem.remove === true || deltaItem.action === 'delete') {
            merged.splice(idx, 1);
          } else {
            merged[idx] = withUnset(mergeElement(merged[idx], deltaItem), deltaItem);
          }
        } else {
          assertUnmatchedIsAnAddition(deltaItem, keyOf(deltaItem), merged.map(keyOf), 'entry');
          merged.push(withUnset(deltaItem, deltaItem));
        }
      }
      return merged.map(({ action, remove, ...item }) => item);
    };

    const mergePublicInterfaces = (existing: any[], delta: any[]): any[] => {
      const merged = [...existing];
      for (const deltaItem of delta) {
        // Bound: component + interface; not yet bound: type + details (publicInterfaceKey).
        const piKey = (i: any): string => String(identityKeyOf('publicInterfaces', i));
        assertDeltaMarkers(deltaItem, `publicInterface "${piKey(deltaItem)}"`);
        const key = identityKeyOf('publicInterfaces', deltaItem);
        const idx = key === null ? -1 : merged.findIndex(item => identityKeyOf('publicInterfaces', item) === key);
        if (idx !== -1) {
          if (deltaItem.remove === true || deltaItem.action === 'delete') {
            merged.splice(idx, 1);
          } else {
            merged[idx] = withUnset(mergeElement(merged[idx], deltaItem), deltaItem);
          }
        } else {
          assertUnmatchedIsAnAddition(deltaItem, piKey(deltaItem), merged.map(piKey), 'publicInterface');
          merged.push(withUnset(deltaItem, deltaItem));
        }
      }
      return merged;
    };

    /** Upsert an array whose elements carry an identity, honouring delete markers. */
    const mergeIdentifiedArray = (field: string, existing: any[], delta: any[]): any[] => {
      const merged = [...existing];
      for (const deltaItem of delta) {
        const key = identityKeyOf(field, deltaItem);
        // An element with no resolvable identity cannot be addressed; fall back to
        // appending it rather than guessing which existing entry it replaces.
        const idx = key === null
          ? -1
          : merged.findIndex((item) => identityKeyOf(field, item) === key);
        assertDeltaMarkers(deltaItem, `${field} entry "${String(key)}"`);
        const isDelete = deltaItem?.remove === true || deltaItem?.action === 'delete';
        if (idx !== -1) {
          if (isDelete) merged.splice(idx, 1);
          else merged[idx] = withUnset(mergeElement(merged[idx], deltaItem), deltaItem);
        } else {
          // An element with no resolvable identity cannot near-miss anything;
          // only the phantom-delete guard is meaningful for it.
          if (key !== null) {
            assertUnmatchedIsAnAddition(
              deltaItem, key, merged.map((i) => identityKeyOf(field, i)).filter((k) => k !== null), field,
            );
          } else if (isDelete) {
            throw new Error(`Refusing to delete a ${field} entry with no resolvable identity.`);
          }
          merged.push(withUnset(deltaItem, deltaItem));
        }
      }
      return merged.map((item) =>
        (item && typeof item === 'object' ? (({ action, remove, ...rest }) => rest)(item) : item));
    };

    /** True when every element of both sides can be addressed by identity. */
    const isIdentifiedArray = (field: string, a: unknown[], b: unknown[]): boolean =>
      a.every((i) => identityKeyOf(field, i) !== null) && b.every((i) => identityKeyOf(field, i) !== null);

    const mergeDelta = (existing: any, delta2: any): any => {
      const res = { ...existing };
      for (const [key, value] of Object.entries(delta2)) {
        // `unset` is the verb, never a field — at this level as at the top.
        if (key === 'unset') continue;
        if (value === undefined || value === null) {
          continue;
        }
        // `[]` clears the list it names — every list, the keyed ones the
        // branches below upsert into included; under upsert an empty list
        // would otherwise mean "change nothing", and the delta's one honest way
        // to say "none" (`publicInterfaces: []`) would be silently ignored.
        if (Array.isArray(value) && value.length === 0) {
          res[key] = [];
          continue;
        }
        if (key === 'methods' && Array.isArray(value) && Array.isArray(existing.methods)) {
          if (kind === 'implementation') {
            res.methods = inDeltaOrder(key, existing.methods, value, mergeMethods(existing.methods, value));
          } else {
            res.methods = inDeltaOrder(key, existing.methods, value, mergeNamedArray(existing.methods, value));
          }
        } else if (key === 'fields' && Array.isArray(value) && Array.isArray(existing.fields)) {
          res.fields = inDeltaOrder(key, existing.fields, value, mergeNamedArray(existing.fields, value));
        } else if (key === 'publicInterfaces' && Array.isArray(value) && Array.isArray(existing.publicInterfaces)) {
          res.publicInterfaces = inDeltaOrder(key, existing.publicInterfaces, value, mergePublicInterfaces(existing.publicInterfaces, value));
        } else if (key === 'dispatch' && Array.isArray(value) && Array.isArray(existing.dispatch)) {
          res.dispatch = inDeltaOrder(key, existing.dispatch, value, mergeKeyedArray(existing.dispatch, value, b => String(b?.capability)));
        } else if (key === 'lifecycle' && Array.isArray(value) && Array.isArray(existing.lifecycle)) {
          res.lifecycle = inDeltaOrder(key, existing.lifecycle, value, mergeKeyedArray(existing.lifecycle, value, le => `${le?.phase} ${le?.component} ${le?.method}`));
        } else if (kind === 'implementation' && delta2 === qualifiedDelta && REPLACED_LINKAGE_LISTS.has(key)
                   && Array.isArray(value) && !value.some(isValueMarker)) {
          // Code linkage stated whole (REPLACED_LINKAGE_LISTS): the list as
          // restated REPLACES the stored one; a removal marker still merges.
          res[key] = value;
        } else if (Array.isArray(value) && isPlainValueList(key, existing[key], value)) {
          // A list of plain values merges: values appended when absent, a marked
          // value removed, nothing the delta did not name lost.
          res[key] = inDeltaOrder(key, existing[key] ?? [], value, mergePlainValues(key, existing[key] ?? [], value));
        } else if (Array.isArray(value) && value.length > 0 && (existing[key] === undefined || Array.isArray(existing[key]))
                   && isIdentifiedArray(key, existing[key] ?? [], value)) {
          // Every other array whose elements carry an identity: upsert by it and
          // honour delete markers, instead of replacing the list wholesale and
          // silently dropping whatever the delta did not mention. An absent list
          // merges as an empty one, so a delete addressed at nothing is refused
          // rather than stored as the element it names.
          res[key] = inDeltaOrder(key, existing[key] ?? [], value, mergeIdentifiedArray(key, existing[key] ?? [], value));
        } else if (Array.isArray(value)) {
          assertNoLostMarker(key, Array.isArray(existing[key]) ? existing[key] : [], value);
          // No per-element identity (a list of plain strings), or an explicitly
          // EMPTY array. Empty stays a wholesale clear on purpose: under upsert
          // semantics it would otherwise mean "change nothing", leaving no way to
          // empty a keyed list short of enumerating a delete per key.
          res[key] = value;
        } else if (typeof value === 'object' && typeof existing[key] === 'object' && existing[key] !== null) {
          res[key] = mergeDelta(existing[key], value);
        } else {
          res[key] = value;
        }
      }
      return withUnset(res, delta2);
    };

    // Callers write DELTAS with LOCAL names (the natural form inside a
    // namespace) while the loaded spec is fully qualified. Qualify the
    // delta's id-bearing references BEFORE the merge, exactly as the loader
    // would have — never after, because post-merge a bare id is ambiguous
    // (a loaded root-level ref and a delta-local ref read identically).
    // Only fields PRESENT in the delta are touched, so nothing new is merged.
    const qualifyDeltaRefs = (d: Record<string, any>): Record<string, any> => {
      if (kind === 'system') return d;
      const prefix = this.writePrefixFor(id);
      const q = (ref: unknown): unknown =>
        typeof ref === 'string' ? this.bindReference(prefix, ref) : ref;
      const qualifyListItem = (item: unknown): unknown =>
        (item && typeof item === 'object' && typeof (item as Record<string, unknown>).value === 'string'
          ? { ...(item as Record<string, unknown>), value: q((item as Record<string, unknown>).value) }
          : q(item));
      const out: Record<string, any> = { ...d };
      switch (kind) {
        case 'subsystem': {
          if (Array.isArray(out.publicInterfaces)) {
            out.publicInterfaces = out.publicInterfaces.map((pi: any) => ({
              ...pi,
              ...(typeof pi?.component === 'string' ? { component: q(pi.component) } : {}),
              ...(typeof pi?.interface === 'string' ? { interface: q(pi.interface) } : {}),
              ...(typeof pi?.typeDef === 'string' ? { typeDef: q(pi.typeDef) } : {}),
              ...(typeof pi?.from === 'string' ? { from: q(pi.from) } : {}),
              ...(Array.isArray(pi?.consumers) ? { consumers: pi.consumers.map(q) } : {}),
            }));
          }
          if (Array.isArray(out.lifecycle)) {
            out.lifecycle = out.lifecycle.map((le: any) =>
              (typeof le?.component === 'string' ? { ...le, component: q(le.component) } : le));
          }
          break;
        }
        case 'component':
          if (typeof out.subsystem === 'string') out.subsystem = q(out.subsystem);
          // A removal marker names the reference as its `value`: qualified the same way.
          if (Array.isArray(out.owns)) out.owns = out.owns.map(qualifyListItem);
          if (Array.isArray(out.dependsOn)) out.dependsOn = out.dependsOn.map(qualifyListItem);
          if (Array.isArray(out.dispatch)) {
            out.dispatch = out.dispatch.map((b: any) =>
              (typeof b?.component === 'string' ? { ...b, component: q(b.component) } : b));
          }
          break;
        case 'interface':
          if (typeof out.component === 'string') out.component = q(out.component);
          // A local implements entry binds like a dependsOn; an alias::name entry stays as written.
          if (typeof out.implements === 'string') out.implements = hasQualifier(out.implements) ? out.implements : q(out.implements);
          if (Array.isArray(out.implements)) out.implements = out.implements.map((e: unknown) => (typeof e === 'string' && !hasQualifier(e) ? q(e) : e));
          break;
        case 'implementation':
          if (typeof out.contract === 'string') out.contract = q(out.contract);
          if (Array.isArray(out.methods)) {
            out.methods = out.methods.map((m: any) =>
              (Array.isArray(m?.narrative)
                ? {
                  ...m,
                  narrative: m.narrative.map((s: any) =>
                    (typeof s?.targetComponent === 'string' ? { ...s, targetComponent: q(s.targetComponent) } : s)),
                }
                : m));
          }
          break;
        case 'type':
          if (typeof out.subsystem === 'string') out.subsystem = q(out.subsystem);
          if (typeof out.group === 'string') out.group = q(out.group);
          break;
      }
      return out;
    };

    // `unset` REMOVES optional fields, and is not itself a spec field.
    //
    // Without it an optional scalar could be set but never cleared: null and
    // undefined are skipped by the merge (so a caller passing them for "no change"
    // is not punished), and the only workaround — writing "" — leaves the field
    // PRESENT and empty, which is a different, usually wrong spec (a Portal with
    // basePath: "" or a component with variant: "" is not the same as one without).
    // Explicit rather than overloading null: a destructive meaning must be asked
    // for, never inferred from an absent value.
    //
    // Unsetting a REQUIRED field is not special-cased — schema validation refuses
    // the write and names the field, which is the honest failure.
    const unsetFields: string[] = Array.isArray((delta as Record<string, unknown>).unset)
      ? ((delta as Record<string, unknown>).unset as unknown[]).filter((f): f is string => typeof f === 'string')
      : [];
    // A field an element leaves out — or passes as null/undefined — is NOT
    // there to merge, at every depth, exactly as at the top level (F88). The
    // element merge is a shallow spread, so a key present with no value
    // overwrote the stored one: `{ name: 'run', params: undefined }` from an
    // in-process caller erased the method's params, and `catches: null` on a
    // step was refused by the schema instead of being the "no change" the
    // tool promises. Only `[]` or an `unset` clears a stored value.
    const { unset: _unset, ...mergeableDelta } = withoutAbsentFields(delta) as Record<string, unknown>;

    // The stored spec as it was BEFORE the merge. The merge shares nested
    // objects with it wherever the delta did not reach, so label resolution —
    // which edits steps in place — would otherwise edit the "before" too and
    // the comparison below would see no difference where there was one.
    const storedBefore = JSON.parse(JSON.stringify(result));

    // The delta with its references already resolved into the namespace the
    // spec is stored in — the only form whose values can be compared with what
    // the write persisted, since an unqualified id is rewritten on the way in.
    const qualifiedDelta = qualifyDeltaRefs(mergeableDelta);
    const mergedResult = mergeDelta(result, qualifiedDelta);
    for (const field of unsetFields) delete mergedResult[field];
    // Every type position the merged spec holds, canonical — so a delta writing
    // an alias of what is stored changes nothing, and the texts below are
    // derived from canonical types. A position that is not canonical stays as
    // written, for the caller's gate to judge.
    const respellings = this.canonicalizeMerged(kind, mergedResult);
    // A method's text is derived from its params on the write, never taken
    // from the delta. A sourced method is left as merged, so the caller's gate
    // sees a restatement the delta made (the writer drops it either way).
    deriveMergedTexts(kind, mergedResult);
    // A field the delta removed that the schema DEFAULTS (every top-level list
    // is one) is back at its default, which is what unsetting it means. Left
    // absent, the save path — which reads these lists before the schema runs —
    // threw a raw TypeError on it. Only absent keys are filled; nothing the
    // merge produced is replaced or stripped here.
    const withDefaults = deltaSchema.safeParse(mergedResult);
    if (withDefaults.success) {
      for (const [key, value] of Object.entries(withDefaults.data as Record<string, unknown>)) {
        if (!(key in mergedResult)) mergedResult[key] = value;
      }
    }

    // Symbolic step-label references resolve AFTER the merge, so a delta can
    // reference labels anchored on pre-existing steps. Unresolved references
    // abort the whole update — a dropped reference would silently become a
    // dangling numeric jump.
    if (kind === 'implementation' && Array.isArray(mergedResult.methods)) {
      const labelErrors: string[] = [];
      for (const m of mergedResult.methods) {
        if (m && Array.isArray(m.narrative)) labelErrors.push(...resolveNarrativeLabels(String(m.name), m.narrative));
      }
      if (labelErrors.length) {
        throw new Error(`Unresolved narrative label references — nothing was saved:\n- ${labelErrors.join('\n- ')}`);
      }
    }

    // What actually changed, judged on the form that would be PERSISTED: the
    // level schema strips whatever it does not know, so a delta key the writer
    // would drop cannot be counted as a change. The stored side goes through
    // the same schema, so the two are compared like for like. A merged spec
    // the schema refuses (unsetting a required field) is compared raw and left
    // to the save, which names the offending field — the honest failure.
    const canonical = (spec: unknown): Record<string, any> => {
      const parsed = deltaSchema.safeParse(spec);
      const value: Record<string, any> = { ...(parsed.success ? parsed.data : (spec as object)) } as Record<string, any>;
      delete value.updatedAt; // a stamp, not authored content
      return value;
    };
    const canonicalStored = canonical(storedBefore);
    const canonicalMerged = canonical(mergedResult);
    // Compared on the bound form, echoed as STORED: a reference the delta or
    // the file spells `alias::name` is reported as written, never as the
    // producer's internal id it binds to — which is not what reaches disk.
    const changes = this.echoAsAuthored(kind, id, mergeableDelta, specChanges(canonicalStored, canonicalMerged));
    // A reference the delta writes in another spelling of what the stored spec
    // already names (the public name for an internal id, `geo::distance` for
    // `geo::distance_portal`) binds to the same target, so the bound comparison
    // above sees nothing — but the TEXT is what the gate judges. It is a change.
    const referenceRespellings = this.referenceRespellingsOf(kind, id, mergeableDelta);
    for (const r of referenceRespellings) changes.push({ path: respelledField(kind, r.position), change: 'set', before: r.from, after: r.to });
    // Step 16: a key only the stored file holds that an `unset` names is what the author asked
    // for: a change, not a stripped key, and on its own enough to make the write (step 18).
    const leftovers = this.leftoverUnsets(kind, id, { ...mergeableDelta, unset: unsetFields });
    for (const key of leftovers) changes.push({ path: key.path, change: 'removed', before: summarizeValue(key.value) });

    // …and what the delta named that the write did NOT act on. The top-level
    // unknown-key refusal above cannot see one depth down, where the delta is
    // permissive by design, so a nested typo would merge, be stripped on write,
    // and never be mentioned. Named here instead of stripped in silence.
    const ineffective = ineffectiveDeltaPaths(
      { ...qualifiedDelta, ...(unsetFields.length ? { unset: unsetFields } : {}) },
      canonicalMerged,
      canonicalStored,
      respellings,
    ).filter((line) => !referenceRespellings.some((r) => line.startsWith(respelledField(kind, r.position)) && line.includes('already held')))
      .filter((line) => !leftovers.some((key) => line.startsWith(`${key.path} — `)));

    // A write that changes nothing writes NOTHING and says so. Re-stamping
    // updatedAt and answering "Successfully updated" is how a delta that
    // no-opped — a mistyped key, a marker the merge ignored — read as a
    // completed edit, sometimes for a whole session. A caller asking only what
    // the delta WOULD do is answered the same way: there is nothing it would do.
    if (changes.length === 0) {
      return {
        kind,
        findingsChecked: false,
        id,
        written: false,
        dryRun,
        changes,
        ineffective,
        notices: [...notices, ...omittedListNotices(kind, storedBefore, mergeableDelta)],
        warnings: [],
        respellings: [],
        testsToRevisit: [],
        summary: `No change to ${kind} "${id}" — the delta matches what is stored, so nothing ${dryRun ? 'would be' : 'was'} written.`,
      };
    }

    // What the write leaves behind that the author should hear of: a respelling
    // that dropped a width, and an allow whose topic the delta removed.
    notices.push(...widthNotices(respellings), ...orphanedTopicAllowNotices(kind, id, storedBefore, mergedResult));
    // Step 15: the step references the renumbering left behind.
    notices.push(...stepReferenceNotices(canonicalStored, canonicalMerged));

    // Write-boundary gate, on the MERGED result — the only point where the spec
    // the caller will actually get exists as one object, and still the last
    // point before anything touches disk. A refusal throws, so "nothing was
    // saved" stays literally true. It runs for a DRY RUN too: an account of a
    // write that the write itself would be refused is not an account worth
    // having.
    const gateNotices = hooks?.gate?.(kind, mergedResult);
    // Staged exactly as the save will make it — the writer's parse and its
    // home's write checks — for a dry run too. The dry run used to answer
    // before the save ever parsed, so `reaches: [3]` and an unset
    // required field read "would be made" and were refused on the write: the
    // disk is now the only thing a dry run skips.
    this.stageWrite(kind, mergedResult, id);
    // The keys the stored FILE carries that the schema does not know: the
    // parse above already dropped them, and the save below re-serializes
    // through the schema, so without this they would vanish unannounced.
    const stripped = this.strippedKeysOf(kind, id)
      .filter((line) => !leftovers.some((key) => line.startsWith(`${key.filePath}: `)));
    const warnings: string[] = [];
    if (gateNotices?.length) {
      const split = splitGateLines(gateNotices);
      warnings.push(...split.warnings);
      notices.push(...split.notices);
    }

    // The account, and nothing else. Stamping happens below, so a dry run
    // leaves the stored file byte for byte as it was.
    if (dryRun) {
      return {
        kind,
        findingsChecked: false,
        id,
        written: false,
        dryRun: true,
        changes,
        ineffective,
        notices,
        warnings,
        respellings,
        testsToRevisit: [],
        ...(stripped.length ? { strippedKeys: stripped } : {}),
        summary: `Dry run on ${kind} "${id}": ${changes.length} change${changes.length === 1 ? '' : 's'} would be made. Nothing was written.`,
      };
    }

    mergedResult.updatedAt = new Date().toISOString();

    // An explicit status in the delta is a deliberate change — allow demotion
    // (e.g. reopening a completed spec to 'draft' for revision).
    const opts: SaveSpecOptions = {
      allowStatusDemotion: Object.prototype.hasOwnProperty.call(delta, 'status'),
      ...(kind === 'interface' ? { removedEndpoints: removedEndpointsOf(storedBefore, mergedResult) } : {}),
    };

    notices.push(...this.saveOfKind(kind, mergedResult, opts));
    // The save carried each reference's stored text; a respelled one is
    // written in the delta's text at its position, nothing else moved.
    if (referenceRespellings.length > 0) {
      this.respellReferences(kind, id, referenceRespellings.map((r) => ({ kind, specId: id, position: r.position, from: r.from, to: r.to })));
    }

    return {
      kind,
      findingsChecked: false,
      id,
      written: true,
      dryRun: false,
      changes,
      ineffective,
      notices,
      warnings,
      respellings,
      // The store never searches for tests: it holds the tree and knows
      // nothing about the rule engine that reads code. The GATED write above
      // it fills this in, which is also the only write path a human drives.
      testsToRevisit: [],
      ...(stripped.length ? { strippedKeys: stripped } : {}),
      summary: `Updated ${kind} "${id}": ${changes.length} change${changes.length === 1 ? '' : 's'}.`,
    };
  }

  // -------------------------------------------------------------------------
  // Method move (icore_orchestrator.moveMethods)
  //
  // A rename changes a NAME and can stay mechanical. A move changes which
  // component OWNS behaviour, which is exactly what the stereotype and
  // dependency rules judge — so the mechanics live here and the judgement
  // arrives as an injected hook, for the same reason `gate` does: this module
  // must not import the rule engine.
  //
  // It is several writes at once: both contracts, both implementations, the
  // target component (which gains the dependencies the moved narratives call),
  // and every caller whose steps, dispatch bindings, lifecycle entrypoints or
  // `calls` entries name the old home. Every edit is computed before the first
  // is written and a failed write restores the ones already made, because a
  // half-moved method leaves callers naming a home it no longer has.
  // -------------------------------------------------------------------------

  /**
   * Move contract methods from one component to another, and every reference
   * with them.
   *
   * Each method leaves the source component's contract and arrives on the
   * target's, carrying its signature, params, returns, guarantees and endpoint
   * binding unchanged; its implementation entry travels with it, carrying
   * narrative, sourcePath, symbol, detail, intent, calls and findings. Prose is
   * never rewritten and a wire endpoint keeps its address — moving a method
   * between components must not silently re-address an RPC — so both are
   * reported as mentions instead.
   *
   * Refuses before the first write (`unmovable request`): a component or method
   * that does not exist, a method name already declared on the target, a source
   * and target that are the same component, and a component inside a chained
   * subproject.
   */
  moveMethods(
    from: string,
    to: string,
    methods: string[],
    hooks?: SpecWriteHooks,
    dryRun = false,
  ): MethodMoveReport {
    // Step 1: the source component.
    const source = this.loadComponentSpec(from);

    // Step 2: what the caller named.
    const complaint = this.unmovableRequest(source, from, to, methods);

    // Steps 3-4: refuse before the first write, naming which check failed — a
    // mistyped id must read as a mistyped id, never as a rule refusing the design.
    if (complaint) throw new Error(`unmovable request: ${complaint}`);

    // Step 5: the interfaces of both components.
    const contracts = this.loadInterfaceSpecs();

    // Step 6: the plan, built entirely in memory.
    const plan = this.planMethodMove(source as ComponentSpec, to, methods, contracts);

    // Step 7: every reference that names the old home, re-pointed to follow the
    // methods; prose and wire addresses recorded and left alone.
    const repointed = this.repointToNewHome(from, to, methods, plan);
    // Step 9: the request pipelines that name the old home, and the failure
    // mapping the source keeps when it is a Portal.
    const strandedErrors = this.followPipelines(from, to, methods, contracts, plan);
    const mentions = this.moveMentions(from, plan);
    // Step 8: findings keyed on a moved method follow it — its lint allows are
    // staged like any other reference, and the debt register is rekeyed below.
    const rename = moveRename(from, to, methods, plan);
    this.rekeyMoveAllows(plan, rename);

    // Step 9: a judgement was injected.
    if (hooks) {
      // Step 10: judge the resulting source and target at the write boundary.
      const verdict = judgeMoveResult(hooks, plan);
      plan.notices.push(...verdict.notices);

      // Step 11: the hook refused.
      if (verdict.refusals.length > 0) {
        // Step 12: where these methods COULD live, asked without throwing.
        const alternatives = this.rankMoveHomes(hooks, from, to, plan);
        // Step 13: the refusal. Nothing has reached disk.
        return {
          moved: false, from, to, methods, edits: [], repointed: 0,
          refusals: verdict.refusals, alternatives, notices: plan.notices,
          summary: refusedMoveSummary(from, to, methods, verdict.refusals, alternatives),
          dryRun, mentions, created: [], carried: [],
        };
      }
    }

    // Step 14: the debt register as the move leaves it — computed, and proven
    // editable without disturbing its formatting, before anything is written.
    const carried = projectConfigRepository.rekeyCarried(rename, true);

    // Inside a hosted request, every spec the move would write — the source,
    // the target, what it creates and every referrer it retargets — is judged
    // against the write reach together, before the first write; the debt
    // register is project configuration, judged at the project rung.
    this.assertMoveInReach(from, to, plan, carried.length > 0);

    // Step 15: the caller wanted the write.
    if (dryRun) {
      // Step 16: the edits it would have made, and not one byte moved.
      const edits = moveChangeReports([...plan.edits.values()], true);
      return {
        moved: false, from, to, methods, edits, repointed,
        refusals: [], alternatives: [], notices: plan.notices,
        summary: `Dry run: moving ${namedMethods(methods)} from "${from}" to "${to}" would touch `
          + `${edits.length} spec${edits.length === 1 ? '' : 's'}${createdClause(plan.created, 'would create')} and re-point ${repointed} reference${repointed === 1 ? '' : 's'}`
          + `${registerClause(carried, 'would rekey')}. Nothing was written.`,
        dryRun: true, mentions, created: plan.created, carried,
        ...(strandedErrors.length > 0 ? { strandedErrors } : {}),
        ...this.strandedSettingsField(from, methods, plan, contracts),
      };
    }

    // Steps 17-18: write every edit and then the register, restoring the specs
    // already written if either fails.
    const edits = this.writeMoveEdits([...plan.edits.values()], () => { projectConfigRepository.rekeyCarried(rename); });

    // Step 19: what moved, how many references followed it, and what still
    // names the old home.
    return {
      moved: true, from, to, methods, edits, repointed,
      refusals: [], alternatives: [], notices: plan.notices,
      summary: `Moved ${namedMethods(methods)} from "${from}" to "${to}": ${edits.length} spec`
        + `${edits.length === 1 ? '' : 's'} written${createdClause(plan.created, 'created')}, ${repointed} reference${repointed === 1 ? '' : 's'} re-pointed`
        + `${registerClause(carried, 'rekeyed')}`
        + `${mentions.length ? `, ${mentions.length} still naming the old home in prose or on the wire` : ''}.`,
      dryRun: false, mentions, created: plan.created, carried,
      ...(strandedErrors.length > 0 ? { strandedErrors } : {}),
      ...this.strandedSettingsField(from, methods, plan, contracts),
    };
  }

  /**
   * Step 9 (strandedSettings): the settings a method move leaves out of step,
   * read off the stored tree before the move and the plan: each setting a
   * moved method cites (method_implementation.citedSettings) that the target
   * does not declare, and each source setting a moved method cited that no
   * method remaining on the source's implementations cites (with any
   * settingBindings entry left for it). Nothing is declared or removed. Left
   * out of the report when empty.
   */
  private strandedSettingsField(from: string, methods: string[], plan: MethodMovePlan, contracts: InterfaceSpec[]): { strandedSettings?: string[] } {
    const moved = new Set(methods);
    const sourceContracts = new Set(contracts.filter((c) => c.component === from).map((c) => c.id));
    const sourceImpls = this.loadImplementationSpecs().filter((impl) => sourceContracts.has(impl.contract));
    const targetDeclares = new Set((plan.target.settings ?? []).map((s) => s.name));
    const sourceDeclares = new Set((plan.source.settings ?? []).map((s) => s.name));
    const out: string[] = [];
    const citedByMoved = new Set<string>();
    const citedByKept = new Set<string>();
    for (const impl of sourceImpls) {
      for (const method of impl.methods) {
        const cited = methodCitedSettings(method);
        if (!moved.has(method.name)) {
          for (const name of cited) citedByKept.add(name);
          continue;
        }
        for (const name of cited) {
          citedByMoved.add(name);
          if (targetDeclares.has(name)) continue;
          const sites = [
            ...((method.settings ?? []).includes(name) ? ['its own settings'] : []),
            ...(method.narrative ?? [])
              .filter((st) => (st.settings ?? []).includes(name) || settingOfAuthSource(st.auth?.from) === name)
              .map((st) => `step ${st.stepNumber}`),
          ];
          out.push(`${method.name} cites setting "${name}" (at ${sites.join(', ')}), which "${plan.target.id}" does not declare: declare it on the target, or it is SETTING_UNDECLARED there`);
        }
      }
    }
    for (const name of citedByMoved) {
      if (!sourceDeclares.has(name) || citedByKept.has(name)) continue;
      const bound = sourceImpls
        .filter((impl) => ownGet(impl.settingBindings, name) !== undefined)
        .map((impl) => `${impl.id} binds it to ${impl.settingBindings![name]}`);
      out.push(`"${from}" declares setting "${name}", which no method left on it cites once the move is done: it may become SETTING_UNUSED there — cite it or remove it${bound.length ? ` (${bound.join('; ')}, left in place)` : ''}`);
    }
    return out.length > 0 ? { strandedSettings: out } : {};
  }

  /** Refuse a method move, naming every subsystem it may not change, before anything is written. */
  private assertMoveInReach(from: string, to: string, plan: MethodMovePlan, rekeysRegister: boolean): void {
    if (!getWriteReach()) return;
    const staged = (kind: string, id: string): { component?: string } | undefined => plan.edits.get(`${kind}:${id}`)?.after;
    const owners = [...plan.edits.values()].flatMap((e) => [e.before, e.after].filter((s) => s !== null && s !== undefined).map((s) => this.specOwner(e.kind, s, staged)));
    if (rekeysRegister) owners.push(this.specOwner('system', null));
    assertSpecWritesPermitted(owners, `moving methods from "${from}" to "${to}"`);
  }

  /**
   * Rekey every lint allow keyed on a moved method, staging each spec it
   * changes like any other reference the move follows. An allow anchored at a
   * moved method on a spec the method left moves to the spec it arrived in; a
   * covered `<from>.<method>` unit anywhere names `<to>.<method>`. An allow
   * whose new home the plan does not stage stays where it is.
   */
  private rekeyMoveAllows(plan: MethodMovePlan, rename: IdentityRename): void {
    const subjects: { kind: WritableSpecKind; id: string; spec: any }[] = [...this.everySpecInTree()];
    for (const edit of plan.edits.values()) if (edit.before === null) subjects.push({ kind: edit.kind, id: edit.id, spec: edit.after });
    const stagedAfter = (kind: WritableSpecKind, id: string): any => plan.edits.get(`${kind}:${id}`)?.after;
    for (const { kind, id, spec } of subjects) {
      if (id.includes('::')) continue;
      const allows = (spec?.lint?.allow ?? []) as LintAllow[];
      if (allows.length === 0) continue;
      const staged = plan.edits.get(`${kind}:${id}`);
      const subject = staged ? staged.after : cloneSpec(spec);
      const kept: LintAllow[] = [];
      let changed = false;
      for (const allow of (subject.lint?.allow ?? []) as LintAllow[]) {
        const next = rekeyAnchor(rename, { spec: id, ...(allow.at !== undefined ? { at: allow.at } : {}), ...(allow.covers ? { covers: allow.covers } : {}) });
        const rekeyed: LintAllow = { ...allow, ...(next.at !== undefined ? { at: next.at } : {}), ...(next.covers ? { covers: next.covers } : {}) };
        if (JSON.stringify(rekeyed) !== JSON.stringify(allow)) changed = true;
        const home = next.spec !== id ? stagedAfter(kind, next.spec) : undefined;
        if (home) {
          home.lint = { ...(home.lint ?? {}), allow: [...(home.lint?.allow ?? []), rekeyed] };
          changed = true;
          continue;
        }
        kept.push(rekeyed);
      }
      if (!changed) continue;
      subject.lint = { ...subject.lint, allow: kept };
      if (!staged) this.stageMoveEdit(plan, kind, id, spec, subject);
    }
  }

  /**
   * Why this move cannot be attempted at all, or null when the request is
   * answerable. Every check here is about what the CALLER named, so its answer
   * is a mistake to correct — never a rule refusing the design.
   */
  private unmovableRequest(
    source: ComponentSpec | null,
    from: string,
    to: string,
    methods: string[],
  ): string | null {
    const chained = [from, to].find((id) => id.includes('::'));
    if (chained) {
      return `"${chained}" lives in a chained subproject; move its methods from that project's own root.`;
    }
    if (!source) return `no component has the id "${from}".`;
    if (!this.loadComponentSpec(to)) return `no component has the id "${to}".`;
    if (from === to) return `"${from}" is both the source and the target; a method cannot move to where it already lives.`;
    if (methods.length === 0) return 'no method names were given.';

    const contracts = this.loadInterfaceSpecs();
    const ofSource = contracts.filter((i) => i.component === from);
    const ofTarget = contracts.filter((i) => i.component === to);

    for (const name of methods) {
      const declaring = ofSource.filter((i) => i.methods.some((m) => m.name === name));
      if (declaring.length === 0) return `no contract of "${from}" declares the method "${name}".`;
      if (declaring.length > 1) {
        return `${declaring.map((i) => `"${i.id}"`).join(' and ')} both declare "${name}" on "${from}" — `
          + 'a move has to know which contract the method leaves, so split or rename them first.';
      }
    }
    const taken = methods.filter((name) => ofTarget.some((i) => i.methods.some((m) => m.name === name)));
    if (taken.length > 0) {
      return `"${to}" already declares ${namedMethods(taken)}.`;
    }

    const receiving = this.moveTargetContract(to, ofTarget);
    if (typeof receiving === 'string') return receiving;
    // name-retired: a name the receiving contract retired cannot be taken
    // again there — a consumer holding the old key would read the arriving
    // method as the renamed one.
    if (receiving) {
      for (const name of methods) {
        const holder = receiving.methods.find((m) => (m.previousNames ?? []).includes(`${receiving.id}.${name}`));
        if (holder) {
          return `name-retired: "${receiving.id}" retired the name "${name}" — its method "${holder.name}" lists "${receiving.id}.${name}" in its previousNames. `
            + 'Unsetting that previousNames releases the name.';
        }
      }
    }

    // A target with no contract receives one, and moved implementation entries
    // with no implementation to arrive in receive one — under ids nothing else
    // may already hold, or the move would overwrite a spec it never read.
    const contractId = receiving?.id ?? `i${to}`;
    const holder = contracts.find((i) => i.id === contractId);
    if (!receiving && holder) {
      return `"${to}" declares no contract, and the one the move would create for it, "${contractId}", is already `
        + `the id of "${holder.component}"'s contract — rename that contract, or give "${to}" its own first.`;
    }
    const implementations = this.loadImplementationSpecs();
    const travelling = implementations.some((impl) =>
      ofSource.some((i) => i.id === impl.contract) && impl.methods.some((m) => methods.includes(m.name)));
    const implId = `${to}_impl`;
    const implHolder = implementations.find((i) => i.id === implId);
    if (travelling && !implementations.some((i) => i.contract === contractId) && implHolder) {
      return `no implementation realizes "${contractId}", and the one the move would create for it, "${implId}", is `
        + `already the id of the implementation of "${implHolder.contract}" — rename it, or realize "${contractId}" first.`;
    }
    // A Portal's own guard listing only moved verbs would be left running for
    // none of its verbs, and an emptied list reads as every verb.
    const stranded = (source.guards ?? []).filter((g) => (g.verbs ?? []).length > 0 && g.verbs!.every((v) => methods.includes(v)));
    if (source.componentType === 'Portal' && stranded.length > 0) {
      const named = stranded.map((g) => `"${g.component}.${g.method}"`).join(', ');
      return `the guard(s) ${named} of "${from}" run only for moved verbs — taking them out would leave a list that runs `
        + 'the guard for none (and an emptied list reads as every verb): change its verbs, or remove the guard, first.';
    }
    return null;
  }

  /**
   * The contract of `to` that receives the methods; null when it declares none
   * yet, so the move creates `i<to>`; or why the choice cannot be decided.
   */
  private moveTargetContract(to: string, ofTarget: InterfaceSpec[]): InterfaceSpec | string | null {
    if (ofTarget.length === 0) return null;
    if (ofTarget.length === 1) return ofTarget[0];
    const named = ofTarget.find((i) => i.id === `i${to}` || i.id.endsWith(`::i${to}`));
    return named ?? `"${to}" declares ${ofTarget.length} contracts and none is named "i${to}", `
      + 'so which one receives the methods is not decidable.';
  }

  /**
   * The whole move as staged edits, computed before anything is written: the
   * contract entries that leave the source and arrive on the target, the
   * implementation entries that travel with them, and the dependencies the
   * moved narratives call that the target does not have yet.
   */
  private planMethodMove(
    source: ComponentSpec,
    to: string,
    methods: string[],
    contracts: InterfaceSpec[],
  ): MethodMovePlan {
    const target = this.loadComponentSpec(to) as ComponentSpec;
    const stated = this.moveTargetContract(to, contracts.filter((i) => i.component === to)) as InterfaceSpec | null;
    const implementations = this.loadImplementationSpecs();
    const plan: MethodMovePlan = {
      edits: new Map(), source, target, reach: [], newDependencies: [], wireBound: [], notices: [], created: [], rehomed: [],
    };
    // The implementations the moved entries leave, re-homed once the receiving
    // implementation is known.
    const leftImplementations: string[] = [];
    // A target with no contract yet receives i<to>, at the status of the
    // contract the methods leave: they arrive as designed as they were.
    const receiving: InterfaceSpec = stated ?? createdContract(target, source.id, methods, contracts);

    const arriving: MethodSignature[] = [];
    const travelling: MethodImplementation[] = [];
    // The file each travelling entry's implementation named as its default —
    // what an entry without a sourcePath of its own is realized in today.
    const realizedIn = new Map<string, string>();

    for (const contract of contracts.filter((i) => i.component === source.id)) {
      const leaving = contract.methods.filter((m) => methods.includes(m.name));
      if (leaving.length === 0) continue;
      // Each arriving entry carries its former key `<source contract>.<name>`
      // in its rename trace, so a consumer reads the move as a move.
      // A method moving back to a contract it once left drops that contract's own
      // key from its trace: a trace names former keys, never the one it holds.
      arriving.push(...cloneSpec(leaving).map((m) => ({
        ...m,
        previousNames: [...(m.previousNames ?? []).filter((k) => k !== `${receiving.id}.${m.name}`), `${contract.id}.${m.name}`],
      })));
      // The copy is filtered, never the stored array: `filter` hands back the
      // SAME element objects, so a plan built that way shares its methods with
      // the snapshot a failed write has to restore — and the sweep below, which
      // rewrites in place, would quietly edit both.
      const remaining = cloneSpec(contract);
      remaining.methods = remaining.methods.filter((m) => !methods.includes(m.name));
      this.stageMoveEdit(plan, 'interface', contract.id, contract, remaining);
      plan.rehomed.push({ from: contract.id, to: receiving.id });
      if (contract.methods.length === leaving.length) {
        plan.notices.push(`"${contract.id}" is left with no methods — "${source.id}" no longer declares anything on it.`);
      }
      for (const impl of implementations.filter((i) => i.contract === contract.id)) {
        const moving = impl.methods.filter((m) => methods.includes(m.name));
        if (moving.length === 0) continue;
        travelling.push(...cloneSpec(moving));
        for (const entry of moving) if (impl.sourcePath) realizedIn.set(entry.name, impl.sourcePath);
        const kept = cloneSpec(impl);
        kept.methods = kept.methods.filter((m) => !methods.includes(m.name));
        this.stageMoveEdit(plan, 'implementation', impl.id, impl, kept);
        leftImplementations.push(impl.id);
      }
    }

    this.stageMoveEdit(plan, 'interface', receiving.id, stated, {
      ...cloneSpec(receiving),
      methods: [...cloneSpec(receiving.methods), ...arriving],
    });
    if (!stated) plan.created.push(`interface "${receiving.id}"`);
    if (arriving.some((m) => m.endpoint)) plan.wireBound.push(receiving.id);
    if (stated && receiving.status !== undefined && receiving.status !== statusOfContracts(contracts, source.id)) {
      plan.notices.push(`"${receiving.id}" is ${receiving.status} where the methods came from a ${statusOfContracts(contracts, source.id)} contract — the status of a moved method is the status of its new home.`);
    }
    for (const entry of travelling) {
      if ((entry.narrative ?? []).length === 0 && !entry.intent) {
        plan.notices.push(`"${entry.name}" moves with an empty narrative and no intent — nothing followed it but its name.`);
      }
    }

    const targetImpl = implementations.find((i) => i.contract === receiving.id);
    if (travelling.length > 0 && targetImpl) {
      plan.notices.push(...keepRealizedFile(travelling, realizedIn, targetImpl));
      this.stageMoveEdit(plan, 'implementation', targetImpl.id, targetImpl, {
        ...cloneSpec(targetImpl),
        methods: [...cloneSpec(targetImpl.methods), ...travelling],
      });
      for (const id of leftImplementations) plan.rehomed.push({ from: id, to: targetImpl.id });
    } else if (travelling.length > 0) {
      // No implementation realizes the receiving contract: <to>_impl is
      // created for the entries, so no narrative is lost on the way.
      const created = createdImplementation(target, receiving.id, source.id, travelling, implementations, contracts);
      this.stageMoveEdit(plan, 'implementation', created.spec.id, null, created.spec);
      for (const id of leftImplementations) plan.rehomed.push({ from: id, to: created.spec.id });
      plan.created.push(created.named);
      plan.notices.push(...created.notices);
    }

    // What the moved methods reach once they live on the target. A call back
    // into a method moving with them lands in the same component, so it is
    // reach nobody has to declare.
    plan.reach = reachOf(travelling, source.id, new Set(methods)).filter((id) => id !== to);
    const held = new Set([...(target.dependsOn ?? []), ...(target.owns ?? [])]);
    plan.newDependencies = plan.reach.filter((id) => !held.has(id) && id !== to);

    // Both components are judged as the move leaves them, so both are staged
    // even when the move changes neither — an edit that diffs to nothing is
    // never written.
    this.stageMoveEdit(plan, 'component', source.id, source, cloneSpec(source));
    this.stageMoveEdit(plan, 'component', target.id, target, {
      ...cloneSpec(target),
      dependsOn: [...(target.dependsOn ?? []), ...plan.newDependencies],
    });
    return plan;
  }

  /** Stage one spec's rewrite, keeping the version it started from as the snapshot a failed write restores. */
  private stageMoveEdit(plan: MethodMovePlan, kind: WritableSpecKind, id: string, before: any, after: any): void {
    plan.edits.set(`${kind}:${id}`, { kind, id, before, after });
  }

  /**
   * Re-point every reference that names the old home, through the one
   * reference-field table, and answer with how many followed.
   *
   * A reference is only re-pointed when it names BOTH the old home and a method
   * that is moving: another method of the same component, and another
   * component's method of the same name, stay exactly where they point.
   */
  private repointToNewHome(from: string, to: string, methods: string[], plan: MethodMovePlan): number {
    const moved = new Set(methods);
    let repointed = 0;
    const remap = (ref: string, position: RefPosition, owner?: string): string => {
      if (position !== 'component' || ref !== from || !owner || !moved.has(owner)) return ref;
      repointed += 1;
      return to;
    };

    for (const { kind, id, spec } of this.everySpecInTree()) {
      const staged = plan.edits.get(`${kind}:${id}`);
      const subject = staged ? staged.after : cloneSpec(spec);
      if (!rewriteSpecRefs(subject, remap)) continue;
      if (staged) continue;
      if (id.includes('::')) {
        // A chained subproject is written from its own root, never from here.
        plan.notices.push(`"${id}" lives in a chained subproject and still names "${from}" — re-point it from that project's own root.`);
        repointed -= 1;
        continue;
      }
      this.stageMoveEdit(plan, kind, id, spec, subject);
    }

    // A spec the move creates is not in the tree yet, so the walk above never
    // saw it — but its travelling narratives may call back into a moving method.
    for (const edit of plan.edits.values()) {
      if (edit.before === null) rewriteSpecRefs(edit.after, remap);
    }

    plan.notices.push(...this.callersOwingADependency(to, plan));
    return repointed;
  }

  /**
   * Step 9 of moveMethods: the request pipelines follow the moved methods. A
   * guard re-pointed at the target (repointToNewHome rewrote its component)
   * joins its Portal's dependsOn when it is not there, the report saying the
   * target must be a guard-variant Orchestrator; when the source is a Portal,
   * each moved verb leaves its own guards' verbs, and each guard of a target
   * Portal that now runs for it is named. Answers the source Portal's
   * stranded failure mapping entries (strandedErrors).
   */
  private followPipelines(from: string, to: string, methods: string[], contracts: InterfaceSpec[], plan: MethodMovePlan): string[] {
    const moved = new Set(methods);
    for (const { kind, id, spec } of this.everySpecInTree()) {
      if (kind !== 'component' || id.includes('::')) continue;
      const repointed = ((spec as ComponentSpec).guards ?? []).filter((g) => g.component === from && moved.has(g.method));
      if (repointed.length === 0) continue;
      const staged = plan.edits.get(`component:${id}`);
      const subject = staged ? staged.after : cloneSpec(spec);
      if (!(subject.dependsOn ?? []).includes(to)) {
        subject.dependsOn = [...(subject.dependsOn ?? []), to];
        if (!staged) this.stageMoveEdit(plan, 'component', id, spec, subject);
      }
      plan.notices.push(`Portal "${id}" now runs ${repointed.map((g) => `"${to}.${g.method}"`).join(', ')} as a guard, and depends on "${to}": "${to}" must be an Orchestrator of the guard variant for the pipeline to hold (GUARD_NOT_A_GUARD otherwise).`);
    }
    if (plan.source.componentType !== 'Portal') return [];
    this.dropMovedVerbsFromGuards(from, moved, plan);
    if (plan.target.componentType === 'Portal') {
      for (const verb of methods) {
        const running = (plan.target.guards ?? []).filter((g) => guardStatesNoVerbs(g) || (g.verbs ?? []).includes(verb));
        if (running.length > 0) plan.notices.push(`The verb "${verb}" joins the pipeline of "${to}": ${running.map((g) => `"${g.component}.${g.method}"`).join(', ')} now run${running.length === 1 ? 's' : ''} for it.`);
      }
    }
    return this.strandedErrorsOf(plan.source, moved, contracts);
  }

  /** A source Portal's own guards no longer list a verb that left it. */
  private dropMovedVerbsFromGuards(from: string, moved: Set<string>, plan: MethodMovePlan): void {
    if (!(plan.source.guards ?? []).some((g) => (g.verbs ?? []).some((v) => moved.has(v)))) return;
    const staged = plan.edits.get(`component:${from}`);
    const subject = staged ? staged.after : cloneSpec(plan.source);
    subject.guards = (subject.guards ?? []).map((g: PortalGuard) =>
      (g.verbs ?? []).some((v) => moved.has(v)) ? { ...g, verbs: g.verbs!.filter((v) => !moved.has(v)) } : g);
    if (!staged) this.stageMoveEdit(plan, 'component', from, plan.source, subject);
    plan.notices.push(`The moved verbs leave the guards' verbs of "${from}".`);
  }

  /**
   * The source Portal's errors entries whose code a moved verb's own failure
   * type held and no failure type this project owns, still on the source
   * (kept verbs, dispatch capabilities, guards that still run), holds. Read
   * from own types only: a kept carrier whose failure type is another
   * project's might hold any code, so then none is named.
   */
  private strandedErrorsOf(source: ComponentSpec, moved: Set<string>, contracts: InterfaceSpec[]): string[] {
    const errors = source.errors ?? [];
    if (errors.length === 0) return [];
    const types = this.loadTypeSpecs();
    const failureOf = (compId: string, method: string): string[] | 'foreign' | undefined => {
      const returns = contracts.filter((i) => i.component === compId).flatMap((i) => i.methods).find((m) => m.name === method)?.returns;
      return ownFailureValues(returns, types);
    };
    const ownVerbs = contracts.filter((i) => i.component === source.id).flatMap((i) => i.methods.map((m) => m.name));
    const kept = ownVerbs.filter((v) => !moved.has(v));
    const keptCarriers = [
      ...kept.map((v) => failureOf(source.id, v)),
      ...(source.dispatch ?? []).map((d) => failureOf(d.component, d.method)),
      ...(source.guards ?? []).filter((g) => [...kept, ...(source.dispatch ?? []).map((d) => d.capability)].some((n) => guardStatesNoVerbs(g) || (g.verbs ?? []).includes(n)))
        .map((g) => failureOf(g.component, g.method)),
    ];
    if (keptCarriers.includes('foreign')) return [];
    const keptValues = new Set(keptCarriers.flatMap((c) => (Array.isArray(c) ? c : [])));
    const stranded: string[] = [];
    for (const verb of [...moved].filter((v) => ownVerbs.includes(v))) {
      const values = failureOf(source.id, verb);
      if (!Array.isArray(values)) continue;
      for (const e of errors) {
        if (values.includes(e.code) && !keptValues.has(e.code)) stranded.push(`${source.id}: ${e.code} → ${e.status} (held by the moved verb "${verb}")`);
      }
    }
    return [...new Set(stranded)];
  }

  /**
   * The components that now reach the new home without declaring it. The move
   * re-points the reference; it never edits another component's dependency
   * list, because a dependency nobody judged is exactly what the gate exists to
   * prevent.
   */
  private callersOwingADependency(to: string, plan: MethodMovePlan): string[] {
    const contracts = this.loadInterfaceSpecs();
    const owing = new Set<string>();
    for (const edit of plan.edits.values()) {
      const owner = edit.kind === 'component'
        ? edit.id
        : contracts.find((i) => i.id === (edit.after as ImplementationSpec).contract)?.component;
      if (!owner || owner === to) continue;
      const component = owner === plan.target.id ? plan.target : this.loadComponentSpec(owner);
      if (!component) continue;
      const held = new Set([...(component.dependsOn ?? []), ...(component.owns ?? [])]);
      if (!held.has(to)) owing.add(owner);
    }
    return [...owing].map((id) =>
      `"${id}" now reaches "${to}" but does not declare it — add the dependency, or the call is undeclared.`);
  }

  /**
   * Where these methods could live instead, cheapest legal home first, with the
   * requested target among them so its shortfall reads beside the others.
   *
   * The store enumerates, because the store holds the tree; the hook judges,
   * because the gate holds the judgement. `assess` answers rather than throws,
   * so this is a search and not a sequence of caught exceptions.
   */
  private rankMoveHomes(hooks: SpecWriteHooks, from: string, to: string, plan: MethodMovePlan): MethodMoveCandidate[] {
    const limit = this.dependencyLimit();
    const pool = this.loadComponentSpecs().filter((c) => c.subsystem === plan.source.subsystem && c.id !== from);
    if (!pool.some((c) => c.id === to)) pool.push(plan.target);
    return pool
      .map((candidate) => weighMoveHome(hooks, candidate, plan.reach, limit))
      .sort((a, b) => Number(b.legal) - Number(a.legal)
        || a.newDependencies.length - b.newDependencies.length
        || a.component.localeCompare(b.component));
  }

  /**
   * The project's `maxComponentDependencies`, so a candidate's dependency count
   * can be read without looking up the config. A project that sets none is read
   * against the same default the coupling-health rule applies.
   */
  private dependencyLimit(): number {
    try {
      return projectConfigRepository.load()?.rules?.complexity?.maxComponentDependencies ?? DEFAULT_DEPENDENCY_LIMIT;
    } catch {
      return DEFAULT_DEPENDENCY_LIMIT;
    }
  }

  /** Every spec in the bound tree, with the kind and id a staged edit addresses it by. */
  private *everySpecInTree(): Generator<{ kind: WritableSpecKind; id: string; spec: any }> {
    const system = this.loadSystemSpec();
    if (system) yield { kind: 'system', id: system.name, spec: system };
    for (const spec of this.loadSubsystemSpecs()) yield { kind: 'subsystem', id: spec.id, spec };
    for (const spec of this.loadComponentSpecs()) yield { kind: 'component', id: spec.id, spec };
    for (const spec of this.loadInterfaceSpecs()) yield { kind: 'interface', id: spec.id, spec };
    for (const spec of this.loadImplementationSpecs()) yield { kind: 'implementation', id: spec.id, spec };
    for (const spec of this.loadTypeSpecs()) yield { kind: 'type', id: spec.id, spec };
  }

  /**
   * What still names the old home once the move is written, every one of it
   * left exactly as it was: the specs whose prose carries the id, and the
   * receiving contract whose moved methods keep their wire address. A move
   * never edits prose and never re-addresses an RPC.
   */
  private moveMentions(from: string, plan: MethodMovePlan): string[] {
    const mentions = new Set<string>(plan.wireBound);
    const named = new RegExp(`(?<![A-Za-z0-9_])${from}(?![A-Za-z0-9_])`);
    for (const { kind, id, spec } of this.everySpecInTree()) {
      if (namesInProse(spec, named)) mentions.add(kind === 'system' ? 'system' : id);
    }
    return [...mentions];
  }

  /**
   * Write every staged edit, restoring the ones already written if one fails.
   *
   * The snapshots are the versions the plan started from, so a restore puts the
   * authored content back exactly; only `updatedAt` reads as touched, because
   * the store stamps every write it accepts. Nothing invalidates the cache
   * here: every save does it already, and a second call would only be a hop
   * across a component boundary that no narrative claims.
   */
  private writeMoveEdits(edits: MoveEdit[], finish?: () => void): SpecChangeReport[] {
    const reports = moveChangeReports(edits, false);
    const written: MoveEdit[] = [];
    try {
      for (const report of reports) {
        const edit = edits.find((e) => e.kind === report.kind && e.id === report.id) as MoveEdit;
        report.notices.push(...this.saveMovedSpec(edit.kind, edit.after));
        written.push(edit);
      }
      // The last write of the move — the debt register — inside the same
      // guard, so a register that cannot be written takes the specs back too.
      finish?.();
    } catch (e) {
      for (const edit of [...written].reverse()) {
        try {
          // A spec the move created is taken away again; any other is put back.
          if (edit.before === null) this.delete(edit.kind, edit.id);
          else this.saveMovedSpec(edit.kind, edit.before);
        } catch {
          // A restore that cannot be written is the one thing this cannot fix;
          // the throw below names how far the write got.
        }
      }
      throw new Error(
        `move-write-failed: ${String((e as Error)?.message ?? e)} — `
        + `${written.length} edit${written.length === 1 ? '' : 's'} already written ${written.length === 1 ? 'was' : 'were'} restored, so nothing moved.`,
      );
    }
    return reports;
  }

  /** Persist one moved spec through the store's own writer, and answer with its placement notices. */
  private saveMovedSpec(kind: WritableSpecKind, spec: any): string[] {
    return this.saveOfKind(kind, spec, { allowStatusDemotion: true });
  }
}

// ---------------------------------------------------------------------------
// Method move — the pure half
// ---------------------------------------------------------------------------

/** The dependency ceiling read when a project declares none; the coupling-health rule's own default. */
const DEFAULT_DEPENDENCY_LIMIT = 8;

/**
 * The fields a mention is read from — a spec's prose, wherever it nests: every
 * description, a method's intent, a finding's summary, and a narrative step's
 * own text. A signature, a symbol and a capability are not prose: the move
 * either carries them or leaves them by design.
 */
const PROSE_FIELDS = new Set([
  'description', 'intent', 'summary', 'condition', 'over', 'outcome', 'error', 'note', 'caller',
]);

/**
 * One spec the move rewrites, with the version it started from — the snapshot a
 * failed write restores. `before` is null for a spec the move creates, which a
 * failed write deletes.
 */
interface MoveEdit {
  kind: WritableSpecKind;
  id: string;
  before: any;
  after: any;
}

/** The whole move, computed before anything is written. */
/** Whether a guard states no verbs: it runs for every verb and capability of its Portal. */
function guardStatesNoVerbs(g: PortalGuard): boolean {
  return g.verbs === undefined || g.verbs.length === 0;
}

/**
 * The failure values of a returns text's failure type E (`result<T, E>`, async
 * or not), read from the project's own types only: an enum's values, or a
 * kinded value-object's discriminator enum's. 'foreign' for an E no own type
 * holds (another project's, or a name a `use` imports); undefined for no E, or
 * an own E that is neither.
 */
function ownFailureValues(returns: string | undefined, types: TypeSpec[]): string[] | 'foreign' | undefined {
  if (!returns) return undefined;
  let expr = parseTypeExpression(returns, 'returns').expression;
  if (expr?.form === 'async') expr = expr.args[0] ?? null;
  if (expr?.form !== 'result') return undefined;
  const err = expr.args[1];
  if (err?.form !== 'named' || !err.name) return undefined;
  const last = (ref: string): string => ref.split(/::|\./).filter(Boolean).pop() ?? ref;
  const find = (ref: string): TypeSpec | undefined => types.find((t) => t.id === ref)
    ?? (ref.includes('::') ? undefined : types.find((t) => t.name === last(ref) || t.id === last(ref)));
  const type = find(err.name);
  if (!type) return 'foreign';
  if (type.kind === 'enum') return (type.values ?? []).map((v) => v.name);
  if (type.kind !== 'value-object' || !type.discriminator) return undefined;
  const field = type.fields.find((f) => f.name === type.discriminator);
  const ref = field ? parseTypeExpression(field.type, 'field').expression : null;
  const enumType = ref?.form === 'named' && ref.name ? find(ref.name) : undefined;
  return enumType?.kind === 'enum' ? (enumType.values ?? []).map((v) => v.name) : undefined;
}

interface MethodMovePlan {
  /** Every spec the move rewrites, keyed `<kind>:<id>`. */
  edits: Map<string, MoveEdit>;
  /** The source component as it stands. */
  source: ComponentSpec;
  /** The target component as it stands. */
  target: ComponentSpec;
  /** The components the moved methods reach once they live on their new home. */
  reach: string[];
  /** The dependencies the target does not have yet but the moved methods call. */
  newDependencies: string[];
  /** Contract ids whose moved methods keep a wire address. */
  wireBound: string[];
  notices: string[];
  /** The specs the move creates, named for the report. */
  created: string[];
  /**
   * Each spec the moved methods left, paired with the spec they arrived in —
   * the source contract with the receiving one, each source implementation
   * with the receiving implementation. How a finding keyed on a moved method
   * follows it.
   */
  rehomed: { from: string; to: string }[];
}

/** A spec copied so the plan can rewrite it without touching what the cache holds. */
/**
 * Marks, during one delta's narrative merge, the jump fields that delta wrote
 * itself — named in the delta's final numbering, so never relocated by its own
 * later inserts and deletes. A symbol, so it can never collide with a spec
 * field, and stripped before the merged narrative leaves the merge.
 */
const DELTA_JUMP_PINS = Symbol('jumps written by this delta');

/**
 * A loaded spec in its STORED form, for a delta to merge onto: an interface's
 * methods through method_signature.storedForm (a sourced method keeps only its
 * source), a type's methods with their derived text. Other kinds, and a
 * missing spec, as they came.
 */
function storedFormOf(kind: WritableSpecKind, spec: StoredSpec | null): StoredSpec | null {
  if (!spec) return spec;
  if (kind === 'interface') {
    const intf = spec as InterfaceSpec;
    return { ...intf, methods: intf.methods.map((m) => storedMethodSignature(m)) } as StoredSpec;
  }
  if (kind === 'type') {
    const type = spec as TypeSpec;
    return { ...type, methods: type.methods.map((m) => storedTypeMethod(m)) } as StoredSpec;
  }
  return spec;
}

/**
 * A merged spec's method texts re-derived in place: every method with params
 * and no signatureFrom shows the text its params derive, whatever text the
 * delta carried. A sourced method is left as merged.
 */
function deriveMergedTexts(kind: WritableSpecKind, merged: Record<string, any>): void {
  if ((kind !== 'interface' && kind !== 'type') || !Array.isArray(merged.methods)) return;
  merged.methods = merged.methods.map((m: any) => {
    if (!m || typeof m !== 'object' || m.signatureFrom !== undefined || !Array.isArray(m.params)) return m;
    const derived = deriveMethodSignature(m);
    return derived === undefined ? m : { ...m, signature: derived };
  });
}

function cloneSpec<T>(spec: T): T {
  return JSON.parse(JSON.stringify(spec)) as T;
}

/** The topics a component's emits and subscribesTo name. */
function topicsOf(spec: Record<string, any>): Set<string> {
  const names = [...(spec.emits ?? []), ...(spec.subscribesTo ?? [])].map((b: any) => b?.topic);
  return new Set(names.filter((t): t is string => typeof t === 'string'));
}

/**
 * A notice per lint allow of a component that names, as its site, a topic the
 * delta removed from emits and subscribesTo (removed or renamed): the allow
 * covers nothing from now on, and is never orphaned unannounced.
 */
function orphanedTopicAllowNotices(kind: WritableSpecKind, id: string, before: Record<string, any>, merged: Record<string, any>): string[] {
  if (kind !== 'component') return [];
  const kept = topicsOf(merged);
  const gone = [...topicsOf(before)].filter((t) => !kept.has(t));
  if (gone.length === 0) return [];
  return ((merged.lint?.allow ?? []) as LintAllow[])
    .filter((a) => a.at !== undefined && gone.includes(a.at))
    .map((a) => `lint.allow ${a.code} at "${a.at}" on ${id} covers nothing now — move it to the topic's new name with its reason, or remove it`);
}

/** Whether an implementation names a file as its sourcePath or as one of its methods'. */
function namesFile(impl: ImplementationSpec, file: string): boolean {
  return impl.sourcePath === file || impl.methods.some((m) => m.sourcePath === file);
}

/**
 * An entry with no sourcePath of its own is realized in its old implementation's
 * default file. When the receiving implementation names a different file, the
 * entry keeps the old one as its own sourcePath (moving a method is not moving
 * its code) and a notice says so; none is given when the receiving
 * implementation already names that file. Sets the sourcePath on the entries.
 */
function keepRealizedFile(travelling: MethodImplementation[], realizedIn: Map<string, string>, targetImpl: ImplementationSpec): string[] {
  const notices: string[] = [];
  for (const entry of travelling) {
    const file = realizedIn.get(entry.name);
    if (entry.sourcePath || !file || targetImpl.sourcePath === file) continue;
    // The entry keeps the file it is realized in; a receiving implementation
    // that already names that file for another method needs no notice.
    const named = namesFile(targetImpl, file);
    entry.sourcePath = file;
    if (named) continue;
    notices.push(`"${entry.name}" was realized in ${file} (from); "${targetImpl.id}" names ${targetImpl.sourcePath ? targetImpl.sourcePath : 'no file'} (to) — `
      + 'moving a method is not moving its code, so it keeps its old file as its own sourcePath until its code moves.');
  }
  return notices;
}

/** Several method names as one readable list. */
function namedMethods(methods: string[]): string {
  return methods.map((m) => `"${m}"`).join(', ');
}

/** The status the source component's contracts carry, for the note about two homes disagreeing. */
function statusOfContracts(contracts: InterfaceSpec[], component: string): SpecStatus | undefined {
  return contracts.find((i) => i.component === component)?.status;
}

/**
 * The components a set of moved implementation entries reaches — narrative
 * call, register and dispatch targets, and `calls` entries. A reference back
 * into a method moving WITH them lands in the same component, so it is reach
 * nobody has to declare.
 */
function reachOf(entries: MethodImplementation[], from: string, moved: Set<string>): string[] {
  const reach = new Set<string>();
  for (const entry of entries) {
    for (const step of entry.narrative ?? []) {
      const target = (step as { targetComponent?: string }).targetComponent;
      const method = (step as { targetMethod?: string }).targetMethod;
      if (!target) continue;
      if (target === from && method && moved.has(method)) continue;
      reach.add(target);
    }
    for (const call of entry.calls ?? []) {
      const parsed = parseDeclaredCall(call);
      if (!parsed) continue;
      if (parsed.compId === from && moved.has(parsed.methodName)) continue;
      reach.add(parsed.compId);
    }
  }
  return [...reach].sort();
}

/** Whether any prose field this value nests names the old home. */
function namesInProse(value: unknown, named: RegExp): boolean {
  if (Array.isArray(value)) return value.some((v) => namesInProse(v, named));
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value as Record<string, unknown>).some(([key, nested]) => (typeof nested === 'string'
    ? PROSE_FIELDS.has(key) && named.test(nested)
    : namesInProse(nested, named)));
}

/** Judge the resulting source and target components; the hook throws to refuse. */
function judgeMoveResult(hooks: SpecWriteHooks, plan: MethodMovePlan): { refusals: string[]; notices: string[] } {
  const refusals: string[] = [];
  const notices: string[] = [];
  for (const resulting of [plan.edits.get(`component:${plan.source.id}`), plan.edits.get(`component:${plan.target.id}`)]) {
    if (!resulting) continue;
    try {
      const raised = hooks.gate?.('component', resulting.after);
      if (raised?.length) notices.push(...raised);
    } catch (e) {
      // The codes, not the exception: `assess` answers the same question the
      // gate just refused, and a refusal that names only its message cannot be
      // read beside a candidate's.
      const codes = hooks.assess?.('component', resulting.after) ?? [];
      refusals.push(...(codes.length ? codes : [String((e as Error)?.message ?? e)]));
    }
  }
  return { refusals: [...new Set(refusals)], notices };
}

/** One candidate home, and what putting the methods there would cost. */
function weighMoveHome(
  hooks: SpecWriteHooks,
  candidate: ComponentSpec,
  reach: string[],
  dependencyLimit: number,
): MethodMoveCandidate {
  const held = new Set([...(candidate.dependsOn ?? []), ...(candidate.owns ?? [])]);
  const newDependencies = reach.filter((id) => id !== candidate.id && !held.has(id));
  const resulting = { ...candidate, dependsOn: [...(candidate.dependsOn ?? []), ...newDependencies] };
  const refusals = hooks.assess?.('component', resulting) ?? [];
  return {
    component: candidate.id,
    legal: refusals.length === 0,
    newDependencies,
    dependencyCount: resulting.dependsOn.length,
    dependencyLimit,
    refusals,
  };
}

/** One change report per staged edit that actually changes something. */
function moveChangeReports(edits: MoveEdit[], dryRun: boolean): SpecChangeReport[] {
  return edits
    .map((edit) => ({ edit, changes: specChanges(edit.before ?? {}, edit.after) }))
    .filter(({ changes }) => changes.length > 0)
    .map(({ edit, changes }) => ({
      kind: edit.kind,
      id: edit.id,
      written: !dryRun,
      dryRun,
      changes,
      ineffective: [],
      notices: [] as string[],
      warnings: [] as string[],
      respellings: [] as TypeRespelling[],
      testsToRevisit: [] as TestsToRevisit[],
      findingsChecked: false,
      summary: edit.before === null
        ? `${dryRun ? 'Would create' : 'Created'} ${edit.kind} "${edit.id}" to receive the moved methods.`
        : `${dryRun ? 'Would move' : 'Moved'} into ${edit.kind} "${edit.id}": `
          + `${changes.length} change${changes.length === 1 ? '' : 's'}.`,
    }));
}

/**
 * The move as the debt register and the lint allows are keyed by it: each
 * spec the methods left re-homes the findings anchored at a moved method to
 * the spec they arrived in, and `<from>.<method>` becomes `<to>.<method>`
 * wherever a unit names it.
 */
function moveRename(from: string, to: string, methods: string[], plan: MethodMovePlan): IdentityRename {
  return {
    specs: plan.rehomed.map(({ from: left, to: arrived }) => ({ from: left, to: arrived, sites: [...methods] })),
    methods: methods.map((method) => ({ component: from, method, toComponent: to, toMethod: method })),
  };
}

/** The register edits as a clause of the move's summary, or nothing when there were none. */
function registerClause(carried: CarriedRekey[], verb: string): string {
  return carried.length ? `, ${verb} ${carried.length} debt-register key${carried.length === 1 ? '' : 's'}` : '';
}

/** The created specs as a clause of the move's summary, or nothing when it created none. */
function createdClause(created: string[], verb: string): string {
  return created.length ? `, ${verb} ${created.join(' and ')}` : '';
}

/**
 * The contract a target with none receives: `i<to>`, at the status of the
 * contract the methods leave.
 */
function createdContract(target: ComponentSpec, from: string, methods: string[], contracts: InterfaceSpec[]): InterfaceSpec {
  const now = new Date().toISOString();
  const status = statusOfContracts(contracts, from);
  return {
    id: `i${target.id}`,
    name: `${target.name} Interface`,
    description: `The contract of ${target.name}, created by moving ${namedMethods(methods)} here from "${from}".`,
    component: target.id,
    methods: [],
    ...(status ? { status } : {}),
    createdAt: now,
    updatedAt: now,
  } as InterfaceSpec;
}

/**
 * The implementation a receiving contract with none receives: `<to>_impl`, at
 * the status of the implementation the entries leave, inheriting its
 * sourcePath. Entries leaving implementations with DIFFERENT sourcePaths leave
 * the new one's unset instead, and each entry that relied on its old
 * implementation's default keeps that file as its own — never silently realized
 * somewhere else.
 */
function createdImplementation(
  target: ComponentSpec,
  contractId: string,
  from: string,
  travelling: MethodImplementation[],
  implementations: ImplementationSpec[],
  contracts: InterfaceSpec[],
): { spec: ImplementationSpec; named: string; notices: string[] } {
  const ofSource = new Set(contracts.filter((i) => i.component === from).map((i) => i.id));
  const leaving = implementations.filter((impl) => ofSource.has(impl.contract)
    && impl.methods.some((m) => travelling.some((t) => t.name === m.name)));
  const paths = [...new Set(leaving.map((impl) => impl.sourcePath))];
  const inherited = paths.length === 1 ? paths[0] : undefined;
  const notices: string[] = [];
  if (paths.length > 1) {
    for (const entry of travelling) {
      if (entry.sourcePath) continue;
      const home = leaving.find((impl) => impl.methods.some((m) => m.name === entry.name));
      if (home?.sourcePath) entry.sourcePath = home.sourcePath;
    }
    notices.push(`"${target.id}_impl" is created without a sourcePath: the moved entries come from implementations `
      + 'with different ones, so each keeps the file it was realized in as its own sourcePath.');
  }
  const now = new Date().toISOString();
  const status = leaving[0]?.status;
  const spec = {
    id: `${target.id}_impl`,
    name: `${target.name} Implementation`,
    description: `The implementation of ${target.name}, created by moving methods here from "${from}".`,
    contract: contractId,
    ...(inherited ? { sourcePath: inherited } : {}),
    methods: travelling,
    ...(status ? { status } : {}),
    createdAt: now,
    updatedAt: now,
  } as ImplementationSpec;
  const origin = leaving.length === 1 ? ` from "${leaving[0].id}"` : '';
  const named = inherited
    ? `implementation "${spec.id}" (sourcePath ${inherited}, inherited${origin})`
    : `implementation "${spec.id}" (no sourcePath)`;
  return { spec, named, notices };
}

/** The one line a refusal reads by: which rule fired, and the cheapest home that would not. */
function refusedMoveSummary(
  from: string,
  to: string,
  methods: string[],
  refusals: string[],
  alternatives: MethodMoveCandidate[],
): string {
  const cheapest = alternatives.find((c) => c.legal);
  return `Refused: moving ${namedMethods(methods)} from "${from}" to "${to}" is refused by `
    + `${refusals.join(', ')}. Nothing was written. `
    + (cheapest
      ? `The cheapest legal home is "${cheapest.component}" (${cheapest.newDependencies.length} new dependenc`
        + `${cheapest.newDependencies.length === 1 ? 'y' : 'ies'}, ${cheapest.dependencyCount} of ${cheapest.dependencyLimit}).`
      : `No component of this subsystem can take them as they stand — ${alternatives.length} were weighed.`);
}

// ---------------------------------------------------------------------------
// Workspace registry + flat module API (delegates to the current root)
// ---------------------------------------------------------------------------

const workspaces = new Map<string, SpecWorkspace>();

/**
 * Who looked each workspace up, by its key: the MCP sessions whose scope did,
 * and whether any lookup ran outside every session's scope. A workspace a
 * session-less lookup opened is never released by a session.
 */
const workspaceNotes = new Map<string, { sessions: Set<string>; unscoped: boolean }>();

/**
 * The workspace for an explicit project root (created on first use). The
 * scope's session id is noted with it (none outside a session's scope), so a
 * closed session's release knows which workspaces it alone opened.
 */
export function workspaceFor(rootDir: string): SpecWorkspace {
  const key = path.resolve(rootDir);
  let ws = workspaces.get(key);
  if (!ws) {
    ws = new SpecWorkspace(key);
    workspaces.set(key, ws);
  }
  noteLookup(key);
  return ws;
}

/** The roots a workspace is held for right now (for tests of forgetFolder). */
export function heldWorkspaceRoots(): string[] {
  return [...workspaces.keys()];
}

/** Note the current scope's session (or that the lookup ran outside any session) with the workspace under `key`. */
function noteLookup(key: string): void {
  let note = workspaceNotes.get(key);
  if (!note) {
    note = { sessions: new Set(), unscoped: false };
    workspaceNotes.set(key, note);
  }
  const session = getRequestSessionId();
  if (session === null) note.unscoped = true;
  else note.sessions.add(session);
}

/**
 * spec_index.releaseSession — release what a closed session opened: its id is
 * removed from every workspace, and each workspace that was noted with it and
 * is noted with no session any more (and was never looked up outside a
 * session's scope) is evicted, the file store forgetting its kept document
 * parses under no root still held. The next read under such a root builds a
 * fresh workspace from disk. Idempotent; nothing on disk changes.
 */
function indexReleaseSession(session: string): RootRelease {
  // Step 1: evict the workspaces only this session held; every other one is kept.
  const roots: string[] = [];
  for (const [key, note] of workspaceNotes) {
    if (!note.sessions.delete(session) || note.sessions.size > 0 || note.unscoped) continue;
    workspaceNotes.delete(key);
    workspaces.delete(key);
    roots.push(key);
  }
  forgetServedBindingOf(roots);
  const release: RootRelease = { roots, keep: [...workspaces.keys()], session };
  // Step 2: the kept parses under the released roots go, never under a kept root.
  releaseRootFiles(release);
  // Step 3: answer the release.
  return release;
}

/** Forget the last served binding when it is a released root's, so nothing in this module keeps an evicted workspace's binding. */
function forgetServedBindingOf(roots: string[]): void {
  if (lastServedBinding === null || roots.length === 0) return;
  const served = typeof lastServedBinding === 'string' ? lastServedBinding : (lastServedBinding as { root?: string }).root;
  if (served !== undefined && roots.includes(path.resolve(served))) lastServedBinding = null;
}

/**
 * core_orchestrator.releaseSession / spec_loader.releaseSession — give back
 * the memory the spec repository holds only for a closed session (the
 * workspaces and kept document parses looked up in its scope and in no other
 * session's); forwarded 1:1 to the index read face. Answers the roots released
 * and the roots still held.
 */
export function releaseSession(session: string): RootRelease {
  return indexReleaseSession(session);
}

/**
 * spec_index.forgetFolder — forget every workspace whose root is a folder that
 * is gone for good (a rehearsal's copy) or lies under it, with its scan, and the
 * kept parses of the documents under it; forwarded as spec_loader.forgetFolder.
 * A root outside the folder keeps everything it holds, and nothing on disk
 * changes.
 */
export function forgetFolder(directory: string): void {
  // Step 1: the workspaces under the folder, and the last served binding when it is one of theirs.
  const folder = path.resolve(directory);
  const roots = [...workspaces.keys()].filter((root) => root === folder || root.startsWith(folder + path.sep));
  for (const root of roots) {
    workspaces.delete(root);
    workspaceNotes.delete(root);
  }
  forgetServedBindingOf(roots);
  // Step 2: the kept parses of the documents under it.
  forgetSpecDocumentsUnder(folder);
}

/** The binding (or, outside any binding, the root) the last read was served under. */
let lastServedBinding: object | string | null = null;

/**
 * The workspace for the current project root (override, else resolved cwd).
 *
 * A new root BINDING expires the workspace's freshness window: the first read
 * inside each runWithProjectRoot / runWithProjectBinding (or, with no binding,
 * after the resolved root changes) re-checks that tree's file signature instead
 * of trusting a scan up to SIGNATURE_TTL_MS old. That is what lets a caller
 * reading another project's tree (a chained child resolving through its parent,
 * a pin projecting the parent's surfaces) see an edit made outside this process
 * without invalidating the cache itself.
 */
function current(): SpecWorkspace {
  const ws = workspaceFor(getProjectRoot());
  const binding = currentRootBinding() ?? ws.rootDir;
  if (binding !== lastServedBinding) {
    lastServedBinding = binding;
    ws.expireFreshness();
  }
  return ws;
}

/**
 * spec_file_store.invalidateCache — invalidate every workspace's cache and drop the instances. Invalidation must
 * hit the instances themselves (not just the map) because a workspace method
 * may still be mid-flight holding `this` — e.g. saveComponentSpec invalidates
 * globally and then runs normalizeComponentLayout on the same instance, which
 * must rescan rather than serve its stale index.
 */
function storeInvalidateCache(): void {
  for (const ws of workspaces.values()) ws.invalidate();
  // A tree changed outside the save paths: no kept parse is trusted either.
  forgetSpecDocuments();
}

/**
 * What every save path does after its write: drop every workspace's scanned
 * index, so the next read rescans. The documents the save wrote, moved or
 * removed were forgotten by the file store as it wrote them; every other
 * document keeps its parse while its file is unchanged, so the rescan after a
 * save reads only what changed.
 */
function dropScannedIndexes(): void {
  // Invalidate IN PLACE — never clear the registry. A caller holding a
  // workspaceFor() reference (tests, the hosted server's per-project scopes)
  // must keep receiving invalidations; evicting the instance orphaned such
  // references on a permanently-stale index whose path lookups then
  // mis-routed writes into specs/default fallbacks.
  for (const ws of workspaces.values()) ws.dropIndexAfterSave();
}

/** spec_loader.invalidateCache — forwarded 1:1 to the file store's write face. */
export function invalidateSpecCache(): void {
  storeInvalidateCache();
}

/**
 * spec_file_store.lockBoundTree — take the cross-process write lock of the bound
 * project's tree, then make every workspace re-read its tree's file signature
 * on its next scan: a write that follows reads what another session wrote
 * before it, never a cache still inside its time-to-live.
 */
function storeLockSpecTree(): void {
  lockTreeFile(getProjectRoot());
  for (const ws of workspaces.values()) ws.expireFreshness();
}

/** spec_loader.lockTree — forwarded 1:1 to the file store's write face. */
export function lockTree(): void {
  storeLockSpecTree();
}

/** spec_loader.readProjectSystem — the L0 a system id names (this project's, or a member's read from its root), or why none answers. */
export function readProjectSystem(id: string): ProjectSystemRead {
  return current().readProjectSystem(id);
}

/** spec_loader.unlockTree — release the bound project's tree write lock. */
export function unlockTree(): void {
  unlockTreeFile(getProjectRoot());
}

/** spec_loader.touchTree — renew this process's hold of the bound project's tree write lock, forwarded 1:1 to the file store. */
export function touchTree(): boolean {
  // Step 1: renew the write lock under the bound project root.
  return touchTreeFile(getProjectRoot());
}

/** spec_loader.inspectLock — the bound project's tree write lock as its file stands, or null. */
export function inspectLock(): TreeLockState | null {
  return inspectLockFile(getProjectRoot());
}

export function getLoaderIssues(): ValidationIssue[] {
  return current().issuesOfScan();
}

export function scanAllSpecs(options?: SpecScanOptions): SpecIndex {
  return current().scanAll(options);
}

/** What a spec scan read: the spec folders it walked and the configuration and input files beside them, by path. */
export interface ScanInputs {
  dirs: string[];
  files: string[];
  /** Whether the scan was made under the reading of older configurations bound now, and every spec document, folder and file it read is still as it read them. */
  standing: boolean;
}

/** core_orchestrator.scanInputs — what the last scan of the bound project read: its spec folders and the configuration and input files beside them. */
export function scanInputs(): ScanInputs {
  return current().scannedInputs();
}

export function resolveSubprojectForNamespace(namespace: string): string | null {
  return current().resolveSubprojectForNamespace(namespace);
}

export function getSubsystemPath(id: string): string {
  return current().getSubsystemPath(id);
}

export function getComponentPath(id: string, subsystemId?: string): string {
  return current().getComponentPath(id, subsystemId);
}

export function getInterfacePath(id: string, componentId?: string): string {
  return current().getInterfacePath(id, componentId);
}

export function getImplementationPath(id: string, contractId?: string): string {
  return current().getImplementationPath(id, contractId);
}

export function getTypePath(id: string, subsystemId?: string, group?: string): string {
  return current().getTypePath(id, subsystemId, group);
}

export function getGroupPath(id: string, subsystemId?: string, parentId?: string, holds?: GroupMemberKind): string {
  return current().getGroupPath(id, subsystemId, parentId, holds);
}

export function loadSystemSpec(): SystemSpec | null {
  return current().loadSystemSpec();
}

export function saveSystemSpec(spec: SystemSpec): void {
  current().saveSystemSpec(spec);
}

export function loadSubsystemSpecs(): SubsystemSpec[] {
  return current().loadSubsystemSpecs();
}

export function loadSubsystemSpec(id: string): SubsystemSpec | null {
  return current().loadSubsystemSpec(id);
}

export function deleteSubsystemSpec(id: string): boolean {
  return current().deleteSubsystemSpec(id);
}

export function loadComponentSpecs(): ComponentSpec[] {
  return current().loadComponentSpecs();
}

export function loadComponentSpec(id: string): ComponentSpec | null {
  return current().loadComponentSpec(id);
}

export function saveComponentSpec(spec: ComponentSpec, opts?: SaveSpecOptions): string[] {
  return current().saveComponentSpec(spec, opts);
}

export function deleteComponentSpec(id: string): boolean {
  return current().deleteComponentSpec(id);
}

export function loadInterfaceSpecs(): InterfaceSpec[] {
  return current().loadInterfaceSpecs();
}

export function loadInterfaceSpec(id: string): InterfaceSpec | null {
  return current().loadInterfaceSpec(id);
}

export function saveInterfaceSpec(spec: InterfaceSpec, opts?: SaveSpecOptions): string[] {
  return current().saveInterfaceSpec(spec, opts);
}

export function deleteInterfaceSpec(id: string): boolean {
  return current().deleteInterfaceSpec(id);
}

export function loadImplementationSpecs(): ImplementationSpec[] {
  return current().loadImplementationSpecs();
}

export function loadImplementationSpec(id: string): ImplementationSpec | null {
  return current().loadImplementationSpec(id);
}

export function saveImplementationSpec(spec: ImplementationSpec, opts?: SaveSpecOptions): string[] {
  return current().saveImplementationSpec(spec, opts);
}

export function deleteImplementationSpec(id: string): boolean {
  return current().deleteImplementationSpec(id);
}

export function loadTypeSpecs(): TypeSpec[] {
  return current().loadTypeSpecs();
}

export function loadTypeSpec(id: string): TypeSpec | null {
  return current().loadTypeSpec(id);
}

/** The second half of every duplicate type id (two subsystems declaring one id), with its file. */
export function loadDuplicateTypeSpecs(): DuplicateTypeSpec[] {
  return current().loadDuplicateTypeSpecs();
}

/** ispec_loader.resolveSubsystemExports — one subsystem's resolved export table, forwarded 1:1 to the export index. */
export function resolveSubsystemExports(subsystemId: string): ResolvedExportTable {
  return resolveSubsystemExportTable(subsystemId);
}

/** ispec_loader.resolveProjectExports — a project's resolved L0 export table, forwarded 1:1 to the export index. */
export function resolveProjectExports(project?: string): ResolvedExportTable {
  return resolveProjectExportTable(project);
}

/** ispec_loader.exportUsage — one consumer's references into one producer, forwarded 1:1 to the export index. */
export function exportUsage(consumer: string, producer: string): ExportUsage {
  return exportUsageOf(consumer, producer);
}

/**
 * ispec_loader.pinnedUsage — one consumer's references into a producer the
 * scan did not read, counted by the public name they spell (stage 8),
 * forwarded 1:1 to the export index.
 */
export function pinnedUsage(consumer: string, alias: string): ExportUsage {
  return pinnedUsageOf(consumer, alias);
}

/** ispec_loader.graph — the project graph of the current scan, forwarded 1:1 to the project family index. */
export function graph(): ProjectFamily {
  return projectFamilyGraph();
}

/** ispec_index.listProjectRoots — the project roots the current scan read, bound root first. */
export function listProjectRoots(): ScannedProjectRoot[] {
  return current().listProjectRoots();
}

/** ispec_loader.holdsDesign / ispec_tree_portal.holdsDesign — forwarded 1:1 to the index. */
export function holdsDesign(): boolean {
  return current().holdsDesign();
}

export function saveTypeSpec(spec: TypeSpec): string[] {
  return current().saveTypeSpec(spec);
}

export function dryRunSerializeSpecs(include?: (specId: string) => boolean): ValidationIssue[] {
  return current().dryRunSerializeSpecs(include);
}

/** Project the current project's spec tree into a level-filtered WebGraphModel,
 *  forwarded to the architecture diagrams component's pure graph projection
 *  (core_orchestrator → architecture_diagrams). */
export function buildProjectGraph(level: number): WebGraphModel {
  return buildGraphModel(level);
}

/**
 * Report whether the CURRENTLY BOUND project root is a chained subproject of a
 * parent project (parent root + mounting subsystem id), or null for a genuine
 * top root (icore_orchestrator/icore_portal.resolveChainingParent). Read-only
 * detection through the spec loader's chaining walk — never rebinds, never
 * mutates.
 *
 * Reach: the parent is out of bounds for a hosted request whose credential is
 * narrowed to the child, and so is anything above the request's top project
 * root — both answer null, exactly as a top root would, and neither is so much
 * as probed: a narrowed request returns before the walk, and every other walk
 * stops at the request's top root. Every caller that reads above the bound root
 * through here (validation, surface freshness, pinning, the bind-time
 * announcement) inherits the gate instead of having to remember it.
 */
export function resolveChainingParent(): ChainingParentRef | null {
  const reach = getRequestParentReach();
  if (reach && !reach.parentReach) return null;
  return findChainingParent(getProjectRoot(), reach?.topRoot);
}

/** Whether a lock is in force, void, or absent. */
export type LockState = 'unlocked' | 'locked' | 'stale';

/**
 * The resolved verdict on a project's lock, plus the evidence it was decided
 * from. `stale` covers a record the own design or policy it was approved
 * under moved past.
 */
export interface LockStatus {
  state: LockState;
  /** The persisted record, or null when the project was never locked. */
  record: LockRecord | null;
  /** The approval identity the caller computed now — what `state` was decided against. */
  current: StateId;
}

/**
 * Resolve the project's lock into one of three honest states, comparing the
 * recorded approval identity against the one the caller computed now
 * (validator_portal.computeApprovalId). Nothing is hashed here: the approval
 * identity is the validator's, because the policy it covers is the
 * validator's to project. Only a format-4 record reaches the comparison: the
 * lock store refuses an earlier one, naming `wairon upgrade`.
 *
 * The ONE authority for the question "is this project locked?". Before this, the
 * promote gate compared StateIds while the project config view answered from the mere
 * EXISTENCE of a record — so a project whose specs changed after locking still
 * reported itself locked, and the freeze it claimed did not exist. Two answers to
 * one question is how a time-of-check gap gets reintroduced after being closed, so
 * every caller now shares this.
 */
export function readLockState(current: StateId): LockStatus {
  const record = readLockRecord();
  if (!record) return { state: 'unlocked', record: null, current };
  return { state: stateIdEquals(record.stateId, current) ? 'locked' : 'stale', record, current };
}

/**
 * core_orchestrator.writeLockRecord — the lock record written through the lock
 * store. The approval portal publishes THIS function, so a Portal never reaches
 * the store's write itself: writes route through the Orchestrator.
 */
export function writeLockRecord(record: LockRecord): void {
  persistLockRecord(record);
}

/**
 * core_orchestrator.renderDiagram — the spec tree rendered in the requested
 * format by the architecture diagrams, with the relation health passed through
 * (only the canvas draws it). The spec tree portal publishes this function.
 */
export function renderDiagram(format: DiagramFormat, relations?: ProjectRelations[]): string {
  return renderArchitectureDiagram(format, relations);
}

/**
 * core_orchestrator.renderTypeDiagrams — the project's types drawn as Mermaid
 * per type group by the architecture diagrams. The spec tree portal publishes
 * this function.
 */
export function renderTypeDiagrams(): TypeDiagram[] {
  return renderArchitectureTypeDiagrams();
}

/**
 * spec_tree_portal.familyMembers — the members the bound project declares, from the family graph
 * alone (architecture_diagrams.familyMembers); no validation runs.
 */
export function familyMembers(): FamilyMember[] {
  return architectureFamilyMembers();
}

// ---------------------------------------------------------------------------
// Project configuration writes (icore_orchestrator createProjectConfig …
// markSelectionsBundled). Each is one intent-level write through the project
// config Repository, the only way into .wai/project.yaml. The core portal
// routes every published configuration write through here.
// ---------------------------------------------------------------------------

/** Write a fresh configuration for a project that has none; refuses when one exists. */
export function createProjectConfig(config: ProjectConfig): void {
  projectConfigRepository.create(config);
}

/** Select a pack by name, moving a re-selected pack last; returns whether an earlier selection was replaced. */
export function upsertPackSelection(selection: PackSelection): boolean {
  return projectConfigRepository.upsertPackSelection(selection);
}

/** Deselect a pack by name, leaving path references alone; returns whether anything was dropped. */
export function removePackSelection(packName: string): boolean {
  return projectConfigRepository.removePackSelection(packName);
}

/** Set the governing `projectType`. */
export function setProjectType(projectType: string): void {
  projectConfigRepository.setProjectType(projectType);
}

/** Set the project's human-readable `name` and, when given, its `description`. */
export function describeProject(name: string, description?: string): void {
  projectConfigRepository.describeProject(name, description);
}

/**
 * core_orchestrator.setNetwork — declare (or, with null, remove) the bound
 * project's network, through the project config Repository. Returns whether
 * it wrote.
 */
export function setNetwork(network: NetworkDeclaration | null): boolean {
  return projectConfigRepository.setNetwork(network);
}

/**
 * core_orchestrator.reviseRules — one granular change to the bound project's
 * rules, written through the project config Repository. `defaults` is each
 * rule code's default severity, so a lowering is told apart.
 */
export function reviseRules(change: RulesChange, defaults: Record<string, string>, dryRun: boolean): RulesRevision {
  return projectConfigRepository.reviseRules(change, defaults, dryRun);
}

/**
 * core_orchestrator.reviseDebt — one change to the conformance debt register,
 * written through the project config Repository. `carryable` is the codes the
 * active rule set declares carryable.
 */
export function reviseDebt(change: DebtChange, carryable: string[], dryRun: boolean): DebtRevision {
  return projectConfigRepository.reviseDebt(change, carryable, dryRun);
}

/**
 * reviseProject steps 7-8: what refuses the history settings a change states:
 * logEntries or checkpoints below 1, and log or logEntries under a hosting
 * server's placement, whose history is the instance audit.
 */
function historyProblems(change: ProjectChange): string[] {
  const history = change.history;
  if (history === undefined) return [];
  const problems: string[] = [];
  const atLeastOne = (value: number | undefined): boolean => value === undefined || (Number.isInteger(value) && value >= 1);
  if (!atLeastOne(history.logEntries)) problems.push('history.logEntries is at least 1');
  if (!atLeastOne(history.checkpoints)) problems.push('history.checkpoints is at least 1');
  if (stagesPlaced() && (history.log !== undefined || history.logEntries !== undefined)) {
    problems.push("on a hosting server only history.checkpoints applies: a hosted project's history is the instance audit, which follows the instance's audit policy, never a project setting");
  }
  return problems;
}

/** reviseProject step 4: a hosted stage is no branch — it lives in the stage store. */
function branchedStages(stages: readonly StageDeclaration[]): string[] {
  return stages.filter((s) => s.branch !== undefined).map((s) =>
    `the stage "${s.name}" names the branch "${s.branch}": a hosted project's stages live in its stage store, never on a branch`);
}

/**
 * core_orchestrator.reviseProject — one change to the bound project's own
 * settings, through the project config Repository. A ladder change (`stages`)
 * is judged first (ProjectConfig.ladderProblems) and refused, writing nothing,
 * naming each problem; the revision then carries one note per stage removed.
 * History settings are refused, writing nothing, when logEntries or checkpoints
 * is below 1, and under a hosting server's placement when they state log or
 * logEntries (a hosted project's history is the instance audit).
 */
export function reviseProject(change: ProjectChange, dryRun: boolean): ProjectRevision {
  // Steps 7-8: history settings that cannot be written are refused, writing nothing.
  const historyRefusals = historyProblems(change);
  if (historyRefusals.length > 0) {
    throw new WaironError(`Refusing the history settings at ${getProjectRoot()}: ${historyRefusals.join('; ')}.`);
  }
  // Step 1: a change that states no ladder is the Repository's alone.
  if (change.stages === undefined) return projectConfigRepository.reviseProject(change, dryRun);
  // Step 2: a git checkout names a branch for every stage. Under a hosting server's stage
  // placement it counts as none: that project's stages live in its stage store.
  const hostedStages = stagesPlaced();
  const inGit = !hostedStages && gitHead.head(getProjectRoot()) !== undefined;
  // Step 3: the configuration as stored, for the ladder in force.
  const stored = projectConfigRepository.load();
  // Steps 4-6: judge the ladder change; refuse it whole.
  const problems = [
    ...(stored === null ? [] : ladderProblems(stored, change.stages, inGit)),
    ...(hostedStages ? branchedStages(change.stages) : []),
  ];
  if (problems.length > 0) {
    throw new WaironError(`Refusing the stage ladder change at ${getProjectRoot()}: ${problems.join('; ')}.`);
  }
  // Step 9: write through the Repository.
  const revision = projectConfigRepository.reviseProject(change, dryRun);
  // Step 10: a stage the change removed keeps its versions in the store.
  const kept = new Set(change.stages.map((stage) => stage.name));
  const stageNotes = stageLadder(stored ?? {}).filter((stage) => stage.name !== 'dev' && !kept.has(stage.name)).map((stage) =>
    `The stage "${stage.name}" is removed from the ladder: its versions stay in the store, held by no stage, until pruned; no consumer pinning it was looked for (consumers pin stages with the stage pins to come).`);
  // Steps 11-16: the family's ladders compared with the new one (a ladder change always reaches here).
  const familyNotes = familyLadderNotes(change.stages, inGit);
  // Step 17: the revision with its stage and family notes.
  return { ...revision, stageNotes: [...stageNotes, ...familyNotes] };
}

/**
 * reviseProject steps 10-14: a note for each project member counted as
 * contained (stored inside the bound root, or a `../` member in its own git
 * repository) whose ladder differs from the new one, and for the parent when
 * this project is a member stored inside that parent's root whose ladder
 * differs: each stage one lacks that the other has, and in git each stage on
 * another branch. A note, never a refusal.
 */
function familyLadderNotes(ladder: StageDeclaration[], inGit: boolean): string[] {
  const root = path.resolve(getProjectRoot());
  // Step 10: the project graph — the bound root's contained and `../` project members.
  let members: ProjectNode[];
  try {
    members = graph().nodes.filter((n) => n.parent === '' && !n.pathExternal);
  } catch {
    members = [];
  }
  // Step 11: the repositories holding this root and each `../` member's root.
  const repository = gitSource.repositoryRoot(root);
  const counted = members.filter((n) => isWithin(root, n.directory) || (repository !== null && sameDir(gitSource.repositoryRoot(n.directory), repository)));
  // Step 12: a parent that declares this project inside its own root.
  const parent = resolveChainingParent();
  const notes: string[] = [];
  // Steps 13-14: each such project's ladder, read with its root bound, compared with the new one.
  for (const member of counted) {
    const differences = ladderDifferences(ladder, ladderAt(member.directory), inGit);
    if (differences.length > 0) notes.push(`The member "${member.mountAlias}" moves with this project, but its ladder differs from the new one: ${differences.join('; ')}. Change its ladder to match, at its own root — \`wairon stage check\` fails a member whose ladder differs, and a promotion refuses a member lacking a stage.`);
  }
  if (parent !== null) {
    const differences = ladderDifferences(ladder, ladderAt(parent.parentRoot), inGit);
    if (differences.length > 0) notes.push(`This project is the member "${parent.alias}" stored inside its parent at ${parent.parentRoot}, which it moves with, but the new ladder differs from the parent's: ${differences.join('; ')}. Change one ladder to match, each at its own root.`);
  }
  return notes;
}

/** A project's ladder, read with its root bound read-only; the caller's binding restored. */
function ladderAt(directory: string): StageDeclaration[] {
  return stageLadder(runWithProjectRoot(directory, () => projectConfigRepository.load()) ?? {});
}

/** Each stage one ladder lacks that the other has, and in git each stage mapped to another branch. */
function ladderDifferences(mine: StageDeclaration[], theirs: StageDeclaration[], inGit: boolean): string[] {
  const out: string[] = [];
  for (const stage of mine) {
    const other = theirs.find((s) => s.name === stage.name);
    if (!other) out.push(`it lacks the stage "${stage.name}"`);
    else if (inGit && other.branch !== stage.branch) out.push(`its stage "${stage.name}" is the branch "${other.branch ?? '(none)'}", not "${stage.branch ?? '(none)'}"`);
  }
  for (const stage of theirs) {
    if (!mine.some((s) => s.name === stage.name)) out.push(`it has the stage "${stage.name}", which the new ladder lacks`);
  }
  return out;
}

/** Whether two directories are the same, case-folded where the filesystem folds case. */
function sameDir(a: string | null, b: string): boolean {
  if (a === null) return false;
  const fold = (d: string) => (process.platform === 'win32' ? path.resolve(d).toLowerCase() : path.resolve(d));
  return fold(a) === fold(b);
}

/** Record the profile selection hosted policy applied. */
export function recordProfileSelection(selection: ProjectProfileSelection): void {
  projectConfigRepository.recordProfileSelection(selection);
}

/** Set `execution.tier`. */
export function setExecutionTier(tier: string): void {
  projectConfigRepository.setExecutionTier(tier);
}

/** Register a legacy pack path reference when it is absent; returns whether it was added. */
export function registerPackRef(ref: string): boolean {
  return projectConfigRepository.registerPackRef(ref);
}

/** Drop a legacy pack path reference that matches exactly; returns whether anything was dropped. */
export function deregisterPackRef(ref: string): boolean {
  return projectConfigRepository.deregisterPackRef(ref);
}

/** Record bundled packs on their selections in place, in one write. */
export function markSelectionsBundled(bundled: PackSelection[]): void {
  projectConfigRepository.markSelectionsBundled(bundled);
}

/**
 * Declare the bound project's id through the project config Repository:
 * refused for a malformed id or when a different id is already declared, a
 * no-op when the same one is. Returns whether it wrote.
 */
export function setProjectId(id: string): boolean {
  return projectConfigRepository.setId(id);
}

/**
 * Declare one external of the bound project under an alias through the project
 * config Repository: refused for a malformed alias or producer id, or when the
 * alias holds a different declaration, a no-op when it holds the same one.
 * Returns whether it wrote.
 */
export function declareExternal(alias: string, declaration: ExternalDeclaration): boolean {
  return projectConfigRepository.declareExternal(alias, declaration);
}

/**
 * core_orchestrator.importNames — add public names to the `use` of the bound
 * project's external or member under an alias, through the project config
 * Repository: refused for a malformed name or an undeclared alias, a no-op for
 * names already imported. Returns whether it wrote.
 */
export function importNames(alias: string, names: string[]): boolean {
  return projectConfigRepository.importNames(alias, names);
}

/**
 * core_orchestrator.renameProjectId — move the bound project's id through the
 * project config Repository, the old one kept in previousIds: refused for a
 * malformed new id or when the project no longer answers to the old one, a
 * no-op once done. The rename migration's write; it touches no reference and
 * no lock. Returns whether it wrote.
 */
export function renameProjectId(from: string, to: string): boolean {
  return projectConfigRepository.renameId(from, to);
}

/** core_orchestrator.renameAlias — rekey one member or external alias of the bound project, value and place kept. Returns whether it wrote. */
export function renameAlias(from: string, to: string): boolean {
  return projectConfigRepository.renameAlias(from, to);
}

/** core_orchestrator.repointExternal — revise one external's producer id and explicit source, `use` and description kept. Returns whether it wrote. */
export function repointExternal(alias: string, project: string | null, source: ExternalSource | null): boolean {
  return projectConfigRepository.repointExternal(alias, project, source);
}

/** core_orchestrator.removeExternal — remove one external declaration of the bound project. Returns whether it wrote. */
export function removeExternal(alias: string): boolean {
  return projectConfigRepository.removeExternal(alias);
}

/** core_orchestrator.removeMember — remove one member declaration of the bound project, its directory left as it is. Returns whether it wrote. */
export function removeMember(alias: string): boolean {
  return projectConfigRepository.removeMember(alias);
}

/**
 * Compute the CURRENT spec-tree state hash of the project at the given root
 * (icore_orchestrator/icore_portal.computeStateIdAt). The root is bound
 * strictly READ-ONLY for the duration of the computation via the async-scoped
 * project-root binding, which restores the previous binding unconditionally —
 * also on failure paths. Returns null when the root holds no loadable spec
 * tree.
 */
export function computeStateIdAt(root: string): string | null {
  const resolved = path.resolve(root);
  return runWithProjectRoot(resolved, () => {
    // Fresh read of THAT root's tree: never serve a stale cache as "current".
    workspaceFor(resolved).invalidate();
    const system = loadSystemSpec();
    if (!system) return null;
    const s = computeStateId();
    return `${s.algorithm}:${s.digest}`;
  });
}

export function deleteTypeSpec(id: string): boolean {
  return current().deleteTypeSpec(id);
}

export function loadGroupSpecs(): GroupSpec[] {
  return current().loadGroupSpecs();
}

export function loadGroupSpec(id: string): GroupSpec | null {
  return current().loadGroupSpec(id);
}

export function saveGroupSpec(spec: GroupSpec, opts?: SaveSpecOptions): void {
  current().saveGroupSpec(spec, opts);
}

/** Rename a group with its folder, its types' group and its children's parent. */
export function renameGroup(id: string, newId: string): string[] {
  return current().renameGroup(id, newId);
}

export function moveGroup(spec: GroupSpec, beneath: string[]): void {
  current().moveGroup(spec, beneath);
}

export function collectPromotableSpecs(scopeSubsystem?: string): PromotableSpec[] {
  return current().collectPromotableSpecs(scopeSubsystem);
}

export function applySpecStatus(kind: SpecKind, id: string, status: SpecStatus): void {
  current().applySpecStatus(kind, id, status);
}

export function snapshotSpecFiles(): Map<string, string> {
  return current().snapshotSpecFiles();
}

/** ispec_loader.signatureFacts — forwarded 1:1 to the index read face. */
export function signatureFacts(): SignatureFacts {
  return current().signatureFacts();
}

/** ispec_loader.typeSpellingFacts — forwarded 1:1 to the index read face. */
export function typeSpellingFacts(): TypeSpellingFacts {
  return current().typeSpellingFacts();
}

/** Restore files captured by snapshotSpecFiles(). Caller invalidates the cache. */
export function restoreSpecFiles(snapshot: Map<string, string>): void {
  for (const [file, content] of snapshot) {
    ioFiles.writeText(file, content);
  }
}

export function findLegacySpecFiles(): LegacySpecFile[] {
  return current().findLegacySpecFiles();
}

/**
 * core_orchestrator.findOrphanedSpecFiles — the bound tree's spec files left
 * standing while its specs folder holds no L0: what `validate` and
 * `lock-check` report as an error instead of reading the tree as empty.
 */
export function findOrphanedSpecFiles(): string[] {
  return current().findOrphanedSpecFiles();
}

/**
 * spec_loader.loadSpec / icore_orchestrator.loadSpec — one stored spec of the
 * named kind in the bound tree, or null: for a caller that holds the kind as
 * data. The L0 is a singleton, so its id is informational.
 */
export function loadSpec(kind: WritableSpecKind, id: string): StoredSpec | null {
  const workspace: SpecWorkspace = current();
  return workspace.load(kind, id);
}

/**
 * spec_loader.saveSpec / icore_orchestrator.saveSpec — persist one spec through
 * the typed writer of its kind and answer with its placement notices. Ungated:
 * the authoring seam judges before it calls this.
 */
export function saveSpec(kind: WritableSpecKind, spec: StoredSpec): string[] {
  const workspace: SpecWorkspace = current();
  return workspace.save(kind, spec);
}

/**
 * spec_loader.deleteSpec / icore_orchestrator.deleteSpec — delete one spec
 * document of the named kind; false when none was stored. The L0 is refused.
 */
export function deleteSpec(kind: WritableSpecKind, id: string, dryRun?: boolean): boolean {
  const workspace: SpecWorkspace = current();
  return workspace.delete(kind, id, dryRun);
}

/**
 * spec_loader.rewriteInPlace — rewrite many specs where they stand and delete
 * others under one scan of the tree; forwarded 1:1 to the file store's write face.
 */
export function rewriteInPlace(writes: SpecWrite[], deletes: SpecRef[]): string[] {
  const workspace: SpecWorkspace = current();
  return workspace.rewriteSpecsInPlace(writes, deletes);
}

export function updateSpec(
  kind: WritableSpecKind,
  id: string,
  delta: Record<string, any>,
  hooks?: SpecWriteHooks,
  dryRun?: boolean,
): SpecChangeReport {
  return current().updateSpec(kind, id, delta, hooks, dryRun);
}

/**
 * icore_orchestrator.moveMethods — move contract methods from one component to
 * another in the bound tree, and every reference with them. All-or-nothing: a
 * failed write restores what it already wrote, because a half-moved method
 * leaves callers naming a home it no longer has.
 */
/** spec_loader.normalizeReferences — forwarded 1:1 to the file store's write face. */
export function normalizeReferences(kind: WritableSpecKind, id: string): boolean {
  return current().writeCanonicalReferences(kind, id);
}

/** spec_loader.rewriteReferences — forwarded 1:1 to the file store's write face. */
export function rewriteReferences(kind: WritableSpecKind, id: string, edits: ReferenceEdit[]): boolean {
  return current().respellReferences(kind, id, edits);
}

/**
 * Inside a hosted request, judge every spec a multi-spec write would change —
 * by kind and id, as the loader keys them — against the request's write reach
 * before the first write, refusing (SubsystemWriteDenied) with every subsystem
 * it may not change named. `projectRung` adds a write of project configuration
 * (the debt register). Outside a hosted request nothing is judged.
 */
/**
 * The one sentence a write answers for an id no project in reach holds — the
 * missing half of core_orchestrator.crossProjectWriteRefusal, shared by every
 * write tool so a missing spec reads the same whichever tool was asked. A
 * hint, when given, follows the sentence.
 */
export function missingSpecSentence(kind: string, id: string, hint?: string): string {
  const unparsed = unparsedSpecSentence(kind, id, getLoaderIssues());
  if (unparsed) return unparsed;
  // The one spec spelled another way (letter case, or its name), named as the id to use.
  const other = current().spelledAs(kind, id);
  const missing = other ? `${kind} "${id}" — did you mean "${other}"?` : `${kind} "${id}".`;
  return `spec-missing: this project has no ${missing}${hint ? ` ${hint}` : ''} Nothing was written.`;
}

/**
 * core_orchestrator.crossProjectWriteRefusal — the project boundary of every
 * authored write: the sentence refusing a write any of whose targets lives in
 * another project (a member's spec, or one named through an external's alias),
 * naming that project's folder and the call to make in a session there; with
 * `existing`, also a target the bound project does not hold (another project's
 * when only a member holds that bare id, else missing); or undefined when
 * every target passes. Reads only.
 */
export function crossProjectWriteRefusal(targets: { kind: string; id: string }[], tool: string, call?: string, existing?: boolean): string | undefined {
  return current().crossProjectWriteRefusal(targets, tool, call, existing);
}

/** core_orchestrator.crossProjectWriteRefusal's sentence for a qualified id a write cannot take across (a legacy L1 mount's). */
export function foreignSpecRefusal(id: string, call: string): string {
  return current().foreignSpecRefusal(id, call);
}

/** Refuses a contract or implementation that lives in a git part (read-only here) before anything is written. */
export function assertContractsWritable(targets: { kind: 'interface' | 'implementation'; id: string }[]): void {
  current().assertContractsWritable(targets);
}

export function assertSpecsInReach(targets: { kind: string; id: string }[], what: string, projectRung = false): void {
  if (!getWriteReach()) return;
  const ws = current();
  const writable = ['system', 'subsystem', 'component', 'interface', 'implementation', 'type'];
  const owners = targets.map((t) => ws.specOwner(t.kind, t.kind === 'system' ? null
    : (writable.includes(t.kind) ? ws.load(t.kind as WritableSpecKind, t.id) as { id: string } | null : null) ?? { id: t.id }));
  if (projectRung) owners.push(ws.specOwner('system', null));
  assertSpecWritesPermitted(owners, what);
}

export function moveMethods(
  from: string,
  to: string,
  methods: string[],
  hooks?: SpecWriteHooks,
  dryRun?: boolean,
): MethodMoveReport {
  return current().moveMethods(from, to, methods, hooks, dryRun);
}

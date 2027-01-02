import { files as ioFiles } from '../io/index.js';
import * as os from 'os';
import * as path from 'path';
import type { ExternalConsumer } from '../models/project-family.js';
import {
  saveSystemSpec,
  saveSpec,
  loadSubsystemSpec,
  loadSubsystemSpecs,
  loadSystemSpec,
  loadComponentSpec,
  loadComponentSpecs,
  loadInterfaceSpec,
  loadInterfaceSpecs,
  loadImplementationSpec,
  loadImplementationSpecs,
  saveComponentSpec,
  saveInterfaceSpec,
  saveImplementationSpec,
  getComponentPath,
  getInterfacePath,
  getImplementationPath,
  invalidateSpecCache,
  assertContainedProjectPath,
  loadTypeSpecs,
  loadTypeSpec,
  loadGroupSpecs,
  loadGroupSpec,
  getGroupPath,
  renameGroup,
  moveGroup,
  groupChain,
  loadDuplicateTypeSpecs,
  getTypePath,
  deleteSpec,
  scanAllSpecs,
  specIndexRetiredBy,
  resolveSubsystemExports,
  resolveProjectExports,
  getSubsystemPath,
  // The member moves read the graph and write through the spec repository's
  // maintenance writes.
  graph,
  normalizeReferences as normalizeSpecReferences,
  rewriteReferences as rewriteSpecReferences,
  // The ONE reference-field table (see core/specs.ts). A rename drives it
  // over raw files, a move over the typed store; the list of where a spec
  // names another spec is written once so neither can go stale alone.
  specKind,
  rewriteSpecRefs,
  // The ONE type-expression position table, and the token respelling inside a type string.
  typeExpressionSlots,
  respellTypeNames,
  type RefPosition,
  type SpecRefKind,
  type WritableSpecKind,
  assertSpecsInReach,
  assertContractsWritable,
  PartReadOnly,
  signatureFacts,
  crossProjectWriteRefusal,
  foreignSpecRefusal,
  missingSpecSentence,
  listProjectRoots,
  forgetFolder,
} from './specs.js';
import { extensionPointMethods } from './reference-reader.js';
import { aiPathsAt } from '../config/paths.js';
// Which of a contract's implements entries name a component of this project.
import { isLocalEntry } from './rules/read-model.js';
// git_source_adapter (stage 8): a git member's commit resolved and fetched.
import * as gitSource from './adapters/git-source.js';
import { projectConfigRepository, projectConfigRepositoryAt } from '../config/project-config.js';
import { getProjectRoot, runWithProjectRoot, ensureDir, listFilesRecursive, removeFile, renamePath, restoreFile, ignoreWriteLock } from '../utils/fs.js';
import { readYamlFile, writeYamlFile } from '../utils/yaml.js';
import { WaironError } from '../utils/errors.js';
import { identifierProblem, reservedWordProblem } from '../models/identifiers.js';
import { castingVoters, methodCodeNames, ownContractMethodNames, ownTypeMethodNames, siblingNamesOf, type VotingContract } from '../models/method-names.js';
import { languageOfSourcePath } from '../models/code-model.js';
import { aliasGrammarProblem, admits, catalogueFolder, declaredMembers, DesignDepthSchema, methodCasingFor, readExternalSource, type ExternalDeclaration, type ExternalSource, effectiveProjectId, memberLocationOf, parseMemberSource, requiredPolicies, EXTERNAL_ALIAS_RE, type InternalizeDestination, type MemberDeclaration, type MemberKind, type MemberStorage, type PackRequirement, type PackSelection, type ProjectConfig } from '../models/project.js';
// extension_orchestrator: the installed packs a member's required packs are pinned from.
import { listInstalledPacks, loadProjectExtensions } from './extensions.js';
// The built-in subsystem profiles, so internalize stamps only a profile a subsystem can hold.
import { BUILTIN_PROFILES } from './rules/types.js';
import type { InstalledPack } from './packstore.js';
import { isNewerVersion } from '../utils/version.js';
import { isTypeVocabulary } from '../models/type-grammar.js';
import { rekeyAnchor, type CarriedRekey, type IdentityRename } from '../models/identity-rename.js';
import {
  SpecIdSchema,
  PUBLIC_NAME_RE,
  groupPlacementProblem,
  SURFACE_AUDIENCES,
  nameKey,
  type ComponentSpec,
  type GroupSpec,
  type ImplementationSpec,
  type InterfaceSpec,
  type ProjectFamily,
  type ReferenceEdit,
  type SubsystemSpec,
  type SystemSpec,
  type TypeSpec,
  deriveMethodSignature,
  qualifiedTypeId,
  resolveTypeRef,
  type TypeRefResolution,
  type TypeRefSite,
  typeMatchesRef,
  extractTypeIdentifiers,
  methodTypeRefs,
  type ExportUse,
  type SpecRef,
  parseDeclaredCall,
  transportKind,
  l0ExportName,
  type Transport,
} from '../models/index.js';
import { ownGet } from '../utils/own.js';
import * as YAML from 'yaml';

// ---------------------------------------------------------------------------
// Project provisioning (sdd_core, used by sdd_host)
//
// provisionProject bootstraps a fresh isolated project at the currently-bound
// root: a default project.yaml plus an L0 system spec. It operates on the active
// (request-scoped) project root, so the hosting server binds the target root
// first and this Just Works against it.
//
// There is deliberately no bulk status promotion here any more. A lock used to
// ratchet every spec to `status: complete` on disk; approval is recorded in a
// digest per spec in the committed lock record instead (core/approval.ts),
// and settledness is derived from that. collectPromotableSpecs/applySpecStatus
// remain as per-spec primitives — the bulk sweep is what was the bug.
// ---------------------------------------------------------------------------

/**
 * A fresh project's default configuration. It declares its id: the one given (a
 * chained child's mount subsystem id), else the name slugified — none when the
 * name yields no id, which the project-identity rule then reports.
 */
function defaultProjectConfig(name: string, now: string, id?: string): ProjectConfig {
  const declared = id ?? effectiveProjectId({ name });
  return {
    schemaVersion: '1.0.0',
    ...(declared !== null ? { id: declared } : {}),
    name,
    projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    execution: { tier: 'off', overrides: {} },
    rules: {
      noOverlappingOwnership: true,
      requireOwnedPaths: true,
      metaAgentTags: ['meta', 'guardian', 'architect'],
      enforceReproducibility: true,
      // Files are the opt-in materialized view of the live briefs — off means
      // `generate` reconciles to zero agent files.
      materializeAgentFiles: false,
      sddRuleSeverity: {},
    },
    paths: { specsDir: '.wai/specs' },
    createdAt: now,
    updatedAt: now,
  };
}

/** The bootstrap L0 system spec a fresh project starts from. */
function bootstrapSystemSpec(name: string, now: string, vision?: string): Parameters<typeof saveSystemSpec>[0] {
  return {
    schemaVersion: '1.0.0',
    name,
    vision: vision ?? `Core vision for ${name}`,
    boundaries: [],
    globalRequirements: [],
    databases: [],
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Bootstrap a fresh isolated project at the bound root: a default project.yaml created
 * through the project config Repository, then an L0 system spec. The Repository refuses
 * a root that already has a configuration; because the configuration comes first, that
 * refusal writes nothing.
 */
export function provisionProject(name: string): void {
  // Step 1: compose the default configuration and the bootstrap L0.
  const now = new Date().toISOString();
  const config = defaultProjectConfig(name, now);
  // Step 2: write the default configuration through the Repository; refused when one exists.
  projectConfigRepository.create(config);
  // Step 3: persist the L0 system spec.
  saveSystemSpec(bootstrapSystemSpec(name, now));
}

/**
 * NON-DESTRUCTIVELY complete a project's bootstrap at the bound root: write the
 * default project.yaml and/or the L0 system spec ONLY when each is absent. Unlike
 * provisionProject (which always writes both, overwriting an existing system
 * spec), this preserves any spec tree already present — used to fully initialize
 * a chained subproject on creation and to backfill a partially-scaffolded one
 * (specs present but project.yaml missing, the state that makes a subproject
 * un-runnable standalone) without clobbering it. Prefers the existing system
 * spec's name so a backfilled project.yaml stays consistent with its tree.
 * Returns which files it created.
 */
export function ensureProjectInitialized(fallbackName: string, id?: string, vision?: string): { wroteConfig: boolean; wroteSystem: boolean } {
  const now = new Date().toISOString();
  const paths = aiPathsAt(getProjectRoot());
  const hasSystem = ioFiles.exists(paths.specsSystem());
  let name = fallbackName;
  if (hasSystem) {
    const existing = loadSystemSpec();
    if (existing?.name) name = existing.name;
  }
  let wroteConfig = false;
  let wroteSystem = false;
  // Complete only what is missing: an existing configuration is never overwritten.
  if (!projectConfigRepository.exists()) {
    projectConfigRepository.create(defaultProjectConfig(name, now, id));
    wroteConfig = true;
  }
  if (!hasSystem) {
    saveSystemSpec(bootstrapSystemSpec(name, now, vision));
    wroteSystem = true;
  }
  // Step 9: .wai/.gitignore keeps the spec write lock out of git, for a project started without `wairon init` too.
  ignoreWriteLock(paths.root());
  if (wroteConfig || wroteSystem) invalidateSpecCache();
  return { wroteConfig, wroteSystem };
}

// ---------------------------------------------------------------------------
// Members (stage 3)
//
// A member is a project the bound project contains: declared in its
// project.yaml `members`. It is never a subsystem of its parent and carries no
// content there. These writers keep the two halves — the declaration and the
// member project — in step.
// ---------------------------------------------------------------------------

/** Whether an existing member directory holds a part: no id, no L0 and no lock (stage 8). */
function isPartDirectory(dir: string): boolean {
  return ioFiles.exists(dir) && !holdsProjectContent(dir);
}

/** One member a project declares, as the discovery helpers below read it. */
interface MemberAt {
  alias: string;
  /** The path as written, relative to the declaring root. */
  path: string;
}

/**
 * The members a root declares: its `members` entries (read through that root's
 * binding). A declaration with a problem is not followed.
 */
function memberDeclarationsAt(dir: string): MemberAt[] {
  let config: ProjectConfig | null = null;
  try {
    config = projectConfigRepositoryAt(dir).load();
  } catch {
    config = null;
  }
  const out: MemberAt[] = [];
  for (const member of config ? declaredMembers(config) : []) {
    // A part (stage 8) is no chained project: its subsystems are this root's
    // own, generated, briefed and backfilled with it — never as a root of its own.
    if (member.problem || member.path === undefined || isPartDirectory(path.resolve(dir, member.path))) continue;
    out.push({ alias: member.alias, path: member.path });
  }
  return out;
}

/**
 * core_orchestrator.listDirectChainedSubprojects — the DIRECT members of a
 * project, one level deep: its `members` entries, each resolved inside the
 * project root as the member's directory and alias. An absolute or escaping
 * path is skipped. Used by layered `wairon generate` to cascade one level at
 * a time.
 */
export function listDirectChainedSubprojects(projectRoot: string): { dir: string; alias: string }[] {
  const out: { dir: string; alias: string }[] = [];
  // Steps 1-2: the member declarations, `members` entries first.
  for (const member of memberDeclarationsAt(projectRoot)) {
    // Step 3: resolved inside the root; an absolute or escaping path is skipped.
    let dir: string;
    try {
      dir = assertContainedProjectPath(projectRoot, member.path);
    } catch {
      continue;
    }
    // Step 4: the member's directory and alias.
    out.push({ dir, alias: member.alias });
  }
  // Step 5.
  return out;
}

/**
 * member_creation — what creating a member wrote about packs: whether this call
 * created the member's configuration (only then were requirements scaffolded),
 * the selections written into it, the requirements nothing installed satisfies,
 * and the projectType written.
 */
export interface MemberCreation {
  configCreated: boolean;
  adopted: PackSelection[];
  unadopted: PackRequirement[];
  projectType?: string;
  /** What was created (stage 8; a part by default). */
  as: MemberKind;
  /** Where its files live: contained, path or git, never hosted. */
  storage: MemberStorage;
  /** git: the commit the member was pinned at. */
  commit?: string;
  /** False on a report: what is answered is the plan, and nothing was written. */
  written?: boolean;
  /** A report's plan: every file or folder the member's creation would write, each named with where it lies. */
  creates?: string[];
}

/** True for a source a fresh machine or CI runner could fetch. */
const FETCHABLE_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * Step 11 of createMember: each requirement pinned to the highest installed
 * version its range admits — the selection `pack use --pin` records — or
 * collected as unadopted; the required profile as the projectType when exactly
 * one adopted requirement names one.
 */
function scaffoldRequirements(requirements: PackRequirement[], installed: InstalledPack[]): Omit<MemberCreation, 'configCreated' | 'as' | 'storage'> {
  const adopted: PackSelection[] = [];
  const unadopted: PackRequirement[] = [];
  const profiles: string[] = [];
  for (const requirement of requirements) {
    let best: InstalledPack | null = null;
    for (const pack of installed) {
      if (pack.name !== requirement.pack || !admits(requirement, pack.version)) continue;
      if (!best || isNewerVersion(best.version, pack.version)) best = pack;
    }
    if (!best) {
      unadopted.push(requirement);
      continue;
    }
    adopted.push({
      name: best.name,
      version: best.version,
      integrity: best.digest,
      ...(best.origin && FETCHABLE_RE.test(best.origin) ? { source: best.origin } : {}),
    });
    if (requirement.profile) profiles.push(requirement.profile);
  }
  return { adopted, unadopted, ...(profiles.length === 1 ? { projectType: profiles[0] } : {}) };
}

/**
 * core_orchestrator.createMember — create a member of the bound project at a
 * source in the members grammar (stage 8): a PART unless `as` is project —
 * boundaries are earned. A part gets its specs directory (and, stored outside
 * the project, a configuration holding only its PartOf); a project gets its
 * project content, each piece only when absent, with the bound project's
 * required packs written once. A git member is never scaffolded: it is pinned
 * at a commit and its content decides what it is. Then it is declared in
 * `members` by the shorthand. A path member lives inside the project or is a
 * sibling checkout ONE level up (`../<name>`): any deeper climb is refused, so
 * a mistyped `../` never scaffolds a .wai outside the family. With `report`,
 * every refusal is made exactly as the write would make it and the plan is
 * answered — the files it would create — with nothing written.
 */
export function createMember(alias: string, source: string, description?: string, as?: string, report?: boolean): MemberCreation {
  // Steps 1-2: guard the alias and the source.
  const written = typeof source === 'string' ? source.trim() : '';
  if (!EXTERNAL_ALIAS_RE.test(alias)) {
    throw new WaironError(`Refusing to create the member "${alias}": ${aliasGrammarProblem(alias)}. Nothing was written.`);
  }
  if (written === '') {
    throw new WaironError(`Refusing to create the member "${alias}": a member needs a source — a path, \`<git url>#<commit>\` — and it was empty. Nothing was written.`);
  }
  if (as !== undefined && as !== 'part' && as !== 'project') {
    throw new WaironError(`Refusing to create the member "${alias}": \`as: ${as}\` — a member is a part or a project.`);
  }
  const parsed = parseMemberSource(written);
  if (parsed.storage === 'hosted') {
    throw new WaironError(`Refusing to create the member "${alias}" at "${written}": a hosted record is made by hosted project creation, never here.`);
  }
  // Steps 6-9: a git member is only declared, at a commit.
  if (parsed.storage === 'git') return createGitMember(alias, parsed.source, description, as, report === true);
  if (parsed.problem) throw new WaironError(`Refusing to create the member "${alias}": ${parsed.problem}.`);
  // Step 3: the member directory, from the bound project root. Stored with
  // forward slashes so the configuration stays portable across platforms.
  const relPath = toPosixPath(written);
  // Steps 4-5: containment guard for a contained source — absolute,
  // inner-`..` and link-escaping paths are refused before anything is
  // scaffolded; a leading `../` is the explicit way out.
  const root = getProjectRoot();
  const memberDir = parsed.storage === 'contained' ? assertContainedProjectPath(root, relPath) : path.resolve(root, relPath);
  // Steps 6-7: a `../` source is a sibling checkout one level up — never a
  // folder further out, where a mistyped depth would scaffold a .wai outside
  // the family, and never the project's own folder or one holding it.
  if (parsed.storage === 'path') {
    const refusal = siblingProblem(relPath, root, memberDir);
    if (refusal !== null) throw new WaironError(`Refusing to create the member "${alias}" at "${written}": ${refusal}. Nothing was written.`);
  }
  // The project's own .wai holds its spec tree and configuration: never a member.
  const fromWai = path.relative(aiPathsAt(root).root(), memberDir);
  if (!fromWai.startsWith('..') && !path.isAbsolute(fromWai)) {
    throw new WaironError(`Refusing to create the member "${alias}" at "${written}": that is ${fromWai === '' ? 'the project\'s own .wai directory' : 'inside the project\'s own .wai directory'}, which holds its spec tree and configuration — choose a folder outside it. Nothing was written.`);
  }
  // Step 8: an alias declared otherwise is refused before anything is scaffolded.
  const declaration = { source: relPath, ...(description !== undefined ? { description } : {}) };
  assertDeclarable(alias, declaration);
  // Steps 9-10: a report answers the plan, refused exactly as the write would be.
  if (report === true) return plannedMember(alias, root, relPath, memberDir, as === 'project' ? 'project' : 'part', parsed.storage);
  // Step 11: a part (the default) or a project?
  const created = as === 'project'
    ? { ...scaffoldMemberProject(alias, memberDir, description), as: 'project' as const }
    : { ...scaffoldPart(alias, memberDir, parsed.storage === 'contained'), as: 'part' as const };
  // Step 23: declare it by the shorthand — the long form only for a description.
  projectConfigRepository.declareMember(alias, declaration);
  invalidateSpecCache();
  // Step 24.
  return { ...created, storage: parsed.storage };
}

/**
 * Steps 6-7 of createMember: why a `../` source is no sibling checkout one
 * level up — it climbs further, or lands on the project's own folder or one
 * holding it — or null when it is one.
 */
function siblingProblem(relPath: string, root: string, memberDir: string): string | null {
  const segments = relPath.split('/').filter((s) => s !== '' && s !== '.');
  let up = 0;
  while (segments[up] === '..') up++;
  if (up > 1) {
    return `it climbs ${up} folders out of the project, to ${memberDir}. A member is created inside this project (\`services/<name>\`) `
      + 'or as a sibling checkout one level up (`../<name>`); a folder further out is no part of this family. A project that already '
      + 'lives there is declared with `wairon member attach` or `wairon externals add`, never scaffolded';
  }
  if (!path.relative(memberDir, root).startsWith('..')) {
    return `it names ${memberDir}, which is this project's own folder or holds it, never a member of it`;
  }
  return null;
}

/**
 * Step 8 of createMember: refuse, before anything is scaffolded, an alias the
 * configuration already declares otherwise — an external of that alias, or a
 * member at another source (an equal declaration is a re-run completing a
 * partial scaffold, and passes).
 */
function assertDeclarable(alias: string, declaration: { source: string; description?: string }): void {
  const config = projectConfigRepository.load();
  // The declaration is written into the project's own `.wai/project.yaml`: without one the write would
  // fail after the member's folders were made, so it is refused here, before anything is.
  if (config === null) {
    throw new WaironError(`Refusing to create the member "${alias}": this project has no .wai/project.yaml to declare it in. Create the project's configuration first (wairon init, or wairon doctor --fix). Nothing was written.`);
  }
  if (ownGet(config?.externals, alias) !== undefined) {
    throw new WaironError(`Refusing to create the member "${alias}": \`externals\` already declares "${alias}", and one alias names one project. Nothing was written.`);
  }
  const existing = ownGet(config?.members, alias);
  if (existing === undefined) return;
  const held = memberLocationOf(existing);
  if (held !== undefined && toPosixPath(held) === declaration.source) return;
  throw new WaironError(`Refusing to create the member "${alias}" at "${declaration.source}": it is already declared as ${JSON.stringify(existing)}, and a declaration a person wrote is never overwritten. Nothing was written.`);
}

/**
 * Steps 9-10 of createMember: the report — what creating the member would
 * write, each file named with where it lies, refused exactly as the write
 * would be (a part over a folder that holds a project, a part outside the
 * project while it has no id). Writes nothing.
 */
function plannedMember(alias: string, root: string, relPath: string, memberDir: string, as: MemberKind, storage: MemberStorage): MemberCreation {
  const shown = (p: string): string => toPosixPath(path.relative(root, p)) || '.';
  const creates: string[] = [];
  const paths = aiPathsAt(memberDir);
  if (as === 'part') {
    if (holdsProjectContent(memberDir)) {
      throw new WaironError(`Refusing to create the part "${alias}": ${memberDir} already holds a project (an id, an L0 or a lock) — declare it with \`wairon member attach\`, or pass --project.`);
    }
    if (!ioFiles.exists(paths.specsDir())) creates.push(`${shown(paths.specsDir())}/ — the part's specs folder`);
    if (storage !== 'contained') {
      const parentId = effectiveProjectId(projectConfigRepository.load() ?? { name: loadSystemSpec()?.name ?? '' });
      if (parentId === null) throw new WaironError(`Refusing to create the part "${alias}" outside this project: it must name what it is a part of, and this project has no id. Declare one first (\`wairon id set\`).`);
      const config = path.join(paths.root(), 'project.yaml');
      if (!ioFiles.exists(config)) creates.push(`${shown(config)} — its configuration, holding only partOf: ${parentId}`);
    }
  } else {
    if (!ioFiles.exists(path.join(paths.root(), 'project.yaml'))) creates.push(`${shown(path.join(paths.root(), 'project.yaml'))} — its configuration, id "${alias}"`);
    if (!ioFiles.exists(paths.specsSystem())) creates.push(`${shown(paths.specsSystem())} — its L0`);
  }
  const declared = ownGet(projectConfigRepository.load()?.members, alias) !== undefined;
  if (!declared) creates.push(`.wai/project.yaml — members: ${alias}: ${relPath}`);
  return { configCreated: false, adopted: [], unadopted: [], as, storage, written: false, creates };
}

/** Whether a root holds a project's content: an id, an L0 or a lock (stage 8). */
function holdsProjectContent(dir: string): boolean {
  const paths = aiPathsAt(dir);
  if (ioFiles.exists(paths.specsSystem()) || ioFiles.exists(path.join(paths.root(), 'lock.json'))) return true;
  try {
    return projectConfigRepositoryAt(dir).load()?.id !== undefined;
  } catch {
    return false;
  }
}

/**
 * Step 22 of createMember: a part's specs directory and — stored outside the
 * project — a configuration holding only its PartOf. A directory already
 * holding a project is refused: adopting one is `member attach`.
 */
function scaffoldPart(alias: string, memberDir: string, contained: boolean): Omit<MemberCreation, 'as' | 'storage'> {
  if (holdsProjectContent(memberDir)) {
    throw new WaironError(`Refusing to create the part "${alias}": ${memberDir} already holds a project (an id, an L0 or a lock) — declare it with \`wairon member attach\`, or pass --project.`);
  }
  const root = getProjectRoot();
  ensureDir(aiPathsAt(memberDir).specsDir());
  ignoreWriteLock(aiPathsAt(memberDir).root());
  let configCreated = false;
  if (!contained) {
    const parentId = effectiveProjectId(projectConfigRepository.load() ?? { name: loadSystemSpec()?.name ?? '' });
    if (parentId === null) throw new WaironError(`Refusing to create the part "${alias}" outside this project: it must name what it is a part of, and this project has no id. Declare one first (\`wairon id set\`).`);
    configCreated = runWithProjectRoot(memberDir, () => projectConfigRepository.setPartOf({ project: parentId, path: toPosixPath(path.relative(memberDir, root)) || '.' }));
  }
  return { configCreated, adopted: [], unadopted: [] };
}

/**
 * Steps 6-9 of createMember: a git member, never scaffolded — the commit given,
 * else the remote's default branch head, is resolved and fetched, and its
 * content decides what it is; `as` only asserts (a contradiction refuses).
 */
function createGitMember(alias: string, source: ExternalSource, description: string | undefined, as: string | undefined, report: boolean): MemberCreation {
  const url = source.git!;
  // Step 7: the commit — given, else the default branch head now.
  const commit = source.commit ?? gitSource.resolve(url, source.ref);
  // The declaration needs this project's configuration: refused before anything is fetched or written.
  assertDeclarable(alias, { source: `${url}#${commit}` });
  // Step 8: fetched; the repository must already hold the member.
  const dir = gitSource.fetch(url, commit, source.dir);
  const kind = holdsProjectContent(dir) ? 'project' : 'part';
  if (as !== undefined && as !== kind) {
    throw new WaironError(`Refusing to add the git member "${alias}" as a ${as}: its content at ${commit} makes it a ${kind} — a git member is never scaffolded, so what it is follows from what the repository holds.`);
  }
  // A git project is read from outside its family, at `instance`: one that
  // exports names, none of them that widely, would be declared only for every
  // later check to call its names gone. Refused with the audience it is
  // exported at, as `wairon externals add` refuses such a producer.
  if (kind === 'project') {
    const refusal = audienceRefusal(dir, 'instance');
    if (refusal) throw new WaironError(`Refusing to add the git member "${alias}": ${refusal}. Nothing was written.`);
  }
  // A report: the declaration it would write, nothing written.
  if (report) {
    const declared = ownGet(projectConfigRepository.load()?.members, alias) !== undefined;
    return {
      configCreated: false, adopted: [], unadopted: [], as: kind, storage: 'git', commit, written: false,
      creates: declared ? [] : [`.wai/project.yaml — members: ${alias}: ${url}#${commit}`],
    };
  }
  // Step 23: declared at the commit.
  projectConfigRepository.declareMember(alias, {
    source: `${url}#${commit}`,
    ...(source.ref !== undefined ? { ref: source.ref } : {}),
    ...(source.dir !== undefined ? { dir: source.dir } : {}),
    ...(description !== undefined ? { description } : {}),
  });
  invalidateSpecCache();
  return { configCreated: false, adopted: [], unadopted: [], as: kind, storage: 'git', commit };
}

/**
 * Steps 11-21 of createMember: a project member's content — its configuration
 * declaring the alias as its id (with the bound project's required packs,
 * once) and its L0 — each only when absent.
 */
function scaffoldMemberProject(alias: string, memberDir: string, description?: string): Omit<MemberCreation, 'as' | 'storage'> {
  // Step 11: the declaring project's own requirements — nothing above it is read.
  const requirements = requiredPolicies(projectConfigRepository.load() ?? {});
  // A bootstrapped L0's vision: the description given, else one line naming
  // the member of this project.
  const parentName = loadSystemSpec()?.name;
  const vision = description ?? `Member ${alias} of ${parentName ? `the ${parentName} project` : 'its parent project'}`;
  // Steps 7-15: scoped to the member, complete only what is missing.
  const creation = runWithProjectRoot(memberDir, (): Omit<MemberCreation, 'as' | 'storage'> => {
    ensureDir(aiPathsAt(memberDir).specsDir());
    ignoreWriteLock(aiPathsAt(memberDir).root());
    // Steps 8-9: an existing configuration is the member's own and is never given selections.
    if (projectConfigRepository.exists()) {
      ensureProjectInitialized(alias, alias, vision);
      return { configCreated: false, adopted: [], unadopted: [] };
    }
    // Steps 10-11: the requirements, scaffolded once from what is installed.
    const scaffold = scaffoldRequirements(requirements, listInstalledPacks());
    // Step 12: the member's configuration, carrying the scaffolded selections.
    const name = loadSystemSpec()?.name ?? alias;
    const config = defaultProjectConfig(name, new Date().toISOString(), alias);
    projectConfigRepository.create({
      ...config,
      ...(scaffold.projectType ? { projectType: scaffold.projectType } : {}),
      ...(scaffold.adopted.length > 0 ? { extensions: { packs: scaffold.adopted, useGlobalPacks: false } } : {}),
    });
    // Steps 18-19: an L0 only for a member that has none.
    ensureProjectInitialized(alias, alias, vision);
    return { configCreated: true, ...scaffold };
  });
  // Step 20: the declaring project's scope is back.
  return creation;
}

/**
 * core_orchestrator.declareMember — declare an EXISTING project as a member of
 * the bound project: the write behind `member attach` and `member adopt`,
 * which scaffold nothing (createMember scaffolds). The containment guard comes
 * first — a path that does not resolve strictly within the bound root,
 * lexically or through a link, is refused — and the Repository refuses a
 * malformed alias, an alias `externals` holds, or one already holding a
 * different member; the same one again writes nothing. Returns whether it wrote.
 */
export function declareMember(alias: string, declaration: MemberDeclaration): boolean {
  // Steps 1-2: the containment guard, for a contained source — a leading `../`
  // is the explicit way out, and a git or hosted source names no directory here.
  const location = memberLocationOf(declaration) ?? '';
  if (parseMemberSource(location).storage !== 'contained') {
    return projectConfigRepository.declareMember(alias, { ...declaration, path: undefined, source: location });
  }
  const relPath = toPosixPath(location);
  const root = getProjectRoot();
  const memberDir = assertContainedProjectPath(root, relPath);
  if (path.resolve(memberDir) === path.resolve(root)) {
    throw new WaironError(`Refusing to declare the member "${alias}": its path "${relPath}" is the project root itself — a member path must resolve within the project root.`);
  }
  // Step 3.
  return projectConfigRepository.declareMember(alias, { ...declaration, path: undefined, source: relPath });
}

/**
 * core_orchestrator.rewriteReferences — respell references at parsed positions
 * of one spec of the family through the spec repository: each edit replaces
 * exactly its text at exactly its position, and the whole spec is refused,
 * writing nothing, when an edit's text is not there. Returns whether the
 * stored text changed.
 */
export function rewriteReferences(kind: WritableSpecKind, id: string, edits: ReferenceEdit[]): boolean {
  // Step 1.
  return rewriteSpecReferences(kind, id, edits);
}

/**
 * core_orchestrator.moveMember — relocate a member of the bound project: move
 * its directory on disk and point its `members` entry there.
 */
export function moveMember(alias: string, newPath: string): void {
  // Step 1: the graph of the bound root — the member the alias declares: a
  // contained project member, or (stage 8) a part or a `../` sibling project member.
  const family = graph();
  const bound = family.nodes.find((n) => n.namespace === '');
  const declaredAs = declaredMembers(projectConfigRepository.load() ?? {}).find((m) => m.alias === alias);
  if (declaredAs?.storage === 'git' || declaredAs?.storage === 'hosted') {
    throw new WaironError(`Refusing to move the member "${alias}": it is ${declaredAs.storage === 'git' ? 'fetched from git — its files are the fetch cache\'s' : 'a hosted record'}; there is no directory of this project's to move.`);
  }
  const member = family.nodes.find((n) => n.parent === '' && n.mountAlias === alias)
    ?? (bound?.parts.some((p) => p.alias === alias) || bound?.externals.some((e) => e.role === 'member' && e.alias === alias)
      ? true : undefined);
  // Steps 2-3: guard that the alias declares a member.
  if (!member) {
    throw new WaironError(`no member is declared under that alias: the bound project declares no member "${alias}".`);
  }
  if (declaredAs?.storage === 'path') {
    moveSibling(alias, declaredAs.source.path ?? '', newPath, bound?.parts.some((p) => p.alias === alias) ?? false);
    return;
  }
  // Step 9: relocate the directory under the containment guard.
  const root = getProjectRoot();
  const declared = declaredMembers(projectConfigRepository.load() ?? {}).find((m) => m.alias === alias);
  const currentPath = declared?.path ?? '';
  const nextPath = toPosixPath(newPath);
  const oldDir = assertContainedProjectPath(root, currentPath);
  const newDir = assertContainedProjectPath(root, nextPath);
  if (oldDir !== newDir) {
    if (!ioFiles.exists(oldDir)) {
      throw new WaironError(`Member directory not found at its current path: ${oldDir}`);
    }
    if (ioFiles.exists(newDir)) {
      throw new WaironError(`Target directory already exists: ${newDir}`);
    }
    ensureDir(path.dirname(newDir));
    renamePath(oldDir, newDir);
  }
  // Step 10: point the `members` entry at the new path.
  projectConfigRepository.setMemberPath(alias, nextPath);
  invalidateSpecCache();
}

/**
 * Steps 9-10 for a member in a `../` sibling checkout (stage 8): it stays a
 * sibling — a contained target is externalize/internalize's — on the same
 * volume, its directory renamed and its `members` entry pointed there; a part
 * has its PartOf path re-expressed from its new place.
 */
function moveSibling(alias: string, currentPath: string, newPath: string, isPart: boolean): void {
  const root = getProjectRoot();
  const nextPath = toPosixPath(newPath);
  if (parseMemberSource(nextPath).storage !== 'path') {
    throw new WaironError(`Refusing to move the member "${alias}" to "${nextPath}": it is stored in a sibling checkout and a move keeps its storage — moving it inside this project is \`member internalize\` (a part) or a family migration.`);
  }
  const oldDir = path.resolve(root, currentPath);
  const newDir = path.resolve(root, nextPath);
  if (!ioFiles.exists(oldDir)) throw new WaironError(`Member directory not found at its current path: ${oldDir}`);
  if (ioFiles.exists(newDir)) throw new WaironError(`Target directory already exists: ${newDir}`);
  ensureDir(path.dirname(newDir));
  if (ioFiles.stat(oldDir).dev !== ioFiles.stat(path.dirname(newDir)).dev) {
    throw new WaironError(`Refusing to move the member "${alias}" to ${newDir}: it lies on another volume, and a rename across volumes is not atomic.`);
  }
  renamePath(oldDir, newDir);
  if (isPart) {
    const parentId = effectiveProjectId(projectConfigRepository.load() ?? { name: loadSystemSpec()?.name ?? '' });
    if (parentId !== null) runWithProjectRoot(newDir, () => projectConfigRepository.setPartOf({ project: parentId, path: toPosixPath(path.relative(newDir, root)) || '.' }));
  }
  projectConfigRepository.setMemberPath(alias, nextPath);
  invalidateSpecCache();
}

/** Normalize a filesystem path to forward-slash form for portable storage. */
function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

/** True when `file` is the same as, or nested under, directory `dir`. */
function isWithinDir(dir: string, file: string): boolean {
  const d = path.resolve(dir);
  const f = path.resolve(file);
  return f === d || f.startsWith(d + path.sep);
}

// ---------------------------------------------------------------------------
// Externalize (internal subsystem -> member) and internalize (member -> internal
// subsystem). Only the .wai specs move; the source code is the user's
// responsibility. Every reference keeps its target: before the move, each one
// that will cross the new boundary is re-expressed so it keeps binding what it
// bound — `alias::name` into the member, `<parent id>::name` back out, never
// `super::` — and the re-save through the writer then spells each canonically.
// ---------------------------------------------------------------------------

/**
 * The reference positions a boundary move re-expresses by id: what names a
 * component or a contract, and — on the parent's side — a type the moved
 * subtree takes with it, read through the member's alias. A type the moved
 * subtree names in the parent is matched by name against every loaded type,
 * whichever project the naming spec sits in, so it stays as written.
 */
const MOVED_REF_POSITIONS: ReadonlySet<RefPosition> = new Set<RefPosition>(['component', 'interface']);
const INTO_MEMBER_POSITIONS: ReadonlySet<RefPosition> = new Set<RefPosition>([...MOVED_REF_POSITIONS, 'type']);

/**
 * core_orchestrator.externalizeSubsystem — move an internal subsystem's spec
 * subtree out of the bound project's own specs folder into a PART at `path`
 * (stage 8: a storage move, the default): a new contained part declared in
 * `members` under the subsystem id by the shorthand, or the existing part at
 * that directory, which the subsystem joins. Each moved implementation's file
 * paths are re-expressed against the part's root; nothing else changes. With
 * `as: project` it then promotes the new part — the pre-stage-8 externalize —
 * every promote refusal found before anything moves.
 */
export function externalizeSubsystem(subsystemId: string, path: string, as?: string): PromoteResult | undefined {
  return externalizeInto(subsystemId, path, as);
}

/** externalizeSubsystem's body, with the path module in scope. */
function externalizeInto(subsystemId: string, partPath: string, as: string | undefined): PromoteResult | undefined {
  if (subsystemId.includes('::')) {
    throw new WaironError('cannot externalize a nested/namespaced subsystem; run from its owning project.');
  }
  if (as !== undefined && as !== 'part' && as !== 'project') {
    throw new WaironError(`cannot externalize "${subsystemId}": \`as: ${as}\` — a member is a part or a project.`);
  }
  // Step 1: the subsystem.
  const sub = loadSubsystemSpec(subsystemId);
  const family = graph();
  const bound = family.nodes.find((n) => n.namespace === '');
  // Steps 2-3: it exists, is a subsystem, and lives in the bound project's own specs folder.
  const inPart = bound?.parts.some((p) => p.subsystems.includes(subsystemId)) ?? false;
  if (!sub || sub.projectPath || family.owners.get(subsystemId) !== '' || inPart) {
    throw new WaironError(`cannot externalize: the subsystem "${subsystemId}" is missing, already in a part, or a member.`);
  }
  const parentRoot = getProjectRoot();
  const parentSpecsDir = aiPathsAt(parentRoot).specsDir();
  const fooDir = path.join(parentSpecsDir, subsystemId);
  // Every file the subsystem owns, wherever the layout keeps it: its nested folder, and every
  // spec outside it that names it — a shared types/ file, or the flat layout's subsystems/,
  // components/, interfaces/ and implementations/ files.
  const owned = subsystemFiles(subsystemId, parentSpecsDir);
  if (owned.files.length === 0) throw new WaironError(`subsystem specs not found for "${subsystemId}" under ${parentSpecsDir}`);
  // Step 4: the part's directory, under the containment guard; a project there refuses.
  const relPath = toPosixPath(partPath);
  const partDir = assertContainedProjectPath(parentRoot, relPath);
  if (path.resolve(partDir) === path.resolve(parentRoot)) throw new WaironError(`cannot externalize "${subsystemId}": the path "${relPath}" is the project root itself.`);
  if (holdsProjectContent(partDir)) throw new WaironError(`cannot externalize "${subsystemId}": ${partDir} already holds a project.`);
  const joined = bound?.parts.find((p) => p.directory !== undefined && path.resolve(p.directory) === path.resolve(partDir));
  const alias = joined?.alias ?? subsystemId;
  if (!joined && ioFiles.exists(aiPathsAt(partDir).projectConfig())) {
    throw new WaironError(`cannot externalize "${subsystemId}": ${partDir} already holds a configuration (.wai/project.yaml) — a new part's directory holds none; creating one never overwrites it.`);
  }
  if (!joined && (declaredMembers(projectConfigRepository.load() ?? {}).some((m) => m.alias === alias) || ownGet(projectConfigRepository.load()?.externals, alias) !== undefined)) {
    throw new WaironError(`cannot externalize "${subsystemId}": this project already declares the alias "${alias}".`);
  }
  const partSpecsDir = aiPathsAt(partDir).specsDir();
  const targetDir = path.join(partSpecsDir, subsystemId);
  if (owned.home !== undefined && ioFiles.exists(targetDir)) throw new WaironError(`target already contains a "${subsystemId}" subsystem: ${targetDir}`);
  const destinationOf = (file: string): string => path.join(partSpecsDir, path.relative(parentSpecsDir, file));
  const strays = owned.files.filter((f) => !(owned.home !== undefined && isWithinDir(owned.home, f)));
  const taken = strays.filter((f) => ioFiles.exists(destinationOf(f)));
  if (taken.length > 0) throw new WaironError(`cannot externalize "${subsystemId}": the part already holds ${taken.map((f) => toPosixPath(path.relative(partDir, destinationOf(f)))).join(', ')}.`);
  // Step 8 checked first: an externalize as project is one write or none.
  if (as === 'project') {
    if (joined) throw new WaironError(`cannot externalize "${subsystemId}" as a project into the existing part "${joined.alias}": externalize it into the part, then promote the part (\`wairon member promote ${joined.alias}\`).`);
    const inside = new Set(owned.files.map((f) => path.resolve(f)));
    const refusals = promoteRefusals(family, owned.files, ownSpecFiles(family, fooDir).filter((f) => !inside.has(path.resolve(f))), alias);
    if (refusals.length > 0) throw new WaironError(`cannot externalize "${subsystemId}" as a project: ${refusals.join('; ')}.`);
  }
  // Step 5: the subtree moves into the part — its folder whole, every file it owns elsewhere to
  // the same place under the part's specs — and its implementations' file paths re-expressed.
  const moved: string[] = [];
  if (owned.home !== undefined) {
    ensureDir(path.dirname(targetDir));
    renamePath(owned.home, targetDir);
    moved.push(...specFilesUnder(targetDir));
  }
  for (const file of strays) {
    const to = destinationOf(file);
    ensureDir(path.dirname(to));
    renamePath(file, to);
    moved.push(to);
    removeEmptyDirsUpTo(path.dirname(file), parentSpecsDir);
  }
  rebaseImplementationPaths(partSpecsDir, parentRoot, partDir, moved);
  // Step 6: declared under the subsystem id by the shorthand, unless it joined a part.
  if (!joined) projectConfigRepository.declareMember(alias, { source: relPath });
  invalidateSpecCache();
  // Steps 7-8: as a project, the new part is promoted in place.
  // Step 9: answered with what the promote wrote across the new boundary.
  return as === 'project' ? promoteMember(alias) : undefined;
}

/**
 * Every spec file a subsystem of the bound project owns, wherever its layout
 * keeps it. In the nested layout that is its folder (`home`); a spec that names
 * the subsystem from outside it is owned too — a type or group in the shared
 * types/ folder, and in the flat layout its subsystems/ file and each
 * component naming it (a component's folder whole: its contract,
 * implementation and owned members), each contract of those components and
 * each implementation of those contracts. Moving the folder alone would leave
 * those behind in the parent, naming a subsystem it no longer holds.
 */
function subsystemFiles(subsystemId: string, specsDir: string): { home?: string; files: string[] } {
  const subPath = getSubsystemPath(subsystemId);
  const nested = subPath.endsWith('.index.yaml') && path.resolve(path.dirname(subPath)) === path.resolve(path.join(specsDir, subsystemId)) && ioFiles.exists(subPath);
  const home = nested ? path.dirname(subPath) : undefined;
  const files = new Set<string>(home !== undefined ? specFilesUnder(home).map((f) => path.resolve(f)) : []);
  if (!nested && ioFiles.exists(subPath)) files.add(path.resolve(subPath));
  const l0 = path.resolve(aiPathsAt(getProjectRoot()).specsSystem());
  const others = (): string[] => specFilesUnder(specsDir).filter((f) => path.resolve(f) !== l0 && !files.has(path.resolve(f)));
  const add = (file: string): void => {
    // A component (or group) stored as a folder's .index.yaml carries the folder with it.
    if (path.basename(file) === '.index.yaml') for (const f of specFilesUnder(path.dirname(file))) files.add(path.resolve(f));
    else files.add(path.resolve(file));
  };
  // Each document naming the subsystem — a component, a type, or a group of types (no spec kind of its own).
  for (const file of others()) {
    let raw: any;
    try {
      raw = readYamlFile(file);
    } catch {
      continue;
    }
    const kind = raw && typeof raw === 'object' ? specKind(raw) : undefined;
    if (kind === 'subsystem' || kind === 'system' || raw?.subsystem !== subsystemId) continue;
    add(file);
  }
  // Then the contracts of its components, and the implementations of its contracts.
  const owned = (): RawSpec[] => rawSpecs([...files]);
  const components = new Set(owned().filter((x) => x.kind === 'component').map((x) => x.id));
  for (const spec of rawSpecs(others())) if (spec.kind === 'interface' && components.has(spec.raw?.component)) add(spec.file);
  const contracts = new Set(owned().filter((x) => x.kind === 'interface').map((x) => x.id));
  for (const spec of rawSpecs(others())) if (spec.kind === 'implementation' && contracts.has(spec.raw?.contract)) add(spec.file);
  return { home, files: [...files] };
}

/** Remove `dir` and each parent above it, up to (not including) `stop`, while empty. */
function removeEmptyDirsUpTo(dir: string, stop: string): void {
  let at = path.resolve(dir);
  const end = path.resolve(stop);
  while (at !== end && isWithinDir(end, at) && ioFiles.exists(at) && ioFiles.list(at).length === 0) {
    ioFiles.removeEmptyDir(at);
    at = path.dirname(at);
  }
}

// ---------------------------------------------------------------------------
// Stage 8: promote (a part becomes a project IN PLACE) and demote (a project
// member becomes a part IN PLACE). Nothing moves on disk: what changes is the
// member's content — an id, an L0, a lock make a project — and every reference
// across the boundary is re-saved so it keeps its target. The two are each
// other's inverse (promote-then-demote-is-identity).
// ---------------------------------------------------------------------------

/** Every spec file under a specs folder. */
function specFilesUnder(dir: string): string[] {
  return ioFiles.exists(dir) ? listFilesRecursive(dir, '.yaml') : [];
}

/** The bound project's own spec files outside `except`: its own specs folder and every part's but the L0. */
function ownSpecFiles(family: ProjectFamily, except: string): string[] {
  const root = getProjectRoot();
  const dirs = [aiPathsAt(root).specsDir(), ...(family.nodes.find((n) => n.namespace === '')?.parts ?? [])
    .filter((p) => p.directory !== undefined).map((p) => aiPathsAt(p.directory!).specsDir())];
  const l0 = path.resolve(aiPathsAt(root).specsSystem());
  return dirs.flatMap(specFilesUnder).filter((f) => !isWithinDir(except, f) && path.resolve(f) !== l0);
}

/**
 * The bound project's own writable spec folders: its specs folder and every
 * part's that is stored on disk. A part's subsystems are the project's own, so
 * a rename must walk them too; a part fetched from git is read-only here and is
 * left out.
 */
function ownSpecsDirs(): string[] {
  const parts = graph().nodes.find((n) => n.namespace === '')?.parts ?? [];
  return [
    aiPathsAt(getProjectRoot()).specsDir(),
    ...parts.filter((p) => p.directory !== undefined && p.storage !== 'git').map((p) => aiPathsAt(p.directory!).specsDir()),
  ];
}

/** Every spec file under one specs folder, or under each of several. */
function specFilesIn(dirs: string | readonly string[]): string[] {
  return (typeof dirs === 'string' ? [dirs] : dirs).flatMap(specFilesUnder);
}

/** One spec file as read: its kind, its id and the raw document. */
interface RawSpec {
  file: string;
  kind: SpecRefKind;
  id: string;
  raw: any;
}

/** The spec documents of a set of files, each with its kind and id; unreadable files skipped. */
function rawSpecs(files: string[]): RawSpec[] {
  const out: RawSpec[] = [];
  for (const file of files) {
    let raw: any;
    try {
      raw = readYamlFile(file);
    } catch {
      continue;
    }
    const kind = raw && typeof raw === 'object' ? specKind(raw) : undefined;
    if (kind && (kind === 'system' || typeof raw.id === 'string')) out.push({ file, kind, id: kind === 'system' ? 'system' : String(raw.id), raw });
  }
  return out;
}

/** One reference that crosses a would-be boundary: written in `spec`, naming `target` on the other side. */
interface Crossing {
  spec: RawSpec;
  target: string;
  position: RefPosition | 'bare-type';
  /** Set when the reference is a contract's local `implements` entry: it crosses only to an abstraction exported with role implement. */
  viaImplements?: boolean;
}

/**
 * The bare identifiers of a type expression: each name standing alone. A name
 * qualified by `.` or `::` is not bare — the qualified pass (respellQualified)
 * respells it whole, so none of its segments is imported by name.
 */
function typeTokens(expression: unknown): string[] {
  if (typeof expression !== 'string') return [];
  return [...expression.matchAll(/(?:::)?[A-Za-z_][A-Za-z0-9_-]*(?:(?:::|\.)[A-Za-z_][A-Za-z0-9_-]*)*/g)]
    .map((m) => m[0]).filter((t) => !t.includes('.') && !t.includes('::'));
}

/** Every reference a spec's fields hold, with its position, and the bare type names its type expressions spell. */
function referencesOf(spec: RawSpec, wholeParams: boolean): { ref: string; position: RefPosition | 'bare-type' }[] {
  const out: { ref: string; position: RefPosition | 'bare-type' }[] = [];
  rewriteSpecRefs(JSON.parse(JSON.stringify(spec.raw)), (ref, position) => {
    out.push({ ref, position });
    return ref;
  });
  // Every type-expression slot (the one table, TYPE_EXPRESSION_PATHS). Into
  // the new project an interface parameter's type written as one name is
  // respelled whole (`wholeParams` false); every other type expression — a
  // return, a field, a type method's signature, a union, and any type back
  // out — keeps its text and imports the name. A prose signature is read only
  // where no structured params state the method's types; a signatureFrom is
  // the reference table's.
  const expressions: unknown[] = [];
  for (const slot of typeExpressionSlots(spec.kind, spec.raw)) {
    const value = slot.holder[slot.key];
    if (slot.path === 'methods.signatureFrom') continue;
    if (slot.path === 'methods.signature' && Array.isArray(slot.method?.params)) continue;
    if (slot.path === 'methods.params.type' && spec.kind === 'interface' && !wholeParams && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(String(value))) continue;
    // A prose signature's types only: its method name and its parameter labels name no type.
    expressions.push(slot.path === 'methods.signature'
      ? String(value).replace(/^\s*[A-Za-z_][\w-]*\s*(?:<[^>]*>)?\s*\(/, '(').replace(/(?<![:\w-])[A-Za-z_][\w-]*\s*\??\s*:(?!:)/g, '')
      : value);
  }
  for (const token of expressions.flatMap(typeTokens)) out.push({ ref: token, position: 'bare-type' });
  return out;
}

/** The entries of an interface document's `implements`, a single string or a list as the file stores it. */
function implementsEntriesOf(raw: { implements?: unknown }): string[] {
  const stated = Array.isArray(raw.implements) ? raw.implements : typeof raw.implements === 'string' ? [raw.implements] : [];
  return stated.filter((e): e is string => typeof e === 'string');
}

/** What crosses between the `inside` specs and the `outside` ones, both ways, by the ids each side declares. */
function crossingsOf(inside: RawSpec[], outside: RawSpec[]): { out: Crossing[]; in: Crossing[]; insideIds: Set<string>; outsideIds: Set<string>; insideTargets: Set<string>; outsideTargets: Set<string> } {
  const idsOf = (specs: RawSpec[]): Set<string> => new Set(specs.filter((s) => s.kind !== 'system').map((s) => s.id));
  const insideIds = idsOf(inside);
  const outsideIds = idsOf(outside);
  // What a whole-value reference position can name: a component, a contract or a type — never a
  // subsystem, whose id a `<subsystem>.<type>` head or a signatureFrom head would otherwise match.
  const targetsOf = (specs: RawSpec[]): Set<string> => new Set(specs.filter((s) => s.kind === 'component' || s.kind === 'interface' || s.kind === 'type').map((s) => s.id));
  const insideTargets = targetsOf(inside);
  const outsideTargets = targetsOf(outside);
  const typeIds = (specs: RawSpec[]): Map<string, string> => new Map(specs.filter((s) => s.kind === 'type').map((s) => [nameKey(s.id), s.id]));
  const insideTypes = typeIds(inside);
  const outsideTypes = typeIds(outside);
  const collect = (specs: RawSpec[], other: Set<string>, otherTypes: Map<string, string>, wholeParams: boolean): Crossing[] => {
    const found: Crossing[] = [];
    for (const spec of specs) {
      for (const { ref, position } of referencesOf(spec, wholeParams)) {
        if (position === 'bare-type') {
          const id = otherTypes.get(nameKey(ref));
          if (id !== undefined && !found.some((c) => c.spec === spec && c.target === id && c.position === 'bare-type')) found.push({ spec, target: id, position });
        } else if (!ref.includes('::') && other.has(ref) && position !== 'method') {
          found.push({ spec, target: ref, position, ...(spec.kind === 'interface' && implementsEntriesOf(spec.raw).includes(ref) && ref !== spec.raw.component ? { viaImplements: true } : {}) });
        }
      }
    }
    return found;
  };
  return { out: collect(inside, outsideTargets, outsideTypes, true), in: collect(outside, insideTargets, insideTypes, false), insideIds, outsideIds, insideTargets, outsideTargets };
}

/**
 * Every reason a set of the bound project's spec files cannot become a project
 * of its own under `id` (promote step 2, and an externalize as project before
 * anything moves): a trustedLink between its subsystems and the rest, a
 * component either side uses that its subsystem does not publish, an id a
 * family project already answers to, and references back into this project
 * when it has no id to name it by.
 */
function promoteRefusals(family: ProjectFamily, insideFiles: string[], outsideFiles: string[], id: string): string[] {
  const out: string[] = [];
  const inside = rawSpecs(insideFiles);
  const outside = rawSpecs(outsideFiles);
  const crossing = crossingsOf(inside, outside);
  // A signatureFrom or an asserted invariant that would name the parent: no gate reads it across a boundary.
  out.push(...unreachableUpward(inside, outside));
  // A trustedLink across the new boundary, either direction.
  const subsystemsIn = new Set(inside.filter((s) => s.kind === 'subsystem').map((s) => s.id));
  for (const s of [...inside, ...outside].filter((x) => x.kind === 'subsystem')) {
    for (const link of s.raw.trustedLinks ?? []) {
      if (typeof link?.subsystem !== 'string' || subsystemsIn.has(s.id) === subsystemsIn.has(link.subsystem)) continue;
      out.push(`the trustedLink from "${s.id}" to "${link.subsystem}" would cross a project boundary — remove or replace it first`);
    }
  }
  // A component either side uses that its subsystem does not publish.
  for (const c of [...crossing.out, ...crossing.in].filter((x) => x.position === 'component')) {
    const target = [...inside, ...outside].find((s) => s.kind === 'component' && s.id === c.target);
    if (!target) continue;
    // An implements entry crosses only to an abstraction its subsystem exports with role implement:
    // an extension point for the other side to implement.
    if (c.viaImplements) {
      const extensionPoint = resolveSubsystemExports(String(target.raw.subsystem)).entries.some((e) => e.kind === 'component' && e.component === c.target && e.role === 'implement');
      if (!extensionPoint) out.push(`"${c.spec.id}" implements "${c.target}", an abstraction its subsystem "${target.raw.subsystem}" does not export with role implement — publish it with role implement first, or the entry cannot cross the project boundary`);
      continue;
    }
    const published = resolveSubsystemExports(String(target.raw.subsystem)).entries.some((e) => e.kind === 'component' && e.component === c.target);
    if (!published) out.push(`"${c.spec.id}" uses "${c.target}", which its subsystem "${target.raw.subsystem}" does not publish — making it public is a design decision to make first`);
  }
  // A part fetched from git that names the promoted part cannot be respelled: its files are the fetch cache's.
  const gitDirs = (family.nodes.find((n) => n.namespace === '')?.parts ?? []).filter((p) => p.storage === 'git' && p.directory !== undefined).map((p) => p.directory!);
  for (const c of crossing.in.filter((x) => gitDirs.some((d) => isWithinDir(d, x.spec.file)))) {
    out.push(`"${c.spec.id}" names "${c.target}" from a part fetched from git, which cannot be respelled here — change it in its own repository first`);
  }
  // The id a family project already answers to.
  if (family.nodes.some((n) => n.id === id)) out.push(`the id "${id}" is already a project of the family`);
  if (identifierProblem(id, 'project-id') !== null) out.push(`the id "${id}" breaks the project-id grammar: ${identifierProblem(id, 'project-id')}`);
  // References back out need this project's id to name it by.
  const parentId = effectiveProjectId(projectConfigRepository.load() ?? { name: loadSystemSpec()?.name ?? '' });
  if (crossing.out.length > 0 && parentId === null) out.push('its specs reference this project, which has no id for it to name — declare one first (`wairon id set`)');
  // A `super::` one level deeper would climb somewhere else: one whose target cannot be named from here refuses.
  const climbs = climbsOf(family, crossing.insideIds, parentId);
  if (climbs.refused.length > 0) {
    out.push(`${climbs.refused.map((r) => `"${r}"`).join(', ')} climb${climbs.refused.length === 1 ? 's' : ''} above this project, where the target cannot be named from here. Run \`wairon upgrade\` from the top project first, which rewrites them as \`alias::name\``);
  }
  return [...new Set(out)];
}

/**
 * The `super::` references the specs `ids` of the bound root wrote, each as
 * authored → the text naming the same target from one level deeper:
 * `<project id>::<local>` by the project the scan bound it to (the bound root
 * by `parentId`). A climb whose target the scan could not read is refused.
 */
function climbsOf(family: ProjectFamily, ids: ReadonlySet<string>, parentId: string | null): { map: Map<string, string>; refused: string[] } {
  const map = new Map<string, string>();
  const refused: string[] = [];
  for (const ref of family.authoredReferences) {
    if (ref.form !== 'super' || !ids.has(ref.specId)) continue;
    const producer = ref.producer === undefined ? undefined : family.nodes.find((n) => n.namespace === ref.producer);
    const projectId = producer?.namespace === '' ? parentId : producer?.id;
    const local = producer && producer.namespace !== '' && ref.resolved.startsWith(`${producer.namespace}::`) ? ref.resolved.slice(producer.namespace.length + 2) : ref.resolved;
    if (!producer || !projectId || ref.binding === 'outside' || ref.binding === 'unresolved') refused.push(ref.authored);
    else map.set(ref.authored, `${projectId}::${local}`);
  }
  return { map, refused: [...new Set(refused)] };
}

/** Rewrite the references of each spec in `specs` through `remap`; answers the specs that changed. */
function rewriteRefsIn(specs: RawSpec[], remap: (ref: string, position: RefPosition) => string, record?: { result: PromoteResult; member: boolean }): RewrittenSpec[] {
  const rewritten: RewrittenSpec[] = [];
  for (const spec of specs) {
    const raw = readYamlFile(spec.file) as any;
    const edits: ReferenceEdit[] = [];
    if (!rewriteSpecRefs(raw, (ref, position) => {
      const to = remap(ref, position);
      if (to !== ref) edits.push({ kind: spec.kind as WritableSpecKind, specId: spec.id, position, from: ref, to });
      return to;
    })) continue;
    writeYamlFile(spec.file, raw);
    rewritten.push({ kind: spec.kind, id: spec.id });
    if (record) for (const e of edits) recordRespelling(record.result, e, record.member);
  }
  return rewritten;
}

/** A spec file patched in place with its updatedAt kept: a structural edit, never an authored one. */
function patchKeepingStamp(file: string, mutate: (raw: any) => boolean): void {
  if (!ioFiles.exists(file)) return;
  const raw = readYamlFile(file) as any;
  if (mutate(raw)) writeYamlFile(file, raw);
}

/** The part of the bound root under an alias, or the reason there is none to promote. */
function partToPromote(family: ProjectFamily, alias: string): { part: NonNullable<ProjectFamily['nodes'][number]['parts']>[number]; dir: string } {
  const part = family.nodes.find((n) => n.namespace === '')?.parts.find((p) => p.alias === alias);
  if (!part || part.directory === undefined) throw new WaironError(`promote refused: this project declares no part "${alias}"${part ? ` (${part.reason ?? 'it cannot be read'})` : ''}.`);
  if (part.storage === 'git') {
    throw new WaironError(`promote refused: the part "${alias}" is fetched from git — its files are the fetch cache's. Promote it from a checkout of its repository; a cross-repository migration is not planned as one change.`);
  }
  return { part, dir: part.directory };
}

/**
 * core_orchestrator.promoteMember — promote a part of the bound project to an
 * independent project IN PLACE (stage 8): its files stay where they are and
 * its project content is created — a configuration declaring its id and a
 * minimal L0 exporting exactly what the rest of the project uses of it —
 * every reference across the new boundary re-saved (`alias::name` one way,
 * `<parent id>::name` the other), the parent declared as its external and its
 * L0 re-exports re-pointed at the member. Locks nothing.
 */
export function promoteMember(alias: string, id?: string): PromoteResult {
  // Step 1: the graph, and the part with its files on both sides of the boundary.
  const family = graph();
  const { dir } = partToPromote(family, alias);
  const newId = id ?? alias;
  const partSpecsDir = aiPathsAt(dir).specsDir();
  const insideFiles = specFilesUnder(partSpecsDir);
  const outsideFiles = ownSpecFiles(family, partSpecsDir);
  // Steps 2-4: every refusal before anything is written.
  const refusals = promoteRefusals(family, insideFiles, outsideFiles, newId);
  if (refusals.length > 0) throw new WaironError(`promote refused: ${refusals.join('; ')}.`);
  const inside = rawSpecs(insideFiles);
  const outside = rawSpecs(outsideFiles);
  const crossing = crossingsOf(inside, outside);
  const parentId = effectiveProjectId(projectConfigRepository.load() ?? { name: loadSystemSpec()?.name ?? '' }) ?? '';
  const parentName = loadSystemSpec()?.name ?? parentId;
  const declaration = declaredMembers(projectConfigRepository.load() ?? {}).find((m) => m.alias === alias);
  const now = new Date().toISOString();
  runWithProjectRoot(dir, () => {
    // Step 5: a non-contained part's PartOf goes (a contained part has none).
    projectConfigRepository.setPartOf(null);
    // Step 6: its id.
    // A part holding one subsystem is named after it, as an externalized subsystem always was.
    const subs = inside.filter((x) => x.kind === 'subsystem');
    const name = subs.length === 1 && typeof subs[0].raw.name === 'string' && subs[0].raw.name !== '' ? subs[0].raw.name : newId;
    if (projectConfigRepository.exists()) projectConfigRepository.setId(newId);
    else projectConfigRepository.create(defaultProjectConfig(name, now, newId));
    // Step 7: its minimal L0.
    saveSystemSpec(bootstrapSystemSpec(name, now, declaration?.description ?? promotedVision(newId, parentName)));
  });
  // Its subsystems now belong to the new project's L0.
  const projectName = runWithProjectRoot(dir, () => {
    invalidateSpecCache();
    return loadSystemSpec()?.name ?? newId;
  });
  invalidateSpecCache();
  for (const s of inside.filter((x) => x.kind === 'subsystem')) {
    patchKeepingStamp(s.file, (raw) => (raw.parentSystem === projectName ? false : (raw.parentSystem = projectName, true)));
  }
  // Step 8: an asserted `as: part` would now contradict the content.
  if (declaration?.as === 'part') projectConfigRepository.updateMember(alias, { as: '' });
  const result: PromoteResult = { respelled: [], memberRespelled: [], exported: [], imported: [], consumersDropped: [], entriesDeclared: [], topicsCrossing: [], pathsRebased: [], signaturesRederived: [] };
  // Step 9: every reference across the new boundary respelled, targets unchanged.
  const parentSide = rewriteRefsIn(crossing.in.map((c) => c.spec).filter(unique), (ref, position) =>
    (INTO_MEMBER_POSITIONS.has(position) && crossing.insideTargets.has(ref) ? `${alias}::${ref}` : ref), { result, member: false });
  const climbs = climbsOf(family, crossing.insideIds, parentId).map;
  const climbing = inside.filter((s) => family.authoredReferences.some((r) => r.form === 'super' && r.specId === s.id));
  const memberSide = rewriteRefsIn([...crossing.out.map((c) => c.spec), ...climbing].filter(unique), (ref, position) =>
    climbs.get(ref) ?? (MOVED_REF_POSITIONS.has(position) && crossing.outsideTargets.has(ref) ? `${parentId}::${ref}` : ref), { result, member: true });
  // ... and every qualified token of every type expression (`contracts.money`), which no whole-value position holds.
  const qualified = respellQualified(inside, outside, { alias, parentId, newId }, result);
  invalidateSpecCache();
  // Step 10: a consumers entry naming a subsystem across the boundary is dropped.
  dropCrossingConsumers(inside, outside, result);
  // Steps 10-11 (reach): the entries the new boundary made necessary, derived
  // from the parent's modelled calls (read before the respelling), and the
  // topics it now separates from their pair, for the plan.
  declareCrossingEntries(inside, outside, parentId || parentName, result);
  recordCrossingTopics(inside, outside, parentId || parentName, result);
  // Step 10 (declare): the new project declares the parent as its external when it references it.
  // It is a path external, written with its source path: read live from the parent's folder, never pinned.
  const parentRoot = getProjectRoot();
  if (crossing.out.length > 0 || qualified.out.length > 0 || [...climbs.values()].some((t) => t.startsWith(`${parentId}::`))) {
    runWithProjectRoot(dir, () => projectConfigRepository.declareExternal(parentId, { source: { path: toPosixPath(path.relative(dir, parentRoot)) || '.' } }));
  }
  // Step 10 (siblings): each other project the moved specs name through the parent's members or externals, declared too.
  declareSiblings(family, inside, dir, alias, result);
  // Step 11: the parent's re-exports of the part's subsystems re-export the member.
  for (const s of inside.filter((x) => x.kind === 'subsystem')) restateReExports(s.id, alias);
  // Steps 12-13: what crosses is exported on its own side, and a bare type name imported by name;
  // the new project also exports every name the parent's L0 re-exports from it.
  exportCrossings([...crossing.out, ...qualified.out], dir, alias, parentId, 'out', result);
  exportCrossings([...crossing.in, ...qualified.in], dir, alias, parentId, 'in', result);
  exportReExported(inside, dir, alias, result);
  invalidateSpecCache();
  // Step 21: each implements entry that crosses names the public name the producer exports the abstraction under.
  nameImplementedAbstractions(crossing, dir, alias, parentId);
  // Step 21 (every other reference): dependsOn, call/dispatch/register targets, declared calls, type expressions.
  namePublicReferences([...crossing.out, ...qualified.out], [...crossing.in, ...qualified.in], dir, alias, parentId, result);
  invalidateSpecCache();
  const memberKey = graph().nodes.find((n) => n.parent === '' && n.mountAlias === alias)?.namespace;
  // Step 18 (named before the re-saves below write them): every signature text
  // the respelling left stale, re-derived on either side.
  rederiveSignatures(new Set(result.respelled.map((r) => r.specId)), result.signaturesRederived);
  runWithProjectRoot(dir, () => {
    invalidateSpecCache();
    rederiveSignatures(new Set(result.memberRespelled.map((r) => localIn(r.specId, memberKey ?? alias))), result.signaturesRederived);
  });
  invalidateSpecCache();
  // Every re-saved spec spelled again from where it lives: a contained member
  // from this root, where the scan reads both sides; one stored outside it from
  // its own root, a reference it cannot spell canonically left as written.
  for (const spec of parentSide) if (spec.kind !== 'system') normalizeSpecReferences(spec.kind, spec.id);
  if (memberKey !== undefined) {
    for (const spec of memberSide) if (spec.kind !== 'system') normalizeSpecReferences(spec.kind, `${memberKey}::${spec.id}`);
  } else {
    runWithProjectRoot(dir, () => {
      invalidateSpecCache();
      for (const spec of memberSide) {
        if (spec.kind === 'system') continue;
        try {
          normalizeSpecReferences(spec.kind, spec.id);
        } catch {
          // A deprecated form it cannot spell from its own root stays as written: `wairon upgrade` rewrites it.
        }
      }
    });
  }
  invalidateSpecCache();
  // Step 17: every file path of the new project that escapes its root, re-expressed member-relative.
  rebaseEscapingPaths(dir, getProjectRoot(), result);
  // Step 19: promoted; nothing locked — answered with what crossed.
  return result;
}

/**
 * Step 21 of promoteMember: a contract's `implements` entry the respelling made
 * `<project>::<id>` is respelled to the public name the producer's L0 table
 * exports the abstraction under (its `as`, else the item's name) — never an
 * internal id the table does not list.
 */
function nameImplementedAbstractions(crossing: { out: Crossing[]; in: Crossing[] }, memberDir: string, alias: string, parentId: string): void {
  const publicNameOf = (target: string): string | undefined => resolveProjectExports().entries
    .find((e) => e.kind === 'component' && e.component === target && e.role === 'implement')?.publicName;
  const respell = (spec: RawSpec, from: string, to: string): void => {
    if (from === to) return;
    patchKeepingStamp(spec.file, (raw) => {
      const list: unknown = raw.implements;
      if (Array.isArray(list) && list.includes(from)) raw.implements = list.map((e) => (e === from ? to : e));
      else if (list === from) raw.implements = to;
      else return false;
      return true;
    });
  };
  // A member's contract implementing an abstraction of the parent: named by the parent's table.
  for (const c of crossing.out.filter((x) => x.viaImplements)) {
    const name = publicNameOf(c.target);
    if (name !== undefined) respell(c.spec, `${parentId}::${c.target}`, `${parentId}::${name}`);
  }
  // A parent's contract implementing an abstraction that moved: named by the member's table.
  for (const c of crossing.in.filter((x) => x.viaImplements)) {
    const name = runWithProjectRoot(memberDir, () => { invalidateSpecCache(); return publicNameOf(c.target); });
    if (name !== undefined) respell(c.spec, `${alias}::${c.target}`, `${alias}::${name}`);
  }
}

/** The public name the bound project's L0 table exports an item under (its `as`, else the item's name); the id itself where the table lists none. */
function publicNameIn(kind: 'component' | 'interface' | 'type', id: string): string {
  invalidateSpecCache();
  const entries = resolveProjectExports().entries;
  const hit = kind === 'type'
    ? entries.find((e) => e.kind === 'type' && e.typeDef === id)
    : kind === 'interface'
      ? entries.find((e) => e.interface === id)
      : entries.find((e) => e.kind === 'component' && e.component === id);
  return hit?.publicName ?? id;
}

/**
 * Step 21 of promoteMember, for every reference the respelling wrote across the
 * boundary: a whole-value reference (dependsOn, a call, dispatch or register
 * target, a declared call, an interface or type position) or a qualified token
 * of a type expression naming `<producer>::<id>` is respelled to the public
 * name the producer's L0 table exports the item under, and a bare type name a
 * member imports is respelled to the name it imports it by. Each respelling
 * already recorded is brought to the same name.
 */
function namePublicReferences(out: Crossing[], into: Crossing[], memberDir: string, alias: string, parentId: string, result: PromoteResult): void {
  type Kind = 'component' | 'interface' | 'type';
  const asKind = (position: string): Kind | undefined => (position === 'component' || position === 'interface' || position === 'type' ? position : undefined);
  const sides = [
    { crossings: out, prefix: `${parentId}::`, publicOf: (k: Kind, id: string) => publicNameIn(k, id), recorded: result.memberRespelled },
    { crossings: into, prefix: `${alias}::`, publicOf: (k: Kind, id: string) => runWithProjectRoot(memberDir, () => publicNameIn(k, id)), recorded: result.respelled },
  ];
  for (const side of sides) {
    const specs = side.crossings.map((c) => c.spec).filter(unique);
    for (const spec of specs) {
      const bare = side.crossings.filter((c) => c.spec === spec && c.position === 'bare-type').map((c) => c.target);
      patchKeepingStamp(spec.file, (raw) => {
        let changed = rewriteSpecRefs(raw, (ref, position) => {
          const kind = asKind(position);
          if (kind === undefined || !ref.startsWith(side.prefix)) return ref;
          return side.prefix + side.publicOf(kind, ref.slice(side.prefix.length));
        });
        for (const slot of typeExpressionSlots(spec.kind, raw)) {
          const before = slot.holder[slot.key] as string;
          let after = respellTypeNames(before, (token) => (token.startsWith(side.prefix) ? side.prefix + side.publicOf('type', token.slice(side.prefix.length)) : token));
          for (const id of bare) {
            const name = side.publicOf('type', id);
            if (name !== id) after = after.replace(new RegExp(`(^|[^A-Za-z0-9_:.-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_:.-])`, 'g'), (_m, lead: string) => `${lead}${name}`);
          }
          if (after !== before) {
            slot.holder[slot.key] = after;
            changed = true;
          }
        }
        return changed;
      });
    }
    // The respellings already recorded name the same public name.
    for (const edit of side.recorded) {
      const kind = asKind(edit.position);
      if (kind !== undefined && edit.to.startsWith(side.prefix)) edit.to = side.prefix + side.publicOf(kind, edit.to.slice(side.prefix.length));
    }
  }
}

/**
 * Step 10 of promoteMember (siblings): every other project the moved specs
 * name — through an alias the parent declares under `members` or `externals`,
 * or a bare name imported through one's `use` — is declared as the new
 * project's external under the same alias, so its references keep resolving
 * across the new boundary: a path re-expressed from the new project's root,
 * any other source as written, the producer's id named when it is not the
 * alias, and the imported names its specs use carried as its `use`. An alias
 * the new project already declares is left as it is. Each one recorded; the
 * plan pins the new project's externals last.
 */
function declareSiblings(family: ProjectFamily, inside: RawSpec[], dir: string, alias: string, result: PromoteResult): void {
  const root = getProjectRoot();
  const parent = projectConfigRepository.load() ?? ({} as ProjectConfig);
  const ids = new Set(inside.map((s) => s.id));
  const named = new Map<string, Set<string>>();
  for (const ref of family.authoredReferences) {
    if (!ids.has(ref.specId) || (family.owners.get(ref.specId) ?? '') !== '') continue;
    const via = ref.form === 'alias' ? ref.authored.split('::')[0] : ref.importedVia;
    if (via === undefined || via === alias || via.includes(',')) continue;
    const names = named.get(via) ?? new Set<string>();
    if (ref.form !== 'alias') names.add(ref.authored);
    named.set(via, names);
  }
  const own = runWithProjectRoot(dir, () => projectConfigRepository.load());
  for (const [sibling, imported] of named) {
    if (ownGet(own?.externals, sibling) !== undefined || ownGet(own?.members, sibling) !== undefined) continue;
    const member = declaredMembers(parent).find((m) => m.alias === sibling && !m.problem);
    const external = ownGet(parent.externals, sibling);
    let declaration: ExternalDeclaration;
    if (member) {
      const at = member.source.path !== undefined ? path.resolve(root, member.source.path) : undefined;
      const id = at !== undefined ? configAt(at) : null;
      const project = id ? effectiveProjectId(id) ?? undefined : undefined;
      declaration = {
        ...(project !== undefined && project !== sibling ? { project } : {}),
        source: at !== undefined ? { path: toPosixPath(path.relative(dir, at)) || '.' } : member.source,
      };
    } else if (external !== undefined) {
      const source = externalSourceOf(external);
      declaration = {
        ...(external.project !== undefined ? { project: external.project } : {}),
        ...(source?.path !== undefined && !path.isAbsolute(source.path) ? { source: { path: toPosixPath(path.relative(dir, path.resolve(root, source.path))) } } : source ? { source } : {}),
      };
    } else continue;
    const use = [...imported].filter((n) => !n.includes('::')).sort();
    runWithProjectRoot(dir, () => {
      projectConfigRepository.declareExternal(sibling, declaration);
      if (use.length > 0) projectConfigRepository.importNames(sibling, use);
    });
    const written = typeof declaration.source === 'string' ? undefined : declaration.source;
    const where = typeof declaration.source === 'string' ? declaration.source : written?.path ?? written?.git ?? written?.hosted ?? '';
    (result.externalsDeclared ??= []).push(`${sibling}${declaration.project !== undefined ? ` (project ${declaration.project})` : ''}${where ? ` at ${where}` : ''}${use.length > 0 ? `, use ${use.join(', ')}` : ''}`);
  }
}

/**
 * Step 17 of promoteMember: each file path a new project's implementation or
 * type names (sourcePath, each method's sourcePath, simPath) that escapes its
 * root is re-expressed as the path the file has relative to the family root,
 * read under the member's root — where the code lives once it is moved in. The
 * source is not moved, so until then it is planned code there; a path inside
 * the root, an absolute one, or one escaping the family root too is left
 * alone. Each recorded, naming where the file still lies.
 */
function rebaseEscapingPaths(memberDir: string, familyRoot: string, result: PromoteResult): void {
  const shownMember = toPosixPath(path.relative(familyRoot, memberDir)) || '.';
  for (const file of specFilesUnder(aiPathsAt(memberDir).specsDir())) {
    let raw: any;
    try {
      raw = readYamlFile(file);
    } catch {
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    const isImplementation = 'contract' in raw;
    if (!isImplementation && specKind(raw) !== 'type') continue;
    let changed = false;
    const rebase = (holder: any, key: string, where: string): void => {
      const p = holder[key];
      if (typeof p !== 'string' || p === '' || path.isAbsolute(p)) return;
      const absolute = path.resolve(memberDir, p);
      if (isWithinDir(memberDir, absolute)) return;
      const next = toPosixPath(path.relative(familyRoot, absolute));
      if (next.startsWith('..') || path.isAbsolute(next)) return;
      holder[key] = next;
      changed = true;
      result.pathsRebased.push(`${raw.id} ${where}: ${p} → ${next} (the code is not moved: it is planned there until ${next} of the parent moves into ${shownMember})`);
    };
    for (const key of isImplementation ? ['sourcePath', 'simPath'] : ['sourcePath']) rebase(raw, key, key);
    // Binding-module paths are code linkage too, re-based the same way.
    if (isImplementation && Array.isArray(raw.bindings)) {
      raw.bindings.forEach((_b: unknown, i: number) => rebase(raw.bindings, String(i), `bindings[${i}]`));
    }
    if (Array.isArray(raw.methods)) {
      for (const method of raw.methods) {
        if (method && typeof method === 'object') rebase(method, 'sourcePath', `${method.name} sourcePath`);
      }
    }
    if (changed) writeYamlFile(file, raw);
  }
  invalidateSpecCache();
}

/**
 * Step 18 of promoteMember (and the last of demoteMember): under the bound
 * root, each contract or type among `touched` whose stored signature text its
 * params now contradict re-saved, so the writer derives the text. Each
 * recorded before and after.
 */
function rederiveSignatures(touched: Set<string>, lines: string[]): void {
  if (touched.size === 0) return;
  invalidateSpecCache();
  const stale = signatureFacts().staleTexts.filter((t) => touched.has(t.specId));
  if (stale.length === 0) return;
  const saved = new Set<string>();
  for (const t of stale) {
    const key = `${t.kind}:${t.specId}`;
    if (!saved.has(key)) {
      saved.add(key);
      if (t.kind === 'interface') {
        const intf = loadInterfaceSpec(t.specId);
        if (intf) saveInterfaceSpec(intf);
      } else {
        const type = loadTypeSpec(t.specId);
        if (type) saveSpec('type', type);
      }
    }
    lines.push(`${t.specId}.${t.method}: ${t.stored} → ${t.derived}`);
  }
  invalidateSpecCache();
}

/**
 * promote_result — what a promote (or an externalize as project) wrote across
 * the new boundary, each one named, so a plan lists exactly what its rehearsal
 * wrote.
 */
export interface PromoteResult {
  /** Every reference of the parent's specs respelled across the boundary, at its parsed position. */
  respelled: ReferenceEdit[];
  /** Every reference of the new project's specs respelled: back into the parent, or a self-prefix made bare. */
  memberRespelled: ReferenceEdit[];
  /** One line per export entry written, naming the side. */
  exported: string[];
  /** One line per bare type name imported by name. */
  imported: string[];
  /** One line per consumers entry dropped because it named a subsystem across the boundary. */
  consumersDropped: string[];
  /** One line per entry declared on a verb of the new project that callers left in the parent call. */
  entriesDeclared: string[];
  /** One line per topic the new boundary separates from its pair (the family run pairs it). */
  topicsCrossing: string[];
  /** One line per file path of the new project that escaped its root and was re-expressed member-relative. */
  pathsRebased: string[];
  /** One line per contract or type method whose stored signature text the respelling left stale and was re-derived. */
  signaturesRederived: string[];
  /** One line per external the new project declared for another project its moved specs name (a sibling of the family, or the parent's own external). */
  externalsDeclared?: string[];
}

/** The calls a set of implementations makes into a set of Portals: portal → verb → the calling components. */
function callsInto(callers: RawSpec[], portals: Set<string>): Map<string, Map<string, Set<string>>> {
  const componentOf = new Map(callers.filter((s) => s.kind === 'interface').map((s) => [s.id, String(s.raw.component ?? '')] as const));
  const out = new Map<string, Map<string, Set<string>>>();
  const add = (target: string | undefined, verb: string | undefined, caller: string): void => {
    // A reference the respelling already qualified (`alias::portal`) names the same Portal.
    const portal = target?.includes('::') ? target.slice(target.lastIndexOf('::') + 2) : target;
    if (!portal || !verb || !portals.has(portal)) return;
    const verbs = out.get(portal) ?? new Map<string, Set<string>>();
    verbs.set(verb, new Set([...(verbs.get(verb) ?? []), caller]));
    out.set(portal, verbs);
  };
  for (const impl of callers.filter((s) => s.kind === 'implementation')) {
    const caller = componentOf.get(String(impl.raw.contract ?? ''));
    if (!caller) continue;
    for (const method of Array.isArray(impl.raw.methods) ? impl.raw.methods : []) {
      for (const step of Array.isArray(method?.narrative) ? method.narrative : []) {
        if (step?.type === 'call' || step?.type === 'register') add(step.targetComponent, step.targetMethod, caller);
      }
      for (const entry of Array.isArray(method?.calls) ? method.calls : []) {
        const call = typeof entry === 'string' ? parseDeclaredCall(entry) : null;
        if (call) add(call.compId, call.methodName, caller);
      }
    }
  }
  return out;
}

/**
 * Step 10 (reach): each verb of a new project's Portal that a parent-side
 * implementation calls, with no entry of its own nor from its Portal, gets
 * one on its contract method — kind entry, scope network on a network
 * transport, the callers named — so the Portal is not left unreached in its
 * own gate. Derived from the modelled calls, never invented: a verb nobody
 * calls gets none. Each recorded.
 */
function declareCrossingEntries(inside: RawSpec[], outside: RawSpec[], parent: string, result: PromoteResult): void {
  const portals = new Map(inside.filter((s) => s.kind === 'component' && s.raw.componentType === 'Portal').map((s) => [s.id, s] as const));
  const called = callsInto(outside, new Set(portals.keys()));
  for (const [portalId, verbs] of [...called].sort(([a], [b]) => a.localeCompare(b))) {
    const portal = portals.get(portalId)!;
    if (portal.raw.invokedBy?.kind === 'entry') continue;
    const transport = portal.raw.transport as Transport | undefined;
    const network = transport !== undefined && transportKind(transport) === 'network';
    for (const contract of inside.filter((s) => s.kind === 'interface' && s.raw.component === portalId)) {
      patchKeepingStamp(contract.file, (raw) => {
        let changed = false;
        for (const method of Array.isArray(raw.methods) ? raw.methods : []) {
          const callers = verbs.get(method?.name);
          if (!callers || method.invokedBy !== undefined) continue;
          const names = [...callers].sort().join(', ');
          method.invokedBy = {
            kind: 'entry',
            ...(network ? { scope: 'network' } : {}),
            caller: `${names} of ${parent}, calling ${portalId}.${method.name} across the project boundary (modelled calls in ${parent}; declared when this project was promoted out of it)`,
          };
          result.entriesDeclared.push(`${portalId}.${method.name}: entry${network ? ' (network)' : ''} — called by ${names} of ${parent}`);
          changed = true;
        }
        return changed;
      });
    }
  }
}

/** Each component's topic ends on one side of the boundary: topic → emitting or subscribing component ids. */
function topicEnds(specs: RawSpec[]): { emits: Map<string, Set<string>>; subscribes: Map<string, Set<string>> } {
  const emits = new Map<string, Set<string>>();
  const subscribes = new Map<string, Set<string>>();
  const add = (into: Map<string, Set<string>>, topic: unknown, component: string): void => {
    if (typeof topic !== 'string' || topic === '') return;
    into.set(topic, new Set([...(into.get(topic) ?? []), component]));
  };
  for (const c of specs.filter((s) => s.kind === 'component')) {
    for (const e of Array.isArray(c.raw.emits) ? c.raw.emits : []) add(emits, e?.topic, c.id);
    for (const e of Array.isArray(c.raw.subscribesTo) ? c.raw.subscribesTo : []) add(subscribes, e?.topic, c.id);
  }
  for (const i of specs.filter((s) => s.kind === 'interface')) {
    for (const m of Array.isArray(i.raw.methods) ? i.raw.methods : []) {
      const ep = m?.endpoint;
      if (ep?.transport !== 'MessageBus') continue;
      add(ep.direction === 'publish' ? emits : subscribes, ep.topic, String(i.raw.component ?? i.id));
    }
  }
  return { emits, subscribes };
}

/**
 * Step 11 (reach): each topic the new boundary separates from its pair —
 * emitted in the new project and consumed only in the parent, or consumed in
 * it and emitted only in the parent. The family run pairs them across
 * projects; the new project's own gate, run alone, reports them.
 */
function recordCrossingTopics(inside: RawSpec[], outside: RawSpec[], parent: string, result: PromoteResult): void {
  const mine = topicEnds(inside);
  const theirs = topicEnds(outside);
  const list = (ids: Set<string> | undefined): string => [...(ids ?? [])].sort().join(', ');
  for (const [topic, emitters] of [...mine.emits].sort(([a], [b]) => a.localeCompare(b))) {
    if (mine.subscribes.has(topic) || !theirs.subscribes.has(topic)) continue;
    result.topicsCrossing.push(`${topic}: emitted by ${list(emitters)} (the new project), consumed in ${parent} by ${list(theirs.subscribes.get(topic))} — the family run pairs it; the new project's own gate alone reports UNCONSUMED_TOPIC`);
  }
  for (const [topic, subscribers] of [...mine.subscribes].sort(([a], [b]) => a.localeCompare(b))) {
    if (mine.emits.has(topic) || !theirs.emits.has(topic)) continue;
    result.topicsCrossing.push(`${topic}: consumed by ${list(subscribers)} (the new project), emitted in ${parent} by ${list(theirs.emits.get(topic))} — the family run pairs it; the new project's own gate alone reports UNSOURCED_SUBSCRIPTION`);
  }
}

/** Record one respelling once. */
function recordRespelling(result: PromoteResult, edit: ReferenceEdit, member: boolean): void {
  if (edit.from === edit.to) return;
  const list = member ? result.memberRespelled : result.respelled;
  if (list.some((e) => e.kind === edit.kind && e.specId === edit.specId && e.position === edit.position && e.from === edit.from)) return;
  list.push(edit);
}

/** The two sides of a promote's new boundary, and the names each side calls the other. */
interface BoundaryNames {
  alias: string;
  parentId: string;
  newId: string;
}

/** The type reference of an asserted invariant (`<type-ref>.<invariant-id>`, split at its last dot); undefined when it has none. */
function assertedTypeRef(ref: string): string | undefined {
  const at = ref.lastIndexOf('.');
  return at > 0 && at < ref.length - 1 ? ref.slice(0, at) : undefined;
}

/**
 * Step 9 for the qualified type tokens: every `<subsystem>.<type>` (or
 * `<subsystem>::<type>`) token of every type-expression slot of either side
 * (TYPE_EXPRESSION_PATHS), and every asserted invariant's type reference,
 * resolved against the types both sides hold BEFORE the boundary exists. A
 * token naming a type across the new boundary is respelled `alias::<type>`
 * into the new project and `<parent id>::<type>` back out; a token of the new
 * project naming its own type by a prefix now equal to its id is respelled
 * bare. Writes each changed file, records each respelling, and answers the
 * crossings each side must export.
 */
/** A type of either side of a would-be boundary, with the side that holds it. */
interface SidedType {
  spec: RawSpec;
  side: 'inside' | 'outside';
}

/**
 * The types both sides hold BEFORE the boundary exists, read the way a
 * reference names one: a qualified `<subsystem>.<type>` (or `::`) token by its
 * subsystem and id, a bare id by its id — each answering the one type it names,
 * or undefined for none or several.
 */
function sidedTypes(inside: RawSpec[], outside: RawSpec[]): { qualified: (token: string) => SidedType | undefined; bare: (token: string) => SidedType | undefined } {
  const types: SidedType[] = [
    ...inside.filter((s) => s.kind === 'type').map((s) => ({ spec: s, side: 'inside' as const })),
    ...outside.filter((s) => s.kind === 'type').map((s) => ({ spec: s, side: 'outside' as const })),
  ];
  const subsystems = new Set([...inside, ...outside].filter((s) => s.kind === 'subsystem').map((s) => nameKey(s.id)));
  return {
    qualified: (token) => {
      const segments = token.split(/::|\./);
      if (segments.length !== 2 || segments.some((x) => x === '') || !subsystems.has(nameKey(segments[0]))) return undefined;
      const found = types.filter((t) => typeof t.spec.raw.subsystem === 'string' && nameKey(t.spec.raw.subsystem) === nameKey(segments[0]) && nameKey(t.spec.id) === nameKey(segments[1]));
      return found.length === 1 ? found[0] : undefined;
    },
    bare: (token) => {
      const found = types.filter((t) => nameKey(t.spec.id) === nameKey(token));
      return found.length === 1 ? found[0] : undefined;
    },
  };
}

/**
 * The references of the would-be member that would name the PARENT at a
 * position no gate resolves across a project boundary: a signatureFrom (a
 * signature type, or a `component.method` source) and an asserted invariant's
 * type. Neither is read through a project's pin, so respelled `<parent id>::x`
 * it would dangle — the promote refuses instead of writing a tree that cannot
 * validate.
 */
function unreachableUpward(inside: RawSpec[], outside: RawSpec[]): string[] {
  const out: string[] = [];
  const types = sidedTypes(inside, outside);
  const outsideComponents = new Set(outside.filter((x) => x.kind === 'component').map((x) => x.id));
  const target = (ref: string): SidedType | undefined => (ref.includes('.') || ref.includes('::') ? types.qualified(ref) : types.bare(ref));
  for (const spec of inside) {
    if (spec.kind === 'interface') {
      for (const m of spec.raw.methods ?? []) {
        const source = m?.signatureFrom;
        if (typeof source !== 'string') continue;
        const head = source.includes('.') ? source.slice(0, source.lastIndexOf('.')) : undefined;
        if (target(source)?.side === 'outside' || (head !== undefined && outsideComponents.has(head))) {
          out.push(`"${spec.id}" method "${m.name}" takes its signature from "${source}", which stays in this project: a signatureFrom is not read across a project boundary — state its params and returns first`);
        }
      }
    }
    if (spec.kind === 'implementation') {
      for (const m of spec.raw.methods ?? []) {
        for (const step of m?.narrative ?? []) {
          for (const ref of step?.assertsInvariants ?? []) {
            const typeRef = typeof ref === 'string' ? assertedTypeRef(ref) : undefined;
            if (typeRef !== undefined && !typeRef.includes('::') && target(typeRef)?.side === 'outside') {
              out.push(`"${spec.id}" asserts the invariant "${ref}" of an entity that stays in this project: an invariant is asserted by its own project's write paths — move the assertion first`);
            }
          }
        }
      }
    }
  }
  return out;
}

function respellQualified(inside: RawSpec[], outside: RawSpec[], names: BoundaryNames, result: PromoteResult): { out: Crossing[]; in: Crossing[] } {
  const crossings: { out: Crossing[]; in: Crossing[] } = { out: [], in: [] };
  const { qualified: qualifiedTarget, bare: bareTarget } = sidedTypes(inside, outside);
  const respell = (spec: RawSpec, side: 'inside' | 'outside', token: string, target: SidedType | undefined, selfPrefix: boolean): string => {
    if (!target) return token;
    if (target.side !== side) {
      const to = `${side === 'outside' ? names.alias : names.parentId}::${target.spec.id}`;
      (side === 'inside' ? crossings.out : crossings.in).push({ spec, target: target.spec.id, position: 'type' });
      return to;
    }
    return side === 'inside' && selfPrefix ? target.spec.id : token;
  };
  for (const [specs, side] of [[inside, 'inside'], [outside, 'outside']] as const) {
    for (const spec of specs) {
      if (!ioFiles.exists(spec.file)) continue;
      const raw = readYamlFile(spec.file) as any;
      if (!raw || typeof raw !== 'object') continue;
      const edits: ReferenceEdit[] = [];
      const record = (from: string, to: string): void => {
        if (from !== to) edits.push({ kind: spec.kind as WritableSpecKind, specId: spec.id, position: 'type', from, to });
      };
      const mapToken = (token: string): string => {
        const target = qualifiedTarget(token);
        const to = respell(spec, side, token, target, nameKey(token.split(/::|\./)[0]) === nameKey(names.newId));
        record(token, to);
        return to;
      };
      for (const slot of typeExpressionSlots(spec.kind, raw)) {
        const value = slot.holder[slot.key] as string;
        // A `component.method` source is the reference table's (a component position), never a type token.
        if (slot.path === 'methods.signatureFrom' && !qualifiedTarget(value)) continue;
        slot.holder[slot.key] = respellTypeNames(value, mapToken);
      }
      if (spec.kind === 'implementation') {
        for (const m of raw.methods ?? []) {
          for (const step of m?.narrative ?? []) {
            if (!Array.isArray(step?.assertsInvariants)) continue;
            step.assertsInvariants = step.assertsInvariants.map((ref: unknown) => {
              const typeRef = typeof ref === 'string' ? assertedTypeRef(ref) : undefined;
              if (typeRef === undefined || typeRef.includes('::') && !qualifiedTarget(typeRef)) return ref;
              const target = typeRef.includes('.') || typeRef.includes('::') ? qualifiedTarget(typeRef) : bareTarget(typeRef);
              const to = respell(spec, side, typeRef, target, typeRef.includes('.') && nameKey(typeRef.split('.')[0]) === nameKey(names.newId));
              if (to === typeRef) return ref;
              record(ref as string, `${to}${(ref as string).slice(typeRef.length)}`);
              return `${to}${(ref as string).slice(typeRef.length)}`;
            });
          }
        }
      }
      if (edits.length === 0) continue;
      writeYamlFile(spec.file, raw);
      for (const e of edits) recordRespelling(result, e, side === 'inside');
    }
  }
  return crossings;
}

/**
 * Step 10: each publicInterfaces consumers entry, on either side, naming a
 * subsystem across the new boundary, dropped — a consumers list admits only
 * subsystems of its own tree, and between projects the L0 export table governs
 * who may use a name. A list left empty is removed (absent: anyone of its
 * project may depend). Each drop recorded.
 */
function dropCrossingConsumers(inside: RawSpec[], outside: RawSpec[], result: PromoteResult): void {
  const idsOf = (specs: RawSpec[]): Set<string> => new Set(specs.filter((s) => s.kind === 'subsystem').map((s) => s.id));
  const sides: [RawSpec[], Set<string>][] = [[inside, idsOf(outside)], [outside, idsOf(inside)]];
  for (const [specs, across] of sides) {
    for (const spec of specs.filter((s) => s.kind === 'subsystem')) {
      patchKeepingStamp(spec.file, (raw) => {
        let changed = false;
        for (const entry of raw.publicInterfaces ?? []) {
          if (!Array.isArray(entry?.consumers)) continue;
          const dropped = entry.consumers.filter((c: unknown) => typeof c === 'string' && across.has(c));
          if (dropped.length === 0) continue;
          const kept = entry.consumers.filter((c: unknown) => !dropped.includes(c));
          if (kept.length > 0) entry.consumers = kept;
          else delete entry.consumers;
          changed = true;
          const what = entry.component ?? entry.typeDef ?? entry.interface ?? entry.from ?? '(entry)';
          result.consumersDropped.push(`${spec.id} ${what}: ${dropped.join(', ')}${kept.length === 0 ? ' (the list is gone: the L0 export table governs who outside may use it)' : ''}`);
        }
        return changed;
      });
    }
  }
}

/**
 * Why a producer at `dir` exports nothing to a project reading it at
 * `readAt`, when it exports names only to a narrower audience — the audience
 * each is exported at, the one it is read at and the ranking, as `wairon
 * externals add` says it; null when it exports something at `readAt` or
 * nothing at all.
 */
function audienceRefusal(dir: string, readAt: string): string | null {
  let entries: { publicName: string; audience?: string }[] = [];
  try {
    entries = runWithProjectRoot(dir, () => resolveProjectExports().entries);
  } catch {
    return null;
  }
  if (entries.length === 0 || entries.some((e) => audienceRank(e.audience) >= audienceRank(readAt))) return null;
  const widest = [...new Set(entries.map((e) => e.audience ?? 'instance'))].sort((a, b) => audienceRank(b) - audienceRank(a));
  const names = [...new Set(entries.map((e) => e.publicName))];
  return `the producer exports its ${names.length} name(s) (${names.slice(0, 5).map((n) => `"${n}"`).join(', ')}${names.length > 5 ? ', …' : ''}) to \`${widest.join('`, `')}\` only, and a git member is read from outside its family, at \`${readAt}\`; audiences, narrowest first: ${(SURFACE_AUDIENCES as readonly string[]).join(' < ')} — widen the export's audience in the producer's L0 (to \`${readAt}\` or wider), or consume it from inside its family (a path member)`;
}

/** Ascending reach rank of an audience; an absent one reads as instance, the default an L0 entry declares. */
function audienceRank(audience: string | undefined): number {
  const idx = (SURFACE_AUDIENCES as readonly string[]).indexOf(audience ?? 'instance');
  return idx === -1 ? (SURFACE_AUDIENCES as readonly string[]).indexOf('instance') : idx;
}

/**
 * Step 15 (completeness): every name the parent's L0 now re-exports from the
 * member — an entry `from: <alias>` naming a component, an interface or a type,
 * or a whole re-export of it — exported by the new project too, at the parent
 * entry's audience or wider, under the public name the parent entry gave it;
 * then each such parent entry re-pointed at that public name, so no re-export
 * names an item the member does not export and none is wider than its source.
 */
function exportReExported(inside: RawSpec[], memberDir: string, alias: string, result: PromoteResult): void {
  invalidateSpecCache();
  const parent = loadSystemSpec();
  const parentEntries = (parent?.publicInterfaces ?? []) as ExportEntry[];
  const entries = parentEntries.filter((e) => e.from === alias);
  if (!parent || entries.length === 0) return;
  const parentId = effectiveProjectId(projectConfigRepository.load() ?? { name: parent.name }) ?? parent.name;
  // The public name each named parent entry requests from the member, by entry.
  const repointed = new Map<ExportEntry, { name: string; field: 'component' | 'typeDef'; item: string }>();
  runWithProjectRoot(memberDir, () => {
    invalidateSpecCache();
    const system = loadSystemSpec();
    if (!system) return;
    const own = [...(system.publicInterfaces ?? [])] as ExportEntry[];
    const types = loadTypeSpecs();
    let changed = false;
    for (const e of entries) {
      const audience = e.audience ?? 'instance';
      // A whole re-export: every subsystem of the part re-exported whole, at the parent's audience.
      if (e.component === undefined && e.typeDef === undefined && e.interface === undefined) {
        for (const s of inside.filter((x) => x.kind === 'subsystem')) {
          const whole = own.find((x) => x.from === s.id && x.component === undefined && x.typeDef === undefined && x.interface === undefined);
          if (whole) {
            if (audienceRank(whole.audience) < audienceRank(audience)) {
              whole.audience = audience;
              changed = true;
              result.exported.push(`${alias} L0: everything ${s.id} exports widened to ${audience} (re-exported whole by the parent)`);
            }
            continue;
          }
          own.push({ from: s.id, audience });
          changed = true;
          result.exported.push(`${alias} L0: everything ${s.id} exports at ${audience} (re-exported whole by the parent)`);
        }
        continue;
      }
      // A named one: the item it names, a type or a component (an interface names its component).
      const type = e.typeDef !== undefined ? types.find((t) => t.id === localIn(e.typeDef!, alias)) : undefined;
      const interfaceId = e.interface !== undefined ? localIn(e.interface, alias) : undefined;
      const componentId = e.component !== undefined
        ? localIn(e.component, alias)
        : interfaceId !== undefined ? loadInterfaceSpec(interfaceId)?.component : undefined;
      const component = type === undefined && componentId !== undefined ? loadComponentSpec(componentId) : null;
      if (type === undefined && !component) continue;
      const field: 'component' | 'typeDef' = type ? 'typeDef' : 'component';
      const item = type ? type.id : component!.id;
      const publicName = l0ExportName(e) ?? (interfaceId ?? item);
      if (type?.subsystem) exportTypeFromSubsystem(type.subsystem, type.id);
      // An entry the member already holds for the item keeps its public name, widened to the parent's audience.
      const held = own.find((x) => x[field] === item && (interfaceId === undefined || x.interface === undefined || x.interface === interfaceId));
      if (held) {
        if (audienceRank(held.audience ?? 'project') < audienceRank(audience)) {
          held.audience = audience;
          changed = true;
        }
        const name = (l0ExportName(held) ?? (held.interface ?? item)) as string;
        result.exported.push(`${alias} L0: ${item} as ${name} at ${held.audience} (re-exported by the parent)`);
        repointed.set(e, { name, field, item });
        continue;
      }
      const subsystem = type ? type.subsystem : component!.subsystem;
      own.push({
        ...(subsystem ? { from: subsystem } : {}),
        [field]: item,
        ...(interfaceId !== undefined && !type ? { interface: interfaceId } : {}),
        ...(publicName !== (interfaceId ?? item) ? { as: publicName } : {}),
        ...(e.details !== undefined ? { details: e.details } : {}),
        audience,
      });
      changed = true;
      result.exported.push(`${alias} L0: ${item}${publicName !== item ? ` as ${publicName}` : ''} at ${audience} (re-exported by the parent)`);
      repointed.set(e, { name: publicName, field, item });
    }
    if (changed) saveSystemSpec({ ...system, publicInterfaces: own as typeof system.publicInterfaces });
    // The public name each item is exported under, as the member's own table binds it.
    invalidateSpecCache();
    const table = resolveProjectExports();
    for (const [e, to] of repointed) {
      const interfaceId = e.interface !== undefined ? localIn(e.interface, alias) : undefined;
      const bound = table.entries.find((x) => (to.field === 'typeDef'
        ? x.typeDef === to.item
        : x.component === to.item && (interfaceId === undefined || x.interface === undefined || x.interface === interfaceId)));
      if (bound) to.name = bound.publicName;
    }
  });
  invalidateSpecCache();
  if (repointed.size === 0) return;
  // Each named parent entry re-exports the member's public name now, its own `as`, audience and details kept.
  const next = parentEntries.map((e) => {
    const to = repointed.get(e);
    if (!to) return e;
    const { component: _c, interface: _i, typeDef: _t, ...rest } = e;
    const before = e.interface ?? e.component ?? e.typeDef;
    const out: ExportEntry = { ...rest, [to.field]: to.name, ...(e.as === undefined && to.name !== before ? { as: before } : {}) };
    const shownAs = out.as ?? to.name;
    result.exported.push(`${parentId} L0: ${shownAs} re-exported through ${alias} as ${to.name} at ${e.audience ?? 'instance'} (was ${before} from subsystem ${alias})`);
    return out;
  });
  saveSystemSpec({ ...parent, publicInterfaces: next as typeof parent.publicInterfaces });
  invalidateSpecCache();
}

/** A promoted part's L0 vision, recognised as saying nothing beyond its names (saysMoreThanItsName). */
function promotedVision(id: string, parentName: string): string {
  return `Project ${id}, promoted from a part of ${parentName}`;
}

/** Array filter: each value once. */
function unique<T>(value: T, index: number, all: T[]): boolean {
  return all.indexOf(value) === index;
}

/**
 * Steps 12-13 of promoteMember: each target of a crossing exported on the
 * side that owns it — the parent's (`out`, the member's references back) under
 * the bound root, the member's (`in`) under its own — and each bare type name
 * imported by name through the alias that now supplies it.
 */
function exportCrossings(crossings: Crossing[], memberDir: string, alias: string, parentId: string, direction: 'out' | 'in', result: PromoteResult): void {
  const targets = [...new Set(crossings.map((c) => c.target))];
  const bare = [...new Set(crossings.filter((c) => c.position === 'bare-type').map((c) => c.target))];
  // An abstraction a contract on the other side implements is exported with role implement.
  const implemented = new Set(crossings.filter((c) => c.viaImplements).map((c) => c.target));
  if (direction === 'out') {
    for (const name of exportItems(targets, implemented)) result.exported.push(`${parentId} L0: ${name}`);
    if (bare.length > 0) {
      const names = bare.map((t) => publicNameIn('type', t));
      projectConfigRepositoryAt(memberDir).importNames(parentId, names);
      result.imported.push(`${alias}: externals.${parentId}.use gains ${names.join(', ')}`);
    }
  } else {
    for (const name of runWithProjectRoot(memberDir, () => exportItems(targets, implemented))) result.exported.push(`${alias} L0: ${name}`);
    if (bare.length > 0) {
      const names = bare.map((t) => runWithProjectRoot(memberDir, () => publicNameIn('type', t)));
      projectConfigRepository.importNames(alias, names);
      result.imported.push(`${parentId}: members.${alias}.use gains ${names.join(', ')}`);
    }
  }
}

/** A key's local id within its project. */
function localIn(key: string, project: string): string {
  return project && key.startsWith(`${project}::`) ? key.slice(project.length + 2) : key;
}

/**
 * Export each local id of the bound project that crosses the boundary: a type
 * through its subsystem (as its own) and the L0; a component its subsystem
 * already exports through the L0. Each entry is added only when missing, at
 * the audience a family sees (`project`).
 */
function exportItems(ids: string[], implemented: ReadonlySet<string> = new Set()): string[] {
  if (ids.length === 0) return [];
  invalidateSpecCache();
  const system = loadSystemSpec();
  if (!system) return [];
  const entries = [...(system.publicInterfaces ?? [])] as { from?: string; component?: string; typeDef?: string; audience?: string; role?: string }[];
  const types = loadTypeSpecs();
  const added: string[] = [];
  for (const id of ids) {
    if (!PUBLIC_NAME_RE.test(id)) continue;
    const type = types.find((t) => t.id === id);
    if (type) {
      if (type.subsystem) exportTypeFromSubsystem(type.subsystem, id);
      // A type re-exported from the subsystem that owns it — the canonical form, never an implicit lookup.
      if (!entries.some((e) => e.typeDef === id && (e.from === undefined || e.from === type.subsystem))) {
        entries.push({ ...(type.subsystem ? { from: type.subsystem } : {}), typeDef: id, audience: 'project' });
        added.push(type.subsystem ? `${id} (from ${type.subsystem})` : id);
      }
      continue;
    }
    const component = loadComponentSpec(id);
    if (!component) continue;
    const exported = resolveSubsystemExports(component.subsystem).entries.some((e) => e.kind === 'component' && e.component === id);
    if (exported && !entries.some((e) => e.component === id)) {
      entries.push({ from: component.subsystem, component: id, ...(implemented.has(id) ? { role: 'implement' } : {}), audience: 'project' });
      added.push(`${id} (from ${component.subsystem})${implemented.has(id) ? ' with role implement' : ''}`);
    }
  }
  if (entries.length !== (system.publicInterfaces ?? []).length) {
    saveSystemSpec({ ...system, publicInterfaces: entries as typeof system.publicInterfaces });
  }
  return added;
}

/** A type exported as its own by the subsystem that owns it, when it is not already. */
function exportTypeFromSubsystem(subsystemId: string, typeId: string): void {
  const sub = loadSubsystemSpec(subsystemId);
  if (!sub || sub.publicInterfaces.some((pi) => pi.typeDef === typeId && pi.from === undefined)) return;
  // A structural edit, its updatedAt kept, so a demote that retires it restores the file byte for byte.
  patchKeepingStamp(getSubsystemPath(subsystemId), (raw) => {
    raw.publicInterfaces = [...(raw.publicInterfaces ?? []), { typeDef: typeId }];
    return true;
  });
}

/**
 * internalize_result — what internalizing a member did with each thing the
 * member held: the subsystems and types it moved, where each piece of the
 * member's own metadata went, the externals the parent now declares, and every
 * file deleted — so no part of the member's .wai disappears unlisted.
 */
export interface InternalizeResult {
  subsystems: string[];
  types: string[];
  placed: string[];
  externals: string[];
  deleted: string[];
  /** Each piece of metadata deliberately not carried, with the reason. */
  notCarried: string[];
  /**
   * Demote only: one line per consumers list widened by the subsystems across
   * the old boundary that depend on the surface it restricts — the use the
   * project boundary's export table granted, kept as the list a part needs.
   */
  consumersRestored: string[];
  /**
   * Internalize and demote: one line per contract or type method whose stored
   * signature text the respelling across the old boundary left stale and was
   * re-derived from its params.
   */
  signaturesRederived?: string[];
}

/**
 * Every entry wairon itself writes under a project's .wai, by the group a
 * deleted list names it under — each one a write that ends a project's
 * boundary (demote, internalize) must recognise, or every project `wairon
 * init` scaffolded is refused. The specs folder and an open transaction are
 * handled apart. What a project defines for its design and the home project
 * can hold — a variant, a vendored pack — is PLACED there (`place`); a file
 * there of the same name that differs refuses, before anything moves. All the
 * rest ends with the boundary and is deleted, each file listed: the
 * configuration, lock and pins; outputs `generate` and `init` derive again;
 * the design workbook (an assistant's log beside the specs, which hold the
 * design — a workbook that differs from the home's is named in notCarried);
 * and the project's bindings to a host or a producer, which bind a project
 * that no longer exists.
 */
const MEMBER_WAI_GROUPS: ReadonlyMap<string, string> = new Map([
  ['project.yaml', 'project.yaml'],
  ['lock.json', 'lock'],
  ['inputs.lock.yaml', 'pins and snapshots'],
  ['externals', 'pins and snapshots'],
  ['surfaces', 'legacy surfaces'],
  ['agents', 'derived outputs'],
  ['context', 'derived outputs'],
  ['docs', 'derived outputs'],
  ['generated', 'derived outputs'],
  ['rules', 'derived outputs'],
  ['templates', 'derived outputs'],
  ['topology.yaml', 'derived outputs'],
  ['mcp', 'derived outputs'],
  ['phased_design.md', 'design workbook'],
  // `wairon init` writes it to keep the spec write lock out of git; it ends with the .wai it ignores for.
  ['.gitignore', 'derived outputs'],
  ['.spec-write.lock', 'derived outputs'],
  ['git.json', 'host and producer bindings'],
  ['remote.json', 'host and producer bindings'],
  ['producers.json', 'host and producer bindings'],
  // A clone's origin record: it records the project's own clonedFrom, so it ends with the project.
  ['origin.json', 'origin record'],
  ['variants', 'placed in this project'],
  ['packs', 'placed in this project'],
]);

/** The .wai entries whose files go to the home project instead of being deleted. */
const PLACED_WAI_ENTRIES: ReadonlySet<string> = new Set(['variants', 'packs']);

/** Each file a member's placed .wai entries hold, by its path under .wai, with where it lands in the home project. */
function placedWaiFiles(memberDir: string, homeRoot: string): { rel: string; from: string; to: string }[] {
  const wai = path.join(memberDir, '.wai');
  const home = path.join(homeRoot, '.wai');
  return [...PLACED_WAI_ENTRIES].filter((entry) => ioFiles.exists(path.join(wai, entry)))
    .flatMap((entry) => listFilesRecursive(path.join(wai, entry), ''))
    .map((from) => {
      const rel = toPosixPath(path.relative(wai, from));
      return { rel, from, to: path.join(home, rel) };
    });
}

/**
 * Every reason the member's .wai cannot end with its boundary, each named: an
 * entry wairon never writes (someone else's file), and a file the home
 * project already holds under the same name with other content.
 */
function waiRefusals(memberDir: string, homeRoot: string): string[] {
  const out: string[] = [];
  const wai = path.join(memberDir, '.wai');
  for (const entry of ioFiles.exists(wai) ? ioFiles.list(wai) : []) {
    if (entry === 'specs' || entry === 'transactions' || entry.startsWith('.spec-write.lock') || MEMBER_WAI_GROUPS.has(entry)) continue;
    out.push(`its .wai holds "${entry}", which this write does not recognise — move or delete it by hand`);
  }
  for (const f of placedWaiFiles(memberDir, homeRoot)) {
    if (ioFiles.exists(f.to) && !ioFiles.readBytes(f.to).equals(ioFiles.readBytes(f.from))) {
      out.push(`its .wai/${f.rel} differs from this project's file of that name — reconcile the two by hand first`);
    }
  }
  return out;
}

/**
 * What the member defined that the home project keeps: each placed file moved
 * into the home's .wai (one equal to the home's is left to be deleted), each
 * named in `placed`; and a design workbook that says more than the home's,
 * named in `notCarried` — it is deleted with the rest.
 */
function placeWaiEntries(memberDir: string, homeRoot: string, result: InternalizeResult): void {
  for (const f of placedWaiFiles(memberDir, homeRoot)) {
    if (ioFiles.exists(f.to)) continue;
    ioFiles.ensureDir(path.dirname(f.to));
    ioFiles.copyFile(f.from, f.to);
    result.placed.push(`.wai/${f.rel} → this project's .wai/${f.rel}`);
  }
  const workbook = path.join(memberDir, '.wai', 'phased_design.md');
  if (!ioFiles.exists(workbook)) return;
  // A workbook is written for one project's name: compared with the home's, names aside.
  const named = (dir: string, text: string): string => {
    const name = configAt(dir)?.name;
    return (name ? text.split(name).join('<project>') : text).replace(/\r\n/g, '\n');
  };
  const homeWorkbook = path.join(homeRoot, '.wai', 'phased_design.md');
  const theirs = named(memberDir, ioFiles.readText(workbook));
  const ours = ioFiles.exists(homeWorkbook) ? named(homeRoot, ioFiles.readText(homeWorkbook)) : null;
  if (ours !== theirs) {
    result.notCarried.push('.wai/phased_design.md: the member\'s design workbook differs from this project\'s — it is deleted with the boundary (the design itself is its specs, which move); copy what you want to keep from it first');
  }
}

/** A member of the bound root as internalize reads it, before anything moves. */
interface InternalizeScan {
  alias: string;
  member: ProjectFamily['nodes'][number];
  memberDir: string;
  config: ProjectConfig | null;
  system: SystemSpec | null;
  subsystems: string[];
  types: string[];
  home: string;
  parentId: string | undefined;
}

/**
 * core_orchestrator.internalizeMember — fold a member back into the bound
 * project, whole: every subsystem and project-level type moves under the bound
 * project's specs, and each piece of the member's own metadata goes to a home
 * instead of being deleted — its L0 vision onto the home subsystem, its L0
 * requirements into the bound L0, its language, profile and depth onto the
 * moved subsystems, its members and externals into the bound configuration,
 * its packs adopted or dropped as the destination says, and the destination's
 * exports as re-exports from the moved subsystems. What has no home (its lock,
 * pins, derived outputs) is deleted and listed. Every refusal is found before
 * anything moves. Pins of the carried externals and references from OTHER
 * family projects are the family migration's, never this write's.
 */
export function internalizeMember(alias: string, destination: InternalizeDestination): InternalizeResult {
  // Step 1: the graph of the bound root.
  const family = graph();
  // Step 13 (stage 8): a part's specs are already this project's own — its internalize is a storage move.
  const part = family.nodes.find((n) => n.namespace === '')?.parts.find((p) => p.alias === alias);
  if (part) return internalizePart(alias, part);
  // A project in a `../` sibling checkout: demoted in place first, then moved in as the part it became.
  if (storedAsSibling(alias)) {
    const demoted = demoteMember(alias, destination);
    const nowPart = graph().nodes.find((n) => n.namespace === '')?.parts.find((p) => p.alias === alias);
    if (!nowPart) throw new WaironError(`cannot internalize "${alias}": demoted, it does not read as a part of this project.`);
    const moved = internalizePart(alias, nowPart);
    return { ...demoted, subsystems: moved.subsystems, types: moved.types, deleted: [...demoted.deleted, ...moved.deleted].sort() };
  }
  const member = family.nodes.find((n) => n.parent === '' && n.mountAlias === alias);
  // Steps 2-3.
  if (!member) {
    throw new WaironError(`cannot internalize: no member is declared under that alias ("${alias}").`);
  }
  // Steps 4-7: the home and the member's configuration.
  const scan = scanMember(family, alias, member, destination);
  // Steps 8-10: every refusal before anything moves.
  const refusals = internalizeRefusals(scan, destination);
  if (refusals.length > 0) {
    throw new WaironError(`cannot internalize "${alias}": the member cannot be taken in whole — ${refusals.join('; ')}.`);
  }
  const result: InternalizeResult = { subsystems: scan.subsystems, types: scan.types, placed: [], externals: [], deleted: [], notCarried: [], consumersRestored: [] };
  // What crosses the old boundary, read BEFORE anything moves.
  const intoMember = crossingReferences(family, '', member.namespace);
  const backOut = crossingReferences(family, member.namespace, '');
  // Step 12: every subsystem and project-level type moves in.
  const rewritten = moveMemberSpecs(scan, (ref) => intoMember.get(ref) ?? backOut.get(ref) ?? ref);
  // Step 13: what the member held for its subsystems.
  placeOnSubsystems(scan, result);
  // Step 14: what it held as a project, into the bound L0.
  placeOnSystem(scan, destination, result);
  // Steps 15-17: its members and externals.
  carryDeclarations(scan, result);
  // Steps 18-19: its packs.
  carryPacks(scan, destination, result);
  // Step 20: the member leaves `members` (false for a legacy declaration).
  projectConfigRepository.removeMember(alias);
  // Step 21: what remains of its .wai, each file listed — what the home keeps placed there first.
  placeWaiEntries(scan.memberDir, getProjectRoot(), result);
  result.deleted = deleteMemberWai(scan.memberDir);
  invalidateSpecCache();
  // Step 22: every spec that referenced across the old boundary, re-saved — each
  // signature text its respelled params contradict named, the re-save writing the derived one.
  rederiveSignatures(new Set(rewritten.map((s) => s.id)), result.signaturesRederived ??= []);
  for (const spec of rewritten) if (spec.kind !== 'system') normalizeSpecReferences(spec.kind, spec.id);
  invalidateSpecCache();
  // A consumers list still restricting a surface names the subsystems that came across the old boundary and use it.
  restoreMovedConsumers(scan.subsystems, result);
  invalidateSpecCache();
  // Step 23.
  return result;
}

/**
 * internalizeMember for a PART (stage 8): a storage move only. Every spec
 * file of the part moves under the bound project's specs folder at the same
 * place, each moved implementation's file paths re-expressed against the bound
 * root; the member entry goes, and what remains of the part's .wai (its
 * PartOf, its pin of the parent) is deleted, each listed. No reference changes:
 * the part's specs are already the project's own.
 */
function internalizePart(alias: string, part: ProjectFamily['nodes'][number]['parts'][number]): InternalizeResult {
  // Step 8: refusals before anything moves.
  if (part.storage === 'git') {
    throw new WaironError(`cannot internalize: the part "${alias}" is fetched from git — its files are the fetch cache's. Internalize it from a checkout of its repository.`);
  }
  if (part.directory === undefined) throw new WaironError(`cannot internalize: the part "${alias}" cannot be read (${part.reason ?? 'its directory is absent'}).`);
  const root = getProjectRoot();
  const specsDir = aiPathsAt(root).specsDir();
  const partDir = part.directory;
  const types = loadTypeSpecs().filter((t) => !t.subsystem && part.specIds.includes(t.id)).map((t) => t.id);
  // Step 12: the files move in — a file landing on an existing one refuses before anything moves.
  const moved = moveTreeInto(aiPathsAt(partDir).specsDir(), specsDir, new Set());
  rebaseImplementationPaths(specsDir, partDir, root, moved);
  // Step 21: the member entry goes.
  projectConfigRepository.removeMember(alias);
  // Step 22: what remains of the part's .wai, each file listed.
  const deleted = deleteMemberWai(partDir);
  invalidateSpecCache();
  // Step 24.
  return { subsystems: part.subsystems, types, placed: [], externals: [], deleted, notCarried: [], consumersRestored: [] };
}

/** Steps 4-7: the member's subsystems and types, its home, its L0 and its configuration. */
function scanMember(family: ProjectFamily, alias: string, member: ProjectFamily['nodes'][number], destination: InternalizeDestination): InternalizeScan {
  const root = getProjectRoot();
  const memberDir = assertContainedProjectPath(root, path.relative(root, member.directory) || '.');
  const local = (key: string): string => localIn(key, member.namespace);
  const subsystems = loadSubsystemSpecs().filter((s) => family.owners.get(s.id) === member.namespace).map((s) => local(s.id));
  const types = loadTypeSpecs().filter((t) => family.owners.get(t.id) === member.namespace && !t.subsystem).map((t) => local(t.id));
  const system = runWithProjectRoot(memberDir, () => loadSystemSpec());
  // Step 4: the home it names, else the member's only subsystem.
  const named = destination.home ?? '';
  const home = named !== '' ? named : subsystems.length === 1 ? subsystems[0] : '';
  // Steps 5-6.
  const own = new Set(loadSubsystemSpecs().filter((s) => (family.owners.get(s.id) ?? '') === '' && !s.projectPath).map((s) => s.id));
  if ((home !== '' && !subsystems.includes(home) && !own.has(home)) || (home === '' && saysMoreThanItsName(system))) {
    throw new WaironError(
      `cannot internalize "${alias}": the member's metadata needs a home subsystem (--into) — `
      + `${home === '' ? 'none was named' : `"${home}" is no subsystem of the member or of this project`}; the member's subsystems are ${subsystems.join(', ') || 'none'}.`,
    );
  }
  // Step 7: its configuration, read under its own binding.
  const config = runWithProjectRoot(memberDir, () => {
    try {
      return projectConfigRepository.load();
    } catch {
      return null;
    }
  });
  const parentId = family.nodes.find((n) => n.namespace === '')?.id;
  return { alias, member, memberDir, config, system, subsystems, types, home, parentId };
}

/**
 * Whether a member's L0 says anything a home must keep: a vision beyond its
 * own name. The vision a scaffold wrote from names alone — externalize's
 * `Core vision for <name>`, createMember's `Member <alias> of …` — says
 * nothing more than the names do.
 */
function saysMoreThanItsName(system: SystemSpec | null): boolean {
  const vision = system?.vision?.trim() ?? '';
  const name = system?.name.trim() ?? '';
  const scaffolded = vision === bootstrapSystemSpec(name, '').vision || /^Member [a-z0-9_-]+ of (?:the .+ project|its parent project)$/.test(vision)
    || /^Project [a-z0-9._-]+, promoted from a part of .+$/.test(vision);
  return vision !== '' && vision !== name && !scaffolded;
}

/** Step 8: every reason the member cannot be taken in whole, each named. */
function internalizeRefusals(scan: InternalizeScan, destination: InternalizeDestination): string[] {
  const out: string[] = [];
  const bound = projectConfigRepository.load() ?? ({} as ProjectConfig);
  const specsDir = aiPathsAt(getProjectRoot()).specsDir();
  const memberSpecs = aiPathsAt(scan.memberDir).specsDir();
  // A moved spec file landing on an existing one.
  const skip = path.resolve(aiPathsAt(scan.memberDir).specsSystem());
  const taken = (ioFiles.exists(memberSpecs) ? listFilesRecursive(memberSpecs, '') : [])
    .filter((f) => path.resolve(f) !== skip && ioFiles.exists(path.join(specsDir, path.relative(memberSpecs, f))))
    .map((f) => toPosixPath(path.relative(memberSpecs, f)));
  if (taken.length > 0) out.push(`its specs would land on this project's ${taken.join(', ')}`);
  // A carried alias declared differently here.
  out.push(...aliasConflicts(scan, bound));
  // A pack only the member selects, with no adopt or drop.
  if (destination.packs === undefined) {
    for (const pack of memberOnlyPacks(scan.config, bound)) out.push(`it selects the pack ${pack}, which this project does not — say --packs adopt or --packs drop`);
  }
  // Conformance debt, or severity overrides this project does not share.
  const carried = scan.config?.rules?.conformance?.carried ?? [];
  if (carried.length > 0) out.push(`it carries conformance debt (${carried.length} group(s) in rules.conformance.carried) — pay it or move it first`);
  const mine = bound.rules?.sddRuleSeverity ?? {};
  for (const [code, severity] of Object.entries(scan.config?.rules?.sddRuleSeverity ?? {})) {
    if (mine[code] !== severity) out.push(`it overrides ${code} to ${severity}, which this project does not`);
  }
  // A destination export colliding with a public name this project exports for another target.
  const exported = resolveSubsystemExportsOfProject();
  for (const name of destination.exports ?? []) {
    const held = exported.get(name);
    if (held !== undefined && held !== scan.alias) out.push(`the export "${name}" is a public name this project already exports for ${held}`);
  }
  // A file of the member's .wai this write does not recognise, or one its home holds differently.
  out.push(...waiRefusals(scan.memberDir, getProjectRoot()));
  return out;
}

/** The public names the bound L0 exports, each with the alias or subsystem it re-exports from. */
function resolveSubsystemExportsOfProject(): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of (loadSystemSpec()?.publicInterfaces ?? []) as { from?: string; as?: string; component?: string; typeDef?: string }[]) {
    const name = e.as ?? e.component ?? e.typeDef;
    if (name) out.set(name, e.from ?? '');
  }
  return out;
}

/** Each member or external of the member whose alias this project declares for another project. */
function aliasConflicts(scan: InternalizeScan, bound: ProjectConfig): string[] {
  const out: string[] = [];
  for (const m of declaredMembers(scan.config ?? ({} as ProjectConfig))) {
    if (m.alias === scan.alias) continue;
    const here = ownGet(bound.members, m.alias) ?? ownGet(bound.externals, m.alias);
    const dir = path.resolve(scan.memberDir, m.source.path ?? '');
    const boundPath = ownGet(bound.members, m.alias) !== undefined ? memberLocationOf(ownGet(bound.members, m.alias)!) : undefined;
    const same = boundPath !== undefined && path.resolve(getProjectRoot(), boundPath) === dir;
    if (here !== undefined && !same) out.push(`its member "${m.alias}" is an alias this project already declares for another project`);
  }
  for (const [a, decl] of Object.entries(scan.config?.externals ?? {})) {
    if (carriedExternal(scan, a, decl) === 'parent') continue;
    const producer = decl.project ?? a;
    const member = ownGet(bound.members, a);
    const external = ownGet(bound.externals, a);
    if (member !== undefined && a !== scan.alias && memberIdAt(memberLocationOf(member) ?? '') !== producer) {
      out.push(`its external "${a}" is a member alias this project declares for another project`);
    }
    if (external !== undefined && (external.project ?? a) !== producer) out.push(`its external "${a}" names "${producer}", which this project declares as "${external.project ?? a}"`);
  }
  return out;
}

/** The effective id of the project at a member path of the bound root, when it has one. */
function memberIdAt(memberPath: string): string | undefined {
  const config = configAt(path.resolve(getProjectRoot(), memberPath));
  return config ? effectiveProjectId(config) ?? undefined : undefined;
}

/** How one of the member's externals is carried: the parent itself (dropped), or carried. */
function carriedExternal(scan: InternalizeScan, alias: string, decl: { project?: string }): 'parent' | 'carried' {
  return scan.parentId !== undefined && (decl.project ?? alias) === scan.parentId ? 'parent' : 'carried';
}

/** The member's pack selections this project does not select at the same version, as name@version. */
function memberOnlyPacks(config: ProjectConfig | null, bound: ProjectConfig): string[] {
  const mine = (bound.extensions?.packs ?? []).filter((p): p is PackSelection => typeof p !== 'string');
  return (config?.extensions?.packs ?? []).filter((p): p is PackSelection => typeof p !== 'string')
    .filter((p) => !mine.some((q) => q.name === p.name && (q.version ?? '') === (p.version ?? '')))
    .map((p) => `${p.name}${p.version ? `@${p.version}` : ''}`);
}

/** Step 12: move the member's specs in, keys local, file paths re-expressed; the references that crossed re-expressed. */
function moveMemberSpecs(scan: InternalizeScan, remap: (ref: string) => string): RewrittenSpec[] {
  const parentRoot = getProjectRoot();
  const parentSpecsDir = aiPathsAt(parentRoot).specsDir();
  const memberSpecsDir = aiPathsAt(scan.memberDir).specsDir();
  const movedFiles = moveTreeInto(memberSpecsDir, parentSpecsDir, new Set([path.resolve(aiPathsAt(scan.memberDir).specsSystem())]));
  rebaseImplementationPaths(parentSpecsDir, scan.memberDir, parentRoot, movedFiles);
  const parentSystemName = loadSystemSpec()?.name;
  for (const sub of scan.subsystems) {
    patchSubsystemIndex(path.join(parentSpecsDir, sub, '.index.yaml'), (s) => {
      if (parentSystemName) s.parentSystem = parentSystemName;
      delete s.projectPath;
    });
  }
  const rewritten = rewriteRefFields(parentSpecsDir, remap);
  // The reference table reads a type position whole; the type move's rewriter
  // reads every qualified token of it — a generic argument, an optional, a
  // union, a returns — so no position keeps the alias the internalize retires.
  for (const file of listFilesRecursive(parentSpecsDir, '.yaml')) {
    let raw: any;
    try {
      raw = readYamlFile(file);
    } catch {
      continue;
    }
    const kind = raw && typeof raw === 'object' ? specKind(raw) : undefined;
    if (!kind || !respellTypeTokens(raw, remap)) continue;
    writeYamlFile(file, raw);
    const id = kind === 'system' ? 'system' : String(raw.id);
    if (!rewritten.some((s) => s.kind === kind && s.id === id)) rewritten.push({ kind, id });
  }
  invalidateSpecCache();
  return rewritten;
}

/** Step 13: the L0 vision onto the home, and the language, profile and depth onto each moved subsystem that states none. */
function placeOnSubsystems(scan: InternalizeScan, result: InternalizeResult): void {
  const boundSystem = loadSystemSpec();
  const bound = projectConfigRepository.load();
  const stamps: [string, string | undefined, string | undefined][] = [
    ['targetLanguage', scan.system?.targetLanguage, boundSystem?.targetLanguage],
    ['profile', scan.config?.projectType, bound?.projectType],
    ['designDepth', scan.config?.rules?.designDepth, bound?.rules?.designDepth],
  ];
  const stamped = new Map<string, string[]>();
  const refused = new Map<string, string[]>();
  for (const id of scan.subsystems) {
    const sub = loadSubsystemSpec(id);
    if (!sub) continue;
    const next: Record<string, unknown> = { ...sub };
    for (const [field, value, boundValue] of stamps) {
      if (value === undefined || value === boundValue || next[field] !== undefined) continue;
      // A value a subsystem cannot hold is listed, never stamped to raise UNKNOWN_PROFILE.
      const why = unholdable(field, value);
      if (why !== null) {
        refused.set(why, [...(refused.get(why) ?? []), id]);
        continue;
      }
      next[field] = value;
      stamped.set(`${field} ${value}`, [...(stamped.get(`${field} ${value}`) ?? []), id]);
    }
    if (Object.keys(next).length !== Object.keys(sub).length) saveSpec('subsystem', next as SubsystemSpec);
  }
  for (const [what, ids] of stamped) result.placed.push(`${what} → ${ids.join(', ')}`);
  for (const [why, ids] of refused) result.notCarried.push(why.replace('{ids}', ids.join(', ')));
  if (!saysMoreThanItsName(scan.system)) return;
  const home = loadSubsystemSpec(scan.home);
  if (!home) return;
  const paragraph = `From the member project "${scan.alias}" (${scan.system!.name}): ${scan.system!.vision.trim()}`;
  if (!home.description.includes(paragraph)) {
    saveSpec('subsystem', { ...home, description: home.description ? `${home.description}\n\n${paragraph}` : paragraph });
  }
  result.placed.push(`L0 vision → ${scan.home} description`);
}

/**
 * Why a member's value cannot be stamped on a subsystem, with `{ids}` for the
 * subsystems it was not stamped on; null when it can. A projectType becomes a
 * subsystem profile only when it is one — built in, or registered by a pack
 * the bound project loads — and a designDepth only when it is a design depth.
 */
function unholdable(field: string, value: string): string | null {
  if (field === 'profile') {
    const registered = (BUILTIN_PROFILES as readonly string[]).includes(value) || loadProjectExtensions().profiles[value] !== undefined;
    return registered ? null : `projectType ${value} not stamped on {ids}: not a subsystem profile (a project kind, or no built-in profile or loaded pack registers it)`;
  }
  if (field === 'designDepth' && !DesignDepthSchema.safeParse(value).success) {
    return `designDepth ${value} not stamped on {ids}: not a design depth (components | interfaces | implementations)`;
  }
  return null;
}

/** Step 14: requirements, boundaries and databases merged by identity; re-exports re-pointed; the destination's exports added. */
function placeOnSystem(scan: InternalizeScan, destination: InternalizeDestination, result: InternalizeResult): void {
  const system = loadSystemSpec();
  if (!system) return;
  const next = { ...system } as SystemSpec;
  const merge = <T>(field: 'boundaries' | 'globalRequirements' | 'databases', key: (item: T) => string): void => {
    const held = (next[field] ?? []) as unknown as T[];
    const theirs = ((scan.system?.[field] ?? []) as unknown as T[]).filter((item) => !held.some((h) => key(h) === key(item)));
    if (theirs.length === 0) return;
    (next as unknown as Record<string, T[]>)[field] = [...held, ...theirs];
    result.placed.push(`${field} (${theirs.length}) → parent L0`);
  };
  // A boundary or requirement may be written as a bare string or an object: its identity is its name or its text.
  const identity = (field: string) => (item: unknown): string => (typeof item === 'string' ? item : String((item as Record<string, unknown>)[field] ?? ''));
  merge<unknown>('boundaries', identity('name'));
  merge<unknown>('globalRequirements', identity('description'));
  merge<unknown>('databases', identity('id'));
  // The re-exports of the member, re-pointed at the moved subsystems; the destination's exports added.
  const entries = (next.publicInterfaces ?? []) as ExportEntry[];
  const memberEntries = (scan.system?.publicInterfaces ?? []) as ExportEntry[];
  const repointed = entries.flatMap((e) => (e.from === scan.alias ? reExportsOf(e, memberEntries) : [e]));
  for (const name of destination.exports ?? []) {
    const source = memberEntries.find((e) => publicNameOf(e) === name);
    if (!source) throw new WaironError(`cannot internalize "${scan.alias}": the export "${name}" is no public name of the member.`);
    const entry = movedEntry(source);
    if (!repointed.some((e) => publicNameOf(e) === name)) {
      repointed.push(entry);
      result.placed.push(`export ${name} → parent L0 (from ${entry.from ?? 'the project'})`);
    }
  }
  next.publicInterfaces = repointed as SystemSpec['publicInterfaces'];
  if (JSON.stringify(next) !== JSON.stringify(system)) saveSystemSpec(next);
}

/** One L0 export entry as written. */
type ExportEntry = { from?: string; as?: string; component?: string; interface?: string; typeDef?: string; audience?: string; [k: string]: unknown };

const publicNameOf = (e: ExportEntry): string | undefined => e.as ?? e.component ?? e.typeDef;

/** A member's L0 entry as the parent writes it once the member's subsystems are its own: from the subsystem realizing it. */
function movedEntry(e: ExportEntry): ExportEntry {
  if (e.from !== undefined) return { ...e };
  const component = e.component !== undefined ? loadComponentSpec(e.component) : null;
  if (component) return { ...e, from: component.subsystem };
  const type = e.typeDef !== undefined ? loadTypeSpecs().find((t) => t.id === e.typeDef) : undefined;
  return type?.subsystem ? { ...e, from: type.subsystem } : { ...e };
}

/** A parent entry re-exporting from the member, as re-exports from the moved subsystems. */
function reExportsOf(e: ExportEntry, memberEntries: ExportEntry[]): ExportEntry[] {
  const named = e.component ?? e.typeDef;
  const matches = named === undefined ? memberEntries : memberEntries.filter((m) => publicNameOf(m) === named);
  return matches.map((m) => {
    const moved = movedEntry(m);
    const component = moved.component;
    const typeDef = moved.typeDef;
    return {
      ...e,
      ...(moved.from !== undefined ? { from: moved.from } : { from: undefined }),
      ...(component !== undefined ? { component } : {}),
      ...(typeDef !== undefined ? { typeDef } : {}),
      ...(e.as === undefined && publicNameOf(m) !== (component ?? typeDef) ? { as: publicNameOf(m) } : {}),
    };
  }).map((x) => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined)) as ExportEntry);
}

/** Steps 15-17: the member's members and externals, declared here; the `use` each external carried, imported. */
function carryDeclarations(scan: InternalizeScan, result: InternalizeResult): void {
  const root = getProjectRoot();
  for (const m of declaredMembers(scan.config ?? ({} as ProjectConfig))) {
    if (m.problem || m.path === undefined) continue;
    const relPath = toPosixPath(path.relative(root, path.resolve(scan.memberDir, m.path)));
    projectConfigRepository.declareMember(m.alias, {
      source: relPath,
      ...(m.description !== undefined ? { description: m.description } : {}),
      ...(m.use.length > 0 ? { use: m.use } : {}),
    });
    result.placed.push(`member ${m.alias} → parent members as ${m.alias} (${relPath})`);
  }
  const bound = projectConfigRepository.load() ?? ({} as ProjectConfig);
  for (const [alias, decl] of Object.entries(scan.config?.externals ?? {})) {
    if (carriedExternal(scan, alias, decl) === 'parent') continue;
    // A path is re-expressed from the new owner; a hosted record id names the same producer from anywhere.
    const source = externalSourceOf(decl)?.path !== undefined && !path.isAbsolute(externalSourceOf(decl)!.path!)
      ? { path: toPosixPath(path.relative(root, path.resolve(scan.memberDir, externalSourceOf(decl)!.path!))) }
      : decl.source;
    if (ownGet(bound.members, alias) === undefined) {
      projectConfigRepository.declareExternal(alias, {
        ...(decl.project !== undefined ? { project: decl.project } : {}),
        ...(source ? { source } : {}),
        ...(decl.description !== undefined ? { description: decl.description } : {}),
      });
      result.externals.push(alias);
    }
    // Step 17: the names its `use` held, so the moved specs' bare names still resolve.
    if ((decl.use ?? []).length > 0) projectConfigRepository.importNames(alias, decl.use!);
    result.placed.push(`external ${alias} → parent externals as ${alias}`);
  }
}

/** Steps 18-19: each pack only the member selects, adopted (pinned at its version and digest) or dropped. */
function carryPacks(scan: InternalizeScan, destination: InternalizeDestination, result: InternalizeResult): void {
  const bound = projectConfigRepository.load() ?? ({} as ProjectConfig);
  const only = memberOnlyPacks(scan.config, bound);
  const selections = (scan.config?.extensions?.packs ?? []).filter((p): p is PackSelection => typeof p !== 'string');
  for (const label of only) {
    const selection = selections.find((p) => `${p.name}${p.version ? `@${p.version}` : ''}` === label)!;
    if (destination.packs === 'adopt') {
      projectConfigRepository.upsertPackSelection(selection);
      result.placed.push(`pack ${label} adopted`);
    } else {
      result.placed.push(`pack ${label} dropped`);
    }
  }
}

/** Step 21: delete what remains of the member's .wai, every file listed under its group. */
function deleteMemberWai(memberDir: string): string[] {
  const wai = path.join(memberDir, '.wai');
  if (!ioFiles.exists(wai)) return [];
  const deleted = listFilesRecursive(wai, '')
    .filter((f) => { const segs = path.relative(wai, f).split(path.sep); return !segs.includes('transactions') && segs[0] !== '.spec-write.lock'; })
    .map((f) => {
      const rel = toPosixPath(path.relative(wai, f));
      // What is left under specs/ once its subsystems and types moved is its L0, whose pieces were placed above.
      return `${MEMBER_WAI_GROUPS.get(rel.split('/')[0]) ?? 'L0 (its pieces placed)'}: .wai/${rel}`;
    });
  for (const entry of ioFiles.list(wai)) {
    if (entry !== 'transactions') ioFiles.remove(path.join(wai, entry));
  }
  if (ioFiles.list(wai).length === 0) ioFiles.removeEmptyDir(wai);
  return deleted.sort();
}

/** Whether the bound project declares the member under an alias in a `../` sibling checkout (stage 8). */
function storedAsSibling(alias: string): boolean {
  return declaredMembers(projectConfigRepository.load() ?? {}).find((m) => m.alias === alias)?.storage === 'path';
}

/** A project member of the bound root as demote finds it: where it lives, and whether it is contained. */
function memberToDemote(family: ProjectFamily, alias: string): { dir: string; contained: boolean; key?: string } {
  const bound = family.nodes.find((n) => n.namespace === '');
  if (bound?.parts.some((p) => p.alias === alias)) throw new WaironError(`demote refused: "${alias}" is already a part of this project.`);
  const node = family.nodes.find((n) => n.parent === '' && n.mountAlias === alias);
  // A `../` sibling is a node of the family like a contained member; demoted, it is a part stored outside, naming its parent.
  if (node) return { dir: node.directory, contained: !storedAsSibling(alias), key: node.namespace };
  const referenced = bound?.externals.find((e) => e.role === 'member' && e.alias === alias);
  if (referenced?.sourceKind === 'git') {
    throw new WaironError(`demote refused: the member "${alias}" is fetched from git — its files are the fetch cache's. Demote it from a checkout of its repository.`);
  }
  if (referenced?.sourceKind === 'hosted') throw new WaironError(`demote refused: the member "${alias}" is a hosted record of its own — a part is part of its parent's record, so it must live in this project's tree.`);
  if (referenced?.directory !== undefined && ioFiles.exists(referenced.directory)) return { dir: referenced.directory, contained: false };
  throw new WaironError(`demote refused: this project declares no project member "${alias}".`);
}

/** A public name of a project's export table → the local id it exports, under that project's own binding. */
function localsOf(root: string): Map<string, string> {
  return runWithProjectRoot(root, () => {
    invalidateSpecCache();
    const table = resolveProjectExports();
    return new Map(table.entries.map((e) => [e.publicName, localIn(e.component ?? e.typeDef ?? e.publicName, '')] as const));
  });
}

/** Every reason a project member cannot become a part of the bound project in place, each named. */
function demoteRefusals(scan: InternalizeScan, destination: InternalizeDestination, memberIds: Set<string>, family: ProjectFamily): string[] {
  const out: string[] = [];
  const bound = projectConfigRepository.load() ?? ({} as ProjectConfig);
  // A spec id of the member that this project's own specs already declare.
  const ownIds = new Set([...family.owners].filter(([, owner]) => owner === '').map(([key]) => key));
  const taken = [...memberIds].filter((id) => ownIds.has(id)).sort();
  if (taken.length > 0) out.push(`its spec ids ${taken.map((t) => `"${t}"`).join(', ')} are already this project's`);
  out.push(...aliasConflicts(scan, bound));
  if (destination.packs === undefined) {
    for (const pack of memberOnlyPacks(scan.config, bound)) out.push(`it selects the pack ${pack}, which this project does not — say --packs adopt or --packs drop`);
  }
  const carried = scan.config?.rules?.conformance?.carried ?? [];
  if (carried.length > 0) out.push(`it carries conformance debt (${carried.length} group(s) in rules.conformance.carried) — pay it or move it first`);
  const mine = bound.rules?.sddRuleSeverity ?? {};
  for (const [code, severity] of Object.entries(scan.config?.rules?.sddRuleSeverity ?? {})) {
    if (mine[code] !== severity) out.push(`it overrides ${code} to ${severity}, which this project does not`);
  }
  const exported = resolveSubsystemExportsOfProject();
  for (const name of destination.exports ?? []) {
    const held = exported.get(name);
    if (held !== undefined && held !== scan.alias) out.push(`the export "${name}" is a public name this project already exports for ${held}`);
  }
  out.push(...waiRefusals(scan.memberDir, getProjectRoot()));
  return out;
}

/**
 * core_orchestrator.demoteMember — demote a project member of the bound
 * project to a part IN PLACE (stage 8), promoteMember's inverse: its files
 * stay where they are and its project content is removed — each piece of its
 * own metadata sent to a home exactly as internalizeMember sends it, its L0,
 * configuration, lock, pins and derived outputs deleted (a member outside the
 * project keeps a configuration naming its parent), and every reference across
 * the old boundary re-saved as a local id. Locks nothing.
 */
export function demoteMember(alias: string, destination: InternalizeDestination): InternalizeResult {
  // Step 1: the graph — the project member under the alias.
  const family = graph();
  const { dir, contained, key } = memberToDemote(family, alias);
  const root = getProjectRoot();
  // Step 2: its configuration, L0 and specs, read under its own binding.
  const memberSpecs = rawSpecs(specFilesUnder(aiPathsAt(dir).specsDir()).filter((f) => path.resolve(f) !== path.resolve(aiPathsAt(dir).specsSystem())));
  const config = configAt(dir);
  const system = runWithProjectRoot(dir, () => {
    invalidateSpecCache();
    return loadSystemSpec();
  });
  invalidateSpecCache();
  const parentId = effectiveProjectId(projectConfigRepository.load() ?? { name: loadSystemSpec()?.name ?? '' }) ?? undefined;
  const subsystems = memberSpecs.filter((s) => s.kind === 'subsystem').map((s) => s.id);
  const types = memberSpecs.filter((s) => s.kind === 'type' && !s.raw.subsystem).map((s) => s.id);
  const named = destination.home ?? '';
  const home = named !== '' ? named : subsystems.length === 1 ? subsystems[0] : '';
  const scan: InternalizeScan = { alias, member: (key ? family.nodes.find((n) => n.namespace === key) : family.nodes[0])!, memberDir: dir, config, system, subsystems, types, home, parentId };
  // Steps 3-5: every refusal before anything is written.
  const refusals = demoteRefusals(scan, destination, new Set(memberSpecs.filter((s) => s.kind !== 'system').map((s) => s.id)), family);
  if ((home !== '' && !subsystems.includes(home) && !loadSubsystemSpec(home)) || (home === '' && saysMoreThanItsName(system))) {
    refusals.push(`its metadata needs a home subsystem (--home) — ${home === '' ? 'none was named' : `"${home}" is no subsystem of the member or of this project`}; its subsystems are ${subsystems.join(', ') || 'none'}`);
  }
  if (refusals.length > 0) throw new WaironError(`demote refused: "${alias}" cannot become a part — ${refusals.join('; ')}.`);
  const result: InternalizeResult = { subsystems, types, placed: [], externals: [], deleted: [], notCarried: [], consumersRestored: [], signaturesRederived: [] };
  // What crosses the old boundary, by public name on each side, read BEFORE anything is written.
  const intoMember = localsOf(dir);
  const backOut = localsOf(root);
  invalidateSpecCache();
  const parentAliases = new Set(Object.entries(config?.externals ?? {}).filter(([a, d]) => (d?.project ?? a) === parentId).map(([a]) => a));
  const crossed = new Set<string>();
  const across = (aliases: ReadonlySet<string>, table: Map<string, string>, record: boolean) => (ref: string): string => {
    const segments = ref.split('::');
    if (segments.length !== 2 || !aliases.has(segments[0])) return ref;
    const local = table.get(segments[1]) ?? segments[1];
    if (record) crossed.add(local);
    return local;
  };
  // Step 14 (written first, while both sides still answer to their names): every reference across the boundary, local.
  const ownSpecs = rawSpecs(ownSpecFiles(family, aiPathsAt(dir).specsDir()));
  const parentSide = rewriteRefsIn(ownSpecs, across(new Set([alias]), intoMember, false));
  const memberSide = rewriteRefsIn(memberSpecs, across(parentAliases, backOut, true));
  // A bare name the member imported from this project by `use` crossed too.
  for (const pa of parentAliases) for (const name of ownGet(config?.externals, pa)?.use ?? []) if (name !== '*') crossed.add(backOut.get(name) ?? name);
  const memberNow = rawSpecs(specFilesUnder(aiPathsAt(dir).specsDir()).filter((f) => path.resolve(f) !== path.resolve(aiPathsAt(dir).specsSystem())));
  const parentNow = rawSpecs(ownSpecFiles(family, aiPathsAt(dir).specsDir()));
  // ... and every `alias::<type>` token of a type expression or an asserted invariant, which no whole-value position holds.
  respellQualifiedBack(parentNow, memberNow, { intoMember: (a) => a === alias, backOut: (a) => parentAliases.has(a) }, { intoMember, backOut }, crossed);
  // A consumers list still restricting a surface names the subsystems across the old boundary that use it again.
  restoreCrossingConsumers(memberNow, parentNow, result);
  // Its subsystems belong to this project's L0 again.
  const parentName = loadSystemSpec()?.name;
  if (parentName) {
    for (const s of memberSpecs.filter((x) => x.kind === 'subsystem')) {
      patchKeepingStamp(s.file, (raw) => (raw.parentSystem === parentName ? false : (raw.parentSystem = parentName, true)));
    }
  }
  // Steps 11-12: its project content goes — its L0, configuration, lock, pins and derived outputs, each listed;
  // what the home keeps placed there first.
  placeWaiEntries(dir, root, result);
  result.deleted = deleteProjectContent(dir);
  if (!contained && parentId !== undefined) {
    runWithProjectRoot(dir, () => projectConfigRepository.setPartOf({ project: parentId, path: toPosixPath(path.relative(dir, root)) || '.' }));
  }
  invalidateSpecCache();
  // Step 13: an asserted `as: project` and any `use` dropped from the declaration.
  const declaration = declaredMembers(projectConfigRepository.load() ?? {}).find((m) => m.alias === alias);
  if (declaration?.as !== undefined || (declaration?.use.length ?? 0) > 0) projectConfigRepository.updateMember(alias, { as: '', use: [] });
  invalidateSpecCache();
  // Steps 6-10: what it held as a project, sent home.
  placeOnSubsystems(scan, result);
  placeOnSystem(scan, destination, result);
  carryDeclarations(scan, result);
  carryPacks(scan, destination, result);
  // The exports that existed only for the boundary.
  retireBoundaryExports(family, crossed, key);
  invalidateSpecCache();
  // Every signature text the respelling back left stale, named and re-derived from its params, then every re-saved spec spelled canonically.
  rederiveSignatures(new Set([...parentSide, ...memberSide].map((s) => s.id)), result.signaturesRederived ??= []);
  for (const spec of [...parentSide, ...memberSide]) if (spec.kind !== 'system') normalizeSpecReferences(spec.kind, spec.id);
  invalidateSpecCache();
  // Step 15.
  return result;
}

/**
 * demoteMember's inverse of promote's qualified-token respelling: every
 * `<alias>::<name>` token of a type-expression slot (a returns, a param or
 * field type, a type method's signature) and every asserted invariant's type
 * reference, naming a type across the old boundary, written back in the form a
 * reference to a type of one's own tree takes — `<subsystem>.<type>` for a
 * subsystem's type, the bare id for a project-level one. A name is read
 * through the side's export table first (a public name may differ from the
 * type's id). Each type that crossed into the parent is recorded, so an export
 * that existed only for the boundary retires with it.
 */
function respellQualifiedBack(
  parentSide: RawSpec[],
  memberSide: RawSpec[],
  aliases: { intoMember: (alias: string) => boolean; backOut: (alias: string) => boolean },
  tables: { intoMember: Map<string, string>; backOut: Map<string, string> },
  crossed: Set<string>,
): void {
  const types = [...parentSide, ...memberSide].filter((s) => s.kind === 'type');
  const localForm = (id: string): string | undefined => {
    const found = types.filter((t) => t.id === id);
    if (found.length !== 1) return undefined;
    const sub = found[0].raw?.subsystem;
    return typeof sub === 'string' && sub !== '' ? `${sub}.${id}` : id;
  };
  for (const [specs, across, table, record] of [
    [parentSide, aliases.intoMember, tables.intoMember, false],
    [memberSide, aliases.backOut, tables.backOut, true],
  ] as const) {
    const local = (token: string): string => {
      const segments = token.split('::');
      if (segments.length !== 2 || !across(segments[0])) return token;
      const id = table.get(segments[1]) ?? segments[1];
      const to = localForm(id);
      if (to === undefined) return token;
      if (record) crossed.add(id);
      return to;
    };
    for (const spec of specs) {
      if (!ioFiles.exists(spec.file)) continue;
      const raw = readYamlFile(spec.file) as any;
      if (!raw || typeof raw !== 'object') continue;
      let changed = false;
      for (const slot of typeExpressionSlots(spec.kind, raw)) {
        const value = slot.holder[slot.key] as string;
        const next = respellTypeNames(value, local);
        if (next !== value) {
          slot.holder[slot.key] = next;
          changed = true;
        }
      }
      if (spec.kind === 'implementation') {
        for (const m of raw.methods ?? []) {
          for (const step of m?.narrative ?? []) {
            if (!Array.isArray(step?.assertsInvariants)) continue;
            step.assertsInvariants = step.assertsInvariants.map((ref: unknown) => {
              const typeRef = typeof ref === 'string' ? assertedTypeRef(ref) : undefined;
              if (typeRef === undefined || !typeRef.includes('::')) return ref;
              const to = local(typeRef);
              if (to === typeRef) return ref;
              changed = true;
              return `${to}${(ref as string).slice(typeRef.length)}`;
            });
          }
        }
      }
      if (changed) writeYamlFile(spec.file, raw);
    }
  }
}

/**
 * demoteMember's inverse of promote's step 10. Promote drops each consumers
 * entry naming a subsystem across the new boundary, because between projects
 * the L0 export table governs who may use a name; a part has no export table,
 * so a list that still restricts a surface must name every subsystem across
 * the old boundary that depends on it, or the demote leaves
 * CROSS_SUBSYSTEM_UNLISTED_CONSUMER behind. A surface an export publishes with
 * role implement is used by its IMPLEMENTERS too: a subsystem whose contract
 * lists the abstraction in `implements` is as much its consumer as one that
 * depends on it, and without it the implementer is left
 * ABSTRACTION_UNPUBLISHED. The subsystems added are exactly the dependents and
 * implementers the boundary's exports admitted. A list promote removed
 * whole is not recreated: absent is what it reads as (any subsystem of the
 * project may depend), and no durable record survives the promote to tell it
 * from a list that was never written — the promote's plan named its removal.
 */
function restoreCrossingConsumers(memberSide: RawSpec[], parentSide: RawSpec[], result: InternalizeResult): void {
  const sides: [RawSpec[], RawSpec[]][] = [[memberSide, parentSide], [parentSide, memberSide]];
  for (const [providers, consumers] of sides) {
    const dependents = consumers.filter((c) => c.kind === 'component' && typeof c.raw?.subsystem === 'string' && Array.isArray(c.raw?.dependsOn));
    // The implementers: each contract's `implements`, held by the subsystem of the contract's component.
    const subsystemOf = new Map(consumers.filter((c) => c.kind === 'component' && typeof c.raw?.subsystem === 'string').map((c) => [c.id, c.raw.subsystem as string]));
    const implementers = consumers
      .filter((c) => c.kind === 'interface' && Array.isArray(c.raw?.implements) && subsystemOf.has(c.raw?.component))
      .map((c) => ({ subsystem: subsystemOf.get(c.raw.component)!, implements: c.raw.implements as unknown[] }));
    for (const spec of providers.filter((x) => x.kind === 'subsystem')) {
      patchKeepingStamp(spec.file, (raw) => {
        let changed = false;
        for (const entry of raw.publicInterfaces ?? []) {
          if (!Array.isArray(entry?.consumers) || entry.consumers.length === 0 || typeof entry.component !== 'string') continue;
          const users = [...new Set([
            ...dependents.filter((c) => (c.raw.dependsOn as unknown[]).includes(entry.component)).map((c) => c.raw.subsystem as string),
            ...(entry.role === 'implement' ? implementers.filter((i) => i.implements.includes(entry.component)).map((i) => i.subsystem) : []),
          ])]
            .filter((sub) => sub !== spec.id && !entry.consumers.includes(sub));
          if (users.length === 0) continue;
          entry.consumers = [...entry.consumers, ...users];
          changed = true;
          result.consumersRestored.push(`${spec.id} ${entry.component}: ${users.join(', ')}`);
        }
        return changed;
      });
    }
  }
}

/**
 * internalizeMember's twin of the demote's restoration: the member's subsystems
 * (`moved`) now live in this project's tree, so every specs side is read from
 * the one tree and told apart by the subsystem each spec belongs to.
 */
function restoreMovedConsumers(moved: readonly string[], result: InternalizeResult): void {
  const root = getProjectRoot();
  const l0 = path.resolve(aiPathsAt(root).specsSystem());
  const all = rawSpecs(ownSpecFiles(graph(), path.join(aiPathsAt(root).root(), '.none')).filter((f) => path.resolve(f) !== l0));
  const subsystemOf = new Map(all.filter((c) => c.kind === 'component' && typeof c.raw?.subsystem === 'string').map((c) => [c.id, c.raw.subsystem as string]));
  const inMoved = (spec: RawSpec): boolean => {
    const sub = spec.kind === 'subsystem' ? spec.id : spec.kind === 'component' ? spec.raw?.subsystem : spec.kind === 'interface' ? subsystemOf.get(spec.raw?.component) : undefined;
    return typeof sub === 'string' && moved.includes(sub);
  };
  restoreCrossingConsumers(all.filter(inMoved), all.filter((s) => !inMoved(s)), result);
}

/**
 * Steps 11-12 of demoteMember: delete a member's project content — its L0,
 * and everything in its .wai but its specs and an open transaction — listing
 * each file under its group.
 */
function deleteProjectContent(memberDir: string): string[] {
  const wai = path.join(memberDir, '.wai');
  const deleted: string[] = [];
  const l0 = aiPathsAt(memberDir).specsSystem();
  if (ioFiles.exists(l0)) {
    ioFiles.removeExisting(l0);
    deleted.push(`L0 (its pieces placed): .wai/${toPosixPath(path.relative(wai, l0))}`);
  }
  for (const entry of ioFiles.exists(wai) ? ioFiles.list(wai) : []) {
    if (entry === 'specs' || entry === 'transactions') continue;
    const at = path.join(wai, entry);
    const files = ioFiles.stat(at).isDirectory() ? listFilesRecursive(at, '') : [at];
    for (const f of files) deleted.push(`${MEMBER_WAI_GROUPS.get(entry) ?? 'derived outputs'}: .wai/${toPosixPath(path.relative(wai, f))}`);
    ioFiles.remove(at);
  }
  return deleted.sort();
}

/**
 * The bound L0's entries — and the subsystem type exports behind them — that
 * existed only for a boundary that is gone: an entry at audience project
 * naming a target the demoted member used, which no other project of the
 * family uses.
 */
function retireBoundaryExports(family: ProjectFamily, used: ReadonlySet<string>, memberKey: string | undefined): void {
  if (used.size === 0) return;
  const elsewhere = new Set(family.references.filter((r) => r.producer === '' && r.consumer !== '' && r.consumer !== memberKey).map((r) => localIn(r.target, '')));
  const system = loadSystemSpec();
  if (!system) return;
  const entries = (system.publicInterfaces ?? []) as ExportEntry[];
  const retired = entries.filter((e) => e.audience === 'project' && e.as === undefined
    && ((e.component !== undefined && used.has(e.component)) || (e.typeDef !== undefined && used.has(e.typeDef)))
    && !elsewhere.has(e.component ?? e.typeDef ?? ''));
  if (retired.length === 0) return;
  const kept = entries.filter((e) => !retired.includes(e));
  // None left reads as none declared, as before the boundary existed.
  const { publicInterfaces: _dropped, ...rest } = system;
  saveSystemSpec((kept.length > 0 ? { ...rest, publicInterfaces: kept } : rest) as SystemSpec);
  invalidateSpecCache();
  // An entry naming the type alone, or re-exporting it from the subsystem that owns it (the form promote writes).
  for (const e of retired.filter((x) => x.typeDef !== undefined)) {
    const type = loadTypeSpecs().find((t) => t.id === e.typeDef);
    if (!type?.subsystem || (e.from !== undefined && e.from !== type.subsystem)) continue;
    patchKeepingStamp(getSubsystemPath(type.subsystem), (raw) => {
      const before = (raw.publicInterfaces ?? []).length;
      raw.publicInterfaces = (raw.publicInterfaces ?? []).filter((pi: any) => !(pi?.typeDef === e.typeDef && pi?.from === undefined && Object.keys(pi).length === 1));
      return raw.publicInterfaces.length !== before;
    });
  }
}

// ---------------------------------------------------------------------------
// Stage 8: `member update` — a git member's pinned commit moved.
// ---------------------------------------------------------------------------

/** member_advance — what moving a git member's pin did or would do. */
export interface MemberAdvance {
  alias: string;
  from: string;
  to: string;
  ref?: string;
  added: string[];
  changed: string[];
  removed: string[];
  written: boolean;
}

/** Each spec file under a member root's specs folder, by its path inside the member, with its bytes. */
function specContents(dir: string | null): Map<string, string> {
  const out = new Map<string, string>();
  if (dir === null) return out;
  const specsDir = aiPathsAt(dir).specsDir();
  for (const f of specFilesUnder(specsDir)) out.set(toPosixPath(path.relative(dir, f)), ioFiles.readText(f).replace(/\r\n/g, '\n'));
  return out;
}

/**
 * core_orchestrator.advanceMember — `wairon member update <alias>` (stage 8):
 * move a git member's pin. Resolve the ref (or take the commit given), fetch
 * it, compare the member's spec files at the old and the new commit, and —
 * unless dryRun, or nothing moved — write the new commit into its source. The
 * only way a git member's content changes. Locks nothing.
 */
export function advanceMember(alias: string, ref?: string, commit?: string, dryRun?: boolean): MemberAdvance {
  // Step 1: the member's git source and its pinned commit.
  const member = declaredMembers(projectConfigRepository.load() ?? {}).find((m) => m.alias === alias);
  if (!member || member.storage !== 'git' || member.source.git === undefined) {
    throw new WaironError(`Refusing to update "${alias}": this project declares no git member under that alias — \`member update\` moves a git member's pinned commit.`);
  }
  const url = member.source.git;
  const from = member.source.commit ?? '';
  // Steps 2-3: the commit given, else the ref's head now.
  const followed = commit === undefined ? (ref ?? member.source.ref) : undefined;
  const to = commit ?? gitSource.resolve(url, followed);
  // Step 4: both commits in the fetch cache.
  const after = specContents(gitSource.fetch(url, to, member.source.dir));
  const before = specContents(from !== '' ? gitSource.fetch(url, from, member.source.dir) : null);
  // Step 5: the spec files added, changed and removed.
  const added = [...after.keys()].filter((f) => !before.has(f)).sort();
  const removed = [...before.keys()].filter((f) => !after.has(f)).sort();
  const changed = [...after.keys()].filter((f) => before.has(f) && before.get(f) !== after.get(f)).sort();
  // Steps 6-7: the new pin, unless a dry run or nothing moved.
  const written = !dryRun && to !== from && projectConfigRepository.updateMember(alias, { source: `${url}#${to}` });
  if (written) invalidateSpecCache();
  // Step 8.
  return { alias, from, to, ...(commit === undefined ? { ref: followed ?? 'HEAD' } : {}), added, changed, removed, written };
}

/** A root's configuration read through that root's binding; null when it has none or it fails its schema. */
function configAt(dir: string): ProjectConfig | null {
  try {
    return projectConfigRepositoryAt(dir).load();
  } catch {
    return null;
  }
}



/**
 * Every reference with `::` that a project `from` wrote into the project `to`,
 * as authored → the id it becomes once both live in one project: the local id
 * the scan bound it to.
 */
function crossingReferences(family: ProjectFamily, from: string, to: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const ref of family.authoredReferences) {
    // A leading `::` is anchored at the bound root and names the same target
    // from every depth, so a move never needs to touch it.
    if (ref.form === 'leading') continue;
    if (ref.producer !== to || (family.owners.get(ref.specId) ?? '') !== from) continue;
    const local = to === '' ? ref.resolved : ref.resolved.startsWith(`${to}::`) ? ref.resolved.slice(to.length + 2) : null;
    if (local) out.set(ref.authored, local);
  }
  return out;
}



/**
 * Move every file under `src` (except those in `skip`) to the same relative
 * place under `dst`, refusing — before anything moves — when one would land on
 * an existing file. Returns the files at their new place.
 */
function moveTreeInto(src: string, dst: string, skip: ReadonlySet<string>): string[] {
  if (!ioFiles.exists(src)) return [];
  const files = listFilesRecursive(src, '').filter((f) => !skip.has(path.resolve(f)));
  const targets = files.map((f) => path.join(dst, path.relative(src, f)));
  const taken = targets.filter((t) => ioFiles.exists(t));
  if (taken.length > 0) {
    throw new WaironError(`cannot internalize: the member's specs would overwrite ${taken.map((t) => path.relative(dst, t)).join(', ')} in this project.`);
  }
  files.forEach((file, i) => {
    ensureDir(path.dirname(targets[i]));
    renamePath(file, targets[i]);
  });
  return targets;
}

/**
 * Restate the bound L0's re-exports that name `from` as re-exports of `to`,
 * re-saving the L0 only when one does. The text is the same whenever the
 * member's alias is the subsystem's id, which is how both moves declare it.
 */
function restateReExports(from: string, to: string): void {
  const system = loadSystemSpec();
  const entries = (system?.publicInterfaces ?? []) as { from?: string }[];
  if (!system || !entries.some((e) => e.from === from)) return;
  saveSystemSpec({
    ...system,
    publicInterfaces: entries.map((e) => (e.from === from ? { ...e, from: to } : e)) as typeof system.publicInterfaces,
  });
}

/**
 * Where a reference field sits, by what it names. A component: dependsOn, owns
 * and dispatch entries, lifecycle entrypoints, a published interface's
 * component, an interface's component and narrative targets, each qualified by
 * the loader into the namespace its spec loads in. An entity's componentClass:
 * a component matched by name within the entity's own namespace, never
 * qualified. An auth source: the component a narrative step's `auth.from`
 * names as `component:<id>`, matched by its exact id and never qualified. An
 * interface: an implementation's contract or a published interface's. A type:
 * what a method parameter or a type field names. A method: the contract method
 * a dispatch-table binding, a lifecycle entrypoint or a narrative call,
 * register or dispatch step names on a component — so a method reference is
 * only ever read together with the component holding it.
 */
/** A spec a reference rewrite changed, by kind and id; the L0 system spec's id is "system". */
interface RewrittenSpec {
  kind: SpecRefKind;
  id: string;
}

/**
 * Rewrite the reference fields of every spec under `specsDir` through `remap`,
 * skipping `excludeDir`, and return the specs it rewrote.
 *
 * WHICH fields hold a reference is not decided here: that is the one table in
 * core/specs.ts (`rewriteSpecRefs`), so the rename walking files and the move
 * walking the typed store cannot drift apart. This is the file half — read,
 * rewrite, persist what changed.
 */
function rewriteRefFields(
  specsDir: string | readonly string[],
  remap: (ref: string, position: RefPosition, owner?: string) => string,
  excludeDir?: string,
  dryRun = false,
): RewrittenSpec[] {
  const rewritten: RewrittenSpec[] = [];
  for (const file of specFilesIn(specsDir)) {
    if (excludeDir && isWithinDir(excludeDir, file)) continue;
    let raw: any;
    try {
      raw = readYamlFile(file);
    } catch {
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    const kind = specKind(raw);
    if (!rewriteSpecRefs(raw, remap) || !kind) continue;
    if (!dryRun) writeYamlFile(file, raw);
    rewritten.push({ kind, id: kind === 'system' ? 'system' : String(raw.id) });
  }
  return rewritten;
}

/**
 * Rekey every lint allow under `specsDir` for an identity move and return the
 * specs it rewrote. An allow is keyed like a carried finding — the spec it
 * sits on, its site (`at`), the units it covers — so it follows the move by
 * the same arithmetic (identity_rename.rekeyAnchor): its site follows a
 * renamed method or an edge's renamed component, and every covered unit
 * follows too. Where the allow LIVES is the file walk's business: a spec the
 * rename moves carries its allows with it.
 */
function rekeyLintAllows(specsDir: string | readonly string[], rename: IdentityRename, dryRun = false): RewrittenSpec[] {
  const rewritten: RewrittenSpec[] = [];
  for (const file of specFilesIn(specsDir)) {
    let raw: any;
    try {
      raw = readYamlFile(file);
    } catch {
      continue;
    }
    const allows = raw?.lint?.allow;
    const kind = raw && typeof raw === 'object' ? specKind(raw) : null;
    if (!kind || !Array.isArray(allows)) continue;
    const specId = kind === 'system' ? 'system' : String(raw.id);
    let changed = false;
    for (const allow of allows) {
      if (!allow || typeof allow !== 'object') continue;
      const next = rekeyAnchor(rename, {
        spec: specId,
        ...(typeof allow.at === 'string' ? { at: allow.at } : {}),
        ...(Array.isArray(allow.covers) ? { covers: allow.covers } : {}),
      });
      if (next.at !== undefined && next.at !== allow.at) { allow.at = next.at; changed = true; }
      if (next.covers && JSON.stringify(next.covers) !== JSON.stringify(allow.covers)) { allow.covers = next.covers; changed = true; }
    }
    if (!changed) continue;
    if (!dryRun) writeYamlFile(file, raw);
    rewritten.push({ kind, id: specId });
  }
  return rewritten;
}

/**
 * Re-express every implementation file path (sourcePath, each method's
 * sourcePath, simPath) and every type's (sourcePath, each method's
 * sourcePath) under `specsDir` so it is read against `toRoot` instead of
 * `fromRoot`. The file a path names never changes — only the root it is
 * relative to. Empty and absolute paths are left as they are.
 */
function rebaseImplementationPaths(specsDir: string, fromRoot: string, toRoot: string, only?: string[]): void {
  for (const file of only?.filter((f) => f.endsWith('.yaml')) ?? listFilesRecursive(specsDir, '.yaml')) {
    let raw: any;
    try {
      raw = readYamlFile(file);
    } catch {
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    const isImplementation = 'contract' in raw;
    // A type claims code too: its declaration's file, and each method's own.
    if (!isImplementation && specKind(raw) !== 'type') continue;
    let changed = false;
    /** Rebase `holder[key]` in place when it holds a relative path. */
    const rebase = (holder: any, key: string): void => {
      const p = holder[key];
      if (typeof p !== 'string' || p === '' || path.isAbsolute(p)) return;
      const next = toPosixPath(path.relative(toRoot, path.resolve(fromRoot, p)));
      if (next !== p) {
        holder[key] = next;
        changed = true;
      }
    };
    for (const key of isImplementation ? ['sourcePath', 'simPath'] : ['sourcePath']) rebase(raw, key);
    // Binding-module paths are code linkage too: read against the new root the same way.
    if (isImplementation && Array.isArray(raw.bindings)) {
      raw.bindings.forEach((_b: unknown, i: number) => rebase(raw.bindings, String(i)));
    }
    if (Array.isArray(raw.methods)) {
      for (const method of raw.methods) {
        if (method && typeof method === 'object') rebase(method, 'sourcePath');
      }
    }
    if (changed) writeYamlFile(file, raw);
  }
}

/** Load, mutate, and re-persist a subsystem `.index.yaml` in place. */
function patchSubsystemIndex(indexPath: string, mutate: (spec: any) => void): void {
  if (!ioFiles.exists(indexPath)) return;
  const raw = readYamlFile(indexPath) as any;
  mutate(raw);
  raw.updatedAt = new Date().toISOString();
  writeYamlFile(indexPath, raw);
}

// ---------------------------------------------------------------------------
// Component rename
//
// Every other spec names a component by its id, so renaming one is a move and a
// rewrite: the component, with the interface and implementation named after
// it, moves to the new ids and files, and every reference in the bound tree
// follows through the rewriter the subsystem migrations use. Display names are
// the author's to change.
// ---------------------------------------------------------------------------

/** The spec kinds a component rename moves to a new id. */
export type RenamedSpecKind = 'component' | 'interface' | 'implementation' | 'group';

/** One spec a component rename moved to a new id (spec_rename). */
export interface SpecRename {
  kind: RenamedSpecKind;
  /** The id before the rename. */
  from: string;
  /** The id after the rename. */
  to: string;
}

/** What renaming a component changed (component_rename). */
export interface ComponentRename {
  /** The component, and each interface and implementation named after it (i<id>, <id>_impl), with its old and new id. */
  renamed: SpecRename[];
  /** Ids of the other specs whose references to a renamed id were rewritten — lint allows naming it included. */
  rewritten: string[];
  /**
   * Every edit to the debt register (.wai/project.yaml rules.conformance.carried):
   * an entry anchored on a renamed spec, or naming the component in its site or
   * covered units. Empty when the register names none of them.
   */
  carried: CarriedRekey[];
  /**
   * The export entries (L0 and L1) whose public name was derived from the
   * renamed component or its moving interface (no `as`), each by its public
   * name: the rename wrote `as: <that name>` on them, so the published surface
   * and every consumer's pin stay as they were. Empty when none derived it.
   */
  keptPublicNames: string[];
  /** True when this report is a dry run: nothing was written. */
  dryRun?: boolean;
}

/**
 * Rename a component and every reference to it in the bound tree. The interface
 * named i<componentId> and the implementation named <componentId>_impl that
 * realizes one of the component's contracts move with it; interfaces and
 * implementations named otherwise keep their ids, and only their component and
 * contract references change. Before writing anything it refuses a component
 * no project in reach holds (spec-missing), one another project holds
 * (chained-spec), a new id outside the id grammar (invalid-id), and a new
 * id — or the interface or implementation id it implies — already in use
 * (id-taken).
 */
export function renameComponent(componentId: string, newId: string, dryRun?: boolean): ComponentRename {
  // Steps 1–5: the component must exist and belong to the bound project itself —
  // refused with the boundary's one sentence: another project's, or missing.
  const component = writeTarget('component', componentId, 'sdd_rename_component', `sdd_rename_component ${localOf(componentId)} <new id>`, () => loadComponentSpec(componentId));
  // Steps 6–7: the new id must be a plain lowercase identifier.
  if (!SpecIdSchema.safeParse(newId).success) {
    throw new WaironError(`invalid-id: "${newId}" is not a lowercase identifier with no namespace separator.`);
  }

  // Steps 8–10: every component, interface and implementation spec.
  const components = loadComponentSpecs();
  const interfaces = loadInterfaceSpecs();
  const implementations = loadImplementationSpecs();

  // Steps 11–12: nothing may already hold the new ids.
  const interfaceId = `i${newId}`;
  const implementationId = `${newId}_impl`;
  const taken = [
    components.some((c) => c.id === newId) ? `component "${newId}"` : null,
    interfaces.some((i) => i.id === interfaceId) ? `interface "${interfaceId}"` : null,
    implementations.some((impl) => impl.id === implementationId) ? `implementation "${implementationId}"` : null,
  ].filter((holder): holder is string => holder !== null);
  if (taken.length > 0) {
    throw new WaironError(`id-taken: the new id, or an id it implies, is already in use: ${taken.join(', ')}.`);
  }
  // …and no renamed spec may have retired them (spec_index.retiredBy).
  refuseRetiredIds([
    { kind: 'component', id: newId },
    { kind: 'interface', id: interfaceId },
    { kind: 'implementation', id: implementationId },
  ]);

  // Step 13: what moves — the component's interface named after it, and the
  // implementation named after it that realizes one of its contracts.
  const contracts = interfaces.filter((i) => i.component === componentId);
  const movingInterface = contracts.find((i) => i.id === `i${componentId}`);
  const movingImplementation = implementations.find((impl) =>
    impl.id === `${componentId}_impl` && contracts.some((i) => i.id === impl.contract));
  const renamed: SpecRename[] = [
    { kind: 'component', from: componentId, to: newId },
    ...(movingInterface ? [{ kind: 'interface' as const, from: movingInterface.id, to: interfaceId }] : []),
    ...(movingImplementation ? [{ kind: 'implementation' as const, from: movingImplementation.id, to: implementationId }] : []),
  ];
  // Step 14: the move as the register and the lint allows are keyed by it:
  // every renamed spec, and the component wherever a unit or an edge names it.
  const rename: IdentityRename = {
    specs: renamed.map(({ from, to }) => ({ from, to })),
    components: [{ from: componentId, to: newId }],
  };
  // Step 15: refuse before the first write when the register cannot be
  // rewritten precisely: a rename that half-lands with its debt left behind reads as
  // debt paid and debt new.
  const registerEdits = projectConfigRepository.rekeyCarried(rename, true);

  // Step 16: every reference to a renamed id across the bound tree, the moved
  // specs' own files included, before anything is saved: placement then finds a
  // renamed member's owner through its rewritten owns. The moved specs report as
  // renamed, not as rewritten.
  const remap = (ref: string, position: RefPosition): string => {
    if (position === 'component' || position === 'entity-class' || position === 'auth-source') {
      return ref === componentId ? newId : ref;
    }
    if (position === 'interface' && ref === movingInterface?.id) return interfaceId;
    return ref;
  };
  // Inside a hosted request, every spec the rename would write — the moved
  // specs and every spec whose references it rewrites — is judged against the
  // request's write reach before the first write; nothing is written on a refusal.
  const specsDir = ownSpecsDirs();
  // An export entry whose public name was derived from a renamed id: the one
  // naming the moving interface, or naming the component with no interface.
  const derivesName = (entry: any): boolean => (entry.interface !== undefined
    ? movingInterface !== undefined && entry.interface === movingInterface.id
    : entry.typeDef === undefined && entry.component === componentId);
  const keptDry = keepPublicNames(specsDir, derivesName, true);
  const wouldRewrite = [...keptDry.specs, ...rewriteRefFields(specsDir, remap, undefined, true), ...rekeyLintAllows(specsDir, rename, true)];
  assertSpecsInReach(
    [...renamed.map(({ kind, from }) => ({ kind, id: from })), ...wouldRewrite],
    `renaming component "${componentId}"`,
    Array.isArray(registerEdits) && registerEdits.length > 0,
  );
  // A dry run stops here, refused exactly as the real rename above.
  if (dryRun) {
    const rewritten = [...new Set(wouldRewrite
      .filter((spec) => !renamed.some((moved) => moved.kind === spec.kind && moved.from === spec.id))
      .map((spec) => spec.id))];
    return { renamed, rewritten, carried: Array.isArray(registerEdits) ? registerEdits : [], keptPublicNames: keptDry.names, dryRun: true };
  }
  // Still step 16: the published names first — an entry that states no `as`
  // gets the name it published, before its component or interface is respelled.
  const kept = keepPublicNames(specsDir, derivesName);
  const rewrittenRefs = [...kept.specs, ...rewriteRefFields(specsDir, remap)];
  // Step 17: the lint allows naming it — a site on an edge, a covered unit —
  // follow as the register does.
  const allowsRekeyed = rekeyLintAllows(specsDir, rename);
  const rewritten = [...new Set([...rewrittenRefs, ...allowsRekeyed]
    .filter((spec) => !renamed.some((moved) => moved.kind === spec.kind && moved.from === spec.id))
    .map((spec) => spec.id))];

  // Step 18: the rewrite changed files outside the save paths.
  invalidateSpecCache();

  // Step 19: each moved spec under its new id, and the file it left behind.
  moveRenamedSpecs(componentId, newId, component, movingInterface, movingImplementation);

  // Step 20: the debt register, keyed by exactly the ids just moved.
  const carried = projectConfigRepository.rekeyCarried(rename);

  // Step 21: what moved, what was rewritten, and what the register followed.
  return { renamed, rewritten, carried, keptPublicNames: kept.names };
}

/**
 * Move each spec a component rename renames to its new id: reload it as the
 * reference rewrite left it, write it under the new id where the loader places it,
 * then remove the file it left behind and drop the cached index.
 *
 * Separate from `renameComponent` because it is a phase of its own — the rename
 * decides WHAT moves, this writes the move — and because the reload matters: the
 * rewrite already edited the moved specs' own files, so saving the in-memory
 * copies loaded before it would undo their references. A spec the reload cannot
 * find falls back to the copy the rename planned from.
 */
function moveRenamedSpecs(
  componentId: string,
  newId: string,
  component: ComponentSpec,
  movingInterface?: InterfaceSpec,
  movingImplementation?: ImplementationSpec,
): void {
  const interfaceId = `i${newId}`;
  const implementationId = `${newId}_impl`;

  // The moved specs as the rewrite left them, their references to the component
  // and its contract already following the rename.
  const movedComponent = loadComponentSpec(componentId) ?? component;
  const movedInterface = movingInterface ? loadInterfaceSpec(movingInterface.id) ?? movingInterface : null;
  const movedImplementation = movingImplementation
    ? loadImplementationSpec(movingImplementation.id) ?? movingImplementation
    : null;

  // The component under its new id, where the loader places it — an owned member
  // nested under its owner.
  // Each moved spec appends its old id to its rename trace (previousIds).
  saveComponentSpec({ ...movedComponent, id: newId, previousIds: traced(movedComponent.previousIds, componentId) });
  // Its own interface, when that moves, under i<newId>.
  if (movedInterface) {
    saveInterfaceSpec({ ...movedInterface, id: interfaceId, component: newId, previousIds: traced(movedInterface.previousIds, movedInterface.id) });
  }
  // Its own implementation, when that moves, under <newId>_impl.
  if (movedImplementation) {
    // The nested layout keeps an implementation's file beside its contract's, so
    // one whose contract keeps its id is written to the very file it moves out
    // of. That file is cleared first: the loader refuses to write over another id.
    const oldFile = getImplementationPath(movedImplementation.id);
    if (path.resolve(getImplementationPath(implementationId, movedImplementation.contract)) === path.resolve(oldFile)) {
      removeFile(oldFile);
    }
    saveImplementationSpec({ ...movedImplementation, id: implementationId, previousIds: traced(movedImplementation.previousIds, movedImplementation.id) });
  }

  // Every OTHER contract of the component, and every implementation of its
  // contracts, keeps its id but follows the component's folder: an
  // implementation left in a folder named after a component that no longer
  // exists is the debris a rename must never leave (the nested layout keeps a
  // component's contract and implementation files beside its index).
  invalidateSpecCache();
  const oldFile = path.resolve(getComponentPath(componentId));
  const oldDir = path.basename(oldFile) === '.index.yaml' ? path.dirname(oldFile) : null;
  const moved = new Set([interfaceId, implementationId, ...(movingInterface ? [movingInterface.id] : []), ...(movingImplementation ? [movingImplementation.id] : [])]);
  const staying = loadInterfaceSpecs().filter((i) => i.component === newId && !moved.has(i.id));
  const contracts = new Set([...staying.map((i) => i.id), interfaceId]);
  const stayingImplementations = loadImplementationSpecs().filter((impl) => contracts.has(impl.contract) && !moved.has(impl.id));
  if (oldDir !== null) {
    for (const contract of staying) relocateSpec('interface', contract, getInterfacePath(contract.id), oldDir);
    for (const impl of stayingImplementations) relocateSpec('implementation', impl, getImplementationPath(impl.id), oldDir);
  }

  // Remove each moved spec's old file, found by its old id — which the loader
  // still indexes beside the new one, so a folder a save moved is followed.
  removeSpecFile(getComponentPath(componentId), componentId);
  if (movingInterface) removeSpecFile(getInterfacePath(movingInterface.id), movingInterface.id);
  if (movingImplementation) removeSpecFile(getImplementationPath(movingImplementation.id), movingImplementation.id);

  // The removed files changed the tree outside the save paths.
  invalidateSpecCache();
}

/**
 * Re-save one contract or implementation that keeps its id where the loader
 * now places it, when its file sits directly in `fromDir` (a folder its owner
 * left): the file is cleared first — the loader answers a stored spec's own
 * path, and never moves a file on a save — and restored, byte for byte, when
 * the save fails. A spec stored anywhere else is left as it is.
 */
function relocateSpec(kind: 'interface' | 'implementation', spec: InterfaceSpec | ImplementationSpec, file: string, fromDir: string): void {
  if (!ioFiles.exists(file) || path.dirname(path.resolve(file)) !== fromDir) return;
  const backup = ioFiles.readBytes(file);
  removeFile(file);
  invalidateSpecCache();
  try {
    if (kind === 'interface') saveInterfaceSpec(spec as InterfaceSpec);
    else saveImplementationSpec(spec as ImplementationSpec);
  } catch (e) {
    restoreFile(file, backup);
    invalidateSpecCache();
    throw e;
  }
  invalidateSpecCache();
}

/** A rename trace with `former` appended (oldest first), never listing one key twice. */
function traced(trace: readonly string[] | undefined, former: string): string[] {
  const out = [...(trace ?? [])];
  if (!out.includes(former)) out.push(former);
  return out;
}

/**
 * Refuse an id a renamed spec of its kind retired (id-retired), naming the
 * holder and the way out (spec_index.retiredBy over the bound tree).
 */
function refuseRetiredIds(wanted: { kind: 'component' | 'interface' | 'implementation' | 'type'; id: string }[]): void {
  const index = scanAllSpecs({ memberDepth: 0 });
  const retired = wanted.flatMap(({ kind, id }) => {
    const holder = specIndexRetiredBy(index, kind, id);
    return holder ? [`${kind} "${id}" is listed in the previousIds of "${holder}"`] : [];
  });
  if (retired.length > 0) {
    throw new WaironError(
      `id-retired: ${retired.join('; ')}. A consumer holding the old key would read the new spec as the renamed one; `
      + "unsetting the holder's previousIds (sdd_update_spec unset) releases the id.",
    );
  }
}

/**
 * Write `as: <public name>` on every L1 and L0 export entry that states none
 * and whose public name `derives` says a rename is about to change — the name
 * was derived from the old id, so without it the published name, and every
 * consumer's pin on it, would move with the rename. An L0 entry that states an
 * `id` already names itself. Answers the public names kept and the specs
 * changed; `dryRun` changes nothing. A public name `drops` says to let go
 * (a type's old id that is type vocabulary) is not kept: the entry is left to
 * publish the new id, and the name is answered in `dropped`.
 */
function keepPublicNames(
  specsDir: string | readonly string[],
  derives: (entry: any, owner?: string) => boolean,
  dryRun = false,
  drops?: (name: string) => boolean,
): { names: string[]; dropped: string[]; specs: RewrittenSpec[] } {
  const names: string[] = [];
  const dropped: string[] = [];
  const specs: RewrittenSpec[] = [];
  for (const file of specFilesIn(specsDir)) {
    let raw: any;
    try {
      raw = readYamlFile(file);
    } catch {
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    const kind = specKind(raw);
    if ((kind !== 'subsystem' && kind !== 'system') || !Array.isArray(raw.publicInterfaces)) continue;
    let changed = false;
    for (const entry of raw.publicInterfaces) {
      if (!entry || typeof entry !== 'object' || entry.as !== undefined || entry.id !== undefined) continue;
      if (!derives(entry, kind === 'subsystem' ? String(raw.id) : undefined)) continue;
      const source = entry.interface ?? entry.component ?? entry.typeDef;
      if (typeof source !== 'string') continue;
      const name = source.split('::').pop() ?? source;
      if (drops?.(name)) {
        dropped.push(name);
        continue;
      }
      entry.as = name;
      names.push(name);
      changed = true;
    }
    if (!changed) continue;
    if (!dryRun) writeYamlFile(file, raw);
    specs.push({ kind, id: kind === 'system' ? 'system' : String(raw.id) });
  }
  return { names: [...new Set(names)], dropped: [...new Set(dropped)], specs };
}

/**
 * Remove a spec file that still holds the spec with `id`, then each folder the
 * removal leaves empty, up to the bound specs root. A file holding anything
 * else — or nothing any more — is left alone.
 */
function removeSpecFile(file: string, id: string): void {
  if (!ioFiles.exists(file)) return;
  try {
    if ((readYamlFile(file) as { id?: unknown } | null)?.id !== id) return;
  } catch {
    return;
  }
  removeFile(file);
  // The specs folder the file lives in: the project's own, or the part's it sits in.
  const specsRoot = ownSpecsDirs().map((d) => path.resolve(d)).find((d) => isWithinDir(d, file))
    ?? path.resolve(aiPathsAt(getProjectRoot()).specsDir());
  for (let dir = path.dirname(path.resolve(file)); dir !== specsRoot && isWithinDir(specsRoot, dir); dir = path.dirname(dir)) {
    if (ioFiles.list(dir).length > 0) break;
    ioFiles.removeEmptyDir(dir);
  }
}

// ---------------------------------------------------------------------------
// A contract or an implementation renamed on its own, and a component or a
// type moved to another subsystem — the tools a delta's identity and placement
// refusals name.
// ---------------------------------------------------------------------------

/** What renaming one contract or implementation on its own changed (spec_id_rename). */
export interface SpecIdRename {
  /** interface or implementation. */
  kind: WritableSpecKind;
  /** The spec with its old and new id. */
  renamed: SpecRename[];
  /** Ids of the other specs whose references to the renamed id were rewritten. */
  rewritten: string[];
  /** Every edit the rename made to the debt register. */
  carried: CarriedRekey[];
  /** The export entries whose public name derived from the renamed contract's id: `as` written, the published name kept. */
  keptPublicNames: string[];
  /** True when this report is a dry run: nothing was written. */
  dryRun?: boolean;
}

/** What moving a component or a type to another subsystem changed (spec_move). */
export interface SpecMove {
  /** component or type. */
  kind: WritableSpecKind;
  /** The moved spec's id. */
  id: string;
  /** The subsystem it lived in; empty for a system-level type. */
  from: string;
  /** The subsystem it lives in now; empty for a type made system-level. */
  to: string;
  /** Every spec the move relocated: the addressed spec, the members it owns, their contracts and implementations. */
  moved: SpecRef[];
  /** Ids of the other specs whose references were rewritten to follow the move. */
  rewritten: string[];
  /** What the authoring gate said of the moved specs: a curable boundary finding the move introduces. */
  notices: string[];
  /** Every file the move writes, relative to the project root: a moved file as `old → new`. */
  files?: string[];
  /** Every reference the move respells or re-points. */
  references?: string[];
  /** The design errors and warnings the result reports that the tree does not now (the authoring gate's rehearsal). */
  findings?: string[];
  /** True when this report is a dry run: nothing was written. */
  dryRun?: boolean;
}

/**
 * core_orchestrator.renameSpecId — rename one contract or one implementation
 * on its own and every reference to it: an implementation's contract and an
 * export entry's interface (a public name derived from the old id kept with
 * `as`), lint allows and debt-register entries keyed on it. The spec moves to
 * its new id and file beside its owner, its old id in its rename trace.
 * Every refusal happens before the first write; a dry run writes nothing.
 */
export function renameSpecId(kind: WritableSpecKind, id: string, newId: string, dryRun?: boolean): SpecIdRename {
  // Steps 1-2: the kinds renamed here.
  if (kind !== 'interface' && kind !== 'implementation' && kind !== 'group') {
    const owner = kind === 'component' ? 'sdd_rename_component' : kind === 'type' ? 'sdd_rename_type' : 'no tool yet';
    throw new WaironError(`invalid-kind: sdd_rename_spec renames a contract (kind interface), an implementation or a group (of any kind) on its own; a ${kind} is renamed with ${owner}.`);
  }
  if (kind === 'group') return renameGroupSpec(id, newId, dryRun);
  // Steps 3-5: the spec exists and is the bound project's own — refused with the
  // boundary's one sentence when it is another project's or missing — and the new id fits.
  const spec: InterfaceSpec | ImplementationSpec = writeTarget<InterfaceSpec | ImplementationSpec>(kind, id, 'sdd_rename_spec', `sdd_rename_spec ${kind} ${localOf(id)} <new id>`,
    () => (kind === 'interface' ? loadInterfaceSpec(id) : loadImplementationSpec(id)));
  if (!SpecIdSchema.safeParse(newId).success || (kind === 'interface' && !/^i[a-z0-9-_]+$/.test(newId))) {
    throw new WaironError(`invalid-id: "${newId}" is not a lowercase identifier with no namespace separator${kind === 'interface' ? ' beginning with "i", as a contract id does' : ''}.`);
  }
  if (newId === id) throw new WaironError(`name-unchanged: ${kind} "${id}" already has that id — nothing to do.`);
  // Steps 6-8: the new id is free and never retired.
  const taken = kind === 'interface' ? loadInterfaceSpecs().some((i) => i.id === newId) : loadImplementationSpecs().some((i) => i.id === newId);
  if (taken) throw new WaironError(`id-taken: a ${kind} already has the id "${newId}".`);
  refuseRetiredIds([{ kind, id: newId }]);
  // Step 9: the move as findings are keyed by it, the register proven rewritable before the first write.
  const rename: IdentityRename = { specs: [{ from: id, to: newId }] };
  const registerEdits = projectConfigRepository.rekeyCarried(rename, true);
  // Step 10: what the rewrite would change, collected without writing.
  const specsDir = ownSpecsDirs();
  const remap = (ref: string, position: RefPosition): string => (kind === 'interface' && position === 'interface' && ref === id ? newId : ref);
  const derivesName = (entry: any): boolean => kind === 'interface' && entry.interface === id;
  const others = (specs: RewrittenSpec[]): string[] => [...new Set(specs.filter((s) => !(s.kind === kind && s.id === id)).map((s) => s.id))];
  const keptDry = keepPublicNames(specsDir, derivesName, true);
  const wouldRewrite = [...keptDry.specs, ...rewriteRefFields(specsDir, remap, undefined, true), ...rekeyLintAllows(specsDir, rename, true)];
  assertSpecsInReach([{ kind, id }, ...wouldRewrite], `renaming ${kind} "${id}"`, registerEdits.length > 0);
  const renamed: SpecRename[] = [{ kind, from: id, to: newId }];
  // Steps 11-12: a dry run stops here.
  if (dryRun) return { kind, renamed, rewritten: others(wouldRewrite), carried: registerEdits, keptPublicNames: keptDry.names, dryRun: true };
  // Step 13: the published names first, then every reference and lint allow.
  const kept = keepPublicNames(specsDir, derivesName);
  const rewritten = others([...kept.specs, ...rewriteRefFields(specsDir, remap), ...rekeyLintAllows(specsDir, rename)]);
  // Step 14.
  invalidateSpecCache();
  // Step 15: the spec under its new id, as the rewrite left it, and the file it left.
  const oldFile = kind === 'interface' ? getInterfacePath(id) : getImplementationPath(id);
  if (kind === 'interface') {
    const current = loadInterfaceSpec(id) ?? (spec as InterfaceSpec);
    const next: InterfaceSpec = { ...current, id: newId, previousIds: traced(current.previousIds, id) };
    if (path.resolve(getInterfacePath(newId, current.component)) === path.resolve(oldFile)) removeFile(oldFile);
    saveInterfaceSpec(next);
  } else {
    const current = loadImplementationSpec(id) ?? (spec as ImplementationSpec);
    const next: ImplementationSpec = { ...current, id: newId, previousIds: traced(current.previousIds, id) };
    if (path.resolve(getImplementationPath(newId, current.contract)) === path.resolve(oldFile)) removeFile(oldFile);
    saveImplementationSpec(next);
  }
  invalidateSpecCache();
  removeSpecFile(oldFile, id);
  // Step 16: the register, keyed by exactly the id just moved.
  const carried = projectConfigRepository.rekeyCarried(rename);
  invalidateSpecCache();
  // Step 17.
  return { kind, renamed, rewritten, carried, keptPublicNames: kept.names };
}

/**
 * core_orchestrator.moveSpec — move a component or a type to another
 * subsystem of the bound project with everything that follows it. Ids never
 * change, so references by id stay; what names the OLD subsystem follows. A
 * dry run answers the plan and writes nothing; every refusal happens first.
 */
export function moveSpec(kind: WritableSpecKind, id: string, subsystem?: string, dryRun?: boolean, parent?: string): SpecMove {
  // Steps 1-2: the kinds that move between subsystems.
  if (kind !== 'component' && kind !== 'type' && kind !== 'group') {
    throw new WaironError(`invalid-kind: sdd_move_spec moves a component, a type or a group (of any kind) to another subsystem; a ${kind} ${kind === 'interface' || kind === 'implementation' ? 'follows its component (sdd_move_methods moves behaviour between components)' : 'does not move'}.`);
  }
  // Step 3: the bound project's own subsystems.
  const subsystems = loadSubsystemSpecs().filter((s) => !s.id.includes('::'));
  const target = subsystem === undefined || subsystem === '' ? undefined : subsystem;
  if (target !== undefined && !subsystems.some((s) => s.id === target)) {
    throw new WaironError(`subsystem-missing: this project has no subsystem "${target}"${target.includes('::') ? partAliasHint(target) : ''}. Known subsystems: ${subsystems.map((s) => s.id).join(', ') || 'none'}.`);
  }
  // Steps 6-7: a git part's checkout is read-only here, so a move that leaves
  // or enters one of its subsystems is refused before anything is written.
  assertNoGitPartMove(kind, id, target);
  // Step 8.
  if (kind === 'group') return moveGroupSpec(id, target, parent, dryRun === true);
  if (parent !== undefined && parent !== '') throw new WaironError(`invalid-parent: parent names the group a moved GROUP goes under; a ${kind} does not take one.`);
  return kind === 'component' ? moveComponentSpec(id, target, subsystems, dryRun === true) : moveTypeSpec(id, target, subsystems, dryRun === true);
}

/**
 * What an `alias::subsystem` target is refused with: it names another project -
 * unless the alias is a part of the bound project, whose subsystems are this
 * project's own and are named by their local ids.
 */
function partAliasHint(target: string): string {
  const cut = target.indexOf('::');
  const alias = target.slice(0, cut);
  const local = target.slice(cut + 2);
  const parts = graph().nodes.find((n) => n.namespace === '')?.parts ?? [];
  if (!parts.some((p) => p.alias === alias)) return ' — a spec never moves into another project';
  return ` — "${alias}" is a part of this project, not another project, so its subsystems are this project's own and are named by their local ids: write the local id "${local}" instead of "${target}"`;
}

/** The part of the bound project, read from a git checkout, whose folder holds a file; undefined when none does. */
function gitPartHolding(file: string): { alias: string; commit?: string } | undefined {
  const parts = graph().nodes.find((n) => n.namespace === '')?.parts ?? [];
  const held = parts.find((p) => p.storage === 'git' && p.directory !== undefined && isWithinDir(p.directory, file));
  return held ? { alias: held.alias, ...(held.commit !== undefined ? { commit: held.commit } : {}) } : undefined;
}

/** Where a spec a move addresses is stored now; null when the bound project holds no such spec (a later step refuses that). */
function movingSpecFile(kind: WritableSpecKind, id: string): string | null {
  if (id.includes('::')) return null;
  if (kind === 'component') return loadComponentSpecs().some((c) => c.id === id) ? getComponentPath(id) : null;
  if (kind === 'group') return loadGroupSpec(id) ? getGroupPath(id) : null;
  const matching = loadTypeSpecs().filter((t) => t.id === id);
  return matching.length === 1 ? getTypePath(id, matching[0].subsystem, matching[0].group) : null;
}

/**
 * Steps 6-7 of moveSpec: a part read from a git checkout is read-only here, so
 * a move out of one of its subsystems, or into one, is refused before the
 * first write (a dry run included) and says where it is changed instead.
 */
function assertNoGitPartMove(kind: WritableSpecKind, id: string, target: string | undefined): void {
  const from = movingSpecFile(kind, id);
  const into = target === undefined ? null : getSubsystemPath(target);
  const held = (from !== null ? gitPartHolding(from) : undefined) ?? (into !== null ? gitPartHolding(into) : undefined);
  if (!held) return;
  throw new PartReadOnly(
    `part-read-only: ${kind} "${id}" cannot move ${from !== null && gitPartHolding(from) ? 'out of' : 'into'} the part "${held.alias}", fetched from git at ${held.commit ?? 'its pinned commit'}: `
    + `a git part is read-only here. Change it in its own repository, commit it there, and take it in with \`wairon member update ${held.alias}\`. Nothing was written.`,
  );
}

/** The spec ids a group's folder carries along: its members (types, components, subsystems) and every group beneath it. */
function groupMembers(id: string): { types: string[]; components: string[]; subsystems: string[]; groups: string[] } {
  const groups = loadGroupSpecs().filter((g) => !g.id.includes('::'));
  const below = groups.filter((g) => g.id !== id && groupChain(g, groups).includes(id)).map((g) => g.id);
  const inside = new Set([id, ...below]);
  const named = <T extends { id: string; group?: string }>(specs: T[]): string[] => specs.filter((s) => s.group !== undefined && inside.has(s.group)).map((s) => s.id);
  return { types: named(loadTypeSpecs()), components: named(loadComponentSpecs()), subsystems: named(loadSubsystemSpecs()), groups: below };
}

/** Rename a group on its own: its folder, its members' group and its children's parent follow; no member id changes. */
function renameGroupSpec(id: string, newId: string, dryRun?: boolean): SpecIdRename {
  // The group exists and is the bound project's own.
  writeTarget<GroupSpec>('group', id, 'sdd_rename_spec', `sdd_rename_spec group ${localOf(id)} <new id>`, () => loadGroupSpec(id));
  if (!SpecIdSchema.safeParse(newId).success || newId.includes('::')) {
    throw new WaironError(`invalid-id: "${newId}" is not a lowercase identifier with no namespace separator.`);
  }
  if (newId === id) throw new WaironError(`name-unchanged: group "${id}" already has that id — nothing to do.`);
  if (loadGroupSpecs().some((g) => g.id === newId)) throw new WaironError(`id-taken: a group already has the id "${newId}".`);
  const direct = [
    ...loadTypeSpecs().filter((t) => t.group === id).map((t) => t.id),
    ...loadComponentSpecs().filter((c) => c.group === id).map((c) => c.id),
    ...loadSubsystemSpecs().filter((s) => s.group === id).map((s) => s.id),
    ...loadGroupSpecs().filter((g) => g.parent === id).map((g) => g.id),
  ];
  const renamed: SpecRename[] = [{ kind: 'group', from: id, to: newId }];
  // A dry run stops here: the group's members and child groups are the specs whose reference is rewritten.
  if (dryRun) return { kind: 'group', renamed, rewritten: direct, carried: [], keptPublicNames: [], dryRun: true };
  const done = renameGroup(id, newId);
  invalidateSpecCache();
  return { kind: 'group', renamed, rewritten: done, carried: [], keptPublicNames: [] };
}

/**
 * Move a group with its whole folder (its index, its members and the groups
 * beneath it) to another home or under another parent: ids never change, so no
 * reference is touched; the group's subsystem and parent are restated, and
 * every group beneath it takes the new home. Placement, not an edit: updatedAt
 * is kept and a folder the move empties is pruned.
 */
function moveGroupSpec(id: string, target: string | undefined, parent: string | undefined, dryRun: boolean): SpecMove {
  const call = `sdd_move_spec group ${localOf(id)} <subsystem>`;
  const group = writeTarget<GroupSpec>('group', id, 'sdd_move_spec', call, () => loadGroupSpec(id));
  const from = group.subsystem ?? '';
  const to = target ?? '';
  // A components group is homed in one subsystem; a subsystems group sits at the system.
  if (group.holds === 'components' && to === '') {
    throw new WaironError(`invalid-subsystem: group "${id}" holds components, so it is homed in a subsystem — name the subsystem it moves to.`);
  }
  if (group.holds === 'subsystems' && to !== '') {
    throw new WaironError(`invalid-subsystem: group "${id}" holds subsystems, which sit at the system — a subsystems group moves only under another parent.`);
  }
  // A components group never changes subsystem: its components would cross without the doctrine and
  // boundary judgement a component move makes. Each crosses on its own (sdd_move_spec kind component).
  if (group.holds === 'components' && to !== from) {
    throw new WaironError(`group-home: group "${id}" holds components of "${from}", and a group move would carry them into "${to}" without judging their edges — move each component with sdd_move_spec kind component (it judges the doctrine and the boundary), then regroup it there. Nothing was written.`);
  }
  const newParent = parent === undefined || parent === '' ? undefined : parent;
  if (to === from && (newParent ?? '') === (group.parent ?? '')) {
    throw new WaironError(`same-subsystem: group "${id}" already lives ${from ? `in "${from}"` : group.holds === 'subsystems' ? 'at the system' : 'in the shared types folder'}${group.parent ? ` under "${group.parent}"` : ' at the top'} — nothing to move.`);
  }
  // The destination placement is judged as the groups rule judges it.
  const all = loadGroupSpecs().filter((g) => !g.id.includes('::'));
  const placed: GroupSpec = { ...group, subsystem: target, parent: newParent };
  if (target === undefined) delete (placed as { subsystem?: string }).subsystem;
  if (newParent === undefined) delete (placed as { parent?: string }).parent;
  const problem = groupPlacementProblem(placed, all);
  if (problem) throw new WaironError(`${problem.code}: ${problem.message}. Nothing was written.`);
  const { types, components, subsystems: memberSubsystems, groups } = groupMembers(id);
  const root = getProjectRoot();
  const shown = (file: string): string => toPosixPath(path.relative(root, file));
  const oldFile = getGroupPath(id);
  const report: SpecMove = {
    kind: 'group',
    id,
    from,
    to,
    moved: [
      { kind: 'group', id },
      ...groups.map((g) => ({ kind: 'group' as const, id: g })),
      ...types.map((t) => ({ kind: 'type' as const, id: t })),
      ...components.map((c) => ({ kind: 'component' as const, id: c })),
      ...memberSubsystems.map((s) => ({ kind: 'subsystem' as const, id: s })),
    ],
    rewritten: [],
    notices: [],
    references: [
      `group ${id}: ${group.parent ? `parent ${group.parent}` : 'top-level'} → ${newParent ? `parent ${newParent}` : 'top-level'}`,
      ...(to !== from ? [`group ${id}: home ${from || '(shared types folder)'} → ${to || '(shared types folder)'}`] : []),
    ],
  };
  const fromRoot = homeRootOf(from);
  const toRoot = homeRootOf(to);
  const rebased = rebaseNote('type', types, fromRoot, toRoot);
  report.references!.push(...rebased);
  if (dryRun) return { ...report, files: [`${shown(oldFile)} → (${types.length + components.length + memberSubsystems.length} member${types.length + components.length + memberSubsystems.length === 1 ? '' : 's'} and ${groups.length} child group${groups.length === 1 ? '' : 's'} move with it)`], dryRun: true };
  // The folder moves with the group's restated placement; a move is placement, so updatedAt is kept.
  moveGroup(placed, to !== from ? groups : []);
  invalidateSpecCache();
  if (rebased.length > 0) {
    const inGroups = loadTypeSpecs().filter((x) => types.includes(x.id));
    rebaseImplementationPaths(aiPathsAt(root).specsDir(), fromRoot, toRoot, inGroups.map((x) => typeFileOf(x.id, x)));
  }
  return { ...report, files: [`${shown(oldFile)} → ${shown(getGroupPath(id))}`] };
}

/** The root a subsystem's specs and code paths are read against: its part's directory, else the bound project's root. */
function homeRootOf(subsystemId: string | undefined): string {
  const part = subsystemId === undefined || subsystemId === '' ? undefined
    : graph().nodes.find((n) => n.namespace === '')?.parts.find((p) => p.directory !== undefined && p.subsystems.includes(subsystemId));
  return part?.directory ?? getProjectRoot();
}

/** What a move between two homes does to the code paths of the specs that move: said by the dry run, done by the move. */
function rebaseNote(kind: string, ids: string[], fromRoot: string, toRoot: string): string[] {
  if (ids.length === 0 || path.resolve(fromRoot) === path.resolve(toRoot)) return [];
  const shown = (r: string): string => toPosixPath(path.relative(getProjectRoot(), r)) || '.';
  return [`${kind} ${ids.join(', ')}: code paths (sourcePath, simPath, method sourcePaths) re-expressed from the root of ${shown(fromRoot)} to the root of ${shown(toRoot)}; the files they name do not move`];
}

/** Steps 5-12 of moveSpec: a component with the members it owns, its contracts and implementations. */
function moveComponentSpec(id: string, target: string | undefined, subsystems: SubsystemSpec[], dryRun: boolean): SpecMove {
  // Step 5: every component.
  const components = loadComponentSpecs();
  const component = components.find((c) => c.id === id);
  // Steps 6-7: it can move there.
  if (!component || id.includes('::')) {
    // The boundary's one sentence: another project's, or missing.
    writeTarget('component', id, 'sdd_move_spec', `sdd_move_spec component ${localOf(id)} <subsystem>`, () => component ?? null);
    throw new WaironError(missingSpecSentence('component', id));
  }
  if (target === undefined) throw new WaironError(`subsystem-missing: name the subsystem component "${id}" moves to — a component always lives in a subsystem.`);
  if (component.subsystem === target) throw new WaironError(`same-subsystem: component "${id}" already lives in "${target}" — nothing to move.`);
  const owner = components.find((c) => (c.owns ?? []).includes(id));
  if (owner) {
    throw new WaironError(`owned: "${id}" is a member owned by "${owner.id}", and a pattern's members live with it — move "${owner.id}", which takes "${id}" along.`);
  }
  // Step 8: what moves — the component, every member it owns (transitively), their contracts and implementations.
  const movingIds: string[] = [];
  const visit = (cid: string): void => {
    if (movingIds.includes(cid)) return;
    movingIds.push(cid);
    for (const member of components.find((c) => c.id === cid)?.owns ?? []) visit(member);
  };
  visit(id);
  const contracts = loadInterfaceSpecs().filter((i) => movingIds.includes(i.component));
  const implementations = loadImplementationSpecs().filter((impl) => contracts.some((i) => i.id === impl.contract));
  const moved: SpecRef[] = [
    ...movingIds.map((cid) => ({ kind: 'component' as const, id: cid })),
    ...contracts.map((i) => ({ kind: 'interface' as const, id: i.id })),
    ...implementations.map((impl) => ({ kind: 'implementation' as const, id: impl.id })),
  ];
  // Step 9: what follows the old subsystem.
  const from = component.subsystem;
  const fromSpec = subsystems.find((s) => s.id === from);
  const toSpec = subsystems.find((s) => s.id === target)!;
  const names = (ref: string | undefined): boolean => ref !== undefined && movingIds.includes(ref);
  // An entry names a moved component by its id, or by one of its contracts alone.
  const contractIds = contracts.map((i) => i.id);
  const namesMoved = (e: { component?: string; interface?: string }): boolean => names(e.component) || (e.component === undefined && e.interface !== undefined && contractIds.includes(e.interface));
  const exportsMoving = (fromSpec?.publicInterfaces ?? []).filter((e) => namesMoved(e));
  const lifecycleMoving = (fromSpec?.lifecycle ?? []).filter((e) => names(e.component));
  const system = loadSystemSpec();
  const l0 = (system?.publicInterfaces ?? []) as unknown as Record<string, any>[];
  const repointed = l0.filter((e) => e.from === from && namesMoved(e));
  // A whole-subsystem re-export of the old subsystem (from alone) no longer reaches a moved export: it is re-exported by item.
  const whole = l0.filter((e) => e.from === from && e.component === undefined && e.typeDef === undefined && e.interface === undefined);
  const added = whole.length > 0 ? exportsMoving.map((e) => ({
    from: target, component: e.component, ...(e.interface ? { interface: e.interface } : {}),
    ...(e.as ? { as: e.as } : {}), ...(whole[0].audience ? { audience: whole[0].audience } : {}),
  })) : [];
  const rewritten = [
    ...(exportsMoving.length + lifecycleMoving.length > 0 ? [from, target] : []),
    ...(repointed.length + added.length > 0 ? ['system'] : []),
  ];
  assertSpecsInReach([...moved, ...rewritten.map((s) => (s === 'system' ? { kind: 'system', id: 'system' } : { kind: 'subsystem', id: s }))], `moving component "${id}"`);
  const fromRoot = homeRootOf(from);
  const toRoot = homeRootOf(target);
  const rebased = rebaseNote('implementation', implementations.map((impl) => impl.id), fromRoot, toRoot);
  const report: SpecMove = { kind: 'component', id, from, to: target, moved, rewritten: [...new Set(rewritten)], notices: [] };
  // Steps 10-11: a dry run stops here.
  if (dryRun) return { ...report, ...(rebased.length > 0 ? { references: rebased } : {}), dryRun: true };
  // Step 12: the subsystems and the L0 first, then each moved component under its new subsystem.
  if (exportsMoving.length + lifecycleMoving.length > 0 && fromSpec) {
    saveSpec('subsystem', {
      ...fromSpec,
      publicInterfaces: (fromSpec.publicInterfaces ?? []).filter((e) => !exportsMoving.includes(e)),
      ...(fromSpec.lifecycle ? { lifecycle: fromSpec.lifecycle.filter((e) => !lifecycleMoving.includes(e)) } : {}),
    } as SubsystemSpec);
    saveSpec('subsystem', {
      ...toSpec,
      publicInterfaces: [...(toSpec.publicInterfaces ?? []), ...exportsMoving],
      ...(lifecycleMoving.length > 0 || toSpec.lifecycle ? { lifecycle: [...(toSpec.lifecycle ?? []), ...lifecycleMoving] } : {}),
    } as SubsystemSpec);
  }
  if (system && repointed.length + added.length > 0) {
    saveSystemSpec({ ...system, publicInterfaces: [...l0.map((e) => (repointed.includes(e) ? { ...e, from: target } : e)), ...added] } as unknown as SystemSpec);
  }
  invalidateSpecCache();
  // Where each moved spec's file lies before the move, for the report.
  const root = getProjectRoot();
  const shown = (file: string): string => toPosixPath(path.relative(root, file));
  const fileOf = (ref: SpecRef): string | undefined => (ref.kind === 'component' ? getComponentPath(ref.id) : ref.kind === 'interface' ? getInterfacePath(ref.id) : getImplementationPath(ref.id));
  const before = moved.map((ref) => fileOf(ref));
  // An owner before its members: the nested layout moves a pattern's folder with its members inside.
  for (const cid of movingIds) {
    const current = loadComponentSpec(cid);
    // A group is homed in one subsystem: a component that leaves it leaves its group too.
    if (current) saveComponentSpec({ ...current, subsystem: target, group: undefined });
    invalidateSpecCache();
  }
  // Between two homes the code paths of the moved implementations are re-expressed against the new root; the files stay.
  if (rebased.length > 0) {
    rebaseImplementationPaths(aiPathsAt(root).specsDir(), fromRoot, toRoot, implementations.flatMap((impl) => fileOf({ kind: 'implementation', id: impl.id }) ?? []));
  }
  // Steps 22-23.
  invalidateSpecCache();
  const files = [
    ...moved.flatMap((ref, i) => { const was = before[i]; const now = fileOf(ref); return was && now ? [was === now ? shown(now) : `${shown(was)} → ${shown(now)}`] : []; }),
    ...(exportsMoving.length + lifecycleMoving.length > 0 ? [getSubsystemPath(from), getSubsystemPath(target)].map(shown) : []),
    ...(repointed.length + added.length > 0 ? [shown(aiPathsAt(root).specsSystem())] : []),
  ];
  const references = [
    ...rebased,
    ...exportsMoving.map((e) => `${from}: L1 export ${e.as ?? e.interface ?? e.component} → moved to ${target}`),
    ...lifecycleMoving.map((e) => `${from}: lifecycle entrypoint ${e.component} → moved to ${target}`),
    ...repointed.map((e) => `system: L0 export ${l0ExportName(e) ?? e.interface ?? e.component} from ${from} → ${target}`),
    ...added.map((e) => `system: L0 export ${e.as ?? e.component} added from ${target} (the whole-subsystem re-export of ${from} no longer reaches it)`),
  ];
  return { ...report, files: [...new Set(files)], references };
}

/**
 * What of a .wai a rehearsal copy does not carry: what no judgement reads (generated
 * outputs, derived context, local state) and what a copy must never carry (an
 * unfinished transaction, the write lock).
 */
const REHEARSAL_SKIPS: ReadonlySet<string> = new Set(['generated', 'docs', 'context', '.local', 'transactions']);

const skippedInWai = (entry: string): boolean => REHEARSAL_SKIPS.has(entry) || entry.startsWith('.spec-write.lock');

/** A path's real location; of one that does not exist yet, its nearest existing folder's with the rest. */
function realLocation(target: string): string {
  const resolved = path.resolve(target);
  if (ioFiles.exists(resolved)) return ioFiles.realPathNative(resolved);
  const above = path.dirname(resolved);
  return above === resolved ? resolved : path.join(realLocation(above), path.basename(resolved));
}

/** Where a rehearsal holds a real folder: one folder per drive (or network share), then its path below that root. */
function rehearsalPlace(holder: string, real: string): string {
  const drive = path.parse(real).root;
  return path.join(holder, drive.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'root', path.relative(drive, real));
}

/** A folder a rehearsal copy carries for one project or part. */
interface CarriedFolder {
  from: string;
  /** Its real location, which decides where in the copy it lies. */
  real: string;
  /** Whether the .wai skips apply to it. */
  wai: boolean;
}

/**
 * The folders a rehearsal carries of one project or part: its .wai, the specs
 * folder it configures outside it and, of the bound project, its catalogue
 * folder outside .wai.
 */
function carriedFoldersOf(directory: string, catalogue: string | undefined): CarriedFolder[] {
  const paths = aiPathsAt(directory);
  const wai = paths.root();
  const outside = [paths.specsDir(), ...(catalogue === undefined ? [] : [path.resolve(directory, catalogue)])]
    .filter((folder) => !isWithinDir(wai, folder));
  return [wai, ...outside]
    // Step 5.
    .filter((folder) => ioFiles.exists(folder))
    // A folder of the .wai keeps its place below it, however the .wai itself is reached.
    .map((from) => ({ from, real: from === wai ? path.join(realLocation(directory), '.wai') : realLocation(from), wai: from === wai }));
}

/**
 * Which paths of one carried folder are copied. A link is followed, but for one
 * inside a specs folder (the spec scan follows none there), one that leads to a
 * folder it lies in, however far above, or to one already being copied on the
 * way to it, and one whose target is gone. `wanted` are the specs folders and
 * the bound project's catalogue folder: one inside a skipped entry of the .wai
 * is carried after all.
 */
function rehearsalFilter(folder: CarriedFolder, specsFolders: string[], wanted: string[] = specsFolders): (source: string) => boolean {
  return (source) => {
    const below = path.relative(folder.from, source);
    if (below === '') return true;
    if (folder.wai) {
      const entry = below.split(path.sep)[0];
      // Carried after all when a configured specs or catalogue folder lies in it.
      if (skippedInWai(entry) && !wanted.some((s) => isWithinDir(path.join(folder.from, entry), s))) return false;
    }
    if (!ioFiles.lstat(source).isSymbolicLink()) return true;
    if (specsFolders.some((s) => s !== source && isWithinDir(s, source))) return false;
    let target: string;
    try {
      target = ioFiles.realPathNative(source);
      if (!ioFiles.stat(target).isDirectory()) return true;
    } catch {
      return false;
    }
    for (let way = path.dirname(source); isWithinDir(folder.from, way); way = path.dirname(way)) {
      if (isWithinDir(target, ioFiles.realPathNative(way))) return false;
      if (way === folder.from) break;
    }
    return true;
  };
}

/**
 * The values of a configuration document that name a folder: the specs path, the
 * bound project's catalogue path and each member's and external's source.
 */
function configuredPaths(document: YAML.Document, bound: boolean): YAML.Scalar[] {
  const found: YAML.Scalar[] = [];
  const take = (...keys: unknown[]): boolean => {
    const node = document.getIn(keys, true);
    const is = YAML.isScalar(node) && typeof node.value === 'string';
    if (is) found.push(node as YAML.Scalar);
    return is;
  };
  take('paths', 'specsDir');
  if (bound) take('catalogue');
  for (const section of ['members', 'externals']) {
    const declarations = document.get(section);
    if (!YAML.isMap(declarations)) continue;
    for (const pair of declarations.items) {
      const alias = YAML.isScalar(pair.key) ? pair.key.value : pair.key;
      if (take(section, alias)) continue;
      if (!take(section, alias, 'source') && !take(section, alias, 'source', 'path')) take(section, alias, 'path');
    }
  }
  return found;
}

/**
 * Step 7: name the carried folder wherever a configuration in the copy, read as
 * written, would not lead to it. Only the value is replaced in the file's text.
 * The specs path, and the bound project's catalogue path, are replaced even when
 * they name no folder yet, so that a write never leaves the copy.
 */
function repointConfiguration(directory: string, holder: string, carried: ReadonlySet<string>, bound: boolean): void {
  const file = aiPathsAt(rehearsalPlace(holder, realLocation(directory))).projectConfig();
  if (!ioFiles.exists(file)) return;
  const text = ioFiles.readText(file);
  const document = YAML.parseDocument(text);
  if (document.errors.length > 0) return;
  const inCopy = rehearsalPlace(holder, realLocation(directory));
  const written = [document.getIn(['paths', 'specsDir'], true), ...(bound ? [document.getIn(['catalogue'], true)] : [])];
  let edited = text;
  // Last first, so an earlier value's range still holds.
  for (const node of configuredPaths(document, bound).sort((a, b) => b.range![0] - a.range![0])) {
    const value = node.value as string;
    const real = realLocation(path.resolve(directory, value));
    if (!written.includes(node) && !carried.has(real)) continue;
    const place = rehearsalPlace(holder, real);
    if (path.resolve(inCopy, value) === place) continue;
    const named = path.relative(inCopy, place).split(path.sep).join('/') || '.';
    const [start, end] = node.range!;
    // A block scalar's range takes its line end with it.
    const tail = /\r?\n$/.exec(edited.slice(start, end))?.[0] ?? '';
    edited = edited.slice(0, start) + JSON.stringify(named) + tail + edited.slice(end);
  }
  if (edited !== text) ioFiles.writeText(file, edited);
}

/**
 * core_orchestrator.rehearsalCopy — a private copy, in a temporary folder, for a
 * write to be rehearsed on and judged. It carries every project the scan reads
 * live, each with its local parts, each in a folder of its drive as deep as it
 * lies there, so that they find one another as the real trees do. Extension
 * packs stay as written and are never loaded from it. No write on the copy, and
 * no discarding of it, reaches a real file. Answers the bound project's root in
 * the copy.
 */
export function rehearsalCopy(): string {
  // Step 1: the bound project first; a part read from a git checkout is read there, never copied.
  const roots = listProjectRoots();
  const projects = roots.flatMap((root, index) => [
    { directory: root.directory, catalogue: index === 0 && root.config ? catalogueFolder(root.config) : undefined },
    ...root.parts.flatMap((p) => (p.storage !== 'git' && p.directory !== undefined ? [{ directory: p.directory, catalogue: undefined }] : [])),
  ]);
  // Step 2.
  const holder = ioFiles.makeTempDir(path.join(os.tmpdir(), 'wairon-rehearsal-'));
  // Step 3.
  try {
    // Step 4.
    const existing = projects.filter((p) => ioFiles.exists(p.directory));
    for (const project of existing) ioFiles.ensureDir(rehearsalPlace(holder, realLocation(project.directory)));
    const folders = existing.flatMap((p) => carriedFoldersOf(p.directory, p.catalogue));
    const specsFolders = existing.map((p) => aiPathsAt(p.directory).specsDir());
    const wanted = [...specsFolders, ...existing.flatMap((p) => (p.catalogue === undefined ? [] : [path.resolve(p.directory, p.catalogue)]))];
    // Step 6.
    for (const folder of folders) {
      const to = rehearsalPlace(holder, folder.real);
      ioFiles.ensureDir(path.dirname(to));
      ioFiles.copy(folder.from, to, { recursive: true, dereference: true, filter: rehearsalFilter(folder, specsFolders, wanted) });
    }
    // Step 7.
    const carried = new Set([...existing.map((p) => realLocation(p.directory)), ...folders.map((f) => f.real)]);
    for (const project of existing) repointConfiguration(project.directory, holder, carried, project.directory === roots[0].directory);
    // Step 8.
    return rehearsalPlace(holder, realLocation(roots[0].directory));
  } catch (error) {
    // Steps 9-10.
    ioFiles.remove(holder);
    throw error;
  }
}

/**
 * core_orchestrator.discardRehearsal — remove a copy rehearsalCopy made: the
 * folder directly in the system's temporary folder that the root lies in, with
 * the specs this process read from it, so a process that rehearses many writes
 * does not grow with each.
 */
export function discardRehearsal(directory: string): void {
  const holder = path.relative(os.tmpdir(), path.resolve(directory)).split(path.sep)[0];
  if (!holder.startsWith('wairon-rehearsal-')) return;
  const folder = path.join(os.tmpdir(), holder);
  try {
    // Step 1.
    ioFiles.remove(folder);
  } finally {
    // Step 2: also when removing it failed, since no later read has a root in it.
    forgetFolder(folder);
  }
}

/** Steps 14-24 of moveSpec: a type, its export entries and every reference qualified by its subsystem. */
function moveTypeSpec(id: string, target: string | undefined, subsystems: SubsystemSpec[], dryRun: boolean): SpecMove {
  // Step 15: every type.
  const types = loadTypeSpecs();
  const cut = id.lastIndexOf('::');
  const qualifier = cut >= 0 ? id.slice(0, cut) : undefined;
  // Refused with the boundary's one sentence when another project holds it or none does.
  const call = `sdd_move_spec type ${localOf(id)} <subsystem>`;
  if (qualifier !== undefined && !subsystems.some((s) => s.id === qualifier)) {
    throw new WaironError(crossProjectWriteRefusal([{ kind: 'type', id }], 'sdd_move_spec', call, true) ?? foreignSpecRefusal(id, call));
  }
  const bare = cut >= 0 ? id.slice(cut + 2) : id;
  const matching = types.filter((t) => t.id === bare && (qualifier === undefined || t.subsystem === qualifier));
  // Steps 16-17: it can move there.
  if (matching.length === 0) {
    throw new WaironError(crossProjectWriteRefusal([{ kind: 'type', id }], 'sdd_move_spec', call, true)
      ?? missingSpecSentence('type', id, 'A type is addressed by its bare id, or as <subsystem>::<id>.'));
  }
  if (matching.length > 1) throw new WaironError(`ambiguous: ${matching.length} types have the id "${bare}" — address it as <subsystem>::${bare} (${matching.map((t) => qualifiedTypeId(t)).join(', ')}).`);
  const type = matching[0];
  const from = type.subsystem ?? '';
  if ((target ?? '') === from) throw new WaironError(`same-subsystem: type "${id}" already lives ${from ? `in "${from}"` : 'at system level'} — nothing to move.`);
  // A destination already holding this very type is an interrupted move's copy, written before the source was removed: re-running settles it.
  const held = types.find((t) => t !== type && t.id === bare && (t.subsystem ?? '') === (target ?? ''));
  if (held !== undefined && !sameTypeApartFromHome(held, type)) {
    throw new WaironError(`id-taken: ${target ? `subsystem "${target}"` : 'the system level'} already holds a type with the id "${bare}".`);
  }
  // Step 18: the rewrites — a type reference naming the type through the old
  // subsystem names the new one, in whichever spelling it was written; and
  // the export tables follow, raw, so every touched spec keeps its stamp.
  const root = getProjectRoot();
  const shown = (file: string): string => toPosixPath(path.relative(root, file));
  const names = (ref: unknown): boolean => typeof ref === 'string' && (ref === bare || ref === `${from}::${bare}`);
  const typeEntry = (e: any): boolean => e && typeof e === 'object' && e.component === undefined && e.interface === undefined && names(e.typeDef);
  const ownId = effectiveProjectId(projectConfigRepository.load() ?? { name: loadSystemSpec()?.name ?? '' });
  const moveToken = movedTypeToken(from, bare, target, ownId);
  const specsDir = aiPathsAt(root).specsDir();
  const references: string[] = [];
  const files: string[] = [];
  const rewriteAll = (write: boolean): RewrittenSpec[] => {
    if (from === '') return [];
    const out: RewrittenSpec[] = [];
    for (const file of listFilesRecursive(specsDir, '.yaml')) {
      let raw: any;
      try {
        raw = readYamlFile(file);
      } catch {
        continue;
      }
      const kind = raw && typeof raw === 'object' ? specKind(raw) : undefined;
      if (!kind) continue;
      const respelled: string[] = [];
      const recordingToken = (token: string): string => {
        const next = moveToken(token);
        if (next !== token) respelled.push(`${token} → ${next}`);
        return next;
      };
      if (!respellTypeTokens(raw, recordingToken)) continue;
      const specId = kind === 'system' ? 'system' : String(raw.id);
      if (write) {
        writeYamlFile(file, raw);
        if (!(kind === 'type' && raw.id === bare)) {
          references.push(`${specId}: type reference ${[...new Set(respelled)].join(', ')}`);
          files.push(shown(file));
        }
      }
      out.push({ kind, id: specId });
    }
    return out;
  };
  // The export tables as their files hold them.
  const fromFile = from !== '' ? getSubsystemPath(from) : null;
  const toFile = target !== undefined ? getSubsystemPath(target) : null;
  const l0File = aiPathsAt(root).specsSystem();
  const rawOf = (file: string | null): any => (file && ioFiles.exists(file) ? readYamlFile(file) : null);
  const fromDoc = rawOf(fromFile);
  const l0Doc = rawOf(l0File);
  const l1Entries = (doc: any): any[] => (Array.isArray(doc?.publicInterfaces) ? doc.publicInterfaces : []);
  const exportsMoving = l1Entries(fromDoc).filter(typeEntry);
  const repointed = l0Doc ? l1Entries(l0Doc).filter((e) => from !== '' && e?.from === from && typeEntry(e)) : [];
  const ownPublished = l0Doc ? l1Entries(l0Doc).filter((e) => from === '' && e?.from === undefined && typeEntry(e)) : [];
  const rewritten = [...new Set([
    ...rewriteAll(false).filter((s) => !(s.kind === 'type' && s.id === bare)).map((s) => s.id),
    ...(exportsMoving.length > 0 ? [from] : []),
    ...(target !== undefined && (exportsMoving.length > 0 || ownPublished.length > 0) ? [target] : []),
    ...(repointed.length + ownPublished.length > 0 ? ['system'] : []),
  ])];
  assertSpecsInReach([{ kind: 'type', id: qualifiedTypeId(type) }, ...rewritten.map((s) => (s === 'system' ? { kind: 'system', id: 'system' } : { kind: 'subsystem', id: s }))], `moving type "${id}"`);
  const report: SpecMove = { kind: 'type', id: bare, from, to: target ?? '', moved: [{ kind: 'type', id: qualifiedTypeId(type) }], rewritten, notices: [] };
  // Steps 19-20: a dry run stops here.
  if (dryRun) return { ...report, dryRun: true };
  // Step 21: the references, then the export tables — L1 entries moved,
  // dropped or added, L0 entries re-pointed — each file keeping its stamp.
  rewriteAll(true);
  const exportName = (e: any): string => String(l0ExportName(e) ?? bare);
  if (fromDoc && fromFile && exportsMoving.length > 0) {
    fromDoc.publicInterfaces = l1Entries(fromDoc).filter((e) => !exportsMoving.includes(e));
    writeYamlFile(fromFile, fromDoc);
    files.push(shown(fromFile));
    for (const e of exportsMoving) references.push(`${from}: L1 export of type ${exportName(e)} dropped${target !== undefined ? ` → moved to ${target}` : ' (a system-level type is published by the L0 alone)'}`);
  }
  if (toFile && target !== undefined) {
    const toDoc = rawOf(toFile);
    const held = l1Entries(toDoc).some((e) => e?.component === undefined && e?.interface === undefined && (e?.typeDef === bare || e?.typeDef === `${target}::${bare}`));
    const adding = held ? [] : exportsMoving.length > 0
      ? exportsMoving.map((e: any) => ({ ...e, typeDef: bare }))
      : ownPublished.length > 0 ? [{ typeDef: bare }] : [];
    if (toDoc && adding.length > 0) {
      toDoc.publicInterfaces = [...l1Entries(toDoc), ...adding];
      writeYamlFile(toFile, toDoc);
      files.push(shown(toFile));
      references.push(`${target}: L1 export of type ${bare} added`);
    }
  }
  if (l0Doc && repointed.length + ownPublished.length > 0) {
    for (const e of [...repointed, ...ownPublished]) {
      const before = e.from ?? '(none)';
      if (target !== undefined) {
        e.from = target;
      } else {
        // Published by the L0 directly now: the public name its L1 entry gave is kept.
        const l1 = exportsMoving.find((x: any) => x.as !== undefined);
        if (e.as === undefined && e.id === undefined && l1 && l1.as !== bare) e.as = l1.as;
        delete e.from;
      }
      references.push(`system: L0 export ${exportName(e)} from ${before} → ${e.from ?? '(none)'}`);
    }
    writeYamlFile(l0File, l0Doc);
    files.push(shown(l0File));
  }
  invalidateSpecCache();
  // Step 22: the type under its new owner, its stamp kept, the file it left
  // removed first (and each folder that leaves empty), restored on a failure.
  const current = loadTypeSpecs().find((t) => t.id === bare && (t.subsystem ?? '') === from) ?? type;
  const oldFile = typeFileOf(bare, current);
  const backup = ioFiles.exists(oldFile) ? ioFiles.readBytes(oldFile) : null;
  // Between two homes the destination is written before the source is removed.
  const seeded = backup && current.group === undefined ? seedAcrossHomes(oldFile, target) : null;
  if (backup) removeSpecFile(oldFile, bare);
  invalidateSpecCache();
  try {
    const { subsystem: _old, ...rest } = current;
    saveSpec('type', (target !== undefined ? { ...rest, subsystem: target } : rest) as TypeSpec);
  } catch (e) {
    if (seeded) removeFile(seeded);
    if (backup) restoreFile(oldFile, backup);
    invalidateSpecCache();
    throw e;
  }
  // Step 23: a move is placement, not an edit — the stamp it had is kept.
  invalidateSpecCache();
  const newFile = typeFileOf(bare, { ...current, ...(target !== undefined ? { subsystem: target } : { subsystem: undefined }) } as TypeSpec);
  const written = ioFiles.exists(newFile) ? (readYamlFile(newFile) as any) : null;
  if (written && current.updatedAt && written.updatedAt !== current.updatedAt) {
    written.updatedAt = current.updatedAt;
    writeYamlFile(newFile, written);
  }
  // The file keeps the line endings it had where it was, as any re-save does.
  if (backup && ioFiles.exists(newFile)) {
    const crlf = backup.includes('\r\n');
    const text = ioFiles.readText(newFile);
    const spelled = crlf ? text.replace(/\r?\n/g, '\r\n') : text.replace(/\r\n/g, '\n');
    if (spelled !== text) restoreFile(newFile, Buffer.from(spelled, 'utf8'));
  }
  invalidateSpecCache();
  files.unshift(path.resolve(oldFile) === path.resolve(newFile) ? shown(newFile) : `${shown(oldFile)} → ${shown(newFile)}`);
  // Step 24.
  return { ...report, files: [...new Set(files)], references };
}

/** Whether two stored types are one spec, apart from the subsystem they sit in and their stamps. */
function sameTypeApartFromHome(a: TypeSpec, b: TypeSpec): boolean {
  const bare = (t: TypeSpec): string => JSON.stringify({ ...t, subsystem: undefined, createdAt: undefined, updatedAt: undefined });
  return bare(a) === bare(b);
}

/**
 * Step 22, between two homes (the project and a part, or two parts): write
 * the type at its destination - the stored document, restated into the target
 * subsystem - before the source is removed, so an interrupted move leaves it
 * in both homes (a duplicate id the next validation names, which re-running
 * the move settles) and never in neither. Answers the file it wrote; null
 * when the move stays in one home, leaves no nested folder to write into, or
 * the destination already holds a file.
 */
function seedAcrossHomes(oldFile: string, target: string | undefined): string | null {
  if (target === undefined) return null;
  const subsystemFile = getSubsystemPath(target);
  if (!subsystemFile.endsWith('.index.yaml')) return null;
  const destination = path.join(path.dirname(subsystemFile), 'types', path.basename(oldFile));
  const homes = ownSpecsDirs().map((d) => path.resolve(d)).sort((a, b) => b.length - a.length);
  const homeOf = (file: string): string | undefined => homes.find((d) => isWithinDir(d, file));
  if (homeOf(destination) === undefined || homeOf(destination) === homeOf(oldFile) || ioFiles.exists(destination)) return null;
  const document = readYamlFile(oldFile) as Record<string, unknown>;
  ensureDir(path.dirname(destination));
  writeYamlFile(destination, { ...document, subsystem: target });
  return destination;
}

/** The type-position keys a qualified type reference is respelled in; prose and rename traces never are. */
const TYPE_POSITION_KEYS: ReadonlySet<string> = new Set(['type', 'returns', 'signature', 'signatureFrom', 'typeDef', 'references', 'linkedEntity', 'holds']);

/** A qualified name inside a type string (`a::b`, `a.b`, `::a::b`), with the character before it. */
const QUALIFIED_TYPE_TOKEN = /(^|[^A-Za-z0-9_:.-])((?:::)?[A-Za-z0-9_][A-Za-z0-9_-]*(?:(?:::|\.)[A-Za-z0-9_][A-Za-z0-9_-]*)+)/g;

/**
 * The one type-reference rewriter every type move shares — a type moved to
 * another subsystem, a member internalized: each QUALIFIED token at a type
 * position of one spec document passed through `map`, in place, wherever it
 * stands in the expression — the whole position, a generic argument
 * (`list<a::x>`), an optional (`a::x?`), a union, a result, a returns, the
 * derived signature text beside them, an asserted invariant's type. A bare
 * name is never handed over: it names a type wherever the type lives. Answers
 * whether anything changed. Prose and rename traces are never read.
 */
function respellTypeTokens(raw: unknown, map: (token: string) => string): boolean {
  let changed = false;
  const respell = (value: string): string => value.replace(QUALIFIED_TYPE_TOKEN, (_m, lead: string, token: string) => `${lead}${map(token)}`);
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const holder = node as Record<string, unknown>;
    for (const [key, value] of Object.entries(holder)) {
      if (typeof value === 'string' && TYPE_POSITION_KEYS.has(key)) {
        const next = respell(value);
        if (next !== value) {
          holder[key] = next;
          changed = true;
        }
      } else if (key === 'assertsInvariants' && Array.isArray(value)) {
        value.forEach((ref, i) => {
          if (typeof ref !== 'string') return;
          const next = respell(ref);
          if (next !== ref) {
            value[i] = next;
            changed = true;
          }
        });
      } else if (value && typeof value === 'object' && key !== 'previousIds' && key !== 'previousNames') {
        walk(value);
      }
    }
  };
  walk(raw);
  return changed;
}

/**
 * The token map of a type move: a qualified token naming the type `bare`
 * through its old subsystem `from` — in either separator the loader resolves
 * (`from::bare`, `from.bare`), compared as the loader compares
 * (reference_resolution.nameKey per segment), optionally under the project's
 * own id (a deprecated prefix) or a leading `::`, with any tail kept (a
 * foreign key's `.field`, an invariant's id) — names `target` instead, in the
 * same spelling; at system level the qualifier goes with its separator. Any
 * other token comes back as it is.
 */
function movedTypeToken(from: string, bare: string, target: string | undefined, ownId: string | null): (token: string) => string {
  return (token) => {
    const lead = token.startsWith('::') ? '::' : '';
    const parts = token.slice(lead.length).split(/(::|\.)/);
    const segment = (i: number): string => parts[2 * i];
    const count = (parts.length + 1) / 2;
    for (let i = 0; i + 1 < count && i <= 1; i++) {
      if (nameKey(segment(i)) !== nameKey(from) || nameKey(segment(i + 1)) !== nameKey(bare)) continue;
      if (i === 1 && (lead !== '' || ownId === null || nameKey(segment(0)) !== nameKey(ownId))) continue;
      const next = [...parts];
      if (target !== undefined) next[2 * i] = target;
      else next.splice(2 * i, 2);
      return `${lead}${next.join('')}`;
    }
    return token;
  };
}

/**
 * core_orchestrator.publishedUsesOf — every public name of the bound
 * project's export tables a consumer reaches something a removal takes away
 * through, with the members carrying it: a removed component's or contract's
 * entries (all its methods), a removed type's carriers, and each removed
 * contract method's publishing entries and forwarding verbs. Read before the
 * removal; writes nothing.
 */
export function publishedUsesOf(removed: SpecRef[], methods: string[]): ExportUse[] {
  // Step 1: every contract.
  const contracts = loadInterfaceSpecs();
  const uses: ExportUse[] = [];
  // Step 2: a removed component or contract — every entry publishing it, all its methods.
  for (const ref of removed) {
    if (ref.kind === 'component') uses.push(...publishingUses(ref.id, contracts.filter((i) => i.component === ref.id), () => true));
    if (ref.kind === 'interface') {
      const contract = contracts.find((i) => i.id === ref.id);
      if (contract) uses.push(...publishingUses(contract.component, [contract], () => true));
    }
  }
  // Steps 3-4: a removed type — its carriers.
  const types = loadTypeSpecs();
  for (const ref of removed.filter((r) => r.kind === 'type')) {
    const type = types.find((t) => t.id === ref.id || qualifiedTypeId(t) === ref.id);
    if (type) uses.push(...publishedCarriers(type));
  }
  // Step 5: a removed contract method — its entries, and every published verb forwarding it.
  for (const entry of methods) {
    const cut = entry.lastIndexOf('.');
    const contract = cut > 0 ? contracts.find((i) => i.id === entry.slice(0, cut)) : undefined;
    if (!contract) continue;
    const name = entry.slice(cut + 1);
    const source = `${contract.component}.${name}`;
    const followers = contracts.filter((i) => i !== contract && i.methods.some((m) => followsSource(m.signatureFrom, source, i.component)));
    uses.push(
      ...publishingUses(contract.component, [contract], (m) => m.name === name),
      ...followers.flatMap((i) => publishingUses(i.component, [i], (m) => followsSource(m.signatureFrom, source, i.component))),
    );
  }
  // Step 6.
  return mergeUses(uses);
}

// ---------------------------------------------------------------------------
// Contract-method rename
//
// A method name is a reference too: every interface of a component may declare
// it, the implementations of those contracts realize it, and dispatch tables,
// lifecycle entrypoints and narrative steps name it beside the component that
// serves it. Renaming one moves the declaration and retargets those references
// through the same rewriter a component rename uses. What it deliberately does
// NOT touch: prose, and a published wire name — renaming a contract method must
// never silently rename an RPC — so both are reported instead.
// ---------------------------------------------------------------------------

/**
 * The identifier grammar of each method casing a tree may ask for — the
 * casings the naming-conventions rule knows. None admits a namespace separator.
 */
const METHOD_CASINGS: Readonly<Record<string, RegExp>> = {
  camelCase: /^[a-z][a-zA-Z0-9]*$/,
  PascalCase: /^[A-Z][a-zA-Z0-9]*$/,
  snake_case: /^[a-z0-9]+(_[a-z0-9]+)*$/,
  'kebab-case': /^[a-z0-9]+(-[a-z0-9]+)*$/,
  UPPER_CASE: /^[A-Z0-9]+(_[A-Z0-9]+)*$/,
};

/** An identifier at all: what a configured regular expression still has to admit. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Whether a new method name is an identifier in the project's method casing
 * (projectMethodCasing) — the casing the naming-conventions rule judges by, so
 * define and rename accept the same names (snake_case in a project whose
 * contracts are snake_case, camelCase in one whose contracts are camelCase). A
 * configured regular expression is honoured, on top of the identifier grammar.
 */
function methodNameFits(name: string, casing: string): boolean {
  const known = ownGet(METHOD_CASINGS, casing);
  if (known) return known.test(name);
  if (!IDENTIFIER.test(name)) return false;
  try {
    return new RegExp(casing).test(name);
  } catch {
    return METHOD_CASINGS.camelCase.test(name);
  }
}

/**
 * The bound project's method casing: naming_rule_config.methodCasingFor over
 * its OWN contract method names (drafts vote; a method a contract takes from
 * another project's extension point does not, nor does a contained member's
 * contract), under the configured naming. The target language plays no part.
 * `renaming` names a method a rename is moving, which does not vote under its
 * old name on the components that move it, and the new name it is renamed to,
 * which never votes for itself — unless the project's other methods hold no
 * multi-word name, when the new name decides (naming_rule_config.methodCasingFor's
 * one voter set, castingVoters).
 */
export function projectMethodCasing(contracts: readonly InterfaceSpec[], renaming?: { components: ReadonlySet<string>; method: string; to?: string }): string {
  const components = new Map(loadComponentSpecs().map((c) => [c.id, c] as const));
  const owners = graph().owners;
  const dictated = new Map<string, Set<string>>();
  const taken = (contract: VotingContract, name: string): boolean => {
    if (renaming && name === renaming.method && contract.component !== undefined && renaming.components.has(contract.component)) return true;
    let names = dictated.get(contract.id);
    if (!names) {
      const entries = (contract as InterfaceSpec).implements ?? [];
      names = new Set(entries.filter((e) => !localImplementsEntry(components, contract.id, e)).flatMap((e) => (extensionPointMethods(e) ?? [])));
      dictated.set(contract.id, names);
    }
    return names.has(name);
  };
  const own = contracts.filter((i) => (owners.get(i.id) ?? '') === '');
  // The project's own types' methods vote beside its contracts' (naming_rule_config.methodCasingFor).
  const ownTypes = loadTypeSpecs().filter((t) => (owners.get(t.id) ?? '') === '');
  const others = [...ownContractMethodNames(own, taken), ...ownTypeMethodNames(ownTypes)];
  return methodCasingFor(projectConfigRepository.load()?.rules?.naming, castingVoters(others, renaming?.to !== undefined ? [renaming.to] : []));
}

/** The components a rename of a method on `componentId` moves it on: the component and every local implementer, through any chain. */
function renamingComponents(componentId: string, contracts: readonly InterfaceSpec[]): Set<string> {
  const moving = new Set([componentId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const contract of contracts) {
      if (moving.has(contract.component) || !(contract.implements ?? []).some((e) => moving.has(e))) continue;
      moving.add(contract.component);
      grew = true;
    }
  }
  return moving;
}

/** The effective targetLanguage of a subsystem (else the system's), lowercased; undefined when the tree declares none. */
function languageOf(subsystem: string | undefined): string | undefined {
  const language = (subsystem !== undefined ? loadSubsystemSpec(subsystem)?.targetLanguage : undefined) ?? loadSystemSpec()?.targetLanguage;
  return language?.trim().toLowerCase() || undefined;
}

/**
 * Why a new method, parameter or field name is refused before its casing is
 * judged: the identifier grammar (identifier.problemAs — empty, over 64
 * characters, a leading digit, __proto__) or a word the tree's target language
 * reserves for that kind (identifier.reservedIn). Null when neither refuses it.
 */
function memberNameRefusal(name: string, kind: 'method' | 'param' | 'field', subsystem: string | undefined, casing?: () => string): string | null {
  const grammar = identifierProblem(name, kind);
  if (grammar !== null) return grammar;
  const language = languageOf(subsystem);
  // The casing only shapes the alternative a refusal offers: read it when one is owed.
  return reservedWordProblem(name, kind, language) === null ? null : reservedWordProblem(name, kind, language, casing?.());
}

/**
 * The fields a mention is read from — a spec's prose, wherever it nests: every
 * description, a method's intent, a finding's summary, and a narrative step's
 * own text (its condition, iteration source, outcome, raised error, credential
 * note and acknowledged caller). A signature, a symbol and a capability are not
 * prose: the rename either carries them or leaves them by design.
 */
const PROSE_FIELDS = new Set([
  'description', 'intent', 'summary', 'condition', 'over', 'outcome', 'error', 'note', 'caller',
]);

/** What renaming a contract method changed (method_rename). */
export interface MethodRename {
  /** The component whose method was renamed. */
  component: string;
  /** The method name before the rename. */
  from: string;
  /** The method name after it. */
  to: string;
  /** Ids of the specs the method moved in: the contracts that declared it, and the implementations of those contracts that realized it, and the same on every implementer that followed it. */
  renamed: string[];
  /** Ids of the specs whose references were retargeted: narrative call, register and dispatch steps, dispatch-table bindings, and lifecycle entrypoints. */
  rewritten: string[];
  /** Ids of the specs whose prose still names the old method, and of the contracts whose gRPC binding keeps it as a wire method. Nothing here was rewritten. */
  mentions: string[];
  /** The code symbol an implementation now declares, when the rename pinned the old name so the existing function still binds. */
  pinnedSymbol?: string;
  /**
   * Every edit to the debt register (.wai/project.yaml rules.conformance.carried):
   * an entry anchored at the method on a spec it moved in, or naming
   * `<component>.<method>` in a covered unit. Empty when the register names it
   * nowhere.
   */
  carried: CarriedRekey[];
  /**
   * The public names of the export entries (L0 and L1) whose contract carries
   * the renamed method, an implementer's followed method included: consumers
   * pinning them see one member removed and one added. Reported, never
   * prevented. Empty when the contract is not exported.
   */
  publishedIn: string[];
  /** True when this report is a dry run: nothing was written. */
  dryRun?: boolean;
  /** The consumers of an export publishing the method, or a method that followed it, whose specs call it by its old name: the ones the rename breaks. Filled by the caller that read them. */
  breaks?: ExternalConsumer[];
  /**
   * The methods that followed the rename onto an implementer of this project,
   * each `<component>.<method>` under the name it now carries (a dry run: would
   * carry): empty when the component is no abstraction or nothing implements it.
   * A Portal implementer that merely lists the verb in omits has that entry
   * renamed, which `renamed` names, and is not listed here. Another project's
   * implementers are never written: the consumer impact (breaks) names them.
   */
  followed: string[];
}

/**
 * method_follower — an implementer of this project that a rename of an
 * abstraction's method or parameter follows onto: the component, abstract or
 * concrete, and the contract of it that declares the method, or lists it in
 * omits (omitted).
 */
export interface MethodFollower {
  /** The implementing component. */
  component: string;
  /** The contract that declares the method, or that lists it in omits when only that entry follows. */
  contract: string;
  /** True when the contract does not declare the method but lists it in omits. */
  omitted: boolean;
}

/** method_move — what moving one method name on one component's contracts and implementations wrote. */
export interface MethodMove {
  /** Ids of the specs the method moved in: every contract of the component that declared it (or listed it in omits), and the implementations of those contracts. */
  renamed: string[];
  /** The code symbol an implementation now declares, when the move pinned the old name. */
  pinnedSymbol?: string;
}

/**
 * Whether a renamed method's realization is pinned to its old name
 * (renameMethod steps 18-19): never when it names a symbol already, never when
 * the caller declines (false), always when the caller asks (true) — and,
 * asked nothing, only when its code exists: the file realizing it (its own
 * sourcePath, else the implementation's) is on disk. With no code written there
 * is no function to keep binding, and a pin would hold the old name for code
 * that will be written under the new one.
 */
function shouldPinSymbol(implementation: ImplementationSpec, methodName: string, pinSymbol: boolean | undefined): boolean {
  const realization = implementation.methods.find((m) => m.name === methodName);
  if (!realization || realization.symbol !== undefined || pinSymbol === false) return false;
  if (pinSymbol === true) return true;
  const file = realization.sourcePath ?? implementation.sourcePath;
  return file !== undefined && file !== '' && ioFiles.exists(path.resolve(getProjectRoot(), file));
}

/**
 * Whether an abstraction's implementation that lists no entry for a renamed
 * method (code linkage only: a sourcePath, no per-method rows) gets one pinning
 * the old name (renameMethod step 18): the same pinSymbol rules as shouldPinSymbol —
 * never when declined, always when asked, else only when its code exists.
 */
function pinsLinkageOnly(implementation: ImplementationSpec, abstraction: boolean, methodName: string, pinSymbol: boolean | undefined): boolean {
  if (!abstraction || implementation.methods.some((m) => m.name === methodName) || pinSymbol === false) return false;
  if (pinSymbol === true) return true;
  const file = implementation.sourcePath;
  return file !== undefined && file !== '' && ioFiles.exists(path.resolve(getProjectRoot(), file));
}

/**
 * Whether a contract's `implements` entry names a component of this project: a
 * bare id, or the key the loader bound a contained member's own entry to. Any
 * other entry is another project's `alias::name` extension point.
 */
function localImplementsEntry(components: ReadonlyMap<string, ComponentSpec>, contractId: string, entry: string): boolean {
  const owners = graph().owners;
  return isLocalEntry(components, (id) => owners.get(id) ?? '', contractId, entry);
}

/** Whether a contract of `componentId` implements another project's extension point (an `alias::name` entry), whose producer names its methods and parameters. */
function implementsExtensionPoint(componentId: string, contracts: readonly InterfaceSpec[]): boolean {
  const components = new Map(loadComponentSpecs().map((c) => [c.id, c] as const));
  return contracts.some((i) => i.component === componentId && (i.implements ?? []).some((e) => !localImplementsEntry(components, i.id, e)));
}

/**
 * Whether `methodName` is a method an `alias::name` entry of the component's
 * `implements` declares — the producer names it, so its casing is exempt. The
 * exemption is per method: the contract's other methods, and a local
 * abstraction's methods, are this project's own and follow the casing.
 */
function dictatedMethod(componentId: string, methodName: string, contracts: readonly InterfaceSpec[]): boolean {
  const components = new Map(loadComponentSpecs().map((c) => [c.id, c] as const));
  return contracts.some((i) => i.component === componentId
    && (i.implements ?? []).some((e) => !localImplementsEntry(components, i.id, e) && (extensionPointMethods(e) ?? []).includes(methodName)));
}

/**
 * core_orchestrator.planRenameCascade — what a rename of an abstraction's
 * method (or, with `param`, of one of its parameters) follows onto, refused
 * before anything is written when it cannot. The implementers of the component
 * in this project, directly or through a chain of abstractions (every local
 * implements entry of every loaded contract, each component once, so a cyclic
 * design cannot loop it), each with the contract that declares the method, or
 * the Portal contract that lists it in omits. Another project's implementers are
 * never in the answer. A read: writes nothing.
 */
export function planRenameCascade(componentId: string, methodName: string, newName: string, param?: string): MethodFollower[] {
  // Step 1: every contract, whose local implements entries say who realizes what.
  const components = new Map(loadComponentSpecs().map((c) => [c.id, c] as const));
  const contracts = loadInterfaceSpecs();
  const owners = graph().owners;
  const ownerOf = (id: string): string => owners.get(id) ?? '';
  const contractsOf = (id: string): InterfaceSpec[] => contracts.filter((i) => i.component === id);
  const isLocal = (contract: InterfaceSpec, entry: string): boolean => isLocalEntry(components, ownerOf, contract.id, entry);
  const declares = (id: string): boolean => contractsOf(id).some((i) => i.methods.some((m) => m.name === methodName));
  // Step 2: the implementers, from those entries.
  const down = new Map<string, string[]>();
  const up = new Map<string, string[]>();
  for (const contract of contracts) {
    for (const entry of contract.implements ?? []) {
      if (!isLocal(contract, entry) || components.get(entry)?.abstract !== true || !components.has(contract.component)) continue;
      down.set(entry, [...(down.get(entry) ?? []), contract.component]);
      up.set(contract.component, [...(up.get(contract.component) ?? []), entry]);
    }
  }
  const walk = (edges: Map<string, string[]>, from: string): string[] => {
    const seen = new Set<string>([from]);
    const order: string[] = [];
    const queue = [from];
    for (let i = 0; i < queue.length; i++) {
      for (const id of edges.get(queue[i]) ?? []) {
        if (seen.has(id)) continue;
        seen.add(id);
        order.push(id);
        queue.push(id);
      }
    }
    return order;
  };
  const implementers = walk(down, componentId);
  const followers: MethodFollower[] = [];
  for (const id of implementers) {
    if (ownerOf(id) !== ownerOf(componentId)) continue;
    const own = contractsOf(id);
    const declaring = own.find((i) => i.methods.some((m) => m.name === methodName));
    const omitting = declaring ? undefined : own.find((i) => (i.omits ?? []).some((o) => o.method === methodName));
    if (declaring) followers.push({ component: id, contract: declaring.id, omitted: false });
    else if (omitting) followers.push({ component: id, contract: omitting.id, omitted: true });
  }
  // Step 3: a parameter rename follows by position.
  if (param !== undefined) {
    // Step 9: the followers whose method holds the parameter under the old name where the component's own does.
    const own = contractsOf(componentId).find((i) => i.methods.some((m) => m.name === methodName))?.methods.find((m) => m.name === methodName);
    const at = (own?.params ?? []).findIndex((p) => p.name === param);
    const kept = followers.filter((f) => {
      if (f.omitted) return false;
      const method = contracts.find((i) => i.id === f.contract)?.methods.find((m) => m.name === methodName);
      // A method taking its signature from a source reads the renamed parameter through its loader: nothing is written to it.
      return method !== undefined && method.signatureFrom === undefined && at >= 0 && (method.params ?? [])[at]?.name === param;
    });
    // Step 10-11: the same parameter name cannot be held twice.
    for (const f of kept) {
      const method = contracts.find((i) => i.id === f.contract)!.methods.find((m) => m.name === methodName)!;
      if ((method.params ?? []).some((p, i) => i !== at && p.name === newName)) {
        throw new WaironError(`name-taken: implementer "${f.component}" ("${f.contract}.${methodName}") already has a parameter "${newName}".`);
      }
      const retired = (method.params ?? []).find((p) => (p.previousNames ?? []).includes(newName));
      if (retired) {
        throw new WaironError(`name-retired: implementer "${f.component}": parameter "${retired.name}" of "${f.contract}.${methodName}" lists "${newName}" in its previousNames — the name is retired on that method. Unsetting that previousNames releases it.`);
      }
      // The follower's subsystem may be written in another language than the component's: the new name
      // must be an identifier there and no word that language reserves for a parameter.
      const refusal = memberNameRefusal(newName, 'param', components.get(f.component)?.subsystem);
      if (refusal !== null) {
        throw new WaironError(`invalid-name: ${refusal} (implementer "${f.component}", method "${methodName}", subsystem "${components.get(f.component)?.subsystem}").`);
      }
    }
    // Step 12.
    return kept;
  }
  // Step 4-5: a component that implements an abstraction still declaring the method is renamed there.
  // A member of a cycle is also an implementer: the chain follows, it does not bar the rename.
  const above = walk(up, componentId).filter((a) => declares(a) && !implementers.includes(a));
  if (above.length > 0) {
    const topmost = above.filter((a) => !walk(up, a).some(declares));
    const named = (topmost.length > 0 ? topmost : above).map((a) => `"${a}"`).join(', ');
    throw new WaironError(`declared-above: ${named} still declares "${methodName}", and "${componentId}" implements it — rename it on ${named} and every implementer follows.`);
  }
  // Step 6-7: can every follower follow?
  const chain = new Set([componentId, ...implementers]);
  for (const f of followers) {
    const follower = components.get(f.component)!;
    const own = contractsOf(f.component);
    const taken = own.find((i) => i.methods.some((m) => m.name === newName));
    if (taken) throw new WaironError(`name-taken: implementer "${f.component}" already declares a method "${newName}" on "${taken.id}", so "${methodName}" cannot follow the rename onto it.`);
    const retired = own.find((i) => i.methods.some((m) => (m.previousNames ?? []).includes(`${i.id}.${newName}`)));
    if (retired) throw new WaironError(`name-retired: implementer "${f.component}" lists "${newName}" in a previousNames of "${retired.id}" — the name is retired there. Unsetting that previousNames releases it.`);
    for (const contract of own) {
      for (const entry of contract.implements ?? []) {
        const conflicts = isLocal(contract, entry)
          ? !chain.has(entry) && declares(entry)
          : (extensionPointMethods(entry) ?? []).includes(methodName);
        if (conflicts) {
          throw new WaironError(`follow-conflict: implementer "${f.component}" also implements "${entry}", outside the chain of "${componentId}", which declares "${methodName}" too — one method cannot follow both abstractions.`);
        }
      }
    }
    const refusal = memberNameRefusal(newName, 'method', follower.subsystem, () => projectMethodCasing(contracts, { components: renamingComponents(componentId, contracts), method: methodName, to: newName }));
    if (refusal !== null) throw new WaironError(`invalid-name: ${refusal} (implementer "${f.component}", subsystem "${follower.subsystem}").`);
  }
  // Step 8.
  return followers;
}

/** The contracts of a component that declare a method or list it in omits: where a move of the name writes. */
function contractsMoving(componentId: string, methodName: string): InterfaceSpec[] {
  return loadInterfaceSpecs().filter((i) => i.component === componentId
    && (i.methods.some((m) => m.name === methodName) || (i.omits ?? []).some((o) => o.method === methodName)));
}

/**
 * core_orchestrator.moveContractMethod — move one method name on ONE
 * component's contracts and implementations, and nothing else: the contract's
 * method renamed with its former key appended to its rename trace (an omits
 * entry naming it renamed in place, its reason kept), and each implementation of
 * those contracts with the method renamed carrying narrative, sourcePath,
 * symbol, detail and intent, an implementation that named no symbol pinned to
 * the old name when its code exists. The move beneath renameMethod: the
 * component asked about and each implementer that follows it take the same one.
 */
export function moveContractMethod(componentId: string, methodName: string, newName: string, pinSymbol?: boolean): MethodMove {
  // Steps 1-4: each contract of the component that declares the method or lists it in omits.
  const owning = contractsMoving(componentId, methodName);
  const renamed: string[] = [];
  for (const contract of owning) {
    saveInterfaceSpec({
      ...contract,
      methods: contract.methods.map((m) => (m.name === methodName
        ? {
          ...m,
          name: newName,
          previousNames: traced(m.previousNames, `${contract.id}.${methodName}`),
          ...(m.params === undefined && m.signatureFrom === undefined
            ? { signature: renameInSignature(m.signature, methodName, newName) }
            : {}),
        }
        : m)),
      ...((contract.omits ?? []).some((o) => o.method === methodName)
        ? { omits: (contract.omits ?? []).map((o) => (o.method === methodName ? { ...o, method: newName } : o)) }
        : {}),
    });
    renamed.push(contract.id);
  }
  // Steps 5-9: and on the implementations of those contracts that realize it,
  // carrying narrative, sourcePath, symbol, detail and intent unchanged.
  const movingContracts = new Set(owning.map((i) => i.id));
  const abstraction = loadComponentSpec(componentId)?.abstract === true;
  let pinnedSymbol: string | undefined;
  for (const implementation of loadImplementationSpecs()) {
    if (!movingContracts.has(implementation.contract)) continue;
    // An abstraction's linkage-only implementation lists no entry: it gets one naming just the pinned symbol.
    if (pinsLinkageOnly(implementation, abstraction, methodName, pinSymbol)) {
      pinnedSymbol = methodName;
      saveImplementationSpec({ ...implementation, methods: [...implementation.methods, { name: newName, symbol: methodName, narrative: [] }] });
      renamed.push(implementation.id);
      continue;
    }
    if (!implementation.methods.some((m) => m.name === methodName)) continue;
    // An implementation that named no symbol needs one now — the function it
    // binds to still carries the old name — unless the caller declined the pin.
    const pin = shouldPinSymbol(implementation, methodName, pinSymbol);
    if (pin) pinnedSymbol = methodName;
    saveImplementationSpec({
      ...implementation,
      methods: implementation.methods.map((m) => (m.name === methodName
        ? { ...m, name: newName, ...(pin ? { symbol: methodName } : {}) }
        : m)),
    });
    renamed.push(implementation.id);
  }
  // Step 10: the next read sees the moved names.
  invalidateSpecCache();
  // Step 11.
  return { renamed, ...(pinnedSymbol ? { pinnedSymbol } : {}) };
}

/**
 * Rename a contract method and every reference to it in the bound tree. The
 * method moves on every interface of the component that declares it — its name,
 * and the name inside its signature — and on the implementations of those
 * contracts, carrying narrative, sourcePath, symbol, detail, intent and
 * findings unchanged; an implementation that declared no symbol is pinned to
 * the old name unless `pinSymbol` is false, so the function it already binds to
 * keeps binding. Renaming a method of an abstraction moves the same method on
 * every implementer of this project, directly or through a chain, all or
 * nothing. Before writing anything it refuses a component that does not
 * exist (spec-missing), one another project holds
 * (chained-spec), a new name outside the identifier grammar
 * (invalid-name), a method the component does not declare (method-missing), a
 * new name a moving contract already declares (name-taken), and what
 * planRenameCascade refuses.
 */
export function renameMethod(componentId: string, methodName: string, newName: string, pinSymbol?: boolean, dryRun?: boolean): MethodRename {
  // Steps 1–5: the component must exist and belong to the bound project itself —
  // refused with the boundary's one sentence: another project's, or missing.
  const component = writeTarget('component', componentId, 'sdd_rename_method', `sdd_rename_method ${localOf(componentId)} ${methodName} <new name>`, () => loadComponentSpec(componentId));
  // Steps 6–7: the identifier grammar and the target language's reserved
  // words (judged by the name as that language's code spells it), whatever
  // the casing — neither needs more than the component loaded.
  const refusal = memberNameRefusal(newName, 'method', component.subsystem, () => projectMethodCasing(loadInterfaceSpecs(), { components: renamingComponents(componentId, loadInterfaceSpecs()), method: methodName, to: newName }));
  if (refusal !== null) throw new WaironError(`invalid-name: ${refusal}.`);

  // Step 8: every contract — the project's own method names the casing is
  // judged by — the component's own, and the ones declaring the method.
  const everyInterface = loadInterfaceSpecs();
  const contracts = everyInterface.filter((i) => i.component === componentId);
  // Steps 9–10: the new name must be in the project's method casing — unless
  // the method is one an `alias::name` entry of the component's `implements`
  // declares, whose producer names it in its own language: then any
  // identifier, and IMPLEMENTS_MISMATCH judges it against the producer's. The
  // exemption is per method; a local abstraction's methods are this project's
  // own. The method being renamed does not vote under its old name, and its
  // new name votes only when the project's other methods hold no multi-word name.
  const dictated = dictatedMethod(componentId, methodName, everyInterface);
  const casing = projectMethodCasing(everyInterface, { components: renamingComponents(componentId, everyInterface), method: methodName, to: newName });
  if (dictated ? !IDENTIFIER.test(newName) : !methodNameFits(newName, casing)) {
    throw new WaironError(dictated
      ? `invalid-name: "${newName}" is not an identifier (a letter or underscore, then letters, digits or underscores).`
      : `invalid-name: "${newName}" is not an identifier in the project's method casing (${casing}).`);
  }
  const moving = contracts.filter((i) => i.methods.some((m) => m.name === methodName));
  // Steps 11–12: the component must declare the method…
  if (moving.length === 0) {
    throw new WaironError(`method-missing: no contract of "${componentId}" declares the method "${methodName}".`);
  }
  // Step 13: …and the new name must be free on every contract that moves.
  const taken = moving.filter((i) => i.methods.some((m) => m.name === newName)).map((i) => `"${i.id}"`);
  if (taken.length > 0) {
    throw new WaironError(`name-taken: ${taken.join(', ')} already declares a method under the name "${newName}".`);
  }
  // …and not retired there: a method listing `<contract>.<newName>` in its
  // rename trace holds the name.
  const retiredOn = moving.flatMap((i) => i.methods
    .filter((m) => (m.previousNames ?? []).includes(`${i.id}.${newName}`))
    .map((m) => `"${i.id}.${m.name}"`));
  if (retiredOn.length > 0) {
    throw new WaironError(
      `name-retired: ${retiredOn.join(', ')} lists "${newName}" in its previousNames — the name is retired on that contract. `
      + 'Unsetting that previousNames releases it.',
    );
  }

  // Step 11 (cascade): the implementers the rename follows onto, refused before any write when one cannot follow.
  const followers = planRenameCascade(componentId, methodName, newName);
  const movers = [componentId, ...followers.map((f) => f.component)];

  // Step 12: every implementation, for the realizations of those contracts.
  const implementations = loadImplementationSpecs();
  const everyContract = loadInterfaceSpecs();
  const declaring = (id: string): InterfaceSpec[] => everyContract.filter((i) => i.component === id && i.methods.some((m) => m.name === methodName));
  const realizing = (id: string): ImplementationSpec[] => {
    const ids = new Set(declaring(id).map((i) => i.id));
    const abstraction = loadComponentSpec(id)?.abstract === true;
    return implementations.filter((impl) => ids.has(impl.contract)
      && (impl.methods.some((m) => m.name === methodName) || pinsLinkageOnly(impl, abstraction, methodName, pinSymbol)));
  };
  // The contracts a move writes: the declaring ones and a Portal's that only lists the verb in omits.
  const written = (id: string): InterfaceSpec[] => everyContract.filter((i) => i.component === id
    && (i.methods.some((m) => m.name === methodName) || (i.omits ?? []).some((o) => o.method === methodName)));

  // Step 13: the move as the register and the lint allows are keyed by it: the
  // method on the contracts that declare it and the implementations that
  // realize it — the component's and each follower's — and `<component>.<method>`
  // wherever a unit names it. Refused before the first write when the register
  // cannot be rewritten precisely.
  const rename: IdentityRename = {
    methods: movers.map((id) => ({
      component: id,
      method: methodName,
      toComponent: id,
      toMethod: newName,
      specs: [...declaring(id).map((i) => i.id), ...realizing(id).map((impl) => impl.id)],
    })),
  };
  const registerEdits = projectConfigRepository.rekeyCarried(rename, true);

  // Step 14: inside a hosted request, every spec the rename would write — the
  // contracts and implementations it moves the method in, each follower's, and
  // every spec whose references it retargets — is judged against the request's
  // write reach before the first write; nothing is written on a refusal.
  const owners = new Set(movers);
  const methodRemap = (ref: string, position: RefPosition, owner?: string): string =>
    (position === 'method' && owner !== undefined && owners.has(owner) && ref === methodName ? newName : ref);
  const reachDir = ownSpecsDirs();
  assertSpecsInReach(
    [
      ...movers.flatMap((id) => [
        ...written(id).map((i) => ({ kind: 'interface', id: i.id })),
        ...realizing(id).map((impl) => ({ kind: 'implementation', id: impl.id })),
      ]),
      ...rewriteRefFields(reachDir, methodRemap, undefined, true),
      ...rekeyLintAllows(reachDir, rename, true),
    ],
    `renaming method "${componentId}.${methodName}"`,
    Array.isArray(registerEdits) && registerEdits.length > 0,
  );
  // Every contract and implementation the move saves must be writable where it lives (a part fetched from git is not),
  // asked before the first write so the refusal never lands after it.
  assertContractsWritable(movers.flatMap((id) => [
    ...written(id).map((i) => ({ kind: 'interface' as const, id: i.id })),
    ...realizing(id).map((impl) => ({ kind: 'implementation' as const, id: impl.id })),
  ]));
  const followed = followers.filter((f) => !f.omitted).map((f) => `${f.component}.${newName}`);
  const moved = movers.flatMap((id) => written(id));
  const publishedIn = [...new Set(movers.flatMap((id) => exportsPublishing(id, new Set(declaring(id).map((i) => i.id)))))].sort();

  // Steps 15-16: a dry run answers what the rename WOULD do — refused exactly
  // as the real one above — and writes nothing.
  if (dryRun) {
    const wouldPin = movers.some((id) => realizing(id).some((impl) => shouldPinSymbol(impl, methodName, pinSymbol)
      || pinsLinkageOnly(impl, loadComponentSpec(id)?.abstract === true, methodName, pinSymbol)));
    const wouldRewrite = [...rewriteRefFields(reachDir, methodRemap, undefined, true), ...rekeyLintAllows(reachDir, rename, true)];
    return {
      component: componentId,
      from: methodName,
      to: newName,
      renamed: movers.flatMap((id) => [...written(id).map((i) => i.id), ...realizing(id).map((impl) => impl.id)]),
      rewritten: [...new Set(wouldRewrite.map((spec) => spec.id))],
      mentions: collectMentions(reachDir, methodName, moved),
      ...(wouldPin ? { pinnedSymbol: methodName } : {}),
      carried: Array.isArray(registerEdits) ? registerEdits : [],
      publishedIn,
      followed,
      dryRun: true,
    };
  }

  // Steps 17–18: the method moves on the component and on every implementer
  // that follows it, the same move for each.
  const renamed: string[] = [];
  let pinnedSymbol: string | undefined;
  for (const id of movers) {
    const move = moveContractMethod(id, methodName, newName, pinSymbol);
    renamed.push(...move.renamed);
    if (move.pinnedSymbol) pinnedSymbol = move.pinnedSymbol;
  }

  // Step 19: the saves moved names the retargeting below must read.
  invalidateSpecCache();

  // Step 20: every reference to the method on the component and on each
  // follower, retargeted where it is named: a narrative call, register or
  // dispatch step, a dispatch-table binding, a lifecycle entrypoint and a
  // signatureFrom. The rewriter persists what it changes.
  const specsDir = ownSpecsDirs();
  const retargeted = rewriteRefFields(specsDir, methodRemap);
  // Still step 20: the lint allows naming it — a site on a spec it moved in, a
  // covered unit — follow as the register does.
  const allowsRekeyed = rekeyLintAllows(specsDir, rename);
  const rewritten = [...new Set([...retargeted, ...allowsRekeyed].map((spec) => spec.id))];

  // Step 21: what names the method and is left alone — and the export
  // entries publishing it, whose consumers see a member renamed.
  const mentions = collectMentions(specsDir, methodName, moved);

  // Step 22: the debt register, keyed by exactly the identity just moved.
  const carried = projectConfigRepository.rekeyCarried(rename);

  // Step 23: the report.
  return {
    component: componentId,
    from: methodName,
    to: newName,
    renamed,
    rewritten,
    mentions,
    ...(pinnedSymbol ? { pinnedSymbol } : {}),
    carried,
    publishedIn,
    followed,
  };
}

/**
 * The public names of the L1 and L0 export entries that publish a contract of
 * `componentId` among `contracts`: an entry narrowed to one of them, or one
 * exporting the component whole.
 */
function exportsPublishing(componentId: string, contracts: ReadonlySet<string>): string[] {
  const names = new Set<string>();
  const tables = [
    ...loadSubsystemSpecs().filter((s) => !s.id.includes('::')).map((s) => resolveSubsystemExports(s.id)),
    resolveProjectExports(),
  ];
  for (const table of tables) {
    for (const entry of table.entries) {
      if (entry.kind !== 'component' || entry.component !== componentId) continue;
      if (entry.interface !== undefined && !contracts.has(entry.interface)) continue;
      names.add(entry.publicName);
    }
  }
  return [...names].sort();
}

/**
 * A prose method's signature with the method's own name rewritten: the first
 * occurrence of `from` as a whole identifier, which is the name the signature
 * opens with. A signature that names it nowhere is left as it is — the method's
 * `name` is what the contract is read by.
 */
function renameInSignature(signature: string, from: string, to: string): string {
  return signature.replace(identifierPattern(from), to);
}

/**
 * The specs that still name `methodName` once the rename is written, every one
 * of them left exactly as it was: the specs whose prose carries the name (see
 * PROSE_FIELDS), and the moved contracts whose method keeps it as a gRPC wire
 * method — a rename never edits prose, and never changes a published wire name.
 */
function collectMentions(specsDir: string | readonly string[], methodName: string, moved: InterfaceSpec[]): string[] {
  const mentions = new Set<string>();
  for (const contract of moved) {
    const wireBound = contract.methods.some((m) => {
      const endpoint = m.endpoint;
      return endpoint?.transport === 'gRPC' && endpoint.method === methodName;
    });
    if (wireBound) mentions.add(contract.id);
  }

  // A method is mentioned as `<owner>.<method>` — its component's id or its
  // contract's id, then the name — never by the bare word: a method named
  // `find` or `post` is also ordinary English, and a bare match listed every
  // spec that said "find the file". A prose naming the method without its owner
  // is the writer's to find; the narrowest sound rule is the qualified form.
  const owners = [...new Set(moved.flatMap((contract) => [contract.component, contract.id]).filter((o): o is string => !!o))];
  const named = new RegExp(`(?<![A-Za-z0-9_])(?:${owners.map(escapeForPattern).join('|') || '(?!)'})\\.${escapeForPattern(methodName)}(?![A-Za-z0-9_])`);
  /** Whether any prose field this value nests names the method. */
  const namesMethod = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(namesMethod);
    if (!value || typeof value !== 'object') return false;
    return Object.entries(value as Record<string, unknown>).some(([key, nested]) => (typeof nested === 'string'
      ? PROSE_FIELDS.has(key) && named.test(nested)
      : namesMethod(nested)));
  };

  for (const file of specFilesIn(specsDir)) {
    let raw: any;
    try {
      raw = readYamlFile(file);
    } catch {
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    const kind = specKind(raw);
    if (!kind || !namesMethod(raw)) continue;
    mentions.add(kind === 'system' ? 'system' : String(raw.id));
  }
  return [...mentions];
}

/**
 * A method name matched as a whole identifier, so a name a longer word merely
 * contains is not a use of it. Escaped: the naming rule is checked by the
 * validator, not when a spec is read, so a name may still hold an operator.
 */
function identifierPattern(methodName: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_])${escapeForPattern(methodName)}(?![A-Za-z0-9_])`);
}

/** A text matched literally inside a regular expression. */
function escapeForPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// Type rename
//
// A type is named at every type position of the tree — params, returns,
// fields, signature types, a signatureFrom read as a type — and by an export
// entry's typeDef. A position is a type EXPRESSION (`list<Invoice>?`), so the
// rename respells the named members of the expression that name this type and
// leaves the rest of the text as written. A named member names the type when
// it RESOLVES to it from where it is written (type_ref_resolution.resolve: the
// referring spec's own subsystem first). A member matching several types with
// none in its own subsystem is ambiguous, and refuses the rename.
// ---------------------------------------------------------------------------

/**
 * The qualified id of the one type a resolution landed on, read from `owner`:
 * the types of a duplicate id share a local id, so the candidate of the
 * referrer's own subsystem settles which. Undefined unless it resolved.
 */
function resolvedTo(r: TypeRefResolution, owner: string | undefined): string | undefined {
  if (r.outcome !== 'resolved' || r.type === undefined) return undefined;
  const named = r.candidates.filter((c) => localOf(c) === r.type);
  return named.length <= 1 ? named[0] : named.find((c) => owner !== undefined && c.startsWith(`${owner}::`));
}

/** What renaming a type changed (type_rename). */
export interface TypeRename {
  /** The type's id before the rename, qualified by its owning subsystem when it has one. */
  from: string;
  /** The type's id after the rename, qualified the same way. */
  to: string;
  /** Ids of the other specs whose type positions, typeDef or lint allows naming the type were rewritten. */
  rewritten: string[];
  /** The export entries (L0 and L1) that exported the type without an `as`: the rename wrote `as: <old name>` on them. */
  keptPublicNames: string[];
  /** Export public names the rename did not keep because they are type vocabulary ignoring case: the entry now publishes the new id. Absent when none. */
  droppedPublicNames?: string[];
  /** Every public name a consumer reaches the type through: an exported type that is or embeds it (member `type`), an exported contract whose methods name one in their signature closure (those methods). */
  publishedIn: ExportUse[];
  /** Every edit the rename made to the debt register: an entry anchored on the type. */
  carried: CarriedRekey[];
  /** Every reference respelled (or, in a dry run, that would be) although another type carries that name and sits at least as close to where it is written. Absent when none. */
  shadowed?: TypeRefSite[];
  /** True when this report is a dry run: nothing was written. */
  dryRun?: boolean;
}

/** An id respelled in the style a written reference spelled the old one: snake id, PascalCase, camelCase or kebab-case. */
function respellLike(written: string, oldId: string, newId: string): string {
  const words = (id: string): string[] => id.split(/[_-]+/).filter(Boolean);
  const pascal = (id: string): string => words(id).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('');
  const camel = (id: string): string => { const p = pascal(id); return p.charAt(0).toLowerCase() + p.slice(1); };
  const kebab = (id: string): string => words(id).join('-');
  if (written === oldId) return newId;
  if (written === pascal(oldId)) return pascal(newId);
  if (written === camel(oldId)) return camel(newId);
  if (written === kebab(oldId)) return kebab(newId);
  if (written.includes('-')) return kebab(newId);
  return /^[A-Z]/.test(written) ? pascal(newId) : newId;
}

/**
 * Rename a type and every reference to it in the bound tree (core_orchestrator.renameType).
 * The type moves to the new id under the same owner, its old id appended to
 * its rename trace; every type position naming it is respelled, and an export
 * entry's typeDef — one that stated no `as` first keeping its public name.
 * Before writing anything it refuses a type that does not exist
 * (spec-missing), one in another project (chained-spec), a new id outside the
 * id grammar (invalid-id), and a new id another type of the same owner holds
 * or retired (id-taken, id-retired).
 */
/** The local id of a possibly qualified id: what a session at the owning project's root names it by. */
function localOf(id: string): string {
  return id.includes('::') ? id.slice(id.lastIndexOf('::') + 2) : id;
}

/**
 * The spec a rename or move writes, or the boundary's one refusal
 * (core_orchestrator.crossProjectWriteRefusal): asked BEFORE the spec is read,
 * so another project's spec — named through its alias, its key, or a bare id
 * only a member holds — is refused as living in another project, naming which
 * one and the call to make there, and an id no project holds as missing. A
 * spec read under a qualified key the boundary let through is still never
 * written across. `keyOf` answers the stored key.
 */
function writeTarget<T>(kind: WritableSpecKind, id: string, tool: string, call: string, read: () => T | null, keyOf?: (spec: T) => string): T {
  const refusal = crossProjectWriteRefusal([{ kind, id }], tool, call, true);
  if (refusal !== undefined) throw new WaironError(refusal);
  const spec = read();
  if (spec === null) throw new WaironError(missingSpecSentence(kind, id));
  const key = keyOf ? keyOf(spec) : id;
  if (key.includes('::')) throw new WaironError(foreignSpecRefusal(key, call));
  return spec;
}

export function renameType(typeId: string, newId: string, dryRun?: boolean, allowShadowed?: boolean): TypeRename {
  // Steps 1–3: the type must exist. A subsystem-qualified id names the type within its owner.
  const keptTypes = loadTypeSpecs();
  // The second half of a duplicate id (the model lists leave it out) takes part in every resolution below.
  const duplicates = loadDuplicateTypeSpecs();
  const all = [...keptTypes, ...duplicates.map((d) => d.spec).filter((d) => !keptTypes.some((k) => qualifiedTypeId(k) === qualifiedTypeId(d)))];
  const cut = typeId.lastIndexOf('::');
  const qualifier = cut >= 0 ? typeId.slice(0, cut) : undefined;
  const ownSubsystem = qualifier !== undefined && loadSubsystemSpecs().some((s) => s.id === qualifier);
  // Steps 4–5: …and belong to the bound project itself — an alias:: prefix names another project.
  // Refused with the boundary's one sentence when another project holds it or none does.
  const call = `sdd_rename_type ${localOf(typeId)} <new id>`;
  if (qualifier !== undefined && !ownSubsystem) {
    throw new WaironError(crossProjectWriteRefusal([{ kind: 'type', id: typeId }], 'sdd_rename_type', call, true) ?? foreignSpecRefusal(typeId, call));
  }
  const type: TypeSpec = writeTarget<TypeSpec>('type', typeId, 'sdd_rename_type', call, () => (qualifier !== undefined
    ? all.find((t) => t.id === typeId.slice(cut + 2) && t.subsystem === qualifier) ?? null
    : loadTypeSpec(typeId)), (t) => t.id);
  const oldId = type.id;
  const typeQualified = qualifiedTypeId(type);
  // Whether this is the second half of a duplicate id, and the file it lives in.
  const duplicateFile = duplicates.find((d) => qualifiedTypeId(d.spec) === typeQualified && !keptTypes.some((k) => qualifiedTypeId(k) === typeQualified))?.file;
  // Steps 6–7: the new id must be a plain lowercase identifier.
  if (!SpecIdSchema.safeParse(newId).success) {
    throw new WaironError(`invalid-id: "${newId}" is not a lowercase identifier with no namespace separator.`);
  }
  if (isTypeVocabulary(newId)) {
    throw new WaironError(`shadowed-by-vocabulary: "${newId}" is type vocabulary (ignoring case), so no bare reference could name a type with that id. Pick another id.`);
  }
  // Steps 8–10: no type of the same owner may hold or have retired the new id.
  const sameOwner = (t: TypeSpec): boolean => (t.subsystem ?? '') === (type.subsystem ?? '');
  if (all.some((t) => qualifiedTypeId(t) !== typeQualified && t.id === newId && sameOwner(t))) {
    throw new WaironError(`id-taken: another type of ${type.subsystem ? `"${type.subsystem}"` : 'the system'} already has the id "${newId}".`);
  }
  refuseRetiredIds([{ kind: 'type', id: qualifiedTypeId({ id: newId, subsystem: type.subsystem }) }]);

  // Step 11: the move as the register and the lint allows key it, proven
  // rewritable before the first write.
  const rename: IdentityRename = { specs: [{ from: oldId, to: newId }] };
  const registerEdits = projectConfigRepository.rekeyCarried(rename, true);

  // Step 12: every type position naming the type, respelled.
  const components = new Map(loadComponentSpecs().map((c) => [c.id, c.subsystem]));
  /** The ambiguous and the shadowed sites over the renamed type, found by the probing walk. */
  const ambiguous: TypeRefSite[] = [];
  const shadowedSites: TypeRefSite[] = [];
  let probing = false;
  /** Where the walk is: the spec, its file (relative to the project root) and the position being read. */
  const cur = { spec: '', file: '', position: '' };
  const record = (list: TypeRefSite[], site: TypeRefSite): void => {
    if (!list.some((s) => s.file === site.file && s.position === site.position && s.token === site.token)) list.push(site);
  };
  /** Whether a written named member, in a spec owned by `owner`, resolves to the renamed type (type_ref_resolution.resolve). */
  const namesType = (token: string, owner: string | undefined): boolean => {
    const r = resolveTypeRef(token, owner, all);
    if (r.outcome === 'ambiguous' && r.candidates.includes(typeQualified)) {
      if (probing) record(ambiguous, { spec: cur.spec, file: cur.file, position: cur.position, token, boundTo: r.candidates[0], candidates: r.candidates });
      return false;
    }
    const names = resolvedTo(r, owner) === typeQualified;
    if (names && probing && r.shadowedBy !== undefined) {
      record(shadowedSites, { spec: cur.spec, file: cur.file, position: cur.position, token, boundTo: typeQualified, shadowedBy: r.shadowedBy });
    }
    return names;
  };
  const respellText = (text: unknown, owner: string | undefined): unknown => {
    if (typeof text !== 'string') return text;
    return text.replace(/[A-Za-z_][A-Za-z0-9_-]*(?:(?:::|\.)[A-Za-z_][A-Za-z0-9_-]*)*/g, (token) => {
      if (!namesType(token, owner)) return token;
      const parts = token.split(/(::|\.)/);
      parts[parts.length - 1] = respellLike(parts[parts.length - 1], oldId, newId);
      return parts.join('');
    });
  };
  const specsDir = ownSpecsDirs();
  const derivesName = (entry: any, owner?: string): boolean => entry.interface === undefined && entry.component === undefined
    && typeof entry.typeDef === 'string' && namesType(entry.typeDef, owner);
  /** Respell one spec's type positions in place; answers whether any changed. */
  const respellSpec = (raw: any): boolean => {
    const kind = specKind(raw);
    const before = JSON.stringify(raw);
    const at = (holder: any, key: string, owner: string | undefined): void => {
      if (holder && typeof holder[key] === 'string') holder[key] = respellText(holder[key], owner);
    };
    const methodPositions = (method: any, owner: string | undefined, sourced: boolean): void => {
      if (!method || typeof method !== 'object') return;
      for (const p of Array.isArray(method.params) ? method.params : []) { cur.position = `method ${method.name} param ${p?.name}`; at(p, 'type', owner); }
      cur.position = `method ${method.name} returns`;
      at(method, 'returns', owner);
      cur.position = `method ${method.name} signatureFrom`;
      if (sourced && typeof method.signatureFrom === 'string' && namesType(method.signatureFrom, owner)) at(method, 'signatureFrom', owner);
      cur.position = `method ${method.name} signature`;
      // A stored text derives from params; a prose text names its result after the parameter list.
      if (typeof method.signature === 'string') {
        if (Array.isArray(method.params)) method.signature = deriveMethodSignature(method) ?? method.signature;
        else {
          const close = method.signature.lastIndexOf(')');
          if (close >= 0) method.signature = method.signature.slice(0, close + 1) + respellText(method.signature.slice(close + 1), owner);
        }
      }
    };
    if (kind === 'interface') {
      const owner = components.get(String(raw.component));
      for (const m of Array.isArray(raw.methods) ? raw.methods : []) methodPositions(m, owner, true);
    } else if (kind === 'type') {
      const owner = typeof raw.subsystem === 'string' ? raw.subsystem : undefined;
      for (const f of Array.isArray(raw.fields) ? raw.fields : []) {
        cur.position = `field ${f?.name}`;
        at(f, 'type', owner);
        if (typeof f?.references === 'string') {
          const [head, ...rest] = f.references.split('.');
          if (namesType(head, owner)) f.references = [respellText(head, owner), ...rest].join('.');
        }
      }
      for (const p of Array.isArray(raw.params) ? raw.params : []) { cur.position = `signature param ${p?.name}`; at(p, 'type', owner); }
      cur.position = 'signature returns';
      at(raw, 'returns', owner);
      cur.position = 'linkedEntity';
      if (typeof raw.linkedEntity === 'string' && namesType(raw.linkedEntity, owner)) at(raw, 'linkedEntity', owner);
      for (const m of Array.isArray(raw.methods) ? raw.methods : []) methodPositions(m, owner, false);
    } else if (kind === 'component') {
      // Each setting's type (settings[].type), a type position read from the component's subsystem.
      const owner = typeof raw.subsystem === 'string' ? raw.subsystem : undefined;
      for (const s of Array.isArray(raw.settings) ? raw.settings : []) { cur.position = `setting ${s?.name}`; at(s, 'type', owner); }
    } else if (kind === 'subsystem' || kind === 'system') {
      const owner = kind === 'subsystem' ? String(raw.id) : undefined;
      for (const e of Array.isArray(raw.publicInterfaces) ? raw.publicInterfaces : []) {
        cur.position = `export entry ${e?.as ?? String(e?.typeDef ?? '').split('::').pop()}`;
        if (e && typeof e.typeDef === 'string' && namesType(e.typeDef, owner)) at(e, 'typeDef', owner);
      }
    }
    return JSON.stringify(raw) !== before;
  };
  /** The specs whose type positions name the type; `dryRun` writes nothing. The type's own file is the move's. */
  const respellAll = (dryRun: boolean): RewrittenSpec[] => {
    const out: RewrittenSpec[] = [];
    for (const file of specFilesIn(specsDir)) {
      let raw: any;
      try {
        raw = readYamlFile(file);
      } catch {
        continue;
      }
      const kind = raw && typeof raw === 'object' ? specKind(raw) : undefined;
      if (kind) {
        cur.spec = kind === 'system' ? 'system' : String(raw.id);
        cur.file = path.relative(getProjectRoot(), file).split(path.sep).join('/');
      }
      if (!kind || !respellSpec(raw)) continue;
      if (!dryRun) writeYamlFile(file, raw);
      out.push({ kind, id: kind === 'system' ? 'system' : String(raw.id) });
    }
    return out;
  };
  // Steps 15–17: no site may be ambiguous over the renamed type, and a shadowed one
  // needs the caller's say. Walk every type position the rewrite visits, without
  // writing, before anything else.
  probing = true;
  respellAll(true);
  probing = false;
  if (ambiguous.length > 0) {
    throw new WaironError(`ambiguous-ref: ${ambiguous.length} references match several types including ${typeQualified}: ${ambiguous.map((s) => `${s.file} ${s.position}: "${s.token}" matches ${(s.candidates ?? []).join(', ')}`).join(', ')} — qualify each as subsystem::name first`);
  }
  if (shadowedSites.length > 0 && !allowShadowed && !dryRun) {
    throw new WaironError(`shadowed-ref: ${shadowedSites.length} references bind to ${typeQualified} while another type carries that name: ${shadowedSites.map((s) => `${s.file} ${s.position}: "${s.token}" binds to ${s.boundTo} while ${s.shadowedBy} carries that name`).join(', ')} — write which type is meant (the type's id, or subsystem::name) in those specs, or pass allowShadowed: true to rename anyway and respell them`);
  }
  const shadowedReport = shadowedSites.length > 0 ? { shadowed: shadowedSites } : {};
  // Inside a hosted request, every spec the rename would write is judged
  // against the request's write reach before the first write.
  const keptDry = keepPublicNames(specsDir, derivesName, true, isTypeVocabulary);
  const wouldRewrite = [...keptDry.specs, ...respellAll(true), ...rekeyLintAllows(specsDir, rename, true)];
  assertSpecsInReach(
    [{ kind: 'type', id: oldId }, ...wouldRewrite],
    `renaming type "${typeId}"`,
    Array.isArray(registerEdits) && registerEdits.length > 0,
  );
  // Where a consumer reaches the type, read before anything moves: every
  // exported type that is or embeds it, and every exported contract whose
  // methods name one in their signature closure.
  const publishedIn = publishedCarriers(type);
  // A dry run stops here, refused exactly as the real rename above.
  if (dryRun) {
    return {
      from: qualifiedTypeId(type),
      to: qualifiedTypeId({ id: newId, subsystem: type.subsystem }),
      rewritten: [...new Set(wouldRewrite.filter((spec) => !(spec.kind === 'type' && spec.id === oldId)).map((spec) => spec.id))],
      keptPublicNames: keptDry.names,
      ...(keptDry.dropped.length > 0 ? { droppedPublicNames: keptDry.dropped } : {}),
      publishedIn,
      carried: Array.isArray(registerEdits) ? registerEdits : [],
      ...shadowedReport,
      dryRun: true,
    };
  }
  // The published names first, then the positions; traces are never touched.
  const kept = keepPublicNames(specsDir, derivesName, false, isTypeVocabulary);
  const respelled = respellAll(false);
  const allowsRekeyed = rekeyLintAllows(specsDir, rename);
  const rewritten = [...new Set([...kept.specs, ...respelled, ...allowsRekeyed]
    .filter((spec) => !(spec.kind === 'type' && spec.id === oldId))
    .map((spec) => spec.id))];

  // Step 13: the rewrite changed files outside the save paths.
  invalidateSpecCache();
  // Step 14: the type, as the rewrite left it, under its new id and the same owner.
  const moved = (duplicateFile !== undefined ? loadDuplicateTypeSpecs().find((d) => qualifiedTypeId(d.spec) === typeQualified)?.spec : undefined)
    ?? loadTypeSpecs().find((t) => t.id === oldId && (t.subsystem ?? '') === (type.subsystem ?? '')) ?? type;
  saveSpec('type', { ...moved, id: newId, previousIds: traced(moved.previousIds, oldId) } as TypeSpec);
  invalidateSpecCache();
  // Step 15: the file it left behind.
  removeSpecFile(duplicateFile ?? typeFileOf(oldId, type), oldId);
  if (duplicateFile === undefined && loadTypeSpecs().some((t) => t.id === oldId && (t.subsystem ?? '') === (type.subsystem ?? ''))) deleteSpec('type', oldId);
  invalidateSpecCache();
  // Step 16: the debt register, keyed by the move.
  const carried = projectConfigRepository.rekeyCarried(rename);
  // Step 17.
  return {
    from: qualifiedTypeId(type),
    to: qualifiedTypeId({ id: newId, subsystem: type.subsystem }),
    rewritten,
    keptPublicNames: kept.names,
    ...(kept.dropped.length > 0 ? { droppedPublicNames: kept.dropped } : {}),
    publishedIn,
    carried,
    ...shadowedReport,
  };
}

/** What renaming a field of a type changed (field_rename). */
export interface FieldRename {
  /** The type whose field moved, qualified by its owning subsystem when it has one. */
  type: string;
  /** The field's name before the rename. */
  from: string;
  /** The field's name after the rename. */
  to: string;
  /** Ids of the other specs whose references to the field were respelled. */
  rewritten: string[];
  /**
   * Ids of the specs whose prose still names the old field: the renamed type,
   * and the specs that reach a type carrying it (see fieldMentions). Nothing
   * here was rewritten — a rename never edits prose.
   */
  mentions: string[];
  /**
   * Every public name a consumer reaches the field through, with the members
   * carrying it: an exported type that is, or embeds, the renamed type (member
   * `type`), and an exported contract whose methods name such a type.
   */
  publishedIn: ExportUse[];
  /** True when this report is a dry run: nothing was written. */
  dryRun?: boolean;
  /** The consumers whose specs reach a member of publishedIn: the ones whose code reading the old name breaks. Filled by the caller that read them. */
  breaks?: ExternalConsumer[];
}

/**
 * Rename a field of a type and every reference to it in the bound tree
 * (core_orchestrator.renameField). The field keeps its place, type and
 * description under the new name, its old name appended to its rename trace
 * (previousNames — `formerly` in the design export); every foreign key
 * `references: <type>.<field>` naming it is respelled. Traces and prose are
 * never rewritten. Refuses before any write: a type that does not exist
 * (spec-missing), one in another project (chained-spec), a field it does not
 * declare (field-missing), a new name that is not an identifier
 * (invalid-name), and a name another field holds or retired (name-taken,
 * name-retired).
 */
export function renameField(typeId: string, field: string, newName: string, dryRun?: boolean): FieldRename {
  // Steps 1-2: the type, resolved as renameType resolves it.
  const all = loadTypeSpecs();
  const cut = typeId.lastIndexOf('::');
  const qualifier = cut >= 0 ? typeId.slice(0, cut) : undefined;
  const ownSubsystem = qualifier !== undefined && loadSubsystemSpecs().some((s) => s.id === qualifier);
  // Refused with the boundary's one sentence when another project holds it or none does.
  const call = `sdd_rename_field ${localOf(typeId)} ${field} <new name>`;
  if (qualifier !== undefined && !ownSubsystem) {
    throw new WaironError(crossProjectWriteRefusal([{ kind: 'type', id: typeId }], 'sdd_rename_field', call, true) ?? foreignSpecRefusal(typeId, call));
  }
  const type: TypeSpec = writeTarget<TypeSpec>('type', typeId, 'sdd_rename_field', call, () => (qualifier !== undefined
    ? all.find((t) => t.id === typeId.slice(cut + 2) && t.subsystem === qualifier) ?? null
    : loadTypeSpec(typeId)), (t) => t.id);
  // Step 3: the field, the new name, and the names the type holds or retired.
  const fields = type.fields ?? [];
  const moving = fields.find((f) => f.name === field);
  if (!moving) {
    throw new WaironError(`field-missing: type "${type.id}" declares no field "${field}"${fields.length ? ` (it declares ${fields.map((f) => f.name).join(', ')})` : ''}.`);
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(newName)) {
    throw new WaironError(`invalid-name: "${newName}" is not an identifier (a letter or underscore, then letters, digits or underscores).`);
  }
  const fieldRefusal = memberNameRefusal(newName, 'field', type.subsystem);
  if (fieldRefusal !== null) throw new WaironError(`invalid-name: ${fieldRefusal}.`);
  const taken = fields.find((f) => f !== moving && f.name === newName);
  if (taken) throw new WaironError(`name-taken: type "${type.id}" already has a field "${newName}".`);
  // Its own trace included, as for a parameter and a method.
  const retired = fields.find((f) => (f.previousNames ?? []).includes(newName));
  if (retired) {
    const own = retired === moving ? '; a field renamed back to a name it had would list its own name in its trace' : '';
    throw new WaironError(`name-retired: field "${retired.name}" of type "${type.id}" lists "${newName}" in its previousNames — the name is retired on this type${own}. Unsetting that previousNames releases it.`);
  }
  if (newName === field) return { type: qualifiedTypeId(type), from: field, to: newName, rewritten: [], mentions: [], publishedIn: [], ...(dryRun ? { dryRun: true } : {}) };

  // Step 4: every foreign key naming the field, collected without writing.
  const typeQualified = qualifiedTypeId(type);
  /** Whether a `references` value names this type's moving field. */
  const namesField = (ref: unknown, owner: string | undefined): boolean => {
    if (typeof ref !== 'string') return false;
    const dot = ref.lastIndexOf('.');
    if (dot <= 0 || ref.slice(dot + 1) !== field) return false;
    const head = ref.slice(0, dot);
    return resolvedTo(resolveTypeRef(head, owner, all), owner) === typeQualified;
  };
  const specsDir = ownSpecsDirs();
  const respell = (dryRun: boolean): RewrittenSpec[] => {
    const out: RewrittenSpec[] = [];
    for (const file of specFilesIn(specsDir)) {
      let raw: any;
      try {
        raw = readYamlFile(file);
      } catch {
        continue;
      }
      if (!raw || typeof raw !== 'object' || specKind(raw) !== 'type') continue;
      // The type's own self-references move with it below.
      if (raw.id === type.id && (raw.subsystem ?? '') === (type.subsystem ?? '')) continue;
      const owner = typeof raw.subsystem === 'string' ? raw.subsystem : undefined;
      let changed = false;
      for (const f of Array.isArray(raw.fields) ? raw.fields : []) {
        if (!namesField(f?.references, owner)) continue;
        f.references = `${f.references.slice(0, f.references.lastIndexOf('.'))}.${newName}`;
        changed = true;
      }
      if (!changed) continue;
      if (!dryRun) writeYamlFile(file, raw);
      out.push({ kind: 'type', id: String(raw.id) });
    }
    return out;
  };
  // Findings keyed on the field follow it as a method's do: a lint allow on the type at the field,
  // a covered unit `<type>.<field>`, and the debt-register entries keyed the same way.
  const rename: IdentityRename = { methods: [{ component: type.id, method: field, toComponent: type.id, toMethod: newName, specs: [type.id] }] };
  const registerEdits = projectConfigRepository.rekeyCarried(rename, true);
  const wouldRespell = [...respell(true), ...rekeyLintAllows(specsDir, rename, true)];
  assertSpecsInReach([{ kind: 'type', id: type.id }, ...wouldRespell], `renaming field "${field}" of type "${typeId}"`, Array.isArray(registerEdits) && registerEdits.length > 0);
  // Where a consumer reaches the field: every export carrying the type.
  const publishedIn = publishedCarriers(type);
  // Step 6: the prose still naming the old field, left alone.
  const mentions = fieldMentions(specsDir, type, field);
  // A dry run stops here, refused exactly as the real rename above.
  if (dryRun) {
    return { type: qualifiedTypeId(type), from: field, to: newName, rewritten: [...new Set(wouldRespell.filter((spec) => spec.id !== type.id).map((spec) => spec.id))], mentions, publishedIn, dryRun: true };
  }
  // Step 9: the references.
  const respelled = respell(false);
  const allowsRekeyed = rekeyLintAllows(specsDir, rename);
  const rewritten = [...new Set([...respelled, ...allowsRekeyed].filter((spec) => spec.id !== type.id).map((spec) => spec.id))];
  invalidateSpecCache();
  // Step 10: the field under its new name, its old one traced; a self-reference moves with it.
  const stored = loadTypeSpecs().find((t) => t.id === type.id && (t.subsystem ?? '') === (type.subsystem ?? '')) ?? type;
  const renamed = (stored.fields ?? []).map((f) => {
    const self = namesField(f.references, type.subsystem)
      ? { references: `${f.references!.slice(0, f.references!.lastIndexOf('.'))}.${newName}` }
      : {};
    return f.name === field
      ? { ...f, ...self, name: newName, previousNames: [...(f.previousNames ?? []), field] }
      : { ...f, ...self };
  });
  // A kinded type's discriminator names a field: renaming that field renames it too.
  saveSpec('type', { ...stored, fields: renamed, ...(stored.discriminator === field ? { discriminator: newName } : {}) } as TypeSpec);
  invalidateSpecCache();
  // The debt register, keyed by the move.
  projectConfigRepository.rekeyCarried(rename);
  // Step 11.
  return { type: qualifiedTypeId(type), from: field, to: newName, rewritten, mentions, publishedIn };
}

/**
 * Step 6 of renameField: the specs whose prose still names `field` as a whole
 * identifier, among those that have the type in view — the type itself, a
 * spec naming a type carrying the field (by id, name or symbol), a contract
 * naming one in a param or returns, and an implementation of such a contract.
 * A field name is often an ordinary word ("kind", "id"), so a spec that never
 * reaches the type is not reported for it. Nothing is rewritten.
 */
function fieldMentions(specsDir: string | readonly string[], type: TypeSpec, field: string): string[] {
  const carrying = carryingTypes(type);
  const named = identifierPattern(field);
  const typeWords = [...new Set(carrying.flatMap((t) => [t.id, t.id.split('::').pop()!, t.name, t.symbol]
    .filter((w): w is string => typeof w === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(w))))]
    .map((w) => identifierPattern(w));
  const refsCarrying = (exprs: string[]): boolean => exprs.some((expr) => extractTypeIdentifiers(expr).some((token) => carrying.some((t) => typeMatchesRef(t, token))));
  const contracts = new Set(loadInterfaceSpecs().filter((i) => i.methods.some((m) => refsCarrying(methodTypeRefs(m)))).map((i) => i.id));
  /** Whether a prose field this value nests passes `test`. */
  const inProse = (value: unknown, test: (text: string) => boolean): boolean => {
    if (Array.isArray(value)) return value.some((v) => inProse(v, test));
    if (!value || typeof value !== 'object') return false;
    return Object.entries(value as Record<string, unknown>).some(([key, nested]) => (typeof nested === 'string'
      ? PROSE_FIELDS.has(key) && test(nested)
      : inProse(nested, test)));
  };
  /** Whether any string this value nests names one of the carrying types. */
  const namesType = (value: unknown): boolean => {
    if (typeof value === 'string') return typeWords.some((w) => w.test(value));
    if (Array.isArray(value)) return value.some(namesType);
    return !!value && typeof value === 'object' && Object.values(value as Record<string, unknown>).some(namesType);
  };
  const mentions = new Set<string>();
  for (const file of specFilesIn(specsDir)) {
    let raw: any;
    try {
      raw = readYamlFile(file);
    } catch {
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    const kind = specKind(raw);
    if (!kind || !inProse(raw, (text) => named.test(text))) continue;
    const own = kind === 'type' && raw.id === type.id && (raw.subsystem ?? '') === (type.subsystem ?? '');
    const inView = own
      || (kind === 'interface' && contracts.has(String(raw.id)))
      || (kind === 'implementation' && contracts.has(String(raw.contract)))
      || namesType(raw);
    if (inView) mentions.add(kind === 'system' ? 'system' : String(raw.id));
  }
  return [...mentions].sort();
}

/** The types that carry `type`'s fields: the type and every type whose fields, params or returns name a carrying type, transitively. */
function carryingTypes(type: TypeSpec): TypeSpec[] {
  const all = loadTypeSpecs();
  const carrying: TypeSpec[] = [type];
  const names = (exprs: string[]): boolean => exprs.some((expr) => extractTypeIdentifiers(expr).some((token) => carrying.some((t) => typeMatchesRef(t, token))));
  for (let grew = true; grew;) {
    grew = false;
    for (const t of all) {
      if (carrying.includes(t)) continue;
      const exprs = [...(t.fields ?? []).map((x) => x.type), ...(t.params ?? []).map((p) => p.type), ...(t.returns ? [t.returns] : [])];
      if (!names(exprs)) continue;
      carrying.push(t);
      grew = true;
    }
  }
  return carrying;
}

/**
 * Every public name of the bound project's L1 and L0 export tables a consumer
 * reaches a type through, with the members carrying it: the type and every type
 * embedding it (a field, param or returns naming a carrying type, transitively)
 * exported as a type (member `type`), and every exported contract whose
 * methods name a carrying type in a param or returns (those methods).
 */
function publishedCarriers(type: TypeSpec): ExportUse[] {
  const carrying = carryingTypes(type);
  const names = (exprs: string[]): boolean => exprs.some((expr) => extractTypeIdentifiers(expr).some((token) => carrying.some((t) => typeMatchesRef(t, token))));
  const carries = (typeDef: string): boolean => carrying.some((t) => t.id === typeDef || qualifiedTypeId(t) === typeDef || typeMatchesRef(t, typeDef));
  const contracts = loadInterfaceSpecs();
  const out = new Map<string, ExportUse>();
  const add = (publicName: string, kind: ExportUse['kind'], members: string[], formerNames: string[] = [], formerMembers: Record<string, string[]> = {}): void => {
    const held = out.get(publicName);
    out.set(publicName, mergeUses([...(held ? [held] : []), {
      publicName, kind, members: [...new Set(members)].sort(),
      ...(formerNames.length ? { formerNames } : {}), ...(Object.keys(formerMembers).length ? { formerMembers } : {}),
    }])[0]);
  };
  const tables = [
    ...loadSubsystemSpecs().filter((sub) => !sub.id.includes('::')).map((sub) => resolveSubsystemExports(sub.id)),
    resolveProjectExports(),
  ];
  for (const table of tables) {
    for (const entry of table.entries) {
      if (entry.kind === 'type') {
        if (entry.typeDef === undefined || !carries(entry.typeDef)) continue;
        // A type exported under the name its id gives carries its rename trace: a consumer still writing a former id breaks too.
        const def = carrying.find((t) => t.id === entry.typeDef || qualifiedTypeId(t) === entry.typeDef || typeMatchesRef(t, entry.typeDef!));
        const formerNames = def && entry.publicName === def.id.split('::').pop() ? formerOf(def.previousIds) : [];
        add(entry.publicName, 'type', ['type'], formerNames);
        continue;
      }
      if (entry.kind !== 'component' || entry.component === undefined) continue;
      const declaring = contracts.filter((i) => i.component === entry.component && (entry.interface === undefined || i.id === entry.interface));
      for (const use of publishingUses(entry.component, declaring, (m) => names(methodTypeRefs(m)))) {
        if (use.publicName === entry.publicName) add(entry.publicName, entry.kind, use.members, use.formerNames, use.formerMembers);
      }
    }
  }
  return mergeUses([...out.values()]);
}

/** What renaming a parameter of a contract method changed (param_rename). */
export interface ParamRename {
  /** The component whose contract method's parameter moved. */
  component: string;
  /** The contract method the parameter belongs to. */
  method: string;
  /** The parameter's name before the rename. */
  from: string;
  /** The parameter's name after it. */
  to: string;
  /** Ids of the interfaces the parameter was renamed in. */
  movedIn: string[];
  /** The endpoint path placeholders respelled, `<interface>.<method>: {old} -> {new}` — the method's own bindings and every follower's that takes its signature through signatureFrom. */
  rewritten: string[];
  /** The public names of the export entries (L0 and L1) carrying the method — its own contract's, and every follower's that takes its signature. */
  publishedIn: string[];
  /** publishedIn method-granular: each public name with the verbs a consumer calls the method by there, their former names carried. */
  published?: ExportUse[];
  /** The method asked for, `<component>.<method>`, when it forwards its signature and the rename was made on its source. */
  routedFrom?: string;
  /** True when this report is a dry run: nothing was written. */
  dryRun?: boolean;
  /** The consumers whose specs call the method on one of publishedIn: the ones that must follow. Filled by the caller that read them. */
  breaks?: ExternalConsumer[];
  /**
   * The implementer methods the parameter rename followed onto, each
   * `<component>.<method>`: an implementer of this project, directly or through a
   * chain of abstractions, whose method held the parameter under the old name at
   * the same position. Empty when nothing implements the component. A dry run
   * names them too; another project's implementers are never written and are
   * named by breaks.
   */
  followed: string[];
  /**
   * The code that keeps the old name until someone edits it (the next validate reports
   * PARAM_NAME_MISMATCH there), `<file>: <symbol>` for each realizing function of each method the
   * parameter moved on, an abstraction's declaration included. Read from the implementations' recorded
   * sourcePath and symbol; the code is never read or written. Absent when none names a file.
   */
  codeToRename?: string[];
}

/**
 * Rename a parameter of a contract method (core_orchestrator.renameParam). The
 * parameter moves on every interface of the component that declares the
 * method, keeping its place, type, description and optionality, its old name
 * appended to its rename trace (previousNames — `formerly` in the design
 * export); the writer re-derives each signature from the params, and an HTTP
 * path placeholder `{old}` on the method's own binding is respelled. Prose is
 * never rewritten. Refuses before any write: spec-missing,
 * chained-spec, method-missing, param-missing, invalid-name, name-taken
 * and name-retired.
 */
export function renameParam(componentId: string, methodName: string, param: string, newName: string, dryRun?: boolean): ParamRename {
  // Steps 1-2: the component, in this project — refused with the boundary's one
  // sentence when it is another project's or missing.
  const component = writeTarget('component', componentId, 'sdd_rename_param', `sdd_rename_param ${localOf(componentId)} ${methodName} ${param} <new name>`, () => loadComponentSpec(componentId));
  // Step 3: the contracts that declare the method.
  const contracts = loadInterfaceSpecs().filter((i) => i.component === componentId);
  const moving = contracts.filter((i) => i.methods.some((m) => m.name === methodName));
  // Step 4: every guard, before any write.
  if (moving.length === 0) throw new WaironError(`method-missing: no contract of "${componentId}" declares the method "${methodName}".`);
  // Steps 4-6: a method forwarding its signature from one of this project's
  // own contract methods (a Portal verb) is renamed at that source, and the
  // rename reaches it through its signatureFrom.
  const forwarded = forwardedSource(moving, methodName, param);
  if (forwarded !== null) {
    return { ...renameParam(forwarded.component, forwarded.method, param, newName, dryRun), routedFrom: `${componentId}.${methodName}` };
  }
  for (const contract of moving) {
    const method = contract.methods.find((m) => m.name === methodName)!;
    const params = method.params ?? [];
    if (method.signatureFrom !== undefined) {
      const from = method.signatureFrom;
      const what = from.includes('.') ? (from.slice(0, from.lastIndexOf('.')).includes('::') && !loadComponentSpec(from.slice(0, from.lastIndexOf('.'))) ? 'another project\'s method' : 'that method') : 'a signature type';
      throw new WaironError(`param-missing: "${contract.id}.${methodName}" takes its parameters from ${from} (${what}); rename the parameter there — a rename made on ${from} reaches "${contract.id}.${methodName}" through its signatureFrom${what === 'another project\'s method' ? ' once this project re-pins it' : ''}.`);
    }
    if (!params.some((p) => p.name === param)) {
      throw new WaironError(`param-missing: "${contract.id}.${methodName}" declares no parameter "${param}"${params.length ? ` (it declares ${params.map((p) => p.name).join(', ')})` : ''}.`);
    }
    if (params.some((p) => p.name === newName && p.name !== param)) {
      throw new WaironError(`name-taken: "${contract.id}.${methodName}" already has a parameter "${newName}".`);
    }
    // Its own trace included: renaming back to a former name would leave the
    // parameter listing its own name (RENAME_TRACE_CONFLICT), as a method rename refuses.
    const retired = params.find((p) => (p.previousNames ?? []).includes(newName));
    if (retired) {
      const own = retired.name === param ? '; a parameter renamed back to a name it had would list its own name in its trace, and a consumer holding the old name could not tell the two apart' : '';
      throw new WaironError(`name-retired: parameter "${retired.name}" of "${contract.id}.${methodName}" lists "${newName}" in its previousNames — the name is retired on this method${own}. Unsetting that previousNames releases it.`);
    }
  }
  if (!IDENTIFIER.test(newName)) {
    throw new WaironError(`invalid-name: "${newName}" is not an identifier (a letter or underscore, then letters, digits or underscores).`);
  }
  const paramRefusal = memberNameRefusal(newName, 'param', component.subsystem);
  if (paramRefusal !== null) throw new WaironError(`invalid-name: ${paramRefusal}.`);
  // A producer names the parameters of an extension point (an `alias::name` entry) this component implements.
  const variables = projectConfigRepository.load()?.rules?.naming?.variables;
  const dictated = implementsExtensionPoint(componentId, contracts);
  if (variables && !dictated && !methodNameFits(newName, variables)) {
    throw new WaironError(`invalid-name: "${newName}" does not match this tree's parameter naming (rules.naming.variables: ${variables}).`);
  }
  if (newName === param) return { component: componentId, method: methodName, from: param, to: newName, movedIn: [], rewritten: [], publishedIn: [], followed: [], ...(dryRun ? { dryRun: true } : {}) };
  // Step 8: the implementers of this project the parameter follows onto, refused before any write when one holds the new name.
  const implementers = planRenameCascade(componentId, methodName, newName, param);
  const implementing = implementers.flatMap((f) => loadInterfaceSpecs().filter((i) => i.component === f.component && i.methods.some((m) => m.name === methodName)));
  const followed = implementers.map((f) => `${f.component}.${methodName}`);
  // Step 9: the followers — every contract method of the bound tree whose
  // signatureFrom takes the signature of this method, or of an implementer's
  // that follows, so it reads the renamed parameter through the loader — and
  // the export entries publishing them.
  const sources = [
    { component: componentId, contracts: moving },
    ...implementers.map((f) => ({ component: f.component, contracts: implementing.filter((i) => i.component === f.component) })),
  ];
  const sourceNames = sources.map((s) => `${s.component}.${methodName}`);
  const isFollowerOf = (i: InterfaceSpec, signatureFrom: string | undefined): boolean => sourceNames.some((s) => followsSource(signatureFrom, s, i.component));
  const followers = loadInterfaceSpecs().filter((i) => !moving.includes(i) && !implementing.includes(i) && i.methods.some((m) => isFollowerOf(i, m.signatureFrom)));
  // What publishes the method: its own contract's entries, each implementer's,
  // and every follower's (a published Portal verb forwarding it) under the follower's verb.
  const published = mergeUses([
    ...sources.flatMap((s) => publishingUses(s.component, s.contracts, (m) => m.name === methodName)),
    ...followers.flatMap((i) => publishingUses(i.component, [i], (m) => isFollowerOf(i, m.signatureFrom))),
  ]);
  const publishedIn = published.map((u) => u.publicName);
  // Step 6: the hosted request's write reach, before the first write — the
  // moving contracts, and each follower whose binding names the placeholder.
  const respelled = (contract: InterfaceSpec, isFollower: boolean): { methods: InterfaceSpec['methods']; rewritten: string[] } => {
    const rewritten: string[] = [];
    const methods = contract.methods.map((m) => {
      const own = !isFollower && m.name === methodName;
      if (!own && !(isFollower && isFollowerOf(contract, m.signatureFrom))) return m;
      const params = own
        ? (m.params ?? []).map((p) => (p.name === param ? { ...p, name: newName, previousNames: [...(p.previousNames ?? []), param] } : p))
        : m.params;
      const endpoint = respellPlaceholder(m.endpoint, param, newName, `${contract.id}.${m.name}`, rewritten);
      return { ...m, ...(params !== undefined ? { params } : {}), ...(endpoint ? { endpoint } : {}) };
    });
    return { methods, rewritten };
  };
  const followerEdits = followers.map((i) => ({ contract: i, ...respelled(i, true) })).filter((e) => e.rewritten.length > 0);
  assertSpecsInReach(
    [...moving, ...implementing, ...followerEdits.map((e) => e.contract)].map((i) => ({ kind: 'interface', id: i.id })),
    `renaming parameter "${param}" of "${componentId}.${methodName}"`,
    false,
  );
  const moves = [...moving, ...implementing];
  assertContractsWritable([...moves, ...followerEdits.map((e) => e.contract)].map((i) => ({ kind: 'interface' as const, id: i.id })));
  const ownEdits = moves.map((i) => ({ contract: i, ...respelled(i, false) }));
  const rewritten = [...ownEdits, ...followerEdits].flatMap((e) => e.rewritten);
  // Step 10: the code that keeps the old name, from the implementations' recorded linkage.
  const codeToRename = renameParamCode(moves, methodName);
  const code = codeToRename.length > 0 ? { codeToRename } : {};
  // Steps 10-12: a dry run stops here, refused exactly as the real rename above.
  if (dryRun) {
    return { component: componentId, method: methodName, from: param, to: newName, movedIn: moves.map((i) => i.id), rewritten, publishedIn, ...(published.length ? { published } : {}), followed, ...code, dryRun: true };
  }
  // Steps 13-15: the parameter moves on each contract, the component's own and each implementer's; the writer derives the signature.
  for (const edit of ownEdits) saveInterfaceSpec({ ...edit.contract, methods: edit.methods });
  // Steps 16-18: each follower's placeholder follows.
  for (const edit of followerEdits) saveInterfaceSpec({ ...edit.contract, methods: edit.methods });
  // Step 19.
  invalidateSpecCache();
  // Step 20.
  return { component: componentId, method: methodName, from: param, to: newName, movedIn: moves.map((i) => i.id), rewritten, publishedIn, ...(published.length ? { published } : {}), followed, ...code };
}

/** `<file>: <names>` for each function realizing `method` on one of `contracts`, from the implementations' recorded sourcePath and symbol: the names the function may carry there (naming_rule_config.methodCodeNames in that file's language), joined with " or ". */
function renameParamCode(contracts: InterfaceSpec[], method: string): string[] {
  const out = new Set<string>();
  for (const impl of loadImplementationSpecs()) {
    const contract = contracts.find((c) => c.id === impl.contract);
    if (!contract) continue;
    // The siblings: the stored names of the contract's other methods and the symbols the implementation declares for them.
    const siblings = siblingNamesOf(method, contract.methods, impl.methods, { defaultFile: impl.sourcePath });
    const entries = impl.methods.filter((x) => x.name === method);
    for (const m of entries) {
      const file = m.sourcePath ?? impl.sourcePath;
      if (file) out.add(`${file}: ${methodCodeNames(m.name, m.symbol, languageOfSourcePath(file), siblings).join(' or ')}`);
    }
    // An implementation listing no entry for the method (an abstraction's, code linkage only) realizes it in its own file.
    if (entries.length === 0 && impl.sourcePath) out.add(`${impl.sourcePath}: ${methodCodeNames(method, undefined, languageOfSourcePath(impl.sourcePath), siblings).join(' or ')}`);
  }
  return [...out];
}

/**
 * The one source method of this project every moving contract's method takes
 * its signature from, when it declares the parameter — where a rename asked
 * of a forwarding method (a Portal verb with signatureFrom) is made; null when
 * the method states its own parameters, forwards from another project or a
 * signature type, or the contracts disagree.
 */
function forwardedSource(moving: InterfaceSpec[], methodName: string, param: string): { component: string; method: string } | null {
  const sources = new Set(moving.map((i) => i.methods.find((m) => m.name === methodName)?.signatureFrom));
  if (sources.size !== 1) return null;
  const from = [...sources][0];
  if (from === undefined || !from.includes('.')) return null;
  const component = from.slice(0, from.lastIndexOf('.'));
  const method = from.slice(from.lastIndexOf('.') + 1);
  if (!loadComponentSpec(component)) return null;
  const declares = loadInterfaceSpecs().some((i) => i.component === component && i.methods.some((m) => m.name === method && (m.signatureFrom !== undefined || (m.params ?? []).some((p) => p.name === param))));
  return declares ? { component, method } : null;
}

/** A rename trace's names by their last segment (`sub::name` and `iface.method` traces both read as the name). */
function formerOf(previous: string[] | undefined): string[] {
  return (previous ?? []).map((p) => p.split(/::|\./).pop() ?? p);
}

/**
 * Each L1 and L0 export entry publishing one of `contracts` of `componentId`,
 * with the methods `carries` picks as its members — each member's former
 * names (previousNames) and the entry's former public names (the narrowed
 * interface's or the component's previousIds, where the public name is the
 * one that id gives) carried for the consumer search.
 */
function publishingUses(componentId: string, contracts: InterfaceSpec[], carries: (m: InterfaceSpec['methods'][number]) => boolean): ExportUse[] {
  const ids = new Set(contracts.map((i) => i.id));
  const component = loadComponentSpec(componentId);
  const tables = [
    ...loadSubsystemSpecs().filter((s) => !s.id.includes('::')).map((s) => resolveSubsystemExports(s.id)),
    resolveProjectExports(),
  ];
  const out: ExportUse[] = [];
  for (const table of tables) {
    for (const entry of table.entries) {
      if (entry.kind !== 'component' || entry.component !== componentId) continue;
      if (entry.interface !== undefined && !ids.has(entry.interface)) continue;
      const methods = contracts.filter((i) => entry.interface === undefined || i.id === entry.interface).flatMap((i) => i.methods).filter(carries);
      if (methods.length === 0) continue;
      const formerMembers: Record<string, string[]> = {};
      for (const m of methods) if (m.previousNames?.length) formerMembers[m.name] = formerOf(m.previousNames);
      const narrowed = entry.interface !== undefined ? contracts.find((i) => i.id === entry.interface) : undefined;
      const traced = narrowed && entry.publicName === narrowed.id.split('::').pop() ? narrowed.previousIds : entry.publicName === componentId.split('::').pop() ? component?.previousIds : undefined;
      const formerNames = formerOf(traced);
      out.push({
        publicName: entry.publicName, kind: entry.kind, members: [...new Set(methods.map((m) => m.name))].sort(),
        ...(formerNames.length ? { formerNames } : {}),
        ...(Object.keys(formerMembers).length ? { formerMembers } : {}),
      });
    }
  }
  return out;
}

/** Uses under one public name merged — members, former names and former members together — sorted by public name. */
function mergeUses(uses: ExportUse[]): ExportUse[] {
  const merged = new Map<string, ExportUse>();
  for (const u of uses) {
    const held = merged.get(u.publicName);
    if (!held) {
      merged.set(u.publicName, u);
      continue;
    }
    const formerNames = [...new Set([...(held.formerNames ?? []), ...(u.formerNames ?? [])])];
    const formerMembers = { ...(held.formerMembers ?? {}), ...(u.formerMembers ?? {}) };
    merged.set(u.publicName, {
      ...held, members: [...new Set([...held.members, ...u.members])].sort(),
      ...(formerNames.length ? { formerNames } : {}), ...(Object.keys(formerMembers).length ? { formerMembers } : {}),
    });
  }
  return [...merged.values()].sort((a, b) => (a.publicName < b.publicName ? -1 : a.publicName > b.publicName ? 1 : 0));
}

/** Whether a signatureFrom names `source` (`component.method`): written qualified, or bare beside a component of the same owner namespace. */
function followsSource(signatureFrom: string | undefined, source: string, follower: string): boolean {
  if (signatureFrom === undefined) return false;
  if (signatureFrom === source) return true;
  const ns = follower.includes('::') ? follower.slice(0, follower.lastIndexOf('::') + 2) : '';
  return `${ns}${signatureFrom}` === source || signatureFrom === `${ns}${source}`;
}

/**
 * An HTTP endpoint with the placeholder that bound `from` respelled `to` in
 * the form it was written — `{from}`, or the Express idiom `/:from` — each
 * respelling recorded under `label`; any other endpoint as it is.
 */
function respellPlaceholder<E extends { transport: string; path?: string } | undefined>(endpoint: E, from: string, to: string, label: string, rewritten: string[]): E {
  if (!endpoint || endpoint.transport !== 'HTTP' || typeof endpoint.path !== 'string') return endpoint;
  let path = endpoint.path;
  if (path.includes(`{${from}}`)) {
    path = path.split(`{${from}}`).join(`{${to}}`);
    rewritten.push(`${label}: {${from}} -> {${to}}`);
  }
  const colon = new RegExp(`/:${escapeForPattern(from)}(?![A-Za-z0-9_])`, 'g');
  if (colon.test(path)) {
    colon.lastIndex = 0;
    path = path.replace(colon, () => `/:${to}`);
    rewritten.push(`${label}: :${from} -> :${to}`);
  }
  return path === endpoint.path ? endpoint : { ...endpoint, path };
}

/** The file the loader keeps a type in, by its id, owner and group. */
function typeFileOf(id: string, type: TypeSpec): string {
  return getTypePath(id, type.subsystem, type.group);
}

/** An external declaration's source in its object form, whichever form was written (readExternalSource). */
function externalSourceOf(declaration: { source?: unknown } | undefined): ExternalSource | undefined {
  return readExternalSource(declaration?.source).source;
}

import { AgentRecord } from '../models/agent.js';
import { ProjectConfig, RulesConfig } from '../models/project.js';
import { Registry } from '../models/registry.js';
import * as path from 'path';
import { ExternalSystemSchema, type CatalogueRead, type ExternalSystem } from '../models/external-systems.js';
import { parseYaml } from '../utils/yaml.js';
import { implementationReaches } from '../models/specs.js';
import { compareOrdinal } from '../utils/canonical-json.js';

// spec_validator: the owner's gate, the registry and project-configuration
// checks, the rule listing, the approval identity and the resolved packs. The
// validator portal (validation.ts) is the entry point callers reach and
// forwards to the functions here; the types it publishes stay there, so this
// module takes them as types only.
//
// validator_core_adapter and validator_surfaces_adapter: every name this
// validator takes from another subsystem lands on the adapter's own module,
// which re-exports it by identity from the provider's portal.
import {
  loadSystemSpec,
  loadSubsystemSpecs,
  loadComponentSpecs,
  loadInterfaceSpecs,
  loadImplementationSpecs,
  loadTypeSpecs,
  loadGroupSpecs,
  getLoaderIssues,
  scanAllSpecs,
  dryRunSerializeSpecs,
  loadProjectExtensions,
  loadProjectConfig,
  computeOwnDesignId,
  settledSpecPaths,
  readLockRecord,
  loadProjectVariants,
  readCatalogue,
  resolveSubsystemExports,
  resolveProjectExports,
  projectFamily,
  exportUsage,
  signatureFacts,
  resolveSignatures,
  typeSpellingFacts,
  loadExtensionsFor,
  referenceSources,
  resolveWith,
} from './adapters/validator-core.js';
import type { SignatureFacts } from './signature-sources.js';
import type { TypeSpellingFacts } from '../models/type-grammar.js';
import { memberApprovedSurfaces, pinnedParent } from './adapters/validator-surfaces.js';
import { readBindingModules } from './binding-modules.js';
import { buildRuleContext, makeScopeFilter, SddRule } from './rules/index.js';
import { project as projectReach } from './rules/reach-model-projector.js';
import type { ReachModel } from '../models/reach.js';
import { registerBuiltinRules, registerPackRules, ruleSequence, knownIssueCodes } from './rules/repository.js';
import type { LoadedExtensions } from './extensions.js';
import { projectIdentity, requiredPolicies, type PackRequirement, type PackSelection, type ProjectIdentity } from '../models/project.js';
import * as codeModelLoader from './lookup/code-model-loader.js';
import { analyzerDigest, approvalParts, computeApprovalIdentity, packContents, type GateConfig } from './rules/approval-identity.js';
import { BUILTIN_PROFILES, PROJECT_KINDS, judgesCode, type IssueSeverity, type RuleContext } from './rules/types.js';
import type { StateId } from './statehash.js';
import type { AnalysisGradeLabel, CodeAnalysis } from '../models/lock.js';
import type { LockedPack } from '../models/specs.js';
import { pathKey, type CodeModel, type SourceFileFacts } from '../models/code-model.js';
import { WAIRON_VERSION } from '../config/defaults.js';
import {
  buildCodeModel,
  compilerIdentity,
  findTestsReferencing as findTestsUnderRoots,
  type TestsToRevisit,
} from './source-analysis.js';
import { getProjectRoot, pathExists } from '../utils/fs.js';
import { PacksNotLoaded } from '../utils/errors.js';
import { aiPathsAt } from '../config/paths.js';
import { approvalKeyIn } from '../models/project-family.js';
import {
  ComponentSpecSchema,
  ImplementationSpecSchema,
  InterfaceSpecSchema,
  SubsystemSpecSchema,
  SystemSpecSchema,
  TypeSpecSchema,
  type ParentExcerpt,
  type SystemSpec,
  type TypeSpec,
} from '../models/index.js';
import { catalogueFolder, declaredMembers, isPart, ProjectConfigSchema, RulesConfigSchema } from '../models/project.js';
import type {
  SubsystemSpec, ComponentSpec, InterfaceSpec, ImplementationSpec, MethodImplementation,
} from '../models/index.js';
import type { ValidationIssue, ValidationOptions, ValidationResult } from './validation.js';

/**
 * The project's BY-NAME pack selections, for the reproducibility rule. Legacy
 * path refs are excluded: they pin nothing to check. Never throws — an
 * uninitialized project, or one whose configuration cannot be read, simply
 * selects nothing.
 */
function projectPackSelections(): PackSelection[] {
  try {
    return (loadProjectConfig()?.extensions?.packs ?? []).filter((e): e is PackSelection => typeof e !== 'string');
  } catch {
    return [];
  }
}

/**
 * The bound project's OWN composition.requirePolicies, for the
 * pack-requirements rule to check their syntax. Never a parent's: a parent's
 * requirements reach a member only in the family run. Never throws.
 */
function boundPackRequirements(): PackRequirement[] {
  try {
    const config = loadProjectConfig();
    return config ? requiredPolicies(config) : [];
  } catch {
    return [];
  }
}

/**
 * The bound project's identity, resolved against the id its lock recorded, for
 * the project-identity rule. Undefined when the project has no readable
 * configuration — a configuration that fails its schema is reported by the
 * paths that load it, and an identity guessed from half of it would be a second,
 * less truthful report. An unreadable lock records no id: a lock that cannot be
 * read approved nothing this run can compare against.
 */
function boundProjectIdentity(): ProjectIdentity | undefined {
  let config;
  try {
    config = loadProjectConfig();
  } catch {
    return undefined;
  }
  if (!config) return undefined;
  const lockedProjectId = readLockRecord()?.projectId;
  return projectIdentity(config, lockedProjectId);
}

/**
 * ispec_validator/ivalidator_portal.findTestsReferencing — the tests that
 * encode a given set of methods, so a write that changes or deletes one can
 * say which tests it just invalidated.
 *
 * The walk itself belongs to the source analyzer, which already owns this
 * subsystem's only source-code I/O and the containment rules a root is held
 * to. A project that declares no test roots answers empty rather than
 * throwing: naming the tests must never be the thing that fails a write.
 */
export function findTestsReferencing(
  methods: ReadonlyArray<Pick<MethodImplementation, 'name' | 'symbol'>>,
  projectRoot: string,
  testRoots: readonly string[],
  siblingNames?: ReadonlyMap<string, ReadonlySet<string>>,
): TestsToRevisit[] {
  // Step 1: the methods, the declared test roots and the siblingNames map, when one was passed.
  return findTestsUnderRoots(methods, projectRoot, testRoots, undefined, siblingNames);
}

function issue(
  severity: ValidationIssue['severity'],
  code: string,
  message: string,
  agentId?: string,
  specId?: string,
): ValidationIssue {
  return { severity, code, message, agentId, specId };
}

// ---------------------------------------------------------------------------
// Registry validation
// ---------------------------------------------------------------------------

export function validateRegistry(registry: Registry, rules: RulesConfig): ValidationResult {
  const issues: ValidationIssue[] = [];

  // Duplicate agent ids
  const idCounts = new Map<string, number>();
  for (const agent of registry.agents) {
    idCounts.set(agent.id, (idCounts.get(agent.id) ?? 0) + 1);
  }
  for (const [id, count] of idCounts) {
    if (count > 1) {
      issues.push(issue('error', 'DUPLICATE_AGENT_ID', `Duplicate agent id: "${id}"`, id));
    }
  }

  // Per-agent checks
  for (const agent of registry.agents) {
    validateAgent(agent, rules, issues);
  }

  // Overlapping ownership
  if (rules.noOverlappingOwnership) {
    checkOverlappingOwnership(registry.agents, issues);
  }

  return {
    valid: issues.every((i) => i.severity !== 'error'),
    issues,
    validatorVersion: WAIRON_VERSION,
  };
}

function validateAgent(
  agent: AgentRecord,
  rules: RulesConfig,
  issues: ValidationIssue[],
): void {
  const isMeta = agent.tags.some((t) => rules.metaAgentTags.includes(t));

  if (rules.requireOwnedPaths && !isMeta && agent.ownedPaths.length === 0) {
    // A component implementer is derived from the spec tree and owns the files
    // its implementations name, planned or built. One that owns none has no
    // sourcePath planned yet: the condition MISSING_SOURCE_PATH reports, so the
    // same notice (an error under rules.conformance.requireCode), and the
    // remedy is a planned sourcePath, never a meta tag.
    const derived = agent.tags.includes('implementer') && agent.tags.includes('sdd');
    if (derived) {
      const strict = rules.conformance?.requireCode === true;
      issues.push(
        issue(
          strict ? 'error' : 'notice',
          'NO_OWNED_PATHS',
          `Implementer "${agent.id}" owns no code path yet: plan a sourcePath on its component's implementation (sdd_write_narrative or sdd_update_spec \`sourcePath\`; the file need not exist yet). ${strict ? 'rules.conformance.requireCode makes an unplanned component an error.' : 'A planned file is a notice; rules.conformance.requireCode makes it an error.'}`,
          agent.id,
        ),
      );
    } else {
      issues.push(
        issue(
          'warning',
          'NO_OWNED_PATHS',
          `Agent "${agent.id}" has no ownedPaths. Add paths, or tag it as meta/guardian if it owns no code.`,
          agent.id,
        ),
      );
    }
  }

  if (agent.targets.length === 0) {
    issues.push(
      issue('warning', 'NO_TARGETS', `Agent "${agent.id}" has no output targets configured.`, agent.id),
    );
  }
}

function checkOverlappingOwnership(agents: AgentRecord[], issues: ValidationIssue[]): void {
  // Simple exact-match check — a full glob overlap check is a future improvement
  const pathToAgents = new Map<string, string[]>();

  for (const agent of agents) {
    for (const p of agent.ownedPaths) {
      const owners = pathToAgents.get(p) ?? [];
      owners.push(agent.id);
      pathToAgents.set(p, owners);
    }
  }

  for (const [p, owners] of pathToAgents) {
    if (owners.length > 1) {
      issues.push(
        issue(
          'error',
          'OVERLAPPING_OWNERSHIP',
          `Path "${p}" is claimed by multiple agents: ${owners.join(', ')}`,
        ),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Project config validation
// ---------------------------------------------------------------------------

export function validateProjectConfig(config: ProjectConfig): ValidationResult {
  const issues: ValidationIssue[] = [];

  if (config.targets.length === 0) {
    issues.push(issue('error', 'NO_TARGETS', 'No output targets configured in project.yaml'));
  }

  const enabled = config.targets.filter((t) => {
    if (typeof t === 'string') return true;
    return t.enabled !== false;
  });

  if (enabled.length === 0) {
    issues.push(issue('error', 'NO_ENABLED_TARGETS', 'All configured targets are disabled'));
  }

  return {
    valid: issues.every((i) => i.severity !== 'error'),
    issues,
    validatorVersion: WAIRON_VERSION,
  };
}

/**
 * The active conformance rule set — the built-in rules plus the loaded
 * programmatic pack rules, in run order — for `wairon rules list`. Loads and
 * registers the governing packs, then reads the composed sequence.
 */
/**
 * validation.foldUnparsedReferences - a reference finding whose TARGET is a spec that exists
 * on disk but failed to parse is not reported on its own: the parse error carries one
 * count instead ("N references into it are not judged until it parses"). Works in
 * place; keyed on the structured `target` / `unparsed` fields, never on message text.
 */
export function foldUnparsedReferences(issues: ValidationIssue[]): void {
  const holes = new Map<string, number>();
  issues.forEach((i, index) => {
    const u = i.unparsed;
    if (!u) return;
    holes.set(`${u.kind}:${u.id}`, index);
    if (u.kind === 'interface' && u.component) holes.set(`contract-of:${u.component}`, index);
  });
  const counted = new Map<number, number>();
  const kept = issues.filter((i) => {
    const hole = i.target !== undefined ? holes.get(i.target) : undefined;
    if (hole === undefined) return true;
    counted.set(hole, (counted.get(hole) ?? 0) + 1);
    return false;
  });
  const folded = new Map<ValidationIssue, string>();
  for (const [index, count] of counted) {
    folded.set(issues[index], `${issues[index].message} ${count} reference${count === 1 ? '' : 's'} into it ${count === 1 ? 'is' : 'are'} not judged until it parses.`);
  }
  issues.length = 0;
  // target and unparsed are this fold's own bookkeeping: they never leave it.
  for (const i of kept) {
    const { target: _target, unparsed: _unparsed, ...plain } = i;
    issues.push(folded.has(i) ? { ...plain, message: folded.get(i)! } : plain);
  }
}

export function listRules(): SddRule[] {
  const extensions = loadProjectExtensions();
  registerBuiltinRules();
  registerPackRules(extensions.rules);
  return ruleSequence();
}

/**
 * The key of the contained member that owns a spec key, or undefined for one
 * of the bound project's own: its owner in the graph, else the longest member
 * key prefixing it (a loader issue on a file whose spec did not load).
 */
function memberOwning(owners: Map<string, string>, memberKeys: string[], key: string): string | undefined {
  const owner = owners.get(key);
  if (owner !== undefined) return owner === '' ? undefined : owner;
  let best: string | undefined;
  for (const k of memberKeys) {
    if (key.startsWith(`${k}::`) && (!best || k.length > best.length)) best = k;
  }
  return best;
}

/**
 * spec_validator.validateProject: the owner's gate, run now. Callers outside
 * the validator reach it through validateProject, which remembers its runs.
 */
export function validateProjectFresh(
  options?: RulesConfig | ValidationOptions,
  projectType: string = 'backend'
): ValidationResult {
  // Step 25: the code model, shared with lookups through the code model loader.
  const run = runOwnersGate(options, projectType, false, (impls, types, root, roots, exclude) => codeModelLoader.modelFor(impls, types, root, [...roots], [...exclude]).model);
  // Step 53: how the code was read, one line beside the hint.
  const unrouted = run.unroutedPortals ?? [];
  return { ...run.result, validatorVersion: WAIRON_VERSION, codeReading: codeReadingOf(run.codeModel, unrouted), ...codeCompactOf(run.codeModel, unrouted) };
}

/** What the code half CHECKS at each reading, in the order a summary names them. */
const CHECKED_AT_EXACT = ['methods', 'params', 'returns (where annotated)', 'public members', 'imports', 'calls', 'routes', 'data types'];
const NOT_CHECKED_EVER = [
  'test files (only the source files the design names are read, so a test importing a module that no longer exists stays clean)',
  'calls inside helpers and to collaborators a narrative never names (summarized by a local step, or left open by an open method)',
  'libraries and platform I/O a component uses (a file read, fetch, an HTTP client, a helper class no component realizes) — a library a component uses is not compared beyond a bound technology\'s packages',
];
const READING_CHECKS: Record<string, string> = {
  params: 'params', returns: 'returns (where annotated)', members: 'public members', imports: 'imports', calls: 'calls (claimed calls found by name; a call the narrative does not name is reported only where the code declares its receiver)',
  routes: 'routes', types: 'data types (of declarative data classes)',
};

/** A Portal binding HTTP endpoints whose implementation names no router, with its exact-grade files (route-coverage's portalsWithoutRouter). */
export interface UnroutedPortal {
  portal: string;
  files: string[];
}

/**
 * What one language's files were read for: the weakest grade among them and
 * the checks that grade (or the reader that read them) is fuel for, and the
 * ones it is not. Routes are read only out of a router a Portal names, so a
 * language whose code realizes a Portal naming none claims routes only where
 * one is named, and says how many it did not compare.
 */
function languageReading(files: SourceFileFacts[], unrouted: number = 0): { grade: string; checked: string[]; unchecked: string[]; reader?: string; note?: string } {
  const grades = files.map((f) => GRADE_ORDER.indexOf((f.analysisGrade ?? 'generic') as AnalysisGradeLabel));
  const grade = GRADE_ORDER[Math.min(...grades)];
  if (grade === 'exact') {
    if (unrouted === 0) return { grade, checked: CHECKED_AT_EXACT, unchecked: [] };
    return {
      grade,
      checked: CHECKED_AT_EXACT.map((c) => (c === 'routes' ? 'routes where a router is named' : c)),
      unchecked: [`routes of ${unrouted} HTTP Portal(s) naming no router`],
      note: 'each judged by the public methods of its realizing class alone',
    };
  }
  // Below exact, a reader that read signatures says what it read; every file must have read it for the language to claim it.
  const reads = files.every((f) => (f.reads?.length ?? 0) > 0)
    ? Object.keys(READING_CHECKS).filter((r) => files.every((f) => f.reads?.includes(r as never)))
    : [];
  const checked = [grade === 'generic' ? 'methods (by name only)' : 'methods', ...reads.map((r) => READING_CHECKS[r])];
  const unchecked = CHECKED_AT_EXACT.filter((c) => !checked.some((k) => k.startsWith(c.split(' ')[0]))).map((c) => c.replace(/ \(.*\)$/, ''));
  const reader = reads.length > 0 ? { reader: 'its signature reader' } : {};
  // A reader of routes reads them only out of a router a Portal names, as exact grade does.
  if (reads.includes('routes') && unrouted > 0) {
    return {
      grade,
      checked: checked.map((c) => (c === 'routes' ? 'routes where a router is named' : c)),
      unchecked: [...unchecked, `routes of ${unrouted} HTTP Portal(s) naming no router`],
      ...reader,
      note: 'each judged by the public methods of its realizing class alone',
    };
  }
  return { grade, checked, unchecked, ...reader };
}

/**
 * The Portals whose routes no check compared: each binds HTTP endpoints and is
 * realized in files read at exact grade, while an implementation of it names
 * no router — route coverage then reads no route of it (ROUTER_UNDECLARED, or
 * ROUTES_UNCHECKED where its files hold a router). What the code-reading line
 * owes its reader, so a run never claims routes it did not compare.
 */
function portalsWithoutRouter(ctx: RuleContext): UnroutedPortal[] {
  const code = ctx.codeIndex();
  const realization = ctx.realizationIndex();
  const out: UnroutedPortal[] = [];
  for (const portal of ctx.components) {
    if (portal.componentType !== 'Portal') continue;
    if (!ctx.interfaceMethodsOf(portal.id).some((method) => method.endpoint?.transport === 'HTTP')) continue;
    if (!realization.implementationsOf(portal.id).some((impl) => !impl.router)) continue;
    const files = realization.filesOf(portal.id).map(pathKey).filter((file) => {
      const facts = code.factsAt(file);
      return !!facts && facts.status === 'analyzed' && (facts.analysisGrade === 'exact' || !!facts.reads?.includes('routes'));
    });
    if (files.length > 0) out.push({ portal: portal.id, files });
  }
  return out;
}

/** How many of the unrouted Portals a language's code realizes: a Portal counts for each language its exact-grade files are read as. */
function unroutedIn(codeModel: CodeModel, unrouted: readonly UnroutedPortal[], language: string): number {
  const languageAt = new Map(codeModel.files.map((f) => [pathKey(f.path), f.language ?? 'unknown'] as const));
  return unrouted.filter((u) => u.files.some((file) => languageAt.get(pathKey(file)) === language)).length;
}

/** The files read at the weakest grade, named (up to three, then a count): `: a.py, b.py and 2 more`. Empty when none is named. */
export function weakestFilesNote(analyzed: readonly SourceFileFacts[], grade: string): string {
  const names = [...new Set(analyzed.filter((f) => f.analysisGrade === grade).map((f) => String(f.path).replace(/\\/g, '/')))].sort();
  if (names.length === 0) return '';
  const shown = names.slice(0, 3).join(', ');
  return names.length > 3 ? `: ${shown} and ${names.length - 3} more` : `: ${shown}`;
}

/**
 * The code reading of a run, one line: exact when most analyzed files were
 * read so, with the weaker ones counted and named, else the weakest analysis
 * grade any was read at; and, when a file was read at exact grade, the
 * compiler that read it — its version, and whether it is the project's own or
 * wairon's copy — then, per language, the grade and what was CHECKED, and what
 * was not. A run that passes says how much it read, never more: one language
 * read whole is one clause, and a language read below exact grade names the
 * checks it did not get.
 */
export function codeReadingOf(codeModel: CodeModel, unrouted: readonly UnroutedPortal[] = []): string {
  const grade = weakestGrade(codeModel);
  if (grade === 'none') return 'Code: none read yet — no source file the design names exists (analysis grade none).';
  const analyzed = codeModel.files.filter((f) => f.status === 'analyzed' && f.analysisGrade);
  const exact = analyzed.some((f) => f.analysisGrade === 'exact');
  const compiler = exact ? compilerIdentity(codeModel.projectRoot) : null;
  const by = compiler ? ` with TypeScript ${compiler.version} (${compiler.source === 'project' ? 'the project\'s own' : 'wairon\'s own copy'})` : '';
  const head = grade === 'exact'
    ? `Code read at grade exact${by}`
    : analyzed.filter((f) => f.analysisGrade === 'exact').length * 2 > analyzed.length
      ? `Code read at grade exact${by}, but for ${analyzed.filter((f) => f.analysisGrade !== 'exact').length} of ${analyzed.length} file(s), the weakest at grade ${grade}${weakestFilesNote(analyzed, grade)}`
      : `Code read at grade ${grade} (the weakest file's${weakestFilesNote(analyzed, grade)})${exact ? `; its exact-grade files${by}` : ''}`;
  const byLanguage = new Map<string, SourceFileFacts[]>();
  for (const f of analyzed) {
    const language = f.language ?? 'unknown';
    byLanguage.set(language, [...(byLanguage.get(language) ?? []), f]);
  }
  const clauses = [...byLanguage].sort(([a], [b]) => a.localeCompare(b)).map(([language, files]) => {
    const reading = languageReading(files, unroutedIn(codeModel, unrouted, language));
    return `${language}: ${files.length} file(s) at grade ${reading.grade}${reading.reader ? ` with ${reading.reader}` : ''}, checked ${reading.checked.join(', ')}`
      + (reading.unchecked.length > 0 ? ` — not checked: ${reading.unchecked.join(', ')}` : '')
      + (reading.note ? ` (${reading.note})` : '');
  });
  return `${head}. ${clauses.join('; ')}. Never checked at any grade: ${NOT_CHECKED_EVER.join('; ')}.`;
}

/**
 * The code reading in a few words, per language: its grade, and the checks it
 * did not get (`typescript exact; python pattern, not checked: routes, data
 * types`). Absent when no code was read.
 */
export function codeCompactOf(codeModel: CodeModel, unrouted: readonly UnroutedPortal[] = []): { codeCompact?: string } {
  const analyzed = codeModel.files.filter((f) => f.status === 'analyzed' && f.analysisGrade);
  if (analyzed.length === 0) return {};
  const byLanguage = new Map<string, SourceFileFacts[]>();
  for (const f of analyzed) byLanguage.set(f.language ?? 'unknown', [...(byLanguage.get(f.language ?? 'unknown') ?? []), f]);
  return {
    codeCompact: [...byLanguage].sort(([a], [b]) => a.localeCompare(b)).map(([language, files]) => {
      const reading = languageReading(files, unroutedIn(codeModel, unrouted, language));
      return `${language} ${reading.grade}${reading.unchecked.length > 0 ? ` (not checked: ${reading.unchecked.join(', ')})` : ''}`;
    }).join('; '),
  };
}

/** One run of the owner's gate: the verdict, and the code model it judged the code with. */
interface OwnersGateRun {
  result: ValidationResult;
  codeModel: CodeModel;
  /** The HTTP Portals whose routes no check compared (no router named), for the code-reading line. */
  unroutedPortals?: UnroutedPortal[];
  /** The project's own reach model, on a run that asked for it instead of the rules. */
  reach?: ReachModel;
}

/**
 * The owner's gate itself, shared by validateProject and validateAsComplete:
 * the as-complete run also needs the code model the rules read, to say how
 * exactly the code half was analyzed.
 */
/**
 * Where the gate takes its code model from. The gate's own callers name it:
 * the project and as-complete gates share the code model loader's cached
 * model; every other caller builds the model fresh.
 */
type CodeModelSource = (
  implementations: ImplementationSpec[],
  types: TypeSpec[],
  projectRoot: string,
  sourceRoots: readonly string[],
  exclude: readonly string[],
) => CodeModel;

function runOwnersGate(
  rulesOrOptions?: RulesConfig | ValidationOptions,
  projectType: string = 'backend',
  reachOnly = false,
  modelSource: CodeModelSource = buildCodeModel,
): OwnersGateRun {
  let rules = rulesOrOptions as RulesConfig | undefined;
  let scopeSubsystem: string | undefined;
  let extensions: LoadedExtensions | undefined;
  let treatAllAsComplete = false;
  let packSelections: PackSelection[] | undefined;

  if (rulesOrOptions && ('scopeSubsystem' in rulesOrOptions || 'memberDepth' in rulesOrOptions || 'rules' in rulesOrOptions || 'projectType' in rulesOrOptions || 'extensions' in rulesOrOptions || 'treatAllAsComplete' in rulesOrOptions || 'family' in rulesOrOptions || 'packSelections' in rulesOrOptions || 'rehearsal' in rulesOrOptions)) {
    const opts = rulesOrOptions as ValidationOptions;
    rules = opts.rules;
    projectType = opts.projectType ?? 'backend';
    scopeSubsystem = opts.scopeSubsystem;
    extensions = opts.extensions;
    treatAllAsComplete = opts.treatAllAsComplete ?? false;
    packSelections = opts.packSelections;
  }
  extensions ??= loadProjectExtensions();

  // Step 1: the scan reads the bound project and the members it contains —
  // its own references into a contained member are judged against that
  // member's L0 table, whatever `memberDepth` selects for a family run. Nothing
  // above the bound root is read. Asked for fresh: a scan already held answers
  // only when the files it read are compared with the disk now and stand, and a
  // document that did not change is neither read nor parsed again. The loader's
  // diagnostics are the scan's own, so nothing is cleared first.
  scanAllSpecs({ fresh: true });

  const issues: ValidationIssue[] = [];

  // Steps 3-4 (stage 8): a non-contained part opened alone is judged against
  // its pinned parent, never as a project of its own.
  const boundConfig = boundConfiguration();
  if (isPart(boundConfig)) return judgePartAlone(boundConfig!, scopeSubsystem);
  const system = loadSystemSpec();
  const subsystems = loadSubsystemSpecs();
  const components = loadComponentSpecs();
  const interfaces = loadInterfaceSpecs();
  const implementations = loadImplementationSpecs();
  const types = loadTypeSpecs();
  // Step 21 (pins): the bound project's reference sources, gathered once and
  // complete through the core adapter — its own and live export tables, its
  // aliases with their `use` imports and lock-gated pins, a part's parent
  // excerpt and its foreign surface snapshots. The context keeps them, takes
  // its pinned externals (a pin counts only with its lock entry; a part is no
  // producer and holds none) and its foreign snapshots from them, and every
  // reference rule resolves through the one resolver over them.
  const sources = referenceSources();
  const surfaceSnapshots = sources.foreign;
  const pinnedExternals = sources.aliases.flatMap((a) => (a.pin ? [a.pin] : []));
  // The binding modules the implementations name, read once through the
  // binding module adapter: what binding conformance compares with the pins —
  // the bound project's own (a contained member's are its own gate's). A
  // reach-only run judges no code and reads none.
  const bindingModules = reachOnly
    ? []
    : readBindingModules(implementations.filter((impl) => !impl.id.includes('::')).flatMap((impl) => impl.bindings ?? []), getProjectRoot());
  // A live member is never pinned: what a binding into one is compared with
  // beside its live export is its surface at the approval it is judged
  // against, so a name it dropped since is named. Read only when a binding
  // module was read and the project declares a member.
  const approvedMemberSurfaces = bindingModules.length > 0 && declaredMembers(boundConfig ?? {}).length > 0
    ? memberApprovedSurfacesOrNone()
    : undefined;
  // Source-code model (per-sourcePath declaration/export/import/anchor facts)
  // — what structural conformance checks realization against. The declared
  // source roots widen the walked set with the files no spec names yet, which
  // is the unclaimed-source rule's whole subject; a project that declares none
  // walks nothing and that rule stays silent.
  const conformance = rules?.conformance;
  // A reach-only run judges no code: its model is empty, and no source file or folder is looked at.
  const codeModel: CodeModel = reachOnly
    ? { files: [], projectRoot: getProjectRoot(), rootFiles: [] }
    : modelSource(implementations, types, getProjectRoot(), conformance?.sourceRoots ?? [], conformance?.exclude ?? []);

  // As-complete mode: flip statuses on the loaded instances — these are the
  // workspace cache's own objects, from the scan above, so the rules genuinely
  // see them as complete. Restore in `finally` so the
  // flip never leaks to later callers sharing this process (e.g. the MCP
  // server or hosted request scope).
  // Approved-and-unchanged specs are presented to the rules as complete. That
  // is what the on-disk `status: draft → complete` ratchet used to buy — after
  // approval, ordinary validate stops relaxing completeness findings — except
  // the ratchet bought it by rewriting every spec file in the tree, and it was
  // ONE-WAY: an edited spec stayed marked complete, so in-flux work kept being
  // judged at full strictness with no way back short of a manual demotion.
  //
  // Deriving it from the lock record writes nothing and is bidirectional: a spec
  // that drifts after approval returns to draft context by itself. With no
  // approval the authored status stands, which is how a tree behaves before
  // anyone has gated it.
  const statusBearing: { status?: 'draft' | 'design' | 'complete' }[] = treatAllAsComplete
    ? [...subsystems, ...components, ...interfaces, ...implementations]
    : settledStatusBearing({ subsystems, components, interfaces, implementations });
  const statusSnapshot = statusBearing.map((s) => s.status);
  for (const s of statusBearing) s.status = 'complete';

  try {
    // Retrieve any loader schema validation issues
    const isSpecInScope = makeScopeFilter({ components, interfaces, implementations, types, scopeSubsystem });
    // Step 14: only the loader's diagnostics on the bound project's own files —
    // one on a contained member's file is that member's gate's.
    const scanned = projectFamily();
    const memberKeys = scanned.nodes.filter((n) => n.namespace !== '').map((n) => n.namespace);
    const loaderErrors = getLoaderIssues().filter((e) => !e.specId || memberOwning(scanned.owners, memberKeys, e.specId) === undefined);
    if (scopeSubsystem) {
      issues.push(...loaderErrors.filter(e => e.specId && isSpecInScope(e.specId)));
    } else {
      issues.push(...loaderErrors);
    }
    // Round-trip serializability runs as a registered rule (roundtripRule in
    // rules/integrity/roundtrip-serialization.ts) — visible in `rules list`, severity-tunable, scoped
    // like every other finding. Its dry-run findings are gathered below, before
    // the rules run.

    if (!system) {
      // Everything below needs an L0 to walk, so this returns early — which means
      // project CONFIGURATION checks (pack resolution, reproducibility) have not
      // run yet. Say so rather than leaving their silence to be discovered: the
      // result is already `valid: false`, so nothing is being passed off as clean,
      // but a reader should not assume the pack set was verified.
      const pending = (extensions.errors.length > 0 || extensions.selectionFailures.length > 0)
        ? ' Extension packs were not checked yet either, and at least one problem is already known there — re-run once the L0 exists.'
        : ' Extension-pack configuration is not checked until the L0 exists.';
      // The file named as it is stored; one that is there but does not read is
      // not missing, and the loader's finding above says why.
      const present = pathExists(aiPathsAt(getProjectRoot()).specsSystem());
      issues.push(issue('error', 'MISSING_SYSTEM_SPEC', present
        ? `The L0 System spec (.wai/specs/.index.yaml) cannot be read, so the tree below it cannot be judged — restore it from version control (\`git checkout -- .wai/specs/.index.yaml\`).${pending}`
        : `The L0 System spec (.wai/specs/.index.yaml) is missing.${pending}`));
      // Every exit folds: the fold's bookkeeping fields never leave validation.
      foldUnparsedReferences(issues);
      return { result: { valid: false, issues, validatorVersion: WAIRON_VERSION }, codeModel };
    }

    // A --subsystem scope that names no loaded subsystem is almost always a typo
    // or a wrong namespace prefix; validating "clean" would silently hide the real
    // tree. Fail with a clear error instead. A scope is valid when a subsystem's id
    // matches it exactly, or a namespaced (subproject) subsystem lives under it.
    if (scopeSubsystem) {
      // A member's key is a scope too, even for a member with no subsystem of
      // its own (a vocabulary project of project-level types).
      const scopeMatches = subsystems.some(
        s => s.id === scopeSubsystem || s.id.startsWith(`${scopeSubsystem}::`),
      ) || projectFamily().nodes.some((n) => n.namespace !== '' && n.namespace === scopeSubsystem);
      if (!scopeMatches) {
        const known = subsystems.map(s => s.id).sort();
        const hint = known.length
          ? ` Known subsystems: ${known.join(', ')}.`
          : ' This project declares no subsystems.';
        issues.push(
          issue(
            'error',
            'SUBSYSTEM_NOT_FOUND',
            `--subsystem "${scopeSubsystem}" matches no subsystem in this project.${hint}`,
            undefined,
            scopeSubsystem,
          ),
        );
        foldUnparsedReferences(issues);
        return { result: { valid: false, issues, validatorVersion: WAIRON_VERSION }, codeModel };
      }
    }

    // A pack that fails to load is an error, never a silent skip — otherwise
    // the gate would quietly run without the doctrine the project declared.
    for (const err of extensions.errors) {
      issues.push(issue('error', 'EXTENSION_LOAD_ERROR', err));
    }

    // The writer's round-trip dry run over every in-scope spec (same
    // relativization, same schema, no I/O), gathered here so the
    // roundtrip-serialization rule reports it from the context. It runs after
    // the loader issues were collected.
    const roundTripIssues = reachOnly ? [] : dryRunSerializeSpecs(isSpecInScope);

    // Register the built-in rules and the loaded pack rules into the rule
    // repository, and read the composed run sequence.
    registerBuiltinRules();
    registerPackRules(extensions.rules);
    const sequence = ruleSequence();
    // Every code the registered rules and the loaded declarative assertions can
    // report: what the lint-allows audit checks lint.allow references against.
    const knownCodes = new Set([
      ...knownIssueCodes().map((rc) => rc.code),
      ...extensions.assertions.map((a) => a.fullCode),
    ]);
    // The codes a rule declares CARRYABLE: the closed set the conformance
    // debt register's entries are checked against, so the register can name
    // measured code-vs-spec debt and nothing else.
    const carryableCodes = new Set(
      knownIssueCodes().filter((rc) => rc.carryable).map((rc) => rc.code),
    );
    // Each code's default severity, so the lint-allows audit can tell an allow
    // naming an error (which no allow covers) from a stale one; the context
    // adds each loaded assertion's own.
    const codeSeverities = new Map(knownIssueCodes().map((rc) => [rc.code, rc.defaultSeverity] as const));
    // Each code's declared measures, what a lint allow's `while` is judged against.
    const codeMeasures = new Map(knownIssueCodes().filter((rc) => rc.measures?.length).map((rc) => [rc.code, rc.measures!]));

    // Steps 29-33: the project graph of this scan — the bound project's own
    // from every root, nothing above it — every contained member's L0 table,
    // and for each producer the bound project's references connect it to,
    // those references mapped onto the producer's public names.
    const family = projectFamily();
    const memberTables = family.nodes
      .filter((n) => n.namespace !== '')
      .map((n) => resolveProjectExports(n.namespace));
    // Step 40: each project's catalogue of external systems, read once per
    // project — the bound project's, and each member project's at its root (a
    // part's subsystems belong to its project's node, which reads for it).
    const catalogues = new Map(
      family.nodes
        .filter((n) => !n.pathExternal)
        .map((n) => [n.namespace, n.namespace === '' ? readCatalogue() : readCatalogue(n.directory)] as const),
    );
    const producers = new Set(family.references.filter((r) => r.consumer === '').map((r) => r.producer));
    const exportUsages = [...producers].map((producer) => exportUsage('', producer));
    // Step 45: what the scan's signature resolution recorded — the loaded
    // specs are already resolved, so the stored form is visible only here.
    const signatures = signatureFacts();
    // Step 46: what the scan's type canonicalisation recorded — the loaded
    // specs already hold canonical text, so the stored spellings are visible
    // only here.
    const typeSpellings = typeSpellingFacts();
    // Step 47: the group tree and the files the groups and their members were read from.
    const groups = loadGroupSpecs().filter((g) => !g.id.includes('::'));
    const specPaths = scanAllSpecs().paths;

    const ctx = buildRuleContext({
      system,
      subsystems,
      components,
      interfaces,
      implementations,
      types,
      groups,
      groupFiles: specPaths.group,
      typeFiles: specPaths.type,
      componentFiles: specPaths.component,
      interfaceFiles: specPaths.interface,
      implementationFiles: specPaths.implementation,
      subsystemFiles: specPaths.subsystem,
      rules,
      projectType,
      scopeSubsystem,
      extensions,
      variants: loadProjectVariants(),
      catalogues,
      // Every subsystem's resolved export table, then the project's: the
      // export-tables rule judges the problems the resolver met.
      exportTables: [
        ...subsystems.map((s) => resolveSubsystemExports(s.id)),
        resolveProjectExports(),
        ...memberTables,
      ],
      projectFamily: family,
      exportUsages,
      signatureFacts: signatures,
      typeSpellingFacts: typeSpellings,
      pinnedExternals,
      bindingModules,
      ...(approvedMemberSurfaces ? { memberApprovedSurfaces: approvedMemberSurfaces } : {}),
      // By-name selections only: a legacy path ref pins nothing to check. A dry
      // run supplies its candidate's; otherwise the stored ones.
      packSelections: packSelections ?? projectPackSelections(),
      // The bound project's own requirements, for their syntax only.
      packRequirements: boundPackRequirements(),
      projectIdentity: boundProjectIdentity(),
      // Stage 8: the bound root's declared members, for member-declarations.
      ...(boundConfig ? { declaredMembers: declaredMembers(boundConfig) } : {}),
      // The bound project's own network, for network-boundaries.
      ...(boundConfig?.network ? { network: boundConfig.network } : {}),
      // The bound project's practice selection, for practice-references.
      ...(boundConfig?.practices ? { practiceSelection: boundConfig.practices } : {}),
      surfaceSnapshots,
      referenceSources: sources,
      // Step 51: hand the context the one reference resolver (the core's pure
      // resolveWith, an in-process call that reads nothing), bound to the
      // sources above: every reference query of the context answers through it.
      resolveWith,
      codeModel,
      roundTripIssues,
      knownIssueCodes: knownCodes,
      issueCodeSeverities: codeSeverities,
      issueCodeMeasures: codeMeasures,
      carryableIssueCodes: carryableCodes,
      issues,
    });

    // spec_validator.reachModel: the same context, no rule run — the
    // project's own reach model, with its own network declaration.
    if (reachOnly) {
      foldUnparsedReferences(issues);
      return { result: { valid: true, issues, validatorVersion: WAIRON_VERSION }, codeModel, reach: projectReach(ctx, boundConfig?.network) };
    }

    // Run the composed sequence against the context.
    for (const rule of sequence) {
      rule.check(ctx);
    }

    // Steps 37-38: a project that declares externals judged them against its
    // pins alone; the hint says the family run composes them. A hint, not a
    // finding: it never changes the verdict.
    const count = pinnedExternals.length;
    const hint = count > 0
      ? `${count} external${count === 1 ? ' was' : 's were'} judged against ${count === 1 ? 'its pin' : 'their pins'} alone; the advisory live comparison reads ${count === 1 ? 'its live producer' : 'their live producers'} (offline); \`wairon validate\` without \`--no-recursive\` composes ${count === 1 ? 'it' : 'them'} against ${count === 1 ? 'its live producer' : 'their live producers'}, and \`wairon externals status\` is the opt-in live gate.`
      : undefined;

    // One broken file is one finding: references into a spec that did not parse
    // are folded into its parse error.
    foldUnparsedReferences(issues);

    // Step 39: the project's verdict — the same from every root.
    return {
      result: {
        valid: issues.every((i) => i.severity !== 'error'),
        issues,
        validatorVersion: WAIRON_VERSION,
        ...(hint ? { hint } : {}),
      },
      codeModel,
      unroutedPortals: portalsWithoutRouter(ctx),
    };
  } finally {
    statusBearing.forEach((s, i) => { s.status = statusSnapshot[i]; });
  }
}

/**
 * ispec_validator.reachModel — the bound project's own reach model: the rule
 * context validateProject builds, from the same loaded specs, without running
 * a rule, projected with the project's own network declaration
 * (reach_model_projector.project). A part judged alone, or a tree with no L0,
 * has no model of its own and answers an empty one. Reads; writes nothing.
 */
export function ownReachModel(options?: ValidationOptions): ReachModel {
  return runOwnersGate(options ?? {}, options?.projectType ?? 'backend', true).reach
    ?? { scope: 'own', networks: [], verbs: [], calls: [], placements: [], topics: [] };
}

/** The bound root's configuration, or null when it has none or it cannot be read. */
function boundConfiguration(): ProjectConfig | null {
  try {
    return loadProjectConfig();
  } catch {
    return null;
  }
}

/** The stand-in timestamp an excerpt's canonical documents (which carry none) are read with. */
const EXCERPT_EPOCH = new Date(0).toISOString();

/** One excerpt document as the spec kind its shape names (as the scan reads a file). */
interface ExcerptSpecs {
  system: SystemSpec | null;
  subsystems: SubsystemSpec[];
  components: ComponentSpec[];
  interfaces: InterfaceSpec[];
  implementations: ImplementationSpec[];
  types: TypeSpec[];
  ids: Set<string>;
}

/** The excerpt's documents read by shape, each through its kind's schema; one that fails it is left out. */
function readExcerptSpecs(excerpt: ParentExcerpt): ExcerptSpecs {
  const out: ExcerptSpecs = { system: null, subsystems: [], components: [], interfaces: [], implementations: [], types: [], ids: new Set() };
  const take = <T extends { id: string }>(list: T[], parsed: { success: boolean; data?: T }): void => {
    if (!parsed.success || !parsed.data) return;
    list.push(parsed.data);
    out.ids.add(parsed.data.id);
  };
  // An excerpt is canonical content: its documents carry no timestamps, which the schemas ask for.
  for (const stored of excerpt.specs) {
    const doc = { createdAt: EXCERPT_EPOCH, updatedAt: EXCERPT_EPOCH, ...stored };
    if ('vision' in doc && !('parentSystem' in doc)) {
      const parsed = SystemSpecSchema.safeParse(doc);
      if (parsed.success) out.system = parsed.data;
    } else if ('parentSystem' in doc) take(out.subsystems, SubsystemSpecSchema.safeParse(doc));
    else if ('componentType' in doc) {
      take(out.components, ComponentSpecSchema.safeParse(doc));
    } else if ('component' in doc) take(out.interfaces, InterfaceSpecSchema.safeParse(doc));
    else if ('contract' in doc) take(out.implementations, ImplementationSpecSchema.safeParse(doc));
    else if ('kind' in doc) take(out.types, TypeSpecSchema.safeParse(doc));
  }
  return out;
}

/** Every key a part's own spec names in a binding position — what its references need judging against. */
function namedKeys(specs: { subsystems: SubsystemSpec[]; components: ComponentSpec[]; interfaces: InterfaceSpec[]; implementations: ImplementationSpec[] }): Map<string, string> {
  const named = new Map<string, string>();
  const add = (key: string | undefined, by: string): void => { if (key && !key.includes('::') && !named.has(key)) named.set(key, by); };
  for (const s of specs.subsystems) (s.trustedLinks ?? []).forEach((l) => add(l.subsystem, s.id));
  for (const c of specs.components) {
    add(c.subsystem, c.id);
    c.dependsOn.forEach((d) => add(d, c.id));
  }
  for (const i of specs.interfaces) {
    add(i.component, i.id);
    // A local implements entry is a binding position like a dependsOn; an alias::name entry is skipped by add.
    (i.implements ?? []).forEach((e) => add(e, i.id));
  }
  for (const impl of specs.implementations) {
    add(impl.contract, impl.id);
    for (const m of impl.methods) for (const step of m.narrative) if (step.type === 'call') add(step.targetComponent, impl.id);
  }
  return named;
}

/**
 * Steps 5-10 of validateProject (stage 8): a part opened alone. Its pinned
 * parent — the lock's parent entry and the excerpt it names, read from the
 * part's own files, never the parent's live tree — is what it is judged
 * against, so the verdict is the same with or without the parent on disk.
 * With an excerpt: the part's own specs are judged, the excerpt's join the
 * rule context as read-only context (findings on them are the parent's), the
 * governing configuration is the excerpt's, the rules flagged needsWholeTree
 * are skipped and named, and a reference the excerpt does not carry is
 * EXTERNAL_CHECK_UNAVAILABLE, never a pass. Without one: PART_UNPINNED, and
 * nothing else is judged — a part's specs mean nothing without its parent.
 */
function judgePartAlone(config: ProjectConfig, scopeSubsystem: string | undefined): OwnersGateRun {
  const root = getProjectRoot();
  const parentId = config.partOf!.project;
  // Step 5: the pinned parent, from the part's own files.
  const pinned = pinnedParent();
  // Steps 6 and 9-10: nothing to judge against.
  if (!pinned?.excerpt) {
    const why = pinned?.problem && !pinned.problem.startsWith('part of') ? ` (${pinned.problem})` : '';
    return {
      result: {
        valid: true,
        validatorVersion: WAIRON_VERSION,
        issues: [issue('warning', 'PART_UNPINNED', `Part of "${parentId}"; validate from the parent${why}. To judge it alone, run \`wairon externals pin\` here while the parent is on disk${config.partOf!.path ? ` (at ${config.partOf!.path})` : ''}.`)],
      },
      codeModel: buildCodeModel([], [], root, [], []),
    };
  }
  // Step 7: the part's own specs judged, the excerpt's as read-only context.
  const excerpt = pinned.excerpt;
  const context = readExcerptSpecs(excerpt);
  const own = {
    subsystems: loadSubsystemSpecs(), components: loadComponentSpecs(), interfaces: loadInterfaceSpecs(),
    implementations: loadImplementationSpecs(), types: loadTypeSpecs(),
  };
  const issues: ValidationIssue[] = [];
  const rulesParsed = RulesConfigSchema.safeParse(excerpt.rules);
  const rules = rulesParsed.success ? rulesParsed.data : undefined;
  const projectType = excerpt.projectType ?? 'backend';
  // Each pack at its pinned version and digest; one that cannot be loaded is unavailable, never judged by another.
  const packs = excerpt.packs as (string | PackSelection)[];
  const extensions = packs.length > 0
    ? loadExtensionsFor(ProjectConfigSchema.parse({ name: '', createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), extensions: { packs, useGlobalPacks: false } }))
    : loadExtensionsFor(ProjectConfigSchema.parse({ name: '', createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() }));
  for (const failure of [...extensions.selectionFailures.map((f) => f.message), ...extensions.errors]) {
    issues.push(issue('warning', 'EXTERNAL_CHECK_UNAVAILABLE', `The parent "${parentId}" governs its parts with a pack this machine cannot load at its pinned version, so its rules were not run here: ${failure}`));
  }
  const ownIds = new Set([...own.subsystems, ...own.components, ...own.interfaces, ...own.implementations, ...own.types].map((s) => s.id));
  const isOwn = (id: string): boolean => ownIds.has(id);
  issues.push(...getLoaderIssues().filter((e) => !e.specId || isOwn(e.specId)));
  // A reference into the parent the excerpt does not carry: unavailable, never a pass.
  for (const [key, by] of namedKeys(own)) {
    if (ownIds.has(key) || context.ids.has(key)) continue;
    issues.push(issue('warning', 'EXTERNAL_CHECK_UNAVAILABLE', `"${by}" names "${key}", which neither this part nor its pinned excerpt of "${parentId}" holds — used since the pin: re-pin with \`wairon externals pin\` while the parent is on disk.`, by));
  }
  // Steps 7-8: the excerpt's documents are stored forms, and a part's own
  // method may take its signature from a parent's, which the part's scan alone
  // could not bind — so both are resolved together, as the scan resolves its
  // own. The facts are this resolution's on the part's own methods, with the
  // restatements and stale texts only the part's stored form shows.
  const ownSignatures = signatureFacts();
  // Step 8: the part's own stored aliases and non-canonical positions — the
  // excerpt's are the parent's, judged by the parent's gate.
  const ownTypeSpellings = typeSpellingFacts();
  const partTypeSpellings: TypeSpellingFacts = {
    respellings: ownTypeSpellings.respellings.filter((r) => isOwn(r.specId)),
    problems: ownTypeSpellings.problems.filter((p) => p.specId === undefined || isOwn(p.specId)),
  };
  const resolved = resolveSignatures(
    [...own.interfaces, ...context.interfaces],
    [...own.components, ...context.components],
    [...own.types, ...context.types],
  );
  const ownInterfaceIds = new Set(own.interfaces.map((i) => i.id));
  const partSignatures: SignatureFacts = {
    sources: [
      ...resolved.facts.sources.filter((f) => ownInterfaceIds.has(f.interfaceId) && f.outcome !== 'restated'),
      ...ownSignatures.sources.filter((f) => f.outcome === 'restated'),
    ],
    staleTexts: ownSignatures.staleTexts,
  };
  // Step 10: the part's reference sources, gathered once: its aliases with
  // their pins, and the parent's pinned excerpt, so a bare name the part's own
  // specs do not hold binds through the excerpt.
  const sources = referenceSources();
  const all = {
    subsystems: [...own.subsystems, ...context.subsystems], components: [...own.components, ...context.components],
    interfaces: resolved.interfaces, implementations: [...own.implementations, ...context.implementations],
    types: resolved.types,
  };
  const system = context.system ?? SystemSpecSchema.parse({ createdAt: EXCERPT_EPOCH, updatedAt: EXCERPT_EPOCH, name: parentId, vision: `The part's parent, "${parentId}" (no L0 pinned).` });
  const codeModel = buildCodeModel(own.implementations, own.types, root, [], []);
  registerBuiltinRules();
  registerPackRules(extensions.rules);
  const sequence = ruleSequence();
  const skipped = sequence.filter((r) => r.needsWholeTree);
  const knownCodes = new Set([...knownIssueCodes().map((rc) => rc.code), ...extensions.assertions.map((a) => a.fullCode)]);
  // A part has no catalogue of its own: it reads its project's, at the parent's root its partOf names.
  const partCatalogues = new Map<string, CatalogueRead>();
  if (config.partOf?.path !== undefined) {
    try {
      partCatalogues.set('', readCatalogue(path.resolve(root, config.partOf.path)));
    } catch {
      // The parent is unreadable: the part reads an empty catalogue, and the pinned-parent findings say why.
    }
  }
  const ctx = buildRuleContext({
    system, ...all, rules, projectType, scopeSubsystem, extensions,
    variants: loadProjectVariants(),
    catalogues: partCatalogues,
    exportTables: [],
    projectFamily: projectFamily(),
    exportUsages: [],
    signatureFacts: partSignatures,
    typeSpellingFacts: partTypeSpellings,
    pinnedExternals: [],
    referenceSources: sources,
    // Step 11: the one reference resolver on the part's rule context, bound to
    // those sources, as the whole-project run registers it.
    resolveWith,
    packSelections: packs.filter((p): p is PackSelection => typeof p !== 'string'),
    packRequirements: [],
    surfaceSnapshots: [],
    codeModel,
    roundTripIssues: dryRunSerializeSpecs(isOwn),
    knownIssueCodes: knownCodes,
    carryableIssueCodes: new Set(knownIssueCodes().filter((rc) => rc.carryable).map((rc) => rc.code)),
    issues,
  });
  for (const rule of sequence) if (!rule.needsWholeTree) rule.check(ctx);
  // Findings on the excerpt's specs are the parent's to judge; an allow whose
  // code only a skipped rule reports could not be matched here, so it is not stale.
  const skippedCodes = skipped.flatMap((r) => r.codes.map((c) => c.code));
  const staleOnlyBySkip = (i: ValidationIssue): boolean =>
    i.code === 'UNUSED_LINT_ALLOW' && skippedCodes.some((code) => i.message.includes(`allows "${code}"`));
  const kept = issues.filter((i) => (!i.specId || !context.ids.has(i.specId)) && !staleOnlyBySkip(i));
  foldUnparsedReferences(kept);
  kept.push(issue('notice', 'PART_JUDGED_ALONE', `This part of "${parentId}" was judged alone against its pinned excerpt (${excerpt.digest}); `
    + `${skipped.length > 0 ? `the whole-system rules ${skipped.map((r) => r.name).join(', ')} were skipped` : 'no rule was skipped'}. The full verdict is the parent's: validate from "${parentId}".`));
  return { result: { valid: kept.every((i) => i.severity !== 'error'), issues: kept, validatorVersion: WAIRON_VERSION }, codeModel, unroutedPortals: portalsWithoutRouter(ctx) };
}

/**
 * The loaded spec objects that a human has approved and that have not moved
 * since — the set presented to the rules as `complete`.
 *
 * Empty when the tree was never approved (authored status stands) and, by
 * construction, excludes anything edited since: those return to draft context
 * on their own, which the one-way on-disk ratchet could never do.
 */
function settledStatusBearing(loaded: {
  subsystems: SubsystemSpec[];
  components: ComponentSpec[];
  interfaces: InterfaceSpec[];
  implementations: ImplementationSpec[];
}): { status?: 'draft' | 'design' | 'complete' }[] {
  let settled: Set<string> | null;
  try {
    settled = settledSpecPaths();
  } catch {
    return []; // an unreadable approval must never break validation
  }
  if (!settled || settled.size === 0) return [];

  const root = getProjectRoot();
  const index = scanAllSpecs();
  // A part's file is approved under `members/<alias>/…` (stage 8).
  const parts = projectFamily().nodes.find((n) => n.namespace === '')?.parts ?? [];
  const rel = (abs: string): string => approvalKeyIn(abs, root, parts);

  const out: { status?: 'draft' | 'design' | 'complete' }[] = [];
  const take = (
    specs: { id: string }[],
    paths: Record<string, string>,
  ): void => {
    for (const spec of specs) {
      const p = paths[spec.id];
      if (p && settled!.has(rel(p))) out.push(spec as { status?: 'draft' | 'design' | 'complete' });
    }
  };
  take(loaded.subsystems, index.paths.subsystem);
  take(loaded.components, index.paths.component);
  take(loaded.interfaces, index.paths.interface);
  take(loaded.implementations, index.paths.implementation);
  return out;
}

/** spec_validator.validateAsComplete — the as-complete gate, always run. */
export function validateAsCompleteFresh(options?: ValidationOptions): ValidationResult {
  // Step 12: the code model, shared with lookups through the code model loader.
  // Steps 18-19: the owner's gate reads the project graph through the core
  // adapter (projectFamily, as validateProject step 45 does: member-refused
  // problems included) and runs the rule sequence over it at full strictness.
  const { result, codeModel } = runOwnersGate({ ...(options ?? {}), treatAllAsComplete: true }, 'backend', false, (impls, types, root, roots, exclude) => codeModelLoader.modelFor(impls, types, root, [...roots], [...exclude]).model);
  // Steps 15-16: the code half summarized apart, with the analyzer that took
  // it — never removed from the issues; the lock partitions with designOnly.
  const sequence = ruleSequence();
  // Step 16: the packages the reached own catalogue entries declare are code tuning too.
  let catalogue: Pick<GateConfig, 'catalogueFolder' | 'externalSystems'> = {};
  try {
    const config = loadProjectConfig();
    if (config) catalogue = catalogueGateOf(config);
  } catch { /* a configuration that fails its schema: no catalogue tuning */ }
  const doctrineDigest = analyzerDigest(sequence, { rules: options?.rules ?? projectRules(), ...catalogue });
  return { ...result, validatorVersion: WAIRON_VERSION, analysis: codeAnalysisOf(result, sequence, codeModel, doctrineDigest) };
}

/** The bound project's rule tuning, when its configuration reads. */
function projectRules(): RulesConfig | undefined {
  try {
    return loadProjectConfig()?.rules;
  } catch {
    return undefined;
  }
}

/** The weakest grade first: a clean result is only as strong as the least exact file it read. */
const GRADE_ORDER: AnalysisGradeLabel[] = ['generic', 'pattern', 'exact'];

/** The weakest analysis grade the code model applied to any analyzed file; `none` when it analyzed none. */
function weakestGrade(codeModel: CodeModel): AnalysisGradeLabel {
  const grades = codeModel.files
    .filter((f) => f.status === 'analyzed' && f.analysisGrade)
    .map((f) => GRADE_ORDER.indexOf(f.analysisGrade as AnalysisGradeLabel));
  return grades.length ? GRADE_ORDER[Math.min(...grades)] : 'none';
}

/** The code half of a run: the codes code-judging rules declare, and how many of each severity it reported. */
function codeAnalysisOf(
  result: ValidationResult,
  sequence: SddRule[],
  codeModel: CodeModel,
  doctrineDigest: string,
): CodeAnalysis {
  const codes = [...new Set(sequence.filter(judgesCode).flatMap((r) => r.codes.map((c) => c.code)))].sort();
  const codeSet = new Set(codes);
  const count = (severity: IssueSeverity): number =>
    result.issues.filter((i) => codeSet.has(i.code) && i.severity === severity).length;
  return {
    analyzer: { validatorVersion: WAIRON_VERSION, doctrineDigest, grade: weakestGrade(codeModel) },
    codes,
    errors: count('error'),
    warnings: count('warning'),
    notices: count('notice'),
  };
}

/**
 * ispec_validator/ivalidator_portal.builtinProfileIds — the ids of wairon's
 * built-in architectural profiles: the built-in half of the profiles a
 * projectType may name. A copy of the rule set's own constant, so a caller can
 * never mutate it.
 */
export function builtinProfileIds(): string[] {
  return [...BUILTIN_PROFILES];
}

/**
 * ispec_validator/ivalidator_portal.builtinProjectKinds — the built-in
 * composite project kinds: legal projectType values that are not
 * architectural profiles and carry no doctrine of their own.
 */
export function builtinProjectKinds(): string[] {
  return [...PROJECT_KINDS];
}

/**
 * The approval identity a lock records and every staleness check compares
 * (ispec_validator/ivalidator_portal.computeApprovalId): the project's OWN
 * DESIGN identity (code linkage, readiness and timestamps out) together with
 * its policy — project type, design rule tuning, `composition`, network and
 * pack selections — and each half of it digested on its own as `parts`.
 * Every input is the bound project's own: never an ancestor's state, never a
 * member's, never anything it consumes. The validator computes it because the
 * policy it projects is the validator's to read; core only compares a lock
 * against the identity its caller passes (readLockState).
 */
export function computeApprovalId(): StateId {
  // Step 1: the whole scan, so the identity reads one consistent tree.
  scanAllSpecs();
  // Step 2: the own design identity, a member's specs never in it.
  const design = computeOwnDesignId();
  // Steps 3-5: the project's configuration is its policy. A configuration
  // that fails its schema contributes nothing, and the design identity still
  // stands on its own.
  let gate: GateConfig = {};
  try {
    const config = loadProjectConfig();
    if (config) {
      gate = {
        projectType: config.projectType,
        rules: config.rules,
        composition: config.composition ?? null,
        // Only when declared: an undeclared network leaves the digest as it was.
        ...(config.network ? { network: config.network } : {}),
        selections: packSelectionsOf(config),
        // Step 4: the catalogue its reaches resolve to.
        ...catalogueGateOf(config),
      };
    }
  } catch { /* a configuration that fails its schema: an empty gate config */ }
  // Steps 6-7: the built-in rules are read only to tell the code-judging severity overrides apart.
  registerBuiltinRules();
  const builtin = ruleSequence();
  // Steps 8-10: the identity, and each half of it on its own.
  return {
    ...computeApprovalIdentity(design, builtin, gate),
    parts: approvalParts(design, builtin, gate),
  };
}

/**
 * The catalogue half of the policy: the folder project.yaml names when it
 * names one (a shared catalogue, whose content stays live), else the entries
 * of the own catalogue the project's own implementations reach, in id order.
 * Nothing when nothing is reached, so such a project keeps its identity.
 */
function catalogueGateOf(config: NonNullable<ReturnType<typeof loadProjectConfig>>): Pick<GateConfig, 'catalogueFolder' | 'externalSystems'> {
  if (config.catalogue !== undefined) return { catalogueFolder: config.catalogue };
  const reached = new Set(
    loadImplementationSpecs()
      .filter((impl) => !impl.id.includes('::'))
      .flatMap((impl) => implementationReaches(impl).map((reach) => reach.system)),
  );
  if (reached.size === 0) return {};
  return reachedCatalogueGate(reached, readCatalogue().entries);
}

/** The catalogue policy of the own entries a project's implementations reach, in id order; nothing when none is reached. */
function reachedCatalogueGate(reached: ReadonlySet<string>, entries: readonly ExternalSystem[]): Pick<GateConfig, 'externalSystems'> {
  const own = entries.filter((entry) => reached.has(entry.id));
  return own.length > 0 ? { externalSystems: [...own].sort((a, b) => compareOrdinal(a.id, b.id)) } : {};
}

/** The text at a project-relative path in a set of files keyed by such paths (either slash). */
function textAt(files: Readonly<Record<string, string>>, relative: string): string | undefined {
  for (const [key, text] of Object.entries(files)) if (key.replace(/\\/g, '/') === relative) return text;
  return undefined;
}

/**
 * spec_validator.policyPartsOf — the approval identity's policy parts (rules,
 * composition, network, selections, catalogue: every part but design) for a
 * project's files handed in rather than read from the bound root, projected
 * exactly as computeApprovalId projects them, so they compare with a lock
 * record's parts. The files are project.yaml, the catalogue folder's entry
 * files and the own implementation spec files (for the catalogue entries they
 * reach), by path relative to the project root. A project.yaml that fails its
 * schema answers no policy part.
 */
export function policyPartsOf(files: Readonly<Record<string, string>>): Record<string, string> {
  // Step 1: project.yaml with the ProjectConfig schema and its defaults.
  const text = textAt(files, '.wai/project.yaml');
  if (text === undefined) return {};
  let config: ReturnType<typeof ProjectConfigSchema.parse>;
  try {
    config = ProjectConfigSchema.parse(parseYaml(text));
  } catch {
    return {};
  }
  // Step 2: the catalogue entries and the reaches of the own implementations.
  let catalogue: Pick<GateConfig, 'catalogueFolder' | 'externalSystems'> = {};
  if (config.catalogue !== undefined) {
    catalogue = { catalogueFolder: config.catalogue };
  } else {
    const reached = new Set<string>();
    const entries: ExternalSystem[] = [];
    const folder = `${catalogueFolder(config)}/`;
    for (const [key, body] of Object.entries(files)) {
      const rel = key.replace(/\\/g, '/');
      try {
        if (/(?:^|\/)specs\/implementations\//.test(rel)) {
          const impl = parseYaml(body) as { id?: unknown; reaches?: unknown } | null;
          if (impl && typeof impl.id === 'string' && !impl.id.includes('::') && Array.isArray(impl.reaches)) {
            for (const reach of implementationReaches({ reaches: impl.reaches.map(String) })) reached.add(reach.system);
          }
        } else if (rel.startsWith(folder) && rel.endsWith('.yaml') && !rel.slice(folder.length).includes('/')) {
          const entry = ExternalSystemSchema.safeParse(parseYaml(body));
          if (entry.success) entries.push(entry.data);
        }
      } catch { /* a file that does not parse names nothing, as the readers skip it */ }
    }
    if (reached.size > 0) catalogue = reachedCatalogueGate(reached, entries);
  }
  // Step 3: the gate config exactly as computeApprovalId takes it.
  const gate: GateConfig = {
    projectType: config.projectType,
    rules: config.rules,
    composition: config.composition ?? null,
    ...(config.network ? { network: config.network } : {}),
    selections: packSelectionsOf(config),
    ...catalogue,
  };
  // Steps 4-5: the built-in rules, whose sequence tells the code-judging overrides apart.
  registerBuiltinRules();
  const builtin = ruleSequence();
  // Step 6: each half digested on its own; the design is judged spec by spec.
  const { design: _design, ...policy } = approvalParts({ algorithm: 'sha256-design-2', digest: '' }, builtin, gate);
  // Step 7.
  return policy;
}

/** A configuration's pack selections as the policy states them: name, declared version, scope. */
function packSelectionsOf(config: NonNullable<ReturnType<typeof loadProjectConfig>>): NonNullable<GateConfig['selections']> {
  return (config.extensions?.packs ?? []).map((entry) => ({
    // A path reference names its pack by the file's stem, as declaredPackNames reads it.
    name: typeof entry === 'string' ? entry.split(/[\\/]/).pop()!.replace(/\.(ya?ml|cjs|js)$/i, '') : entry.name,
    ...(typeof entry === 'object' && entry.version !== undefined ? { version: entry.version } : {}),
    scope: 'project',
  }));
}

/**
 * ispec_validator/ivalidator_portal.resolvedPacks — the bound project's
 * selected extension packs as they resolve now, keyed by pack name: each
 * selection's declared version, the version its manifest resolved to, where it
 * resolved from, and its doctrine digest (approval_identity.packContents).
 * What `wairon lock` and `wairon pack sync` record in the inputs lock; a
 * selection that does not load is left out (it is an input debt, never a
 * recorded pack). Writes nothing.
 */
export function resolvedPacks(): Record<string, LockedPack> {
  // Step 1: the project's own pack entries, in configured order.
  const configured = loadProjectConfig()?.extensions?.packs ?? [];
  // Step 2: the packs those entries name, as loaded.
  const extensions = loadProjectExtensions();
  // A load that failed as a whole is never a project without packs.
  const whole = extensions.failures.find((f) => f.pack === undefined);
  if (whole) throw new PacksNotLoaded(whole.reason);
  // Step 3: each loaded pack's doctrine digest.
  const digests = packContents(extensions);
  // Step 4: one LockedPack per pack that loaded, by the pack's own name; a
  // later entry that gives the same pack stands for it.
  const out: Record<string, LockedPack> = {};
  const root = getProjectRoot();
  for (const pack of extensions.packs) {
    // The packs wairon ships are its own content, never a project's input.
    if (pack.scope === 'builtin') continue;
    const digest = digests[pack.name];
    if (digest === undefined) continue;
    // Read against the entry the loader recorded the pack for, never a selection of the
    // pack's name: the loader answers one record per configured entry, in their order.
    const entry = configured[extensions.entries.findIndex((e) => e.pack === pack)];
    const selection = typeof entry === 'object' ? entry : undefined;
    // The bundled path relative to the project root: the record is committed,
    // and an absolute path (or one inside an upgrade's rehearsal copy) would
    // differ per checkout. A bundle ref is absolute, a path ref as written.
    const relative = path.relative(root, path.resolve(root, pack.ref)).split(path.sep).join('/');
    out[pack.name] = {
      ...(selection?.version !== undefined ? { declared: selection.version } : {}),
      ...(pack.version !== undefined ? { resolved: pack.version } : {}),
      // The selection's recorded source, else the bundled path, else the install location's kind.
      source: selection?.source ?? (`/${relative}`.includes('/.wai/packs/') ? relative : 'installed'),
      digest,
    };
  }
  // Step 5.
  return out;
}

/** The live members' approved surfaces, or none when they cannot be read (no git, an unreadable tree): never a failure of the gate. */
function memberApprovedSurfacesOrNone(): Record<string, import('../models/specs.js').SurfaceSnapshot> | undefined {
  try {
    return memberApprovedSurfaces();
  } catch {
    return undefined;
  }
}

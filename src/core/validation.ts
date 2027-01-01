import { ProjectConfig, RulesConfig } from '../models/project.js';
import { Registry } from '../models/registry.js';
import type { ReachModel } from '../models/reach.js';

// family_validator: the family run the portal forwards validateFamily to.
import * as familyValidator from './family-validation.js';
import * as validationMemo from './validation-memo.js';
import * as validationRunner from './validation-gate-runner.js';
import * as codeModelLoader from './lookup/code-model-loader.js';
import type { ValidationLimits } from './validation-gate-runner.js';
import type { RootRelease } from '../utils/root-release.js';
export type { ValidationLimits, RootRelease };
import type { SddRule } from './rules/index.js';
import * as specValidator from './spec-validator.js';

// validator_portal: the write-boundary half of the rule set — judge one
// component before it is written. The spec validator realizes it in
// rules/candidate.ts; it is published here, on the validator's entry point, so
// callers reach it through the portal.
export { validateComponentCandidate, introducedFindings } from './rules/candidate.js';
import type { LoadedExtensions } from './extensions.js';
import type { PackSelection } from '../models/project.js';
// pack_impact: the pre-write pack measurement the portal forwards to.
import * as packImpact from './pack-impact.js';
// spec_search and reference_finder: the lookups the portal forwards searchSpecs and findReferences to.
import * as specSearch from './lookup/spec-search.js';
import * as referenceFinder from './lookup/reference-finder.js';
import type { LookupSearchResult, LookupReferencesResult } from '../models/lookup.js';
import type { PackCandidate, PackDoctrine, PackImpact } from '../models/pack-impact.js';
import type { ExtensionPack } from './extensions.js';
import type { IssueSeverity } from './rules/types.js';
import type { StateId } from './statehash.js';
import type { CodeAnalysis, ProjectApproval } from '../models/lock.js';
import type { LockedPack, PinnedExternal, ProjectRelations } from '../models/specs.js';
import { WAIRON_VERSION } from '../config/defaults.js';
import type { MethodImplementation, ReferenceResolution } from '../models/index.js';
import type { TestsToRevisit } from './source-analysis.js';
import { StageGate, type StageCheck, type StageHolding } from '../validator/stages.js';
import { PromotionGate } from '../validator/promotion-gate.js';
import type { ApprovalApprover } from './approval-settings.js';
import type { ProducerStageVersion, PromotionOutcome, PromotionRun } from '../models/stages.js';

export type { TestsToRevisit };

/**
 * ispec_validator/ivalidator_portal.findTestsReferencing — the tests that
 * encode a given set of methods. Forwarded to the spec validator.
 */
export function findTestsReferencing(
  methods: ReadonlyArray<Pick<MethodImplementation, 'name' | 'symbol'>>,
  projectRoot: string,
  testRoots: readonly string[],
  siblingNames?: ReadonlyMap<string, ReadonlySet<string>>,
): TestsToRevisit[] {
  return specValidator.findTestsReferencing(methods, projectRoot, testRoots, siblingNames);
}

/**
 * ispec_validator/ivalidator_portal.searchSpecs — find design elements from whatever the caller holds.
 * Forwarded to the spec search. Read-only.
 */
export function searchSpecs(query: string, limit?: number): LookupSearchResult {
  return specSearch.find(query, limit);
}

/**
 * ispec_validator/ivalidator_portal.findReferences — everything that refers to one element, graded by evidence.
 * Forwarded to the reference finder. Read-only.
 */
export function findReferences(target: string, includeText?: boolean): LookupReferencesResult {
  return referenceFinder.collect(target, includeText);
}

// ---------------------------------------------------------------------------
// Validation
//
// The SDD conformance checks themselves live in ./rules/ as a registry of
// documented SddRule modules (the "custom linter"). This module is the public
// entry point: it loads the spec tree, surfaces loader issues, builds the rule
// context, and runs the registry. Registry/topology and project-config
// validation (non-SDD) also live here.
// ---------------------------------------------------------------------------

export interface ValidationIssue {
  /**
   * After project and profile overrides. A `notice` is reported like any other
   * finding but never makes a result invalid (`valid` counts errors only) and
   * never fails `--ci`.
   */
  severity: IssueSeverity;
  code: string;
  message: string;
  /** Optional: agent id related to the issue */
  agentId?: string;
  specId?: string;
  /**
   * True when this issue was raised in a draft/design context — i.e. the spec
   * it concerns (or an ancestor) is not yet complete. Rules that already know
   * this (e.g. DRAFT_COMPONENT_WARNING, UNUSED_COMPONENT on a draft component)
   * surface it so downstream policy — like the --ci gate — can waive warnings
   * that merely reflect declared, unfinished work without silencing the rule.
   */
  draftContext?: boolean;
  /**
   * On a finding about a cross-project reference: how the owner's gate
   * resolved it (outcome, owner, call site, canonical target, input digest,
   * reason), decided before the severity.
   */
  resolution?: ReferenceResolution;
  /**
   * On a finding about a reference: the spec it points INTO, as `<kind>:<id>`
   * (`component:x`, `subsystem:x`, `interface:x`, `contract-of:<component>`).
   * When that spec exists but failed to parse, the finding is folded into the
   * parse error (foldUnparsedReferences).
   */
  target?: string;
  /**
   * The site inside the spec the finding reports, when its rule names one (a contract method, an
   * import edge): the same value a lint.allow `at` must name to cover it.
   */
  at?: string;
  /**
   * On a loader finding for a spec file that exists but did not parse: which
   * spec it was, so references into it are not judged against a hole.
   * `component` is the owning component an interface file names, when the
   * file got far enough to say.
   */
  unparsed?: { kind: string; id: string; component?: string };
  /**
   * In a family run: the key of the project whose gate (or whose external,
   * for a composition finding) the finding belongs to — '' for the family
   * root. Absent on the owner's own run.
   */
  project?: string;
  /**
   * True on a finding reported beside a gate rather than by it — the live
   * comparison of an external with its producer (family_validator.advise).
   * Printed and counted with its severity, but never part of a failure
   * decision: `valid` and `validate --ci` both ignore it, because the pin is
   * the reproducible gate and a live producer is not.
   */
  advisory?: boolean;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  /**
   * The wairon release of the process that ran the validation (WAIRON_VERSION),
   * set by validateProject, validateAsComplete and validateFamily alike, so a
   * reading can be dated. Not an input of the gate identity, never a finding.
   */
  validatorVersion: string;
  /**
   * One line, never a finding. The owner's gate: present when the project
   * declares externals, saying they were judged against their pins alone and
   * that `validate` without `--no-recursive` composes them against their live
   * producers. A family run: present when externals were left out because their
   * producers lie outside the run's reach, naming what widens it.
   */
  hint?: string;
  /**
   * A family run only: one line per selected project (the root first, then its
   * members in scan order) with its own gate's totals. Absent on the owner's
   * gate.
   */
  projects?: ProjectVerdict[];
  /**
   * The as-complete run only (validateAsComplete): the code-conformance half
   * summarized with the analyzer that produced it. Absent on the owner's gate
   * and on a family run.
   */
  analysis?: CodeAnalysis;
  /**
   * One line, never a finding: how the owner's gate read the code — the
   * weakest grade any file was read at and, at exact grade, the compiler and
   * whose copy it is; or that no source file the design names exists yet.
   * `wairon validate` prints it; sdd_validate_tree carries it in its hint.
   */
  codeReading?: string;
  /**
   * The same reading in a few words, per language — its grade and what it did
   * not check — for the closing verdict line: a pass says how much it read.
   */
  codeCompact?: string;
  /**
   * A family run only: the aliases of the bound project's externals the run
   * composed as part of its gate (their producers in reach) — the advisory
   * live comparison skips them, so they get no second word.
   */
  composed?: string[];
}

/**
 * project_verdict — one project's line in a family run: which project it is,
 * where it lives, and the totals of its own gate's verdict, which the family
 * run carries verbatim under the project's key.
 */
export interface ProjectVerdict {
  /** The project's key in the family root's scan ('' for the root itself). */
  key: string;
  /** The project's effective id. */
  id?: string;
  /** The project's root directory. */
  directory: string;
  /** Whether its own gate found no error. */
  valid: boolean;
  errors: number;
  warnings: number;
  notices: number;
  /** How its own gate read its code (ValidationResult.codeReading). */
  codeReading?: string;
  /** The same in a few words (ValidationResult.codeCompact). */
  codeCompact?: string;
}

// ---------------------------------------------------------------------------
// SDD Spec Tree Validation (rule run entry point)
// ---------------------------------------------------------------------------

export interface ValidationOptions {
  rules?: RulesConfig;
  projectType?: string;
  scopeSubsystem?: string;
  /**
   * At a project that declares members: how many member levels the run
   * reaches. Absent, every level (the family run); 0, the owner's gate alone;
   * n, the family run selecting that many levels.
   */
  memberDepth?: number;
  /**
   * Pre-loaded extension packs (the programmatic-wrapper path). When omitted,
   * the packs declared in the project's own config are loaded — so CLI and
   * MCP callers get pack rules/profiles/languages without passing anything.
   */
  extensions?: LoadedExtensions;
  /**
   * Validate at FULL strictness: treat every spec as `complete`, so the
   * completeness rules that relax to warnings while draft/design apply as
   * errors. This is the as-complete gate behind `wairon lock`. The flip must
   * happen INSIDE the validation run — clearLoaderIssues() invalidates the
   * spec cache, so any status mutation done before calling in is lost to the
   * rescan (statuses are restored before returning, so the flip is never
   * observable to later callers).
   */
  treatAllAsComplete?: boolean;
  /**
   * Ask for the family run explicitly (`validate --family`, MCP `family:
   * true`). It is what widens the run's reach: at a member, or at a project
   * whose externals' producers lie outside the bound root (a `../` sibling, a
   * git checkout), the walk up and out to them is then explicit, and still
   * reach-gated. Omitted, a project that declares members or externals runs
   * its family (its own externals composed within the bound root) and any
   * other project runs its owner's gate (validation_options.selectsFamily).
   */
  family?: boolean;
  /**
   * The by-name pack selections the pack rules judge. Omitted, the project's
   * own stored selections are read. Given only by a dry run that judges a
   * candidate configuration it has not written (pack_impact.measure), together
   * with that candidate's rules, projectType and loaded extensions.
   */
  packSelections?: PackSelection[];
  /**
   * The bound root is a private copy discarded after the run (a rehearsed
   * write's, a family migration's, the upgrade plan's), so the result is
   * remembered neither in memory nor on disk. Changes nothing in the verdict.
   */
  rehearsal?: boolean;
}

/**
 * ispec_validator/ivalidator_portal.validateProject — the owner's gate (stage
 * 4): judge the bound project from its own files alone — its specs, its
 * configuration and doctrine, its code, its lock, its externals lock and
 * pinned snapshots, and the export tables of the members it contains — and
 * nothing else. It never walks up to a parent, never reads a sibling's live
 * tree and discovers nothing, so a project's verdict is the same from every
 * root and with or without its family on disk. A contained member's own specs
 * are never judged here: its gate judges them under its own configuration.
 */
export function validateProject(
  options?: RulesConfig | ValidationOptions,
  projectType: string = 'backend'
): ValidationResult {
  // validator_portal Step 1: the validation memo answers the last identical run
  // while nothing the gate reads has changed, and otherwise runs the gate.
  return validationMemo.validateProject(options, projectType);
}

/**
 * ivalidator_portal.reachModel — forwards to family_validator.reachModel: what
 * reaches each Portal verb of the bound project (or, at a project that
 * declares members, of its family), and from where. The one input of every
 * derived networking output. Writes nothing; callers grant the reach first.
 */
export function reachModel(options: ValidationOptions): ReachModel {
  return familyValidator.reachModel(options);
}

/**
 * Validate the tree at FULL strictness — treating every spec as `complete`, so
 * the completeness rules that relax to warnings while draft/design apply as
 * errors — WITHOUT mutating anything on disk. This is the as-complete gate that
 * `wairon lock` and the hosting lock require: a draft tree can "pass" a normal
 * validate yet break the moment it is frozen, so lock must gate on this.
 *
 * The status flip lives inside validateProject (treatAllAsComplete) because
 * validation begins by invalidating the spec cache (clearLoaderIssues), which
 * would discard any objects mutated out here before the rules ever saw them —
 * exactly the silent degradation this wrapper previously suffered from.
 */
/**
 * validator_portal.validateAsComplete — the as-complete gate, answered by the
 * validation memo from the last identical as-complete run while nothing it
 * reads has changed, otherwise run fresh.
 */
export function validateAsComplete(options?: ValidationOptions): ValidationResult {
  return validationMemo.validateAsComplete(options);
}

/**
 * validator_portal.validateProjectAsync — the owner's gate for the bound
 * project, run on the validation thread so a serving process keeps answering.
 */
export function validateProjectAsync(options?: ValidationOptions): Promise<ValidationResult> {
  return validationRunner.run('owner', options);
}

/** validator_portal.validateAsCompleteAsync — the as-complete gate, run on the validation thread. */
export function validateAsCompleteAsync(options?: ValidationOptions): Promise<ValidationResult> {
  return validationRunner.run('as_complete', options);
}

/**
 * validator_portal.warm — start both gates for the bound project on the
 * validation thread without waiting; a failure is ignored (the page asks again).
 */
export function warm(options?: ValidationOptions): void {
  validationRunner.run('as_complete', options).catch(() => undefined);
  validationRunner.run('owner', options).catch(() => undefined);
}

/** validator_portal.stopBackground — stop the validation thread when it runs. */
export function stopBackground(): Promise<void> {
  return validationRunner.stop();
}

/**
 * validator_portal.releaseRoot — give back the memory the validator holds for
 * the roots released, never under a root still held: this process's
 * remembered runs, code models and file digests, and the same inside every
 * live validation thread (which also releases the workspaces its jobs looked
 * up only for the release's session). The threads release in the background,
 * each after the jobs before it; a failure there only keeps memory held.
 */
export function releaseRoot(release: RootRelease): void {
  // Step 1: this process's remembered runs for the roots to release.
  validationMemo.releaseRemembered(release);
  // Step 2: this process's code models and file digests under them.
  codeModelLoader.releaseRoot(release);
  // Step 3: every live validation thread releases them too.
  validationRunner.releaseRoot(release).catch(() => undefined);
  // Step 4: released.
}

/**
 * validator_portal.limitValidation — set how this process runs its validation
 * threads from now on (how many at once, whether one ends when idle, the heap
 * limit of each); until called, one thread that lives as long as the process,
 * with Node's default heap.
 */
export function limitValidation(limits: ValidationLimits): void {
  // Step 1: hand the limits to the validation runner.
  validationRunner.limit(limits);
  // Step 2: limited.
}

/**
 * ivalidator_portal.validateFamily — the family run: every selected project's
 * own gate verbatim under its project key, the composition of each project's
 * externals against their live producers, and the family checks. `wairon
 * validate` at a project that declares members, and `--family` anywhere, call
 * this; the owner's gate is validateProject. It forwards to the family
 * validator, which keeps the owner's gate a pure function of one project.
 */
export function validateFamily(options: ValidationOptions): ValidationResult {
  return { ...familyValidator.run(options), validatorVersion: WAIRON_VERSION };
}

/**
 * ivalidator_portal.measurePackImpact — what one pack write would change on
 * the bound project, measured before it happens: the pack's doctrine against
 * wairon's defaults, the profiles of it that would govern, and the owner's-gate
 * findings that differ between the current and the candidate configuration.
 * Writes nothing. Forwarded to the pack impact workflow.
 */
export function measurePackImpact(candidate: PackCandidate): PackImpact {
  return packImpact.measure(candidate);
}

/**
 * ivalidator_portal.measurePackDoctrine — what one pack changes against
 * wairon's defaults, with no project to validate. Writes nothing. Forwarded to
 * the pack impact workflow.
 */
export function measurePackDoctrine(manifest: ExtensionPack): PackDoctrine {
  return packImpact.doctrine(manifest);
}

/**
 * ivalidator_portal.familyApprovals — the bound project's approvals: its own
 * approval state and inputs, and each member's within `depth` levels, each
 * computed at that member's own root. The one source the lock workflow,
 * `wairon status`, `wairon lock-check` and sdd_get_status read, so they
 * cannot disagree. Writes nothing; a hosted caller gates on reach
 * itself before asking about a family.
 */
export function familyApprovals(depth?: number): ProjectApproval[] {
  return familyValidator.projectApprovals(depth);
}

/**
 * ivalidator_portal.familyRelations — the bound family's relation health: each
 * project's externals status read at its own root, stamped with when, a project
 * that could not be opened answered with its reason. What the canvas colours
 * its consumption edges from. Writes nothing; callers grant the reach first.
 */
export function familyRelations(): ProjectRelations[] {
  return familyValidator.familyRelations();
}

/**
 * ivalidator_portal.unpinnedExternals — the bound project's declared hosted
 * and git externals (and referenced git or hosted members) holding no pin,
 * each with its problem: never pinned, or a lock entry whose snapshot file is
 * missing or unreadable (family_validator.unpinned). An input debt: `wairon
 * lock` pins these before it approves. Writes nothing.
 */
export function unpinnedExternals(): PinnedExternal[] {
  return familyValidator.unpinned();
}

/**
 * ivalidator_portal.unrecordedExternalUses — the uses of each pinned external
 * of the bound project that its pin does not record ("used now, but not in
 * the lock"), keyed by alias (family_validator.unrecorded): what `wairon lock`
 * refuses to approve over, exactly as it refuses a never-pinned external.
 * Writes nothing.
 */
export function unrecordedExternalUses(): Record<string, string[]> {
  return familyValidator.unrecorded();
}

/**
 * ivalidator_portal.implementsProblem — what `validate` would say of a
 * contract declaring `implements: <ref>`, without writing it (one sentence
 * prefixed with its code, or null): what sdd_update_spec reports on a write,
 * a dry run included, that sets `implements`. Writes nothing.
 */
export function implementsProblem(ref: string): string | null {
  return familyValidator.implementsProblem(ref);
}

/**
 * ivalidator_portal.adviseExternals — the advisory live comparison of the
 * bound project's externals the run did not compose (family_validator.advise):
 * EXTERNAL_LIVE_INCOMPATIBLE, EXTERNAL_DRIFTED, EXTERNAL_STAGE_UNKNOWN and
 * EXTERNAL_LIVE_UNCOMPARED, every one marked advisory. Plain `validate`, `status` and their MCP twins
 * append it beside the gate's own findings; it never decides `valid` or `--ci`.
 */
export function adviseExternals(composed?: string[]): ValidationIssue[] {
  return familyValidator.advise(composed);
}

/**
 * ivalidator_portal.adviseNetwork — the family root's network findings on a
 * member validated on its own (family_validator.adviseNetwork), every one
 * marked advisory. Plain `validate` and `sdd_validate_tree` append it beside a
 * member's owner-gate findings when the run was not a family run; it never
 * decides `valid` or `--ci`.
 */
export function adviseNetwork(options: ValidationOptions, already?: ValidationIssue[]): ValidationIssue[] {
  return familyValidator.adviseNetwork(options, already);
}

/** ivalidator_portal.validateRegistry — forwarded to the spec validator. */
export function validateRegistry(registry: Registry, rules: RulesConfig): ValidationResult {
  return specValidator.validateRegistry(registry, rules);
}

/** ivalidator_portal.validateProjectConfig — forwarded to the spec validator. */
export function validateProjectConfig(config: ProjectConfig): ValidationResult {
  return specValidator.validateProjectConfig(config);
}

/** ivalidator_portal.listRules — forwarded to the spec validator, which composes the active rule set. */
export function listRules(): SddRule[] {
  return specValidator.listRules();
}

/** ivalidator_portal.builtinProfileIds — forwarded to the spec validator. */
export function builtinProfileIds(): string[] {
  return specValidator.builtinProfileIds();
}

/** ivalidator_portal.builtinProjectKinds — forwarded to the spec validator. */
export function builtinProjectKinds(): string[] {
  return specValidator.builtinProjectKinds();
}

/** ivalidator_portal.computeApprovalId — forwarded to the spec validator, which gathers the gate identity. */
export function computeApprovalId(): StateId {
  return specValidator.computeApprovalId();
}

/** ivalidator_portal.resolvedPacks — forwarded to the spec validator. */
export function resolvedPacks(): Record<string, LockedPack> {
  return specValidator.resolvedPacks();
}

/** ivalidator_portal.stageCheck — forwarded to the promotion gate: `wairon stage check <stage>`, the CI gate on a stage branch. */
export function stageCheck(stage: string, by: ApprovalApprover, search?: string[]): StageCheck {
  return new PromotionGate().check(stage, by, search);
}

/** ivalidator_portal.stageVersions — forwarded to the stage gate: every stage with what it holds and, with full, all its versions. */
export function stageVersions(full: boolean): StageHolding[] {
  return new StageGate().versions(full);
}

/**
 * ivalidator_portal.stageProducerVersions — forwarded to the stage gate: the
 * version each staged external's producer holds at its stage now, for the pin
 * and the live comparison to take.
 */
export function stageProducerVersions(offline?: boolean): ProducerStageVersion[] {
  return new StageGate().producerVersions(offline);
}

/**
 * ivalidator_portal.stagePromote — forwarded to the promotion gate: one gated
 * promotion into a stage store, for the CLI's git-less `wairon promote` and the
 * hosted promotion alike.
 */
export function stagePromote(run: PromotionRun): PromotionOutcome {
  return new PromotionGate().promote(run);
}

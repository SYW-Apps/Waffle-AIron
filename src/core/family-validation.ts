
import { files } from '../io/index.js';
import { WAIRON_VERSION } from '../config/defaults.js';
import * as path from 'path';
import { getHostedLookup, getProjectRoot, getRequestParentReach, runWithProjectBinding, runWithProjectRoot, type HostedRecordLookup } from '../utils/fs.js';
// spec_validator: the owner's gate every selected project runs, and the gate
// identity a member's lock is compared with.
import type {
  ProjectVerdict,
  ValidationIssue,
  ValidationOptions,
  ValidationResult,
} from './validation.js';
import { validateProject } from './validation-memo.js';
import { ownReachModel, computeApprovalId } from './spec-validator.js';
// validator_core_adapter and validator_surfaces_adapter: every name this
// workflow takes from another subsystem lands on the adapter's own module.
import {
  projectFamily,
  loadProjectConfig,
  readLockRecord,
  readInputsLock,
  loadProjectExtensions,
  packManifest,
  loadSubsystemSpecs,
  holdsDesign,
  loadComponentSpecs,
  loadInterfaceSpecs,
  loadImplementationSpecs,
  loadTypeSpecs,
  resolveChainingParent,
  resolveProjectExports,
  resolveReference,
} from './adapters/validator-core.js';
import type { ReferenceAnswer } from '../models/references.js';
import type { PinnedExternal } from '../models/specs.js';
import { getExternalsStatus, listPinnedExternals, lockedPacks, memberStatuses, unrecordedUses } from './adapters/validator-surfaces.js';
import { packContents } from './rules/approval-identity.js';
import { dependencyCycles, declaredExternals, declaredMembers, familyNode, keyIn, relationHealth, type AuthoredReference, type ExternalStatus, type ProjectFamily, type ProjectNode, type ProjectRelations } from '../models/index.js';
import { admits, effectiveProjectId, projectIdentity, rangeProblem, requiredPolicies, type PackRequirement, type PackSelection, type ProjectConfig } from '../models/project.js';
import { packSettings, type PackSettings } from '../models/pack-impact.js';
import type { LoadedExtensions } from './extensions.js';
import type { IssueSeverity } from './rules/types.js';
import { describeApprovalParts, gatePartsProblem, lockRatified, movedParts, releaseKey, type InputDebt, type ProjectApproval } from '../models/lock.js';
import type { NetworkDeclaration } from '../models/project.js';
import type { ReachFinding, ReachModel } from '../models/reach.js';
// reach_model_projector and network_arbiter: the family's reach model and its
// network verdicts — pure, over the models each project's own gate projected.
import { compose as composeReach } from './rules/reach-model-projector.js';
import { judge as judgeNetwork, familyCodes } from './rules/network-arbiter.js';
import { ownGet } from '../utils/own.js';
import { configRefusalText } from '../utils/errors.js';
// stage_gate: the version each staged external's producer holds at its stage, resolved offline before the comparison.
import { StageGate } from '../validator/stages.js';
import { releaseKeyId, type ProducerStageVersion } from '../models/stages.js';

/** A project's lock record, as the core adapter reads one. */
type LockRecord = NonNullable<ReturnType<typeof readLockRecord>>;

// ---------------------------------------------------------------------------
// family_validator — the family run (stage 4).
//
// `validate` at a project that declares members or externals, `validate --family` anywhere,
// and the MCP validate tool with the same flags. It composes; it never
// re-judges. For the root and every selected member it binds that project's
// root and runs the project's OWN gate (spec_validator.validateProject) under
// the project's own configuration, carrying the findings verbatim under the
// project's key; then it compares each of that project's externals, as the
// lock records them, with the producer's live export table; and over the
// root's graph it runs the family checks. An unrelated member's failure
// changes nothing in another member's verdict, because each verdict is that
// member's own gate.
//
// Reach is granted before any read. The caller must gate on reach itself: a
// plain run narrows the ceiling to the family root, `--family` keeps the
// request's reach (an explicit walk up locally, the credential's hosted), and
// nothing here ever widens it. It holds no state.
// ---------------------------------------------------------------------------

/**
 * external_composition — what composing one project's externals produced: the
 * findings, and the aliases of the externals whose producer lay outside the
 * run's reach and were therefore not composed (counted in the run's hint).
 */
export interface ExternalComposition {
  findings: ValidationIssue[];
  notSelected: string[];
}

/** The default severity of each family code — before the owning project's sddRuleSeverity. */
const FAMILY_SEVERITY: Record<string, IssueSeverity> = {
  EXTERNAL_INCOMPATIBLE: 'error',
  EXTERNAL_DRIFTED: 'notice',
  EXTERNAL_CHECK_UNAVAILABLE: 'warning',
  // A used external never pinned: nothing records what it is judged against, so the composed gate fails.
  EXTERNAL_UNPINNED: 'error',
  // The advisory live comparison (advise): printed and counted, never part of a failure decision.
  EXTERNAL_LIVE_INCOMPATIBLE: 'warning',
  EXTERNAL_LIVE_UNCOMPARED: 'notice',
  // A staged external naming a stage its producer's ladder does not have: the pin is refused, the live comparison cannot run.
  EXTERNAL_STAGE_UNKNOWN: 'warning',
  MEMBER_NOT_FOUND: 'error',
  PROJECT_ID_COLLISION: 'error',
  PROJECT_DEPENDENCY_CYCLE: 'warning',
  MEMBER_UNAPPROVED: 'warning',
  // A never-approved member whose own tree holds nothing below its L0: nothing to lock there yet.
  MEMBER_NOTHING_APPROVABLE: 'notice',
  MEMBER_DRIFTED: 'warning',
  PROJECT_ID_DEFAULTED: 'notice',
  PROJECT_ID_AMBIGUOUS: 'warning',
  // A family-only re-export from another project that no project of the family reaches: dead.
  EXPORT_UNREACHED: 'notice',
  // Governance: a required pack not adopted blocks; a member's deviation from
  // an adopted pack's settings is visible and never fails --ci.
  POLICY_NOT_ADOPTED: 'error',
  POLICY_DEVIATION: 'notice',
  // Reachability and networks (checkReach): the network arbiter's codes over
  // the family's reach model. The first three a declaring project's own gate
  // also judges over its own tree; the family run judges the networks around
  // its members, and alone proves network-scoped entries.
  GATEWAY_BYPASSED: 'error',
  MULTIPLE_GATEWAYS: 'notice',
  EXPORT_BEYOND_NETWORK: 'warning',
  ENTRY_SCOPE_UNBOUNDED: 'notice',
  ENTRY_UNPROVEN: 'warning',
  // An allow of one of those codes the family's model gives no finding at its
  // site: the project's own gate leaves that judgement to the family run.
  UNUSED_LINT_ALLOW: 'warning',
};

/** The id the L0 system spec goes by in a finding. */
const SYSTEM_SPEC_ID = 'system';

/** The ceiling a run may read up to: none (the explicit local walk), or a root and whether the caller narrowed it. */
type Ceiling = { topRoot: string; narrowed: boolean } | null;

/** The bound project's configuration; null when it has none or it fails its schema. */
function configOrNull(): ProjectConfig | null {
  try {
    return loadProjectConfig();
  } catch {
    return null;
  }
}

/** A family finding at the owning project's severity; null when that project turned the code off. */
function finding(
  config: ProjectConfig | null,
  code: string,
  message: string,
  project: string,
  specId?: string,
): ValidationIssue | null {
  const override = config?.rules?.sddRuleSeverity?.[code];
  if (override === 'off') return null;
  const severity = (override ?? FAMILY_SEVERITY[code]) as IssueSeverity;
  return { severity, code, message, project, ...(specId !== undefined ? { specId } : {}) };
}

/** How a project key reads in a finding. */
function named(key: string): string {
  return key === '' ? 'the bound project' : `"${key}"`;
}

// ---- reach -----------------------------------------------------------------

/**
 * Step 2: the ceiling the run reads within. A plain run narrows it to the
 * bound root; `--family` keeps the request's: none locally (the walk up is
 * explicit), the credential's hosted — and never above what it already had.
 */
function reachCeiling(root: string, family: boolean | undefined): Ceiling {
  if (!family) return { topRoot: root, narrowed: true };
  const reach = getRequestParentReach();
  if (!reach) return null;
  if (reach.parentReach) return { topRoot: reach.topRoot ?? root, narrowed: !!reach.narrowed };
  return { topRoot: root, narrowed: true };
}

/**
 * Step 4: bind a project's root within the ceiling; the caller's binding is
 * restored afterwards. A hosted request's record lookup rides into the new
 * scope, so a `source.hosted` producer resolves within the caller's reach (and
 * one out of it stays unavailable) instead of being lost with the binding.
 */
function within<T>(dir: string, ceiling: Ceiling, fn: () => T): T {
  if (ceiling === null) return runWithProjectRoot(dir, fn);
  const lookup = getHostedLookup();
  return runWithProjectBinding(dir, { topRoot: ceiling.topRoot, parentReach: true, narrowed: ceiling.narrowed, ...(lookup ? { hostedLookup: lookup } : {}) }, fn);
}

// ---- selection -------------------------------------------------------------

/** How many member levels below the bound root a node lies. */
function depthOf(family: ProjectFamily, node: ProjectNode): number {
  let depth = 0;
  let at: ProjectNode | null = node;
  while (at && at.parent !== undefined) {
    depth++;
    at = familyNode(family, at.parent);
  }
  return depth;
}

/** Whether the node is a path external, or was read below one: a live node of the scan, never a member. */
function underPathExternal(family: ProjectFamily, node: ProjectNode): boolean {
  for (let at: ProjectNode | null = node; at; at = at.parent === undefined ? null : familyNode(family, at.parent)) {
    if (at.pathExternal !== undefined) return true;
  }
  return false;
}

/** One selected project, and the subsystem scope its own gate runs with. */
interface Selected {
  node: ProjectNode;
  scope?: string;
}

/**
 * The run's selection: the root and its members, depth-bounded by
 * `memberDepth` (absent, every level; 0 selects the root alone). A scope naming a member — or a
 * subsystem of one, `member::sub` — narrows the run to that member; any other
 * scope is the root's own.
 */
function selectProjects(family: ProjectFamily, options: ValidationOptions): Selected[] {
  const limit = options.memberDepth ?? Infinity;
  // A path external, and anything read below one, is no member: the owner's own gate judges its
  // uses of it, and its own findings are its own gate's — never a selection entry here.
  const nodes = family.nodes.filter((n) => depthOf(family, n) <= limit && !underPathExternal(family, n));
  const scope = options.scopeSubsystem;
  if (!scope) return nodes.map((node) => ({ node }));
  const member = nodes.find((n) => n.namespace !== '' && (scope === n.namespace || scope.startsWith(`${n.namespace}::`)));
  if (member) return [{ node: member, ...(scope === member.namespace ? {} : { scope: scope.slice(member.namespace.length + 2) }) }];
  const root = nodes.find((n) => n.namespace === '');
  return root ? [{ node: root, scope }] : [];
}

/**
 * One referenced project member of a selected project (stage 8): a `../`, git
 * or hosted source whose content is a project's, with the root it is opened at
 * — its sibling checkout, the fetch cache at its pinned commit, or the root the
 * hosting server's record lookup answers within reach — or why it cannot be.
 */
interface Referenced {
  key: string;
  alias: string;
  parent: string;
  directory?: string;
  commit?: string;
  problem?: string;
}

/** Each selected project's referenced project members, in declaration order, each located where it is stored. */
function referencedOf(nodes: ProjectNode[]): Referenced[] {
  const out: Referenced[] = [];
  for (const node of nodes) {
    for (const e of node.externals) {
      if (e.role !== 'member') continue;
      let directory = e.directory;
      let problem = e.problem;
      if (e.sourceKind === 'hosted') {
        const lookup = getHostedLookup();
        const root = lookup && e.hosted !== undefined ? lookup(e.hosted) : null;
        if (root) directory = path.resolve(root);
        else problem = lookup ? `the hosted member \`${e.hosted}\` is unknown or outside this request's reach` : `hosted-only member \`${e.hosted}\`: available only through the hosted server`;
      }
      if (directory !== undefined && !files.exists(directory)) {
        problem = `its root ${directory} does not exist`;
        directory = undefined;
      }
      out.push({
        key: keyIn(node.namespace, e.alias), alias: e.alias, parent: node.namespace,
        ...(directory !== undefined ? { directory } : {}), ...(e.commit !== undefined ? { commit: e.commit } : {}),
        ...(directory === undefined ? { problem: problem ?? 'its root could not be located' } : {}),
      });
    }
  }
  return out;
}

/** A referenced member's root bound read-only, its own root its ceiling: nothing above it is read. */
function atReferenced<T>(ref: Referenced, fn: () => T): T {
  const lookup = getHostedLookup();
  return runWithProjectBinding(ref.directory!, { topRoot: ref.directory!, parentReach: true, narrowed: true, ...(lookup ? { hostedLookup: lookup } : {}) }, fn);
}

/** The graph narrowed to the selection: its nodes, the references between them, and their problems. */
function narrowed(family: ProjectFamily, selected: Selected[]): ProjectFamily {
  const keys = new Set(['', ...selected.map((s) => s.node.namespace)]);
  return {
    ...family,
    nodes: family.nodes.filter((n) => keys.has(n.namespace)),
    references: family.references.filter((r) => keys.has(r.consumer) && keys.has(r.producer)),
    problems: family.problems.filter((p) => p.projects.every((k) => keys.has(k))),
  };
}

// ---- the family run --------------------------------------------------------

/** One project's own verdict and the composition of its externals. */
interface Judged {
  own: ValidationResult;
  composed: ExternalComposition;
}

/** Steps 5-7: the project's own gate under its own configuration, then its externals composed. */
function judgeProject(project: string, scope: string | undefined, options: ValidationOptions): Judged {
  // Step 5: its own configuration judges it, never the root's.
  const config = configOrNull();
  // Step 6: the same call its own `validate` makes.
  const own = validateProject({
    rules: config?.rules,
    projectType: config?.projectType,
    scopeSubsystem: scope,
    treatAllAsComplete: options.treatAllAsComplete,
    extensions: options.extensions,
    rehearsal: options.rehearsal,
  });
  // Step 7: its externals against their live producers in reach.
  return { own, composed: compose(project) };
}

/** A project's own reach model, under its own configuration (the binding the caller holds). */
function ownReachOf(options: ValidationOptions): ReachModel {
  const config = configOrNull();
  return ownReachModel({
    rules: config?.rules,
    projectType: config?.projectType,
    treatAllAsComplete: options.treatAllAsComplete,
    extensions: options.extensions,
  });
}

/** Step 8: the project's own totals. */
function verdictOf(node: ProjectNode, own: ValidationResult): ProjectVerdict {
  const count = (severity: IssueSeverity): number => own.issues.filter((i) => i.severity === severity).length;
  return {
    key: node.namespace,
    ...(node.id !== undefined ? { id: node.id } : {}),
    directory: node.directory,
    valid: own.valid,
    errors: count('error'),
    warnings: count('warning'),
    notices: count('notice'),
    ...(own.codeReading ? { codeReading: own.codeReading } : {}),
    ...(own.codeCompact ? { codeCompact: own.codeCompact } : {}),
  };
}

/**
 * Step 15: the one-line hint for the externals the reach left out; undefined when none were.
 * `enclosed` is whether a family above the bound root holds it, so `--family` has a climb to widen.
 */
function notSelectedHint(left: { project: string; alias: string }[], explicit: boolean, enclosed: boolean): string | undefined {
  if (left.length === 0) return undefined;
  const byProject = new Map<string, string[]>();
  for (const { project, alias } of left) byProject.set(project, [...(byProject.get(project) ?? []), alias]);
  const where = [...byProject].map(([project, aliases]) => `${named(project)} (${aliases.map((a) => `"${a}"`).join(', ')})`).join(', ');
  const one = left.length === 1;
  const count = `${left.length} external${one ? '' : 's'} of ${where} ${one ? 'has its producer' : 'have their producers'}`;
  // Once the run was explicit (or is hosted) the flag is spent, so the producer lies outside the
  // request's reach or cannot be read, and the live comparison is `wairon externals status`.
  if (explicit) {
    return `${count} outside this request's reach or cannot be read, so ${one ? 'it was' : 'they were'} not composed; \`wairon externals status\` compares ${one ? 'it' : 'them'} live.`;
  }
  // A plain local run at a member: the climb to the family above is what `--family` widens.
  if (enclosed) {
    return `${count} outside this run's reach and ${one ? 'was' : 'were'} not composed; run \`wairon validate --family\` from the project that declares ${one ? 'it' : 'them'} to compose ${one ? 'it' : 'them'}.`;
  }
  // No family above: a producer the project declares outside its root keeps the advisory live
  // comparison, and the pin gates it.
  return `${count} outside the project's root and ${one ? 'was' : 'were'} not composed: the advisory live comparison reads ${one ? 'it' : 'them'}, the pin gates (\`wairon lock-check\`), and \`wairon externals status\` is the opt-in live gate.`;
}

/**
 * ifamily_validator.run — validate the bound project's family: every selected
 * project's own gate verbatim under its key, the composition of each
 * project's externals, then the family checks. Valid when no project's gate
 * and no family finding holds an error.
 */
export function run(options: ValidationOptions): ValidationResult {
  let verdict!: ValidationResult;
  // Step 1: every project's gate and the family checks inside one read window.
  files.withReadWindow(() => { verdict = familyRun(options); });
  return verdict;
}

/** The family run itself, inside the window run opened. */
function familyRun(options: ValidationOptions): ValidationResult {
  // Step 2: the bound root's graph — nothing above the bound root is in it.
  const family = projectFamily();
  const root = path.resolve(getProjectRoot());
  // Step 3: grant reach before any further read.
  const ceiling = reachCeiling(root, options.family);
  const selected = selectProjects(family, options);
  const issues: ValidationIssue[] = [];
  const projects: ProjectVerdict[] = [];
  const left: { project: string; alias: string }[] = [];
  const models = new Map<string, ReachModel>();
  // Step 4: each selected project, the root first.
  for (const { node, scope } of selected) {
    // Steps 5-8: bound to the project's root within the ceiling.
    const judged = within(node.directory, ceiling, () => judgeProject(node.namespace, scope, options));
    // Step 9: the project's own reach model under the same binding, for the family's reach checks.
    models.set(node.namespace, within(node.directory, ceiling, () => ownReachOf(options)));
    // Step 10: its findings verbatim under its key, the composition beside them, its totals.
    issues.push(...judged.own.issues.map((i) => ({ ...i, project: node.namespace })), ...judged.composed.findings);
    projects.push(verdictOf(node, judged.own));
    left.push(...judged.composed.notSelected.map((alias) => ({ project: node.namespace, alias })));
  }
  // Step 4 (stage 8): then each referenced project member, opened where it is
  // stored — one whose root cannot be opened is left out (checkMembers counts it).
  for (const ref of referencedOf(selected.map((s) => s.node)).filter((r) => r.directory !== undefined)) {
    const judged = atReferenced(ref, () => judgeProject(ref.key, undefined, options));
    issues.push(...judged.own.issues.map((i) => ({ ...i, project: ref.key })), ...judged.composed.findings);
    projects.push(verdictOf({ namespace: ref.key, directory: ref.directory! } as ProjectNode, judged.own));
  }
  // Step 11: topics paired across the family — a topic a sibling consumes goes somewhere.
  const paired = pairTopicsAcrossFamily(issues, models);
  issues.splice(0, issues.length, ...paired);
  // Step 12: the family checks over the root's graph, narrowed to the selection.
  issues.push(...within(root, ceiling, () => checkMembers(narrowed(family, selected))));
  // A project whose own gate reported its use loop (PROJECT_USE_CYCLE) is not told the same loop again.
  const useLoops = new Set(issues.filter((i) => i.code === 'PROJECT_USE_CYCLE').map((i) => i.project ?? ''));
  for (let i = issues.length - 1; i >= 0; i--) {
    if (issues[i].code === 'PROJECT_DEPENDENCY_CYCLE' && useLoops.has(issues[i].project ?? '')) issues.splice(i, 1);
  }
  // Step 13: the governance checks — each requiring project's requirements against the members below it.
  issues.push(...within(root, ceiling, () => checkPolicies(narrowed(family, selected))));
  // Step 14: the reachability and network checks only the family can make. At
  // a member's own root inside a family in reach, they are the enclosing
  // family's — judged at its top root and narrowed to this member — since this
  // root's graph holds neither the family's network nor its callers.
  const enclosing = enclosingFamilyModel(options);
  issues.push(...(enclosing
    ? memberReachFindings(enclosing, issues)
    : within(root, ceiling, () => checkReach(narrowed(family, selected), models))));
  // Step 17: every project's totals counted from the findings listed under it,
  // its own gate's and the family's alike, so a count never disagrees with the list.
  for (const p of projects) {
    const mine = issues.filter((i) => (i.project ?? '') === p.key);
    p.errors = mine.filter((i) => i.severity === 'error').length;
    p.warnings = mine.filter((i) => i.severity === 'warning').length;
    p.notices = mine.filter((i) => i.severity === 'notice').length;
    p.valid = p.errors === 0;
  }
  // Steps 15-16: the externals the reach left out, and whether a family above the bound root holds it.
  const hint = notSelectedHint(left, options.family === true || getHostedLookup() !== null, left.length > 0 && resolveChainingParent() !== null);
  // Step 17: the family verdict, with the bound project's externals the run
  // composed as its gate — the advisory pass gives them no second word.
  const rootSelected = selected.find((s) => s.node.namespace === '');
  const composed = rootSelected
    ? rootSelected.node.externals.map((e) => e.alias).filter((alias) => !left.some((l) => l.project === '' && l.alias === alias))
    : [];
  return {
    valid: issues.every((i) => i.severity !== 'error'),
    issues,
    validatorVersion: WAIRON_VERSION,
    projects,
    ...(hint ? { hint } : {}),
    ...(composed.length ? { composed } : {}),
  };
}

// ---- composition -----------------------------------------------------------

/** What a used member of an external is called in a finding. */
function useName(use: ExternalStatus['uses'][number]): string {
  if (use.publicName === undefined) return use.member !== undefined ? `"${use.member}"` : 'the external';
  if (use.member === undefined || use.member === 'type') return `"${use.publicName}"`;
  return `"${use.publicName}.${use.member}"`;
}

/** A used member that broke since the pin: changed, renamed or gone. */
function isBroken(use: ExternalStatus['uses'][number]): boolean {
  return use.state === 'changed' || use.state === 'removed' || use.state === 'renamed';
}

/** How a broken use moved, as a finding says it: changed at signature level, renamed to its new name, or gone. */
function howMoved(use: ExternalStatus['uses'][number]): string {
  if (use.state === 'changed') return use.detail ? `changed since it was pinned: ${use.detail}` : 'changed at signature level since it was pinned';
  if (use.state === 'renamed') {
    const changed = use.detail?.includes('signature changed') ? ' (and its signature changed)' : '';
    return `was renamed to "${use.renamedTo}"${changed}, per the producer's rename trace`;
  }
  return `is gone from the producer's live export table${use.detail ? ` (${use.detail})` : ''}`;
}

/** What a stale pinned snapshot no longer matches, as a sentence tail; '' when nothing. */
function staleTail(status: ExternalStatus): string {
  const facts = status.staleFacts ?? [];
  return facts.length
    ? ` Its pinned snapshot is stale: ${facts.join(', ')} changed in the producer, and the rules judge the pin (a library's abi, an entry's transport or role) — re-pinning refreshes it.`
    : '';
}

/** A hosted, git or staged producer holding no pin: never pinned, or its lock entry's snapshot file missing or unreadable. */
function holdsNoPin(status: ExternalStatus): boolean {
  return !status.pinned && (status.sourceKind === 'git' || status.sourceKind === 'hosted' || status.stage !== undefined);
}

/** A version as a finding names it: its commit (short) or `v<number>`. */
function versionName(version: string | undefined): string {
  if (version === undefined) return 'no version';
  return /^[0-9a-f]{40,64}$/i.test(version) ? version.slice(0, 12) : version;
}

/**
 * What a staged external's finding says of its stage: the stage, the version
 * its pin records, the one its stage holds now and the reason its producer
 * recorded for promoting that version past incompatible consumers; '' for an
 * unstaged external.
 */
function stageTail(status: ExternalStatus): string {
  if (status.stage === undefined) return '';
  const reason = status.overrideReason !== undefined ? ` Its producer promoted that version past incompatible consumers: "${status.overrideReason}".` : '';
  return ` It pins the stage "${status.stage}": the pin records ${versionName(status.pinnedVersion)}, the stage holds ${versionName(status.liveVersion)} now.${reason}`;
}

/** EXTERNAL_STAGE_UNKNOWN's sentence for a staged external whose producer's ladder lacks its stage. */
function stageUnknownMessage(who: string, version: ProducerStageVersion): string {
  return `${who} pins the stage "${version.stage}", which its producer cannot answer: ${version.problem ?? 'its ladder has no such stage'}. `
    + 'Name one of the producer\'s stages in its declaration, or none to read its dev design; until then it cannot be pinned or compared.';
}

/** Step 8 of compose: one external's status as findings on the consumer; a staged one's version beside it. */
function judgeExternal(status: ExternalStatus, project: string, config: ProjectConfig | null, version?: ProducerStageVersion): ValidationIssue[] {
  const out: (ValidationIssue | null)[] = [];
  const who = `the external "${status.alias}" (project "${status.project}")`;
  // A staged external whose producer's ladder lacks its stage: one EXTERNAL_STAGE_UNKNOWN, never unavailable.
  if (version?.unknownStage) {
    const issue = finding(config, 'EXTERNAL_STAGE_UNKNOWN', stageUnknownMessage(who, version), project, SYSTEM_SPEC_ID);
    return issue ? [{ ...issue, at: status.alias }] : [];
  }
  const broken = status.uses.filter(isBroken);
  for (const use of broken) {
    const fix = use.state === 'renamed' || use.detail?.includes('follow the rename') ? 'Follow the rename in the uses' : 'Adapt the uses';
    out.push(finding(config, 'EXTERNAL_INCOMPATIBLE',
      `${named(project)} uses ${useName(use)} of ${who}, which ${howMoved(use)}.${stageTail(status)} ${fix}, then re-pin (\`wairon externals pin ${status.alias}\`).`,
      project));
  }
  if (broken.length === 0 && (status.drifted || (status.staleFacts?.length ?? 0) > 0)) {
    const moved = status.stage !== undefined
      ? `The stage "${status.stage}" of ${who} holds ${versionName(status.liveVersion)} now, while ${named(project)} pins ${versionName(status.pinnedVersion)}; nothing ${named(project)} uses changed.`
      : `The producer of ${who} changed since ${named(project)} pinned it, but nothing ${named(project)} uses changed.`;
    out.push(finding(config, 'EXTERNAL_DRIFTED',
      `${moved}${staleTail(status)} Re-pin when convenient (\`wairon externals pin ${status.alias}\`).`,
      project));
  }
  // An external holding no pin (never pinned, or its snapshot file missing or
  // unreadable) gets no finding here: the owner's gate (project-boundaries)
  // reports it once as EXTERNAL_UNPINNED, so the composition reports neither a
  // second one nor its uses as unavailable.
  if (holdsNoPin(status)) return out.filter((f): f is ValidationIssue => f !== null);
  for (const use of status.uses.filter((u) => u.state === 'unavailable' || u.state === 'unlocked')) {
    const why = use.detail ?? (use.state === 'unlocked' ? 'used now, but not in the lock' : 'nothing to compare');
    out.push(finding(config, 'EXTERNAL_CHECK_UNAVAILABLE',
      `${named(project)}'s use of ${useName(use)} of ${who} could not be compared with the producer: ${why}. This is never a pass.`,
      project));
  }
  return out.filter((f): f is ValidationIssue => f !== null);
}

/**
 * ifamily_validator.compose — with one project's root bound, compare each of
 * its externals as its lock records them with the producer's live export
 * table: EXTERNAL_INCOMPATIBLE (a used member changed or vanished),
 * EXTERNAL_DRIFTED (the producer changed, nothing used did),
 * EXTERNAL_CHECK_UNAVAILABLE (a use that cannot be compared — never a pass).
 * An external whose producer is out of reach is returned as not selected.
 */
export function compose(project: string): ExternalComposition {
  // Step 1: offline, the version each staged external's producer holds at its stage now.
  const versions = new StageGate().producerVersions(true);
  // Step 2: each external compared at signature level with its live producer — a staged one with that version.
  const statuses = getExternalsStatus(undefined, versions);
  // Step 3: the bound project's own severity overrides.
  const config = configOrNull();
  const findings: ValidationIssue[] = [];
  const notSelected: string[] = [];
  // Step 4: each external, in declaration order.
  for (const status of statuses) {
    // Step 5: is the producer out of reach?
    if (status.outOfReach) {
      // Steps 6-7: not selected — no finding, the run did not reach it.
      notSelected.push(status.alias);
      continue;
    }
    // Steps 8-9: the status as findings.
    findings.push(...judgeExternal(status, project, config, versions.find((v) => v.alias === status.alias)));
  }
  // Step 10.
  return { findings, notSelected };
}

/**
 * ifamily_validator.unpinned — the bound project's declared externals and
 * referenced project members with a hosted or git source that hold no pin,
 * each with its problem: never pinned (no lock entry), or a lock entry whose
 * snapshot file is missing or unreadable. A path external (`../x`) is read
 * live and never pinned, and a part is no producer: both are left out. Reads
 * the bound root's pinned inputs as the one reference resolver decides them;
 * writes nothing.
 */
export function unpinned(): PinnedExternal[] {
  // Step 1: the parts — no producer, nothing to pin.
  const parts = new Set(projectFamily().nodes.find((n) => n.namespace === '')?.parts.map((p) => p.alias) ?? []);
  // Step 2: the pinned inputs, lock-gated: only hosted and git producers are listed.
  const pinned = listPinnedExternals();
  // Step 3: every one holding no pin, with its problem.
  return pinned.filter((p) => !parts.has(p.alias) && (p.entry === undefined || p.snapshot === undefined));
}

/**
 * ifamily_validator.unrecorded — the uses of each pinned external of the bound
 * project that its pin does not record, keyed by alias (`<name>` or
 * `<name>.<method>`), counted offline. Writes nothing.
 */
export function unrecorded(): Record<string, string[]> {
  // Steps 1-2.
  return unrecordedUses();
}

/**
 * ifamily_validator.implementsProblem — what `validate` would say of a
 * contract declaring `implements: <ref>`, read without writing it, from the
 * one reference resolver's answer: an undeclared alias, a name the producer
 * (a member's live table, a pin, a foreign snapshot) does not export, or one
 * exported for calling rather than with role implement — one sentence
 * prefixed with its code; null when it names an extension point or cannot be
 * judged here (a part's alias, or an alias outside or holding no pin).
 */
export function implementsProblem(ref: string): string | null {
  // Step 1: alias and public name; a reference without `::` names no other project.
  const at = ref.indexOf('::');
  if (at <= 0) return null;
  const alias = ref.slice(0, at);
  const name = ref.slice(at + 2);
  // Step 2: the one resolver's answer, as a contract.
  const answer = resolveReference(ref, 'component');
  // Steps 3-4: decide from the answer.
  return implementsVerdict(answer, ref, alias, name);
}

/** implementsProblem step 3: the problem the resolver's answer says, or null. */
function implementsVerdict(answer: ReferenceAnswer, ref: string, alias: string, name: string): string | null {
  switch (answer.binding) {
    case 'unresolved':
      // A part's alias is the scan's unresolved-reference finding's, with its hint.
      if (answer.alias !== undefined) return null;
      return `EXTERNAL_UNDECLARED: "${alias}" is none of this project's members or externals — declare the project it means, then write \`${alias}::${name}\`.`;
    case 'unexported':
      return `EXTERNAL_NOT_EXPORTED: "${alias}" exports no public name "${name}" this project may see — implement a name it exports with role implement.`;
    case 'exported': {
      const role = exportedRole(answer);
      if (role === 'implement') return null;
      return `EXTERNAL_NOT_EXPORTED: "${ref}" is exported for consumers to call (role ${role ?? 'type'}), not as an extension point — \`implements\` names an entry exported with role implement.`;
    }
    default:
      // Outside, unpinned or ambiguous: not judged here (EXTERNAL_UNPINNED is the owner's gate's).
      return null;
  }
}

/** The role an exported answer's entry carries: the live export's, else the pinned or foreign contract entry's; undefined for a type. */
function exportedRole(answer: ReferenceAnswer): string | undefined {
  if (answer.source === 'live' || answer.source === 'own') return answer.export?.kind === 'component' ? (answer.export.role ?? 'call') : undefined;
  return answer.entry ? (answer.entry.role ?? 'call') : undefined;
}

// ---- the advisory live comparison ------------------------------------------
//
// THE PIN GATES, LIVE DRIFT IS VISIBLE. The owner's gate judges each external
// against its pin, reproducibly; this pass compares the externals the run did
// not compose with their LIVE producers — offline, within the request's reach
// — so a consumer whose producer broke hears it from plain `validate` and
// `status`. Every finding is marked advisory: printed and counted, never part
// of `valid` or `--ci`.

/** The command a moved external is fixed with once its uses are adapted. */
function repin(alias: string): string {
  return `\`wairon externals pin ${alias}\``;
}

/** Every spec of the bound project whose references use one public name of an external, sorted. */
function specsUsing(family: ProjectFamily, alias: string, publicName: string | undefined): string[] {
  const specs = family.authoredReferences
    .filter((r) => (family.owners.get(r.specId) ?? '') === ''
      && (r.authored.startsWith(`${alias}::`) || (r.importedVia ?? '').split(', ').includes(alias))
      && (publicName === undefined || (r.publicName ?? r.authored.split('::')[r.form === 'import' ? 0 : 1]) === publicName))
    .map((r) => r.specId);
  return [...new Set(specs)].sort();
}

/**
 * The binding modules the bound project's implementations of the given specs
 * declare (implementation_spec.bindings) — an implementation named itself, by
 * its contract, or by its contract's component — sorted. A binding is compared
 * with the pin, never live: the advisory names it so the code that follows the
 * move is found before the re-pin, not after.
 */
function bindingModulesOf(specs: readonly string[]): string[] {
  if (specs.length === 0) return [];
  const named = new Set(specs);
  const componentOf = new Map(loadInterfaceSpecs().map((i) => [i.id, i.component] as const));
  const out = new Set<string>();
  for (const impl of loadImplementationSpecs()) {
    if (impl.id.includes('::') || !(impl.bindings?.length)) continue;
    if (!named.has(impl.id) && !named.has(impl.contract) && !named.has(componentOf.get(impl.contract) ?? '')) continue;
    for (const b of impl.bindings) out.add(b.replace(/\\/g, '/'));
  }
  return [...out].sort();
}

/** One moved use, as the advisory finding names it. */
function movedUse(use: ExternalStatus['uses'][number]): string {
  return `${useName(use)} ${howMoved(use).replace(/^was renamed/, 'renamed').replace(/^is gone/, 'gone')}`;
}

/** Why an external could not be compared live: the status's own reason, else its uses'. */
function uncomparedReason(status: ExternalStatus): string {
  const reasons = [status.detail, ...status.uses.filter((u) => u.state === 'unavailable' || u.state === 'unlocked').map((u) => u.detail)]
    .filter((r): r is string => !!r);
  return [...new Set(reasons)].join('; ') || 'the live producer could not be read';
}

/**
 * An advisory finding at the bound project's severity; null when it turned the code off. It is about
 * one external, which the project declares in its project.yaml and no single spec holds, so it sits
 * on the L0 system spec at the external's alias.
 */
function advisoryAt(config: ProjectConfig | null, code: string, message: string, alias: string): ValidationIssue | null {
  const issue = finding(config, code, message, '', SYSTEM_SPEC_ID);
  if (!issue) return null;
  const { project: _own, ...rest } = issue;
  return { ...rest, at: alias, advisory: true };
}

/** Steps 6-12 for one external: its health as at most one advisory finding; a staged one's version beside it. */
function adviseOn(status: ExternalStatus, family: ProjectFamily, config: ProjectConfig | null, version?: ProducerStageVersion): ValidationIssue | null {
  const who = `the external "${status.alias}" (project "${status.project}")`;
  const advisory = (code: string, message: string): ValidationIssue | null => advisoryAt(config, code, message, status.alias);
  // Step 11 (a staged external whose producer's ladder lacks its stage): EXTERNAL_STAGE_UNKNOWN, read from the version, never uncompared.
  if (version?.unknownStage) return advisory('EXTERNAL_STAGE_UNKNOWN', stageUnknownMessage(who, version));
  switch (relationHealth(status)) {
    case 'incompatible': {
      // Step 6: what moved, who uses it, the fix.
      const broken = status.uses.filter(isBroken);
      const users = [...new Set(broken.flatMap((u) => specsUsing(family, status.alias, u.publicName)))].sort();
      const renamed = broken.some((u) => u.state === 'renamed' || u.detail?.includes('follow the rename'));
      const bindings = bindingModulesOf(users);
      // A path external is read live and never pinned: there is no pin to refresh, only the uses to adapt.
      if (!status.pinned && (status.sourceKind === 'family' || status.sourceKind === 'path')) {
        return advisory('EXTERNAL_LIVE_INCOMPATIBLE',
          `${who} is read live, and its producer no longer fits this project's uses: ${broken.map(movedUse).join('; ')}. `
          + `Used by ${users.length ? users.map((s) => `"${s}"`).join(', ') : 'this project\'s references'}. `
          + (bindings.length ? `Binding module(s) declared there: ${bindings.map((b) => `"${b}"`).join(', ')} — follow the move there too. ` : '')
          + `Adapt the uses${renamed ? ' (follow the rename: edit them to the new name)' : ''}; it is never pinned, so there is nothing to re-pin.`);
      }
      return advisory('EXTERNAL_LIVE_INCOMPATIBLE',
        `${who} moved in its live producer since it was pinned: ${broken.map(movedUse).join('; ')}. `
        + `Used by ${users.length ? users.map((s) => `"${s}"`).join(', ') : 'this project\'s references'}. `
        + (bindings.length
          ? `Binding module(s) declared there: ${bindings.map((b) => `"${b}"`).join(', ')} — compared with the pin, not the live producer, so ${bindings.length === 1 ? 'it draws' : 'they draw'} BINDING_DRIFT once the re-pin lands; follow the move there too. `
          : '')
        + `${stageTail(status).trimStart()}${status.stage !== undefined ? ' ' : ''}`
        + `Adapt the uses${renamed ? ' (follow the rename: edit them to the new name — validate then reports the new name as not in the pin until the re-pin records it)' : ''}, then re-pin with ${repin(status.alias)}. Advisory: the pin still gates.`);
    }
    case 'drifted': {
      // Step 9: nothing used moved — a used verb whose wire route moved is a break, judged above. A staged one: its stage holds another version.
      if (status.stage !== undefined) {
        return advisory('EXTERNAL_DRIFTED', `The stage "${status.stage}" of ${who} holds ${versionName(status.liveVersion)} now, a newer version than the pin's ${versionName(status.pinnedVersion)}, but nothing this project uses changed.${staleTail(status)} Re-pin when convenient (${repin(status.alias)}).`);
      }
      return advisory('EXTERNAL_DRIFTED', `The live producer of ${who} moved since it was pinned, but nothing this project uses changed.${staleTail(status)} Re-pin when convenient (${repin(status.alias)}).`);
    }
    case 'unavailable': {
      // Step 9b: a pinned external used beyond its pin, everything else
      // compared: the live producer HAS the uses, but the pin records nothing
      // to judge them against — named, with the gates that refuse it, so a
      // validate log never stays silent on what lock-check fails.
      const beyond = status.pinnedDigest !== undefined && status.reachable && !status.outOfReach
        ? status.uses.filter((u) => u.state === 'unlocked')
        : [];
      if (beyond.length > 0 && status.uses.every((u) => u.state !== 'unavailable')) {
        return advisory('EXTERNAL_LIVE_UNCOMPARED',
          `${who} is used beyond its pin: ${beyond.map(useName).join(', ')} (used now, but not in the lock). The live producer exports ${beyond.length === 1 ? 'it' : 'them'}, but the pin records nothing ${beyond.length === 1 ? 'it is' : 'they are'} judged against, `
          + `so \`wairon lock\` refuses and \`wairon lock-check\` fails until it is re-pinned: ${repin(status.alias)}, then lock.`);
      }
      // Step 10: never a pass, never a failure of the owner's gate.
      const reason = uncomparedReason(status);
      const how = reason.includes('wairon externals status') ? '' : ' `wairon externals status` compares it live.';
      return advisory('EXTERNAL_LIVE_UNCOMPARED',
        `${who} was not compared with its live producer: ${reason}. Only its pin judged it — not a pass of the live producer.${how}`);
    }
    default:
      return null;
  }
}

/**
 * ifamily_validator.advise — compare each of the bound project's externals the
 * run did not compose with its LIVE producer, offline, within the request's
 * reach, and report what moved: EXTERNAL_LIVE_INCOMPATIBLE (warning),
 * EXTERNAL_DRIFTED (notice), EXTERNAL_LIVE_UNCOMPARED (notice) — every one
 * marked advisory, so neither `valid` nor `validate --ci` decides on it.
 * Writes nothing.
 */
export function advise(composed?: string[]): ValidationIssue[] {
  // Nothing declared, nothing to compare — and no graph to read for it.
  const declared = configOrNull();
  if (!declared || (declaredExternals(declared).length === 0 && declaredMembers(declared).length === 0)) return [];
  try {
    // Step 1: offline, the version each staged external's producer holds at its stage now.
    const versions = new StageGate().producerVersions(true);
    // Step 2: each external compared with its live producer, offline — a staged one with that version.
    const statuses = getExternalsStatus(true, versions);
    // Step 3: the bound project's own severity overrides.
    const config = declared;
    // Step 4: the bound project's references, to name who uses each moved member.
    const family = projectFamily();
    const skip = new Set(composed ?? []);
    const out: ValidationIssue[] = [];
    // Steps 5-13: each external the run did not compose, in declaration order.
    for (const status of statuses) {
      if (skip.has(status.alias)) continue;
      const issue = adviseOn(status, family, config, versions.find((v) => v.alias === status.alias));
      if (issue) out.push(issue);
    }
    // Step 14.
    return out;
  } catch {
    // An unreadable tree or configuration is the owner's gate's to report;
    // the advisory pass never fails a run.
    return [];
  }
}

/**
 * ifamily_validator.adviseNetwork — the family root's network findings on a
 * member validated on its own, every one marked advisory. THE MEMBER'S VERDICT
 * IS THE SAME WITH OR WITHOUT ITS FAMILY ON DISK; ITS FAMILY'S WORD IS VISIBLE:
 * the findings keep the severity the root gives them, are printed and counted
 * beside the verdict, and never decide `valid` or `--ci`. Nothing for a hosted
 * request (its credential's reach is the grant) or with no chaining parent in
 * reach. Writes nothing.
 */
export function adviseNetwork(options: ValidationOptions, already?: ValidationIssue[]): ValidationIssue[] {
  let advised: ValidationIssue[] = [];
  // Step 1: the climb to the family root inside one read window.
  files.withReadWindow(() => { advised = networkAdvice(options, already); });
  return advised;
}

/** The family root's word on the bound member itself, inside the window adviseNetwork opened. */
function networkAdvice(options: ValidationOptions, already?: ValidationIssue[]): ValidationIssue[] {
  // Steps 2-3: a hosted request never walks to a family root.
  if (getHostedLookup() !== null) return [];
  try {
    // Steps 4-6: without a chaining parent in reach there is no family root to hear from.
    if (!resolveChainingParent()) return [];
    // Step 7: the enclosing family's model, judged at its top root.
    const enclosing = enclosingFamilyModel(options);
    if (!enclosing) return [];
    // Steps 8-10: narrowed to the bound project, re-keyed, minus what its own gate carried, marked advisory.
    return memberReachFindings(enclosing, already ?? []).map((i) => ({ ...i, advisory: true }));
  } catch {
    // An unreadable family is the family root's run to report; the advisory pass never fails a run.
    return [];
  }
}

// ---- the family checks -----------------------------------------------------

/** Step 1: why a member's configuration cannot be read at its own root, the refusal that read raises; null when it reads. */
function configurationRefusal(member: ProjectNode): string | null {
  try {
    runWithProjectRoot(member.directory, () => loadProjectConfig());
    return null;
  } catch (e) {
    return configRefusalText(e);
  }
}

/** A member with no usable id: told to declare one, unless its configuration cannot be read, which declaring an id would not mend. */
function noIdMessage(family: ProjectFamily, project: string, detail: string): string {
  const member = family.nodes.find((n) => n.namespace === project);
  const refusal = member ? configurationRefusal(member) : null;
  if (member && refusal !== null) {
    return `The member "${member.mountAlias ?? member.namespace}" has no id because its .wai/project.yaml cannot be read: ${refusal}. Correct it there; until it reads, its own rules and packs did not judge it.`;
  }
  return `${detail[0].toUpperCase()}${detail.slice(1)}. A project id is lower-case letters, digits, "-", "_" and ".", starting and ending with a letter or a digit — declare one in its .wai/project.yaml.`;
}

/** Step 2: the graph's member and identity problems. */
function problemFindings(family: ProjectFamily, config: ProjectConfig | null): (ValidationIssue | null)[] {
  const out: (ValidationIssue | null)[] = [];
  for (const problem of family.problems) {
    const project = problem.projects[0] ?? '';
    if (problem.kind === 'member-absent') {
      out.push(finding(config, 'MEMBER_NOT_FOUND',
        `${named(project)} declares the member "${problem.id}", but no project is on disk there: ${problem.detail}. The family cannot be composed without it — restore its directory, or remove the declaration.`,
        project));
    } else if (problem.kind === 'id-collision') {
      out.push(finding(config, 'PROJECT_ID_COLLISION',
        `Two members of one family resolve to the id "${problem.id}": ${problem.detail} — one project declared twice. A project is contained once: to use one project in two roles, keep one member and let the other consumers declare it under \`externals\`; if they are different projects, give each its own id in its .wai/project.yaml.`,
        project));
    } else if (problem.kind === 'defaulted') {
      out.push(finding(config, 'PROJECT_ID_DEFAULTED',
        `The member project keyed "${project}" declares no id in its .wai/project.yaml: ${problem.detail}. Declare \`id: ${problem.id}\` there — its alias, the name the family already knows it by (\`wairon upgrade\` writes it).`,
        project));
    } else if (problem.kind === 'no-id') {
      out.push(finding(config, 'PROJECT_ID_AMBIGUOUS', noIdMessage(family, project, problem.detail), project));
    }
    // A member-refused problem is ignored here: its real reporter is the loader issue
    // (PROJECTPATH_ESCAPE, CIRCULAR_SUBPROJECT_REFERENCE) or the member-declarations rule
    // (MEMBER_DECLARATION_INVALID, or MEMBER_KIND_MISMATCH for a hosted source asserted
    // `as: part`); it exists so the promotion gate can refuse the family as members unreadable.
  }
  return out;
}

/** Step 3: each loop of the selection, on each project in it, with the references that close each edge. */
function cycleFindings(family: ProjectFamily, config: ProjectConfig | null): (ValidationIssue | null)[] {
  const out: (ValidationIssue | null)[] = [];
  for (const loop of dependencyCycles(family)) {
    const edges: { from: string; to: string; refs: ProjectFamily['references'] }[] = [];
    for (let i = 0; i + 1 < loop.length; i++) {
      const [from, to] = [loop[i], loop[i + 1]];
      if (edges.some((e) => e.from === from && e.to === to)) continue;
      edges.push({ from, to, refs: family.references.filter((r) => r.consumer === from && r.producer === to) });
    }
    edges.sort((a, b) => a.refs.length - b.refs.length);
    const walk = loop.map(named).join(' -> ');
    const detail = edges
      .map((e) => `${named(e.from)} -> ${named(e.to)}: ${e.refs.map((r) => `"${r.specId}" ${r.position} "${r.authored}"`).join(', ')}`)
      .join('; ');
    for (const key of new Set(loop)) {
      out.push(finding(config, 'PROJECT_DEPENDENCY_CYCLE',
        `Projects ${walk} depend on each other in a loop, so neither can be approved or released before the other. The edges, cheapest to move first — ${detail}.`,
        key));
    }
  }
  return out;
}

/** Step 6: a present member's approval state as a family finding; null when it is approved. */
function approvalFinding(entry: ProjectApproval, config: ProjectConfig | null): ValidationIssue | null {
  if (entry.state === 'never' && entry.approvable === false) {
    return finding(config, 'MEMBER_NOTHING_APPROVABLE',
      `The member ${named(entry.key)} has never been locked, and its tree holds nothing below its L0 to approve yet (no subsystem, no type, no export entry, no member project): there is nothing approvable there yet.`,
      entry.key);
  }
  if (entry.state === 'never') {
    return finding(config, 'MEMBER_UNAPPROVED',
      `The member ${named(entry.key)} has never been locked: nobody has approved its design. Lock it at its own root (\`wairon lock\`).`,
      entry.key);
  }
  if (entry.state === 'drifted' && entry.partsMoved && entry.partsMoved.length > 0 && entry.owed === undefined) {
    return finding(config, 'MEMBER_DRIFTED',
      `The member ${named(entry.key)} changed since it was approved: ${describeApprovalParts(entry.partsMoved)} moved. Re-lock it at its own root (\`wairon lock\`).`,
      entry.key);
  }
  if (entry.state === 'drifted' && entry.owed !== undefined) {
    return finding(config, 'MEMBER_DRIFTED',
      `The member ${named(entry.key)} is not covered by its approval: ${entry.owed}. Its own \`wairon lock-check\` fails until it is cleared at its own root (\`wairon lock\` there).`,
      entry.key);
  }
  if (entry.state === 'drifted') {
    return finding(config, 'MEMBER_DRIFTED',
      `The member ${named(entry.key)} changed since it was approved: its lock no longer matches its own design and policy. Re-lock it at its own root (\`wairon lock\`).`,
      entry.key);
  }
  return null;
}

/**
 * ifamily_validator.checkMembers — the family checks over the root's graph:
 * MEMBER_NOT_FOUND, PROJECT_ID_COLLISION, a member's defaulted or missing id,
 * PROJECT_DEPENDENCY_CYCLE, MEMBER_UNAPPROVED, MEMBER_NOTHING_APPROVABLE and MEMBER_DRIFTED. Each at the
 * root's sddRuleSeverity override, else the code's default.
 */
export function checkMembers(family: ProjectFamily): ValidationIssue[] {
  const config = configOrNull();
  // Steps 1-3: the graph's problems and its loops.
  const out = [...problemFindings(family, config), ...cycleFindings(family, config)];
  // Step 6: the present members, whose approval states are read below, each at
  // its own root — the same answer the lock records and status prints.
  const present = new Set(family.nodes.filter((n) => n.namespace !== '').map((n) => n.namespace));
  // Stage 8: each referenced project member — present when its root opens; one
  // that cannot be opened is unavailable once, never a pass.
  for (const ref of referencedOf(family.nodes)) {
    if (ref.directory !== undefined) {
      present.add(ref.key);
      continue;
    }
    out.push(finding(config, 'EXTERNAL_CHECK_UNAVAILABLE',
      `The referenced member ${named(ref.key)} could not be opened: ${ref.problem}. Its own gate and its composition did not run — this is never a pass.`,
      ref.parent));
  }
  // Step 4: each family-only re-export from another project nobody reaches.
  out.push(...unreachedReexports(family, config));
  // Steps 5-6: each present project member. The root's own lock is not a family finding.
  for (const entry of projectApprovals()) {
    if (present.has(entry.key) && entry.as !== 'part') out.push(approvalFinding(entry, config));
  }
  // Step 7: resolved and returned.
  return out.filter((f): f is ValidationIssue => f !== null);
}

/** The projects a node's alias names: its members' and its family externals' aliases, each to the project key. */
function aliasTargets(node: ProjectNode): Map<string, string> {
  const out = new Map<string, string>(node.aliases);
  for (const e of node.externals) if (e.sourceKind === 'family' && e.producer !== undefined && !out.has(e.alias)) out.set(e.alias, e.producer);
  return out;
}

/**
 * Step 4 of checkMembers: an L0 entry at audience `project` — visible inside
 * the family only, so the family run sees every reader it can have — that
 * re-exports a name from another project of the family, and that no other
 * project of the family reaches through an alias of the re-exporting project:
 * a dead re-export (its consumer moved to the source, or left). Notice, on
 * the re-exporting project; dropping the entry is the fix.
 */
function unreachedReexports(family: ProjectFamily, config: ProjectConfig | null): (ValidationIssue | null)[] {
  const out: (ValidationIssue | null)[] = [];
  const keys = new Set(family.nodes.map((n) => n.namespace));
  // Every public name each project is reached by, through an alias naming it.
  const reached = new Map<string, Set<string>>();
  for (const ref of family.authoredReferences) {
    const owner = family.nodes.find((n) => n.namespace === (family.owners.get(ref.specId) ?? ''));
    if (!owner) continue;
    const targets = aliasTargets(owner);
    const via = ref.form === 'import' ? (ref.importedVia ?? '').split(', ') : [ref.authored.split('::')[0]];
    const name = ref.form === 'import' ? ref.authored : ref.authored.split('::')[1];
    for (const alias of via) {
      const project = targets.get(alias);
      if (project === undefined || project === owner.namespace || name === undefined) continue;
      reached.set(project, (reached.get(project) ?? new Set<string>()).add(name));
    }
  }
  for (const node of family.nodes) {
    let entries;
    try {
      entries = resolveProjectExports(node.namespace || undefined).entries;
    } catch {
      continue;
    }
    for (const entry of entries) {
      const from = entry.via[0];
      if ((entry.audience ?? 'instance') !== 'project' || from === undefined || from === node.namespace || !keys.has(from)) continue;
      if (reached.get(node.namespace)?.has(entry.publicName)) continue;
      out.push(finding(config, 'EXPORT_UNREACHED',
        `${named(node.namespace)} re-exports "${entry.publicName}" from ${named(from)} at audience project — the family only — but no project of the family reaches it through ${named(node.namespace)}: a dead re-export. Drop the entry from its L0 export table (or widen its audience if a consumer outside the family uses it).`,
        node.namespace));
    }
  }
  return out;
}

// ---- the approvals ---------------------------------------------------------
//
// Each project's approval and input debts, computed at that project's OWN root
// — its lock record against its own approval identity recomputed there, its
// inputs against its own inputs lock, and its release key from the two — so
// the answer about a project is the same whichever root asked (status-agrees).
// A parent's own approval holds nothing about its members, and reads nothing
// of theirs but their own records. Reads each project's own tree once and
// writes nothing.

/**
 * Step 7 at the bound root: the id of the project's own release key, from its
 * lock record with the inputs lock beside it (LockRecord.releaseKey, its own
 * `members` included). An inputs lock that cannot be read gives no key, so a
 * root's lock leaves the member unrecorded rather than recording a guess.
 */
function ownReleaseKey(record: LockRecord): string | undefined {
  try {
    return releaseKeyId(releaseKey(record, readInputsLock() ?? undefined));
  } catch {
    return undefined;
  }
}

/** The bound project's effective id from its own configuration, when it has a usable one. */
function ownProjectId(): string | undefined {
  const config = configOrNull();
  return (config ? effectiveProjectId(config) : null) ?? undefined;
}

/** Steps 4-10 at one project root, bound within a ceiling; `members` are its direct members' entries, already answered. */
function approvalAt(
  node: Pick<ProjectNode, 'namespace' | 'mountAlias' | 'parent' | 'id' | 'directory'>,
  ceiling: Ceiling,
  members: ProjectApproval[],
): ProjectApproval {
  return within(node.directory, ceiling, () => {
    // Step 5: its own approval identity — its design and policy, nothing it consumes.
    const current = computeApprovalId();
    // Step 6: its own lock record.
    const record = readLockRecord();
    // Step 10: what its build inputs owe — never part of the state.
    const inputs = projectInputs(members);
    // A referenced member's graph node carries no id: its own configuration names it.
    const projectId = node.id ?? ownProjectId();
    const base: ProjectApproval = {
      key: node.namespace,
      ...(node.mountAlias !== undefined ? { alias: node.mountAlias } : {}),
      ...(node.parent !== undefined ? { parent: node.parent } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      state: 'never',
      // Judged at its own root by the shared predicate: false only for an L0 with nothing below it.
      approvable: holdsDesign(),
      inputs,
    };
    // Step 8: none is never; a matching identity is approved; otherwise drifted.
    if (!record) return base;
    // Step 7: its own inputs lock gives, with the record, its release key.
    const key = ownReleaseKey(record);
    const matches = record.stateId.algorithm === current.algorithm && record.stateId.digest === current.digest;
    // The parts that moved, named, when the record's parts break down its
    // identity; parts that do not are ignored, said once. A record that holds
    // none (an upgrade that could not carry it) names no part.
    const partsProblem = gatePartsProblem(record, current);
    const usable = partsProblem === null && Object.keys(record.parts).length > 0;
    const moved = matches || !usable ? [] : movedParts(record, current.parts ?? {});
    // Step 9: what the approval still owes although its identity may match: a moved id.
    const owed = owedBy(record);
    return {
      ...base,
      state: matches && owed === undefined ? 'approved' : 'drifted',
      // Whether a human stands behind the record, judged at the project's own root.
      ratified: lockRatified(record),
      ...(key !== undefined ? { releaseKey: key } : {}),
      ...(moved.length > 0 ? { partsMoved: moved } : {}),
      ...(owed !== undefined ? { owed } : {}),
      ...(partsProblem !== null ? { partsIgnored: partsProblem } : {}),
    };
  });
}

/**
 * Step 8 of approvals at the bound root: what the approval on record owes
 * that its identity does not cover — the project id moved since it
 * (project_config.identity, the resolution the project-identity rule and
 * `lock-check` judge by) — as one sentence; undefined when nothing is owed.
 */
function owedBy(record: LockRecord): string | undefined {
  const config = configOrNull();
  if (!config || record.projectId === undefined) return undefined;
  const identity = projectIdentity(config, record.projectId);
  const now = identity.id === undefined ? 'no id at all' : identity.id;
  if (identity.problems.some((p) => p.kind === 'renamed')) return `the project was renamed since the approval (${record.projectId} → ${now}), and the approval still names the former id`;
  if (identity.problems.some((p) => p.kind === 'changed')) return `the project id changed since the approval (${record.projectId} → ${now})`;
  return undefined;
}

/**
 * ifamily_validator.inputs — with one project's root bound: what its build
 * inputs owe beside its approval, from its own committed files, so the answer
 * is location-independent. A hosted or git external (or referenced member) the
 * inputs lock holds no entry for is `unpinned`; a use of a pinned one its pin
 * does not record is `unrecorded`; a configured pack entry that loaded no pack, or whose pack has no
 * entry in the inputs lock, or whose doctrine digest differs from the recorded
 * one is `pack`; and, under composition.requireApprovedMembers, each direct
 * member project whose state is not approved is `member`. A path external is
 * read live and never owes a pin. Writes nothing.
 */
export function projectInputs(members: ProjectApproval[]): InputDebt[] {
  const debts: InputDebt[] = [];
  // Step 1: the declared hosted and git producers holding no pin, each with its problem.
  for (const pin of unpinned()) {
    // A never-pinned alias says so; a lock entry whose snapshot file is gone names the file.
    const state = pin.entry === undefined ? 'is not pinned' : `holds no pin: ${pin.problem ?? 'its pinned snapshot is missing or unreadable'}`;
    debts.push({ kind: 'unpinned', subject: pin.alias, sentence: `external "${pin.alias}" ${state} — run \`wairon externals pin ${pin.alias}\`` });
  }
  // Step 2: the uses of the pinned producers their pins do not record.
  for (const [alias, uses] of Object.entries(unrecorded())) {
    debts.push({
      kind: 'unrecorded', subject: alias, detail: uses,
      sentence: `external "${alias}" is used beyond its pin: ${uses.join(', ')} — re-pin it with \`wairon externals pin ${alias}\``,
    });
  }
  // Steps 3-6: the project's configuration, and the pack each of its entries loaded.
  const config = configOrNull();
  if ((config?.extensions?.packs ?? []).length > 0) {
    const loaded = loadProjectExtensions();
    const digests = packContents(loaded);
    const recorded = lockedPacks();
    // One debt per pack name, however many entries give the pack.
    const judged = new Set<string>();
    for (const { entry: written, pack, failure } of loaded.entries) {
      // The loaded pack's own name; an entry that loaded none is named as written.
      const name = pack?.name ?? (typeof written === 'string' ? written : written.name);
      if (judged.has(name)) continue;
      judged.add(name);
      const digest = pack ? ownGet(digests, name) : undefined;
      if (digest === undefined) {
        debts.push({ kind: 'pack', subject: name, sentence: `pack "${name}" cannot load: ${failure ?? 'it did not resolve'}` });
        continue;
      }
      const entry = ownGet(recorded, name);
      if (entry === undefined) {
        debts.push({ kind: 'pack', subject: name, sentence: `pack "${name}" is not recorded in the inputs lock — run \`wairon pack sync\`` });
      } else if (entry.digest !== digest) {
        debts.push({ kind: 'pack', subject: name, sentence: `pack "${name}" changed since it was recorded — run \`wairon pack sync\`` });
      }
    }
  }
  // Step 7: under requireApprovedMembers, each direct member whose own lock does not hold.
  if (config?.composition?.requireApprovedMembers) {
    for (const member of members) {
      if (member.as === 'part' || member.state === 'approved') continue;
      const who = member.alias ?? member.key;
      debts.push({
        kind: 'member', subject: who,
        sentence: `member "${who}" is ${member.state === 'never' ? 'not locked yet' : 'drifted'} — lock it at its own root`,
      });
    }
  }
  // Step 8.
  return debts;
}

/**
 * ifamily_validator.approvals — the bound project's approvals: the root's own
 * entry first, then each member within `depth` levels (all when omitted), in
 * walk order. A project that sets composition.requireApprovedMembers is judged
 * from its members' real entries, so the selection reaches one level further
 * below it than `depth` allows (those entries are not answered). A declared
 * member with no project on disk is `never`, and nothing is bound for it. The
 * caller must gate on reach itself before it asks about a family.
 */
export function projectApprovals(depth?: number): ProjectApproval[] {
  // Step 1: the bound root's project graph.
  const family = projectFamily();
  const root = path.resolve(getProjectRoot());
  const ceiling: Ceiling = { topRoot: root, narrowed: true };
  // Step 2: the projects to answer for, and the ones judged only for a requiring project's debts.
  const limit = depth ?? Infinity;
  // A path external (and anything read below it) is a live node judged for validity only: never a member, never answered here.
  const members = family.nodes.filter((n) => !underPathExternal(family, n));
  const selected = members.filter((n) => depthOf(family, n) <= limit);
  const requiring = selected.filter((n) => within(n.directory, ceiling, () => configOrNull()?.composition?.requireApprovedMembers === true));
  const extra = members.filter((n) => !selected.includes(n) && requiring.some((r) => n.parent === r.namespace));
  const walk = [...selected, ...extra];
  // A declared member with no project on disk: never, bound to nothing. Answered for
  // any project in the walk (a requiring parent counts it a debt), reported within `depth`.
  const answered: Array<{ entry: ProjectApproval; reported: boolean }> = [];
  for (const problem of family.problems) {
    if (problem.kind !== 'member-absent' || !problem.id) continue;
    const parentKey = problem.projects[0] ?? '';
    const parentNode = family.nodes.find((n) => n.namespace === parentKey);
    if (!parentNode || !walk.includes(parentNode)) continue;
    answered.push({
      entry: { key: parentKey === '' ? problem.id : `${parentKey}::${problem.id}`, alias: problem.id, parent: parentKey, state: 'never', inputs: [] },
      reported: selected.includes(parentNode) && depthOf(family, parentNode) + 1 <= limit,
    });
  }
  // Each referenced project member of a selected project, at the root it is
  // opened at (its sibling checkout, or the fetch cache at its pinned commit).
  for (const ref of referencedOf(walk)) {
    const reported = selected.some((n) => n.namespace === ref.parent);
    if (ref.directory === undefined) {
      answered.push({ entry: { key: ref.key, alias: ref.alias, parent: ref.parent, as: 'project', state: 'never', inputs: [] }, reported });
      continue;
    }
    const own = approvalAt({ namespace: ref.key, mountAlias: ref.alias, parent: ref.parent, directory: ref.directory }, { topRoot: ref.directory, narrowed: true }, []);
    answered.push({ entry: { ...own, as: 'project' }, reported });
  }
  // Steps 3-9: each loaded project at its own root, deepest first, so every
  // project's direct members are answered before it.
  const byKey = new Map<string, ProjectApproval>();
  for (const node of [...walk].sort((a, b) => depthOf(family, b) - depthOf(family, a))) {
    const direct = [...byKey.values(), ...answered.map((a) => a.entry)].filter((e) => e.parent === node.namespace && e.as !== 'part');
    byKey.set(node.namespace, approvalAt(node, ceiling, direct));
  }
  // Each part of a selected project, answered as a part: its state is its declaring project's.
  const parts: ProjectApproval[] = [];
  for (const node of selected) {
    const declaring = byKey.get(node.namespace);
    for (const part of node.parts) {
      parts.push({
        key: node.namespace === '' ? part.alias : `${node.namespace}::${part.alias}`,
        alias: part.alias,
        parent: node.namespace,
        as: 'part',
        state: declaring?.state ?? 'never',
        inputs: [],
      });
    }
  }
  // Steps 10-13: walk order, root first; the projects judged only for a requiring project's debts are left out.
  return [
    ...selected.map((n) => byKey.get(n.namespace)!),
    ...answered.filter((a) => a.reported).map((a) => a.entry),
    ...parts,
  ];
}

// ---- relation health -------------------------------------------------------
//
// What the canvas colours its consumption edges from: each project's externals
// status read at its OWN root — the very comparison compose judges — and, for a
// contained project member it references (no external, so no status names it),
// its own gate's findings on those references. Writes nothing, judges nothing.

/** The reach a relation read is bound with: the caller's grant, else the bound root; the request's record lookup kept. */
type RelationReach = { topRoot: string; parentReach: boolean; narrowed?: boolean; hostedLookup?: HostedRecordLookup };

/**
 * Step 2: the reach the caller granted — a hosted request's credential reach,
 * with its record lookup — or null when none was granted: a local caller reads
 * with no ceiling, the explicit walk `validate --family` makes, so a `../`
 * producer a project declares is compared rather than left out of reach.
 */
function relationReach(root: string): RelationReach | null {
  const granted = getRequestParentReach();
  if (!granted) return null;
  const lookup = getHostedLookup();
  const base = granted.parentReach
    ? { topRoot: granted.topRoot ?? root, parentReach: true, ...(granted.narrowed ? { narrowed: true } : {}) }
    : { topRoot: root, parentReach: true, narrowed: true };
  return { ...base, ...(lookup ? { hostedLookup: lookup } : {}) };
}

/** Why a contained member cannot be read in this request; null when it can (a hosted record the lookup answers, or no hosted request at all). */
function outsideReach(node: ProjectNode): string | null {
  const lookup = getHostedLookup();
  if (!lookup || node.namespace === '') return null;
  return lookup(node.id ?? node.namespace) === null ? `the project "${node.id ?? node.namespace}" lies outside this request's reach` : null;
}

/** What a reference into a contained member is called as a use: the public name it bound to, else the name it reaches. */
function referenceUse(ref: AuthoredReference): string {
  return ref.publicName ?? ref.resolved.split('::').pop() ?? ref.authored;
}

/** The gate's resolution failure at one reference's call site, if any. */
function failureAt(ref: AuthoredReference, failures: ValidationIssue[]): ValidationIssue | undefined {
  const site = `${ref.specId} (${ref.position})`;
  const last = ref.resolved.split('::').pop() ?? '';
  return failures.find((i) => i.resolution!.callSite === site
    && (i.resolution!.canonicalTarget === ref.authored || (i.resolution!.canonicalTarget ?? '').endsWith(`::${last}`)));
}

/**
 * Step 12: one contained member's relation — the consumer's own gate findings
 * on its references into it first, then the member compared with the approval
 * it is judged against (`approved`, when it has one): a used member that
 * changed, was renamed or went away since reads as it would on a pin, and the
 * member's own drift is carried.
 */
function containedStatus(child: ProjectNode, refs: AuthoredReference[], failures: ValidationIssue[], approved?: ExternalStatus): ExternalStatus {
  const base = { alias: child.mountAlias!, project: child.id ?? child.namespace, sourceKind: 'family' as const, pinned: false };
  const unreachable = outsideReach(child);
  if (unreachable) {
    const uses = [...new Set(refs.map(referenceUse))].map((name) => ({ publicName: name, state: 'unavailable' as const, code: 'EXTERNAL_CHECK_UNAVAILABLE', detail: unreachable }));
    return { ...base, reachable: false, stale: false, outOfReach: true, uses, detail: unreachable };
  }
  const uses: ExternalStatus['uses'] = [];
  for (const ref of refs) {
    const failed = failureAt(ref, failures);
    if (!failed) {
      // Compared with its approved surface: every verdict on this public name, or unchanged.
      const compared = (approved?.uses ?? []).filter((u) => u.publicName === referenceUse(ref));
      for (const use of compared.length ? compared : [{ publicName: referenceUse(ref), state: 'unchanged' as const }]) {
        if (!uses.some((u) => u.publicName === use.publicName && u.member === use.member && u.state === use.state)) uses.push(use);
      }
      continue;
    }
    const use: ExternalStatus['uses'][number] = { publicName: referenceUse(ref), state: 'removed', code: failed.code, detail: failed.resolution!.reason };
    if (!uses.some((u) => u.publicName === use.publicName && u.state === use.state)) uses.push(use);
  }
  return {
    ...base,
    reachable: true,
    stale: uses.some((u) => u.state === 'removed' || u.state === 'changed' || u.state === 'renamed'),
    ...(approved?.drifted ? { drifted: true } : {}),
    ...(approved?.staleFacts?.length ? { staleFacts: approved.staleFacts } : {}),
    uses,
    detail: approved ? `a live member, nothing pinned — ${approved.detail ?? 'compared with its approval'}` : 'a contained member, read live — nothing is pinned',
  };
}

/** Steps 7-11: with one project's root bound, a status per contained project member it references that no status already answers. */
function containedRelations(answered: ExternalStatus[]): ExternalStatus[] {
  // Step 8: its own graph — the references it writes into its own members.
  const own = projectFamily();
  const consumed = own.nodes
    .filter((n) => n.parent === '' && n.mountAlias !== undefined && n.pathExternal === undefined && !answered.some((s) => s.alias === n.mountAlias))
    .map((child) => ({
      child,
      refs: own.authoredReferences.filter((r) => (own.owners.get(r.specId) ?? '') === '' && r.producer === child.namespace && r.binding !== 'local'),
    }))
    .filter((c) => c.refs.length > 0);
  // Step 7: nothing contained is consumed.
  if (consumed.length === 0) return [];
  // Steps 9-10: its own gate under its own configuration, for the failures it raises on those references.
  const config = configOrNull();
  const failures = validateProject({ rules: config?.rules, projectType: config?.projectType })
    .issues.filter((i) => i.resolution !== undefined && i.resolution.outcome !== 'resolved');
  // Step 11: each member compared with the approval it is judged against — never a failure of the read.
  let approved: ExternalStatus[] = [];
  try {
    approved = memberStatuses();
  } catch {
    approved = [];
  }
  // Step 12.
  return consumed.map(({ child, refs }) => containedStatus(child, refs, failures, approved.find((s) => s.alias === child.mountAlias)));
}

/** Steps 5-12: one project's relations, bound to its own root within the reach. */
function relationsAt(key: string, dir: string, reach: RelationReach | null): ProjectRelations {
  const bound = <T>(fn: () => T): T => (reach === null ? runWithProjectRoot(dir, fn) : runWithProjectBinding(dir, reach, fn));
  return bound(() => {
    // Step 7: offline, the version each of its staged externals' producers holds at its stage now.
    const versions = new StageGate().producerVersions(true);
    // Step 8: everything it consumes as an external or a referenced member, a staged external with that version.
    const statuses = getExternalsStatus(undefined, versions);
    // Steps 7-11: what it consumes of its own contained members.
    const contained = containedRelations(statuses);
    // Step 12.
    return { project: key, externals: [...statuses, ...contained], comparedAt: new Date().toISOString() };
  });
}

/** Step 14: a project whose statuses could not be read — every edge from it unavailable, never a pass. */
function unopened(key: string, detail: string): ProjectRelations {
  return { project: key, externals: [], comparedAt: new Date().toISOString(), detail };
}

/**
 * ifamily_validator.relations — the family's relation health for the canvas:
 * the bound root and each project member at every level, contained and
 * referenced, each with its externals status read at its own root and stamped
 * with when; one that cannot be opened within the reach is answered with its
 * reason and no statuses. The caller grants the reach before it asks.
 */
export function familyRelations(): ProjectRelations[] {
  // Step 1: the bound root's graph.
  const family = projectFamily();
  const root = path.resolve(getProjectRoot());
  // Step 2: the projects to answer for, and the reach granted.
  const reach = relationReach(root);
  const out: ProjectRelations[] = [];
  // Steps 3-15: each contained project, root first.
  for (const node of family.nodes) {
    // Step 4: can its root be opened within the reach?
    const unreachable = outsideReach(node);
    if (unreachable || !files.exists(node.directory)) {
      out.push(unopened(node.namespace, unreachable ?? `its root ${node.directory} does not exist`));
      continue;
    }
    out.push(relationsAt(node.namespace, node.directory, reach));
  }
  // Then each referenced project member, at the root it is opened at — its own root its ceiling.
  for (const ref of referencedOf(family.nodes)) {
    if (ref.directory === undefined) {
      out.push(unopened(ref.key, ref.problem ?? 'its root could not be located'));
      continue;
    }
    const lookup = getHostedLookup();
    out.push(relationsAt(ref.key, ref.directory, { topRoot: ref.directory, parentReach: true, narrowed: true, ...(lookup ? { hostedLookup: lookup } : {}) }));
  }
  // Step 16: root first.
  return out;
}

// ---- the governance checks -------------------------------------------------
//
// Each selected project that declares composition.requirePolicies requires
// those packs of every selected member below it. Judged from the members'
// committed files only, so the family verdict is the same on every machine;
// nothing here reads the requirements at a member's own gate, and nothing
// here compares a pack with wairon's defaults — a pack's own loosening of
// wairon's checks is never a finding.

/** How a requiring project reads in a finding. */
function requiredBy(key: string): string {
  return key === '' ? 'the family root' : `"${key}"`;
}

/** A requirement as a finding names it: pack, range and profile. */
function requirementText(requirement: PackRequirement): string {
  return `"${requirement.pack}" ${requirement.version}${requirement.profile ? ` (profile "${requirement.profile}")` : ''}`;
}

/** Whether `node` lies below `ancestor` in the graph, at any level. */
function isBelow(family: ProjectFamily, node: ProjectNode, ancestor: string): boolean {
  let at: ProjectNode | null = node;
  while (at && at.parent !== undefined) {
    if (at.parent === ancestor) return true;
    at = familyNode(family, at.parent);
  }
  return false;
}

/** A governance finding at its default severity, stamped with the member's key. */
function policyIssue(code: 'POLICY_NOT_ADOPTED' | 'POLICY_DEVIATION', message: string, member: string, specId?: string): ValidationIssue {
  return { severity: FAMILY_SEVERITY[code], code, message, project: member, ...(specId !== undefined ? { specId } : {}) };
}

/** Step 9 of checkPolicies: one requiring project's findings at its own sddRuleSeverity, those it turned off dropped. */
function tunedBy(config: ProjectConfig | null, issues: ValidationIssue[]): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  for (const issue of issues) {
    const tuned = finding(config, issue.code, issue.message, issue.project ?? '', issue.specId);
    if (tuned) out.push(tuned);
  }
  return out;
}

/**
 * ifamily_validator.checkPolicies — the governance checks over the root's
 * graph. Every selected project that declares composition.requirePolicies
 * requires those packs of every selected member below it; a requirement whose
 * range does not parse is skipped here (the requiring project's own gate
 * reports it). Each finding is at the REQUIRING project's sddRuleSeverity
 * override, else its default.
 */
export function checkPolicies(family: ProjectFamily): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  // Step 1: each selected project with members in the selection, root first.
  for (const requirer of family.nodes) {
    const members = family.nodes.filter((n) => isBelow(family, n, requirer.namespace));
    if (members.length === 0) continue;
    // Steps 2-4: its own configuration, and its requirements that parse.
    const config = runWithProjectRoot(requirer.directory, configOrNull);
    const valid = config ? requiredPolicies(config).filter((r) => r.pack.trim() !== '' && rangeProblem(r) === null) : [];
    // Step 5: nothing valid is required here.
    if (valid.length === 0) continue;
    const caused: ValidationIssue[] = [];
    // Steps 6-8: each member below it, judged with its own root bound.
    for (const member of members) {
      caused.push(...runWithProjectRoot(member.directory, () => judgeAdoption(requirer.namespace, member.namespace, valid)));
    }
    // Step 9: at this project's overrides.
    out.push(...tunedBy(config, caused));
  }
  // Step 10.
  return out;
}

/** The member's entry for a required pack: the one that loaded the pack of that name, else a selection by that name that loaded none. */
interface AdoptedEntry {
  entry: PackSelection | string;
  /** The committed version: the selection's pin, or the legacy manifest's declared version. */
  version?: string;
  /** For a legacy path reference: its committed manifest's name. */
  label: string;
}

/** Step 4 of adoption: the member's entry for the pack, read from its committed configuration and manifests. */
function entryFor(loaded: LoadedExtensions, pack: string): AdoptedEntry | null {
  // The later of two entries that give one pack, which the loader's merge lets win.
  const gave = [...loaded.entries].reverse().find((e) => e.pack?.name === pack)
    ?? loaded.entries.find((e) => !e.pack && typeof e.entry !== 'string' && e.entry.name === pack);
  if (!gave) return null;
  const { entry, pack: committed } = gave;
  if (typeof entry !== 'string') {
    // A selection's committed version is its pin, never the version that loaded.
    return { entry, ...(entry.version ? { version: entry.version } : {}), label: entry.version ? `${entry.name}@${entry.version}` : entry.name };
  }
  return { entry, ...(committed?.version ? { version: committed.version } : {}), label: `${entry} (${pack}${committed?.version ? `@${committed.version}` : ', unversioned'})` };
}

/**
 * ifamily_validator.adoption — with one member's root bound: its adoption of
 * the requirements one requiring project places on it, from its committed
 * files only. POLICY_NOT_ADOPTED when it has no entry for the pack, the entry
 * floats (no version pin), the committed version is outside the range, or the
 * required profile does not govern it; an adopted requirement's settings are
 * then compared by policyDeviations. Answered at the default severities.
 */
export function judgeAdoption(requiring: string, member: string, requirements: PackRequirement[]): ValidationIssue[] {
  // Step 1: the member's own configuration.
  const config = configOrNull();
  if (!config) return [];
  // Step 2: its packs, for which pack each of its entries gives.
  const loaded = loadProjectExtensions();
  const out: ValidationIssue[] = [];
  const who = `The member ${named(member)}`;
  // Step 3: each requirement.
  for (const requirement of requirements) {
    const wanted = `${requirementText(requirement)}, required by ${requiredBy(requiring)}`;
    // Step 4: the member's entry for the pack.
    const adopted = entryFor(loaded, requirement.pack);
    // Steps 5-7: not selected at all.
    if (!adopted) {
      out.push(policyIssue('POLICY_NOT_ADOPTED', `${who} does not select the pack ${wanted}. Select it in the member's own configuration (\`wairon pack use ${requirement.pack}@<version> --pin\` at its root).`, member));
      continue;
    }
    // Steps 8-10: a floating selection cannot be judged.
    if (typeof adopted.entry !== 'string' && !adopted.entry.version) {
      out.push(policyIssue('POLICY_NOT_ADOPTED', `${who} selects "${adopted.label}" for the pack ${wanted}, unpinned — a family cannot judge a floating selection; pin a version (\`wairon pack use ${requirement.pack}@<version> --pin\`).`, member));
      continue;
    }
    // Steps 11-13: outside the range.
    if (!admits(requirement, adopted.version)) {
      out.push(policyIssue('POLICY_NOT_ADOPTED', `${who} selects "${adopted.label}", outside the range of the pack ${wanted}: ${adopted.version ? `version ${adopted.version} is not admitted by "${requirement.version}"` : `an unversioned pack is admitted by "*" only`}.`, member));
      continue;
    }
    // Steps 14-16: the required profile does not govern.
    if (requirement.profile && config.projectType !== requirement.profile) {
      out.push(policyIssue('POLICY_NOT_ADOPTED', `${who} selects "${adopted.label}" for the pack ${wanted}, but is governed by "${config.projectType}", not the required profile "${requirement.profile}". Set its projectType to "${requirement.profile}".`, member));
      continue;
    }
    // Steps 17-19: the adopted pack's manifest, the loader's way; one that did not load has no settings.
    const manifest = packManifest(adopted.entry);
    if (!manifest) continue;
    // Step 20: the member's overrides against the pack's settings under the governing profile.
    const governing = requirement.profile ?? (Object.prototype.hasOwnProperty.call(manifest.profiles, config.projectType) ? config.projectType : null);
    out.push(...policyDeviations(member, requirement, packSettings(manifest, governing)));
    // Step 21: judged.
  }
  // Step 22.
  return out;
}

/** A value as a finding quotes it. */
function shown(value: unknown): string {
  return typeof value === 'string' ? `"${value}"` : JSON.stringify(value);
}

/** One key-level overlay's deviations: each key the pack sets that the member replaces with another value. */
function keyDeviations(label: string, packValues: Record<string, unknown> | undefined, memberValues: Record<string, unknown> | undefined): { setting: string; pack: unknown; member: unknown }[] {
  const out: { setting: string; pack: unknown; member: unknown }[] = [];
  for (const [key, value] of Object.entries(packValues ?? {})) {
    if (value === undefined || key === 'stereotypes') continue;
    const mine = ownGet(memberValues, key);
    if (mine !== undefined && JSON.stringify(mine) !== JSON.stringify(value)) out.push({ setting: `${label}.${key}`, pack: value, member: mine });
  }
  return out;
}

/** Every lint.allow on the member's specs, with the spec it sits on. */
function lintAllows(): { specId: string; code: string; at?: string }[] {
  const specs: { id: string; lint?: { allow?: { code: string; at?: string }[] } }[] = [
    ...loadSubsystemSpecs(), ...loadComponentSpecs(), ...loadInterfaceSpecs(), ...loadImplementationSpecs(), ...loadTypeSpecs(),
  ];
  return specs.flatMap((s) => (s.lint?.allow ?? []).map((a) => ({ specId: s.id, code: a.code, ...(a.at !== undefined ? { at: a.at } : {}) })));
}

/**
 * ifamily_validator.deviations — with one member's root bound: every override
 * the member makes against the settings an adopted pack sets under its
 * governing profile, as POLICY_DEVIATION (notice): rule severities, design
 * depth (project and subsystem), naming, complexity and documentation keys, a
 * subsystem profile other than the governing one, and each lint.allow over a
 * code the pack sets. A key the profile does not set is not a deviation, and
 * nothing is compared with wairon's defaults.
 */
export function policyDeviations(member: string, requirement: PackRequirement, settings: PackSettings): ValidationIssue[] {
  // Steps 1-6: the member's configuration and specs.
  const rules = configOrNull()?.rules;
  const subsystems = loadSubsystemSpecs();
  const allows = lintAllows();
  const under = settings.profile ? `under its profile "${settings.profile}"` : 'with none of its profiles governing';
  const about = `the pack "${requirement.pack}" (required ${requirement.version})`;
  const deviation = (setting: string, pack: unknown, mine: unknown, specId?: string): ValidationIssue =>
    policyIssue('POLICY_DEVIATION', `The member ${named(member)} adopted ${about} but changes ${setting}: the pack sets ${shown(pack)} ${under}, the member ${shown(mine)}. Visible, not blocking — the member's own configuration decides.`, member, specId);
  const out: ValidationIssue[] = [];
  // Step 7: rule severities the pack sets.
  for (const [code, severity] of Object.entries(rules?.sddRuleSeverity ?? {})) {
    const packs = ownGet(settings.severities, code);
    if (packs !== undefined && packs !== severity) out.push(deviation(`rules.sddRuleSeverity.${code}`, packs, severity));
  }
  // Step 8: design depth, the project's and each subsystem's.
  if (settings.designDepth) {
    if (rules?.designDepth && rules.designDepth !== settings.designDepth) out.push(deviation('rules.designDepth', settings.designDepth, rules.designDepth));
    for (const s of subsystems) {
      if (s.designDepth && s.designDepth !== settings.designDepth) out.push(deviation(`the designDepth of subsystem "${s.id}"`, settings.designDepth, s.designDepth, s.id));
    }
  }
  // Step 9: naming (with each stereotypes entry), complexity and documentation keys.
  const overlays = [
    ...keyDeviations('rules.naming', settings.naming, rules?.naming),
    ...keyDeviations('rules.naming.stereotypes', settings.naming?.stereotypes, rules?.naming?.stereotypes),
    ...keyDeviations('rules.complexity', settings.complexity, rules?.complexity),
    ...keyDeviations('rules.documentation', settings.documentation, rules?.documentation),
  ];
  for (const o of overlays) out.push(deviation(o.setting, o.pack, o.member));
  // Step 10: a subsystem governed by another profile.
  if (settings.profile) {
    for (const s of subsystems) {
      if (s.profile && s.profile !== settings.profile) out.push(deviation(`the profile of subsystem "${s.id}"`, settings.profile, s.profile, s.id));
    }
  }
  // Step 11: each lint.allow over a code the pack sets.
  for (const allow of allows) {
    if (ownGet(settings.severities, allow.code) === undefined) continue;
    out.push(deviation(`a lint.allow of ${allow.code}${allow.at ? ` at "${allow.at}"` : ''} on "${allow.specId}"`, ownGet(settings.severities, allow.code), 'allowed', allow.specId));
  }
  // Step 12.
  return out;
}

// ---- reachability and networks ---------------------------------------------
//
// The proofs only the family can make. Each selected project's own gate judged
// its own tree; this composes the family's reach model from each project's own
// model and the family's cross-project references, and judges it: the networks
// around a member, every call that crosses into a network, and the proof of
// every network-scoped entry. A member's own verdict is unchanged by it.

/** Each selected project's network declaration, read from its configuration under its own binding. */
function networksOf(family: ProjectFamily): Map<string, NetworkDeclaration> {
  const out = new Map<string, NetworkDeclaration>();
  for (const node of family.nodes) {
    const network = runWithProjectRoot(node.directory, configOrNull)?.network;
    if (network) out.set(node.namespace, network);
  }
  return out;
}

/** A spec key qualified into the family root's key space, back to the owning project's local key. */
/**
 * Step 12 of run at a member's own root: the enclosing family's network
 * findings (judged, tuned and lint-allow filtered at its top root) on the
 * bound project and its own members, re-keyed relative to the bound root — one
 * the selected projects' own gates already carried is not repeated.
 */
function memberReachFindings(enclosing: ReachModel, already: ValidationIssue[]): ValidationIssue[] {
  const focus = enclosing.focus ?? '';
  const seen = new Set(already.map((i) => `${i.project ?? ''}\u0000${i.code}\u0000${i.specId ?? ''}\u0000${i.message}`));
  const out: ValidationIssue[] = [];
  for (const f of enclosing.findings ?? []) {
    const at = projectOfFinding(enclosing, f);
    if (at !== focus && !at.startsWith(`${focus}::`)) continue;
    const project = at === focus ? '' : at.slice(focus.length + 2);
    const specId = f.specId !== undefined ? localKey(focus, f.specId) : undefined;
    const key = `${project}\u0000${f.code}\u0000${specId ?? ''}\u0000${f.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ severity: f.severity, code: f.code, message: f.message, project, ...(specId !== undefined ? { specId } : {}) } as ValidationIssue);
  }
  return out;
}

function localKey(project: string, key: string): string {
  return project !== '' && key.startsWith(`${project}::`) ? key.slice(project.length + 2) : key;
}

/**
 * The key of the project a finding of the family's reach model sits on: the
 * project holding the spec it names — a verb's Portal (MULTIPLE_GATEWAYS sits
 * on its network's first gateway Portal), a call's caller. Never read from a
 * name in the message.
 */
function projectOfFinding(model: ReachModel, finding: { code: string; specId?: string; at?: string; message: string }): string {
  if (finding.specId === undefined) return '';
  const verb = model.verbs.find((v) => v.portal === finding.specId);
  if (verb) return verb.project;
  const call = model.calls.find((c) => c.fromComponent === finding.specId && c.evidence === finding.at);
  return call?.fromProject ?? '';
}

/**
 * ifamily_validator.checkReach — the reachability and network checks only the
 * family run can make: GATEWAY_BYPASSED, MULTIPLE_GATEWAYS and
 * EXPORT_BEYOND_NETWORK on a member's verbs and on calls crossing into a
 * network, ENTRY_UNPROVEN and ENTRY_SCOPE_UNBOUNDED for every network-scoped
 * entry. A finding a project's own gate already carried is not repeated; each
 * is stamped with the project whose spec it sits on, tuned by that project's
 * rules.sddRuleSeverity, and dropped when a lint.allow on that spec covers it
 * at its site.
 */
export function checkReach(family: ProjectFamily, models: Map<string, ReachModel>): ValidationIssue[] {
  // Step 1: each selected project's network declaration.
  const networks = networksOf(family);
  // Steps 2-3: the family's reach model, judged.
  const model = composeReach(models, family, networks);
  const findings = judgeNetwork(model);
  // Step 4: what each declaring project's own gate already carried (its own
  // network over its own tree) is not repeated.
  const carried = new Set<string>();
  for (const [key, own] of models) {
    if (!networks.has(key)) continue;
    for (const f of judgeNetwork(own)) {
      carried.add(`${key}\u0000${f.code}\u0000${f.specId ?? ''}\u0000${f.at ?? ''}`);
    }
  }
  const nodeOf = new Map(family.nodes.map((n) => [n.namespace, n] as const));
  const configs = new Map<string, ProjectConfig | null>();
  const allows = new Map<string, { specId: string; code: string; at?: string }[]>();
  const out: ValidationIssue[] = [];
  for (const f of findings) {
    const project = projectOfFinding(model, f);
    const local = f.specId !== undefined ? localKey(project, f.specId) : undefined;
    if (carried.has(`${project}\u0000${f.code}\u0000${local ?? ''}\u0000${f.at ?? ''}`)) continue;
    const node = nodeOf.get(project);
    if (!configs.has(project)) configs.set(project, node ? runWithProjectRoot(node.directory, configOrNull) : null);
    if (!allows.has(project)) allows.set(project, node ? runWithProjectRoot(node.directory, lintAllows) : []);
    // A lint.allow on the spec the finding sits on covers it at its site.
    const allowed = local !== undefined && (allows.get(project) ?? []).some((a) =>
      a.specId === local && a.code === f.code && (a.at ?? undefined) === (f.at ?? undefined));
    if (allowed) continue;
    const tuned = finding(configs.get(project) ?? null, f.code, f.message, project, f.specId);
    if (tuned) out.push(tuned);
  }
  // Steps 5-6: an allow of a code the family judges, on a selected project's
  // own spec, that covers no finding of the family's model at its site (carried
  // by the project's own gate or not) is stale. The project's own gate left
  // that judgement here, because only this run sees every finding of them.
  const codes = new Set(familyCodes());
  const fired = new Set(carried);
  for (const f of findings) {
    const project = projectOfFinding(model, f);
    fired.add(`${project}\u0000${f.code}\u0000${f.specId !== undefined ? localKey(project, f.specId) : ''}\u0000${f.at ?? ''}`);
  }
  for (const key of models.keys()) {
    const node = nodeOf.get(key);
    if (!node) continue;
    if (!allows.has(key)) allows.set(key, runWithProjectRoot(node.directory, lintAllows));
    if (!configs.has(key)) configs.set(key, runWithProjectRoot(node.directory, configOrNull));
    for (const a of allows.get(key) ?? []) {
      // A contained member's specs are keyed under its namespace: its own run judges them.
      if (!codes.has(a.code) || a.specId.includes('::')) continue;
      if (fired.has(`${key}\u0000${a.code}\u0000${a.specId}\u0000${a.at ?? ''}`)) continue;
      const at = a.at !== undefined ? ` at "${a.at}"` : '';
      const stale = finding(
        configs.get(key) ?? null,
        'UNUSED_LINT_ALLOW',
        `Spec "${a.specId}"${key === '' ? '' : ` of ${named(key)}`} allows "${a.code}"${at}, but the family run reports no such finding there — remove the stale allow (the project's own gate leaves allows of the family's reach codes to this run).`,
        key,
        key === '' ? a.specId : `${key}::${a.specId}`,
      );
      if (stale) out.push(stale);
    }
  }
  // Step 7.
  return out;
}

/**
 * ifamily_validator.reachModel — the family's reach model at the bound root,
 * for the derived networking outputs: the same selection and reach the family
 * run makes, each selected project's own model (spec_validator.reachModel
 * under its own binding), composed with the family's references. At a project
 * without members it is that project's own model, composed. Reads; writes
 * nothing.
 */
export function reachModel(options: ValidationOptions): ReachModel {
  let model!: ReachModel;
  // Step 1: every project's own model inside one read window.
  files.withReadWindow(() => { model = familyReachModel(options); });
  return model;
}

/** The family's reach model itself, inside the window reachModel opened. */
function familyReachModel(options: ValidationOptions): ReachModel {
  // Steps 2-3: a member's view is its enclosing family's, unless the run asked for the member alone.
  if (options.memberDepth !== 0) {
    const enclosing = enclosingFamilyModel(options);
    if (enclosing) return enclosing;
  }
  // Step 6: the bound root's project graph, and the selection the family run makes.
  const family = projectFamily();
  const root = path.resolve(getProjectRoot());
  const ceiling = reachCeiling(root, options.family);
  const selected = selectProjects(family, options);
  const models = new Map<string, ReachModel>();
  // Steps 7-9: each selected project's own model, under its own binding.
  for (const { node } of selected) {
    models.set(node.namespace, within(node.directory, ceiling, () => ownReachOf(options)));
  }
  // Step 10: composed.
  const scoped = narrowed(family, selected);
  return within(root, ceiling, () => {
    const model = composeReach(models, scoped, networksOf(scoped));
    // Steps 11-12: judged, so no derived output trusts a design that fails the
    // gate: each finding tuned by the severity of the project whose spec it
    // sits on, and dropped when a lint.allow there covers it at its site (an
    // error is never allowed, so a refused flow stays refused).
    // Step 13: with the root's id, its externals' aliases and each renamed member's former names.
    const config = configOrNull();
    const externals = Object.keys(config?.externals ?? {});
    return {
      ...model,
      findings: judgedFindings(model, scoped),
      ...(config?.id !== undefined ? { rootProject: config.id } : {}),
      ...(externals.length > 0 ? { externals } : {}),
      ...formerNamesOf(scoped),
    };
  });
}

/** Each selected member's former ids (previousIds), qualified like its key, mapped to its key: empty entries left out. */
function formerNamesOf(family: ProjectFamily): { formerNames?: Record<string, string> } {
  const out: Record<string, string> = {};
  for (const node of family.nodes) {
    if (node.namespace === '') continue;
    const previous = runWithProjectRoot(node.directory, configOrNull)?.previousIds ?? [];
    for (const id of previous) {
      const former = keyIn(node.parent ?? '', id);
      if (former !== node.namespace && !family.nodes.some((n) => n.namespace === former)) out[former] = node.namespace;
    }
  }
  return Object.keys(out).length > 0 ? { formerNames: out } : {};
}

/**
 * Steps 2-5 of reachModel: at a member's own root, the enclosing family's
 * model — read at its top root by this same workflow, focused on the member's
 * key there and naming that root — so a member's view and its family's agree
 * row for row. Null at a top root, or when no parent is in the request's reach.
 */
function enclosingFamilyModel(options: ValidationOptions): ReachModel | null {
  const bound = path.resolve(getProjectRoot());
  let top: string | null = null;
  let parent = resolveChainingParent();
  for (let hops = 0; parent && hops < 32; hops++) {
    top = path.resolve(parent.parentRoot);
    parent = runWithProjectRoot(top, resolveChainingParent);
  }
  if (top === null) return null;
  const topRoot = top;
  return runWithProjectRoot(topRoot, () => {
    const member = projectFamily().nodes.find((n) => path.resolve(n.directory) === bound);
    if (!member || member.namespace === '') return null;
    const model = reachModel({ ...options, memberDepth: undefined });
    return { ...model, focus: member.namespace, judgedAt: topRoot };
  });
}

/** Steps 6-7 of reachModel: the composed model's network findings, tuned and lint-allow filtered. */
function judgedFindings(model: ReachModel, family: ProjectFamily): ReachFinding[] {
  const nodeOf = new Map(family.nodes.map((n) => [n.namespace, n] as const));
  const configs = new Map<string, ProjectConfig | null>();
  const allows = new Map<string, { specId: string; code: string; at?: string }[]>();
  const out: ReachFinding[] = [];
  for (const f of judgeNetwork(model)) {
    const project = projectOfFinding(model, f);
    const node = nodeOf.get(project);
    if (!configs.has(project)) configs.set(project, node ? runWithProjectRoot(node.directory, configOrNull) : null);
    if (!allows.has(project)) allows.set(project, node ? runWithProjectRoot(node.directory, lintAllows) : []);
    const local = f.specId !== undefined ? localKey(project, f.specId) : undefined;
    const tuned = finding(configs.get(project) ?? null, f.code, f.message, project, f.specId);
    if (!tuned) continue;
    const allowed = tuned.severity !== 'error' && local !== undefined && (allows.get(project) ?? []).some((a) =>
      a.specId === local && a.code === f.code && (a.at ?? undefined) === (f.at ?? undefined));
    if (allowed) continue;
    out.push({
      severity: tuned.severity,
      code: f.code,
      message: f.message,
      ...(f.specId !== undefined ? { specId: f.specId } : {}),
      ...(f.at !== undefined ? { at: f.at } : {}),
      ...(f.covers !== undefined ? { covers: f.covers } : {}),
    });
  }
  return out;
}

// ---- topics across the family -----------------------------------------------

/**
 * Step 10 of run: pair topics across the family. A selected project's
 * UNCONSUMED_TOPIC (or UNSOURCED_SUBSCRIPTION) on a component is dropped when
 * every topic that component leaves unpaired inside its own project is
 * subscribed (or emitted) by another selected project — a topic a sibling
 * consumes goes somewhere. Read from the topic ends of the projects' own reach
 * models, never from a finding's message. The project's own gate, run alone,
 * still reports it.
 */
function pairTopicsAcrossFamily(issues: ValidationIssue[], models: Map<string, ReachModel>): ValidationIssue[] {
  const ends = [...models.entries()].flatMap(([project, m]) => (m.topics ?? []).map((t) => ({ ...t, project })));
  if (ends.length === 0) return [...issues];
  /** Whether a component's unpaired topics on one side are all paired by another project. */
  const pairedElsewhere = (project: string, component: string, emits: boolean): boolean => {
    const own = ends.filter((e) => e.project === project);
    const mine = own.filter((e) => e.component === component && e.emits === emits).map((e) => e.topic);
    const unpaired = mine.filter((t) => !own.some((o) => o.topic === t && o.emits !== emits));
    if (unpaired.length === 0) return false;
    return unpaired.every((t) => ends.some((o) => o.project !== project && o.topic === t && o.emits !== emits));
  };
  return issues.filter((i) => {
    if (i.code !== 'UNCONSUMED_TOPIC' && i.code !== 'UNSOURCED_SUBSCRIPTION') return true;
    if (i.project === undefined || i.specId === undefined) return true;
    return !pairedElsewhere(i.project, i.specId, i.code === 'UNCONSUMED_TOPIC');
  });
}

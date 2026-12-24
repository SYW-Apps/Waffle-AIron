import { authenticateSession } from './auth.js';
import { existingProjectRoot } from './projects.js';
import { runWithProjectRoot } from '../utils/fs.js';
import * as hostCore from './adapters/core.js';
import { ForbiddenError, UnauthenticatedError, assertReviewedState } from './errors.js';
import type { ApprovalVerdict } from '../core/approval.js';
import type { ApprovalSettings, ApprovalSettingsLevel, ApprovalSettingsOverride, DesignReview, LockReadiness, OriginReport, ReviewBaselineDiff } from '../core/index.js';
import type { FindingRulingRequest } from '../core/reviews.js';
import { describeApprover, lockRatified, type ProjectApproval } from '../models/lock.js';
import { familyApprovals, computeApprovalId, validateAsCompleteAsync } from './adapters/validator.js';
import type { ValidationResult } from '../core/validation.js';
import type { HostConfig } from './types.js';
import { gitHead, processes } from '../io/index.js';
import * as instanceUpgrade from './upgrade.js';
import { registerLocalDevProject } from './local-dev-registration.js';
import { WAIRON_MAJOR } from '../config/defaults.js';
import type { TreeBehind } from './types.js';
import * as path from 'path';
import * as fs from 'fs';
import { declaredExternals, declaredMembers } from '../models/project.js';
import type { DevProducer } from './dev-watcher.js';

// ---------------------------------------------------------------------------
// dev_cockpit_orchestrator (sdd_host) — the dev page's review, approval settings and commands.
//
// Only the local development server has them. The human's review and approval
// are read and recorded through the core adapter, bound to the served project;
// the human's commands (lock, generate, doctor --fix) are the ones the starting
// CLI handed the server in its configuration, so the page runs exactly what the
// terminal runs. One command runs at a time.
// ---------------------------------------------------------------------------

/** What a human command run from the dev page did: whether it succeeded and the lines it printed, colour codes removed. */
export interface DevCommandResult {
  /** `lock`, `generate` or `doctor`. */
  command: string;
  /** Whether it succeeded. */
  ok: boolean;
  /** The lines it printed, colour codes removed. */
  output: string[];
}

/** One human command the CLI that started the dev server hands it to run on the page's behalf; `root` is the project folder to run at (the served project's when absent). */
export type DevCommand = (root?: string) => Promise<DevCommandResult>;

/** The CLI's own lock: `wairon lock --yes --state <the identity the page showed>` at `root` (the served project's when absent). */
export type DevLockCommand = (root: string | undefined, expectedStateId: string) => Promise<DevCommandResult>;

/** The human commands `wairon dev` hands its server: the CLI's own lock, generate and doctor --fix. */
export interface DevCommands {
  lock: DevLockCommand;
  generate: DevCommand;
  doctor: DevCommand;
  /** The family panel's commands: one checked family command, run through the CLI's own command parser. */
  family: DevFamilyRunner;
  /** The upgrade of the served checkout: `wairon upgrade` at the served root. */
  upgrade: DevUpgradeCommand;
  /** How the CLI that started the server is invoked at the served root (`wairon`, or the node command of a local build). */
  invocation: string;
}

/** `wairon upgrade` at the served root as the CLI that started the dev server runs it: with `report`, the plan and nothing written; otherwise applied unattended, the page's button being the confirmation. */
export type DevUpgradeCommand = (report: boolean) => Promise<DevCommandResult>;

/** What the dev page shows when the served checkout was written by an older wairon major. */
export interface DevUpgradeNeed {
  /** Each served tree an older major wrote. */
  trees: TreeBehind[];
  /** This wairon's major. */
  runningMajor: number;
  /** Whether the served checkout has uncommitted changes. */
  uncommitted: boolean;
  /** The terminal command that runs the same upgrade at the served root. */
  command: string;
}

/** The answer to opening a source file in the developer's editor. */
export interface DevOpenResult {
  /** Whether the editor was started on the file. */
  opened: boolean;
  /** The editor command used. */
  editor?: string;
  /** Why it was not opened. */
  reason?: string;
}

/** What the dev page shows a human reviewing one project's design (dev_review_state). */
export interface DevReviewState {
  /** The alias of the direct member project this state is for; absent for the served project. */
  member: string | null;
  /** The baseline and the specs added, changed and removed since it. */
  changed: ReviewBaselineDiff;
  /** The ids of the components whose own spec, contract or implementation is among the changed or added specs, for the canvas to mark. */
  changedComponents: string[];
  /** The settings in force, the human approval and agent review of the design as it stands, and what the lock still needs. */
  readiness: LockReadiness;
  /** For each spec added or changed since the baseline, keyed as the diff names it (a moved-and-changed spec by its path now), its current design digest; empty when there is no baseline. */
  specDigests: Record<string, string>;
}

/** The served project's approval state for the dev page: whether it carries a lock, who locked it when, and what the lock says about the tree now. */
export interface DevApproval {
  /** Whether the project carries a lock record at all. */
  approved: boolean;
  /** When the last lock was taken. */
  approvedAt?: string;
  /** Who took the last lock. */
  approvedBy?: string;
  /** What the lock says about the tree now: drifted, the moved specs, the line to show. */
  verdict: ApprovalVerdict;
  /** The branch the served checkout has now; absent outside a git checkout or on a detached HEAD. */
  branch?: string;
  /** The served project's name (its system spec's name); absent when the spec cannot be read. */
  projectName?: string;
  /** The direct member projects' approvals, each judged at its own root; absent when they cannot be read. */
  members?: ProjectApproval[];
  /** Whether a human stands behind the approval on record (false when an agent approved it; true when there is none). */
  ratified: boolean;
}

/** The id of the one project the development server serves. */
const DEV_PROJECT_ID = 'local';

const COMMAND_NAMES: ReadonlySet<string> = new Set(['lock', 'generate', 'doctor']);

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/** A command's output with colour codes removed. */
function plain(lines: readonly string[]): string[] {
  return lines.map((l) => l.replace(ANSI, ''));
}

/** Whether a command is running; the dev server runs one at a time. */
let running = false;

/** Authenticate the session and answer the served project's root, refusing a server that is not the local development server. */
function servedRoot(cfg: HostConfig, sessionId: string): string {
  if (cfg.devMode !== true) throw new ForbiddenError('not the local development server');
  const principal = authenticateSession(cfg.dataDir, sessionId);
  if (!principal.authenticated) throw new UnauthenticatedError();
  const root = existingProjectRoot(cfg.dataDir, DEV_PROJECT_ID);
  if (!root) throw new ForbiddenError('the development project is not registered');
  return root;
}

/** Run one handed command (never overlapping another), turning a thrown error into a failed result. */
async function runHanded(cfg: HostConfig, name: string, root?: string, expectedStateId?: string): Promise<DevCommandResult> {
  const handed = cfg.devCommands;
  if (cfg.devMode !== true || !handed || !COMMAND_NAMES.has(name) || running) {
    throw new Error('the command cannot run');
  }
  running = true;
  try {
    const result = name === 'lock'
      ? await handed.lock(root, expectedStateId as string)
      : await (handed as unknown as Record<string, DevCommand>)[name](root);
    return { command: name, ok: result.ok, output: plain(result.output) };
  } catch (e) {
    return { command: name, ok: false, output: plain([e instanceof Error ? e.message : String(e)]) };
  } finally {
    running = false;
  }
}

/** The served project's direct member projects, each judged at its own root. A contained project member carries no `as`; a part carries `as: part` and is approved with the served project, so it is left out. */
function directMembers(root: string): ProjectApproval[] {
  return runWithProjectRoot(root, () =>
    familyApprovals(1).filter((a) => a.parent === '' && a.as !== 'part' && a.alias !== undefined && a.alias !== '' && a.key !== ''));
}

/** The folder of a member declared by the served project, or undefined when it is not a folder on disk. */
function memberFolder(root: string, alias: string): string | undefined {
  return runWithProjectRoot(root, () => {
    let config: ReturnType<typeof hostCore.loadProjectConfig>;
    try {
      config = hostCore.loadProjectConfig();
    } catch {
      config = null;
    }
    if (!config) return undefined;
    const member = declaredMembers(config).find((m) => m.alias === alias);
    if (!member || (member.storage !== 'contained' && member.storage !== 'path')) return undefined;
    const location = member.path ?? member.source.path;
    return location ? path.resolve(root, location) : undefined;
  });
}

/** The folder a named direct member project is locked at, refusing an alias that names none and a member that is not a folder on disk. */
function memberRootOf(root: string, alias: string): string {
  if (!directMembers(root).some((a) => a.alias === alias)) throw new ForbiddenError('no member project of that alias');
  const folder = memberFolder(root, alias);
  if (!folder || !fs.existsSync(path.join(folder, '.wai'))) {
    throw new ForbiddenError(`the member project "${alias}" is not a folder on disk, so it cannot be locked from here`);
  }
  return folder;
}

/**
 * The components a set of changed spec paths (as the lock record keys them) belongs to: a component's own
 * file, its contract's, its implementation's. Both layouts are read: a component's folder holding
 * `.index.yaml`, `.interface.yaml` and `.implementation.yaml`, and the flat `components/<id>.yaml`,
 * `interfaces/<id>.yaml`, `implementations/<id>.yaml`.
 */
function componentsOf(paths: readonly string[]): string[] {
  const components = new Set(hostCore.loadComponentSpecs().map((c) => c.id));
  const contractOwner = new Map(hostCore.loadInterfaceSpecs().map((i) => [i.id, i.component] as const));
  const implOwner = new Map(hostCore.loadImplementationSpecs().map((i) => [i.id, contractOwner.get(i.contract)] as const));
  const out = new Set<string>();
  for (const p of paths) {
    const segments = p.split('/');
    const file = segments[segments.length - 1];
    const stem = file.replace(/.ya?ml$/, '');
    const folder = segments[segments.length - 2] ?? '';
    const inTypes = segments.includes('types');
    if (file.startsWith('.') && !inTypes && components.has(folder)) out.add(folder);
    else if (folder === 'components' && components.has(stem)) out.add(stem);
    else if (folder === 'interfaces' && contractOwner.has(stem)) out.add(contractOwner.get(stem) as string);
    else if (folder === 'implementations' && implOwner.get(stem)) out.add(implOwner.get(stem) as string);
  }
  return [...out].sort();
}

/** The spec paths a diff names as added or changed (a moved-and-changed spec by its path now). */
function changedPaths(diff: NonNullable<ReviewBaselineDiff['diff']>): string[] {
  return [...diff.added, ...diff.changed, ...diff.movedAndChanged.map((e) => (e.split(' -> ')[1] ?? e).replace(/ \(group .*\)$/, ''))];
}

/** The current design digest of each named spec path, keyed by that path (a path no longer on disk is left out). */
function digestsOf(paths: readonly string[], current: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of paths) {
    if (current[p] !== undefined) out[p] = current[p];
  }
  return out;
}

/** The root a review or approval is read at: the served project's, or a named direct member project's at its own folder. */
function reviewRoot(root: string, member?: string): string {
  // Steps 5-9: a member alias names a direct member project, whose folder the review is read at.
  return member !== undefined && member !== '' ? memberRootOf(root, member) : root;
}

/** dev_cockpit_orchestrator.review — what the reviewing human is shown for the served project's design, or a direct member project's at its own root. */
export function review(cfg: HostConfig, sessionId: string, member?: string): DevReviewState {
  // Steps 1-4: refused outside the local development server; the session authenticated; the served root.
  const served = servedRoot(cfg, sessionId);
  // Steps 5-9.
  const root = reviewRoot(served, member);
  return runWithProjectRoot(root, () => {
    // Step 10: the identity of the design as it stands.
    const id = computeApprovalId();
    const stateId = `${id.algorithm}:${id.digest}`;
    // Step 11: what changed since the human last looked.
    const changed = hostCore.changedSinceReview();
    // Step 12: the current design digest of every own spec, as an approval keys them.
    const paths = changed.diff ? changedPaths(changed.diff) : [];
    const specDigests = changed.diff ? digestsOf(paths, hostCore.captureApprovedSpecs(root)) : {};
    // Step 13: whether the lock may run (the agent review's verdict derived against the gate).
    const readiness = hostCore.lockReadiness(stateId);
    // Steps 14-16: the components those changes touch.
    const changedComponents = changed.diff ? componentsOf(paths) : [];
    // Step 17.
    return { member: member !== undefined && member !== '' ? member : null, changed, changedComponents, readiness, specDigests };
  });
}

/**
 * dev_cockpit_orchestrator.approve — the human's Approve: record their approval of the design the
 * review showed them, so the agent can lock it. Computed, compared and recorded synchronously, so no
 * other request of this server lands between them; a design that moved since the review was shown is
 * refused (REVIEW_STATE_MOVED), recording nothing.
 */
export function approve(cfg: HostConfig, sessionId: string, expectedStateId: string, member?: string): DesignReview {
  // Steps 1-4.
  const served = servedRoot(cfg, sessionId);
  // Steps 5-9.
  const root = reviewRoot(served, member);
  return runWithProjectRoot(root, () => {
    // Step 10: the identity as it stands.
    const id = computeApprovalId();
    const stateId = `${id.algorithm}:${id.digest}`;
    // Steps 11-12: only the design the review showed is approved.
    assertReviewedState(expectedStateId, stateId);
    // Steps 13-14: the approval recorded for it.
    return hostCore.approveDesign(stateId);
  });
}

/**
 * dev_cockpit_orchestrator.ruleFindings — the page's Ignore, Ignore selected and Undo: rule on findings of
 * the agent review of the design as it stands (a direct member project's at its own root when one is named),
 * the one recorded at reviewedAt, ignoring each named with its reason or, with undo, restoring them. The
 * ruler is this machine's approver and the settings this machine's. Refused outside the local development
 * server, and as the core refuses (no agent review, one of an earlier design or one a newer review replaced,
 * a position it does not hold). Answers the review as now stored.
 */
export function ruleFindings(
  cfg: HostConfig,
  sessionId: string,
  reviewedAt: string,
  rulings: FindingRulingRequest[],
  undo?: boolean,
  member?: string,
): DesignReview {
  // Steps 1-4: refused outside the local development server; the session authenticated; the served root.
  const served = servedRoot(cfg, sessionId);
  // Steps 5-9.
  const root = reviewRoot(served, member);
  return runWithProjectRoot(root, () => {
    // Step 10: the identity of the design as it stands.
    const id = computeApprovalId();
    // Steps 11-12: the rulings on the review the page showed, answered as now stored.
    return hostCore.ruleFindings(`${id.algorithm}:${id.digest}`, reviewedAt, rulings, undo === true);
  });
}

/**
 * dev_cockpit_orchestrator.origin — the served project's origin diff for the
 * dev page's Origin tab, read at its root outside any hosted binding, so the
 * location its origin record names is read as the CLI reads it. The diff's own
 * refusals (not a clone, no origin record) are raised.
 */
export function origin(cfg: HostConfig, sessionId: string, fields?: boolean): OriginReport {
  // Steps 1-4: refused outside the local development server; the session authenticated; the served root.
  const root = servedRoot(cfg, sessionId);
  // Step 5: bound to that root — a web route runs in no hosted request, so no record lookup is carried — and the diff read there.
  const report = runWithProjectRoot(root, () => hostCore.diffOrigin(undefined, fields === true));
  // Step 6: the report.
  return report;
}

/**
 * dev_cockpit_orchestrator.findings — the served project's findings as the lock
 * judges them (the as-complete gate), run on the validation thread so an
 * Approve sent while they are computed is answered at once. For the review
 * screen and the lock dialog.
 */
export async function findings(cfg: HostConfig, sessionId: string): Promise<ValidationResult> {
  // Steps 1-4: refused outside the local development server; the session authenticated; the served root.
  const root = servedRoot(cfg, sessionId);
  // Steps 5-6: the gate run off the serving thread, its findings answered.
  return await runWithProjectRoot(root, async () => await validateAsCompleteAsync());
}

/** dev_cockpit_orchestrator.settings — the approval settings in force for the served project, each with the level it came from. */
export function settings(cfg: HostConfig, sessionId: string): ApprovalSettings {
  const root = servedRoot(cfg, sessionId);
  return runWithProjectRoot(root, () => hostCore.approvalSettings());
}

/** dev_cockpit_orchestrator.configure — the page's settings toggles: change who approves and whether an agent review comes first, for the project or the machine. */
export function configure(
  cfg: HostConfig,
  sessionId: string,
  level: ApprovalSettingsLevel,
  change: ApprovalSettingsOverride,
  reset?: boolean,
): ApprovalSettings {
  const root = servedRoot(cfg, sessionId);
  return runWithProjectRoot(root, () => hostCore.configureApproval(level, change, reset));
}

/** dev_cockpit_orchestrator.approval — the served project's approval state, which drives the page's lock bar and lock confirmation. */
export function approval(cfg: HostConfig, sessionId: string): DevApproval {
  // Steps 1-4: refused outside the local development server; the session authenticated; the served root.
  const root = servedRoot(cfg, sessionId);
  return runWithProjectRoot(root, () => {
    // Step 5: the lock record, for who locked and when.
    const record = hostCore.approvalRecord();
    // Step 6: what the lock says about the tree now.
    const verdict = hostCore.approvalVerdict();
    // Step 7: the branch the served checkout has now.
    const branch = gitHead.head(root)?.branch;
    // Step 8: the served project's name, from its system spec; absent when unreadable.
    let name: string | undefined;
    try {
      name = hostCore.loadSystemSpec()?.name;
    } catch {
      name = undefined;
    }
    // Step 9: each direct member project's approval at its own root; unreadable, the page simply gets none.
    let members: ProjectApproval[] | undefined;
    try {
      members = directMembers(root);
    } catch {
      members = undefined;
    }
    // Step 11.
    const branchOf = { ratified: record ? lockRatified(record) : true, ...(branch ? { branch } : {}), ...(name ? { projectName: name } : {}), ...(members ? { members } : {}) };
    if (!record) return { approved: false, verdict, ...branchOf };
    const state: DevApproval = { approved: true, verdict, ...branchOf };
    if (typeof record.lockedAt === 'string' && record.lockedAt !== '') state.approvedAt = record.lockedAt;
    if (record.lockedBy && record.lockedBy.id && record.lockedBy.id !== 'unknown') state.approvedBy = describeApprover(record.lockedBy);
    return state;
  });
}

/** dev_cockpit_orchestrator.run — one human command the CLI handed the server, and what it printed. */
export async function run(cfg: HostConfig, sessionId: string, command: string, member?: string, expectedStateId?: string): Promise<DevCommandResult> {
  // Steps 1-2: refused outside the local development server, for a command it was not handed, or while one runs.
  if (cfg.devMode !== true || !cfg.devCommands || !COMMAND_NAMES.has(command) || running) {
    throw new Error('the command cannot run');
  }
  // Step 3: authenticate the session.
  const principal = authenticateSession(cfg.dataDir, sessionId);
  if (!principal.authenticated) throw new UnauthenticatedError();
  // Steps 4-5: the page's Lock is the human's approval: it locks only the design the page showed.
  if (command === 'lock' && (expectedStateId === undefined || expectedStateId === '')) {
    throw new Error('a lock from the page names the identity of the review it shows (expectedStateId), so only the design its reviewer saw is locked');
  }
  // Steps 6-10: a named member project is only ever locked, at its own folder.
  let memberRoot: string | undefined;
  if (member !== undefined && member !== '') {
    const served = servedRoot(cfg, sessionId);
    if (command !== 'lock' || !directMembers(served).some((a) => a.alias === member)) {
      throw new ForbiddenError('only a direct member project can be locked from here');
    }
    memberRoot = memberRootOf(served, member);
  }
  // Steps 11-12.
  return runHanded(cfg, command, memberRoot, expectedStateId);
}

// ── The family panel's commands ──────────────────────────────────────────────

/** The family commands the dev page's family panel runs, each one CLI command. */
export type DevFamilyAction =
  | 'externals-pin'
  | 'externals-status'
  | 'network-declare'
  | 'network-undeclare'
  | 'member-add'
  | 'member-update'
  | 'member-move'
  | 'member-attach'
  | 'member-detach'
  | 'member-adopt'
  | 'member-rename-alias'
  | 'member-internalize'
  | 'member-promote'
  | 'member-demote';

/**
 * One family command the dev page asks the server to run: the action, its positional arguments in the
 * CLI's order, the options it takes by long name (a flag has the value `true`), and whether to preview
 * it with the CLI's --report instead of applying it.
 */
export interface DevFamilyCommand {
  action: DevFamilyAction;
  args: string[];
  options: Record<string, string>;
  report: boolean;
}

/** The family commands the CLI that started the dev server hands it: runs one checked command through the CLI's own command parser. */
export type DevFamilyRunner = (command: DevFamilyCommand) => Promise<DevCommandResult>;

/** What one family action takes: its CLI words, its positional count, its options, and whether it has a preview. */
interface FamilyShape {
  /** The CLI words before the arguments (`member add`). */
  words: string[];
  /** The fewest and the most positional arguments. */
  minArgs: number;
  maxArgs: number;
  /** Each option the action takes: a flag (given `true`) or one with a value. */
  options: Record<string, 'flag' | 'value'>;
  /** Whether the CLI command has --report. */
  report: boolean;
}

/** Every family action's shape, as the CLI defines the command. */
export const FAMILY_SHAPES: Readonly<Record<DevFamilyAction, FamilyShape>> = {
  'externals-pin': { words: ['externals', 'pin'], minArgs: 0, maxArgs: 1, options: {}, report: false },
  'externals-status': { words: ['externals', 'status'], minArgs: 0, maxArgs: 0, options: {}, report: false },
  'network-declare': { words: ['network', 'declare'], minArgs: 0, maxArgs: 0, options: { description: 'value' }, report: false },
  'network-undeclare': { words: ['network', 'undeclare'], minArgs: 0, maxArgs: 0, options: {}, report: false },
  'member-add': { words: ['member', 'add'], minArgs: 2, maxArgs: 2, options: { project: 'flag', description: 'value' }, report: true },
  'member-update': { words: ['member', 'update'], minArgs: 1, maxArgs: 1, options: { ref: 'value', commit: 'value' }, report: true },
  'member-move': { words: ['member', 'move'], minArgs: 2, maxArgs: 2, options: {}, report: false },
  'member-attach': { words: ['member', 'attach'], minArgs: 2, maxArgs: 2, options: { description: 'value' }, report: true },
  'member-detach': { words: ['member', 'detach'], minArgs: 1, maxArgs: 1, options: { widen: 'flag' }, report: true },
  'member-adopt': { words: ['member', 'adopt'], minArgs: 1, maxArgs: 1, options: {}, report: true },
  'member-rename-alias': { words: ['member', 'rename-alias'], minArgs: 2, maxArgs: 2, options: {}, report: true },
  'member-internalize': { words: ['member', 'internalize'], minArgs: 1, maxArgs: 1, options: { into: 'value', packs: 'value', export: 'value' }, report: true },
  'member-promote': { words: ['member', 'promote'], minArgs: 1, maxArgs: 1, options: { id: 'value' }, report: true },
  'member-demote': { words: ['member', 'demote'], minArgs: 1, maxArgs: 1, options: { home: 'value', packs: 'value' }, report: true },
};

const own = (o: object, key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);

/** Why a family command does not fit its action's shape, or undefined when it does. */
export function familyProblem(command: DevFamilyCommand): string | undefined {
  if (command === null || typeof command !== 'object') return 'no command was given';
  const shape = typeof command.action === 'string' && own(FAMILY_SHAPES, command.action) ? FAMILY_SHAPES[command.action] : undefined;
  if (!shape) return `"${String(command.action)}" is not a family command`;
  const label = shape.words.join(' ');
  const args: unknown[] = Array.isArray(command.args) ? command.args : [];
  if (args.length < shape.minArgs || args.length > shape.maxArgs) {
    const expected = shape.minArgs === shape.maxArgs ? `${shape.minArgs}` : `${shape.minArgs} to ${shape.maxArgs}`;
    return `${label} takes ${expected} argument(s), not ${args.length}`;
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.trim() === '') return 'an argument is empty';
    if (arg.startsWith('-')) return `the argument "${arg}" starts with "-"`;
  }
  const options: Record<string, unknown> = command.options && typeof command.options === 'object' ? command.options : {};
  for (const [name, value] of Object.entries(options)) {
    const kind = own(shape.options, name) ? shape.options[name] : undefined;
    if (!kind) return `${label} takes no --${name}`;
    if (typeof value !== 'string') return `--${name} is not text`;
    if (kind === 'flag' && value !== 'true') return `--${name} is a flag: give it the value true`;
    if (kind === 'value' && value.trim() === '') return `--${name} is empty`;
    if (value.startsWith('-')) return `the value of --${name} starts with "-"`;
  }
  if (command.report === true && !shape.report) return `${label} has no preview`;
  return undefined;
}

/** dev_cockpit_orchestrator.family — run one family command the CLI handed the server: a preview, or the change itself. */
export async function family(cfg: HostConfig, sessionId: string, command: DevFamilyCommand): Promise<DevCommandResult> {
  // Steps 1-2: refused outside the local development server, without the handed commands, or while one runs.
  const handed = cfg.devCommands;
  if (cfg.devMode !== true || !handed || running) throw new Error('the command cannot run');
  // Step 3: authenticate the session.
  const principal = authenticateSession(cfg.dataDir, sessionId);
  if (!principal.authenticated) throw new UnauthenticatedError();
  // Steps 4-6: the command against its action's shape.
  const problem = familyProblem(command);
  if (problem !== undefined) throw new Error(`the family command is malformed: ${problem}`);
  // Step 7: one at a time, shared with run; a thrown error is a failed result.
  const name = FAMILY_SHAPES[command.action].words.join(' ');
  const checked: DevFamilyCommand = {
    action: command.action,
    args: [...command.args],
    options: { ...(command.options ?? {}) },
    report: command.report === true,
  };
  running = true;
  try {
    const result = await handed.family(checked);
    // Step 8.
    return { command: name, ok: result.ok, output: plain(result.output) };
  } catch (e) {
    return { command: name, ok: false, output: plain([e instanceof Error ? e.message : String(e)]) };
  } finally {
    running = false;
  }
}

/** The terminal command that upgrades the served tree, as the CLI that started the server spells itself. */
function upgradeCommandLine(cfg: HostConfig): string {
  const invocation = cfg.devCommands?.invocation?.trim();
  return `${invocation ? invocation : 'wairon'} upgrade`;
}

/** dev_cockpit_orchestrator.upgradeNeed — the served trees an older major wrote, or null when every one is current. */
export function upgradeNeed(cfg: HostConfig, sessionId: string): DevUpgradeNeed | null {
  // Steps 1-4: refused outside the local development server; the session authenticated; the served root.
  const root = servedRoot(cfg, sessionId);
  // Steps 5-7.
  const trees = instanceUpgrade.behind(cfg);
  if (trees.length === 0) return null;
  // Step 8: uncommitted changes at the served root; any failure reads as none.
  let uncommitted = false;
  try {
    uncommitted = processes.run('git', ['status', '--porcelain', '--', '.'], { cwd: root, timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim() !== '';
  } catch {
    uncommitted = false;
  }
  // Step 9.
  return { trees, runningMajor: WAIRON_MAJOR, uncommitted, command: upgradeCommandLine(cfg) };
}

/** dev_cockpit_orchestrator.upgrade — the CLI's upgrade at the served root: the report, or applied; the family is registered again after an applied success. */
export async function upgrade(cfg: HostConfig, sessionId: string, report: boolean): Promise<DevCommandResult> {
  // Steps 1-2: refused outside the local development server, without the handed commands, or while one runs.
  const handed = cfg.devCommands;
  if (cfg.devMode !== true || !handed || running) throw new Error('the command cannot run');
  // Steps 3-4: the session authenticated; the served root.
  const root = servedRoot(cfg, sessionId);
  // Steps 5-7.
  if (instanceUpgrade.behind(cfg).length === 0) throw new Error('every served tree is on the running major');
  // Step 8: one at a time, shared with run; a thrown error is a failed result.
  running = true;
  let result: DevCommandResult;
  try {
    const got = await handed.upgrade(report === true);
    result = { command: 'upgrade', ok: got.ok, output: plain(got.output) };
  } catch (e) {
    result = { command: 'upgrade', ok: false, output: plain([e instanceof Error ? e.message : String(e)]) };
  } finally {
    running = false;
  }
  // Steps 9-10: the served family registered again from the upgraded declarations (idempotent).
  if (report !== true && result.ok) {
    try {
      registerLocalDevProject(cfg, DEV_PROJECT_ID, root);
    } catch (e) {
      result = { ...result, output: [...result.output, `the served project could not be registered again: ${e instanceof Error ? e.message : String(e)}`] };
    }
  }
  // Step 11.
  return result;
}

/** The editor command and its leading arguments: WAIRON_EDITOR split on whitespace, else VS Code's `code -g` (`code.cmd` on Windows, which cannot be started without a shell by its bare name). */
export function editorCommand(env: NodeJS.ProcessEnv, platform: string): string[] {
  const named = (env.WAIRON_EDITOR ?? '').trim();
  if (named !== '') return named.split(/\s+/);
  return [platform === 'win32' ? 'code.cmd' : 'code', '-g'];
}

/** dev_cockpit_orchestrator.openSource — open a project file in the developer's editor at a line. */
export async function openSource(cfg: HostConfig, sessionId: string, file: string, line?: number): Promise<DevOpenResult> {
  // Steps 1-4: refused outside the local development server; the session authenticated; the served root.
  const root = servedRoot(cfg, sessionId);
  // Step 5: the file against the served root; refused when absolute, escaping (links followed) or not a file.
  if (typeof file !== 'string' || file.trim() === '' || path.isAbsolute(file) || path.win32.isAbsolute(file) || file.includes('\0')) {
    return { opened: false, reason: 'the file must be a path inside the served project' };
  }
  let real: string;
  try {
    const realRoot = fs.realpathSync(root);
    real = fs.realpathSync(path.resolve(root, file));
    const rel = path.relative(realRoot, real);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { opened: false, reason: 'the file is outside the served project' };
    }
    if (!fs.statSync(real).isFile()) return { opened: false, reason: 'the file is not a file on disk' };
  } catch {
    return { opened: false, reason: 'the file is not on disk' };
  }
  // Step 6: the editor and its argument.
  const [command, ...lead] = editorCommand(process.env, process.platform);
  const where = Number.isInteger(line) && (line as number) > 0 ? `${real}:${line}` : real;
  // Step 7: started detached, no shell; a program that is not there reads as no editor.
  const failure = await processes.startChecked(command, [...lead, where]);
  if (failure !== null) return { opened: false, reason: 'no editor was found: set WAIRON_EDITOR to your editor command' };
  // Step 8.
  return { opened: true, editor: [command, ...lead].join(' ') };
}

/** dev_cockpit_orchestrator.producers — the projects on disk the served project reads: its members, and its externals declared by path. */
export function producers(root: string): DevProducer[] {
  return runWithProjectRoot(root, () => {
    // Step 1: the served project's configuration.
    let config: ReturnType<typeof hostCore.loadProjectConfig>;
    try {
      config = hostCore.loadProjectConfig();
    } catch {
      config = null;
    }
    // Steps 2-3.
    if (!config) return [];
    const out: DevProducer[] = [];
    // Step 4: members whose location is a folder (contained, or a sibling checkout).
    for (const member of declaredMembers(config)) {
      if (member.storage !== 'contained' && member.storage !== 'path') continue;
      const location = member.path ?? member.source.path;
      if (!location) continue;
      out.push({ alias: member.alias, root: path.resolve(root, location), relation: 'member' });
    }
    // Step 5: externals whose source is a folder; git and hosted sources are skipped.
    for (const external of declaredExternals(config)) {
      if (external.sourcePath === undefined || external.sourceGit !== undefined || external.sourceHosted !== undefined) continue;
      out.push({ alias: external.alias, root: path.resolve(root, external.sourcePath), relation: 'external' });
    }
    // Steps 6-7: only producers whose .wai/ folder exists.
    return out.filter((p) => fs.existsSync(path.join(p.root, '.wai')));
  });
}

import inquirer from 'inquirer';
import { logger } from '../utils/logger.js';
import { WAIRON_VERSION } from '../config/defaults.js';
import * as fs from 'fs';
import * as path from 'path';
import {
  // The approval surface, reached through core_portal rather than through
  // ../core/approval.js — sdd_cli does not import another subsystem's modules.
  captureApprovedSpecs,
  diffAgainstApproval,
  diffSize,
  localApprover,
  writeLockRecord,
  loadSystemSpec,
  findOrphanedSpecFiles,
  loadComponentSpecs,
  loadSubsystemSpecs,
  holdsDesign,
  loadInterfaceSpecs,
  loadImplementationSpecs,
  loadTypeSpecs,
  readLockState,
  readLockRecord,
  loadProjectConfig,
  lockReadiness,
  summarizeReview,
  projectFamily,
  getLoaderIssues,
  type LockRecord,
  type StateId,
} from '../core/index.js';
import { effectiveProjectId, projectIdentity, stageOfBranch } from '../models/project.js';
import { gitHead } from '../io/index.js';

import { currentFolder, getProjectRoot, getRequestProjectRoot, pathExists, readFileOrNull } from '../utils/fs.js';
import { AI_PATHS } from '../config/paths.js';
import { LockRecordUnreadableError, PacksNotLoaded, WaironError } from '../utils/errors.js';
import { computeApprovalId, familyApprovals, resolvedPacks, stageProducerVersions, unpinnedExternals, unrecordedExternalUses, validateProject, type ValidationResult } from '../core/validation.js';
// The inputs lock is written through the surface portal: pins and recorded packs.
import { pinExternals, recordPacks } from '../core/surface-portal.js';
// dev_history_portal.log: the lock entry of a git-less project's history log.
import { log as logLock } from '../core/dev-history-portal.js';
import type { ExternalPin } from '../models/specs.js';
import {
  approvalStamp, upgradeLine, describeApprover, describeApprovalParts, designOnly, ciBlockingIssues, gatePartsProblem, missingTreeSentence, movedParts, lockRatified, lockMembers, membersMoved,
  type ApproverIdentity, type CodeAnalysis, type ProjectApproval,
} from '../models/lock.js';
import { canonicalize } from '../utils/canonical-json.js';

// ---------------------------------------------------------------------------
// cli_lock_adapter — the core-side half of `wairon lock` (lockTree, realized
// by runLock): summarize what CHANGED since the last approval and each direct
// member's approval state, honour composition.requireApprovedMembers, confirm
// with the human (skipped under --yes), re-confirm the gate identity the
// caller captured before validating, and record the approval. It writes ONE
// file — this project's .wai/lock.json — and nothing into the spec tree or
// below this project: a member's approval is that member's own lock.
//
// Callers capture the gate identity and gate on the DESIGN half of an
// as-complete validation FIRST — the runner does both through the validator
// adapter before this adapter is ever reached. Code-conformance findings are
// recorded beside the claim (`code`) and never refuse the lock.
// ---------------------------------------------------------------------------

export interface LockOptions {
  /** Skip the interactive confirmation (for scripts / CI). */
  yes?: boolean;

  /** List every changed spec in the summary instead of summarizing a long list. */
  all?: boolean;
  /**
   * The agent running this lock on the approver's behalf, by its own label
   * (sdd_lock passes it). The lock then carries out an approval instead of
   * being one: it is refused unless the approval settings in force are
   * satisfied for the design as it stands, and never asks for confirmation.
   */
  via?: string;
  /** With via: the MCP session running the lock (recorded beside the review it carried; a review from any session counts). */
  session?: string;
  /** --state <id>: the identity of the review the human read; a design that moved since is refused (REVIEW_STATE_MOVED). */
  state?: string;
}

/** Flags of the `wairon lock-check` merge gate (cli_lock_adapter LockCheckOptions). */
export interface LockCheckOptions {
  /**
   * Treat a repository that was never approved — or that carries no spec tree
   * at all — as a failure rather than a notice. Off by default: that default
   * is the whole reason importing the gate cannot make an existing project's
   * CI start failing.
   */
  strict?: boolean;
  /**
   * Also fail an approval no human stands behind (an agent approved it under
   * settings that let it). A human ratifies it by running `wairon lock` on the
   * same design. Off by default.
   */
  requireHuman?: boolean;
}

/** The four things `wairon lock-check` can find. */
export type ApprovalState = 'no-tree' | 'unlocked' | 'locked' | 'stale';

/** The verdict `wairon lock-check` prints and exits on (cli_lock_adapter ApprovalCheck). */
export interface ApprovalCheck {
  state: ApprovalState;
  /** Whether the check passes. False exits non-zero. */
  approved: boolean;
  /** The verdict phrased for a CI log — and, when it refuses, the remedy. */
  message: string;
}

// ---------------------------------------------------------------------------
// cli_lock_adapter.checkApproval — the merge gate's verdict
//
// The question is narrow and worth stating: "is the design in this working
// tree the design a human approved?". It is NOT "is this design legal" —
// `wairon validate` answers that, and the two are independent: a tree can be
// approved and illegal (approved before a doctrine change), or legal and
// unapproved.
//
// It is decided from the approval StateId, never from the per-spec digests the
// same lock record carries. The approval identity hashes the parsed own DESIGN
// (code linkage out) plus the project's policy and answers "has the DESIGN or
// its policy changed" — so neither a whitespace edit nor a sourcePath added
// after implementation ever fails it: conformance judges linkage, in
// `validate --ci`. A gate people learn to bypass is worse than no gate at all.
//
// Optional by construction. Only `stale` refuses at the default strictness, and
// `stale` is unreachable in a project that never locked — `readLockState`
// returns `unlocked` when there is no record, and `unlocked` passes. So a
// project that upgrades into a wairon carrying this command, or imports the
// reusable workflow without asking for `--strict`, cannot start failing on it.
// ---------------------------------------------------------------------------

/**
 * cli_lock_adapter.treeVerdict — the verdict on a project whose specs folder
 * holds no L0, or null when it holds one. A repository with no spec tree must
 * be TOLD so: judged as "never approved" it would fail every strict consumer
 * that simply has no design yet. But a specs folder whose L0 was deleted
 * while spec files remain is no "no tree": its design is still there,
 * unjudged, and passing it would turn a bad merge into a green gate — refused
 * at every strictness.
 */
export function treeVerdict(strict: boolean): ApprovalCheck | null {
  // Steps 1-2.
  if (loadSystemSpec()) return null;
  // Steps 3-5: a missing L0, or one that is there but cannot be read (empty,
  // null, not YAML, failing its schema) — a broken root is never "no tree".
  const orphaned = findOrphanedSpecFiles();
  const unreadable = pathExists(AI_PATHS.specsSystem());
  if (orphaned.length > 0 || unreadable) {
    const what = unreadable
      ? 'is there but cannot be read as an L0 (empty, null, not YAML, or failing its schema — `wairon validate` names why)'
      : 'is missing';
    const below = orphaned.length > 0
      ? `, but ${orphaned.length} spec file(s) remain below it (${orphaned.slice(0, 3).join(', ')}${orphaned.length > 3 ? ', …' : ''}): the design is still there and cannot be judged`
      : ': the design cannot be judged';
    return {
      state: 'unlocked',
      approved: false,
      message: `The L0 System spec (.wai/specs/.index.yaml) ${what}${below}, so it is not approved. `
        + 'Fix: restore it from version control (`git checkout -- .wai/specs/.index.yaml`).',
    };
  }
  // Steps 6-8: no L0 and no spec file — but an approval on record that
  // approved spec files means the project opted in, and its tree is a deleted
  // design: refused at every strictness, never "no tree". An unreadable record
  // is refused by name (LockRecordUnreadableError) like everywhere else.
  let record: LockRecord | null = null;
  try {
    record = readLockRecord();
  } catch (e) {
    if (e instanceof LockRecordUnreadableError) throw e;
    record = null; // no project bound at all: nothing on record
  }
  const missing = record ? missingTreeSentence(record) : null;
  if (missing) return { state: 'unlocked', approved: false, message: missing };
  // Step 9.
  return {
    state: 'no-tree',
    approved: !strict,
    message: strict
      ? 'No SDD spec tree here (.wai/specs) — and --strict asks for an approved design, so this is a failure. '
        + 'Run `wairon init` to start one, or drop --strict.'
      : 'No SDD spec tree here (.wai/specs) — there is no design to approve, so nothing is gated.',
  };
}

/**
 * The sentence lock-check says about this project's OWN approval beside a
 * member that carries unapproved changes. "Stale too" read as if this
 * project's design had changed when nothing of its own had: the sentence names
 * what this approval no longer covers — its own specs, what it owes, or the
 * policy parts that moved — read from the same entry status reads.
 */
function ownApprovalBeside(state: string, own: ProjectApproval | undefined): string {
  if (state === 'locked' || own?.state === 'approved') return 'This project\'s own approval still covers its design.';
  const after = ` — run \`${waironCommand()} lock\` here after the member(s).`;
  if (own?.owed !== undefined) return `This project's own approval does not cover it either: ${own.owed}${after}`;
  const moved = own?.partsMoved ?? [];
  if (moved.includes('design')) return `This project's own specs changed since its approval too${after}`;
  if (moved.length > 0) return `None of this project's own specs changed, but its approval does not cover it either: ${describeApprovalParts(moved)} moved since it was taken${after}`;
  return `This project's own approval does not cover it either (what it was approved under moved since it was taken)${after}`;
}

export function checkApproval(strict: boolean, requireHuman?: boolean): ApprovalCheck {
  // Steps 1-3: no L0 — no tree, or a tree whose root is gone.
  const tree = treeVerdict(strict);
  if (tree) return tree;

  // Steps 4-7: a record an older wairon major wrote is refused at every strictness, naming `wairon upgrade`.
  let lock: ReturnType<typeof readLockState>;
  try {
    lock = readLockState(computeApprovalId());
  } catch (e) {
    if (e instanceof LockRecordUnreadableError && e.reason.includes('earlier wairon major')) {
      return { state: 'stale', approved: false, message: e.message };
    }
    throw e;
  }
  const record = lock.record;

  // Step 8: every member PROJECT's own approval, at every depth (a part's
  // approval is its declaring project's, so parts are left out). The gate
  // identity reads each member's RECORDED approval, never its tree, so a
  // member's unapproved edits are invisible to it — this read is what keeps
  // the merge gate from going green over them.
  const approvals = familyApprovals();
  const ownEntry = approvals.find((a) => a.key === '');
  const members = approvals.filter((a) => a.key !== '' && a.as !== 'part');
  const drifted = members.filter((a) => a.state === 'drifted');
  const never = members.filter((a) => a.state === 'never');

  // Steps 9-11: a member project its own approval does not cover (drifted), or
  // one approved at its own root whose build inputs owe (a pack to sync, an
  // external to pin), refuses at every strictness — as this project's own
  // drift and input debt do: the merge gate is the same at every project of
  // the family, each judged at its own root.
  const owing = members.filter((m) => m.state === 'approved' && m.inputs.length > 0);
  if (drifted.length > 0 || owing.length > 0) {
    const where = memberFolders();
    const own = lock.state === 'unlocked'
      ? 'This project itself has no approval on record.'
      : ownApprovalBeside(lock.state, ownEntry);
    const sentences: string[] = [];
    if (drifted.length > 0) {
      // Said in each member's own terms: "spec changes nobody approved" only
      // when a member's specs may have moved — an approval that merely predates
      // recorded inputs is no unreviewed change, and a reviewer must not go
      // looking for one.
      const specChanges = drifted.some(memberSpecsMayHaveMoved);
      sentences.push((specChanges
        ? `Member project(s) carry spec changes nobody approved: ${drifted.map((m) => describeMemberAt(m, where)).join('; ')}. `
          + 'Nothing says a human has seen what is about to merge in them. '
        : `Member project(s) are not covered by their own approval: ${drifted.map((m) => describeMemberAt(m, where)).join('; ')}. `)
        + `Fix: run \`${waironCommand()} lock\` in each member's own folder and commit its .wai/lock.json.`);
    }
    if (owing.length > 0) {
      sentences.push(`Member project(s) are approved at their own roots, but their build inputs owe: ${owing.map((m) => `${memberIn(m, where)}: ${m.inputs.map((d) => d.sentence).join('; ')}`).join('; ')}. `
        + 'Fix: in each member\'s own folder, clear each debt as its command says, then commit that member\'s .wai/inputs.lock.yaml.');
    }
    return {
      state: lock.state === 'unlocked' ? 'unlocked' : drifted.length > 0 ? 'stale' : 'locked',
      approved: false,
      message: `${sentences.join(' ')} ${own}`,
    };
  }

  // Steps 12-14: what the approval owes beside its identity — a moved id, or
  // what the build inputs owe (an external to pin, a pack to sync).
  const owed = record ? coverageVerdict(record, ownEntry) : null;
  if (owed) return owed;
  const state = lock.state;

  // Steps 15-16: --require-human asks for a human behind every approval of the
  // family — this project's own and each member project's at every depth,
  // each judged at its own root — whatever --strict says and whether or not
  // this project itself was ever approved. A stale own approval refuses below
  // in its own terms.
  if (requireHuman && state !== 'stale') {
    const unratified = members.filter((m) => m.state === 'approved' && m.ratified === false);
    const ownUnratified = state === 'locked' && record !== null && !lockRatified(record);
    if (ownUnratified || unratified.length > 0) return unratifiedVerdict(state, record, ownUnratified, unratified, memberFolders());
  }

  switch (state) {
    case 'locked': {
      // Steps 18-19: --strict asks for an approved family; a member not locked
      // yet fails it (a person may have approved it, so that is never denied).
      if (strict && never.length > 0) {
        const where = memberFolders();
        return {
          state: 'locked',
          approved: false,
          message: `This project's own design is approved, but --strict asks for an approved family and member project(s) are not locked yet: ${never.map((m) => describeMemberAt(m, where)).join('; ')}. `
            + 'Fix: run `wairon lock` in each member\'s own folder and commit its .wai/lock.json.',
        };
      }
      // Step 20: pass, and never call a member without a lock approved.
      const approvedMembers = members.length - never.length;
      const family = members.length === 0
        ? ''
        : ` ${approvedMembers} member project(s) approved at their own roots.`
          + (never.length > 0
            ? ` NOT gated: ${never.map((m) => m.alias ?? m.key).join(', ')} — not locked yet (\`--strict\` fails here).`
            : '');
      return {
        state: 'locked',
        approved: true,
        message: (never.length > 0 ? 'This project\'s own design is the approved design — ' : 'The design in this tree is the approved design — ')
          + `approved ${approvalStamp(record!)}.${family}`
          + (ownEntry?.partsIgnored !== undefined
            ? ` Notice: the record's parts are ignored — ${ownEntry.partsIgnored}; the identity alone decided this, and \`wairon lock\` rewrites them.`
            : '')
          + (record!.upgraded
            ? ` ${upgradeLine(record!.upgraded.fromFormat, record!.upgraded.carried, waironCommand())}`
            : ''),
      };
    }
    case 'stale': {
      // Steps 21-22.
      return {
        state: 'stale',
        approved: false,
        message: 'The design, or the policy it was approved under, changed after it was approved '
          + `(the approval on record is ${approvalStamp(record!)}). `
          + `${whatMoved(record!, lock.current)} `
          + 'Nothing says a human has seen what is about to merge. '
          + `Fix: run \`${waironCommand()} lock\` on this branch and commit the updated .wai/lock.json.`,
      };
    }
    default:
      // Steps 23-24: a tree holding the L0 and nothing below it has no design
      // to approve — said as `wairon lock` says it, which writes no record here.
      if (!holdsDesign()) {
        return {
          state: 'unlocked',
          approved: !strict,
          message: `${NOTHING_TO_APPROVE} `
            + (strict
              ? '--strict asks for an approved design and there is none yet, so this is a failure.'
              : 'Nothing is gated until there is.'),
        };
      }
      // Step 24.
      return {
        state: 'unlocked',
        approved: !strict,
        message: strict
          ? 'No approval on record (.wai/lock.json is absent), and --strict asks for one. '
            + 'Run `wairon lock` and commit the record.'
          : 'No approval on record (.wai/lock.json is absent), so nothing is gated: plain `wairon lock-check` '
            + 'fails only a committed approval that no longer matches the design, and a project with no '
            + '.wai/lock.json — never locked, or the record deleted — reads the same. CI should run '
            + '`wairon lock-check --strict`, which fails here. Run `wairon lock` and commit the record to approve the design.',
      };
  }
}

/**
 * The refusal `lock-check --require-human` gives approvals an agent made: for
 * this project's own, the agent, when it locked, the review it carried and the
 * way to ratify it; for each member project's, its alias, its folder and the
 * same remedy at its own root.
 */
function unratifiedVerdict(state: ApprovalCheck['state'], record: LockRecord | null, own: boolean, members: ProjectApproval[], folders: Map<string, string>): ApprovalCheck {
  const parts: string[] = [];
  if (own && record) {
    const agent = describeApprover(record.lockedBy);
    const via = record.lockedVia && record.lockedVia !== record.lockedBy.id ? ` (run by ${record.lockedVia})` : '';
    const review = record.review
      ? ` It carried an agent review by ${record.review.reviewer.id} (${record.review.verdict}) of ${record.review.at}.`
      : ' It carried no agent review.';
    parts.push(`The approval on record was made by an agent, not a human: ${agent}${via} locked it at ${record.lockedAt || 'an unrecorded time'}.${review}`);
  }
  if (members.length > 0) {
    parts.push(`Member project(s) are approved by an agent that no human ratified: ${members.map((m) => memberIn(m, folders)).join(', ')}.`);
  }
  const fix = [
    ...(own ? [`a human runs \`${waironCommand()} lock\` here on this same design (it ratifies the approval) and commits .wai/lock.json`] : []),
    ...(members.length > 0 ? [`a human runs \`${waironCommand()} lock\` in each named member's own folder on its same design and commits that member's .wai/lock.json`] : []),
  ];
  return {
    state,
    approved: false,
    message: `${parts.join(' ')} --require-human asks for a human behind every approval of the family. Fix: ${fix.join('; ')}.`,
  };
}

/**
 * What `lock`, `lock-check` and `status` say of a tree that holds the L0 and
 * nothing below it and was never approved: there is no design to approve yet.
 */
export const NOTHING_TO_APPROVE =
  'Nothing approvable yet: the spec tree holds the L0 and nothing below it (no subsystem, no type, no export entry, no member project).';

/**
 * cli_lock_adapter.assertDevBranch — refuse, writing nothing, a lock on a branch
 * a stage above dev is: locking happens only in dev, and higher stages only
 * receive promotions. A detached HEAD, a branch no stage names, dev's branch
 * and a folder that is no git checkout pass.
 */
export function assertDevBranch(): void {
  // Step 1.
  const head = gitHead.head(getProjectRoot());
  // Steps 2-3: no branch to judge.
  if (head?.branch === undefined) return;
  // Step 4.
  const config = loadProjectConfig();
  if (!config) return;
  // Steps 5-7.
  const stage = stageOfBranch(config, head.branch);
  if (stage === undefined || stage === 'dev') return;
  throw new WaironError(
    `Locking happens only in dev: branch "${head.branch}" is the ${stage} stage, and a higher stage only receives promotions. `
      + `Lock on dev (or on a hotfix branch cut from the released version), then promote by a pull request gated with \`${waironCommand()} stage check ${stage}\`.`,
  );
}

/**
 * cli_lock_adapter.holdsNoDesign — whether there is nothing to approve: no
 * subsystem, no direct member project and no approval on record. A tree emptied
 * after an approval is not this state: that change is the approval's to take.
 */
export function holdsNoDesign(): boolean {
  // Steps 1-3.
  const held = holdsDesign();
  const record = readLockRecord();
  // Step 4.
  return !held && record === null;
}

/**
 * cli_lock_adapter.coverageVerdict — what the approval on record owes beside
 * its identity, as a merge-gate refusal: the project id moved since it, or
 * what the build inputs owe (an external never pinned or used beyond its pin,
 * a pack to sync). Null when nothing is owed.
 */
export function coverageVerdict(record: LockRecord, own: ProjectApproval | undefined): ApprovalCheck | null {
  // Steps 1-3: the configuration the approval was taken under is gone. Its
  // policy (rule tuning, projectType, packs, network, composition, the id)
  // reads as absent, so naming it as edited would send the reader after a
  // change nobody made: name the missing file instead.
  let config: ReturnType<typeof loadProjectConfig> = null;
  try {
    config = loadProjectConfig();
  } catch {
    config = null; // one that does not parse is validate's to name; only an absent file is decided here
  }
  if (!config && !pathExists(AI_PATHS.projectConfig())) {
    return {
      state: 'stale',
      approved: false,
      message: `The project configuration (.wai/project.yaml) is missing: the approval on record (${approvalStamp(record)}) was taken under the policy it declares `
        + '(the rule tuning, projectType, packs, network, `composition` and the project id), so the approval cannot be judged. '
        + 'Fix: restore it from version control (`git checkout -- .wai/project.yaml`).',
    };
  }

  // Steps 10-13: the project id against the one the approval recorded. The
  // approval identity does not cover the id, so it is judged by the very
  // resolution the project-identity rule reports PROJECT_ID_CHANGED and
  // PROJECT_ID_RENAMED by — `validate`, `lock` and this gate cannot disagree.
  const idMoved = projectIdVerdict(record);
  if (idMoved) return idMoved;

  // What the build inputs owe: the approval holds, the build does not. `wairon
  // lock-check` refuses until each debt is cleared by the command it names.
  if (own && own.inputs.length > 0 && own.state === 'approved') {
    return {
      state: 'locked',
      approved: false,
      message: `The approval on record (${approvalStamp(record)}) holds, but the build inputs owe: ${own.inputs.map((d) => d.sentence).join('; ')}. `
        + 'Fix: clear each as its command says, then commit the updated .wai/inputs.lock.yaml.',
    };
  }
  return null;
}

/**
 * Steps 10-13: the verdict on the project id, when it moved since the
 * approval — project_config.identity(record.projectId), the resolution the
 * project-identity rule judges by. A hand-edited id (changed) is refused as
 * `wairon lock` refuses it; an id the rename migration moved (renamed) owes the
 * re-lock the rename named. Null when the id still matches, or the record or
 * the configuration has none to compare.
 */
function projectIdVerdict(record: LockRecord): ApprovalCheck | null {
  if (record.projectId === undefined) return null;
  let config;
  try {
    config = loadProjectConfig();
  } catch {
    return null;
  }
  if (!config) return null;
  const identity = projectIdentity(config, record.projectId);
  const now = identity.id === undefined ? 'no id at all' : `"${identity.id}"`;
  if (identity.problems.some((p) => p.kind === 'changed')) {
    return {
      state: 'stale',
      approved: false,
      message: `The project id changed after the approval: the approval on record (${approvalStamp(record)}) `
        + `approved "${record.projectId}", and .wai/project.yaml now resolves to ${now} (PROJECT_ID_CHANGED) — everything keyed on the approved id `
        + 'no longer finds this project, and `wairon lock` refuses it. '
        + `Fix: restore \`id: ${record.projectId}\` in .wai/project.yaml; to change the id, run \`wairon project rename <id>\` and re-lock.`,
    };
  }
  if (identity.problems.some((p) => p.kind === 'renamed')) {
    return {
      state: 'stale',
      approved: false,
      message: `The project was renamed from "${record.projectId}" to ${now} after the approval (PROJECT_ID_RENAMED): the approval on record `
        + `(${approvalStamp(record)}) still names the former id. `
        + 'Fix: run `wairon lock` to approve the design under the new id, and commit the updated .wai/lock.json.',
    };
  }
  return null;
}

/** Where each member project lives, keyed as familyApprovals keys it (namespace for a contained member, alias for a referenced one). */
function memberFolders(): Map<string, string> {
  const folders = new Map<string, string>();
  try {
    const family = projectFamily();
    for (const node of family.nodes) if (node.namespace !== '') folders.set(node.namespace, node.directory);
    for (const external of family.nodes.find((n) => n.namespace === '')?.externals ?? []) {
      if (external.role === 'member' && external.directory) folders.set(external.alias, external.directory);
    }
  } catch { /* a graph that cannot be read names no folders */ }
  return folders;
}

/** A member by its alias and the folder (relative to the current folder) its own commands run in. */
function memberIn(member: ProjectApproval, folders: Map<string, string>): string {
  const dir = folders.get(member.key);
  const shown = dir ? (path.relative(currentFolder(), dir) || '.') : undefined;
  return `${member.alias ?? member.key}${shown ? ` (in ${shown})` : ''}`;
}

/** A member as a verdict names it: alias, state and the folder (relative to the current folder) to lock in. */
function describeMemberAt(member: ProjectApproval, folders: Map<string, string>): string {
  const dir = folders.get(member.key);
  const shown = dir ? (path.relative(currentFolder(), dir) || '.') : undefined;
  const state = member.state === 'drifted' ? memberDriftWords(member) : 'not locked yet';
  return `${member.alias ?? member.key} (${state}${shown ? `, in ${shown}` : ''})`;
}

/**
 * Why a drifted member's own approval does not cover it, in the member's own
 * terms — the very state its own lock-check and status report: what it owes,
 * the policy parts that moved, else a design change.
 */
function memberDriftWords(member: ProjectApproval): string {
  if (member.owed !== undefined) return member.owed;
  if (member.partsMoved && member.partsMoved.length > 0) {
    const policy = member.partsMoved.filter((p) => p !== 'design');
    return member.partsMoved.includes('design')
      ? 'changed since its own approval'
      : `what its approval was taken under moved: ${describeApprovalParts(policy)}`;
  }
  return 'changed since its own approval';
}

/**
 * Whether a drifted member's own specs may have moved: false only when its
 * entry says what moved instead — an owed id, or policy parts other than the design.
 */
function memberSpecsMayHaveMoved(member: ProjectApproval): boolean {
  if (member.owed !== undefined) return false;
  if (member.partsMoved && member.partsMoved.length > 0) return member.partsMoved.includes('design');
  return true;
}

/**
 * What moved past a stale approval, named: how many own spec files changed,
 * and each direct project member that is no longer approved at its own root.
 * When none of those moved, what did is the policy beside the specs, named in
 * the very words `wairon lock` prints for it (the parts that moved).
 */
function whatMoved(record: LockRecord, approvalNow: StateId): string {
  const diff = diffAgainstApproval();
  const own = diff ? diffSize(diff) : null;
  const members = familyApprovals(1).filter((a) => a.parent === '' && a.as !== 'part');
  const named = members.filter((m) => m.state !== 'approved').map((m) => `${m.alias ?? m.key} (${m.state} at its own root)`);
  const parts: string[] = [];
  if (own !== null && own > 0) parts.push(`${own} own spec file(s) changed since the approval (\`wairon status\` names them)`);
  if (named.length > 0) parts.push(`direct member(s): ${named.join(', ')}`);
  if (parts.length > 0) return `What moved: ${parts.join('; ')}.`;
  return own === null
    ? 'This approval holds no per-spec digests, so which spec moved cannot be said.'
    : `No own spec file moved, so what changed is ${inputsMoved(record, approvalNow, null).join('; ') || 'part of the policy the approval covers'}.`;
}

/**
 * Thrown when a lock refuses before writing anything. A WaironError, so the
 * CLI prints its message and exits non-zero like any other refusal.
 */
class LockRefusedError extends WaironError {
  constructor(message: string) {
    super(message);
    this.name = 'LockRefusedError';
  }
}

/** A direct member that is not approved at its own root, named with its state. */
function describeMemberState(entry: ProjectApproval): string {
  return `${entry.alias ?? entry.key} (${entry.state})`;
}

/** The code line a lock prints beside its claim. */
function codeLine(code: CodeAnalysis | undefined): string {
  if (!code) return 'code: no code analysis recorded';
  return `code: ${code.errors} error(s), ${code.warnings} warning(s) recorded beside the claim `
    + `(analyzer ${code.analyzer.validatorVersion}, grade ${code.analyzer.grade}) — CI enforces them, not the lock`;
}

/** Past this many paths of one kind, the summary lists the first few and counts the rest (`--all` lists them all). */
const LIST_LIMIT = 12;
/** How many paths of one kind a summarized list still shows. */
const LIST_HEAD = 8;

/**
 * Removed spec files, one line per removed component: a component's own file,
 * its contract (`interfaces/i<id>`) and its implementation (`implementations/<id>_impl`)
 * collapse into "component <id> (its component, contract and implementation)". Any other file
 * (a type, a subsystem, a lone file of a component) keeps its path.
 */
export function groupRemovedByComponent(paths: string[]): string[] {
  const kinds: Record<string, { word: string; id: (base: string) => string }> = {
    components: { word: 'component spec', id: (b) => b },
    interfaces: { word: 'contract', id: (b) => b.replace(/^i/, '') },
    implementations: { word: 'implementation', id: (b) => b.replace(/_impl$/, '') },
  };
  const groups = new Map<string, { words: string[]; files: string[] }>();
  const order: (string | { path: string })[] = [];
  for (const p of paths) {
    const m = /^(.*\.wai\/specs\/)(components|interfaces|implementations)\/([^/]+)\.yaml$/.exec(p.replace(/\\/g, '/'));
    if (!m) { order.push({ path: p }); continue; }
    const id = kinds[m[2]].id(m[3]);
    let g = groups.get(id);
    if (!g) { g = { words: [], files: [] }; groups.set(id, g); order.push(id); }
    g.words.push(kinds[m[2]].word);
    g.files.push(p);
  }
  return order.map((o) => {
    if (typeof o !== 'string') return o.path;
    const g = groups.get(o)!;
    return g.files.length === 1 ? g.files[0] : `component ${o} (its ${g.words.join(', ')} — ${g.files.length} files)`;
  });
}

/** One movedAndChanged entry (`<approved> -> <now>[ (group a -> b)]`) as one line: `<now> (moved from <approved>)[ (group a -> b)]`. */
function describeMovedAndChanged(entry: string): string {
  const group = / \(group (.*) -> (.*)\)$/.exec(entry);
  const pair = (group ? entry.slice(0, group.index) : entry).split(' -> ');
  return `${pair[1] ?? entry} (moved from ${pair[0]})${group ? ` (group ${group[1]} -> ${group[2]})` : ''}`;
}

/** One kind of change, listed — whole under --all or when short, else its head and a count of the rest. */
function listPaths(mark: string, paths: string[], all: boolean): boolean {
  const shown = all || paths.length <= LIST_LIMIT ? paths : paths.slice(0, LIST_HEAD);
  for (const p of shown) logger.info(`  ${mark} ${p}`);
  if (shown.length < paths.length) {
    logger.info(`  ${mark} … and ${paths.length - shown.length} more`);
    return true;
  }
  return false;
}

/**
 * What the design is approved under that moved although no own spec did: the
 * approval identity's parts against the record's (the rule tuning,
 * `composition`, the network declaration, the pack selections), and the
 * project id against the one the record names. Empty when nothing did.
 */
function inputsMoved(previous: LockRecord | null, captured: StateId, projectId: string | null): string[] {
  if (!previous) return [];
  const moved: string[] = [];
  if (previous.projectId !== undefined && projectId !== null && previous.projectId !== projectId) {
    moved.push(`the project id (${previous.projectId} → ${projectId})`);
  }
  const sameIdentity = previous.stateId.algorithm === captured.algorithm && previous.stateId.digest === captured.digest;
  // A record whose parts break down its identity names exactly the parts that moved.
  const usable = usableParts(previous, captured);
  const parts = sameIdentity || !usable ? null : movedParts(previous, captured.parts ?? {});
  if (parts && parts.length > 0 && moved.length === 0) {
    moved.push(describeApprovalParts(parts));
    return moved;
  }
  if (!sameIdentity && moved.length === 0) {
    moved.push(!usable
      ? 'part of the policy the approval covers — the approval on record carries no parts that break down its identity, so which part moved cannot be told; this re-approval records them'
      : 'part of the policy the approval covers — the rule tuning, `composition`, the network declaration or the pack selections');
  }
  return moved;
}

/** A record's parts when they break down its identity (and it carries any), else undefined. */
function usableParts(record: LockRecord, current: StateId): Record<string, string> | undefined {
  return Object.keys(record.parts).length > 0 && gatePartsProblem(record, current) === null ? record.parts : undefined;
}

/**
 * How many specs of every kind are still draft or design: subsystems,
 * components, contracts, implementations and types — the lock's draft warning
 * counts them all, never the components alone.
 */
function draftCounts(): { draft: number; total: number; byKind: string } {
  const kinds: [string, { status?: string }[]][] = [
    ['subsystem', loadSubsystemSpecs()],
    ['component', loadComponentSpecs()],
    ['contract', loadInterfaceSpecs()],
    ['implementation', loadImplementationSpecs()],
    ['type', loadTypeSpecs() as { status?: string }[]],
  ];
  let draft = 0;
  let total = 0;
  const parts: string[] = [];
  for (const [noun, specs] of kinds) {
    const open = specs.filter((s) => s.status === 'draft' || s.status === 'design').length;
    total += specs.length;
    draft += open;
    if (open > 0) parts.push(`${open} ${noun}${open === 1 ? '' : 's'}`);
  }
  return { draft, total, byKind: parts.join(', ') };
}

/**
 * What `wairon validate --ci` would say of this project's own gate: the findings
 * that fail it (every error, every warning not waived as draft-related, code
 * findings included) and the draft-related warnings it waives. The as-complete
 * result the lock gated on judges a draft as if it were complete, so while any
 * spec is still draft or design the ordinary run is made too, and counted instead.
 * Null when that run cannot be made: the line is then left out, never guessed.
 */
function ciOutlook(gate: ValidationResult, hasDrafts: boolean): { failing: number; errors: number; warnings: number; waived: number } | null {
  let judged = gate;
  if (hasDrafts) {
    try {
      const config = loadProjectConfig();
      judged = validateProject({ rules: config?.rules, projectType: config?.projectType });
    } catch {
      return null;
    }
  }
  const blocking = ciBlockingIssues(judged);
  const errors = blocking.filter((i) => i.severity === 'error').length;
  const warnings = blocking.length - errors;
  const waived = judged.issues.filter((i) => i.severity === 'warning').length - warnings;
  return { failing: blocking.length, errors, warnings, waived };
}

/** Print what is being approved: the own spec diff, the code half, and each direct member. */
function summarize(gate: ValidationResult, members: ProjectApproval[], captured: StateId, options: LockOptions, carried?: ApproverIdentity): void {
  // Against the previous approval, not against each spec's stored status: the
  // human is deciding about a CHANGE, and "3 specs moved since you last said
  // yes" is the question they can answer. A first approval has nothing to
  // compare with, and neither does a lock written before the per-spec record
  // existed — both say so rather than inventing a diff.
  const diff = diffAgainstApproval();
  if (!diff) {
    // No per-spec digests to compare with: either there is no record at all
    // (a true first approval), or the record predates per-spec digests (an
    // upgrade). Only the first is a "first approval" — saying so over an
    // existing record would tell the human nothing was approved before.
    const previous = readLockRecord();
    if (previous) {
      logger.info(`Replacing the approval on record (${approvalStamp(previous)}, `
        + `wairon ${previous.validatorVersion ?? 'unknown'}). It records no per-spec digests, so the whole spec tree `
        + 'becomes the approved baseline.');
    } else {
      logger.info('First approval of this tree — the whole spec tree becomes the approved baseline.');
    }
  } else if (diffSize(diff) === 0) {
    // No own spec moved — but the approval may still not cover what is about
    // to be recorded: an input the identity covers, or the project id. Say
    // which, instead of "nothing has changed" over a lock that clears it.
    const config = loadProjectConfig();
    const moved = inputsMoved(readLockRecord(), captured, config ? effectiveProjectId(config) : null);
    if (moved.length > 0) {
      logger.info(`No spec changed since the last approval, but what the design is approved under did: ${moved.join('; ')}. This re-approves the unchanged design under it, and refreshes the generated outputs of this project.`);
    } else {
      const previous = readLockRecord();
      // The approver this run records: an agent's run carries the approval it found, never the checkout's human.
      const me = carried ?? localApprover();
      // An agent's run keeps a ratified record of the same design as it is (lockTree's keepsRatified).
      const keeps = previous !== null && options.via !== undefined && lockRatified(previous) && !lockRatified({ lockedBy: me });
      if (previous && !keeps && !sameApprover(previous.lockedBy, me)) {
        logger.info(options.via !== undefined
          ? `Nothing has changed since the last approval (${approvalStamp(previous)}), but it names another approver than this run carries (${describeApprover(me)}): this records that approval of the unchanged design, with a new lockedAt, and refreshes the generated outputs of this project (guides, skills, and agent files when materialized).`
          : `Nothing has changed since the last approval (${approvalStamp(previous)}), but you (${describeApprover(me)}) are not its approver: this records YOUR approval of the unchanged design, with a new lockedAt, and refreshes the generated outputs of this project (guides, skills, and agent files when materialized).`);
      } else {
        const refreshed = previous ? evidenceRefresh(previous, gate, captured, lockMembers(members)) : null;
        logger.info('Nothing has changed since the last approval — the approval on record stays as it is: its lockedAt is kept, and '
          + (refreshed
            ? `only the evidence recorded beside it is refreshed (${refreshed.what.join('; ')}) — no re-approval. `
            : 'nothing beside it needs refreshing, so .wai/lock.json is left untouched by this run (a difference from the committed record, if any, was written by an earlier run). ')
          + 'This refreshes the generated outputs of this project (guides, skills, and agent files when materialized).');
      }
    }
  } else {
    logger.info(`${diffSize(diff)} spec(s) changed since the last approval:`);
    const all = options.all === true;
    const cut = [
      listPaths('~', diff.changed.map((p) => (diff.rereadOnly.includes(p)
        ? `${p} (not edited since the approval: this build reads it differently than ${readLockRecord()?.validatorVersion ?? 'the release'}, which approved it)`
        : p)), all),
      listPaths('~', diff.movedAndChanged.map(describeMovedAndChanged), all),
      listPaths('+', diff.added, all),
      listPaths('-', groupRemovedByComponent(diff.removed), all),
    ].some(Boolean);
    if (cut) logger.info(`  (\`${waironCommand()} lock --all\` lists every one; \`${waironCommand()} status --all\` names them too)`);
    if (diff.historyGap && diff.added.length > 0 && diff.removed.length > 0) {
      logger.info(diff.historyGap === 'shallow'
        ? 'Some added and removed specs may be one spec moved and changed (a regroup) that cannot be paired here: this checkout\'s history is cut before the commit that wrote .wai/lock.json. Fetch the full history (`fetch-depth: 0` on a CI checkout) to pair them.'
        : 'Some added and removed specs may be one spec moved and changed (a regroup) that cannot be paired here: no commit of .wai/lock.json is in this checkout.');
    }
  }
  // The project's own inputs, when this lock records them for the first time
  // or they moved: the tuning a human approves is shown, never only digested.
  const inputs = ownInputLines(readLockRecord(), captured);
  if (inputs.length > 0) logger.info(`The project's own inputs this approval records: ${inputs.join('; ')}.`);
  // A storage move is no design change: named apart, never as + and -.
  if (diff && diff.moved.length > 0) {
    logger.info(`${diff.moved.length} spec file(s) moved storage with their content unchanged (no design change):`);
    listPaths('→', diff.moved, options.all === true);
  }
  // Status is readiness, not approval — a draft design may be approved, and
  // the lock says plainly that is what it is doing.
  const drafts = draftCounts();
  if (drafts.draft > 0) {
    logger.warn(`${drafts.draft} of ${drafts.total} spec(s) are still draft or design (${drafts.byKind}): this approves the design as it stands, drafts included. Status is readiness, never approval — mark specs complete when they are ready to implement.`);
  }
  // What CI will say about the design being approved: approval is not status,
  // so a design with warnings may be locked — but `wairon validate --ci` fails
  // on every warning not waived as draft-related, and an approver should know.
  const ci = ciOutlook(gate, drafts.draft > 0);
  if (ci !== null) {
    if (ci.failing > 0) {
      logger.warn(`\`wairon validate --ci\` would FAIL on ${ci.failing} finding(s) in this project (${ci.errors} error(s), ${ci.warnings} warning(s), code findings included${ci.waived > 0 ? `; ${ci.waived} draft-related warning(s) are waived while those specs are draft` : ''}). `
        + 'Approving it is allowed; clear them (`wairon validate` lists them) before CI, or before asking someone to approve a design meant to be finished.');
    } else {
      logger.info(`\`wairon validate --ci\` would pass${ci.waived > 0 ? `: the ${ci.waived} warning(s) are all draft-related and waived while those specs are draft` : ': it has no errors or warnings'}.`);
    }
  }
  logger.info(codeLine(gate.analysis));
  // A member's own edits never show up in this project's spec diff: what this
  // project reviews is the member's APPROVAL — its state, and whether its pin moved.
  // A part's specs ARE in the diff above; a part stored elsewhere is
  // named with the commit being approved.
  for (const m of members) {
    if (m.as === 'part') continue;
    logger.info(`  member ${m.alias ?? m.key}: ${m.state}`);
  }
  // A member drifted at its own root is its own to lock: this project's
  // approval never records or pins it, but `wairon lock-check` here fails
  // until the member is locked at its own root.
  const drifted = members.filter((m) => m.as !== 'part' && m.state === 'drifted');
  if (drifted.length > 0) {
    const where = memberFolders();
    logger.warn(`Member project(s) not covered by their own approval: ${drifted.map((m) => describeMemberAt(m, where)).join('; ')}. `
      + 'Lock each member at its own root: this approval never records a member, and `wairon lock-check` here fails until each is locked.');
  }
}

/**
 * The project's own inputs this lock records, as they stand — printed when it
 * records them for the first time (a first approval, a record without usable
 * gate parts) or when the rule tuning or the packs moved, so the human sees
 * the tuning they approve. Empty lines when the project declares none.
 */
function ownInputLines(previous: LockRecord | null, captured: StateId): string[] {
  const usable = previous ? usableParts(previous, captured) : undefined;
  const moved = usable ? movedParts(previous!, captured.parts ?? {}) : [];
  const firstTime = !previous || !usable;
  if (!firstTime && !moved.includes('rules') && !moved.includes('selections')) return [];
  let config;
  try {
    config = loadProjectConfig();
  } catch {
    return [];
  }
  if (!config) return [];
  const lines: string[] = [];
  if (config.projectType) lines.push(`projectType: ${config.projectType}`);
  const overrides = Object.entries(config.rules?.sddRuleSeverity ?? {});
  if (overrides.length > 0) {
    lines.push(`rule tuning: ${overrides.length} severity override(s) (${overrides.map(([code, severity]) => `${code} → ${String(severity)}`).join(', ')})`);
  }
  const otherTuning = Object.keys(config.rules ?? {}).filter((k) => k !== 'sddRuleSeverity' && k !== 'conformance');
  if (otherTuning.length > 0) lines.push(`other rule settings: ${otherTuning.join(', ')}`);
  const packs = (config.extensions?.packs ?? []).map((p) => (typeof p === 'string' ? p : p.name));
  if (packs.length > 0) lines.push(`packs: ${packs.join(', ')}`);
  if (config.network) lines.push('network: declared');
  if (config.composition && Object.keys(config.composition).length > 0) lines.push(`composition: ${canonicalize(config.composition)}`);
  return lines;
}

/** What `wairon lock` refreshed in the inputs lock before it approved (inputs_refresh). */
export interface InputsRefresh {
  /** One outcome per owed external the lock tried to pin; empty when none was owed. */
  pins: ExternalPin[];
  /** Whether the inputs lock's packs section changed. */
  packsRecorded: boolean;
}

/**
 * cli_lock_adapter.refreshInputs — refresh what the build owes before a lock
 * approves: pin each owed external (never pinned, or used beyond its pin) from
 * its producer's approved state, and record the selected packs as they resolve
 * now. An up-to-date pin is never advanced; a refused pin is an outcome to
 * report, never a stop. Writes .wai/inputs.lock.yaml and its snapshots only.
 */
export function refreshInputs(): InputsRefresh {
  // Step 1: the declared hosted and git externals holding no pin: never pinned,
  // or a lock entry whose snapshot file is missing or unreadable.
  const unpinned = unpinnedExternals().map((p) => p.alias);
  // Step 2: the uses of pinned externals their pins do not record.
  const beyond = Object.keys(unrecordedExternalUses());
  // Step 3: the owed aliases.
  const owed = [...new Set([...unpinned, ...beyond])];
  // Steps 4-5: the version each staged external's producer holds at its stage now, which the pin takes; pin exactly the owed aliases, every other pin staying as it is.
  const versions = owed.length > 0 ? stageProducerVersions() : [];
  const pins = owed.length > 0 ? pinExternals(owed, versions) : [];
  // Step 6: the selected packs as they load now.
  // Step 7: recorded (a no-op when the section already says exactly this). Packs
  // that could not be loaded at all keep the recorded ones: the lock's gate
  // judges the load.
  const file = path.join(getProjectRoot(), '.wai', 'inputs.lock.yaml');
  const before = readFileOrNull(file);
  try {
    recordPacks(resolvedPacks());
  } catch (e) {
    if (!(e instanceof PacksNotLoaded)) throw e;
  }
  // Step 8: the section moved exactly when the file did.
  return { pins, packsRecorded: readFileOrNull(file) !== before };
}

/**
 * cli_lock_adapter.assertApprovable — refuse, writing nothing, what no lock
 * may approve: a tree the loader could not read whole, a family that could not
 * be composed, or a project requiring approved members with a member project
 * not approved. Inputs are not refused here: the lock refreshes the owed ones first.
 */
export function assertApprovable(members: ProjectApproval[]): void {
  // Steps 1-3: the approval records one digest per spec read, so a tree read
  // in part would be approved as if the rest did not exist.
  const loaderErrors = getLoaderIssues().filter((issue) => issue.severity === 'error');
  if (loaderErrors.length > 0) {
    throw new LockRefusedError(
      `the tree could not be read whole — ${loaderErrors.map((issue) => `[${issue.specId ?? 'tree'}] ${issue.code}: ${issue.message}`).join(' ')} `
        + 'Fix the declaration, then lock. No lock record was written.',
    );
  }
  // A family that could not be composed (a declared member whose directory is gone, two projects
  // answering to one id) has no whole design to approve; --force does not override it.
  // A member-refused problem is ignored here: its real reporter already refuses the lock — the
  // loader issue (PROJECTPATH_ESCAPE, CIRCULAR_SUBPROJECT_REFERENCE) above, or the
  // member-declarations rule's MEMBER_DECLARATION_INVALID, or MEMBER_KIND_MISMATCH for a hosted
  // source asserted `as: part`, errors the lock's validation refuses.
  const composition = projectFamily().problems.filter((p) => p.kind === 'member-absent' || p.kind === 'id-collision');
  if (composition.length > 0) {
    const named = composition.map((p) => {
      const fix = p.kind === 'member-absent'
        ? 'restore its directory or remove the declaration'
        : 'give each project its own id';
      return `${p.kind} "${p.id ?? p.projects.join(', ')}": ${p.detail} (${fix})`;
    });
    throw new LockRefusedError(
      `the family could not be composed — ${named.join('; ')}. No lock record was written.`,
    );
  }
  const config = loadProjectConfig();
  // A PROJECT member only: a part has no approval of its own — this lock is its approval.
  const unapproved = members.filter((m) => m.as !== 'part' && m.state !== 'approved');
  if (config?.composition?.requireApprovedMembers && unapproved.length > 0) {
    throw new LockRefusedError(
      `composition.requireApprovedMembers: direct member(s) not approved — ${unapproved.map(describeMemberState).join(', ')}. `
        + 'Lock each at its own root first (`wairon lock` there); a parent never approves below itself. No lock record was written.',
    );
  }
}

/**
 * cli_lock_adapter.lockTree — record this project's approval: summarize,
 * honour composition.requireApprovedMembers, confirm with the human (skipped
 * under --yes), re-confirm the identity the caller captured BEFORE validating,
 * and write a format-4 record. Writes one file, this project's .wai/lock.json,
 * and never `children`, never anything in the spec tree or below the project.
 * Returns the written record, or null when the human declined.
 *
 * `gate` is the as-complete result the caller gated on (its design half is
 * counted as validationResult, its analysis recorded as `code`); `captured` is
 * the gate identity the caller took before validating — what the record
 * certifies.
 */
export async function runLock(options: LockOptions, gate: ValidationResult, captured: StateId): Promise<LockRecord | null> {
  // Steps 1-2: what is being approved, and each direct member at its own root.
  const approvals = familyApprovals(1);
  const members = approvals.filter((a) => a.parent === '');
  // Step 3: what no lock may approve is refused before anything is printed or written, so a
  // refused lock never says the gate would pass.
  assertApprovable(members);
  // Steps 4-7: an agent's lock carries out an approval; it is refused, before any summary, without it.
  const carried = options.via !== undefined ? agentApproval(options.via, options.session, captured, 'No lock record was written.') : undefined;
  summarize(gate, members, captured, options, carried?.approver);
  const config = loadProjectConfig();
  logger.blank();
  logger.warn('This records the current design as approved in .wai/lock.json (no spec file is rewritten) and refreshes the generated outputs of this project.');

  // --- Confirm (the "are you sure?" gate): skipped under --yes and when an agent runs the lock ---
  if (!options.yes && options.via === undefined) {
    if (!process.stdin.isTTY) {
      logger.error('Non-interactive shell — re-run with --yes to confirm the lock.');
      process.exit(1);
    }
    const { confirmed } = await inquirer.prompt<{ confirmed: boolean }>([
      {
        type: 'confirm',
        name: 'confirmed',
        message: 'Approve this design?',
        default: false,
      },
    ]);
    if (!confirmed) return null;
  }

  // Nothing is written into the spec tree. Approval used to ratchet every
  // spec's `status` to `complete` on disk — up to hundreds of rewritten files
  // for a decision that changed no design — so that later validate runs would
  // stop relaxing completeness findings. The lock record carries that fact now,
  // per spec, so an edit after approval returns that spec to draft context on
  // its own instead of staying marked complete.

  const root = getProjectRoot();

  // --- Persist the commit-scoped lock record at the CAPTURED gate identity ---
  // The GATE identity from the validator portal, not the content one: the
  // record certifies "this design passed THIS gate under THESE inputs", so the
  // governing doctrine, the inputs, `composition` and the members' subjects
  // are part of what is recorded.
  //
  // `specs` is the approval itself: one digest per spec file, so `wairon status`
  // can name what moved instead of printing a banner, and validate can tell
  // settled specs from in-flux ones. It is recorded HERE rather than beside it
  // because the lock record is committed — which is what lets a teammate, a
  // fresh clone and CI all see the same approval the approver saw.
  // The project's effective id, recorded so a later id change is caught
  // (PROJECT_ID_CHANGED) rather than silently re-keying everything that keys on it.
  const projectId = config ? effectiveProjectId(config) : null;
  const specs = captureApprovedSpecs(root);
  const lockedBy = carried ? carried.approver : localApprover();
  const recordedMembers = lockMembers(members);

  // Steps 11-13: did any input move while the lock ran — between the capture
  // before validation and now, the confirmation prompt included? Then the
  // validation the human saw does not describe what would be recorded.
  const now = computeApprovalId();
  if (now.algorithm !== captured.algorithm || now.digest !== captured.digest) {
    throw new LockRefusedError(
      'The lock\'s inputs changed while it ran — a spec, or the project\'s policy (rule tuning, the composition block, '
        + 'the network declaration, pack selections) moved between the validation and the write. No lock record was written; run `wairon lock` again.',
    );
  }

  // Step 14: a format-4 record. No `upgraded` (a human approved this one).
  const design = designOnly(gate);
  const count = (severity: string): number => design.issues.filter((i) => i.severity === severity).length;
  const record: LockRecord = {
    // The record format: 4 — the approval of the own design and policy.
    format: 4,
    stateId: { algorithm: captured.algorithm, digest: captured.digest },
    lockedAt: new Date().toISOString(),
    lockedBy,
    ...(options.via !== undefined ? { lockedVia: options.via } : {}),
    ...(carried?.review ? { review: carried.review } : {}),
    validatorVersion: WAIRON_VERSION,
    validationResult: { valid: design.valid, errors: count('error'), warnings: count('warning'), notices: count('notice') },
    status: 'ready',
    ...(projectId !== null ? { projectId } : {}),
    specs,
    // Each half of the certified identity on its own: what lets a later check name the one that moved.
    parts: captured.parts ?? {},
    ...(gate.analysis ? { code: withoutCodes(gate.analysis) } : {}),
    // Step 19: each direct PROJECT member's release key as read at step 2 — evidence beside the approval, never the approval.
    ...(recordedMembers ? { members: recordedMembers } : {}),
  };
  // Steps 20-21: the record on file in every field but lockedAt — nothing was
  // approved anew, so the timestamp is kept and nothing is written (a rewrite
  // would only leave .wai/lock.json modified with no change in it).
  let onFile: LockRecord | null = null;
  try { onFile = readLockRecord(); } catch { onFile = null; }
  // An agent's lock never lowers a ratified record that already certifies this identity.
  const keepsRatified = onFile !== null && options.via !== undefined
    && onFile.stateId.algorithm === record.stateId.algorithm && onFile.stateId.digest === record.stateId.digest
    && lockRatified(onFile) && !lockRatified(record);
  if (onFile && (sameApproval(onFile, record) || keepsRatified)) {
    // The same approval: the record on file stays — lockedAt included. Only
    // the evidence beside it that moved (the code results, the design counts,
    // parts that are missing or do not break down the identity it still
    // matches, the members' release keys) is refreshed; nothing moved, nothing written.
    const refreshed = evidenceRefresh(onFile, gate, captured, recordedMembers);
    if (!refreshed) return onFile;
    writeLockRecord(refreshed.record);
    return refreshed.record;
  }
  // Step 22: the lock record.
  writeLockRecord(record);
  // Step 23: log the lock in dev's history (only a git-less project with its history
  // log on writes it). Best effort: the log never raises, so the lock written stands.
  logLock({
    kind: 'lock',
    at: record.lockedAt,
    by: record.lockedBy.id,
    ...(options.via !== undefined ? { via: options.via } : {}),
    stateId: `${record.stateId.algorithm}:${record.stateId.digest}`,
  });
  // Step 24: the written lock record.
  return record;
}

/** What an agent's lock carries out: who the record names as approver, and the agent review it carried. */
interface CarriedApproval {
  approver: ApproverIdentity;
  review?: LockRecord['review'];
}

/**
 * Steps 4-7 of lockTree: refuse, writing nothing, an agent's lock the approval
 * settings in force do not allow for the captured identity, naming each missing
 * piece and how it is supplied. Otherwise the approver the lock records: under
 * approver human the human whose approval it carries out, under approver agent
 * the agent itself (source agent), with the agent review the settings required.
 */
/**
 * cli_lock_adapter.assertAgentMayLock — refuse, before anything is written, an agent's lock the
 * approval settings in force do not allow for the captured identity, unless the record on file
 * already certifies it (it then stands as its own approval, and the lock keeps it). The runner
 * calls it before the build inputs are refreshed, so a refused agent lock writes nothing.
 */
export function assertAgentMayLock(via: string, captured: StateId, session?: string): void {
  agentApproval(via, session, captured, 'Nothing was written.');
}

/**
 * What an agent's lock carries out. Not ready, a record on file that certifies exactly the captured
 * identity stands as its own approval: its approver is carried, so the lock keeps it. Otherwise the
 * refusal names what is missing, ending with `written` (what the refusal leaves). A human's approval
 * of exactly this design names that human, whatever the approver setting: an agent carrying it out
 * over an agent's unratified record writes the ratifying record.
 */
function agentApproval(via: string, session: string | undefined, captured: StateId, written: string): CarriedApproval {
  const readiness = lockReadiness(`${captured.algorithm}:${captured.digest}`, session);
  if (!readiness.ready) {
    let onFile: LockRecord | null = null;
    try { onFile = readLockRecord(); } catch { onFile = null; }
    if (onFile && onFile.stateId.algorithm === captured.algorithm && onFile.stateId.digest === captured.digest) {
      return { approver: onFile.lockedBy };
    }
    throw new LockRefusedError(
      `the design is not approved for an agent's lock (approver ${readiness.settings.approver}, agent review ${readiness.settings.agentReview ? 'on' : 'off'}): `
        + `${readiness.missing.join(' ')} ${written}`,
    );
  }
  const approver: ApproverIdentity = readiness.approval
    ? readiness.approval.reviewer
    : { id: via, source: 'agent' };
  // Step 19: the review carried into the lock record is its summary without the report: neither the report
  // (kept with the review in the checkout) nor the per-spec digests (the record's own) is committed.
  return {
    approver,
    ...(readiness.settings.agentReview && readiness.agentReview ? { review: summarizeReview(readiness.agentReview, true) } : {}),
  };
}

/**
 * Whether two lock records are one APPROVAL: the same identity, specs,
 * format, project id and approver. lockedAt, validatorVersion, parts,
 * validationResult, code and members are the evidence recorded beside the
 * approval, not the approval.
 */
function sameApproval(a: LockRecord, b: LockRecord): boolean {
  const approval = (r: LockRecord): string => canonicalize({
    stateId: { algorithm: r.stateId.algorithm, digest: r.stateId.digest },
    specs: r.specs,
    format: r.format,
    projectId: r.projectId ?? null,
    lockedBy: r.lockedBy ?? null,
  });
  return approval(a) === approval(b);
}

/**
 * The record on file with the evidence recorded BESIDE its approval brought
 * up to date — the code results, the design counts, and parts that are
 * missing or do not break down the identity it still matches, and the
 * members' release keys — every other field kept (lockedAt, lockedBy,
 * validatorVersion), with what was refreshed named; null when nothing beside
 * the approval moved.
 */
function evidenceRefresh(onFile: LockRecord, gate: ValidationResult, captured: StateId, members: Record<string, string> | undefined): { record: LockRecord; what: string[] } | null {
  const what: string[] = [];
  let record: LockRecord = { ...onFile };
  const code = gate.analysis ? withoutCodes(gate.analysis) : undefined;
  if (code && canonicalize(code) !== canonicalize(onFile.code ?? null)) {
    record = { ...record, code };
    what.push(`the code results (${code.errors} error(s), ${code.warnings} warning(s), analyzer ${code.analyzer.validatorVersion})`);
  }
  const design = designOnly(gate);
  const count = (severity: string): number => design.issues.filter((i) => i.severity === severity).length;
  const counts = { valid: design.valid, errors: count('error'), warnings: count('warning'), notices: count('notice') };
  if (canonicalize(counts) !== canonicalize(onFile.validationResult ?? null)) {
    record = { ...record, validationResult: counts };
    what.push('the design counts');
  }
  const repair = partsRepair(onFile, captured);
  if (repair !== null && captured.parts) {
    record = { ...record, parts: captured.parts };
    what.push(`its parts, rewritten from its identity (${repair})`);
  }
  // A member re-locked, or a project member added or gone, since: its release keys.
  if (membersMoved(onFile.members, members)) {
    const { members: _old, ...rest } = record;
    record = members ? { ...rest, members } : rest;
    what.push("the members' release keys");
  }
  return what.length > 0 ? { record, what } : null;
}

/** Whether two approvers are one identity. */
function sameApprover(a: LockRecord['lockedBy'] | undefined, b: LockRecord['lockedBy']): boolean {
  return canonicalize(a ?? null) === canonicalize(b ?? null);
}

/**
 * Why a record whose identity still matches needs its parts rewritten — they
 * are missing, or do not break down that identity — or null when they need
 * nothing (or the identity no longer matches: then this is no repair).
 */
function partsRepair(record: LockRecord, captured: StateId): string | null {
  const matches = record.stateId.algorithm === captured.algorithm && record.stateId.digest === captured.digest;
  if (!matches || !captured.parts) return null;
  if (Object.keys(record.parts).length === 0) return 'the record carries none';
  return gatePartsProblem(record, captured);
}

/** The analysis as a lock records it: its codes list is noise the analyzer identity already pins. */
function withoutCodes(analysis: CodeAnalysis): CodeAnalysis {
  const { codes: _codes, ...rest } = analysis;
  return rest;
}


/**
 * Whether `script` (a resolved path of the running binary) is wairon installed
 * under a node_modules folder of `projectRoot` (or of one of its parents), so the
 * human ran it through `npx`.
 */
export function isLocalInstall(script: string | undefined, projectRoot: string): boolean {
  if (!script) return false;
  let real = script;
  try { real = fs.realpathSync(script); } catch { /* keep the path as given */ }
  const norm = (p: string): string => path.resolve(p).replace(/\\/g, '/').toLowerCase();
  const target = norm(real);
  const original = norm(script);
  const root = norm(projectRoot);
  for (const candidate of [target, original]) {
    const at = candidate.lastIndexOf('/node_modules/');
    if (at < 0) continue;
    const owner = candidate.slice(0, at);
    const inside = candidate.slice(at + '/node_modules/'.length);
    const isWairon = /^(\.bin\/wairon|wairon\/)/.test(inside) || inside.startsWith('@wairon/');
    if (isWairon && (root === owner || root.startsWith(`${owner}/`))) return true;
  }
  return false;
}

/**
 * The command a hint names: `npx wairon` when the running binary lives in the
 * project's node_modules (a local install), else `wairon`. The project is the
 * scope's bound root (an MCP session's), else the working folder.
 */
export function waironCommand(projectRoot: string = getRequestProjectRoot() ?? process.cwd(), script: string | undefined = process.argv[1]): string {
  return isLocalInstall(script, projectRoot) ? 'npx wairon' : 'wairon';
}

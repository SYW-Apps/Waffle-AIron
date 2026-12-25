import * as path from 'path';
import { createHash } from 'crypto';
import { getHostedLookup, getProjectRoot, getRequestParentReach, recordPlaced, runWithProjectBinding, runWithProjectRoot } from '../utils/fs.js';
import { WaironError } from '../utils/errors.js';
import { logger } from '../utils/logger.js';
import { projectConfigRepository } from '../config/project-config.js';
import { declaredMembers, historySettings, isPart, resetProblems, stageLadder, withPolicyOf } from '../models/project.js';
import { released, releaseKeyId, StageVersionSchema, type ReleaseKey, type StageVersion } from '../models/stages.js';
import {
  holds,
  type Checkpoint,
  type CheckpointProject,
  type CheckpointRequest,
  type CheckpointTaken,
  type HistoryEntry,
  type ProjectReset,
  type RestoredApproval,
  type ApprovalIdentityReader,
  type ResetOutcome,
  type ResetPlanEntry,
  type ResetRequest,
  type ResetStaging,
  type SpecChanges,
  specChanges,
  resetApprovalLines,
} from '../models/history.js';
import type { SpecDigest } from '../models/clone-origin.js';
import type { ProjectNode } from '../models/project-family.js';
// history_log_store, checkpoint_store and stage_store: the stores this workflow reads and writes.
import { historyLogStore } from './history-log-store.js';
import { checkpointStore } from './checkpoint-store.js';
import { stageStore } from './stage-store.js';
// tree_transfer_orchestrator: the tree export, the design digest and the staged reset's halves.
import { exportSpecTree } from './tree-transfer-orchestrator.js';
import { designDigests, approvalRecord } from './approval.js';
import { aiPathsAt } from '../config/paths.js';
import { commitStagedDesign, designDigest, discardStagedSpecTree, restoreStagedDesign, stageSpecTree } from './staged-tree.js';
// spec_loader: the family's project graph, the chaining parent and the tree write lock.
import { findChainingParent, graph, lockTree, touchTree, unlockTree } from './specs.js';
// git_source_adapter: the repository holding a root (no git process).
import * as gitSource from './adapters/git-source.js';
// externals_repository: the inputs lock of a staged source.
import { externalsRepository } from './externals.js';
import { CommitFailure } from './commit-failure.js';

// ---------------------------------------------------------------------------
// Dev History (dev_history_impl) — src/core/dev-history.ts
//
// Dev's history where no git holds it: a git-less local project's, and a
// hosted project's (the stores placed by the binding). Takes, lists and
// removes checkpoints (for a family root each project of its family, so one
// reset brings the family back together), resets dev to a checkpoint or a
// released version (every project's design set replaced all or nothing, the
// rest of each project's .wai and the non-policy settings of its project.yaml
// kept), and appends dev's locks, checkpoints and resets to the local history
// log. With git it refuses and names git's way. A reset restores an approved
// state as it was recorded, its lock record with it, so it never locks.
//
// Every stretch that holds the family's spec-tree write locks renews them
// (renewFamily) first in the body of each of its loops, so a hold spanning
// many projects never ages to the stale age a waiting writer breaks it by.
// ---------------------------------------------------------------------------

/** idev_history — the workflow dev_history_portal forwards to. */
export interface DevHistory {
  takeCheckpoint(request: CheckpointRequest): CheckpointTaken;
  checkpoints(): Checkpoint[];
  removeCheckpoint(name: string, by: string, via?: string): Checkpoint;
  reset(request: ResetRequest): ResetOutcome;
  log(entry: HistoryEntry): void;
  family(members?: string[]): ProjectNode[];
  held(family: ProjectNode[]): boolean;
  sources(request: ResetRequest, family: ProjectNode[]): ResetPlanEntry[];
  stage(entry: ResetPlanEntry): ResetStaging;
  discard(stagings: ResetStaging[]): string[];
  undo(stagings: ResetStaging[]): string[];
  lockFamily(family: ProjectNode[]): void;
  unlockFamily(family: ProjectNode[]): void;
  prepare(request: ResetRequest, family: ProjectNode[], held: boolean): ResetStaging[];
  apply(request: ResetRequest, stagings: ResetStaging[], discarded: boolean): ResetOutcome;
  renewFamily(roots: string[]): void;
}

// ── pure helpers ────────────────────────────────────────────────────────────

/** The words `wairon checkpoint` takes as subcommands: never a checkpoint's name. */
const SUBCOMMAND_WORDS = new Set(['list', 'remove']);
/** A Windows device name, with or without an extension: never a folder's name. */
const DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/**
 * Why a checkpoint name cannot be taken, or undefined when it can: the
 * grammar (lowercase letters, digits, '.', '_', '-', starting with a letter or
 * digit, ending with neither '.' nor a space, at most 64 characters), a
 * subcommand word, a Windows device name.
 */
export function checkpointNameProblem(name: string): string | undefined {
  if (name.length === 0 || name.length > 64) return `a checkpoint name is 1 to 64 characters, and "${name}" has ${name.length}`;
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) {
    return `"${name}" is not a checkpoint name: lowercase letters, digits, '.', '_' and '-', starting with a letter or digit (so never '@', which names a released version)`;
  }
  if (name.endsWith('.') || name.endsWith(' ')) return `"${name}" is not a checkpoint name: it ends with '.'`;
  if (SUBCOMMAND_WORDS.has(name)) return `"${name}" is a subcommand of \`wairon checkpoint\`, never a checkpoint name`;
  if (DEVICE_NAME.test(name)) return `"${name}" is a Windows device name, which no folder can be named`;
  return undefined;
}

/** The default checkpoint name: the UTC time as YYYYMMDD-HHMMSS, with -2, -3, ... while a checkpoint holds it. */
function defaultName(now: Date, taken: ReadonlySet<string>): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const base = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/** A root as the platform compares it, so one folder spelled two ways is one root. */
function rootKey(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

/** The family's projects by project id and root, to tell whether it changed between two reads. */
function familyShape(family: ProjectNode[]): string {
  return JSON.stringify(family.map((n) => [n.id ?? '', rootKey(n.directory)]));
}

/** A node's effective id, else its key in the family. */
function idOf(node: ProjectNode): string {
  return node.id ?? node.namespace;
}

/** The roots of the family's projects. */
function rootsOf(family: ProjectNode[]): string[] {
  return family.map((n) => n.directory);
}

/** The roots of the stagings' projects. */
function stagingRoots(stagings: ResetStaging[]): string[] {
  return stagings.map((s) => s.entry.directory);
}

/** The SHA-256 digest (hex) of a version's design archive bytes (StageEntry.archiveDigest), as the stage recorder takes it. */
function archiveDigestOf(archive: Uint8Array): string {
  return createHash('sha256').update(archive).digest('hex');
}

/** Every object's keys sorted, recursively. */
function sortedKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortedKeys);
  if (v && typeof v === 'object') {
    const src = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src).sort()) out[k] = sortedKeys(src[k]);
    return out;
  }
  return v;
}

/** The record digest (StageEntry.recordDigest), as the stage recorder takes it: the parsed record as canonical JSON. */
function recordDigestOf(version: StageVersion): string {
  const parsed = JSON.parse(JSON.stringify(StageVersionSchema.parse(version))) as unknown;
  return createHash('sha256').update(JSON.stringify(sortedKeys(parsed))).digest('hex');
}

/** The family a graph read answers: the bound project, then its project members in walk order (never a path external or anything under one). */
function familyNodes(nodes: ProjectNode[]): ProjectNode[] {
  const byKey = new Map(nodes.map((n) => [n.namespace, n]));
  const underPathExternal = (node: ProjectNode): boolean => {
    for (let at: ProjectNode | undefined = node; at !== undefined; at = at.parent !== undefined ? byKey.get(at.parent) : undefined) {
      if (at.pathExternal) return true;
    }
    return false;
  };
  return nodes.filter((n) => n.namespace === '' || (n.parent !== undefined && n.mountAlias !== undefined && !underPathExternal(n)));
}

/** A node's alias path from the bound project (a::b), absent for the bound project. */
function aliasPathOf(node: ProjectNode, nodes: ProjectNode[]): string | undefined {
  const byKey = new Map(nodes.map((n) => [n.namespace, n]));
  const segments: string[] = [];
  for (let at: ProjectNode | undefined = node; at !== undefined && at.namespace !== ''; at = at.parent !== undefined ? byKey.get(at.parent) : undefined) {
    segments.unshift(at.mountAlias ?? at.namespace);
  }
  return segments.length > 0 ? segments.join('::') : undefined;
}

/** A node's depth in the family (0 for the bound project). */
function depthOf(node: ProjectNode, nodes: ProjectNode[]): number {
  const byKey = new Map(nodes.map((n) => [n.namespace, n]));
  let depth = 0;
  for (let at: ProjectNode | undefined = node; at?.parent !== undefined; at = byKey.get(at.parent)) depth++;
  return depth;
}

/**
 * A hosted member's graph as nodes of the family: its own family (its root,
 * then its project members at every depth), each key prefixed by `base` (the
 * hosted member's alias path, made unique) so it is unique and non-empty, its
 * root's parent the declaring node's key and its mount alias the declaration's.
 */
function hostedNodes(sub: ProjectNode[], base: string, parentKey: string, alias: string): ProjectNode[] {
  const key = (ns: string): string => (ns === '' ? base : `${base}::${ns}`);
  return familyNodes(sub).map((n) => ({
    ...n,
    namespace: key(n.namespace),
    parent: n.namespace === '' ? parentKey : n.parent !== undefined ? key(n.parent) : parentKey,
    mountAlias: n.namespace === '' ? alias : n.mountAlias,
    members: n.members.map(key),
  }));
}

/** Whether a member's parent declaration stores it by a `../` path source, read from the parent's own configuration. */
function storedByPath(node: ProjectNode, nodes: ProjectNode[]): boolean {
  const parent = nodes.find((n) => n.namespace === node.parent);
  if (parent === undefined) return false;
  const config = at(parent.directory, () => projectConfigRepository.load());
  return declaredMembers(config ?? {}).some((m) => m.alias === node.mountAlias && m.storage === 'path');
}

/** Where a node's subtree ends in the family read so far: the index after its last descendant. */
function subtreeEnd(family: ProjectNode[], index: number): number {
  const inside = new Set([family[index]!.namespace]);
  let end = index + 1;
  while (end < family.length && family[end]!.parent !== undefined && inside.has(family[end]!.parent!)) {
    inside.add(family[end]!.namespace);
    end++;
  }
  return end;
}

/** Each project of the family as a reset names it: the bound project, else its alias path. */
function describeNode(node: ProjectNode, nodes: ProjectNode[]): string {
  const alias = aliasPathOf(node, nodes);
  return alias === undefined ? `this project (${idOf(node)})` : `the member ${alias} (${idOf(node)})`;
}

/** The outcome line of one staging. */
/** A root's configured specs folder, project-relative, when it lies outside its .wai (which no tree archive holds). */
function specsOutsideWai(root: string): string | undefined {
  const paths = aiPathsAt(root);
  const rel = path.relative(paths.root(), paths.specsDir());
  if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) return undefined;
  return path.relative(path.resolve(root), paths.specsDir()).split(path.sep).join('/') || '.';
}

/**
 * What the lock record at a root says of the design there, compared as lock-check compares it:
 * the record's identity against the approval identity (design and policy) as it stands now. None
 * is absent; another identity, or a record or identity that cannot be read, is stale (it
 * certifies nothing). Never raises: the design is already swapped in, and the receipt only reports.
 */
function restoredApproval(root: string, identity: ApprovalIdentityReader): RestoredApproval {
  try {
    const record = approvalRecord(root);
    if (record === null) return 'absent';
    const now = identity();
    return record.stateId.algorithm === now.algorithm && record.stateId.digest === now.digest ? 'current' : 'stale';
  } catch {
    return 'stale';
  }
}

function projectReset(staging: ResetStaging): ProjectReset {
  const { entry } = staging;
  return {
    projectId: entry.projectId,
    ...(entry.alias !== undefined ? { alias: entry.alias } : {}),
    from: entry.from,
    ...(entry.key !== undefined ? { key: releaseKeyId(entry.key) } : {}),
  };
}

/**
 * dev_history.apply steps 3-5: what a staging would change in its project's
 * design, dev as the baseline. Only what the reset replaces is compared: the
 * project's own specs and its contained parts'; a part outside the root (a
 * sibling checkout or a git part) is left out on both sides, as the reset never
 * touches it. Which parts are contained is read from the staged copy's own
 * declarations and dev's.
 */
function stagingChanges(staging: ResetStaging): SpecChanges {
  const dev = staging.entry.directory;
  const copy = staging.staged.stagingDir;
  // A part stays compared when either side declares it contained.
  const contained = new Set<string>();
  for (const root of [dev, copy]) {
    const config = at(root, () => projectConfigRepository.load());
    for (const member of declaredMembers(config ?? {})) if (member.storage === 'contained') contained.add(member.alias);
  }
  const replaced = (digests: Record<string, SpecDigest>): Record<string, SpecDigest> => {
    const out: Record<string, SpecDigest> = {};
    for (const [key, spec] of Object.entries(digests)) {
      const alias = /^members\/([^/]+)\//.exec(key)?.[1];
      if (alias === undefined || contained.has(alias)) out[key] = spec;
    }
    return out;
  };
  // Step 3: dev's design as it stands; step 4: the staged copy, laid out as the project root.
  const current = replaced(designDigests(dev));
  const replacement = replaced(designDigests(copy));
  // Step 5: compared by approval key.
  return specChanges(current, replacement);
}

/** Run with a project's own root bound, the binding restored afterwards. */
function at<T>(root: string, fn: () => T): T {
  return runWithProjectRoot(root, fn);
}

/** The git refusal every write of dev history names, with git's own way. */
const GIT_WAY = 'with git a checkpoint is a commit, and a reset is a hotfix branch cut from the released version\'s stage-branch commit (locked there, promoted from there)';

// ── the workflow ────────────────────────────────────────────────────────────

export const devHistory: DevHistory = {
  takeCheckpoint(request) {
    // Step 1: the projects it covers, the bound project first (its refusals stand).
    const before = devHistory.family(request.members);
    // Step 2: the configuration: its history settings.
    const settings = historySettings(projectConfigRepository.load());
    // Step 3: the spec-tree write lock of every project of the family, all or none.
    devHistory.lockFamily(before);
    // Step 4: everything holding the locks runs guarded: a failure releases them.
    try {
      // Step 5: read the family again, holding the locks.
      const family = devHistory.family(request.members);
      // Step 6: did it change since it was first read?
      if (familyShape(family) !== familyShape(before)) {
        // Step 7: refuse, writing nothing.
        throw new WaironError('the family changed while its locks were taken (a member added, removed or moved): nothing was written; take the checkpoint again');
      }
      // Step 8: the checkpoints the store holds.
      const existing = checkpointStore.list();
      const names = new Set(existing.map((c) => c.name));
      // Step 9: the name asked, else the UTC time now.
      const takenAt = new Date();
      const name = request.name ?? defaultName(takenAt, names);
      // Step 10: a name that cannot be taken?
      const problem = request.name !== undefined ? checkpointNameProblem(name) : undefined;
      if (problem !== undefined || names.has(name)) {
        // Step 11: refuse, writing nothing, naming the rule or the checkpoint holding the name.
        throw new WaironError(problem ?? `a checkpoint named "${name}" exists: remove it first (\`wairon checkpoint remove ${name}\`), or choose another name`);
      }
      const nodes = family;
      const projects: CheckpointProject[] = [];
      const archives: Uint8Array[] = [];
      // Step 12: for each project it covers, in walk order.
      family.forEach((node, position) => {
        // Step 13: renew the family's locks before this project's export.
        devHistory.renewFamily(rootsOf(family));
        // Step 14: bind the project's own root for the next calls.
        at(node.directory, () => {
          // Step 15: pack its tree export (its refusal stands).
          archives.push(exportSpecTree().archive);
          // Step 16: digest its design set; the lock held, nothing moved between the export and the digest.
          const digest = designDigest();
          const alias = aliasPathOf(node, nodes);
          projects.push({ projectId: idOf(node), ...(alias !== undefined ? { alias } : {}), designDigest: digest, archive: `${position}.waitree` });
        });
      });
      // Step 17: write the checkpoint beside its archives.
      const checkpoint: Checkpoint = {
        name,
        kept: request.keep,
        takenAt: takenAt.toISOString(),
        takenBy: request.by,
        ...(request.via !== undefined ? { via: request.via } : {}),
        projects,
      };
      checkpointStore.write(checkpoint, archives);
      // Step 18: each unkept checkpoint beyond history.checkpoints, the new one counted, oldest first.
      const unkept = [checkpoint, ...existing].filter((c) => !c.kept).sort((a, b) => (a.takenAt < b.takenAt ? -1 : a.takenAt > b.takenAt ? 1 : a.name < b.name ? -1 : 1));
      const beyond = unkept.length - settings.checkpoints;
      const beyondCap = beyond > 0 ? unkept.filter((c) => c !== checkpoint).slice(0, beyond).map((c) => c.name) : [];
      const dropped: string[] = [];
      for (const old of beyondCap) {
        // Step 19: renew the family's locks before this checkpoint is removed.
        devHistory.renewFamily(rootsOf(family));
        // Step 20: remove it (best effort: a failure is a diagnostic, the checkpoint just taken stands, the name is not dropped).
        try {
          checkpointStore.remove(old);
          dropped.push(old);
        } catch (err) {
          logger.warn(`dev history: the checkpoint "${old}" beyond the cap was not removed: ${(err as Error).message}`);
        }
      }
      // Step 21: log a checkpoint_taken entry (best effort).
      devHistory.log({
        kind: 'checkpoint_taken', at: checkpoint.takenAt, by: request.by,
        ...(request.via !== undefined ? { via: request.via } : {}),
        checkpoint: name, dropped,
      });
      // Step 22: release the family's locks.
      devHistory.unlockFamily(before);
      // Step 23: the checkpoint and the names dropped.
      return { checkpoint, dropped };
    } catch (failure) {
      // Step 24 (release): on a failure, release the family's locks.
      devHistory.unlockFamily(before);
      // Step 25: re-raise the failure as it was.
      throw failure;
    }
  },

  checkpoints() {
    // Step 1: the checkpoints the store holds, newest first.
    const checkpoints = checkpointStore.list();
    // Step 2: answer them.
    return checkpoints;
  },

  removeCheckpoint(name: string, by: string, via?: string) {
    // Step 1: the bound project's spec-tree write lock.
    lockTree();
    // Step 2: the removal runs holding it: a failure releases it.
    try {
      // Step 3: the checkpoints the store holds.
      const held = checkpointStore.list();
      const checkpoint = held.find((c) => c.name === name);
      // Step 4: no such checkpoint?
      if (checkpoint === undefined) {
        // Step 5: refuse naming the checkpoints the store holds.
        throw new WaironError(`no checkpoint is named "${name}"; ${held.length === 0 ? 'there are none' : `there are: ${held.map((c) => c.name).join(', ')}`}`);
      }
      // Step 6: remove it, kept or not.
      checkpointStore.remove(name);
      // Step 7: log a checkpoint_removed entry (best effort).
      devHistory.log({ kind: 'checkpoint_removed', at: new Date().toISOString(), by, ...(via !== undefined ? { via } : {}), checkpoint: name });
      // Step 8: release the lock.
      unlockTree();
      // Step 9: the checkpoint removed.
      return checkpoint;
    } catch (failure) {
      // Step 10 (release): on a failure, release the lock.
      unlockTree();
      // Step 11: re-raise the failure as it was.
      throw failure;
    }
  },

  reset(request) {
    // Step 1: the projects the reset covers, the bound project first (its refusals stand).
    const before = devHistory.family(request.members);
    // Step 2: the spec-tree write lock of every project of the family, all or none.
    devHistory.lockFamily(before);
    // Step 3: everything holding the locks runs guarded: a failure releases them.
    try {
      // Step 4: read the family again, holding the locks.
      const family = devHistory.family(request.members);
      // Step 5: did it change since it was first read?
      if (familyShape(family) !== familyShape(before)) {
        // Step 6: refuse, writing nothing.
        throw new WaironError('the family changed while its locks were taken (a member added, removed or moved): nothing was written; reset again');
      }
      // Step 7: is the family's design as it stands held by one checkpoint?
      const isHeld = devHistory.held(family);
      // Step 8: judge the reset and stage every project's source (its refusals stand).
      const stagings = devHistory.prepare(request, family, isHeld);
      // Step 9: write it, or answer the dry run.
      const outcome = devHistory.apply(request, stagings, !isHeld);
      // Step 10: release the family's locks.
      devHistory.unlockFamily(before);
      // Step 11: what each project was, or would be, reset to.
      return outcome;
    } catch (failure) {
      // Step 12 (release): on a failure, release the family's locks.
      devHistory.unlockFamily(before);
      // Step 13: re-raise the failure as it was.
      throw failure;
    }
  },

  log(entry) {
    // Step 1: the configuration: its history settings.
    let settings: ReturnType<typeof historySettings>;
    try {
      settings = historySettings(projectConfigRepository.load());
    } catch (err) {
      logger.warn(`dev history: the entry was not logged (the configuration could not be read: ${(err as Error).message})`);
      return;
    }
    // Step 2: the git repository holding the bound root, if any (no git process).
    const repository = gitSource.repositoryRoot(getProjectRoot());
    // Step 3: nothing to log here?
    if (recordPlaced() || repository !== null || !settings.log) {
      // Step 4: write nothing.
      return;
    }
    // Step 5: the append is best effort: a failure never fails the action it records.
    try {
      // Step 6: append the entry, keeping history.logEntries entries.
      historyLogStore.append(entry, settings.logEntries);
      // Step 7: done.
      return;
    } catch (err) {
      // Step 8 (appendFailed): report the failed append as a diagnostic and return without raising.
      logger.warn(`dev history: the ${entry.kind} entry was not appended to ${path.join(getProjectRoot(), '.wai', '.local', 'history.jsonl')}: ${(err as Error).message}`);
    }
  },

  family(members?: string[]) {
    const root = getProjectRoot();
    // Step 1: the configuration: whether the project is a part.
    const config = projectConfigRepository.load();
    // Step 2: a part?
    if (isPart(config)) {
      // Step 3: refuse naming its parent.
      throw new WaironError(`this is a part of the project "${config?.partOf?.project ?? 'its parent'}": a part shares its parent's dev, so checkpoint or reset at the parent`);
    }
    // Step 4: does a parent store this project inside its own root? (none on a request that may not read above its root)
    const reach = getRequestParentReach();
    const parent = reach && !reach.parentReach ? null : findChainingParent(root, reach?.topRoot);
    // Step 5: a contained project member?
    if (parent !== null) {
      // Step 6: refuse naming the parent.
      throw new WaironError(`this project is the member "${parent.alias}" stored inside its parent's root (${parent.parentRoot}): a contained member moves with its root, so checkpoint or reset the root`);
    }
    // Step 7: the project graph at the bound root.
    const read = graph();
    const family = familyNodes(read.nodes);
    const problems = [...read.problems];
    const refusals: string[] = [];
    const placed = recordPlaced();
    // Steps 8-11: under a record placement, each hosted-record member of the family read so far, in walk order.
    if (placed) {
      const roots = new Set(family.map((n) => rootKey(n.directory)));
      for (let i = 0; i < family.length; i++) {
        const node = family[i]!;
        for (const external of node.externals) {
          if (external.role !== 'member' || external.sourceKind !== 'hosted') continue;
          // Step 9: renew the locks of the family's roots read so far.
          devHistory.renewFamily(rootsOf(family));
          // Step 10: its root through the binding's hosted record lookup (never named beyond its alias when it cannot be opened).
          const lookup = getHostedLookup();
          const found = lookup !== null && external.hosted !== undefined ? lookup(external.hosted) : null;
          if (found === null || lookup === null) {
            refusals.push(`the hosted member "${external.alias}" of ${describeNode(node, family)} cannot be opened: it is unknown or outside this request's reach`);
            continue;
          }
          const memberRoot = path.resolve(found);
          // The same root reached twice (a cycle, or two declarations of one record) is walked once.
          if (roots.has(rootKey(memberRoot))) continue;
          // Step 11: its project graph, bound with its own root as ceiling; its family joins after its parent's.
          const sub = runWithProjectBinding(memberRoot, { topRoot: memberRoot, parentReach: true, narrowed: true, hostedLookup: lookup }, () => graph());
          const parentPath = aliasPathOf(node, family);
          const taken = new Set(family.map((n) => n.namespace));
          let base = parentPath !== undefined ? `${parentPath}::${external.alias}` : external.alias;
          for (let n = 2; taken.has(base); n++) base = `${parentPath !== undefined ? `${parentPath}::` : ''}${external.alias}#${n}`;
          const added = hostedNodes(sub.nodes, base, node.namespace, external.alias);
          for (const n of added) roots.add(rootKey(n.directory));
          family.splice(subtreeEnd(family, i), 0, ...added);
          problems.push(...sub.problems);
        }
      }
    }
    const nodes = family;
    // Step 12: for the bound project and each project member, in walk order.
    for (const node of family) {
      // Step 13: renew the locks of every root of the graph (skipped while none is held).
      devHistory.renewFamily(rootsOf(family));
      // Step 14: the git repository holding its root (none counts under a record placement).
      const repository = placed ? null : gitSource.repositoryRoot(node.directory);
      // Step 15: anything about it that cannot be checkpointed or reset here?
      if (repository !== null) refusals.push(`${describeNode(node, nodes)} lies in the git repository ${repository}: ${GIT_WAY}`);
      if (placed && node.parent !== undefined && node.mountAlias !== undefined && storedByPath(node, nodes)) {
        refusals.push(`${describeNode(node, nodes)} is a \`../\` member, which a hosting server neither reads nor writes (its family reaches another root only by a \`hosted:\` source): checkpoint or reset it where it lives, or declare it as a hosted record`);
      }
      for (const external of node.externals) {
        if (external.role !== 'member') continue;
        if (external.sourceKind === 'git') {
          refusals.push(`the member "${external.alias}" of ${describeNode(node, nodes)} is a git source, which cannot be written here: checkpoint or reset it where it lives`);
        } else if (external.sourceKind === 'hosted' && !placed) {
          refusals.push(`the member "${external.alias}" of ${describeNode(node, nodes)} is a hosted record, which cannot be written here: checkpoint or reset it on its instance`);
        } else if (external.sourceKind === 'path' && placed) {
          refusals.push(`the member "${external.alias}" of ${describeNode(node, nodes)} is a \`../\` member, which a hosting server neither reads nor writes (its family reaches another root only by a \`hosted:\` source): checkpoint or reset it where it lives, or declare it as a hosted record`);
        }
      }
      for (const part of node.parts) {
        if (part.storage !== 'contained') {
          refusals.push(`the part "${part.alias}" of ${describeNode(node, nodes)} is stored outside its project's root, which no archive holds: store it inside, or make it a project member`);
        }
      }
      const specsOutside = specsOutsideWai(node.directory);
      if (specsOutside !== undefined) {
        refusals.push(`${describeNode(node, nodes)} keeps its specs in ${specsOutside} (paths.specsDir), outside its .wai, which no checkpoint or released version holds and a reset would leave as they are: move them inside .wai to checkpoint, reset or promote it`);
      }
    }
    for (const problem of problems) {
      if (problem.kind === 'member-absent' || problem.kind === 'part-unavailable' || problem.kind === 'member-refused') {
        refusals.push(`a member cannot be opened: ${problem.detail}`);
      }
    }
    // Two projects of the family sharing an effective project id: a checkpoint records each by it and a reset matches by it.
    const byId = new Map<string, ProjectNode[]>();
    for (const node of family) byId.set(idOf(node), [...(byId.get(idOf(node)) ?? []), node]);
    for (const [id, sharing] of byId) {
      if (sharing.length < 2) continue;
      const named = sharing.map((n) => {
        const alias = aliasPathOf(n, nodes);
        return alias === undefined ? `this project (${id})` : `the member ${alias}`;
      });
      refusals.push(`${named.join(' and ')} share the project id "${id}", by which a checkpoint records each and a reset matches it: give each its own id`);
    }
    if (refusals.length > 0) {
      // Step 16: refuse naming each and its fix.
      throw new WaironError(`the family cannot be checkpointed or reset here: ${refusals.join('; ')}`);
    }
    // Step 17: authorized members given, and the family's members not exactly those?
    if (members !== undefined) {
      const declared = family.filter((n) => n.namespace !== '');
      const authorized = new Set(members);
      const outside = declared.filter((n) => !authorized.has(idOf(n)));
      const gone = [...authorized].filter((id) => !declared.some((n) => idOf(n) === id));
      if (outside.length > 0 || gone.length > 0) {
        // Step 18: refuse: the family changed since it was authorized (an id no longer declared is counted, never named).
        const parts = [
          ...(outside.length > 0 ? [`members outside the authorized set: ${outside.map((n) => aliasPathOf(n, nodes) ?? idOf(n)).join(', ')}`] : []),
          ...(gone.length > 0 ? [`${gone.length} authorized member(s) no longer declared`] : []),
        ];
        throw new WaironError(`the family changed since it was authorized (${parts.join('; ')}): ask again`);
      }
    }
    // Step 19: the bound project's node, then each project member's in walk order.
    return family;
  },

  held(family) {
    // Step 1: the checkpoints the bound project's store holds.
    const checkpoints = checkpointStore.list();
    const digests: Record<string, string> = {};
    // Step 2: for each project of the family.
    for (const node of family) {
      // Step 3: renew the family's locks before this project's digest.
      devHistory.renewFamily(rootsOf(family));
      // Steps 4-5: its own root bound, digest its design set as it stands.
      digests[idOf(node)] = at(node.directory, () => designDigest());
    }
    // Step 6: whether any checkpoint holds every digest just read and no other project.
    return checkpoints.some((checkpoint) => holds(checkpoint, digests));
  },

  sources(request, family) {
    const nodes = family;
    const version = /^([^@]+)@(\d+)$/.exec(request.source);
    // Step 1: <stage>@<number> names a released version, any other text a checkpoint.
    if (version === null) {
      if (request.source.includes('@')) throw new WaironError(`"${request.source}" names neither a checkpoint nor a released version (<stage>@<number>)`);
      // Step 2: the checkpoints the bound project's store holds.
      const checkpoints = checkpointStore.list();
      const checkpoint = checkpoints.find((c) => c.name === request.source);
      // Step 3: no such checkpoint, or another family?
      if (checkpoint === undefined) {
        // Step 4: refuse naming the checkpoints there are.
        throw new WaironError(`no checkpoint is named "${request.source}"; ${checkpoints.length === 0 ? 'there are none (take one with `wairon checkpoint`)' : `there are: ${checkpoints.map((c) => c.name).join(', ')}`}`);
      }
      const familyIds = family.map(idOf);
      const recorded = checkpoint.projects.map((p) => p.projectId);
      const onlyFamily = familyIds.filter((id) => !recorded.includes(id));
      const onlyCheckpoint = recorded.filter((id) => !familyIds.includes(id));
      if (onlyFamily.length > 0 || onlyCheckpoint.length > 0) {
        throw new WaironError(`the checkpoint "${checkpoint.name}" holds another family than dev's (the family changed since it was taken): ${[
          ...onlyFamily.map((id) => `${id} is in dev's family only`),
          ...onlyCheckpoint.map((id) => `${id} is in the checkpoint only`),
        ].join('; ')}`);
      }
      const plan: ResetPlanEntry[] = [];
      // Step 5: for each project of the family, in walk order.
      for (const node of family) {
        // Step 6: renew the family's locks before this project's archive is read.
        devHistory.renewFamily(rootsOf(family));
        const project = checkpoint.projects.find((p) => p.projectId === idOf(node))!;
        // Step 7: the project's archive the checkpoint names (a file gone refuses naming it).
        const archive = checkpointStore.archive(checkpoint.name, project.archive);
        if (archive === null) {
          throw new WaironError(`the checkpoint "${checkpoint.name}" has lost ${project.archive}, the archive of ${project.projectId}: it cannot be reset to`);
        }
        const alias = aliasPathOf(node, nodes);
        plan.push({ projectId: idOf(node), ...(alias !== undefined ? { alias } : {}), directory: node.directory, depth: depthOf(node, nodes), from: checkpoint.name, archive });
      }
      // Step 8: each project with its root, its depth, the checkpoint's name and its archive.
      return plan;
    }
    const stage = version[1];
    const number = Number(version[2]);
    // Step 9 (version): the bound project's ladder.
    const ladder = stageLadder(projectConfigRepository.load() ?? {});
    if (stage === 'dev' || ladder[0]?.name === stage) throw new WaironError('dev holds no versions: reset to a checkpoint, or to a released version of a stage above dev');
    if (!ladder.some((s) => s.name === stage)) {
      throw new WaironError(`the ladder has no stage "${stage}" (it has ${ladder.map((s) => s.name).join(', ')})`);
    }
    const problems: string[] = [];
    const plan: ResetPlanEntry[] = [];
    const keys = new Map<string, ReleaseKey>();
    // Step 10: the bound project, then each project member in walk order (a parent's version read before its members').
    for (const node of family) {
      // Step 11: renew the family's locks before this project's version is read.
      devHistory.renewFamily(rootsOf(family));
      // Step 12: for a member, the key its parent's version records for its project id.
      let wanted: string | undefined;
      if (node.parent !== undefined) {
        const parentKey = keys.get(node.parent);
        if (parentKey === undefined) continue; // its parent has no version: named there
        wanted = parentKey.members?.[idOf(node)];
        if (wanted === undefined) {
          problems.push(`${describeNode(node, nodes)}: the parent's version records no release key for it (the family changed since that release: reset to a checkpoint, or promote from dev)`);
          continue;
        }
      }
      const found = at(node.directory, () => {
        // Step 13: the stage's record: its history of released versions.
        const record = stageStore.record(stage);
        // Step 14: the stage folder's versions: the bound project's by its number, a member's newest with the recorded key.
        const versions = stageStore.versions(stage);
        const chosen = wanted === undefined
          ? versions.find((v) => v.number === number)
          : [...versions].reverse().find((v) => releaseKeyId(v.key) === wanted);
        if (chosen === undefined) {
          const held = versions.map((v) => v.number).join(', ') || 'none';
          return { problem: wanted === undefined
            ? `${describeNode(node, nodes)}: the stage ${stage}'s folder holds no version ${number} (it holds ${held}); put a pruned version back with \`wairon stage import\``
            : `${describeNode(node, nodes)}: the stage ${stage}'s folder holds no version with the release key its parent's version records (it holds ${held}); put it back with \`wairon stage import\`` };
        }
        // Step 15: that version's archive.
        const archive = stageStore.archive(stage, chosen.number);
        if (archive === null) return { problem: `${describeNode(node, nodes)}: the stage ${stage}'s folder has lost the archive of version ${chosen.number}; put it back with \`wairon stage import\`` };
        if (record === null || !released(record, chosen.number, chosen.key, archiveDigestOf(archive), recordDigestOf(chosen))) {
          return { problem: `${describeNode(node, nodes)}: version ${chosen.number} in the stage ${stage}'s folder is not the version the stage released (its record, key or archive differs from the stage's history)` };
        }
        return { version: chosen, archive };
      });
      if ('problem' in found) {
        problems.push(found.problem!);
        continue;
      }
      keys.set(node.namespace, found.version.key);
      // A recorded project id no member of this project declares: the family changed since that release.
      const children = family.filter((n) => n.parent === node.namespace).map(idOf);
      for (const recordedId of Object.keys(found.version.key.members ?? {})) {
        if (!children.includes(recordedId)) {
          problems.push(`${describeNode(node, nodes)}: its version ${found.version.number} records the member project "${recordedId}", which it no longer declares (the family changed since that release: reset to a checkpoint, or promote from dev)`);
        }
      }
      const alias = aliasPathOf(node, nodes);
      plan.push({
        projectId: idOf(node), ...(alias !== undefined ? { alias } : {}), directory: node.directory, depth: depthOf(node, nodes),
        from: `${stage}@${found.version.number}`, key: found.version.key, archive: found.archive!,
      });
    }
    // Step 16: any project without its released version?
    if (problems.length > 0) {
      // Step 17: refuse naming each project and why.
      throw new WaironError(`no such released version for this family (${request.source}): ${problems.join('; ')}`);
    }
    // Step 18: each project with its root, its depth, <stage>@<its number>, its release key and its archive.
    return plan;
  },

  stage(entry) {
    // Step 1: dev's configuration as it stands.
    const dev = projectConfigRepository.load();
    // Step 2: stage the source's archive inside the root: replaceExisting, approval records kept, executable entries refused.
    const staged = stageSpecTree(entry.archive, { replaceExisting: true, refuseExecutableEntries: true, destDir: entry.directory });
    // Step 3: bind the staged root (laid out as the project root), restoring the binding afterwards.
    return at(staged.stagingDir, () => {
      // Step 4: the source's configuration in the staged copy.
      const source = projectConfigRepository.load();
      // Step 5: the source's inputs lock in the staged copy: the aliases it pins.
      const lock = externalsRepository.readLock();
      // Step 6: judge it against dev's configuration, with the aliases the source uses.
      const problems = dev === null || source === null
        ? [dev === null ? 'dev has no project configuration' : 'the source holds no project configuration']
        : resetProblems(dev, source, [...Object.keys(lock?.externals ?? {}), ...declaredMembers(source).map((m) => m.alias)]);
      // Step 7: refused?
      if (problems.length > 0) {
        // Step 8: the staging with its problems (the caller throws it away).
        return { entry, staged, problems };
      }
      // Step 9: the staged project.yaml written as dev's configuration with the source's policy fields.
      projectConfigRepository.overwrite(withPolicyOf(dev!, source!));
      // Step 10: the staging, no problems.
      return { entry, staged, problems: [] };
    });
  },

  discard(stagings) {
    const left: string[] = [];
    // Step 1: for each staging not committed.
    for (const staging of stagings.filter((s) => s.committed === undefined)) {
      try {
        // Step 2: renew the family's locks before this staging is thrown away.
        devHistory.renewFamily(stagingRoots(stagings));
        // Steps 3-4: its project's own root bound, remove its staging directory, best effort.
        const gone = at(staging.entry.directory, () => discardStagedSpecTree(staging.staged));
        if (!gone) left.push(staging.staged.stagingDir);
      } catch {
        left.push(staging.staged.stagingDir);
      }
    }
    // Step 5: each staging directory left behind.
    return left;
  },

  undo(stagings) {
    const left: string[] = [];
    // Step 1: for each committed staging, the last committed first.
    for (const staging of [...stagings].reverse()) {
      if (staging.committed === undefined) continue;
      try {
        // Step 2: renew the family's locks before this project is put back.
        devHistory.renewFamily(stagingRoots(stagings));
        // Steps 3-4: its project's own root bound, put its design back from its commit's backup.
        left.push(...at(staging.entry.directory, () => restoreStagedDesign(staging.staged, staging.committed!)));
      } catch (err) {
        left.push(`${staging.entry.directory} (${(err as Error).message})`);
      }
    }
    // Step 5: each path left behind.
    return left;
  },

  lockFamily(family) {
    // Step 1: one stable order, by root directory.
    const ordered = [...family].sort((a, b) => (rootKey(a.directory) < rootKey(b.directory) ? -1 : rootKey(a.directory) > rootKey(b.directory) ? 1 : 0));
    const taken: ProjectNode[] = [];
    // Step 2: every lock is taken guarded: a failure releases the ones taken.
    try {
      // Step 3: for each project, in that order.
      for (const node of ordered) {
        // Step 4: renew the locks already held before waiting for the next one.
        devHistory.renewFamily(rootsOf(family));
        // Steps 5-6: its own root bound, take its spec-tree write lock (re-entered when held).
        at(node.directory, () => lockTree());
        taken.push(node);
      }
      // Step 7: every lock is held.
    } catch (failure) {
      // Step 8 (release): release the locks taken so far.
      devHistory.unlockFamily(taken);
      // Step 9: re-raise the failure as it was: nothing is held.
      throw failure;
    }
  },

  unlockFamily(family) {
    const ordered = [...family].sort((a, b) => (rootKey(a.directory) < rootKey(b.directory) ? -1 : rootKey(a.directory) > rootKey(b.directory) ? 1 : 0));
    // Step 1: for each project, the last locked first.
    for (const node of ordered.reverse()) {
      // Step 2: renew the locks still held before this one is released.
      devHistory.renewFamily(rootsOf(family));
      try {
        // Steps 3-4: its own root bound, release its spec-tree write lock (one not held is skipped).
        at(node.directory, () => unlockTree());
      } catch (err) {
        logger.warn(`dev history: the spec-tree write lock of ${node.directory} could not be released: ${(err as Error).message}`);
      }
    }
    // Step 5: released.
  },

  prepare(request, family, held) {
    const nodes = family;
    // Step 1: changes no checkpoint holds, no discard, and not a dry run?
    if (!held && !request.discard && !request.dryRun) {
      // Step 2: refuse, writing nothing (a dry run is never refused for it: its answer's discarded says the reset would drop them).
      throw new WaironError(`dev holds changes no checkpoint holds (${family.map((n) => describeNode(n, nodes)).join(', ')} as it stands is held by no one checkpoint): take a checkpoint first (\`wairon checkpoint\`, sdd_checkpoint), or reset with discard to drop those changes`);
    }
    // Step 3: what each project is reset to (its refusals stand).
    const plan = devHistory.sources(request, family);
    const stagings: ResetStaging[] = [];
    try {
      // Step 4: for each project, in walk order.
      for (const entry of plan) {
        // Step 5: renew the family's locks before this project's staging.
        devHistory.renewFamily(rootsOf(family));
        // Steps 6-7: its own root bound, stage its source in its root and judge it.
        stagings.push(at(entry.directory, () => devHistory.stage(entry)));
      }
    } catch (failure) {
      // A staging that failed leaves the ones staged before it to throw away.
      devHistory.discard(stagings);
      throw failure;
    }
    // Step 8: any project refused?
    const refused = stagings.filter((s) => s.problems.length > 0);
    if (refused.length > 0) {
      // Step 9: throw every staging away.
      devHistory.discard(stagings);
      // Step 10: refuse, writing nothing, naming each project and each of its problems.
      throw new WaironError(`the reset is refused, nothing was written: ${refused.map((s) => `${s.entry.alias === undefined ? `this project (${s.entry.projectId})` : `the member ${s.entry.alias} (${s.entry.projectId})`}: ${s.problems.join('; ')}`).join(' | ')}`);
    }
    // Step 11: the stagings.
    return stagings;
  },

  apply(request, stagings, discarded) {
    const projects = stagings.map(projectReset);
    // Step 1: a dry run?
    if (request.dryRun) {
      let answered: ProjectReset[];
      try {
        // Steps 2-5: for each staging, what the reset would change in its project's design.
        answered = stagings.map((staging, i) => ({ ...projects[i]!, changes: stagingChanges(staging) }));
      } finally {
        // Step 6: throw every staging away (a failed comparison included).
        devHistory.discard(stagings);
      }
      // Step 7: what each project would be reset to and what it would change, wrote false.
      return { source: request.source, projects: answered, discarded, wrote: false };
    }
    let current: ResetStaging | undefined;
    // Step 4: the swaps run guarded: a failure puts back every project already swapped.
    try {
      // Step 5: the members by their depth, deepest first, the bound project last.
      const order = [...stagings].sort((a, b) => b.entry.depth - a.entry.depth);
      for (const staging of order) {
        current = staging;
        // Step 6: renew the family's locks before this project's swap.
        devHistory.renewFamily(stagingRoots(stagings));
        // Steps 7-8: its own root bound, swap its design set in and count it as committed.
        staging.committed = at(staging.entry.directory, () => commitStagedDesign(staging.staged));
      }
    } catch (failure) {
      // Step 13 (undo): put back every project already swapped, the last first.
      const notRestored = devHistory.undo(stagings);
      // Step 14: throw away every staging not committed.
      const notDiscarded = devHistory.discard(stagings);
      // Step 15: raise naming the project, its cause and every path left behind.
      const cause = failure instanceof CommitFailure ? failure.cause : failure;
      const left = [...(failure instanceof CommitFailure ? failure.leftovers : []), ...notRestored, ...notDiscarded];
      const who = current === undefined ? 'a project' : current.entry.alias === undefined ? `this project (${current.entry.projectId})` : `the member ${current.entry.alias} (${current.entry.projectId})`;
      throw new WaironError(`the reset failed while swapping ${who}: ${(cause as Error)?.message ?? String(cause)}. ${left.length === 0 ? 'Every project was put back: dev is as it was.' : `Left behind: ${left.join(', ')}`}`);
    }
    const at_ = new Date().toISOString();
    // Step 13: for each project reset.
    stagings.forEach((staging, i) => {
      // Step 14: renew the family's locks before this project's log entry.
      devHistory.renewFamily(stagingRoots(stagings));
      // Step 15: the approval the lock record that came back gives the design restored, read, never assumed.
      projects[i] = { ...projects[i]!, approval: at(staging.entry.directory, () => restoredApproval(staging.entry.directory, request.identity)) };
      // Step 16: a reset entry at the project's own root (best effort).
      at(staging.entry.directory, () => devHistory.log({
        kind: 'reset', at: at_, by: request.by, ...(request.via !== undefined ? { via: request.via } : {}),
        source: staging.entry.from, discarded,
      }));
    });
    // Step 17: what each project was reset to and the approval it holds now, wrote true, with the one
    // wording of that approval every client prints.
    const written: ResetOutcome = { source: request.source, projects, discarded, wrote: true };
    return { ...written, approvalLines: resetApprovalLines(written) };
  },

  renewFamily(roots) {
    // Step 1: for each root given.
    for (const root of roots) {
      try {
        // Steps 2-3: the root bound, renew its spec-tree write lock (one not held is skipped).
        at(root, () => touchTree());
      } catch (err) {
        logger.warn(`dev history: the spec-tree write lock of ${root} could not be renewed: ${(err as Error).message}`);
      }
    }
    // Step 4: renewed.
  },
};

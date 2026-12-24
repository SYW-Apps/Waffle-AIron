import { getHostedLookup, runWithProjectBinding, runWithProjectRoot, type HostedRecordLookup } from '../utils/fs.js';
import type { Checkpoint, CheckpointRequest, CheckpointTaken, ResetOutcome, ResetRequest } from '../models/history.js';
import { existingProjectRoot, projectRepositoryScope } from './projects.js';
import * as hostCore from './adapters/core.js';
import { computeApprovalId } from './adapters/validator.js';
import * as hostedPromotion from './hosted-promotion.js';
// The module's own lockFamily verb, called by name inside take and reset.
import * as hostedDevHistory from './hosted-dev-history.js';
import type { HostConfig, HostedStageMember } from './types.js';

// ---------------------------------------------------------------------------
// Hosted Dev History (sdd_host) — src/server/hosted-dev-history.ts
//
// The hosted dev history workflow behind every authorized caller: a hosted
// project's checkpoints live in its record's own checkpoint folder (<data
// directory>/checkpoints/<record id>/), outside the project's tree and its git
// repository, where the hosting server's record placement puts it. Takes,
// lists and removes checkpoints and resets dev through the core's dev history
// (the one path the CLI's git-less `wairon checkpoint` and `wairon reset`
// take), with the project's own root bound. A checkpoint and a reset cover the
// project's whole family subtree: they hold the tree write locks of the project
// and of every member record the caller authorized, taken in record-id order
// through hosted_promotion.hold (as a promotion takes them, so the two never
// deadlock) and all released on success and on failure; the family is read
// again under the locks and refused when it changed; the core re-enters the
// same locks, renews them while it works and refuses a family that differs
// from the authorized members' project ids. A removal holds the project's own
// tree write lock. Nothing awaits while a lock is held. Pre-authorized: the
// project lifecycle authenticates and authorizes first.
// ---------------------------------------------------------------------------

/**
 * The project's own root: its repository scope resolved, then its own root
 * within that scope (repositoryScope, then existingRoot); a record that has
 * none refuses ("Unknown project"). The record placement places its checkpoint store.
 */
function ownRoot(cfg: HostConfig, projectId: string): string {
  // repositoryScope.
  const scope = projectRepositoryScope(cfg.dataDir, projectId);
  // existingRoot, within that scope.
  const root = scope ? existingProjectRoot(cfg.dataDir, projectId) : null;
  if (!root) throw new Error(`Unknown project "${projectId}".`);
  return root;
}

/**
 * Run `fn` with the project's own root bound. A `hosted:` member of the family
 * is opened through the request's record lookup, or, with none bound (a caller
 * outside a hosted request), through one over the records the action covers
 * alone (the project and its authorized members), as a promotion opens them.
 */
function bound<T>(cfg: HostConfig, root: string, covered: string[], fn: () => T): T {
  if (getHostedLookup() !== null) return runWithProjectRoot(root, fn);
  const allowed = new Set(covered);
  const lookup: HostedRecordLookup = (id) => {
    if (!allowed.has(id)) return null;
    try {
      return ownRoot(cfg, id);
    } catch {
      return null;
    }
  };
  return runWithProjectBinding(root, { topRoot: root, parentReach: true, hostedLookup: lookup }, fn);
}

/** The members as one comparable key: each record with its alias, project id and parent. */
function memberKeys(list: HostedStageMember[]): string {
  return JSON.stringify(list.map((m) => [m.recordId, m.alias, m.projectId, m.parentRecordId ?? '']).map((k) => JSON.stringify(k)).sort());
}

/** The records a checkpoint or a reset locks: the project's and each authorized member's, in record-id order. */
function recordOrder(projectId: string, members: HostedStageMember[]): string[] {
  return [...new Set([projectId, ...members.map((m) => m.recordId)])].sort();
}

/**
 * hosted_dev_history.take — take a checkpoint of the project's dev and of
 * every member of its family subtree into the project's own checkpoint store,
 * holding the family's tree write locks; the request's members set to the
 * authorized members' project ids. Answers the CheckpointTaken.
 */
export function take(cfg: HostConfig, projectId: string, request: CheckpointRequest, members: HostedStageMember[]): CheckpointTaken {
  return bound(cfg, ownRoot(cfg, projectId), recordOrder(projectId, members), () => {
    // Step 1: the family's tree write locks, in record-id order, the family read again under them.
    const locked = hostedDevHistory.lockFamily(cfg, projectId, members);
    let taken: CheckpointTaken;
    // Step 2: the checkpoint runs holding the locks.
    try {
      // Step 3: through the core's dev history, the request's members set to the authorized members' project ids.
      taken = hostCore.takeCheckpoint({ ...request, members: members.map((m) => m.projectId) });
    } catch (e) {
      // Steps 6-7: a failure releases every lock taken, the last first, and is re-raised as it was.
      hostedPromotion.release(cfg, locked, projectId);
      throw e;
    }
    // Step 4: every lock released, the last first.
    hostedPromotion.release(cfg, locked, projectId);
    // Step 5.
    return taken;
  });
}

/**
 * hosted_dev_history.checkpoints — the project's checkpoints, newest first,
 * read from its checkpoint store. A read: no lock.
 */
export function checkpoints(cfg: HostConfig, projectId: string): Checkpoint[] {
  // Steps 1-2: its repository scope, and its own root within it (none refuses).
  const root = ownRoot(cfg, projectId);
  // Steps 3-4.
  return runWithProjectRoot(root, () => hostCore.listCheckpoints());
}

/**
 * hosted_dev_history.remove — remove one checkpoint from the project's
 * checkpoint store, holding the project's tree write lock; no such checkpoint
 * refuses, naming the ones there are. Answers the checkpoint removed.
 */
export function remove(cfg: HostConfig, projectId: string, name: string, by: string, via?: string): Checkpoint {
  // Steps 1-2: its repository scope, and its own root within it (none refuses before anything is locked).
  const root = ownRoot(cfg, projectId);
  return runWithProjectRoot(root, () => {
    // Step 3.
    hostCore.lockTree();
    let removed: Checkpoint;
    // Step 4.
    try {
      // Step 5.
      removed = hostCore.removeCheckpoint(name, by, via);
    } catch (e) {
      // Steps 8-9.
      hostCore.unlockTree();
      throw e;
    }
    // Step 6.
    hostCore.unlockTree();
    // Step 7.
    return removed;
  });
}

/**
 * hosted_dev_history.reset — reset the project's dev, and every member's of
 * its family subtree, to a checkpoint or a released version, all or nothing,
 * holding the family's tree write locks; the request's members set to the
 * authorized members' project ids. Every refusal of the core's reset stands.
 * Answers the ResetOutcome.
 */
export function reset(cfg: HostConfig, projectId: string, request: Omit<ResetRequest, 'identity'>, members: HostedStageMember[]): ResetOutcome {
  return bound(cfg, ownRoot(cfg, projectId), recordOrder(projectId, members), () => {
    // Step 1: the family's tree write locks, in record-id order, the family read again under them.
    const locked = hostedDevHistory.lockFamily(cfg, projectId, members);
    let outcome: ResetOutcome;
    // Step 2: the reset runs holding the locks.
    try {
      // Step 3: through the core's dev history, every project of the family written or none.
      // Steps 3-4: the validator's approval identity handed over: a written reset judges each restored record as lock-check does.
      outcome = hostCore.resetDev({ ...request, members: members.map((m) => m.projectId), identity: computeApprovalId });
    } catch (e) {
      // Steps 6-7: a failure releases every lock taken, the last first, and is re-raised as it was.
      hostedPromotion.release(cfg, locked, projectId);
      throw e;
    }
    // Step 4: every lock released, the last first.
    hostedPromotion.release(cfg, locked, projectId);
    // Step 5.
    return outcome;
  });
}

/**
 * hosted_dev_history.lockFamily — take the tree write locks a checkpoint or a
 * reset holds (the project's and each authorized member record's, in
 * record-id order, through hosted_promotion.hold), then read the family
 * subtree again holding them and refuse when it differs from the authorized
 * members. A failure releases every lock held before it is re-raised. Answers
 * the record ids locked, in the order taken.
 */
export function lockFamily(cfg: HostConfig, projectId: string, members: HostedStageMember[]): string[] {
  // Steps 1-2: its repository scope, and its own root within it (none refuses before anything is locked).
  ownRoot(cfg, projectId);
  // Step 3: this project's record and each authorized member's, by record id.
  const order = recordOrder(projectId, members);
  // Step 4: their tree write locks, in that order, all or none.
  hostedPromotion.hold(cfg, order, projectId);
  // Step 5: holding them, everything runs guarded.
  try {
    // Step 6: the family subtree read again, holding the locks.
    const now = hostedPromotion.members(cfg, projectId);
    // Steps 7-8: refused when it changed since it was authorized.
    if (memberKeys(now) !== memberKeys(members)) {
      throw new Error('the family changed since the action was authorized, so a member nobody authorized could be covered: ask again');
    }
  } catch (e) {
    // Steps 10-11: a failure releases every lock held, the last first, and is re-raised as it was.
    hostedPromotion.release(cfg, order, projectId);
    throw e;
  }
  // Step 9: the record ids locked, in the order taken.
  return order;
}

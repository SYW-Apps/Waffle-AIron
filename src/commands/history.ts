import { logger } from '../utils/logger.js';
import { assertProjectInitialized } from '../config/paths.js';
import { getProjectRoot } from '../utils/fs.js';
import { computeApprovalId } from './validate.js';
import { resolveTarget, checkpointAttached, checkpointsAttached, removeCheckpointAttached, resetAttached } from './remote.js';
import { localApprover, takeCheckpoint, listCheckpoints, removeCheckpoint, resetDev } from './adapters/core.js';
import { specChangeLines, type Checkpoint, type ResetOutcome } from '../models/history.js';

// ---------------------------------------------------------------------------
// `wairon checkpoint [name] [--keep] | list | remove <name>` and
// `wairon reset <checkpoint | stage@version> [--discard] [--dry-run]`
// (cli_runner_impl runCheckpoint, runCheckpointList, runCheckpointRemove,
// runReset).
//
// Dev's history where no git holds it: a git-less project's checkpoints live
// in .wai/.local/checkpoints/, and a reset replaces dev's design (for a family
// root every project member's too) with a checkpoint's or a released
// version's. With git each refuses, naming git's way. An ATTACHED checkout acts
// on its hosted project on the instance (remote_orchestrator). Every refusal is a
// WaironError, so the portal prints it as one line with exit 1.
// ---------------------------------------------------------------------------

/** checkpoint_options — the flags of `wairon checkpoint [name]`. */
export interface CheckpointOptions {
  /** --keep: keep it until removed, outside the cap. */
  keep?: boolean;
  /** --via: the agent running it (sdd_checkpoint passes it). */
  via?: string;
}

/** reset_options — the flags of `wairon reset <source>`. */
export interface ResetOptions {
  /** --discard: reset even when dev holds changes no checkpoint holds. */
  discard?: boolean;
  /** --dry-run: judge and answer the reset, write nothing. */
  dryRun?: boolean;
  /** --via: the agent running it (sdd_reset_dev passes it). */
  via?: string;
}

/** One checkpoint as the list prints it: name, when, by whom, kept, its projects. */
function describeCheckpoint(checkpoint: Checkpoint): string {
  const via = checkpoint.via !== undefined ? ` via ${checkpoint.via}` : '';
  const kept = checkpoint.kept ? ' [kept]' : '';
  const projects = checkpoint.projects.map((p) => (p.alias !== undefined ? `${p.alias} (${p.projectId})` : p.projectId)).join(', ');
  return `${checkpoint.name}${kept} — taken ${checkpoint.takenAt} by ${checkpoint.takenBy}${via}; holds ${projects}`;
}

/**
 * cli_runner.runCheckpoint — take a checkpoint of dev's design, for a family
 * root its project members' too. Without a name the default is the UTC time.
 * With git it refuses: a checkpoint is a commit. Prints the checkpoint and the
 * unkept checkpoints the cap dropped.
 */
export async function runCheckpoint(name?: string, keep?: boolean, via?: string): Promise<void> {
  // Step 1: is this checkout ATTACHED to a hosted project?
  const target = resolveTarget(getProjectRoot(), {});
  // Step 2: attached?
  if (target) {
    // Steps 3-4: taken on the instance (a refusal rises as the instance worded it).
    console.log(await checkpointAttached(target, name, keep === true, via));
    return;
  }
  assertProjectInitialized();
  // Step 5: who takes it: the git author identity, else user@host.
  const by = localApprover().id;
  // Step 6: take the checkpoint (with git it refuses, naming that a checkpoint is a commit).
  const taken = takeCheckpoint({
    ...(name !== undefined ? { name } : {}),
    keep: keep === true,
    by,
    ...(via !== undefined ? { via } : {}),
  });
  // Step 7: the checkpoint, the projects it holds and the names the cap dropped.
  logger.success(`Took checkpoint ${taken.checkpoint.name}${taken.checkpoint.kept ? ' (kept until removed)' : ''}, by ${by}${via !== undefined ? ` via ${via}` : ''}.`);
  for (const project of taken.checkpoint.projects) {
    console.log(`  ${project.alias !== undefined ? `${project.alias} (${project.projectId})` : project.projectId}: ${project.designDigest}`);
  }
  if (taken.dropped.length > 0) logger.info(`The cap removed the oldest unkept checkpoint(s): ${taken.dropped.join(', ')}.`);
}

/**
 * cli_runner.runCheckpointList — every checkpoint, newest first, with when, by
 * whom, whether kept, and the projects it holds. Reads only.
 */
export async function runCheckpointList(): Promise<void> {
  // Step 1: is this checkout ATTACHED to a hosted project?
  const target = resolveTarget(getProjectRoot(), {});
  // Step 2: attached?
  if (target) {
    // Steps 3-4: listed on the instance.
    console.log(await checkpointsAttached(target));
    return;
  }
  assertProjectInitialized();
  // Step 5: read the checkpoints.
  const checkpoints = listCheckpoints();
  // Step 6: each, newest first; or that there are none.
  if (checkpoints.length === 0) {
    logger.info('No checkpoints. Take one with `wairon checkpoint [name]`.');
    return;
  }
  for (const checkpoint of checkpoints) console.log(describeCheckpoint(checkpoint));
}

/** cli_runner.runCheckpointRemove — remove one checkpoint, kept or not. */
export async function runCheckpointRemove(name: string, via?: string): Promise<void> {
  // Step 1: is this checkout ATTACHED to a hosted project?
  const target = resolveTarget(getProjectRoot(), {});
  // Step 2: attached?
  if (target) {
    // Steps 3-4: removed on the instance (a refusal rises as the instance worded it).
    console.log(await removeCheckpointAttached(target, name, via));
    return;
  }
  assertProjectInitialized();
  // Step 5: who removes it: the git author identity, else user@host.
  const by = localApprover().id;
  // Step 6: remove it (no such checkpoint refuses, naming the ones there are).
  const removed = removeCheckpoint(name, by, via);
  // Step 7: the checkpoint removed.
  logger.success(`Removed checkpoint ${removed.name}${removed.kept ? ' (it was kept)' : ''}.`);
}

/** What a reset printed: each project and what it was (or would be) reset to. */
function printReset(outcome: ResetOutcome): void {
  if (outcome.wrote) logger.success(`Reset dev to ${outcome.source}.`);
  else logger.info(`Dry run: dev would be reset to ${outcome.source}. Nothing was written.`);
  for (const project of outcome.projects) {
    const who = project.alias !== undefined ? `${project.alias} (${project.projectId})` : project.projectId;
    const approval = project.approval !== undefined ? ` — approval ${project.approval}` : '';
    console.log(`  ${who}: ${project.from}${project.key !== undefined ? ` (release key ${project.key.slice(0, 12)})` : ''}${approval}`);
    // A dry run: what the reset would change in its design (+ added, ~ changed, - removed, > moved).
    if (project.changes !== undefined) for (const line of specChangeLines(project.changes)) console.log(line);
  }
  if (outcome.discarded) {
    logger.warn(outcome.wrote
      ? 'Dev held changes no checkpoint held: they were discarded (--discard).'
      : 'Dev holds changes no checkpoint holds: the reset would discard them (--discard).');
  }
  if (outcome.wrote) for (const line of restoredApprovalLines(outcome)) (line.owed ? logger.warn : logger.info)(line.text);
}

/** What a written reset says of each project's approval, as the lock record that came back reads now. */
function restoredApprovalLines(outcome: ResetOutcome): { text: string; owed: boolean }[] {
  const who = (p: ResetOutcome['projects'][number]): string => (p.alias !== undefined ? `${p.alias} (${p.projectId})` : p.projectId);
  const absent = outcome.projects.filter((p) => p.approval === 'absent');
  const stale = outcome.projects.filter((p) => p.approval === 'stale');
  const lines: { text: string; owed: boolean }[] = [];
  if (absent.length > 0) lines.push({ owed: true, text: `Never approved: ${absent.map(who).join(', ')} came back with no lock record. Approve and lock the design before code follows it.` });
  if (stale.length > 0) lines.push({ owed: true, text: `A new approval is owed: the lock record that came back with ${stale.map(who).join(', ')} certifies another approval identity than the one restored: the design or the policy (rule tuning, composition, network, pack selections) moved after it.` });
  if (lines.length === 0) lines.push({ owed: false, text: 'The lock record came back with the design and certifies its approval identity, design and policy: no new approval is owed.' });
  return lines;
}

/**
 * cli_runner.runReset — replace dev's design, for a family root its project
 * members' too, with a checkpoint's or a released version's. Refused while dev
 * holds changes no checkpoint holds unless --discard, and wherever the reset
 * refuses, naming the fix; with git it refuses naming the hotfix-branch flow.
 */
export async function runReset(source: string, discard?: boolean, dryRun?: boolean, via?: string): Promise<void> {
  // Step 1: is this checkout ATTACHED to a hosted project?
  const target = resolveTarget(getProjectRoot(), {});
  // Step 2: attached?
  if (target) {
    // Steps 3-4: reset on the instance; a refusal is never printed as a reset (it rises, exit non-zero).
    console.log(await resetAttached(target, source, discard === true, dryRun === true, via));
    return;
  }
  assertProjectInitialized();
  // Step 5: who resets: the git author identity, else user@host.
  const by = localApprover().id;
  // Steps 6-7: reset dev (every refusal names its fix and exits non-zero), the validator's
  // approval identity handed over so a written reset judges each restored record as lock-check does.
  const outcome = resetDev({
    source,
    discard: discard === true,
    dryRun: dryRun === true,
    by,
    identity: computeApprovalId,
    ...(via !== undefined ? { via } : {}),
  });
  // Step 7: what each project was, or would be, reset to.
  printReset(outcome);
}

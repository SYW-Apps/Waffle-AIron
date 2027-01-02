import { z } from 'zod';
import type { ReleaseKey } from './stages.js';
import type { StagedSpecTree } from '../core/staged-tree.js';
import type { TreeImportResult } from '../core/treetransfer.js';
import type { StateId } from '../core/statehash.js';

// ---------------------------------------------------------------------------
// history — dev's history where no git holds it (sdd_core)
//
// The value objects of dev history: a Checkpoint (a named copy of dev's design,
// one CheckpointProject per project of its family) and what taking one asks
// and answers (CheckpointRequest, CheckpointTaken, CheckpointAction,
// CheckpointAnswer); a reset of dev (ResetRequest, ResetOutcome, ProjectReset,
// and the workflow's own ResetPlanEntry and ResetStaging); and one line of a
// git-less local project's history log (HistoryEntry, HistoryEntryKind).
// ---------------------------------------------------------------------------

/** checkpoint_project — one project's design as a checkpoint holds it. */
export const CheckpointProjectSchema = z.object({
  /** The project's effective id. */
  projectId: z.string(),
  /** Its alias path from the checkpoint's project (a::b); absent for the checkpoint's own project. */
  alias: z.string().optional(),
  /** The digest of its design set when the checkpoint was taken (tree_transfer_orchestrator.designDigest). */
  designDigest: z.string(),
  /** The file in the checkpoint's folder holding its design archive (<position>.waitree). */
  archive: z.string(),
});
export type CheckpointProject = z.infer<typeof CheckpointProjectSchema>;

/** checkpoint — a named copy of dev's design to reset to (checkpoint.yaml in its folder). */
export const CheckpointSchema = z.object({
  /** Its name, unique in the store (the checkpoint name grammar). */
  name: z.string(),
  /** Taken with keep: it stays until removed and never counts toward the cap. */
  kept: z.boolean(),
  /** When it was taken (ISO 8601). */
  takenAt: z.string(),
  /** Who took it (git author, else user@host; on a hosting server the authenticated subject). */
  takenBy: z.string(),
  /** The agent that took it, when one did. */
  via: z.string().optional(),
  /** Every project it holds, its own first, then the family's project members in walk order. */
  projects: z.array(CheckpointProjectSchema),
});
/**
 * checkpoint — as an answer carries it: in a hosted answer only, never stored,
 * how many member entries were left out of projects because the caller may not
 * read their record (absent when none was).
 */
export type Checkpoint = z.infer<typeof CheckpointSchema> & { hiddenProjects?: number };

/**
 * checkpoint.holds — whether this checkpoint holds the family's design exactly
 * as it stands: it records one project for each project id given and no other,
 * each with the digest given.
 */
export function holds(checkpoint: Checkpoint, digests: Record<string, string>): boolean {
  const ids = Object.keys(digests);
  if (checkpoint.projects.length !== ids.length) return false;
  const recorded = new Map(checkpoint.projects.map((p) => [p.projectId, p.designDigest]));
  if (recorded.size !== checkpoint.projects.length) return false;
  return ids.every((id) => recorded.has(id) && recorded.get(id) === digests[id]);
}

/** checkpoint_request — a request to take a checkpoint of dev's design. */
export interface CheckpointRequest {
  /** The name asked; absent, the default (the UTC time it is taken). */
  name?: string;
  /** Keep it until removed, outside the cap. */
  keep: boolean;
  /** Who takes it. */
  by: string;
  /** The agent taking it, when one does. */
  via?: string;
  /** On a hosting server: the project ids of the family's members the caller was authorized for. */
  members?: string[];
}

/** checkpoint_taken — the checkpoint written, and the unkept checkpoints the cap removed. */
export interface CheckpointTaken {
  checkpoint: Checkpoint;
  /** The names of the unkept checkpoints removed beyond history.checkpoints, oldest first. */
  dropped: string[];
}

/** checkpoint_action — what one sdd_checkpoint call does. */
export type CheckpointAction = 'take' | 'list' | 'remove';

/** checkpoint_answer — the answer of one sdd_checkpoint call: what the action did. */
export interface CheckpointAnswer {
  action: CheckpointAction;
  taken?: CheckpointTaken;
  checkpoints?: Checkpoint[];
  removed?: Checkpoint;
}

/** history_entry_kind — what one entry of a git-less local project's history log records. */
export const HistoryEntryKindSchema = z.enum(['lock', 'checkpoint_taken', 'checkpoint_removed', 'reset']);
export type HistoryEntryKind = z.infer<typeof HistoryEntryKindSchema>;

/** history_entry — one line of .wai/.local/history.jsonl. */
export const HistoryEntrySchema = z.object({
  kind: HistoryEntryKindSchema,
  /** When (ISO 8601). */
  at: z.string(),
  /** Who: the lock's approver, or the identity that took, removed or reset. */
  by: z.string(),
  /** The agent that ran it, when one did. */
  via: z.string().optional(),
  /** lock: the approval identity the lock record certifies. */
  stateId: z.string().optional(),
  /** checkpoint_taken and checkpoint_removed: the checkpoint's name. */
  checkpoint: z.string().optional(),
  /** checkpoint_taken: the unkept checkpoints the cap removed. */
  dropped: z.array(z.string()).optional(),
  /** reset: what dev was reset to, a checkpoint's name or <stage>@<number>. */
  source: z.string().optional(),
  /** reset: whether dev held changes no checkpoint holds that the reset discarded. */
  discarded: z.boolean().optional(),
});
export type HistoryEntry = z.infer<typeof HistoryEntrySchema>;

/** reset_request — a request to replace dev's design with a checkpoint's or a released version's. */
export interface ResetRequest {
  /** What to reset to: <stage>@<number> names a released version, any other text a checkpoint. */
  source: string;
  /** Reset even when dev holds changes no checkpoint holds, discarding them. */
  discard: boolean;
  /** Judge and answer the reset, writing nothing. */
  dryRun: boolean;
  /** Who resets. */
  by: string;
  /** The agent resetting, when one does. */
  via?: string;
  /** On a hosting server: the project ids of the family's members the caller was authorized for. */
  members?: string[];
  /**
   * approval_identity_reader — the approval identity (design and policy) of the project bound
   * when called: the caller's validator computeApprovalId. A written reset judges each restored
   * lock record against it, as lock-check does.
   */
  identity: ApprovalIdentityReader;
}

/**
 * approval_identity_reader — the approval identity (design and policy) of the project bound when
 * it is called, as the validator computes it: the caller hands its validator's computeApprovalId.
 */
export type ApprovalIdentityReader = () => StateId;

/** project_reset — one project of a reset. */
/**
 * restored_approval — what a written reset left of a project's approval, read from the
 * lock record that came back with its design: current (it certifies the design restored),
 * absent (none came back) or stale (it certifies an earlier design).
 */
export type RestoredApproval = 'current' | 'absent' | 'stale';

export interface ProjectReset {
  projectId: string;
  /** Its alias path from the reset project; absent for the reset project itself. */
  alias?: string;
  /** What its design is reset to: the checkpoint's name, or <stage>@<number> of its own version. */
  from: string;
  /** The release key id of the version it is reset to; absent for a checkpoint. */
  key?: string;
  /** Dry run only: what the reset would change in its design, dev as the baseline. */
  changes?: SpecChanges;
  /** Once written: whether the lock record that came back certifies the design restored. */
  approval?: RestoredApproval;
}

/**
 * spec_changes — what replacing one design with another would change, compared
 * by the approval keys of their spec files and nothing else (no history is read).
 */
export interface SpecChanges {
  /** Spec paths the replacement holds and the current design does not. */
  added: string[];
  /** Spec paths both hold with a different design digest. */
  changed: string[];
  /** Spec paths the current design holds and the replacement does not. */
  removed: string[];
  /** `<current path> -> <new path>`, with ` (changed)` when its digest differs too; in neither added nor removed. */
  moved: string[];
}

/** One spec file as the comparison reads it: its kind, its id and its design digest. */
export interface ComparedSpec {
  kind: string;
  id: string;
  digest: string;
}

/**
 * The changes from the current design to its replacement, each by its approval
 * key: a key on one side only is added or removed, unless a spec of the same
 * kind and id sits at another key on the other side, which makes it moved.
 */
export function specChanges(current: Record<string, ComparedSpec>, replacement: Record<string, ComparedSpec>): SpecChanges {
  const changed: string[] = [];
  const onlyCurrent: string[] = [];
  for (const key of Object.keys(current).sort()) {
    const next = replacement[key];
    if (next === undefined) onlyCurrent.push(key);
    else if (next.digest !== current[key]!.digest) changed.push(key);
  }
  const onlyReplacement = Object.keys(replacement).filter((key) => current[key] === undefined).sort();
  // A spec of the same kind and id on each side, at another key: moved, never added and removed.
  const identity = (spec: ComparedSpec): string => `${spec.kind}\u0000${spec.id}`;
  const waiting = new Map<string, string[]>();
  for (const key of onlyReplacement) {
    const id = identity(replacement[key]!);
    waiting.set(id, [...(waiting.get(id) ?? []), key]);
  }
  const moved: string[] = [];
  const removed: string[] = [];
  const taken = new Set<string>();
  for (const key of onlyCurrent) {
    const spec = current[key]!;
    const target = spec.id === '' ? undefined : waiting.get(identity(spec))?.shift();
    if (target === undefined) {
      removed.push(key);
      continue;
    }
    taken.add(target);
    moved.push(`${key} -> ${target}${replacement[target]!.digest !== spec.digest ? ' (changed)' : ''}`);
  }
  const added = onlyReplacement.filter((key) => !taken.has(key));
  return { added, changed, removed, moved };
}

/** A dry run's changes for one project as printed lines, indented under the project's own line. */
export function specChangeLines(changes: SpecChanges, indent = '    '): string[] {
  const lines = [
    ...changes.added.map((key) => `${indent}+ ${key}`),
    ...changes.changed.map((key) => `${indent}~ ${key}`),
    ...changes.removed.map((key) => `${indent}- ${key}`),
    ...changes.moved.map((move) => `${indent}> ${move}`),
  ];
  return lines.length > 0 ? lines : [`${indent}no spec would change`];
}

/** Whether a reset would change nothing in a project's design. */
export function noSpecChanges(changes: SpecChanges): boolean {
  return changes.added.length + changes.changed.length + changes.removed.length + changes.moved.length === 0;
}

/** reset_outcome — what each project of the family is (or, on a dry run, would be) reset to. */
export interface ResetOutcome {
  /** The source as asked. */
  source: string;
  /** The reset project first, then each project member reset with it in walk order. */
  projects: ProjectReset[];
  /** Whether the design as it stood was held by no checkpoint, so the reset dropped it. */
  discarded: boolean;
  /** Whether dev was written: false on a dry run. */
  wrote: boolean;
  /** A written reset: what it says of each project's approval (reset_outcome.approvalLines), the one wording every client prints. */
  approvalLines?: ResetApprovalLine[];
}

/** reset_approval_line — one line a written reset says of the approval, and whether it says one is owed. */
export interface ResetApprovalLine {
  text: string;
  /** The line says a new approval is owed (or that one was never given, or not reported). */
  owed: boolean;
}

/** reset_plan_entry — one project of a reset as its source was read (internal to the workflow). */
export interface ResetPlanEntry {
  projectId: string;
  alias?: string;
  /** Its root directory, absolute. */
  directory: string;
  /** Its deepest occurrence in the family (0 for the reset project). */
  depth: number;
  /** The checkpoint's name, or <stage>@<number> of the project's own version. */
  from: string;
  /** The release key of the version it is reset to; absent for a checkpoint. */
  key?: ReleaseKey;
  /** The design archive its dev is reset to. */
  archive: Uint8Array;
}

/** reset_staging — one project of a reset staged in its root (internal to the workflow). */
export interface ResetStaging {
  entry: ResetPlanEntry;
  /** Its source staged in its root's staging directory. */
  staged: StagedSpecTree;
  /** Each reason the reset of this project is refused; empty when none. */
  problems: string[];
  /** Set once its design was swapped in: the backup that undoes it. */
  committed?: TreeImportResult;
}

/**
 * reset_outcome.approvalLines — what a written reset says of each project's approval, read from
 * the approval each project came back with (restored_approval): never absent, never stale, and
 * reported for every project before it says no new approval is owed. Pure.
 */
export function resetApprovalLines(outcome: ResetOutcome): ResetApprovalLine[] {
  const who = (p: ResetOutcome['projects'][number]): string => (p.alias !== undefined ? `${p.alias} (${p.projectId})` : p.projectId);
  const absent = outcome.projects.filter((p) => p.approval === 'absent');
  const stale = outcome.projects.filter((p) => p.approval === 'stale');
  const unreported = outcome.projects.filter((p) => p.approval === undefined);
  const lines: ResetApprovalLine[] = [];
  if (absent.length > 0) lines.push({ owed: true, text: `Never approved: ${absent.map(who).join(', ')} came back with no lock record. Approve and lock the design before code follows it.` });
  if (stale.length > 0) lines.push({ owed: true, text: `A new approval is owed: the lock record that came back with ${stale.map(who).join(', ')} certifies another approval identity than the one restored: the design or the policy (rule tuning, composition, network, pack selections) moved after it.` });
  if (unreported.length > 0) lines.push({ owed: true, text: `The approval of ${unreported.map(who).join(', ')} was not reported by the reset: run \`wairon lock-check --strict\` there before code follows the design.` });
  if (lines.length === 0) lines.push({ owed: false, text: 'The lock record came back with the design and certifies its approval identity, design and policy: no new approval is owed.' });
  return lines;
}

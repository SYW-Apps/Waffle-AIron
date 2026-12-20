import { z } from 'zod';
import type { ReleaseKey } from './stages.js';
import type { StagedSpecTree } from '../core/staged-tree.js';
import type { TreeImportResult } from '../core/treetransfer.js';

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
}

/** project_reset — one project of a reset. */
export interface ProjectReset {
  projectId: string;
  /** Its alias path from the reset project; absent for the reset project itself. */
  alias?: string;
  /** What its design is reset to: the checkpoint's name, or <stage>@<number> of its own version. */
  from: string;
  /** The release key id of the version it is reset to; absent for a checkpoint. */
  key?: string;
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

import { devHistory } from './dev-history.js';
import type { Checkpoint, CheckpointRequest, CheckpointTaken, HistoryEntry, ResetOutcome, ResetRequest } from '../models/history.js';

// ---------------------------------------------------------------------------
// Dev History Portal (dev_history_portal_impl) — src/core/dev-history-portal.ts
//
// sdd_core's published face for dev's history where no git holds it:
// checkpoints taken, listed and removed, dev reset to a checkpoint or a
// released version, and the history log appended to. Every verb is forwarded
// to Dev History; the CLI's checkpoint, reset and lock workflows, the MCP
// server's tools and the hosted lifecycle reach it here (src/core/index.ts
// publishes these functions).
// ---------------------------------------------------------------------------

/** dev_history_portal.takeCheckpoint — take a checkpoint of dev's design. */
export function takeCheckpoint(request: CheckpointRequest): CheckpointTaken {
  // Step 1: forward to Dev History.
  return devHistory.takeCheckpoint(request);
}

/** dev_history_portal.checkpoints — every checkpoint, newest first. */
export function checkpoints(): Checkpoint[] {
  // Step 1: forward to Dev History.
  return devHistory.checkpoints();
}

/** dev_history_portal.removeCheckpoint — remove one checkpoint. */
export function removeCheckpoint(name: string, by: string, via?: string): Checkpoint {
  // Step 1: forward to Dev History.
  return devHistory.removeCheckpoint(name, by, via);
}

/** dev_history_portal.reset — reset dev to a checkpoint or a released version. */
export function reset(request: ResetRequest): ResetOutcome {
  // Step 1: forward to Dev History.
  return devHistory.reset(request);
}

/** dev_history_portal.log — append one entry to the history log where one is kept. */
export function log(entry: HistoryEntry): void {
  // Step 1: forward to Dev History.
  devHistory.log(entry);
}

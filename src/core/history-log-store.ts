import * as path from 'path';
import { threadId } from 'worker_threads';
import { files } from '../io/index.js';
import { getProjectRoot } from '../utils/fs.js';
import type { HistoryEntry } from '../models/history.js';

// ---------------------------------------------------------------------------
// History Log Store (history_log_store_impl) — src/core/history-log-store.ts
//
// A git-less local project's history log: .wai/.local/history.jsonl under the
// bound root, one HistoryEntry per line as JSON, oldest first. Machine-local:
// never committed, never packed by the tree export, carried over a tree import
// like the stage store. Read-through: every append reads the file as it is, so
// an entry another process wrote is kept. Whether to write at all is the dev
// history workflow's decision (never with git, never on a hosting server).
// ---------------------------------------------------------------------------

/** ihistory_log_store — the bound project's history log. */
export interface HistoryLogStore {
  append(entry: HistoryEntry, keep: number): void;
}

/** The bound project's history log file. */
function historyLogFile(root: string = getProjectRoot()): string {
  return path.join(root, '.wai', '.local', 'history.jsonl');
}

export const historyLogStore: HistoryLogStore = {
  /**
   * Append one entry and keep only the newest `keep` entries, the oldest
   * dropped. A line that does not parse is kept as it is and counted, so an
   * append never loses what it cannot read.
   */
  append(entry, keep) {
    const file = historyLogFile();
    let lines: string[] = [];
    // Step 1: is there a .wai/.local/history.jsonl?
    const present = files.exists(file);
    // Step 2: any entries yet?
    if (present) {
      // Step 3: read its lines (every non-empty line counts, parsed or not).
      lines = files.readText(file).split(/\r?\n/).filter((line) => line.trim() !== '');
    }
    // Step 4 (dir): make .wai/.local/.
    files.ensureDir(path.dirname(file));
    // Step 5: the entry as one JSON line, last; only the newest `keep` lines stay.
    const kept = [...lines, JSON.stringify(entry)].slice(-Math.max(1, Math.floor(keep)));
    // Step 6: write the lines to a temporary sibling of history.jsonl, this process and thread's own.
    const tmp = `${file}.${process.pid}.${threadId}.tmp`;
    files.writeText(tmp, `${kept.join('\n')}\n`);
    // Step 7: rename it over the log.
    files.rename(tmp, file);
  },
};

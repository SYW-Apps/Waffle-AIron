import { files } from '../io/index.js';
import * as path from 'path';
import { aiDir, aiDirAt, currentFolder, withLineEndings } from '../utils/fs.js';
import { LockRecordUnreadableError } from '../utils/errors.js';
// The record, the approver and the record's pure methods are shared vocabulary,
// not this store's private shape: a command that only wants to RENDER one, and
// the stage gate that judges records read out of git objects, must not have to
// reach a Store to do it.
import { parseLockRecord, type LockRecord } from '../models/lock.js';

// ---------------------------------------------------------------------------
// Lock Registry (sdd_host / sdd_core)
//
// File-backed I/O for a project's commit-scoped lock record (.wai/lock.json).
// The record is proof that the spec tree validated as-complete at one exact
// StateId, AND the approval itself: `specs` carries a digest per spec file, so
// "which specs did the human sign off, and which have moved since?" is answered
// from a committed file rather than from anything machine-local. This module
// never validates — it only reads/writes the record. Resolves the path through
// aiDir(), so it targets whichever project is bound in the current
// (request-scoped) context.
// ---------------------------------------------------------------------------

// Re-exported where the record lived before, so existing callers keep working.
export {
  heldBy,
  normalizeApprover,
  releaseKey,
  type LockRecord,
  type LockUpgrade,
} from '../models/lock.js';

function lockPath(): string {
  return aiDir('lock.json');
}

/** Read the current project's lock record: null when ABSENT, LockRecordUnreadableError when present but unreadable. */
export function readLockRecord(): LockRecord | null {
  return readRecordFile(lockPath());
}

/** Read another project root's lock record — how a parent resolves a child pin. Fails closed exactly as readLockRecord. */
export function readLockRecordAt(root: string): LockRecord | null {
  return readRecordFile(aiDirAt(root, 'lock.json'));
}

/**
 * The record at `file`: null only when there is no file. An editor's BOM is
 * tolerated (it changes no byte of the record); anything else that keeps the
 * file from being a lock record this release reads is refused by name.
 */
function readRecordFile(file: string): LockRecord | null {
  let text: string;
  try {
    text = files.readText(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new LockRecordUnreadableError(displayPath(file), `the file cannot be read (${(e as Error).message})`);
  }
  return parseLockRecord(text, displayPath(file));
}

/** The file as a reader names it: relative to the current folder (an MCP session's folder, else the working directory) when inside it, POSIX separators. */
function displayPath(file: string): string {
  const rel = path.relative(currentFolder(), file);
  const shown = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
  return shown.split(path.sep).join('/');
}

/**
 * Persist the lock record atomically to .wai/lock.json (overwrites any prior).
 */
export function writeLockRecord(record: LockRecord): void {
  const p = lockPath();
  files.ensureDir(path.dirname(p));
  const tmp = `${p}.tmp`;
  // The record keeps the line endings it is checked out with (CRLF stays CRLF).
  files.writeText(tmp, withLineEndings(p, JSON.stringify(withSortedMaps(record), null, 2) + '\n'));
  files.rename(tmp, p);
}

/**
 * Sort `specs`, `parts` and `members` by key before serializing. JSON preserves object insertion order, so this is what makes a
 * re-lock's diff readable: the entries stay in the same place and only the
 * specs that actually changed move.
 */
function withSortedMaps(record: LockRecord): LockRecord {
  const sorted = <T>(m?: Record<string, T>): Record<string, T> | undefined => {
    if (!m) return undefined;
    const out: Record<string, T> = {};
    for (const k of Object.keys(m).sort()) out[k] = m[k];
    return out;
  };
  const specs = sorted(record.specs);
  const parts = sorted(record.parts);
  const members = sorted(record.members);
  return {
    ...record,
    ...(specs ? { specs } : {}),
    ...(parts ? { parts } : {}),
    ...(members ? { members } : {}),
  };
}

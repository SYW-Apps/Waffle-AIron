import { files } from '../io/index.js';
import * as path from 'path';
import { readJsonForUpdate, replaceFile } from '../utils/fs.js';
import { withFileLock } from '../utils/file-lock.js';
import type { TransferLinkRecord, TransferLinkTaken, TransferOperation } from './types.js';

// ---------------------------------------------------------------------------
// Transfer Link Store (sdd_host)
//
// Read-through file I/O over <dataDir>/transfer-links.json and the folder
// <dataDir>/transfer-links/ holding each kept download file (a tree export
// archive or a stage version bundle) as <tokenDigest>.waitree, whatever it
// holds: the record's contentType says what it is. Every change holds the file's write lock across a
// fresh read and an atomic replacement (a temporary sibling, then a rename),
// as the project store does. Records are found by token digest only; there is
// no listing.
// ---------------------------------------------------------------------------

function linksPath(dataDir: string): string {
  return path.join(dataDir, 'transfer-links.json');
}

function archivesDir(dataDir: string): string {
  return path.join(dataDir, 'transfer-links');
}

function archivePath(dataDir: string, tokenDigest: string): string {
  return path.join(archivesDir(dataDir), `${tokenDigest}.waitree`);
}

/** A kept archive's file name: the token digest (64 hex characters) and .waitree. */
const ARCHIVE_NAME = /^[0-9a-f]{64}\.waitree$/;

/**
 * How old an archive no record names must be before a prune removes it. A keep
 * writes its archive before it takes the lock to add the record, so a younger
 * unnamed archive may be one a concurrent keep is about to record; no link lives
 * longer than this, so an older one can never be redeemed.
 */
const ORPHAN_GRACE_MS = 15 * 60 * 1000;

/**
 * The records still standing at `nowMs`; the archive of each expired one is
 * removed, and so is every kept archive no standing record names (one written
 * before a crash that left no record) once it is older than the grace period.
 * `keeping` is the digest of an archive a keep in progress just wrote.
 */
function prune(dataDir: string, records: TransferLinkRecord[], nowMs: number, keeping?: string): TransferLinkRecord[] {
  const standing: TransferLinkRecord[] = [];
  for (const record of records) {
    if (Date.parse(record.expiresAt) > nowMs) {
      standing.push(record);
      continue;
    }
    files.removeFileIfPresent(archivePath(dataDir, record.tokenDigest));
  }
  const named = new Set(standing.map((r) => r.tokenDigest));
  if (keeping !== undefined) named.add(keeping);
  removeOrphans(dataDir, named, nowMs);
  return standing;
}

/** Remove each kept archive (a hex digest .waitree) no record names and older than the grace period; anything else stays. */
function removeOrphans(dataDir: string, named: Set<string>, nowMs: number): void {
  const dir = archivesDir(dataDir);
  if (!files.exists(dir)) return;
  for (const name of files.list(dir)) {
    if (!ARCHIVE_NAME.test(name) || named.has(name.slice(0, -'.waitree'.length))) continue;
    const kept = path.join(dir, name);
    const stat = files.statOrNull(kept);
    if (stat === undefined || !stat.isFile() || nowMs - stat.mtimeMs < ORPHAN_GRACE_MS) continue;
    files.removeFileIfPresent(kept);
  }
}

function save(dataDir: string, records: TransferLinkRecord[]): void {
  replaceFile(linksPath(dataDir), JSON.stringify(records, null, 2) + '\n');
}

/**
 * itransfer_link_store.keep — add one link record, its kept file (download:
 * a tree archive or a stage version bundle) written first so a record never
 * names a missing file. Prunes expired
 * records with their archives in the same write. A failure after the archive
 * was written removes that archive again.
 */
export function keep(dataDir: string, record: TransferLinkRecord, archive?: Uint8Array): void {
  const file = linksPath(dataDir);
  files.ensureDir(dataDir);
  const kept = archive !== undefined ? archivePath(dataDir, record.tokenDigest) : undefined;
  if (kept !== undefined && archive !== undefined) {
    files.ensureDir(archivesDir(dataDir));
    files.writeBytes(kept, archive);
  }
  try {
    withFileLock(file, () => {
      const standing = prune(dataDir, readJsonForUpdate<TransferLinkRecord[]>(file, []), Date.now(), kept !== undefined ? record.tokenDigest : undefined);
      save(dataDir, [...standing, record]);
    });
  } catch (failure) {
    if (kept !== undefined) files.removeFileIfPresent(kept);
    throw failure;
  }
}

/**
 * itransfer_link_store.take — remove and answer the unexpired record with this
 * token digest and operation, with its kept file read before the record
 * goes; null when no such record stands. Under the file's write lock, so of two
 * racing takes exactly one gets the record. A record for another operation
 * stays in place. A download record whose archive is missing is dropped and
 * answers null: a link that cannot deliver is no link.
 */
export function take(dataDir: string, tokenDigest: string, operation: TransferOperation): TransferLinkTaken | null {
  const file = linksPath(dataDir);
  return withFileLock(file, () => {
    const read = readJsonForUpdate<TransferLinkRecord[]>(file, []);
    const standing = prune(dataDir, read, Date.now());
    const found = standing.find((r) => r.tokenDigest === tokenDigest && r.operation === operation);
    if (!found) {
      if (standing.length !== read.length) save(dataDir, standing);
      return null;
    }
    return takeFound(dataDir, standing, found);
  });
}

/**
 * Read the found record's archive (download), drop the record, replace the
 * file, then remove the archive. A download whose archive is missing drops the
 * record and answers null.
 */
function takeFound(dataDir: string, standing: TransferLinkRecord[], found: TransferLinkRecord): TransferLinkTaken | null {
  const kept = archivePath(dataDir, found.tokenDigest);
  const archive = found.operation === 'download' ? readKept(kept) : undefined;
  save(dataDir, standing.filter((r) => r !== found));
  if (archive === null) return null;
  files.removeFileIfPresent(kept);
  return archive !== undefined ? { record: found, archive } : { record: found };
}

/** A kept archive's bytes; null when the file is missing (any other read failure throws). */
function readKept(kept: string): Uint8Array | null {
  try {
    return new Uint8Array(files.readBytes(kept));
  } catch (failure) {
    if ((failure as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw failure;
  }
}

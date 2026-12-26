// ---------------------------------------------------------------------------
// content_fingerprint + file_digest_cache (sdd_validator).
//
// A stable fingerprint of a list of files' content: a stat per file, a read
// and a sha256 only for a file whose identity (inode, size, modification or
// change time) moved since its digest was taken. Equal paths and bytes fingerprint equally, whatever the
// modification times, so a branch switched away and back is recognised.
// ---------------------------------------------------------------------------
import * as path from 'path';
import { createHash } from 'crypto';
import * as ioFiles from '../io/files.js';
import { pathKey } from '../models/code-model.js';
import type { RootRelease } from '../utils/root-release.js';

/** One file's content digest with the identity (inode, size, modification and change times) it was taken at. */
export interface FileDigest {
  size: number;
  modifiedAt: number;
  /** The change time (milliseconds) when it was digested: every write moves it, one that puts the modification time back included. */
  changedAt: number;
  /** The inode when it was digested: a file replaced by another under its path moves it. */
  inode: number;
  digest: string;
}

// ---------------------------------------------------------------------------
// file_digest_cache — a process-local map from absolute path to digest.
// ---------------------------------------------------------------------------

const HELD_BOUND = 50_000;
const held = new Map<string, FileDigest>();

/** The digest held for this file (absolute path), or none. */
export function get(file: string): FileDigest | undefined {
  return held.get(file);
}

/** Clear the map when it holds its bound of entries, then hold the digest under the path. */
export function put(file: string, digest: FileDigest): void {
  if (held.size >= HELD_BOUND && !held.has(file)) held.clear();
  held.set(file, digest);
}

/** file_digest_cache.releaseRoot — drop every digest held for a file under a root to release, except under a kept root. */
function releaseHeldDigests(release: RootRelease): void {
  // Step 1: every held digest under a released root and under no kept root goes.
  const released = release.roots.map(folderPrefix);
  const kept = release.keep.map(folderPrefix);
  for (const file of [...held.keys()]) {
    const key = path.resolve(file);
    if (released.some((r) => key.startsWith(r)) && !kept.some((k) => key.startsWith(k))) held.delete(file);
  }
  // Step 2: done.
}

/** A root with a trailing separator, so a prefix test never matches a sibling folder. */
function folderPrefix(root: string): string {
  const resolved = path.resolve(root);
  return resolved.endsWith(path.sep) ? resolved : `${resolved}${path.sep}`;
}

// ---------------------------------------------------------------------------
// content_fingerprint
// ---------------------------------------------------------------------------

/**
 * The fingerprint of these files' content: equal for equal paths and bytes. A
 * path outside the root is folded as escaped, an absent or unreadable file as
 * missing; never throws.
 */
export function digest(root: string, files: readonly string[]): string {
  const lines = new Map<string, string>();
  for (const declared of files) {
    const key = pathKey(path.isAbsolute(declared) ? relativeInside(root, declared) ?? declared : declared);
    if (lines.has(key)) continue;
    // Step 2-3: a path that leaves the root is folded as escaped and never touched.
    if (path.isAbsolute(key) || path.normalize(key).split(path.sep)[0] === '..') {
      lines.set(key, `${key} escaped`);
      continue;
    }
    const absolute = path.resolve(root, key);
    if (path.relative(root, absolute).startsWith('..')) {
      lines.set(key, `${key} escaped`);
      continue;
    }
    // Step 4: the file's identity: inode, size, modification and change times.
    const stat = ioFiles.statOrNull(absolute);
    if (!stat || !stat.isFile()) {
      lines.set(key, `${key} missing`);
      continue;
    }
    // Steps 5-8: the held digest, or read and hold a new one.
    let entry = get(absolute);
    if (!entry || !sameStat(entry, stat)) {
      let bytes: Uint8Array;
      try {
        bytes = ioFiles.readBytes(absolute);
      } catch {
        lines.set(key, `${key} missing`);
        continue;
      }
      entry = { size: stat.size, modifiedAt: stat.mtimeMs, changedAt: stat.ctimeMs, inode: stat.ino, digest: createHash('sha256').update(bytes).digest('hex') };
      put(absolute, entry);
    }
    // Step 9: fold the path with its digest.
    lines.set(key, `${key} ${entry.digest}`);
  }
  const hash = createHash('sha256');
  for (const key of [...lines.keys()].sort()) hash.update(`${lines.get(key)}\n`);
  return hash.digest('hex');
}

/**
 * content_fingerprint.releaseRoot — forget the file digests this process holds
 * under the roots to release, except under a kept root; the next fingerprint
 * reads those files again.
 */
export function releaseRoot(release: RootRelease): void {
  // Step 1: drop the digests held under the root.
  releaseHeldDigests(release);
  // Step 2: done.
}

/** Whether a held digest was taken of the file as it stands: the same inode, size, modification and change times. */
function sameStat(entry: FileDigest, stat: ioFiles.FileStat): boolean {
  return entry.size === stat.size && entry.modifiedAt === stat.mtimeMs && entry.changedAt === stat.ctimeMs && entry.inode === stat.ino;
}

/** What a traced computation looked at, by absolute path: what it read or asked about, and the folders it listed. */
export interface ReadSet {
  paths: string[];
  listed: string[];
}

/**
 * The fingerprint of what a traced computation looked at, wherever it lies:
 * each path as absent, a folder, or a file by its content's digest; each listed
 * folder by its sorted entry names and kinds (or absent). Equal while nothing
 * it looked at was added, removed or changed; never throws.
 */
export function digestReads(reads: ReadSet): string {
  const hash = createHash('sha256');
  // Steps 1-4: each path as absent, a folder, or a file's content digest.
  for (const file of [...new Set(reads.paths)].sort()) hash.update(`p ${file} ${pathState(file)}
`);
  // Steps 5-6: each listed folder's entries, sorted, or absent.
  for (const dir of [...new Set(reads.listed)].sort()) {
    let names: string[];
    try {
      names = ioFiles.listEntries(dir).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort();
    } catch {
      names = ['(absent)'];
    }
    hash.update(`l ${dir} ${names.join('|')}
`);
  }
  return hash.digest('hex');
}

/** One path's state: absent, a folder, unreadable, or its content digest (held while its inode, size, modification and change times stand). */
function pathState(absolute: string): string {
  let stat: ioFiles.FileStat | undefined;
  try {
    stat = ioFiles.statOrNull(absolute);
  } catch {
    return 'unreadable';
  }
  if (!stat) return 'absent';
  if (stat.isDirectory()) return 'folder';
  if (!stat.isFile()) return 'other';
  let entry = get(absolute);
  if (!entry || !sameStat(entry, stat)) {
    try {
      entry = { size: stat.size, modifiedAt: stat.mtimeMs, changedAt: stat.ctimeMs, inode: stat.ino, digest: createHash('sha256').update(ioFiles.readBytes(absolute)).digest('hex') };
    } catch {
      return 'unreadable';
    }
    put(absolute, entry);
  }
  return entry.digest;
}

/** The root-relative form of an absolute path inside the root, or none when it is not inside. */
function relativeInside(root: string, absolute: string): string | undefined {
  const relative = path.relative(root, absolute);
  return relative.startsWith('..') || path.isAbsolute(relative) ? undefined : relative;
}

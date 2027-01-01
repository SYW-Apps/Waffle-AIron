import * as crypto from 'crypto';
import { files } from '../io/index.js';
import * as path from 'path';
import { currentFolder, installTreeFileGuard, listFilesRecursive, readFileOrNull, removeFile } from '../utils/fs.js';
import type { RootRelease } from '../utils/root-release.js';
import { acquireFileLock, inspectFileLock, releaseFileLock, type FileLockHandle, type FileLockLimits, type FileLockOptions } from '../utils/file-lock.js';
import { currentHolder, holderIsLocal, isThisThread, localHolderGone, parseHolder, serializeHolder, type LockHolder } from '../utils/lock-holder.js';
import { SpecWriteConflictError } from '../utils/errors.js';
import { parseYaml, readYamlFile, writeYamlFile } from '../utils/yaml.js';
import * as gitSource from './adapters/git-source.js';
import { aiPathsAt, type WaiPaths } from '../config/paths.js';
import { specsDirIn } from '../models/project.js';

// ---------------------------------------------------------------------------
// The spec tree's file face (spec_file_store).
//
// This module exists because the spec tree's STORAGE FORMAT is a decision the
// design owns, and a decision needs one place to live. Underneath it today are
// the project's general-purpose YAML and directory helpers — but those are
// infrastructure the whole codebase shares (project.yaml, pack manifests,
// templates, variants, surface snapshots and the registry all read YAML), and
// nothing about them is spec-aware. Pointing the store at them claimed two
// utility modules whole and made nineteen unrelated importers read as
// consumers of a Repository-private Store.
//
// So the store is these four functions and nothing else: every read, write,
// walk and DELETE of a spec document goes through here, and the format — YAML,
// with `.yaml` on disk — is chosen here once. Callers above this line address
// spec documents by path; callers below it know nothing about specs.
//
// Path resolution is deliberately NOT here. A spec path is resolved by the
// caller (AI_PATHS / aiPathsAt), because the store reads spec documents out of
// other project roots too — a chaining parent's tree, a mounted child's — and
// a store bound to one specs directory could not do that.
// ---------------------------------------------------------------------------

/** The extension a spec document carries on disk — the format decision, once. */
const SPEC_FILE_EXTENSION = '.yaml';

/**
 * Read and parse the spec document at `specPath`.
 * Returns null when the file is absent; throws on malformed content.
 *
 * Every scan reads every document, and a save drops the scanned index, so a
 * run of saves used to read and parse the same unchanged files once per save.
 * The parse is therefore kept per file, beside the file's identity on disk
 * (inode, size, mtime, ctime) as it stood BEFORE the read: a file whose
 * identity still holds is answered with a copy of the kept parse, and the read
 * it stands for is remembered exactly as a fresh read would be. A file changed
 * since shows another identity and is read again. A file modified so shortly
 * before its identity was taken that a later change could share its timestamp
 * (within PARSE_RACY_MS — the coarse timestamps of some filesystems) is
 * "racy": its bytes are read again and compared before the kept parse is
 * trusted. Every read asks the disk for the file's identity: a file another
 * process rewrote is never answered from a kept parse. Every write, rename and
 * delete through the file helper forgets the documents it touched,
 * forgetSpecDocumentsUnder() forgets a removed folder's and
 * forgetSpecDocuments() forgets them all. The kept parses are bounded by the
 * length of the text they were parsed from (KEPT_TEXT_BUDGET), the least
 * recently read forgotten first.
 */
export function readSpecFile(specPath: string): unknown {
  const key = normalized(specPath);
  const kept = parsedDocuments.get(key);
  const statAt = Date.now();
  const before = fileStatOrNull(specPath);
  if (!before) {
    if (kept) dropKept(key);
    return readYamlFile(specPath);
  }
  if (kept && sameIdentity(kept, before)) return readUnchanged(specPath, key, kept, before, statAt);
  return readAndKeep(specPath, key, before, statAt);
}

/** The file's identity on disk, or undefined when it is not a file. */
function fileStatOrNull(specPath: string): files.FileStat | undefined {
  try {
    const stat = files.statOrNull(specPath);
    return stat?.isFile() ? stat : undefined;
  } catch {
    return undefined;
  }
}

/** A copy of the kept parse, its read remembered as a fresh read of the same bytes would be; the most recently read now. */
function servedKept(specPath: string, key: string, kept: ParsedDocument): unknown {
  if (isSpecDocument(specPath)) rememberDigest(key, kept.digest);
  touchKept(key, kept);
  return copyDocument(kept.document);
}

/** A file whose identity still holds: its kept parse, once a racy one's bytes compare equal. */
function readUnchanged(specPath: string, key: string, kept: ParsedDocument, before: files.FileStat, statAt: number): unknown {
  if (!kept.racy) return servedKept(specPath, key, kept);
  // Racy: the bytes decide. Read (and remember) them; unchanged bytes need no parse.
  const text = readFileOrNull(specPath);
  if (text !== null && digestOf(text) === kept.digest) {
    kept.racy = isRacy(before, statAt);
    touchKept(key, kept);
    return copyDocument(kept.document);
  }
  dropKept(key);
  return text === null ? null : keepParse(key, before, statAt, text, specPath);
}

/** Read the file's bytes, parse them and keep the parse. */
function readAndKeep(specPath: string, key: string, before: files.FileStat, statAt: number): unknown {
  const text = readFileOrNull(specPath);
  if (text === null) {
    dropKept(key);
    return null;
  }
  return keepParse(key, before, statAt, text, specPath);
}

/**
 * The identity (inode, size, mtime and ctime, spelled as statIdentity spells
 * them) of the kept parse of `specPath` — the file as it stood when it was
 * last read — or undefined when no parse is kept.
 */
export function specFileIdentity(specPath: string): string | undefined {
  const kept = parsedDocuments.get(normalized(specPath));
  return kept ? identityOf(kept) : undefined;
}

/**
 * A file's whole identity on disk as one string — inode, size, mtime and
 * ctime — the way the workspace's tree signature spells a file and the kept
 * parses are compared: a rewrite that keeps the size and the modification
 * time still moves the inode or the change time.
 */
export function statIdentity(stat: { ino: number; size: number; mtimeMs: number; ctimeMs: number }): string {
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

/** One kept parse: the file's identity before it was read, the digest of the bytes read, the length of that text, and the parsed document (never handed out itself). */
interface ParsedDocument {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  racy: boolean;
  digest: string;
  /** The length of the text parsed: what this parse counts against KEPT_TEXT_BUDGET. */
  weight: number;
  document: unknown;
}

/** The kept parses, by normalized path, the least recently read first (a Map keeps insertion order). */
const parsedDocuments = new Map<string, ParsedDocument>();
/** The summed weight of the kept parses. */
let keptWeight = 0;
/**
 * The text, in characters, whose parses are kept at most: past it the least
 * recently read parse is forgotten first. A parse takes several times its
 * text's length in memory; forgetting only ever costs a read. This
 * repository's own tree is about 13 million characters.
 */
const DEFAULT_KEPT_TEXT_BUDGET = 32 * 1024 * 1024;
let keptTextBudget = DEFAULT_KEPT_TEXT_BUDGET;
/**
 * A file modified within this long before its identity was taken could be
 * modified again without its timestamp moving (FAT keeps 2 s, ext4 under a
 * coarse clock a few milliseconds): its kept parse is trusted only after its
 * bytes compare equal.
 */
const PARSE_RACY_MS = 2_000;

/**
 * Set the kept parses' text budget (characters), forgetting the least recently
 * read past it at once; answers the budget it replaced. Undefined restores the
 * default. For tests that measure eviction, and a host that must bound memory
 * more tightly.
 */
export function setKeptParseBudget(characters: number | undefined): number {
  const before = keptTextBudget;
  keptTextBudget = characters ?? DEFAULT_KEPT_TEXT_BUDGET;
  evictPastBudget();
  return before;
}

/** Whether a parse of `specPath` is kept right now (for tests of the budget). */
export function isSpecDocumentKept(specPath: string): boolean {
  return parsedDocuments.has(normalized(specPath));
}

function identityOf(kept: ParsedDocument): string {
  return statIdentity(kept);
}

function sameIdentity(kept: ParsedDocument, now: files.FileStat): boolean {
  return kept.ino === now.ino && kept.size === now.size && kept.mtimeMs === now.mtimeMs && kept.ctimeMs === now.ctimeMs;
}

function isRacy(stat: files.FileStat, statAt: number): boolean {
  // The content's timestamp: a write after the identity was taken moves it past this one.
  return statAt - stat.mtimeMs < PARSE_RACY_MS;
}

/** Mark a kept parse the most recently read: re-inserted at the end of the map. */
function touchKept(key: string, kept: ParsedDocument): void {
  parsedDocuments.delete(key);
  parsedDocuments.set(key, kept);
}

/** Forget one kept parse, its weight with it. */
function dropKept(key: string): void {
  const kept = parsedDocuments.get(key);
  if (!kept) return;
  parsedDocuments.delete(key);
  keptWeight -= kept.weight;
}

/** Forget the least recently read parses until the kept text fits the budget. */
function evictPastBudget(): void {
  for (const key of parsedDocuments.keys()) {
    if (keptWeight <= keptTextBudget) return;
    dropKept(key);
  }
}

/** Parse the bytes just read and keep the parse under the identity the file had before the read. */
function keepParse(key: string, before: files.FileStat, statAt: number, text: string, specPath: string): unknown {
  const document = parseYaml(text, specPath);
  dropKept(key);
  // A text larger than the whole budget is parsed but never kept.
  if (text.length > keptTextBudget) return document;
  parsedDocuments.set(key, {
    ino: before.ino,
    size: before.size,
    mtimeMs: before.mtimeMs,
    ctimeMs: before.ctimeMs,
    racy: isRacy(before, statAt),
    digest: digestOf(text),
    weight: text.length,
    document: copyDocument(document),
  });
  keptWeight += text.length;
  evictPastBudget();
  return document;
}

/**
 * A deep copy of a parsed document, so no caller can change a kept parse. A
 * YAML document is plain data — objects, arrays, scalars and dates — copied
 * here directly; anything else goes through structuredClone.
 */
function copyDocument(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(copyDocument);
  if (value instanceof Date) return new Date(value.getTime());
  if (Object.getPrototypeOf(value) !== Object.prototype) return structuredClone(value);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const copied = copyDocument((value as Record<string, unknown>)[key]);
    // An own `__proto__` key stays a key, as the parser made it.
    if (key === '__proto__') Object.defineProperty(out, key, { value: copied, enumerable: true, writable: true, configurable: true });
    else out[key] = copied;
  }
  return out;
}

/** Forget every kept parse: the next read of each document reads its bytes again. */
export function forgetSpecDocuments(): void {
  parsedDocuments.clear();
  keptWeight = 0;
}

/**
 * Forget every kept parse, and every remembered read, of a document under
 * `dir`. The hook for a future caller that removes a folder outside the file
 * helper and wants its memory back at once; no production path calls it yet
 * (a committed clone forgets every kept parse through the spec cache's
 * invalidation; a discarded staging directory forgets nothing through this
 * hook). Meanwhile a removed folder's kept parses are never served —
 * every read asks the disk first — and the text budget (KEPT_TEXT_BUDGET)
 * bounds the memory they hold until they are evicted.
 */
export function forgetSpecDocumentsUnder(dir: string): void {
  forgetParsed(dir, true);
  remember(dir, null);
}

/** Forget the kept parse of `file`, and with `under` every one beneath it (a folder renamed or removed). */
function forgetParsed(file: string, under: boolean): void {
  const key = normalized(file);
  dropKept(key);
  if (!under) return;
  const prefix = key.endsWith(path.sep) ? key : `${key}${path.sep}`;
  for (const kept of [...parsedDocuments.keys()]) if (kept.startsWith(prefix)) dropKept(kept);
}

/**
 * spec_file_store.releaseRoot — forget every kept parse of a spec document
 * under a root to release, except under a kept root, giving back its memory; a
 * later read parses again. For a long-lived process serving many roots (the
 * shared MCP wairon). Nothing on disk changes.
 */
export function releaseRoot(release: RootRelease): void {
  // Step 1: the kept parses under a released root and under no kept root go, their weight with them.
  const released = release.roots.map(folderPrefix);
  const kept = release.keep.map(folderPrefix);
  for (const key of [...parsedDocuments.keys()]) {
    if (released.some((r) => key.startsWith(r)) && !kept.some((k) => key.startsWith(k))) dropKept(key);
  }
  // Step 2: done.
}

/** A root as the kept parses' keys spell it, with a trailing separator, so a prefix test never matches a sibling folder. */
function folderPrefix(root: string): string {
  const key = normalized(root);
  return key.endsWith(path.sep) ? key : `${key}${path.sep}`;
}

/**
 * Serialize `document` in the spec storage format and write it to `specPath`,
 * creating parent directories as needed.
 */
export function writeSpecFile(specPath: string, document: unknown): void {
  writeYamlFile(specPath, document);
}

/**
 * Every spec document under `specsDir`, recursively.
 * An absent directory yields an empty list rather than an error.
 */
export function listSpecFiles(specsDir: string): string[] {
  return listFilesRecursive(specsDir, SPEC_FILE_EXTENSION);
}

/**
 * The raw text of the spec document at `specPath`, unparsed, or null when no
 * file is there. A read failure of a file that is there propagates.
 */
export function readSpecText(specPath: string): string | null {
  if (!files.exists(specPath)) return null;
  return files.readText(specPath);
}

/**
 * Where a root keeps its specs, by the project model's one resolution
 * (specsDirIn, shared with the project config index): the `paths.specsDir` its .wai/project.yaml
 * states, read from the document as written (before any schema parsing, so a
 * configuration the schema rejects still locates its specs), resolved against
 * the root; else <root>/.wai/specs. Never throws: an unreadable document falls
 * back like a missing one.
 */
export function specsDirAt(root: string): string {
  const resolved = path.resolve(root);
  let document: unknown = null;
  try {
    document = readYamlFile(path.join(resolved, '.wai', 'project.yaml'));
  } catch {
    // an unreadable document falls back like a missing one
  }
  return specsDirIn(document, resolved);
}

/**
 * The .wai path accessors of a root with its specs folder located by this
 * store (specsDirAt) — the path convention of aiPathsAt, whose other paths
 * read nothing.
 */
export function specPathsAt(root: string): WaiPaths {
  const specsDir = (): string => specsDirAt(root);
  return {
    ...aiPathsAt(root),
    specsDir,
    specsSystem: () => path.join(specsDir(), '.index.yaml'),
    specsSubsystemsDir: () => path.join(specsDir(), 'subsystems'),
    specsComponentsDir: () => path.join(specsDir(), 'components'),
    specsInterfacesDir: () => path.join(specsDir(), 'interfaces'),
    specsImplementationsDir: () => path.join(specsDir(), 'implementations'),
    specsTypesDir: () => path.join(specsDir(), 'types'),
  };
}

/** Whether a file or folder of a spec tree is on disk at `target`. */
export function specPathExists(target: string): boolean {
  return files.exists(target);
}

/**
 * A YAML document of a .wai tree that is no spec — a root's project.yaml, its
 * inputs lock, an externals snapshot — parsed, or null when no file is there.
 * Malformed YAML throws. Unlike readSpecFile it remembers nothing of the bytes.
 */
export function readTreeDocument(target: string): unknown {
  return readYamlFile(target);
}

/**
 * A path as the filesystem resolves it: its nearest existing ancestor followed
 * through links, with the part that does not exist yet re-appended. Null when an
 * entry exists but cannot be resolved (a dangling link), which containment
 * treats as escaping.
 */
export function canonicalPath(target: string): string | null {
  let existing = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    try {
      files.lstat(existing);
      break;
    } catch {
      const up = path.dirname(existing);
      if (up === existing) return path.resolve(target);
      rest.unshift(path.basename(existing));
      existing = up;
    }
  }
  try {
    return path.join(files.realPathNative(existing), ...rest);
  } catch {
    return null;
  }
}

/**
 * The spec tree's file signature: each listed file's stat identity (or
 * missing), and every spec document under each directory (a missing directory
 * marked), a document named in `known` signed with the identity given there.
 */
export function treeSignature(dirs: string[], listed: string[] = [], known?: ReadonlyMap<string, string>): string {
  const parts: string[] = [];
  // Each walked root's .wai/project.yaml: an edit to a root's externals re-scans.
  for (const f of listed) {
    try {
      const st = files.stat(f);
      parts.push(`${f}:${statIdentity(st)}`);
    } catch {
      parts.push(`${f}:missing`);
    }
  }
  for (const dir of dirs) {
    if (!files.exists(dir)) {
      parts.push(`${dir}:missing`);
      continue;
    }
    for (const f of listSpecFiles(dir)) {
      // A document the scan read is signed as it stood when it was read.
      const identity = known?.get(f);
      if (identity !== undefined) {
        parts.push(`${f}:${identity}`);
        continue;
      }
      try {
        const st = files.stat(f);
        parts.push(`${f}:${statIdentity(st)}`);
      } catch {
        parts.push(`${f}:gone`);
      }
    }
  }
  return parts.join('|');
}

/**
 * The fetch cache's directory of a git-sourced part or member at exactly its
 * pinned commit (below `dir` inside the repository). A cached commit needs no
 * network; a commit that cannot be read throws, naming why.
 */
export function materializeCommit(url: string, commit: string, dir?: string): string {
  return gitSource.fetch(url, commit, dir);
}

/**
 * The commit of `directory`'s work tree, only when it is another git
 * repository than the one holding `root` (stage 8): a contained or
 * same-repository folder records none and runs no git process.
 */
export function commitAcross(root: string, directory: string): string | undefined {
  const theirs = gitSource.repositoryRoot(directory);
  if (theirs === null) return undefined;
  const ours = gitSource.repositoryRoot(root);
  const key = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (ours !== null && key(ours) === key(theirs)) return undefined;
  return gitSource.head(directory) ?? undefined;
}

/**
 * Delete the spec document at `specPath` and prune the parent directories the
 * deletion emptied, stopping at `specsRoot` so the root itself survives an
 * emptied tree. Answers false when there was no document there, so a caller can
 * tell "deleted" from "was never there" without a second existence check.
 *
 * `specsRoot` is a parameter for the same reason a path is: the store is
 * PATH-ADDRESSED, not root-bound, and the specs directory is configurable
 * (`paths.specsDir`), so the boundary cannot be derived from the path and the
 * store is the one component that must never read project.yaml to find it.
 */
export function removeSpecFile(specPath: string, specsRoot: string): boolean {
  if (!files.exists(specPath)) return false;
  removeFile(specPath);
  pruneEmptyDirs(path.dirname(specPath), path.resolve(specsRoot));
  return true;
}

// ---------------------------------------------------------------------------
// The tree's write lock — one lock file per project tree, across processes.
//
// Two sessions (two MCP servers, a session and its delegated subagents, an
// assistant and a human's CLI rename) writing the same spec within
// milliseconds both read the file, both merged their change and both wrote:
// the second write silently replaced the first, and both answered "Updated".
// So every write into a .wai tree is serialized here: `wx` creates the lock
// file exclusively, which every platform — Windows included — makes atomic;
// the lock is generation-numbered (src/utils/file-lock.ts), so a reclaim of a stale
// lock can end only the generation it judged, never one a new holder took.
// The holder writes its pid, the time, its host and PID namespace, and the worker thread it is
// in one; a lock whose holder is gone, older than any write could take, or unreadable past a
// short grace, is reclaimed. Only a holder on this host and in this PID namespace can be seen to
// be gone: one on another host or namespace sharing the volume holds until its lock is stale. One
// in another thread of this process is gone when the table of live project threads no longer lists
// it, and holds until its lock is stale where no such table is at hand.
// Holds are counted per thread, so a write path that calls another never
// waits on itself.
//
// A lock alone serializes the writes, not what each writer READ before it
// wrote: a CLI command reads the tree, computes, and only then writes. So the
// store remembers, per spec document, the bytes this process last read or
// wrote, and a write of a document that changed on disk since then — another
// session's write landed in between — is refused instead of replacing it. A
// session-wide tool (an MCP write) takes the lock BEFORE it reads, so it never
// meets that refusal; a one-shot writer that lost the race is told to run again.
//
// The lock is taken at the lowest seam every writer shares: the file helper
// (src/utils/fs.ts) calls the guard this module installs before any write,
// rename or delete inside a .wai tree — the store's own writes, the core's raw
// rewrites, migrations, doctor --fix and the hosted server alike.
// ---------------------------------------------------------------------------

/**
 * The lock of a project's tree: generation files `.wai/.spec-write.lock/tree.lock.<g>`
 * and `.wai/.spec-write.lock/tree.lock.<g>.end` (src/utils/file-lock.ts), inside
 * the folder `.wai/.spec-write.lock/` (every ignore rule a tree has for the
 * old lock file covers a folder of that name). Not spec
 * documents: the tree walk never lists them. LOCK_FILE is the name that keys
 * this process's holds and the guard's skip of the lock itself.
 */
const LOCK_FILE = '.spec-write.lock';
/** The lock's name inside the folder: the generation files are tree.lock.<g>. */
const LOCK_BASE = 'tree';
/** The tree lock's wait (how long a writer waits before it gives up, naming the holder) and unreadable grace (a writer caught between creating and filling its lock file takes milliseconds, never this long). */
/** The spec-tree write lock's limits: a holder runs a whole authoring call, so they are longer than a hosted store's. */
const SPEC_TREE_LOCK_LIMITS: FileLockLimits = { staleMs: 60_000, waitMs: 30_000, graceMs: 10_000 };
const { waitMs: LOCK_WAIT_MS, graceMs: LOCK_UNREADABLE_GRACE_MS } = SPEC_TREE_LOCK_LIMITS;
/** The holds this thread has on each lock file, by normalized path. */
const lockHolds = new Map<string, number>();
/** What this process last read or wrote of each spec document, by normalized path: a digest of the text. */
const seenDocuments = new Map<string, string>();
/** Past this many remembered documents the memory is cleared: forgetting only ever skips a check, never refuses a write. */
const SEEN_LIMIT = 50_000;

/** One path as the platform compares it: resolved, and case-folded where the filesystem folds case. */
function normalized(p: string): string {
  // An absolute path whose folder's real path is known answers as it did.
  const known = normalizedPaths.get(p);
  if (known !== undefined) return known;
  // The real path of the folder, so a short (8.3) name, a junction or another
  // spelling of one folder keys one lock.
  const resolved = path.resolve(p);
  const dir = path.dirname(resolved);
  const real = path.join(realFolder(dir), path.basename(resolved));
  const key = process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
  // Only a path that names no working directory, under a folder whose real path
  // is remembered: the answer then cannot change until that memory is cleared.
  if (path.isAbsolute(p) && realFolders.has(dir)) {
    if (normalizedPaths.size >= 50_000) normalizedPaths.clear();
    normalizedPaths.set(p, key);
  }
  return key;
}

/** The answers of normalized() for absolute paths, as long as their folders' real paths are remembered (cleared with them). */
const normalizedPaths = new Map<string, string>();

/** The real paths of folders already met: every write asks again, and a realpath is a syscall each. */
const realFolders = new Map<string, string>();

/** A folder's real path — its nearest existing ancestor's, the rest as spelled — remembered once it exists. */
function realFolder(dir: string): string {
  const known = realFolders.get(dir);
  if (known !== undefined) return known;
  let real: string;
  try {
    real = files.realPathNative(dir);
  } catch {
    const parent = path.dirname(dir);
    return parent === dir ? dir : path.join(realFolder(parent), path.basename(dir));
  }
  if (realFolders.size >= 10_000) {
    realFolders.clear();
    normalizedPaths.clear();
  }
  realFolders.set(dir, real);
  return real;
}

/** The lock handles this thread holds, by normalized lock key (one per held tree; a re-entrant hold only counts). */
const lockHandles = new Map<string, FileLockHandle>();

/** The lock options of the tree whose lock keys `key`: its limits, the re-entrancy count (an own file with no hold counted is a leftover), the message of a timeout. */
function treeLockOptions(key: string): FileLockOptions {
  return {
    ...SPEC_TREE_LOCK_LIMITS,
    ownLeftover: () => (lockHolds.get(key) ?? 0) === 0,
    timeoutError: (info) => {
      const where = info.holder === null
        ? 'unknown'
        : info.remote
          ? `${info.holder.pid}, on host ${info.holder.host ?? 'unknown'}${info.holder.pidNamespace ? ` in PID namespace ${info.holder.pidNamespace}` : ''}; it is broken only by age`
          : `${info.holder.pid}`;
      return new Error(
        `spec-tree-locked: another session (process ${where}) has been writing this project's specs for over ${LOCK_WAIT_MS / 1000}s `
        + `(${info.lockFile}). Nothing was written. Try again once it finishes; a lock left by a process that is gone, or one wairon cannot read that is older than `
        + `${LOCK_UNREADABLE_GRACE_MS / 1000}s, is broken automatically — \`wairon doctor\` names the lock and its holder.`,
      );
    },
  };
}

/**
 * spec_file_store.lockTree — take the write lock of the spec tree under
 * `root`, waiting for another holder; reentrant within this thread. A root
 * holding no .wai folder has no tree to guard.
 */
export function lockTree(root: string): void {
  const dir = path.join(root, '.wai');
  if (!files.exists(dir)) return;
  const file = path.join(dir, LOCK_FILE, LOCK_BASE);
  const key = normalized(path.join(dir, LOCK_FILE));
  const held = lockHolds.get(key) ?? 0;
  if (held > 0) {
    lockHolds.set(key, held + 1);
    return;
  }
  claimLockFolder(path.join(dir, LOCK_FILE), key);
  lockHandles.set(key, acquireFileLock(file, treeLockOptions(key)));
  lockHolds.set(key, 1);
}

/**
 * Make sure `.wai/.spec-write.lock` is a folder, created when absent and never
 * removed. A single lock FILE of that name is what a pre-6.2 wairon left: one
 * whose holder is gone, or that is older than the stale age (or unreadable past
 * the grace), is reclaimed (removed, then the folder made); a fresh one is
 * held, waited for, and after the wait the usual spec-tree-locked error names it.
 */
function claimLockFolder(folder: string, key: string): void {
  const limits = SPEC_TREE_LOCK_LIMITS;
  const deadline = Date.now() + limits.waitMs;
  for (;;) {
    let stat: files.FileStat | null = null;
    try { stat = files.lstat(folder); } catch { /* absent */ }
    if (stat?.isDirectory()) return;
    if (stat === null) {
      try { files.ensureDir(folder); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
      continue;
    }
    const age = Date.now() - stat.mtimeMs;
    let holder: LockHolder | null = null;
    try { holder = parseHolder(files.readText(folder)); } catch { /* unreadable */ }
    const here = currentHolder(Date.now());
    const reclaim = age > limits.staleMs
      || (holder === null ? age > limits.graceMs : holderIsLocal(holder, here) && localHolderGone(holder, here))
      || (holder !== null && isThisThread(holder, here) && (lockHolds.get(key) ?? 0) === 0);
    if (reclaim) {
      try { files.removeFile(folder); } catch { /* raced or busy: look again */ }
    } else if (Date.now() > deadline) {
      throw (treeLockOptions(key).timeoutError as NonNullable<FileLockOptions['timeoutError']>)({
        file: path.join(folder, LOCK_BASE), lockFile: folder, waitMs: limits.waitMs, holder,
        remote: holder !== null && !holderIsLocal(holder, here),
      });
    } else {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 + Math.floor(Math.random() * 20));
    }
  }
}

/** spec_file_store.unlockTree — release one hold; the last ends the lock's generation, when this thread holds it. */
export function unlockTree(root: string): void {
  const key = normalized(path.join(root, '.wai', LOCK_FILE));
  const held = lockHolds.get(key) ?? 0;
  if (held <= 0) return;
  if (held > 1) {
    lockHolds.set(key, held - 1);
    return;
  }
  lockHolds.delete(key);
  const handle = lockHandles.get(key);
  lockHandles.delete(key);
  if (handle !== undefined) releaseFileLock(handle);
}

/**
 * spec_file_store.touchTree — renew this thread's hold of the write lock of
 * the spec tree under `root`: when it holds the lock (a hold counted and the
 * live generation's holder record naming this process and thread), rewrite that
 * holder record with the time now, so its age restarts, and answer true.
 * Otherwise write nothing and answer false: a lock another holder has, or one
 * already ended, is never touched, and a renewal never takes a lock.
 */
export function touchTree(root: string): boolean {
  const key = normalized(path.join(root, '.wai', LOCK_FILE));
  const handle = (lockHolds.get(key) ?? 0) > 0 ? lockHandles.get(key) : undefined;
  if (handle === undefined || !holdsLiveGeneration(handle)) return false;
  // Rewrite the holder record with the time now and the generation's own nonce: its age restarts.
  files.writeText(handle.lockFile, serializeHolder({ ...currentHolder(Date.now()) }, handle.nonce));
  return true;
}

/** Whether a held handle's generation is still live (its lock file there, no end marker) and its holder record names this process and thread. */
function holdsLiveGeneration(handle: FileLockHandle): boolean {
  if (!files.exists(handle.lockFile) || files.exists(handle.endFile)) return false;
  try {
    const holder = parseHolder(files.readText(handle.lockFile));
    return holder !== null && isThisThread(holder, currentHolder());
  } catch {
    return false;
  }
}

/** What a tree's write lock says as it stands, for `wairon doctor` (tree_lock_state). */
export interface TreeLockState {
  /** The live generation's lock file. */
  file: string;
  /** The process the file names as its holder, when it can be read. */
  pid?: number;
  /** How long ago the file was written, in milliseconds. */
  ageMs: number;
  /** live — a running process holds it, or another thread of this one; gone — its holder process has ended, or the thread of this process that held it; unreadable — no holder can be read from it; remote — its holder is on another host or in another PID namespace, so its liveness cannot be seen and it holds until the lock is older than any write. */
  holder: 'live' | 'gone' | 'unreadable' | 'remote';
  /** Whether the next write reclaims it (ends its generation) instead of waiting. */
  breaks: boolean;
  /** The holder identity the file names (pid, thread, time, host and PID namespace), when it can be read. */
  identity?: LockHolder;
}

/**
 * spec_file_store.inspectLock — the write lock of the tree under `root` as
 * its live generation stands, or null when none is there. Reads only: a lock
 * the next write would reclaim is named so, never ended here.
 */
export function inspectLock(root: string): TreeLockState | null {
  const file = path.join(root, '.wai', LOCK_FILE, LOCK_BASE);
  const key = normalized(path.join(root, '.wai', LOCK_FILE));
  const found = inspectFileLock(file, treeLockOptions(key));
  if (found === null) return null;
  return {
    file: found.lockFile,
    ...(found.holder !== null ? { pid: found.holder.pid, identity: found.holder } : {}),
    ageMs: found.ageMs,
    holder: found.state,
    breaks: found.breaks,
  };
}

// ---------------------------------------------------------------------------
// The guard over every .wai write, installed into the shared file helper.
// ---------------------------------------------------------------------------

/** The project root whose .wai tree holds `file` — the innermost one — or null for a file in none. */
function treeRootOf(file: string): string | null {
  const resolved = path.resolve(file);
  const at = resolved.lastIndexOf(`${path.sep}.wai${path.sep}`);
  return at < 0 ? null : resolved.slice(0, at);
}

/** Whether `file` is a spec document of a .wai tree — what the read-then-write check covers. */
function isSpecDocument(file: string): boolean {
  return file.endsWith(SPEC_FILE_EXTENSION) && path.resolve(file).includes(`${path.sep}.wai${path.sep}specs${path.sep}`);
}

/** A short digest of a document's text. */
function digestOf(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

/** Remember what this process last saw of a spec document (null: it, or a folder holding documents, is gone or moved). */
function remember(file: string, text: string | null): void {
  const key = normalized(file);
  if (text === null) {
    // A file, or a whole folder renamed or removed: forget everything under it.
    seenDocuments.delete(key);
    const under = `${key}${path.sep}`;
    for (const seen of [...seenDocuments.keys()]) if (seen.startsWith(under)) seenDocuments.delete(seen);
    return;
  }
  if (!isSpecDocument(file)) return;
  if (seenDocuments.size >= SEEN_LIMIT) seenDocuments.clear();
  seenDocuments.set(key, digestOf(text));
}

/** Remember a read answered from a kept parse: the digest of the bytes that parse was made from. */
function rememberDigest(key: string, digest: string): void {
  if (seenDocuments.size >= SEEN_LIMIT) seenDocuments.clear();
  seenDocuments.set(key, digest);
}

/**
 * Refuse a write of a spec document whose bytes on disk are no longer the
 * ones this process last read or wrote — another session's write landed in
 * between, and this one, made from the older bytes, would silently replace
 * it. A document that is not on disk any more has no bytes to lose: writing
 * it again replaces nothing.
 */
function assertUnchangedSinceRead(file: string): void {
  if (!isSpecDocument(file)) return;
  const seen = seenDocuments.get(normalized(file));
  if (seen === undefined) return;
  let now: string;
  try {
    now = digestOf(files.readText(file));
  } catch {
    return;
  }
  if (now === seen) return;
  const shown = path.relative(currentFolder(), file) || file;
  throw new SpecWriteConflictError(
    `spec-write-conflict: ${shown} changed on disk since this session read it — another session wrote it a moment ago. `
    + 'This write was refused so that one is kept: nothing was written to the file. Run the command again; it reads the tree afresh.',
  );
}

/** Whether this process holds the lock of a tree whose root holds `root`. */
function heldAbove(root: string): boolean {
  if (lockHolds.size === 0) return false;
  for (let at = path.dirname(path.resolve(root)); at !== path.dirname(at); at = path.dirname(at)) {
    if ((lockHolds.get(normalized(path.join(at, '.wai', LOCK_FILE))) ?? 0) > 0) return true;
  }
  return false;
}

/** Whether `file` is the lock or lies inside it (the lock's folder, or a pre-6.2 single file). */
function insideLock(root: string, file: string): boolean {
  const rel = path.relative(path.join(root, '.wai'), path.resolve(file)).split(path.sep);
  return rel[0] === LOCK_FILE;
}

/** The guard: the tree's lock around one write (unless already held), and the read-then-write check. */
function enterWrite(file: string): () => void {
  const root = treeRootOf(file);
  if (root === null) return () => undefined;
  const key = normalized(path.join(root, '.wai', LOCK_FILE));
  // The lock file itself is never written through the helper.
  if (normalized(file) === key || insideLock(root, file)) return () => undefined;
  // A tree inside one this process holds (a part, a member folder a family
  // commit swaps) is covered by that hold: no lock file is made inside it,
  // so a commit that empties the folder never leaves its .wai behind.
  const took = (lockHolds.get(key) ?? 0) === 0 && !heldAbove(root);
  if (took) lockTree(root);
  try {
    assertUnchangedSinceRead(file);
  } catch (e) {
    if (took) unlockTree(root);
    throw e;
  }
  return () => {
    if (took) unlockTree(root);
  };
}

installTreeFileGuard({
  enter: enterWrite,
  noteRead: (file, text) => remember(file, text),
  noteWritten: (file, text) => {
    forgetParsed(file, text === null);
    remember(file, text);
  },
});

/** Remove each empty directory from `dir` upward, stopping before `specsRoot`. */
function pruneEmptyDirs(dir: string, specsRoot: string): void {
  let at = dir;
  while (at !== specsRoot && at.startsWith(specsRoot)) {
    if (!files.exists(at) || files.list(at).length > 0) return;
    files.removeEmptyDir(at);
    at = path.dirname(at);
  }
}

import { files as fileIo } from '../io/index.js';
import * as path from 'path';
import * as os from 'os';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as yaml from 'js-yaml';

// ---------------------------------------------------------------------------
// File system helpers
// ---------------------------------------------------------------------------

/**
 * Ensure a directory exists, creating it (and parents) if needed.
 */
export function ensureDir(dirPath: string): void {
  fileIo.ensureDir(dirPath);
}

// ---------------------------------------------------------------------------
// The tree write guard — the one seam every write into a project's .wai tree
// passes, whichever command, tool, migration or server makes it.
//
// The spec store installs it (src/core/spec-files.ts): before a file inside a
// .wai tree is written, renamed or removed it takes that tree's cross-process
// write lock (unless this process already holds it) and refuses a spec
// document that changed on disk since this process read it; after a read or a
// write it is told what the file held. These helpers know nothing of specs —
// they only call the guard, so no writer can step around it by writing YAML
// through the shared helper instead of the store.
// ---------------------------------------------------------------------------

let treeFileGuard: {
  enter(file: string): () => void;
  noteRead(file: string, text: string): void;
  noteWritten(file: string, text: string | null): void;
} | null = null;

/** Install (or, with null, remove) the guard the spec store keeps over every .wai write. */
export function installTreeFileGuard(guard: typeof treeFileGuard): void {
  treeFileGuard = guard;
}

/** Run one mutation of `files` under the guard, released whatever the mutation does. */
function guarded(files: string[], mutate: () => void): void {
  const leave = files.map((f) => treeFileGuard?.enter(f));
  try {
    mutate();
  } finally {
    for (const release of leave.reverse()) release?.();
  }
}

/**
 * Replace a file's whole content atomically (see replaceFile), so a reader in
 * another process sees the old content or the new, never an emptied file. A
 * symbolic link is written through to the file it names, and an existing
 * file keeps its permission bits, as a write in place would.
 */
function rewrite(filePath: string, content: string | Uint8Array): void {
  let target = filePath;
  let mode: number | undefined;
  try {
    target = fileIo.realPath(filePath);
    mode = fileIo.stat(target).mode & 0o7777;
    // A rename would replace a file its owner made read-only; refuse it as a write in place does.
    fileIo.checkWritable(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  replaceFile(target, content, mode);
}

/**
 * Write a file, ensuring the parent directory exists first. The text keeps the
 * file's line endings (see withLineEndings): CRLF stays CRLF, and a new file
 * follows the convention around it.
 */
export function writeFile(filePath: string, content: string): void {
  ensureDir(path.dirname(filePath));
  const text = withLineEndings(filePath, content);
  guarded([filePath], () => {
    rewrite(filePath, text);
    treeFileGuard?.noteWritten(filePath, text);
  });
}

/** The line a .wai/.gitignore carries so the spec tree's write lock is never committed. */
export const WRITE_LOCK_IGNORE = '.spec-write.lock*';

/**
 * .wai/.gitignore of the project whose .wai folder is `waiDir`, ignoring the
 * spec tree's write lock: created when absent, the line appended when the file
 * lacks it, anything else in it kept. Returns whether it wrote. Every project
 * (the root, a part, a member project) needs it: the lock lives in its own .wai.
 */
export function ignoreWriteLock(waiDir: string): boolean {
  const file = path.join(waiDir, '.gitignore');
  const held = fileIo.exists(file) ? fileIo.readText(file) : null;
  if (held !== null && held.split(/\r?\n/).some((l) => l.trim() === WRITE_LOCK_IGNORE)) return false;
  const body = held === null
    ? `# The spec tree's write lock: held for the moment of a write, never committed.\n${WRITE_LOCK_IGNORE}\n# Machine-local state (reviews, the dev server's address): never committed.\n.local/\n`
    : `${held}${held === '' || held.endsWith('\n') ? '' : '\n'}${WRITE_LOCK_IGNORE}\n`;
  writeFile(file, body);
  return true;
}

/**
 * Write a file only if the content differs from what is already on disk.
 * Returns true if the file was written (new or changed), false if unchanged.
 * Compared after the line endings are applied, so a file differing only in
 * them is not rewritten.
 */
export function writeFileIfChanged(filePath: string, content: string): boolean {
  const text = withLineEndings(filePath, content);
  if (fileIo.exists(filePath)) {
    const existing = fileIo.readText(filePath);
    if (existing === text) return false;
  }
  ensureDir(path.dirname(filePath));
  guarded([filePath], () => {
    rewrite(filePath, text);
    treeFileGuard?.noteWritten(filePath, text);
  });
  return true;
}

/** Rename a file or a folder, under the guard of both places. */
export function renamePath(from: string, to: string): void {
  guarded([from, to], () => {
    fileIo.rename(from, to);
    treeFileGuard?.noteWritten(from, null);
    treeFileGuard?.noteWritten(to, null);
  });
}

/** Delete a file, under the guard of its tree; absent is no error. */
export function removeFile(filePath: string): void {
  guarded([filePath], () => {
    try {
      fileIo.removeFile(filePath);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    treeFileGuard?.noteWritten(filePath, null);
  });
}

/** Delete a folder when it is empty, under the guard of its tree; absent or not empty is no error. */
export function removeDirIfEmpty(dirPath: string): void {
  guarded([dirPath], () => {
    try {
      if (fileIo.list(dirPath).length === 0) fileIo.removeEmptyDir(dirPath);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY') throw e;
    }
  });
}

/** Write raw bytes back to a file (a restore), under the guard of its tree. */
export function restoreFile(filePath: string, bytes: Buffer): void {
  ensureDir(path.dirname(filePath));
  guarded([filePath], () => {
    rewrite(filePath, bytes);
    treeFileGuard?.noteWritten(filePath, bytes.toString('utf-8'));
  });
}

// ---------------------------------------------------------------------------
// Line endings
//
// A file wairon rewrites keeps the line endings it has: a spec, project.yaml or
// lock record checked out with CRLF (git's autocrlf on Windows, or an `eol`
// attribute) must not come back as LF, or one re-save turns every line into a
// diff. A NEW file takes the convention around it: the `eol` the nearest
// .gitattributes sets for its name, else the endings most text files beside it
// (or in the folders above it, up to the project or repository root) already
// use, else LF.
// ---------------------------------------------------------------------------

type LineEnding = '\r\n' | '\n';

/** How many bytes of a file are read to decide its line endings. */
const EOL_SAMPLE_BYTES = 64 * 1024;

/** The line endings a text uses, by majority; null when it has no line break. */
function endingsOf(text: string): LineEnding | null {
  const crlf = text.split('\r\n').length - 1;
  const lf = text.split('\n').length - 1 - crlf;
  if (crlf === 0 && lf === 0) return null;
  return crlf > lf ? '\r\n' : '\n';
}

/** The first bytes of a file as text, or null when it cannot be read. */
function sampleOf(file: string): string | null {
  let fd: number | undefined;
  try {
    fd = fileIo.openForRead(file);
    const buffer = Buffer.alloc(EOL_SAMPLE_BYTES);
    const read = fileIo.readDescriptorHead(fd, buffer, EOL_SAMPLE_BYTES);
    return buffer.subarray(0, read).toString('utf-8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fileIo.closeDescriptor(fd);
  }
}

/** Whether a .gitattributes pattern names a file (by its path relative to the attributes file's folder). */
function attributeMatches(pattern: string, relative: string): boolean {
  const glob = pattern.replace(/^\//, '');
  const target = glob.includes('/') ? relative : path.posix.basename(relative);
  const source = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\//g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '(?:.*/)?');
  return new RegExp(`^${source}$`).test(target);
}

/** The `eol` one .gitattributes file sets for a file: its last matching line's, or null. */
function attributeEol(attributesFile: string, file: string): LineEnding | null {
  const text = readFileOrNull(attributesFile);
  if (text === null) return null;
  const relative = path.relative(path.dirname(attributesFile), file).split(path.sep).join('/');
  let eol: LineEnding | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const [pattern, ...attrs] = line.split(/\s+/);
    if (!attributeMatches(pattern, relative)) continue;
    for (const attr of attrs) {
      if (attr === 'eol=crlf') eol = '\r\n';
      else if (attr === 'eol=lf') eol = '\n';
      else if (attr === '-text' || attr === 'binary') eol = null;
    }
  }
  return eol;
}

/** The folders a new file's convention is read from: its own, then each above it up to the project or repository root (none past it). */
function conventionFolders(dir: string): string[] {
  const folders: string[] = [];
  let at = path.resolve(dir);
  for (let depth = 0; depth < 8; depth++) {
    folders.push(at);
    if (fileIo.exists(path.join(at, '.git')) || fileIo.exists(path.join(at, '.wai'))) return folders;
    const parent = path.dirname(at);
    if (parent === at) break;
    at = parent;
  }
  // No project or repository above it: its own folder is the only convention there is.
  return folders.slice(0, 1);
}

/** The line endings most text files in one folder use (same extension first); null when none says. */
function folderEndings(folder: string, ext: string, exclude: string): LineEnding | null {
  let names: string[];
  try {
    names = fileIo.list(folder);
  } catch {
    return null;
  }
  const candidates = names
    .filter((n) => path.join(folder, n) !== exclude && /\.(ya?ml|json|md|ts|js|txt)$/i.test(n))
    .sort((a, b) => Number(path.extname(b) === ext) - Number(path.extname(a) === ext))
    .slice(0, 24);
  let crlf = 0;
  let lf = 0;
  for (const name of candidates) {
    const full = path.join(folder, name);
    try {
      if (!fileIo.stat(full).isFile()) continue;
    } catch {
      continue;
    }
    const sample = sampleOf(full);
    const endings = sample === null ? null : endingsOf(sample);
    if (endings === '\r\n') crlf++;
    else if (endings === '\n') lf++;
  }
  if (crlf === lf) return null;
  return crlf > lf ? '\r\n' : '\n';
}

/**
 * The line endings a file is written with: an existing file's own (by
 * majority); for a new one the `eol` the nearest .gitattributes sets for it,
 * else the majority of the text files beside it or in the folders above it up
 * to the project or repository root, else LF.
 */
export function lineEndingFor(filePath: string): LineEnding {
  const own = sampleOf(filePath);
  const existing = own === null ? null : endingsOf(own);
  if (existing) return existing;
  const folders = conventionFolders(path.dirname(filePath));
  for (const folder of folders) {
    const eol = attributeEol(path.join(folder, '.gitattributes'), filePath);
    if (eol) return eol;
  }
  const ext = path.extname(filePath);
  for (const folder of folders) {
    const endings = folderEndings(folder, ext, path.resolve(filePath));
    if (endings) return endings;
  }
  return '\n';
}

/** A text with the line endings its file is written with (lineEndingFor): every break normalised, then converted. */
export function withLineEndings(filePath: string, content: string): string {
  const normalised = content.replace(/\r\n/g, '\n');
  return lineEndingFor(filePath) === '\r\n' ? normalised.replace(/\n/g, '\r\n') : normalised;
}

/**
 * Read a file as a string, or return null if it doesn't exist.
 */
export function readFileOrNull(filePath: string): string | null {
  let text: string;
  try {
    text = fileIo.readText(filePath);
  } catch {
    return null;
  }
  treeFileGuard?.noteRead(filePath, text);
  return text;
}

/**
 * Check whether a path exists.
 */
export function pathExists(targetPath: string): boolean {
  return fileIo.exists(targetPath);
}

/**
 * Whether `target` lies outside the directory `root` — lexically, after both
 * are resolved. A write there touches state no single project owns (a user's
 * home configuration, a sibling checkout), which is why a project-scoped
 * command lists such writes and asks before making them.
 */
export function isOutsideRoot(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/**
 * Copy `file` beside itself as `<file>.wairon-backup-<timestamp>` and answer
 * the copy's path — the previous value of a file wairon is about to replace
 * outside the project, kept so the replacement can always be undone. The
 * timestamp is the ISO instant with `:` and `.` made filename-safe.
 */
export function backupBeside(file: string, at: Date = new Date()): string {
  const backup = `${file}.wairon-backup-${at.toISOString().replace(/[:.]/g, '-')}`;
  fileIo.copyFile(file, backup);
  return backup;
}

/**
 * List all files (non-recursively) in a directory with a given extension.
 * Returns an empty array if the directory does not exist.
 */
export function listFiles(dirPath: string, ext: string): string[] {
  if (!fileIo.exists(dirPath)) return [];
  return fileIo
    .list(dirPath)
    .filter((f) => f.endsWith(ext))
    .map((f) => path.join(dirPath, f));
}

/**
 * List all files recursively in a directory with a given extension.
 * Returns an empty array if the directory does not exist.
 */
export function listFilesRecursive(dirPath: string, ext: string): string[] {
  if (!fileIo.exists(dirPath)) return [];
  const entries = fileIo.listEntries(dirPath);
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(fullPath, ext));
    } else if (entry.isFile() && entry.name.endsWith(ext)) {
      files.push(fullPath);
    }
  }
  return files;
}

// The project root defaults to the cwd, but can be overridden — notably by the
// MCP server, which a host (e.g. Antigravity) may launch with an unrelated cwd.
let projectRootOverride: string | null = null;

// Request-scoped project root for the hosting server (sdd_host). A single
// process serves many fully-isolated projects concurrently, so the active root
// must live per async context, not in the process-global override above (which
// concurrent requests would race). getProjectRoot() consults this FIRST, so the
// entire existing flat spec/config API becomes request-scoped with no changes to
// its call sites. Stdio/CLI paths set no scope and fall through to the override.
//
// A hosted request also carries its REACH: the top project's root, and whether
// the credential is authorized for that top project. A chained child's verdict
// can be resolved through its parent tree, and a token narrowed to the child
// must not learn what the parent contains that way.
interface RequestScope {
  root: string;
  topRoot?: string;
  parentReach?: boolean;
  /**
   * True when the caller narrowed the ceiling itself (a family run that did not
   * ask for --family): the family may continue above topRoot, so a climb that
   * stops there has not read the family whole.
   */
  narrowed?: boolean;
  /**
   * Hosted: the roots of family records the request may NOT write (each judged
   * through its own permission chain). A family migration whose plan writes one
   * of them refuses family-partial.
   */
  unwritableRoots?: string[];
  /**
   * Hosted: the record lookup an external's `source.hosted` resolves through —
   * the root of a hosted record the request may read, or null for one it may
   * not (unknown and unreadable alike). Absent outside a hosted request, where a
   * hosted source is unavailable.
   */
  hostedLookup?: HostedRecordLookup;
  /**
   * Hosted: what the request may change — the family roots it may not write at
   * the project rung, and the subsystems decided at their own rung. The spec
   * writers judge every spec against it; absent outside a hosted request.
   */
  writeReach?: WriteReach;
  /**
   * A hosted promotion: the hosting server's active records, which its
   * consumer impact reads as possible consumers (external_producers.listConsumers).
   * Kept by every rebinding inside it; bound only under a stage placement.
   */
  hostedRecords?: HostedRecordRoot[];
  /**
   * An MCP session's folder: the folder its client opened (a pinned project
   * folder holding a .wai or a .wairon, else the launch folder, else the first
   * workspace root the client names). Paths shown "relative to the current
   * folder" are shown relative to it. Kept by every rebinding inside it.
   */
  sessionFolder?: string;
  /**
   * An MCP session's id: minted by its relay (or by the process serving the
   * session itself) and kept across a restart of the shared wairon. Every
   * workspace looked up in the scope is noted with it. Kept by every
   * rebinding inside it.
   */
  sessionId?: string;
  /**
   * The reading of older configurations a caller bound for its run: every
   * parse of a stored .wai/project.yaml goes through it first. Only the upgrade
   * binds one (upgrade_core_adapter); every rebinding inside it keeps it.
   */
  olderConfigReading?: OlderConfigReading;
}

/** What an MCP session's scope carries beside its bound root (mcp_session). */
export interface SessionScope {
  /** The session's folder, as an absolute path. */
  folder?: string;
  /** The session's id. */
  id?: string;
}

/**
 * A reading of older configurations: a stored configuration document answered
 * in the form the running major's schema knows. It answers a new document and
 * never changes the one it is given, which the file store may keep.
 */
export type OlderConfigReading = (document: unknown) => unknown;

/** One hosting-server record a hosted promotion's impact reads as a possible consumer. */
export interface HostedRecordRoot {
  /** The hosted record id. */
  id: string;
  /** Its root on the server's disk. */
  root: string;
}

// ---------------------------------------------------------------------------
// Stage placement — where a bound root's stage store lives on a hosting
// server. Each hosting server adds its placement for the PROCESS when it
// starts (host_server.start) and removes only its own when it stops; every
// binding in the process carries the placements, so every plane and every
// root bound under another (a member, a path or family producer) is placed
// alike, by the server whose records hold the root. Locally and on the local
// development server (which places nothing) no placement is present and a
// root's stages are its own <root>/.wai/stages/.
// ---------------------------------------------------------------------------

/** A hosting server's stage placement: the stage folder of the record holding a root, or null when none of its records does. */
export type StagePlacement = (root: string) => string | null;

const stagePlacements: StagePlacement[] = [];

/** Add a hosting server's stage placement to the process; answers it, the handle removeStagePlacement takes. */
export function addStagePlacement(placement: StagePlacement): StagePlacement {
  stagePlacements.push(placement);
  return placement;
}

/** Remove one stage placement (only that one: another running server's stays). */
export function removeStagePlacement(placement: StagePlacement): void {
  const at = stagePlacements.indexOf(placement);
  if (at >= 0) stagePlacements.splice(at, 1);
}

/** Whether the binding carries a stage placement (a hosting server runs in this process). */
export function stagesPlaced(): boolean {
  return stagePlacements.length > 0;
}

/**
 * A hosting server's checkpoint placement (the checkpoint half of its record
 * placement): the checkpoint folder of the record holding a root, outside its
 * tree, or null when none of its records does. Added and removed beside the
 * stage placement, by the same server; locally none is present and a root's
 * checkpoints are its own <root>/.wai/.local/checkpoints/.
 */
export type CheckpointPlacement = (root: string) => string | null;

const checkpointPlacements: CheckpointPlacement[] = [];

/** Add a hosting server's checkpoint placement to the process; answers it, the handle removeCheckpointPlacement takes. */
export function addCheckpointPlacement(placement: CheckpointPlacement): CheckpointPlacement {
  checkpointPlacements.push(placement);
  return placement;
}

/** Remove one checkpoint placement (only that one: another running server's stays). */
export function removeCheckpointPlacement(placement: CheckpointPlacement): void {
  const at = checkpointPlacements.indexOf(placement);
  if (at >= 0) checkpointPlacements.splice(at, 1);
}

/** The checkpoint folder a placement answers for a root (the first that answers one), or null. */
export function placedCheckpointFolder(root: string): string | null {
  for (const placement of checkpointPlacements) {
    const folder = placement(path.resolve(root));
    if (folder !== null) return path.resolve(folder);
  }
  return null;
}

/** Whether the binding carries a hosting server's record placement (its stage or checkpoint placement). */
export function recordPlaced(): boolean {
  return stagePlacements.length > 0 || checkpointPlacements.length > 0;
}

/** The stage folder a placement answers for a root (the first that answers one), or null. */
export function placedStageFolder(root: string): string | null {
  for (const placement of stagePlacements) {
    const folder = placement(path.resolve(root));
    if (folder !== null) return path.resolve(folder);
  }
  return null;
}

/**
 * One subsystem of a bound project root whose write permission was decided at
 * its own rung (write_reach / subsystem_write_rule): every subsystem not listed
 * is writable exactly when its root is.
 */
export interface SubsystemWriteRule {
  /** The project root (a hosted record's root) the subsystem belongs to. */
  root: string;
  /** The subsystem's local id in that root's tree, a part's subsystems included. */
  subsystemId: string;
  writable: boolean;
  /** The rung that decided it, in words a refusal can quote. */
  decidedBy: string;
}

/** What a hosted request may change, as its binding carries it to every writer of the bound tree and its family. */
export interface WriteReach {
  /** Roots of family records whose project rung does not give the request project:write. */
  unwritableRoots: string[];
  /** The subsystems decided at their own rung, writable or not. */
  subsystems: SubsystemWriteRule[];
}

const sameRoot = (a: string, b: string): boolean => path.resolve(a) === path.resolve(b);

/**
 * write_reach.permits — whether a spec owned by this subsystem of this root
 * (null for a spec of no subsystem: the L0, a system-level type, project
 * configuration) may be changed: a subsystem decided at its own rung answers
 * with its own writable; anything else is writable exactly when its root is.
 */
export function writeReachPermits(reach: WriteReach, root: string, subsystemId: string | null): boolean {
  const own = subsystemId === null ? undefined : reach.subsystems.find((s) => s.subsystemId === subsystemId && sameRoot(s.root, root));
  if (own) return own.writable;
  return !reach.unwritableRoots.some((r) => sameRoot(r, root));
}

/** write_reach.denials — the subsystems of this root the request may not change. */
export function writeReachDenials(reach: WriteReach, root: string): SubsystemWriteRule[] {
  return reach.subsystems.filter((s) => !s.writable && sameRoot(s.root, root));
}

/** The write reach of the current hosted request, or null outside one. */
export function getWriteReach(): WriteReach | null {
  return requestRootStore.getStore()?.writeReach ?? null;
}

/** A hosted record id to the root of a record the request may read; null for any other id. */
export type HostedRecordLookup = (recordId: string) => string | null;

const requestRootStore = new AsyncLocalStorage<RequestScope>();

/**
 * The active root BINDING itself — a fresh object for every runWithProjectRoot /
 * runWithProjectBinding call, undefined outside one. Its identity is what says
 * "a caller just bound this root", which the spec index uses to re-read a tree
 * as it is now on the first read of each binding.
 */
export function currentRootBinding(): object | undefined {
  return requestRootStore.getStore();
}

/** Run `fn` with `dir` as the active project root for the current async context
 *  (and everything it awaits). The hosting server wraps each request in this so
 *  its sdd_* handlers resolve to the authenticated project's .wai/ tree without a
 *  mutable global. A nested rebinding keeps the reach of the request it runs
 *  inside, so rebinding can never lend a narrowed credential more than it had.
 *  An MCP session (mcp_session) passes its session folder and id beside the
 *  root; a rebinding that names none keeps the ones it runs inside, so every
 *  read under the session, a member's or a parent's included, stays its own. */
export function runWithProjectRoot<T>(dir: string, fn: () => T, session?: SessionScope): T {
  const outer = requestRootStore.getStore();
  return requestRootStore.run({
    ...outer,
    root: path.resolve(dir),
    ...(session?.folder !== undefined ? { sessionFolder: path.resolve(session.folder) } : {}),
    ...(session?.id !== undefined ? { sessionId: session.id } : {}),
  }, fn);
}

/** The session folder of the current scope, or null outside an MCP session's scope. */
export function getRequestSessionFolder(): string | null {
  return requestRootStore.getStore()?.sessionFolder ?? null;
}

/** The session id of the current scope, or null outside an MCP session's scope. */
export function getRequestSessionId(): string | null {
  return requestRootStore.getStore()?.sessionId ?? null;
}

/**
 * The folder a path is shown relative to ("the current folder"): the session
 * folder inside an MCP session's scope, else the process's working folder.
 * The shared wairon's own working folder is its run folder, never a session's.
 */
export function currentFolder(): string {
  return getRequestSessionFolder() ?? process.cwd();
}

/**
 * Bind a hosted request's root together with its reach (see RequestScope).
 * A hosted promotion's record listing, and a bound reading of older
 * configurations, are kept from the binding this one runs in. Where the root's stages live is no part of the binding: the process's
 * stage placements answer it.
 */
export function runWithProjectBinding<T>(
  dir: string,
  reach: { topRoot: string; parentReach: boolean; narrowed?: boolean; unwritableRoots?: string[]; hostedLookup?: HostedRecordLookup; writeReach?: WriteReach },
  fn: () => T,
): T {
  const outer = requestRootStore.getStore();
  const hostedRecords = outer?.hostedRecords;
  const olderConfigReading = outer?.olderConfigReading;
  return requestRootStore.run(
    {
      root: path.resolve(dir), topRoot: path.resolve(reach.topRoot), parentReach: reach.parentReach,
      ...(reach.narrowed ? { narrowed: true } : {}),
      ...(reach.unwritableRoots ? { unwritableRoots: reach.unwritableRoots.map((r) => path.resolve(r)) } : {}),
      ...(reach.hostedLookup ? { hostedLookup: reach.hostedLookup } : {}),
      ...(reach.writeReach ? { writeReach: reach.writeReach } : {}),
      ...(hostedRecords ? { hostedRecords } : {}),
      ...(outer?.sessionFolder !== undefined ? { sessionFolder: outer.sessionFolder } : {}),
      ...(outer?.sessionId !== undefined ? { sessionId: outer.sessionId } : {}),
      ...(olderConfigReading ? { olderConfigReading } : {}),
    },
    fn,
  );
}

/** Each binding's twin with a reading of older configurations bound over it. */
const readingBindings = new WeakMap<RequestScope, RequestScope>();

/**
 * Run `fn` with a reading of older configurations bound over the current
 * binding (outside one, over the resolved project root). Every run over one
 * binding with one reading shares ONE inner binding, so the spec index, which
 * re-checks a tree on the first read of each binding, scans a tree once for all
 * of them.
 */
export function runWithOlderConfigReading<T>(reading: OlderConfigReading, fn: () => T): T {
  const outer = requestRootStore.getStore();
  if (!outer) return requestRootStore.run({ root: getProjectRoot(), olderConfigReading: reading }, fn);
  if (outer.olderConfigReading === reading) return fn();
  let inner = readingBindings.get(outer);
  if (inner?.olderConfigReading !== reading) {
    inner = { ...outer, olderConfigReading: reading };
    readingBindings.set(outer, inner);
  }
  return requestRootStore.run(inner, fn);
}

/** The reading of older configurations bound now, or null when none is: what a spec scan is kept with. */
export function boundOlderConfigReading(): OlderConfigReading | null {
  return requestRootStore.getStore()?.olderConfigReading ?? null;
}

/** A stored configuration document as it is to be parsed: through the bound reading of older configurations, or as it is. */
export function configDocumentAsRead(document: unknown): unknown {
  const reading = boundOlderConfigReading();
  return reading ? reading(document) : document;
}

/** The records the host bound for a hosted promotion's consumer impact, or null when none was bound. */
export function getHostedRecordListing(): HostedRecordRoot[] | null {
  return requestRootStore.getStore()?.hostedRecords ?? null;
}

/**
 * Run `fn` with the hosting server's record listing bound (a hosted
 * promotion judging its impact) over the current binding. With no stage
 * placement in the process (no hosting server) `fn` runs unchanged: a listing
 * is never lent to a local run.
 */
export function runWithHostedRecordListing<T>(records: HostedRecordRoot[], fn: () => T): T {
  const scope = requestRootStore.getStore();
  if (!scope || !stagesPlaced()) return fn();
  return requestRootStore.run({ ...scope, hostedRecords: records }, fn);
}

/** The hosted record lookup of the current request, or null outside a hosted request. */
export function getHostedLookup(): HostedRecordLookup | null {
  return requestRootStore.getStore()?.hostedLookup ?? null;
}

/**
 * Run `fn` with the current binding's hosted record lookup replaced — a
 * rehearsal answers a record at its image in the copy. Outside a hosted
 * request (no lookup to replace) `fn` runs unchanged: replacing nothing can
 * never lend a request a lookup it did not have.
 */
export function runWithHostedLookup<T>(lookup: HostedRecordLookup, fn: () => T): T {
  const scope = requestRootStore.getStore();
  if (!scope?.hostedLookup) return fn();
  return requestRootStore.run({ ...scope, hostedLookup: lookup }, fn);
}

/** The request-scoped root if one is bound, else null. */
export function getRequestProjectRoot(): string | null {
  return requestRootStore.getStore()?.root || null;
}

/** The current hosted request's reach, or null outside a hosted request binding. */
export function getRequestParentReach(): { topRoot?: string; parentReach: boolean; narrowed?: boolean; unwritableRoots?: string[] } | null {
  const scope = requestRootStore.getStore();
  if (!scope || scope.parentReach === undefined) return null;
  return {
    topRoot: scope.topRoot, parentReach: scope.parentReach,
    ...(scope.narrowed ? { narrowed: true } : {}),
    ...(scope.unwritableRoots ? { unwritableRoots: scope.unwritableRoots } : {}),
  };
}

/** Override the project root. Pass an absolute path to the dir containing .wai/,
 *  or null to clear the override and fall back to process.cwd(). */
export function setProjectRoot(dir: string | null): void {
  projectRootOverride = dir === null ? null : path.resolve(dir);
}

/** Get the raw project root override value (or null if none set) */
export function getProjectRootOverride(): string | null {
  return projectRootOverride;
}

// ---------------------------------------------------------------------------
// Project binding — WHICH project a command acts on (the binding rule written
// down on the WaiPaths type). Every surface resolves it here: the CLI through
// getProjectRoot, the MCP server and `wairon dev` through resolveProjectBinding.
//
// From the starting folder, walk up to the nearest folder whose specs hold an
// L0. The walk never climbs past the repository root (the nearest folder
// holding `.git`) on its own: an ancestor project above it binds only when it
// DECLARES the crossing — a `members` entry whose path resolves to a folder
// that contains the starting folder and lies inside that repository. A stray
// `.wai` in a parent folder therefore binds nothing in a child repository.
// ---------------------------------------------------------------------------

/** How a project came to be bound. */
export type ProjectBindingVia = 'here' | 'ancestor' | 'declared-member';

/** project_binding — the project a folder binds to, and how. */
export interface ProjectBinding {
  /** The bound project root (absolute). */
  root: string;
  /** here: the folder itself; ancestor: a folder above it, inside its repository; declared-member: a project above the repository root that declares it. */
  via: ProjectBindingVia;
  /** The repository root the walk was bounded by, when the folder is inside one. */
  repositoryRoot?: string;
}

/**
 * Whether a folder holds a wairon project's L0 (`.wai/specs/.index.yaml`, or the legacy `system.yaml`; `.wairon` for old installs).
 * The `.wairon` look is DISCOVERY only: it lets the standing guard find a wairon 5 tree to refuse it and send its owner to `wairon upgrade`.
 */
function holdsSystemSpec(dir: string): boolean {
  for (const base of ['.wai', '.wairon']) {
    const specs = path.join(dir, base, 'specs');
    if (fileIo.exists(path.join(specs, '.index.yaml')) || fileIo.exists(path.join(specs, 'system.yaml'))) return true;
    if (base === '.wai' && fileIo.exists(path.join(dir, '.wai'))) break; // .wai present: never fall back to .wairon
  }
  return false;
}

/** The nearest folder at or above startDir holding `.git` (a directory, or the file a worktree or submodule carries); null outside any repository. */
function findRepositoryRoot(startDir: string): string | null {
  let dir = path.resolve(startDir);
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (fileIo.exists(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * One folder as the platform's file system compares folders: resolved, its letter case folded where
 * the file system ignores it (Windows and macOS). Two spellings of one folder answer the same key.
 * Nothing on disk is looked at, so a folder on a share that is gone answers as fast as any other.
 */
export function folderKey(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

/** Whether `inner` is `outer` or lies below it. */
function isAtOrBelow(outer: string, inner: string): boolean {
  const rel = path.relative(outer, inner);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * The folders a project reads live beside its own, resolved against its root:
 * the path sources of its `members` and of its `externals` (a `../` path
 * external is read live like a sibling member, never through a pin). A git or
 * hosted source lives nowhere under the declaring folder. Read leniently — an
 * unreadable configuration declares nothing — because binding must never fail
 * on someone else's file.
 */
export function declaredMemberDirs(projectRoot: string): string[] {
  let parsed: unknown;
  try {
    const text = fileIo.readText(path.join(projectRoot, '.wai', 'project.yaml'));
    parsed = yaml.load(text);
  } catch {
    return [];
  }
  const dirs: string[] = [];
  for (const section of ['members', 'externals'] as const) {
    const declarations = (parsed as Record<string, unknown> | null)?.[section];
    if (!declarations || typeof declarations !== 'object') continue;
    for (const value of Object.values(declarations as Record<string, unknown>)) {
      const dir = pathSourceOf(projectRoot, value);
      if (dir) dirs.push(dir);
    }
  }
  return dirs;
}

/** The folder a member or external declaration's source names, or null for a git or hosted source or none. */
function pathSourceOf(projectRoot: string, declaration: unknown): string | null {
  const written = declaration as { source?: unknown; path?: unknown } | string | null;
  const nested = typeof written === 'object' && written !== null && typeof written.source === 'object' && written.source !== null
    ? (written.source as { path?: unknown }).path
    : undefined;
  const source = typeof written === 'string'
    ? written
    : typeof written?.source === 'string' ? written.source : typeof nested === 'string' ? nested : typeof written?.path === 'string' ? written.path : undefined;
  if (!source) return null;
  const text = source.trim();
  // A git URL (scheme or scp form) or a hosted record has no folder here.
  if (text.startsWith('hosted:') || /^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^[\w.-]+@[\w.-]+:/.test(text) || path.isAbsolute(text)) return null;
  return path.resolve(projectRoot, text);
}

/**
 * Resolve the project a folder binds to by the binding rule; null when none
 * does. Never fails: an unreadable ancestor configuration declares nothing.
 */
export function resolveProjectBinding(startDir: string): ProjectBinding | null {
  const start = path.resolve(startDir);
  const repositoryRoot = findRepositoryRoot(start) ?? undefined;
  const withRepo = (b: ProjectBinding): ProjectBinding => (repositoryRoot ? { ...b, repositoryRoot } : b);
  let dir = start;
  // Inside the repository (or anywhere, outside one): the nearest L0.
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (holdsSystemSpec(dir)) return withRepo({ root: dir, via: dir === start ? 'here' : 'ancestor' });
    if (repositoryRoot && dir === repositoryRoot) break;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  // Above the repository root: only a project that declares the crossing.
  dir = path.dirname(repositoryRoot!);
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (holdsSystemSpec(dir)) {
      const declares = declaredMemberDirs(dir).some((member) => isAtOrBelow(repositoryRoot!, member) && isAtOrBelow(member, start));
      if (declares) return withRepo({ root: dir, via: 'declared-member' });
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The root the binding rule binds from startDir (resolveProjectBinding), or
 * null when no project binds it.
 */
export function findSystemRoot(startDir: string): string | null {
  return resolveProjectBinding(startDir)?.root ?? null;
}

/** The resolved project root: the request-scoped root if bound (hosting server),
 *  else the explicit override if set, else the resolved system root, else cwd. */
export function getProjectRoot(): string {
  const scoped = requestRootStore.getStore()?.root;
  if (scoped) return scoped;
  if (projectRootOverride) return projectRootOverride;
  const from = currentFolder();
  const systemRoot = findSystemRoot(from);
  return systemRoot ?? from;
}

/**
 * Resolve a path relative to the project root (override if set, else cwd).
 */
export function fromProjectRoot(...segments: string[]): string {
  return path.resolve(getProjectRoot(), ...segments);
}

/**
 * Walk up from startDir to the nearest ancestor containing a wairon project
 * marker (.wai/ or legacy .wairon/). Returns null if none is found.
 */
export function findProjectRoot(startDir: string): string | null {
  let dir = path.resolve(startDir);
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (fileIo.exists(path.join(dir, '.wai')) || fileIo.exists(path.join(dir, '.wairon'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Return the path to the wairon project directory (.wai/).
 *
 * Resolution order:
 *   1. .wai/    — primary (new projects)
 *   2. .wairon/ — legacy fallback (older installs)
 *
 * If neither exists (e.g. during `wairon init`), defaults to .wai/.
 */
export function aiDir(...segments: string[]): string {
  return aiDirAt(getProjectRoot(), ...segments);
}

/**
 * The same resolution against an EXPLICIT root — how one project reads another's
 * `.wai` (a parent resolving a chained child's lock, say). Kept here with
 * `aiDir` so the `.wai` / legacy `.wairon` choice is made in exactly one place.
 */
export function aiDirAt(root: string, ...segments: string[]): string {
  return path.join(root, '.wai', ...segments);
}

/** Sleep the calling thread without spinning: these helpers are synchronous end to end. */
function sleepLockWait(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Checks run just before replaceFile renames its temporary file over a data
 * file, by that file's path. The write lock (src/utils/file-lock.ts) registers
 * one around a locked change: it throws when the lock was reclaimed from the
 * holder, so the write is abandoned instead of landing under a lock it lost.
 */
const preRenameChecks = new Map<string, () => void>();

function renameCheckKey(file: string): string {
  const resolved = path.resolve(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Register (or, with null, remove) the check run before `file` is replaced; answers the one it displaced. */
export function setPreRenameCheck(file: string, check: (() => void) | null): (() => void) | null {
  const key = renameCheckKey(file);
  const before = preRenameChecks.get(key) ?? null;
  if (check === null) preRenameChecks.delete(key);
  else preRenameChecks.set(key, check);
  return before;
}

/**
 * The JSON in `file` for a read-change-write: `absent` when the file does not
 * exist, and a throw when it exists but cannot be read or parsed, so a change
 * is never applied to a set read as empty and written over the real one. On
 * Windows a read refused while another process replaces the file is retried.
 */
export function readJsonForUpdate<T>(file: string, absent: T): T {
  const deadline = Date.now() + RENAME_RETRY_MS;
  for (;;) {
    let text: string;
    try {
      text = fileIo.readText(file);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return absent;
      const busy = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (process.platform === 'win32' && busy && Date.now() <= deadline) {
        sleepLockWait(5 + Math.floor(Math.random() * 20));
        continue;
      }
      throw new Error(`${file} cannot be read (${(e as Error).message}). Nothing was written.`);
    }
    try {
      return JSON.parse(text) as T;
    } catch (e) {
      throw new Error(`${file} is not valid JSON (${(e as Error).message}). Nothing was written; repair or restore the file.`);
    }
  }
}

/** How long a rename over a file another process is replacing or reading is retried (Windows only). */
const RENAME_RETRY_MS = 5_000;

/**
 * Rename `from` over `to`. On Windows the rename fails with EPERM, EACCES or
 * EBUSY while another process replaces or reads `to` at the same moment; that
 * clears within milliseconds, so it is retried for a bounded time.
 */
function renameOver(from: string, to: string): void {
  const deadline = Date.now() + RENAME_RETRY_MS;
  for (;;) {
    try {
      fileIo.rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      const busy = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (process.platform !== 'win32' || !busy || Date.now() > deadline) throw e;
      sleepLockWait(5 + Math.floor(Math.random() * 20));
    }
  }
}

/**
 * Replace `file` with `text` atomically: a temporary sibling named for this
 * writer (two writers never share one), then a rename over the file.
 */
export function replaceFile(file: string, text: string | Uint8Array, mode?: number): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    const options = mode === undefined ? undefined : { mode };
    if (typeof text === 'string') fileIo.writeText(tmp, text, options);
    else fileIo.writeBytes(tmp, text, options);
    preRenameChecks.get(renameCheckKey(file))?.();
    renameOver(tmp, file);
  } catch (e) {
    try { fileIo.removeFileIfPresent(tmp); } catch { /* nothing left to clean */ }
    throw e;
  }
}

/** wairon user cache folder: WAIRON_CACHE_DIR, else the platform cache folder under `wairon`. Never inside a project. */
export function userCacheDir(): string {
  const setting = process.env.WAIRON_CACHE_DIR ?? "";
  if (setting !== "") return path.resolve(setting);
  const platformBase = process.platform === "win32"
    ? process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local")
    : process.platform === "darwin" ? path.join(os.homedir(), "Library", "Caches") : process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache");
  return path.join(platformBase, "wairon");
}

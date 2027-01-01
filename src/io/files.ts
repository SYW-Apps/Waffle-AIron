import * as fs from 'fs';
import * as nodePath from 'path';

// ---------------------------------------------------------------------------
// io/files — the filesystem, one call per outside action
//
// wairon's one place for filesystem access. Every function is a verb on a
// path and behaves exactly as the `fs` call it wraps (same errors, same
// encodings), so a call site that moves here changes nothing about what it
// does. The point is the seam: a library or runtime that changes how files
// are read or written is changed here once, and a caller that needs an
// outside action makes one call.
//
// This is not the spec-tree write guard. A write made here is a raw write;
// the guarded writes of a project's .wai tree stay in utils/fs.ts.
// ---------------------------------------------------------------------------

/** A directory entry: its name and what kind of thing it is. */
export type DirEntry = fs.Dirent;

/** What a path is: file/directory/link, its size, change time and mode. */
export type FileStat = fs.Stats;

// -- Read windows -----------------------------------------------------------
//
// A gate asks the same questions about the same files again and again: each
// project of a family is bound in turn, and each binding compares its tree with
// the disk anew. While a window is open, a question about a path (is it there,
// what is it, what does it hold, how is it spelled) looks at the disk once and
// is answered from that look after. A file's content is always read. Every
// write made here forgets all looks.

/** windowed_work — work done inside a read window: one synchronous computation, never a promise. It hands its answer to its caller itself. */
export type WindowedWork = () => void;

/** What the open window looked at, by the path as written: an answer, or the error the look threw. */
const looks = {
  stats: new Map<string, fs.Stats | undefined | Error>(),
  lstats: new Map<string, fs.Stats | Error>(),
  entries: new Map<string, fs.Dirent[] | Error>(),
  reals: new Map<string, string | Error>(),
  nativeReals: new Map<string, string | Error>(),
};
let openWindows = 0;
/** Stands for the looks as they are kept now: another number after every forgetting. */
let windowMark = 0;

function forgetLooks(): void {
  for (const kept of Object.values(looks)) kept.clear();
  windowMark++;
}

/** Answer a look kept under this path, or make it and keep what came of it. Outside a window it is the plain call. */
function looked<T>(kept: Map<string, T | Error>, path: string, look: () => T): T {
  if (openWindows === 0) return look();
  if (kept.has(path)) {
    const held = kept.get(path) as T | Error;
    if (held instanceof Error) throw held;
    return held;
  }
  try {
    const answer = look();
    kept.set(path, answer);
    return answer;
  } catch (e) {
    if (e instanceof Error) kept.set(path, e);
    throw e;
  }
}

/** Make a change to the disk, and forget what an open window looked at, also when the change failed half way. */
function changing<T>(change: () => T): T {
  try {
    return change();
  } finally {
    refreshReadWindow();
  }
}

/** What a path is, following links, or undefined when it is absent: the one look exists, stat and statOrNull share. */
function statLook(path: string): fs.Stats | undefined {
  return looked(looks.stats, path, () => fs.statSync(path, { throwIfNoEntry: false }));
}

/** A folder's entries; a caller may sort or change the list it gets. */
function entriesLook(dir: string): fs.Dirent[] {
  const entries = looked(looks.entries, dir, () => fs.readdirSync(dir, { withFileTypes: true }));
  return openWindows === 0 ? entries : [...entries];
}

/**
 * files_adapter.withReadWindow — do a synchronous piece of work inside a read window. Windows nest:
 * an inner one shares the outer one's looks, and they are forgotten when the outermost ends, however
 * it ends. A promise the work answers is refused: the window would end before the work does.
 */
export function withReadWindow(work: WindowedWork): void {
  if (openWindows === 0) forgetLooks();
  openWindows++;
  try {
    const answer = work() as unknown;
    if (answer !== null && typeof answer === 'object' && typeof (answer as { then?: unknown }).then === 'function') {
      throw new Error('the work of a read window answered a promise: a window holds one synchronous computation');
    }
  } finally {
    openWindows--;
    if (openWindows === 0) forgetLooks();
  }
}

/** files_adapter.refreshReadWindow — forget what the open window looked at so far; outside a window nothing happens. */
export function refreshReadWindow(): void {
  if (openWindows > 0) forgetLooks();
}

/** files_adapter.readWindowMark — the number that stands for the looks the open window keeps now, or null outside one. */
export function readWindowMark(): number | null {
  return openWindows > 0 ? windowMark : null;
}

// -- Read traces ------------------------------------------------------------
//
// A caller that remembers a result computed from files (the validation memo)
// must know every path the computation looked at: each file it read or asked
// about, each folder it listed, and each path it found absent — and what each
// was when it was looked at (inside a read window: when the window looked), so a
// write landing while the computation runs is seen. While a trace is open, the reading calls below note their path in it
// with its identity taken just before they act (a folder listed, with its
// entries). A program run while one is open (io/process) marks it
// untraceable: what that program read is not known here.

/** What one traced computation looked at: the paths it read or asked about and the folders it listed, each as it was when first looked at, and whether it ran something no trace sees. */
export interface ReadTrace {
  /** Absolute paths a read, a stat or an existence check named, each with its identity (inode, size, modification and change times; or absent) taken before the first such call. */
  paths: Map<string, string>;
  /** Absolute paths of the folders it listed, each with its entries (sorted names, a folder marked) taken before the first listing. */
  listed: Map<string, string>;
  /** Why the computation cannot be traced (a program it ran), or none. */
  untraceable?: string;
}

const openTraces: ReadTrace[] = [];

/**
 * A path's identity: absent, or its inode, size, modification and change
 * times as one string — the form the spec store signs a document by. Moves
 * whenever its content is written; never throws.
 */
function identityOf(path: string, look: (path: string) => fs.Stats | undefined = (p) => fs.statSync(p, { throwIfNoEntry: false })): string {
  let st: fs.Stats | undefined;
  try {
    st = look(path);
  } catch {
    return 'unreadable';
  }
  if (!st) return 'absent';
  return `${st.isDirectory() ? 'folder ' : ''}${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

/** A folder's entries as one string: each name sorted, a folder's marked with a trailing slash; absent when it cannot be listed. Never throws. */
function listingOf(dir: string, look: (dir: string) => fs.Dirent[] = (d) => fs.readdirSync(d, { withFileTypes: true })): string {
  try {
    return look(dir).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort().join('|');
  } catch {
    return '(absent)';
  }
}

function noteRead(path: string): void {
  if (openTraces.length === 0) return;
  const key = nodePath.resolve(path);
  let identity: string | undefined;
  for (const trace of openTraces) {
    if (trace.paths.has(key)) continue;
    identity ??= identityOf(key, statLook);
    trace.paths.set(key, identity);
  }
}

function noteListed(dir: string): void {
  if (openTraces.length === 0) return;
  const key = nodePath.resolve(dir);
  let listing: string | undefined;
  for (const trace of openTraces) {
    if (trace.listed.has(key)) continue;
    listing ??= listingOf(key, entriesLook);
    trace.listed.set(key, listing);
  }
}

/**
 * The first path of a trace that is no longer what it was when the traced
 * computation first looked at it — a file written or removed, a folder that
 * gained or lost an entry — or none when everything stands. What tells a
 * result computed from inputs that moved while it ran: it always asks the
 * disk, never an open read window.
 */
export function movedSince(trace: ReadTrace): string | undefined {
  for (const [path, identity] of trace.paths) if (identityOf(path) !== identity) return path;
  for (const [dir, listing] of trace.listed) if (listingOf(dir) !== listing) return dir;
  return undefined;
}

/** Open a read trace: every read from now until it is closed is noted in it. Traces nest: an outer trace sees an inner one's reads. */
export function openReadTrace(): ReadTrace {
  const trace: ReadTrace = { paths: new Map(), listed: new Map() };
  openTraces.push(trace);
  return trace;
}

/** Close a read trace: later reads are no longer noted in it. Closing one already closed changes nothing. */
export function closeReadTrace(trace: ReadTrace): void {
  const at = openTraces.lastIndexOf(trace);
  if (at >= 0) openTraces.splice(at, 1);
}

/** Mark every open trace untraceable for this reason (a program run, whose reads no trace sees). */
export function markUntraceable(reason: string): void {
  for (const trace of openTraces) trace.untraceable ??= reason;
}

// -- Reading ----------------------------------------------------------------

/** Whether a path exists (a file, a folder, or anything else). */
export function exists(path: string): boolean {
  noteRead(path);
  if (openWindows === 0) return fs.existsSync(path);
  try {
    return statLook(path) !== undefined;
  } catch {
    return false;
  }
}

/** A file's content as UTF-8 text. Throws as readFileSync does. */
export function readText(path: string): string {
  noteRead(path);
  return fs.readFileSync(path, 'utf8');
}

/** A file's content as bytes, unchanged. Throws as readFileSync does (an absent file, a folder). */
export function readBytes(path: string): Buffer {
  noteRead(path);
  return fs.readFileSync(path);
}

/** The names in a folder (not recursive), in the order the filesystem gives them. */
export function list(dir: string): string[] {
  noteListed(dir);
  return openWindows === 0 ? fs.readdirSync(dir) : entriesLook(dir).map((e) => e.name);
}

/** The entries in a folder with their kinds (isFile, isDirectory, isSymbolicLink). */
export function listEntries(dir: string): DirEntry[] {
  noteListed(dir);
  return entriesLook(dir);
}

/** What a path is, following links. Throws when it is absent. */
export function stat(path: string): FileStat {
  noteRead(path);
  // An absent path throws as statSync words it.
  return statLook(path) ?? fs.statSync(path);
}

/** What a path is, following links; undefined when it is absent (other errors throw). */
export function statOrNull(path: string): FileStat | undefined {
  noteRead(path);
  return statLook(path);
}

/** What a path is without following a link. Throws when it is absent. */
export function lstat(path: string): FileStat {
  noteRead(path);
  return looked(looks.lstats, path, () => fs.lstatSync(path));
}

/** The path with every link resolved. Throws when it is absent. */
export function realPath(path: string): string {
  noteRead(path);
  return looked(looks.reals, path, () => fs.realpathSync(path));
}

/** The path with every link resolved, by the operating system's own resolver (the spelling of the real case on Windows). */
export function realPathNative(path: string): string {
  noteRead(path);
  return looked(looks.nativeReals, path, () => fs.realpathSync.native(path));
}

/** Where a symbolic link points. Throws when the path is not a link. */
export function readLink(path: string): string {
  noteRead(path);
  return fs.readlinkSync(path);
}

/** Throws unless the process may write to the path. */
export function checkWritable(path: string): void {
  fs.accessSync(path, fs.constants.W_OK);
}

// -- Writing ----------------------------------------------------------------

/** What a file write takes: `mode` sets the permission bits of a file the write creates. */
export interface WriteOptions {
  mode?: number;
}

/** Write text (UTF-8) to a file, replacing it; `mode` sets the permission bits of a file this creates. */
export function writeText(path: string, text: string, options?: WriteOptions): void {
  changing(() => fs.writeFileSync(path, text, options));
}

/** Write bytes to a file, replacing it; `mode` sets the permission bits of a file this creates. */
export function writeBytes(path: string, bytes: Uint8Array, options?: WriteOptions): void {
  changing(() => fs.writeFileSync(path, bytes, options));
}

/** Make a folder and every missing folder above it; an existing folder is no error. */
export function ensureDir(dir: string): void {
  changing(() => fs.mkdirSync(dir, { recursive: true }));
}

/** Make one folder whose parent exists. Throws when it exists or the parent is missing. */
export function makeDir(dir: string): void {
  changing(() => fs.mkdirSync(dir));
}

/** Make a folder with a unique name from a prefix (the prefix's folder must exist) and answer its path. */
export function makeTempDir(prefix: string): string {
  return changing(() => fs.mkdtempSync(prefix));
}

/** Move or rename a file or folder. Throws as renameSync does. */
export function rename(from: string, to: string): void {
  changing(() => fs.renameSync(from, to));
}

/** Copy one file, replacing the destination when it exists. Throws as copyFileSync does. */
export function copyFile(from: string, to: string): void {
  changing(() => fs.copyFileSync(from, to));
}

/** Whether a copy takes one source path to its destination. */
export type CopyFilter = (source: string, destination: string) => boolean;

/** What a folder copy takes; the same names as fs.cpSync's, passed through. */
export interface CopyOptions {
  recursive?: boolean;
  force?: boolean;
  errorOnExist?: boolean;
  filter?: CopyFilter;
  /** Copy what a link points at, a link to a file included, never the link itself. */
  dereference?: boolean;
}

/**
 * Copy a file or (with `recursive`) a folder. A `dereference` copy is walked
 * here: fs.cpSync leaves a link to a file inside a copied folder a link on some
 * of the Node releases wairon supports.
 */
export function copy(from: string, to: string, options?: CopyOptions): void {
  changing(() => {
    if (options?.dereference) copyFollowing(from, to, options, new Set());
    else fs.cpSync(from, to, options);
  });
}

/** One path of a link-following copy; `above` holds the real folders being copied on the way to it. */
function copyFollowing(from: string, to: string, options: CopyOptions, above: Set<string>): void {
  if (options.filter && !options.filter(from, to)) return;
  if (!fs.statSync(from).isDirectory()) {
    if (options.force === false && fs.existsSync(to)) {
      if (options.errorOnExist) throw new Error(`cannot copy to "${to}": it exists`);
      return;
    }
    fs.mkdirSync(nodePath.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    return;
  }
  if (!options.recursive) throw new Error(`cannot copy the folder "${from}" without recursive`);
  const real = fs.realpathSync(from);
  if (above.has(real)) throw new Error(`cannot copy "${from}": it leads back to a folder being copied`);
  above.add(real);
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) copyFollowing(nodePath.join(from, name), nodePath.join(to, name), options, above);
  above.delete(real);
}

/** Set a file's permission bits (mode). Throws as chmodSync does, an absent file among it. */
export function chmod(path: string, mode: number): void {
  changing(() => fs.chmodSync(path, mode));
}

/** Make a symbolic link at `path` pointing at `target`. */
export function symlink(target: string, path: string): void {
  changing(() => fs.symlinkSync(target, path));
}

// -- Removing ---------------------------------------------------------------

/** Remove a file or a whole folder tree; an absent path is no error. */
export function remove(path: string): void {
  changing(() => fs.rmSync(path, { recursive: true, force: true }));
}

/** Remove a file; an absent path is no error (a folder throws). */
export function removeFileIfPresent(path: string): void {
  changing(() => fs.rmSync(path, { force: true }));
}

/** What removing an existing path takes: `recursive` removes a folder tree. */
export interface RemoveOptions {
  recursive?: boolean;
}

/** Remove a path that must exist: a file, or with `recursive` a folder tree. Throws when it is absent. */
export function removeExisting(path: string, options?: RemoveOptions): void {
  changing(() => (options?.recursive ? fs.rmSync(path, { recursive: true }) : fs.rmSync(path)));
}

/** Remove a file with unlink. Throws when it is absent. */
export function removeFile(path: string): void {
  changing(() => fs.unlinkSync(path));
}

/** Remove a file in the background; whether it worked is not waited for or reported. */
export function removeFileLater(path: string): void {
  fs.unlink(path, () => refreshReadWindow());
}

/** Remove an empty folder. Throws when it is absent or holds anything. */
export function removeEmptyDir(dir: string): void {
  changing(() => fs.rmdirSync(dir));
}

// -- Descriptors and streams (the lock and durable-write code) ---------------

/** An open file: the number the operating system gives it. Close it with closeDescriptor. */
export type Descriptor = number;

/** Open an existing file (or folder) for reading and answer its descriptor. Throws when it is absent. */
export function openForRead(path: string): Descriptor {
  noteRead(path);
  return fs.openSync(path, 'r');
}

/** Open a file for writing, emptying it or creating it. */
export function openForWrite(path: string): Descriptor {
  return changing(() => fs.openSync(path, 'w'));
}

/** Create a file and open it for writing; throws EEXIST when the name is taken. */
export function openNew(path: string): Descriptor {
  return changing(() => fs.openSync(path, 'wx'));
}

/** Write text or bytes at the descriptor's position. */
export function writeDescriptor(fd: Descriptor, data: string | Uint8Array): void {
  changing(() => (typeof data === 'string' ? fs.writeSync(fd, data) : fs.writeSync(fd, data)));
}

/** Read up to `length` bytes from the start of an open file into `buffer`; answers how many were read. */
export function readDescriptorHead(fd: Descriptor, buffer: Uint8Array, length: number): number {
  return fs.readSync(fd, buffer, 0, length, 0);
}

/** Flush an open file's content to the disk. */
export function syncDescriptor(fd: Descriptor): void {
  fs.fsyncSync(fd);
}

/** Close an open descriptor; it must not be used again. Throws as closeSync does. */
export function closeDescriptor(fd: Descriptor): void {
  fs.closeSync(fd);
}

/** A stream that writes a file, as node fs answers it. */
export type WriteStream = fs.WriteStream;

/** A stream that writes a file, creating or emptying it. */
export function openWriteStream(path: string): WriteStream {
  return changing(() => fs.createWriteStream(path));
}

// -- Watching -----------------------------------------------------------------

/** Told that a file below a watched directory was created, changed or removed (path relative to the directory, forward slashes). */
export type ChangeListener = (path: string) => void;

/** Ends a watch; calling it again does nothing. */
export type StopWatching = () => void;

/**
 * Whether a watch event is a real change of the entry: fs.watch on Windows also
 * reports a file that was only read (its last-access time moved), and a reader
 * must not see that as a change. An entry's change and modification times move
 * on a write, a metadata change, a create or a remove, never on a read: the
 * event is a change when they differ from the last ones seen, when the entry is
 * new since the watch started, or when it is gone. A rename event is always one.
 */
function changeFilter(): (event: string, file: string) => boolean {
  const started = Date.now();
  const seen = new Map<string, string>();
  return (event, file) => {
    if (event === 'rename') {
      seen.delete(file);
      return true;
    }
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(file, { throwIfNoEntry: false });
    } catch {
      st = undefined;
    }
    if (!st) {
      seen.delete(file);
      return true;
    }
    const sig = `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
    const prev = seen.get(file);
    seen.set(file, sig);
    // Not seen before: a change only when it was written after the watch started (a small margin
    // for clocks with a coarse resolution).
    if (prev === undefined) return Math.max(st.mtimeMs, st.ctimeMs) >= started - 1000;
    return prev !== sig;
  };
}

/**
 * Watch a directory and everything below it (fs.watch, recursive). Each change
 * calls `onChange` with the changed path relative to `dir`, forward-slashed; a
 * file that was only read is no change. A watch that cannot start answers a stop
 * function that does nothing.
 */
export function watchTree(dir: string, onChange: ChangeListener): StopWatching {
  let watcher: fs.FSWatcher;
  const changed = changeFilter();
  try {
    watcher = fs.watch(dir, { recursive: true }, (event, name) => {
      if (name === null || name === undefined) {
        onChange('');
        return;
      }
      const rel = String(name);
      if (!changed(event, nodePath.join(dir, rel))) return;
      onChange(rel.split('\\').join('/'));
    });
  } catch {
    return () => {};
  }
  // An error after start (the folder removed) ends the watch quietly.
  watcher.on('error', () => { try { watcher.close(); } catch { /* already closed */ } });
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    try { watcher.close(); } catch { /* already closed */ }
  };
}

/**
 * Watch one directory without descending (fs.watch, not recursive). Each change
 * calls `onChange` with the entry's name (the empty string when the event has
 * none); an entry that was only read is no change. A watch that cannot start
 * answers a stop function that does nothing; an error after start closes it
 * quietly.
 */
export function watchFolder(dir: string, onChange: ChangeListener): StopWatching {
  let watcher: fs.FSWatcher;
  const changed = changeFilter();
  try {
    watcher = fs.watch(dir, (event, name) => {
      if (name === null || name === undefined) {
        onChange('');
        return;
      }
      if (!changed(event, nodePath.join(dir, String(name)))) return;
      onChange(String(name));
    });
  } catch {
    return () => {};
  }
  watcher.on('error', () => { try { watcher.close(); } catch { /* already closed */ } });
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    try { watcher.close(); } catch { /* already closed */ }
  };
}

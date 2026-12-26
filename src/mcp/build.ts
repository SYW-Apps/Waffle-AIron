// ---------------------------------------------------------------------------
// mcp_build_adapter — the wairon build a running MCP server was started from,
// as it now stands on disk.
//
// A long-running MCP server keeps the Zod schemas it was started with. After a
// rebuild, a write through the OLD process silently strips every field a newer
// schema added — that destroyed spec data three times. This module is the only
// I/O the guard needs: a stamp of the entry file, whether it changed, and the
// schema fingerprint the build on disk computes for ITSELF, read in a child
// process so this process never loads a second copy of wairon and never
// mistakes its own in-memory schemas for the new ones.
//
// The stamped entry is the dispatcher the process was started through
// (dist/cli/index.js, src/cli/index.ts from source, the executable when
// packaged), resolved with realpath. This module is part of the relay's small
// bundle (dist/cli/relay.js): it imports node built-ins and the io mechanics only.
// ---------------------------------------------------------------------------

import * as crypto from 'crypto';
import * as path from 'path';
import * as files from '../io/files.js';
import * as processes from '../io/process.js';
import { isNewerVersion } from '../utils/version.js';

/** What a wairon run from source stands for beyond its dispatcher: every file under the package's src/ (source_fingerprint). */
export interface SourceFingerprint {
  /** The sha256, hex, over the sorted (relative path, mtimeMs, size) list of the files under the package's src/. */
  digest: string;
}

export interface BuildStamp {
  path: string;
  mtimeMs: number;
  size: number;
  /** The stamp is of a packaged executable, which cannot be asked for its fingerprint. */
  packaged?: boolean;
  /** Run from source only: the source fingerprint of the dispatcher's package when the stamp was taken. */
  source?: SourceFingerprint;
}

/** Whether this process runs from a packaged executable (its modules in the executable's snapshot). */
function runsPackaged(): boolean {
  return typeof (process as { pkg?: unknown }).pkg !== 'undefined';
}

/** A path with every link resolved: the operating system's own resolver on Windows (the real case), node's elsewhere. */
function resolvedPath(p: string): string {
  return process.platform === 'win32' ? files.realPathNative(p) : files.realPath(p);
}

/**
 * Stamp a build entry file under its resolved path; null when it cannot be resolved or stat'd. In a
 * packaged executable the entry lives in the snapshot, which never changes however the executable is
 * replaced: the executable is stamped instead. Run from source (a TypeScript entry), the stamp also
 * carries the source fingerprint of the entry's package.
 */
export function captureBuildStamp(entryPath: string): BuildStamp | null {
  const packaged = runsPackaged();
  try {
    const stamped = resolvedPath(packaged ? process.execPath : entryPath);
    const s = files.stat(stamped);
    const source = !packaged && stamped.endsWith('.ts') ? sourceFingerprintOf(stamped) : null;
    return {
      path: stamped, mtimeMs: s.mtimeMs, size: s.size,
      ...(packaged ? { packaged: true } : {}),
      ...(source ? { source } : {}),
    };
  } catch {
    return null;
  }
}

/** True once the stamped entry file changed on disk (rebuild/update since start), or, run from source, any file under src/. */
export function isBuildStale(stamp: BuildStamp | null): boolean {
  if (!stamp) return false;
  try {
    const s = files.stat(stamp.path);
    if (s.mtimeMs !== stamp.mtimeMs || s.size !== stamp.size) return true;
  } catch {
    return false;
  }
  if (!stamp.source) return false;
  const now = cachedSourceFingerprint(stamp.path);
  return now !== null && now.digest !== stamp.source.digest;
}

/** How long a walk of src/, and a failed fingerprint read, is reused: a burst of calls walks once. */
const SOURCE_WALK_TTL_MS = 2000;

/** The last walk of each package folder's src/, and when it was taken. */
const sourceWalks = new Map<string, { at: number; fingerprint: SourceFingerprint }>();

/** The source fingerprint of an entry's package, reused for at most SOURCE_WALK_TTL_MS per package folder. */
function cachedSourceFingerprint(entryPath: string): SourceFingerprint | null {
  const pkg = packageFolderOf(entryPath);
  if (pkg === null) return null;
  const hit = sourceWalks.get(pkg);
  if (hit && Date.now() - hit.at < SOURCE_WALK_TTL_MS) return hit.fingerprint;
  const fingerprint = sourceFingerprintAt(pkg);
  sourceWalks.set(pkg, { at: Date.now(), fingerprint });
  return fingerprint;
}

/** The source fingerprint of the package an entry file belongs to (found from the entry, never the working folder). */
function sourceFingerprintOf(entryPath: string): SourceFingerprint | null {
  const pkg = packageFolderOf(entryPath);
  if (pkg === null) return null;
  const fingerprint = sourceFingerprintAt(pkg);
  sourceWalks.set(pkg, { at: Date.now(), fingerprint });
  return fingerprint;
}

/** The nearest folder above a file holding a package.json, or null when there is none. */
function packageFolderOf(file: string): string | null {
  let dir = path.dirname(file);
  for (;;) {
    if (files.exists(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The sha256 over the sorted (relative path, mtimeMs, size) list of every file under the package's
 * src/, and of its package.json and package-lock.json when present (so an npm install changes it).
 */
function sourceFingerprintAt(packageFolder: string): SourceFingerprint {
  const src = path.join(packageFolder, 'src');
  const rows: string[] = [];
  for (const manifest of ['package.json', 'package-lock.json']) {
    const s = files.statOrNull(path.join(packageFolder, manifest));
    if (s) rows.push(`../${manifest}\u0000${s.mtimeMs}\u0000${s.size}`);
  }
  const walk = (dir: string, rel: string): void => {
    let entries: files.DirEntry[];
    try { entries = files.listEntries(dir); } catch { return; }
    for (const entry of entries) {
      const relPath = rel === '' ? entry.name : `${rel}/${entry.name}`;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full, relPath); continue; }
      if (!entry.isFile()) continue;
      const s = files.statOrNull(full);
      if (s) rows.push(`${relPath}\u0000${s.mtimeMs}\u0000${s.size}`);
    }
  };
  walk(src, '');
  rows.sort();
  return { digest: crypto.createHash('sha256').update(rows.join('\n')).digest('hex') };
}

/**
 * One answer per on-disk version of an entry file (and, run from source, per source fingerprint). A
 * rebuild changes the key, so it costs exactly one child process; a failure is kept for
 * SOURCE_WALK_TTL_MS under its key, so a half-written build is not asked on every guarded call, and
 * the first call after that tries again.
 */
const fingerprintCache = new Map<string, string>();
const fingerprintFailures = new Map<string, { at: number; error: Error }>();

/**
 * The schema fingerprint the build now on disk computes for itself.
 *
 * Throws, naming the module and the cause, when that build cannot be loaded or
 * answers no fingerprint — a half-written build, or one older than the
 * fingerprint itself. The caller decides what an unreadable build means.
 */
export function readBuildFingerprint(stamp: BuildStamp): string {
  if (stamp.packaged) {
    throw new Error(`the executable at ${stamp.path} was replaced, and a packaged executable cannot be asked for its schema fingerprint`);
  }
  const current = files.stat(stamp.path);
  const source = stamp.source ? cachedSourceFingerprint(stamp.path) : null;
  const key = `${stamp.path}|${current.mtimeMs}|${current.size}|${source?.digest ?? ''}`;
  const cached = fingerprintCache.get(key);
  if (cached !== undefined) return cached;
  const failed = fingerprintFailures.get(key);
  if (failed && Date.now() - failed.at < SOURCE_WALK_TTL_MS) throw failed.error;

  try {
    const printed = askFingerprint(fingerprintModuleFor(stamp.path));
    fingerprintCache.set(key, printed);
    fingerprintFailures.delete(key);
    return printed;
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    fingerprintFailures.set(key, { at: Date.now(), error });
    throw error;
  }
}

/** Run node on a module in a child process and answer the schema fingerprint its export prints. */
function askFingerprint(modulePath: string): string {
  // A TypeScript module (a dev server run through tsx) needs this process's
  // loader flags to be required at all; a built bundle needs none, and a
  // bundle is what a server normally runs.
  const loaderFlags = modulePath.endsWith('.ts') ? process.execArgv : [];
  let printed: string;
  try {
    printed = processes.run(
      process.execPath,
      [...loaderFlags, '-e', 'const m = require(process.argv[1]); process.stdout.write(String(m.schemaFingerprint()));', modulePath],
      { timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    ).trim();
  } catch (e) {
    // Node prints the failing source line first; the error itself is the line
    // that names one, which is the part worth repeating.
    const stderr = String((e as { stderr?: unknown }).stderr ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const cause = stderr.find((l) => /^[A-Za-z]*Error\b/.test(l)) ?? stderr[0] ?? (e as Error).message;
    throw new Error(`the build at ${modulePath} could not be asked for its schema fingerprint (${cause})`);
  }
  if (!printed) throw new Error(`the build at ${modulePath} answered no schema fingerprint`);
  return printed;
}

/**
 * The module that can answer for the build a stamped entry file belongs to:
 * the package's library entry when the file sits inside a built @wairon/cli
 * package (the CLI entry runs the CLI when required, the library entry only
 * exports), src/index.ts when the file is the source dispatcher
 * src/cli/index.ts (the dispatcher only dispatches), else the stamped module
 * itself.
 */
function fingerprintModuleFor(entryPath: string): string {
  let dir = path.dirname(entryPath);
  for (;;) {
    const manifest = path.join(dir, 'package.json');
    if (files.exists(manifest)) {
      const inPackage = path.relative(dir, entryPath).split(path.sep).join('/');
      if (inPackage === 'src/cli/index.ts') return path.join(dir, 'src', 'index.ts');
      try {
        const pkg = JSON.parse(files.readText(manifest)) as { name?: string; main?: string };
        const inDist = path.relative(path.join(dir, 'dist'), entryPath);
        if (pkg.name === '@wairon/cli' && pkg.main && !inDist.startsWith('..') && !path.isAbsolute(inDist)) {
          return path.resolve(dir, pkg.main);
        }
      } catch { /* an unreadable manifest answers for nothing */ }
      return entryPath;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return entryPath;
    dir = parent;
  }
}

/** The release that last wrote a project, and the file that carries its mark. */
export interface NewerWriter {
  file: string;
  version: string;
}

/** The wairon-version stamp a generated file carries (`<!-- wairon-version: X -->`). */
const STAMP_IN_FILE = /<!--\s*wairon-version:\s*([^\s]+)\s*-->/;

/**
 * The newest release that left its mark on this project, when it is NEWER than
 * `running`: the release stamped on the approval (.wai/lock.json) or on a
 * generated guide (.claude/CLAUDE.md, .wai/context/wairon-guide.md). A server
 * older than the wairon that last wrote the project is the usual sign of two
 * installs on one machine, where the `wairon` an assistant launches is not the
 * one the developer runs. Null when nothing newer is found or no file can be
 * read: only the stamps already on disk are read, nothing is executed.
 */
export function findNewerWriter(root: string, running: string): NewerWriter | null {
  let newest: NewerWriter | null = null;
  for (const file of MARKED_FILES) {
    const version = markedVersion(root, file);
    if (version === null || !isNewerVersion(running, version)) continue;
    if (newest === null || isNewerVersion(newest.version, version)) newest = { file, version };
  }
  return newest;
}

/** The files that carry the mark of the release that wrote them, relative to the project root. */
const MARKED_FILES = ['.wai/lock.json', '.claude/CLAUDE.md', '.wai/context/wairon-guide.md'];

/** The release a marked file names (the approval's validatorVersion, a guide's stamp), or null when the file is missing, unreadable or names no wairon version. */
function markedVersion(root: string, file: string): string | null {
  try {
    const text = files.readText(path.join(root, ...file.split('/')));
    const version = file.endsWith('.json') ? (JSON.parse(text) as { validatorVersion?: unknown }).validatorVersion : STAMP_IN_FILE.exec(text)?.[1];
    return typeof version === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

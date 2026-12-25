import { processes, gitHead } from '../../io/index.js';
import * as crypto from 'crypto';
import { files } from '../../io/index.js';
import * as os from 'os';
import * as path from 'path';
import { WaironError } from '../../utils/errors.js';

// ---------------------------------------------------------------------------
// git_source_adapter (sdd_core) — the only block that talks to git for stage
// 8's sources. It materializes a repository at one commit into wairon's
// content-addressed fetch cache, resolves a ref to the commit it names now,
// and reads the commit of a work tree on disk.
//
// The cache lives outside every project tree — WAIRON_CACHE_DIR, else the OS
// user cache directory — under git/<sha256 of the URL>/<commit>, so nothing
// fetched is ever committed with a project. An entry is written to a temporary
// directory and renamed into place, so a cut-short fetch never leaves half a
// commit; and an entry is immutable, because a commit's content never changes.
// Offline, a cached commit serves exactly as online; an uncached one is
// unavailable, never a pass. A verdict never resolves a ref: only pinning and
// updating do.
// ---------------------------------------------------------------------------

/** Thrown when a git source cannot be read: offline, refused, an unknown commit or ref, a missing dir. */
export class SourceUnavailable extends WaironError {
  constructor(message: string) {
    super(message);
    this.name = 'SourceUnavailable';
  }
}

/** The OS user cache directory wairon's cache lives under when WAIRON_CACHE_DIR is not set. */
function osUserCache(): string {
  if (process.platform === 'win32') return process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches');
  return process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache');
}

/** The cache root, resolved once per setting of WAIRON_CACHE_DIR. */
const cacheRoots = new Map<string, string>();
function cacheRoot(): string {
  const setting = process.env.WAIRON_CACHE_DIR ?? '';
  let root = cacheRoots.get(setting);
  if (root === undefined) {
    root = setting !== '' ? path.resolve(setting) : path.join(osUserCache(), 'wairon');
    cacheRoots.set(setting, root);
  }
  return root;
}

/**
 * git, never prompting for credentials: an unattended run fails rather than hangs.
 * Every call runs with core.longpaths on: a cache entry sits several hash-named
 * folders deep, past the Windows path limit under a long cache root, and a
 * checkout there fails ("unpack-objects failed") unless git may use long paths.
 * The setting is read only on Windows; elsewhere it changes nothing.
 */
function git(args: string[], cwd?: string): string {
  return processes.run('git', ['-c', 'core.longpaths=true', ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' },
  });
}

/**
 * git reading the history of the work tree holding a directory: its answer
 * depends only on that checkout's refs and shallow cut (commits never change),
 * which are read first through the files adapter, so a caller tracing its
 * reads (the validation memo) sees what the answer depends on.
 */
function historyGit(args: string[], directory: string): string {
  gitHead.readHistoryState(directory);
  return processes.run('git', ['-c', 'core.longpaths=true', ...args], {
    cwd: directory,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' },
    readsNoted: true,
  });
}

/** Why a git call failed, in one line: its stderr when it gave one. */
function reasonOf(e: unknown): string {
  const stderr = (e as { stderr?: unknown })?.stderr;
  const text = typeof stderr === 'string' && stderr.trim() !== '' ? stderr : e instanceof Error ? e.message : String(e);
  return text.trim().split(/\r?\n/).filter((l) => l.trim() !== '').slice(-1)[0] ?? 'git failed';
}

/** The cache directory of one commit of one repository. */
export function cacheEntryOf(url: string, commit: string): string {
  const repo = crypto.createHash('sha256').update(url).digest('hex');
  return path.join(cacheRoot(), 'git', repo, commit);
}

/** `dir` inside an entry, refused when the commit does not hold it. */
function within(entry: string, url: string, commit: string, dir: string | undefined): string {
  const at = dir ? path.join(entry, dir) : entry;
  if (!files.exists(at)) {
    throw new SourceUnavailable(`the commit ${commit} of ${url} holds no "${dir}"`);
  }
  return at;
}

/**
 * Fetch exactly the commit into a fresh repository at `tmp`, falling back to a
 * full fetch when the remote refuses a commit by id: its branches, its
 * remote-tracking branches and its tags, so a commit a local repository (a
 * sibling checkout) reaches only through origin/<branch> is found too.
 */
function fetchInto(tmp: string, url: string, commit: string): void {
  git(['init', '-q'], tmp);
  try {
    git(['fetch', '-q', '--depth', '1', url, commit], tmp);
  } catch {
    // A remote that does not serve a commit by id still serves its refs.
    git(['fetch', '-q', url, '+refs/heads/*:refs/remotes/source/*', '+refs/remotes/*:refs/remotes/source-tracking/*', '+refs/tags/*:refs/tags/*'], tmp);
  }
  git(['-c', 'advice.detachedHead=false', 'checkout', '-q', commit], tmp);
  // The entry is content only: the commit's tree, never a repository a later read could move.
  files.remove(path.join(tmp, '.git'));
}

/**
 * igit_source_adapter.fetch — the cache directory holding `dir` of the
 * repository at exactly that commit, fetching it (that commit only, shallow)
 * when the cache does not hold it yet. Throws SourceUnavailable naming why when
 * it cannot. A cached commit is answered without touching the network, and a
 * failed fetch leaves the cache exactly as it was.
 */
export function fetch(url: string, commit: string, dir?: string): string {
  const entry = cacheEntryOf(url, commit);
  if (files.exists(entry)) return within(entry, url, commit, dir);
  files.ensureDir(path.dirname(entry));
  const tmp = `${entry}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  files.ensureDir(tmp);
  try {
    fetchInto(tmp, url, commit);
    try {
      files.rename(tmp, entry);
    } catch (e) {
      // A concurrent fetch that won the rename holds the same content.
      if (!files.exists(entry)) throw e;
      files.remove(tmp);
    }
  } catch (e) {
    files.remove(tmp);
    // A repository folder this fetch created and nothing filled goes with it.
    if (files.list(path.dirname(entry)).length === 0) files.removeEmptyDir(path.dirname(entry));
    throw e instanceof SourceUnavailable ? e : new SourceUnavailable(`cannot fetch ${commit} of ${url}: ${reasonOf(e)}`);
  }
  return within(entry, url, commit, dir);
}

/**
 * igit_source_adapter.resolve — the full commit a ref names on the remote now
 * (the remote's default branch when no ref is given). Network; throws
 * SourceUnavailable when the remote cannot be reached or lists no such ref.
 * Called only by pinning and updating, never by a validate.
 */
export function resolve(url: string, ref?: string): string {
  let listed: string;
  try {
    listed = git(['ls-remote', url, ref ?? 'HEAD']);
  } catch (e) {
    throw new SourceUnavailable(`cannot reach ${url}: ${reasonOf(e)}`);
  }
  const wanted = commitListed(listed, ref ?? 'HEAD');
  if (!wanted) throw new SourceUnavailable(`${url} lists no ref "${ref ?? 'HEAD'}"`);
  return wanted;
}

/** The commit ls-remote listed for a ref: HEAD, a branch, or a tag (its peeled commit first). */
function commitListed(listed: string, ref: string): string | undefined {
  const lines = listed.split(/\r?\n/).filter((l) => l.trim() !== '').map((l) => l.split(/\s+/));
  const names = [ref, `refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`];
  for (const name of names) {
    const line = lines.find(([, listedName]) => listedName === name);
    if (line) return line[0];
  }
  return undefined;
}

/**
 * igit_source_adapter.head — the commit checked out in the work tree that
 * holds a directory, or null when the directory is in no git work tree (or git
 * is not installed). No network; provenance only.
 */
export function head(directory: string): string | null {
  try {
    return historyGit(['rev-parse', 'HEAD'], directory).trim() || null;
  } catch {
    return null;
  }
}

/**
 * igit_source_adapter.repositoryRoot — the root of the git work tree holding a
 * directory: the nearest ancestor (the directory itself included) holding a
 * `.git` entry, a directory or a worktree's file; null when none does. A
 * filesystem walk, no git process: what tells a producer in another
 * repository (whose commit a pin records) from a same-repository one.
 */
export function repositoryRoot(directory: string): string | null {
  let at = path.resolve(directory);
  for (;;) {
    if (files.exists(path.join(at, '.git'))) return at;
    const up = path.dirname(at);
    if (up === at) return null;
    at = up;
  }
}


/**
 * igit_source_adapter.lastCommitOf — the last commit of the work tree holding
 * a directory that changed the file at `pathspec` (relative to the
 * directory), committed at or before `until` when given, or null when none
 * did, the directory is in no work tree or git is not installed. Null too when
 * the commit found is where a shallow clone's history is cut (no parent here,
 * and the clone is shallow): git reports every file as changed there, so the
 * real last change may lie before the cut. No network.
 */
export function lastCommitOf(directory: string, pathspec: string, until?: Date): string | null {
  try {
    // Second precision, as git records committer times: a commit at the very moment named still counts.
    const bound = until ? [`--until=${until.toISOString().replace(/\.\d{3}Z$/, 'Z')}`] : [];
    const [commit, ...parents] = historyGit(['log', '-1', '--format=%H %P', ...bound, '--', pathspec], directory).trim().split(/\s+/).filter(Boolean);
    if (!commit) return null;
    return parents.length === 0 && isShallow(directory) ? null : commit;
  } catch {
    return null;
  }
}

/**
 * igit_source_adapter.isShallow — whether the work tree holding a directory is
 * a shallow clone, its history cut before its first commit; false when the
 * directory is in no work tree or git is not installed. No network.
 */
export function isShallow(directory: string): boolean {
  try {
    return historyGit(['rev-parse', '--is-shallow-repository'], directory).trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * igit_source_adapter.fileAt — the content of the file at `pathspec` (relative
 * to the directory) as `commit` of the work tree holding the directory has it,
 * or null when the commit does not hold it, the directory is in no work tree or
 * git is not installed. No network, no credential prompt.
 */
export function fileAt(directory: string, commit: string, pathspec: string): string | null {
  try {
    const prefix = historyGit(['rev-parse', '--show-prefix'], directory).trim();
    const joined = `${prefix}${pathspec}`.split('\\').join('/');
    return historyGit(['show', `${commit}:${joined}`], directory);
  } catch {
    return null;
  }
}

/**
 * igit_source_adapter.commitTime —the committer time of a commit in the work
 * tree holding a directory, or null when the commit is unknown there, the
 * directory is in no work tree or git is not installed. No network.
 */
export function commitTime(directory: string, commit: string): Date | null {
  try {
    const at = new Date(historyGit(['show', '-s', '--format=%cI', commit], directory).trim());
    return Number.isNaN(at.getTime()) ? null : at;
  } catch {
    return null;
  }
}

/**
 * igit_source_adapter.commitOf — the full commit a ref (a branch, tag or
 * commit) names in the work tree holding a directory, or null when it names
 * none. No network.
 */
export function commitOf(directory: string, ref: string): string | null {
  try {
    return historyGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], directory).trim() || null;
  } catch {
    return null;
  }
}

/** The cache's full-history mirror folder of one repository: beside its commit entries. */
function mirrorFolderOf(url: string): string {
  return cacheEntryOf(url, 'mirror.git');
}

/**
 * igit_source_adapter.mirror — the cache's full-history mirror of a repository
 * (every branch with its whole history, a bare repository nothing checks out).
 * With fetch, it is cloned when the cache does not hold it and brought up to
 * date (branches added, moved and removed as the remote has them) when it
 * does: network, throwing SourceUnavailable naming why it cannot reach the
 * remote. Without fetch, the mirror the cache holds as it is, or null when it
 * holds none: no git runs.
 */
export function mirror(url: string, fetch: boolean): string | null {
  const folder = mirrorFolderOf(url);
  const held = files.exists(path.join(folder, 'HEAD'));
  if (!fetch) return held ? folder : null;
  if (held) {
    try {
      git(['remote', 'update', '--prune'], folder);
    } catch (e) {
      // A failed update leaves the mirror as it was.
      throw new SourceUnavailable(`cannot update the mirror of ${url}: ${reasonOf(e)}`);
    }
    return folder;
  }
  files.ensureDir(path.dirname(folder));
  const tmp = `${folder}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    git(['clone', '-q', '--mirror', url, tmp]);
    try {
      files.rename(tmp, folder);
    } catch (e) {
      // A concurrent clone that won the rename holds the same repository.
      if (!files.exists(path.join(folder, 'HEAD'))) throw e;
      files.remove(tmp);
    }
  } catch (e) {
    // A failed clone leaves no folder behind.
    if (files.exists(tmp)) files.remove(tmp);
    if (files.list(path.dirname(folder)).length === 0) files.removeEmptyDir(path.dirname(folder));
    throw new SourceUnavailable(`cannot mirror ${url}: ${reasonOf(e)}`);
  }
  return folder;
}

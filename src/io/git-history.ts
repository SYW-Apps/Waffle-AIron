import * as processes from './process.js';

// ---------------------------------------------------------------------------
// io/git-history — a checkout's git history and objects, read by running git
//
// Each method is one git invocation through the process adapter (no shell),
// run in the checkout's folder, its output parsed. Nothing is checked out.
// Git's own failure is raised as it is, except where the contract answers none.
// ---------------------------------------------------------------------------

/** One commit as the history adapter reads it: its id, its author (`name <email>`) and the committer date. */
export interface GitCommit {
  commit: string;
  author: string;
  at: string;
}

function git(root: string, args: string[], input?: string): string {
  return processes.run('git', args, input === undefined ? { cwd: root } : { cwd: root, input });
}

function gitBytes(root: string, args: string[], input?: string): Uint8Array {
  return processes.runBytes('git', args, input === undefined ? { cwd: root } : { cwd: root, input });
}

function lines(text: string): string[] {
  return text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
}

function reason(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isShallow(root: string): boolean {
  return git(root, ['rev-parse', '--is-shallow-repository']).trim() === 'true';
}

function originHas(root: string, branch: string): boolean {
  try {
    return git(root, ['ls-remote', '--heads', 'origin', branch]).trim().length > 0;
  } catch (e) {
    throw new Error(`cannot ask origin for branch '${branch}': ${reason(e)}`);
  }
}

/** Delete refs/remotes/origin/<branch>; git answers success when there is no such ref. */
function pruneStale(root: string, branch: string): void {
  git(root, ['update-ref', '-d', `refs/remotes/origin/${branch}`]);
}

/** Fetch one branch from origin into origin/<branch>, deepening a shallow clone; false, fetching nothing, when origin lacks it. */
export function fetchBranch(root: string, branch: string): boolean {
  // Step 1: is the clone shallow?
  const shallow = isShallow(root);
  // Step 2: does origin have the branch?
  const has = originHas(root, branch);
  // Step 3: not cut yet?
  if (!has) {
    // Step 4: prune a stale origin/<branch> left from before origin deleted it
    pruneStale(root, branch);
    // Step 5
    return false;
  }
  // Step 6: fetch it with its whole first-parent history
  const spec = `+refs/heads/${branch}:refs/remotes/origin/${branch}`;
  try {
    git(root, ['fetch', ...(shallow ? ['--unshallow'] : []), 'origin', spec]);
  } catch (e) {
    throw new Error(`cannot fetch branch '${branch}': ${reason(e)}`);
  }
  // Step 7
  return true;
}

/** The commit a ref names now, or null when the checkout has no such ref. */
export function resolveRef(root: string, ref: string): string | null {
  try {
    // Step 1
    const out = git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).trim();
    // Step 2
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

/** The first-parent history of a commit, newest first, the commit itself included. */
export function firstParents(root: string, commit: string): string[] {
  // Step 1
  const out = git(root, ['rev-list', '--first-parent', commit]);
  // Step 2
  return lines(out);
}

/** A commit's parents in order; none for a root commit. */
export function parents(root: string, commit: string): string[] {
  // Step 1: `<commit> <parent>...`
  const out = git(root, ['rev-list', '--parents', '-n', '1', commit]);
  // Step 2
  return out.trim().split(/\s+/).slice(1).filter((p) => p.length > 0);
}

/** A commit's id, author and committer date. */
export function describe(root: string, commit: string): GitCommit {
  // Step 1
  const out = git(root, ['show', '-s', '--format=%H%x00%an <%ae>%x00%cI', commit]).replace(/\r?\n$/, '');
  const [id, author, at] = out.split('\0');
  // Step 2
  return { commit: id, author, at };
}

/** A file's bytes at a commit, or null when the commit has no such file. */
export function fileAt(root: string, commit: string, path: string): Uint8Array | null {
  try {
    // Step 1
    const bytes = gitBytes(root, ['cat-file', 'blob', `${commit}:${path}`]);
    // Step 2
    return bytes;
  } catch {
    return null;
  }
}

/** The paths of every file a commit tracks under a folder, relative to the repository root. */
export function filesAt(root: string, commit: string, folder: string): string[] {
  // Step 1
  const out = git(root, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', commit, '--', folder]);
  // Step 2
  return out.split('\0').filter((p) => p.length > 0);
}

/** The last commit at or before a commit that changed a path, or null when no commit did. */
export function lastChange(root: string, commit: string, path: string): string | null {
  // Step 1: `:(top)` makes the path relative to the repository root
  const out = git(root, ['log', '-1', '--format=%H', commit, '--', `:(top)${path}`]).trim();
  // Step 2
  return out.length > 0 ? out : null;
}

/** The checkout folder's path relative to its repository's root; empty at the root. */
export function pathInRepository(root: string): string {
  // Step 1
  const out = git(root, ['rev-parse', '--show-prefix']);
  // Step 2
  return out.trim();
}

/** Every file a commit tracks under a folder with its blob id, by path relative to the repository root. */
export function blobsAt(root: string, commit: string, folder: string): Record<string, string> {
  // Step 1: `<mode> <type> <blob>\t<path>` entries, NUL separated
  const out = git(root, ['ls-tree', '-r', '-z', '--full-tree', commit, '--', folder]);
  // Step 2
  const blobs: Record<string, string> = {};
  for (const entry of out.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    blobs[entry.slice(tab + 1)] = entry.slice(0, tab).split(' ')[2];
  }
  return blobs;
}

/** The bytes of many objects in one git process, each named by a blob id or `<commit>:<path>`; a name git has no object for is absent. */
export function readObjects(root: string, names: string[]): Record<string, Uint8Array> {
  const objects: Record<string, Uint8Array> = {};
  if (names.length === 0) return objects;
  // Step 1: one `git cat-file --batch`, the names on its input
  const raw = gitBytes(root, ['cat-file', '--batch'], names.join('\n') + '\n');
  const out = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  // Step 2: git answers in input order: `<id> <type> <size>\n<bytes>\n` or `<name> missing\n`
  let at = 0;
  let index = 0;
  while (at < out.length) {
    const eol = out.indexOf(0x0a, at);
    if (eol < 0) break;
    const header = out.toString('utf8', at, eol);
    at = eol + 1;
    const m = /^.* (?:\w+ (\d+)|missing)$/.exec(header);
    const name = names[index++];
    if (!m || m[1] === undefined) continue;
    const size = Number(m[1]);
    objects[name] = new Uint8Array(out.subarray(at, at + size));
    at += size + 1;
  }
  return objects;
}

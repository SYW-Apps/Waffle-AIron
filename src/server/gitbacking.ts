import { files } from '../io/index.js';
import * as path from 'path';
import * as crypto from 'crypto';
import { processes } from '../io/index.js';
import { resolveGitToken } from '../utils/secrets.js';
import { readJsonForUpdate, replaceFile } from '../utils/fs.js';
import { withFileLock } from '../utils/file-lock.js';
import type { GitBackingBinding } from './types.js';

// ---------------------------------------------------------------------------
// Git Backing (sdd_host): container-level backup repositories, DISTINCT from
// the per-project real-repo binding (sdd_git).
//
//   - A UNIT binding mirrors every subtree project's .wai/ tree into a
//     container repo (a repo per org/department, for teams and tenants that
//     want their own).
//   - The INSTANCE binding mirrors the hosted instance structure itself — the
//     flat JSON collections in <dataDir>/ that no per-project repo covers
//     (organization, users, permissions, roles, instance identity, project
//     records, relations, policies, approvals; credentials only as hashed
//     records) — for real backup and restore. The SECRET STORE is NEVER
//     mirrored, and live web sessions are never mirrored either (session ids
//     are bearer credentials).
//
// Composition mirrors the spec tree:
//   - GitBackingStore    : bindings collection at <dataDir>/git-backing.json.
//   - GitBackingRegistry : upsert (scope-shape validation, one binding per
//                          scope), remove, touchSync. No authorization.
//   - GitBackingIndex    : list / by-id lookups; never mutates.
//   - repository facade  : upsertBinding / removeBinding / touchSync /
//                          listBindings / getBinding — pure 1:1 forwarding.
//   - git_backing_adapter: the only block doing git + filesystem I/O for the
//                          backup working copies under <dataDir>/git-backing/.
//   - git_backing_orchestrator: permission-rules-gated bind/unbind/sync + the
//                          pre-authorized periodic sweep.
// ---------------------------------------------------------------------------

// ── store ────────────────────────────────────────────────────────────────────

function storePath(dataDir: string): string {
  return path.join(dataDir, 'git-backing.json');
}

class GitBackingStore {
  constructor(private readonly dataDir: string) {}

  /** Load the persisted binding collection; a missing file yields an empty set,
   *  a malformed file fails with a storage error naming the path. */
  load(): GitBackingBinding[] {
    const p = storePath(this.dataDir);
    let raw: string;
    try {
      raw = files.readText(p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new Error(`Cannot read git-backing store at ${p}: ${(err as Error).message}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Malformed git-backing store at ${p}: ${(err as Error).message}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`Malformed git-backing store at ${p}: expected a JSON array of bindings.`);
    }
    return parsed as GitBackingBinding[];
  }

  /**
   * igit_backing_store.update — under git-backing.json's write lock, read the
   * collection fresh (absent is empty; unreadable or malformed throws and
   * nothing is written), apply the change and replace the file atomically.
   * Answers the collection written.
   */
  update(change: (bindings: GitBackingBinding[]) => GitBackingBinding[]): GitBackingBinding[] {
    const p = storePath(this.dataDir);
    files.ensureDir(path.dirname(p));
    return withFileLock(p, () => {
      const current = readJsonForUpdate<unknown>(p, []);
      if (!Array.isArray(current)) {
        throw new Error(`Malformed git-backing store at ${p}: expected a JSON array of bindings.`);
      }
      const next = change(current as GitBackingBinding[]);
      replaceFile(p, JSON.stringify(next, null, 2) + '\n');
      return next;
    });
  }
}

// ── store writes (write path — no authorization here, folded into the store in 7.0) ────────────────────────────

class GitBackingRegistry {
  constructor(private readonly store: GitBackingStore) {}

  /** Create or replace the binding for a scope: stamp id/createdAt on create,
   *  validate the scope shape, and keep at most ONE binding per scope. */
  upsertBinding(binding: GitBackingBinding): GitBackingBinding {
    if (binding.scopeKind === 'unit' && !binding.scopeId) {
      throw new Error("A 'unit' backing binding must name its scopeId (the qualified unit id).");
    }
    if (binding.scopeKind === 'instance' && binding.scopeId) {
      throw new Error("An 'instance' backing binding names no scopeId.");
    }
    const stored: GitBackingBinding = {
      ...binding,
      id: binding.id || crypto.randomUUID(),
      createdAt: binding.createdAt || new Date().toISOString(),
    };
    // One binding per scope — a re-bind is a replacement, never a duplicate.
    const sameScope = (b: GitBackingBinding): boolean =>
      b.scopeKind === stored.scopeKind && (b.scopeId ?? '') === (stored.scopeId ?? '');
    this.store.update((bindings) => [...bindings.filter((b) => !sameScope(b) && b.id !== stored.id), stored]);
    return stored;
  }

  /** Remove one binding by id (absent = no-op). The repo itself is untouched. */
  removeBinding(bindingId: string): void {
    this.store.update((bindings) => bindings.filter((b) => b.id !== bindingId));
  }

  /** Record lastSyncAt after a successful sweep (absent id = no-op). */
  touchSync(bindingId: string, syncedAt: string): void {
    this.store.update((bindings) => bindings.map((b) => (b.id === bindingId ? { ...b, lastSyncAt: syncedAt } : b)));
  }
}

// ── index (read path) ─────────────────────────────────────────────────────────

class GitBackingIndex {
  constructor(private readonly store: GitBackingStore) {}

  listBindings(): GitBackingBinding[] {
    return this.store.load();
  }

  getBinding(bindingId: string): GitBackingBinding | null {
    return this.store.load().find((b) => b.id === bindingId) ?? null;
  }
}

// ── repository facade (1:1 forwarding) ────────────────────────────────────────

export function upsertBinding(dataDir: string, binding: GitBackingBinding): GitBackingBinding {
  return new GitBackingRegistry(new GitBackingStore(dataDir)).upsertBinding(binding);
}

export function removeBinding(dataDir: string, bindingId: string): void {
  new GitBackingRegistry(new GitBackingStore(dataDir)).removeBinding(bindingId);
}

export function touchSync(dataDir: string, bindingId: string, syncedAt: string): void {
  new GitBackingRegistry(new GitBackingStore(dataDir)).touchSync(bindingId, syncedAt);
}

export function listBindings(dataDir: string): GitBackingBinding[] {
  return new GitBackingIndex(new GitBackingStore(dataDir)).listBindings();
}

export function getBinding(dataDir: string, bindingId: string): GitBackingBinding | null {
  return new GitBackingIndex(new GitBackingStore(dataDir)).getBinding(bindingId);
}

// ── git_backing_adapter: git + filesystem I/O on a backup working copy ────────
//
// Not bound to any project root — the container repo working copies live under
// <dataDir>/git-backing/<bindingId>/. Uses the same bot committer identity and
// token conventions as the per-project git adapter.

function git(args: string[], cwd: string): string {
  return processes.run('git', args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function authRemote(remote: string, credentialRef?: string): string {
  const token = resolveGitToken(credentialRef);
  if (!token || !/^https:\/\//.test(remote)) return remote;
  return remote.replace(/^https:\/\//, `https://x-access-token:${token}@`);
}

/** Run git, returning null instead of throwing — for existence probes. */
function tryGit(args: string[], cwd: string): string | null {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}

/** Put HEAD on `branch`: check out an existing local or remote-tracking branch,
 *  else create it. A brand-new EMPTY backup repo has no branches, so the branch
 *  is created (unborn) here and seeded by the first commit + push. */
function checkoutBranch(workdir: string, branch: string): void {
  if (tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], workdir) !== null) {
    git(['checkout', branch], workdir);
  } else if (tryGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], workdir) !== null) {
    git(['checkout', branch], workdir); // auto-creates a local tracking branch
  } else {
    git(['checkout', '-B', branch], workdir);
  }
}

/** Ensure a working copy of the backing repo exists under the workdir (clone on
 *  first use, fetch+checkout the branch afterwards) and return its path. The
 *  optional credentialRef names this connection's own PAT (else the shared
 *  git-token authenticates the clone). A brand-new EMPTY remote is supported —
 *  the branch is created on the first sync rather than the clone failing. */
export function cloneOrOpen(remote: string, branch: string, workdir: string, credentialRef?: string): string {
  if (!files.exists(path.join(workdir, '.git'))) {
    files.ensureDir(workdir);
    // Clone WITHOUT --branch so a brand-new EMPTY remote clones cleanly (git only
    // warns) instead of failing "Remote branch <b> not found in upstream origin".
    git(['clone', authRemote(remote, credentialRef), '.'], workdir);
    git(['config', 'user.name', process.env['WAIRON_GIT_NAME'] || 'wairon-bot'], workdir);
    git(['config', 'user.email', process.env['WAIRON_GIT_EMAIL'] || 'wairon-bot@localhost'], workdir);
    checkoutBranch(workdir, branch);
  } else {
    git(['fetch', 'origin'], workdir);
    checkoutBranch(workdir, branch);
  }
  return workdir;
}

/** Mirror-export one source (directory or file) into a target path inside the
 *  working copy — replace semantics: the target reflects the source exactly,
 *  deletions included. */
export function mirrorTree(sourceDir: string, targetDir: string): void {
  files.remove(targetDir);
  const stat = files.statOrNull(sourceDir);
  if (!stat) return; // an absent source mirrors as an absent target
  files.ensureDir(path.dirname(targetDir));
  files.copy(sourceDir, targetDir, { recursive: true });
}

/** Stage the working copy's mirrored content, commit with the bot identity, and
 *  push the branch; returns false without committing when nothing changed.
 *  (Staging everything is correct HERE: this repo exists solely for wairon's
 *  mirror — it is never a shared codebase like a per-project real repo.) */
export function commitAndPush(workdir: string, message: string): boolean {
  git(['add', '-A'], workdir);
  const staged = git(['diff', '--cached', '--name-only'], workdir);
  if (!staged) return false;
  git(['commit', '-m', message], workdir);
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], workdir);
  git(['push', 'origin', branch], workdir);
  return true;
}

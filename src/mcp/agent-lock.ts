import * as path from 'node:path';
import { files, processes } from '../io/index.js';
import { getProjectRoot } from '../utils/fs.js';
import { approvalRecord } from './adapters/core.js';
import { lockRatified } from '../models/lock.js';
import type { ApproverIdentity } from '../models/lock.js';

// ---------------------------------------------------------------------------
// agent_lock_result — what sdd_lock answers, and the unattended lock run behind
// it (mcp_orchestrator.lock steps 4-6). The approval settings are read by the
// caller; this module only carries out the CLI's own lock and reads back what
// the lock recorded.
// ---------------------------------------------------------------------------

/**
 * What sdd_lock did (agent_lock_outcome), told apart so a no-op is never read as a lock:
 * written (commit .wai/lock.json), current (the record already certified the design: nothing
 * to commit), nothing_to_approve (no design below the L0, no record), not_approved (the lock
 * never ran) or refused.
 */
export type AgentLockOutcome = 'written' | 'current' | 'nothing_to_approve' | 'not_approved' | 'hosted' | 'refused';

/** The hosted project a checkout is attached to by an explicit choice: the binding, or the WAIRON_REMOTE_* pair. */
export interface AttachedHost {
  url: string;
  projectId: string;
}

/**
 * Whether the checkout at `root` is attached to a hosted project by an explicit choice — the
 * binding `wairon remote attach` records (.wai/remote.json), or WAIRON_REMOTE_URL with
 * WAIRON_REMOTE_PROJECT — the only choices the CLI's lock routes a project by. Null otherwise.
 */
export function attachedHost(root: string = getProjectRoot()): AttachedHost | null {
  const envUrl = (process.env['WAIRON_REMOTE_URL'] ?? '').trim();
  const envProject = (process.env['WAIRON_REMOTE_PROJECT'] ?? '').trim();
  if (envUrl && envProject) return { url: envUrl, projectId: envProject };
  const file = path.join(root, '.wai', 'remote.json');
  if (!files.exists(file)) return null;
  try {
    const binding = JSON.parse(files.readText(file)) as { url?: unknown; projectId?: unknown };
    if (typeof binding.url === 'string' && binding.url && typeof binding.projectId === 'string' && binding.projectId) {
      return { url: envUrl || binding.url, projectId: envProject || binding.projectId };
    }
  } catch {
    // An unreadable binding attaches nothing: the CLI's lock reads it the same way.
  }
  return null;
}

/** What sdd_lock answers (agent_lock_result). */
export interface AgentLockResult {
  /** True only when .wai/lock.json holds a record certifying the design as it stands after the call (outcome written or current). */
  locked: boolean;
  /** What the lock did. */
  outcome: AgentLockOutcome;
  /** Who the record names as the approver, when locked. */
  approver: ApproverIdentity | null;
  /** Whether a human stands behind the recorded approval; false when an agent approved. */
  ratified: boolean;
  /** When the lock could not run for want of an approval: what the settings still require; empty otherwise. */
  missing: string[];
  /** What the lock printed (its summary, or its refusal), colour codes removed; empty when it never ran. */
  output: string;
}

/** A program and its leading arguments: how this process spells a call of its own CLI. */
export interface Invocation {
  command: string;
  args: string[];
  /** The environment the call runs with; absent: this process's own. */
  env?: NodeJS.ProcessEnv;
}

/** The program run for the lock; a test passes a fake. Throws as processes.run does. */
export type LockRunner = (command: string, args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv) => string;

/**
 * How this server was started, so the lock is the same build: the packaged binary
 * is its own CLI; a node install is node, the flags it was started with, and the
 * CLI script it runs (`wairon mcp serve` is that script with `mcp serve`).
 */
export function ownInvocation(): Invocation {
  // A packaged binary that spawns a child sets PKG_EXECPATH to its own path in the child's
  // environment (unless one is set), and a binary started with that value runs as plain node,
  // reading its first argument as a script path: `lock` would be loaded as <cwd>/lock. An empty
  // PKG_EXECPATH keeps the child the CLI.
  if ((process as NodeJS.Process & { pkg?: unknown }).pkg) {
    return { command: process.execPath, args: [], env: { ...process.env, PKG_EXECPATH: '' } };
  }
  const script = process.argv[1];
  return { command: process.execPath, args: [...process.execArgv, ...(script ? [script] : [])] };
}

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** Colour codes removed. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI, '');
}

/** The default LockRunner: the shared process adapter, no shell, output piped. */
const runProcess: LockRunner = (command, args, cwd, env) =>
  processes.run(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 10 * 60 * 1000, ...(env ? { env } : {}) });

/** What a failed run printed: its stdout then stderr. */
function failureOutput(e: unknown): string {
  const err = e as { stdout?: unknown; stderr?: unknown; message?: string };
  const out = [err.stdout, err.stderr].map((s) => (s === undefined || s === null ? '' : String(s))).filter((s) => s.trim() !== '');
  return out.length > 0 ? out.join('\n') : (err.message ?? String(e));
}

/** Who the lock record on file names as the approver, and whether a human stands behind it. */
export function recordedApproval(root: string = getProjectRoot()): { approver: ApproverIdentity | null; ratified: boolean } {
  const record = approvalRecord(root);
  return { approver: record?.lockedBy ?? null, ratified: record ? lockRatified(record) : false };
}

/** The text of the lock record file, or null when there is none. */
function lockFileText(root: string): string | null {
  const file = path.join(root, '.wai', 'lock.json');
  return files.exists(file) ? files.readText(file) : null;
}

/**
 * Run the CLI's own lock at `root`, unattended, as this agent: `lock --yes --via
 * <client> --session <session>`. The lock re-checks the approval for the identity
 * it captures. What it did is judged by what is on disk afterwards, never by its
 * exit alone: a record certifying `identity` (the design the caller found approved,
 * `<algorithm>:<digest>`) that the run wrote is written, one it left as it was is
 * current; a normal exit leaving no record at all is nothing_to_approve (the CLI's
 * friendly no-op on a tree with no design below its L0); a failed run, or a record
 * certifying another identity, is refused. Without an identity, any record counts.
 */
export function runAgentLock(
  client: string,
  session: string,
  options: { root?: string; invocation?: Invocation; run?: LockRunner; identity?: string } = {},
): AgentLockResult {
  const root = options.root ?? getProjectRoot();
  const invocation = options.invocation ?? ownInvocation();
  const run = options.run ?? runProcess;
  const args = [...invocation.args, 'lock', '--yes', '--via', client, '--session', session];
  const before = lockFileText(root);
  // Attached: the instance locks and holds the record, so its answer is the outcome.
  const host = attachedHost(root);
  let output: string;
  try {
    output = run(invocation.command, args, root, invocation.env);
  } catch (e) {
    return { locked: false, outcome: 'refused', approver: null, ratified: false, missing: [], output: stripAnsi(failureOutput(e)).trim() };
  }
  const printed = stripAnsi(output).trim();
  if (host) return { locked: true, outcome: 'hosted', approver: null, ratified: false, missing: [], output: printed };
  const record = approvalRecord(root);
  if (!record) {
    const outcome: AgentLockOutcome = lockFileText(root) === null ? 'nothing_to_approve' : 'refused';
    return { locked: false, outcome, approver: null, ratified: false, missing: [], output: printed };
  }
  const certifies = options.identity === undefined || `${record.stateId.algorithm}:${record.stateId.digest}` === options.identity;
  if (!certifies) {
    return { locked: false, outcome: 'refused', approver: null, ratified: false, missing: [], output: printed };
  }
  return {
    locked: true,
    outcome: before !== null && lockFileText(root) === before ? 'current' : 'written',
    approver: record.lockedBy ?? null,
    ratified: lockRatified(record),
    missing: [],
    output: printed,
  };
}

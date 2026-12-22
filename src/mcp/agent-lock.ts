import { processes } from '../io/index.js';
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

/** What sdd_lock answers (agent_lock_result). */
export interface AgentLockResult {
  /** True when the lock ran and .wai/lock.json records the design as it stands. */
  locked: boolean;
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
export const runProcess: LockRunner = (command, args, cwd, env) =>
  processes.run(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 10 * 60 * 1000, ...(env ? { env } : {}) });

/** What a failed run printed: its stdout then stderr. */
function failureOutput(e: unknown): string {
  const err = e as { stdout?: unknown; stderr?: unknown; message?: string };
  const out = [err.stdout, err.stderr].map((s) => (s === undefined || s === null ? '' : String(s))).filter((s) => s.trim() !== '');
  return out.length > 0 ? out.join('\n') : (err.message ?? String(e));
}

/**
 * Run the CLI's own lock at `root`, unattended, as this agent: `lock --yes --via
 * <client> --session <session>`. The lock re-checks the approval for the identity
 * it captures; a refusal answers locked false with what it printed.
 */
export function runAgentLock(
  client: string,
  session: string,
  options: { root?: string; invocation?: Invocation; run?: LockRunner } = {},
): AgentLockResult {
  const root = options.root ?? getProjectRoot();
  const invocation = options.invocation ?? ownInvocation();
  const run = options.run ?? runProcess;
  const args = [...invocation.args, 'lock', '--yes', '--via', client, '--session', session];
  let output: string;
  try {
    output = run(invocation.command, args, root, invocation.env);
  } catch (e) {
    return { locked: false, approver: null, ratified: false, missing: [], output: stripAnsi(failureOutput(e)).trim() };
  }
  const record = approvalRecord(root);
  return {
    locked: true,
    approver: record?.lockedBy ?? null,
    ratified: record ? lockRatified(record) : false,
    missing: [],
    output: stripAnsi(output).trim(),
  };
}

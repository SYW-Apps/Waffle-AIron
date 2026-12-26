import * as path from 'node:path';
import { files, processes } from '../io/index.js';
import { getProjectRoot } from '../utils/fs.js';
import { aiPathsAt } from '../config/paths.js';
import { approvalRecord } from './adapters/core.js';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import { lockRatified, parseLockRun, LOCK_REPORT_FILE_ENV, type LockRunReport } from '../models/lock.js';
import type { ApproverIdentity } from '../models/lock.js';

// ---------------------------------------------------------------------------
// agent_lock_result — what sdd_lock answers, and the unattended lock run behind
// it (mcp_orchestrator.lock steps 4-6). The approval settings are read by the
// caller; this module only carries out the CLI's own lock and reads back what
// the lock recorded.
// ---------------------------------------------------------------------------

/**
 * What sdd_lock did (agent_lock_outcome), judged from the CLI's run itself — where it routed and
 * what it left on disk: written, current, nothing_to_approve, not_approved, hosted or refused.
 */
export type AgentLockOutcome = 'written' | 'current' | 'nothing_to_approve' | 'not_approved' | 'hosted' | 'refused';


/** What sdd_lock answers (agent_lock_result). */
export interface AgentLockResult {
  /** True for written, current and hosted: a record certifying the design as it stands exists, locally or on the instance. */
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
  /** Whether a local run changed .wai/inputs.lock.yaml (owed pins or packs recorded): commit it, even beside current. */
  inputsRefreshed: boolean;
  /** A routed run that locked: the identity the instance certified (`<algorithm>:<digest>`), as the instance answered it. */
  certified?: string;
  /** A routed run that locked: whether the instance certified the design of this checkout's tree as it stands. */
  matchesLocal?: boolean;
  /** A routed run that locked: whether the instance kept the record it already held. */
  kept?: boolean;
  /** The run said it routed to the hosted project: what it answers is the instance's, not this checkout's. */
  routed?: boolean;
  /** A routed run that never reached its instance: refused, though the instance refused nothing. */
  unreachable?: boolean;
}

/** A program and its leading arguments: how this process spells a call of its own CLI. */
export interface Invocation {
  command: string;
  args: string[];
  /** The environment the call runs with; absent: this process's own. */
  env?: NodeJS.ProcessEnv;
}

/** The program run for the lock; a test passes a fake. Throws (or rejects) as processes.runAsync rejects. */
export type LockRunner = (command: string, args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv) => string | Promise<string>;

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

/** The default LockRunner: the shared process adapter, asynchronously, no shell, output piped. */
const runProcess: LockRunner = (command, args, cwd, env) =>
  processes.runAsync(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 10 * 60 * 1000, ...(env ? { env } : {}) });

/** What a failed run printed: its stdout then stderr. */
function failureOutput(e: unknown): string {
  const err = e as { stdout?: unknown; stderr?: unknown; message?: string };
  const out = [err.stdout, err.stderr].map((s) => (s === undefined || s === null ? '' : String(s))).filter((s) => s.trim() !== '');
  return out.length > 0 ? out.join('\n') : (err.message ?? String(e));
}

/** The text of the lock record file, or null when there is none. */
function lockFileText(root: string): string | null {
  const file = path.join(root, '.wai', 'lock.json');
  return files.exists(file) ? files.readText(file) : null;
}

/**
 * Whether the CLI's lock could route this checkout to a hosted project at all: only with the
 * binding `wairon remote attach` records, the WAIRON_REMOTE_URL and WAIRON_REMOTE_PROJECT pair,
 * or (for a checkout with no tree of its own) the project's MCP configuration. A necessary
 * condition, never the decision: when it holds, only the run says where it went.
 */
export function mayRouteHosted(root: string = getProjectRoot()): boolean {
  if ((process.env['WAIRON_REMOTE_URL'] ?? '').trim() !== '' && (process.env['WAIRON_REMOTE_PROJECT'] ?? '').trim() !== '') return true;
  if (files.exists(path.join(root, '.wai', 'remote.json'))) return true;
  return !files.exists(aiPathsAt(root).specsSystem());
}

/** The text of the inputs lock, or null when there is none. */
function inputsText(root: string): string | null {
  const file = path.join(root, '.wai', 'inputs.lock.yaml');
  return files.exists(file) ? files.readText(file) : null;
}

/** The report the run wrote to its report file, or null when there is none or it is no report. */
function reportOf(file: string): LockRunReport | null {
  try {
    return files.exists(file) ? parseLockRun(files.readText(file)) : null;
  } catch {
    return null;
  } finally {
    try { files.removeFileIfPresent(file); } catch { /* a temp file left behind is harmless */ }
  }
}

/**
 * Run the CLI's own lock at `root`, unattended, as this agent: `lock --yes --via
 * <client> --session <session>`. What the run did is read from the report it writes to a
 * fresh file outside the repository (named in WAIRON_LOCK_REPORT_FILE), never from its
 * output, which echoes repository text: a missing or invalid report is refused, its output
 * shown. Routed, the report's own fields are the instance's answer: hosted when the instance
 * locked (or kept), nothing_to_approve when it found nothing to approve, refused otherwise;
 * not_approved only when the report says that is why the run refused. A local run is judged
 * by what is on disk afterwards: a record certifying `identity` (`<algorithm>:<digest>`)
 * that the run wrote is written, one it left as it was is current; a normal exit leaving no
 * record at all is nothing_to_approve; a failed run, or a record certifying another identity,
 * is refused. matchesLocal is answered only for a checkout with a spec tree of its own.
 */
export async function runAgentLock(
  client: string,
  session: string,
  options: { root?: string; invocation?: Invocation; run?: LockRunner; identity?: string; unapproved?: string[] } = {},
): Promise<AgentLockResult> {
  const root = options.root ?? getProjectRoot();
  const invocation = options.invocation ?? ownInvocation();
  const run = options.run ?? runProcess;
  const args = [...invocation.args, 'lock', '--yes', '--via', client, '--session', session];
  const before = lockFileText(root);
  const inputsBefore = inputsText(root);
  const none = { approver: null, ratified: false, missing: [] as string[] };
  // A fresh file outside the repository, which no repository text can reach.
  const reportFile = path.join(os.tmpdir(), `wairon-lock-report-${randomUUID()}.json`);
  const env = { ...(invocation.env ?? process.env), [LOCK_REPORT_FILE_ENV]: reportFile };
  let output: string;
  try {
    output = stripAnsi(await run(invocation.command, args, root, env)).trim();
  } catch (e) {
    const failed = stripAnsi(failureOutput(e)).trim();
    const report = reportOf(reportFile);
    const hosted = report?.route === 'hosted';
    // The run's own refusal kind, never a guess: not_approved only when its report says that is why it refused.
    if (report?.route === 'local' && report.refusal === 'not_approved') {
      return { locked: false, outcome: 'not_approved', ...none, missing: options.unapproved ?? [], output: failed, inputsRefreshed: inputsText(root) !== inputsBefore };
    }
    return { locked: false, outcome: 'refused', ...none, output: failed, inputsRefreshed: !hosted && report !== null && inputsText(root) !== inputsBefore, ...(hosted ? { routed: true } : {}), ...(hosted && report?.unreachable ? { unreachable: true } : {}) };
  }
  const report = reportOf(reportFile);
  // No report, or none that parses: the run cannot be judged, so nothing is claimed for it.
  if (report === null) return { locked: false, outcome: 'refused', ...none, output, inputsRefreshed: inputsText(root) !== inputsBefore };
  if (report.route === 'hosted') {
    if (report.nothingToApprove) return { locked: false, outcome: 'nothing_to_approve', ...none, output, inputsRefreshed: false, routed: true };
    // Every field from the instance's own answer; compared with this checkout's design only when it has one.
    const ownTree = files.exists(aiPathsAt(root).specsSystem());
    return {
      locked: report.certified !== undefined,
      outcome: report.certified !== undefined ? 'hosted' : 'refused',
      approver: report.approver ?? null,
      ratified: report.ratified === true,
      missing: [],
      output,
      inputsRefreshed: false,
      routed: true,
      ...(report.certified !== undefined ? { certified: report.certified, kept: report.kept === true } : {}),
      ...(report.certified !== undefined && options.identity !== undefined && ownTree ? { matchesLocal: report.certified === options.identity } : {}),
    };
  }
  const inputsRefreshed = inputsText(root) !== inputsBefore;
  const record = approvalRecord(root);
  if (!record) {
    const outcome: AgentLockOutcome = lockFileText(root) === null ? 'nothing_to_approve' : 'refused';
    return { locked: false, outcome, ...none, output, inputsRefreshed };
  }
  const certifies = options.identity === undefined || `${record.stateId.algorithm}:${record.stateId.digest}` === options.identity;
  if (!certifies) return { locked: false, outcome: 'refused', ...none, output, inputsRefreshed };
  return {
    locked: true,
    outcome: before !== null && lockFileText(root) === before ? 'current' : 'written',
    approver: record.lockedBy ?? null,
    ratified: lockRatified(record),
    missing: [],
    output,
    inputsRefreshed,
  };
}

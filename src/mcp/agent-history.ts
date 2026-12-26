import { processes } from '../io/index.js';
import { getProjectRoot } from '../utils/fs.js';
import { ownInvocation, stripAnsi, type Invocation, type LockRunner } from './agent-lock.js';
import type { CheckpointAction } from '../models/history.js';

// ---------------------------------------------------------------------------
// agent_history_result — what the local sdd_checkpoint and sdd_reset_dev
// answer, and the unattended `wairon checkpoint` / `wairon reset` runs behind
// them (mcp_orchestrator.checkpoint, mcp_orchestrator.resetDev). The refusal
// with git, the family, the cap, every refusal of a reset and the family's
// tree locks are the CLI's one path; this module only carries it out as this
// agent (--via) and reads what it printed. The server takes no tree lock
// around a reset: the child takes the family's own.
// ---------------------------------------------------------------------------

/** What sdd_checkpoint and sdd_reset_dev answer (agent_history_result). */
export interface AgentHistoryResult {
  /** True when the command exited zero. */
  succeeded: boolean;
  /** True when something was written: a checkpoint taken or removed, or dev reset. */
  wrote: boolean;
  /** What the command printed, colour codes removed. */
  output: string;
}

/** What `wairon checkpoint` and `wairon reset` print when they wrote. */
const TOOK = /Took checkpoint /;
const REMOVED = /Removed checkpoint /;
const RESET = /Reset dev to /;

/** What a failed run printed: its stdout then stderr. */
function failureOutput(e: unknown): string {
  const err = e as { stdout?: unknown; stderr?: unknown; message?: string };
  const out = [err.stdout, err.stderr].map((s) => (s === undefined || s === null ? '' : String(s))).filter((s) => s.trim() !== '');
  return out.length > 0 ? out.join('\n') : (err.message ?? String(e));
}

/** Run the CLI at the bound root, unattended, no shell; a refusal answers succeeded false with what it printed. */
async function runCli(args: string[], options: { root?: string; invocation?: Invocation; run?: LockRunner }): Promise<{ succeeded: boolean; output: string }> {
  const root = options.root ?? getProjectRoot();
  const invocation = options.invocation ?? ownInvocation();
  const full = [...invocation.args, ...args];
  try {
    const output = await (options.run
      ? options.run(invocation.command, full, root, invocation.env)
      : processes.runAsync(invocation.command, full, {
        cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 10 * 60 * 1000, ...(invocation.env ? { env: invocation.env } : {}),
      }));
    return { succeeded: true, output: stripAnsi(output).trim() };
  } catch (e) {
    return { succeeded: false, output: stripAnsi(failureOutput(e)).trim() };
  }
}

/**
 * mcp_orchestrator.checkpoint — the sdd_checkpoint workflow: run the CLI's own
 * `wairon checkpoint [name] [--keep]`, `wairon checkpoint list` or `wairon
 * checkpoint remove <name>` at the bound root, unattended, as this agent.
 */
export async function checkpoint(
  client: string,
  action: CheckpointAction,
  name?: string,
  keep?: boolean,
  options: { root?: string; invocation?: Invocation; run?: LockRunner } = {},
): Promise<AgentHistoryResult> {
  // Step 1: a remove without a name?
  if (action === 'remove' && (name === undefined || name.trim() === '')) {
    // Step 2: refuse naming the missing name, running nothing.
    throw new Error('sdd_checkpoint remove needs the checkpoint\'s name (name)');
  }
  // Step 3: the CLI's own `wairon checkpoint` for the action, with this client as --via.
  const args = action === 'take'
    ? ['checkpoint', ...(keep === true ? ['--keep'] : []), '--via', client, ...(name !== undefined ? ['--', name] : [])]
    : action === 'list'
      ? ['checkpoint', 'list']
      : ['checkpoint', 'remove', '--via', client, '--', name!];
  const ran = await runCli(args, options);
  // Step 4: whether it exited zero, whether it wrote, and what it printed.
  const wrote = ran.succeeded && (action === 'take' ? TOOK.test(ran.output) : action === 'remove' ? REMOVED.test(ran.output) : false);
  return { succeeded: ran.succeeded, wrote, output: ran.output };
}

/**
 * mcp_orchestrator.resetDev — the sdd_reset_dev workflow: run the CLI's own
 * `wairon reset <source> [--discard] [--dry-run]` at the bound root,
 * unattended, as this agent. The server takes no tree lock around it.
 */
export async function resetDev(
  client: string,
  source: string,
  discard?: boolean,
  dryRun?: boolean,
  options: { root?: string; invocation?: Invocation; run?: LockRunner } = {},
): Promise<AgentHistoryResult> {
  // Step 1: the CLI's own `wairon reset <source>`, with this client as --via.
  const ran = await runCli([
    'reset',
    ...(discard === true ? ['--discard'] : []),
    ...(dryRun === true ? ['--dry-run'] : []),
    '--via', client,
    // `--` ends the options: a name or source is never read as a flag.
    '--', source,
  ], options);
  // Step 2: whether it exited zero, whether dev was written, and what it printed.
  return { succeeded: ran.succeeded, wrote: ran.succeeded && dryRun !== true && RESET.test(ran.output), output: ran.output };
}

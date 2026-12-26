import { processes } from '../io/index.js';
import { getProjectRoot } from '../utils/fs.js';
import { ownInvocation, stripAnsi, type Invocation, type LockRunner } from './agent-lock.js';

// ---------------------------------------------------------------------------
// agent_promotion_result — what sdd_promote_stage answers, and the unattended
// `wairon promote` run behind it (mcp_orchestrator.promoteStage). The gates,
// the dry run, the approval setting and the refusal with git are the CLI's one
// path; this module only carries it out as this agent and reads what it printed.
// ---------------------------------------------------------------------------

/** What sdd_promote_stage answers (agent_promotion_result). */
export interface AgentPromotionResult {
  /** True when the stage store was written. */
  promoted: boolean;
  /** True when only the dry run was answered (asked, or the approval setting makes an agent's promotion a dry run). */
  dryRun: boolean;
  /** What the promotion printed (the version, the impact note, or the refusal with its fix), colour codes removed. */
  output: string;
}

/** What `wairon promote` prints when it wrote the store, and when it only answered its dry run. */
const WROTE = /Promoted stage /;
const ONLY_DRY_RUN = /Dry run: /;

/** What a failed run printed: its stdout then stderr. */
function failureOutput(e: unknown): string {
  const err = e as { stdout?: unknown; stderr?: unknown; message?: string };
  const out = [err.stdout, err.stderr].map((s) => (s === undefined || s === null ? '' : String(s))).filter((s) => s.trim() !== '');
  return out.length > 0 ? out.join('\n') : (err.message ?? String(e));
}

/**
 * mcp_orchestrator.promoteStage — run the CLI's own `wairon promote <stage>` at
 * the bound root, unattended, as this agent: `--via <client> --session <session>`
 * beside the version, dry run and reason asked for. A refusal (with git, a lock
 * that does not hold, a broken consumer) answers promoted false with what it printed.
 */
export async function promoteStage(
  client: string,
  session: string,
  stage: string,
  version?: number,
  dryRun?: boolean,
  reason?: string,
  options: { root?: string; invocation?: Invocation; run?: LockRunner } = {},
): Promise<AgentPromotionResult> {
  const root = options.root ?? getProjectRoot();
  const invocation = options.invocation ?? ownInvocation();
  const args = [
    ...invocation.args,
    'promote',
    stage,
    ...(version !== undefined ? ['--revert', String(version)] : []),
    ...(dryRun === true ? ['--dry-run'] : []),
    ...(reason !== undefined ? ['--reason', reason] : []),
    '--via', client,
    '--session', session,
  ];
  let output: string;
  try {
    // Step 1.
    // A test passes its own runner; otherwise the shared process adapter, no shell, output piped.
    output = options.run
      ? await options.run(invocation.command, args, root, invocation.env)
      : await processes.runAsync(invocation.command, args, {
        cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 10 * 60 * 1000, ...(invocation.env ? { env: invocation.env } : {}),
      });
  } catch (e) {
    return { promoted: false, dryRun: false, output: stripAnsi(failureOutput(e)).trim() };
  }
  // Step 2.
  const printed = stripAnsi(output).trim();
  const wrote = WROTE.test(printed);
  return { promoted: wrote, dryRun: !wrote && ONLY_DRY_RUN.test(printed), output: printed };
}

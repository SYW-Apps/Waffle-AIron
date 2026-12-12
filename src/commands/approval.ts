import { logger } from '../utils/logger.js';
import { WaironError } from '../utils/errors.js';
import { computeApprovalId } from './validate.js';
import { describeApprover } from '../models/lock.js';
import {
  approvalSettings,
  approveDesign,
  changedSinceReview,
  configureApproval,
  lockReadiness,
  fieldLines,
} from './adapters/core.js';
import type { ApprovalApprover, ApprovalSettings, ApprovalSettingsOverride, LockReadiness, ReviewBaselineDiff } from '../core/index.js';

/** One movedAndChanged entry (`<approved> -> <now>[ (group a -> b)]`) as one line: `<now> (moved from <approved>)[ (group a -> b)]`. */
function describeMovedAndChanged(entry: string): string {
  const group = / \(group (.*) -> (.*)\)$/.exec(entry);
  const pair = (group ? entry.slice(0, group.index) : entry).split(' -> ');
  return `${pair[1] ?? entry} (moved from ${pair[0]})${group ? ` (group ${group[1]} -> ${group[2]})` : ''}`;
}

// ---------------------------------------------------------------------------
// `wairon review [approve]` and `wairon approval` (cli_runner runReview /
// runApproval): the human's review of the design and the settings that say who
// approves before an agent may lock. Nothing here validates or locks.
// ---------------------------------------------------------------------------

/** Flags of `wairon approval` (approval_options). */
export interface ApprovalOptions {
  /** --by human|agent: who approves before an agent may lock. */
  by?: ApprovalApprover;
  /** --agent-review on|off: whether an agent review is required before the lock. */
  agentReview?: boolean;
  /** --machine: change this machine's default instead of this project's override. */
  machine?: boolean;
  /** --reset: drop the level's override first, so a setting not named falls back to the wider level. */
  reset?: boolean;
}

/** How many specs of one kind a review names before it counts the rest. */
const LIST_LIMIT = 12;

/** The approval identity of the design as it stands, spelled as the review and the lock compare it. */
function currentIdentity(): string {
  const id = computeApprovalId();
  return `${id.algorithm}:${id.digest}`;
}

function levelWords(level: string, root?: string): string {
  if (level === 'project') return 'this project';
  if (level === 'family') return `the family project at ${root ?? 'an enclosing folder'}`;
  return level === 'machine' ? 'this machine' : 'the default';
}

function printSettings(settings: ApprovalSettings): void {
  logger.info(`approver: ${settings.approver} (from ${levelWords(settings.approverFrom, settings.approverRoot)})`);
  logger.info(`agent review: ${settings.agentReview ? 'on' : 'off'} (from ${levelWords(settings.agentReviewFrom, settings.agentReviewRoot)})`);
}

function printKind(mark: string, paths: string[], since?: ReviewBaselineDiff): void {
  for (const p of paths.slice(0, LIST_LIMIT)) {
    logger.info(`  ${mark} ${p}`);
    if (since) for (const line of fieldLines(since, p)) logger.info(line);
  }
  if (paths.length > LIST_LIMIT) logger.info(`  … and ${paths.length - LIST_LIMIT} more ${mark}`);
}

/** The lines saying whether the agent may lock now, or what is missing. */
function printReadiness(readiness: LockReadiness): void {
  if (readiness.ready) {
    logger.success('The agent may lock this design now (sdd_lock), or lock it yourself with `wairon lock`.');
    return;
  }
  logger.warn('The lock may not run yet:');
  for (const sentence of readiness.missing) logger.info(`  - ${sentence}`);
}

/** cli_runner.runReview — show what changed since the human last approved or locked, or approve the design as it stands. */
export async function runReview(action?: string): Promise<void> {
  // Steps 1-2: the one action is approve.
  if (action !== undefined && action !== 'approve') {
    throw new WaironError(`unknown review action "${action}": the one action is \`approve\`; without one, \`wairon review\` shows the review`);
  }
  // Step 3: the identity a lock would certify.
  const stateId = currentIdentity();
  if (action === 'approve') {
    // Steps 5-7.
    const review = approveDesign(stateId);
    const readiness = lockReadiness(stateId);
    logger.success(`Approved the design as it stands (${stateId.slice(0, 19)}…) by ${describeApprover(review.reviewer)} at ${review.at}.`);
    printReadiness(readiness);
    logger.info('A design that moves after this approval needs a new one.');
    return;
  }
  // Steps 8-10: show.
  const since = changedSinceReview();
  const readiness = lockReadiness(stateId);
  logger.header('Review');
  if (since.baseline === null || since.diff === null) {
    logger.info('No baseline: the design was never approved or locked, so there is nothing to compare it with.');
  } else {
    logger.info(`Since the ${since.baseline} ${since.since}:`);
    const diff = since.diff;
    if (diff.added.length + diff.changed.length + diff.removed.length + diff.movedAndChanged.length === 0) logger.info('  no spec has changed.');
    printKind('+', diff.added);
    printKind('~', diff.changed, since);
    printKind('~', diff.movedAndChanged.map(describeMovedAndChanged));
    printKind('-', diff.removed);
  }
  logger.blank();
  printSettings(readiness.settings);
  if (readiness.agentReview) {
    const r = readiness.agentReview;
    logger.info(`agent review: ${r.verdict} by ${r.reviewer.id} at ${r.at}${r.session ? ` (session ${r.session})` : ''}`);
    const report = r.report;
    if (report) {
      for (const f of report.findings) logger.info(`  - ${f.ref} [${f.origin}]: ${f.text}${f.ruling ? ` (ruling: ${f.ruling})` : ''}`);
      logger.info(`  checked: ${report.checked.length} claim(s); unchecked: ${report.unchecked.length} claim(s)`);
      if (report.codeExamined?.length) logger.info(`  code examined: ${report.codeExamined.join(', ')}`);
      if (report.codeNotExamined?.length) logger.info(`  code not examined: ${report.codeNotExamined.join(', ')}`);
    }
  }
  logger.blank();
  if (readiness.approval) logger.success(`This design is approved already (by ${describeApprover(readiness.approval.reviewer)} at ${readiness.approval.at}).`);
  else logger.info('To approve this design: `wairon review approve`, or the Approve button of the dev page.');
  printReadiness(readiness);
}

/** cli_runner.runApproval — show or change who approves before an agent may lock, and whether an agent review comes first. */
export async function runApproval(options: ApprovalOptions): Promise<void> {
  // Steps 1-3: nothing to change shows the settings.
  if (options.by === undefined && options.agentReview === undefined && !options.reset) {
    logger.header('Approval settings');
    printSettings(approvalSettings());
    logger.blank();
    logger.info('Change them: `wairon approval --by human|agent`, `--agent-review on|off`, `--reset`; add `--machine` for every project on this machine.');
    return;
  }
  // Step 4: the values are checked where the flags are read (parseApprovalFlags), so a bad one never gets here.
  const change: ApprovalSettingsOverride = {
    ...(options.by !== undefined ? { approver: options.by } : {}),
    ...(options.agentReview !== undefined ? { agentReview: options.agentReview } : {}),
  };
  // Step 5.
  const settings = configureApproval(options.machine ? 'machine' : 'project', change, options.reset === true);
  // Step 6.
  logger.success(`Approval settings changed for ${options.machine ? 'this machine' : 'this project'}:`);
  printSettings(settings);
  logger.info('A running agent session reads them on its next call.');
  if (settings.approver === 'agent') {
    logger.info('Under approver agent its locks read unratified until a human locks the same design; `wairon lock-check --require-human` holds them in CI.');
  }
}

/** The `--by` and `--agent-review` flag values as the options carry them, refusing any other value by naming the accepted ones. */
export function parseApprovalFlags(flags: { by?: string; agentReview?: string; machine?: boolean; reset?: boolean }): ApprovalOptions {
  if (flags.by !== undefined && flags.by !== 'human' && flags.by !== 'agent') {
    throw new WaironError(`--by takes human or agent, not "${flags.by}"`);
  }
  if (flags.agentReview !== undefined && flags.agentReview !== 'on' && flags.agentReview !== 'off') {
    throw new WaironError(`--agent-review takes on or off, not "${flags.agentReview}"`);
  }
  return {
    ...(flags.by !== undefined ? { by: flags.by } : {}),
    ...(flags.agentReview !== undefined ? { agentReview: flags.agentReview === 'on' } : {}),
    ...(flags.machine ? { machine: true } : {}),
    ...(flags.reset ? { reset: true } : {}),
  };
}

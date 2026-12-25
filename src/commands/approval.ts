import { logger } from '../utils/logger.js';
import { WaironError } from '../utils/errors.js';
import { computeApprovalId } from './validate.js';
import { describeApprover } from '../models/lock.js';
import {
  approvalSettings,
  approveDesign,
  blockingFindings,
  changedSinceReview,
  configureApproval,
  lockReadiness,
  ruleFindings,
  fieldLines,
} from './adapters/core.js';
import type {
  ApprovalApprover, ApprovalSettings, ApprovalSettingsOverride, DesignReview, FindingRulingRequest, FindingSeverity,
  LockReadiness, ReviewBaselineDiff, ReviewFinding, ReviewRoundKind, SeriesState,
} from '../core/index.js';

/** One movedAndChanged entry (`<approved> -> <now>[ (group a -> b)]`) as one line: `<now> (moved from <approved>)[ (group a -> b)]`. */
function describeMovedAndChanged(entry: string): string {
  const group = / \(group (.*) -> (.*)\)$/.exec(entry);
  const pair = (group ? entry.slice(0, group.index) : entry).split(' -> ');
  return `${pair[1] ?? entry} (moved from ${pair[0]})${group ? ` (group ${group[1]} -> ${group[2]})` : ''}`;
}

// ---------------------------------------------------------------------------
// `wairon review [approve | ignore <n...>]` and `wairon approval` (cli_runner
// runReview / runApproval): the human's review of the design, their rulings on
// the agent review's findings, and the settings that say who approves before
// an agent may lock. Nothing here validates or locks.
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
  /** --review-gate warning|error|critical: the lowest severity whose open findings in the agent review block approval. */
  reviewGate?: FindingSeverity;
  /** --notify on|off: whether sdd_await_review shows a desktop notification when only the human's approval is missing. */
  notify?: boolean;
  /** --review-rounds <n>: the review round cap, at least 1. */
  reviewRounds?: number;
}

/** Flags of `wairon review ignore` (review_options). */
export interface ReviewOptions {
  /** --reason <text>: why the findings are ignored; recorded on each ruling. */
  reason?: string;
  /** --undo: clear the rulings of the findings named, so they are open again. */
  undo?: boolean;
  /** --review <at>: the recorded time of the agent review the numbers refer to, as `wairon review` prints it. */
  review?: string;
  /** --state <id>: approve only — the identity `wairon review` printed with the review read; refused when the design moved since. */
  state?: string;
}

/** An approval identity for a message: its algorithm and the first 12 hex of its digest (`sha256+design+policy:0123456789ab…`). */
function shortIdentity(id: string): string {
  const at = id.lastIndexOf(':');
  return at < 0 ? `${id.slice(0, 12)}…` : `${id.slice(0, at)}:${id.slice(at + 1, at + 13)}…`;
}

/** The review gates a human may set: note is never one (it would block approval on wording). */
const REVIEW_GATES: readonly FindingSeverity[] = ['warning', 'error', 'critical'];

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
  logger.info(`review gate: ${settings.reviewGate} (from ${levelWords(settings.reviewGateFrom, settings.reviewGateRoot)})`);
  logger.info(`review round cap: ${settings.reviewRounds} (from ${levelWords(settings.reviewRoundsFrom, settings.reviewRoundsRoot)})`);
  if (settings.notify !== undefined) {
    logger.info(`desktop notification: ${settings.notify ? 'on' : 'off'} (from ${levelWords(settings.notifyFrom ?? 'default', settings.notifyRoot)})`);
  }
}

function printKind(mark: string, paths: string[], since?: ReviewBaselineDiff): void {
  for (const p of paths.slice(0, LIST_LIMIT)) {
    logger.info(`  ${mark} ${p}`);
    if (since) for (const line of fieldLines(since, p)) logger.info(line);
  }
  if (paths.length > LIST_LIMIT) logger.info(`  … and ${paths.length - LIST_LIMIT} more ${mark}`);
}

/** The lines saying whether the agent may lock now, or what is missing: the core's own sentences. */
function printReadiness(readiness: LockReadiness): void {
  if (readiness.ready) {
    logger.success('The agent may lock this design now (sdd_lock), or lock it yourself with `wairon lock`.');
    return;
  }
  logger.warn('The lock may not run yet:');
  for (const sentence of readiness.missing) logger.info(`  - ${sentence}`);
}

/** The exact command that ignores findings of the agent review recorded at `at`. */
function ignoreCommand(numbers: string, at: string): string {
  return `wairon review ignore ${numbers} --review ${at} [--reason <text>]`;
}

/** A ruling as one clause: who ignored the finding, when, why, and whether it was carried from the previous review. */
function rulingWords(finding: ReviewFinding): string {
  const ruling = finding.ruling;
  if (!ruling) return '';
  return `ignored by ${ruling.by} at ${ruling.at}${ruling.reason ? `: ${ruling.reason}` : ''}${ruling.via === 'carried' ? ' (carried from the previous review)' : ''}`;
}

/** One finding as `wairon review` numbers it: its 1-based stored position, severity, security tag, reference, origin, text and ruling. */
function findingLine(finding: ReviewFinding, index: number): string {
  const tags = `${finding.severity ?? 'error'}${finding.security ? ', security' : ''}`;
  const spec = finding.spec && finding.spec !== finding.ref ? ` (spec ${finding.spec})` : '';
  const head = `  ${index + 1}.${finding.id ? ` ${finding.id}` : ''} [${tags}] ${finding.ref}${spec} [${finding.origin}]: ${finding.text}`;
  return finding.ruling ? `${head} — IGNORED, ${rulingWords(finding)}` : head;
}

/** The agent review's verdict, derived by the core against the gate, as one phrase. */
function verdictWords(review: DesignReview): string {
  return review.verdict === 'approved' ? 'approved' : 'asks for changes';
}

/** The agent review of the design as it stands: its time, verdict, report, and the ignore command for its blocking findings. */
function printAgentReview(review: DesignReview, gate: FindingSeverity, current: boolean): void {
  const round = review.round !== undefined ? `, round ${review.round}${review.kind ? ` (${review.kind})` : ''}` : '';
  logger.info(`agent review: ${verdictWords(review)} under review gate ${gate}, by ${review.reviewer.id}, recorded at ${review.at}${round}${review.session ? ` (session ${review.session})` : ''}`);
  if (!current) {
    logger.info('  It is of an earlier design: the design changed since, so a new review is owed and its findings can no longer be ruled on.');
  }
  const report = review.report;
  if (!report) return;
  if (report.findings.length === 0) logger.info('  no findings.');
  report.findings.forEach((finding, i) => logger.info(findingLine(finding, i)));
  logger.info(`  checked: ${report.checked.length} claim(s); unchecked: ${report.unchecked.length} claim(s)`);
  if (report.codeExamined?.length) logger.info(`  code examined: ${report.codeExamined.join(', ')}`);
  if (report.codeNotExamined?.length) logger.info(`  code not examined: ${report.codeNotExamined.join(', ')}`);
  if (!current) return;
  const blocking = blockingFindings(report, gate);
  if (blocking.length > 0) {
    logger.warn(`Open findings at or above the review gate (${gate}) block approval: ${blocking.map((i) => String(i + 1)).join(', ')}.`);
    logger.info(`  Fix them and start a new reviewer, or ignore them: \`${ignoreCommand(blocking.map((i) => String(i + 1)).join(' '), review.at)}\``);
  } else if (report.findings.length > 0) {
    logger.info(`  Ignore or restore a finding by its number: \`${ignoreCommand('<n...>', review.at)}\` (add --undo to restore).`);
  }
}

/** What a round of the kind reads, as one phrase. */
function roundReads(kind: ReviewRoundKind): string {
  if (kind === 'delta') return 'a delta round, reading the ledger and the specs changed since the latest round';
  if (kind === 'sweep') return 'a sweep round, reading the whole change cold once more';
  return 'a full round, reading the whole change';
}

/** The review series: its rounds against the cap, the round owed, why it stopped, and its ledger. */
function printSeries(series: SeriesState): void {
  logger.info(`review series: ${series.rounds} of ${series.cap} round(s)`);
  if (series.stopped !== undefined) {
    logger.warn(`  The series stopped converging: ${series.stopped}. The decision is yours: more rounds, fixing chosen findings, ignoring the rest and approving, or checking chosen findings by hand.`);
  } else if (series.next !== undefined) {
    logger.info(`  next: ${roundReads(series.next)}`);
  }
  if (series.changedSinceRound.length > 0) {
    logger.info(`  changed since the latest round: ${series.changedSinceRound.slice(0, LIST_LIMIT).join(', ')}${series.changedSinceRound.length > LIST_LIMIT ? `, … and ${series.changedSinceRound.length - LIST_LIMIT} more` : ''}`);
  }
  if (series.ledger.length === 0) return;
  logger.info(`  ledger (${series.ledger.length} finding(s)):`);
  for (const entry of series.ledger) {
    const rounds = entry.firstRound === entry.lastRound ? `round ${entry.firstRound}` : `rounds ${entry.firstRound}-${entry.lastRound}`;
    logger.info(`    ${entry.id} [${entry.status}] (${entry.severity}${entry.security ? ', security' : ''}) ${entry.ref}, ${rounds}: ${entry.text}`);
  }
}

/** cli_runner.runReview — show the review, approve the design as it stands, or ignore (restore) findings of the agent review. */
export async function runReview(action?: string, findings?: number[], options?: ReviewOptions): Promise<void> {
  // Steps 1-2: the actions are approve and ignore.
  if (action !== undefined && action !== 'approve' && action !== 'ignore') {
    throw new WaironError(`unknown review action "${action}": the actions are \`approve\` and \`ignore <n...> --review <at>\`; without one, \`wairon review\` shows the review`);
  }
  // Step 3: the identity a lock would certify.
  const stateId = currentIdentity();
  if (action === 'approve') {
    // Steps 5-6: with --state, only the design of the review the human read is approved.
    if (options?.state !== undefined && options.state !== stateId) {
      throw new WaironError(
        `REVIEW_STATE_MOVED: the design changed since that review (shown ${shortIdentity(options.state)}, now ${shortIdentity(stateId)}), so nothing was approved. `
          + 'Run `wairon review` again to see the new changes and the command that approves them.',
      );
    }
    // Steps 7-9: a refusal is the core's own message (REVIEW_FINDINGS_OPEN names each blocking finding and the ignore command).
    const review = approveDesign(stateId);
    const readiness = lockReadiness(stateId);
    logger.success(`Approved the design as it stands (${shortIdentity(stateId)}) by ${describeApprover(review.reviewer)} at ${review.at}.`);
    printReadiness(readiness);
    logger.info('A design that moves after this approval needs a new one.');
    return;
  }
  if (action === 'ignore') {
    // Steps 9-10.
    const numbers = findings ?? [];
    if (numbers.length === 0 || !options?.review) {
      throw new WaironError(
        'name the findings and the review: wairon review ignore <n...> --review <at> — the numbers and the recorded time are the ones `wairon review` prints '
          + '(`wairon review ignore 2 3 --review <at> --reason "false positive"`, or `wairon review ignore --undo 2 --review <at>` to restore one)',
      );
    }
    // Step 11: each 1-based number less one is its stored position; refusals are the core's (RULING_*).
    const rulings: FindingRulingRequest[] = numbers.map((n) => ({ index: n - 1, ...(options.reason ? { reason: options.reason } : {}) }));
    const review = ruleFindings(stateId, options.review, rulings, options.undo === true);
    // Step 12.
    const readiness = lockReadiness(stateId);
    // Step 13.
    const held = review.report?.findings ?? [];
    for (const n of [...new Set(numbers)]) {
      const finding = held[n - 1];
      if (!finding) continue;
      const head = `${n} (${finding.severity ?? 'error'}${finding.security ? ', security' : ''}) ${finding.ref}`;
      if (finding.ruling) logger.success(`Ignored finding ${head}: ${rulingWords(finding)}.`);
      else logger.success(`Restored finding ${head}: it is open again.`);
    }
    logger.info(`The agent review recorded at ${review.at} now ${verdictWords(review)} under review gate ${readiness.settings.reviewGate}.`);
    if (readiness.approval) logger.success(`This design is approved already (by ${describeApprover(readiness.approval.reviewer)} at ${readiness.approval.at}).`);
    else logger.info('To approve this design: `wairon review approve`, or the Approve button of the dev page.');
    printReadiness(readiness);
    return;
  }
  // Steps 14-16: show.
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
  const agent = readiness.agentReview ?? readiness.lastAgentReview;
  if (agent) printAgentReview(agent, readiness.settings.reviewGate, readiness.agentReview !== null);
  if (readiness.series) printSeries(readiness.series);
  logger.blank();
  if (readiness.approval) logger.success(`This design is approved already (by ${describeApprover(readiness.approval.reviewer)} at ${readiness.approval.at}).`);
  else logger.info(`To approve exactly this design: \`wairon review approve --state ${stateId}\` (refused once the design moves), or the Approve button of the dev page.`);
  printReadiness(readiness);
}

/** cli_runner.runApproval — show or change who approves before an agent may lock, whether an agent review comes first, and the review gate. */
export async function runApproval(options: ApprovalOptions): Promise<void> {
  // Steps 1-3: nothing to change shows the settings.
  if (options.by === undefined && options.agentReview === undefined && options.reviewGate === undefined
    && options.reviewRounds === undefined && options.notify === undefined && !options.reset) {
    logger.header('Approval settings');
    printSettings(approvalSettings());
    logger.blank();
    logger.info('Change them: `wairon approval --by human|agent`, `--agent-review on|off`, `--review-gate warning|error|critical`, `--review-rounds <n>`, `--notify on|off`, `--reset`; add `--machine` for every project on this machine.');
    return;
  }
  // Step 4: the values are checked where the flags are read (parseApprovalFlags), so a bad one never gets here.
  const change: ApprovalSettingsOverride = {
    ...(options.by !== undefined ? { approver: options.by } : {}),
    ...(options.agentReview !== undefined ? { agentReview: options.agentReview } : {}),
    ...(options.reviewGate !== undefined ? { reviewGate: options.reviewGate } : {}),
    ...(options.notify !== undefined ? { notify: options.notify } : {}),
    ...(options.reviewRounds !== undefined ? { reviewRounds: options.reviewRounds } : {}),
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

/** The `--by`, `--agent-review`, `--review-gate`, `--review-rounds` and `--notify` flag values as the options carry them, refusing any other value by naming the accepted ones. */
export function parseApprovalFlags(flags: { by?: string; agentReview?: string; reviewGate?: string; reviewRounds?: string; notify?: string; machine?: boolean; reset?: boolean }): ApprovalOptions {
  if (flags.by !== undefined && flags.by !== 'human' && flags.by !== 'agent') {
    throw new WaironError(`--by takes human or agent, not "${flags.by}"`);
  }
  if (flags.agentReview !== undefined && flags.agentReview !== 'on' && flags.agentReview !== 'off') {
    throw new WaironError(`--agent-review takes on or off, not "${flags.agentReview}"`);
  }
  if (flags.reviewGate !== undefined && !(REVIEW_GATES as readonly string[]).includes(flags.reviewGate)) {
    const why = flags.reviewGate === 'note' ? ': a gate of note would block approval on wording' : '';
    throw new WaironError(`--review-gate takes warning, error or critical, not "${flags.reviewGate}"${why}`);
  }
  if (flags.notify !== undefined && flags.notify !== 'on' && flags.notify !== 'off') {
    throw new WaironError(`--notify takes on or off, not "${flags.notify}"`);
  }
  if (flags.reviewRounds !== undefined && !(/^\d+$/.test(flags.reviewRounds.trim()) && Number(flags.reviewRounds) >= 1)) {
    throw new WaironError(`--review-rounds takes a whole number of rounds, at least 1, not "${flags.reviewRounds}"`);
  }
  return {
    ...(flags.reviewRounds !== undefined ? { reviewRounds: Number(flags.reviewRounds) } : {}),
    ...(flags.by !== undefined ? { by: flags.by } : {}),
    ...(flags.agentReview !== undefined ? { agentReview: flags.agentReview === 'on' } : {}),
    ...(flags.reviewGate !== undefined ? { reviewGate: flags.reviewGate as FindingSeverity } : {}),
    ...(flags.notify !== undefined ? { notify: flags.notify === 'on' } : {}),
    ...(flags.machine ? { machine: true } : {}),
    ...(flags.reset ? { reset: true } : {}),
  };
}

/**
 * The finding numbers `wairon review ignore` names, as argv hands them: each a
 * whole number from 1, refused otherwise by naming the numbers `wairon review` shows.
 */
export function parseFindingNumbers(args: string[] | undefined): number[] {
  return (args ?? []).map((arg) => {
    const n = Number(arg);
    if (!/^\d+$/.test(arg) || !Number.isInteger(n) || n < 1) {
      throw new WaironError(`"${arg}" is not a finding number: name the findings by the numbers \`wairon review\` shows (1, 2, ...)`);
    }
    return n;
  });
}

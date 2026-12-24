import chalk from 'chalk';
import { logger } from '../utils/logger.js';
import { WaironError } from '../utils/errors.js';
import { assertProjectInitialized } from '../config/paths.js';
import { getProjectRoot } from '../utils/fs.js';
import { resolveTarget, promoteAttached, stageVersionsAttached, pruneAttached, exportAttached, importAttached } from './remote.js';
import { gitHead } from '../io/index.js';
import {
  approvalSettings,
  pruneStage,
  exportStageVersion,
  importStageVersion,
  localApprover,
} from './adapters/core.js';
import { stageCheck, stageVersions, stagePromote } from './validate.js';
import { releaseKeyId, type PromotionOutcome, type PromotionRequest, type ReleaseKey, type StageVersion } from '../models/stages.js';
import type { ApprovalApprover } from '../core/approval-settings.js';
import type { StageCheck, StageHolding } from '../validator/stages.js';

// ---------------------------------------------------------------------------
// `wairon stage check | versions | prune | export | import` and `wairon promote`
// (cli_runner_impl runStageCheck, runStageVersions, runStagePrune,
// runStageExport, runStageImport, runPromote).
//
// With git a stage is a branch and wairon only gates (`stage check`, run in
// CI); without git the stages are the project's own store (.wai/stages/) and
// `promote` writes it. Every refusal is a WaironError, so the portal prints it
// as one line with exit 1.
// ---------------------------------------------------------------------------

/** promote_options — the flags of `wairon promote <stage>`. */
export interface PromoteOptions {
  /** --revert <n>: put back a version the stage held before (a revert) instead of promoting the stage below's. */
  version?: number;
  /** --dry-run: judge and answer the promotion, write nothing. */
  dryRun: boolean;
  /** --reason: the override reason, recorded with the promotion, to promote past broken consumers. */
  reason?: string;
  /** --search folders for the impact step. */
  search: string[];
  /** --via: the agent running the promotion (sdd_promote_stage). */
  via?: string;
  /** --session: the agent's MCP session. */
  session?: string;
}

/** A release key as the short digest the reports print. */
function shortKey(key: ReleaseKey): string {
  return releaseKeyId(key).slice(0, 12);
}

/** Whether the project is a git checkout: the step every git-less-only command asks first. */
function inGit(): boolean {
  return gitHead.head(getProjectRoot()) !== undefined;
}

/**
 * cli_runner.runStageCheck — the CI gate on a stage branch. Prints the report
 * and exits non-zero when the check fails, so branch protection can block the merge.
 */
export async function runStageCheck(stage: string, by?: ApprovalApprover, search?: string[]): Promise<void> {
  assertProjectInitialized();
  // Step 1.
  const check = stageCheck(stage, by ?? 'human', search);
  // Step 2: the report.
  logger.header(`Stage check: ${check.stage} at ${check.commit.slice(0, 12)}`);
  if (check.key) logger.info(`Release key: ${shortKey(check.key)}`);
  if (check.heldBy !== undefined) logger.info(`Held below by: ${check.heldBy}`);
  for (const problem of check.problems) logger.error(problem);
  printCheckedMembers(check);
  if (check.leftovers.length > 0) {
    logger.warn('Files of .wai a hotfix merge left over (remove them in the pull request):');
    for (const file of check.leftovers) console.log(`  ${file}`);
  }
  const impact = check.impact;
  if (impact) {
    logger.info(impact.note);
    if (impact.broken.length > 0) {
      logger.error(`The promotion breaks: ${impact.broken.join(', ')}${impact.overridden ? ' (overridden)' : ''}`);
    }
  }
  // Steps 3-5: exit zero when it passed, non-zero so the job fails when it did not.
  if (check.passed) {
    logger.success(`Stage check passed: ${check.stage}.`);
    return;
  }
  logger.error(`Stage check failed: ${check.stage}.`);
  process.exit(1);
}

/**
 * A family root's project members as the check verified them at the stage,
 * in walk order: verified (at the checked commit, travelling with its parent,
 * or on its own stage branches) or refused with why. The family's own refusal
 * is among the problems printed above.
 */
function printCheckedMembers(check: StageCheck): void {
  if (check.members === undefined || check.members.length === 0) return;
  logger.info('Project members:');
  for (const member of check.members) {
    const name = `member "${member.alias}"${member.parent !== undefined ? ` (of "${member.parent}")` : ''}`;
    if (member.refusal !== undefined) console.log(`  ${name}: refused — ${member.refusal}`);
    else console.log(`  ${name}: verified at ${check.stage}${member.key !== undefined ? ` (release key ${member.key.slice(0, 12)})` : ''}`);
  }
}

/** One stage of the listing: its branch, what it holds and its versions newest first. */
function printHolding(holding: StageHolding): void {
  const branch = holding.branch !== undefined ? ` (branch ${holding.branch})` : '';
  const holds = holding.holds !== undefined ? ` holds ${holding.holds}` : ' holds nothing';
  console.log(`${chalk.bold(holding.stage)}${branch}${holding.stage === 'dev' ? '' : holds}`);
  for (const version of holding.versions) {
    const when = version.at !== undefined ? ` ${version.at}` : '';
    const by = version.by !== undefined ? ` by ${version.by}` : '';
    const mark = version.version === holding.holds ? ' *' : '';
    console.log(`  ${version.version}${mark} key ${shortKey(version.key)}${when}${by}`);
    if (!version.passes) {
      for (const problem of version.problems) console.log(`    ${chalk.red('✖')} ${problem}`);
    }
  }
  for (const problem of holding.problems) console.log(`  ${chalk.yellow('⚠')} ${problem}`);
}

/** cli_runner.runStageVersions — every stage with the version it holds and all its versions. */
export async function runStageVersions(): Promise<void> {
  // Steps 1-4: an ATTACHED checkout reads its hosted project's stages on the instance.
  const target = resolveTarget(getProjectRoot(), {});
  if (target) {
    console.log(await stageVersionsAttached(target));
    return;
  }
  assertProjectInitialized();
  // Step 5: every version's tests recomputed.
  const holdings = stageVersions(true);
  // Step 6.
  logger.header('Stages');
  for (const holding of holdings) printHolding(holding);
}

/** What a git-less promotion prints: the stage, the version and its key. */
function describeVersion(version: StageVersion): string {
  return `version ${version.number} (key ${shortKey(version.key)})`;
}

/** The refusal every git project gets from a git-less-only command. */
function refuseWithGit(message: string): never {
  throw new WaironError(message);
}

/**
 * cli_runner.runPromote — the git-less promotion. Refused with git (a stage is
 * a branch); otherwise carried out by the promotion gate (validator_portal
 * stagePromote), the one gated path every writer of a stage store takes: it
 * judges dev's design releasable, takes dev's snapshot, asks the store, judges
 * the consumer impact and writes it unless a dry run was asked or an agent
 * promotes under approver human. This prints its outcome.
 */
export async function runPromote(stage: string, options: PromoteOptions): Promise<void> {
  // Steps 1-4: an ATTACHED checkout promotes on the instance, --via as the agent so
  // an agent's promotion stays an agent's there (--search is not used: the instance reads its own records).
  const target = resolveTarget(getProjectRoot(), {});
  if (target) {
    printAttachedPromotion(await promoteAttached(target, stage, options.version, options.dryRun, options.reason, options.via), options.via, options.version !== undefined);
    return;
  }
  assertProjectInitialized();
  // Steps 5-7: with git a stage is a branch.
  if (inGit()) {
    refuseWithGit(
      `with git a stage is a branch: promote "${stage}" by a pull request into its branch, gated in CI with \`wairon stage check ${stage} --by human|agent\`. wairon writes nothing, it gates.`,
    );
  }
  // Step 8: who promotes follows the approval settings in force on this machine.
  const settings = approvalSettings();
  // Step 9: who promotes.
  const promotedBy = localApprover().id;
  const request: PromotionRequest = {
    stage,
    promotedBy,
    ...(options.version !== undefined ? { version: options.version } : {}),
    ...(options.via !== undefined ? { via: options.via } : {}),
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
  };
  // Step 10: the gated promotion.
  const outcome = stagePromote({
    request,
    dryRun: options.dryRun,
    requireHuman: settings.approver === 'human',
    ...(options.search.length > 0 ? { search: options.search } : {}),
  });
  // Steps 11-17: print the outcome.
  printPromotion(outcome, promotedBy, options.via);
}

/**
 * The instance answers a PromotionOutcome as JSON inside a non-error tool result,
 * a refusal included: a refusal throws here exactly as the local path does (exit
 * non-zero), an answered-only outcome says nothing was written, a written
 * promotion prints as the local one does. Anything else is printed as it came.
 */
function printAttachedPromotion(answer: string, via: string | undefined, reverted = false): void {
  let outcome: PromotionOutcome | undefined;
  try {
    const parsed: unknown = JSON.parse(answer);
    if (parsed !== null && typeof parsed === 'object' && typeof (parsed as { stage?: unknown }).stage === 'string') outcome = parsed as PromotionOutcome;
  } catch {
    outcome = undefined;
  }
  if (outcome === undefined) {
    console.log(answer);
    return;
  }
  if (outcome.refusal !== undefined) throw new WaironError(outcome.refusal);
  if (outcome.promotion?.version === undefined) {
    if (outcome.answeredOnly !== undefined) {
      if (outcome.impact) logger.info(outcome.impact.note);
      logger.info(`Not written: ${outcome.answeredOnly}.`);
      return;
    }
    console.log(answer);
    return;
  }
  // A revert's version keeps its ORIGINAL promoter; the instance's own promoter is not in the outcome, so a revert names the instance.
  printPromotion(outcome, reverted ? 'the instance' : outcome.promotion.version.promotedBy ?? 'the instance', via);
}

/** runPromote steps 11-17: a refusal (exit non-zero), nothing to do, a dry run, or the promotion made. */
function printPromotion(outcome: PromotionOutcome, promotedBy: string, via: string | undefined): void {
  const { stage, promotion, impact } = outcome;
  // Steps 11-12: refused.
  if (outcome.refusal !== undefined) throw new WaironError(outcome.refusal);
  if (promotion?.version === undefined) throw new WaironError(`nothing to promote into ${stage}`);
  // Steps 13-14: the stage already holds the key.
  if (promotion.held === true) {
    logger.info(`Stage ${stage} already holds this release: ${describeVersion(promotion.version)}. Nothing to do.`);
    printNotes(outcome);
    return;
  }
  const replaced = promotion.replaces !== undefined ? `, replacing version ${promotion.replaces}` : '';
  // Steps 15-16: answered only.
  if (outcome.answeredOnly !== undefined) {
    logger.info(`Dry run: stage ${stage} would hold ${describeVersion(promotion.version)}${replaced}.`);
    if (impact) logger.info(impact.note);
    printMembers(outcome, false);
    logger.info(`Not written: ${outcome.answeredOnly}.`);
    return;
  }
  // Step 17: the promotion made.
  logger.success(`Promoted stage ${stage}: it holds ${describeVersion(promotion.version)}${replaced}, promoted by ${promotedBy}${via !== undefined ? ` via ${via}` : ''}.`);
  if (impact) logger.info(impact.note);
  printMembers(outcome, true);
}

/** What a promotion reports without refusing: each project member whose stage does not hold the key the held version records for it. */
function printNotes(outcome: PromotionOutcome): void {
  for (const note of outcome.notes ?? []) logger.warn(note);
}

/**
 * The project members a family root's promotion moved (or would move) with it,
 * at every depth in walk order: moved, left as it is, or verified on its own
 * git branches, each with the consumer impact judged for it.
 */
function printMembers(outcome: PromotionOutcome, written: boolean): void {
  for (const member of outcome.members ?? []) {
    const name = `member "${member.alias}"${member.parent !== undefined ? ` (of "${member.parent}")` : ''}`;
    const version = member.promotion?.version;
    if (member.verified === true) logger.info(`  ${name}: verified, its stage ${outcome.stage} already holds the recorded release on its own git branches`);
    else if (member.promotion?.held === true) logger.info(`  ${name}: its stage ${outcome.stage} already holds the recorded release${version ? ` (${describeVersion(version)})` : ''}, left as it is`);
    else if (version !== undefined) {
      const replaced = member.promotion?.replaces !== undefined ? `, replacing version ${member.promotion.replaces}` : '';
      logger.info(`  ${name}: ${written ? 'holds' : 'would hold'} ${describeVersion(version)}${replaced}`);
    }
    if (member.impact !== undefined && member.impact.lookedFor) logger.info(`    ${member.impact.note}`);
  }
}

/** cli_runner.runStagePrune — remove git-less versions a stage does not hold now. */
export async function runStagePrune(stage: string, numbers: number[]): Promise<void> {
  // Steps 1-4: an ATTACHED checkout prunes its hosted project's stage on the instance.
  const target = resolveTarget(getProjectRoot(), {});
  if (target) {
    console.log(await pruneAttached(target, stage, numbers));
    return;
  }
  assertProjectInitialized();
  // Steps 1-3.
  if (inGit()) refuseWithGit('git projects prune with git: a version is a stage branch commit, and its history is git\'s to keep or rewrite');
  // Step 4.
  const removed = pruneStage(stage, numbers);
  // Step 5.
  const skipped = numbers.filter((n) => !removed.includes(n));
  logger.success(`Pruned from ${stage}: ${removed.length > 0 ? removed.join(', ') : 'nothing'}.`);
  if (skipped.length > 0) logger.info(`Skipped (stage ${stage} holds no such version): ${skipped.join(', ')}.`);
}

/** cli_runner.runStageExport — write one git-less version to a file. */
export async function runStageExport(stage: string, number: number, file: string): Promise<void> {
  // Steps 1-4: an ATTACHED checkout exports its hosted project's version from the instance.
  const target = resolveTarget(getProjectRoot(), {});
  if (target) {
    await exportAttached(target, stage, number, file);
    logger.success(`Exported ${stage} version ${number} of the hosted project "${target.projectId}" to ${file}.`);
    return;
  }
  assertProjectInitialized();
  // Steps 5-7.
  if (inGit()) refuseWithGit('with git a version is a commit: its stage branch commit, not a file');
  // Step 8.
  const bundle = exportStageVersion(stage, number, file);
  // Step 9.
  logger.success(`Exported ${stage} version ${bundle.version.number} to ${file}.`);
}

/** cli_runner.runStageImport — put an exported version back into its stage's folder. */
export async function runStageImport(file: string): Promise<void> {
  // Steps 1-4: an ATTACHED checkout puts the version back into its hosted project's stage store on the instance.
  const target = resolveTarget(getProjectRoot(), {});
  if (target) {
    const imported = importedVersion(await importAttached(target, file));
    logger.success(`Imported ${imported.stage} version ${imported.number} from ${file} into the hosted project "${target.projectId}". \`wairon promote ${imported.stage} --revert ${imported.number}\` puts it back into the stage.`);
    return;
  }
  assertProjectInitialized();
  // Steps 5-7.
  if (inGit()) refuseWithGit('with git a version is a commit: its stage branch commit, not a file');
  // Step 8.
  const version = importStageVersion(file);
  // Step 9.
  logger.success(`Imported ${version.stage} version ${version.number} from ${file}. \`wairon promote ${version.stage} --revert ${version.number}\` puts it back into the stage.`);
}

/** The stage and number of the version record the instance answered for an import (its JSON text). */
function importedVersion(answer: string): { stage: string; number: number | string } {
  try {
    const record = JSON.parse(answer) as { stage?: unknown; number?: unknown };
    if (typeof record.stage === 'string' && typeof record.number === 'number') return { stage: record.stage, number: record.number };
  } catch {
    /* not JSON: named by placeholders below */
  }
  return { stage: '<stage>', number: '<n>' };
}

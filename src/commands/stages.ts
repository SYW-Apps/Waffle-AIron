import chalk from 'chalk';
import { logger } from '../utils/logger.js';
import { WaironError } from '../utils/errors.js';
import { assertProjectInitialized } from '../config/paths.js';
import { getProjectRoot } from '../utils/fs.js';
import { gitHead } from '../io/index.js';
import {
  loadProjectConfig,
  approvalSettings,
  promoteStage,
  pruneStage,
  exportStageVersion,
  importStageVersion,
  localApprover,
} from './adapters/core.js';
import { stageCheck, stageVersions, stageImpact } from './validate.js';
import { checkApproval } from './lock.js';
import { exportSurface } from './adapters/surfaces.js';
import { isPart, liveExternals, stageBelow, stageLadder } from '../models/project.js';
import { releaseKeyId, type PromotionRequest, type ReleaseKey, type StageOverride, type StageVersion } from '../models/stages.js';
import type { ApprovalApprover } from '../core/approval-settings.js';
import type { StageHolding } from '../validator/stages.js';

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
  if (check.leftovers.length > 0) {
    logger.warn('Files of .wai a hotfix merge left over (remove them in the pull request):');
    for (const file of check.leftovers) console.log(`  ${file}`);
  }
  logger.info(check.impact.note);
  if (check.impact.broken.length > 0) {
    logger.error(`The promotion breaks: ${check.impact.broken.join(', ')}${check.impact.overridden ? ' (overridden)' : ''}`);
  }
  // Steps 3-5: exit zero when it passed, non-zero so the job fails when it did not.
  if (check.passed) {
    logger.success(`Stage check passed: ${check.stage}.`);
    return;
  }
  logger.error(`Stage check failed: ${check.stage}.`);
  process.exit(1);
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
  assertProjectInitialized();
  // Step 1: every version's tests recomputed.
  const holdings = stageVersions(true);
  // Step 2.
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
 * cli_runner.runPromote — the git-less promotion. Gates it (from dev: the dev
 * lock holds and is final under the approval setting, no input debt, no path
 * external reading dev live), takes dev's surface snapshot, asks the store for
 * the promotion as a dry run, judges its impact and writes it unless a dry run
 * was asked or an agent promotes under approver human.
 */
export async function runPromote(stage: string, options: PromoteOptions): Promise<void> {
  assertProjectInitialized();
  // Steps 1-3: with git a stage is a branch.
  if (inGit()) {
    refuseWithGit(
      `with git a stage is a branch: promote "${stage}" by a pull request into its branch, gated in CI with \`wairon stage check ${stage} --by human|agent\`. wairon writes nothing, it gates.`,
    );
  }
  // Step 4.
  const config = loadProjectConfig();
  if (!config) throw new WaironError('this folder holds no project configuration (.wai/project.yaml): run `wairon init` first');
  // Steps 5-6.
  const ladder = stageLadder(config).map((s) => s.name);
  if (isPart(config)) {
    throw new WaironError('the stage cannot be promoted to: this project is a part, it shares its parent\'s stages: promote from the parent');
  }
  if (!ladder.includes(stage)) {
    throw new WaironError(`the stage cannot be promoted to: "${stage}" is not a stage of this project's ladder (${ladder.join(', ')})`);
  }
  if (stage === 'dev') {
    throw new WaironError('the stage cannot be promoted to: dev is where specs are locked, never promoted to: promote into a stage above it');
  }
  // Step 7: who promotes follows the approval settings in force on this machine.
  const settings = approvalSettings();
  const agentUnderHuman = options.via !== undefined && settings.approver === 'human';
  // Step 8: a new version from dev?
  const fromDev = stageBelow(config, stage)?.name === 'dev' && options.version === undefined;
  let surface: PromotionRequest['surface'];
  if (fromDev) {
    // Steps 9-11: the dev lock, as lock-check judges it, strict, with a human behind it under approver human.
    const verdict = checkApproval(true, settings.approver === 'human');
    if (!verdict.approved) {
      throw new WaironError(`dev's design is not releasable: ${verdict.message}`);
    }
    // Steps 12-13: a release pins everything it consumes.
    const live = liveExternals(config);
    if (live.length > 0) {
      throw new WaironError(
        `a path external reads dev live: ${live.join(', ')}. A release pins everything it consumes, so a reset to it later is judged against the contracts it was released with: pin ${live.length === 1 ? 'it' : 'them'} (\`wairon externals pin\`) or read a released version.`,
      );
    }
    // Step 14: dev's surface snapshot at project audience, which a new version releases.
    surface = exportSurface('project', 'native').snapshot as PromotionRequest['surface'];
  }
  // Step 15: who promotes.
  const promotedBy = localApprover().id;
  const request: PromotionRequest = {
    stage,
    promotedBy,
    ...(options.version !== undefined ? { version: options.version } : {}),
    ...(surface !== undefined ? { surface } : {}),
    ...(options.via !== undefined ? { via: options.via } : {}),
    ...(options.reason !== undefined ? { reason: options.reason } : {}),
  };
  // Step 16: the promotion as a dry run.
  const started = Date.now();
  const planned = promoteStage(request, true);
  // Steps 17-18: refused, or the stage already holds the key (its version predates this run: a version the dry run just built is stamped now).
  if (planned.refusal !== undefined) throw new WaironError(planned.refusal);
  if (planned.version === undefined) throw new WaironError(`nothing to promote into ${stage}`);
  if (!planned.wrote && Date.parse(planned.version.promotedAt) < started) {
    logger.info(`Stage ${stage} already holds this release: ${describeVersion(planned.version)}. Nothing to do.`);
    return;
  }
  // Step 19: the consumer impact of the key at the stage; --reason is the override.
  const override: StageOverride | null = options.reason !== undefined ? { reason: options.reason, consumers: [] } : null;
  const impact = stageImpact(stage, planned.version.key, override, options.search.length > 0 ? options.search : undefined);
  // Steps 20-21.
  if (impact.broken.length > 0 && !impact.overridden) {
    throw new WaironError(`the promotion breaks consumers: ${impact.broken.join(', ')}. --reason <text> promotes past them, the reason kept with the promotion.`);
  }
  // Steps 22-23: answer only.
  const replaced = planned.replaces !== undefined ? `, replacing version ${planned.replaces}` : '';
  if (options.dryRun || agentUnderHuman) {
    logger.info(`Dry run: stage ${stage} would hold ${describeVersion(planned.version)}${replaced}.`);
    logger.info(impact.note);
    if (agentUnderHuman && !options.dryRun) {
      logger.warn(`Not written: the approval setting makes an agent's promotion a dry run (approver human). A human runs \`wairon promote ${stage}\`.`);
    }
    return;
  }
  // Step 24: write it.
  const done = promoteStage(request, false);
  if (done.refusal !== undefined) throw new WaironError(done.refusal);
  const held = done.version ?? planned.version;
  // Step 25.
  logger.success(`Promoted stage ${stage}: it holds ${describeVersion(held)}${done.replaces !== undefined ? `, replacing version ${done.replaces}` : ''}, promoted by ${promotedBy}${options.via !== undefined ? ` via ${options.via}` : ''}.`);
  logger.info(impact.note);
}

/** cli_runner.runStagePrune — remove git-less versions a stage does not hold now. */
export async function runStagePrune(stage: string, numbers: number[]): Promise<void> {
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
  assertProjectInitialized();
  // Steps 1-3.
  if (inGit()) refuseWithGit('with git a version is a commit: its stage branch commit, not a file');
  // Step 4.
  const bundle = exportStageVersion(stage, number, file);
  // Step 5.
  logger.success(`Exported ${stage} version ${bundle.version.number} to ${file}.`);
}

/** cli_runner.runStageImport — put an exported version back into its stage's folder. */
export async function runStageImport(file: string): Promise<void> {
  assertProjectInitialized();
  // Steps 1-3.
  if (inGit()) refuseWithGit('with git a version is a commit: its stage branch commit, not a file');
  // Step 4.
  const version = importStageVersion(file);
  // Step 5.
  logger.success(`Imported ${version.stage} version ${version.number} from ${file}. \`wairon promote ${version.stage} --revert ${version.number}\` puts it back into the stage.`);
}

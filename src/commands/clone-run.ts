import { logger } from '../utils/logger.js';
import { WaironError } from '../utils/errors.js';
import { runWithProjectRoot } from '../utils/fs.js';
import { cloneProject, loadProjectConfig } from './adapters/core.js';
import { listRules, validateProject } from './validate.js';
import type { ClonePlan, CloneReport, CloneRequest } from '../core/index.js';
import type { ValidationIssue } from '../core/validation.js';

// ---------------------------------------------------------------------------
// `wairon clone <destination>` (cli_runner runClone): make a new project from
// this project's design, or with --report print the plan and write nothing.
// ---------------------------------------------------------------------------

/** clone_command_options — the flags of `wairon clone <destination>`, as the command line parsed them. */
export interface CloneCommandOptions {
  /** --id <id>: the clone's project id (required). */
  id: string;
  /** --depth <depth>: interfaces or implementations (default implementations). */
  depth?: string;
  /** --language <language>: the language the clone is realized in (its L0 targetLanguage); omitted, the source's languages stay. */
  language?: string;
  /** --keep-linkage: keep code linkage, allow evidence and the allows of code findings. */
  keepLinkage?: boolean;
  /** --report: print the plan and write nothing. */
  report?: boolean;
}

/** The depths `--depth` takes. */
const DEPTHS = ['interfaces', 'implementations'] as const;

/**
 * cli_runner.runClone — clone this project into destination, then validate the
 * clone and print what was dropped, rewritten and left to do; with --report,
 * print the plan alone. Findings never fail the command; a refusal raises.
 */
export async function runClone(destination: string, options: CloneCommandOptions): Promise<void> {
  // Step 1: the flags as a clone request.
  const depth = options.depth ?? 'implementations';
  // Step 2: is the depth neither interfaces nor implementations?
  if (!(DEPTHS as readonly string[]).includes(depth)) {
    // Step 3: refuse, naming the two depths, before anything is read.
    throw new WaironError(`Unknown depth "${depth}": --depth takes interfaces or implementations.`);
  }
  // Step 4: the codes of every rule that judges code, whose allows go with the linkage.
  const codeFindingCodes = new Set(listRules().filter((rule) => rule.judges === 'code').flatMap((rule) => rule.codes.map((c) => c.code)));
  const request: CloneRequest = {
    id: options.id,
    depth: depth as CloneRequest['depth'],
    ...(options.language !== undefined ? { language: options.language } : {}),
    keepLinkage: options.keepLinkage === true,
    dryRun: options.report === true,
    codeFindingCodes,
  };
  // Step 5: clone this project, or under --report derive the plan alone.
  const report = cloneProject(destination, request);
  // Step 6: was only the plan asked for?
  if (options.report === true) {
    // Step 7: print the plan.
    printPlan(report);
    // Step 8: done; nothing was written in the source or the destination.
    return;
  }
  // Steps 9-10: validate the new project with the owner's gate, bound to the destination.
  const issues = runWithProjectRoot(report.destination, () => validateProject(cloneGateOptions()).issues);
  // Step 11: print what the clone did, then its findings as the to-do list.
  printClone(report);
  printFindings(issues, report.plan.language !== null);
  // Step 12: done.
}

/** The owner's gate over the bound clone, under its own rules and type. */
function cloneGateOptions(): { rules?: NonNullable<ReturnType<typeof loadProjectConfig>>['rules']; projectType?: string; memberDepth: number } {
  const config = loadProjectConfig();
  return { rules: config?.rules, projectType: config?.projectType, memberDepth: 0 };
}

/** The lines every view of a plan shares: id, origin, depth, drops, members left out, parts, relocations and the implementations to review. */
function planLines(plan: ClonePlan): string[] {
  const lines: string[] = [];
  const from = plan.config.clonedFrom;
  lines.push(`id: ${plan.config.id} (cloned from ${from.project} at ${from.stateId})`);
  lines.push(`depth: ${plan.depth}${plan.config.designDepth ? `, rules.designDepth set to ${plan.config.designDepth}` : ''}`);
  for (const [id, depth] of Object.entries(plan.subsystemDepths)) lines.push(`  subsystem ${id}: designDepth ${depth}`);
  if (plan.language !== null) {
    lines.push(`language: ${plan.language} (the L0 targetLanguage; method names stay as they are, and code spells each in its language)`);
    for (const [id, overridden] of Object.entries(plan.subsystemLanguagesCleared)) {
      lines.push(`  subsystem ${id}: its targetLanguage override ${overridden} cleared (set it back if it really is another stack)`);
    }
  }
  if (plan.droppedImplementations.length > 0) {
    lines.push(`implementations left out (${plan.droppedImplementations.length}): ${plan.droppedImplementations.join(', ')}`);
  }
  lines.push(plan.dropLinkage
    ? 'code linkage, allow evidence and the debt register: dropped (no file they name exists in the clone)'
    : 'code linkage, allow evidence and the allows of code findings: kept (--keep-linkage); the debt register stays');
  if (plan.dropLinkage) {
    const codes = [...plan.droppedAllowCodes].sort();
    lines.push(codes.length > 0
      ? `allows of code findings: dropped (${codes.length} code${codes.length === 1 ? '' : 's'} judged on code: ${codes.join(', ')})`
      : 'allows of code findings: none named, every allow travels');
  }
  for (const root of plan.leftOutRoots) lines.push(`project member left out (referenced from the source): ${root}`);
  for (const part of plan.copiedParts) lines.push(`part copied in: ${part.alias} from ${part.from} to ${part.to}/`);
  const relocations: [string, { alias: string; from: string; to: string }[]][] = [
    ['members', plan.config.members],
    ['externals', plan.config.externals],
    ['extensions.packs', plan.config.packPaths],
  ];
  for (const [field, list] of relocations) {
    for (const r of list) lines.push(`relocated ${field} ${r.alias}: ${r.from} -> ${r.to}`);
  }
  if (plan.config.catalogue !== null) lines.push(`relocated catalogue: -> ${plan.config.catalogue}`);
  const toReview = Object.entries(plan.implementationsToReview);
  if (toReview.length > 0) {
    lines.push(`implementations to review when the clone moves to another stack (${toReview.length}; each reaches a library, so its steps may name it):`);
    for (const [id, libraries] of toReview) lines.push(`  ${id}: ${libraries.join(', ')}`);
  }
  return lines;
}

/** Step 7: the plan, written nothing. */
function printPlan(report: CloneReport): void {
  logger.header(`Clone plan for ${report.destination} (--report: nothing was written in the source or the destination)`);
  for (const line of planLines(report.plan)) logger.info(line);
}

/** Step 11: what the clone did. */
function printClone(report: CloneReport): void {
  logger.success(`Cloned into ${report.destination}: a new project, never approved — its first approval is yours.`);
  for (const line of planLines(report.plan)) logger.info(line);
  logger.info(`roots carried: ${report.roots.join(', ')}`);
  if (report.approvalsDropped.length > 0) logger.info(`locks left out: ${report.approvalsDropped.join(', ')}`);
  if (report.backupPath) logger.info(`an unauthored tree the destination held was set aside in ${report.backupPath}`);
  if (report.stagingLeftBehind) logger.warn(`the staging directory could not be removed: ${report.stagingLeftBehind} — remove it by hand`);
}

/**
 * Step 11: the clone's findings, grouped by code, as its to-do list; they never
 * change the exit code. After a language change the escaped reserved names are
 * listed too: the code now spells them escaped, and the author may rename.
 */
function printFindings(issues: ValidationIssue[], languageChanged: boolean): void {
  const counted = issues.filter((issue) => issue.severity !== 'notice' || (languageChanged && issue.code === 'RESERVED_IDENTIFIER_ESCAPED'));
  if (counted.length === 0) {
    logger.success('The clone validates: no errors and no warnings.');
    return;
  }
  logger.header(`To do in the clone (${counted.length} finding${counted.length === 1 ? '' : 's'})`);
  const byCode = new Map<string, ValidationIssue[]>();
  for (const issue of counted) byCode.set(issue.code, [...(byCode.get(issue.code) ?? []), issue]);
  for (const [code, list] of byCode) {
    logger.warn(`[${code}] ${list.length}× — ${list[0].message}`);
  }
}

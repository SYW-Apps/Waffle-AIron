import * as path from 'path';
import { logger } from '../utils/logger.js';
import { diffOrigin } from './adapters/core.js';
import type { OriginReport, SpecEntry } from '../core/index.js';

// ---------------------------------------------------------------------------
// `wairon origin diff` (cli_runner runOriginDiff): how this clone and its
// source moved since the clone, spec by spec. A read: writes nothing, and
// exits 0 whatever moved; a refusal (not a clone, no origin record) raises.
// ---------------------------------------------------------------------------

/** origin_command_options — the flags of `wairon origin diff`, as the CLI parses them. */
export interface OriginCommandOptions {
  /** --source <location>: the source project's root folder, resolved against the working directory, or a `hosted:<id>` location passed as written (read only through a hosted server, so the local diff reports it out of reach), read instead of the location the origin record names. */
  source?: string;
  /** --fields: add the field view. */
  fields?: boolean;
}

/** One field change of the field view, as the report carries it. */
type SpecChange = NonNullable<OriginReport['fields']>[string][number];

/** The lists the command prints, in order, each with its heading. */
const LISTS: ReadonlyArray<[keyof Omit<OriginReport['diff'], 'unchanged'>, string]> = [
  ['divergedHere', 'diverged here'],
  ['movedAtSource', 'moved at the source'],
  ['removedAtSource', 'removed at the source'],
  ['both', 'moved on both sides (reconcile by hand)'],
  ['addedHere', 'added here'],
  ['removedHere', 'removed here'],
  ['addedAtSource', 'added at the source'],
  ['droppedByDepth', 'dropped by the depth'],
];

/**
 * cli_runner.runOriginDiff — print how this clone and its source moved since
 * the clone; with --fields, each moved spec's field changes from the source
 * to the clone.
 */
export async function runOriginDiff(options: OriginCommandOptions): Promise<void> {
  // Step 1: the flags — --source when given, a folder resolved against the working directory or a `hosted:<id>` location passed as written, and --fields.
  const source = options.source === undefined
    ? undefined
    : options.source.startsWith('hosted:') ? options.source : path.resolve(process.cwd(), options.source);
  const fields = options.fields === true;
  // Step 2: the bound clone's origin diff; a refusal raises a WaironError the portal prints, exiting 1.
  const report = diffOrigin(source, fields);
  // Step 3: print it.
  printReport(report);
  // Step 4: done; nothing was written.
}

/** Step 3: clonedFrom and the source, each non-empty list, the unchanged count, the review list. */
function printReport(report: OriginReport): void {
  const from = report.clonedFrom;
  logger.header(`Origin of this clone: ${from.project} at ${from.stateId} (cloned ${from.at})`);
  if (report.sourceUnreached === null) {
    logger.info(`source read: ${report.source}${report.sourceProject !== null ? ` (its project is "${report.sourceProject}" now, renamed since the clone)` : ''}`);
  } else {
    logger.warn(`source not read: ${report.sourceUnreached} — only what moved in the clone is listed`);
  }
  for (const [list, heading] of LISTS) {
    const entries = report.diff[list];
    if (entries.length === 0) continue;
    logger.info(`${heading} (${entries.length}):`);
    for (const entry of entries) printEntry(entry, report.fields);
  }
  logger.info(`${report.sourceUnreached === null ? 'unchanged' : 'unchanged in the clone'}: ${report.diff.unchanged}`);
  const toReview = Object.entries(report.toReview);
  if (toReview.length > 0) {
    logger.info(`implementations listed for review (${toReview.length}; each reaches a library):`);
    for (const [id, libraries] of toReview) logger.info(`  ${id}: ${libraries.join(', ')}`);
  }
}

/** One spec by kind and id, and under it, with --fields, its field changes from the source to the clone. */
function printEntry(entry: SpecEntry, fields: Record<string, SpecChange[]> | null): void {
  logger.info(`  ${entry.kind} ${entry.id} (${entry.key})`);
  for (const change of fields?.[entry.key] ?? []) logger.info(`    ${changeLine(change)}`);
}

/** A field change as one line, each before and after value whole. */
function changeLine(change: SpecChange): string {
  const before = change.before !== undefined ? ` ${change.before}` : '';
  const after = change.after !== undefined ? ` -> ${change.after}` : '';
  return `${change.path}: ${change.change}${before}${after}`;
}

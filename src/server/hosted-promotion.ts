import * as path from 'path';
import { runWithHostedRecordListing, runWithStageRoot, stagesHosted, type HostedRecordRoot } from '../utils/fs.js';
import type { PromotionOutcome, PromotionRun, StageConsumerImpact } from '../models/stages.js';
import type { StageHolding } from '../validator/stages.js';
import { existingProjectRoot, listProjectRecords, projectRepositoryScope } from './projects.js';
import * as hostCore from './adapters/core.js';
import { stagePromote, stageVersions } from './adapters/validator.js';
import type { HostConfig } from './types.js';

/** A hosted record's stage folder: <dataDir>/stages/<id>/, outside every project tree and its git repository. */
function projectStageFolder(dataDir: string, id: string): string {
  return path.join(dataDir, 'stages', id);
}

// ---------------------------------------------------------------------------
// Hosted Promotion (sdd_host) — src/server/hosted-promotion.ts
//
// The hosted promotion workflow behind every authorized caller: a hosted
// project's stages live in its record's own stage folder (<data
// directory>/stages/<record id>/), outside the project's tree and its git
// repository. Each method binds the project's own root with that folder; the
// promotion and the prune hold the project's tree write lock (the lock,
// promotion, prune and spec writes of one project run one at a time) and run
// without yielding to the event loop while they hold it, since the tree write
// lock is reentrant within the process. The promotion lists the hosting
// server's records to the request so the consumer impact reads every hosted
// project that pins this one at the stage, and names each consumer by its
// hosted record id, never by a folder on the server's disk. Pre-authorized:
// the project lifecycle authenticates and authorizes first.
// ---------------------------------------------------------------------------

/** The project's own root and its own stage folder, from its repository scope (an unknown id refuses). */
function boundStages(cfg: HostConfig, projectId: string): { root: string; stageFolder: string } {
  const scope = projectRepositoryScope(cfg.dataDir, projectId);
  const root = scope ? existingProjectRoot(cfg.dataDir, projectId) : null;
  if (!root) throw new Error(`Unknown project "${projectId}".`);
  return { root, stageFolder: projectStageFolder(cfg.dataDir, projectId) };
}

/**
 * hosted_promotion.promote — promote into the project's OWN stage store,
 * holding its tree write lock throughout, with the hosting server's records
 * listed to the request for the consumer impact. Each consumer impact names
 * its consumer by `hosted:<record id>`, never by its folder.
 */
export function promote(cfg: HostConfig, projectId: string, run: PromotionRun): PromotionOutcome {
  // Step 1: the project's own root with its own stage folder.
  const { root, stageFolder } = boundStages(cfg, projectId);
  // A hosted promotion outside a hosting binding would skip the impact check: a programming error.
  if (!stagesHosted()) throw new Error('a hosted promotion runs inside a hosting binding (no hosted stage binding is in force)');
  // Step 2: every hosted record, for the consumers the impact reads.
  const records = listProjectRecords(cfg.dataDir);
  // Step 3: the active records' roots (the bound one among them, which the
  // consumer listing skips and reads as the producer's own record id).
  const listing: HostedRecordRoot[] = records
    .filter((r) => r.status === 'active' && r.rootPath)
    .map((r) => ({ id: r.id, root: r.rootPath }));
  return runWithStageRoot(root, stageFolder, () => runWithHostedRecordListing(listing, () => {
    // Step 4: the bound project's tree write lock.
    hostCore.lockTree();
    let outcome: PromotionOutcome;
    try {
      // Steps 5-6: the gated promotion with the run as given; its search is never used here.
      const { search: _search, ...hosted } = run;
      outcome = stagePromote(hosted);
    } catch (e) {
      // Steps 10-11: a failure releases the lock and is re-raised as it was.
      hostCore.unlockTree();
      throw e;
    }
    // Step 7.
    hostCore.unlockTree();
    // Steps 8-9: each consumer named by its hosted record id.
    return namedByRecord(outcome, listing);
  }));
}

/**
 * hosted_promotion.versions — every stage of the project's ladder with the
 * version its stage store holds and all its versions, newest first. A read.
 */
export function versions(cfg: HostConfig, projectId: string): StageHolding[] {
  // Step 1.
  const { root, stageFolder } = boundStages(cfg, projectId);
  // Steps 2-3.
  return runWithStageRoot(root, stageFolder, () => stageVersions(true));
}

/**
 * hosted_promotion.prune — remove versions a stage of the project does not
 * hold now, holding the project's tree write lock; a held version refuses the
 * prune, removing nothing. Answers the numbers removed.
 */
export function prune(cfg: HostConfig, projectId: string, stage: string, numbers: number[]): number[] {
  // Step 1.
  const { root, stageFolder } = boundStages(cfg, projectId);
  return runWithStageRoot(root, stageFolder, () => {
    // Step 2.
    hostCore.lockTree();
    let removed: number[];
    try {
      // Steps 3-4.
      removed = hostCore.pruneStage(stage, numbers);
    } catch (e) {
      // Steps 7-8.
      hostCore.unlockTree();
      throw e;
    }
    // Step 5.
    hostCore.unlockTree();
    // Step 6.
    return removed;
  });
}

/**
 * promote step 8: each consumer impact named `hosted:<record id>` of the
 * listed record whose root it was read from, its folder left out; the broken
 * list, the note and a broken-consumer refusal follow the new names.
 */
function namedByRecord(outcome: PromotionOutcome, listing: HostedRecordRoot[]): PromotionOutcome {
  const impact = outcome.impact;
  if (impact === undefined || impact.consumers.length === 0) return outcome;
  const byRoot = new Map(listing.map((r) => [rootKey(r.root), r.id]));
  const names = new Map<string, string>();
  const consumers: StageConsumerImpact[] = impact.consumers.map((c) => {
    const id = byRoot.get(rootKey(c.directory));
    const name = id !== undefined ? `hosted:${id}` : c.project;
    names.set(c.project, name);
    return { ...c, project: name, directory: '' };
  });
  const rename = (project: string): string => names.get(project) ?? project;
  const broken = impact.broken.map(rename);
  let note = impact.note;
  for (const [project, name] of names) note = note.split(`"${project}"`).join(`"${name}"`);
  const brokenList = `consumers: ${impact.broken.join(', ')}.`;
  const refusal = outcome.refusal?.includes(brokenList) ? outcome.refusal.replace(brokenList, `consumers: ${broken.join(', ')}.`) : outcome.refusal;
  return { ...outcome, impact: { ...impact, consumers, broken, note }, ...(refusal !== undefined ? { refusal } : {}) };
}

/** A folder as a comparison key: resolved, and case-folded on Windows. */
function rootKey(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

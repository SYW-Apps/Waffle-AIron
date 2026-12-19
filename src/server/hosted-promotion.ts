import * as path from 'path';
import { runWithHostedRecordListing, runWithProjectRoot, stagesPlaced, type HostedRecordRoot } from '../utils/fs.js';
import type { PromotionOutcome, PromotionRun, StageConsumerImpact, StageVersion } from '../models/stages.js';
import type { StageHolding } from '../validator/stages.js';
import { existingProjectRoot, listProjectRecords, projectRepositoryScope } from './projects.js';
import * as hostCore from './adapters/core.js';
import { stagePromote, stageVersions } from './adapters/validator.js';
import type { HostConfig } from './types.js';

// ---------------------------------------------------------------------------
// Hosted Promotion (sdd_host) — src/server/hosted-promotion.ts
//
// The hosted promotion workflow behind every authorized caller: a hosted
// project's stages live in its record's own stage folder (<data
// directory>/stages/<record id>/), outside the project's tree and its git
// repository, where the hosting server's stage placement puts it. Each method
// binds the project's own root; the promotion, the prune and the import hold the project's tree write lock (the lock,
// promotion, prune and spec writes of one project run one at a time) and run
// without yielding to the event loop while they hold it, since the tree write
// lock is reentrant within the process. The promotion lists the hosting
// server's records to the request so the consumer impact reads every hosted
// project that pins this one at the stage, and names each consumer by its
// hosted record id, never by a folder on the server's disk. Pre-authorized:
// the project lifecycle authenticates and authorizes first.
// ---------------------------------------------------------------------------

/** The project's own root, from its repository scope (an unknown id refuses); the stage placement places its stage store. */
function ownRoot(cfg: HostConfig, projectId: string): string {
  const scope = projectRepositoryScope(cfg.dataDir, projectId);
  const root = scope ? existingProjectRoot(cfg.dataDir, projectId) : null;
  if (!root) throw new Error(`Unknown project "${projectId}".`);
  return root;
}

/**
 * hosted_promotion.promote — promote into the project's OWN stage store,
 * holding its tree write lock throughout, with the hosting server's records
 * listed to the request for the consumer impact. Each consumer impact names
 * its consumer by `hosted:<record id>`, never by its folder.
 */
export function promote(cfg: HostConfig, projectId: string, run: PromotionRun): PromotionOutcome {
  // Step 1: the project's own root; with no stage placement the impact would read no hosted record.
  const root = ownRoot(cfg, projectId);
  if (!stagesPlaced()) throw new Error('a hosted promotion runs on a hosting server: no stage placement is in force, so its consumer impact would read no hosted record');
  // Step 2: every hosted record, for the consumers the impact reads.
  const records = listProjectRecords(cfg.dataDir);
  // Step 3: every active record's root (this one's too, which the consumer
  // listing never reads as a consumer of itself and reads as the producer's own record id).
  const listing: HostedRecordRoot[] = records
    .filter((r) => r.status === 'active' && r.rootPath)
    .map((r) => ({ id: r.id, root: r.rootPath }));
  return runWithProjectRoot(root, () => runWithHostedRecordListing(listing, () => {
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
  const root = ownRoot(cfg, projectId);
  // Steps 2-3.
  return runWithProjectRoot(root, () => stageVersions(true));
}

/**
 * hosted_promotion.prune — remove versions a stage of the project does not
 * hold now, holding the project's tree write lock; a held version refuses the
 * prune, removing nothing. Answers the numbers removed.
 */
export function prune(cfg: HostConfig, projectId: string, stage: string, numbers: number[]): number[] {
  // Step 1.
  const root = ownRoot(cfg, projectId);
  return runWithProjectRoot(root, () => {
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
 * hosted_promotion.packVersion — one version of a stage of the project as the
 * bytes of a StageVersionBundle file, read from its stage store for a hosted
 * export. Read-only: no lock. A version its folder does not hold refuses.
 */
export function packVersion(cfg: HostConfig, projectId: string, stage: string, number: number): Uint8Array {
  // Step 1: the project's own root; the stage placement places its stage store.
  const root = ownRoot(cfg, projectId);
  // Steps 2-3: the bundle bytes.
  return runWithProjectRoot(root, () => hostCore.packVersion(stage, number));
}

/**
 * hosted_promotion.unpackVersion — put a version back into the project's
 * stage store from a bundle's bytes, held by no stage, holding the project's
 * tree write lock (nothing awaited while it is held). Every refusal of the
 * stage recorder stands: only a version this stage released is put back.
 */
export function unpackVersion(cfg: HostConfig, projectId: string, bundle: Uint8Array): StageVersion {
  // Step 1.
  const root = ownRoot(cfg, projectId);
  return runWithProjectRoot(root, () => {
    // Step 2.
    hostCore.lockTree();
    let version: StageVersion;
    try {
      // Steps 3-4.
      version = hostCore.unpackVersion(bundle);
    } catch (e) {
      // Steps 7-8.
      hostCore.unlockTree();
      throw e;
    }
    // Step 5.
    hostCore.unlockTree();
    // Step 6.
    return version;
  });
}

/**
 * promote step 8: each consumer impact named `hosted:<record id>` of the
 * listed record whose root it was read from, its folder left out; the broken
 * list, the note and a broken-consumer refusal follow the new names.
 */
export function namedByRecord(outcome: PromotionOutcome, listing: HostedRecordRoot[]): PromotionOutcome {
  const impact = outcome.impact;
  if (impact === undefined || impact.consumers.length === 0) return outcome;
  const byRoot = new Map(listing.map((r) => [rootKey(r.root), r.id]));
  // Each consumer is named from the record its own root belongs to, never through its (non-unique) project id.
  const consumers: StageConsumerImpact[] = impact.consumers.map((c) => {
    const id = byRoot.get(rootKey(c.directory));
    return { ...c, project: id !== undefined ? `hosted:${id}` : c.project, directory: '' };
  });
  const broken = [...new Set(consumers.filter((c) => c.broken.length > 0).map((c) => c.project))];
  // The note keeps its "read <scope>" lead and restates the consumers and the broken ones by the new names.
  const lead = impact.note.slice(0, Math.max(0, impact.note.indexOf(': ')));
  const note = `${lead}: ${consumers.length} consumer(s) pin this project at "${outcome.stage}" (${consumers.map((c) => `"${c.project}"`).join(', ')}); ${broken.length === 0 ? 'none breaks' : `${broken.length} break (${broken.map((b) => `"${b}"`).join(', ')})`}`;
  const brokenList = `consumers: ${impact.broken.join(', ')}.`;
  const refusal = outcome.refusal?.includes(brokenList) ? outcome.refusal.replace(brokenList, `consumers: ${broken.join(', ')}.`) : outcome.refusal;
  return { ...outcome, impact: { ...impact, consumers, broken, note }, ...(refusal !== undefined ? { refusal } : {}) };
}

/** A folder as a comparison key: resolved, and case-folded on Windows. */
function rootKey(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

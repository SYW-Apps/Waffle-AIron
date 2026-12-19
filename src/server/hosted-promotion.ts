import * as path from 'path';
import { getHostedLookup, runWithHostedRecordListing, runWithProjectBinding, runWithProjectRoot, stagesPlaced, type HostedRecordLookup, type HostedRecordRoot } from '../utils/fs.js';
import type { MemberPromotion, PromotionOutcome, PromotionRun, StageConsumerImpact, StageVersion } from '../models/stages.js';
import { declaredMembers, effectiveProjectId } from '../models/project.js';
import type { StageHolding, StageImpact } from '../validator/stages.js';
import { existingProjectRoot, isRetiredPart, listFamilyRecords, listProjectRecords, projectRepositoryScope } from './projects.js';
import * as hostCore from './adapters/core.js';
import { stagePromote, stageVersions } from './adapters/validator.js';
// The module's own members verb, called by name inside promote, whose parameter of the same name it would shadow.
import * as hostedPromotion from './hosted-promotion.js';
import type { HostConfig, HostedStageMember } from './types.js';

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

/** A record's own root through its repository scope, or null for an unknown record. */
function rootOrNull(cfg: HostConfig, projectId: string): string | null {
  try {
    return ownRoot(cfg, projectId);
  } catch {
    return null;
  }
}

/**
 * hosted_promotion.promote — promote into the project's OWN stage store,
 * holding its tree write lock throughout, with the hosting server's records
 * listed to the request for the consumer impact. Each consumer impact names
 * its consumer by `hosted:<record id>`, never by its folder.
 */
export function promote(cfg: HostConfig, projectId: string, run: PromotionRun, members: HostedStageMember[]): PromotionOutcome {
  // Step 1: the project's own root; with no stage placement the impact would read no hosted record.
  const root = ownRoot(cfg, projectId);
  if (!stagesPlaced()) throw new Error('a hosted promotion runs on a hosting server: no stage placement is in force, so its consumer impact would read no hosted record');
  // Step 2: every hosted record, for the consumers the impact reads.
  const records = listProjectRecords(cfg.dataDir);
  // Steps 3-4: a member record promotes only with its root, refused before anything is locked.
  const record = records.find((r) => r.id === projectId);
  if (record?.parentProjectId !== undefined) {
    throw new Error(`"${projectId}" is a member record of "${record.parentProjectId}": a contained member promotes only with its root — promote "${record.parentProjectId}" (or the root of its family)`);
  }
  // Step 5: every active record's root (this one's too, which the consumer
  // listing never reads as a consumer of itself and reads as the producer's own record id).
  const listing: HostedRecordRoot[] = records
    .filter((r) => r.status === 'active' && r.rootPath)
    .map((r) => ({ id: r.id, root: r.rootPath }));
  // Step 6: the records to lock, in record-id order; the run carries the authorized members' project ids.
  const order = [...new Set([projectId, ...members.map((m) => m.recordId)])].sort();
  const { search: _search, ...hosted } = run;
  const authorized: PromotionRun = { ...hosted, members: members.map((m) => m.projectId) };
  // A `hosted:` member of the family is opened through the request's record lookup, or, with none bound, through one over the authorized records alone.
  const allowed = new Set(order);
  const fallback: HostedRecordLookup = (id) => (allowed.has(id) ? rootOrNull(cfg, id) : null);
  const bound = <T>(fn: () => T): T => (getHostedLookup() !== null
    ? runWithProjectRoot(root, fn)
    : runWithProjectBinding(root, { topRoot: root, parentReach: true, hostedLookup: fallback }, fn));
  return bound(() => runWithHostedRecordListing(listing, () => {
    const taken: string[] = [];
    let outcome: PromotionOutcome;
    // Step 7: everything from the first lock on runs guarded.
    try {
      // Steps 8-10: each record's tree write lock, in record-id order, with its own root bound.
      for (const id of order) {
        runWithProjectRoot(ownRoot(cfg, id), () => hostCore.lockTree());
        taken.push(id);
      }
      // Steps 11-12: the family subtree read again, holding the locks.
      const now = hostedPromotion.members(cfg, projectId);
      // Steps 13-14: refused when it changed since it was authorized.
      if (memberKeys(now) !== memberKeys(members)) {
        throw new Error('the family changed since the promotion was authorized, so a member nobody authorized could move: ask again');
      }
      // Step 15: the gated promotion — the root with its members, every project written or none.
      outcome = stagePromote(authorized);
    } catch (e) {
      // Steps 19-20: a failure releases every lock taken and is re-raised as it was.
      release(cfg, taken, projectId);
      throw e;
    }
    // Step 16: every lock released, the last first.
    release(cfg, taken, projectId);
    // Steps 17-18: each consumer named by its hosted record id, the root's and each member's.
    return namedByRecord(outcome, listing);
  }));
}

/**
 * hosted_promotion.members — the project members a promotion of the project
 * may move with it, at every depth of its family subtree: the member records
 * below it and the records its `hosted:` members name (their own subtrees
 * followed alike), in record-id order. Parts have no record. A read.
 */
export function members(cfg: HostConfig, projectId: string): HostedStageMember[] {
  const out: HostedStageMember[] = [];
  const seen = new Set<string>([projectId]);
  const visit = (recordId: string): void => {
    // Step 1 (and 5 for a `hosted:` member): the record's hosted family, its member records below it.
    const family = listFamilyRecords(cfg.dataDir, recordId);
    // Steps 3-4: its root bound, its configuration's `members`.
    const root = rootOrNull(cfg, recordId);
    if (root === null) return;
    const config = runWithProjectRoot(root, () => hostCore.loadProjectConfig());
    for (const declared of declaredMembers(config ?? {})) {
      if (declared.problem !== undefined) continue;
      // A git-source or `../` member is never read nor moved by a hosting server (it reaches another root only by a
      // `hosted:` source): a family holding one cannot be promoted here, refused for what it is before anything is
      // authorized or locked. A member deeper in the subtree is not named (the caller may not read its parent).
      // Steps 5-6: a part stored there is refused alike: a hosting server cannot read it, so it cannot archive it with its project.
      if (declared.storage === 'git' || declared.storage === 'path') {
        const kind = declared.as === 'part' ? 'part' : 'member';
        const which = recordId === projectId
          ? `"${declared.alias}" is a ${declared.storage === 'git' ? 'git-source' : '`../`'} ${kind}`
          : 'a project of its family declares a git-source or `../` member or part';
        throw new Error(`${which}, which a hosting server can neither read nor move, nor archive with its project (a hosted family reaches another root only by a \`hosted:\` source): the family cannot be promoted here — declare it as a hosted record (\`hosted:<record id>\`) or promote it where it lives`);
      }
      let childId: string | undefined;
      if (declared.storage === 'contained') {
        const memberRoot = rootKey(path.resolve(root, declared.path ?? ''));
        childId = family.find((r) => r.parentProjectId === recordId && r.status === 'active' && !isRetiredPart(r)
          && r.rootPath !== '' && rootKey(r.rootPath) === memberRoot)?.id;
      } else if (declared.storage === 'hosted') {
        const named = declared.source.hosted;
        childId = named !== undefined && rootOrNull(cfg, named) !== null ? named : undefined;
      }
      if (childId === undefined || seen.has(childId)) continue;
      seen.add(childId);
      const childRoot = rootOrNull(cfg, childId);
      const childConfig = childRoot !== null ? runWithProjectRoot(childRoot, () => hostCore.loadProjectConfig()) : null;
      const memberId = (childConfig ? effectiveProjectId(childConfig) : null) ?? childId;
      out.push({ alias: declared.alias, recordId: childId, projectId: memberId, ...(recordId !== projectId ? { parentRecordId: recordId } : {}) });
      visit(childId);
    }
  };
  visit(projectId);
  // Step 7: every project member of the subtree, in record-id order.
  return out.sort((a, b) => (a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0));
}

/** The members as one comparable key: each record with its alias, project id and parent. */
function memberKeys(list: HostedStageMember[]): string {
  return list.map((m) => `${m.recordId}|${m.alias}|${m.projectId}|${m.parentRecordId ?? ''}`).sort().join('\n');
}

/**
 * hosted_promotion.release — release the tree write lock of each named
 * record, the last taken first, each with its own root bound; a lock this
 * process does not hold is skipped. The promoted project's root is bound
 * again by the caller's binding, which every release here runs inside.
 */
export function release(cfg: HostConfig, ids: string[], _projectId: string): void {
  // Steps 1-3: each record named, the last taken first.
  for (const id of [...ids].reverse()) {
    const root = rootOrNull(cfg, id);
    if (root === null) continue;
    runWithProjectRoot(root, () => hostCore.unlockTree());
  }
  // Step 4: the promoted project's root is bound again: each release ran in a binding of its own.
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
  const byRoot = new Map(listing.map((r) => [rootKey(r.root), r.id]));
  let refusal = outcome.refusal;
  // One impact renamed, its broken-consumer list in the refusal following the new names.
  const rename = (impact: StageImpact | undefined): StageImpact | undefined => {
    if (impact === undefined || impact.consumers.length === 0) return impact;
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
    if (refusal?.includes(brokenList)) refusal = refusal.replace(brokenList, `consumers: ${broken.join(', ')}.`);
    return { ...impact, consumers, broken, note };
  };
  const impact = rename(outcome.impact);
  const members: MemberPromotion[] | undefined = outcome.members?.map((m) => {
    const named = rename(m.impact);
    return named !== undefined ? { ...m, impact: named } : m;
  });
  return {
    ...outcome,
    ...(impact !== undefined ? { impact } : {}),
    ...(members !== undefined ? { members } : {}),
    ...(refusal !== undefined ? { refusal } : {}),
  };
}

/** A folder as a comparison key: resolved, and case-folded on Windows. */
function rootKey(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

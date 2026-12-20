import { createHash } from 'crypto';
import { files, gitHistory } from '../io/index.js';
import * as path from 'path';
import { getProjectRoot, stagesPlaced } from '../utils/fs.js';
import { serializeYaml, parseYaml } from '../utils/yaml.js';
import { WaironError } from '../utils/errors.js';
import { projectConfigRepository } from '../config/project-config.js';
import { effectiveProjectId, isPart, stageBelow, stageLadder } from '../models/project.js';
import { contentDigest } from '../models/surface-references.js';
import {
  StageVersionBundleFileSchema,
  StageVersionSchema,
  heldBefore,
  releaseKeyId,
  released,
  type PromotionRequest,
  type StageEntry,
  type StagePromotion,
  type StageRecord,
  type StageVersion,
  type StageVersionBundle,
} from '../models/stages.js';
import { stageStore } from './stage-store.js';
import { externalsRepository } from './externals.js';
import { readLockRecord, releaseKey } from './lockfile.js';
import { exportSpecTree } from './tree-transfer-orchestrator.js';
// git_source_adapter: the repository holding the root, a branch's tip and a file at it (held).
import * as gitSource from './adapters/git-source.js';

// ---------------------------------------------------------------------------
// Stage Recorder (stage_recorder_impl) — src/core/stage-recorder.ts
//
// The write path of a stage store (a git-less project's, or a hosted
// project's): promotion, revert, prune, export and import of versions, one
// stage at a time; each promotion or revert appends one entry to the stage's
// history. It trusts its caller's gates (the promotion gate's promote: lock
// holding and final, no input debt, consumer impact) as the lock store trusts
// the lock, and never locks, re-digests or changes dev.
// ---------------------------------------------------------------------------

/** A refusal that names its fix: what `promote` answers as StagePromotion.refusal. */
export class StageRefusal extends WaironError {
  constructor(message: string) {
    super(message);
    this.name = 'StageRefusal';
  }
}

/** istage_recorder. */
export interface StageRecorder {
  promote(request: PromotionRequest, dryRun: boolean): StagePromotion;
  candidate(request: PromotionRequest): StageVersionBundle;
  prune(stage: string, numbers: number[]): number[];
  exportVersion(stage: string, number: number, file: string): StageVersionBundle;
  importVersion(file: string): StageVersion;
  holding(stage: string): StageRecord | null;
  versions(stage: string): StageVersion[];
  packVersion(stage: string, number: number): Uint8Array;
  unpackVersion(bundle: Uint8Array): StageVersion;
  restore(stage: string, previous: StageRecord | null): void;
  held(): string[];
}

/** The SHA-256 digest (hex) of a version's design archive bytes (StageEntry.archiveDigest). */
function archiveDigestOf(archive: Uint8Array): string {
  return createHash('sha256').update(archive).digest('hex');
}

/**
 * The record digest (StageEntry.recordDigest): SHA-256 (hex) over the version
 * as StageVersionSchema parses it (defaults filled, unknown keys dropped),
 * rendered as canonical JSON (keys sorted). The one form every site digests —
 * promote over the target folder's copy, a revert over the folder's record,
 * an import over a bundle's — so equal records always give equal digests.
 */
function recordDigestOf(version: StageVersion): string {
  const parsed = JSON.parse(JSON.stringify(StageVersionSchema.parse(version))) as unknown;
  return createHash('sha256').update(JSON.stringify(sortedKeys(parsed))).digest('hex');
}

/** Every object's keys sorted, recursively, stripping nothing (the shared canonicalize drops createdAt/updatedAt keys, which a record's free-form data may hold). */
function sortedKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortedKeys);
  if (v && typeof v === 'object') {
    const src = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src).sort()) out[k] = sortedKeys(src[k]);
    return out;
  }
  return v;
}

/** promote step 11: the history entry a promotion or revert appends — never rewritten or removed. */
function entryOf(request: PromotionRequest, holds: StageVersion, archive: Uint8Array): StageEntry {
  return {
    kind: request.version !== undefined ? 'reverted' : 'promoted',
    number: holds.number,
    key: holds.key,
    archiveDigest: archiveDigestOf(archive),
    recordDigest: recordDigestOf(holds),
    at: new Date().toISOString(),
    by: request.promotedBy,
    ...(request.via !== undefined ? { via: request.via } : {}),
    ...(request.reason !== undefined ? { overrideReason: request.reason } : {}),
  };
}

/** The promotion's stamps: who, when, via which agent, with what override reason. */
function stamped(request: PromotionRequest, stage: string, from: string): Pick<StageVersion, 'stage' | 'from' | 'promotedAt' | 'promotedBy' | 'via' | 'overrideReason'> {
  return {
    stage,
    from,
    promotedAt: new Date().toISOString(),
    promotedBy: request.promotedBy,
    ...(request.via !== undefined ? { via: request.via } : {}),
    ...(request.reason !== undefined ? { overrideReason: request.reason } : {}),
  };
}

function numbersOf(versions: StageVersion[]): string {
  return versions.length > 0 ? versions.map((v) => v.number).join(', ') : 'none';
}

/** A byte string that is no StageVersionBundle: importVersion names the file. */
class BundleUnreadable extends StageRefusal {
  constructor(readonly detail: string) {
    super("the bytes are not a stage version bundle: " + detail);
  }
}

/** unpackVersion step 1 (and exportVersion's answer): the bundle the bytes hold, refused when they are none. */
function bundleOf(bytes: Uint8Array): StageVersionBundle {
  const text = Buffer.from(bytes).toString('utf8');
  let parsed;
  try {
    parsed = StageVersionBundleFileSchema.safeParse(parseYaml(text, 'bundle'));
  } catch (err) {
    throw new BundleUnreadable((err as Error).message);
  }
  if (!parsed.success) {
    throw new BundleUnreadable(parsed.error.issues[0]?.message ?? 'unreadable');
  }
  return { version: parsed.data.version, archive: new Uint8Array(Buffer.from(parsed.data.archive, 'base64')) };
}

/**
 * held steps 7-9 for one stage branch: fetched from origin first (a fetch that
 * fails raises StagesUnread, naming the branch: fail closed), resolved as
 * origin/<branch> else the local branch, and holding a version when its tip
 * carries the project's lock record. A branch neither names is not cut yet.
 */
function branchHoldsLock(root: string, branch: string): boolean {
  // Step 7: fetch origin/<branch> with its history; a branch origin lacks is fetched as nothing.
  try {
    gitHistory.fetchBranch(root, branch);
  } catch (e) {
    throw new StagesUnread(branch, e instanceof Error ? e.message : String(e));
  }
  // Step 8: the branch's tip — origin/<branch> as just fetched, else the local branch.
  // The local fallback (a branch origin lacks, or a stale origin/<branch> left after origin
  // deleted it) can over-report a stage as held. That is fail-safe here: `held` only names the
  // stages whose versions a family migration (demote, internalize) would strand, so an
  // over-report refuses more, never less; it never verifies a release.
  const tip = gitSource.commitOf(root, `refs/remotes/origin/${branch}`) ?? gitSource.commitOf(root, `refs/heads/${branch}`);
  if (tip === null) return false;
  // Step 9: a stage branch carrying a lock record holds a released version.
  return gitSource.fileAt(root, tip, '.wai/lock.json') !== null;
}

/** A stage branch whose fetch failed (offline, no origin): the project's released stages could not be read. */
class StagesUnread extends WaironError {
  constructor(readonly branch: string, reason: string) {
    super(`could not read the stage branch "${branch}": ${reason}`);
    this.name = 'StagesUnread';
  }
}

export const stageRecorder: StageRecorder = {
  promote(request, dryRun) {
    // Step 1: the version the promotion puts into the target, with its archive.
    let candidate: StageVersionBundle;
    try {
      candidate = stageRecorder.candidate(request);
    } catch (err) {
      if (err instanceof StageRefusal) return { stage: request.stage, wrote: false, refusal: err.message };
      throw err;
    }
    // Step 2: what the target holds now and its history of entries.
    const record = stageStore.record(request.stage);
    // Steps 3-4: already released there?
    const key = releaseKeyId(candidate.version.key);
    if (record && releaseKeyId(record.holds.key) === key) {
      return { stage: request.stage, version: record.holds, held: true, wrote: false };
    }
    // Steps 5-6: a dry run answers what would be held, and writes nothing.
    if (dryRun) {
      return {
        stage: request.stage,
        version: candidate.version,
        ...(record ? { replaces: record.holds.number } : {}),
        wrote: false,
      };
    }
    // Steps 7-8: the numbers the target's folder holds — already there (a revert)?
    const inFolder = stageStore.versions(request.stage).find((v) => v.number === candidate.version.number);
    const holds = inFolder ?? candidate.version;
    let held: Uint8Array;
    if (inFolder) {
      // Step 9: keep the folder's copy — its archive, whose digest the entry records.
      const archive = stageStore.archive(request.stage, holds.number);
      // Steps 10-11: its archive gone refuses, writing nothing.
      if (!archive) {
        return { stage: request.stage, wrote: false, refusal: `stage ${request.stage} holds version ${holds.number} but its archive is gone: put it back with \`wairon stage import\`` };
      }
      held = archive;
    } else {
      // Step 12: a new arrival is added to the folder, archive first.
      stageStore.writeVersion(candidate.version, candidate.archive);
      held = candidate.archive;
    }
    // Step 13: move the stage record; one entry is appended to its history, with the
    // key, the archive's digest and the record digest of the folder's copy.
    stageStore.writeRecord({ stage: request.stage, holds, entries: [...(record?.entries ?? []), entryOf(request, holds, held)] });
    // Step 14: what the stage holds and what it replaced.
    return {
      stage: request.stage,
      version: holds,
      ...(record ? { replaces: record.holds.number } : {}),
      wrote: true,
    };
  },

  candidate(request) {
    const stage = request.stage;
    // Step 1: the ladder, and whether the project is a part.
    const config = projectConfigRepository.load();
    if (!config) throw new StageRefusal('this folder holds no project configuration (.wai/project.yaml): run `wairon init` first');
    const ladder = stageLadder(config).map((s) => s.name);
    // Steps 2-3: a stage that cannot receive a promotion.
    if (isPart(config)) {
      throw new StageRefusal('this project is a part: it shares its parent\'s stages, promote from the parent');
    }
    if (!ladder.includes(stage)) {
      throw new StageRefusal(`"${stage}" is not a stage of this project's ladder (${ladder.join(', ')})`);
    }
    if (stage === 'dev') {
      throw new StageRefusal('dev is where specs are locked, never promoted to: promote into a stage above it');
    }
    // Step 4: where from.
    if (request.version !== undefined) {
      // Step 5: the versions the target held before (StageRecord.heldBefore).
      const record = stageStore.record(stage);
      const before = record ? heldBefore(record) : [];
      // Step 6: the folder's record of that number.
      const stored = stageStore.versions(stage).find((v) => v.number === request.version);
      // Step 7: its archive.
      const archive = stageStore.archive(stage, request.version);
      // Steps 8-9: only a version this stage held before, exactly as it held it, can be put back.
      const present = record !== null && before.includes(request.version) && stored !== undefined && archive !== null;
      if (!present || !released(record, request.version, stored.key, archiveDigestOf(archive), recordDigestOf(stored))) {
        const why = present
          ? `its folder copy of version ${request.version} is not the version its history recorded (release key, archive or record differs)`
          : `it never held version ${request.version} (or its record or archive is gone)`;
        throw new StageRefusal(
          `stage ${stage}: ${why}; a revert puts back only a version this stage held before, exactly as it held it (it held ${before.length > 0 ? before.join(', ') : 'none'}); a pruned or altered version is put back first with \`wairon stage import\``,
        );
      }
      return { version: { ...stored, ...stamped(request, stage, stored.from) }, archive };
    }
    const below = stageBelow(config, stage);
    if (below?.name === 'dev') {
      // Step 10: dev's lock record.
      const lock = readLockRecord();
      // Steps 11-12: nothing approved to release.
      if (!lock) throw new StageRefusal('dev holds no approved design to release: lock dev first (`wairon lock`)');
      if (!request.surface) {
        throw new StageRefusal('the promotion carries no surface snapshot of dev (a caller error): the caller takes it before promoting');
      }
      // Step 13: the inputs lock beside it; the key is the lock's release key.
      const inputs = externalsRepository.readLock();
      const key = releaseKey(lock, inputs ?? undefined);
      // Step 14: the new version takes one more than the highest number given.
      const number = stageStore.lastNumber() + 1;
      // Step 15: dev's design as the version's archive.
      const exported = exportSpecTree();
      // Step 16: the version, with the request's surface snapshot and its digest.
      return {
        version: {
          number,
          key,
          ...stamped(request, stage, 'dev'),
          surface: request.surface,
          surfaceDigest: contentDigest(request.surface),
        },
        archive: exported.archive,
      };
    }
    // Step 17: the version the stage below holds now.
    const lower = below ? stageStore.record(below.name) : null;
    // Steps 18-19: nothing to move.
    if (!below || !lower) {
      throw new StageRefusal(`the stage below ${stage} (${below?.name ?? 'none'}) holds no version: promote into it first`);
    }
    // Step 20: its archive from the stage below's folder.
    const archive = stageStore.archive(below.name, lower.holds.number);
    if (!archive) {
      throw new StageRefusal(`stage ${below.name} holds version ${lower.holds.number} but its archive is gone: put it back with \`wairon stage import\``);
    }
    // Step 21: the version, number, key and surface unchanged.
    return { version: { ...lower.holds, ...stamped(request, stage, below.name) }, archive };
  },

  prune(stage, numbers) {
    // Step 1: the version the stage holds now.
    const record = stageStore.record(stage);
    // Steps 2-3: a held version cannot be pruned; nothing is removed.
    if (record && numbers.includes(record.holds.number)) {
      throw new StageRefusal(`version ${record.holds.number} is held by stage ${stage} now: promote or revert ${stage} to another version first`);
    }
    // Step 4: the numbers the folder holds.
    const present = new Set(stageStore.versions(stage).map((v) => v.number));
    // Steps 5-6: remove each the folder holds, its record first; the others are skipped.
    const removed: number[] = [];
    for (const number of numbers) {
      if (!present.has(number) || removed.includes(number)) continue;
      stageStore.removeVersion(stage, number);
      removed.push(number);
    }
    // Step 7: the numbers removed.
    return removed;
  },

  exportVersion(stage, number, file) {
    // Step 1: pack the version (its refusal stands).
    const bytes = stageRecorder.packVersion(stage, number);
    // Step 2: write the bundle bytes to the file.
    files.writeText(file, Buffer.from(bytes).toString('utf8'));
    // Step 3: the bundle written.
    return bundleOf(bytes);
  },

  importVersion(file) {
    // Step 1: the file.
    const text = files.readText(file);
    // Step 2: put the version back from its bytes; one that does not parse is refused naming the file.
    try {
      return stageRecorder.unpackVersion(new Uint8Array(Buffer.from(text, 'utf8')));
    } catch (err) {
      if (err instanceof BundleUnreadable) throw new StageRefusal(`${file} is not a stage version bundle: ${err.detail}`);
      throw err;
    }
  },

  holding(stage) {
    // Steps 1-2: the stage's record.
    return stageStore.record(stage);
  },

  versions(stage) {
    // Steps 1-2: the folder's versions.
    return stageStore.versions(stage);
  },
  packVersion(stage, number) {
    // Step 1: the folder's version records, for the number's record.
    const versions = stageStore.versions(stage);
    const version = versions.find((v) => v.number === number);
    // Step 2: its archive.
    const archive = stageStore.archive(stage, number);
    // Steps 3-4: not in the folder.
    if (!version || !archive) {
      throw new StageRefusal(`stage ${stage} has no version ${number} (its folder holds: ${numbersOf(versions)})`);
    }
    // Step 5: the bundle serialized as YAML, the archive base64-encoded, as bytes.
    const text = serializeYaml(JSON.parse(JSON.stringify({ version, archive: Buffer.from(archive).toString('base64') })));
    return new Uint8Array(Buffer.from(text, 'utf8'));
  },

  unpackVersion(bundle) {
    // Step 1: the bytes must be a StageVersionBundle.
    const { version, archive } = bundleOf(bundle);
    // Step 2: this project's effective id.
    const config = projectConfigRepository.load();
    const own = config ? effectiveProjectId(config) : null;
    // Steps 3-4: another project's version.
    const theirs = version.surface.projectId;
    if (theirs !== undefined && own !== null && theirs !== own) {
      throw new StageRefusal(`the bundle holds a version of project "${theirs}", not of this project ("${own}")`);
    }
    // Step 5: the history of the stage the bundle names.
    const record = stageStore.record(version.stage);
    // Steps 6-7: only a version this stage released, archive and record alike, is put back.
    if (!record || !released(record, version.number, version.key, archiveDigestOf(archive), recordDigestOf(version))) {
      throw new StageRefusal(
        `not a version this stage released: stage ${version.stage}'s history records no version ${version.number} with this release key, archive and record (an edited archive or record, a borrowed key or a number it never held is refused)`,
      );
    }
    // Step 8: the versions the bundle's stage folder holds.
    const existing = stageStore.versions(version.stage).find((v) => v.number === version.number);
    // Step 9: already there?
    if (existing) {
      // Steps 10-11: a number names one design.
      if (releaseKeyId(existing.key) !== releaseKeyId(version.key)) {
        throw new StageRefusal(
          `stage ${version.stage} holds version ${version.number} with release key ${releaseKeyId(existing.key)}, the bundle's is ${releaseKeyId(version.key)}: a number names one design`,
        );
      }
      // Step 12: already present.
      return existing;
    }
    // Step 13: add it to the folder, held by no stage.
    stageStore.writeVersion(version, archive);
    // Step 14: its record.
    return version;
  },

  restore(stage, previous) {
    // Step 1: did the stage hold a version before the promotion?
    if (previous) {
      // Steps 2-3: write the previous record back whole, its history as it was.
      stageStore.writeRecord(previous);
      return;
    }
    // Steps 4-5: remove the record the promotion wrote; the version stays in its folder.
    stageStore.removeRecord(stage);
  },

  held() {
    // Step 1: the ladder, and whether the project is a part.
    const config = projectConfigRepository.load();
    // Steps 2-3: a part, no configuration, or no stage above dev: none.
    if (!config || isPart(config)) return [];
    const above = stageLadder(config).filter((s) => s.name !== 'dev');
    if (above.length === 0) return [];
    // Step 4: the git repository holding the project's root, if any (no git process).
    const root = path.resolve(getProjectRoot());
    const repository = gitSource.repositoryRoot(root);
    // Steps 5-11: each stage above dev, in ladder order.
    const holding: string[] = [];
    for (const stage of above) {
      // Step 6: a git branch (no stage placement, a repository, a branch named) — else its record (step 11).
      const onBranch = !stagesPlaced() && repository !== null && stage.branch !== undefined;
      if (onBranch ? branchHoldsLock(root, stage.branch!) : stageStore.record(stage.name) !== null) holding.push(stage.name);
    }
    // Step 12: the stages that hold a version.
    return holding;
  },
};

import { files } from '../io/index.js';
import { serializeYaml, parseYaml } from '../utils/yaml.js';
import { WaironError } from '../utils/errors.js';
import { projectConfigRepository } from '../config/project-config.js';
import { effectiveProjectId, isPart, stageBelow, stageLadder } from '../models/project.js';
import { contentDigest } from '../models/surface-references.js';
import {
  StageVersionBundleFileSchema,
  heldBefore,
  releaseKeyId,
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
}

/** promote step 11: the history entry a promotion or revert appends — never rewritten or removed. */
function entryOf(request: PromotionRequest, holds: StageVersion): StageEntry {
  return {
    kind: request.version !== undefined ? 'reverted' : 'promoted',
    number: holds.number,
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
    // Steps 7-8: the numbers the target's folder holds.
    const inFolder = stageStore.versions(request.stage).find((v) => v.number === candidate.version.number);
    // Steps 9-10: a revert keeps the folder's copy; a new arrival is added, archive first.
    if (!inFolder) stageStore.writeVersion(candidate.version, candidate.archive);
    const holds = inFolder ?? candidate.version;
    // Step 11: move the stage record; one entry is appended to its history.
    stageStore.writeRecord({ stage: request.stage, holds, entries: [...(record?.entries ?? []), entryOf(request, holds)] });
    // Step 12: what the stage holds and what it replaced.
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
      // Steps 8-9: only a version this stage held before can be put back.
      if (!before.includes(request.version) || !stored || !archive) {
        throw new StageRefusal(
          `stage ${stage} never held version ${request.version} (or its record or archive is gone): it held ${before.length > 0 ? before.join(', ') : 'none'}; a pruned version is put back first with \`wairon stage import\``,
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
    // Step 1: the folder's records.
    const versions = stageStore.versions(stage);
    const version = versions.find((v) => v.number === number);
    // Step 2: the archive.
    const archive = stageStore.archive(stage, number);
    // Steps 3-4: not in the folder.
    if (!version || !archive) {
      throw new StageRefusal(`stage ${stage} has no version ${number} (its folder holds: ${numbersOf(versions)})`);
    }
    // Step 5: the bundle as YAML, the archive base64-encoded.
    const bundle: StageVersionBundle = { version, archive };
    files.writeText(file, serializeYaml(JSON.parse(JSON.stringify({ version, archive: Buffer.from(archive).toString('base64') }))));
    // Step 6: the bundle written.
    return bundle;
  },

  importVersion(file) {
    // Step 1: the file.
    const text = files.readText(file);
    // Step 2: it must be a StageVersionBundle.
    let parsed;
    try {
      parsed = StageVersionBundleFileSchema.safeParse(parseYaml(text, file));
    } catch (err) {
      throw new StageRefusal(`${file} is not a stage version bundle: ${(err as Error).message}`);
    }
    if (!parsed.success) {
      throw new StageRefusal(`${file} is not a stage version bundle: ${parsed.error.issues[0]?.message ?? 'unreadable'}`);
    }
    const version = parsed.data.version;
    const archive = new Uint8Array(Buffer.from(parsed.data.archive, 'base64'));
    // Step 3: this project's effective id.
    const config = projectConfigRepository.load();
    const own = config ? effectiveProjectId(config) : null;
    // Steps 4-5: another project's version.
    const theirs = version.surface.projectId;
    if (theirs !== undefined && own !== null && theirs !== own) {
      throw new StageRefusal(`${file} holds a version of project "${theirs}", not of this project ("${own}")`);
    }
    // Step 6: the versions the bundle's stage folder holds.
    const existing = stageStore.versions(version.stage).find((v) => v.number === version.number);
    if (existing) {
      // Steps 8-9: a number names one design.
      if (releaseKeyId(existing.key) !== releaseKeyId(version.key)) {
        throw new StageRefusal(
          `stage ${version.stage} holds version ${version.number} with release key ${releaseKeyId(existing.key)}, the file's is ${releaseKeyId(version.key)}: a number names one design`,
        );
      }
      // Step 10: already there.
      return existing;
    }
    // Step 11: add it to the folder, held by no stage.
    stageStore.writeVersion(version, archive);
    // Step 12: its record.
    return version;
  },

  holding(stage) {
    // Steps 1-2: the stage's record.
    return stageStore.record(stage);
  },

  versions(stage) {
    // Steps 1-2: the folder's versions.
    return stageStore.versions(stage);
  },
};

import { createHash } from 'crypto';
import { z } from 'zod';
import { canonicalize } from '../utils/canonical-json.js';
import { SurfaceSnapshotSchema, type SurfaceSnapshot } from './specs.js';
import type { StageDeclaration } from './project.js';
import type { StageImpact } from '../validator/stages.js';

// ---------------------------------------------------------------------------
// stages — a git-less project's released versions (sdd_core)
//
// The value objects of the stage store (the bound project's stage folder) and
// the stage recorder that writes it: ReleaseKey (what a version releases),
// StageVersion (one released version's record), StageRecord (what a stage
// holds now and its append-only history of StageEntry), PromotionRequest,
// StagePromotion and StageVersionBundle; and the promotion gate's PromotionRun
// and PromotionOutcome.
// ---------------------------------------------------------------------------

/**
 * release_key — what a version releases: the approval identity of the design
 * with the digest of the inputs it was built against (and, for a family root,
 * each project member's own release key).
 */
export const ReleaseKeySchema = z.object({
  /** The approval identity the lock records (algorithm and digest as one string). */
  stateId: z.string(),
  /** InputsLock.releaseDigest of the inputs.lock.yaml beside that lock. */
  inputs: z.string(),
  /**
   * A family root's only: each direct project member's project id with the id
   * of its own release key, as the root's lock records them
   * (LockRecord.members); absent when it records none.
   */
  members: z.record(z.string(), z.string()).optional(),
});
export type ReleaseKey = z.infer<typeof ReleaseKeySchema>;

/**
 * release_key.id — the key as one printable digest: sha256 hex over the
 * canonical JSON of stateId, inputs and members (members left out when
 * absent, so a key without members never changes when the field arrives).
 */
export function releaseKeyId(key: ReleaseKey): string {
  const body: ReleaseKey = { stateId: key.stateId, inputs: key.inputs, ...(key.members !== undefined ? { members: key.members } : {}) };
  return createHash('sha256').update(canonicalize(body)).digest('hex');
}

/**
 * held_verdict — whether the lock recorded at a commit holds at that commit,
 * judged from git objects (never a checkout): every spec and policy part
 * matches the record by its digest, or counts as holding under the digest-drift
 * allowance.
 */
export interface HeldVerdict {
  /** Whether the lock holds at the commit. */
  holds: boolean;
  /** The commit judged. */
  commit: string;
  /** The release key the commit records (lock stateId and inputs digest). */
  key?: ReleaseKey;
  /** Whether the lock is final with a human behind it (LockRecord.ratified). */
  ratified: boolean;
  /** The spec keys and policy parts that hold only under the digest-drift allowance. */
  allowed: string[];
  /** Why it does not hold: each spec added, removed or changed and each policy part moved since the lock. */
  problems: string[];
}

/** stage_version — the record of one released version in a git-less project's stage store. */
export const StageVersionSchema = z.object({
  /** The version's number, per project; kept as the version moves up. */
  number: z.number().int(),
  /** The stage this copy of the record belongs to. */
  stage: z.string(),
  /** What the version releases. */
  key: ReleaseKeySchema,
  /** The stage it was promoted from (dev for a new version). */
  from: z.string(),
  /** When it was promoted into this stage (ISO 8601). */
  promotedAt: z.string(),
  /** Who promoted it. */
  promotedBy: z.string(),
  /** The agent that ran the promotion, absent for a human's. */
  via: z.string().optional(),
  /** The reason given to promote past an incompatible consumer. */
  overrideReason: z.string().optional(),
  /** The version's surface snapshot at project audience. */
  surface: SurfaceSnapshotSchema,
  /** The content digest of that snapshot. */
  surfaceDigest: z.string(),
});
export type StageVersion = z.infer<typeof StageVersionSchema>;

/** stage_entry_kind — how a version came to be held by a stage: promoted from the stage below, or put back by a revert. */
export const StageEntryKindSchema = z.enum(['promoted', 'reverted']);
export type StageEntryKind = z.infer<typeof StageEntryKindSchema>;

/** stage_entry — one entry of a stage's append-only history. */
export const StageEntrySchema = z.object({
  /** Promoted from the stage below, or put back by a revert. */
  kind: StageEntryKindSchema,
  /** The number of the version the stage came to hold. */
  number: z.number().int(),
  /** When (ISO 8601). */
  at: z.string(),
  /** Who promoted or reverted: the approver identity (a person, or a hosted service principal). */
  by: z.string(),
  /** The agent that ran it, when an agent did. */
  via: z.string().optional(),
  /** The reason given to promote past the consumers it breaks, when one was given. */
  overrideReason: z.string().optional(),
  /** The version's release key, as the stage came to hold it. */
  key: ReleaseKeySchema,
  /** The SHA-256 digest (hex) of the version's design archive bytes, as the stage came to hold it. */
  archiveDigest: z.string(),
  /**
   * The SHA-256 digest (hex) of the version's record as the stage's folder keeps
   * it, taken over the record as StageVersionSchema parses it (defaults filled,
   * unknown keys dropped) rendered as canonical JSON (keys sorted).
   */
  recordDigest: z.string(),
});
export type StageEntry = z.infer<typeof StageEntrySchema>;

/**
 * stage_record — a stage's record in its project's stage store: the version
 * it holds now and its append-only history of entries, oldest first (the last
 * names the version it holds now).
 */
export const StageRecordSchema = z.object({
  stage: z.string(),
  holds: StageVersionSchema,
  entries: z.array(StageEntrySchema),
});
export type StageRecord = z.infer<typeof StageRecordSchema>;

/**
 * stage_record.heldBefore — the numbers of the versions the stage held before
 * the one it holds now, each once, in the order first held: what a revert may
 * put back. Computed from the entries, excluding the number held now.
 */
export function heldBefore(record: StageRecord): number[] {
  const out: number[] = [];
  for (const entry of record.entries) {
    if (entry.number !== record.holds.number && !out.includes(entry.number)) out.push(entry.number);
  }
  return out;
}

/**
 * stage_record.released — whether the history records this stage coming to hold
 * the version of this number with this release key (compared by its id), this
 * archive digest and this record digest: what proves a version put back by an
 * import or a revert is the one this stage released, archive and record alike.
 */
export function released(record: StageRecord, number: number, key: ReleaseKey, archiveDigest: string, recordDigest: string): boolean {
  const id = releaseKeyId(key);
  return record.entries.some(
    (entry) => entry.number === number && releaseKeyId(entry.key) === id && entry.archiveDigest === archiveDigest && entry.recordDigest === recordDigest,
  );
}

/** promotion_request — one git-less promotion as the caller hands it to the stage recorder. */
export interface PromotionRequest {
  /** The target stage; the version comes from the stage below it in the ladder. */
  stage: string;
  /** A revert: the number of a version the target stage held before, to put back. */
  version?: number;
  /** The project-audience snapshot of dev's design, read only when dev is promoted. */
  surface?: z.infer<typeof SurfaceSnapshotSchema>;
  /** Who promotes: the local approver identity. */
  promotedBy: string;
  /** The agent running the promotion, when one does. */
  via?: string;
  /** The override reason, recorded with the version. */
  reason?: string;
}

/** stage_promotion — what a stage-store promotion did or, as a dry run, would do. */
export interface StagePromotion {
  /** The target stage. */
  stage: string;
  /** The version the stage holds after it (or would). */
  version?: StageVersion;
  /** The number of the version the stage held before, when it held one. */
  replaces?: number;
  /** Whether the store was written. */
  wrote: boolean;
  /** Whether the stage already held this release, so the promotion changes nothing. */
  held?: boolean;
  /** Why it was refused, with the fix. */
  refusal?: string;
}

/**
 * promotion_run — one promotion as a caller asks the promotion gate to carry
 * it out (the CLI's `wairon promote`, the hosted promotion): the request,
 * whether only the dry run is wanted, the approval setting in force where it
 * runs, and the folders to search for consumers.
 */
export interface PromotionRun {
  /** The target stage, a revert's version, who promotes, the agent (via) and the override reason; the gate takes dev's snapshot itself. */
  request: PromotionRequest;
  /** Answer the promotion and its impact, writing nothing. */
  dryRun: boolean;
  /** The approval setting names a human approver: dev's lock must be ratified, and an agent's promotion answers its dry run only. */
  requireHuman: boolean;
  /** Folders holding consumer checkouts (a local promotion's --search); on a hosted request the consumers are the hosting server's records. */
  search?: string[];
  /**
   * On a hosted request: the project ids of every project member below the
   * promoted root, at every depth, the caller was authorized for and whose
   * tree write locks are held; the gate refuses a family whose members differ.
   * Absent locally.
   */
  members?: string[];
}

/**
 * member_promotion — what a family root's promotion does with one project
 * member below it, at any depth: moved into the stage, left as it is (its
 * stage already holds the key its parent's version records for it), verified
 * only (its stages are git branches of its own repository), or why it refuses
 * the whole promotion.
 */
export interface MemberPromotion {
  /** The member's alias in its parent's `members`. */
  alias: string;
  /** The member's effective project id, when it has one. */
  projectId?: string;
  /** The id of the release key its parent's version records for its project id; absent when none is recorded (which refuses). */
  key?: string;
  /** The member's stage store promotion, as a dry run or written. */
  promotion?: StagePromotion;
  /** The consumer impact of the member's key at the stage, judged against its own consumers. */
  impact?: StageImpact;
  /** True for a member whose stages are git branches of its own repository: only verified. */
  verified?: boolean;
  /** Why this member refuses the family's promotion, naming the fix. */
  refusal?: string;
  /** The project id of the project that declares it; absent for a direct member of the promoted root. */
  parent?: string;
  /** The members of the release key its version carries (ReleaseKey.members). */
  members?: Record<string, string>;
  /** With verified: how it was verified, which the members below it read from this entry. */
  verifiedBy?: MemberVerification;
  /** Walk-internal, local runs only: with verified, the repository its verified version was read from. */
  repository?: string;
  /** Local runs only: with verified, the commit it was verified at. */
  commit?: string;
  /** Walk-internal, local runs only: with verified, its root's folder in that repository (empty at its root). */
  folder?: string;
  /** Walk-internal: the member's own root as the walk opened it. */
  root?: string;
  /** For a member whose dry run would write: its deepest occurrence in the family, which write orders the moves by. */
  depth?: number;
  /** For a member whose dry run would write: the request its stage store's dry run took. */
  asked?: PromotionRequest;
}

/** member_verification — how a verified family member was verified: at the checked commit, on its own branches, or travelling with its parent. */
export type MemberVerification = 'commit' | 'branches' | 'travel';

/**
 * promotion_outcome — what the promotion gate did with one PromotionRun: the
 * promotion the stage store made or would make, the consumer impact of the
 * released key, and why nothing was written when nothing was.
 */
export interface PromotionOutcome {
  /** The target stage. */
  stage: string;
  /** The stage store's answer; absent when a gate refused before the store was asked. */
  promotion?: StagePromotion;
  /** The consumer impact of the released key; absent when refused before it, or the stage already held the key. */
  impact?: StageImpact;
  /** Why the promotion was refused, with the fix. */
  refusal?: string;
  /** Why only the dry run was answered although it was not refused. */
  answeredOnly?: string;
  /**
   * Every project member below a family root, at every depth in walk order (a
   * parent before its members), with what the promotion did or would do with
   * it; absent for a project with no project member, or when refused before
   * the members were judged.
   */
  members?: MemberPromotion[];
  /**
   * What the promotion reports without refusing: project members whose stage
   * does not hold the key the held version records for them; absent when none.
   */
  notes?: string[];
}

/**
 * family_judgement — what the promotion gate's family walk answers for a
 * family root: an entry per project member it judged, at every depth in walk
 * order, and the root's own family refusal when there is one.
 */
export interface FamilyJudgement {
  /** Every project member below the root that was judged, one per declaration, parents first. */
  members: MemberPromotion[];
  /** Why the root's family refuses as a whole, naming the fix; absent when it does not. */
  refusal?: string;
}

/** stage_version_bundle — one version as `wairon stage export` writes it: its record and its design archive. */
export interface StageVersionBundle {
  version: StageVersion;
  /** The version's design archive (.waitree bytes). */
  archive: Uint8Array;
}

/** The YAML shape of a bundle on disk: the archive base64-encoded. */
export const StageVersionBundleFileSchema = z.object({
  version: StageVersionSchema,
  archive: z.string(),
});

/** stage_override — a committed override for one promotion (.wai/overrides/<stage>-<release key id>.yaml). */
export const StageOverrideSchema = z.object({
  /** Why the promotion goes ahead, kept with the promotion. */
  reason: z.string(),
  /** The consumers (project ids) it overrides. */
  consumers: z.array(z.string()),
});
export type StageOverride = z.infer<typeof StageOverrideSchema>;

// ---------------------------------------------------------------------------
// Consumers pin a producer's stage (wave 2b)
// ---------------------------------------------------------------------------

/**
 * producer_stage_version — the version a staged external's producer holds at
 * that stage now, as the stage gate resolved it, handed down to the pin and
 * the live comparison. With git: the stage's branch, its version commit and the
 * local repository that commit is read from. Without git: the version number
 * and its snapshot. A problem in place of a version when none can be taken.
 */
export interface ProducerStageVersion {
  /** The external's alias in the consumer. */
  alias: string;
  /** The stage named by the declaration. */
  stage: string;
  /** With git: the producer's branch for the stage, as its ladder maps it. */
  branch?: string;
  /** With git: the version commit the stage branch holds now. */
  commit?: string;
  /** Without git: the number of the version the stage holds now. */
  number?: number;
  /** With git: the local repository the version commit is read from (a mirror in the cache, or the sibling's own repository). */
  repository?: string;
  /** With git: the producer's root inside that repository, relative; empty at its root. */
  dir?: string;
  /** Without git: the version's snapshot at project audience; the pin narrows it to the consumer's audience. */
  surface?: SurfaceSnapshot;
  /** The reason the producer recorded for promoting this version past incompatible consumers. */
  overrideReason?: string;
  /** True when the producer's ladder has no stage of that name (EXTERNAL_STAGE_UNKNOWN). */
  unknownStage?: boolean;
  /** Why no version is answered, naming the fix; absent when one is. */
  problem?: string;
  /** The release key the version records; absent when no version is answered. */
  key?: ReleaseKey;
}

/**
 * stage_consumer_impact — one consumer that pins the bound project at a stage,
 * judged against the snapshot a promotion to that stage would release, at the
 * audience the consumer reads it at.
 */
export interface StageConsumerImpact {
  /** The consumer's project id. */
  project: string;
  /** The consumer's root, as found in the searched folders. */
  directory: string;
  /** The alias it declares the bound project under. */
  alias: string;
  /** The audience it reads the bound project at. */
  audience: string;
  /** Each use the released snapshot no longer fits, with how it moved (`stats-api.getStats removed`); empty when it fits. */
  broken: string[];
  /** A lower stage at which this consumer already pins the released surface, when one does. */
  alsoPinsAt?: string;
}

/**
 * staged_source — where a staged external's producer keeps its stages, as the
 * core finds it for the stage gate to judge: with git, the local repository
 * holding the stage branches with their history and the producer's folder in
 * it; without git, the producer's ladder and the record its stage store holds
 * for the stage. A problem in place of both when the producer cannot be read.
 */
export interface StagedSource {
  /** The external's alias in the consumer. */
  alias: string;
  /** The stage the declaration names (never dev). */
  stage: string;
  /** With git: the local repository holding the producer's stage branches with their history. */
  repository?: string;
  /** With git: true for the cache's mirror of a git source; false for a sibling's repository. */
  mirror?: boolean;
  /** With git: the producer's folder inside the repository, relative; empty at its root. */
  dir?: string;
  /** The producer's ladder as its default configuration declares it; absent for a git source. */
  ladder?: StageDeclaration[];
  /** Without git: what the producer's stage store holds for the stage, absent when nothing yet. */
  record?: StageRecord;
  /** Why the stages cannot be read. */
  problem?: string;
  /**
   * For a contained or `../` family member: true when it travels with its
   * parent's commits (its folder in its parent's own git repository, or its
   * parent a git source read from the fetch cache); it then has no stage
   * branches of its own and no repository, ladder or record is answered.
   */
  inParentRepository?: boolean;
  /**
   * With git, a sibling's repository: true when the core just fetched its
   * stage branches from origin, so they are read as origin/<branch> only,
   * never as a local branch; absent for a source read in place.
   */
  fetched?: boolean;
}

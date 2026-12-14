import { z } from 'zod';
import type { SpecChange, WritableSpecKind } from '../core/specs.js';

// ---------------------------------------------------------------------------
// cloned_from — where a cloned project came from, recorded once in its
// project.yaml by the clone (project_config_registry.recordClone). It documents
// the project, like a member's description, so it sits outside the approval:
// the approval identity never reads it.
// ---------------------------------------------------------------------------

/** cloned_from: the source project's id, the content state it was cloned from, and when. */
export interface ClonedFrom {
  /** The source project's effective id at the time of the clone. */
  project: string;
  /** The content state of the source tree the clone was exported from (the export's stateId). */
  stateId: string;
  /** When the clone was made (ISO 8601). */
  at: string;
}

/** The `clonedFrom` key of project.yaml, as the configuration schema reads it. */
export const ClonedFromSchema: z.ZodType<ClonedFrom> = z.object({
  project: z.string(),
  stateId: z.string(),
  at: z.string(),
});

// ---------------------------------------------------------------------------
// The origin record and the origin diff (clone phase 4). A clone keeps
// .wai/origin.json (origin_store), written once at clone time and never
// approved; origin_comparison sorts the specs the clone and its source hold
// now against it with origin_record.compare.
// ---------------------------------------------------------------------------

/** spec_digest — one spec file as the approval reads it: its kind, its id and its design digest. */
export interface SpecDigest {
  /** The spec's kind. */
  kind: WritableSpecKind;
  /** The spec's id as its file declares it; the L0's name for the system. */
  id: string;
  /** The design digest, as captureApprovedSpecs computes it. */
  digest: string;
}

/** origin_spec — one source spec as a clone recorded it at clone time. */
export interface OriginSpec {
  /** The spec's kind. */
  kind: WritableSpecKind;
  /** The spec's id. */
  id: string;
  /** Its design digest in the source at the cloned state. */
  source: string;
  /** Its design digest in the clone as the clone wrote it; absent when the clone's depth left the spec out. */
  start?: string;
}

/** origin_record — what a clone recorded about its origin at clone time (.wai/origin.json). */
export interface OriginRecord {
  /** The source project's root folder, relative to the clone's root (absolute only when no relative form exists). */
  source: string;
  /** Every spec the source held at the cloned state, by its approval key. */
  specs: Record<string, OriginSpec>;
  /** The clone plan's implementationsToReview: each kept implementation reaching a library, with those libraries. */
  toReview: Record<string, string[]>;
}

/** spec_entry — a spec named in an origin diff: its approval key, its kind and its id. */
export interface SpecEntry {
  key: string;
  kind: WritableSpecKind;
  id: string;
}

/** origin_diff — how a clone and its source moved since the clone, each spec in exactly one list. */
export interface OriginDiff {
  /** Kept specs the clone changed while the source did not move them. */
  divergedHere: SpecEntry[];
  /** Kept specs the source changed while the clone did not. */
  movedAtSource: SpecEntry[];
  /** Kept specs the source no longer holds while the clone did not change them. */
  removedAtSource: SpecEntry[];
  /** Specs that moved on both sides: the ones to reconcile by hand. */
  both: SpecEntry[];
  /** Specs the clone holds that it did not start with and that match nothing the source moved. */
  addedHere: SpecEntry[];
  /** Kept specs the clone no longer holds, while the source did not move them. */
  removedHere: SpecEntry[];
  /** Specs only the source holds that it did not hold at the clone. */
  addedAtSource: SpecEntry[];
  /** Source specs the clone's depth left out, while the clone still does not hold them. */
  droppedByDepth: SpecEntry[];
  /** How many specs moved on neither side that was read. */
  unchanged: number;
}

/** origin_report — the origin diff of a clone as a caller is answered with. */
export interface OriginReport {
  /** The project.yaml's clonedFrom. */
  clonedFrom: ClonedFrom;
  /** The source root folder the diff looked for, absolute. */
  source: string;
  /** Why the source was not read, so only the clone's side is answered; none when it was read. */
  sourceUnreached: string | null;
  /** The spec lists. */
  diff: OriginDiff;
  /** The implementations the clone listed for review, with the libraries each reaches, carried from the record. */
  toReview: Record<string, string[]>;
  /** Asked for only: the field changes from the source's design view to the clone's, by approval key. */
  fields: Record<string, SpecChange[]> | null;
  /** The id the read source's project carries now when a folder the caller named holds another id than clonedFrom's. */
  sourceProject: string | null;
}

/** An empty origin diff, every list empty and nothing counted. */
function emptyDiff(): OriginDiff {
  return { divergedHere: [], movedAtSource: [], removedAtSource: [], both: [], addedHere: [], removedHere: [], addedAtSource: [], droppedByDepth: [], unchanged: 0 };
}

/** The list a spec lands in, or 'unchanged'. */
type Landing = Exclude<keyof OriginDiff, 'unchanged'> | 'unchanged';

/**
 * origin_record.compare — sort every recorded and current spec into exactly
 * one of the origin diff's lists, from the digests the clone and the source
 * hold now (the source's null when it is out of reach). Each list is sorted
 * by key. Pure.
 */
export function compare(record: OriginRecord, cloneNow: Record<string, SpecDigest>, sourceNow: Record<string, SpecDigest> | null): OriginDiff {
  const diff = emptyDiff();
  const has = (map: Record<string, SpecDigest> | null, key: string): boolean => map !== null && Object.prototype.hasOwnProperty.call(map, key);
  const place = (landing: Landing, key: string, fallback: { kind: WritableSpecKind; id: string }): void => {
    if (landing === 'unchanged') {
      diff.unchanged += 1;
      return;
    }
    const named = (has(cloneNow, key) ? cloneNow[key] : has(sourceNow, key) ? sourceNow![key] : fallback);
    diff[landing].push({ key, kind: named.kind, id: named.id });
  };
  for (const [key, recorded] of Object.entries(record.specs)) {
    place(recordedLanding(recorded, has(cloneNow, key) ? cloneNow[key] : null, sourceNow === null ? undefined : (has(sourceNow, key) ? sourceNow[key] : null)), key, recorded);
  }
  const current = new Set([...Object.keys(cloneNow), ...(sourceNow ? Object.keys(sourceNow) : [])]);
  for (const key of current) {
    if (Object.prototype.hasOwnProperty.call(record.specs, key)) continue;
    const here = has(cloneNow, key) ? cloneNow[key] : null;
    const there = has(sourceNow, key) ? sourceNow![key] : null;
    place(addedLanding(here, there), key, (here ?? there)!);
  }
  for (const list of ['divergedHere', 'movedAtSource', 'removedAtSource', 'both', 'addedHere', 'removedHere', 'addedAtSource', 'droppedByDepth'] as const) {
    diff[list].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }
  return diff;
}

/**
 * Where a recorded spec lands: `here` is the clone's spec now (null when it no
 * longer holds it), `there` the source's (null when the source no longer holds
 * it, undefined when the source is out of reach).
 */
function recordedLanding(recorded: OriginSpec, here: SpecDigest | null, there: SpecDigest | null | undefined): Landing {
  // A spec the depth dropped: dropped while the clone does not hold it, else written back.
  if (recorded.start === undefined) {
    if (here === null) return 'droppedByDepth';
    if (there && there.digest === here.digest) return 'unchanged';
    if (there !== undefined && (there === null || there.digest !== recorded.source)) return 'both';
    return 'addedHere';
  }
  const hereMoved = here === null || here.digest !== recorded.start;
  const thereMoved = there !== undefined && (there === null || there.digest !== recorded.source);
  if (hereMoved && thereMoved) return 'both';
  if (hereMoved) return here === null ? 'removedHere' : 'divergedHere';
  if (thereMoved) return there === null ? 'removedAtSource' : 'movedAtSource';
  return 'unchanged';
}

/** Where a key the record lacks lands: added on the side that holds it, unchanged when both added it alike, both when they differ. */
function addedLanding(here: SpecDigest | null, there: SpecDigest | null): Landing {
  if (here && there) return here.digest === there.digest ? 'unchanged' : 'both';
  return here ? 'addedHere' : 'addedAtSource';
}

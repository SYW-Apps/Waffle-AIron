import * as path from 'path';
import { WaironError } from '../utils/errors.js';
import { getHostedLookup, getProjectRoot } from '../utils/fs.js';
import { projectConfigRepository, projectConfigRepositoryAt } from '../config/project-config.js';
import { effectiveProjectId, type ProjectConfig } from '../models/project.js';
import { compare, type ClonedFrom, type OriginDiff, type OriginReport, type SpecDigest } from '../models/clone-origin.js';
import { read as readOrigin } from './origin-store.js';
import { designDigests, designViews } from './approval.js';
import { specChanges, type SpecChange } from './specs.js';

// ---------------------------------------------------------------------------
// Origin Comparison (origin_comparison_impl) — src/core/origin-diff.ts
//
// The origin diff of the bound clone: how it and its source moved since the
// clone, spec by spec, from the clone's origin record, its own tree and — when
// in reach — the source's. Writes nothing anywhere.
// ---------------------------------------------------------------------------

/**
 * Step 7's answer: the folder a location resolved to (none, with the reason,
 * when it resolved to no folder), and the source as the report names it — the
 * folder for a path read outside a hosted request, else the location as written.
 */
interface SourceLocation {
  dir: string | null;
  shown: string;
  unresolved: string | null;
}

/** The source side as step 10 found it: read, or why not, with the id a caller-named folder holds now. */
interface SourceReach {
  unreached: string | null;
  sourceProject: string | null;
}

/**
 * origin_comparison.diff — how the bound clone and its source moved since the
 * clone. The source is read from the folder the origin record names, resolved
 * against the clone's root, or from the caller's override (absolute or
 * relative to the clone's root). Refuses a project that is not a clone, and a
 * clone without an origin record.
 */
export function diff(source?: string, fields?: boolean): OriginReport {
  // Step 1: the bound project's configuration.
  const config = projectConfigRepository.load();
  // Step 2: does it carry no clonedFrom?
  if (!config?.clonedFrom) {
    // Step 3: refuse — this project is not a clone.
    throw new WaironError('Refusing the origin diff: not-a-clone — this project carries no clonedFrom in .wai/project.yaml, so it has no origin to compare with.');
  }
  const clonedFrom = config.clonedFrom;
  // Step 4: the bound project's origin record.
  const record = readOrigin();
  // Step 5: is there none?
  if (record === null) {
    // Step 6: refuse — the clone was made before clones recorded their origin.
    throw new WaironError('Refusing the origin diff: no-origin-record — this clone has no .wai/origin.json: it was made before clones recorded their origin, so what it started from is unknown.');
  }
  // Step 7: the source location — the override when given, else the record's — resolved to a folder.
  const located = resolveLocation(source ?? record.source);
  const sourceDir = located.dir;
  // Step 8: the clone's own specs now.
  const cloneNow = designDigests();
  // Step 9: the configuration bound to the resolved source folder, a read only; none when no folder or no project.
  const sourceConfig = sourceDir === null ? null : projectConfigRepositoryAt(sourceDir).load();
  // Step 10: is the source out of reach?
  const reach: SourceReach = located.unresolved !== null
    ? { unreached: located.unresolved, sourceProject: null }
    : sourceReach(located.shown, sourceConfig, clonedFrom, source !== undefined);
  let sourceNow: Record<string, SpecDigest> | null = null;
  if (reach.unreached === null && sourceDir !== null) {
    // Step 12: the source's own specs now.
    sourceNow = designDigests(sourceDir);
  }
  // Step 11 (out of reach): noted in reach.unreached; the clone's side is compared alone.
  // Step 13: sort the specs into the diff's lists with the record's compare.
  const sorted = compare(record, cloneNow, sourceNow);
  // Step 14: was the field view not asked for, or is the source out of reach?
  const fieldView = fields === true && sourceNow !== null && sourceDir !== null ? fieldViewOf(sorted, sourceDir) : null;
  // Step 20: the report.
  return {
    clonedFrom,
    source: located.shown,
    sourceUnreached: reach.unreached,
    diff: sorted,
    toReview: record.toReview,
    fields: fieldView,
    sourceProject: reach.sourceProject,
  };
}

/**
 * Step 7: a location to the folder it names. `hosted:<id>` resolves only
 * through the request binding's hosted record lookup — none outside a hosted
 * request, none for a record the caller may not read (unknown and unreadable
 * alike). A path resolves against the clone's root, and only outside a hosted
 * request: inside one it is never resolved nor read, so neither the report nor
 * a reason names a server folder.
 */
function resolveLocation(location: string): SourceLocation {
  const lookup = getHostedLookup();
  if (location.startsWith('hosted:')) {
    if (lookup === null) {
      return { dir: null, shown: location, unresolved: `${location} is a hosted record, read only through a hosted server: outside a hosted request there is no record lookup` };
    }
    const dir = lookup(location.slice('hosted:'.length));
    if (dir === null) return { dir: null, shown: location, unresolved: `no hosted record ${location} this request may read` };
    return { dir, shown: location, unresolved: null };
  }
  if (lookup !== null) {
    return { dir: null, shown: location, unresolved: `the path ${location} is never read in a hosted request: a hosted project reaches another root only by a hosted: location` };
  }
  const dir = path.resolve(getProjectRoot(), location);
  return { dir, shown: dir, unresolved: null };
}

/**
 * Step 10: whether the source is out of reach — no folder or no project there
 * (the configuration bound to it answers none for both), or, for the location
 * the record names, a project whose id is not clonedFrom's — and, for a
 * location the caller named, the id it holds when it is not clonedFrom's (the
 * source was renamed). Each reason names the source as the report shows it.
 */
function sourceReach(shown: string, sourceConfig: ProjectConfig | null, clonedFrom: ClonedFrom, named: boolean): SourceReach {
  const id = sourceConfig && (sourceConfig.id !== undefined || sourceConfig.name !== undefined) ? effectiveProjectId(sourceConfig) : null;
  if (!id) return { unreached: `no wairon project at ${shown} (no such folder, or no .wai/project.yaml with a project id in it)`, sourceProject: null };
  if (id === clonedFrom.project) return { unreached: null, sourceProject: null };
  if (named) return { unreached: null, sourceProject: id };
  return {
    unreached: `${shown} holds project "${id}", not "${clonedFrom.project}" the clone was made from (name the source's folder with --source to read it anyway)`,
    sourceProject: null,
  };
}

/** Steps 15-19: the field changes from the source's design view to the clone's, for each moved spec both sides hold. */
function fieldViewOf(sorted: OriginDiff, sourceDir: string): Record<string, SpecChange[]> {
  const keys = [...sorted.divergedHere, ...sorted.movedAtSource, ...sorted.both].map((entry) => entry.key);
  // Step 15: the clone's design views of the moved specs.
  const cloneViews = designViews(keys);
  // Step 16: the source's design views of the same keys.
  const sourceViews = designViews(keys, sourceDir);
  const out: Record<string, SpecChange[]> = {};
  // Step 17: for each key both sides hold
  for (const key of keys) {
    if (!(key in cloneViews) || !(key in sourceViews)) continue;
    // Step 18: its field changes from the source's view to the clone's, each value whole; kept when there are any.
    const changes = specChanges(sourceViews[key], cloneViews[key], '', true);
    if (changes.length > 0) out[key] = changes;
  }
  // Step 19: the field view assembled.
  return out;
}

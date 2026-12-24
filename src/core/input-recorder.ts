// ---------------------------------------------------------------------------
// input_recorder (sdd_core) — the write path of the project's inputs: the
// inputs lock, the pinned snapshots, a part's parent excerpt and the imported
// foreign surface snapshots. The Inputs Portal routes every write here, as a
// Portal never writes a data facade itself; the pin workflows that decide
// what to write live in sdd_surfaces. Each write forwards to the data facade
// that holds it.
// ---------------------------------------------------------------------------
import type { InputsLock, ParentExcerpt, SurfaceSnapshot } from '../models/specs.js';
import { externalsRepository } from './externals.js';
import { surfaceRepository } from './surface-repository.js';

/** input_recorder.saveLock — replace the inputs lock. */
export function saveLock(lock: InputsLock): void {
  // Step 1: write the inputs lock.
  externalsRepository.saveLock(lock);
}

/** input_recorder.savePin — replace the pinned snapshot file of an alias. */
export function savePin(alias: string, snapshot: SurfaceSnapshot): void {
  // Step 1: write the alias's snapshot file.
  externalsRepository.saveSnapshot(alias, snapshot);
}

/** input_recorder.removePin — remove the pinned snapshot file of an alias; whether one existed. */
export function removePin(alias: string): boolean {
  // Step 1: remove the alias's snapshot file.
  return externalsRepository.removeSnapshot(alias);
}

/** input_recorder.saveExcerpt — replace a part's pinned parent excerpt. */
export function saveExcerpt(excerpt: ParentExcerpt): void {
  // Step 1: write the parent excerpt.
  externalsRepository.saveExcerpt(excerpt);
}

/** input_recorder.saveForeignSurface — upsert an imported foreign surface snapshot; its stored file name. */
export function saveForeignSurface(snapshot: SurfaceSnapshot): string {
  // Step 1: write the foreign surface snapshot.
  return surfaceRepository.saveSnapshot(snapshot);
}

/** input_recorder.removeForeignSurface — delete a producing project's imported foreign surface; whether one existed. */
export function removeForeignSurface(projectName: string): boolean {
  // Step 1: remove the foreign surface snapshot.
  return surfaceRepository.removeSnapshot(projectName);
}

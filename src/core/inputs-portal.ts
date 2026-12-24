// ---------------------------------------------------------------------------
// inputs_portal (sdd_core) — sdd_core's published in-process face for the
// project's inputs and the one reference resolver: reads of the inputs lock,
// the pins, the parent excerpt and the foreign surface snapshots; their
// writes, routed through the Input Recorder; and resolveReference and
// pinnedInputs, the answers every other subsystem takes instead of reading a
// pin or a snapshot to decide a reference itself. One-to-one forwards.
// ---------------------------------------------------------------------------
import type { ExportKind } from '../models/exports.js';
import type { ReferenceAnswer, ReferenceSources } from '../models/references.js';
import type { InputsLock, ParentExcerpt, PinnedExternal, SurfaceSnapshot } from '../models/specs.js';
import { externalsRepository } from './externals.js';
import * as recorder from './input-recorder.js';
import * as reader from './reference-reader.js';
import * as resolver from './reference-resolver.js';
import { surfaceRepository } from './surface-repository.js';

/** iinputs_portal.readLock — the inputs lock, or null when none was written. */
export function readLock(): InputsLock | null {
  // Step 1: read the inputs lock.
  return externalsRepository.readLock();
}

/** iinputs_portal.saveLock — replace the inputs lock. */
export function saveLock(lock: InputsLock): void {
  // Step 1: write it through the recorder.
  recorder.saveLock(lock);
}

/** iinputs_portal.readPin — the pinned snapshot file of an alias, or null; whether it counts is pinnedInputs' to say. */
export function readPin(alias: string): SurfaceSnapshot | null {
  // Step 1: read the alias's snapshot file.
  return externalsRepository.readSnapshot(alias);
}

/** iinputs_portal.savePin — replace the pinned snapshot file of an alias. */
export function savePin(alias: string, snapshot: SurfaceSnapshot): void {
  // Step 1: write it through the recorder.
  recorder.savePin(alias, snapshot);
}

/** iinputs_portal.removePin — remove the pinned snapshot file of an alias; whether one existed. */
export function removePin(alias: string): boolean {
  // Step 1: remove it through the recorder.
  return recorder.removePin(alias);
}

/** iinputs_portal.readExcerpt — a part's pinned parent excerpt, or null. */
export function readExcerpt(project: string): ParentExcerpt | null {
  // Step 1: read the parent excerpt.
  return externalsRepository.readExcerpt(project);
}

/** iinputs_portal.saveExcerpt — replace a part's pinned parent excerpt. */
export function saveExcerpt(excerpt: ParentExcerpt): void {
  // Step 1: write it through the recorder.
  recorder.saveExcerpt(excerpt);
}

/** iinputs_portal.saveForeignSurface — upsert an imported foreign surface snapshot; its stored file name. */
export function saveForeignSurface(snapshot: SurfaceSnapshot): string {
  // Step 1: write it through the recorder.
  return recorder.saveForeignSurface(snapshot);
}

/** iinputs_portal.readForeignSurface — the imported foreign surface of a producing project, or null. */
export function readForeignSurface(projectName: string): SurfaceSnapshot | null {
  // Step 1: read the foreign surface.
  return surfaceRepository.getSnapshot(projectName);
}

/** iinputs_portal.listForeignSurfaces — every imported foreign surface at the bound root. */
export function listForeignSurfaces(): SurfaceSnapshot[] {
  // Step 1: list the foreign surfaces.
  return surfaceRepository.listSnapshots();
}

/** iinputs_portal.removeForeignSurface — delete a producing project's imported foreign surface; whether one existed. */
export function removeForeignSurface(projectName: string): boolean {
  // Step 1: remove it through the recorder.
  return recorder.removeForeignSurface(projectName);
}

/** iinputs_portal.resolveReference — one cross-project reference of the bound project, over every source. */
export function resolveReference(ref: string, kind?: ExportKind): ReferenceAnswer {
  // Step 1: the reference reader gathers every source and asks the resolver.
  return reader.resolveReference(ref, kind);
}

/** iinputs_portal.pinnedInputs — the bound project's pinned inputs, lock-gated. */
export function pinnedInputs(): PinnedExternal[] {
  // Step 1: the reference reader's lock-gated pins.
  return reader.pinnedInputs();
}

/** iinputs_portal.referenceSources — everything the bound project may read for a cross-project reference, complete. */
export function referenceSources(): ReferenceSources {
  // Step 1: the reference reader's gathered sources.
  return reader.referenceSources();
}

/** iinputs_portal.resolveWith — the pure resolver over sources the caller already gathered; reads nothing. */
export function resolveWith(ref: string, sources: ReferenceSources, kind?: ExportKind): ReferenceAnswer {
  // Step 1: the pure resolver over the sources handed in.
  return resolver.resolve(ref, sources, kind);
}

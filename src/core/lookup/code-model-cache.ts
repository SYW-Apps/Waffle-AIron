import * as path from 'path';
import type { CachedCodeModel } from '../../models/lookup.js';
import type { RootRelease } from '../../utils/root-release.js';

/**
 * An in-process map from resolved project root to its one entry. It lives as
 * long as the server process and is never written to disk: a restart starts
 * empty and the first lookup rebuilds.
 */
const held = new Map<string, CachedCodeModel>();

/** The entry held under the root, or null when nothing is held for it. */
export function get(root: string): CachedCodeModel | null {
  return held.get(root) ?? null;
}

/** Hold the entry under the root, replacing any earlier entry whole. */
export function put(root: string, entry: CachedCodeModel): void {
  held.set(root, entry);
}

/** code_model_cache.releaseRoot — drop the entry held for each root to release; its next reader rebuilds it. */
export function releaseRoot(release: RootRelease): void {
  // Step 1: delete the entry of each root to release from the held map.
  const released = new Set(release.roots.map((r) => path.resolve(r)));
  for (const root of [...held.keys()]) if (released.has(path.resolve(root))) held.delete(root);
  // Step 2: done.
}

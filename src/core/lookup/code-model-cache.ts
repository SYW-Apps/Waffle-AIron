import type { CachedCodeModel } from '../../models/lookup.js';

/**
 * An in-process map from resolved project root to its one entry, in the order
 * they were last read or held (a Map keeps insertion order). It lives as long
 * as the server process, or the project's thread in the shared wairon, and is
 * never written to disk: a restart starts empty and the first lookup rebuilds.
 */
const held = new Map<string, CachedCodeModel>();

/** How many roots are held at most: a large family fits, a heap of such models does not overflow, and the roots of rehearsals, thrown away after one run, do not pile up. */
export const HELD_ROOTS = 16;

/** The entry held under the root, made the one read last, or null when nothing is held for it. */
export function get(root: string): CachedCodeModel | null {
  const entry = held.get(root);
  if (entry === undefined) return null;
  held.delete(root);
  held.set(root, entry);
  return entry;
}

/** Hold the entry under the root as the one read last, replacing any earlier entry whole, and forget the one read longest ago past the bound. */
export function put(root: string, entry: CachedCodeModel): void {
  held.delete(root);
  held.set(root, entry);
  for (const oldest of held.keys()) {
    if (held.size <= HELD_ROOTS) return;
    held.delete(oldest);
  }
}

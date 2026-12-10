import { effectiveProjectId } from '../models/index.js';
import { loadProjectConfig } from './adapters/surfaces-core.js';

// Helpers both the surface orchestrator (surfaces.ts) and the surface projector
// (surface-projector.ts) use; kept in neither so neither imports the other's file.

/** The last segment of a possibly-qualified id: the name a public table spells it by. */
export function lastSegment(id: string): string {
  return id.split('::').pop() ?? id;
}

/** The effective id of the bound project, when it has a configuration to take one from. */
export function boundProjectId(): string | undefined {
  try {
    const config = loadProjectConfig();
    return config ? effectiveProjectId(config) ?? undefined : undefined;
  } catch {
    // A configuration that fails its schema is reported by the paths that
    // load it; the snapshot simply records no id.
    return undefined;
  }
}

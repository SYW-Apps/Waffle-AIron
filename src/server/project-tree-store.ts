import { files } from '../io/index.js';
import { aiPathsAt } from '../config/paths.js';
import { runWithProjectRoot } from '../utils/fs.js';
import { readYamlFile } from '../utils/yaml.js';
import type { ProjectConfig } from '../models/project.js';
import { resolveContainedProjectPath, loadProjectConfig, loadSubsystemSpecs } from './adapters/core.js';

// ---------------------------------------------------------------------------
// Project Tree Store (sdd_host)
//
// The read face of the hosted projects' trees on disk — the folders the
// project records name: existence, the containment guard, a root's
// configuration (validated and as written) and its subsystem ids. Read-through
// and read-only: every read goes to disk fresh. A module of its own so the
// project index reaches it through a real import edge and does no IO itself.
// ---------------------------------------------------------------------------

/** iproject_tree_store.exists — whether a file or folder is on disk at the path. */
export function exists(path: string): boolean {
  return files.exists(path);
}

/** iproject_tree_store.containedPath — a member path below a root, through the containment guard; throws when it escapes. */
export function containedPath(root: string, memberPath: string): string {
  return resolveContainedProjectPath(root, memberPath);
}

/** iproject_tree_store.configAt — the configuration bound at a root (null when none); a read or schema failure throws. */
export function configAt(root: string): ProjectConfig | null {
  return runWithProjectRoot(root, () => loadProjectConfig());
}

/** iproject_tree_store.rawConfig — a root's project.yaml, read raw; null when it has none or it cannot be read. */
export function rawConfig(root: string): Record<string, unknown> | null {
  try {
    const file = aiPathsAt(root).projectConfig();
    if (!files.exists(file)) return null;
    const raw = readYamlFile(file);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** iproject_tree_store.subsystemsAt — the local ids of the subsystems the tree at a folder declares (a member's own are its record's, so left out). */
export function subsystemsAt(root: string): string[] {
  return runWithProjectRoot(root, () => loadSubsystemSpecs())
    .map((s) => s.id)
    .filter((key) => !key.includes('::'));
}

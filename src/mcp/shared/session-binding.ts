// ---------------------------------------------------------------------------
// session_binding_resolver — which project folder a session binds: first from
// the folders its process was started with, then from the client's workspace
// roots whenever it names them. `wairon mcp serve` asks it for its own session,
// in shared mode too, and passes the answer on, so the shared wairon never
// looks at a session's folder. Part of the relay's small bundle: the binding
// rule of src/utils/fs.ts (with the YAML reader it needs), nothing of the MCP
// server or the core. Reads folders only; holds nothing.
// ---------------------------------------------------------------------------

import * as path from 'path';
import { fileURLToPath } from 'url';
import * as files from '../../io/files.js';
import { resolveProjectBinding } from '../../utils/fs.js';
import { CLIENT_ROOT } from './common.js';

/** session_binding — where a session works. */
export interface SessionBinding {
  /** The project folder the session binds, absolute. */
  root: string;
  /** The session folder, absolute: what a path shown relative to the current folder is relative to. */
  folder: string;
  /** How the root was found, as the binding announcement says it. */
  how: string;
}

/** Whether a folder holds a .wai of its own. */
function holdsWai(dir: string): boolean {
  return files.exists(path.join(dir, '.wai'));
}

/** Whether a folder holds a spec tree: a .wai, or a v5 .wairon that `wairon upgrade` moves. */
function holdsTree(dir: string): boolean {
  return holdsWai(dir) || files.exists(path.join(dir, '.wairon'));
}

/**
 * The root a session binds, and how it was found: a pinned project folder holding a .wai, else the
 * binding rule from the launch folder (the nearest folder with an L0, never past the repository
 * root unless an ancestor declares the crossing as a member), else a launch folder holding a .wai
 * of its own, else the launch folder.
 */
function launchRoot(launch: string, pinned: string | undefined): { root: string; how: string } {
  if (pinned && holdsWai(pinned)) return { root: path.resolve(pinned), how: 'WAIRON_PROJECT_DIR (pinned at install)' };
  const binding = resolveProjectBinding(launch);
  if (binding?.via === 'here') return { root: binding.root, how: 'cwd' };
  if (binding?.via === 'ancestor') return { root: binding.root, how: `walked up to ancestor inside the repository — cwd (${launch}) holds no project` };
  if (binding) return { root: binding.root, how: `walked up past the repository root to the project that declares it as a member — cwd (${launch})` };
  if (holdsWai(launch)) return { root: launch, how: 'cwd (its .wai holds no L0 yet)' };
  return { root: launch, how: 'cwd (no project binds this folder)' };
}

/** session_binding_resolver.bind — the binding a session starts with, from its launch folder and the project folder an install pinned. */
export function bind(launchFolder: string, projectDir?: string): SessionBinding {
  const launch = path.resolve(launchFolder);
  // Step 1: does the pinned project folder, when there is one, hold a .wai or a .wairon?
  const pinnedHolds = projectDir ? holdsTree(projectDir) : false;
  // Step 2: the root, and how it was found.
  const { root, how } = launchRoot(launch, projectDir);
  // Step 3.
  return { root, folder: path.resolve(projectDir && pinnedHolds ? projectDir : launch), how };
}

/**
 * The folders the client's roots name, in its order, or null when they are no folders of this
 * machine: a root that is no file:// URI (the protocol library refuses such an answer whole), or one
 * that names no folder here.
 */
function rootFolders(roots: string[]): string[] | null {
  const folders: string[] = [];
  for (const uri of roots) {
    if (!uri.startsWith('file://')) return null;
    try { folders.push(path.resolve(fileURLToPath(uri))); } catch { return null; }
  }
  return folders;
}

/** session_binding_resolver.follow — the binding after the client named its workspace roots. */
export function follow(binding: SessionBinding, roots: string[]): SessionBinding {
  // Step 1: each root as the folder its file:// URI names.
  const folders = rootFolders(roots);
  // Steps 2, 8: no roots, or roots that are not all folders, leave the binding as it is.
  if (folders === null || folders.length === 0) return binding;
  // Steps 3-5, 7: bound to the first that holds a tree; the first folder is the session folder either way.
  for (const dir of folders) if (holdsTree(dir)) return { root: dir, folder: folders[0]!, how: CLIENT_ROOT };
  // Step 6: none holds a tree: the project the session has.
  return { ...binding, folder: folders[0]! };
}

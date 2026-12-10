import { files } from '../io/index.js';
import * as path from 'path';
import { getProjectRoot } from '../utils/fs.js';
import { readYamlFile, writeYamlFile } from '../utils/yaml.js';
import { safeFilenamePart } from '../utils/filenames.js';
import { SurfaceSnapshot, SurfaceSnapshotSchema } from '../models/index.js';

// ---------------------------------------------------------------------------
// Stored snapshots (surface_repository over .wai/surfaces/)
//
// Three components, one file (N:1), each an object over the one below it:
//   surface_fs_adapter  — the only block that touches .wai/surfaces/;
//   surface_store       — read-through state: every read is the file read,
//                         nothing is held in memory, so a CLI that pins and a
//                         hosted server that reads always see the same files;
//   surface_repository  — the facade consumers use, forwarding 1:1.
// ---------------------------------------------------------------------------

const SURFACES_DIRNAME = 'surfaces';

function surfacesDir(rootDir: string): string {
  return path.join(rootDir, '.wai', SURFACES_DIRNAME);
}

/** Snapshot filename for a storage key. The key itself (projectName, possibly
 *  '<systemName>::<subsystemId>' for sibling surfaces) lives IN the document —
 *  the filename is sanitized so keys with '::' (or any other unsafe character)
 *  stay writable on every platform (':' is not a legal Windows filename char). */
function snapshotFilename(projectName: string): string {
  return `${safeFilenamePart(projectName)}.yaml`;
}

/** Snapshot content minus provenance — whether two snapshots say the same thing. */
function surfaceContentKey(snapshot: SurfaceSnapshot): string {
  const { stateId, generatedAt, origin, ...content } = snapshot;
  return JSON.stringify(content);
}

/**
 * Write a snapshot only when its CONTENT differs from what is already on disk.
 *
 * Every projection stamps a fresh `generatedAt` and the tree's current
 * `stateId`, so an unconditional write would rewrite the bytes of every pinned
 * surface on every pin — even when the published contract is identical — and
 * show a child's whole surface set as modified in git after a parent changed
 * one subsystem.
 *
 * Provenance is exactly what `surfaceContentKey` strips: a file whose content
 * still matches does not need rewriting.
 */
function writeSnapshotIfChanged(
  snapshot: SurfaceSnapshot,
  rootDir: string,
): { path: string; changed: boolean } {
  const dir = surfacesDir(rootDir);
  files.ensureDir(dir);
  const p = path.join(dir, snapshotFilename(snapshot.projectName));
  const next = SurfaceSnapshotSchema.parse(snapshot);

  if (files.exists(p)) {
    try {
      const existing = SurfaceSnapshotSchema.parse(readYamlFile(p));
      if (surfaceContentKey(existing) === surfaceContentKey(next)) {
        return { path: p, changed: false };
      }
    } catch {
      // Unreadable or written by an older schema — rewrite it rather than
      // leaving something the loader cannot parse.
    }
  }

  writeYamlFile(p, next);
  return { path: p, changed: true };
}

// ── surface_fs_adapter ──────────────────────────────────────────────────────

/** isurface_fs_adapter. */
export interface SurfaceFsAdapter {
  readAllSnapshots(): SurfaceSnapshot[];
  writeSnapshot(snapshot: SurfaceSnapshot): string;
  deleteSnapshot(projectName: string): boolean;
}

export const surfaceFsAdapter: SurfaceFsAdapter = {
  readAllSnapshots() {
    const dir = surfacesDir(getProjectRoot());
    if (!files.exists(dir)) return [];
    const out: SurfaceSnapshot[] = [];
    for (const file of files.list(dir)) {
      if (!file.endsWith('.yaml') && !file.endsWith('.yml')) continue;
      try {
        out.push(SurfaceSnapshotSchema.parse(readYamlFile(path.join(dir, file))));
      } catch {
        // A malformed snapshot never aborts the read — it is simply not available.
      }
    }
    return out;
  },
  writeSnapshot(snapshot) {
    return writeSnapshotIfChanged(snapshot, getProjectRoot()).path;
  },
  deleteSnapshot(projectName) {
    const dir = surfacesDir(getProjectRoot());
    const direct = path.join(dir, snapshotFilename(projectName));
    if (files.exists(direct)) {
      files.removeFile(direct);
      return true;
    }
    // Legacy files written before filename sanitization (raw project names):
    // locate by the snapshot's stored key, not the filename.
    if (!files.exists(dir)) return false;
    for (const file of files.list(dir)) {
      if (!file.endsWith('.yaml') && !file.endsWith('.yml')) continue;
      const p = path.join(dir, file);
      try {
        const snap = SurfaceSnapshotSchema.parse(readYamlFile(p));
        if (snap.projectName === projectName) {
          files.removeFile(p);
          return true;
        }
      } catch {
        // A malformed snapshot is not the one we were asked to remove.
      }
    }
    return false;
  },
};

// ── surface_store ───────────────────────────────────────────────────────────

/** isurface_store — read-through: each method is one file operation. */
export interface SurfaceStore {
  put(snapshot: SurfaceSnapshot): string;
  get(projectName: string): SurfaceSnapshot | null;
  list(): SurfaceSnapshot[];
  remove(projectName: string): boolean;
}

export const surfaceStore: SurfaceStore = {
  put(snapshot) {
    return surfaceFsAdapter.writeSnapshot(snapshot);
  },
  get(projectName) {
    return surfaceFsAdapter.readAllSnapshots().find(s => s.projectName === projectName) ?? null;
  },
  list() {
    return surfaceFsAdapter.readAllSnapshots();
  },
  remove(projectName) {
    return surfaceFsAdapter.deleteSnapshot(projectName);
  },
};

// ── surface_repository ──────────────────────────────────────────────────────

/** isurface_repository — the facade: each method one call to the store. */
export interface SurfaceRepository {
  saveSnapshot(snapshot: SurfaceSnapshot): string;
  getSnapshot(projectName: string): SurfaceSnapshot | null;
  listSnapshots(): SurfaceSnapshot[];
  removeSnapshot(projectName: string): boolean;
}

export const surfaceRepository: SurfaceRepository = {
  saveSnapshot(snapshot) {
    return surfaceStore.put(snapshot);
  },
  getSnapshot(projectName) {
    return surfaceStore.get(projectName);
  },
  listSnapshots() {
    return surfaceStore.list();
  },
  removeSnapshot(projectName) {
    return surfaceStore.remove(projectName);
  },
};

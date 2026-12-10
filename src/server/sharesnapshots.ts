import { files } from '../io/index.js';
import * as path from 'path';
import * as crypto from 'crypto';
import { replaceFile } from '../utils/fs.js';
import type { ShareSnapshot } from './types.js';
import { openApiIndexDocument } from './openapiindex.js';

// ---------------------------------------------------------------------------
// Share Snapshot Repository + Share Snapshots (sdd_host).
//
// A snapshot is the immutable, point-in-time capture a share link serves. The
// store keeps one write-once JSON blob per snapshot id under
// <dataDir>/share-snapshots/; a captured share never changes even as the spec
// tree evolves. share_snapshots FREEZES a project view into a snapshot via the
// core + surfaces adapters, scoped to the caller's own read authority.
// ---------------------------------------------------------------------------

function snapshotDir(dataDir: string): string {
  return path.join(dataDir, 'share-snapshots');
}
function snapshotPath(dataDir: string, id: string): string {
  return path.join(snapshotDir(dataDir), `${id}.json`);
}

// ── store (write-once) ────────────────────────────────────────────────────────

class ShareSnapshotStore {
  constructor(private readonly dataDir: string) {}

  write(snapshot: ShareSnapshot): void {
    const p = snapshotPath(this.dataDir, snapshot.id);
    if (files.exists(p)) return; // write-once: a captured share is immutable
    files.ensureDir(path.dirname(p));
    replaceFile(p, JSON.stringify(snapshot, null, 2) + '\n');
  }

  read(snapshotId: string): ShareSnapshot | null {
    const p = snapshotPath(this.dataDir, snapshotId);
    let raw: string;
    try {
      raw = files.readText(p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error(`Cannot read share snapshot at ${p}: ${(err as Error).message}`);
    }
    try {
      return JSON.parse(raw) as ShareSnapshot;
    } catch (err) {
      throw new Error(`Malformed share snapshot at ${p}: ${(err as Error).message}`);
    }
  }
}

class ShareSnapshotRegistry {
  constructor(private readonly store: ShareSnapshotStore) {}

  put(snapshot: ShareSnapshot): ShareSnapshot {
    const stored: ShareSnapshot = {
      ...snapshot,
      id: snapshot.id || crypto.randomUUID(),
      capturedAt: snapshot.capturedAt || new Date().toISOString(),
    };
    this.store.write(stored);
    return stored;
  }
}

/**
 * Which captured OpenAPI payload answers a request: portalId selects exactly ONE
 * per-portal document; several captured specs with no selection yield the INDEX
 * of them; exactly one yields that document. A portalId naming no captured spec
 * is REFUSED (null) — never silently substituted with another portal's API.
 */
function selectCapturedOpenApi(snap: ShareSnapshot, portalId?: string): string | null {
  const specs = snap.openapiSet;
  if (!specs || specs.length === 0) {
    return null; // nothing captured
  }
  if (portalId) {
    const hit = specs.find((s) => s.portalId === portalId);
    return hit ? hit.document : null;
  }
  if (specs.length === 1) return specs[0].document;
  return openApiIndexDocument(specs);
}

class ShareSnapshotIndex {
  constructor(private readonly store: ShareSnapshotStore) {}

  get(snapshotId: string): ShareSnapshot | null {
    return this.store.read(snapshotId);
  }

  getArtifact(snapshotId: string, kind: string, portalId?: string): string | null {
    const snap = this.store.read(snapshotId);
    if (!snap) return null;
    if (kind === 'canvas') return snap.canvasModel ?? null;
    if (kind === 'html') return snap.html ?? null;
    if (kind === 'openapi') return selectCapturedOpenApi(snap, portalId);
    return null;
  }
}

// ── repository facade ─────────────────────────────────────────────────────────

export function putSnapshot(dataDir: string, snapshot: ShareSnapshot): ShareSnapshot {
  return new ShareSnapshotRegistry(new ShareSnapshotStore(dataDir)).put(snapshot);
}

export function getSnapshot(dataDir: string, snapshotId: string): ShareSnapshot | null {
  return new ShareSnapshotIndex(new ShareSnapshotStore(dataDir)).get(snapshotId);
}

export function getSnapshotArtifact(
  dataDir: string,
  snapshotId: string,
  kind: string,
  portalId?: string,
): string | null {
  return new ShareSnapshotIndex(new ShareSnapshotStore(dataDir)).getArtifact(snapshotId, kind, portalId);
}

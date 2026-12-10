import { files } from '../io/index.js';
import * as path from 'path';
import * as sdkPortal from '@wairon/sdk';
import type {
  PackExtractionLimits,
  TreeArchiveInfo,
  TreeBuildResult,
  TreeExtractionResult,
  TreeRootSource,
} from '@wairon/sdk';
import { aiPathsAt } from '../config/paths.js';
import { pathExists, listFilesRecursive } from '../utils/fs.js';
import type { ChainedRootSkipReason } from './specs.js';

// ---------------------------------------------------------------------------
// Tree Archive Adapter (tree_archive_adapter_impl) — src/core/treetransfer.ts
//
// The adapter is the archive + filesystem boundary: three forwards onto the
// @wairon/sdk .waitree capabilities, plus the staging/probe/swap/discard
// directory operations that keep an import recoverable. The two transfer
// workflows (tree_transfer_orchestrator) live in tree-transfer-orchestrator.ts.
//
// Import never writes into a live tree: extraction lands in a staging directory
// INSIDE the destination root (same filesystem, and never outside the project's
// isolated root — which the hosted tenant model requires), and only a successful
// extraction is swapped into place with the previous tree moved aside.
// ---------------------------------------------------------------------------

/** Import policy, chosen by the calling surface — nothing here defaults permissively. */
export interface TreeImportOptions {
  /** Replace a spec tree already present at the destination (backed up first). Absent = REFUSE. */
  replaceExisting?: boolean;
  /** Apply the portable-path guard — set by every surface accepting an archive over the wire. */
  refuseExecutableEntries?: boolean;
  /** Project root to import into; defaults to the currently bound project root. */
  destDir?: string;
  /** Leave every approval record (`.wai/lock.json`) the archive carries out of the
   *  imported tree — set when the importer may not approve the destination. */
  dropApprovals?: boolean;
}

/**
 * A chained mount an export left out of the archive: named by `mount` (its
 * qualified subsystem id, or — for a mount that has no `.wai` at all — its
 * project-relative root path, since it never gets a qualified id) with the
 * `projectPath` as declared and why it could not be packed.
 */
export interface SkippedTreeMount {
  mount: string;
  projectPath: string;
  reason: ChainedRootSkipReason | 'no-spec-tree';
}

/** One project's spec tree packed for transfer, with the provenance to place it. */
export interface TreeExportResult {
  archive: Uint8Array;
  suggestedFileName: string;
  projectName: string;
  /** Project-relative roots packed — '.' plus every chained subproject. */
  roots: string[];
  fileCount: number;
  stateId?: string;
  /** Mounts left out of the archive — always [] unless allowPartial let a partial export through. */
  skipped: SkippedTreeMount[];
}

/** What an import actually did, including where a replaced tree was backed up. */
export interface TreeImportResult {
  destDir: string;
  projectName: string;
  roots: string[];
  fileCount: number;
  replaced: boolean;
  backupPath?: string;
  stateId?: string;
  /** The roots whose approval record was left out (dropApprovals); absent when none was. */
  approvalsDropped?: string[];
}

/** Directory names the transfer machinery owns inside a project root. */
const STAGING_PREFIX = '.wai-staging-';
const BACKUP_DIR = '.wai-backups';

// ── tree_archive_adapter: the @wairon/sdk + filesystem boundary ─────────────

/** Pack the supplied tree roots' .wai directories into .waitree archive bytes. */
export function buildTreeArchive(
  roots: TreeRootSource[],
  projectName: string,
  stateId?: string,
  includeDerived?: boolean,
): TreeBuildResult {
  // Step 1: forward to the SDK portal.
  return sdkPortal.buildTreeArchive(roots, projectName, stateId, includeDerived);
}

/** Read what a .waitree archive declares, without extracting anything. */
export function inspectTreeArchive(archive: Uint8Array): TreeArchiveInfo {
  // Step 1: forward to the SDK portal.
  return sdkPortal.inspectTreeArchive(archive);
}

/** Extract a .waitree archive into a destination directory under the SDK's tree limits. */
export function extractTreeArchive(
  archive: Uint8Array,
  destDir: string,
  refuseExecutableEntries?: boolean,
): TreeExtractionResult {
  // Step 1: forward to the SDK portal — omitted limits fall back to its tree
  // caps profile, and the caller's executable-entry policy passes through.
  const limits: PackExtractionLimits | undefined = undefined;
  return sdkPortal.extractTreeArchive(archive, destDir, limits, refuseExecutableEntries);
}

/** Whether a project root already holds a spec tree (a .wai carrying a project config). */
export function hasSpecTree(root: string): boolean {
  // Step 1: does the root hold a .wai directory carrying a project config?
  if (pathExists(aiPathsAt(root).projectConfig())) {
    // Step 2: a spec tree is present.
    return true;
  }
  // Step 3: no spec tree here.
  return false;
}

/**
 * Whether a project root holds AUTHORED design — any spec beyond the L0 system
 * index a bootstrap writes. This is the honest refusal test, and it is NOT the
 * same question as hasSpecTree: every hosted project is provisioned with a
 * project config and an empty L0 spec the moment it is created, so treating
 * "has a tree" as "has a design" would make importing into a fresh project
 * impossible without an override — turning the guard into noise everyone
 * routinely overrides. A bootstrap tree is not a design; losing it costs
 * nothing. Anything authored on top of it is refused unless the caller
 * explicitly asked to replace.
 */
export function hasAuthoredSpecs(root: string): boolean {
  // Step 1: locate the root's specs directory.
  const paths = aiPathsAt(root);
  const specsDir = paths.specsDir();
  if (!pathExists(specsDir)) {
    // Step 2: no specs directory at all — nothing authored.
    return false;
  }
  // Step 3: is any spec present other than the L0 system index?
  const systemIndex = path.resolve(paths.specsSystem());
  for (const file of listFilesRecursive(specsDir, '.yaml')) {
    if (path.resolve(file) !== systemIndex) {
      // Step 4: authored design is present.
      return true;
    }
  }
  // Step 5: only the bootstrap L0 index — nothing authored.
  return false;
}

/** Allocate an empty staging directory inside the destination root. */
export function createStagingDir(destDir: string): string {
  // Step 1: create a uniquely named staging directory INSIDE the destination
  // root — same filesystem (so the swap is a rename, not a cross-device copy)
  // and never outside the project's isolated root.
  const root = path.resolve(destDir);
  files.ensureDir(root);
  const stagingDir = files.makeTempDir(path.join(root, STAGING_PREFIX));
  // Step 2: return the staging directory path.
  return stagingDir;
}

/**
 * Swap a fully extracted staging tree into place: move any existing spec dir
 * aside into one timestamped backup (when asked), then move the staged one into
 * position. Returns the backup directory path, or '' when nothing was replaced.
 */
export function commitStagedTree(
  stagingDir: string,
  destDir: string,
  roots: string[],
  backupExisting: boolean,
): string {
  // Step 1: derive the timestamped backup directory path; nothing has moved yet.
  const root = path.resolve(destDir);
  const backupDir = path.join(root, BACKUP_DIR, timestampSlug());
  let backedUp = false;

  // Step 2: swap each root into place.
  for (const rootRel of roots) {
    const relative = rootRel === '.' ? '' : rootRel;
    const stagedSpecDir = path.join(stagingDir, relative, '.wai');
    if (!files.exists(stagedSpecDir)) continue; // nothing staged for this root
    const liveSpecDir = liveSpecDirFor(path.join(root, relative));

    // Step 3: does this root hold an existing spec dir the caller asked to preserve?
    if (backupExisting && liveSpecDir && files.exists(liveSpecDir)) {
      // Step 4: move it into the backup directory under this root's relative
      // path, so one backup holds the whole previous tree in its original shape.
      const backupTarget = path.join(backupDir, relative, path.basename(liveSpecDir));
      files.ensureDir(path.dirname(backupTarget));
      files.rename(liveSpecDir, backupTarget);
      backedUp = true;
    } else if (liveSpecDir && files.exists(liveSpecDir)) {
      files.remove(liveSpecDir);
    }

    // Step 5 (swapEnd): move the staged root's .wai into position.
    const target = path.join(root, relative, '.wai');
    files.ensureDir(path.dirname(target));
    if (files.exists(target)) files.remove(target);
    files.rename(stagedSpecDir, target);
  }

  // Step 6: was anything moved aside?
  if (backedUp) {
    // Step 7: return the backup directory path.
    return backupDir;
  }
  // Step 8: return an empty string — the destination held no previous tree.
  return '';
}

/**
 * Remove the approval record (`.wai/lock.json`) of every staged root, before
 * the staged tree is swapped into place, and answer the roots it was removed
 * from. The imported design then reads as never approved, until someone who may
 * approve it locks it.
 */
export function dropStagedApprovals(stagingDir: string, roots: string[]): string[] {
  const dropped: string[] = [];
  for (const rootRel of roots) {
    const record = path.join(stagingDir, rootRel === '.' ? '' : rootRel, '.wai', 'lock.json');
    if (!files.exists(record)) continue;
    files.removeFileIfPresent(record);
    dropped.push(rootRel);
  }
  return dropped;
}

/** Remove a staging directory and everything under it (best effort). */
export function discardStagingDir(stagingDir: string): void {
  // Step 1: remove it, swallowing any failure — tidying must never fail an
  // import that already succeeded.
  try {
    files.remove(stagingDir);
  } catch {
    /* best-effort cleanup */
  }
}

// --- helpers ---------------------------------------------------------------

/**
 * The spec directory a root actually carries today: `.wai`. (A `.wairon` folder
 * of wairon 5 is the upgrade's to move, never an import's to find.)
 */
function liveSpecDirFor(rootDir: string): string | null {
  const modern = path.join(rootDir, '.wai');
  return files.exists(modern) ? modern : null;
}

/** A filesystem-safe timestamp for one backup directory. */
function timestampSlug(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

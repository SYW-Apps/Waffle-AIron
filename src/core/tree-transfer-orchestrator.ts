import * as path from 'path';
import type { TreeExtractionResult, TreeRootSource } from '@wairon/sdk';
import { aiPathsAt } from '../config/paths.js';
import { getProjectRoot, pathExists } from '../utils/fs.js';
import { loadSystemSpec, inspectChainedRoots, invalidateSpecCache } from './specs.js';
import { computeStateId } from './statehash.js';
import {
  buildTreeArchive,
  commitStagedTree,
  createStagingDir,
  discardStagingDir,
  dropStagedApprovals,
  extractTreeArchive,
  hasAuthoredSpecs,
  hasSpecTree,
  inspectTreeArchive,
} from './treetransfer.js';
import type {
  SkippedTreeMount,
  TreeExportResult,
  TreeImportOptions,
  TreeImportResult,
} from './treetransfer.js';

// ---------------------------------------------------------------------------
// Tree Transfer Orchestrator (tree_transfer_orchestrator_impl) —
// src/core/tree-transfer-orchestrator.ts
//
// The two transfer workflows. The archive + filesystem boundary they drive
// lives in treetransfer.ts (tree_archive_adapter).
// ---------------------------------------------------------------------------

/**
 * Pack the bound project's spec tree — its own .wai plus the .wai of every
 * chained subproject — into a .waitree archive stamped with its content state.
 *
 * Refuses when any mount cannot be packed (escaping, missing, cyclic, too deep,
 * or holding no .wai at all) unless `allowPartial` is set, in which case the
 * archive is built from whatever CAN be packed and the result lists the rest.
 */
export function exportSpecTree(includeDerived?: boolean, allowPartial?: boolean): TreeExportResult {
  // Step 1: load the bound project's L0 system spec — its name is the identity.
  const system = loadSystemSpec();
  // Step 2: is there no system spec at the bound root?
  if (!system) {
    // Step 3: refuse rather than produce an archive of nothing.
    throw new Error('no spec tree to export at this project root');
  }
  // Step 4: inspect every chained subproject root beneath this project — the
  // roots to pack, and the mounts that cannot be (escaping, missing, cyclic,
  // too deep).
  const inspection = inspectChainedRoots();
  // Step 5: assemble the root set — the top project at '.' first, then each
  // chained root, every entry paired with the absolute .wai directory it
  // names — and count any root without a .wai as skipped (no-spec-tree). A
  // root that reached this point already cleared inspectChainedRoots' own
  // checks, so the only way it can still fail here is holding no .wai at all;
  // unlike the mounts inspectChainedRoots itself skips, it never resolved to a
  // qualified subsystem id, so it is identified by its project-relative root
  // path instead.
  const root = getProjectRoot();
  const skipped: SkippedTreeMount[] = inspection.skipped.map(({ mount, projectPath, reason }) => ({ mount, projectPath, reason }));
  const roots: TreeRootSource[] = [{ relativePath: '.', waiDir: aiPathsAt(root).root() }];
  for (const rel of inspection.roots) {
    const waiDir = aiPathsAt(path.resolve(root, rel)).root();
    if (pathExists(waiDir)) {
      roots.push({ relativePath: rel, waiDir });
    } else {
      skipped.push({ mount: rel, projectPath: rel, reason: 'no-spec-tree' });
    }
  }
  // When a mount is skipped and allowPartial is not set, refuse, naming each
  // skipped mount and why, rather than pack an archive that looks complete.
  if (skipped.length > 0 && !allowPartial) {
    const detail = skipped.map((s) => `${s.mount} (${s.reason})`).join(', ');
    throw new Error(
      `cannot export the whole spec tree — skipped: ${detail}. Pass allowPartial to export the rest anyway.`,
    );
  }
  // Step 6: digest the tree's content as provenance for the far end.
  const stateId = computeStateId();
  // Step 7: pack the roots into .waitree archive bytes.
  const built = buildTreeArchive(roots, system.name, stateId.digest, includeDerived);
  // Step 8: assemble the export result.
  const result: TreeExportResult = {
    archive: built.archive,
    suggestedFileName: built.suggestedFileName,
    projectName: built.manifest.projectName,
    roots: built.manifest.roots,
    fileCount: built.fileCount,
    stateId: stateId.digest,
    skipped,
  };
  // Step 9: return the archive and its provenance.
  return result;
}

/**
 * Import a .waitree archive into a project root: inspect before touching disk,
 * refuse an incompatible archive or an occupied destination the caller did not
 * ask to replace, extract into staging, then swap into place with a backup.
 */
export function importSpecTree(archive: Uint8Array, options: TreeImportOptions): TreeImportResult {
  // Step 1: read what the archive declares BEFORE anything touches disk.
  const info = inspectTreeArchive(archive);
  // Step 2: is the archive incompatible with this wairon?
  if (!info.compatible) {
    // Step 3: refuse an archive this wairon cannot faithfully read.
    throw new Error('incompatible .waitree archive (format or minimum wairon version)');
  }
  // Step 4: resolve the destination project root.
  const destDir = path.resolve(options.destDir ?? getProjectRoot());
  // Step 5: does the destination already hold a spec tree? (Drives the BACKUP:
  // whatever is there is preserved, bootstrap or not.)
  const occupied = hasSpecTree(destDir);
  // Step 6: does it hold authored design? (Drives the REFUSAL: a freshly
  // provisioned project carries only an empty L0 spec, which is not a design.)
  const authored = hasAuthoredSpecs(destDir);
  // Step 7: is authored design present that the caller did not ask to replace?
  if (authored && options.replaceExisting !== true) {
    // Step 8: refuse to overwrite an existing design silently.
    throw new Error(
      'the destination already holds an authored spec tree; pass replaceExisting to move it aside and import over it',
    );
  }
  // Step 8 (stage): allocate a staging directory beside the destination.
  const stagingDir = createStagingDir(destDir);
  let extraction: TreeExtractionResult;
  // Step 9: extract into staging. A rejected, corrupt, or oversized archive
  // fails HERE, leaving the destination untouched.
  try {
    // Step 10: extract the archive into the staging directory.
    extraction = extractTreeArchive(archive, stagingDir, options.refuseExecutableEntries);
  } catch (err) {
    // Step 17 (cleanupAndRethrow): discard staging, then re-raise — a failed
    // import leaves neither a half-written tree nor litter.
    discardStagingDir(stagingDir);
    // Step 18: re-raise the extraction failure to the caller.
    throw err;
  }
  // Step 11: an importer who may not approve the destination carries in no
  // approval: the staged roots' records are left out before anything moves.
  const approvalsDropped = options.dropApprovals === true ? dropStagedApprovals(stagingDir, extraction.roots) : [];
  // Step 12: swap the staged tree into place, moving any previous tree aside.
  const backupPath = commitStagedTree(stagingDir, destDir, extraction.roots, occupied);
  // Step 13: remove the now-empty staging directory (best effort).
  discardStagingDir(stagingDir);
  // Step 14: drop the spec repository's cached index — this tree arrived as a
  // directory swap, bypassing every save path the cache observes.
  invalidateSpecCache();
  // Step 15: assemble the import result.
  const result: TreeImportResult = {
    destDir,
    projectName: extraction.manifest.projectName,
    roots: extraction.roots,
    fileCount: extraction.writtenPaths.length,
    replaced: occupied,
  };
  if (backupPath) result.backupPath = backupPath;
  if (extraction.manifest.stateId) result.stateId = extraction.manifest.stateId;
  if (approvalsDropped.length > 0) result.approvalsDropped = approvalsDropped;
  // Step 16: return what was written and where the backup went.
  return result;
}

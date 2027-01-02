import * as path from 'path';
import type { TreeRootSource } from '@wairon/sdk';
import { aiPathsAt } from '../config/paths.js';
import { getProjectRoot, pathExists } from '../utils/fs.js';
import { loadSystemSpec, inspectChainedRoots } from './specs.js';
import { computeStateId } from './statehash.js';
import { buildTreeArchive } from './treetransfer.js';
import { CommitFailure } from './commit-failure.js';
import { commitStagedSpecTree, discardStagedSpecTree, stageSpecTree } from './staged-tree.js';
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
  // roots to pack, the contained parts to pack with them, and the mounts that
  // cannot be (escaping, missing, cyclic, too deep).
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
  // Then each contained part, marked part: a project's parts are its own
  // subsystems, so leaving one out would lose design. (The inspection lists
  // only part folders that hold a .wai.)
  for (const rel of inspection.parts) {
    roots.push({ relativePath: rel, waiDir: aiPathsAt(path.resolve(root, rel)).root(), part: true });
  }
  // A root keeping its specs outside its .wai is refused whatever allowPartial says: the archive
  // holds .wai alone, so it would hold none of that root's specs.
  const specsOutside = roots
    .map((r) => {
      const dir = path.resolve(root, r.relativePath);
      const paths = aiPathsAt(dir);
      const rel = path.relative(paths.root(), paths.specsDir());
      const inside = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
      return inside ? null : `${r.relativePath === '.' ? 'this project' : r.relativePath} keeps its specs in ${path.relative(dir, paths.specsDir()).split(path.sep).join('/') || '.'}`;
    })
    .filter((s): s is string => s !== null);
  if (specsOutside.length > 0) {
    throw new Error(
      `cannot export the spec tree: ${specsOutside.join('; ')} (paths.specsDir), outside .wai, and a tree archive holds only .wai — `
        + 'a checkpoint, a stage version or a clone of it would restore none of those specs. Move the specs inside .wai first.',
    );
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
  if (built.manifest.parts && built.manifest.parts.length > 0) result.parts = built.manifest.parts;
  // Step 9: return the archive and its provenance.
  return result;
}

/**
 * Import a .waitree archive into a project root: stage it (inspect, refuse an
 * incompatible archive or — per root — authored design the caller did not ask
 * to replace, extract into staging), then commit it all or nothing within the
 * process. A failed commit is undone, the staged copy discarded best effort,
 * and the CommitFailure re-raised with its cause unchanged — the staging
 * directory added to its leftovers when the discard could not remove it.
 */
export function importSpecTree(archive: Uint8Array, options: TreeImportOptions): TreeImportResult {
  // Step 1: stage the archive; a refusal or failed extraction leaves the destination untouched.
  const staged = stageSpecTree(archive, options);
  // Step 2: a failed commit leaves the staged copy to discard.
  try {
    // Step 3: commit the staged tree, all or nothing within the process.
    const result = commitStagedSpecTree(staged);
    // Step 4: return what was written and where the backup went.
    return result;
  } catch (failure) {
    // Step 5 (discardStaged): discard the staged tree, best effort.
    const gone = discardStagedSpecTree(staged);
    // Step 6: re-raise, naming a staging directory the discard could not remove.
    if (!gone && failure instanceof CommitFailure) {
      throw new CommitFailure(failure.cause, [...failure.leftovers, staged.stagingDir]);
    }
    throw failure;
  }
}

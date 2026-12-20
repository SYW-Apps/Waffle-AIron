import * as path from 'path';
import { getProjectRoot, pathExists } from '../utils/fs.js';
import { invalidateSpecCache } from './specs.js';
import {
  buildTreeArchive,
  commitStagedTree,
  commitStagedDesign as commitDesignSet,
  restoreDesign,
  designDigest as digestDesignSet,
  createStagingDir,
  discardStagingDir,
  adoptStagedProjectId,
  dropStagedApprovals,
  dropStagedPartInputs,
  extractTreeArchive,
  hasAuthoredSpecs,
  hasSpecTree,
  inspectTreeArchive,
} from './treetransfer.js';
import type { TreeImportOptions, TreeImportResult } from './treetransfer.js';

// ---------------------------------------------------------------------------
// Staged spec tree — the two halves of an import (tree_transfer_orchestrator:
// stageSpecTree, commitStagedSpecTree, discardStagedSpecTree, addStagedPart),
// callable on their own for a caller (a clone) that changes the staged copy
// before it lands. importSpecTree composes them in tree-transfer-orchestrator.ts;
// the directory moves live in treetransfer.ts (tree_archive_adapter).
// ---------------------------------------------------------------------------

/**
 * A spec tree extracted into a staging directory inside its destination and
 * not yet swapped into place. Discarding it leaves the destination as it was.
 */
export interface StagedSpecTree {
  /** The staging directory holding the extracted roots, laid out as a project root. */
  stagingDir: string;
  /** The project root the commit swaps the tree into. */
  destDir: string;
  /** The project name the archive's envelope declares. */
  projectName: string;
  /** The project-relative roots extracted, '.' first, contained parts included. */
  roots: string[];
  /** The number of files extracted. */
  fileCount: number;
  /** Whether any taking-part root's destination already holds a spec tree (set aside by the commit, per root). */
  replacing: boolean;
  /** The content state the archive's envelope stamps. */
  stateId: string | null;
  /** The roots whose approval records were left out of staging. */
  approvalsDropped: string[];
  /** The id the archive's top project answered to before options.projectId replaced it; absent when none was. */
  renamedFrom?: string;
  /** The roots that are contained parts, from the envelope's parts. */
  parts: string[];
}

/**
 * The first half of an import: inspect, refuse an incompatible archive or —
 * per root — a destination holding authored design the caller did not ask to
 * replace, then extract into a staging directory inside the destination. The
 * live tree is untouched.
 */
export function stageSpecTree(archive: Uint8Array, options: TreeImportOptions): StagedSpecTree {
  // Step 1: read what the archive declares BEFORE anything touches disk.
  const info = inspectTreeArchive(archive);
  // Step 2: is the archive incompatible with this wairon?
  if (!info.compatible) {
    // Step 3: refuse an archive this wairon cannot faithfully read.
    throw new Error('incompatible .waitree archive (format or minimum wairon version)');
  }
  // Step 4: resolve the destination project root.
  const destDir = path.resolve(options.destDir ?? getProjectRoot());
  // Steps 5-7: judge every root the archive carries .wai files for; a root the
  // manifest lists with none takes no part, exactly as the commit skips it.
  const { replacing, authored } = judgeRoots(destDir, info.rootsWithFiles);
  // Step 8: authored design the caller did not ask to replace?
  if (authored.length > 0 && options.replaceExisting !== true) {
    // Step 9: refuse, naming each root.
    throw new Error(
      `the destination already holds an authored spec tree at these roots: ${authored.join(', ')}; ` +
        'pass replaceExisting to move them aside and import over them',
    );
  }
  // Step 10 (stage): allocate a staging directory inside the destination.
  const stagingDir = createStagingDir(destDir);
  // Steps 11-13: extract and drop approvals under the stage's own cleanup.
  const { extraction, approvalsDropped, renamedFrom } = extractStaged(archive, stagingDir, options);
  // Step 14: assemble the staged tree.
  const staged: StagedSpecTree = {
    stagingDir,
    destDir,
    projectName: extraction.manifest.projectName,
    roots: extraction.roots,
    fileCount: extraction.writtenPaths.length,
    replacing,
    stateId: extraction.manifest.stateId ?? null,
    approvalsDropped,
    parts: extraction.manifest.parts ?? [],
  };
  if (renamedFrom !== undefined) staged.renamedFrom = renamedFrom;
  // Step 15: return the staged tree.
  return staged;
}

/** Steps 5-7: whether any root's destination holds a tree, and the roots holding authored design. */
function judgeRoots(destDir: string, roots: string[]): { replacing: boolean; authored: string[] } {
  let replacing = false;
  const authored: string[] = [];
  for (const rootRel of roots) {
    const rootDir = path.join(destDir, rootRel === '.' ? '' : rootRel);
    // Step 6: does this root's destination hold a spec tree?
    if (hasSpecTree(rootDir)) replacing = true;
    // Step 7: does it hold AUTHORED design?
    if (hasAuthoredSpecs(rootDir)) authored.push(rootRel);
  }
  return { replacing, authored };
}

/**
 * What a failed stage records on its failure beside the message naming the
 * staging directory it left behind: the directory and the exact text appended,
 * so a caller that later removes that directory (a clone removing the
 * destination it created) can take the name back out.
 */
interface StagingLeftNote {
  stagingLeftBehind?: string;
  stagingLeftNote?: string;
}

/** The roots, in order, whose staged copy holds a .wai: the ones the commit moves in. */
function stagedRootsOf(stagingDir: string, roots: string[]): string[] {
  return roots.filter((rootRel) => pathExists(path.join(stagingDir, rootRel === '.' ? '' : rootRel, '.wai')));
}

/** Steps 11-13 and 16-17: extract into staging and drop approvals; a failure removes staging and re-raises. */
function extractStaged(archive: Uint8Array, stagingDir: string, options: TreeImportOptions) {
  try {
    // Step 12: extract the archive into the staging directory.
    const extraction = extractTreeArchive(archive, stagingDir, options.refuseExecutableEntries);
    // Step 13: leave the staged roots' approval records out when asked.
    const approvalsDropped = options.dropApprovals === true ? dropStagedApprovals(stagingDir, extraction.roots) : [];
    // Step 14: give the top project the caller's id; its approval record is then left out too.
    let renamedFrom: string | undefined;
    if (options.projectId !== undefined) {
      const adoption = adoptStagedProjectId(stagingDir, options.projectId);
      renamedFrom = adoption.renamedFrom;
      if (adoption.approvalRemoved && !approvalsDropped.includes('.')) approvalsDropped.push('.');
    }
    return { extraction, approvalsDropped, renamedFrom };
  } catch (err) {
    // Step 16 (cleanupAndRethrow): discard the staging directory, best effort.
    const gone = discardStagingDir(stagingDir);
    // Step 17: re-raise the original failure, naming a staging directory left behind.
    if (!gone && err instanceof Error) {
      const note = ` (staging directory left behind: ${stagingDir})`;
      err.message += note;
      Object.assign(err, { stagingLeftBehind: stagingDir, stagingLeftNote: note } satisfies StagingLeftNote);
    }
    throw err;
  }
}

/**
 * The second half of an import, all or nothing within the process: swap the
 * staged tree into place (each existing root tree set aside into one backup),
 * drop the cached spec index, and answer what was written. A failed commit has
 * already been undone; its CommitFailure passes through unchanged.
 */
export function commitStagedSpecTree(staged: StagedSpecTree): TreeImportResult {
  let backupPath: string;
  // The roots the commit moves in: the staged roots that hold a staged .wai.
  const moved = stagedRootsOf(staged.stagingDir, staged.roots);
  // Step 1: a failed commit still drops the cached spec index.
  try {
    // Step 2: swap the staged tree into place.
    backupPath = commitStagedTree(staged.stagingDir, staged.destDir, staged.roots);
  } catch (failure) {
    // Step 7 (invalidateAfterFailure): the undo moved trees on disk.
    invalidateSpecCache();
    // Step 8: re-raise the CommitFailure unchanged.
    throw failure;
  }
  // Step 3: remove the now-empty staging directory (best effort); answers whether it is gone.
  const gone = discardStagingDir(staged.stagingDir);
  // Step 4: drop the cached index — the tree arrived as a directory swap.
  invalidateSpecCache();
  // Step 5: assemble the import result.
  const result = importResultOf(staged, moved, backupPath, gone ? undefined : staged.stagingDir);
  // Step 6: return what was written and where the backup went.
  return result;
}

/** Step 5: the TreeImportResult of a committed staged tree: only the roots it moved in, and a staging directory left behind. */
function importResultOf(staged: StagedSpecTree, moved: string[], backupPath: string, stagingLeftBehind: string | undefined): TreeImportResult {
  const result: TreeImportResult = {
    destDir: staged.destDir,
    projectName: staged.projectName,
    roots: moved,
    fileCount: staged.fileCount,
    replaced: staged.replacing,
  };
  if (backupPath) result.backupPath = backupPath;
  if (staged.stateId) result.stateId = staged.stateId;
  if (staged.approvalsDropped.length > 0) result.approvalsDropped = staged.approvalsDropped;
  if (staged.renamedFrom !== undefined) result.renamedFrom = staged.renamedFrom;
  if (staged.parts.length > 0) result.parts = staged.parts;
  if (stagingLeftBehind !== undefined) result.stagingLeftBehind = stagingLeftBehind;
  return result;
}

/**
 * The second half of a reset, in place of commitStagedSpecTree: swap only the
 * design set of the staged tree's own root ('.') and its contained parts into
 * the destination, all or nothing within the process; every other file of the
 * destination's .wai, and every chained project root the staged copy carries,
 * is left as it is. Success or failure it drops the cached spec index; on
 * success it removes the staging directory and answers what was written and
 * where the backup went (restoreStagedDesign undoes it). A failed swap has been
 * undone before its CommitFailure is raised unchanged.
 */
export function commitStagedDesign(staged: StagedSpecTree): TreeImportResult {
  // The roots swapped: the own root and each staged part; a chained project root is never named.
  const roots = ['.', ...staged.parts.filter((p) => p !== '.')];
  let backupPath: string;
  // Step 1: a failed swap still drops the cached spec index.
  try {
    // Step 2: swap the design set of '.' and of each staged part into place, all or nothing.
    backupPath = commitDesignSet(staged.stagingDir, staged.destDir, roots);
  } catch (failure) {
    // Step 6 (invalidateAfterFailure): the failed swap's undo moved files on disk.
    invalidateSpecCache();
    // Step 7: re-raise the CommitFailure unchanged.
    throw failure;
  }
  // Step 3: remove the staging directory with what is left in it (best effort).
  const gone = discardStagingDir(staged.stagingDir);
  // Step 4: drop the cached index — the design arrived by moves.
  invalidateSpecCache();
  // Step 5: what was written, where the backup went, and a staging directory left behind.
  return importResultOf(staged, roots, backupPath, gone ? undefined : staged.stagingDir);
}

/**
 * Undo a design set commitStagedDesign swapped in, from the backup it
 * answered: best effort and never raising; drops the cached spec index;
 * answers each path it could not put back.
 */
export function restoreStagedDesign(staged: StagedSpecTree, committed: TreeImportResult): string[] {
  // Step 1: put the set-aside design set of '.' and each part back from the backup, best effort.
  const leftovers = committed.backupPath ? restoreDesign(staged.destDir, committed.backupPath, committed.roots) : [];
  // Step 2: drop the cached index — files moved on disk.
  invalidateSpecCache();
  // Step 3: every path that could not be put back.
  return leftovers;
}

/**
 * The digest of the bound project's design set as a reset replaces it (its
 * own root and its contained parts, never a chained project root).
 */
export function designDigest(): string {
  // Step 1: digest the bound root's design set.
  const digest = digestDesignSet(getProjectRoot());
  // Step 2: answer it.
  return digest;
}

/**
 * Abandon a staged tree: remove its staging directory, leaving every tree at
 * the destination as it was. Never raises; answers whether the staging
 * directory is gone.
 */
export function discardStagedSpecTree(staged: StagedSpecTree): boolean {
  // Step 1: remove the staging directory (the adapter never raises).
  const gone = discardStagingDir(staged.stagingDir);
  // Step 2: answer whether it is gone.
  return gone;
}

/**
 * Bring a part the archive did not carry into a staged tree: refuse a
 * destination folder holding authored design, pack the folder's .wai with the
 * export's own file selection, extract it into staging at relativePath, leave
 * its approval record and its non-contained build inputs out, and answer the
 * staged tree with the part added. The source folder is only read.
 */
export function addStagedPart(staged: StagedSpecTree, fromDir: string, relativePath: string): StagedSpecTree {
  // Step 1: resolve relativePath inside the staging directory; refuse an escape.
  const rel = stagedRelativePath(staged.stagingDir, relativePath);
  // Step 2: does the part's destination folder hold authored design?
  const authored = hasAuthoredSpecs(path.join(staged.destDir, rel));
  // Step 3: is it occupied by a design?
  if (authored) {
    // Step 4: refuse, naming the path.
    throw new Error(`the destination already holds an authored spec tree where the part would land (${rel})`);
  }
  // Step 5: pack the folder's .wai with the export's own file selection.
  const built = buildTreeArchive(
    [{ relativePath: rel, waiDir: path.join(path.resolve(fromDir), '.wai'), part: true }],
    staged.projectName,
  );
  // Step 6: extract it into the staging directory, where it lands at rel.
  extractTreeArchive(built.archive, staged.stagingDir);
  // Step 7: leave its approval record out.
  dropStagedApprovals(staged.stagingDir, [rel]);
  // Step 8: drop the build inputs it kept as a non-contained part.
  dropStagedPartInputs(staged.stagingDir, rel);
  // Step 9: answer the staged tree with the part added.
  return {
    ...staged,
    roots: [...staged.roots, rel],
    parts: [...staged.parts, rel],
    fileCount: staged.fileCount + built.fileCount,
  };
}

/** Step 1: relativePath as a POSIX project-relative path inside the staging directory; throws on an escape. */
function stagedRelativePath(stagingDir: string, relativePath: string): string {
  const base = path.resolve(stagingDir);
  const rel = path.relative(base, path.resolve(base, relativePath));
  if (path.isAbsolute(relativePath) || rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`refused: the part path "${relativePath}" escapes the staging directory`);
  }
  return rel.split(path.sep).join('/');
}

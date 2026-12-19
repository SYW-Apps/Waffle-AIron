import { files } from '../io/index.js';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import * as sdkPortal from '@wairon/sdk';
import type {
  PackExtractionLimits,
  TreeArchiveInfo,
  TreeBuildResult,
  TreeExtractionResult,
  TreeRootSource,
} from '@wairon/sdk';
import * as YAML from 'yaml';
import { effectiveProjectId } from '../models/project.js';
import { aiPathsAt } from '../config/paths.js';
import { pathExists, listFilesRecursive } from '../utils/fs.js';
import type { ChainedRootSkipReason } from './specs.js';
import { CommitFailure } from './commit-failure.js';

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
  /** Replace authored design at the destination of any root the archive restores (each backed up first). Absent = REFUSE. */
  replaceExisting?: boolean;
  /** Apply the portable-path guard — set by every surface accepting an archive over the wire. */
  refuseExecutableEntries?: boolean;
  /** Project root to import into; defaults to the currently bound project root. */
  destDir?: string;
  /** Leave every approval record (`.wai/lock.json`) the archive carries out of the
   *  imported tree — set when the importer may not approve the destination. */
  dropApprovals?: boolean;
  /** The id the imported top project must answer to: its configuration is given this as its declared id (the id it replaces is reported as renamedFrom, and its approval record is left out). Absent = the archive's own id stands. */
  projectId?: string;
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
  /** Every packed root's project-relative directory, '.' first, contained parts included. */
  roots: string[];
  fileCount: number;
  stateId?: string;
  /** Mounts left out of the archive — always [] unless allowPartial let a partial export through. */
  skipped: SkippedTreeMount[];
  /** The packed roots that are contained parts; absent when the tree has none. */
  parts?: string[];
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
  /** The id the archive's top project answered to, replaced by options.projectId; absent when none was. */
  renamedFrom?: string;
  /** The restored roots that are contained parts; absent when the archive carried none. */
  parts?: string[];
  /** The staging directory a successful commit could not remove; absent when it was removed. */
  stagingLeftBehind?: string;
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
 * Swap a fully extracted staging tree into place, all or nothing within the
 * process. Only roots the staged copy holds a .wai for take part; any other is
 * skipped and its destination left as it is. Every taking-part root whose
 * destination holds a tree has it set aside into one
 * timestamped backup inside the destination (.wai-backups/<ts>/), then each
 * staged root's .wai is moved into position. A failed move undoes what was done
 * (undoMoves) and raises a CommitFailure carrying the original failure and
 * every path the undo could not restore. Returns the backup directory path, or
 * '' when nothing was set aside.
 */
export function commitStagedTree(stagingDir: string, destDir: string, roots: string[]): string {
  // Step 1: derive the backup path; start the three records. Nothing has moved yet.
  const root = path.resolve(destDir);
  const backupDir = path.join(root, BACKUP_DIR, timestampSlug());
  const setAside: string[] = [];
  const committed: string[] = [];
  const created: string[] = [];
  // Step 2: every move below is undone if a later one fails.
  // Only a root the staged copy holds a .wai for takes part: one the archive
  // lists without (its .wai held only machine-local or derived files) has
  // nothing to commit, and its destination is left as it is.
  const taking = stagedRootsOf(stagingDir, roots);
  try {
    // Steps 3-6: first set aside every existing tree, decided per root.
    for (const rootRel of taking) setAsideRoot(root, backupDir, rootRel, created, setAside);
    // Steps 7-10: then move each staged root into place, its set-aside stage store copied in.
    for (const rootRel of taking) {
      moveStagedRoot(stagingDir, root, rootRel, created, committed);
      if (setAside.includes(rootRel)) keepStageStore(backupDir, root, rootRel);
    }
    // Step 11: every root is in place.
  } catch (cause) {
    // Step 13 (rollback): undo what was done, best effort, never raising.
    const leftovers = undoMoves(root, backupDir, committed, setAside, created);
    // Step 14: raise the CommitFailure — the original failure as its cause.
    throw new CommitFailure(cause, leftovers);
  }
  // Step 12: the backup directory path, or '' when nothing was set aside.
  return setAside.length > 0 ? backupDir : '';
}

/** The roots, in order, whose staged copy holds a .wai: the ones a commit moves in. */
function stagedRootsOf(stagingDir: string, roots: string[]): string[] {
  return roots.filter((rootRel) => files.exists(path.join(stagingDir, relativeOf(rootRel), '.wai')));
}

/** Steps 4-6 for one root: move its existing tree (.wai or a legacy .wairon) into the backup. */
function setAsideRoot(root: string, backupDir: string, rootRel: string, created: string[], setAside: string[]): void {
  const rootDir = path.join(root, relativeOf(rootRel));
  for (const name of SPEC_DIR_NAMES) {
    const live = path.join(rootDir, name);
    // Step 4: does this root's destination hold a tree?
    if (!files.exists(live)) continue;
    // Step 5: make the backup folder for this root's relative path, recording what it creates.
    const backupRootDir = path.join(backupDir, relativeOf(rootRel));
    ensureDirRecording(backupRootDir, created);
    // Step 6: move the existing tree into the backup, in its original shape.
    files.rename(live, path.join(backupRootDir, name));
    if (!setAside.includes(rootRel)) setAside.push(rootRel);
  }
}

/** Steps 8-9 for one root: make the target's parent and move the staged .wai into position. */
function moveStagedRoot(stagingDir: string, root: string, rootRel: string, created: string[], committed: string[]): void {
  const staged = path.join(stagingDir, relativeOf(rootRel), '.wai');
  const target = path.join(root, relativeOf(rootRel), '.wai');
  // Step 8: make sure the target's parent exists, recording only the folders created here.
  ensureDirRecording(path.dirname(target), created);
  // Step 9: move the staged root into position and record it as committed.
  files.rename(staged, target);
  committed.push(rootRel);
}

/**
 * Step 10 for one root that was set aside: when its backup holds a
 * .wai/stages/ folder, copy it into the .wai now in place. A stage store is
 * the project's own, never a design's, and no archive carries one. A copy, not
 * a move: the backup keeps its own, so an undo that removes the committed
 * root loses no version.
 */
function keepStageStore(backupDir: string, root: string, rootRel: string): void {
  const kept = path.join(backupDir, relativeOf(rootRel), '.wai', 'stages');
  if (!files.exists(kept)) return;
  files.copy(kept, path.join(root, relativeOf(rootRel), '.wai', 'stages'), { recursive: true });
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
    const record = path.join(stagingDir, relativeOf(rootRel), '.wai', 'lock.json');
    // Step 1: does the staged root hold a lock.json?
    if (!files.exists(record)) continue;
    // Step 2: remove it and collect the root.
    files.removeFileIfPresent(record);
    dropped.push(rootRel);
  }
  // Step 3: the roots whose approval record was removed.
  return dropped;
}

/**
 * Remove the build inputs a non-contained part kept for itself from its staged
 * copy: its .wai/inputs.lock.yaml (the pinned parent) and its .wai/externals/
 * folder (the parent excerpt). Answers whether anything was removed.
 */
export function dropStagedPartInputs(stagingDir: string, relativePath: string): boolean {
  // Step 1: resolve relativePath inside the staging directory; refuse an escape.
  const partWai = path.join(resolveInside(stagingDir, relativePath), '.wai');
  const inputsLock = path.join(partWai, 'inputs.lock.yaml');
  const externals = path.join(partWai, 'externals');
  const had = pathExists(inputsLock) || pathExists(externals);
  // Step 2: remove the part's inputs.lock.yaml when present.
  files.removeFileIfPresent(inputsLock);
  // Step 3: remove the part's externals/ folder when present.
  files.remove(externals);
  // Step 4: whether either was removed.
  return had;
}

/** What adopting a project id into a staged top root did. */
export interface StagedIdAdoption {
  /** The effective id the staged configuration answered to before; absent when it already was projectId. */
  renamedFrom?: string;
  /** Whether the top root's .wai/lock.json was removed because the id changed. */
  approvalRemoved: boolean;
}

/**
 * Give the staged top root's project configuration `projectId` as its declared
 * id, so the tree lands under the id of the project it replaces. Writes nothing
 * when the effective id already is projectId; otherwise sets the declared id
 * (every other setting and previousIds as written) and removes the top root's
 * lock.json, which approved the design under another identity.
 */
export function adoptStagedProjectId(stagingDir: string, projectId: string): StagedIdAdoption {
  // Steps 1-3: probe the configuration; refuse when the top root has none.
  const configPath = path.join(stagingDir, '.wai', 'project.yaml');
  if (!files.exists(configPath)) throw new Error("the archive's top root has no .wai/project.yaml");
  // Step 4: read it; a configuration that does not parse is refused, naming the file.
  const text = files.readText(configPath);
  const doc = YAML.parseDocument(text, { customTags: ['timestamp'] });
  if (doc.errors.length > 0) {
    throw new Error(`the archive's .wai/project.yaml does not parse: ${doc.errors[0].message.split('\n')[0]}`);
  }
  const parsed = (doc.toJS({ maxAliasCount: -1 }) ?? {}) as { id?: unknown; name?: unknown };
  const current = effectiveProjectId({
    ...(typeof parsed.id === 'string' ? { id: parsed.id } : {}),
    name: typeof parsed.name === 'string' ? parsed.name : '',
  });
  // Step 5/10: equal — nothing written, the approval stands.
  if (current === projectId) return { approvalRemoved: false };
  // Step 6: declare projectId as the id, the rest of the text as written.
  files.writeText(configPath, withDeclaredId(text, doc, projectId));
  // Steps 7-8: remove the approval record the old identity earned.
  const record = path.join(stagingDir, '.wai', 'lock.json');
  const approvalRemoved = files.exists(record);
  files.removeFileIfPresent(record);
  // Step 9: what was replaced.
  return { ...(current !== null ? { renamedFrom: current } : {}), approvalRemoved };
}

/** A top-level block-style `id:` line: the key at column 0, a one-line value, an optional trailing comment. */
const TOP_LEVEL_ID_LINE = /^id:([ \t]+)[^#\r\n]*?([ \t]+#.*)?$/;

/** A line that may precede the first key: blank, a comment, a directive or the document start. */
const LEADING_LINE = /^(?:[ \t]*(?:#.*)?|%.*|---[ \t]*(?:#.*)?)$/;

/**
 * The configuration text with `projectId` as its declared id and every other
 * byte as written: the value of a top-level `id:` line replaced in place, else
 * `id: <projectId>` inserted as a new top-level line after any leading comments,
 * in the file's own line ending. The result is parsed again and must answer to
 * projectId with every other top-level key unchanged; a shape this edit cannot
 * address (a flow-style root, an id that is no plain top-level line) is refused.
 */
function withDeclaredId(text: string, doc: YAML.Document, projectId: string): string {
  const refuse = (why: string): never => {
    throw new Error(`the archive's .wai/project.yaml cannot declare the id "${projectId}" as an edit of the file: ${why}`);
  };
  const root = doc.contents;
  if (!YAML.isMap(root) || root.flow) refuse('its root is not a block mapping');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(eol);
  const declaresId = (root as YAML.YAMLMap).items.some((pair) => (YAML.isScalar(pair.key) ? pair.key.value : pair.key) === 'id');
  if (declaresId) {
    const at = lines.flatMap((line, i) => (TOP_LEVEL_ID_LINE.test(line) ? [i] : []));
    if (at.length !== 1) refuse('its id is not one plain top-level `id:` line');
    lines[at[0]] = lines[at[0]].replace(TOP_LEVEL_ID_LINE, (_m, gap: string, comment?: string) => `id:${gap}${projectId}${comment ?? ''}`);
  } else {
    let insertAt = 0;
    while (insertAt < lines.length && LEADING_LINE.test(lines[insertAt])) insertAt++;
    // Blank lines just above the first key stay with it; the id goes after the comments.
    while (insertAt > 0 && lines[insertAt - 1].trim() === '') insertAt--;
    lines.splice(insertAt, 0, `id: ${projectId}`);
  }
  const edited = lines.join(eol);
  // Prove it: projectId as the id, every other top-level key as it read before.
  const reread = YAML.parseDocument(edited, { customTags: ['timestamp'] });
  if (reread.errors.length > 0) refuse('the edited text does not parse');
  const before = (doc.toJS({ maxAliasCount: -1 }) ?? {}) as Record<string, unknown>;
  const after = (reread.toJS({ maxAliasCount: -1 }) ?? {}) as Record<string, unknown>;
  const { id: _old, ...restBefore } = before;
  const { id: adopted, ...restAfter } = after;
  if (adopted !== projectId || !isDeepStrictEqual(restBefore, restAfter)) {
    refuse('the edited text does not read back as the same settings with the new id');
  }
  return edited;
}

/** Remove a staging directory and everything under it; never throws. Answers whether it is gone. */
export function discardStagingDir(stagingDir: string): boolean {
  try {
    // Step 1: remove it and everything under it.
    files.remove(stagingDir);
  } catch {
    // Step 3 (left): not removed — the caller names it.
    return false;
  }
  // Step 2: removed.
  return true;
}

/**
 * Remove the folders a failed operation created, deepest first, each only when
 * empty; never raises. Answers the folders it could not remove.
 */
export function removeCreatedFolders(folders: string[]): string[] {
  const left: string[] = [];
  // Step 1: for each folder, deepest first.
  for (const folder of deepestFirst(folders)) {
    try {
      // Step 2: remove it only when empty.
      files.removeEmptyDir(folder);
      // Step 3: removed — go on with the next.
    } catch {
      // Step 4 (unremoved): note it and go on.
      left.push(folder);
    }
  }
  // Step 5: the folders that could not be removed.
  return left;
}

/**
 * Undo a failed commit's moves, every action best effort and never raising:
 * remove each committed root's .wai, move each set-aside tree back, then remove
 * the folders the commit created. Answers what could not be undone.
 */
export function undoMoves(
  destDir: string,
  backupDir: string,
  committedRoots: string[],
  setAsideRoots: string[],
  createdFolders: string[],
): string[] {
  const left: string[] = [];
  // Steps 1-4: for each root moved into place, newest first, remove it.
  for (const rootRel of [...committedRoots].reverse()) {
    const placed = path.join(destDir, relativeOf(rootRel), '.wai');
    try {
      files.remove(placed);
    } catch {
      left.push(placed); // Step 4 (notRemoved)
    }
  }
  // Steps 5-8: for each root set aside, move its tree back from the backup.
  for (const rootRel of setAsideRoots) left.push(...moveBack(destDir, backupDir, rootRel));
  // Step 9: remove the folders the commit created, deepest first, when empty.
  left.push(...removeCreatedFolders(createdFolders));
  // Step 10: everything not undone.
  return left;
}

/** Steps 6-8 for one set-aside root: move each tree it set aside back; answer the paths left in the backup. */
function moveBack(destDir: string, backupDir: string, rootRel: string): string[] {
  const left: string[] = [];
  for (const name of SPEC_DIR_NAMES) {
    const kept = path.join(backupDir, relativeOf(rootRel), name);
    if (!files.exists(kept)) continue;
    try {
      files.rename(kept, path.join(destDir, relativeOf(rootRel), name));
    } catch {
      left.push(kept); // Step 8 (leftInBackup)
    }
  }
  return left;
}

// --- helpers ---------------------------------------------------------------

/** The spec directory names a root can carry: `.wai`, or a legacy `.wairon` set aside by its own name. */
const SPEC_DIR_NAMES = ['.wai', '.wairon'];

/** A root's relative path as a join segment: '' for the top root. */
function relativeOf(rootRel: string): string {
  return rootRel === '.' ? '' : rootRel;
}

/** `relativePath` resolved inside `dir`; throws on an absolute path or one that escapes it. */
function resolveInside(dir: string, relativePath: string): string {
  const base = path.resolve(dir);
  const target = path.resolve(base, relativePath);
  const rel = path.relative(base, target);
  if (path.isAbsolute(relativePath) || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`refused: "${relativePath}" escapes the staging directory`);
  }
  return target;
}

/**
 * Make a folder and its missing ancestors, recording each folder created here
 * in creation order: every missing ancestor is checked before it is created,
 * so only folders this call created are recorded.
 */
function ensureDirRecording(dir: string, created: string[]): void {
  const missing: string[] = [];
  let cursor = path.resolve(dir);
  while (!files.exists(cursor)) {
    missing.unshift(cursor);
    const up = path.dirname(cursor);
    if (up === cursor) break;
    cursor = up;
  }
  if (missing.length === 0) return;
  files.ensureDir(dir);
  created.push(...missing);
}

/** Folders ordered deepest first, so a parent is tried after its children. */
function deepestFirst(folders: string[]): string[] {
  return [...folders].sort((a, b) => b.split(/[\\/]/).length - a.split(/[\\/]/).length);
}

/** A filesystem-safe timestamp for one backup directory. */
function timestampSlug(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

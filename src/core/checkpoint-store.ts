import * as path from 'path';
import { threadId } from 'worker_threads';
import { files } from '../io/index.js';
import { getProjectRoot, placedCheckpointFolder, recordPlaced } from '../utils/fs.js';
import { parseYaml, serializeYaml } from '../utils/yaml.js';
import { WaironError } from '../utils/errors.js';
import { CheckpointSchema, type Checkpoint } from '../models/history.js';

// ---------------------------------------------------------------------------
// Checkpoint Store (checkpoint_store_impl) — src/core/checkpoint-store.ts
//
// The bound project's checkpoints, in its checkpoint folder: a git-less local
// project's .wai/.local/checkpoints/ (machine-local: never committed, never
// packed by the tree export, carried over a tree import like the stage store),
// or, under a hosting server's record placement, the folder it answers for the
// bound root (its record's, outside the tree). A root the placement answers no
// folder for refuses, never falling back to <root>/.wai/.local/checkpoints/.
// One folder per checkpoint, named by it: checkpoint.yaml (a Checkpoint) beside
// one design archive per project it holds. Read-through: every read is a read
// of the files. A write lands in a temporary sibling folder renamed into place
// whole, so a checkpoint whose record is readable always has every archive.
// ---------------------------------------------------------------------------

/** The prefix of a write's temporary folder: never a checkpoint's name (a name starts with a letter or digit). */
const TEMP_PREFIX = '.writing-';
const RECORD = 'checkpoint.yaml';

/** The bound project's checkpoint folder: the one the record placement answers for its root, else <root>/.wai/.local/checkpoints/. */
function checkpointsDir(): string {
  const root = getProjectRoot();
  if (!recordPlaced()) return path.join(root, '.wai', '.local', 'checkpoints');
  const placed = placedCheckpointFolder(root);
  if (placed === null) {
    throw new WaironError(`no checkpoint folder is placed for the project root ${root}: on a hosting server a project's checkpoints live in its record's checkpoint folder, and no hosted record holds this root (never <root>/.wai/.local/checkpoints/)`);
  }
  return placed;
}

/** A checkpoint name or an archive file as one plain path segment: it names a folder or a file in the store. */
function segment(name: string, what: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.endsWith('.')) {
    throw new WaironError(`"${name}" is not a ${what} the checkpoint store can hold`);
  }
  return name;
}

function isAbsent(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Make a folder and each missing folder above it, one makeDir each. */
function makeFolders(dir: string): void {
  const missing: string[] = [];
  for (let at = path.resolve(dir); !files.exists(at); at = path.dirname(at)) {
    missing.unshift(at);
    if (path.dirname(at) === at) break;
  }
  for (const folder of missing) files.makeDir(folder);
}

/** A value without undefined members, as YAML dumps it. */
function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

/** icheckpoint_store — the store dev history calls. */
export const checkpointStore = {
  list(): Checkpoint[] {
    const dir = checkpointsDir();
    // Step 1: list the checkpoint folder (nothing when absent); a write's temporary folder is skipped.
    let names: string[];
    try {
      names = files.list(dir);
    } catch (err) {
      if (isAbsent(err)) return [];
      throw err;
    }
    const found: Checkpoint[] = [];
    // Step 2: for each checkpoint folder.
    for (const name of names.filter((n) => !n.startsWith('.')).sort()) {
      const record = path.join(dir, name, RECORD);
      // Step 3 (read): read its checkpoint.yaml; a folder with none is half removed (remove takes the record first): never listed.
      let text: string;
      try {
        text = files.readText(record);
      } catch (err) {
        if (isAbsent(err)) continue;
        throw err;
      }
      // Step 4: parse each; one that does not parse fails closed, naming its folder.
      let raw: unknown;
      try {
        raw = parseYaml(text, record);
      } catch (err) {
        throw new WaironError(`the checkpoint ${path.join(dir, name)} cannot be read: ${(err as Error).message}`);
      }
      const parsed = CheckpointSchema.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue && issue.path.length > 0 ? ` at ${issue.path.map(String).join('.')}` : '';
        throw new WaironError(`the checkpoint ${path.join(dir, name)} is not a valid checkpoint${where}: ${issue?.message ?? 'unreadable'}`);
      }
      found.push(parsed.data);
    }
    // Newest first, by takenAt (then by name, for one second's ties).
    return found.sort((a, b) => (a.takenAt === b.takenAt ? (a.name < b.name ? 1 : -1) : a.takenAt < b.takenAt ? 1 : -1));
  },

  archive(name: string, file: string): Uint8Array | null {
    const at = path.join(checkpointsDir(), segment(name, 'checkpoint name'), segment(file, 'archive file'));
    // Step 1: is the archive there?
    const present = files.exists(at);
    // Step 2: gone?
    if (!present) {
      // Step 3: answer none.
      return null;
    }
    // Step 4 (read): read its bytes.
    const bytes = files.readBytes(at);
    // Step 5: answer them.
    return new Uint8Array(bytes);
  },

  write(checkpoint: Checkpoint, archives: Uint8Array[]): void {
    const dir = checkpointsDir();
    const name = segment(checkpoint.name, 'checkpoint name');
    const target = path.join(dir, name);
    // Step 1: is a checkpoint of that name there (its folder holds a checkpoint.yaml)?
    const taken = files.exists(path.join(target, RECORD));
    // Step 2: taken?
    if (taken) {
      // Step 3: refuse naming it, writing nothing.
      throw new WaironError(`a checkpoint named "${name}" exists: remove it first, or choose another name`);
    }
    if (archives.length !== checkpoint.projects.length) {
      throw new WaironError(`the checkpoint "${name}" names ${checkpoint.projects.length} project(s) but ${archives.length} archive(s) were given`);
    }
    // Step 4: list the checkpoint folder (nothing when absent): what a cut-short write or remove left.
    let entries: string[];
    try {
      entries = files.list(dir);
    } catch (err) {
      if (!isAbsent(err)) throw err;
      entries = [];
    }
    // Step 5: remove every temporary folder, and the folder of that name (it holds no checkpoint.yaml: half removed).
    // The writer holds the project's tree lock, so no other write is under way.
    for (const entry of entries) {
      if (entry.startsWith(TEMP_PREFIX) || entry === name) files.remove(path.join(dir, entry));
    }
    // Step 6 (temp): make a temporary sibling folder in the checkpoint folder (the folder made first when absent).
    makeFolders(dir);
    const temp = path.join(dir, `${TEMP_PREFIX}${name}-${process.pid}-${threadId}-${Date.now().toString(36)}`);
    files.makeDir(temp);
    try {
      // Step 8: for each archive, in the order of the checkpoint's projects.
      checkpoint.projects.forEach((project, i) => {
        // Step 9 (archive): write it under the file its CheckpointProject names.
        files.writeBytes(path.join(temp, segment(project.archive, 'archive file')), archives[i]);
      });
      // Step 10: write checkpoint.yaml, the record serialized as YAML.
      files.writeText(path.join(temp, RECORD), serializeYaml(plain(CheckpointSchema.parse(checkpoint))));
      // Step 11: rename the temporary folder into place under the checkpoint's name.
      files.rename(temp, target);
    } catch (err) {
      // Step 13 (cleanup): a failed write removes the temporary folder; step 14: it raises.
      try { files.remove(temp); } catch { /* left behind: the list skips it */ }
      throw err;
    }
  },

  remove(name: string): void {
    const folder = path.join(checkpointsDir(), segment(name, 'checkpoint name'));
    // Step 1: remove its checkpoint.yaml first, so a half-removed checkpoint is never listed.
    files.removeFileIfPresent(path.join(folder, RECORD));
    // Step 2: remove its folder and the archives in it (absent is no failure).
    files.remove(folder);
  },
};

/** The checkpoint store's shape (icheckpoint_store). */
export type CheckpointStore = typeof checkpointStore;

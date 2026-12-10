import { files } from '../io/index.js';
import * as path from 'path';

// instance_backup_adapter: a whole copy of the data directory, beside it.

/**
 * iinstance_backup_adapter.copy — copy every file of the data directory,
 * recursively, to `<dataDir>.backup-v<from>-to-v<to>-<UTC timestamp>` beside
 * it, and answer that path. A copy that fails removes what it wrote and
 * refuses with the cause, so no upgrade runs without a complete backup.
 */
export function copyDataDir(dataDir: string, fromMajor: number, toMajor: number): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const target = `${path.resolve(dataDir)}.backup-v${fromMajor}-to-v${toMajor}-${stamp}`;
  try {
    files.copy(dataDir, target, { recursive: true, errorOnExist: true, force: false });
  } catch (e) {
    try {
      files.remove(target);
    } catch {
      /* the cause below is the one to report */
    }
    throw new Error(`could not back up ${dataDir} to ${target}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return target;
}

/**
 * iinstance_backup_adapter.discard — delete the data directory and every
 * `<dataDir>.backup-*` folder beside it, and answer the paths removed. Only the
 * local development server's data directory is ever discarded: the one caller
 * is resetDevDataDir, which refuses a host that is not in development mode.
 */
export function discardDataDir(dataDir: string): string[] {
  const dir = path.resolve(dataDir);
  const parent = path.dirname(dir);
  const name = path.basename(dir);
  // Never a filesystem root: a directory with no name beside it has nothing to be a sibling of.
  if (name === '' || parent === dir) throw new Error(`refusing to discard ${dir}: it is a filesystem root`);
  const removed: string[] = [];
  const targets = [dir];
  if (files.exists(parent)) {
    for (const entry of files.list(parent)) {
      if (entry.startsWith(`${name}.backup-`)) targets.push(path.join(parent, entry));
    }
  }
  for (const target of targets) {
    if (!files.exists(target)) continue;
    files.remove(target);
    removed.push(target);
  }
  return removed;
}

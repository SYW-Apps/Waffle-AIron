import { files } from '../io/index.js';
import * as path from 'path';

// instance_version_store: <dataDir>/version.json, `{ "major": n }`.

/** The version file of a data directory. */
function versionFile(dataDir: string): string {
  return path.join(dataDir, 'version.json');
}

/**
 * iinstance_version_store.read — the recorded major, or null when none is
 * recorded. A file that does not parse, or whose major is not an integer,
 * refuses with its path, so a start never guesses which major wrote the data.
 */
export function readVersion(dataDir: string): number | null {
  const file = versionFile(dataDir);
  if (!files.exists(file)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(files.readText(file));
  } catch (e) {
    throw new Error(`${file} does not parse (${e instanceof Error ? e.message : String(e)}) — it should read { "major": <number> }`);
  }
  const major = (parsed as { major?: unknown } | null)?.major;
  if (typeof major !== 'number' || !Number.isInteger(major)) {
    throw new Error(`${file} does not hold an integer "major" — it should read { "major": <number> }`);
  }
  return major;
}

/** iinstance_version_store.write — record the major: a temporary file beside it, renamed over version.json. */
export function writeVersion(dataDir: string, major: number): void {
  const file = versionFile(dataDir);
  files.ensureDir(dataDir);
  const tmp = `${file}.tmp-${process.pid}`;
  files.writeText(tmp, JSON.stringify({ major }, null, 2) + '\n');
  files.rename(tmp, file);
}

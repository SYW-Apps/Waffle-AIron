import { files } from '../io/index.js';
import * as path from 'path';
import { replaceFile } from '../utils/fs.js';

// ── raw JSON helpers shared by the data-directory migration steps ────────────

export function readRaw<T>(file: string): T | null {
  try {
    return JSON.parse(files.readText(file)) as T;
  } catch {
    return null; // missing or unreadable — that store simply isn't migrated
  }
}

export function writeRaw(file: string, value: unknown): void {
  files.ensureDir(path.dirname(file));
  replaceFile(file, JSON.stringify(value, null, 2) + '\n');
}

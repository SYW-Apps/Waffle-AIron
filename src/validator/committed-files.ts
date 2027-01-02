import { parseLockRecord, type LockRecord } from '../models/lock.js';
import { ProjectConfigSchema, type ProjectConfig } from '../models/project.js';
import { parseYaml } from '../utils/yaml.js';

// ---------------------------------------------------------------------------
// committed_file / first_parent_history — src/validator/committed-files.ts
//
// The pure readings the stage gate and the promotion gate both take of what
// git holds: a .wai file's bytes at a commit (CommittedFile: its text, lock
// record, configuration, declared project id) and a branch's first-parent
// history (FirstParentHistory: its own commits against the lower branches').
// One home for both gates, so they read a committed file and count a
// branch's own history the same way. Every reading answers none (or false)
// for bytes that are not what it reads, never throwing.
// ---------------------------------------------------------------------------

/** committed_file — the bytes of one .wai file as a commit holds it, read from git objects; its readings below take it first. */
export type CommittedFile = Uint8Array;

/** first_parent_history — one branch's first-parent history, newest first; its arithmetic below takes its commits first. */
export interface FirstParentHistory {
  commits: string[];
}

/** CommittedFile.text — the bytes as UTF-8 text. */
export function textOf(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
}

/** CommittedFile.lockRecord — the bytes read as a format-4 lock record (the file named in its problems), or null when they are none. */
export function lockRecordOf(bytes: Uint8Array | null | undefined, file: string): LockRecord | null {
  if (bytes === undefined || bytes === null) return null;
  try {
    return parseLockRecord(textOf(bytes), file);
  } catch {
    return null;
  }
}

/** CommittedFile.config — the bytes read as a project configuration, or null when absent or unreadable. */
export function configOf(bytes: Uint8Array | null | undefined): ProjectConfig | null {
  if (bytes === undefined || bytes === null) return null;
  try {
    const parsed = ProjectConfigSchema.safeParse(parseYaml(textOf(bytes)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** CommittedFile.declaresId — whether the bytes, read as a project.yaml, declare a non-empty project id. */
export function declaresId(bytes: Uint8Array | null | undefined): boolean {
  if (bytes === undefined || bytes === null) return false;
  try {
    const raw = parseYaml(textOf(bytes)) as { id?: unknown } | null;
    return typeof raw?.id === 'string' && raw.id.trim() !== '';
  } catch {
    return false;
  }
}

/** FirstParentHistory.own — the commits of a first-parent history on none of the lower histories, newest first. */
export function ownOf(history: readonly string[], lower: ReadonlyArray<readonly string[]>): string[] {
  const below = new Set<string>();
  for (const fp of lower) for (const c of fp) below.add(c);
  return history.filter((c) => !below.has(c));
}

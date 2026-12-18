import { files } from '../io/index.js';
import * as path from 'path';
import { aiDir, aiDirAt, withLineEndings } from '../utils/fs.js';
import type { StateId } from './statehash.js';
import { LockRecordUnreadableError } from '../utils/errors.js';
// The approver is shared vocabulary, not this store's private shape: a command
// that only wants to RENDER one must not have to reach a Store to do it.
import { lockRatified, type ApproverIdentity, type CodeAnalysis } from '../models/lock.js';
import { releaseDigest, type InputsLock } from '../models/specs.js';
import type { HeldVerdict, ReleaseKey } from '../models/stages.js';
import type { ReviewSummary } from './reviews.js';

// ---------------------------------------------------------------------------
// Lock Registry (sdd_host / sdd_core)
//
// File-backed I/O for a project's commit-scoped lock record (.wai/lock.json).
// The record is proof that the spec tree validated as-complete at one exact
// StateId, AND the approval itself: `specs` carries a digest per spec file, so
// "which specs did the human sign off, and which have moved since?" is answered
// from a committed file rather than from anything machine-local. This module
// never validates — it only reads/writes the record. Resolves the path through
// aiDir(), so it targets whichever project is bound in the current
// (request-scoped) context.
// ---------------------------------------------------------------------------

/**
 * lock_upgrade — provenance on a lock record `wairon upgrade` rewrote from an
 * earlier wairon major's format instead of a human re-approving it: who
 * approved and when stay the human's. Carried (the current identity written)
 * only when the upgrade proved the approved design and policy unchanged;
 * otherwise the old identity is kept, so the record reads stale until one
 * `wairon lock`.
 */
export interface LockUpgrade {
  /** ISO-8601 time the upgrade rewrote the record. */
  at: string;
  /** The wairon version that ran the upgrade; absent on a record an earlier build rewrote. */
  by?: string;
  /** The record format it was rewritten from (2 or 3 for a wairon 6 record). */
  fromFormat: number;
  /** What the upgrade compared: `specs`, and the parts it matched (or, for a record not carried, what did not). */
  compared: string[];
  /** Whether the approval was carried: true writes the current identity and its parts. */
  carried: boolean;
}

export interface LockRecord {
  /**
   * The approval identity this lock certifies (algorithm `sha256+design+policy`),
   * captured BEFORE the as-complete validation ran and confirmed unchanged
   * immediately before the record was written.
   */
  stateId: StateId;
  /** ISO-8601 lock timestamp. */
  lockedAt: string;
  /** The principal that authorized the lock (never a raw credential). */
  lockedBy: ApproverIdentity;
  /** wairon version that took the lock. Informational only: the release is no input of the approval. */
  validatorVersion: string;
  /**
   * The DESIGN half of the as-complete validation captured at lock time
   * (ValidationResult.designOnly); the code half is counted under `code`.
   */
  validationResult: { valid: boolean; errors: number; warnings: number; notices?: number };
  /** Always 'ready'. The lock IS the human gate; there is no second state. */
  status: 'ready';
  /**
   * THE APPROVAL: spec path (relative to the project root, POSIX separators; a
   * part's under `members/<alias>/<path inside the part>`) → sha256 of that
   * spec's design view in canonical form when approved. Sorted on write, so a
   * re-lock shows one changed line per spec actually re-approved.
   */
  specs: Record<string, string>;
  /** The record format: 4. Any other is refused by the lock store. */
  format: number;
  /**
   * The digest of each half of the certified approval identity (StateId.parts):
   * design, rules, composition, network (when declared) and selections. Lets a
   * later check name the part that moved. Empty on a record `wairon upgrade`
   * could not carry.
   */
  parts: Record<string, string>;
  /** Present when `wairon upgrade` rewrote this record from an earlier wairon major's format. */
  upgraded?: LockUpgrade;
  /**
   * The code-conformance results of the lock-time run with the analyzer that
   * produced them — BESIDE the approval, never part of what it certifies.
   */
  code?: CodeAnalysis;
  /**
   * The project's effective id when this lock was taken (a defaulted one
   * included). Validate reports PROJECT_ID_CHANGED when project.yaml later
   * resolves to a different id.
   */
  projectId?: string;
  /**
   * The agent that RAN the lock on the approver's behalf (its own label,
   * self-declared), when an agent ran it through sdd_lock.
   */
  lockedVia?: string;
  /**
   * The agent review the lock carried, when the settings required one: its
   * summary without the report (neither the report nor the per-spec digests is
   * committed here). A record written before this carried the digests too; it
   * reads back the same, the extra key ignored.
   */
  review?: ReviewSummary;
  /** For git-backed projects: the pushed commit the PR is at. */
  commitSha?: string;
  /** For git-backed projects: the compare/PR URL a human opens to merge. */
  compareUrl?: string;
}

/**
 * lock_record.releaseKey — the release key this record and these inputs carry:
 * the record's stateId (algorithm and digest as one string) and the inputs'
 * release digest (that of an empty inputs lock when there is none). Members are
 * left out until families record them. Pure.
 */
export function releaseKey(record: Pick<LockRecord, 'stateId'>, inputs?: InputsLock): ReleaseKey {
  return {
    stateId: `${record.stateId.algorithm}:${record.stateId.digest}`,
    inputs: releaseDigest(inputs ?? { externals: {}, packs: {} }),
  };
}

/** The one part of a lock's `parts` that is not policy: the design, judged spec by spec. */
const DESIGN_PART = 'design';

/**
 * lock_record.heldBy — whether this record holds at the commit, judged from
 * what was read there: every key of `specs` has a digest equal to the
 * record's or is in `unchanged`, no own spec exists that the record does not
 * name, and every policy part of `parts` equals the one computed or is in
 * `policyUnchanged` (the digest-drift allowance: a newer build reading a key
 * an older one ignored never un-releases a version). A key or part that only
 * the allowance holds (its digest was computed and differs, its bytes or parsed
 * fields did not change) is named in `allowed`; each one that fails is named in
 * `problems`. Carries releaseKey(inputs) and the record's ratification. Pure.
 */
export function heldBy(
  record: LockRecord,
  commit: string,
  digests: Readonly<Record<string, string>>,
  unchanged: ReadonlySet<string>,
  policy: Readonly<Record<string, string>>,
  policyUnchanged: ReadonlySet<string>,
  inputs?: InputsLock,
): HeldVerdict {
  const problems: string[] = [];
  const allowed: string[] = [];
  const present = (key: string): boolean => Object.prototype.hasOwnProperty.call(digests, key) || unchanged.has(key);
  // Every spec the record approved: equal, allowed by unchanged bytes, changed or removed.
  for (const [key, approved] of Object.entries(record.specs)) {
    if (Object.prototype.hasOwnProperty.call(digests, key)) {
      if (digests[key] === approved) continue;
      if (unchanged.has(key)) allowed.push(key);
      else problems.push(`the spec ${key} changed since the lock`);
    } else if (!unchanged.has(key)) {
      problems.push(`the spec ${key} is gone since the lock`);
    }
  }
  // Every own spec the commit holds that the record does not name.
  const keys = new Set([...Object.keys(digests), ...unchanged]);
  for (const key of [...keys].sort()) {
    if (present(key) && !Object.prototype.hasOwnProperty.call(record.specs, key)) problems.push(`the spec ${key} was added since the lock`);
  }
  // Every policy part: the record's, and any the commit now has that the record lacks.
  const approvedParts = Object.entries(record.parts).filter(([part]) => part !== DESIGN_PART);
  for (const [part, approved] of approvedParts) {
    if (Object.prototype.hasOwnProperty.call(policy, part)) {
      if (policy[part] === approved) continue;
      if (policyUnchanged.has(part)) allowed.push(part);
      else problems.push(`the policy part ${part} moved since the lock`);
    } else if (!policyUnchanged.has(part)) {
      problems.push(`the policy part ${part} cannot be read at the commit`);
    }
  }
  for (const part of Object.keys(policy)) {
    if (part !== DESIGN_PART && !Object.prototype.hasOwnProperty.call(record.parts, part)) problems.push(`the policy part ${part} was added since the lock`);
  }
  return {
    holds: problems.length === 0,
    commit,
    key: releaseKey(record, inputs),
    ratified: lockRatified(record),
    allowed,
    problems,
  };
}

function lockPath(): string {
  return aiDir('lock.json');
}

/**
 * Read a possibly-legacy `lockedBy` as an ApproverIdentity. Older records wrote
 * a bare string (`local:someone`, `admin:master`); that says nothing about how
 * the name was established, so it reads back as `legacy` rather than being
 * guessed into a source it may not have had.
 */
export function normalizeApprover(value: unknown): ApproverIdentity {
  if (value && typeof value === 'object' && typeof (value as ApproverIdentity).id === 'string') {
    const v = value as ApproverIdentity;
    const source: ApproverIdentity['source'] =
      v.source === 'git' || v.source === 'hosted' || v.source === 'os' || v.source === 'agent' ? v.source : 'legacy';
    return { id: v.id, ...(v.name ? { name: v.name } : {}), source };
  }
  return { id: typeof value === 'string' && value ? value : 'unknown', source: 'legacy' };
}

/**
 * The lock record format this release reads and writes. A record naming a
 * later one was written by a newer wairon, and an earlier one by an earlier
 * wairon major: neither is read as something it is not.
 */
const LOCK_FORMAT_CURRENT = 4;

/** Read the current project's lock record: null when ABSENT, LockRecordUnreadableError when present but unreadable. */
export function readLockRecord(): LockRecord | null {
  return readRecordFile(lockPath());
}

/** Read another project root's lock record — how a parent resolves a child pin. Fails closed exactly as readLockRecord. */
export function readLockRecordAt(root: string): LockRecord | null {
  return readRecordFile(aiDirAt(root, 'lock.json'));
}

/**
 * The record at `file`: null only when there is no file. An editor's BOM is
 * tolerated (it changes no byte of the record); anything else that keeps the
 * file from being a lock record this release reads is refused by name.
 */
function readRecordFile(file: string): LockRecord | null {
  let text: string;
  try {
    text = files.readText(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new LockRecordUnreadableError(displayPath(file), `the file cannot be read (${(e as Error).message})`);
  }
  return parseLockRecord(text, displayPath(file));
}

/**
 * lock_store.parse — a lock record's text read as a LockRecord, or the reason
 * it is not one (LockRecordUnreadableError naming `file`). Pure.
 */
function parseLockRecord(text: string, file: string): LockRecord {
  const body = text.replace(/^\uFEFF/, '');
  if (body.trim() === '') throw new LockRecordUnreadableError(file, 'the file is empty');
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch (e) {
    throw new LockRecordUnreadableError(file, `it is not valid JSON (${(e as Error).message})`);
  }
  // JSON.parse keeps the LAST of two equal keys: which one a reader keeps is
  // the parser's accident, never the approver's decision — refused by path.
  const duplicate = firstDuplicateKey(body);
  if (duplicate !== null) {
    throw new LockRecordUnreadableError(file, `it names the key "${duplicate}" twice (a conflict resolved by hand leaves this), so which of the two is the record cannot be told`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    const what = raw === null ? 'null' : Array.isArray(raw) ? 'an array' : `a ${typeof raw}`;
    throw new LockRecordUnreadableError(file, `it holds ${what}, not a lock record object`);
  }
  const record = raw as Partial<LockRecord> & Record<string, unknown>;
  if (record.format !== undefined && (typeof record.format !== 'number' || !Number.isInteger(record.format) || record.format < 1)) {
    throw new LockRecordUnreadableError(file, `its "format" is ${JSON.stringify(record.format)}, not a lock record format`);
  }
  if (typeof record.format === 'number' && record.format > LOCK_FORMAT_CURRENT) {
    throw new LockRecordUnreadableError(file, `it is lock record format ${record.format}, written by a newer wairon (this release reads format ${LOCK_FORMAT_CURRENT}) — upgrade wairon to read it`);
  }
  const stateId = record.stateId as Partial<StateId> | undefined;
  if (!stateId || typeof stateId !== 'object' || typeof stateId.algorithm !== 'string' || typeof stateId.digest !== 'string') {
    throw new LockRecordUnreadableError(file, 'it records no approval identity ("stateId": {algorithm, digest}), so it is not a lock record');
  }
  // An earlier format was written by an earlier wairon major: `wairon upgrade` carries it into this release.
  if (record.format === undefined || record.format < LOCK_FORMAT_CURRENT) {
    throw new LockRecordUnreadableError(
      file,
      `it is lock record format ${record.format ?? 1}, written by an earlier wairon major (this release reads format ${LOCK_FORMAT_CURRENT})`,
      'Run `wairon upgrade` to bring the project to this wairon; it carries the approval over without asking for a new one when the approved design and policy are unchanged.',
    );
  }
  if (record.specs === undefined || record.specs === null || typeof record.specs !== 'object' || Array.isArray(record.specs)
    || Object.values(record.specs).some((d) => typeof d !== 'string')) {
    throw new LockRecordUnreadableError(file, 'its "specs" is not a map of spec path to digest');
  }
  if (record.parts === undefined || record.parts === null || typeof record.parts !== 'object' || Array.isArray(record.parts)
    || Object.values(record.parts).some((d) => typeof d !== 'string')) {
    throw new LockRecordUnreadableError(file, 'its "parts" is not a map of approval part to digest');
  }
  return normalizeRecord(record);
}

/**
 * The path (`gateParts.release`) of the first key a JSON text names twice in
 * one object, or null when none is. The text is valid JSON already (parsed
 * before this runs), so a scan of strings and brackets is enough.
 */
export function firstDuplicateKey(text: string): string | null {
  type Frame = { keys: Set<string> | null; expectKey: boolean; path: string; lastKey?: string };
  const stack: Frame[] = [];
  const pathOf = (frame: Frame | undefined, key: string): string => (frame && frame.path ? `${frame.path}.${key}` : key);
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      const top = stack[stack.length - 1];
      if (top && top.keys && top.expectKey) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (top.keys.has(key)) return pathOf(top, key);
        top.keys.add(key);
        top.lastKey = key;
        top.expectKey = false;
      }
      i = j;
    } else if (c === '{' || c === '[') {
      const top = stack[stack.length - 1];
      const segment = top ? (top.keys ? top.lastKey ?? '' : '[]') : '';
      const path = top && segment ? pathOf(top, segment) : top?.path ?? '';
      stack.push({ keys: c === '{' ? new Set<string>() : null, expectKey: c === '{', path });
    } else if (c === '}' || c === ']') {
      stack.pop();
    } else if (c === ',') {
      const top = stack[stack.length - 1];
      if (top && top.keys) top.expectKey = true;
    }
  }
  return null;
}

/** The file as a reader names it: relative to the working directory when inside it, POSIX separators. */
function displayPath(file: string): string {
  const rel = path.relative(process.cwd(), file);
  const shown = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
  return shown.split(path.sep).join('/');
}

function normalizeRecord(raw: unknown): LockRecord {
  const record = raw as LockRecord;
  // A lockedAt that is no timestamp text is no timestamp: read as absent, so
  // no verdict prints `approved undefined` or a number as a date.
  const lockedAt = typeof (record as { lockedAt?: unknown }).lockedAt === 'string' ? record.lockedAt : '';
  return { ...record, lockedAt, lockedBy: normalizeApprover((record as { lockedBy?: unknown }).lockedBy) };
}

/**
 * Persist the lock record atomically to .wai/lock.json (overwrites any prior).
 */
export function writeLockRecord(record: LockRecord): void {
  const p = lockPath();
  files.ensureDir(path.dirname(p));
  const tmp = `${p}.tmp`;
  // The record keeps the line endings it is checked out with (CRLF stays CRLF).
  files.writeText(tmp, withLineEndings(p, JSON.stringify(withSortedMaps(record), null, 2) + '\n'));
  files.rename(tmp, p);
}

/**
 * Sort `specs` and `parts` by key before serializing. JSON preserves object insertion order, so this is what makes a
 * re-lock's diff readable: the entries stay in the same place and only the
 * specs that actually changed move.
 */
function withSortedMaps(record: LockRecord): LockRecord {
  const sorted = <T>(m?: Record<string, T>): Record<string, T> | undefined => {
    if (!m) return undefined;
    const out: Record<string, T> = {};
    for (const k of Object.keys(m).sort()) out[k] = m[k];
    return out;
  };
  const specs = sorted(record.specs);
  const parts = sorted(record.parts);
  return {
    ...record,
    ...(specs ? { specs } : {}),
    ...(parts ? { parts } : {}),
  };
}

import { files } from '../io/index.js';
import * as path from 'path';
import type { HostedUserRecord, UnitIdRemap } from './types.js';
import { readJsonForUpdate, replaceFile } from '../utils/fs.js';
import { withFileLock } from '../utils/file-lock.js';

// ---------------------------------------------------------------------------
// User Repository (sdd_host)
//
// File-backed durable state for hosted human and service-principal accounts at
// <dataDir>/users.json, mirroring the credential store's storage convention.
//
// Internally this is the owned store / index pair from the specs:
//   - store    (loadStore / replaceAll): authoritative record set, disk-backed.
//   - store writes (registryUpsert/…):       the folded write path — mutate + atomic swap.
//   - index    (indexGetById/…):         the read path — pure projection.
// The exported functions are the user_repository facade: pure 1:1 forwarding of
// reads to the index and writes to the store, with no logic of their own.
// ---------------------------------------------------------------------------

/** Lifecycle statuses a hosted user may hold. The status axis is `active` | `inactive` (per hosted_user_record), and nothing else is stored or accepted
 *  (any non-`active` status revokes access and blocks sign-in). */
const VALID_STATUSES = ['active', 'inactive'];

function storePath(dataDir: string): string {
  return path.join(dataDir, 'users.json');
}

// ── Store ────────────────────────────────────────────────────────────────

/**
 * Load the persisted hosted-user set as the authoritative record representation.
 * A missing file yields an empty set (first boot is not an error); an unreadable
 * file or structurally invalid JSON fails with a storage error naming the path so
 * the operator can repair it — persisted users are never silently discarded.
 */
function loadStore(dataDir: string): HostedUserRecord[] {
  const p = storePath(dataDir);
  let raw: string;
  try {
    raw = files.readText(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`Cannot read hosted-user store at ${p}: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Malformed hosted-user store at ${p}: ${(err as Error).message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`Malformed hosted-user store at ${p}: expected a JSON array of user records.`);
  }
  return parsed as HostedUserRecord[];
}

/**
 * Swap the authoritative set to the supplied complete record set in one atomic
 * write-temp-then-rename, so a crash never truncates the file and readers never
 * observe a half-written state. Only called by the store after a mutation.
 */
function update(dataDir: string, change: (records: HostedUserRecord[]) => HostedUserRecord[]): HostedUserRecord[] {
  const p = storePath(dataDir);
  files.ensureDir(path.dirname(p));
  return withFileLock(p, () => {
    const current = readJsonForUpdate<unknown>(p, []);
    if (!Array.isArray(current)) {
      throw new Error(`Malformed hosted-user store at ${p}: expected a JSON array of user records.`);
    }
    const before = JSON.stringify(current);
    const next = change(current as HostedUserRecord[]);
    if (JSON.stringify(next) !== before) replaceFile(p, JSON.stringify(next, null, 2) + '\n');
    return next;
  });
}

// ── store writes (write path, folded into the store in 7.0) ──────────────────────────────────────────────────

/**
 * Merge the record into the current set by id — inserting when absent, replacing
 * field-for-field when present — stamping createdAt on insert (and preserving the
 * original createdAt on update, so it is stamped exactly once). Persists the whole
 * set atomically, then returns the stored record. NOTE: the intent prose also
 * mentions stamping updatedAt, but HostedUserRecord has no updatedAt field, so the
 * authoritative type wins and no updatedAt is written.
 */
function registryUpsert(dataDir: string, record: HostedUserRecord): HostedUserRecord {
  let stored!: HostedUserRecord;
  update(dataDir, (records) => {
    const idx = records.findIndex((r) => r.id === record.id);
    if (idx === -1) {
      stored = { ...record, createdAt: new Date().toISOString() };
      return [...records, stored];
    }
    stored = { ...record, createdAt: records[idx].createdAt };
    return records.map((r, i) => (i === idx ? stored : r));
  });
  return stored;
}

/**
 * Set a user's lifecycle status while preserving every other field. Invalid status
 * values are rejected before any mutation; an unknown id fails with a not-found
 * error. Persists atomically and returns the updated record.
 */
function registrySetStatus(dataDir: string, id: string, status: string): HostedUserRecord {
  if (!VALID_STATUSES.includes(status)) {
    throw new Error(`Invalid user status "${status}" (allowed: ${VALID_STATUSES.join(', ')}).`);
  }
  let stored!: HostedUserRecord;
  update(dataDir, (records) => {
    const idx = records.findIndex((r) => r.id === id);
    if (idx === -1) {
      throw new Error(`Hosted user "${id}" not found.`);
    }
    stored = { ...records[idx], status };
    return records.map((r, i) => (i === idx ? stored : r));
  });
  return stored;
}

/**
 * Rewrite every user's home unitId and role-binding scopeIds per the remap (a
 * unit rename/move), and clear any home unitId or role-binding scoped to a
 * removedScopeId (a cascade-deleted subtree). Persists atomically.
 *
 * Without this, a moved unit would leave users pointing at a qualified id that
 * no longer exists — and a binding orphaned at a reused path would silently
 * resurrect when a unit is later recreated there.
 */
function registryRemapUnitReferences(
  dataDir: string,
  remap: UnitIdRemap[],
  removedScopeIds: string[],
): void {
  if (remap.length === 0 && removedScopeIds.length === 0) return;
  const lookup = new Map(remap.map((r) => [r.oldId, r.newId]));
  const removed = new Set(removedScopeIds);
  update(dataDir, (records) => {
  let changed = false;

  const rewritten = records.map((record) => {
    const next: HostedUserRecord = { ...record };

    if (next.unitId) {
      const moved = lookup.get(next.unitId);
      if (moved) {
        next.unitId = moved;
        changed = true;
      } else if (removed.has(next.unitId)) {
        delete next.unitId;
        changed = true;
      }
    }

    if (next.roleBindings && next.roleBindings.length > 0) {
      const bindings = next.roleBindings
        .filter((b) => !(b.scopeId && removed.has(b.scopeId)))
        .map((b) => (b.scopeId && lookup.has(b.scopeId) ? { ...b, scopeId: lookup.get(b.scopeId) } : b));
      if (
        bindings.length !== next.roleBindings.length ||
        bindings.some((b, i) => b.scopeId !== next.roleBindings?.[i]?.scopeId)
      ) {
        next.roleBindings = bindings;
        changed = true;
      }
    }

    return next;
  });

  return changed ? rewritten : records;
  });
}

// ── Index (read path) ──────────────────────────────────────────────────────

/** Return the record whose id matches exactly, or null when absent. */
function indexGetById(dataDir: string, id: string): HostedUserRecord | null {
  return loadStore(dataDir).find((r) => r.id === id) ?? null;
}

/**
 * Return the record whose RECORD id OR subject userId matches, or null. An
 * exact record-id match wins over a subject-userId match.
 *
 * Admin-created users can carry a record id that DIVERGES from their subject's
 * userId, and a credential's ownerSubject.userId (or an admin-supplied owner id)
 * may name either one. Every identity-critical resolution — the live
 * status/roleBindings gate (auth.resolvePermissionSubject), the mint
 * deactivation guard (identity.mintToken), the revocation sweep — must resolve
 * by BOTH ids through this one lookup, or a divergent-id user dodges it with
 * the other id.
 */
function indexFindByRecordOrSubjectId(dataDir: string, id: string): HostedUserRecord | null {
  const records = loadStore(dataDir);
  return records.find((r) => r.id === id) ?? records.find((r) => r.subject?.userId === id) ?? null;
}

/**
 * Return the record bound to both the issuer and external subject exactly, or null.
 * Comparison is exact and case-sensitive because provider subjects are opaque ids.
 */
function indexFindByExternalSubject(
  dataDir: string,
  issuer: string,
  externalSubject: string,
): HostedUserRecord | null {
  return (
    loadStore(dataDir).find(
      (r) => r.subject.issuer === issuer && r.subject.externalSubject === externalSubject,
    ) ?? null
  );
}

/**
 * List users filtered by the optional status, sorted by id for stable
 * pagination. There is NO project filter here: a user record carries no project
 * reference of its own — "who is on project X" is a permission-grid question,
 * answered by the identity orchestrator intersecting this listing with the
 * grid's direct assignments.
 */
function indexList(dataDir: string, status?: string): HostedUserRecord[] {
  let records = loadStore(dataDir);
  if (status) {
    records = records.filter((r) => r.status === status);
  }
  return records.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// ── Repository facade (1:1 forwarding) ─────────────────────────────────────

/** Return one hosted user by Wairon user id or null when absent. */
export function getUserById(dataDir: string, id: string): HostedUserRecord | null {
  return indexGetById(dataDir, id);
}

/** Return one hosted user by record id OR subject userId (record id wins), or
 *  null when absent — the divergent-id-safe lookup identity-critical callers
 *  (live auth gate, mint deactivation guard) must use. */
export function findUserByRecordOrSubjectId(dataDir: string, id: string): HostedUserRecord | null {
  return indexFindByRecordOrSubjectId(dataDir, id);
}

/** Return one hosted user by external issuer subject or null when absent. */
export function findUserByExternalSubject(
  dataDir: string,
  issuer: string,
  externalSubject: string,
): HostedUserRecord | null {
  return indexFindByExternalSubject(dataDir, issuer, externalSubject);
}

/** List hosted users, optionally narrowed by status. */
export function listUsers(dataDir: string, status?: string): HostedUserRecord[] {
  return indexList(dataDir, status);
}

/** Create or update a hosted user through the repository facade (atomic). */
export function upsertUser(dataDir: string, record: HostedUserRecord): HostedUserRecord {
  return registryUpsert(dataDir, record);
}

/** Set a user's lifecycle status through the repository facade (atomic). */
export function setUserStatus(dataDir: string, id: string, status: string): HostedUserRecord {
  return registrySetStatus(dataDir, id, status);
}

/**
 * Rewrite/clear user home units and role-binding scopes for a unit
 * rename/move/cascade through the repository facade (atomic).
 *
 * (There is no replaceUserGrants: grants are gone. A user's permissions are
 * managed through role bindings and the assignment grid — see
 * permission_admin_orchestrator's bindRole / setAssignment.)
 */
export function remapUnitReferences(
  dataDir: string,
  remap: UnitIdRemap[],
  removedScopeIds: string[],
): void {
  registryRemapUnitReferences(dataDir, remap, removedScopeIds);
}

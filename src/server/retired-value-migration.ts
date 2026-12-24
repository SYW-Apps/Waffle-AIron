import { files } from '../io/index.js';
import * as path from 'path';
import { appendAuditEvent, effectiveAuditPolicy } from './audit.js';
import { readRaw, writeRaw } from './migration-raw.js';
import type { MigrationFinding, MigrationReport } from './migration.js';
import type { ApprovalRequest, AuditEvent, HostConfig, PrincipalSubject } from './types.js';

// ---------------------------------------------------------------------------
// Retired-value migration (retired_value_migration; run by the data directory
// upgrade right after the permission-model step).
//
// Values an older major stored that this major no longer reads: the loaders and
// setters refuse them, so this is the one place that still sees them. They are
// shapes no typed repository models any longer, so they are read and rewritten
// raw in their data files - the same raw reads as the permission-model step.
// A dry run reports and writes nothing; applying twice finds nothing the second
// time.
// ---------------------------------------------------------------------------

/** The exposure modes an older major stored that each only ever meant "served". */
const RETIRED_ADMIN_API_MODES = new Set(['local_only', 'private_network', 'public']);

/** The user statuses an older major stored that each already meant inactive. */
const RETIRED_USER_STATUSES = new Set(['suspended', 'deactivated', 'disabled', 'deleted']);

/** The operator behind the start-up upgrade: authority is access to the data directory. */
const RETIRED_VALUE_OPERATOR: PrincipalSubject = { userId: 'operator:host-upgrade', kind: 'service', issuer: 'local' };

/** The reason recorded on a lock request cancelled by the upgrade: a lock is an action now, never a request. */
const LOCK_REQUESTS_RETIRED = 'lock requests are retired: a design is approved on its review page, then locked';

/**
 * iretired_value_migration.run - report every retired value the data dir
 * stores, in order (exposure policy, users, public surfaces, share snapshots,
 * lock requests); with apply, rewrite each in place. Idempotent.
 */
export function run(
  dataDir: string,
  apply: boolean,
  auditPolicy?: HostConfig['auditPolicy'],
): MigrationReport {
  const findings: MigrationFinding[] = [];
  const found = (area: string, detail: string): void => {
    findings.push({ area, detail });
  };

  // Step 1: the exposure policy's adminApiMode.
  const exposurePath = path.join(dataDir, 'exposure-policy.json');
  const exposure = readRaw<Record<string, unknown>>(exposurePath);
  if (exposure && typeof exposure === 'object' && typeof exposure.adminApiMode === 'string' && RETIRED_ADMIN_API_MODES.has(exposure.adminApiMode)) {
    found('exposure', `adminApiMode "${exposure.adminApiMode}" (it only ever meant served) is stored as "enabled"`);
    if (apply) {
      exposure.adminApiMode = 'enabled';
      writeRaw(exposurePath, exposure);
    }
  }

  // Step 2: user statuses.
  const usersPath = path.join(dataDir, 'users.json');
  const users = readRaw<({ id: string; status?: unknown } & Record<string, unknown>)[]>(usersPath);
  if (Array.isArray(users)) {
    let changed = false;
    for (const user of users) {
      if (typeof user.status !== 'string' || !RETIRED_USER_STATUSES.has(user.status)) continue;
      found('users', `user "${user.id}": status "${user.status}" is stored as "inactive"`);
      if (apply) {
        user.status = 'inactive';
        changed = true;
      }
    }
    if (apply && changed) writeRaw(usersPath, users);
  }

  // Step 3: public-surface audiences.
  const surfacesPath = path.join(dataDir, 'public-surfaces.json');
  const surfaces = readRaw<({ projectId?: string; interfaces?: ({ audience?: unknown } & Record<string, unknown>)[] } & Record<string, unknown>)[]>(surfacesPath);
  if (Array.isArray(surfaces)) {
    let changed = false;
    for (const snapshot of surfaces) {
      for (const entry of Array.isArray(snapshot.interfaces) ? snapshot.interfaces : []) {
        if (entry.audience !== 'public') continue;
        found('surfaces', `project "${snapshot.projectId}": an exported interface's audience "public" is stored as "external"`);
        if (apply) {
          entry.audience = 'external';
          changed = true;
        }
      }
    }
    if (apply && changed) writeRaw(surfacesPath, surfaces);
  }

  // Step 4: share snapshots' single-document OpenAPI capture.
  const snapshotsDir = path.join(dataDir, 'share-snapshots');
  let snapshotFiles: string[] = [];
  try {
    snapshotFiles = files.list(snapshotsDir).filter((f) => f.endsWith('.json')).sort();
  } catch {
    /* no share snapshots */
  }
  for (const file of snapshotFiles) {
    const snapshotPath = path.join(snapshotsDir, file);
    const snapshot = readRaw<Record<string, unknown>>(snapshotPath);
    if (!snapshot || typeof snapshot !== 'object' || !('openapi' in snapshot)) continue;
    const id = typeof snapshot.id === 'string' ? snapshot.id : file.replace(/\.json$/, '');
    const set = snapshot.openapiSet;
    if (Array.isArray(set) && set.length > 0) {
      found('shares', `share snapshot "${id}": the single-document OpenAPI capture is dropped (the per-portal capture stands beside it)`);
    } else {
      found('shares', `share snapshot "${id}": its OpenAPI capture cannot be split per portal (its portal ids were never recorded), so it is dropped - the canvas and HTML stay; refresh the share to recapture the OpenAPI per portal`);
    }
    if (apply) {
      delete snapshot.openapi;
      writeRaw(snapshotPath, snapshot);
    }
  }

  // Steps 5-7: pending or approved lock requests are cancelled, never executed or carried over.
  const approvalsPath = path.join(dataDir, 'approvals.json');
  const approvals = readRaw<ApprovalRequest[]>(approvalsPath);
  const closed: { id: string; projectId?: string; closedAs: string }[] = [];
  if (Array.isArray(approvals)) {
    for (const request of approvals) {
      if (request.kind !== 'project:lock') continue;
      if (request.status !== 'pending' && request.status !== 'approved') continue;
      const closedAs = 'cancelled';
      found('requests', `project:lock request "${request.id}" (${request.status}, project "${request.projectId ?? ''}"): lock requests are retired, it is cancelled`);
      if (!apply) continue;
      request.status = 'cancelled';
      request.executionSummary = LOCK_REQUESTS_RETIRED;
      closed.push({ id: request.id, ...(request.projectId !== undefined ? { projectId: request.projectId } : {}), closedAs });
    }
    if (apply && closed.length > 0) writeRaw(approvalsPath, approvals);
  }
  for (const c of closed) {
    const event: AuditEvent = {
      id: '',
      timestamp: '',
      level: 'security',
      category: 'security',
      action: 'approval.request.closed',
      outcome: 'success',
      actor: RETIRED_VALUE_OPERATOR,
      ...(c.projectId !== undefined ? { projectId: c.projectId } : {}),
      target: c.id,
      metadata: JSON.stringify({ requestId: c.id, closedAs: c.closedAs, reason: LOCK_REQUESTS_RETIRED }),
    };
    try {
      appendAuditEvent(dataDir, event, effectiveAuditPolicy({ auditPolicy }));
    } catch (e) {
      console.error(`[sdd_host] audit append failed for approval.request.closed (request=${c.id}): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Step 8.
  return { findings, applied: apply };
}

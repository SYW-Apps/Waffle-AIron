import * as path from 'path';
import { files } from '../io/index.js';
import { authenticateCredential } from './auth.js';
import { UnauthenticatedError, ForbiddenError } from './errors.js';
import { authorize, visibleScopes, actionableUnitIds, isInstanceAdmin } from './authorization.js';
import { appendAuditEvent, effectiveAuditPolicy } from './audit.js';
import { getOrganizationUnit, listOrganizationUnits, listProjectPlacements } from './organization.js';
import { listProjectRecords, listFamilyRecords } from './projects.js';
import { setSecret } from '../utils/secrets.js';
import {
  upsertBinding,
  removeBinding,
  touchSync,
  listBindings,
  getBinding,
  cloneOrOpen,
  mirrorTree,
  commitAndPush,
} from './gitbacking.js';
import type {
  AuditEvent,
  AuditLevel,
  GitBackingBinding,
  HostConfig,
  OrganizationUnitRecord,
  Principal,
  PrincipalSubject,
} from './types.js';

// ── git_backing_orchestrator ──────────────────────────────────────────────────
// Permission-rules-gated bind/unbind/sync of the container-level backup
// repositories + the pre-authorized periodic sweep. The repository facade and
// the git adapter live in ./gitbacking.ts.

/** The instance-structure JSON collections mirrored by an 'instance' binding.
 *  The secret store is NEVER in this list, and neither are live web sessions
 *  (session ids are bearer credentials); credentials appear as hashed records. */
const INSTANCE_STRUCTURE_FILES = [
  'organization.json',
  'users.json',
  'permissions.json',
  'roles.json',
  'instance.json',
  'projects.json',
  'relations.json',
  'pack-policy.json',
  'identity-providers.json',
  'exposure-policy.json',
  'approval-policy.json',
  'approvals.json',
  'auth/credentials.json',
];

/** The per-connection secret key for a backing binding: a stable, scope-derived
 *  name so re-binding the same scope reuses (overwrites) the same secret. */
export function backingCredentialKey(binding: Pick<GitBackingBinding, 'scopeKind' | 'scopeId'>): string {
  return binding.scopeKind === 'unit' ? `git-backing:unit:${binding.scopeId}` : 'git-backing:instance';
}

function requirePrincipal(cfg: HostConfig, credential: string | null): Principal {
  const principal = authenticateCredential(cfg.dataDir, credential);
  if (!principal.authenticated) throw new UnauthenticatedError();
  return principal;
}

function principalSubject(principal: Principal): PrincipalSubject {
  return (
    principal.subject ?? { userId: 'token:' + principal.tokenId, kind: 'service', issuer: 'local' }
  );
}

function tryAppendAudit(cfg: HostConfig, event: AuditEvent): void {
  try {
    appendAuditEvent(cfg.dataDir, event, effectiveAuditPolicy(cfg));
  } catch (err) {
    console.error(
      `[git-backing] audit append failed for "${event.action}": ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
}

function buildAuditEvent(principal: Principal, action: string, level: AuditLevel, target: string): AuditEvent {
  const event: AuditEvent = {
    id: '',
    timestamp: '',
    level,
    category: 'admin',
    action,
    outcome: 'success',
    actor: principalSubject(principal),
    target,
  };
  if (principal.tokenId) event.tokenId = principal.tokenId;
  return event;
}

/** Require project:admin over a binding's scope (the named unit, or instance
 *  scope for an 'instance' binding). */
function requireScopeAdmin(cfg: HostConfig, principal: Principal, binding: GitBackingBinding, denial: string): void {
  const scopeKind = binding.scopeKind === 'unit' ? 'unit' : 'instance';
  const scopeId = binding.scopeKind === 'unit' ? binding.scopeId! : '';
  if (authorize(cfg.dataDir, principal, 'project:admin', scopeKind, scopeId).value !== 'yes') {
    throw new ForbiddenError(denial);
  }
}

/** All unit ids in the subtree rooted at rootId (root included), by parentId links. */
function subtreeUnitIds(units: OrganizationUnitRecord[], rootId: string): Set<string> {
  const subtree = new Set<string>([rootId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const u of units) {
      if (u.parentId !== undefined && subtree.has(u.parentId) && !subtree.has(u.id)) {
        subtree.add(u.id);
        grew = true;
      }
    }
  }
  return subtree;
}

/**
 * Authenticate and return the bindings whose scope the caller holds
 * project:admin over: an instance admin sees all; a unit binding requires its
 * unit among the caller's actionable project:admin units; the instance binding
 * requires instance-level project:admin. A read; not audited.
 */
export function listBackingBindings(cfg: HostConfig, credential: string | null): GitBackingBinding[] {
  const principal = requirePrincipal(cfg, credential);
  const bindings = listBindings(cfg.dataDir);
  if (isInstanceAdmin(principal)) return bindings;
  const units = new Set(actionableUnitIds(visibleScopes(cfg.dataDir, principal, 'project:admin')));
  const instanceWide = authorize(cfg.dataDir, principal, 'project:admin', 'instance', '').value === 'yes';
  return bindings.filter((b) =>
    b.scopeKind === 'instance' ? instanceWide : b.scopeId !== undefined && units.has(b.scopeId),
  );
}

/**
 * Authenticate, require project:admin over the binding's scope, validate a
 * 'unit' scope resolves to an existing organization unit, upsert the binding
 * (one per scope), and audit at security level.
 */
export function bindScope(
  cfg: HostConfig,
  credential: string | null,
  binding: GitBackingBinding,
  pat?: string,
): GitBackingBinding {
  const principal = requirePrincipal(cfg, credential);
  // The shape check precedes the unit lookup so a scope-less 'unit' binding
  // reports its actual defect (the registry re-validates on write).
  if (binding.scopeKind === 'unit' && !binding.scopeId) {
    throw new Error("A 'unit' backing binding must name its scopeId (the qualified unit id).");
  }
  requireScopeAdmin(cfg, principal, binding, 'binding a backup repository requires project:admin over its scope');
  if (binding.scopeKind === 'unit' && !getOrganizationUnit(cfg.dataDir, binding.scopeId ?? '')) {
    throw new Error(`Unknown organization unit "${binding.scopeId}".`);
  }
  // A PAT supplied inline becomes THIS connection's own credential, stored under
  // the stable scope-derived key (project:admin over the scope authorizes it).
  // Stored before the first sync so authentication is available; a binding with
  // no PAT falls back to the shared git-token.
  let credentialRef = binding.credentialRef;
  if (pat && pat.trim()) {
    credentialRef = backingCredentialKey(binding);
    setSecret(credentialRef, pat.trim());
  }
  // Editing = re-binding the same scope. Carry the existing binding's id +
  // createdAt so it updates in place (stable id, one working copy) instead of
  // orphaning the old one — the client never supplies an id, so scopes can't be
  // crossed. one-per-scope replacement still holds.
  const existing = listBindings(cfg.dataDir).find(
    (b) => b.scopeKind === binding.scopeKind && (b.scopeId ?? '') === (binding.scopeId ?? ''),
  );
  const stored = upsertBinding(cfg.dataDir, {
    ...binding,
    ...(existing ? { id: existing.id, createdAt: existing.createdAt } : {}),
    ...(credentialRef ? { credentialRef } : {}),
    createdBy: principalSubject(principal),
  });
  tryAppendAudit(cfg, buildAuditEvent(principal, 'git.backing.bind', 'security', stored.id));
  return stored;
}

/**
 * Authenticate, look up the binding (not-found when absent), require
 * project:admin over ITS scope, remove it, and audit at security level. The
 * backing repository itself is untouched.
 */
export function unbindScope(cfg: HostConfig, credential: string | null, bindingId: string): void {
  const principal = requirePrincipal(cfg, credential);
  const binding = getBinding(cfg.dataDir, bindingId);
  if (!binding) throw new Error(`Backing binding "${bindingId}" not found.`);
  requireScopeAdmin(cfg, principal, binding, 'unbinding a backup repository requires project:admin over its scope');
  removeBinding(cfg.dataDir, bindingId);
  tryAppendAudit(cfg, buildAuditEvent(principal, 'git.backing.unbind', 'security', bindingId));
}

/** Run one binding's mirror sync (pre-authorized — callers gate). Returns
 *  whether anything was published. */
function runMirrorSync(cfg: HostConfig, binding: GitBackingBinding): boolean {
  const workdir = path.join(cfg.dataDir, 'git-backing', binding.id);
  cloneOrOpen(binding.remote, binding.branch, workdir, binding.credentialRef);

  if (binding.scopeKind === 'unit') {
    // Every family root placed in the unit's subtree, PLUS every member record
    // of those families (a member's units come through its family root), mirrors
    // as projects/<its own id>/.wai/ from its own root.
    const units = listOrganizationUnits(cfg.dataDir);
    const subtree = subtreeUnitIds(units, binding.scopeId!);
    const placedIds = new Set(
      listProjectPlacements(cfg.dataDir)
        .filter((p) => subtree.has(p.unitId))
        .flatMap((p) => {
          const family = listFamilyRecords(cfg.dataDir, p.projectId);
          // A placement of a member itself is not a rung: only a family root's carries its family.
          return family[0]?.id === p.projectId ? family.map((r) => r.id) : [];
        }),
    );
    const projectsDir = path.join(workdir, 'projects');
    files.remove(projectsDir);
    for (const rec of listProjectRecords(cfg.dataDir)) {
      if (!placedIds.has(rec.id) || !rec.rootPath) continue;
      mirrorTree(path.join(rec.rootPath, '.wai'), path.join(projectsDir, rec.id, '.wai'));
    }
  } else {
    // Whole-instance backup = the structure JSON collections (never the secret
    // store) UNDER instance/, PLUS every project's .wai spec tree under
    // projects/<id>/.wai/ — so a full restore has both the org state and the
    // specs. Hashed credentials are opt-in (includeCredentials); rebuild the
    // instance/ dir each sync so a de-selected file actually leaves the repo.
    const instanceDir = path.join(workdir, 'instance');
    files.remove(instanceDir);
    const structureFiles = binding.includeCredentials
      ? INSTANCE_STRUCTURE_FILES
      : INSTANCE_STRUCTURE_FILES.filter((rel) => rel !== 'auth/credentials.json');
    for (const rel of structureFiles) {
      mirrorTree(path.join(cfg.dataDir, rel), path.join(instanceDir, rel));
    }
    // All project spec trees (a whole-instance backup is a FULL backup).
    const projectsDir = path.join(workdir, 'projects');
    files.remove(projectsDir);
    for (const rec of listProjectRecords(cfg.dataDir)) {
      mirrorTree(path.join(rec.rootPath, '.wai'), path.join(projectsDir, rec.id, '.wai'));
    }
  }

  const published = commitAndPush(
    workdir,
    `wairon backing sync: ${binding.scopeKind === 'unit' ? binding.scopeId : 'instance'} @ ${new Date().toISOString()}`,
  );
  if (published) touchSync(cfg.dataDir, binding.id, new Date().toISOString());
  return published;
}

/**
 * Authenticate, require project:admin over the binding's own scope, and run the
 * mirror sync now (commit+push skip-if-clean). Audited at info level. Returns
 * whether anything was published.
 */
export function syncScope(cfg: HostConfig, credential: string | null, bindingId: string): boolean {
  const principal = requirePrincipal(cfg, credential);
  const binding = getBinding(cfg.dataDir, bindingId);
  if (!binding) throw new Error(`Backing binding "${bindingId}" not found.`);
  requireScopeAdmin(cfg, principal, binding, 'syncing a backup repository requires project:admin over its scope');
  const published = runMirrorSync(cfg, binding);
  tryAppendAudit(cfg, buildAuditEvent(principal, 'git.backing.sync', 'info', bindingId));
  return published;
}

/**
 * Pre-authorized sweep for the host supervisor's periodic backup timer — NO
 * authentication; never exposed on any portal. Syncs the bindings whose
 * periodicSyncMinutes has elapsed since lastSyncAt; per-binding failures are
 * recorded and never abort the sweep.
 */
export function runPeriodicBackingSync(cfg: HostConfig): void {
  for (const binding of listBindings(cfg.dataDir)) {
    if (binding.periodicSyncMinutes === undefined) continue;
    const due =
      binding.lastSyncAt === undefined ||
      Date.now() - Date.parse(binding.lastSyncAt) >= binding.periodicSyncMinutes * 60_000;
    if (!due) continue;
    try {
      runMirrorSync(cfg, binding);
    } catch (err) {
      console.error(
        `[git-backing] periodic sync failed for "${binding.id}": ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }
}

import * as crypto from 'crypto';
import * as path from 'path';
import type { DiagramFormat } from '../core/diagram.js';
import { runWithProjectBinding, runWithProjectRoot } from '../utils/fs.js';

import type { LockRecord } from '../core/lockfile.js';
import { authenticateMaster, authenticateCredential, signViewToken } from './auth.js';
import { authorize } from './authorization.js';
import { deletePlacement, placeProject, listOrganizationUnits } from './organization.js';
import {
  hashToken,
  createCredential,
  revokeCredential,
  listCredentials,
} from './credentials.js';
import {
  createProjectRecord,
  listProjectRecords,
  removeProjectRecord,
  existingProjectRoot,
  listFamilyRecords,
  projectRepositoryScope,
  assertMintableNarrowingEntry,
} from './projects.js';
import * as hostCore from './adapters/core.js';
import * as hostGit from './adapters/git.js';
import * as hostedLock from './hosted-lock.js';
import { familyRelations } from './adapters/validator.js';
import type { TreeExportResult, TreeImportResult } from '../core/treetransfer.js';
import type { GitBackingStatus, GitPublish } from '../git/index.js';
// The secret store's write is reached through its module namespace: this module
// exports its own credential-checked setSecret, and a call written through an
// import alias is one the call-graph conformance analysis cannot follow.
import * as secretStore from '../utils/secrets.js';
import { listSecretKeys, resolveGitToken } from '../utils/secrets.js';
import type {
  ApiKeyRecord,
  HostConfig,
  HostedProjectRecord,
  Principal,
  PrincipalSubject,
  DisplayRole,
  RepositoryScope,
} from './types.js';

// ---------------------------------------------------------------------------
// Admin Orchestrator (sdd_host)
//
// The control-plane workflows: master-credential auth, then project/key
// lifecycle and the state-scoped lock. Exported as plain functions so BOTH
// entry points reach the same logic — the HTTP admin portal
// (src/server/http.ts) and the in-process local admin portal
// (src/server/local-admin.ts), which the CLI reaches through its adapter.
// Never performs a merge: a lock records an approval, and a human merges the PR
// the git-backed publish opens.
// ---------------------------------------------------------------------------

import { AdminAuthError } from './errors.js';
import { approver } from './types.js';

function requireAdmin(credential: string | null): void {
  if (!authenticateMaster(credential).authenticated) throw new AdminAuthError();
}

/**
 * Authenticate the caller credential (bootstrap master — which resolves to an
 * instance-wide super-admin — or a user-bound token) to a Principal, or reject.
 * Mirrors identity.ts's requirePrincipal, but throws the admin-plane AdminAuthError
 * (→ 403) so an unauthenticated request is rejected exactly as the former
 * master-only gate did. Scope, not authentication, decides authority afterwards.
 */
function requirePrincipal(cfg: HostConfig, credential: string | null): Principal {
  const principal = authenticateCredential(cfg.dataDir, credential);
  if (!principal.authenticated) throw new AdminAuthError();
  return principal;
}

/** The audit/placement subject for a principal: its resolved subject, or a
 *  synthesized service identity keyed by the token id for legacy credentials. */
function principalSubject(principal: Principal): PrincipalSubject {
  return (
    principal.subject ?? { userId: 'token:' + principal.tokenId, kind: 'service', issuer: 'local' }
  );
}

/**
 * Authenticate the caller, validate the REQUIRED target unit (every project is
 * placed at creation so permission rules can always enumerate it — a
 * fresh instance must create its first organization unit before creating
 * projects; `wairon dev` provisions a synthetic local unit at boot), resolve the
 * caller's project:create permission over that unit (must be yes; an
 * approval-valued caller must use the execute-primary project-lifecycle path),
 * then allocate, provision, and place the project.
 */
export function createProject(
  cfg: HostConfig,
  credential: string | null,
  id: string,
  unitId: string,
): HostedProjectRecord {
  const principal = requirePrincipal(cfg, credential);

  // Validate the REQUIRED target unit up front (missing or unknown rejects) and
  // resolve the caller's project:create permission over it — a creator must hold
  // project:create over THE unit the project is placed in (an instance-admin
  // passes via the permission-rules bypass).
  requireExistingUnit(cfg, unitId);
  if (authorize(cfg.dataDir, principal, 'project:create', 'unit', unitId).value !== 'yes') {
    throw new AdminAuthError(
      'Forbidden — creating a project requires project:create over the target organization unit',
    );
  }

  // Allocate, provision, place, and bind the isolated tree (steps 6–9).
  return executeApprovedCreate(cfg, id, unitId, principalSubject(principal));
}

/** Reject a missing or unknown target organization unit. Every project is
 *  placed at creation; a fresh instance must create its first unit before
 *  creating projects (`wairon dev` provisions a synthetic local unit at boot). */
function requireExistingUnit(cfg: HostConfig, unitId: string): void {
  if (!unitId) {
    throw new Error(
      'A target organization unit is required — every project is placed at creation. ' +
        'Create an organization unit first, then create the project into it.',
    );
  }
  if (!listOrganizationUnits(cfg.dataDir).some((u) => u.id === unitId)) {
    throw new Error(`Unknown organization unit "${unitId}".`);
  }
}

/**
 * Pre-authorized entry for the approval workflow: the same privileged action as
 * createProject but WITHOUT credential authentication — the caller
 * (project_lifecycle_orchestrator) has already enforced permission-based
 * authorization. Creates the project AND places it in the REQUIRED owner unit,
 * so the approval path can never mint an unplaced project. Never routed from
 * any portal.
 */
export function executeApprovedCreate(
  cfg: HostConfig,
  id: string,
  unitId: string,
  placedBy?: PrincipalSubject,
): HostedProjectRecord {
  requireExistingUnit(cfg, unitId);
  const rec = createProjectRecord(cfg.dataDir, id);
  runWithProjectRoot(rec.rootPath, () => hostCore.provisionProject(id));
  placeProject(cfg.dataDir, {
    id: '',
    projectId: id,
    unitId,
    role: 'owner',
    createdAt: '',
    createdBy: placedBy ?? { userId: 'system', kind: 'service', issuer: 'local' },
  });
  return rec;
}

/**
 * Pre-authorized entry for the clone workflow: creates the project record with
 * an empty isolated root and places it in the REQUIRED owner unit, WITHOUT
 * bootstrapping a spec tree, so the caller fills the root. No authentication
 * (the caller enforced permission-based authorization); never routed from any
 * portal. The record reserves its id from the start; executeApprovedRelease
 * removes it when filling the root fails.
 */
export function executeApprovedAllocate(
  cfg: HostConfig,
  id: string,
  unitId: string,
  placedBy?: PrincipalSubject,
): HostedProjectRecord {
  requireExistingUnit(cfg, unitId);
  // Step 1: allocate and register the project — its empty isolated root and its record.
  const rec = createProjectRecord(cfg.dataDir, id);
  // Step 2: place it in the required owner unit; no spec tree is bootstrapped.
  placeProject(cfg.dataDir, {
    id: reservedPlacementId(id),
    projectId: id,
    unitId,
    role: 'owner',
    createdAt: '',
    createdBy: placedBy ?? { userId: 'system', kind: 'service', issuer: 'local' },
  });
  // Step 3: the created record.
  return rec;
}

/**
 * Pre-authorized undo of executeApprovedAllocate: removes the record's owner
 * placement and deregisters the record with its folder. Best effort and never
 * raises: each part is tried whatever happened to the other, and the answer
 * names each part that could not be removed (empty when both were).
 */
export function executeApprovedRelease(cfg: HostConfig, id: string): string[] {
  const leftBehind: string[] = [];
  // Steps 1-4: remove the owner placement, a failure noted rather than raised.
  try {
    deletePlacement(cfg.dataDir, reservedPlacementId(id));
  } catch (e) {
    leftBehind.push(`the owner placement of "${id}" (${e instanceof Error ? e.message : String(e)})`);
  }
  // Steps 5-8: deregister the record and remove its folder, a failure noted rather than raised.
  try {
    removeProjectRecord(cfg.dataDir, id);
  } catch (e) {
    leftBehind.push(`the record of "${id}" (${e instanceof Error ? e.message : String(e)})`);
  }
  // Step 9: the parts left behind; never raise.
  return leftBehind;
}

/**
 * The owner placement id an allocation stamps, derived from the project id so
 * its release removes exactly that placement: a UUID-shaped digest.
 */
function reservedPlacementId(projectId: string): string {
  const hex = crypto.createHash('sha256').update(`allocated-owner-placement:${projectId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function destroyProject(cfg: HostConfig, credential: string | null, id: string): void {
  const principal = requirePrincipal(cfg, credential);
  if (authorize(cfg.dataDir, principal, 'project:admin', 'project', id).value !== 'yes') {
    throw new AdminAuthError('Forbidden — destroying a project requires project:admin over it');
  }
  removeProjectRecord(cfg.dataDir, id);
}

export function listProjects(cfg: HostConfig, credential: string | null): HostedProjectRecord[] {
  requireAdmin(credential);
  return listProjectRecords(cfg.dataDir);
}

export function mintKey(cfg: HostConfig, credential: string | null, project: string, role: DisplayRole): string {
  requireAdmin(credential);
  // Strict "built-in is the only super-admin": a '*' project narrowing or the
  // legacy admin display role would mint an instance-wide bearer — a second
  // super-admin route beside the env-anchored built-in account. Only
  // project-scoped, non-super-admin keys are mintable. The WAIRON_ADMIN_TOKEN
  // master principal and the built-in password login are NOT minted keys and
  // remain the only instance-admins (their auth paths are untouched).
  if (role === 'admin' || project === '*') {
    throw new Error(
      'instance-wide super-admin (*:*) keys cannot be minted — the built-in admin account (WAIRON_ADMIN_USER) is the only super-admin',
    );
  }
  // A key narrowed to a project no hosted record holds is refused before anything
  // is generated: minting it would hand out a credential for nothing, and the
  // project created later under that id would inherit it silently.
  const narrowed = assertMintableNarrowingEntry(cfg.dataDir, project);
  const token = 'wk_' + crypto.randomBytes(24).toString('hex');
  const record: ApiKeyRecord = {
    id: crypto.randomBytes(6).toString('hex'),
    keyHash: hashToken(token),
    role,
    projects: [narrowed],
    createdAt: new Date().toISOString(),
  };
  createCredential(cfg.dataDir, record);
  return token; // plaintext, shown once
}

export function revokeKey(cfg: HostConfig, credential: string | null, id: string): void {
  requireAdmin(credential);
  revokeCredential(cfg.dataDir, id);
}

export function listKeys(cfg: HostConfig, credential: string | null, project: string): ApiKeyRecord[] {
  requireAdmin(credential);
  return listCredentials(cfg.dataDir, project);
}

export function lockProject(cfg: HostConfig, credential: string | null, project: string): LockRecord {
  const principal = requirePrincipal(cfg, credential);
  // The admin plane's lock is the approver's: approval:decide over the project (a writer
  // locks through the project lifecycle on the data or web plane).
  if (authorize(cfg.dataDir, principal, 'approval:decide', 'project', project).value !== 'yes') {
    throw new AdminAuthError(
      'Forbidden — locking a project through the admin plane requires approval:decide over it; '
        + 'a writer locks with sdd_host_lock_project once the design is approved on its review page',
    );
  }
  // The tree the way the lock would validate it: errors refuse, naming the count and each code.
  hostedLock.assertApprovable(cfg, project);
  // The admin plane's lock is a human approver's: it approves the design as it stands as it
  // locks, as a local `wairon lock` does, with the caller as approver and no review required.
  const expected = hostedLock.identity(cfg, project);
  const approvedBy = principal.subject
    ? approver(principal.subject)
    : { id: 'master', name: 'instance master credential', source: 'hosted' as const };
  return hostedLock.execute(cfg, project, approvedBy, expected).record;
}

/**
 * The root a lifecycle action concerns: the record's own root — a member
 * record's derived from its parent's root and memberPath (stage 7: a member is
 * a record of its own, so no qualifier exists).
 */
function boundLifecycleRoot(cfg: HostConfig, projectId: string): string {
  const root = existingProjectRoot(cfg.dataDir, projectId);
  if (!root) throw new Error(`Unknown project "${projectId}".`);
  return root;
}

/** The record's repository scope: its family root's repository root and its own .wai/ pathspec. */
function repositoryScopeOf(cfg: HostConfig, projectId: string): RepositoryScope {
  const scope = projectRepositoryScope(cfg.dataDir, projectId);
  if (!scope) throw new Error(`Unknown project "${projectId}".`);
  return scope;
}

// ── Git backing ─────────────────────────────────────────────────────────────
//
// The per-project binding is to the project's REAL repository: wairon manages
// ONLY the .wai/ tree inside it (commits are pathspec-scoped, never
// `git add -A`), so the repository is safely shared with the team's own code.

/** Bind a fresh project to its REAL repository (clones the remote onto an
 *  isolated working branch). Binding is project administration. */
/** The per-project git connection's own PAT lives under this secret key; the
 *  binding resolves it first, then the shared instance-wide `git-token`. */
export function projectGitCredentialKey(project: string): string {
  return `git-project:${project}`;
}

export function enableGit(
  cfg: HostConfig,
  credential: string | null,
  project: string,
  remote: string,
  branch: string,
  pat?: string,
): HostedProjectRecord {
  const principal = requirePrincipal(cfg, credential);
  if (authorize(cfg.dataDir, principal, 'project:admin', 'project', project).value !== 'yes') {
    throw new AdminAuthError('Forbidden — binding a repository requires project:admin over the project');
  }
  if (existingProjectRoot(cfg.dataDir, project)) {
    throw new Error(`Project "${project}" already exists; destroy it first to git-enable a fresh clone.`);
  }
  // A PAT supplied inline becomes this connection's own credential (project:admin
  // over the project authorizes storing its scoped git secret). Stored BEFORE the
  // clone so authentication is available; a connection without a PAT falls back
  // to the shared git-token.
  let credentialRef: string | undefined;
  if (pat && pat.trim()) {
    credentialRef = projectGitCredentialKey(project);
    secretStore.setSecret(credentialRef, pat.trim());
  }
  const rec = createProjectRecord(cfg.dataDir, project); // empty dir + record (no native provisioning)
  // The clone authenticates with the token the host resolves and hands in: the
  // connection's own PAT when it has one, else the shared git-token.
  const token = resolveGitToken(credentialRef);
  runWithProjectRoot(rec.rootPath, () => hostGit.enable(remote, branch || 'main', token, credentialRef));
  return rec;
}

/** Disable git backing for a project (clears the binding; the checkout stays). */
export function disableGit(cfg: HostConfig, credential: string | null, project: string): void {
  const principal = requirePrincipal(cfg, credential);
  if (authorize(cfg.dataDir, principal, 'project:admin', 'project', project).value !== 'yes') {
    throw new AdminAuthError('Forbidden — unbinding a repository requires project:admin over the project');
  }
  const root = existingProjectRoot(cfg.dataDir, project);
  if (!root) throw new Error(`Unknown project "${project}".`);
  runWithProjectRoot(root, () => hostGit.disable());
}

/** Sync a project's default branch into its working branch. */
export function syncGit(cfg: HostConfig, credential: string | null, project: string): void {
  const principal = requirePrincipal(cfg, credential);
  if (authorize(cfg.dataDir, principal, 'project:write', 'project', project).value !== 'yes') {
    throw new AdminAuthError('Forbidden — syncing a project\'s repository requires project:write over it');
  }
  const root = existingProjectRoot(cfg.dataDir, project);
  if (!root) throw new Error(`Unknown project "${project}".`);
  runWithProjectRoot(root, () => hostGit.sync());
}

/**
 * Publish a DELIBERATE, SCOPED backup commit through the project's family
 * repository: a family root stages ONLY its .wai/, a member ONLY its own
 * <path>/.wai/ (or the finer .../specs/<subsystem>/ when given), commit, and
 * push. Never `git add -A`, never a parent's or sibling member's tree, never
 * source code. A clean scope publishes nothing. A member's own history is the
 * family log filtered to its pathspec.
 */
export function commitProject(
  cfg: HostConfig,
  credential: string | null,
  project: string,
  subsystem?: string,
  message?: string,
): GitPublish {
  const principal = requirePrincipal(cfg, credential);
  if (authorize(cfg.dataDir, principal, 'project:write', 'project', project).value !== 'yes') {
    throw new AdminAuthError('Forbidden — committing a project\'s specs requires project:write over it');
  }
  // Step 5: the family repository and the project's own .wai/ pathspec — a
  // member commits through its family root's repository, confined to its tree.
  const scope = repositoryScopeOf(cfg, project);
  // Step 6: narrow to one subsystem when given; default the message.
  const pathspecs = subsystem ? scope.pathspecs.map((p) => `${p}specs/${subsystem}/`) : scope.pathspecs;
  const msg =
    message ??
    `wairon commit: ${project}${subsystem ? ` (${subsystem})` : ''} @ ${new Date().toISOString()}`;
  // Step 7.
  return runWithProjectRoot(scope.repositoryRoot, () => hostGit.publish(msg, pathspecs));
}

/** Read a project's git-backing status (remote/branch, sync setting, scoped
 *  .wai/ dirtiness). A read; not audited. */
export function getGitBinding(cfg: HostConfig, credential: string | null, project: string): GitBackingStatus {
  const principal = requirePrincipal(cfg, credential);
  if (authorize(cfg.dataDir, principal, 'project:admin', 'project', project).value !== 'yes') {
    throw new AdminAuthError('Forbidden — reading a project\'s git binding requires project:admin over it');
  }
  const root = existingProjectRoot(cfg.dataDir, project);
  if (!root) throw new Error(`Unknown project "${project}".`);
  return runWithProjectRoot(root, () => hostGit.status());
}

/** Persist a project's periodic-sync setting (interval + skip-if-clean; an
 *  absent interval disables periodic sync). Binding administration. */
export function configureGitSync(
  cfg: HostConfig,
  credential: string | null,
  project: string,
  periodicSyncMinutes?: number,
  skipIfClean?: boolean,
): void {
  const principal = requirePrincipal(cfg, credential);
  if (authorize(cfg.dataDir, principal, 'project:admin', 'project', project).value !== 'yes') {
    throw new AdminAuthError('Forbidden — configuring the periodic sync requires project:admin over the project');
  }
  const root = existingProjectRoot(cfg.dataDir, project);
  if (!root) throw new Error(`Unknown project "${project}".`);
  runWithProjectRoot(root, () => hostGit.configureSync(periodicSyncMinutes, skipIfClean));
}

/**
 * Pre-authorized sweep for the host supervisor's periodic backup timer — NO
 * authentication; never exposed on any portal. For each git-bound FAMILY ROOT
 * whose binding enables periodic sync and whose interval has elapsed, publish
 * one commit+push covering the family's pathspecs (its own .wai/ and every
 * member record's <path>/.wai/); a clean family commits nothing (the scoped
 * commit is skip-if-clean by construction). A member record has no repository
 * of its own and is never iterated alone. One family's failure never aborts
 * the sweep.
 */
export function runPeriodicGitSync(cfg: HostConfig): void {
  // Steps 1-2: every family root record.
  for (const rec of listProjectRecords(cfg.dataDir).filter((r) => !r.parentProjectId)) {
    try {
      // Step 3: the family root's root and the family's pathspecs.
      const pathspecs = familyPathspecs(cfg, rec.id);
      runWithProjectRoot(rec.rootPath, () => {
        // Steps 4-5.
        const backing = hostGit.status();
        if (!backing.enabled || backing.periodicSyncMinutes === undefined) return;
        const due =
          backing.lastSyncAt === undefined ||
          Date.now() - Date.parse(backing.lastSyncAt) >= backing.periodicSyncMinutes * 60_000;
        if (!due) return;
        // A memberless family's dirtiness is the root's .wai/ status; a family
        // with members is judged by the scoped commit itself.
        if (backing.skipIfClean !== false && backing.dirty !== true && pathspecs.length === 1) return;
        // Step 6.
        hostGit.publish(`wairon periodic sync: ${rec.id} @ ${new Date().toISOString()}`, pathspecs);
      });
    } catch (err) {
      console.error(
        `[git-sync] periodic publish failed for "${rec.id}": ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }
}

/** A family's pathspecs at its root's repository: the root's .wai/ and every member record's <path>/.wai/. */
function familyPathspecs(cfg: HostConfig, familyRootId: string): string[] {
  const specs = listFamilyRecords(cfg.dataDir, familyRootId)
    .flatMap((r) => projectRepositoryScope(cfg.dataDir, r.id)?.pathspecs ?? []);
  return [...new Set(specs)];
}

// ── Secrets (runtime-configurable integration tokens) ─────────────────────────

export function setSecret(_cfg: HostConfig, credential: string | null, key: string, value: string): void {
  requireAdmin(credential);
  secretStore.setSecret(key, value);
}

export function listSecrets(_cfg: HostConfig, credential: string | null): string[] {
  requireAdmin(credential);
  return listSecretKeys();
}

// ── Spec-tree transfer (.waitree) ─────────────────────────────────────────
//
// The hosted half of local↔hosted migration. A member is exported and
// imported by its own record id: its own tree is bound.

/**
 * Pack a hosted project's spec tree into a .waitree archive. Requires
 * project:read — the same grant that already reads every spec individually, so
 * a bulk export grants nothing new.
 */
export function exportProjectTree(
  cfg: HostConfig,
  credential: string | null,
  project: string,
  includeDerived?: boolean,
  allowPartial?: boolean,
): TreeExportResult {
  const principal = requirePrincipal(cfg, credential);
  if (authorize(cfg.dataDir, principal, 'project:read', 'project', project).value !== 'yes') {
    throw new AdminAuthError("Forbidden — exporting a project's spec tree requires project:read over it");
  }
  // Step 5: the project's own root — a member's own root when it is a member record.
  const root = boundLifecycleRoot(cfg, project);
  return runWithProjectRoot(root, () => hostCore.exportSpecTree(includeDerived, allowPartial));
}

/**
 * Replace a hosted project's spec tree from a .waitree archive. Requires
 * project:admin — deliberately above project:write, because this replaces the
 * whole design rather than editing one spec. Executable entries are ALWAYS
 * refused: the archive arrived over the wire, and executable doctrine installs
 * only through the trusted filesystem (the same rule the pack surface applies).
 */
export function importProjectTree(
  cfg: HostConfig,
  credential: string | null,
  project: string,
  archive: Uint8Array,
  replaceExisting?: boolean,
): TreeImportResult {
  const principal = requirePrincipal(cfg, credential);
  if (authorize(cfg.dataDir, principal, 'project:admin', 'project', project).value !== 'yes') {
    throw new AdminAuthError("Forbidden — importing a project's spec tree requires project:admin over it");
  }
  // An archive may carry approval records; only someone who may approve the
  // project brings one in. Anyone else imports the design unapproved.
  const mayApprove = authorize(cfg.dataDir, principal, 'approval:decide', 'project', project).value === 'yes';
  // Step 6: the project's root — a member's own root when it is a member record.
  const root = boundLifecycleRoot(cfg, project);
  let result: TreeImportResult;
  try {
    // Step 7: import within that scope, executable entries always refused.
    result = runWithProjectRoot(root, () =>
      hostCore.importSpecTree(archive, {
        destDir: root,
        replaceExisting: replaceExisting === true,
        refuseExecutableEntries: true,
        dropApprovals: !mayApprove,
      }),
    );
  } catch (failure) {
    // Step 8: a failed import raises its failure with every path restated relative to the project's root.
    throw failureRelativeTo(root, failure);
  }
  // Step 8: every path in the answer restated relative to the project's root.
  return importResultRelativeTo(root, result);
}

/** How a path outside a hosted project's root is named in an answer: never by its instance path. */
export const OUTSIDE_PROJECT = '<outside the project>';

/**
 * A path restated relative to a hosted project's root, in forward slashes:
 * the root itself is `.`, and a path outside it is named as outside the
 * project. No hosted door answers an instance path.
 */
export function pathRelativeTo(root: string, target: string): string {
  const rel = path.relative(root, target);
  if (rel === '') return '.';
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return OUTSIDE_PROJECT;
  return rel.split(path.sep).join('/');
}

/** A character a path can hold, separators included: a spelling that follows one is inside a longer path. */
const PATH_CHAR = /[\w.\-~/\\]/;
/**
 * Prefixes that wrap an absolute path and end in a separator: a file URL
 * (`file:///C:/x`, `file:///data/x`, whose path keeps its leading `/`) and a
 * Windows long-path or device prefix before a drive (`\\?\C:\x`, `\\.\C:\x`).
 */
const PATH_PREFIXES = /file:\/\/(?=\/[A-Za-z]:[\\/])\/|file:\/\/(?=\/)|\\\\[?.]\\(?=[A-Za-z]:[\\/])/gi;
/** A character that closes a quoted, bracketed or listed path: a spelling it follows has ended. */
const CLOSES_PATH = /["'`)\]}>,;:]/;
/** The words for the root itself where `.` would run into the sentence's own full stop. */
const PROJECT_ROOT = 'the project root';

/**
 * Text with every spelling of a hosted project's root taken out: a path
 * beneath it reads relative in forward slashes, the root itself as `.` (or
 * as "the project root" where a full stop follows it); any other path on the
 * root's volume under its topmost folder (a sibling project, a backup beside
 * the root) is named as outside the project. Only whole path segments match,
 * so the root `/data/projects/p1` never rewrites `/data/projects/p10/x`;
 * both separators are matched, and case-folded where the volume folds case.
 *
 * A spelling counts as the whole folder only when what follows it cannot
 * continue the folder's name: a separator, the end of the text, a character
 * that closes a quoted, bracketed or listed path (a quote or backtick, or one
 * of `) ] } > , ; :`), or
 * a full stop that itself ends the text or is followed by whitespace or one
 * of those closers. Anything else — a letter of any script, a digit, `+`,
 * `(`, a space — may be the rest of a sibling's name (`p1 copy`, `p1+old`,
 * `p1é`), so it is never read as the root; a sibling caught that way still
 * falls to the topmost-folder pass and is named as outside the project. The
 * cost is that a root followed by a bare space is named as outside the
 * project too: the text never leaks an instance path, at worst it
 * under-claims one.
 */
export function textRelativeTo(root: string, text: string): string {
  const resolved = path.resolve(root);
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  // A path may arrive wrapped in a prefix that ends in a separator (a file URL,
  // a Windows long-path or device prefix); the prefix is dropped first so the
  // path's own boundary rule applies and the wrapped spelling never leaks.
  let out = text.replace(PATH_PREFIXES, '');
  for (const spelling of spellingsOf(resolved)) {
    out = replaceAtBoundaries(out, spelling, fold, (next) => {
      if (next.ends === 'separator') return { replacement: forwardSlashed(next.rest.slice(1)) || '.', consumed: next.rest.length };
      return { replacement: next.ends === 'fullStop' ? PROJECT_ROOT : '.', consumed: 0 };
    });
  }
  const top = topFolderOf(resolved);
  if (top === null) return out;
  for (const spelling of spellingsOf(top)) {
    out = replaceAtBoundaries(out, spelling, fold, (next) => ({ replacement: OUTSIDE_PROJECT, consumed: next.rest.length }));
  }
  return out;
}

/** A relative path written in forward slashes, as pathRelativeTo writes one. */
function forwardSlashed(relative: string): string {
  return relative.replace(/\\/g, '/');
}

/** A path's spellings with either separator, the longest first. */
function spellingsOf(resolved: string): string[] {
  return [...new Set([resolved, resolved.split(path.sep).join('/'), resolved.split(path.sep).join('\\')])]
    .sort((a, b) => b.length - a.length);
}

/** The topmost folder holding `resolved` below its volume's root (`/data` for `/data/projects/p1`), or null for a volume root. */
function topFolderOf(resolved: string): string | null {
  if (path.dirname(resolved) === resolved) return null;
  let at = resolved;
  while (path.dirname(path.dirname(at)) !== path.dirname(at)) at = path.dirname(at);
  return at;
}

/** What follows a matched spelling: how the folder's name ends, and the rest of that path (to whitespace, a quote, or trailing punctuation). */
interface AfterMatch {
  ends: 'separator' | 'closed' | 'fullStop';
  rest: string;
}

/** How the folder's name ends at `end`, or null where the next character may continue it (a sibling's longer name). */
function endingAt(text: string, end: number): AfterMatch['ends'] | null {
  const char = text[end];
  if (char === '/' || char === '\\') return 'separator';
  if (char === undefined || CLOSES_PATH.test(char)) return 'closed';
  const after = text[end + 1];
  if (char === '.' && (after === undefined || /\s/.test(after) || CLOSES_PATH.test(after))) return 'fullStop';
  return null;
}

/**
 * Whether `spelling` stands in `text` at `at`, compared code unit by code
 * unit — case-folded per unit where the volume folds case. The comparison
 * never indexes into a case-converted copy of the text: converting a whole
 * string can change its length (`İ` lowers to two units), which would put
 * every later index on the wrong character.
 */
function standsAt(text: string, at: number, spelling: string, fold: boolean): boolean {
  if (at + spelling.length > text.length) return false;
  for (let i = 0; i < spelling.length; i++) {
    const a = text[at + i];
    const b = spelling[i];
    if (a === b) continue;
    if (!fold || (a.toLowerCase() !== b.toLowerCase() && a.toUpperCase() !== b.toUpperCase())) return false;
  }
  return true;
}

/**
 * Every occurrence of a spelling that stands on path-segment boundaries —
 * not preceded by a path character, and ended as endingAt reads it —
 * replaced as `replace` decides; compared case-folded where the volume folds
 * case.
 */
function replaceAtBoundaries(
  text: string,
  spelling: string,
  fold: boolean,
  replace: (next: AfterMatch) => { replacement: string; consumed: number },
): string {
  let out = '';
  let from = 0;
  for (let at = 0; at + spelling.length <= text.length; at++) {
    if (at < from || !standsAt(text, at, spelling, fold)) continue;
    const end = at + spelling.length;
    const before = at > 0 ? text[at - 1] : undefined;
    const ends = endingAt(text, end);
    if ((before !== undefined && PATH_CHAR.test(before)) || ends === null) continue;
    let stop = end;
    while (stop < text.length && !/[\s"'`]/.test(text[stop])) stop++;
    while (stop > end && /[.,;:)\]]/.test(text[stop - 1])) stop--;
    const { replacement, consumed } = replace({ ends, rest: text.slice(end, stop) });
    out += text.slice(from, at) + replacement;
    from = end + consumed;
  }
  return out + text.slice(from);
}

/** Step 8: an import result whose every path is relative to the project's root. */
function importResultRelativeTo(root: string, result: TreeImportResult): TreeImportResult {
  const relative: TreeImportResult = { ...result, destDir: pathRelativeTo(root, result.destDir) };
  if (result.backupPath !== undefined) relative.backupPath = pathRelativeTo(root, result.backupPath);
  if (result.stagingLeftBehind !== undefined) relative.stagingLeftBehind = pathRelativeTo(root, result.stagingLeftBehind);
  return relative;
}

/**
 * Step 8: a failed import's failure with every path relative to the project's
 * root: a CommitFailure's leftovers and its cause's text, and any other
 * failure's message. The failure keeps its identity (name, class), so each
 * door still answers a CommitFailure as COMMIT_FAILED.
 */
function failureRelativeTo(root: string, failure: unknown): unknown {
  if (!(failure instanceof Error)) return failure;
  const commit = failure as Error & { cause?: unknown; leftovers?: unknown };
  if (failure.name === 'CommitFailure' && Array.isArray(commit.leftovers)) {
    const original = commit.cause;
    if (original instanceof Error) {
      const cause = new Error(textRelativeTo(root, original.message));
      cause.name = original.name;
      commit.cause = cause;
    } else if (original !== undefined) {
      commit.cause = textRelativeTo(root, String(original));
    }
    commit.leftovers = commit.leftovers.map((p) => pathRelativeTo(root, String(p)));
  }
  failure.message = textRelativeTo(root, failure.message);
  return failure;
}

// ── Diagrams ──────────────────────────────────────────────────────────────

/** Render a project's diagram artifact in the requested format. */
export function generateDiagram(cfg: HostConfig, credential: string | null, project: string, format: string): string {
  requireAdmin(credential);
  const root = existingProjectRoot(cfg.dataDir, project);
  if (!root) throw new Error(`Unknown project "${project}".`);
  // Steps 5-6: only the canvas draws relation health; the master credential's
  // reach is the whole instance, so the whole family and every hosted producer
  // its externals name are in reach.
  const relations = format === 'canvas' ? instanceRelations(cfg, project, root) : undefined;
  // Step 7.
  // renderDiagram refuses a format outside the set, so the raw string is handed on as is.
  return runWithProjectRoot(root, () => hostCore.renderDiagram(format as DiagramFormat, relations));
}

/** The family's relation health over a bound root, read with the whole instance in reach (the master credential's). */
function instanceRelations(cfg: HostConfig, project: string, root: string): ReturnType<typeof familyRelations> {
  const familyRoot = listFamilyRecords(cfg.dataDir, project)[0];
  const reach = {
    topRoot: familyRoot?.rootPath || root,
    parentReach: true,
    hostedLookup: (id: string): string | null => existingProjectRoot(cfg.dataDir, id),
  };
  return runWithProjectBinding(root, reach, () => familyRelations());
}

/** Same as generateDiagram; the HTTP layer sets a download disposition. */
export function downloadDiagram(cfg: HostConfig, credential: string | null, project: string, format: string): string {
  return generateDiagram(cfg, credential, project, format);
}

/** Mint a short-lived signed relative link to view the project's canvas in a browser. */
export function diagramViewLink(cfg: HostConfig, credential: string | null, project: string): string {
  requireAdmin(credential);
  if (!existingProjectRoot(cfg.dataDir, project)) throw new Error(`Unknown project "${project}".`);
  return `/view/diagram?token=${signViewToken(project, 'canvas')}`;
}


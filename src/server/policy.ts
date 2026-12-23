import { files } from '../io/index.js';
import * as path from 'path';
import { runWithProjectBinding, runWithProjectRoot, replaceFile, readJsonForUpdate } from '../utils/fs.js';
import { withFileLock } from '../utils/file-lock.js';
import { parseYaml } from '../utils/yaml.js';
import type { ProjectConfig } from '../models/project.js';
import { impactHeadline, type PackCandidate, type PackDoctrine, type PackImpact } from '../models/pack-impact.js';
import { authenticateCredential } from './auth.js';
import { UnauthenticatedError, ForbiddenError } from './errors.js';
import { executeApprovedAllocate, executeApprovedCreate, executeApprovedRelease } from './admin.js';
import { pathRelativeTo, textRelativeTo } from './project-relative.js';
import { existingProjectRoot, listFamilyRecords, resolveProjectRoot } from './projects.js';
import { authorize } from './authorization.js';
import { appendAuditEvent, effectiveAuditPolicy } from './audit.js';
import * as packs from './packs.js';
import * as hostCore from './adapters/core.js';
import * as hostValidator from './adapters/validator.js';
import { computeApprovalId } from './adapters/validator.js';
import type { CloneHostedRecords, CloneReport, CloneRequest } from '../core/clone-plan.js';
import type {
  AuditEvent,
  AuditLevel,
  AvailableProfile,
  GovernedProjectCreation,
  HostConfig,
  HostExposurePolicy,
  HostedCloneResult,
  HostedProjectRecord,
  IdentityProviderConfig,
  InstancePackPolicy,
  PackResolution,
  PolicyEvaluationResult,
  ResolvedGlobalPack,
  Principal,
  PrincipalSubject,
  ProjectCloneRequest,
  ProjectConfigView,
  ProjectInitRequest,
  ProjectProfileSelection,
} from './types.js';

// ---------------------------------------------------------------------------
// Pack/Profile Policy plane (sdd_host) — Phase 3
//
// Two layers live here, mirroring the spec tree:
//
//   1. Policy Repository (store + registry + facade) — the durable,
//      single-record instance pack/profile policy at <dataDir>/pack-policy.json.
//      Exported as getPackPolicyRecord / setPackPolicyRecord: pure storage, no
//      authorization, no null-substitution. The registry stamps updatedAt
//      server-side and preserves the orchestrator-supplied updatedBy; writes go
//      through write-temp-then-rename; a missing file reads as null and malformed
//      JSON fails with a storage error naming the path (losing a persisted policy
//      would silently relax enforcement).
//
//   2. Project Policy Orchestrator + Portal — profile-aware project init and
//      pack/profile policy enforcement. Credential-bearing methods authenticate
//      and authorize by Principal grants; two pre-authorized entries
//      (executeApprovedInit, evaluateInitRequest) serve the project-lifecycle approval
//      chain and are never portal-exposed. A null active policy resolves to the
//      documented PERMISSIVE_DEFAULT_POLICY. Audit appends are best-effort and
//      never fail the primary action. A project's configuration — its pack
//      registrations, projectType and recorded profile selection — is read and
//      written only through the host core adapter.
// ---------------------------------------------------------------------------

// ── Policy Repository: single-record storage facade ─────────────────────────

function packPolicyPath(dataDir: string): string {
  return path.join(dataDir, 'pack-policy.json');
}

/**
 * policy_store.load. Read the single persisted active policy record. A missing
 * file yields null (no policy ever configured — the orchestrator substitutes the
 * permissive default); an unreadable file or structurally invalid JSON fails with
 * a storage error naming the path.
 */
function storeLoadPackPolicy(dataDir: string): InstancePackPolicy | null {
  const p = packPolicyPath(dataDir);
  let raw: string;
  try {
    raw = files.readText(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Failed to read pack policy store at ${p}: ${(e as Error).message}`);
  }
  try {
    return JSON.parse(raw) as InstancePackPolicy;
  } catch (e) {
    throw new Error(`Pack policy store at ${p} contains malformed JSON: ${(e as Error).message}`);
  }
}

/**
 * policy_store.updatePackPolicy. Under pack-policy.json's write lock, read the
 * active record fresh (null when absent; unreadable or malformed throws and
 * nothing is written), apply the change and replace the file atomically, so a
 * persistence failure leaves the previous record intact. Answers the record written.
 */
function updatePackPolicy(
  dataDir: string,
  change: (current: InstancePackPolicy | null) => InstancePackPolicy,
): InstancePackPolicy {
  const p = packPolicyPath(dataDir);
  files.ensureDir(path.dirname(p));
  return withFileLock(p, () => {
    const next = change(readJsonForUpdate<InstancePackPolicy | null>(p, null));
    replaceFile(p, JSON.stringify(next, null, 2) + '\n');
    return next;
  });
}

/**
 * policy_registry.setPackPolicy. Stamp updatedAt server-side (preserving the
 * orchestrator-supplied updatedBy and the caller's lists/posture verbatim),
 * replace the active record, and return the stored policy.
 */
function registrySetPackPolicy(dataDir: string, policy: InstancePackPolicy): InstancePackPolicy {
  const stored: InstancePackPolicy = { ...policy, updatedAt: new Date().toISOString() };
  updatePackPolicy(dataDir, () => stored);
  return stored;
}

/** policy_repository.getPackPolicy: forwards to the policy store. */
export function getPackPolicyRecord(dataDir: string): InstancePackPolicy | null {
  return storeLoadPackPolicy(dataDir);
}

/** policy_repository.setPackPolicy: forwards to the policy registry. */
export function setPackPolicyRecord(dataDir: string, policy: InstancePackPolicy): InstancePackPolicy {
  return registrySetPackPolicy(dataDir, policy);
}

// ── exposure-policy storage (third policy collection) ────────────────────────
//
// The instance EXPOSURE policy (webUiEnabled/requireTls posture) joins the
// policy repository as its third file-backed collection at
// <dataDir>/exposure-policy.json — the same file the HTTP gate reads, now with
// a proper read/replace path so the web admin surface can edit it.

function exposurePolicyPath(dataDir: string): string {
  return path.join(dataDir, 'exposure-policy.json');
}

/** The compatible default exposure posture: everything mounted on the loopback
 *  admin listener (matching pre-exposure-policy behavior), TLS required, and the
 *  unified web UI OFF — a NEW public surface stays opt-in, so an existing
 *  instance is entirely unaffected until an operator turns it on. */
const COMPATIBLE_DEFAULT_EXPOSURE: HostExposurePolicy = {
  adminApiMode: 'enabled',
  adminUiEnabled: true,
  identityApiEnabled: true,
  landscapeApiEnabled: true,
  projectPolicyApiEnabled: true,
  cliControlEnabled: true,
  requireTls: true,
  operationsApiEnabled: true,
  webUiEnabled: false,
};

/** The effective exposure posture for a partial override: each flag the
 *  override sets wins, and every unset flag keeps the compatible default. */
export function effectiveExposure(override?: Partial<HostExposurePolicy> | null): HostExposurePolicy {
  return { ...COMPATIBLE_DEFAULT_EXPOSURE, ...(override ?? {}) };
}

/** Refuse an adminApiMode other than enabled or disabled, naming where it was found. */
function assertAdminApiMode(value: unknown, where: string): void {
  if (value === undefined || value === 'enabled' || value === 'disabled') return;
  throw new Error(
    `${where} names adminApiMode ${JSON.stringify(value)}, which is not a value - it must be "enabled" or "disabled" ` +
      '(where the admin API listens is the admin bind address, not this mode)',
  );
}

/**
 * policy_repository.getExposurePolicy: forwards to the policy store. The
 * persisted instance exposure policy, or null when none has ever been configured
 * (callers substitute the safe default — web UI off, TLS required).
 */
export function getExposurePolicyRecord(dataDir: string): HostExposurePolicy | null {
  return storeLoadExposurePolicy(dataDir);
}

/**
 * policy_store.loadExposure. Read exposure-policy.json fresh: null when absent;
 * an unreadable file, structurally invalid JSON or an adminApiMode other than
 * enabled or disabled fails with a storage error naming the path.
 */
function storeLoadExposurePolicy(dataDir: string): HostExposurePolicy | null {
  const p = exposurePolicyPath(dataDir);
  let raw: string;
  try {
    raw = files.readText(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Failed to read exposure policy store at ${p}: ${(e as Error).message}`);
  }
  let parsed: HostExposurePolicy;
  try {
    parsed = JSON.parse(raw) as HostExposurePolicy;
  } catch (e) {
    throw new Error(`Exposure policy store at ${p} contains malformed JSON: ${(e as Error).message}`);
  }
  assertAdminApiMode(parsed?.adminApiMode, `Exposure policy store at ${p}`);
  return parsed;
}

/** policy_repository.setExposurePolicy: forwards to the policy registry. */
export function setExposurePolicyRecord(dataDir: string, policy: HostExposurePolicy): HostExposurePolicy {
  return registrySetExposurePolicy(dataDir, policy);
}

/** policy_registry.setExposurePolicy. Persist the instance exposure policy wholesale via write-temp-then-rename
 *  and return it. No stamping — the exposure posture is a plain settings object. */
function registrySetExposurePolicy(dataDir: string, policy: HostExposurePolicy): HostExposurePolicy {
  const p = exposurePolicyPath(dataDir);
  assertAdminApiMode(policy?.adminApiMode, `The exposure policy for ${p}`);
  return updateExposurePolicy(dataDir, () => policy);
}

/**
 * policy_store.updateExposurePolicy. Under exposure-policy.json's write lock,
 * read the record fresh (null when absent; unreadable or malformed throws and
 * nothing is written), apply the change and replace the file atomically.
 * Answers the record written.
 */
function updateExposurePolicy(
  dataDir: string,
  change: (current: HostExposurePolicy | null) => HostExposurePolicy,
): HostExposurePolicy {
  const p = exposurePolicyPath(dataDir);
  files.ensureDir(path.dirname(p));
  return withFileLock(p, () => {
    const next = change(readJsonForUpdate<HostExposurePolicy | null>(p, null));
    replaceFile(p, JSON.stringify(next, null, 2) + '\n');
    return next;
  });
}

/**
 * The documented permissive default the ORCHESTRATOR substitutes for a null
 * active policy (empty pack lists, requireProfileSelection false, enforcementMode
 * 'warn'). Never persisted and never returned by the storage facade — a null
 * record stays null at the repository boundary.
 */
export const PERMISSIVE_DEFAULT_POLICY: InstancePackPolicy = {
  id: 'permissive-default',
  requiredGlobalPacks: [],
  defaultProjectPacks: [],
  allowedProfileIds: [],
  requiredProfileIds: [],
  blockedPackNames: [],
  requireProfileSelection: false,
  enforcementMode: 'warn',
  updatedAt: '',
};

/** The active policy or the permissive default when none has ever been configured. */
function effectivePolicy(dataDir: string): InstancePackPolicy {
  return getPackPolicyRecord(dataDir) ?? PERMISSIVE_DEFAULT_POLICY;
}

// ── Policy Repository: identity-provider (SSO) collection storage ─────────────
//
// The same policy store also holds the identity-provider (SSO) configuration
// collection, file-backed at <dataDir>/identity-providers.json. Same storage
// discipline as the pack policy: a missing file reads as an empty collection,
// malformed JSON fails with a storage error naming the path (losing a provider
// would silently disable sign-in), and writes go through write-temp-then-rename.
// The registry stamps updatedAt server-side and persists only a clientSecretRef
// into the host secret mechanism — never a raw client secret — so the whole
// config is whitelist-projected to the persisted type before it is written.

function identityProvidersPath(dataDir: string): string {
  return path.join(dataDir, 'identity-providers.json');
}

/**
 * Whitelist-project an identity-provider config to exactly the fields the type
 * defines, dropping anything outside it (e.g. a raw clientSecret an caller might
 * have attached) so no secret is ever persisted; clientSecretRef is preserved
 * verbatim. Optional fields are copied only when present.
 */
function sanitizeIdentityProvider(config: IdentityProviderConfig): IdentityProviderConfig {
  const clean: IdentityProviderConfig = {
    id: config.id,
    enabled: config.enabled,
    updatedAt: config.updatedAt,
  };
  if (config.displayName !== undefined) clean.displayName = config.displayName;
  if (config.issuerUrl !== undefined) clean.issuerUrl = config.issuerUrl;
  if (config.clientId !== undefined) clean.clientId = config.clientId;
  if (config.clientSecretRef !== undefined) clean.clientSecretRef = config.clientSecretRef;
  if (config.allowedDomains !== undefined) clean.allowedDomains = config.allowedDomains;
  if (config.adminGroupClaims !== undefined) clean.adminGroupClaims = config.adminGroupClaims;
  if (config.allowedRedirectUris !== undefined) clean.allowedRedirectUris = config.allowedRedirectUris;
  if (config.authorizationEndpoint !== undefined) clean.authorizationEndpoint = config.authorizationEndpoint;
  if (config.tokenEndpoint !== undefined) clean.tokenEndpoint = config.tokenEndpoint;
  if (config.jwksUri !== undefined) clean.jwksUri = config.jwksUri;
  if (config.userinfoEndpoint !== undefined) clean.userinfoEndpoint = config.userinfoEndpoint;
  return clean;
}

/**
 * policy_store.updateIdentityProviders. Under identity-providers.json's write
 * lock, read the collection fresh (absent is empty; unreadable or malformed
 * throws and nothing is written), apply the change and replace the file
 * atomically. Answers the collection written.
 */
function updateIdentityProviders(
  dataDir: string,
  change: (records: IdentityProviderConfig[]) => IdentityProviderConfig[],
): IdentityProviderConfig[] {
  const p = identityProvidersPath(dataDir);
  files.ensureDir(path.dirname(p));
  return withFileLock(p, () => {
    // Re-projecting every record drops fields the type no longer defines (e.g. a legacy providerType).
    const next = change(readJsonForUpdate<IdentityProviderConfig[]>(p, [])).map(sanitizeIdentityProvider);
    replaceFile(p, JSON.stringify(next, null, 2) + '\n');
    return next;
  });
}

/** policy_repository.listIdentityProviders: forwards to the policy store. */
export function listIdentityProviderRecords(dataDir: string): IdentityProviderConfig[] {
  return storeLoadIdentityProviders(dataDir);
}

/**
 * policy_store.loadIdentityProviders. Read identity-providers.json fresh. A
 * missing file yields an empty collection (none ever configured); an unreadable
 * file or structurally invalid JSON fails with a storage error naming the path
 * (losing a persisted provider would silently disable sign-in).
 */
function storeLoadIdentityProviders(dataDir: string): IdentityProviderConfig[] {
  const p = identityProvidersPath(dataDir);
  let raw: string;
  try {
    raw = files.readText(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`Failed to read identity provider store at ${p}: ${(e as Error).message}`);
  }
  try {
    // A stored record may carry fields the type no longer defines (e.g. a legacy providerType): ignored.
    return (JSON.parse(raw) as IdentityProviderConfig[]).map(sanitizeIdentityProvider);
  } catch (e) {
    throw new Error(`Identity provider store at ${p} contains malformed JSON: ${(e as Error).message}`);
  }
}

/** policy_repository.upsertIdentityProvider: forwards to the policy registry. */
export function upsertIdentityProviderRecord(
  dataDir: string,
  config: IdentityProviderConfig,
): IdentityProviderConfig {
  return registryUpsertIdentityProvider(dataDir, config);
}

/**
 * policy_registry.upsertIdentityProvider.
 * Create or update one identity-provider configuration by id: stamp updatedAt
 * server-side, whitelist-project the config to the persisted type (dropping any
 * field outside it so a raw client secret can never be written, preserving
 * clientSecretRef verbatim), insert or replace it in place within the collection,
 * persist the whole collection via write-temp-then-rename, and return the stored
 * config. A persistence failure leaves the previous collection intact.
 */
function registryUpsertIdentityProvider(
  dataDir: string,
  config: IdentityProviderConfig,
): IdentityProviderConfig {
  const stored = sanitizeIdentityProvider({ ...config, updatedAt: new Date().toISOString() });
  updateIdentityProviders(dataDir, (records) => {
    const idx = records.findIndex((c) => c.id === stored.id);
    return idx >= 0 ? records.map((c, i) => (i === idx ? stored : c)) : [...records, stored];
  });
  return stored;
}

/** policy_repository.removeIdentityProvider: forwards to the policy registry. */
export function removeIdentityProviderRecord(dataDir: string, id: string): void {
  registryRemoveIdentityProvider(dataDir, id);
}

/**
 * policy_registry.removeIdentityProvider.
 * Remove one identity-provider configuration by id, rejecting an unknown id with a
 * not-found error; otherwise persist the reduced collection via
 * write-temp-then-rename. A persistence failure leaves the previous collection
 * intact.
 */
function registryRemoveIdentityProvider(dataDir: string, id: string): void {
  updateIdentityProviders(dataDir, (records) => {
    const next = records.filter((c) => c.id !== id);
    if (next.length === records.length) {
      throw new Error(`Identity provider "${id}" not found.`);
    }
    return next;
  });
}

// ── grant vocabulary + authorization helpers (mirrored from identity.ts) ─────
//
// '*' is the wildcard in BOTH projectId and permissions (per the grant model).
// A grant that ALSO names an orgUnitId is UNIT-scoped by intent even when its
// projectId is the '*' wildcard (the shape an operator enters for a delegated
// unit/department admin) — it must never satisfy an instance-wide check here
// (the `!orgUnitId` discipline of scope.ts / request.ts / web.ts and the
// canonical identity.ts helpers; keep this copy in lockstep).
//
// Project-scoped methods (evaluateProjectPolicy, reconcileProjectPolicy)
// authorize project:write over the project through permission rules — a
// unit admin is first-class over the projects placed in its subtree, because
// permission rules' leaf->root walk reaches their unit-scoped permission. Only the
// instance-WIDE capabilities (initializeProjectWithProfile, setPackPolicy)
// authorize at the instance root by design.

/** Creating a project is its own capability. */
const PROJECT_CREATE_CAPABILITY = 'project:create';
/** Writing a project's specs is the project:write capability. */
const PROJECT_WRITE_CAPABILITY = 'project:write';
const PROJECT_READ_CAPABILITY = 'project:read';
/** Managing the instance policy is the project:admin capability. */
const POLICY_MANAGE_CAPABILITY = 'project:admin';

// An instance-WIDE capability must resolve at the instance root: a unit- or
// project-scoped permission, however broad, does NOT confer instance-wide reach.
function carriesInstancePermission(cfg: HostConfig, principal: Principal, capability: string): boolean {
  return authorize(cfg.dataDir, principal, capability, 'instance', '').value === 'yes';
}

/** Authenticate the caller credential or throw (401-mapping). */
function requirePrincipal(cfg: HostConfig, credential: string | null): Principal {
  const principal = authenticateCredential(cfg.dataDir, credential);
  if (!principal.authenticated) throw new UnauthenticatedError();
  return principal;
}

// ── subject / audit helpers (mirrored from identity.ts / projectlifecycle.ts) ─

/** The stable subject for a principal: its resolved subject, or a synthesized
 *  service identity keyed by the credential's token id for legacy credentials. */
function principalSubject(principal: Principal): PrincipalSubject {
  return (
    principal.subject ?? { userId: 'token:' + principal.tokenId, kind: 'service', issuer: 'local' }
  );
}

/** The audit actor for the pre-authorized (no-principal) init path. */
const SYSTEM_SUBJECT: PrincipalSubject = { userId: 'system', kind: 'service', issuer: 'local' };

function buildAuditEvent(
  actor: PrincipalSubject,
  action: string,
  level: AuditLevel,
  category: string,
  over: Partial<AuditEvent> = {},
  tokenId?: string,
): AuditEvent {
  const event: AuditEvent = {
    id: '',
    timestamp: '',
    level,
    category,
    action,
    outcome: 'success',
    actor,
    ...over,
  };
  if (tokenId) event.tokenId = tokenId;
  return event;
}

/** Append a redacted audit event, best-effort: a failure is recorded as a server
 *  diagnostic and swallowed so an append can never fail the primary action. */
function tryAppendAudit(cfg: HostConfig, event: AuditEvent): void {
  try {
    appendAuditEvent(cfg.dataDir, event, effectiveAuditPolicy(cfg));
  } catch (err) {
    console.error(
      `[policy] audit append failed for "${event.action}": ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
}

// ── project config: read and written through the host core adapter ──────────
//
// A project's pack registrations, its governing projectType and its recorded
// profileSelection all live in its configuration, which this orchestrator reaches
// only through the host core adapter (the core portal's project config
// Repository). Every call binds the project's root first. Reads are
// schema-checked; each write changes one intent and keeps every other key,
// unknown ones included.

/** The project's configuration at its root, or null when it has none. */
function loadConfigAt(root: string): ProjectConfig | null {
  return runWithProjectRoot(root, () => hostCore.loadProjectConfig());
}

/** The governing projectType of a loaded configuration: 'backend' when there is none. */
function governingProjectType(config: ProjectConfig | null): string {
  return config?.projectType ?? 'backend';
}

/** Register a vendored pack's path reference in the project's configuration
 *  (appended only when absent). */
function registerPackRefAt(root: string, ref: string): void {
  runWithProjectRoot(root, () => hostCore.registerPackRef(ref));
}

/** Write the governing projectType into the project's configuration. */
function setProjectTypeAt(root: string, projectType: string): void {
  runWithProjectRoot(root, () => hostCore.setProjectType(projectType));
}

/** Record a profile selection in the project's configuration. */
function recordProfileSelectionAt(root: string, selection: ProjectProfileSelection): void {
  runWithProjectRoot(root, () => hostCore.recordProfileSelection(selection));
}

// ── pack registry helpers ────────────────────────────────────────────────────
//
// Applying required/default packs vendors the server-global declarative pack
// into the bound project through the pack registry's pre-authorized entries —
// the caller was already authorized for the initialization/reconciliation, so
// no credential is re-presented (same idiom as admin.ts executeApproved*). The
// registry only stores pack files; this orchestrator registers what it vendored.

/** The recognized enforcement postures; setPackPolicy rejects anything else so a
 *  typo can never silently disable enforcement or reconciliation. */
const PACK_ENFORCEMENT_MODES = ['warn', 'block', 'auto_reconcile'];

/** The policy's required ∪ default declarative pack names. */
function requiredDefaultNames(policy: InstancePackPolicy): string[] {
  return [...new Set([...policy.requiredGlobalPacks, ...policy.defaultProjectPacks])];
}

/** The active declarative pack names the loaded configuration registers for a
 *  project — canonical manifest names, so they compare directly against a
 *  resolved pack's identity. */
function installedPackNames(cfg: HostConfig, projectId: string, config: ProjectConfig | null): string[] {
  return packs.executeApprovedListProjectPacks(cfg, projectId, config).map((d) => d.name);
}

/** Vendor each resolved declarative pack into the project by its canonical name,
 *  registering the path reference each install reports — measuring each one
 *  first, against the configuration as it stands (after the packs this loop
 *  already applied), and answering those impacts in application order. A policy
 *  write is unattended, so nothing is shown first: the impacts are how its result
 *  states what it changed. Resolution (across both server-global tiers, both pack
 *  forms) and the unresolved report are the pack registry's job — see
 *  executeApprovedResolveGlobalPacks. */
function installResolvedPacks(cfg: HostConfig, projectId: string, root: string, resolution: PackResolution): PackImpact[] {
  const impacts: PackImpact[] = [];
  for (const pack of resolution.resolved) {
    impacts.push(measureResolvedPack(root, pack));
    const descriptor = packs.executeApprovedInstallProjectPack(cfg, projectId, pack.name, pack.content);
    registerPackRefAt(root, descriptor.ref);
  }
  return impacts;
}

// ── pack impacts (governance stage) ─────────────────────────────────────────
//
// Every policy write that applies a pack measures it first through the host
// validator adapter, writing nothing: the path reference the store would register
// with the resolved declarative content supplied as the manifest (nothing is
// vendored yet). The impacts ride the result and the audit event; nothing in them
// is judged — a pack that loosens wairon's checks is reported like any other.

/** A resolved pack's declarative content, read as the manifest a candidate supplies. */
function manifestOfContent(content: string) {
  return hostCore.parseDeclarativePack(parseYaml(content));
}

/** Measure applying one resolved server-global pack to the project, writing nothing. */
function measureResolvedPack(root: string, pack: ResolvedGlobalPack): PackImpact {
  const candidate: PackCandidate = { entry: `.wai/packs/${pack.name}.yaml`, manifest: manifestOfContent(pack.content) };
  return runWithProjectRoot(root, () => hostValidator.measurePackImpact(candidate));
}

/** Measure a governing-profile write before it happens: the projectType, and the
 *  pack the ensure step vendored to contribute it as the entry when it had to. */
function measureProfileStep(root: string, projectType: string, adoptedPackRef?: string): PackImpact {
  const candidate: PackCandidate = { projectType, ...(adoptedPackRef ? { entry: adoptedPackRef } : {}) };
  return runWithProjectRoot(root, () => hostValidator.measurePackImpact(candidate));
}

/** One impact as the audit records it: its identity, its doctrine changes counted
 *  by kind, its finding counts and both totals. The audit caps metadata, so the
 *  finding lists themselves stay in the returned result. */
function auditedImpact(impact: PackImpact): Record<string, unknown> {
  const doctrine: Record<string, number> = {};
  for (const c of impact.doctrine) doctrine[c.change] = (doctrine[c.change] ?? 0) + 1;
  const totals = (v: PackImpact['before']) => ({ errors: v.errors, warnings: v.warnings, notices: v.notices });
  return {
    pack: impact.pack,
    ...(impact.version ? { version: impact.version } : {}),
    doctrine,
    findings: { introduced: impact.findings.introduced.length, resolved: impact.findings.resolved.length, regraded: impact.findings.regraded.length },
    before: totals(impact.before),
    after: totals(impact.after),
  };
}

/** The pack names a ProjectInitRequest's profile selection carries. */
function requestPackNames(request: ProjectInitRequest): string[] {
  const sel = request.profileSelection;
  if (!sel) return [];
  return [...new Set([...(sel.requiredPackNames ?? []), ...(sel.defaultPackNames ?? [])])];
}

// ── governing profile: classification + candidate choice ─────────────────────
//
// projectType is what actually GOVERNS a project (the profile whose doctrine the
// validator enforces); profileSelection is only the RECORD of what was chosen. The
// two used to drift freely — a selection could be recorded and never applied — so
// every path that reports or repairs the governing profile shares these two reads.

/**
 * Classify a recorded projectType against a project-scoped profile catalog: where
 * it comes from, and whether it resolves to a governing profile at all.
 *
 * 'builtin' covers both a built-in architectural profile and a composite project
 * kind (a legal projectType carrying no doctrine of its own — and absent from the
 * catalog, which lists profiles only). Otherwise only a catalog entry INSTALLED in
 * this project resolves: a profile contributed solely by a not-yet-adopted
 * server-global pack is NOT governing, and a source is reported only when the value
 * really resolves.
 */
function classifyProfile(
  projectType: string,
  catalog: AvailableProfile[],
): { source?: string; resolvable: boolean } {
  if (
    hostValidator.builtinProfileIds().includes(projectType) ||
    hostValidator.builtinProjectKinds().includes(projectType)
  ) {
    return { source: 'builtin', resolvable: true };
  }
  const installed = catalog.find((p) => p.id === projectType && p.installed);
  if (installed) return { source: installed.source, resolvable: true };
  return { resolvable: false };
}

/**
 * The first candidate id this instance can actually apply as a projectType: a known
 * composite project kind, or an entry in the project-scoped catalog — installed OR
 * adoptable, because the ensure seam vendors an adoptable profile's contributing
 * pack before the id is written. Undefined when no candidate qualifies, which is
 * reported (and audited) rather than throwing: a selection the instance cannot
 * resolve must never fail project creation.
 */
function firstApplicableProfileId(candidates: string[], catalog: AvailableProfile[]): string | undefined {
  const kinds = hostValidator.builtinProjectKinds();
  const catalogIds = new Set(catalog.map((p) => p.id));
  return candidates.find((id) => kinds.includes(id) || catalogIds.has(id));
}

/** The recorded selection ids that are NOT the given governing profile — the honest
 *  remainder. projectType takes exactly one profile, so a multi-id selection always
 *  leaves one; those ids belong on individual subsystems (subsystem.profile).
 *  Takes a KNOWN governing id: what "nothing governs" means differs by caller (all
 *  ids unapplied at init; nothing unapplied when no project exists yet), so each
 *  decides that itself rather than having it hidden in here. */
function unappliedIds(selectedProfileIds: string[], governingProfileId: string): string[] {
  return selectedProfileIds.filter((id) => id !== governingProfileId);
}

/**
 * Fold an applied profile id to the FRONT of a project's recorded selection,
 * keeping every other recorded id as the unapplied remainder and stamping the
 * acting identity. Returns the selection to record; the caller records it.
 *
 * Shared by BOTH paths that apply a governing profile — an explicit profile write
 * and a reconciliation repair — because the record is what compliance reads. A
 * repair that wrote projectType without folding would leave a policy's required
 * profile reported as "not selected" even though it now governs, so reconciliation
 * could never converge: the operator would be told to reconcile a project that
 * reconciliation had just fixed. A project with no recorded selection yet gets one
 * carrying just this id.
 */
function foldAppliedProfile(
  recorded: ProjectProfileSelection | undefined,
  profileId: string,
  actor: PrincipalSubject,
): ProjectProfileSelection {
  const folded: ProjectProfileSelection = {
    profileIds: [profileId, ...unappliedIds(recorded?.profileIds ?? [], profileId)],
    requiredPackNames: recorded?.requiredPackNames ?? [],
    selectedBy: actor,
    selectedAt: new Date().toISOString(),
  };
  if (recorded?.defaultPackNames) folded.defaultPackNames = recorded.defaultPackNames;
  return folded;
}

/** What repairing a project's governing profile left in force (project_policy_orchestrator). */
export interface ProfileRepair {
  /** The projectType governing the project afterwards — the previous one when nothing was repaired. */
  governingProfileId: string;
  /** The projectType that governed before the repair, for the audit. */
  previousProfileId: string;
  /** Set only when a repair was actually written: the profile id now governing. */
  repairedProfileId?: string;
  /** The project's recorded selection ids as the repair left them. */
  selectedProfileIds: string[];
}

/**
 * Repair a project's governing profile, but ONLY when it is broken or
 * non-compliant: (a) the instance policy requires profiles and none of them
 * governs, or (b) the recorded projectType resolves to no loaded profile at all.
 * A resolvable, policy-compliant projectType is reported and left exactly as it
 * is — a deliberate local choice survives reconciliation.
 *
 * A repair takes the first resolvable candidate (the policy's required ids before
 * the recorded selection ids: reconciliation serves the instance policy first),
 * vendors its contributing pack through the ensure seam and registers the
 * reference, writes it as the project's projectType, and folds it into the
 * recorded selection so compliance — which reads the record — agrees with the
 * governing reality.
 */
function repairGoverningProfile(
  cfg: HostConfig,
  projectId: string,
  root: string,
  policy: InstancePackPolicy,
  config: ProjectConfig | null,
  catalog: AvailableProfile[],
  principal: Principal,
): ProfileRepair {
  const selection = config?.profileSelection;
  const previousProfileId = governingProjectType(config);
  let governingProfileId = previousProfileId;
  const requiredProfileIds = policy.requiredProfileIds ?? [];

  const policyUnsatisfied = requiredProfileIds.length > 0 && !requiredProfileIds.includes(governingProfileId);
  const governingUnresolvable = !classifyProfile(governingProfileId, catalog).resolvable;
  let repairedProfileId: string | undefined;
  let selectedProfileIds = selection?.profileIds ?? [];
  if (policyUnsatisfied || governingUnresolvable) {
    // The policy's required ids come BEFORE the recorded selection ids: a
    // reconciliation serves the instance policy first.
    const target = firstApplicableProfileId(
      [...requiredProfileIds, ...(selection?.profileIds ?? [])],
      catalog,
    );
    if (target) {
      const application = packs.executeApprovedEnsureProfileInstalled(cfg, projectId, target, config);
      if (application.adoptedPackRef) registerPackRefAt(root, application.adoptedPackRef);
      setProjectTypeAt(root, application.profileId);
      governingProfileId = application.profileId;
      repairedProfileId = application.profileId;
      // Fold the repair into the recorded selection, exactly as an explicit
      // profile write does: compliance reads the RECORD, so a repair that only
      // wrote projectType would keep reporting the policy's required profile as
      // unselected and reconciliation would never converge.
      const folded = foldAppliedProfile(selection, application.profileId, principalSubject(principal));
      recordProfileSelectionAt(root, folded);
      selectedProfileIds = folded.profileIds;
    }
  }
  return { governingProfileId, previousProfileId, repairedProfileId, selectedProfileIds };
}

/** The ids of the project's subsystems declaring a profile of their OWN, which
 *  therefore takes precedence over the project-level profile for their components.
 *  Bound-root read of the L1 specs. */
function overridingSubsystemIds(root: string): string[] {
  return runWithProjectRoot(root, () =>
    hostCore
      .loadSubsystemSpecs()
      .filter((s) => !!s.profile)
      .map((s) => s.id),
  );
}

/** The resolved ProjectProfileSelection recorded onto an initialized project: the
 *  request's selected profile ids plus the policy's required profile ids, and the
 *  policy's required/default pack names merged with the request's own. */
function resolvedSelection(
  request: ProjectInitRequest,
  policy: InstancePackPolicy,
  selectedBy?: PrincipalSubject,
): ProjectProfileSelection {
  const sel = request.profileSelection;
  const selection: ProjectProfileSelection = {
    profileIds: [...new Set([...(sel?.profileIds ?? []), ...(policy.requiredProfileIds ?? [])])],
    requiredPackNames: [...new Set([...policy.requiredGlobalPacks, ...(sel?.requiredPackNames ?? [])])],
    defaultPackNames: [...new Set([...policy.defaultProjectPacks, ...(sel?.defaultPackNames ?? [])])],
    selectedAt: new Date().toISOString(),
  };
  if (selectedBy) selection.selectedBy = selectedBy;
  return selection;
}

// ── policy evaluation ────────────────────────────────────────────────────────

interface EvalInput {
  /** The effective (active or permissive-default) policy. */
  policy: InstancePackPolicy;
  /** Pack names present: installed packs (existing project) or the request's. */
  presentPackNames: string[];
  /** Selected profile ids: recorded (existing project) or the request's. */
  selectedProfileIds: string[];
  /** Whether a profile selection was provided at all. */
  hasSelection: boolean;
  /** Whether missing required/default packs count as a compliance violation.
   *  True for an existing project; false for an init request (init applies them). */
  countMissingPacksAsViolation: boolean;
  /** Resolution of the policy's required/default names against the server-global
   *  set. When present, missingPackNames is computed by CANONICAL name and
   *  unresolvedPacks carries names the instance cannot resolve at all. Omitted at
   *  request-time (no instance probe): then missing = required/default not present,
   *  and unresolvedPacks is empty. */
  requiredDefaultResolution?: PackResolution;
  /** The project's governing projectType — the profile the validator really
   *  enforces. Supplied for an existing project so the evaluation reports profile
   *  REALITY (governingProfileId + the unapplied remainder) beside recorded-
   *  selection compliance. OMITTED for an init-request evaluation, where no project
   *  exists yet: then governingProfileId is absent and the remainder is empty. */
  governingProfileId?: string;
}

/** Build a PolicyEvaluationResult from present packs / selected profiles against
 *  the effective policy: missing required/default packs, blocked packs present,
 *  missing required profiles, disallowed profiles, requireProfileSelection — and,
 *  for an existing project, the profile REALITY (which profile actually governs and
 *  which recorded ids do not). */
function buildEvaluation(input: EvalInput): PolicyEvaluationResult {
  const {
    policy,
    presentPackNames,
    selectedProfileIds,
    hasSelection,
    countMissingPacksAsViolation,
    requiredDefaultResolution,
    governingProfileId,
  } = input;

  const present = new Set(presentPackNames);

  // With a resolution, compare by CANONICAL name and split "unresolved" (no
  // server-global pack at all — an instance gap reconciliation can't fix) from
  // "missing" (resolvable, just not installed yet). Without one (request-time),
  // fall back to the raw required/default names and report nothing unresolved.
  let missingPackNames: string[];
  let unresolvedPacks: string[];
  if (requiredDefaultResolution) {
    unresolvedPacks = requiredDefaultResolution.unresolved;
    const canonical = [...new Set(requiredDefaultResolution.resolved.map((r) => r.name))];
    missingPackNames = canonical.filter((n) => !present.has(n));
  } else {
    missingPackNames = requiredDefaultNames(policy).filter((n) => !present.has(n));
    unresolvedPacks = [];
  }

  const blocked = new Set(policy.blockedPackNames ?? []);
  const blockedPackNames = presentPackNames.filter((n) => blocked.has(n));

  const requiredProfileIds = policy.requiredProfileIds ?? [];
  const selected = new Set(selectedProfileIds);
  const missingProfileIds = requiredProfileIds.filter((id) => !selected.has(id));

  const allowed = policy.allowedProfileIds;
  const disallowedProfileIds =
    allowed && allowed.length > 0 ? selectedProfileIds.filter((id) => !allowed.includes(id)) : [];

  const selectionRequiredUnmet = policy.requireProfileSelection && !hasSelection;

  // Profile REALITY: which recorded ids are NOT the governing projectType. Empty at
  // request time (no project exists yet, so nothing governs and nothing is unapplied).
  const unappliedProfileIds = governingProfileId ? unappliedIds(selectedProfileIds, governingProfileId) : [];

  const messages: string[] = [];
  if (selectionRequiredUnmet) {
    messages.push('Profile selection is required by policy but none was provided.');
  }
  for (const n of missingPackNames) messages.push(`Required pack "${n}" is not installed.`);
  for (const n of unresolvedPacks) {
    messages.push(`Required pack "${n}" is not available on the instance (no matching server-global pack).`);
  }
  for (const n of blockedPackNames) messages.push(`Pack "${n}" is blocked by policy.`);
  for (const id of missingProfileIds) messages.push(`Required profile "${id}" is not selected.`);
  for (const id of disallowedProfileIds) messages.push(`Profile "${id}" is not permitted by policy.`);
  for (const id of unappliedProfileIds) {
    messages.push(
      `Selected profile "${id}" is recorded but does not govern the project ` +
        `(projectType is "${governingProfileId}") — a project has exactly one governing profile.`,
    );
  }

  const violation =
    selectionRequiredUnmet ||
    blockedPackNames.length > 0 ||
    missingProfileIds.length > 0 ||
    disallowedProfileIds.length > 0 ||
    (countMissingPacksAsViolation && (missingPackNames.length > 0 || unresolvedPacks.length > 0));

  const result: PolicyEvaluationResult = {
    compliant: !violation,
    mode: policy.enforcementMode,
    missingPackNames,
    blockedPackNames,
    missingProfileIds,
    unresolvedPacks,
    unappliedProfileIds,
    messages,
  };
  if (governingProfileId) result.governingProfileId = governingProfileId;
  return result;
}

// ── shared initialization body ───────────────────────────────────────────────

/** The single profile-aware initialization body shared by the gated portal path
 *  (initializeProjectWithProfile) and approval execution (executeApprovedInit):
 *  validate against the active policy (throwing on violations under a 'block'
 *  policy), create the project, apply and register required/default + selected
 *  declarative packs, record the resolved profile selection, APPLY that selection
 *  so it actually governs the new project (the first recorded id the instance can
 *  resolve becomes projectType; the rest stay recorded as the unapplied
 *  remainder), and audit 'project.init.policy'. A selection no tier can resolve
 *  leaves the default projectType and is reported in the audit rather than failing
 *  creation. When `principal` is supplied the selection/audit are attributed to the
 *  caller; the pre-authorized entry runs without one. */
function performInit(
  cfg: HostConfig,
  request: ProjectInitRequest,
  principal?: Principal,
): GovernedProjectCreation {
  const policy = effectivePolicy(cfg.dataDir);

  const evaluation = buildEvaluation({
    policy,
    presentPackNames: requestPackNames(request),
    selectedProfileIds: request.profileSelection?.profileIds ?? [],
    hasSelection: !!request.profileSelection,
    countMissingPacksAsViolation: false,
  });
  if (policy.enforcementMode === 'block' && !evaluation.compliant) {
    throw new Error('policy violation — project initialization rejected under the active pack policy');
  }

  // Create AND place the project in its required owner unit (executeApprovedCreate
  // validates the unit and writes the placement, so no init path can mint an
  // unplaced project permission rules cannot see).
  const record = executeApprovedCreate(
    cfg,
    request.id,
    request.ownerUnitId,
    principal ? principalSubject(principal) : undefined,
  );
  // The created project's isolated root, bound for every configuration call below.
  const root = record.rootPath;
  // The request's display name and description belong to the project itself:
  // written into its .wai/project.yaml (name falls back to the id).
  if (request.displayName || request.description) {
    runWithProjectRoot(root, () => hostCore.describeProject(request.displayName ?? request.id, request.description));
  }

  const packResolution = packs.executeApprovedResolveGlobalPacks([
    ...policy.requiredGlobalPacks,
    ...policy.defaultProjectPacks,
    ...requestPackNames(request),
  ]);
  // Each pack measured before its write (an unattended policy write: nothing is
  // shown first, and the impacts are how the result states what it applied).
  const packImpacts = installResolvedPacks(cfg, record.id, root, packResolution);

  const selectedBy = principal ? principalSubject(principal) : undefined;
  const selection = resolvedSelection(request, policy, selectedBy);
  recordProfileSelectionAt(root, selection);

  // APPLY the recorded selection, so it governs the new project from day one
  // instead of being a name nothing enforces. The configuration is loaded as now
  // written — the packs vendored and registered above count — and the choice is
  // then made by inspection rather than exception-driven probing.
  const config = loadConfigAt(root);
  const catalog = packs.executeApprovedListProjectProfiles(cfg, record.id, config);
  const appliedProfileId = firstApplicableProfileId(selection.profileIds, catalog);
  let appliedSource: string | undefined;
  let profileImpact: PackImpact | undefined;
  if (appliedProfileId) {
    // Vendors the contributing pack when the profile comes only from the
    // server-global tiers; registering its reported reference is what makes the
    // written projectType really resolve.
    const application = packs.executeApprovedEnsureProfileInstalled(cfg, record.id, appliedProfileId, config);
    // The governing-profile step, measured separately and before its writes.
    profileImpact = measureProfileStep(root, application.profileId, application.adoptedPackRef);
    if (application.adoptedPackRef) registerPackRefAt(root, application.adoptedPackRef);
    setProjectTypeAt(root, application.profileId);
    appliedSource = application.source;
  }
  // An empty selection, or one no tier can resolve, leaves the default projectType
  // in place: the reason is carried into the audit, never raised as a failure —
  // policy bookkeeping must not be able to break project creation. Nothing applied
  // means the WHOLE selection is the unapplied remainder.
  const unapplied = appliedProfileId
    ? unappliedIds(selection.profileIds, appliedProfileId)
    : [...selection.profileIds];

  const actor = principal ? principalSubject(principal) : SYSTEM_SUBJECT;
  tryAppendAudit(
    cfg,
    buildAuditEvent(
      actor,
      'project.init.policy',
      'info',
      'project',
      {
        target: record.id,
        projectId: record.id,
        metadata: JSON.stringify({
          ...(appliedProfileId
            ? { appliedProfileId, profileSource: appliedSource }
            : {
                appliedProfileId: null,
                profileNotApplied:
                  selection.profileIds.length === 0
                    ? 'no profile was selected — the default projectType stands'
                    : 'no selected profile is resolvable on this instance — the default projectType stands',
              }),
          ...(unapplied.length > 0 ? { unappliedProfileIds: unapplied } : {}),
          ...(packResolution.unresolved.length > 0 ? { unresolvedPacks: packResolution.unresolved } : {}),
          // What the unattended init applied, beside the returned result.
          packImpacts: packImpacts.map(auditedImpact),
          ...(profileImpact ? { profileImpact: auditedImpact(profileImpact) } : {}),
        }),
      },
      principal?.tokenId,
    ),
  );

  // The persisted record unchanged, beside what the policy applied.
  return { record, packImpacts, ...(profileImpact ? { profileImpact } : {}) };
}

// ── orchestrator methods ─────────────────────────────────────────────────────

/**
 * Authenticate the caller and authorize project creation (a project:create grant
 * or an instance-admin grant), then run the shared profile-aware initialization
 * body. Returns the GovernedProjectCreation: the created record with the impact of
 * every pack and of the governing-profile step the init applied.
 */
export function initializeProjectWithProfile(
  cfg: HostConfig,
  credential: string | null,
  request: ProjectInitRequest,
): GovernedProjectCreation {
  const principal = requirePrincipal(cfg, credential);
  // Resolve project:create over the request's REQUIRED owner unit — the resolved
  // value must be yes (an approval-valued caller must use the execute-primary
  // project-lifecycle path instead).
  if (!request.ownerUnitId) {
    throw new Error(
      'ProjectInitRequest.ownerUnitId is required — every project is placed in an organization unit at creation.',
    );
  }
  if (authorize(cfg.dataDir, principal, PROJECT_CREATE_CAPABILITY, 'unit', request.ownerUnitId).value !== 'yes') {
    throw new ForbiddenError('creating a project requires project:create authority over the target unit');
  }
  return performInit(cfg, request, principal);
}

/**
 * Pre-authorized entry for the project-lifecycle approval workflow: performs NO
 * authentication (the caller has already enforced approval-based authorization).
 * Runs the shared initialization body. Never exposed on any portal.
 */
export function executeApprovedInit(cfg: HostConfig, request: ProjectInitRequest): GovernedProjectCreation {
  return performInit(cfg, request);
}

/**
 * Pure pre-creation policy evaluation with no side effects and no authentication
 * (the caller authenticated upstream): evaluate the ProjectInitRequest against the
 * effective policy — missing required profile selection, requested blocked packs,
 * and unknown/disallowed profile ids. Never exposed on any portal.
 */
export function evaluateInitRequest(cfg: HostConfig, request: ProjectInitRequest): PolicyEvaluationResult {
  // Steps 1-3: the effective policy and the request judged against it.
  const policy = effectivePolicy(cfg.dataDir);
  const evaluation = buildEvaluation({
    policy,
    presentPackNames: requestPackNames(request),
    selectedProfileIds: request.profileSelection?.profileIds ?? [],
    hasSelection: !!request.profileSelection,
    countMissingPacksAsViolation: false,
  });
  // Step 4: the required/default packs the init would apply; an unresolvable name
  // is left out here (the executed init reports it).
  const resolution = packs.executeApprovedResolveGlobalPacks(requiredDefaultNames(policy));
  // Steps 5-6: the doctrine half alone — no project exists yet, so there is
  // nothing to validate and deliberately no finding diff.
  const doctrine: PackDoctrine[] = resolution.resolved.map((pack) =>
    hostValidator.measurePackDoctrine(manifestOfContent(pack.content)),
  );
  // Step 7.
  return { ...evaluation, doctrine };
}

// ── cloning ──────────────────────────────────────────────────────────────────

/**
 * Pre-creation policy evaluation of a clone, with no side effects and no
 * authentication (the caller authenticated upstream and checked project:read
 * over the source): each pack the source registers that the policy blocks is a
 * violation; a required pack the source lacks is not one, since the clone
 * installs it, and is listed in missingPackNames for that install. Refuses a
 * source that is no longer registered.
 */
export function evaluateCloneRequest(cfg: HostConfig, request: ProjectCloneRequest): PolicyEvaluationResult {
  // Steps 1-2: the active policy, or the permissive default when none was configured.
  const policy = effectivePolicy(cfg.dataDir);
  // Step 3: the source record's root, unscoped.
  const sourceRoot = existingProjectRoot(cfg.dataDir, request.sourceProjectId);
  // Step 4: is the source gone?
  if (sourceRoot === null) {
    // Step 5: refuse.
    throw new Error(`unknown source project "${request.sourceProjectId}"`);
  }
  // Step 6: the source's configuration, read under a binding whose hosted record lookup answers no record.
  const config = withoutHostedRecords(sourceRoot, () => hostCore.loadProjectConfig());
  // Step 7: the source's packs judged against the effective policy.
  const presentPackNames = installedPackNames(cfg, request.sourceProjectId, config);
  // Step 8: the evaluation.
  return cloneEvaluation(policy, presentPackNames);
}

/**
 * Step 7 of evaluateCloneRequest: blocked packs the source registers are the
 * only violation; required packs it lacks are listed for the clone to install.
 * Profiles play no part: the clone keeps the source's type.
 */
function cloneEvaluation(policy: InstancePackPolicy, presentPackNames: string[]): PolicyEvaluationResult {
  const present = new Set(presentPackNames);
  const blocked = new Set(policy.blockedPackNames ?? []);
  const blockedPackNames = presentPackNames.filter((n) => blocked.has(n));
  const missingPackNames = [...new Set(policy.requiredGlobalPacks)].filter((n) => !present.has(n));
  const messages = [
    ...blockedPackNames.map((n) => `Pack "${n}" is blocked by policy.`),
    ...missingPackNames.map((n) => `Required pack "${n}" is not registered by the source; the clone installs it.`),
  ];
  return {
    compliant: blockedPackNames.length === 0,
    mode: policy.enforcementMode,
    missingPackNames,
    blockedPackNames,
    missingProfileIds: [],
    unresolvedPacks: [],
    unappliedProfileIds: [],
    messages,
  };
}

/** Run `fn` bound to a hosted root under a binding whose record lookup answers no record: no other root is read. */
function withoutHostedRecords<T>(root: string, fn: () => T): T {
  return runWithProjectBinding(root, { topRoot: root, parentReach: false, hostedLookup: () => null }, fn);
}

/**
 * Pre-authorized entry for the project-lifecycle chain: performs NO
 * authentication (the caller enforced project:read over the source and
 * project:create over the unit, or an instance admin approved the request).
 * Re-evaluates the clone rule, reserves the new record, clones the source into
 * it with the hosted records under a binding that reads no other root, releases
 * the record when the clone fails, installs the required packs the clone lacks
 * and audits 'project.cloned'. Never exposed on any portal.
 */
export function executeApprovedClone(cfg: HostConfig, request: ProjectCloneRequest, placedBy?: PrincipalSubject): HostedCloneResult {
  // Step 1: the clone rule again — the policy may have changed while a request waited.
  const evaluation = evaluateCloneRequest(cfg, request);
  // Step 2: does an enforcing policy find a violation?
  if (evaluation.mode === 'block' && !evaluation.compliant) {
    // Step 3: reject.
    throw new Error('policy violation — project clone rejected under the active pack policy');
  }
  // Step 4: the source record's root, unscoped.
  const sourceRoot = existingProjectRoot(cfg.dataDir, request.sourceProjectId)!;
  // Step 5: the source's hosted family — its direct member records by memberPath.
  const hostedRecords = hostedRecordsOf(listFamilyRecords(cfg.dataDir, request.sourceProjectId), request.sourceProjectId);
  // Step 6: reserve the new record: its empty root, placed in the owner unit.
  const record = executeApprovedAllocate(cfg, request.id, request.ownerUnitId, placedBy);
  // Step 7: clone into the reserved root; any failure releases the record.
  let report: CloneReport;
  try {
    // Steps 8-9: bound to the source under a binding that reads no other root, cloned with the hosted records.
    report = withoutHostedRecords(sourceRoot, () => hostCore.cloneProject(record.rootPath, coreCloneRequest(request, hostedRecords)));
    // Step 10: cloned — past the failure handler.
  } catch (failure) {
    // Step 11: release the reserved record (never raises); what it leaves behind is a server diagnostic.
    const leftBehind = executeApprovedRelease(cfg, request.id);
    if (leftBehind.length > 0) console.error(`[policy] releasing the failed clone "${request.id}" left behind: ${leftBehind.join('; ')}`);
    // Step 12: the clone's failure, never a cleanup failure — its paths restated relative to the new project, so no server path is raised.
    throw failureRelativeTo(record.rootPath, failure);
  }
  // Step 13: the clone's configuration as committed.
  const config = loadConfigAt(record.rootPath);
  // Step 14: the required packs the source lacked, resolved; the unresolvable ones kept.
  const resolution = packs.executeApprovedResolveGlobalPacks(evaluation.missingPackNames);
  // Steps 15-18: each resolved one the clone does not register, measured, vendored and registered.
  const registered = new Set(installedPackNames(cfg, record.id, config));
  const toApply = resolution.resolved.filter((pack) => !registered.has(pack.name));
  const packImpacts = toApply.length > 0 ? installResolvedPacks(cfg, record.id, record.rootPath, { resolved: toApply, unresolved: [] }) : [];
  // Step 19: the project.cloned audit, best-effort.
  tryAppendAudit(cfg, clonedAuditEvent(request, placedBy, packImpacts, resolution.unresolved));
  // Step 20: the result; no server path.
  return { projectId: record.id, sourceProjectId: request.sourceProjectId, plan: report.plan, packImpacts, unresolvedPacks: resolution.unresolved };
}

/**
 * Step 12: the clone's failure with every path restated as importProjectTree
 * restates an import's: a path beneath the new record's root relative to it,
 * any other path on its volume under the same topmost folder (the source's
 * root, the data dir) named as outside the project. The failure keeps its
 * identity (class, name), and a CommitFailure its leftovers and cause, so a
 * caller still sees what failed.
 */
function failureRelativeTo(root: string, failure: unknown): unknown {
  if (!(failure instanceof Error)) return failure;
  const commit = failure as Error & { cause?: unknown; leftovers?: unknown };
  if (Array.isArray(commit.leftovers)) commit.leftovers = commit.leftovers.map((p) => pathRelativeTo(root, String(p)));
  if (commit.cause instanceof Error) commit.cause.message = textRelativeTo(root, commit.cause.message);
  else if (typeof commit.cause === 'string') commit.cause = textRelativeTo(root, commit.cause);
  failure.message = textRelativeTo(root, failure.message);
  return failure;
}

/** Step 5: the source's direct member records, by memberPath (forward slashes), for the clone's hosted records. */
function hostedRecordsOf(family: HostedProjectRecord[], sourceId: string): CloneHostedRecords {
  const members: Record<string, string> = {};
  for (const member of family) {
    if (member.parentProjectId === sourceId && member.memberPath !== undefined) members[member.memberPath.split('\\').join('/')] = member.id;
  }
  return { sourceId, members };
}

/** Step 9's request: the id, depth and language asked, with the hosted records; linkage dropped (no codeFindingCodes: hosted projects hold no code), never a dry run. */
function coreCloneRequest(request: ProjectCloneRequest, hostedRecords: CloneHostedRecords): CloneRequest {
  return {
    id: request.id,
    ...(request.depth !== undefined ? { depth: request.depth } : {}),
    ...(request.language !== undefined ? { language: request.language } : {}),
    hostedRecords,
  };
}

/** Step 19: the redacted project.cloned event — the new id, the source, the depth and the language, the installed packs and the unresolved ones. */
function clonedAuditEvent(request: ProjectCloneRequest, placedBy: PrincipalSubject | undefined, packImpacts: PackImpact[], unresolvedPacks: string[]): AuditEvent {
  return buildAuditEvent(placedBy ?? SYSTEM_SUBJECT, 'project.cloned', 'info', 'project', {
    target: request.id,
    projectId: request.id,
    metadata: JSON.stringify({
      sourceProjectId: request.sourceProjectId,
      depth: request.depth ?? 'implementations',
      language: request.language ?? null,
      packImpacts: packImpacts.map(auditedImpact),
      ...(unresolvedPacks.length > 0 ? { unresolvedPacks } : {}),
    }),
  });
}

/**
 * Authenticate the caller and authorize by the RESOLVED, org-unit-aware mcp:write
 * scope covering the project (a grant on the project itself, a unit-scoped grant
 * whose subtree contains it, or a genuine instance-wide wildcard — scope.all),
 * resolve the project, and evaluate its active packs and recorded profile
 * selection against the effective policy without side effects. Also reports the
 * profile REALITY beside pack compliance — governingProfileId (the projectType the
 * validator actually enforces) and the recorded ids that are not governing — so a
 * selection that was recorded but never applied is visible instead of invisible.
 */
export function evaluateProjectPolicy(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
): PolicyEvaluationResult {
  const principal = requirePrincipal(cfg, credential);
  if (authorize(cfg.dataDir, principal, PROJECT_WRITE_CAPABILITY, 'project', projectId).value !== 'yes') {
    throw new ForbiddenError(
      "evaluating a project's policy requires project:write over the project",
    );
  }
  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) throw new Error(`Unknown project "${projectId}".`);

  const policy = effectivePolicy(cfg.dataDir);
  // Load the configuration: its registered packs, the governing projectType, and the
  // recorded selection. A recorded-but-never-applied selection must not read as
  // satisfied. Report only — this method repairs nothing and writes nothing.
  const config = loadConfigAt(root);
  const selection = config?.profileSelection;
  const presentPackNames = installedPackNames(cfg, projectId, config);
  const resolution = packs.executeApprovedResolveGlobalPacks(requiredDefaultNames(policy));
  // Steps 11-12: what a reconcile would apply — each missing pack measured alone
  // against the configuration as it stands, writing nothing.
  const present = new Set(presentPackNames);
  const impacts = resolution.resolved
    .filter((pack) => !present.has(pack.name))
    .map((pack) => measureResolvedPack(root, pack));
  // Steps 13-14.
  return {
    ...buildEvaluation({
      policy,
      presentPackNames,
      selectedProfileIds: selection?.profileIds ?? [],
      hasSelection: !!selection,
      countMissingPacksAsViolation: true,
      requiredDefaultResolution: resolution,
      governingProfileId: governingProjectType(config),
    }),
    impacts,
  };
}

/**
 * Authenticate the caller and authorize by the RESOLVED, org-unit-aware mcp:write
 * scope covering the project (a grant on the project itself, a unit-scoped grant
 * whose subtree contains it, or a genuine instance-wide wildcard — scope.all),
 * then apply and register the resolvable missing required/default declarative
 * packs REGARDLESS of enforcementMode (an explicit, authorized reconciliation
 * applies only the instance policy's own packs), surfacing names the server-global
 * set cannot resolve as unresolvedPacks and auditing 'policy.reconcile'. Also
 * REPAIRS the governing profile, but only when it is broken or non-compliant — a
 * resolvable, policy-compliant projectType is reported and left alone, so a
 * deliberate local choice survives reconciliation. Returns the post-reconciliation
 * evaluation.
 */
export function reconcileProjectPolicy(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
): PolicyEvaluationResult {
  const principal = requirePrincipal(cfg, credential);
  if (authorize(cfg.dataDir, principal, PROJECT_WRITE_CAPABILITY, 'project', projectId).value !== 'yes') {
    throw new ForbiddenError(
      "reconciling a project's policy requires project:write over the project",
    );
  }
  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) throw new Error(`Unknown project "${projectId}".`);

  const policy = effectivePolicy(cfg.dataDir);
  const config = loadConfigAt(root);

  // Explicit reconciliation: apply the resolvable required/default packs not yet
  // installed, REGARDLESS of enforcementMode — this only ever applies the instance
  // policy's own required/default packs (never discretionary changes), which is why
  // project:write (not project:admin) suffices. Names the server-global set cannot
  // resolve are surfaced as unresolvedPacks by the evaluation, never silently skipped.
  const installedSet = new Set(installedPackNames(cfg, projectId, config));
  const resolution = packs.executeApprovedResolveGlobalPacks(requiredDefaultNames(policy));
  const toApply = resolution.resolved.filter((p) => !installedSet.has(p.name));
  const appliedPackNames = toApply.map((p) => p.name);
  // Steps 14-17: each pack measured before its write, then vendored and registered.
  const impacts = toApply.length > 0 ? installResolvedPacks(cfg, projectId, root, { resolved: toApply, unresolved: [] }) : [];

  // The profile half runs whether or not a pack was missing: a broken governing
  // profile is its own defect. The configuration is reloaded after the pack
  // application so a just-registered pack's profiles count as candidates.
  const reloaded = loadConfigAt(root);
  const catalog = packs.executeApprovedListProjectProfiles(cfg, projectId, reloaded);
  const selection = reloaded?.profileSelection;
  const repair = repairGoverningProfile(cfg, projectId, root, policy, reloaded, catalog, principal);

  // Reload the configuration as reconciliation left it and re-list the packs it
  // registers for the post-reconciliation report — a profile repair can itself have
  // vendored and registered the contributing pack.
  const reconciled = loadConfigAt(root);
  const result = buildEvaluation({
    policy,
    presentPackNames: installedPackNames(cfg, projectId, reconciled),
    selectedProfileIds: repair.selectedProfileIds,
    hasSelection: !!selection,
    countMissingPacksAsViolation: true,
    requiredDefaultResolution: resolution,
    governingProfileId: repair.governingProfileId,
  });
  // What the unattended reconcile applied: each pack's impact, measured before its
  // write, and its headline in the messages.
  result.impacts = impacts;
  for (const impact of impacts) result.messages.push(`Applied pack ${impactHeadline(impact)}`);

  tryAppendAudit(
    cfg,
    buildAuditEvent(
      principalSubject(principal),
      'policy.reconcile',
      'info',
      'policy',
      {
        target: projectId,
        projectId,
        metadata: JSON.stringify({
          ...(appliedPackNames.length > 0 ? { appliedPackNames, impacts: impacts.map(auditedImpact) } : {}),
          ...(repair.repairedProfileId
            ? { repairedProfileId: repair.repairedProfileId, previousProfileId: repair.previousProfileId }
            : {}),
          ...(resolution.unresolved.length > 0 ? { unresolvedPacks: resolution.unresolved } : {}),
        }),
      },
      principal.tokenId,
    ),
  );

  return result;
}

/**
 * Whether the bound project's approval is IN FORCE — the lock verdict both
 * configuration views report. "locked" means in force, not merely that a
 * record exists: a stale record freezes nothing (promotion refuses, and the
 * tree already moved past it), so reporting it as locked claimed a freeze that
 * was not real. The wairon release never moves an approval, so a stale record
 * is one whose own design or policy moved — hosted and local never disagree
 * about one project.
 */
function lockVerdictAt(root: string): { locked: boolean; lockStale: boolean } {
  return runWithProjectRoot(root, () => {
    const lockStatus = hostCore.readLockState(computeApprovalId());
    return { locked: lockStatus.state === 'locked', lockStale: lockStatus.state === 'stale' };
  });
}

/**
 * Authenticate the caller, authorize project:read over the target project, bind
 * its isolated root, and return the project's configuration view AND whether it is
 * genuinely in force: the configuration's projectType (project-level architectural
 * profile, 'backend' default), whether the project holds a lock record, where the
 * profile comes from and whether it resolves at all, the recorded selection ids
 * that are not governing, and the subsystems declaring their own profile. No side
 * effects: an unresolvable recorded projectType is REPORTED, never repaired here.
 */
export function getProjectConfig(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
): ProjectConfigView {
  const principal = requirePrincipal(cfg, credential);
  if (authorize(cfg.dataDir, principal, PROJECT_READ_CAPABILITY, 'project', projectId).value !== 'yes') {
    throw new ForbiddenError(
      "reading a project's configuration requires project:read over the project",
    );
  }
  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) throw new Error(`Unknown project "${projectId}".`);

  const config = loadConfigAt(root);
  const projectType = governingProjectType(config);
  const selection = config?.profileSelection;

  // Classify the recorded type against the project-scoped catalog rather than
  // echoing it back unexamined: profileResolvable false means the profile's
  // doctrine is NOT being applied even though a name is recorded (a hand-edited or
  // legacy project.yaml, or a pack removed afterwards). Reported honestly here — the
  // repair path is reconcileProjectPolicy / setProjectType.
  const classified = classifyProfile(projectType, packs.executeApprovedListProjectProfiles(cfg, projectId, config));

  const { locked, lockStale } = lockVerdictAt(root);
  const overriding = overridingSubsystemIds(root);

  const view: ProjectConfigView = {
    projectType,
    locked,
    ...(lockStale ? { lockStale: true } : {}),
    profileResolvable: classified.resolvable,
    unappliedProfileIds: unappliedIds(selection?.profileIds ?? [], projectType),
    overridingSubsystemIds: overriding,
  };
  if (classified.source) view.profileSource = classified.source;
  if (config?.clonedFrom) view.clonedFrom = config.clonedFrom;
  return view;
}

/**
 * Authenticate the caller, authorize project:write over the target project, bind
 * its isolated root, and make the requested projectType actually GOVERN the project
 * rather than merely recording a name: ensure it is resolvable first (vendoring and
 * registering a server-global pack's contribution when needed, REFUSING an id no
 * tier contributes), write it into the configuration, and fold the applied id to
 * the FRONT of the recorded profileSelection so the record and the governing
 * reality agree. Returns the enriched view.
 */
export function setProjectType(
  cfg: HostConfig,
  credential: string | null,
  projectId: string,
  projectType: string,
): ProjectConfigView {
  const principal = requirePrincipal(cfg, credential);
  if (authorize(cfg.dataDir, principal, PROJECT_WRITE_CAPABILITY, 'project', projectId).value !== 'yes') {
    throw new ForbiddenError(
      "changing a project's configuration requires project:write over the project",
    );
  }
  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) throw new Error(`Unknown project "${projectId}".`);

  // Load the configuration: its registered packs tell the ensure step an installed
  // contributing pack from an adoptable one, and its recorded selection is what the
  // fold below extends.
  const config = loadConfigAt(root);

  // Ensure BEFORE anything is written: an id no tier contributes throws here, so a
  // projectType that would silently disable the whole profile doctrine is never
  // persisted and the previous one stands untouched.
  const application = packs.executeApprovedEnsureProfileInstalled(cfg, projectId, projectType, config);
  // Step 8: before the configuration write, what it changes — an unattended policy
  // write, so the impact is carried in the returned view rather than shown first.
  const impact = measureProfileStep(root, application.profileId, application.adoptedPackRef);
  if (application.adoptedPackRef) registerPackRefAt(root, application.adoptedPackRef);

  setProjectTypeAt(root, application.profileId);

  // Fold the applied id to the FRONT of the recorded selection so the record and
  // the governing reality do not drift apart.
  const folded = foldAppliedProfile(config?.profileSelection, application.profileId, principalSubject(principal));
  recordProfileSelectionAt(root, folded);
  const remainder = folded.profileIds.slice(1);

  const { locked, lockStale } = lockVerdictAt(root);
  const overriding = overridingSubsystemIds(root);

  const view: ProjectConfigView = {
    projectType: application.profileId,
    locked,
    ...(lockStale ? { lockStale: true } : {}),
    profileSource: application.source,
    // The write path guarantees resolvability — the ensure seam refused anything else.
    profileResolvable: true,
    unappliedProfileIds: remainder,
    overridingSubsystemIds: overriding,
    impact,
  };
  if (application.adoptedPackName) view.adoptedPackName = application.adoptedPackName;
  // clonedFrom is never written by this call: the configuration as now written carries the one it had.
  if (config?.clonedFrom) view.clonedFrom = config.clonedFrom;
  return view;
}

/**
 * Authenticate the caller (any authenticated principal may read the policy) and
 * return the active instance pack/profile policy, substituting the documented
 * permissive default when none has ever been configured.
 */
export function getPackPolicy(cfg: HostConfig, credential: string | null): InstancePackPolicy {
  requirePrincipal(cfg, credential);
  return getPackPolicyRecord(cfg.dataDir) ?? PERMISSIVE_DEFAULT_POLICY;
}

/**
 * Authenticate the caller and authorize policy administration (a policy:manage
 * grant or an instance-admin grant), stamp updatedBy from the authenticated
 * caller, replace the active policy wholesale through the repository, and audit
 * 'policy.set' at security level.
 */
export function setPackPolicy(
  cfg: HostConfig,
  credential: string | null,
  policy: InstancePackPolicy,
): InstancePackPolicy {
  const principal = requirePrincipal(cfg, credential);
  if (!carriesInstancePermission(cfg, principal, POLICY_MANAGE_CAPABILITY)) {
    throw new ForbiddenError('policy administration requires instance-level project:admin');
  }
  if (!PACK_ENFORCEMENT_MODES.includes(policy.enforcementMode)) {
    throw new Error(
      `invalid enforcementMode "${policy.enforcementMode}" — must be one of ${PACK_ENFORCEMENT_MODES.join(', ')}`,
    );
  }

  const stamped: InstancePackPolicy = { ...policy, updatedBy: principalSubject(principal) };
  const stored = setPackPolicyRecord(cfg.dataDir, stamped);

  tryAppendAudit(
    cfg,
    buildAuditEvent(
      principalSubject(principal),
      'policy.set',
      'security',
      'policy',
      { target: stored.id },
      principal.tokenId,
    ),
  );

  return stored;
}

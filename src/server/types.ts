import type { LockRecord } from '../core/lockfile.js';
import type { ApproverIdentity } from '../models/lock.js';
import type { FindingsState } from '../core/canvas.js';
import type { NamedOpenApiSpec, TypeKind } from '../models/index.js';
import type { PackDoctrine, PackImpact } from '../models/pack-impact.js';
import type { ProfileFamily } from '../core/extensions.js';
import type { GitPublish } from '../git/types.js';
import type { MigrationPlan, TransactionOutcome } from '../migrations/types.js';
import type { DevCommands } from './dev-commands.js';
import type { CloneDepth, ClonePlan } from '../core/clone-plan.js';
import type { BuildStamp } from '../mcp/build.js';
import type { ClonedFrom } from '../models/clone-origin.js';

// ---------------------------------------------------------------------------
// Hosting value types (sdd_host)
// ---------------------------------------------------------------------------

/** Coarse compatibility role projected for DISPLAY only — never an authorization
 *  source. Precise authorization resolves from a Principal's permissionSubject
 *  through permission rules. (Named DisplayRole so the domain concept
 *  `Role` below can carry its canonical meaning: a permission template.) */
export type DisplayRole = 'editor' | 'admin';

// ---------------------------------------------------------------------------
// Hierarchical permission model (roles + assignments + permission rules)
// ---------------------------------------------------------------------------

/** The seven capabilities the hierarchical permission model gates. There is NO
 *  '*' capability: the instance-admin bypass is env-anchored to the built-in
 *  super-admin/master and is never granted through the assignment grid. */
export type Capability =
  | 'project:read'
  | 'project:create'
  | 'project:write'
  | 'project:admin'
  | 'approval:decide'
  | 'share:create'
  | 'stage:promote';

/** A three-valued permission plus `inherit`. The values ARE the approval flow:
 *  `yes` = act directly, `approval` = create an approval request, `no` = deny
 *  (403 + invisible), `inherit` = defer to the next ancestor scope. */
export type PermissionValue = 'yes' | 'approval' | 'no' | 'inherit';

/** The value an effective resolution can settle on — `inherit` is consumed by the walk. */
export type EffectiveValue = 'yes' | 'approval' | 'no';

/** The scope tiers permissions may be anchored at. A subsystem scope
 *  (`<projectId>/<subsystemId>`) sits below its project and carries only
 *  project:write, as yes or no. */
export type ScopeKind = 'instance' | 'unit' | 'project' | 'subsystem';

/** The separator of a subsystem scope id: `<projectId>/<subsystemId>`. A record id never carries it. */
export const SUBSYSTEM_SCOPE_SEPARATOR = '/';

/** The label a listing and an explanation give a subsystem rule its project's tree no longer declares. */
export const SUBSYSTEM_NOT_FOUND = 'subsystem not found';

/** A subsystem scope id's project and subsystem, or null for an id without the separator. */
export function parseSubsystemScope(scopeId: string): { projectId: string; subsystemId: string } | null {
  const at = scopeId.indexOf(SUBSYSTEM_SCOPE_SEPARATOR);
  if (at <= 0 || at === scopeId.length - 1) return null;
  return { projectId: scopeId.slice(0, at), subsystemId: scopeId.slice(at + 1) };
}

/** The rung that decided an effective permission, in words a refusal or an explanation can quote. */
export function describeDecision(p: EffectivePermission): string {
  const setting = { 'instance-admin': 'the instance-admin bypass', user: 'a user setting', role: 'a role', 'everyone-default': 'the everyone-default', 'instance-default': 'the instance default (no grant reaches this action: no)', 'key-narrowing': 'the API key narrowing (the key is not narrowed to this project)', 'key-read-only': 'the API key being read-only' }[p.source];
  if (p.source === 'instance-admin' || p.source === 'instance-default' || p.source === 'key-narrowing' || p.source === 'key-read-only') return setting;
  if (p.decidedScopeKind === 'subsystem' && p.decidedScopeId) {
    const parsed = parseSubsystemScope(p.decidedScopeId);
    return `${setting} at subsystem ${parsed?.subsystemId ?? p.decidedScopeId} of project ${parsed?.projectId ?? ''}`.trim();
  }
  if (p.decidedScopeKind && p.decidedScopeKind !== 'instance') return `${setting} at ${p.decidedScopeKind} ${p.decidedScopeId ?? ''}`.trim();
  return `${setting} at the instance`;
}

/** One capability→value default a role confers. */
export interface RolePermission {
  capability: Capability;
  /** yes | approval | inherit. Roles GRANT only — combined most-permissively
   *  (yes > approval) with the subject's other roles anchored at the same scope;
   *  a role never denies, so 'no'/'inherit' is non-deciding during resolution. */
  value: PermissionValue;
}

/** The reserved id of the built-in SSO-admin role — bound automatically by the
 *  SSO flows when a user's verified groups intersect the provider's
 *  adminGroupClaims. The role definition itself lives in BUILTIN_ROLES
 *  (roles.ts); the id lives here so consumers reference it without taking an
 *  edge onto the role repository. */
export const SSO_ADMIN_ROLE_ID = 'sso-admin';

/** A named, reusable permission template bound to users (optionally scoped).
 *  Most roles are admin-defined and stored; the BUILT-IN reserved roles are
 *  intrinsic constants always merged into the PermissionWorld. */
export interface Role {
  /** Stable role id (lowercase slug, e.g. 'intern', 'project-owner'). */
  id: string;
  name: string;
  description?: string;
  permissions: RolePermission[];
  createdAt: string;
  createdBy?: PrincipalSubject;
}

/** Who a permission assignment is for: one user, or everyone (a scope-wide default). */
export type AssignmentSubjectKind = 'user' | 'everyone';

/** One (subject × scope × capability → value) binding — the atom of the grid.
 *  Roles are NOT assignment subjects: a role's values live on Role.permissions
 *  and apply through the user's RoleBindings, anchored at the binding's scope. */
export interface PermissionAssignment {
  id: string;
  subjectKind: AssignmentSubjectKind;
  /** The user id; absent when subjectKind is 'everyone'. */
  subjectId?: string;
  scopeKind: ScopeKind;
  /** Qualified unit id, project id, or `<projectId>/<subsystemId>`; absent when scopeKind is 'instance'. */
  scopeId?: string;
  capability: Capability;
  value: PermissionValue;
  createdAt: string;
  createdBy?: PrincipalSubject;
  /** Set on a listing, never stored: "subsystem not found" for a subsystem rule its project no longer declares. */
  scopeNote?: string;
}

/** Binds a role to a user within a scope. An unscoped binding applies
 *  instance-wide (anchored at the instance root during resolution). */
export interface RoleBinding {
  roleId: string;
  scopeKind?: ScopeKind;
  scopeId?: string;
}

/** The resolved caller handed to pure permission rules. */
export interface PermissionSubject {
  /** The principal's stable user id (matches PermissionAssignment.subjectId). */
  subjectId: string;
  /**
   * Alternate ids this subject is also known by, when a user record's id and
   * its subject's userId have DIVERGED (legacy records, renamed subjects).
   * Permission rules honor a per-user assignment keyed by ANY of these exactly
   * as one keyed by subjectId — a "no" override must never silently miss a
   * diverged user. Write paths canonicalize new assignments onto the
   * subject's userId, so aliases only carry legacy rows.
   */
  aliasSubjectIds?: string[];
  /** Roles bound to this subject, optionally scoped. */
  roleBindings: RoleBinding[];
  /** True ONLY for the env-anchored built-in super-admin subject, the master
   *  credential, or (devMode) the local-developer subject — permission rules then
   *  bypass to yes. Determined by SUBJECT IDENTITY, never by an assignment;
   *  a regular user is never instanceAdmin, even a delegated project:admin. */
  instanceAdmin: boolean;
}

/** The gathered, read-only data pure permission rules walk. The caller performs
 *  the I/O; permission rules perform none. */
export interface PermissionWorld {
  assignments: PermissionAssignment[];
  /** Stored roles MERGED with the intrinsic built-in reserved roles. */
  roles: Role[];
  units: OrganizationUnitRecord[];
  placements: ProjectPlacement[];
  /** Every member record's link to its parent record — the project rungs of a
   *  member's chain, between its own scope and its family root's units. */
  parents: ProjectParentLink[];
}

/** One rung of the project-to-parent-project chain: a member record and the
 *  record of the project that declares it. Projects nest like units. */
export interface ProjectParentLink {
  projectId: string;
  parentProjectId: string;
}

/** A request's reach into its bound project's hosted family, per record through
 *  each record's own chain. */
export interface FamilyReach {
  /** Family record ids with project:read yes. */
  readable: string[];
  /** Family record ids with project:write yes (at the project rung). */
  writable: string[];
  /** The subsystem rungs the principal meets in those records; empty without subsystem settings. */
  subsystems: SubsystemReach[];
}

/** One subsystem rung a principal meets in a hosted project, with project:write resolved at it. */
export interface SubsystemReach {
  /** The hosted record that owns the subsystem (the parent record for a part's subsystem). */
  projectId: string;
  /** The subsystem's local id in that record's tree. */
  subsystemId: string;
  permission: EffectivePermission;
}

/** One row of a reach comparison: one project, subject and capability, before
 *  and after a change. */
export interface ReachComparison {
  memberId: string;
  subjectId: string;
  capability: string;
  before: EffectivePermission;
  after: EffectivePermission;
  equal: boolean;
}

/** One member a hosted family declares on disk, as the member registration
 *  plans its hosted record. */
export interface PlannedMemberRecord {
  record: HostedProjectRecord;
  familyRootId: string;
  /** The pre-stage-7 member-qualified selector that reached it. */
  qualifier: string;
  /** register | relocate | rename | return | retire | unchanged | unreadable */
  action: 'register' | 'relocate' | 'rename' | 'return' | 'retire' | 'unchanged' | 'unreadable';
  /** For action rename: the record id the member held before. */
  previousId?: string;
  /** For action unreadable: why, in words a person acts on. */
  reason?: string;
}

/** dev_start_problem — one thing that kept part of the project's family from loading in `wairon dev`. */
export interface DevStartProblem {
  /** The member as the family declares it: its qualifier (the top id plus one alias per hop). */
  member: string;
  /** The member's path as declared in its parent, when it declares one. */
  path?: string;
  /** Why it cannot be registered, in words a person acts on. */
  reason: string;
}

/** dev_status — what the web app learns about the local development server's start; a live read. */
export interface DevStatus {
  /** Whether this server is the local development server; false on a hosted instance. */
  devMode: boolean;
  /** Every member of the served project's family that could not be registered; empty when the whole family loaded. */
  problems: DevStartProblem[];
  /** The wairon version this development server process runs (the one it started with); absent on a hosted instance. */
  version?: string;
  /** Where the served project was cloned from (its project.yaml clonedFrom), so the dev page shows its Origin tab; absent when it is not a clone, and on a hosted instance. */
  clonedFrom?: ClonedFrom;
  /** True when the wairon build this process was started from has changed on disk since (a rebuild or an install); absent otherwise. */
  staleBuild?: boolean;
}

/** dev_family_registration — what registering the local development project answered. */
export interface DevFamilyRegistration {
  /** The registered record of the developer's own working directory. */
  project: HostedProjectRecord;
  /** Every declared member, nested included; action 'unreadable' with its reason for each that could not be registered. */
  members: PlannedMemberRecord[];
  /** True when a stale development data directory was deleted (with its old backups) before starting fresh. */
  reset: boolean;
}

/** What the data plane learns before it dispatches a membership-changing tool
 *  it does not serve itself: who gains access through an attach, or why the
 *  hosted model refuses a family root's rename. */
export interface MembershipScreen {
  refusal?: string;
  reachChanges: ReachComparison[];
  /** Promote and an externalize as a project: every subsystem setting the move carries onto the new project. */
  carried?: CarriedSubsystemRule[];
}

/** What a carried subsystem setting was: a permission assignment, or a role binding. */
export type CarriedRuleKind = 'assignment' | 'role';

/** What became of a carried subsystem setting. */
export type CarriedRuleNote = 'carried' | 'most restrictive wins' | 'not carried (can only narrow)';

/**
 * One subsystem setting a promote or an externalize moves out of its parent, as
 * the plan lists it and reconcile carries it: carried with its value, collapsed
 * with others onto one project rule (the most restrictive wins), or — a role
 * binding — not carried, because a role only grants and leaving it out can only
 * narrow.
 */
export interface CarriedSubsystemRule {
  /** The subsystem scopes (`<parent>/<subsystem>`) it came from. */
  from: string[];
  /** The new project's id: the project scope it lands on. */
  to: string;
  /** The user id, or `everyone` for an everyone-default. */
  subject: string;
  kind: CarriedRuleKind;
  /** The project:write value carried (yes | no), or the role id for a role binding. */
  value: string;
  note: CarriedRuleNote;
}

/** What reconciling a hosted family's member records with the family on disk did. */
export interface MemberReconciliation {
  registered: string[];
  /** Member records re-enabled: the family declares their member again after they were disabled as departed. */
  returned: string[];
  relocated: string[];
  /** 'old->new' for every member record re-keyed by a project rename. */
  renamed: string[];
  departed: string[];
  /** Stage 8: member records retired because their member is now a part of its parent. */
  retired: string[];
  reachChanges: ReachComparison[];
  commit?: GitPublish;
}

/** A hosted detach, planned or applied: it relocates the member into an isolated root of its own. */
export interface MemberDetachment {
  memberId: string;
  plan: MigrationPlan;
  newRoot: string;
  reachLost: ReachComparison[];
  applied: boolean;
  outcome?: TransactionOutcome;
  commit?: GitPublish;
}

/** A hosted adopt, planned or applied — detach's inverse: it relocates the project back into the family's tree. */
export interface MemberAdoption {
  memberId: string;
  plan: MigrationPlan;
  memberPath: string;
  reachChanges: ReachComparison[];
  applied: boolean;
  outcome?: TransactionOutcome;
  commit?: GitPublish;
}

/** An administrative token mint's answer: the plaintext, shown exactly once. */
export interface MintedToken {
  token: string;
}

/** One API key's narrowing as the member upgrade rewrites it. */
export interface PlannedNarrowing {
  keyId: string;
  before: string[];
  after: string[];
  widening: string;
  /** True when no entry survives: the key is revoked instead of narrowed. */
  revokes: boolean;
}

/** Where a hosted project's specs are committed: its family root's repository
 *  and the project's own .wai/ pathspec relative to it. */
export interface RepositoryScope {
  familyRootId: string;
  repositoryRoot: string;
  pathspecs: string[];
}

/** Which source decided an effective permission. */
export type PermissionSource = 'instance-admin' | 'user' | 'role' | 'everyone-default' | 'instance-default' | 'key-narrowing' | 'key-read-only';

/** The resolved effective permission for one (subject, capability, target). */
export interface EffectivePermission {
  value: EffectiveValue;
  source: PermissionSource;
  decidedScopeKind?: ScopeKind;
  decidedScopeId?: string;
  /** Set by the permission explanation only: "subsystem not found" for a subsystem its project does not declare. */
  scopeNote?: string;
}

/** The scope kinds a visibility view lists: the instance is never one of them. */
export type VisibleScopeKind = 'unit' | 'project' | 'subsystem';

/** One scope in a subject's visibility view: actionable, or an ancestor shown
 *  only as a navigation breadcrumb. Never an ancestor's other children. */
export interface VisibleScope {
  /** A subsystem appears only in a project:write view, and only when it carries a setting of its own. */
  scopeKind: VisibleScopeKind;
  scopeId: string;
  value: EffectiveValue;
  /** True when shown only as an ancestor breadcrumb (not directly actionable). */
  context: boolean;
}

/** Human, service, or bootstrap identity resolved from a credential. The stable
 *  actor identity attached to MCP tokens and audit events; raw secrets never appear. */
export interface PrincipalSubject {
  /** Stable Wairon user or service-principal id. */
  userId: string;
  /** Actor kind: 'human', 'service', or 'bootstrap'. */
  kind: string;
  /** Identity issuer such as 'local', 'bootstrap', or an external OIDC issuer id. */
  issuer: string;
  /** Issuer-local subject id when the identity came from SSO or another provider. */
  externalSubject?: string;
  /** Human-readable name for UI and audit views. */
  displayName?: string;
  /** Verified email address when available. */
  email?: string;
}

/**
 * principal_subject.approver — the approver identity a hosted lock records for this subject: its user
 * id and display name, source hosted. A credential that resolved no subject (the bootstrap master
 * credential) has none: its caller records the instance master credential instead. Pure.
 */
export function approver(subject: PrincipalSubject): ApproverIdentity {
  return {
    id: subject.userId,
    ...(subject.displayName ? { name: subject.displayName } : {}),
    source: 'hosted',
  };
}

/** The authenticated caller identity and authorized scope. Transient (never
 *  persisted). Its subject, projects narrowing, and permissionSubject are
 *  server-side bindings derived from the token or bootstrap credential, never
 *  from client-supplied parameters. The role/projects fields remain a coarse
 *  compatibility projection for display; precise authorization is expressed
 *  through permission rules over permissionSubject, never stored grants. */
export interface Principal {
  tokenId: string;
  /** Coarse display projection — NOT an authorization source. */
  role: DisplayRole;
  /** Coarse projection of the token's project narrowing; '*' denotes no
   *  narrowing (permission rules still gate per project). Entries may be
   *  member-qualified ('projectId::alias', one member alias per hop) — carried
   *  through verbatim so root resolution can bind the member's root. */
  projects: string[];
  authenticated: boolean;
  /** Resolved human, service, or bootstrap identity behind the action. */
  subject?: PrincipalSubject;
  /** The resolved permission subject for hierarchical authorization. */
  permissionSubject?: PermissionSubject;
  /**
   * The projects an API key is narrowed to, set only for a key narrowed to
   * projects (not '*'). An authorization source: the key acts as its owner only
   * within the projects its entries cover, and never holds the instance-admin bypass.
   */
  keyNarrowing?: string[];
  /**
   * Set when the principal was authenticated by a read-only key. An authorization
   * source like keyNarrowing: every capability but project:read is no, whatever its
   * owner may do, and the instance-admin bypass does not apply.
   */
  keyReadOnly?: boolean;
}

export const UNAUTHENTICATED: Principal = {
  tokenId: '',
  role: 'editor',
  projects: [],
  authenticated: false,
};

/** A persisted MCP/API credential: the hashed bearer token bound server-side to
 *  an owner identity and a projects narrowing. The token carries NO permissions
 *  of its own — within its narrowing it acts as the owner user's LIVE permission
 *  (permission rules gate per project). The plaintext is never stored. */
export interface ApiKeyRecord {
  id: string;
  keyHash: string;
  /** Legacy coarse display role, optional and display-only — NOT an authority
   *  source. Set by the legacy master-only mintKey path; unset by the
   *  user-bound mint flows. */
  role?: DisplayRole;
  /** The token's project narrowing: the project ids this token may act on, or
   *  ['*'] for the owner's full accessible set. An entry MAY be
   *  member-qualified — 'projectId::alias' (nested members compose, e.g.
   *  'proj::a::b', one member alias per hop) — scoping the token INTO that
   *  member project: data-plane requests then bind the member's root instead
   *  of the project root. A hop is a member alias, the same string a legacy
   *  mount id was, so a token minted before stage 3 names the same root.
   *  Never a grant — within this narrowing the token acts as the owner's LIVE
   *  permission (permission rules gate per project; a qualifier narrows reach,
   *  it never widens or refines grants). */
  projects: string[];
  createdAt: string;
  /** Human or service identity that owns this token — the identity it acts as. */
  ownerSubject?: PrincipalSubject;
  /** Identity that minted this token (when an admin creates it for someone else). */
  createdBySubject?: PrincipalSubject;
  /** Human-readable label for token administration and audit screens. */
  label?: string;
  /** Optional ISO-8601 expiration timestamp. */
  expiresAt?: string;
  /** Set when the key was minted read-only (a self-service mint without write):
   *  authorization answers no for every capability but project:read, whatever its
   *  owner may do. A self-service key minted before this field existed carries none. */
  readOnly?: boolean;
}

/** One of the caller's own API keys as the self-service token list shows it:
 *  what the key is for and how long it lives, never the key or its hash. */
export interface OwnTokenSummary {
  id: string;
  projects: string[];
  createdAt: string;
  ownerSubject?: PrincipalSubject;
  label?: string;
  expiresAt?: string;
  /** true for a key minted read-only: it reads what its owner reads and nothing more. */
  readOnly?: boolean;
}

/** A hosted human or service-principal account bound to an identity subject.
 *  Links tokens, permission bindings, and audit events to a stable actor
 *  identity. Permissions live in roleBindings + the assignment grid — never on
 *  the record as grants. */
export interface HostedUserRecord {
  id: string;
  /** The identity this account is bound to (issuer, kind, external subject). */
  subject: PrincipalSubject;
  /** Lifecycle status collapsed to a single axis: 'active' or inactive (any
   *  non-'active' value). An inactive record is retained for audit provenance
   *  but the user cannot act. */
  status?: string;
  createdAt: string;
  /** Human-readable display name (from the SSO id_token 'name'/'preferred_username'
   *  claim at provisioning, refreshed on re-login). Shown in the admin UI and
   *  audit views instead of the opaque subject id. */
  displayName?: string;
  /** Email address from the SSO id_token 'email' claim when present; shown
   *  alongside the display name so admins identify users by name/email. */
  email?: string;
  /** ISO-8601 timestamp of the user's most recent authenticated activity. */
  lastSeenAt?: string;
  /** The user's home organization unit; scoped user administration lists and
   *  filters users by their home unit subtree. */
  unitId?: string;
  /** Roles bound to this user, optionally scoped to a unit/project subtree;
   *  combined with direct assignments and everyone-defaults during resolution.
   *  Authorization is expressed ONLY here (plus the grid), never via grants. */
  roleBindings?: RoleBinding[];
  /** Set only on a LISTING row, never stored: the subject holds permission grants
   *  but has no user record. Such a row carries no status — no record states one,
   *  so it claims nothing about the grants being on or off. */
  noRecord?: boolean;
}

/** An audit event's level, lowest first; the retention policy's minimum compares in this order. */
export type AuditLevel = 'debug' | 'info' | 'warning' | 'error' | 'security';

/** How an audited action ended. */
export type AuditOutcome = 'success' | 'denied' | 'failed' | 'skipped';

/** A durable, redacted audit event: who acted, through which token, on what, with what outcome.
 *  Never contains raw bearer tokens, secrets, or full spec bodies. */
export interface AuditEvent {
  id: string;
  timestamp: string;
  level: AuditLevel;
  /** e.g. 'auth' | 'mcp' | 'admin' | 'project' | 'lock' | 'pack' | 'producer' | 'audit' */
  category: string;
  /** Canonical action name, e.g. 'mcp.tool.call', 'token.mint', 'user.create'. */
  action: string;
  outcome: AuditOutcome;
  /** Resolved identity responsible for the action. */
  actor: PrincipalSubject;
  /** Credential id used for the request — never the raw token. */
  tokenId?: string;
  projectId?: string;
  requestId?: string;
  /** Redacted target identifier: tool name, route, key id, pack name, … */
  target?: string;
  /** Small redacted diagnostic payload serialized by policy. */
  metadata?: string;
  /** The project whose operation reached this one, when the action did not
   *  bind it directly (a family migration's start, or the family root a
   *  deprecated member-qualified selector named). */
  composition?: string;
}

/** Admin filter for querying the audit log; unset fields match everything. */
export interface AuditQuery {
  projectId?: string;
  actorUserId?: string;
  tokenId?: string;
  category?: string;
  action?: string;
  outcome?: string;
  minimumLevel?: string;
  /** ISO-8601 inclusive time range bounds. */
  from?: string;
  to?: string;
  limit?: number;
}

/** How one diagnostic check came out; a fail makes the instance unhealthy, a warn degraded. */
export type DiagnosticStatus = 'pass' | 'warn' | 'fail';

/** One diagnostic check outcome inside an instance health report. */
export interface DiagnosticCheckResult {
  id: string;
  status: DiagnosticStatus;
  message: string;
  observedAt: string;
  details?: string;
}

/** Resource usage observed for one scope ('instance' or a project id). */
export interface ResourceUsageSnapshot {
  scope: string;
  capturedAt: string;
  projectCount?: number;
  projectBytes?: number;
  mcpRequestsLastMinute?: number;
  auditEventsToday?: number;
  /** Advisory observe/warn findings annotated by quota rules. */
  quotaMessages: string[];
}

/** How an exceeded quota limit is labelled. The quota policy is advisory: neither
 *  mode blocks or throttles. A configured 'block' is refused at start, naming observe. */
export type QuotaMode = 'observe' | 'warn';

/** Advisory quota policy protecting the instance; observe/warn only. */
export interface ResourceQuotaPolicy {
  enabled: boolean;
  maxProjectsPerUser?: number;
  maxMcpRequestsPerMinute?: number;
  maxProjectBytes?: number;
  maxAuditEventsPerDay?: number;
  mode: QuotaMode;
}

/** An instance's overall health. */
export type InstanceHealthStatus = 'ok' | 'degraded' | 'unhealthy';

/** The assembled read-only instance health report. */
export interface InstanceHealthReport {
  status: InstanceHealthStatus;
  generatedAt: string;
  checks: DiagnosticCheckResult[];
  usage?: ResourceUsageSnapshot[];
}

/** How much of an audit event's metadata is persisted. A configured 'full-redacted'
 *  is refused at start, naming redacted: the two were never different. */
export type AuditMetadataMode = 'none' | 'redacted';

/** Instance-level durable audit capture and retention policy. */
export interface AuditRetentionPolicy {
  enabled: boolean;
  /** Lowest event level that is captured at all. */
  minimumLevel: AuditLevel;
  retentionDays: number;
  /** Optional longer retention for 'security'-level events. */
  securityRetentionDays?: number;
  /** Whether read-only actions are captured (high volume). */
  includeReadEvents: boolean;
  /** How much event metadata is persisted. */
  metadataMode: AuditMetadataMode;
}

/** Where an approval request stands. */
export type ApprovalRequestStatus = 'pending' | 'approved' | 'denied' | 'expired' | 'completed' | 'cancelled';

/** A durable request for a privileged hosted action, awaiting an authorized decision.
 *  The payload is redacted — never raw secrets or bearer tokens. */
export interface ApprovalRequest {
  id: string;
  /** Requested action kind: 'project:init', 'token:mint', 'pack:install'… A lock is never a request kind: it is an action. */
  kind: string;
  status: ApprovalRequestStatus;
  /** Identity that requested the action. */
  requestedBy: PrincipalSubject;
  /** Credential id the request came through, when via MCP/HTTP auth. */
  requestedTokenId?: string;
  /** Hosted project affected, when project-scoped. */
  projectId?: string;
  /** Human-readable redacted summary for approval UI/CLI. */
  summary: string;
  /** Redacted payload type identifier, e.g. 'ProjectInitRequest'. */
  payloadType?: string;
  /** Small redacted serialized payload needed to execute the approved action. */
  payload?: string;
  createdAt: string;
  /** After this instant a pending approval is invalid. */
  expiresAt?: string;
  decidedAt?: string;
  decidedBy?: PrincipalSubject;
  decisionReason?: string;
  /** Set when an approved project:init is executed: one line per pack the
   *  instance policy applied and for the governing-profile step, each with its
   *  headline doctrine changes and finding totals (from the init's
   *  GovernedProjectCreation). The full impacts are in the project.init.policy
   *  audit event. Absent for every other kind and before execution. */
  executionSummary?: string;
}

/** A decision supplied by an authorized user/admin for a pending approval request. */
export interface ApprovalDecision {
  requestId: string;
  /** False means denied. */
  approved: boolean;
  reason?: string;
  /** Identity making the decision — MUST differ from the request's requestedBy. */
  decidedBy: PrincipalSubject;
  decidedAt: string;
}

/** The profile selection applied to a hosted project at initialization or reconciliation. */
export interface ProjectProfileSelection {
  profileIds: string[];
  requiredPackNames: string[];
  defaultPackNames?: string[];
  selectedBy?: PrincipalSubject;
  selectedAt: string;
}

/** A request to initialize a new hosted project (project-lifecycle tools,
 *  admin UI, CLI, or MCP-assisted setup). */
export interface ProjectInitRequest {
  id: string;
  displayName?: string;
  description?: string;
  /** The organization unit that owns the project. REQUIRED — every project is
   *  placed at creation so permission rules can always enumerate it; a
   *  fresh instance must create its first organization unit before
   *  initializing projects. */
  ownerUnitId: string;
  profileSelection?: ProjectProfileSelection;
}

/** project_clone_request — a hosted clone request (sdd_host_clone_project): the
 *  source record, the new project's id and required owner unit, and how deep and
 *  in which language the clone is made. It names no filesystem path, and it is
 *  the payload a pending project:clone approval carries. */
export interface ProjectCloneRequest {
  /** The hosted record cloned; the caller needs project:read over it. */
  sourceProjectId: string;
  /** The new project's id (the project-id grammar), unused on the instance. */
  id: string;
  /** The organization unit the new project is placed in; project:create over it decides. */
  ownerUnitId: string;
  /** How much of the design the clone keeps; omitted, implementations. */
  depth?: CloneDepth;
  /** The language the clone is realized in; omitted, the source's. */
  language?: string;
}

/** hosted_clone_result — what an executed hosted clone created. It carries no
 *  server path: the record's root and the clone report's destination, staging
 *  and backup paths stay on the server, and the plan names only locations inside
 *  the project and hosted ones. */
export interface HostedCloneResult {
  /** The new project's record id. */
  projectId: string;
  /** The record it was cloned from. */
  sourceProjectId: string;
  /** The plan the clone applied; its paths are relative to the project, never a server folder. */
  plan: ClonePlan;
  /** One per required pack the policy installed because the clone lacked it, in application order. */
  packImpacts: PackImpact[];
  /** The required packs the clone lacked that the instance could not resolve, so none was installed. */
  unresolvedPacks: string[];
}

/** How the instance pack policy is enforced on a project. */
export type PackEnforcementMode = 'warn' | 'block' | 'auto_reconcile';

/** The hosted instance's pack/profile policy governing project initialization. */
export interface InstancePackPolicy {
  id: string;
  /** Packs every project must carry. */
  requiredGlobalPacks: string[];
  /** Packs applied to new projects unless explicitly overridden. */
  defaultProjectPacks: string[];
  allowedProfileIds?: string[];
  requiredProfileIds?: string[];
  blockedPackNames?: string[];
  requireProfileSelection: boolean;
  /** 'warn' (findings surface, actions proceed) | 'block' (violations reject) |
   *  'auto_reconcile' (like warn, and reconcileProjectPolicy may install missing packs). */
  enforcementMode: PackEnforcementMode;
  updatedAt: string;
  updatedBy?: PrincipalSubject;
}

/** Outcome of evaluating a project (or init request) against the active pack policy. */
export interface PolicyEvaluationResult {
  compliant: boolean;
  /** The enforcement mode the evaluation ran under. */
  mode: PackEnforcementMode;
  missingPackNames: string[];
  blockedPackNames: string[];
  missingProfileIds: string[];
  /** Required/default packs the server-global set cannot resolve at all — absent
   *  from both tiers, or a directory/name-mismatch the resolver cannot map. Distinct
   *  from missingPackNames (resolvable, just not installed): an unresolved pack
   *  signals an instance-side gap that reconciliation cannot remedy. */
  unresolvedPacks: string[];
  /** The project's effective projectType at evaluation time — the architectural
   *  profile actually governing its components. Absent for an init-request
   *  evaluation (no project exists yet). Reported so a selection that was
   *  recorded but never applied is visible: profile compliance is about the
   *  recorded selection, while this is what the validator really enforces. */
  governingProfileId?: string;
  /** Recorded profileSelection ids that are not the governing projectType. Empty
   *  for an init-request evaluation. Non-empty is the honest report of
   *  selection-versus-reality drift: reconciliation applies the first resolvable
   *  one when policy requires a profile that is not governing, or when the
   *  recorded projectType resolves to no loaded profile — a deliberate,
   *  resolvable, policy-compliant choice is reported here and left alone. */
  unappliedProfileIds: string[];
  /** Human-readable findings for summaries and UI. */
  messages: string[];
  /** Per pack a reconcile applies (or, from an evaluation, would apply): its
   *  impact on the project, measured before the write against the configuration
   *  as it stood. A reconcile is an unattended policy write, so these are how its
   *  result states what it changed. Empty when nothing is, or would be, applied. */
  impacts?: PackImpact[];
  /** evaluateInitRequest only: per required/default pack the init would apply,
   *  what it changes against wairon's defaults — the doctrine half alone (no
   *  project exists yet to validate). */
  doctrine?: PackDoctrine[];
}

/** The server-global pack tier a pack resolved from. */
export type GlobalPackTier = 'instance' | 'image';

/** A server-global declarative pack resolved to its content for vendoring into a
 *  project, carrying its canonical identity so a project's compliance is checked
 *  and reported on the same key it is installed under. */
export interface ResolvedGlobalPack {
  /** The policy-supplied name that resolved to this pack (a file stem or manifest name). */
  requestedName: string;
  /** The pack's canonical manifest name — the identity it is vendored under. */
  name: string;
  /** The pack's serialized declarative content, ready to vendor. */
  content: string;
  /** The server-global tier it resolved from. */
  tier: GlobalPackTier;
}

/** The outcome of resolving policy-supplied pack names against the server-global
 *  set: the packs that resolved (canonical name + content) and the names with no
 *  match in either tier — the unresolved list that lets init/reconcile report
 *  honestly instead of silently skipping. */
export interface PackResolution {
  resolved: ResolvedGlobalPack[];
  unresolved: string[];
}

/** A node in the hosted organization hierarchy (department, team, domain, …). */
export interface OrganizationUnitRecord {
  /** Qualified dot-path identity from the org root: the parent's qualified id +
   *  '.' + slug (a root unit's id IS its slug), e.g. "company_a.it.team_a". The
   *  stable unique key referenced by placements.unitId, assignment scopeIds,
   *  user.unitId, and exposeTo[]. Uniqueness is enforced on this qualified path;
   *  a create or move onto an existing id is an error (never a silent
   *  overwrite). There is no hidden opaque key. */
  id: string;
  name: string;
  /** e.g. 'business_entity' | 'department' | 'team' | 'portfolio' | 'group' */
  kind: string;
  /** Local segment, unique among sibling units under the same parentId
   *  (top-level slugs are unique instance-wide). Lowercase [a-z0-9-], dot-free
   *  ('.' is the qualified-id separator). Reused freely across parents:
   *  company_a.it and company_b.it coexist. */
  slug: string;
  /** Qualified id of the parent organization unit; absent for a root/tenant unit. */
  parentId?: string;
  status: string;
  createdAt: string;
  createdBy: PrincipalSubject;
  /** Surface-visibility posture of this unit's subtree: 'inherit' (default — take
   *  the parent's posture; a root unit inherits 'open'), 'open', or 'closed'
   *  (placements hidden from everyone outside this unit's subtree except units
   *  granted via exposeTo). Tenant roots are always closed toward OTHER tenant
   *  roots — cross-tenant visibility exists only through exposeTo (fail-closed). */
  visibility?: string;
  /** Unit ids granted visibility into this unit's subtree placements — the
   *  allow-list that punches holes through a closed posture and the ONLY path
   *  across tenant roots. No deny-lists: restrict by placing sensitive projects
   *  in a closed group instead. */
  exposeTo?: string[];
}

/** Places (or shares) a hosted project into an organization unit. Visual grouping only —
 *  placements never confer reachability. */
export interface ProjectPlacement {
  id: string;
  projectId: string;
  unitId: string;
  /** e.g. 'owner' | 'shared' */
  role: string;
  createdAt: string;
  createdBy: PrincipalSubject;
}

/** Both collections of the organization store, loaded together. */
export interface OrganizationState {
  units: OrganizationUnitRecord[];
  placements: ProjectPlacement[];
}

/** What happens to a removed organization unit's content. */
export type UnitDispositionKind = 'migrate' | 'alternative' | 'absorb' | 'cascade';

/** The chosen resolution when removing an organization unit — a unit is never
 *  silently cascade-deleted; the caller picks what happens to its child units
 *  and project placements. Every non-cascade disposition is an explicit move
 *  that rewrites the moved subtree's qualified ids and every reference to them. */
export interface UnitDisposition {
  /** 'migrate' (content → an existing targetUnitId) | 'alternative' (create a
   *  new sibling newSlug/newName and move content in — how a rename/replace is
   *  expressed) | 'absorb' (content → the parent unit) | 'cascade' (delete this
   *  unit with its entire subtree and their placements). */
  kind: UnitDispositionKind;
  /** Required for kind='migrate': the existing destination unit that adopts this
   *  unit's children/placements. Must exist and must not be this unit or one of
   *  its own descendants. */
  targetUnitId?: string;
  /** Required for kind='alternative': slug of a new unit created under the same
   *  parent (unique among siblings) into which all content is moved. */
  newSlug?: string;
  /** Optional display name for the 'alternative' replacement unit; defaults to
   *  the removed unit's name. */
  newName?: string;
}

/** A CONTAINER-level backup binding, distinct from the per-project real-repo
 *  binding (GitConfig): binds an organization unit's subtree — or the whole
 *  instance structure — to its own backing repository. A unit binding mirrors
 *  every subtree project's .wai/ tree into the container repo; an instance
 *  binding mirrors the hosted instance structure itself (the flat JSON in the
 *  data root that no per-project repo covers) for real backup and restore. The
 *  secret store is NEVER mirrored; credentials appear only as hashed records. */
export interface GitBackingBinding {
  id: string;
  /** 'unit' (a container repo for the unit's subtree) or 'instance'. */
  scopeKind: 'unit' | 'instance';
  /** The qualified unit id for scopeKind 'unit'; absent for 'instance'. */
  scopeId?: string;
  remote: string;
  branch: string;
  /** Interval for the periodic backup sweep; absent = manual sync only. */
  periodicSyncMinutes?: number;
  /** The sweep skips the commit when the mirrored content is unchanged (default true). */
  skipIfClean?: boolean;
  /** Secret-store key of this connection's own PAT (a distinct org/account per
   *  binding); the binding resolves it first, then the shared `git-token`. */
  credentialRef?: string;
  /** Instance scope only: also mirror hashed credential records
   *  (auth/credentials.json). Default false — a full restore of local logins /
   *  agent tokens needs them, but hashes then live in the remote repo. */
  includeCredentials?: boolean;
  /** ISO-8601 timestamp of the last successful sync. */
  lastSyncAt?: string;
  createdAt: string;
  createdBy: PrincipalSubject;
}

// ── Public share links + artifact hosting (sdd_host) ─────────────────────────

/** A public share link: an unguessable token (stored ONLY as a salted hash)
 *  granting read-only access to a single captured view of one project. */
export interface ShareLink {
  id: string;
  /** Salted hash of the share token; the raw token is never stored. */
  tokenHash: string;
  projectId: string;
  /** The captured view kind (architecture | types | databases). */
  view: string;
  /** The immutable snapshot this link serves. */
  snapshotId: string;
  mode: 'snapshot' | 'live';
  enabled: boolean;
  /** ISO-8601 expiry; absent = no expiry. */
  expiresAt?: string;
  allowDownloadHtml: boolean;
  allowDownloadOpenapi: boolean;
  /** CSP frame-ancestors embedding allowlist (empty = not embeddable). */
  frameAncestors: string[];
  createdBy: PrincipalSubject;
  createdAt: string;
}

/** An immutable, point-in-time capture a share link serves — written once. */
export interface ShareSnapshot {
  id: string;
  projectId: string;
  view: string;
  capturedAt: string;
  /** Serialized CanvasModel JSON for the view. */
  canvasModel?: string;
  /** Standalone HTML export, when captured. */
  html?: string;
  /** Every per-portal OpenAPI document in the shared surface, one per published
   *  Portal, so a multi-portal project shares each API separately — distinct
   *  portals are never merged into a combined document. Serving selects one by
   *  portalId; when more than one is present and none is selected, an index
   *  lists them. */
  openapiSet?: NamedOpenApiSpec[];
}

/** How one access to a share link ended. */
export type ShareAccessOutcome = 'served' | 'denied-disabled' | 'denied-expired' | 'not-found' | 'denied-download';

/** How resolving a share token for its view ended (a view is never a download, so it is never denied-download). */
export type ShareViewOutcome = 'served' | 'denied-disabled' | 'denied-expired' | 'not-found';

/** One recorded access to a share link on the public surface. */
export interface ShareAccessEntry {
  id: string;
  linkId: string;
  at: string;
  ip: string;
  userAgent: string;
  referer?: string;
  outcome: ShareAccessOutcome;
}

/** The owner's request to create a share link. */
export interface ShareLinkInput {
  projectId: string;
  view: string;
  mode: 'snapshot' | 'live';
  /** Artifact kinds to capture (canvas | html | openapi). */
  artifacts: string[];
  expiresAt?: string;
  allowDownloadHtml?: boolean;
  allowDownloadOpenapi?: boolean;
  frameAncestors?: string[];
}

/** The mutable settings an owner may change on an existing share link. */
export interface ShareLinkUpdate {
  enabled?: boolean;
  expiresAt?: string;
  allowDownloadHtml?: boolean;
  allowDownloadOpenapi?: boolean;
  frameAncestors?: string[];
}

/** Result of creating a link: the record + the raw token, shown once. */
export interface ShareLinkCreated {
  link: ShareLink;
  token: string;
}

/** Request context recorded on every unauthenticated share access. */
export interface ShareRequestMeta {
  ip: string;
  userAgent: string;
  referer?: string;
}

/** Outcome of resolving a share token — the snapshot model + download perms. */
export interface SharedViewResult {
  found: boolean;
  outcome: ShareViewOutcome;
  link?: ShareLink;
  /** Serialized snapshot canvas model, on success. */
  model?: string;
  /** Captured self-contained view HTML, on success — served by the portal so it
   *  never reaches into the snapshot repository itself. */
  html?: string;
  allowDownloadHtml?: boolean;
  allowDownloadOpenapi?: boolean;
}

/** Outcome of a share artifact download. */
export interface ShareArtifactResult {
  found: boolean;
  outcome: ShareAccessOutcome;
  kind?: string;
  content?: string;
  contentType?: string;
}

/** Maps an organization unit's previous qualified id to its new one after a
 *  reparent or rename. reparentUnit returns one per moved unit (the unit plus
 *  every descendant) so callers rewrite every reference to the old id —
 *  placements, assignment scopes, user home units, and exposeTo lists. */
export interface UnitIdRemap {
  oldId: string;
  newId: string;
}

/** A remote project public surface consumed across project boundaries. */
export interface RemotePublicInterfaceRef {
  projectId: string;
  systemInterfaceId: string;
  version?: string;
  reason: string;
}

/** Where a cross-project relation stands. */
export type ProjectRelationStatus = 'active' | 'suspended' | 'retired';

/** A directed cross-project relation: source consumes target's public interface. */
export interface ProjectRelationRecord {
  id: string;
  sourceProjectId: string;
  targetProjectId: string;
  /** e.g. 'consumes' | 'depends-on' | 'observes' */
  kind: string;
  targetPublicInterface: RemotePublicInterfaceRef;
  reason: string;
  /** Only an active relation confers reachability. */
  status: ProjectRelationStatus;
  /** Recorded by the server when the relation is first created; kept on update. */
  createdAt: string;
  /** Recorded by the server from the creating principal; kept on update. */
  createdBy: PrincipalSubject;
}

/** A redacted summary of one published system-level interface. Never carries private
 *  components, narratives, implementations, root paths, or secrets. */
export interface PublicInterfaceSummary {
  id: string;
  name: string;
  type: string;
  audience: string;
  version?: string;
  stability?: string;
  methods: string[];
  endpoints?: string[];
  publicTypes?: string[];
  details: string;
}

/** A downloadable rendered surface document (generate-and-download, the diagram pattern). */
export interface SurfaceArtifact {
  body: string;
  contentType: string;
  filename: string;
}

/** The computed surface-visibility view of one observer project (visibility_rules). */
export interface VisibilityResolution {
  observerProjectId: string;
  /** Units the observer's placements land in, plus their ancestor chains. */
  observerUnitIds: string[];
  /** Per visible target: the audience distance and the placement unit that granted visibility. */
  visibleProjects: { projectId: string; distance: 'department' | 'instance' | 'partner'; via: string }[];
}

/** How far an observer stands from a project in the unit graph, nearest first. */
export type AudienceDistance = 'department' | 'instance' | 'partner';

/** One entry of the visibility-resolved discovery catalog (listVisibleSurfaces). */
export interface VisibleSurfaceEntry {
  projectId: string;
  distance: AudienceDistance;
  /** Redacted catalog summaries, already audience-filtered for this observer. */
  interfaces: PublicInterfaceSummary[];
}

/** The stored, redacted public surface of one hosted project at one spec state. */
export interface ProjectPublicSurfaceSnapshot {
  projectId: string;
  stateId: string;
  systemName: string;
  interfaces: PublicInterfaceSummary[];
  exportedAt: string;
  exportedBy?: PrincipalSubject;
}

/** One project id reachable from the caller's current project, with the relations
 *  that make it reachable. */
export interface ReachableProjectRef {
  projectId: string;
  relationIds: string[];
  relationKinds: string[];
  publicInterfaceIds: string[];
}

/** What a landscape node stands for. */
export type LandscapeNodeKind = 'orgUnit' | 'project' | 'publicInterface';

/** A node of the hosted landscape graph (unit, project, or public interface). */
export interface LandscapeNode {
  id: string;
  label: string;
  nodeKind: LandscapeNodeKind;
  projectId?: string;
  unitId?: string;
  publicInterfaceId?: string;
  status?: string;
  /** True when the caller can act on this scope. False/absent on an
   *  ancestor-breadcrumb (context) unit included only so the hierarchy stays
   *  navigable to the root — shown read-only, its non-visible children omitted.
   *  An instance-admin sees every node actionable. */
  actionable?: boolean;
}

/** What a landscape edge says about its two ends. */
export type LandscapeEdgeKind = 'contains' | 'owns' | 'shared_with' | 'publishes' | 'consumes' | 'depends_on' | 'mirrors';

/** A directed edge of the hosted landscape graph. */
export interface LandscapeEdge {
  from: string;
  to: string;
  edgeKind: LandscapeEdgeKind;
  relationId?: string;
  label?: string;
}

/** The assembled hosted landscape graph. */
export interface LandscapeGraphModel {
  nodes: LandscapeNode[];
  edges: LandscapeEdge[];
  generatedAt: string;
  scope?: string;
}

/** The name a person knows a provider by: its display name, else its id. */
function providerLabel(provider: IdentityProviderConfig): string {
  return provider.displayName || provider.id;
}

/**
 * The one sentence saying why SSO through this provider cannot work yet, worded
 * for an administrator, or undefined when nothing prevents it. Today there is one
 * problem: the provider names no allowed redirect address. Every place that
 * refuses, hides, warns about or lists a provider's readiness uses this.
 */
export function providerSetupProblem(provider: IdentityProviderConfig): string | undefined {
  const named = (provider.allowedRedirectUris ?? []).some((u) => typeof u === 'string' && u.trim() !== '');
  if (named) return undefined;
  return (
    `SSO through ${providerLabel(provider)} will not work until its allowed redirect addresses are set ` +
    '(allowedRedirectUris, or WAIRON_OIDC_ALLOWED_REDIRECT_URIS) — usually https://<this host>/web/sso/callback'
  );
}

/** What a person is told when they try to sign in through a provider that is not
 *  set up yet. Echoes no supplied address. */
export function providerNotSetUpMessage(provider: IdentityProviderConfig): string {
  return `Sign-in through ${providerLabel(provider)} is not set up yet. Ask an administrator to finish its setup.`;
}

/** An OIDC/SSO identity provider configuration. Never carries a raw client secret —
 *  clientSecretRef points into the host secret mechanism. */
export interface IdentityProviderConfig {
  id: string;
  /** Optional admin-set human label, shown on the login screen's
   *  "Sign in with <displayName>" button. Defaults to the provider id when
   *  unset. Presentation only — never used for provider resolution. */
  displayName?: string;
  issuerUrl?: string;
  clientId?: string;
  clientSecretRef?: string;
  /** Email domains allowed to first-login provision, when set. */
  allowedDomains?: string[];
  /** Provider group claims that map to instance-admin, when set. */
  adminGroupClaims?: string[];
  /** Exact-match allowlist of redirect URIs accepted for this provider's SSO flow.
   *  A provider must name the addresses it may return to: a redirectUri not on the
   *  list is refused, and an unset or empty list means no sign-in can start
   *  through the provider (see providerSetupProblem in idp.ts). */
  allowedRedirectUris?: string[];
  /** Explicit browser-facing (front-channel) authorization endpoint override.
   *  When set, wins over OIDC discovery. The PUBLIC URL
   *  the user's browser is redirected to; the split-horizon lever paired with an
   *  internal tokenEndpoint. */
  authorizationEndpoint?: string;
  /** Explicit server-facing (back-channel) token endpoint override. When set, wins
   *  over discovery. The URL the host calls directly for code->token
   *  exchange, so it may be a VPC-internal address unreachable from the internet. */
  tokenEndpoint?: string;
  /** Explicit JWKS URI override for id_token signature verification (server-facing
   *  back-channel; may be VPC-internal). When unset, resolved from discovery. */
  jwksUri?: string;
  /** Explicit userinfo endpoint override (server-facing back-channel), used as a
   *  fallback identity-verification path when JWKS verification is unavailable. */
  userinfoEndpoint?: string;
  enabled: boolean;
  updatedAt: string;
}

/** The resolved set of OIDC endpoints for one identity provider, computed once by
 *  the identity provider adapter (from explicit config overrides, OIDC discovery) and threaded through the authorization-URL build,
 *  code->token exchange, and id_token verification. Splits the browser-facing
 *  front-channel (authorizationEndpoint) from the server-facing back-channel
 *  (tokenEndpoint, jwksUri, userinfoEndpoint) so the two may live at different
 *  addresses (public authorize vs VPC-internal token/jwks). Mirrors
 *  .wai/specs/types/provider_endpoints.yaml. */
export interface ProviderEndpoints {
  /** The provider's canonical issuer identifier, matched against the id_token iss claim. */
  issuer: string;
  /** Browser-facing (front-channel) authorization endpoint the user agent is redirected to. */
  authorizationEndpoint: string;
  /** Server-facing (back-channel) token endpoint the host calls for code->token exchange. */
  tokenEndpoint: string;
  /** Server-facing JWKS URI providing the public keys for id_token signature verification. */
  jwksUri?: string;
  /** Server-facing userinfo endpoint used as a fallback verification path. */
  userinfoEndpoint?: string;
}

/** Reserved prefix marking a session id as a first-class web-session
 *  credential — transport and auth code brand-check credentials against it. */
export const WEB_SESSION_PREFIX = 'ws_';

/** A durable browser session for the hosted web UI. The session id (reserved
 *  prefix) is itself a first-class credential — it resolves to a Principal via
 *  authenticateCredential exactly like a bearer token, so the browser reuses
 *  every scoped endpoint. Created on SSO sign-in, removed on sign-out, expiring. */
export interface WebSession {
  id: string;
  subject: PrincipalSubject;
  /** The session's project narrowing ('*' = none). It stores no permissions:
   *  the single auth authority resolves permissionSubject (roleBindings +
   *  instanceAdmin) LIVE at authentication. */
  projects: string[];
  createdAt: string;
  expiresAt: string;
  lastSeenAt?: string;
  providerId?: string;
  /** Optional correlated user-bound token id, for correlated revocation; never
   *  a raw token. Unset when the session itself is the credential. */
  tokenId?: string;
  /** SSO only: ISO-8601 time by which the identity provider must vouch for the
   *  session again. Absent on a password session. */
  renewAt?: string;
  /** SSO only: the provider's refresh token, replaced whenever a renewal rotates
   *  it. Never projected, listed, logged or returned by any API. */
  providerRefreshToken?: string;
}

/** What one successful renewal with the identity provider changes on an SSO
 *  browser session. */
export interface SessionRenewal {
  /** ISO-8601 time by which the provider must vouch again. */
  renewAt: string;
  /** The refresh token to hold from now on; null keeps the one held. */
  providerRefreshToken: string | null;
  /** The session's subject with display name and email as the provider now states them. */
  subject: PrincipalSubject;
}

/** An SSO session ends this long after its last request. */
export const SSO_SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
/** A built-in password session ends this long after its last request. */
export const PASSWORD_SESSION_IDLE_MS = 12 * 60 * 60 * 1000; // 12 hours

/**
 * The idle window of a session, or null when it has none. An SSO session (one
 * with a providerId) is the provider's: 7 days. The local-developer session of
 * `wairon dev` (a local-issuer session narrowed to one project, never '*') has
 * none. Any other session is the built-in super-admin's password session: 12
 * hours. Shared by authentication, the store's prune and the index's due list.
 */
export function sessionIdleWindowMs(session: WebSession): number | null {
  if (session.providerId) return SSO_SESSION_IDLE_MS;
  if (session.subject?.issuer === 'local' && !(session.projects ?? []).includes('*')) return null;
  return PASSWORD_SESSION_IDLE_MS;
}

/** True when the session is idle-expired at `nowMs`: its idle window has passed
 *  since its lastSeenAt (else its createdAt). */
export function isSessionIdleExpired(session: WebSession, nowMs: number): boolean {
  const window = sessionIdleWindowMs(session);
  if (window === null) return false;
  const last = Date.parse(session.lastSeenAt ?? session.createdAt);
  if (!Number.isFinite(last)) return false;
  return nowMs >= last + window;
}

/** What a node of the web UI's architecture graph stands for. */
export type WebGraphNodeKind = 'unit' | 'project' | 'subsystem' | 'component' | 'interface' | 'implementation' | 'type';

/** One node of the web UI's level-of-detail architecture graph. */
export interface WebGraphNode {
  id: string;
  label: string;
  kind: WebGraphNodeKind;
  /** A type node's kind (entity, value-object, signature or enum); absent on every other node. */
  typeKind?: TypeKind;
  /** Detail level: lower = higher-level (landscape/subsystem), deeper = L2/L3/L4
   *  (0 unit/project, 1 subsystem, 2 component, 3 interface/type, 4 implementation). */
  level: number;
  /** Id of the containing node, for hierarchical expand/collapse. Spans the full
   *  environment tree: unit→unit (nested org hierarchy over the qualified unit
   *  paths), unit→project, project→subsystem, subsystem→component,
   *  component→interface. Absent only at the environment root. */
  parentId?: string;
  projectId?: string;
  status?: string;
  /** Count of validation errors and warnings on this node (overlaid on the project tier). */
  issueCount?: number;
  /** Count of validation notices on this node, kept apart from issueCount so a
   *  node holding only notices is never drawn as failing. */
  noticeCount?: number;
  /** True when the caller can act on this scope. False/absent on an ancestor
   *  breadcrumb shown read-only only so the tree stays navigable to a deeper
   *  actionable scope (the no@org + yes@one-project case). Carried through from
   *  LandscapeNode.actionable on the landscape tier. */
  actionable?: boolean;
}

/** A level-of-detail graph payload for the web UI: the landscape tier, or one
 *  project's spec graph expanded to the requested level. */
export interface WebGraphModel {
  /** 'landscape' | 'project' */
  tier: string;
  nodes: WebGraphNode[];
  edges: LandscapeEdge[];
  /** The maximum detail level included. */
  level: number;
  generatedAt: string;
  scope?: string;
  /** Project tier: how current the overlaid findings are; absent means current. */
  findingsState?: FindingsState;
}

/** A project's editable configuration view for the web UI: the project-level
 *  architectural profile GOVERNING the project (project.yaml `projectType`,
 *  'backend' default), whether the project currently holds a lock record, and —
 *  so the UI can tell whether that profile is actually in force — where it comes
 *  from, whether it resolves at all, any pack adopted to make it resolve, and the
 *  parts of the project it does not govern. */
export interface ProjectConfigView {
  projectType: string;
  /** Whether a lock is IN FORCE — a record exists AND its gate identity still
   *  matches. Deliberately not "a record exists": a stale record freezes nothing,
   *  so reporting it as locked claimed a freeze that did not hold. */
  locked: boolean;
  /** A lock record exists but no longer matches: the specs or the governing
   *  doctrine moved since it was taken, so promotion refuses until a re-lock.
   *  Distinguished from never-locked so a UI can prompt for the re-lock instead of
   *  presenting the project as though it was never frozen. */
  lockStale?: boolean;
  /** "builtin" for a built-in profile or project kind, otherwise the canonical
   *  name of the registered pack contributing it. Absent when the recorded value
   *  resolves to no loaded profile. */
  profileSource?: string;
  /** Whether the recorded projectType actually resolves to a governing profile.
   *  False means the project's doctrine — stereotype fencing and the profile's
   *  rules block — is NOT being applied even though a name is recorded. A write
   *  through setProjectType always leaves this true; false is reachable via a
   *  hand-edited/legacy project.yaml, or a pack removed afterwards. */
  profileResolvable: boolean;
  /** Set only on the view returned by a setProjectType call that had to vendor a
   *  server-global pack into the project to make the selected profile resolve. */
  adoptedPackName?: string;
  /** Recorded profileSelection ids that are NOT the governing projectType.
   *  projectType takes exactly one profile, so a multi-id selection leaves a
   *  remainder: reported rather than silently dropped, and belonging on
   *  individual subsystems (subsystem.profile) if it should apply at all. */
  unappliedProfileIds?: string[];
  /** Ids of subsystems declaring a profile of their own, which therefore takes
   *  precedence over the project-level profile for their components. */
  overridingSubsystemIds?: string[];
  /** Returned by setProjectType only: what the write changed on the project — the
   *  new governing profile (and the pack registered to contribute it, when one
   *  was) measured before the write. */
  impact?: PackImpact;
  /** Where the project was cloned from (its project.yaml clonedFrom), so the
   *  project page shows its Origin tab; absent for a project that is not a
   *  clone. Read-only: no write sets it. */
  clonedFrom?: ClonedFrom;
}

/** The pre-auth login-options projection the login screen renders from: which
 *  sign-in methods this hosted instance offers. Served UNAUTHENTICATED on the
 *  webUiEnabled-gated data plane, so it is deliberately minimal — a
 *  password-login flag plus enabled-provider ids and display labels (standard,
 *  safe pre-auth SSO discovery). NEVER carries secrets, clientIds, issuer URLs,
 *  endpoints, or any other provider config. Mirrors
 *  .wai/specs/types/web_login_options.yaml. */
export interface WebLoginOptions {
  /** Whether the built-in admin password login is configured (BOTH
   *  WAIRON_ADMIN_USER and WAIRON_ADMIN_PASSWORD set on the server). */
  passwordLogin: boolean;
  /** One entry per ENABLED identity provider — displayName is the admin-set
   *  label, defaulting to the provider id. Disabled providers never appear.
   *  available is false (with a user-facing unavailableReason) when the provider
   *  is not set up yet; the admin-worded setup problem is never sent pre-auth. */
  providers: { id: string; displayName: string; available: boolean; unavailableReason?: string }[];
}

/** One identity provider as an administrator sees it in a listing: the stored
 *  configuration paired with its setupProblem (absent when nothing is wrong).
 *  Mirrors .wai/specs/types/identity_provider_listing.yaml. */
export interface IdentityProviderListing {
  provider: IdentityProviderConfig;
  setupProblem?: string;
}

/** The answer to saving an identity provider: the stored configuration plus
 *  warnings telling the administrator what still prevents sign-in through it.
 *  Mirrors .wai/specs/types/identity_provider_save_result.yaml. */
export interface IdentityProviderSaveResult {
  provider: IdentityProviderConfig;
  warnings: string[];
}

/** The current principal's identity + derived capability flags, so the web
 *  client renders role-appropriately (an admin is a developer with more scope). */
export interface WebContext {
  subject: PrincipalSubject;
  /** True only for the env-anchored instance super-admin. Delegated/SSO admins
   *  are NOT flagged here — the client drives admin chrome from their
   *  project:admin visible scopes; every endpoint enforces server-side. */
  isAdmin: boolean;
  /** True when this context comes from the local developer server (`wairon dev`):
   *  the SAME reused client hides the tenancy/login/account chrome (Landscape tier,
   *  project picker, sign-out, admin badge) and renders the single local project
   *  only. Absent/false in the hosted multi-tenant UI. */
  local?: boolean;
}

/** A hosted project's lifecycle status. */
export type HostedProjectStatus = 'active' | 'disabled';

/** A registered hosted project mapped to its isolated .wai/ root. */
export interface HostedProjectRecord {
  id: string;
  rootPath: string;
  status: HostedProjectStatus;
  createdAt: string;
  /** Derived (not persisted on the record): the project's home unit — its
   *  'owner' placement — populated when the record is listed for display. */
  unitId?: string;
  /** The record id of the project that declares this one as a member; absent
   *  for a family root. A member's rootPath is never persisted: it is derived
   *  as the parent's root joined with memberPath. */
  parentProjectId?: string;
  /** The member's path relative to its parent's root, forward slashes; present
   *  iff parentProjectId is. */
  memberPath?: string;
  /** Stage 8: why a disabled record is disabled — "part of <parent>" for a member
   *  retired as a part; cleared when the record is active again. */
  disabledReason?: string;
}

/** What a policy-governed hosted initialization created and applied: the
 *  persisted record (unchanged; this wrapper is never stored), each
 *  required/default pack the policy applied with its impact measured before the
 *  write, and the governing-profile step's impact, measured separately. Init is
 *  an unattended policy write: this is how its result states what it changed. */
export interface GovernedProjectCreation {
  record: HostedProjectRecord;
  packImpacts: PackImpact[];
  profileImpact?: PackImpact;
}

/** Whether the admin API is served. Where it listens is the host's adminHost. The
 *  exposure policy loader and setter refuse any other value; the data-directory upgrade
 *  stores the retired local_only, private_network and public (each only ever meant
 *  "served") as enabled. */
export type AdminApiMode = 'disabled' | 'enabled';

/** Runtime exposure posture for a hosted instance: which control-plane surfaces
 *  are bound over HTTP versus local/CLI-only. Mirrors
 *  .wai/specs/types/host_exposure_policy.yaml. */
export interface HostExposurePolicy {
  adminApiMode: AdminApiMode;
  /** Whether the optional browser admin UI is served. */
  adminUiEnabled: boolean;
  /** Whether the draft identity/audit control-plane API is served over HTTP. */
  identityApiEnabled: boolean;
  /** Whether the draft landscape control-plane API is served over HTTP. */
  landscapeApiEnabled: boolean;
  /** Whether the draft project-policy control-plane API is served over HTTP. */
  projectPolicyApiEnabled: boolean;
  /** Whether local CLI/container execution may use the control workflows even
   *  when HTTP admin APIs are disabled. */
  cliControlEnabled: boolean;
  /** Whether externally exposed HTTP control-plane surfaces must sit behind TLS. */
  requireTls: boolean;
  /** Optional allowed browser origins for UI/control-plane requests. */
  allowedOrigins?: string[];
  /** Optional CIDR/network labels allowed to reach private-network surfaces. */
  allowedNetworks?: string[];
  /** Whether the operations (health/usage/quota) control-plane API is served over HTTP. */
  operationsApiEnabled: boolean;
  /** Whether the unified browser web UI (SSO sign-in + live level-of-detail graph)
   *  is served over HTTP on the DATA-plane listener. A NEW public surface, so it is
   *  OPT-IN: false in the compatible default — existing instances are unaffected. */
  webUiEnabled: boolean;
}

/** Resolved runtime configuration for the hosting server. */
export interface HostConfig {
  host: string;
  port: number;
  adminHost: string;
  adminPort: number;
  dataDir: string;
  authEnabled: boolean;
  /** Runtime control-plane exposure posture; the secure compatible default is
   *  resolved when omitted. */
  exposurePolicy?: HostExposurePolicy;
  /** Advisory (observe/warn) resource quota policy, as overrides of the
   *  disabled default: each field set here wins, every unset field keeps the
   *  default (operations.ts effectiveQuotaPolicy). Set from WAIRON_QUOTA_POLICY
   *  by the serve command. Never blocks or throttles in this draft. */
  quotaPolicy?: Partial<ResourceQuotaPolicy>;
  /** Durable audit capture and retention policy, as overrides of the secure
   *  default: each field set here wins, every unset field keeps the default
   *  (audit.ts effectiveAuditPolicy). Set from WAIRON_AUDIT_POLICY by the serve
   *  command. */
  auditPolicy?: Partial<AuditRetentionPolicy>;
  /** True only when the server runs as the local single-project developer server
   *  (`wairon dev`): loopback-bound, auth off, the one project = the current
   *  working directory. NEVER set by the hosted `serve` command, so the dev-only
   *  auto-session path can never appear in a real deployment. */
  devMode?: boolean;
  /** Only on the local development server: the stamp of the wairon build the `wairon dev` process was started from. */
  buildStamp?: BuildStamp;
  /** Only on the local development server: the human commands the starting CLI hands the server,
   *  which the dev page runs (lock, generate, doctor). Absent on a hosted server, where the page
   *  offers none of them. */
  devCommands?: DevCommands;
  /** Built-in super-admin web-login username, read from WAIRON_ADMIN_USER by the
   *  serve command. When this or builtinAdminPassword is unset, password login is
   *  disabled (SSO-only) — the server still starts. */
  builtinAdminUser?: string;
  /** Built-in super-admin web-login password, read from WAIRON_ADMIN_PASSWORD by
   *  the serve command. Held in memory only — never persisted or logged; compared
   *  constant-time by authentication. */
  builtinAdminPassword?: string;
}

/** Singleton instance-identity record persisted at <dataDir>/instance.json:
 *  the boot-reserved UUIDs identifying the built-in subjects. Seeded ONCE by the
 *  lifecycle init entrypoint at first boot and never rotated; instance-admin
 *  recognition compares issuer 'local' AND userId === one of these persisted
 *  UUIDs, so an account NAME is never a subject id. */
export interface InstanceIdentity {
  /** Boot-reserved random UUID that IS the built-in super-admin's local userId. */
  superadminUserId: string;
  /** Boot-reserved random UUID for the devMode synthetic local-developer subject. */
  localDevUserId: string;
  /** ISO timestamp of the first-boot seeding. */
  createdAt: string;
}

/** Whether a project lifecycle action ran, or waits on an approval request. */
export type ProjectActionStatus = 'completed' | 'pending-approval';

/** The project lifecycle actions that run execute-primary. */
export type ProjectAction = 'project:init' | 'project:lock' | 'project:clone';

/** The standardized result of a project lifecycle action (initialize/clone/lock).
 *  EXECUTE-PRIMARY: when the caller is authorized the action RUNS and status is
 *  'completed' with the natural result; when their effective permission is
 *  'approval' the action is not run and status is 'pending-approval' carrying
 *  the created request. A 'no' permission never returns this — it raises Forbidden. */
export interface ProjectActionOutcome {
  status: ProjectActionStatus;
  action: ProjectAction;
  /** Human-readable outcome: the result detail when completed, or that a
   *  request was submitted when pending-approval. */
  summary: string;
  /** The pending approval request — only when status is 'pending-approval'. */
  approval?: ApprovalRequest;
  /** The lock record, present when a project:lock completed: the one written, or the one kept. */
  lock?: LockRecord;
  /** A project:lock that kept the record on file: it already certified the design (nothing was written). */
  kept?: boolean;
  /** A project:lock of a tree holding the L0 and nothing below it, never approved: nothing to approve, nothing written. */
  nothingToApprove?: boolean;
  /** A project:init executed in this call only: the created record with the
   *  impacts of every pack and of the governing-profile step the init applied. */
  creation?: GovernedProjectCreation;
  /** A project:clone executed in this call only: the new record, the plan
   *  applied and the packs the policy installed. */
  clone?: HostedCloneResult;
}

/** A verified short-lived capability to view one project's diagram in a browser —
 *  the decoded, signature-checked, unexpired payload of a signed view link. */
export interface ViewGrant {
  project: string;
  format: string;
  expiresAt: string;
}

/** The result of probing one extension pack: its declared name, where it lives,
 *  and how many profiles/languages/rules it contributes — or its load error. */
export interface PackDescriptor {
  name: string;
  scope: 'global' | 'project';
  ref: string;
  profiles: number;
  languages: number;
  rules: number;
  error?: string;
  /** Which global tier the pack came from: 'image' (immutable, baked into an
   *  extended image at WAIRON_IMAGE_PACKS_DIR) or 'instance' (mutable, on the
   *  data volume). Absent for project-scoped packs. */
  tier?: string;
  /** True on an image-tier pack shadowed by a same-named instance pack
   *  (instance wins; shadowing is drift and surfaces in the health report). */
  shadowed?: boolean;
  /** The ids of the architectural profiles this pack contributes (the same
   *  profiles the `profiles` count summarizes) — lets a UI offer a pack's
   *  profiles as structured choices instead of a bare count. Absent on a pack
   *  that failed to load. */
  profileIds?: string[];
  /** The ids of the language/platform tables this pack contributes. Absent on a load failure. */
  languageIds?: string[];
  /** The ids/codes of the programmatic rules this pack contributes (empty for a
   *  declarative pack). Absent on a load failure. */
  ruleIds?: string[];
}

/** A project's declared pack/profile references — path-free, safe for
 *  redacted diagnostics. */
export interface ProjectPackReference {
  projectId: string;
  packNames: string[];
  profileIds?: string[];
}

/** An architectural profile a hosted project may select, tagged with where it
 *  comes from so a UI can present the choices grouped by source (built-in vs a
 *  specific extension pack). Two catalogs project this type: the instance-wide
 *  one (built-ins plus the server-global packs' profiles) and the PROJECT-SCOPED
 *  one, which also carries the profiles contributed by the project's OWN
 *  registered packs and marks each entry installed or adoptable-on-selection. */
export interface AvailableProfile {
  /** The profile id (e.g. "backend", "frontend-reactive", or a pack-provided id). */
  id: string;
  /** Where the profile comes from: "builtin" for a wairon built-in profile,
   *  otherwise the name of the server-global pack that contributes it. */
  source: string;
  /** The profile's doctrine family, when known. */
  family?: ProfileFamily;
  /** Optional human-readable summary of the profile for the picker. */
  description?: string;
  /** Whether this profile can already govern the project it was listed for:
   *  true for a built-in, and for a profile contributed by a pack registered in
   *  that project's own extensions.packs; false for a server-global pack profile
   *  the project has not adopted yet (selecting it adopts the contributing pack
   *  first). Omitted by the instance-wide catalog, where project installation is
   *  not a meaningful question. */
  installed?: boolean;
}

/** The outcome of making an architectural profile actually able to GOVERN a
 *  hosted project: the profile id, where it comes from, and the pack that had to
 *  be adopted into the project (if any) for the profile to resolve at validation
 *  time. The ensure seam THROWS for a profile id no tier contributes rather than
 *  returning one of these — a projectType naming an unresolvable profile
 *  silently disables its whole doctrine, so it is never written. */
export interface ProfileApplication {
  /** The profile id that is now resolvable for the project. */
  profileId: string;
  /** "builtin" for a built-in profile or project kind, otherwise the canonical
   *  name of the pack contributing it. */
  source: string;
  /** Set only when the ensure step had to vendor a server-global pack into the
   *  project to make the profile resolve — the name of that adopted pack, so the
   *  side effect is reported instead of hidden. */
  adoptedPackName?: string;
  /** Set together with adoptedPackName: the project-relative path reference of
   *  the adopted pack's vendored copy, which the calling orchestrator registers in
   *  the project configuration. The pack registry owns that layout, so callers
   *  never compose the path themselves. */
  adoptedPackRef?: string;
}

/** tree_behind — one served tree an older wairon major wrote, which the local development server serves but never upgrades. */
export interface TreeBehind {
  /** The tree's root folder. */
  root: string;
  /** The major that wrote it. */
  writtenMajor: number;
}

// ---------------------------------------------------------------------------
// Single-use transfer links (sdd_host): moving a hosted project's spec tree
// outside a tool call.
// ---------------------------------------------------------------------------

/**
 * transfer_operation — what a transfer link does when it is redeemed: download
 * a kept file (a tree archive or a stage version bundle), upload a tree
 * archive, or upload a stage version bundle (stage-upload).
 */
export type TransferOperation = 'download' | 'upload' | 'stage-upload';

/** transfer_link_record — one open transfer link. The token itself is never stored, only its SHA-256 digest. */
export interface TransferLinkRecord {
  /** SHA-256 of the link's token, hex. */
  tokenDigest: string;
  operation: TransferOperation;
  /** The hosted record the link serves. */
  projectId: string;
  /** The subject whose credential asked for the link; its authority is evaluated again at redemption. */
  subject: PrincipalSubject;
  /** The project narrowing of the API key the link was asked for under; absent for a session or an unnarrowed key. */
  keyNarrowing?: string[];
  /** upload only: the replace choice made when the link was issued. */
  replaceExisting?: boolean;
  /** download only: the archive's file name, answered as the download's file name. */
  suggestedFileName?: string;
  /** 15 minutes after issue; past it the link is gone. */
  expiresAt: string;
  /** download only: the kept file's media type — absent for a tree archive (application/zip), application/yaml for a stage version bundle. */
  contentType?: string;
}

/** transfer_link_taken — a link taken out of the store for redemption, with its kept archive for a download. */
export interface TransferLinkTaken {
  record: TransferLinkRecord;
  /** download only: the archive kept when the link was issued. */
  archive?: Uint8Array;
}

/** transfer_link — how a caller redeems a transfer link; the token appears only here, once. */
export interface TransferLink {
  /** /transfer/<token> */
  path: string;
  /** GET for a download, PUT for an upload. */
  method: string;
  /** application/zip */
  contentType: string;
  expiresAt: string;
  /** upload only: the largest body the server accepts. */
  maxBytes?: number;
  /** A curl line that redeems the link, with a placeholder for the server's address. */
  howTo: string;
}

/** tree_delivery_kind — how an exported file reaches the caller of sdd_host_export_tree or sdd_host_stage_export. */
export type TreeDeliveryKind = 'inline' | 'link';

/** tree_delivery — what sdd_host_export_tree answers: the archive's details, and the archive inline or a download link. */
export interface TreeDelivery {
  projectName: string;
  roots: string[];
  fileCount: number;
  stateId?: string;
  suggestedFileName: string;
  /** Mounts left out under allowPartial, as the export reports them. */
  skipped: unknown[];
  delivery: TreeDeliveryKind;
  /** Why this delivery: asked for, or chosen by the archive's size against the inline limit. */
  reason: string;
  /** inline only: the archive bytes. */
  archiveBase64?: string;
  /** link only: where to fetch the archive, once. */
  download?: TransferLink;
}

/** transfer_download — a redeemed download link's answer: the kept file (a tree archive or a stage version bundle), its file name and its media type. */
export interface TransferDownload {
  archive: Uint8Array;
  suggestedFileName: string;
  /** application/zip for a tree archive, application/yaml for a stage version bundle. */
  contentType: string;
}

/** stage_version_delivery — what sdd_host_stage_export answers: the version's details, and its bundle file inline as base64 or a download link. */
export interface StageVersionDelivery {
  stage: string;
  number: number;
  /** The version's release key (its id), so the caller can tell which design the file holds. */
  releaseKey: string;
  suggestedFileName: string;
  delivery: TreeDeliveryKind;
  /** Why that delivery: asked, within the inline limit, or above it. */
  reason: string;
  /** inline only: the bundle file as base64. */
  bundleBase64?: string;
  /** link only: where to fetch the bundle file, once. */
  download?: TransferLink;
}

/**
 * hosted_stage_member — one project member below a hosted family root, at any
 * depth, that the root's promotion may move with it, as the hosted promotion
 * names it to be authorized and locked.
 */
export interface HostedStageMember {
  /** The member's alias in its parent's `members`. */
  alias: string;
  /** The hosted record holding the member: a member record below the root, or the top-level record a `hosted:` member names. */
  recordId: string;
  /** The member's effective project id, what the promotion gate's family is matched against. */
  projectId: string;
  /** The hosted record of the project that declares it; absent for a direct member of the promoted project. */
  parentRecordId?: string;
}

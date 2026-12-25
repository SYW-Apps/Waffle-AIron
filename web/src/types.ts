/**
 * Client-side mirrors of the host's /web JSON contract (src/server/types.ts).
 * Only the fields the UI consumes are modeled; the server remains authoritative.
 */

export type Capability =
  | 'project:read'
  | 'project:create'
  | 'project:write'
  | 'project:admin'
  | 'approval:decide'
  | 'share:create'
  | 'stage:promote';
export type PermissionValue = 'yes' | 'approval' | 'no' | 'inherit';
/** A subsystem scope (`<projectId>/<subsystemId>`) carries only project:write, as yes or no (or inherit). */
export type ScopeKind = 'instance' | 'unit' | 'project' | 'subsystem';

export const CAPABILITIES: Capability[] = [
  'project:read',
  'project:create',
  'project:write',
  'project:admin',
  'approval:decide',
  'share:create',
  'stage:promote',
];

export const PERMISSION_VALUES: PermissionValue[] = ['inherit', 'yes', 'approval', 'no'];

export interface PrincipalSubject {
  userId: string;
  kind: string;
  issuer: string;
  externalId?: string;
  displayName?: string;
  email?: string;
}

export interface RoleBinding {
  roleId: string;
  scopeKind?: ScopeKind;
  scopeId?: string;
}

export interface RolePermission {
  capability: Capability;
  value: PermissionValue;
}

export interface Role {
  id: string;
  name: string;
  description?: string;
  permissions: RolePermission[];
  createdAt: string;
  builtin?: boolean;
}

export interface PermissionAssignment {
  id: string;
  subjectKind: 'user' | 'everyone';
  subjectId?: string;
  scopeKind: ScopeKind;
  scopeId?: string;
  capability: Capability;
  value: PermissionValue;
  createdAt: string;
  /** Set on a listing only: "subsystem not found" for a subsystem rule its project no longer declares. */
  scopeNote?: string;
}

/** One user's effective permission at a scope, with the rung that decided it (GET /web/admin/permissions/explain). */
export interface EffectivePermission {
  value: 'yes' | 'approval' | 'no';
  source: 'instance-admin' | 'user' | 'role' | 'everyone-default' | 'instance-default';
  decidedScopeKind?: ScopeKind;
  decidedScopeId?: string;
  scopeNote?: string;
}

export interface HostedUserRecord {
  id: string;
  subject: PrincipalSubject;
  /** Absent only on a no-record listing row (noRecord): no record states one. */
  status?: string;
  createdAt: string;
  displayName?: string;
  email?: string;
  lastSeenAt?: string;
  unitId?: string;
  roleBindings?: RoleBinding[];
  /** Listing row only: the subject holds grants but has no user record. */
  noRecord?: boolean;
}

export interface OrganizationUnitRecord {
  id: string;
  name: string;
  kind: string;
  slug: string;
  parentId?: string;
  status: string;
  visibility?: string;
  exposeTo?: string[];
}

export interface ProjectRecord {
  id: string;
  status: string;
  unitId?: string;
  /** Stage 7: a member record names the project that declares it (its crumb). */
  parentProjectId?: string;
  /** Stage 7: a member's path inside its parent's tree. */
  memberPath?: string;
  /** Stage 8: why a disabled record is disabled ("part of <parent>" for a member retired as a part). */
  disabledReason?: string;
}

/** One used member of an external, against the live producer. */
export interface ExternalUseStatus {
  publicName?: string;
  member?: string;
  /** unchanged | changed | removed | unlocked | unavailable */
  state: string;
  code?: string;
  detail?: string;
}

/** Relation health of one external: its pin against the live producer; unavailable is never a pass. */
export interface ExternalStatus {
  alias: string;
  project: string;
  sourceKind: string;
  pinned: boolean;
  reachable: boolean;
  stale: boolean;
  drifted?: boolean;
  outOfReach?: boolean;
  detail?: string;
  uses: ExternalUseStatus[];
}

export interface WebContext {
  subject: PrincipalSubject;
  isAdmin: boolean;
  local?: boolean;
}

// ── Per-project ops ──────────────────────────────────────────────────────────

export interface PackDescriptor {
  name: string;
  scope: 'global' | 'project';
  ref: string;
  profiles: number;
  languages: number;
  rules: number;
  /** Enriched contents: the concrete ids each pack contributes (optional — the
   *  server may send only the numeric counts on some endpoints). */
  profileIds?: string[];
  languageIds?: string[];
  ruleIds?: string[];
  error?: string;
  tier?: string;
  /** True when a higher tier already provides a pack of the same name. */
  shadowed?: boolean;
}

/** A profile the instance policy can allow/require, sourced from the built-in set
 *  or a specific installed pack (grouped by `source` in the policy pickers). */
export interface AvailableProfile {
  id: string;
  /** "builtin" or the name of the pack that provides it. */
  source: string;
  family?: string;
  description?: string;
  /** Project-scoped catalogs only (`GET /web/projects/profiles`): true for
   *  built-ins and for profiles from packs already registered in that project.
   *  false means the profile is adoptable — selecting it makes the backend
   *  vendor the contributing pack into the project automatically. Absent on
   *  the instance-wide `/web/admin/profiles` catalog, which can't see a
   *  project's own packs. */
  installed?: boolean;
}

export interface PolicyEvaluationResult {
  compliant: boolean;
  mode: string;
  missingPackNames: string[];
  blockedPackNames: string[];
  missingProfileIds: string[];
  messages: string[];
  /** Per pack a reconcile applied (or, from an evaluation, would apply): its
   *  impact, measured before the write. */
  impacts?: PackImpact[];
}

// ── Pack impact (governance) ─────────────────────────────────────────────────
// What one pack write changes, measured before it happens and writing nothing.
// It states changes and never judges them: packs exist to adjust wairon's
// checks, and a loosening is a change like any other.

/** One thing a pack changes against wairon's defaults. */
export interface DoctrineChange {
  axis: 'rule' | 'concept';
  change: string;
  subject: string;
  profile?: string;
  from?: string;
  to?: string;
  reason?: string;
}

/** One validation finding, as a pack impact lists it. */
export interface ImpactFinding {
  code: string;
  severity: string;
  message: string;
  specId?: string;
}

/** One project run's totals. */
export interface ImpactTotals {
  valid: boolean;
  errors: number;
  warnings: number;
  notices: number;
}

export interface PackImpact {
  pack: string;
  version?: string;
  replaces?: string;
  direction: 'apply' | 'remove';
  doctrine: DoctrineChange[];
  previousDoctrine?: DoctrineChange[];
  governing: string[];
  findings: {
    introduced: ImpactFinding[];
    resolved: ImpactFinding[];
    regraded: { finding: ImpactFinding; from: string }[];
  };
  before: ImpactTotals;
  after: ImpactTotals;
}

/** What a policy-governed create applied: the record, each pack's impact and the
 *  governing-profile step's impact. */
export interface GovernedProjectCreation {
  record: ProjectRecord;
  packImpacts: PackImpact[];
  profileImpact?: PackImpact;
}

export interface ProducerConfig {
  target: string;
  parentPageId: string;
}

export interface GitBackingStatus {
  enabled: boolean;
  remote?: string;
  branch?: string;
  workingBranch?: string;
  dirty?: boolean;
  periodicSyncMinutes?: number;
  skipIfClean?: boolean;
  lastSyncAt?: string;
  /** Secret-store key of this connection's own PAT, when it has one. */
  credentialRef?: string;
}

// ── Public share links ────────────────────────────────────────────────────────

export interface ShareLink {
  id: string;
  projectId: string;
  view: string;
  snapshotId: string;
  mode: string;
  enabled: boolean;
  expiresAt?: string;
  allowDownloadHtml: boolean;
  allowDownloadOpenapi: boolean;
  frameAncestors: string[];
  createdAt: string;
}

export interface ShareLinkCreated {
  link: ShareLink;
  /** The raw token — shown to the creator exactly once. */
  token: string;
}

export interface ShareAccessEntry {
  id: string;
  linkId: string;
  at: string;
  ip: string;
  userAgent: string;
  referer?: string;
  outcome: string;
}

// ── Instance health / diagnostics ─────────────────────────────────────────────

export interface DiagnosticCheckResult {
  id: string;
  status: string; // 'pass' | 'warn' | 'fail'
  message: string;
  observedAt: string;
  details?: string;
}

export interface ResourceUsageSnapshot {
  scope: string;
  capturedAt: string;
  projectCount?: number;
  projectBytes?: number;
  mcpRequestsLastMinute?: number;
  auditEventsToday?: number;
  quotaMessages: string[];
}

export interface InstanceHealthReport {
  status: string; // 'ok' | 'degraded' | 'unhealthy'
  generatedAt: string;
  checks: DiagnosticCheckResult[];
  usage?: ResourceUsageSnapshot[];
}

// ── Identity providers / tokens / approvals / audit / instance policy ────────

export interface IdentityProviderConfig {
  id: string;
  displayName?: string;
  issuerUrl?: string;
  clientId?: string;
  clientSecretRef?: string;
  allowedDomains?: string[];
  adminGroupClaims?: string[];
  allowedRedirectUris?: string[];
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  jwksUri?: string;
  userinfoEndpoint?: string;
  enabled: boolean;
  updatedAt?: string;
}

/** One provider as an administrator sees it in the listing: the stored config
 *  plus why SSO through it cannot work yet (absent when nothing is wrong). */
export interface IdentityProviderListing {
  provider: IdentityProviderConfig;
  setupProblem?: string;
}

/** The answer to saving a provider: the stored config plus setup warnings. */
export interface IdentityProviderSaveResult {
  provider: IdentityProviderConfig;
  warnings: string[];
}

export interface ApiKeyRecord {
  id: string;
  projects: string[];
  createdAt: string;
  label?: string;
  ownerSubject?: PrincipalSubject;
  expiresAt?: string;
}

export interface ApprovalRequest {
  id: string;
  kind: string;
  status: string;
  requestedBy: PrincipalSubject;
  projectId?: string;
  summary: string;
  createdAt: string;
  expiresAt?: string;
}

export interface AuditEvent {
  id: string;
  timestamp: string;
  level: string;
  category: string;
  action: string;
  outcome: string;
  actor: PrincipalSubject;
  projectId?: string;
  target?: string;
  metadata?: string;
}

export interface InstancePackPolicy {
  id: string;
  requiredGlobalPacks: string[];
  defaultProjectPacks: string[];
  allowedProfileIds?: string[];
  requiredProfileIds?: string[];
  blockedPackNames?: string[];
  requireProfileSelection: boolean;
  enforcementMode: string;
}

export interface HostExposurePolicy {
  adminApiMode: string;
  adminUiEnabled: boolean;
  identityApiEnabled: boolean;
  landscapeApiEnabled: boolean;
  projectPolicyApiEnabled: boolean;
  cliControlEnabled: boolean;
  requireTls: boolean;
  allowedOrigins?: string[];
  allowedNetworks?: string[];
  operationsApiEnabled: boolean;
  webUiEnabled: boolean;
}

export interface GitBackingBinding {
  id: string;
  scopeKind: string;
  scopeId?: string;
  remote: string;
  branch?: string;
  lastSyncAt?: string;
  /** Secret-store key of this connection's own PAT, when it has one. */
  credentialRef?: string;
  /** Instance scope: also mirror hashed credential records. */
  includeCredentials?: boolean;
}

/** What a spec-tree import actually did — including where the replaced tree went. */
export interface TreeImportResult {
  destDir: string;
  projectName: string;
  /** Project-relative roots recreated: '.' plus every chained subproject. */
  roots: string[];
  fileCount: number;
  replaced: boolean;
  /** Where the replaced tree was moved aside; absent when nothing was replaced. */
  backupPath?: string;
  stateId?: string;
}

/** The best human label for a user or subject: name, then email, then a short id. */
export function subjectLabel(s: { displayName?: string; email?: string; userId?: string }): string {
  if (s.displayName && s.displayName.trim()) return s.displayName;
  if (s.email && s.email.trim()) return s.email;
  const id = s.userId ?? '';
  return id.length > 24 ? id.slice(0, 10) + '…' + id.slice(-6) : id || 'unknown';
}

/** Issuers that mean the instance itself rather than an SSO provider (an SSO subject's issuer is its provider id). */
const BUILT_IN_ISSUERS = new Set(['', 'local', 'bootstrap']);

/** The provider's display name for a subject issuer; built-in issuers read as "Built-in". */
export function issuerLabel(issuer: string | undefined, providerNames?: Record<string, string>): string {
  const i = issuer ?? '';
  if (providerNames && providerNames[i]) return providerNames[i];
  if (BUILT_IN_ISSUERS.has(i.toLowerCase())) return 'Built-in';
  return i;
}

/** True for an API key / service principal (no human behind it). */
export function isApiKeyPrincipal(u: HostedUserRecord): boolean {
  const id = u.subject?.userId ?? u.id;
  return /^svc-/i.test(id) || /^svc-/i.test(u.id) || (u.subject?.kind ?? 'human') === 'service';
}

/** Short id for an API key row: "svc-key-11fa…". */
function shortId(id: string): string {
  return id.length > 16 ? id.slice(0, 12) + '…' : id;
}

/** Readable label for a user: name, else email, else "Unnamed <provider> user" (API keys: "API key svc-key-11fa…"). */
export function userLabel(u: HostedUserRecord, providerNames?: Record<string, string>): string {
  if (u.displayName && u.displayName.trim()) return u.displayName;
  if (u.email && u.email.trim()) return u.email;
  if (u.subject?.displayName && u.subject.displayName.trim()) return u.subject.displayName;
  if (u.subject?.email && u.subject.email.trim()) return u.subject.email;
  const id = u.subject?.userId ?? u.id;
  if (isApiKeyPrincipal(u)) return `API key ${shortId(id)}`;
  const provider = issuerLabel(u.subject?.issuer, providerNames);
  return provider === 'Built-in' || !provider ? 'Unnamed user' : `Unnamed ${provider} user`;
}

/** Picker option text: the same label as the list, plus the email when a name is shown. */
export function userOptionLabel(u: HostedUserRecord, providerNames?: Record<string, string>): string {
  const label = userLabel(u, providerNames);
  return u.displayName?.trim() && u.email?.trim() ? `${label} (${u.email})` : label;
}

/** One thing that kept part of the dev project's family from loading (GET /web/dev/status). */
export interface DevStartProblem {
  /** The member as the family declares it: its qualifier (top id plus one alias per hop). */
  member: string;
  /** The member's path as declared in its parent, when it declares one. */
  path?: string;
  /** Why it cannot be loaded, in words a person acts on. */
  reason: string;
}

/** What the local development server reports about its start; devMode is false on a hosted instance. */
export interface DevStatus {
  devMode: boolean;
  problems: DevStartProblem[];
  /** The wairon version the dev server process runs (the one it started with). */
  version?: string;
  /** Present when the served project is a clone: where it came from (the Origin tab shows then). */
  clonedFrom?: ClonedFrom;
  /** True when the wairon build this dev server was started from has changed on disk since (rebuilt or reinstalled). */
  staleBuild?: boolean;
}

// ── Dev cockpit (`wairon dev`): approval, review and page-run commands ───────

/** Who approves a design before an agent may lock it. */
export type ApprovalApprover = 'human' | 'agent';
/** The level an approval setting was taken from, narrowest first. */
export type ApprovalSettingsLevel = 'project' | 'family' | 'instance' | 'machine' | 'default';

/** The approval settings in force for the served project, each with the level it came from. */
export interface ApprovalSettings {
  approver: ApprovalApprover;
  approverFrom: ApprovalSettingsLevel;
  agentReview: boolean;
  agentReviewFrom: ApprovalSettingsLevel;
  /** The project root whose override supplied `approver` (project or family level). */
  approverRoot?: string;
  /** The project root whose override supplied `agentReview` (project or family level). */
  agentReviewRoot?: string;
  /** The lowest severity whose open findings in the agent review block approval (warning, error or critical); error by default. */
  reviewGate: FindingSeverity;
  /** The level `reviewGate` was taken from. */
  reviewGateFrom: ApprovalSettingsLevel;
  /** The project root whose override supplied `reviewGate` (project or family level). */
  reviewGateRoot?: string;
  /** The review round cap: how many rounds a review series runs without approving before it stops (at least 1; 5 by default). */
  reviewRounds?: number;
  /** The level `reviewRounds` was taken from. */
  reviewRoundsFrom?: ApprovalSettingsLevel;
  /** The project root whose override supplied `reviewRounds` (project or family level). */
  reviewRoundsRoot?: string;
  /** Whether an agent waiting for the human's approval shows a desktop notification; local only, on by default. */
  notify?: boolean;
  /** The level `notify` was taken from. */
  notifyFrom?: ApprovalSettingsLevel;
  /** The project root whose override supplied `notify` (project or family level). */
  notifyRoot?: string;
}

/** The approval settings one level states: a field left out takes the next wider level's value. */
export interface ApprovalSettingsOverride {
  approver?: ApprovalApprover;
  agentReview?: boolean;
  /** The lowest severity whose open findings block approval: warning, error or critical (note is refused). */
  reviewGate?: FindingSeverity;
  /** The review round cap, at least 1. */
  reviewRounds?: number;
  /** Whether an agent waiting for the human's approval shows a desktop notification (local only). */
  notify?: boolean;
}

/** One review of the design as it stands: a human's approval, or an agent reviewer's verdict. */
export interface DesignReview {
  stateId: string;
  by: ApprovalApprover;
  reviewer: { id: string; name?: string; source: string };
  session?: string;
  verdict: 'approved' | 'changes';
  report?: ReviewReport;
  at: string;
  /** For an agent review: its round in the review series. */
  round?: number;
  /** For an agent review: what its round was asked to read. */
  kind?: ReviewRoundKind;
}

/** What one round of a review series reads: the whole change, what moved since the round before, or the whole change once more. */
export type ReviewRoundKind = 'full' | 'delta' | 'sweep';

/** One finding of a review series as the ledger carries it across rounds. */
export interface LedgerEntry {
  /** `R<round>.<n>`. */
  id: string;
  firstRound: number;
  lastRound: number;
  ref: string;
  spec?: string;
  text: string;
  severity: FindingSeverity;
  security?: boolean;
  status: 'open' | 'ignored' | 'settled';
}

/** The review series since the last lock, as the readiness carries it. */
export interface SeriesState {
  rounds: number;
  cap: number;
  /** The round owed; absent when none is. */
  next?: ReviewRoundKind;
  changedSinceRound: string[];
  /** Why the series stopped converging; absent while it converges. */
  stopped?: string;
  ledger: LedgerEntry[];
}

/** How much an agent reviewer's finding weighs, lowest first; a finding stored without one reads as error. */
export type FindingSeverity = 'note' | 'warning' | 'error' | 'critical';

/** A human's ruling that ignores one finding: who, when, why when they said, and `carried` when the core carried it from the previous review. */
export interface FindingRuling {
  by: string;
  at: string;
  reason?: string;
  via?: string;
}

/** One finding a human asks to ignore (or, with undo, to restore), by its 0-based stored position. */
export interface FindingRulingRequest {
  index: number;
  reason?: string;
}

/** A claim an agent reviewer found wrong, with its weight; `ruling` is present while a human ignores it. */
export interface ReviewFinding {
  ref: string;
  /** The id of the one spec the finding is about, when it is about a single spec. */
  spec?: string;
  text: string;
  severity?: FindingSeverity;
  /** True when the finding concerns security, whatever its severity. */
  security?: boolean;
  origin: 'new' | 'recurrence';
  ruling?: FindingRuling;
  /** Its id in the review series (`R<round>.<n>`); absent on a finding stored before series existed. */
  id?: string;
}

/** What an agent review found and covered: known false, known true, known unchecked, and the code read. */
export interface ReviewReport {
  findings: ReviewFinding[];
  checked: { ref: string; claim: string; evidence: string }[];
  unchecked: { ref: string; claim: string; reason?: string }[];
  codeExamined?: string[];
  codeNotExamined?: string[];
}

/** Whether an agent may lock the design as it stands under the settings in force, and what is still missing. */
export interface LockReadiness {
  ready: boolean;
  stateId: string;
  settings: ApprovalSettings;
  /** The human approval of this design, when there is one. */
  approval: DesignReview | null;
  /** The latest agent review of this design, approving or not, when there is one. */
  agentReview: DesignReview | null;
  /** The latest agent review of any version of the design (an earlier one when the design changed since), when there is one. */
  lastAgentReview?: DesignReview | null;
  missing: string[];
  /** With agent review on: the review series since the last lock. */
  series?: SeriesState;
}

/** The specs added, changed and removed since a baseline. */
export interface ReviewApprovalDiff {
  added: string[];
  changed: string[];
  removed: string[];
  unchangedPaths: string[];
  moved: string[];
}

/** What changed since a human last looked at the design. */
export interface ReviewBaselineDiff {
  /** `<time> by <who>` of the baseline; absent when there is none. */
  since: string | null;
  baseline: 'approval' | 'lock' | null;
  diff: ReviewApprovalDiff | null;
  /** The field-level changes of each changed spec, by spec key; null/absent when the server cannot say. */
  fields?: Record<string, SpecChange[]> | null;
}

/** One field-level change inside a spec. */
export interface SpecChange {
  path: string;
  change: 'set' | 'added' | 'removed' | 'cleared' | 'renumbered' | 'relocated' | 'reordered';
  before?: unknown;
  after?: unknown;
}

/** What GET /web/dev/review answers: what the reviewing human is shown. */
export interface DevReviewState {
  member: string | null;
  changed: ReviewBaselineDiff;
  /** The components whose own spec, contract or implementation changed or was added, for the canvas and tree to mark. */
  changedComponents: string[];
  readiness: LockReadiness;
  /** For each spec added or changed since the baseline, by the path the diff names it under: its current design digest (keys the per-viewer seen marks). */
  specDigests?: Record<string, string>;
}

/** A direct member project's approval state (mirrors the server's ProjectApproval). */
export type MemberApprovalState = 'approved' | 'drifted' | 'never';
export interface MemberApproval {
  /** The member's key (its location in the family). */
  key: string;
  alias?: string;
  projectId?: string;
  state: MemberApprovalState;
  as?: 'part' | 'project';
  /** False when its own tree holds nothing to approve. */
  approvable?: boolean;
  /** Why the approval on record does not cover it, when drifted. */
  owed?: string;
  /** On a drifted entry: the parts of its approval identity that moved (design, rules, composition, network, selections). */
  partsMoved?: string[];
  /** What its build inputs owe beside the approval. */
  inputs?: { kind: string; subject: string; sentence: string }[];
}

/** What a human command run from the dev page printed. */
export interface DevCommandResult {
  command: string;
  ok: boolean;
  output: string[];
}

// ── Project clone: origin ────────────────────────────────────────────────────

/** Where a clone came from. */
export interface ClonedFrom {
  project: string;
  stateId: string;
  at: string;
}

/** One spec the clone's depth left out. */
export interface DroppedSpec {
  key: string;
  kind: string;
  id: string;
}

/** How a clone and its source have moved apart since the clone. */
export interface OriginDiff {
  divergedHere: string[];
  movedAtSource: string[];
  removedAtSource: string[];
  both: string[];
  addedHere: string[];
  removedHere: string[];
  addedAtSource: string[];
  droppedByDepth: DroppedSpec[];
  unchanged: number;
}

/** What `sdd_origin_diff` (hosted) and GET /web/dev/origin (dev) answer. */
export interface OriginReport {
  clonedFrom: ClonedFrom;
  source: string;
  sourceUnreached?: string;
  sourceProject?: string;
  diff: OriginDiff;
  toReview: Record<string, string[]>;
  fields?: Record<string, SpecChange[]>;
}

/** The answer of `sdd_host_clone_project`. */
export interface CloneOutcome {
  status: 'completed' | 'pending-approval';
  action: string;
  summary: string;
  approval?: unknown;
  clone?: {
    projectId: string;
    sourceProjectId: string;
    plan?: { implementationsToReview?: Record<string, string[]> } & Record<string, unknown>;
    packImpacts?: unknown[];
    unresolvedPacks?: string[];
  };
}

// ── Stages and dev history (hosted) ──────────────────────────────────────────

/** What a version releases: the approval identity and the inputs digest (a family root's members too). */
export interface ReleaseKey {
  stateId: string;
  inputs: string;
  members?: Record<string, string>;
}

/** One version of a stage as `sdd_stage_versions` lists it (hosted: its number as a string). */
export interface ReleasedVersion {
  version: string;
  key: ReleaseKey;
  at?: string;
  by?: string;
  passes: boolean;
  problems: string[];
}

/** One stage of the ladder with what it holds and its versions, newest first. */
export interface StageHolding {
  stage: string;
  branch?: string;
  holds?: string;
  versions: ReleasedVersion[];
  problems: string[];
}

/** One consumer a promotion's released surface was judged against. */
export interface StageConsumerImpact {
  project: string;
  alias: string;
  audience: string;
  broken: string[];
  alsoPinsAt?: string;
}

/** The consumer impact of a promotion. */
export interface StageImpact {
  lookedFor: boolean;
  searched: string[];
  broken: string[];
  overridden: boolean;
  overrideReason?: string;
  note: string;
  consumers: StageConsumerImpact[];
  /** On a hosted answer: how many consumers were left out of consumers (the caller may not read them); absent when none was. */
  hiddenConsumers?: number;
  /** On a hosted answer: how many broken consumers were left out of broken; the consumers that break are broken plus these. */
  hiddenBroken?: number;
}

/** One stage version record (the parts the panel reads). */
export interface StageVersionRecord {
  number: number;
  stage: string;
  from: string;
  promotedAt: string;
  promotedBy: string;
  via?: string;
  overrideReason?: string;
}

/** What the stage store did or would do. */
export interface StagePromotion {
  stage: string;
  version?: StageVersionRecord;
  replaces?: number;
  wrote: boolean;
  held?: boolean;
  refusal?: string;
}

/** One project member a family root's promotion moves, leaves or refuses on. */
export interface MemberPromotion {
  alias: string;
  projectId?: string;
  promotion?: StagePromotion;
  impact?: StageImpact;
  verified?: boolean;
  refusal?: string;
  parent?: string;
}

/** What `sdd_host_promote_stage` answers. */
export interface PromotionOutcome {
  stage: string;
  promotion?: StagePromotion;
  impact?: StageImpact;
  refusal?: string;
  answeredOnly?: string;
  members?: MemberPromotion[];
  notes?: string[];
}

/** One project's design as a checkpoint holds it. */
export interface CheckpointProject {
  projectId: string;
  alias?: string;
  designDigest: string;
  archive: string;
}

/** A named copy of dev's design to reset to. */
export interface Checkpoint {
  name: string;
  kept: boolean;
  takenAt: string;
  takenBy: string;
  via?: string;
  projects: CheckpointProject[];
  /** How many member entries were left out of projects because the caller may not read them; absent when none was. */
  hiddenProjects?: number;
}

/** What `sdd_checkpoint` answers. */
export interface CheckpointAnswer {
  action: 'take' | 'list' | 'remove';
  taken?: { checkpoint: Checkpoint; dropped: string[] };
  checkpoints?: Checkpoint[];
  removed?: Checkpoint;
}

/** One project of a reset. */
export interface ProjectReset {
  projectId: string;
  alias?: string;
  from: string;
  key?: string;
  /** Once written: whether the lock record that came back certifies the design restored. */
  approval?: 'current' | 'absent' | 'stale';
}

/** What `sdd_reset_dev` answers. */
export interface ResetOutcome {
  source: string;
  projects: ProjectReset[];
  /** A written reset: whether it dropped changes no checkpoint held; a dry run: whether a real reset would. */
  discarded: boolean;
  wrote: boolean;
  /** A written reset: what it says of each project's approval, worded once by the reset itself. */
  approvalLines?: { text: string; owed: boolean }[];
}

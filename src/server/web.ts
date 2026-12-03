import * as crypto from 'crypto';
import { files } from '../io/index.js';
import * as path from 'path';
import type { IncomingMessage, ServerResponse } from 'http';
import { signSsoState, verifySsoState, authenticateSession, verifyBuiltinAdmin, localDevSubject } from './auth.js';
import {
  resolveEndpoints,
  buildAuthorizationUrl,
  exchangeCode,
  refreshGrant,
  readProfile,
  resolveSubject,
  resolveGroups,
} from './idp.js';
import { ProviderGrantRefused } from './errors.js';
import type { ProviderGrant } from './idp.js';
import {
  resolveEnabledProvider,
  auditSignIn,
  isInAdminGroup,
  type SsoStatePayload,
} from './identity.js';
import { SSO_ADMIN_ROLE_ID, providerSetupProblem, providerNotSetUpMessage } from './types.js';
import * as webadmin from './webadmin.js';
import * as webproject from './webproject.js';
import * as projectops from './projectops.js';
import type { HostedApprovalDefault } from './approval-policy.js';
import { listIdentityProviderRecords } from './policy.js';
import { getHealthReport, getUsage } from './operations.js';
import { listPendingRequests, decideRequest } from './projectlifecycle.js';
import { UnauthenticatedError, ForbiddenError, AdminAuthError } from './errors.js';
import { findUserByExternalSubject, upsertUser } from './users.js';
import {
  createWebSession,
  removeWebSession,
  pruneExpiredWebSessions,
  touchWebSession,
  listWebSessionsBySubject,
  renewWebSession,
  listDueWebSessions,
} from './websessions.js';
import { existingProjectRoot, listFamilyRecords, resolveProjectRoot } from './projects.js';
import * as shareadmin from './shareadmin.js';
import { runWithProjectBinding, runWithProjectRoot } from '../utils/fs.js';
import * as hostCore from './adapters/core.js';
import type { FamilyMember } from '../core/index.js';
import * as devCockpit from './dev-commands.js';
import type { DevApproval, DevCommandResult, DevReviewState, DevFamilyAction, DevFamilyCommand, DevUpgradeNeed, DevOpenResult } from './dev-commands.js';
import type { ApprovalSettings, ApprovalSettingsLevel, ApprovalSettingsOverride, DesignReview } from '../core/index.js';
import * as hostSurfaces from './adapters/surfaces.js';
import * as hostNetwork from './adapters/network.js';
import { validateAsCompleteAsync } from './adapters/validator.js';
import * as hostValidator from './adapters/validator.js';
import { swaggerUiPage } from './swagger.js';
import { generateLandscape } from './landscape.js';
import { sendJson, sendJsonTagged, setSessionCookie, clearSessionCookie, errorText } from './httpio.js';
import * as viewCache from './view-cache.js';
import type { CachedView } from './view-cache.js';
import { publishNudge } from './realtime.js';
import type { FindingsState } from '../core/canvas.js';
import type { ValidationResult } from '../core/validation.js';
import type { ValidationIssue } from '../core/validation.js';
import type { TreeExportResult, TreeImportResult } from '../core/treetransfer.js';
import type { GitBackingStatus, GitPublish } from '../git/index.js';
import type { ProducerConfig } from '../producers/index.js';
import type { PackImpact } from '../models/pack-impact.js';
import type { ExternalStatus } from '../models/index.js';
import { readExternalSource } from '../models/project.js';
import type {
  DevStatus,
  OwnTokenSummary,
  ApprovalDecision,
  ApprovalRequest,
  AuditEvent,
  AuditQuery,
  AvailableProfile,
  GitBackingBinding,
  GovernedProjectCreation,
  HostConfig,
  HostedProjectRecord,
  HostedUserRecord,
  HostExposurePolicy,
  ProjectActionOutcome,
  IdentityProviderConfig,
  IdentityProviderListing,
  IdentityProviderSaveResult,
  InstanceHealthReport,
  InstancePackPolicy,
  LandscapeGraphModel,
  OrganizationUnitRecord,
  PackDescriptor,
  PermissionAssignment,
  EffectivePermission,
  PolicyEvaluationResult,
  PrincipalSubject,
  ProjectConfigView,
  ProjectProfileSelection,
  ResourceUsageSnapshot,
  Role,
  ScopeKind,
  ShareAccessEntry,
  ShareLink,
  ShareLinkCreated,
  ShareLinkInput,
  ShareLinkUpdate,
  UnitDisposition,
  WebContext,
  WebGraphModel,
  WebGraphNode,
  WebGraphNodeKind,
  WebLoginOptions,
  WebSession,
  SessionRenewal,
} from './types.js';

// ---------------------------------------------------------------------------
// Web Session Orchestrator + Web Graph Orchestrator + Web Portal (sdd_host)
//
// THREE components realize in this module (all sharing sourcePath src/server/web.ts):
//
// 1. web_session_orchestrator — the unified web UI's browser-session lifecycle: SSO sign-in
//    start/complete (unauthenticated, trust anchored by the signed SSO state and
//    the provider code exchange), browser-session lifecycle (create on sign-in,
//    remove on sign-out, opportunistic expired-session GC), the session-principal
//    context projection, and the pre-auth login-options read. The live graph and
//    the project canvas belong to the graph orchestrator, which the portal reaches
//    directly. MULTI-DEVICE: prior sessions are left intact on sign-in, so one
//    principal may hold concurrent sessions; each is independently revocable, and
//    signOutEverywhere revokes them all. Audit appends are best-effort.
//
// 2. web_graph_orchestrator — the live level-of-detail graph: authenticate the
//    browser session to a Principal, then either reshape the already-scoped hosted
//    landscape (landscape tier) or project one authorized project's spec tree at
//    the requested detail level with validator issues overlaid (project tier).
//
// 3. web_portal — the browser-facing HTTP boundary: serves the client app shell at
//    the root and forwards the thin session/SSO/context/graph routes. The session
//    is the auth bridge — the served client reuses every scoped endpoint (e.g.
//    /mcp) with the session cookie in place of a bearer token.
//
// The SSO start/complete pair mirrors identity.ts's headless SSO login EXACTLY,
// with one difference: instead of minting an ApiKeyRecord token, sign-in creates a
// durable WebSession (whose id is itself a first-class credential). Every reusable
// helper is imported from identity.ts / auth.ts / idp.ts (never duplicated).
// ---------------------------------------------------------------------------

/** SSO browser session lifetime: the identity provider's session, renewed with
 *  it before each renewAt; past this a silent re-sign-in starts a new one.
 *  Authentication rejects a session past its expiry. */
const SSO_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/** Built-in password browser session lifetime: wairon's own session, which also
 *  ends 12 hours after its last request (authentication's idle window). */
const PASSWORD_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/** The access-token lifetime bounds that set when the provider must vouch next. */
const RENEW_MIN_MS = 60 * 1000;
const RENEW_MAX_MS = 60 * 60 * 1000;
/** The renewAt interval when the provider states no access-token lifetime. */
const RENEW_DEFAULT_MS = 15 * 60 * 1000;
/** How far ahead of renewAt the timer takes a session to the provider. */
const RENEW_AHEAD_MS = 2 * 60 * 1000;
/** How long past renewAt a provider may stay unreachable before the session ends. */
const RENEW_GRACE_MS = 15 * 60 * 1000;

/** When the provider must vouch next: the grant's access-token lifetime bounded
 *  to between 1 minute and 1 hour, 15 minutes when the provider states none. */
function renewAtFor(grant: ProviderGrant, nowMs: number): string {
  const lifetime =
    typeof grant.expiresIn === 'number' && grant.expiresIn > 0 ? grant.expiresIn * 1000 : RENEW_DEFAULT_MS;
  return new Date(nowMs + Math.min(RENEW_MAX_MS, Math.max(RENEW_MIN_MS, lifetime))).toISOString();
}

// ── Local developer server (`wairon dev`) conventions ────────────────────────
//
// The single-project dev server auto-signs a synthetic local-developer identity
// into a session scoped to exactly ONE local project (never instance-wide), so a
// leaked dev session can only touch that one local tree. These constants are the
// sole source of those conventions (subject id, project id, session lifetime).

/** The synthetic identity behind the local dev session: the PERSISTED
 *  boot-reserved local-developer UUID, resolved through authentication
 *  (which owns built-in subject recognition — see auth.localDevSubject; it
 *  throws when the instance identity has never been seeded). */
function devSubject(cfg: HostConfig): PrincipalSubject {
  return localDevSubject(cfg.dataDir);
}

/** The fixed hosted-project id the dev server registers the cwd under. */
const DEV_PROJECT_ID = 'local';

/** Dev session lifetime — long enough to span a working session and repeated
 *  `wairon dev` restarts (the dev data dir is stable per cwd, so the session is
 *  reused rather than churned), yet still bounded. */
const DEV_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// ── Web Orchestrator ─────────────────────────────────────────────────────────

/**
 * Return the pre-auth login options the login screen renders from: passwordLogin
 * = whether the built-in admin password login is configured (BOTH env-anchored
 * builtinAdminUser and builtinAdminPassword set on the host config — either
 * unset means password login is disabled), and providers = one { id, displayName }
 * entry per ENABLED identity provider read through the policy repository,
 * displayName defaulting to the provider id when the admin set none.
 * Unauthenticated by nature — a pre-auth read for the login page. The projection
 * carries ONLY provider ids and display labels (standard, safe pre-auth SSO
 * discovery); never secrets, clientIds, endpoints, or any other config. Reads
 * only; not audited.
 */
/** The user-facing reason a provider that is not set up yet is unavailable. */
const NOT_SET_UP_REASON = 'Not set up yet — ask an administrator';

export function getLoginOptions(cfg: HostConfig): WebLoginOptions {
  // step 1: password login is configured only when BOTH env values are set.
  const passwordLogin = !!(cfg.builtinAdminUser && cfg.builtinAdminPassword);

  // steps 2–3: read the providers through the policy repository, keep only the
  // ENABLED ones, and project each to exactly { id, displayName } — no secret,
  // clientId, endpoint, or any other config field ever crosses into the
  // pre-auth payload.
  const providers = listIdentityProviderRecords(cfg.dataDir)
    .filter((p) => p.enabled)
    .map((p) => {
      const base = { id: p.id, displayName: p.displayName || p.id };
      return providerSetupProblem(p)
        ? { ...base, available: false, unavailableReason: NOT_SET_UP_REASON }
        : { ...base, available: true };
    });

  return { passwordLogin, providers }; // step 4
}

/**
 * Begin a browser SSO sign-in: resolve the enabled provider, generate a nonce,
 * sign an SSO state binding providerId + nonce + redirectUri, build the provider
 * authorization URL (silent: prompt=none), append a best-effort web.signin.start
 * (info) audit event, and return the authorization URL together with the nonce. The caller (the HTTP
 * portal) installs the nonce as a short-lived HttpOnly cookie so the callback can
 * prove the completing browser is the one that started — defeating login CSRF.
 * Unauthenticated by nature — no caller credential.
 */
export async function startSignIn(
  cfg: HostConfig,
  providerId: string,
  redirectUri: string,
  silent?: boolean,
): Promise<{ url: string; nonce: string }> {
  const provider = resolveEnabledProvider(cfg, providerId); // steps 1–4 (throws on unknown/disabled)

  // A provider that is not set up yet starts no sign-in: audit the refusal
  // (best-effort, no actor) and answer without echoing any supplied address.
  if (providerSetupProblem(provider)) {
    auditSignIn(cfg, null, 'web.signin.refused', 'warning', { target: providerId, metadata: JSON.stringify({ reason: 'provider-not-set-up' }) });
    throw new Error(providerNotSetUpMessage(provider));
  }

  const nonce = crypto.randomBytes(16).toString('hex'); // step 5
  const payload: SsoStatePayload = { providerId, nonce, redirectUri };
  const state = signSsoState(JSON.stringify(payload)); // step 6
  // step 7: resolve the provider's concrete endpoints (overrides -> discovery ->
  // template); step 8: build the authorization URL against the front-channel endpoint.
  const endpoints = await resolveEndpoints(provider);
  // buildAuthorizationUrl enforces the provider's redirect allowlist, as it does
  // on every sign-in start path.
  // A silent start adds prompt=none: the provider answers at once, from its own
  // live session or with login_required, and never shows a page.
  const url = buildAuthorizationUrl(provider, endpoints, state, redirectUri, silent === true);

  // steps 9–12: best-effort append (auditSignIn wraps the try/jump/catch).
  auditSignIn(cfg, null, 'web.signin.start', 'info', { target: providerId });

  return { url, nonce }; // step 13
}

/**
 * Complete a browser SSO sign-in: verify the signed state (tampered/expired is
 * rejected), resolve the bound enabled provider, exchange the code and resolve the
 * external subject, look up the hosted user by issuer + external subject, provision
 * a first-login active user (binding the built-in sso-admin role when the verified
 * groups match adminGroupClaims) when absent, reject re-login for an existing
 * deactivated user before creating a session, refresh the sso-admin role binding
 * against the verified membership, and create a permission-free browser session
 * bound to the resolved subject (prior sessions left intact — multi-device);
 * append a best-effort web.signin (security) audit event and return the new
 * session id. Unauthenticated by nature — no caller credential.
 * `expectedNonce` is the value of the browser's SSO-nonce cookie: it MUST equal
 * the nonce inside the signed state, proving the completing browser is the one
 * that started the flow (login-CSRF defense). Async: exchangeCode does provider
 * network I/O.
 */
export async function completeSignIn(cfg: HostConfig, state: string, code: string, expectedNonce: string | null): Promise<string> {
  // Verify + parse the signed state (throws on a tampered or expired state).
  const payload = JSON.parse(verifySsoState(state)) as SsoStatePayload; // steps 1–2
  const { providerId, redirectUri } = payload;

  // Bind the completing browser to the initiating one: the state's nonce must
  // match the HttpOnly nonce cookie. A forged/replayed callback delivered to a
  // victim carries no matching cookie (an attacker cannot set it), so it fails
  // closed — the login-CSRF vector.
  if (!nonceMatches(payload.nonce, expectedNonce)) {
    throw new ForbiddenError('SSO state does not match this browser — restart sign-in');
  }

  const provider = resolveEnabledProvider(cfg, providerId); // steps 3–6

  // step 7: resolve the provider endpoints (front-channel authorize + back-channel
  // token/jwks, honoring split-horizon overrides). step 8: exchange the code
  // (network I/O). step 9: verify the id_token against the JWKS and resolve the
  // external subject — never leaking raw provider tokens across the boundary.
  const endpoints = await resolveEndpoints(provider);
  const grant = await exchangeCode(provider, endpoints, code, redirectUri);
  const summary = grant.metadata ?? '';
  let subject = await resolveSubject(provider, endpoints, summary);
  // The provider's userinfo completes a name or email the id_token left out
  // (counted only when its sub is this subject's); the access token is used for
  // nothing else and dropped.
  if (grant.accessToken) subject = await readProfile(provider, endpoints, grant.accessToken, subject);

  // steps 10–11: read the groups claim from the SAME summary resolveSubject just
  // verified, then decide the SSO-admin membership against adminGroupClaims.
  const groups = resolveGroups(summary);
  const inAdminGroup = isInAdminGroup(provider, groups);

  // Look up the hosted user by issuer + external subject; provision on first login.
  let user = findUserByExternalSubject(cfg.dataDir, subject.issuer, subject.externalSubject ?? ''); // step 12
  if (!user) {
    // steps 13 → 14
    const provisioned: HostedUserRecord = {
      id: subject.userId,
      subject,
      status: 'active',
      // first-login: bind the built-in sso-admin ROLE when the verified groups
      // match adminGroupClaims, otherwise no bindings — an admin assigns roles
      // and grid assignments later. Permissions never live on the user record;
      // the role resolves through permission rules (project:admin +
      // project:create @instance, OVERRIDABLE — never the instance-admin bypass).
      roleBindings: inAdminGroup ? [{ roleId: SSO_ADMIN_ROLE_ID }] : [],
      createdAt: new Date().toISOString(),
      ...(subject.displayName ? { displayName: subject.displayName } : {}),
      ...(subject.email ? { email: subject.email } : {}),
    };
    user = upsertUser(cfg.dataDir, provisioned); // step 15
  }

  // Reject re-login for a deactivated user before creating a session. A freshly
  // provisioned first-login record is always active, so only an existing
  // deactivated user is rejected here.
  if (user.status !== 'active') {
    // steps 16–17
    throw new ForbiddenError('deactivated user may not sign in');
  }

  // steps 18–19: refresh the user record against the provider — the sso-admin
  // ROLE BINDING when it disagrees with the verified admin-group membership
  // (entering the group binds the role, leaving it unbinds it on this login), and
  // the display name and email the provider now states.
  user = refreshSsoUser(cfg, user, subject, inAdminGroup);

  // Build the new WebSession (the repository mints the reserved-prefix id and
  // stamps createdAt/lastSeenAt). The session stores NO permissions and no
  // narrowing ('*'): authentication resolves the subject's permissionSubject
  // (roleBindings + instanceAdmin) LIVE on every request, so revocations take
  // effect immediately. Prior sessions are LEFT INTACT so one principal may hold
  // concurrent sessions.
  const nowMs = Date.now();
  const session: WebSession = {
    id: '', // web_session_repository mints a ws_-prefixed id
    subject: user.subject,
    projects: ['*'],
    createdAt: '', // stamped by the registry
    expiresAt: new Date(nowMs + SSO_SESSION_TTL_MS).toISOString(),
    providerId,
    renewAt: renewAtFor(grant, nowMs),
    // Held on this session and nowhere else; absent when the provider granted none
    // (the session then ends at renewAt and the web app signs in again silently).
    ...(grant.refreshToken ? { providerRefreshToken: grant.refreshToken } : {}),
  }; // step 20
  const stored = createWebSession(cfg.dataDir, session); // step 21

  // steps 22–25: best-effort security-level append. The actor carries WHO signed
  // in; the target is the providerId (the session id is a secret credential and
  // must never be logged — the audit sink rejects credential-shaped targets).
  auditSignIn(cfg, user.subject, 'web.signin', 'security', { target: providerId });

  return stored.id; // step 26 (the portal sets it as the session cookie)
}

/**
 * Refresh the hosted user record against what the provider now states: the
 * display name and email (a value the subject lacks never clears a stored one),
 * and — when the SSO-admin membership is known (`inAdminGroup` defined) — the
 * built-in sso-admin role binding, added on entry into the admin group and
 * dropped on exit. Writes only when something differs. Shared by completeSignIn
 * and renew so a renewal refreshes the record exactly as a sign-in does.
 */
function refreshSsoUser(
  cfg: HostConfig,
  user: HostedUserRecord,
  subject: PrincipalSubject,
  inAdminGroup: boolean | undefined,
): HostedUserRecord {
  const bindings = user.roleBindings ?? [];
  const hasSsoAdmin = bindings.some((b) => b.roleId === SSO_ADMIN_ROLE_ID);
  const bindingDrifted = inAdminGroup !== undefined && hasSsoAdmin !== inAdminGroup;
  const identityDrifted =
    (subject.displayName !== undefined &&
      (subject.displayName !== user.displayName || subject.displayName !== user.subject.displayName)) ||
    (subject.email !== undefined && (subject.email !== user.email || subject.email !== user.subject.email));
  if (!bindingDrifted && !identityDrifted) return user;
  return upsertUser(cfg.dataDir, {
    ...user,
    roleBindings: bindingDrifted
      ? inAdminGroup
        ? [...bindings, { roleId: SSO_ADMIN_ROLE_ID }]
        : bindings.filter((b) => b.roleId !== SSO_ADMIN_ROLE_ID)
      : bindings,
    ...(subject.displayName ? { displayName: subject.displayName } : {}),
    ...(subject.email ? { email: subject.email } : {}),
    subject: {
      ...user.subject,
      ...(subject.displayName ? { displayName: subject.displayName } : {}),
      ...(subject.email ? { email: subject.email } : {}),
    },
  });
}

// ── Session renewal: the browser session follows the identity provider ────────

/** Why a session ended at renewal; recorded on the web.session.ended audit event. */
type SessionEndReason =
  | 'refused-by-provider'
  | 'provider-disabled'
  | 'no-refresh-token'
  | 'user-deactivated'
  | 'provider-unreachable';

/**
 * The host's session renewal timer, once a minute: take every SSO session due
 * for renewal within the next two minutes to its identity provider (renew, one at
 * a time, so a rotating refresh token is never presented twice), and prune the
 * expired and idle-expired sessions. Answers how many sessions it ended. Renewing
 * ahead of renewAt means a request never waits on the provider and never sees a
 * session lapse mid-use; a user the provider stops vouching for is signed out
 * within a renewal interval.
 */
export async function renewDueSessions(cfg: HostConfig): Promise<number> {
  const due = listDueWebSessions(cfg.dataDir, new Date(Date.now() + RENEW_AHEAD_MS).toISOString()); // step 1
  let ended = 0;
  for (const session of due) {
    // steps 2–3: one at a time. One session's failure is a diagnostic, never a
    // reason to skip the sessions after it.
    try {
      if (!(await renew(cfg, session))) ended++;
    } catch (err) {
      console.error('[web sessions] renewal failed: ' + (err instanceof Error ? err.message : String(err)));
    }
  }
  pruneExpiredWebSessions(cfg.dataDir, new Date().toISOString()); // step 4
  return ended; // step 5
}

/**
 * Ask the session's identity provider to vouch for it again with the refresh
 * token it holds. The provider refusing (invalid_grant), the provider no longer
 * enabled, the session holding no refresh token, or the hosted user deactivated
 * ends the session, with a best-effort web.session.ended (security) audit event
 * naming why. A transient failure keeps the session and is retried by the next
 * tick, until 15 minutes past its renewAt, when it ends. On success renewAt moves
 * on by the new access-token lifetime (1 minute to 1 hour; 15 minutes when
 * unstated), a rotated refresh token replaces the held one, and the subject's
 * display name and email, and the user's sso-admin binding when the grant carries
 * fresh groups, are refreshed exactly as at sign-in. Answers whether the session
 * is still alive.
 */
export async function renew(cfg: HostConfig, session: WebSession): Promise<boolean> {
  // Step "end": remove the session — its refresh token with it — and record why.
  const end = (reason: SessionEndReason): boolean => {
    removeWebSession(cfg.dataDir, session.id); // step 15
    auditSignIn(cfg, session.subject, 'web.session.ended', 'security', {
      target: session.providerId,
      metadata: JSON.stringify({ reason }),
    }); // step 16
    return false; // step 17
  };

  let provider: IdentityProviderConfig;
  try {
    provider = resolveEnabledProvider(cfg, session.providerId ?? ''); // step 1
  } catch {
    return end('provider-disabled');
  }
  if (!session.providerRefreshToken) return end('no-refresh-token'); // step 2

  const nowMs = Date.now();
  let grant: ProviderGrant;
  let subject: PrincipalSubject = session.subject;
  let groups: string[] | undefined;
  try {
    const endpoints = await resolveEndpoints(provider); // step 3
    grant = await refreshGrant(provider, endpoints, session.providerRefreshToken); // step 4
    if (grant.metadata) {
      // steps 7–9: a fresh id_token is verified; a subject other than the
      // session's is a refusal.
      const verified = await resolveSubject(provider, endpoints, grant.metadata);
      if (verified.issuer !== session.subject.issuer || verified.externalSubject !== session.subject.externalSubject) {
        throw new ProviderGrantRefused('the provider vouched for another subject');
      }
      subject = { ...session.subject, displayName: verified.displayName ?? session.subject.displayName, email: verified.email ?? session.subject.email };
      groups = resolveGroups(grant.metadata);
    }
    // step 10: complete the display name and email from userinfo, as at sign-in.
    if (grant.accessToken) subject = await readProfile(provider, endpoints, grant.accessToken, subject);
  } catch (err) {
    if (err instanceof ProviderGrantRefused) return end('refused-by-provider'); // step 5
    // A transient failure keeps the session until 15 minutes past its renewAt.
    const dueAt = Date.parse(session.renewAt ?? session.createdAt);
    if (Number.isFinite(dueAt) && nowMs - dueAt < RENEW_GRACE_MS) return true; // steps 6, 14
    return end('provider-unreachable');
  }

  // steps 11–12: the hosted user must still be there and active.
  const user = findUserByExternalSubject(cfg.dataDir, session.subject.issuer, session.subject.externalSubject ?? '');
  if (!user || user.status !== 'active') return end('user-deactivated');
  const refreshed = refreshSsoUser(cfg, user, subject, groups ? isInAdminGroup(provider, groups) : undefined);

  // step 13: record the renewal on the session.
  const renewal: SessionRenewal = {
    renewAt: renewAtFor(grant, nowMs),
    providerRefreshToken: grant.refreshToken,
    subject: {
      ...session.subject,
      ...(refreshed.subject.displayName ? { displayName: refreshed.subject.displayName } : {}),
      ...(refreshed.subject.email ? { email: refreshed.subject.email } : {}),
    },
  };
  renewWebSession(cfg.dataDir, session.id, renewal);
  return true; // step 14
}

// ── Built-in super-admin password sign-in ─────────────────────────────────────
//
// The env-anchored (WAIRON_ADMIN_USER/_PASSWORD) web login. This is the ONLY path
// to an instance-wide *:* session: the identity orchestrator hard-reserves that
// grant away from user records and minted tokens, so the double-wildcard exists
// exclusively on sessions minted here (and on the master-token principal).

/** Consecutive failures per username before a short lockout begins. */
const LOGIN_THROTTLE_MAX_FAILS = 5;
/** Lockout duration once the failure threshold is reached. */
const LOGIN_THROTTLE_LOCKOUT_MS = 5 * 60 * 1000; // 5 minutes

/** Transient, in-memory failed-attempt state per presented username. A module-level
 *  Map — deliberately NOT a store: it holds no authoritative state, is lost on
 *  restart, and exists only as a minimal anti-bruteforce speed bump. */
const loginThrottle = new Map<string, { fails: number; lockedUntil: number }>();

/** Clear the transient login throttle. Test hook only (mirrors __clearIdpCaches). */
export function __resetLoginThrottle(): void {
  loginThrottle.clear();
}

/**
 * Sign the built-in super-admin in with the env-configured username + password.
 * Consult the minimal in-memory failed-attempt throttle first (~5 consecutive
 * failures lock the username out for a short window; attempts during the lockout
 * are rejected outright). Verify BOTH values via authentication's
 * constant-time verifyBuiltinAdmin (unset env = password login disabled, always
 * fails). On failure, record the attempt and reject as unauthenticated. On
 * success, clear the throttle entry and create a browser session bound to the
 * stable built-in super-admin subject carrying the single instance-wide
 * super-admin grant ({projectId '*', permissions ['*']}) — the ONLY *:* in the
 * system. Appends a best-effort web.signin.password (security) audit event and
 * returns the new session id (the portal sets it as the session cookie).
 */
export function signInWithPassword(cfg: HostConfig, user: string, password: string): string {
  const key = String(user ?? '');
  const now = Date.now();

  // steps 1–2: an active lockout rejects outright, without consulting credentials.
  const entry = loginThrottle.get(key);
  if (entry && entry.lockedUntil > now) {
    throw new UnauthenticatedError();
  }
  // A lockout that has lapsed resets the counter (fresh window).
  if (entry && entry.lockedUntil !== 0 && entry.lockedUntil <= now) {
    loginThrottle.delete(key);
  }

  // step 3: constant-time verification of BOTH values (null on mismatch/disabled).
  const subject = verifyBuiltinAdmin(cfg, user, password);
  if (!subject) {
    // steps 4–6: record the failure (starting a short lockout at the threshold)
    // and reject — the same rejection for a wrong credential and disabled login.
    const fails = (loginThrottle.get(key)?.fails ?? 0) + 1;
    loginThrottle.set(key, {
      fails,
      lockedUntil: fails >= LOGIN_THROTTLE_MAX_FAILS ? now + LOGIN_THROTTLE_LOCKOUT_MS : 0,
    });
    throw new UnauthenticatedError();
  }

  // step 7: success clears the throttle. The session stores NO permissions —
  // the subject IS the persisted built-in super-admin, so authentication
  // resolves instanceAdmin (the permission-rules bypass) live at authentication.
  loginThrottle.delete(key);
  const session: WebSession = {
    id: '', // web_session_repository mints a ws_-prefixed id
    subject,
    projects: ['*'],
    createdAt: '', // stamped by the registry
    expiresAt: new Date(now + PASSWORD_SESSION_TTL_MS).toISOString(),
  };
  const stored = createWebSession(cfg.dataDir, session); // step 8

  // steps 9–12: best-effort security-level append (no credential-shaped target).
  auditSignIn(cfg, subject, 'web.signin.password', 'security');

  return stored.id; // step 13 (the portal sets it as the session cookie)
}

/**
 * End a browser session: remove it by id, opportunistically prune all
 * already-expired sessions (housekeeping on the sign-out write path), and append a
 * best-effort web.signout (info) audit event. Never resolves the session (the id is
 * a secret credential), so the event carries no raw session id.
 */
export function signOut(cfg: HostConfig, sessionId: string): void {
  removeWebSession(cfg.dataDir, sessionId); // step 1
  pruneExpiredWebSessions(cfg.dataDir, new Date().toISOString()); // step 2

  // steps 3–6: best-effort append.
  auditSignIn(cfg, null, 'web.signout', 'info');
  // step 7: return once removed.
}

/**
 * Resolve the session to a Principal via the single auth authority's session
 * bridge (an expired/absent session is rejected), record activity by touching
 * lastSeenAt to now, and assemble the slim WebContext. Reads only; not audited.
 */
export function getCurrentContext(cfg: HostConfig, sessionId: string): WebContext {
  const principal = authenticateSession(cfg.dataDir, sessionId); // step 1
  if (!principal.authenticated) throw new UnauthenticatedError();

  touchWebSession(cfg.dataDir, sessionId, new Date().toISOString()); // step 2

  // step 3: the coarse instance-admin flag comes from the resolved permission
  // subject (the env-anchored super-admin / master / devMode subject — the
  // permission-rules bypass). The context carries NO permission projections: the client
  // lists projects via /web/projects (permission-rules-filtered server-side) and drives
  // delegated/SSO admin chrome from its project:admin visible scopes.
  return {
    subject: principal.subject ?? { userId: principal.tokenId, kind: 'service', issuer: 'local' },
    isAdmin: principal.permissionSubject?.instanceAdmin === true,
    // local signals the reused client to hide the tenancy/login chrome. It is the
    // server posture (cfg.devMode), never a session property — only the local
    // developer server sets it, so the hosted UI always sees local=false.
    local: !!cfg.devMode,
  }; // step 4
}

/**
 * Mint (or reuse) the local-developer session for the single-project dev server and
 * return its id. REFUSED unless the server is in local developer mode (cfg.devMode)
 * — this is the ONLY unauthenticated session-minting path and it exists solely for
 * `wairon dev` (loopback, auth off). The session is bound to the persisted
 * boot-reserved local-developer subject, narrowed to the ONE local project; it
 * carries NO permissions of its own — authentication resolves THIS subject's
 * permissionSubject (instanceAdmin = full local access) live at authentication.
 * Reuses an existing dev session rather than churning the store on every
 * cookieless hit.
 */
export function startDevSession(cfg: HostConfig): string {
  // steps 1–2: never mint a dev session in a hosted deployment.
  if (!cfg.devMode) {
    throw new Error('dev session is only available under wairon dev (devMode)');
  }

  // step 3: drop already-expired sessions BEFORE looking for one to reuse — an aged-out
  // dev session must never be handed back as a dead credential (the dev UI would land
  // on a login screen that devMode configures no login method for).
  pruneExpiredWebSessions(cfg.dataDir, new Date().toISOString());

  // step 4: list the surviving (live) sessions for the synthetic local-developer subject.
  const dev = devSubject(cfg);
  const existing = listWebSessionsBySubject(cfg.dataDir, dev.userId);

  // steps 5–6: reuse a live dev session (no churn).
  if (existing.length > 0) {
    return existing[0].id;
  }

  // step 7: build a new session bound to the local-developer subject, narrowed to
  // the one local project (never instance-wide '*'); the session stores NO
  // permissions — authentication resolves them live from the subject identity.
  const session: WebSession = {
    id: '', // web_session_repository mints a ws_-prefixed id
    subject: dev,
    projects: [DEV_PROJECT_ID],
    createdAt: '', // stamped by the registry
    expiresAt: new Date(Date.now() + DEV_SESSION_TTL_MS).toISOString(),
  };
  const stored = createWebSession(cfg.dataDir, session); // step 8

  return stored.id; // step 9
}

/**
 * Return the live level-of-detail graph for the requested tier and detail level by
 * delegating to the web graph orchestrator, which authenticates the session and
 * scopes the result.
 */
export function getGraph(
  cfg: HostConfig,
  sessionId: string,
  tier: string,
  projectId: string,
  level: number,
): Promise<WebGraphModel> {
  return getWebGraph(cfg, sessionId, tier, projectId, level); // step 1 (delegate)
}

/**
 * Return the interactive architecture canvas HTML for the requested project by
 * delegating to the web graph orchestrator, which authenticates the session and
 * scopes the result to the principal's authorized projects.
 */
export function getProjectCanvas(cfg: HostConfig, sessionId: string, projectId: string): string {
  return getWebProjectCanvas(cfg, sessionId, projectId); // step 1 (delegate)
}

/**
 * Return one authorized project's canvas model (data, not HTML) by delegating to
 * the web graph orchestrator, which authenticates the session and scopes the
 * result to the principal's authorized projects.
 */
export function getProjectCanvasModel(cfg: HostConfig, sessionId: string, projectId: string): Promise<unknown> {
  return getWebProjectCanvasModel(cfg, sessionId, projectId); // step 1 (delegate)
}

/**
 * Return what did not load of the local development server's family, by
 * delegating to the web project orchestrator (a live read; devMode false on a
 * hosted instance).
 */
export function getDevStatus(cfg: HostConfig, sessionId: string): DevStatus {
  return webproject.devStatus(cfg, sessionId); // step 1 (delegate)
}

/** The member project alias a dev route body names; refuses one that is not text. */
function memberOf(body: Record<string, unknown> | undefined | null): string | undefined {
  const member = body?.member;
  if (member === undefined || member === null || member === '') return undefined;
  if (typeof member !== 'string') throw new Error('member must be text');
  return member;
}

/** Forward the session to the dev cockpit orchestrator: what the reviewing human is shown for the served project, or a direct member project's. */
export function getDevReview(cfg: HostConfig, sessionId: string, member?: string): DevReviewState {
  return devCockpit.review(cfg, sessionId, member); // step 1 (call)
}

/** Forward the session to the dev cockpit orchestrator: the human's Approve of the design as it stands. */
export function approveDevDesign(cfg: HostConfig, sessionId: string, member?: string): DesignReview {
  return devCockpit.approve(cfg, sessionId, member); // step 1 (call)
}

/** Forward the session to the dev cockpit orchestrator: the approval settings in force for the served project. */
export function getDevApprovalSettings(cfg: HostConfig, sessionId: string): ApprovalSettings {
  return devCockpit.settings(cfg, sessionId); // step 1 (call)
}

/** Forward the session and the decoded arguments to the dev cockpit orchestrator: change the approval settings. */
export function setDevApprovalSettings(
  cfg: HostConfig,
  sessionId: string,
  level: ApprovalSettingsLevel,
  change: ApprovalSettingsOverride,
  reset?: boolean,
): ApprovalSettings {
  return devCockpit.configure(cfg, sessionId, level, change, reset); // step 1 (call)
}

/** Forward the session to the dev cockpit orchestrator: the served project's approval state. */
export function getDevApproval(cfg: HostConfig, sessionId: string): DevApproval {
  return devCockpit.approval(cfg, sessionId); // step 1 (call)
}

/** Forward the session and the decoded arguments to the dev cockpit orchestrator: run one command the CLI handed the server. */
export function runDevCommand(cfg: HostConfig, sessionId: string, command: string, member?: string): Promise<DevCommandResult> {
  return devCockpit.run(cfg, sessionId, command, member); // step 1 (call)
}

/** Forward the session to the dev cockpit orchestrator: the trees an older major wrote, or null when none. */
export function getDevUpgrade(cfg: HostConfig, sessionId: string): DevUpgradeNeed | null {
  return devCockpit.upgradeNeed(cfg, sessionId); // step 1 (call)
}

/** Forward the session and the decoded flag to the dev cockpit orchestrator: the upgrade's report, or the upgrade itself. */
export function runDevUpgrade(cfg: HostConfig, sessionId: string, report: boolean): Promise<DevCommandResult> {
  return devCockpit.upgrade(cfg, sessionId, report); // step 1 (call)
}

/** Forward the session and the decoded file and line to the dev cockpit orchestrator: open the file in the developer's editor. */
export function openDevSource(cfg: HostConfig, sessionId: string, file: string, line?: number): Promise<DevOpenResult> {
  return devCockpit.openSource(cfg, sessionId, file, line); // step 1 (call)
}

/** Forward the session and the decoded family command to the dev cockpit orchestrator: a preview, or the change itself. */
export function runDevFamilyCommand(cfg: HostConfig, sessionId: string, command: DevFamilyCommand): Promise<DevCommandResult> {
  return devCockpit.family(cfg, sessionId, command); // step 1 (call)
}

/**
 * Return one authorized project's relation health — its externals status, one
 * entry per external — by delegating to the web graph orchestrator, which
 * authenticates the session and scopes the read to the caller's reach.
 */
export function getProjectExternals(cfg: HostConfig, sessionId: string, projectId: string): ExternalStatus[] {
  return getWebProjectExternals(cfg, sessionId, projectId); // step 1 (delegate)
}

/**
 * Return the members one authorized project declares by delegating to the web graph
 * orchestrator, which authenticates the session and scopes the read to the caller's reach.
 */
export function getProjectMembers(cfg: HostConfig, sessionId: string, projectId: string): FamilyMember[] {
  return getWebProjectMembers(cfg, sessionId, projectId); // step 1 (delegate)
}

/**
 * Return one authorized project's network view — its declared networks, the
 * workloads inside them, the gateways and the allowed flows per workload pair,
 * derived from the design — by delegating to the web graph orchestrator, which
 * authenticates the session and scopes the read to the caller's reach.
 */
export function getProjectNetwork(cfg: HostConfig, sessionId: string, projectId: string): hostNetwork.NetworkViewModel {
  return getWebProjectNetwork(cfg, sessionId, projectId); // step 1 (delegate)
}

/**
 * Return one authorized project's API explorer page by delegating to the web
 * graph orchestrator, which authenticates the session, scopes the project and
 * chooses between the explorer and the index of the project's APIs.
 */
export function getProjectOpenApi(cfg: HostConfig, sessionId: string, projectId: string, portalId?: string): string {
  return getWebProjectOpenApi(cfg, sessionId, projectId, portalId); // step 1 (delegate)
}

/**
 * Revoke every browser session belonging to the caller's principal (sign out on
 * all devices/tabs): resolve the presented session to a Principal (an expired or
 * absent session yields an unauthenticated principal → idempotent no-op), remove
 * all of that subject's sessions, and append a best-effort web.signout.all
 * (security) audit event.
 */
export function signOutEverywhere(cfg: HostConfig, sessionId: string): void {
  const principal = authenticateSession(cfg.dataDir, sessionId); // step 1
  if (!principal.authenticated) {
    // steps 2–3: nothing to revoke.
    return;
  }

  const subject = principal.subject ?? { userId: principal.tokenId, kind: 'service', issuer: 'local' };
  const sessions = listWebSessionsBySubject(cfg.dataDir, subject.userId); // step 4
  for (const session of sessions) {
    // steps 5–6
    removeWebSession(cfg.dataDir, session.id);
  }

  // steps 7–10: best-effort security-level append. The actor carries the subject;
  // no session id is logged (the audit sink rejects credential-shaped targets).
  auditSignIn(cfg, subject, 'web.signout.all', 'security');
  // step 11: return, all of the principal's sessions revoked.
}

// ── Web Graph Orchestrator ─────────────────────────────────────────────────────

/**
 * Resolve the session to a Principal (rejecting an expired/absent session as
 * unauthenticated). For tier 'landscape', delegate to the landscape orchestrator's
 * already-scoped generation (presenting the session id as the credential per the
 * auth bridge) and reshape the LandscapeGraphModel into a level-of-detail
 * WebGraphModel. For tier 'project', resolve+bind the requested project's isolated
 * root within the principal's authorized set (cross-project → Forbidden), project
 * its spec tree at the requested level, overlay validator issues as per-node issue
 * counts, and return it. An unknown tier is rejected.
 */
export async function getWebGraph(
  cfg: HostConfig,
  sessionId: string,
  tier: string,
  projectId: string,
  level: number,
): Promise<WebGraphModel> {
  const principal = authenticateSession(cfg.dataDir, sessionId); // step 1
  if (!principal.authenticated) throw new UnauthenticatedError();

  switch (tier) {
    // step 2
    case 'landscape': {
      // step 3: present the session id as the credential (the auth bridge — a
      // session resolves to a Principal exactly like a bearer). The landscape
      // orchestrator applies its own landscape:read scoping.
      const landscape = generateLandscape(cfg, sessionId, 'instance');
      return reshapeLandscapeGraph(landscape, level); // steps 4–5
    }
    case 'project': {
      // step 6: authorize on the RESOLVED, org-unit-aware mcp:read scope — the
      // same scoped set the web project orchestrator lists. The flat
      // principal.projects projection carries a literal '*' for a unit-scoped
      // '*'+orgUnitId grant, so the authorized-set bind alone would read
      // ANOTHER tenant's spec tree; the scoped project list bounds a unit
      // grant to its subtree. Then resolve+bind the project's isolated root
      // (out-of-scope, unknown, and inactive all yield the same Forbidden — no
      // existence leak).
      if (!webproject.listProjects(cfg, sessionId).some((r) => r.id === projectId)) {
        throw new ForbiddenError('project not authorized or unknown');
      }
      const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
      if (!root) {
        throw new ForbiddenError('project not authorized or unknown');
      }
      // Steps 7-9: the graph kept for this project and level, if any.
      const key = 'graph\u0000' + projectId + '\u0000' + String(level);
      const kept = viewCache.read(key);
      // Step 10: nothing changed since it was built with the gate's current findings.
      if (kept?.current) return kept.model as WebGraphModel; // step 21
      return runWithProjectRoot(root, async () => {
        const version = viewCache.version(); // step 11
        const graph = hostCore.buildProjectGraph(level); // step 12
        // Step 13: the gate, waited for at most a moment; a gate that fails fails the read, as before.
        const gate = validateAsCompleteAsync();
        const drawn = await findingsWithin(gate, kept, 'throw'); // step 14
        // Step 15: overlay and stamp.
        const model: WebGraphModel = { ...overlayProjectIssues(graph, drawn.issues, projectId, level), findingsState: drawn.state };
        // Steps 16-17: kept current only when its findings are and nothing changed while it was built.
        viewCache.write(key, { model, issues: drawn.issues, current: drawn.state === 'current' && viewCache.version() === version });
        // Steps 18-19: a gate still running nudges the page when it answers.
        if (drawn.state !== 'current') nudgeWhenAnswered(gate, projectId);
        return model; // step 20
      });
    }
    default:
      throw new Error('unsupported graph tier'); // step 22
  }
}

/**
 * Render ONE authorized project's interactive architecture canvas as a
 * self-contained HTML string, reusing the SAME engine as the static
 * `wairon diagram --format canvas` export (renderCanvasHtml: Cytoscape layout,
 * edge routing, type-ERD/database views, search, resizable details sidebar) —
 * NOT a second renderer. Resolve the session to a Principal (an expired/absent
 * session is unauthenticated), resolve+bind the requested project's isolated root
 * within the principal's authorized set (an out-of-scope or unknown project
 * resolves to null → Forbidden, no existence leak), then render the 'canvas'
 * diagram over the bound spec tree via the host core adapter.
 */
export function getWebProjectCanvas(cfg: HostConfig, sessionId: string, projectId: string): string {
  const principal = authenticateSession(cfg.dataDir, sessionId); // step 1
  if (!principal.authenticated) throw new UnauthenticatedError();

  // step 2: authorize on the RESOLVED, org-unit-aware mcp:read scope (the same
  // scoped set the web project orchestrator lists — a unit-scoped '*'+orgUnitId
  // grant projects a flat '*' into principal.projects and must NOT render
  // another tenant's canvas), then resolve+bind within the principal's
  // authorized set.
  if (!webproject.listProjects(cfg, sessionId).some((r) => r.id === projectId)) {
    throw new ForbiddenError('project not authorized or unknown');
  }
  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) {
    throw new ForbiddenError('project not authorized or unknown');
  }

  // Steps 5-6: the family's relation health, read within the caller's reach —
  // the listed projects, exactly as the canvas model and the Relations tab read,
  // so a member or producer outside it is unavailable, never read and never ok.
  const listed = webproject.listProjects(cfg, sessionId);
  const relations = runWithProjectBinding(root, readReach(cfg, projectId, root, listed), () => hostValidator.familyRelations());
  // Step 7: render the interactive canvas over the bound tree, each consumption
  // edge carrying its relation's health.
  return runWithProjectRoot(root, () => hostCore.renderDiagram('canvas', relations));
}

/**
 * The full CanvasModel (data, not HTML) for one authorized project — the JSON
 * sibling of getWebProjectCanvas. Same scoped authorization: authenticate the
 * session, confirm the project is in the caller's resolved mcp:read set (cross-
 * project → Forbidden), bind its isolated root, and build the model over the
 * bound tree. Consumed by the web app's in-React canvas renderer so it mounts the
 * shared renderer directly instead of iframing the static HTML.
 */
export async function getWebProjectCanvasModel(cfg: HostConfig, sessionId: string, projectId: string): Promise<unknown> {
  const principal = authenticateSession(cfg.dataDir, sessionId);
  if (!principal.authenticated) throw new UnauthenticatedError();
  if (!webproject.listProjects(cfg, sessionId).some((r) => r.id === projectId)) {
    throw new ForbiddenError('project not authorized or unknown');
  }
  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) {
    throw new ForbiddenError('project not authorized or unknown');
  }
  // Steps 5-6: the family's relation health, read within the caller's reach —
  // the listed projects, exactly as the Relations tab reads — so a member or
  // producer outside it is unavailable, never ok.
  const listed = webproject.listProjects(cfg, sessionId);
  // Steps 6-7: the model kept for this project and this reach (the reach decides the relation
  // health and the project links, so callers with different reach never share one).
  const key = 'canvas\u0000' + projectId + '\u0000' + listed.map((r) => r.id).sort().join(',');
  const kept = viewCache.read(key);
  // Step 8: nothing changed since it was built with the gate's current findings.
  if (kept?.current) return kept.model; // step 22
  const version = viewCache.version(); // step 9
  const relations = runWithProjectBinding(root, readReach(cfg, projectId, root, listed), () => hostValidator.familyRelations()); // step 10
  // Step 11: the owner's gate, off the serving thread, waited for at most a moment, so a cold run
  // holds up neither this read nor the server's other requests and its live connections.
  const gate = runWithProjectRoot(root, () => hostValidator.validateProjectAsync());
  // Step 12: a gate that cannot run draws no findings rather than fail the read, as the build itself does.
  const drawn = await findingsWithin(gate, kept, 'none');
  // Step 13: the model, each consumption edge carrying its relation's health, drawn
  // with the step-12 findings so the build runs no gate of its own.
  const built = runWithProjectRoot(root, () => hostCore.buildCanvasDataModel(relations, drawn.issues));
  // Steps 14-16: the family canvas — a member project node is linked to its
  // member's record, and an external project node to the hosted record its
  // external names, only when the caller may read that record; any other node
  // stays unlinked (no id leaks).
  const readable = new Set(listed.map((r) => r.id));
  const members = new Set(listFamilyRecords(cfg.dataDir, projectId).filter((r) => r.parentProjectId !== undefined).map((r) => r.id));
  const hostedOf = externalRecords(runWithProjectRoot(root, () => hostCore.loadProjectConfig()));
  const model = withProjectLinks(built, (node) => {
    const id = node.external ? hostedOf.get(node.id) : node.id;
    if (id === undefined || !readable.has(id)) return undefined;
    return node.external || members.has(id) ? id : undefined;
  });
  model.findingsState = drawn.state;
  // Steps 17-18: kept current only when its findings are and nothing changed while it was built.
  viewCache.write(key, { model, issues: drawn.issues, current: drawn.state === 'current' && viewCache.version() === version });
  // Steps 19-20: a gate still running nudges the page when it answers.
  if (drawn.state !== 'current') nudgeWhenAnswered(gate, projectId);
  return model; // step 21
}

/** How long a read waits for the gate before it draws the last known findings. */
export const GATE_WAIT_MS = 1500;

/** The findings a view is drawn with, and how current they are. */
export interface DrawnFindings {
  issues: ValidationIssue[];
  state: FindingsState;
}

/**
 * The gate's findings, as current, when it answers within GATE_WAIT_MS; else the kept view's
 * findings, as stale, or none, as pending. A gate that fails within the wait draws no findings
 * ('none') or fails the read ('throw').
 */
export async function findingsWithin(gate: Promise<ValidationResult>, kept: CachedView | undefined, onFailure: 'none' | 'throw'): Promise<DrawnFindings> {
  const late = Symbol('late');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = new Promise<typeof late>((resolve) => {
    timer = setTimeout(() => resolve(late), GATE_WAIT_MS);
  });
  const answer = gate.then(
    (v) => v.issues,
    (err: unknown) => {
      if (onFailure === 'throw') throw err;
      return [] as ValidationIssue[];
    },
  );
  try {
    const first = await Promise.race([answer, wait]);
    if (first !== late) return { issues: first, state: 'current' };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  // The late answer is awaited by nudgeWhenAnswered; its failure is no unhandled rejection.
  answer.catch(() => undefined);
  return kept ? { issues: kept.issues, state: 'stale' } : { issues: [], state: 'pending' };
}

/** When a gate the read left running answers (or fails), nudge the project's channel without outdating the kept views. */
function nudgeWhenAnswered(gate: Promise<unknown>, projectId: string): void {
  const nudge = (): void => publishNudge('project:' + projectId);
  gate.then(nudge, nudge);
}

/**
 * web_graph_orchestrator.outdate — every kept view stops being current, keeping each view
 * and its findings. The realtime change publication calls it before each change nudge.
 */
export function outdateViews(): void {
  viewCache.outdate(); // step 1
} // step 2

/** Each declared external's alias → the hosted record its `source.hosted` names. */
function externalRecords(config: { externals?: Record<string, { source?: unknown } | null> } | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const [alias, decl] of Object.entries(config?.externals ?? {})) {
    // Either form of the source: `hosted:<id>` or { hosted }.
    const hosted = readExternalSource(decl?.source).source?.hosted;
    if (hosted !== undefined) out.set(alias, hosted);
  }
  return out;
}

/** The canvas model with each project node carrying the record id `linkOf` answers for it — only one the caller may read. */
function withProjectLinks<T>(model: T, linkOf: (node: { id: string; external?: boolean }) => string | undefined): T {
  const m = model as { subsystems?: { id: string; project?: boolean; external?: boolean; recordId?: string }[] };
  if (!Array.isArray(m.subsystems)) return model;
  return {
    ...model,
    subsystems: m.subsystems.map((s) => {
      const recordId = s.project ? linkOf(s) : undefined;
      return recordId !== undefined ? { ...s, recordId } : s;
    }),
  } as T;
}

/**
 * Relation health for ONE authorized project: its externals status, each
 * declared external's pin compared with its live producer, read over the
 * project's root bound with the caller's reach — the family above it only when
 * the caller may read the family root, a hosted producer only when the caller
 * may read that record. Unavailable is never a pass.
 */
export function getWebProjectExternals(cfg: HostConfig, sessionId: string, projectId: string): ExternalStatus[] {
  // Step 1.
  const principal = authenticateSession(cfg.dataDir, sessionId);
  if (!principal.authenticated) throw new UnauthenticatedError();
  // Step 2.
  const readable = webproject.listProjects(cfg, sessionId);
  if (!readable.some((r) => r.id === projectId)) throw new ForbiddenError('project not authorized or unknown');
  // Step 3.
  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) throw new ForbiddenError('project not authorized or unknown');
  // Steps 4-6: bound with the caller's reach — the caller must gate on reach itself.
  return runWithProjectBinding(root, readReach(cfg, projectId, root, readable), () => hostSurfaces.getExternalsStatus());
}

/**
 * The members ONE authorized project declares, one row per member (a part with its
 * subsystems, a member project, each with its storage), read from the family graph
 * under the project's root without validating: same scoped authorization as
 * getWebProjectExternals.
 */
export function getWebProjectMembers(cfg: HostConfig, sessionId: string, projectId: string): FamilyMember[] {
  // Step 1.
  const principal = authenticateSession(cfg.dataDir, sessionId);
  if (!principal.authenticated) throw new UnauthenticatedError();
  // Step 2.
  const readable = webproject.listProjects(cfg, sessionId);
  if (!readable.some((r) => r.id === projectId)) throw new ForbiddenError('project not authorized or unknown');
  // Step 3.
  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) throw new ForbiddenError('project not authorized or unknown');
  // Step 4.
  return runWithProjectBinding(root, readReach(cfg, projectId, root, readable), () => hostCore.familyMembers());
}

/**
 * The network view of ONE authorized project, derived from the design: same
 * scoped authorization and reach as getWebProjectExternals — the family above
 * the project is composed only when its root is listed too.
 */
export function getWebProjectNetwork(cfg: HostConfig, sessionId: string, projectId: string): hostNetwork.NetworkViewModel {
  // Step 1.
  const principal = authenticateSession(cfg.dataDir, sessionId);
  if (!principal.authenticated) throw new UnauthenticatedError();
  // Step 2.
  const readable = webproject.listProjects(cfg, sessionId);
  if (!readable.some((r) => r.id === projectId)) throw new ForbiddenError('project not authorized or unknown');
  // Step 3.
  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) throw new ForbiddenError('project not authorized or unknown');
  // Steps 4-6: bound with the caller's reach, the view read over it.
  return runWithProjectBinding(root, readReach(cfg, projectId, root, readable), () => hostNetwork.view({}));
}

/** The caller's read reach around a project: its family root (when readable) and a hosted record lookup over its readable records. */
function readReach(cfg: HostConfig, projectId: string, root: string, readable: HostedProjectRecord[]): { topRoot: string; parentReach: boolean; hostedLookup: (id: string) => string | null } {
  const ids = new Set(readable.map((r) => r.id));
  const familyRoot = listFamilyRecords(cfg.dataDir, projectId)[0];
  const parentReach = familyRoot !== undefined && ids.has(familyRoot.id);
  return {
    topRoot: parentReach ? familyRoot.rootPath : root,
    parentReach,
    hostedLookup: (id) => (ids.has(id) ? existingProjectRoot(cfg.dataDir, id) : null),
  };
}

/**
 * An interactive Swagger UI page for one authorized project's public surface.
 * Same scoped authorization as the canvas. The OWNER sees the FULL surface
 * (audience 'project' ceiling — every gateway entry), unlike a public share link,
 * which projects only the external surface.
 */
export function getWebProjectOpenApi(cfg: HostConfig, sessionId: string, projectId: string, portalId?: string): string {
  const principal = authenticateSession(cfg.dataDir, sessionId);
  if (!principal.authenticated) throw new UnauthenticatedError();
  if (!webproject.listProjects(cfg, sessionId).some((r) => r.id === projectId)) {
    throw new ForbiddenError('project not authorized or unknown');
  }
  const root = resolveProjectRoot(cfg.dataDir, principal, projectId);
  if (!root) throw new ForbiddenError('project not authorized or unknown');
  const result = runWithProjectRoot(root, () => hostSurfaces.exportSurface('project', 'openapi')) as {
    rendered?: string;
    renderedSet?: { portalId: string; name: string; document: string }[];
  };
  // One named spec per public portal. Fall back to the single `rendered` doc.
  const specs = result.renderedSet ?? (result.rendered ? [{ portalId: '', name: projectId, document: result.rendered }] : []);
  // Never serve an EMPTY explorer, and never substitute a DIFFERENT API for the
  // one that was asked for — both misrepresent what this project publishes. An
  // unknown spec lands on the index of the APIs that actually exist.
  if (specs.length === 0) return openApiIndexPage(projectId, []);
  if (portalId) {
    const sel = specs.find((s) => s.portalId === portalId);
    return sel ? swaggerUiPage(sel.document, sel.name) : openApiIndexPage(projectId, specs);
  }
  if (specs.length === 1) return swaggerUiPage(specs[0].document, specs[0].name);
  // Multiple public portals ⇒ separate APIs. List them rather than merge.
  return openApiIndexPage(projectId, specs);
}

/** A landing page listing a multi-portal project's per-portal OpenAPI specs — each
 *  a separate API (own document + auth), opened via ?spec=<portalId>. */
function openApiIndexPage(projectId: string, specs: { portalId: string; name: string }[]): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));
  const items = specs
    .map((s) => `<li><a href="/web/openapi?projectId=${encodeURIComponent(projectId)}&spec=${encodeURIComponent(s.portalId)}">${esc(s.name)}</a> <code>${esc(s.portalId)}</code></li>`)
    .join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(projectId)} — API specs</title>`
    + `<style>body{font-family:system-ui,sans-serif;max-width:680px;margin:48px auto;padding:0 20px;color:#e6e6e6;background:#161616}`
    + `h1{font-size:20px}a{color:#6ea8fe;text-decoration:none}a:hover{text-decoration:underline}li{margin:10px 0}code{color:#8a94a6;font-size:12px;margin-left:8px}</style></head>`
    + `<body><h1>${esc(projectId)} — API specs</h1>`
    + (specs.length
      ? `<p>This project exposes ${specs.length} separate public APIs, each with its own OpenAPI document and auth:</p><ul>${items}</ul>`
      : `<p>This project publishes no HTTP API — no public portal exposes one.</p>`)
    + `</body></html>`;
}

/**
 * Reshape an already-scoped LandscapeGraphModel into a level-of-detail
 * WebGraphModel: orgUnit → kind 'unit' at level 0 (carrying its parent unit as
 * parentId, derived from the hierarchy edges), project → kind 'project' at level 0,
 * publicInterface → kind 'interface' at level 2. Keep only nodes at or below the
 * requested detail level and carry the landscape edges over: a relation edge
 * (relationId set) whose publishedInterface endpoint was dropped by the cutoff is
 * retargeted to that interface's owning project node — one edge per relation — so
 * cross-project relations stay visible at the project level of detail; any other
 * edge touching a dropped node is dropped. Stamp tier 'landscape', scope 'instance'.
 */
function reshapeLandscapeGraph(model: LandscapeGraphModel, level: number): WebGraphModel {
  const unitNodeIds = new Set(model.nodes.filter((n) => n.nodeKind === 'orgUnit').map((n) => n.id));
  // A unit's parent is the source of the hierarchy ('contains') edge whose target
  // is that unit and whose source is itself a unit node.
  const parentOf = new Map<string, string>();
  for (const e of model.edges) {
    if (unitNodeIds.has(e.to) && unitNodeIds.has(e.from)) parentOf.set(e.to, e.from);
  }

  const nodes: WebGraphNode[] = [];
  for (const n of model.nodes) {
    let kind: WebGraphNodeKind;
    let nodeLevel: number;
    if (n.nodeKind === 'orgUnit') {
      kind = 'unit';
      nodeLevel = 0;
    } else if (n.nodeKind === 'project') {
      kind = 'project';
      nodeLevel = 0;
    } else if (n.nodeKind === 'publicInterface') {
      kind = 'interface';
      nodeLevel = 2;
    } else {
      continue; // an unrecognized landscape node kind is not projected
    }
    const node: WebGraphNode = { id: n.id, label: n.label, kind, level: nodeLevel };
    if (n.projectId !== undefined) node.projectId = n.projectId;
    if (n.status !== undefined) node.status = n.status;
    // Carry actionability through: a breadcrumb ancestor renders read-only.
    if (n.actionable !== undefined) node.actionable = n.actionable;
    const parentId = parentOf.get(n.id);
    if (parentId !== undefined) node.parentId = parentId;
    nodes.push(node);
  }

  const kept = nodes.filter((n) => n.level <= level);
  const keptIds = new Set(kept.map((n) => n.id));
  const projectNodeIdByProject = new Map<string, string>();
  const interfaceOwnerProject = new Map<string, string>();
  for (const n of model.nodes) {
    if (n.projectId === undefined) continue;
    if (n.nodeKind === 'project') projectNodeIdByProject.set(n.projectId, n.id);
    else if (n.nodeKind === 'publicInterface') interfaceOwnerProject.set(n.id, n.projectId);
  }
  // A dropped endpoint retargets to its owning project node only for relation
  // edges — publishes/hierarchy edges to filtered nodes stay dropped.
  const retarget = (endpoint: string): string | undefined => {
    if (keptIds.has(endpoint)) return endpoint;
    const owner = interfaceOwnerProject.get(endpoint);
    const projectNode = owner === undefined ? undefined : projectNodeIdByProject.get(owner);
    return projectNode !== undefined && keptIds.has(projectNode) ? projectNode : undefined;
  };
  const edges: WebGraphModel['edges'] = [];
  for (const e of model.edges) {
    if (keptIds.has(e.from) && keptIds.has(e.to)) {
      edges.push(e);
      continue;
    }
    if (e.relationId === undefined) continue;
    const from = retarget(e.from);
    const to = retarget(e.to);
    if (from === undefined || to === undefined || from === to) continue;
    edges.push({ ...e, from, to });
  }

  return {
    tier: 'landscape',
    nodes: kept,
    edges,
    level,
    generatedAt: new Date().toISOString(),
    scope: 'instance',
  };
}

/**
 * Overlay validator issues onto a project graph's nodes as per-node issueCounts
 * (errors and warnings) and, apart from them, noticeCounts (notices),
 * grouping each issue by the component/spec id it references, and stamp tier
 * 'project', scope = the project id, level = the requested level, generatedAt = now.
 */
function overlayProjectIssues(
  graph: WebGraphModel,
  issues: ValidationIssue[],
  projectId: string,
  level: number,
): WebGraphModel {
  const counts = new Map<string, number>();
  const noticeCounts = new Map<string, number>();
  for (const issue of issues) {
    const id = issue.specId;
    if (!id) continue;
    // A notice is never a failing issue: counted apart, so a node holding only
    // notices is not drawn with the error pill.
    const into = issue.severity === 'notice' ? noticeCounts : counts;
    into.set(id, (into.get(id) ?? 0) + 1);
  }
  const nodes = graph.nodes.map((n) => {
    const count = counts.get(n.id);
    const notices = noticeCounts.get(n.id);
    if (count === undefined && notices === undefined) return n;
    return {
      ...n,
      ...(count !== undefined ? { issueCount: count } : {}),
      ...(notices !== undefined ? { noticeCount: notices } : {}),
    };
  });
  return {
    ...graph,
    nodes,
    tier: 'project',
    scope: projectId,
    level,
    generatedAt: new Date().toISOString(),
  };
}

// ── Web Portal (HTTP, DATA plane) ──────────────────────────────────────────────
//
// Browser-facing boundary. Serves the client app shell at the root and forwards the
// thin session/SSO/context/graph routes to the orchestrator. Rides the DATA-plane
// listener (gated by exposure.webUiEnabled in http.ts). The cookie/CSRF/exposure
// security decisions live in http.ts (routeData); this handler owns the route
// dispatch, cookie management on the response, and its own error → status mapping.

/** Short-lived cookie binding the browser that STARTED an SSO flow to the one that
 *  COMPLETES it — the callback requires the cookie's nonce to equal the nonce inside
 *  the signed state, which defeats login CSRF (an attacker cannot set this HttpOnly
 *  cookie in the victim's browser). Lives only for the ~10-min SSO round-trip. */
export const WEB_SSO_NONCE_COOKIE = 'wairon_sso_nonce';
const SSO_NONCE_MAX_AGE_S = 600;

function ssoNonceCookieValue(req: IncomingMessage): string | null {
  const header = req.headers['cookie'];
  if (!header) return null;
  const raw = Array.isArray(header) ? header.join(';') : header;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === WEB_SSO_NONCE_COOKIE) return part.slice(eq + 1).trim();
  }
  return null;
}

function setNonceCookie(nonce: string, secure: boolean): string {
  return `${WEB_SSO_NONCE_COOKIE}=${nonce}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SSO_NONCE_MAX_AGE_S}${secure ? '; Secure' : ''}`;
}

function clearNonceCookie(secure: boolean): string {
  return `${WEB_SSO_NONCE_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
}

/** Constant-time equality for the two hex nonces (absent cookie fails closed). */
function nonceMatches(a: string | null, b: string | null): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/**
 * Serve the unified web UI client application shell for the requested path. No
 * orchestrator call; the shell is a THIN host that boots the session context and
 * then embeds the REAL architecture canvas per project via a same-origin iframe.
 *
 * The canvas is NOT reimplemented here: the shell points an <iframe> at
 * GET /web/canvas?projectId=…, which renders the exported renderCanvasHtml canvas
 * (Cytoscape layout, edge routing, type-ERD/database views, search, resizable
 * details sidebar) over the selected project's spec tree — the SAME engine as the
 * static `wairon diagram --format canvas` export, not a second renderer. The shell
 * owns only the boot/login flow, the project picker, and the account menu, and it
 * reuses the exported canvas deep-space --syw-* theme so it reads as a sibling of
 * the embedded canvas.
 *
 * The login screen is DYNAMIC: it fetches the public pre-auth GET
 * /web/login-options and renders the username/password form only when the
 * built-in admin login is configured, plus one "Sign in with <displayName>"
 * button per ENABLED identity provider (no free-text provider input). No
 * providers → no SSO section; neither method → a clear "No sign-in method is
 * configured" message.
 *
 * One self-contained HTML document — all CSS + JS inline, zero external assets
 * (the iframe loads a same-origin route). The inline script avoids template
 * literals / `$`+`{` so it embeds cleanly in this outer template string. Every
 * fetch keeps credentials:'same-origin' plus the X-Wairon-Web CSRF header.
 *
 * LOCAL DEV (ctx.local, from `wairon dev`): the ENTIRE top bar is hidden (no
 * picker, no account menu) and the single local project's canvas fills the
 * viewport with no chrome.
 */
/**
 * Locate the built, self-contained React web UI (dist/webapp.html, produced by
 * `npm run build:web` + scripts/embed-web.mjs) and return its HTML, or null when
 * it is not present. Resolved from __dirname with the same candidate-path pattern
 * the canvas templates use, so it works from the bundled dist entry, the CLI
 * entry, and `tsx` dev (reading web/dist directly). A cheap read-through — the
 * app document is fetched once per navigation, so no caching is warranted.
 */
function loadReactBundle(): string | null {
  const candidates = [
    path.resolve(__dirname, 'webapp.html'), // dist/index.js -> dist/webapp.html
    path.resolve(__dirname, '..', 'webapp.html'), // dist/cli/index.js -> dist/webapp.html
    path.resolve(__dirname, '..', '..', 'web', 'dist', 'index.html'), // tsx dev: src/server -> web/dist
  ];
  for (const candidate of candidates) {
    try {
      if (files.exists(candidate)) return files.readText(candidate);
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

/**
 * Serve the web application document. Prefers the built React single-page bundle
 * (dist/webapp.html); during the migration, when that bundle is absent it falls
 * back to the legacy hand-written shell so the UI is never broken. The React app
 * is route-agnostic (BrowserRouter reads window.location), so the same document
 * is returned for every /web app path — the SPA renders the matching view.
 */
export function serveApp(pathname: string): string {
  const bundle = loadReactBundle();
  if (bundle) return bundle;
  return serveLegacyApp(pathname);
}

export function serveLegacyApp(_path: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>wairon — spec canvas</title>
<style>
/* ==========================================================================
   Wairon unified web UI shell — a thin host around the real architecture canvas.
   Self-contained (all CSS + JS inline, no external assets). The --syw-* theme
   block is copied verbatim from src/core/canvas.ts so the shell reads as a
   sibling of the embedded canvas (which the iframe loads from /web/canvas).
   ========================================================================== */
:root {
  --syw-cyan: #22ddff;
  --syw-purple: #8b5cf6;
  --syw-yellow: #ddff22;
  --syw-amber: #f59e0b;
  --syw-bg: #0a0a0f;
  --syw-deep-space: linear-gradient(135deg, #0f172a 0%, #1e1b4b 50%, #312e81 100%);
  --syw-surface: rgba(13, 27, 42, 0.95);
  --syw-primary-gradient: linear-gradient(135deg, #22ddff 0%, #8b5cf6 100%);
  --syw-secondary-gradient: linear-gradient(135deg, #fbbf24 0%, #f59e0b 100%);
  --syw-surface-gradient: linear-gradient(135deg, rgba(13, 27, 42, 0.95) 0%, rgba(27, 38, 59, 0.98) 100%);
  --syw-glow: 0 0 20px rgba(34, 221, 255, 0.3);
  --syw-deep-shadow: 0 8px 32px rgba(0, 0, 0, 0.4);
}
body[data-theme="syw"] {
  --bg: var(--syw-bg);
  --chrome: #0e1a2b;
  --chrome-border: rgba(34, 221, 255, 0.22);
  --ink: #e8ecf3;
  --dim: #9db0c7;
  --line: rgba(255,255,255,0.12);
  --input-bg: rgba(255,255,255,0.07);
  --hover-bg: rgba(34, 221, 255, 0.12);
  --accent: var(--syw-cyan);
  --card: rgba(255,255,255,0.05);
  --danger: #ff6b81; --warn: #f59e0b;
}
* { box-sizing: border-box; }
html, body { height: 100%; }
body { margin:0; background:var(--bg); background-image:var(--syw-deep-space); background-attachment:fixed; color:var(--ink); font:13px/1.45 "Inter", system-ui, "Segoe UI", sans-serif; overflow:hidden; }
.syw-gradient-text { background:var(--syw-primary-gradient); -webkit-background-clip:text; -webkit-text-fill-color:transparent; background-clip:text; }
button { font:inherit; }
[hidden] { display:none !important; }

/* ---- boot + login ---- */
#boot { position:fixed; inset:0; display:flex; align-items:center; justify-content:center; color:var(--dim); }
#login { position:fixed; inset:0; display:flex; align-items:center; justify-content:center; padding:20px; }
#login .card { width:min(400px, 92vw); background:var(--syw-surface-gradient); border:1px solid var(--chrome-border); border-radius:16px; box-shadow:var(--syw-deep-shadow); padding:30px 28px; }
#login h1 { margin:0 0 4px; font-size:30px; font-weight:800; letter-spacing:.02em; }
#login .sub { color:var(--dim); margin:0 0 22px; font-size:13px; }
#login label { display:block; color:var(--dim); font-size:11.5px; text-transform:uppercase; letter-spacing:.06em; margin:0 0 6px; }
#login input { width:100%; padding:10px 12px; border:1px solid var(--chrome-border); border-radius:9px; background:var(--input-bg); color:var(--ink); font:inherit; margin-bottom:16px; }
#login input:focus { outline:none; border-color:var(--accent); box-shadow:var(--syw-glow); }
.btn-primary { width:100%; border:none; border-radius:10px; padding:11px 14px; font-weight:700; color:#04121b; background:var(--syw-primary-gradient); cursor:pointer; }
.btn-primary:hover { box-shadow:var(--syw-glow); }
#login .err { color:var(--danger); font-size:12px; min-height:16px; margin-top:10px; }
.login-sep { display:flex; align-items:center; gap:10px; color:var(--dim); font-size:11px; text-transform:uppercase; letter-spacing:.08em; margin:16px 0; }
.login-sep::before, .login-sep::after { content:""; flex:1; border-top:1px solid var(--line); }
.btn-sso { display:block; width:100%; border:1px solid var(--chrome-border); border-radius:10px; padding:11px 14px; font-weight:700; color:var(--ink); background:var(--input-bg); cursor:pointer; margin:0 0 10px; }
.btn-sso:hover { border-color:var(--accent); box-shadow:var(--syw-glow); }
#login .none { color:var(--dim); font-size:12.5px; border:1px solid var(--line); border-radius:10px; padding:12px 14px; }

/* ---- app chrome (top bar) ---- */
#app { display:flex; flex-direction:column; height:100vh; }
header { display:flex; align-items:center; gap:10px; padding:0 14px; height:52px; background:var(--chrome); border-bottom:1px solid var(--chrome-border); position:relative; z-index:20; flex:0 0 auto; }
header .brand { font-weight:800; font-size:17px; letter-spacing:.02em; }
.spacer { flex:1; }
.tbtn { border:1px solid var(--chrome-border); background:var(--input-bg); color:var(--ink); padding:6px 11px; border-radius:8px; cursor:pointer; font-size:12px; white-space:nowrap; }
.tbtn:hover { background:var(--hover-bg); border-color:var(--accent); }
.ctl { display:flex; align-items:center; gap:7px; color:var(--dim); font-size:12px; white-space:nowrap; }
.ctl select { appearance:none; -webkit-appearance:none; background:var(--input-bg); color:var(--ink); border:1px solid var(--chrome-border); border-radius:8px; padding:6px 12px; font:inherit; font-size:12px; color-scheme:dark; max-width:220px; }
/* Theme the native dropdown popup so option items are never white-on-white. */
select { color-scheme:dark; }
select option, select optgroup { background:var(--chrome); color:var(--ink); }
.badge-admin { background:var(--syw-secondary-gradient); color:#2a1a02; font-weight:800; font-size:10px; text-transform:uppercase; letter-spacing:.06em; padding:2px 8px; border-radius:20px; }
.ro { color:var(--dim); font-size:11px; border:1px solid var(--line); border-radius:20px; padding:2px 8px; }
.dropdown { position:relative; }
.dropdown .menu { display:none; position:absolute; right:0; top:calc(100% + 6px); background:var(--chrome); border:1px solid var(--chrome-border); border-radius:10px; box-shadow:var(--syw-deep-shadow); min-width:210px; padding:6px; z-index:120; }
.dropdown.open .menu { display:block; }
.dropdown .menu button { display:block; width:100%; text-align:left; border:none; background:transparent; color:var(--ink); padding:9px 10px; border-radius:7px; cursor:pointer; font-size:12.5px; }
.dropdown .menu button:hover { background:var(--hover-bg); }
.acct { display:flex; align-items:center; gap:8px; }
.acct .who { font-size:12.5px; color:var(--ink); max-width:170px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }

/* ---- stage / embedded canvas (the iframe IS the canvas) ---- */
#wrap { flex:1; min-height:0; position:relative; }
#cv { position:absolute; inset:0; width:100%; height:100%; border:0; display:block; background:var(--bg); }
.empty { position:absolute; inset:0; display:flex; align-items:center; justify-content:center; text-align:center; padding:24px; color:var(--dim); }
.empty .box { max-width:420px; background:var(--syw-surface-gradient); border:1px solid var(--chrome-border); border-radius:14px; padding:22px 24px; box-shadow:var(--syw-deep-shadow); }
.empty h3 { margin:0 0 6px; font-size:15px; color:var(--ink); }
.empty p { margin:0; font-size:12.5px; color:var(--dim); }

/* ---- primary nav (Canvas / Specs / Admin) ---- */
nav.tabs { display:flex; gap:2px; }
nav.tabs button { border:none; background:transparent; color:var(--dim); padding:7px 13px; border-radius:8px; cursor:pointer; font-size:12.5px; font-weight:600; }
nav.tabs button:hover { background:var(--hover-bg); color:var(--ink); }
nav.tabs button.active { background:var(--hover-bg); color:var(--accent); }
.view { position:absolute; inset:0; display:none; }
.view.active { display:block; }

/* ---- specs (authoring) view: list | inspector split ---- */
.split { display:flex; height:100%; }
.pane-l { width:300px; flex:0 0 auto; border-right:1px solid var(--chrome-border); overflow:auto; background:rgba(0,0,0,.15); }
.pane-r { flex:1; min-width:0; overflow:auto; padding:16px 20px; }
.pane-hd { padding:10px 14px; font-size:11px; text-transform:uppercase; letter-spacing:.06em; color:var(--dim); position:sticky; top:0; background:var(--chrome); border-bottom:1px solid var(--line); display:flex; align-items:center; gap:8px; }
.speclist { list-style:none; margin:0; padding:6px; }
.speclist li { padding:7px 10px; border-radius:7px; cursor:pointer; font-size:12.5px; color:var(--ink); display:flex; align-items:center; gap:8px; }
.speclist li:hover { background:var(--hover-bg); }
.speclist li.sel { background:var(--hover-bg); color:var(--accent); }
.speclist .kind { font-size:10px; color:var(--dim); border:1px solid var(--line); border-radius:12px; padding:0 6px; flex:0 0 auto; }
.insp h2 { margin:0 0 2px; font-size:18px; }
.insp .meta { color:var(--dim); font-size:12px; margin:0 0 16px; }
.insp label { display:block; color:var(--dim); font-size:11px; text-transform:uppercase; letter-spacing:.05em; margin:14px 0 5px; }
.insp textarea, .insp input[type=text] { width:100%; background:var(--input-bg); color:var(--ink); border:1px solid var(--chrome-border); border-radius:9px; padding:9px 11px; font:inherit; }
.insp textarea { min-height:96px; resize:vertical; }
.insp textarea:focus, .insp input:focus { outline:none; border-color:var(--accent); box-shadow:var(--syw-glow); }
.insp textarea:disabled, .insp input:disabled { opacity:.6; cursor:not-allowed; }
.rowbtns { display:flex; gap:8px; margin-top:14px; align-items:center; }
.json { background:rgba(0,0,0,.28); border:1px solid var(--line); border-radius:9px; padding:12px; font:11.5px/1.5 "SFMono-Regular",Consolas,monospace; color:var(--dim); white-space:pre; overflow:auto; max-height:360px; }
.msg { font-size:12px; min-height:16px; }
.msg.ok { color:var(--syw-cyan); } .msg.bad { color:var(--danger); }

/* ---- admin view ---- */
.admin-wrap { height:100%; display:flex; flex-direction:column; }
.subtabs { display:flex; gap:2px; padding:8px 14px; border-bottom:1px solid var(--chrome-border); background:var(--chrome); flex:0 0 auto; overflow-x:auto; flex-wrap:nowrap; scrollbar-width:thin; }
.subtabs button { flex:0 0 auto; white-space:nowrap; }
nav.tabs { overflow-x:auto; flex-wrap:nowrap; }
nav.tabs button { flex:0 0 auto; white-space:nowrap; }
/* Responsive button-group overflow: any .btnrow that is too narrow scrolls
   horizontally instead of hiding buttons off the right edge (the overflow bug). */
.btnrow { display:flex; gap:6px; overflow-x:auto; flex-wrap:nowrap; scrollbar-width:thin; }
.btnrow > * { flex:0 0 auto; white-space:nowrap; }
/* Environment hierarchy tree (root → orgs → units → projects). */
ul.envtree { list-style:none; margin:0; padding:0 0 0 18px; }
ul.envtree.envtree { }
.envnode { margin:1px 0; }
.envrow { display:flex; align-items:center; gap:7px; padding:5px 8px; border-radius:8px; }
.envrow:hover { background:var(--hover-bg); }
.envnode.breadcrumb > .envrow { opacity:0.6; }
.envtwist { width:14px; text-align:center; color:var(--dim); cursor:pointer; user-select:none; font-size:11px; }
.envicon { color:var(--dim); font-size:11px; }
.envlabel { font-size:13px; font-weight:600; cursor:pointer; }
.envnode[data-kind="unit"] > .envrow .envlabel { cursor:default; }
.envkind { font-size:10.5px; color:var(--dim); text-transform:uppercase; letter-spacing:.04em; }
.envkids { margin-left:4px; border-left:1px solid var(--chrome-border); }
/* Per-project ops tabs — the SAME look as the admin subtabs, with a clear
   active state (the previous plain buttons gave no current-tab feedback). */
.optabs { display:flex; gap:2px; margin-bottom:8px; overflow-x:auto; flex-wrap:nowrap; scrollbar-width:thin; border-bottom:1px solid var(--chrome-border); padding-bottom:6px; }
.optabs button { flex:0 0 auto; white-space:nowrap; border:1px solid transparent; background:transparent; color:var(--dim); padding:6px 12px; border-radius:8px; cursor:pointer; font-size:12px; font-weight:600; }
.optabs button:hover { background:var(--hover-bg); color:var(--ink); }
.optabs button.active { background:var(--hover-bg); color:var(--accent); border-color:var(--chrome-border); }
.subtabs button { border:1px solid transparent; background:transparent; color:var(--dim); padding:6px 12px; border-radius:8px; cursor:pointer; font-size:12px; font-weight:600; }
.subtabs button.active { background:var(--hover-bg); color:var(--accent); border-color:var(--chrome-border); }
.admin-body { flex:1; min-height:0; overflow:auto; padding:16px 20px; }
.apanel { display:none; } .apanel.active { display:block; }
table.grid { width:100%; border-collapse:collapse; font-size:12.5px; }
table.grid th { text-align:left; color:var(--dim); font-weight:600; font-size:11px; text-transform:uppercase; letter-spacing:.05em; padding:8px 10px; border-bottom:1px solid var(--chrome-border); position:sticky; top:0; background:var(--chrome); }
table.grid td { padding:8px 10px; border-bottom:1px solid var(--line); vertical-align:top; }
table.grid tr:hover td { background:rgba(255,255,255,.03); }
.pill { display:inline-block; font-size:10.5px; padding:1px 8px; border-radius:12px; border:1px solid var(--line); }
.pill.ok { color:#7ee787; border-color:rgba(126,231,135,.4); } .pill.warn { color:var(--warn); border-color:rgba(245,158,11,.4); } .pill.bad { color:var(--danger); border-color:rgba(255,107,129,.4); }
.mini { border:1px solid var(--chrome-border); background:var(--input-bg); color:var(--ink); padding:4px 9px; border-radius:7px; cursor:pointer; font-size:11.5px; }
.mini:hover { background:var(--hover-bg); border-color:var(--accent); }
.mini.danger:hover { border-color:var(--danger); color:var(--danger); }
.hint { color:var(--dim); font-size:12px; padding:14px 4px; }
.cards { display:flex; gap:14px; flex-wrap:wrap; margin-bottom:16px; }
.stat { background:var(--syw-surface-gradient); border:1px solid var(--chrome-border); border-radius:12px; padding:14px 18px; min-width:150px; }
.stat .k { color:var(--dim); font-size:11px; text-transform:uppercase; letter-spacing:.05em; }
.stat .v { font-size:22px; font-weight:800; margin-top:3px; }

/* ---- admin & self-service forms ---- */
.toolbar { display:flex; align-items:center; gap:10px; margin-bottom:12px; flex-wrap:wrap; }
.formcard { background:var(--card); border:1px solid var(--chrome-border); border-radius:12px; padding:16px 18px; margin:0 0 18px; max-width:780px; }
.formcard h3 { margin:0 0 12px; font-size:14px; color:var(--ink); }
.frow { display:flex; flex-wrap:wrap; gap:12px; margin-bottom:10px; }
.fcol { display:flex; flex-direction:column; gap:5px; flex:1 1 210px; min-width:160px; }
.fcol.wide { flex-basis:100%; }
.fcol label { color:var(--dim); font-size:11px; text-transform:uppercase; letter-spacing:.05em; }
.fcol input, .fcol select, .fcol textarea { background:var(--input-bg); color:var(--ink); border:1px solid var(--chrome-border); border-radius:8px; padding:8px 10px; font:inherit; width:100%; }
.fcol input:focus, .fcol select:focus, .fcol textarea:focus { outline:none; border-color:var(--accent); box-shadow:var(--syw-glow); }
.fcol input[readonly] { opacity:.7; }
.fcol select { color-scheme:dark; appearance:none; -webkit-appearance:none; }
.fcol .cbrow { display:flex; align-items:center; gap:8px; color:var(--ink); font-size:12.5px; padding:8px 0; }
.fcol .cbrow input { width:auto; }
details.adv { margin:6px 0 12px; }
details.adv summary { cursor:pointer; color:var(--dim); font-size:12px; margin-bottom:8px; }
.note { border:1px solid rgba(34,221,255,.35); background:rgba(34,221,255,.07); border-radius:10px; padding:10px 12px; font-size:12px; color:var(--ink); margin:10px 0; line-height:1.5; }
.tokenout { display:flex; gap:8px; align-items:center; margin-top:8px; }
.tokenout input { flex:1; background:rgba(0,0,0,.32); border:1px solid var(--chrome-border); color:var(--syw-cyan); border-radius:8px; padding:9px 10px; font:12px/1.4 "SFMono-Regular",Consolas,monospace; }
.grant-row { display:flex; gap:8px; margin-bottom:8px; align-items:center; }
.grant-row input { flex:1; background:var(--input-bg); color:var(--ink); border:1px solid var(--chrome-border); border-radius:8px; padding:7px 9px; font:inherit; }
.grant-row input:focus { outline:none; border-color:var(--accent); box-shadow:var(--syw-glow); }
</style>
</head>
<body data-theme="syw">
<div id="boot">Loading…</div>

<!-- ============================ LOGIN SCREEN ============================ -->
<!-- Dynamic: renders exactly the sign-in methods GET /web/login-options reports
     — the password form only when the built-in admin login is configured, one
     SSO button per ENABLED identity provider, and a clear message when neither
     method exists. No free-text provider input. -->
<div id="login" hidden>
  <div class="card">
    <h1 class="syw-gradient-text">wairon</h1>
    <p class="sub">Spec-driven architecture canvas</p>
    <div id="pwForm" hidden>
      <label for="lu">Username</label>
      <input id="lu" spellcheck="false" autocomplete="username" />
      <label for="lp">Password</label>
      <input id="lp" type="password" autocomplete="current-password" />
      <button class="btn-primary" id="pwBtn">Sign in with password</button>
    </div>
    <div class="login-sep" id="ssoSep" hidden><span>or</span></div>
    <div id="ssoList" hidden></div>
    <div class="none" id="noMethod" hidden>No sign-in method is configured. Ask an administrator to set the built-in admin credentials or enable an identity provider.</div>
    <div class="err" id="loginErr"></div>
  </div>
</div>

<!-- ============================ APPLICATION ============================ -->
<div id="app" hidden>
  <header id="topbar">
    <span class="brand syw-gradient-text">wairon</span>
    <nav class="tabs" id="navTabs">
      <button data-view="environment" class="active">Environment</button>
      <button data-view="canvas">Canvas</button>
      <button data-view="specs">Specs</button>
      <button data-view="projects">Projects</button>
      <button data-view="admin" id="navAdmin" hidden>Admin</button>
    </nav>
    <div class="ctl" id="projCtl"><span>Project</span><select id="projSel"></select></div>
    <span class="spacer"></span>
    <span class="ro" id="roBadge" hidden title="Your grants are read-only">read-only</span>
    <div class="dropdown acct" id="acctDd">
      <span class="badge-admin" id="adminBadge" hidden>admin</span>
      <button class="tbtn" id="acctBtn"><span class="who" id="whoLbl">&hellip;</span> &#9662;</button>
      <div class="menu">
        <button id="connectAgent">Connect an agent</button>
        <button id="signout">Sign out</button>
        <button id="signoutAll">Sign out everywhere</button>
      </div>
    </div>
  </header>
  <div id="wrap">
    <!-- Environment view (the whole-environment permission-filtered hierarchy) -->
    <div class="view active" id="view-environment">
      <div class="pane-r"><div id="envBody" style="max-width:1000px;margin:0 auto;padding:8px 0"><div class="hint">Loading…</div></div></div>
    </div>

    <!-- Canvas view (existing embedded architecture canvas) -->
    <div class="view" id="view-canvas">
      <iframe id="cv" title="Architecture canvas" referrerpolicy="same-origin"></iframe>
      <div class="empty" id="empty" hidden><div class="box"><h3>No project in scope</h3><p>There are no projects you can view yet.</p></div></div>
    </div>

    <!-- Specs view (authoring over /mcp) -->
    <div class="view" id="view-specs">
      <div class="split">
        <div class="pane-l">
          <div class="pane-hd"><span id="specsProj">specs</span><span class="spacer" style="flex:1"></span><button class="mini" id="btnValidate">Validate</button></div>
          <ul class="speclist" id="specList"></ul>
        </div>
        <div class="pane-r">
          <div class="insp" id="insp"><div class="hint">Select a component on the left to inspect and edit its specification.</div></div>
        </div>
      </div>
    </div>

    <!-- Admin view (control-plane pages) -->
    <div class="view" id="view-admin">
      <div class="admin-wrap">
        <div class="subtabs" id="adminSubtabs">
          <button data-panel="approvals" class="active">Approvals</button>
          <button data-panel="users">Users</button>
          <button data-panel="roles">Roles</button>
          <button data-panel="permissions">Permissions</button>
          <button data-panel="providers">Identity Providers</button>
          <button data-panel="org">Units</button>
          <button data-panel="packs">Packs</button>
          <button data-panel="policy">Policy</button>
          <button data-panel="audit">Audit</button>
          <button data-panel="backups">Backups</button>
          <button data-panel="exposure">Exposure</button>
          <button data-panel="landscape">Landscape</button>
          <button data-panel="health">Health</button>
        </div>
        <div class="admin-body">
          <div class="apanel active" id="ap-approvals"><div class="hint">Loading…</div></div>
          <div class="apanel" id="ap-users"><div class="hint">Loading…</div></div>
          <div class="apanel" id="ap-roles"><div class="hint">Loading…</div></div>
          <div class="apanel" id="ap-permissions"><div class="hint">Loading…</div></div>
          <div class="apanel" id="ap-providers"><div class="hint">Loading…</div></div>
          <div class="apanel" id="ap-org"><div class="hint">Loading…</div></div>
          <div class="apanel" id="ap-packs"><div class="hint">Loading…</div></div>
          <div class="apanel" id="ap-policy"><div class="hint">Loading…</div></div>
          <div class="apanel" id="ap-audit"><div class="hint">Loading…</div></div>
          <div class="apanel" id="ap-backups"><div class="hint">Loading…</div></div>
          <div class="apanel" id="ap-exposure"><div class="hint">Loading…</div></div>
          <div class="apanel" id="ap-landscape"><div class="hint">Loading…</div></div>
          <div class="apanel" id="ap-health"><div class="hint">Loading…</div></div>
        </div>
      </div>
    </div>

    <!-- Projects view (project lifecycle: list / create / lock / destroy) -->
    <div class="view" id="view-projects">
      <div class="pane-r"><div id="projectsBody" style="max-width:900px;margin:0 auto;"><div class="hint">Loading…</div></div></div>
    </div>

    <!-- Connect an agent view (self-service; any signed-in user) -->
    <div class="view" id="view-connect">
      <div class="pane-r"><div id="connectBody" style="max-width:780px;margin:0 auto;"><div class="hint">Loading…</div></div></div>
    </div>
  </div>
</div>

<script>
(function () {
  'use strict';

  // Every request rides the HttpOnly session cookie (attached automatically) plus
  // the X-Wairon-Web header the CSRF gate requires on cookie-auth mutations.
  var WEB = { 'X-Wairon-Web': '1' };
  function api(path, opts) {
    opts = opts || {};
    opts.credentials = 'same-origin';
    opts.headers = Object.assign({}, opts.headers || {}, WEB);
    return fetch(path, opts);
  }
  function $(id) { return document.getElementById(id); }

  // ---- screens ------------------------------------------------------------
  function showBoot() { $('boot').hidden = false; $('login').hidden = true; $('app').hidden = true; }
  function showLogin(msg) { $('boot').hidden = true; $('app').hidden = true; $('login').hidden = false; $('loginErr').textContent = msg || ''; loadLoginOptions(); }
  function showApp() { $('boot').hidden = true; $('login').hidden = true; $('app').hidden = false; }

  // ---- state --------------------------------------------------------------
  var ctx = null;
  var selectedProjectId = '';
  // Whether the Admin tab is shown. True for the env super-admin (ctx.isAdmin)
  // AND for a DELEGATED/SSO instance admin — detected by probing a permission-rules-gated
  // instance-admin read, since the slim context carries no permission projection.
  var adminVisible = false;

  // ---- boot ---------------------------------------------------------------
  function boot() {
    showBoot();
    api('/web/context').then(function (r) {
      if (r.status === 401) { showLogin(''); return null; }
      if (!r.ok) throw new Error('context ' + r.status);
      return r.json();
    }).then(function (c) { if (c) { ctx = c; startApp(); } })
      .catch(function () { showLogin('Could not reach the server. Try signing in.'); });
  }

  // ---- login --------------------------------------------------------------
  // The login screen is DYNAMIC: it renders exactly the sign-in methods the
  // server reports on the public pre-auth GET /web/login-options read — the
  // username/password form only when the built-in admin login is configured,
  // and one "Sign in with <name>" button per ENABLED identity provider (label =
  // the admin-set displayName, defaulting to the provider id). No free-text
  // provider input; when neither method exists a clear "No sign-in method is
  // configured" message shows instead.
  var loginOptionsLoaded = false;
  function loadLoginOptions() {
    if (loginOptionsLoaded) return;
    loginOptionsLoaded = true;
    api('/web/login-options').then(function (r) {
      if (!r.ok) throw new Error('login-options ' + r.status);
      return r.json();
    }).then(function (o) {
      var pw = !!(o && o.passwordLogin);
      var provs = (o && o.providers) || [];
      $('pwForm').hidden = !pw;
      $('ssoSep').hidden = !(pw && provs.length > 0);
      $('ssoList').hidden = provs.length === 0;
      $('noMethod').hidden = pw || provs.length > 0;
      var list = $('ssoList'); list.innerHTML = '';
      provs.forEach(function (p) {
        var b = document.createElement('button');
        b.className = 'btn-sso';
        b.textContent = 'Sign in with ' + (p.displayName || p.id);
        if (p.available === false) {
          // Not set up yet: shown, but not clickable, with the reason beside it.
          b.disabled = true;
          b.title = p.unavailableReason || '';
          list.appendChild(b);
          var why = document.createElement('div');
          why.className = 'hint';
          why.textContent = p.unavailableReason || '';
          list.appendChild(why);
          return;
        }
        b.addEventListener('click', function () { startSso(p.id); });
        list.appendChild(b);
      });
    }).catch(function () {
      loginOptionsLoaded = false; // allow a retry the next time the screen shows
      $('loginErr').textContent = 'Could not load the sign-in options.';
    });
  }
  // Begin the EXISTING SSO start flow for one provider button, then follow the
  // provider authorization URL.
  function startSso(pid) {
    $('loginErr').textContent = '';
    api('/web/sso/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: pid, redirectUri: location.origin + '/web/sso/callback' }),
    }).then(function (r) {
      if (!r.ok) return r.text().then(function (t) { throw new Error(t || ('sign-in failed (' + r.status + ')')); });
      return r.json();
    }).then(function (d) { location.href = d.url; })
      .catch(function (e) { $('loginErr').textContent = (e && e.message) || 'Sign-in failed.'; });
  }

  // Built-in admin password login. Establishes the session cookie server-side
  // (POST /web/login is not CSRF-gated: it creates a session, it rides none), so
  // a plain reload afterwards boots straight into the app.
  $('pwBtn').addEventListener('click', function () {
    $('loginErr').textContent = '';
    api('/web/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user: $('lu').value, password: $('lp').value }),
    }).then(function (r) {
      if (r.status === 401) throw new Error('Invalid credentials.');
      if (!r.ok) return r.text().then(function (t) { throw new Error(t || ('sign-in failed (' + r.status + ')')); });
      location.reload();
    }).catch(function (e) { $('loginErr').textContent = (e && e.message) || 'Sign-in failed.'; });
  });
  $('lp').addEventListener('keydown', function (e) { if (e.key === 'Enter') $('pwBtn').click(); });

  // ---- app start ----------------------------------------------------------
  function startApp() {
    showApp();
    // LOCAL DEV MODE (ctx.local, from wairon dev): hide the ENTIRE top bar — no
    // project picker, no account menu — and let the single local project's canvas
    // fill the viewport with no chrome.
    var isLocal = !!(ctx && ctx.local);
    $('topbar').hidden = isLocal;
    $('whoLbl').textContent = (ctx.subject && (ctx.subject.displayName || ctx.subject.email || ctx.subject.userId)) || 'signed in';
    // The "admin" BADGE marks the env super-admin specifically; the Admin TAB
    // shows for any instance-level admin (env super-admin OR a delegated/SSO
    // admin who holds project:admin@instance). The slim context only carries the
    // env-super flag, so a delegated admin is detected by probing a
    // permission-rules-gated instance-admin read (/web/admin/roles → project:admin@instance).
    $('adminBadge').hidden = !ctx.isAdmin;
    adminVisible = !!ctx.isAdmin;
    $('navAdmin').hidden = !adminVisible;
    if (!adminVisible) {
      api('/web/admin/roles').then(function (r) {
        if (r.ok) { adminVisible = true; $('navAdmin').hidden = false; }
      }).catch(function () { /* not an instance admin — tab stays hidden */ });
    }
    // The context carries no permission projections: write authority is enforced
    // per request server-side (permission rules). Per-project ops (git/packs/policy/
    // producers) are reachable by any signed-in user from the Projects view and
    // gated per project server-side.
    $('roBadge').hidden = true;

    // The project selector comes from /web/projects — the permission-rules-filtered
    // listing of projects this principal can act on (dev mode lists the single
    // registered "local" project the same way).
    api('/web/projects').then(function (r) { return r.ok ? r.json() : {}; }).then(function (list) {
      // The route returns { projects: [...] } — read the array off the wrapper.
      var pids = ((list && list.projects) || []).map(function (rec) { return rec.id; });
      var sel = $('projSel'); sel.innerHTML = '';
      pids.forEach(function (pid) {
        var o = document.createElement('option'); o.value = pid; o.textContent = pid; sel.appendChild(o);
      });
      // Default the selection to the first visible project.
      selectedProjectId = pids.length ? pids[0] : '';
      sel.value = selectedProjectId;
      // Hide the picker when there is nothing to choose (or in local single-project mode).
      $('projCtl').style.display = (!isLocal && pids.length > 0) ? 'flex' : 'none';
      // Local dev mode lands on the single project's canvas; hosted lands on the
      // whole-environment hierarchy so a user starts from the top and drills in.
      if (isLocal) { setView('canvas'); loadCanvas(); }
      else { setView('environment'); }
    });
  }

  // ---- small helpers ------------------------------------------------------
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  // One JSON-RPC tool call over the existing /mcp data plane, bound to the selected
  // project. The session cookie authenticates; Phase-6b grants authorize (a
  // read-only session is refused write tools server-side). Returns the tool's parsed
  // JSON result, or throws with the tool's error text.
  function mcp(name, args) {
    return api('/mcp?project=' + encodeURIComponent(selectedProjectId), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: name, arguments: args || {} } }),
    }).then(function (r) {
      if (r.status === 401) throw new Error('Session expired — sign in again.');
      if (r.status === 403) throw new Error('Not permitted for this project.');
      return r.json();
    }).then(function (env) {
      var result = env && env.result;
      var text = result && result.content && result.content[0] && result.content[0].text;
      if (result && result.isError) throw new Error(text || 'tool error');
      if (env && env.error) throw new Error(env.error.message || 'rpc error');
      try { return text ? JSON.parse(text) : null; } catch (e) { return text; }
    });
  }

  // ---- primary tabs -------------------------------------------------------
  var currentView = 'canvas';
  function setView(name) {
    currentView = name;
    ['environment', 'canvas', 'specs', 'projects', 'admin', 'connect'].forEach(function (v) {
      var el = $('view-' + v); if (el) el.classList.toggle('active', v === name);
    });
    Array.prototype.forEach.call($('navTabs').children, function (b) {
      b.classList.toggle('active', b.getAttribute('data-view') === name);
    });
    if (name === 'environment') renderEnvironment();
    if (name === 'specs') loadSpecList();
    if (name === 'projects') renderProjects();
    if (name === 'admin') loadAdminPanel(currentPanel);
    if (name === 'connect') renderConnect();
  }
  Array.prototype.forEach.call($('navTabs').children, function (b) {
    b.addEventListener('click', function () {
      var v = b.getAttribute('data-view');
      if (v === 'admin' && !adminVisible) return;
      setView(v);
    });
  });

  // ---- environment hierarchy (root → orgs → units → projects) -------------
  // The whole-environment tree, permission-filtered SERVER-side: getGraph on the
  // landscape tier returns only nodes the caller may see (actionable scopes plus
  // the ancestor breadcrumbs that keep them navigable to the root). Breadcrumb
  // (non-actionable) nodes render read-only; actionable projects open the canvas.
  function renderEnvironment() {
    var box = $('envBody');
    box.innerHTML = '<div class="hint">Loading the environment…</div>';
    api('/web/graph?tier=landscape&level=1').then(function (r) {
      if (r.status === 401) throw new Error('Session expired — sign in again.');
      if (!r.ok) throw new Error('environment ' + r.status);
      return r.json();
    }).then(function (g) {
      var nodes = (g.nodes || []).filter(function (n) { return n.kind === 'unit' || n.kind === 'project'; });
      if (!nodes.length) { box.innerHTML = '<div class="hint">No organization units or projects in your scope yet.</div>'; return; }
      var byParent = {};
      var byId = {};
      nodes.forEach(function (n) { byId[n.id] = n; });
      nodes.forEach(function (n) {
        // Treat a parent that is not itself in the visible set as a root (the
        // breadcrumb chain always reaches a shown ancestor or the top).
        var key = (n.parentId && byId[n.parentId]) ? n.parentId : '__root__';
        (byParent[key] = byParent[key] || []).push(n);
      });
      function sortNodes(a, b) { return (a.kind + (a.label || a.id)).localeCompare(b.kind + (b.label || b.id)); }
      function renderLevel(parentKey) {
        var kids = (byParent[parentKey] || []).slice().sort(sortNodes);
        if (!kids.length) return '';
        var out = '<ul class="envtree">';
        kids.forEach(function (n) {
          var hasKids = !!(byParent[n.id] && byParent[n.id].length);
          var act = n.actionable ? '' : ' breadcrumb';
          var icon = n.kind === 'unit' ? '▸' : '●';
          var badge = n.kind === 'project'
            ? '<span class="pill ' + (n.status === 'active' ? 'ok' : 'warn') + '">' + esc(n.status || 'project') + '</span>'
            : '<span class="envkind">unit</span>';
          out += '<li class="envnode' + act + '" data-id="' + esc(n.id) + '" data-kind="' + esc(n.kind) + '"' + (n.kind === 'project' ? ' data-open="' + esc(n.projectId || n.id) + '"' : '') + '>'
            + '<div class="envrow">'
            + '<span class="envtwist"' + (hasKids ? ' data-tw="1"' : '') + '>' + (hasKids ? '▾' : '') + '</span>'
            + '<span class="envicon">' + icon + '</span>'
            + '<span class="envlabel">' + esc(n.label || n.id) + '</span>'
            + badge
            + (n.actionable ? '' : ' <span class="hint" style="font-size:11px">(read-only)</span>')
            + '</div>';
          if (hasKids) out += '<div class="envkids">' + renderLevel(n.id) + '</div>';
          out += '</li>';
        });
        return out + '</ul>';
      }
      box.innerHTML = '<h2 style="margin:0 0 4px">Environment</h2>'
        + '<p style="color:var(--dim);margin:0 0 12px;font-size:12.5px">Everything you can see, from the root down. Click a project to open its canvas. Collapse a unit with its ▾.</p>'
        + renderLevel('__root__');
      // Expand/collapse.
      Array.prototype.forEach.call(box.querySelectorAll('[data-tw]'), function (tw) {
        tw.addEventListener('click', function (ev) {
          ev.stopPropagation();
          var li = tw.parentNode.parentNode;
          var kids = li.querySelector('.envkids');
          if (!kids) return;
          var collapsed = kids.style.display === 'none';
          kids.style.display = collapsed ? '' : 'none';
          tw.textContent = collapsed ? '▾' : '▸';
        });
      });
      // Open a project's canvas.
      Array.prototype.forEach.call(box.querySelectorAll('[data-open]'), function (li) {
        li.querySelector('.envlabel').addEventListener('click', function () {
          var pid = li.getAttribute('data-open');
          selectedProjectId = pid;
          var sel = $('projSel'); if (sel) { sel.value = pid; }
          setView('canvas');
          loadCanvas();
        });
      });
    }).catch(function (e) { box.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
  }

  // ---- embedded canvas ----------------------------------------------------
  function loadCanvas() {
    if (!selectedProjectId) { $('cv').hidden = true; $('empty').hidden = false; return; }
    $('empty').hidden = true; $('cv').hidden = false;
    $('cv').src = '/web/canvas?projectId=' + encodeURIComponent(selectedProjectId);
  }

  // ---- specs view (authoring over /mcp) -----------------------------------
  var selectedSpec = null; // { kind, id }
  function loadSpecList() {
    $('specsProj').textContent = selectedProjectId || 'no project';
    var list = $('specList'); list.innerHTML = '<li class="hint">Loading…</li>';
    if (!selectedProjectId) { list.innerHTML = '<li class="hint">No project selected.</li>'; return; }
    // The live project graph is the component index — list subsystems + components.
    api('/web/graph?tier=project&projectId=' + encodeURIComponent(selectedProjectId) + '&level=3')
      .then(function (r) { if (!r.ok) throw new Error('graph ' + r.status); return r.json(); })
      .then(function (g) {
        var nodes = (g.nodes || []).filter(function (n) { return n.kind === 'component' || n.kind === 'subsystem'; });
        nodes.sort(function (a, b) { return (a.kind + a.label).localeCompare(b.kind + b.label); });
        if (!nodes.length) { list.innerHTML = '<li class="hint">No components yet.</li>'; return; }
        list.innerHTML = '';
        nodes.forEach(function (n) {
          var li = document.createElement('li');
          li.innerHTML = '<span class="kind">' + esc(n.kind) + '</span><span>' + esc(n.label || n.id) + '</span>'
            + (n.issueCount ? ' <span class="pill bad" title="validation errors and warnings">' + n.issueCount + '</span>' : '')
            + (n.noticeCount ? ' <span class="pill" title="validation notices">' + n.noticeCount + '</span>' : '');
          li.addEventListener('click', function () {
            Array.prototype.forEach.call(list.children, function (x) { x.classList.remove('sel'); });
            li.classList.add('sel');
            selectSpec(n.kind === 'subsystem' ? 'subsystem' : 'component', n.id);
          });
          list.appendChild(li);
        });
      })
      .catch(function (e) { list.innerHTML = '<li class="hint bad">' + esc(e.message) + '</li>'; });
  }
  function selectSpec(kind, id) {
    selectedSpec = { kind: kind, id: id };
    var insp = $('insp'); insp.innerHTML = '<div class="hint">Loading ' + esc(id) + '…</div>';
    mcp('sdd_get_spec', { kind: kind, id: id }).then(function (spec) {
      // Write authority is enforced per request by permission rules server-side; a
      // save from a read-only principal is refused with a clear error. Scope-
      // aware read-only chrome returns with the roles/assignments UI.
      var canWrite = true;
      var desc = (spec && spec.description) || '';
      insp.innerHTML =
        '<h2>' + esc((spec && spec.name) || id) + '</h2>'
        + '<p class="meta">' + esc(kind) + ' · ' + esc(id) + (spec && spec.componentType ? ' · ' + esc(spec.componentType) : '') + '</p>'
        + '<label>Description</label>'
        + '<textarea id="fDesc"' + (canWrite ? '' : ' disabled') + '>' + esc(desc) + '</textarea>'
        + '<div class="rowbtns">'
        + (canWrite ? '<button class="btn-primary" style="width:auto" id="fSave">Save</button>' : '<span class="ro">read-only — your grants cannot author</span>')
        + '<span class="msg" id="fMsg"></span></div>'
        + '<label>Full specification</label>'
        + '<div class="json">' + esc(JSON.stringify(spec, null, 2)) + '</div>';
      if (canWrite) $('fSave').addEventListener('click', saveSpec);
    }).catch(function (e) { insp.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
  }
  function saveSpec() {
    if (!selectedSpec) return;
    var msg = $('fMsg'); msg.className = 'msg'; msg.textContent = 'Saving…';
    mcp('sdd_update_spec', { kind: selectedSpec.kind, id: selectedSpec.id, delta: { description: $('fDesc').value } })
      .then(function () { msg.className = 'msg ok'; msg.textContent = 'Saved.'; loadSpecList(); })
      .catch(function (e) { msg.className = 'msg bad'; msg.textContent = e.message; });
  }
  $('btnValidate').addEventListener('click', function () {
    var insp = $('insp'); insp.innerHTML = '<div class="hint">Validating…</div>';
    mcp('sdd_validate_tree', {}).then(function (res) {
      // sdd_validate_tree answers with three lists — errors, warnings, notices;
      // this view used to read an "issues" list the tool never sends, so it
      // reported every tree clean.
      var issues = (res && res.issues) || [].concat((res && res.errors) || [], (res && res.warnings) || [], (res && res.notices) || []);
      var errs = issues.filter(function (i) { return i.severity === 'error'; }).length;
      var notes = issues.filter(function (i) { return i.severity === 'notice'; }).length;
      var warns = issues.length - errs - notes;
      var html = '<h2>Validation</h2><p class="meta">' + (issues.length ? (errs + ' error(s), ' + warns + ' warning(s), ' + notes + ' notice(s)') : 'clean — no findings') + '</p>';
      if (issues.length) {
        html += '<table class="grid"><thead><tr><th>Severity</th><th>Code</th><th>Spec</th><th>Message</th></tr></thead><tbody>';
        issues.slice(0, 200).forEach(function (i) {
          var cls = i.severity === 'error' ? 'bad' : i.severity === 'notice' ? '' : 'warn';
          html += '<tr><td><span class="pill ' + cls + '">' + esc(i.severity) + '</span></td><td>' + esc(i.code) + '</td><td>' + esc(i.specId || '') + '</td><td>' + esc(i.message) + '</td></tr>';
        });
        html += '</tbody></table>';
      }
      insp.innerHTML = html;
    }).catch(function (e) { insp.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
  });

  // ---- admin view (control-plane pages) -----------------------------------
  var ADMIN_PANELS = ['approvals', 'users', 'roles', 'permissions', 'providers', 'org', 'packs', 'policy', 'audit', 'backups', 'exposure', 'landscape', 'health'];
  var currentPanel = 'approvals';
  Array.prototype.forEach.call($('adminSubtabs').children, function (b) {
    b.addEventListener('click', function () {
      currentPanel = b.getAttribute('data-panel');
      Array.prototype.forEach.call($('adminSubtabs').children, function (x) { x.classList.toggle('active', x === b); });
      ADMIN_PANELS.forEach(function (p) { $('ap-' + p).classList.toggle('active', p === currentPanel); });
      loadAdminPanel(currentPanel);
    });
  });
  function adminGet(path) {
    return api('/web/admin/' + path).then(function (r) {
      if (r.status === 403) throw new Error('Your grants do not cover this control-plane view.');
      if (!r.ok) throw new Error(path + ' ' + r.status);
      return r.json();
    });
  }
  function loadAdminPanel(panel) {
    var el = $('ap-' + panel); if (!el) return;
    el.innerHTML = '<div class="hint">Loading…</div>';
    if (panel === 'approvals') {
      adminGet('approvals').then(function (d) {
        var rows = d.requests || [];
        if (!rows.length) { el.innerHTML = '<div class="hint">No pending approval requests in your scope.</div>'; return; }
        var html = '<table class="grid"><thead><tr><th>Kind</th><th>Project</th><th>Requested by</th><th>Summary</th><th></th></tr></thead><tbody>';
        rows.forEach(function (r) {
          html += '<tr><td>' + esc(r.kind) + '</td><td>' + esc(r.projectId || '—') + '</td><td>' + esc(r.requestedBy && r.requestedBy.userId) + '</td><td>' + esc(r.summary || '') + '</td>'
            + '<td style="white-space:nowrap"><button class="mini" data-approve="' + esc(r.id) + '">Approve</button> <button class="mini danger" data-reject="' + esc(r.id) + '">Reject</button></td></tr>';
        });
        html += '</tbody></table>';
        el.innerHTML = html;
        Array.prototype.forEach.call(el.querySelectorAll('[data-approve]'), function (b) { b.addEventListener('click', function () { decide(b.getAttribute('data-approve'), true); }); });
        Array.prototype.forEach.call(el.querySelectorAll('[data-reject]'), function (b) { b.addEventListener('click', function () { decide(b.getAttribute('data-reject'), false); }); });
      }).catch(function (e) { el.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
    } else if (panel === 'users') {
      renderUsersPanel(el);
    } else if (panel === 'roles') {
      renderRolesPanel(el);
    } else if (panel === 'permissions') {
      renderPermissionsPanel(el);
    } else if (panel === 'providers') {
      renderProvidersPanel(el);
    } else if (panel === 'org') {
      renderOrgPanel(el);
    } else if (panel === 'packs') {
      renderPacksPanel(el);
    } else if (panel === 'policy') {
      renderPolicyPanel(el);
    } else if (panel === 'audit') {
      renderAuditPanel(el);
    } else if (panel === 'backups') {
      renderBackupsPanel(el);
    } else if (panel === 'exposure') {
      renderExposurePanel(el);
    } else if (panel === 'landscape') {
      adminGet('landscape').then(function (g) {
        var units = (g.nodes || []).filter(function (n) { return n.nodeKind === 'orgUnit'; });
        var projs = (g.nodes || []).filter(function (n) { return n.nodeKind === 'project'; });
        var html = '<div class="cards"><div class="stat"><div class="k">Org units</div><div class="v">' + units.length + '</div></div>'
          + '<div class="stat"><div class="k">Projects</div><div class="v">' + projs.length + '</div></div>'
          + '<div class="stat"><div class="k">Relations</div><div class="v">' + ((g.edges || []).length) + '</div></div></div>';
        html += '<table class="grid"><thead><tr><th>Node</th><th>Kind</th><th>Status</th></tr></thead><tbody>';
        (g.nodes || []).forEach(function (n) { html += '<tr><td>' + esc(n.label || n.id) + '</td><td>' + esc(n.nodeKind) + '</td><td>' + esc(n.status || '—') + '</td></tr>'; });
        el.innerHTML = html + '</tbody></table>';
      }).catch(function (e) { el.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
    } else if (panel === 'health') {
      adminGet('health').then(function (h) {
        var st = h.status === 'ok' ? 'ok' : (h.status === 'degraded' ? 'warn' : 'bad');
        var html = '<div class="cards"><div class="stat"><div class="k">Instance status</div><div class="v"><span class="pill ' + st + '">' + esc(h.status) + '</span></div></div></div>';
        html += '<table class="grid"><thead><tr><th>Check</th><th>Status</th><th>Detail</th></tr></thead><tbody>';
        (h.checks || []).forEach(function (c) {
          var cs = c.status === 'pass' ? 'ok' : (c.status === 'warn' ? 'warn' : 'bad');
          html += '<tr><td>' + esc(c.id) + '</td><td><span class="pill ' + cs + '">' + esc(c.status) + '</span></td><td>' + esc(c.message) + '</td></tr>';
        });
        el.innerHTML = html + '</tbody></table>';
      }).catch(function (e) { el.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
    }
  }
  function decide(requestId, approved) {
    api('/web/admin/approvals/decide', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: requestId, approved: approved }),
    }).then(function (r) {
      if (!r.ok) return r.json().then(function (j) { throw new Error((j && j.error) || ('decide ' + r.status)); });
      loadAdminPanel('approvals');
    }).catch(function (e) { alert(e.message); });
  }

  // ---- controls -----------------------------------------------------------
  $('projSel').addEventListener('change', function () {
    selectedProjectId = $('projSel').value;
    loadCanvas();
    if (currentView === 'specs') loadSpecList();
  });

  // account menu (sign out this device / everywhere)
  $('acctBtn').addEventListener('click', function (e) { e.stopPropagation(); $('acctDd').classList.toggle('open'); });
  document.addEventListener('click', function () { $('acctDd').classList.remove('open'); });
  $('signout').addEventListener('click', function () { doLogout('/web/logout'); });
  $('signoutAll').addEventListener('click', function () { doLogout('/web/logout-all'); });
  // "Connect an agent" is self-service for ANY signed-in user (not gated on admin).
  $('connectAgent').addEventListener('click', function () { $('acctDd').classList.remove('open'); setView('connect'); });
  function doLogout(path) { api(path, { method: 'POST' }).then(function () { location.reload(); }).catch(function () { location.reload(); }); }

  // ========================================================================
  // Admin management panels (Users / Identity Providers / Organization) and the
  // agent-token self-service page. Everything renders with string concatenation
  // (this script is embedded in an outer template literal — no backticks / no
  // dollar-brace / no backslash escapes) and POSTs through postJson so the
  // X-Wairon-Web CSRF header rides every mutation. Admin panels render only for
  // ctx.isAdmin; "Connect an agent" renders for any signed-in user.
  // ========================================================================

  function postJson(path, obj) {
    return api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(obj || {}) });
  }
  // POST + resolve to parsed JSON, throwing the server's error text on a non-2xx.
  function postAndParse(path, obj) {
    return postJson(path, obj).then(function (r) {
      if (r.ok) return r.json().catch(function () { return {}; });
      return r.text().then(function (t) {
        var m = t;
        try { var j = JSON.parse(t); if (j && j.error) m = j.error; } catch (e) {}
        throw new Error(m || (path + ' ' + r.status));
      });
    });
  }
  function commaList(s) {
    return String(s == null ? '' : s).split(',').map(function (x) { return x.trim(); }).filter(Boolean);
  }
  function opt(value, label, selected) {
    return '<option value="' + esc(value) + '"' + (selected ? ' selected' : '') + '>' + esc(label) + '</option>';
  }
  function fcol(label, control, wide) {
    return '<div class="fcol' + (wide ? ' wide' : '') + '"><label>' + esc(label) + '</label>' + control + '</div>';
  }

  // ---- Users (admin) ------------------------------------------------------
  function renderUsersPanel(el) {
    el.innerHTML = '<div class="hint">Loading…</div>';
    adminGet('users').then(function (d) {
      var users = d.users || [];
      var html = '<div class="toolbar"><button class="mini" id="uNew">New user</button></div><div id="uForm"></div>';
      if (!users.length) html += '<div class="hint">No users in your scope yet.</div>';
      else {
        html += '<table class="grid"><thead><tr><th>User</th><th>Status</th><th>Unit</th><th>Roles</th><th></th></tr></thead><tbody>';
        users.forEach(function (u, i) {
          var st = u.noRecord || u.status !== 'active' ? 'warn' : 'ok';
          // Permissions live in role bindings + the assignment grid — the record
          // carries no grants. (A dedicated roles/assignments editor is the next
          // UI phase; bindings are shown read-only here.)
          var roles = (u.roleBindings || []).map(function (b) {
            return esc(b.roleId) + (b.scopeId ? '@' + esc(b.scopeId) : '');
          }).join(', ');
          // Prefer a human name, then email, then the opaque subject id.
          var who = esc(u.displayName || u.email || (u.subject && u.subject.userId) || '')
            + (u.email && u.displayName ? ' <span class="hint">' + esc(u.email) + '</span>' : '');
          html += '<tr><td>' + who + '</td>'
            + '<td><span class="pill ' + st + '">' + (u.noRecord ? 'no user record' : esc(u.status)) + '</span></td>'
            + '<td>' + esc(u.unitId || '—') + '</td>'
            + '<td>' + (roles || '<span class="hint">none</span>') + '</td>'
            + (u.noRecord
              ? '<td><span class="hint">holds grants, no record</span></td></tr>'
              : '<td style="white-space:nowrap"><button class="mini" data-edit="' + i + '">Edit</button> '
                + '<button class="mini" data-setstatus="' + i + '">Status</button></td></tr>');
        });
        html += '</tbody></table>';
      }
      el.innerHTML = html;
      $('uNew').addEventListener('click', function () { userForm(el, null); });
      Array.prototype.forEach.call(el.querySelectorAll('[data-edit]'), function (b) {
        b.addEventListener('click', function () { userForm(el, users[+b.getAttribute('data-edit')]); });
      });
      Array.prototype.forEach.call(el.querySelectorAll('[data-setstatus]'), function (b) {
        b.addEventListener('click', function () { statusForm(el, users[+b.getAttribute('data-setstatus')]); });
      });
    }).catch(function (e) { el.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
  }
  function userForm(el, user) {
    var box = $('uForm'); var creating = !user; var subj = (user && user.subject) || {};
    var statusSel = opt('active', 'active', (user ? user.status : 'active') === 'active')
      + opt('inactive', 'inactive', !!user && user.status === 'inactive');
    var kindSel = opt('human', 'human', (subj.kind || 'human') === 'human') + opt('service', 'service', subj.kind === 'service');
    var html = '<div class="formcard"><h3>' + (creating ? 'New user' : 'Edit user') + '</h3>';
    html += '<div class="frow">'
      + fcol('User record ID', '<input id="uId" value="' + esc(user ? user.id : '') + '"' + (creating ? '' : ' readonly') + ' placeholder="e.g. sso:provider:subject" />')
      + fcol('Status', '<select id="uStatus">' + statusSel + '</select>')
      + '</div>';
    html += '<div class="frow">'
      + fcol('Subject user id', '<input id="uSubId" value="' + esc(subj.userId || (user ? user.id : '')) + '" placeholder="identity subject id" />')
      + fcol('Issuer', '<input id="uSubIss" value="' + esc(subj.issuer || 'local') + '" />')
      + '</div>';
    html += '<div class="frow">'
      + fcol('Kind', '<select id="uSubKind">' + kindSel + '</select>')
      + fcol('External subject', '<input id="uSubExt" value="' + esc(subj.externalSubject || '') + '" placeholder="optional" />')
      + fcol('Home unit id', '<input id="uUnit" value="' + esc(user && user.unitId ? user.unitId : '') + '" placeholder="optional org unit id" />')
      + '</div>';
    html += '<div class="rowbtns"><button class="btn-primary" style="width:auto" id="uSave">' + (creating ? 'Create user' : 'Save') + '</button> <button class="mini" id="uCancel">Cancel</button> <span class="msg" id="uMsg"></span></div></div>';
    box.innerHTML = html;
    $('uCancel').addEventListener('click', function () { box.innerHTML = ''; });
    $('uSave').addEventListener('click', function () {
      var msg = $('uMsg'); msg.className = 'msg'; msg.textContent = 'Saving…';
      var subject = { userId: $('uSubId').value.trim(), kind: $('uSubKind').value, issuer: $('uSubIss').value.trim() || 'local' };
      var ext = $('uSubExt').value.trim(); if (ext) subject.externalSubject = ext;
      var rec = {
        id: $('uId').value.trim() || subject.userId,
        subject: subject,
        status: $('uStatus').value,
        roleBindings: (user && user.roleBindings) || [],
        createdAt: (user && user.createdAt) || new Date().toISOString(),
      };
      var unit = $('uUnit').value.trim(); if (unit) rec.unitId = unit;
      postAndParse('/web/admin/users', rec).then(function () { renderUsersPanel(el); })
        .catch(function (e) { msg.className = 'msg bad'; msg.textContent = e.message; });
    });
  }
  function statusForm(el, user) {
    var box = $('uForm');
    var sel = opt('active', 'active', user.status === 'active') + opt('inactive', 'inactive', user.status === 'inactive');
    var html = '<div class="formcard"><h3>Set status — ' + esc(user.subject && user.subject.userId) + '</h3>';
    html += '<div class="frow">' + fcol('Status', '<select id="sStatus">' + sel + '</select>') + '</div>';
    html += '<div class="note">Making a user inactive revokes all of their MCP tokens and web sessions.</div>';
    html += '<div class="rowbtns"><button class="btn-primary" style="width:auto" id="sSave">Apply</button> <button class="mini" id="sCancel">Cancel</button> <span class="msg" id="sMsg"></span></div></div>';
    box.innerHTML = html;
    $('sCancel').addEventListener('click', function () { box.innerHTML = ''; });
    $('sSave').addEventListener('click', function () {
      var msg = $('sMsg'); msg.className = 'msg'; msg.textContent = 'Saving…';
      postAndParse('/web/admin/users/status', { userId: user.id, status: $('sStatus').value })
        .then(function () { renderUsersPanel(el); })
        .catch(function (e) { msg.className = 'msg bad'; msg.textContent = e.message; });
    });
  }
  // ---- Identity Providers / SSO (admin) -----------------------------------
  function renderProvidersPanel(el, notes) {
    el.innerHTML = '<div class="hint">Loading…</div>';
    adminGet('providers').then(function (d) {
      var listings = d.providers || [];
      var provs = listings.map(function (l) { return l.provider; });
      var html = '<div class="toolbar"><button class="mini" id="pNew">Add identity provider</button></div><div id="pForm"></div>';
      (notes || []).forEach(function (n) { html += '<div class="hint bad">' + esc(n) + '</div>'; });
      if (!provs.length) html += '<div class="hint">No identity providers configured.</div>';
      else {
        html += '<table class="grid"><thead><tr><th>ID</th><th>Issuer</th><th>Enabled</th><th>Setup</th><th></th></tr></thead><tbody>';
        provs.forEach(function (p, i) {
          var problem = listings[i].setupProblem;
          html += '<tr><td>' + esc(p.id) + '</td><td>' + esc(p.issuerUrl || '—') + '</td>'
            + '<td><span class="pill ' + (p.enabled ? 'ok' : 'warn') + '">' + (p.enabled ? 'enabled' : 'disabled') + '</span></td>'
            + '<td>' + (problem ? '<span class="pill warn" title="' + esc(problem) + '">not set up</span> <span class="hint bad">' + esc(problem) + '</span>' : '<span class="pill ok">ready</span>') + '</td>'
            + '<td style="white-space:nowrap"><button class="mini" data-edit="' + i + '">Edit</button> <button class="mini danger" data-del="' + esc(p.id) + '">Remove</button></td></tr>';
        });
        html += '</tbody></table>';
      }
      el.innerHTML = html;
      $('pNew').addEventListener('click', function () { providerForm(el, null); });
      Array.prototype.forEach.call(el.querySelectorAll('[data-edit]'), function (b) {
        b.addEventListener('click', function () { providerForm(el, provs[+b.getAttribute('data-edit')]); });
      });
      Array.prototype.forEach.call(el.querySelectorAll('[data-del]'), function (b) {
        b.addEventListener('click', function () {
          if (!confirm('Remove identity provider "' + b.getAttribute('data-del') + '"?')) return;
          postAndParse('/web/admin/providers/remove', { id: b.getAttribute('data-del') })
            .then(function () { renderProvidersPanel(el); }).catch(function (e) { alert(e.message); });
        });
      });
    }).catch(function (e) { el.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
  }
  function providerForm(el, p) {
    var box = $('pForm'); p = p || {}; var creating = !p.id;
    var html = '<div class="formcard"><h3>' + (creating ? 'Add identity provider' : 'Edit ' + esc(p.id)) + '</h3>';
    html += '<div class="frow">'
      + fcol('Provider ID', '<input id="pId" value="' + esc(p.id || '') + '"' + (creating ? '' : ' readonly') + ' placeholder="e.g. corp-keycloak" />')
      + fcol('Display name', '<input id="pDisplay" value="' + esc(p.displayName || '') + '" placeholder="login-button label — defaults to the ID" />')
      + fcol('Enabled', '<div class="cbrow"><input type="checkbox" id="pEnabled"' + (p.enabled === false ? '' : ' checked') + ' /> <span>sign-in allowed</span></div>')
      + '</div>';
    html += '<div class="frow">' + fcol('Issuer URL', '<input id="pIssuer" value="' + esc(p.issuerUrl || '') + '" placeholder="your provider issuer / realm base URL" />', true) + '</div>';
    html += '<div class="frow">'
      + fcol('Client ID', '<input id="pClient" value="' + esc(p.clientId || '') + '" />')
      + fcol('Client secret ref', '<input id="pSecretRef" list="secretRefsList" value="' + esc(p.clientSecretRef || '') + '" placeholder="pick an existing ref or type a new name" /><datalist id="secretRefsList"></datalist>')
      + '</div>';
    html += '<div class="frow">'
      + fcol('Allowed email domains', '<input id="pDomains" value="' + esc((p.allowedDomains || []).join(', ')) + '" placeholder="comma-separated, e.g. corp.example" />')
      + fcol('Admin group claims', '<input id="pAdminGroups" value="' + esc((p.adminGroupClaims || []).join(', ')) + '" placeholder="comma-separated group claims" />')
      + '</div>';
    html += '<div class="frow">' + fcol('Allowed redirect URIs', '<input id="pRedirects" value="' + esc((p.allowedRedirectUris || []).join(', ')) + '" placeholder="required — e.g. ' + esc(location.origin + '/web/sso/callback') + '" />', true) + '</div>';
    html += '<details class="adv"><summary>Advanced — split-horizon endpoints (leave blank to auto-discover)</summary>';
    html += '<div class="note">Leave every field blank to resolve endpoints via OIDC discovery from the issuer. Override individually for split-horizon: the token / JWKS / userinfo endpoints may be VPC-internal while the authorize endpoint stays publicly reachable by the browser.</div>';
    html += '<div class="frow">' + fcol('Authorization endpoint (public)', '<input id="pAuthz" value="' + esc(p.authorizationEndpoint || '') + '" placeholder="browser-facing; blank to auto-discover" />', true) + '</div>';
    html += '<div class="frow">'
      + fcol('Token endpoint (may be internal)', '<input id="pToken" value="' + esc(p.tokenEndpoint || '') + '" placeholder="server-facing; blank to auto-discover" />')
      + fcol('JWKS URI (may be internal)', '<input id="pJwks" value="' + esc(p.jwksUri || '') + '" placeholder="server-facing; blank to auto-discover" />')
      + '</div>';
    html += '<div class="frow">' + fcol('Userinfo endpoint (may be internal)', '<input id="pUserinfo" value="' + esc(p.userinfoEndpoint || '') + '" placeholder="server-facing; blank to auto-discover" />', true) + '</div>';
    html += '</details>';
    html += '<div class="rowbtns"><button class="btn-primary" style="width:auto" id="pSave">' + (creating ? 'Add provider' : 'Save') + '</button> <button class="mini" id="pCancel">Cancel</button> <span class="msg" id="pMsg"></span></div></div>';
    box.innerHTML = html;
    // Offer the existing secret ref NAMES (never values) as datalist suggestions.
    api('/web/admin/secrets').then(function (r) { return r.ok ? r.json() : { refs: [] }; }).then(function (d) {
      var dl = $('secretRefsList'); if (!dl) return;
      dl.innerHTML = ((d && d.refs) || []).map(function (k) { return '<option value="' + esc(k) + '">'; }).join('');
    }).catch(function () {});
    $('pCancel').addEventListener('click', function () { box.innerHTML = ''; });
    $('pSave').addEventListener('click', function () {
      var msg = $('pMsg'); msg.className = 'msg'; msg.textContent = 'Saving…';
      var cf = { id: $('pId').value.trim(), enabled: $('pEnabled').checked, updatedAt: new Date().toISOString() };
      if (!cf.id) { msg.className = 'msg bad'; msg.textContent = 'Provider ID is required.'; return; }
      var disp = $('pDisplay').value.trim(); if (disp) cf.displayName = disp;
      var issuer = $('pIssuer').value.trim(); if (issuer) cf.issuerUrl = issuer;
      var client = $('pClient').value.trim(); if (client) cf.clientId = client;
      var sref = $('pSecretRef').value.trim(); if (sref) cf.clientSecretRef = sref;
      var doms = commaList($('pDomains').value); if (doms.length) cf.allowedDomains = doms;
      var ag = commaList($('pAdminGroups').value); if (ag.length) cf.adminGroupClaims = ag;
      var red = commaList($('pRedirects').value); if (red.length) cf.allowedRedirectUris = red;
      var az = $('pAuthz').value.trim(); if (az) cf.authorizationEndpoint = az;
      var tok = $('pToken').value.trim(); if (tok) cf.tokenEndpoint = tok;
      var jw = $('pJwks').value.trim(); if (jw) cf.jwksUri = jw;
      var ui = $('pUserinfo').value.trim(); if (ui) cf.userinfoEndpoint = ui;
      postAndParse('/web/admin/providers', cf).then(function (res) { renderProvidersPanel(el, (res && res.warnings) || []); })
        .catch(function (e) { msg.className = 'msg bad'; msg.textContent = e.message; });
    });
  }

  // ---- Organization units (admin) -----------------------------------------
  function renderOrgPanel(el) {
    el.innerHTML = '<div class="hint">Loading…</div>';
    adminGet('org/units').then(function (d) {
      var units = d.units || [];
      var html = '<div class="toolbar"><button class="mini" id="oNew">New unit</button><button class="mini" id="oPlace">Place a project</button></div><div id="oForm"></div>';
      html += '<p style="color:var(--dim);font-size:12px;margin:6px 0">Units nest into a hierarchy (business entity → department → team). The tree here is your whole organization structure — a unit id is its qualified dot-path (e.g. <code>acme.it.team-a</code>). Assign users a home unit and bind roles per unit on the Permissions tab.</p>';
      if (!units.length) html += '<div class="hint">No organization units yet.</div>';
      else {
        // Order the units as a hierarchy: each child after its parent, indented
        // by its depth in the qualified dot-path.
        var byId = {}; units.forEach(function (u) { byId[u.id] = u; });
        var roots = units.filter(function (u) { return !u.parentId || !byId[u.parentId]; });
        var ordered = [];
        (function walk(list, depth) {
          list.slice().sort(function (a, b) { return (a.name || a.id).localeCompare(b.name || b.id); }).forEach(function (u) {
            ordered.push({ u: u, depth: depth });
            walk(units.filter(function (c) { return c.parentId === u.id; }), depth + 1);
          });
        })(roots, 0);
        html += '<table class="grid"><thead><tr><th>Unit</th><th>ID</th><th>Kind</th><th>Visibility</th><th></th></tr></thead><tbody>';
        ordered.forEach(function (row) {
          var u = row.u;
          var indent = '';
          for (var k = 0; k < row.depth; k++) indent += '<span style="opacity:.35">│&nbsp;</span>';
          var i = units.indexOf(u);
          html += '<tr><td>' + indent + esc(u.name) + '</td><td><code>' + esc(u.id) + '</code></td><td>' + esc(u.kind) + '</td><td>' + esc(u.visibility || 'inherit') + '</td>'
            + '<td style="white-space:nowrap"><button class="mini" data-edit="' + i + '">Edit</button> <button class="mini danger" data-remove="' + i + '">Remove</button></td></tr>';
        });
        html += '</tbody></table>';
      }
      el.innerHTML = html;
      $('oNew').addEventListener('click', function () { orgUnitForm(el, units, null); });
      $('oPlace').addEventListener('click', function () { placementForm(el, units); });
      Array.prototype.forEach.call(el.querySelectorAll('[data-edit]'), function (b) {
        b.addEventListener('click', function () { orgUnitForm(el, units, units[+b.getAttribute('data-edit')]); });
      });
      Array.prototype.forEach.call(el.querySelectorAll('[data-remove]'), function (b) {
        b.addEventListener('click', function () { removeUnitForm(el, units, units[+b.getAttribute('data-remove')]); });
      });
    }).catch(function (e) { el.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
  }
  function orgUnitForm(el, units, u) {
    var box = $('oForm'); var creating = !u; u = u || {};
    // A unit's id is its QUALIFIED dot-path (parent id + '.' + slug); the server
    // computes it from the slug + parent. Slug/parent are immutable after
    // creation (a move is a separate operation), so they are read-only on edit.
    var parentOpts = opt('', '(none — a root/tenant unit)', !u.parentId);
    units.forEach(function (x) { if (x.id !== u.id) parentOpts += opt(x.id, x.name + ' (' + x.id + ')', u.parentId === x.id); });
    var vis = u.visibility || 'inherit';
    var visOpts = opt('inherit', 'inherit', vis === 'inherit') + opt('open', 'open', vis === 'open') + opt('closed', 'closed', vis === 'closed');
    var ro = creating ? '' : ' disabled';
    var html = '<div class="formcard"><h3>' + (creating ? 'New unit' : 'Edit ' + esc(u.name)) + '</h3>';
    html += '<div class="frow">'
      + fcol('Name', '<input id="oName" value="' + esc(u.name || '') + '" placeholder="e.g. SYW Apps" />')
      + fcol('Slug', '<input id="oSlug" value="' + esc(u.slug || '') + '"' + ro + ' placeholder="lowercase, [a-z0-9-], no dots" />')
      + '</div>';
    html += '<div class="frow">'
      + fcol('Kind', '<select id="oKind"' + ro + '>' + ['business_entity', 'department', 'team', 'portfolio', 'group'].map(function (k) { return opt(k, k.replace('_', ' '), (u.kind || 'team') === k); }).join('') + '</select>')
      + fcol('Parent unit', '<select id="oParent"' + ro + '>' + parentOpts + '</select>')
      + fcol('Visibility', '<select id="oVis">' + visOpts + '</select>')
      + '</div>';
    if (!creating) html += '<p class="hint" style="font-size:11px">Slug, kind, and parent are fixed after creation. Only the name and visibility can be edited here.</p>';
    html += '<div class="rowbtns"><button class="btn-primary" style="width:auto" id="oSave">' + (creating ? 'Create unit' : 'Save') + '</button> <button class="mini" id="oCancel">Cancel</button> <span class="msg" id="oMsg"></span></div></div>';
    box.innerHTML = html;
    $('oCancel').addEventListener('click', function () { box.innerHTML = ''; });
    $('oSave').addEventListener('click', function () {
      var msg = $('oMsg'); msg.className = 'msg'; msg.textContent = 'Saving…';
      // On EDIT the server preserves the id/slug/parent (metadata-only update),
      // so we send the existing id; on CREATE we send the slug + parent and the
      // server computes the qualified id.
      var rec = {
        id: creating ? '' : u.id,
        slug: creating ? $('oSlug').value.trim() : u.slug,
        name: $('oName').value.trim(),
        kind: creating ? $('oKind').value : u.kind,
        status: u.status || 'active',
        createdAt: u.createdAt || '',
        createdBy: u.createdBy || (ctx && ctx.subject) || { userId: '', kind: 'human', issuer: 'local' },
      };
      if (creating) { var par = $('oParent').value; if (par) rec.parentId = par; }
      else if (u.parentId) rec.parentId = u.parentId;
      var v = $('oVis').value; if (v) rec.visibility = v;
      postAndParse('/web/admin/org/units', rec).then(function () { renderOrgPanel(el); })
        .catch(function (e) { msg.className = 'msg bad'; msg.textContent = e.message; });
    });
  }
  function removeUnitForm(el, units, u) {
    var box = $('oForm');
    var others = units.filter(function (x) { return x.id !== u.id; });
    var targetOpts = others.map(function (x) { return opt(x.id, x.name + ' (' + x.id + ')', false); }).join('');
    var html = '<div class="formcard"><h3>Remove ' + esc(u.name) + '</h3>';
    html += '<p class="hint" style="font-size:12px">A unit is never silently deleted — choose what happens to its child units and placed projects.</p>';
    html += '<div class="frow">' + fcol('Disposition', '<select id="rmKind">'
      + opt('absorb', 'absorb — move content into the parent', true)
      + opt('migrate', 'migrate — move content into another unit', false)
      + opt('alternative', 'alternative — rename (new sibling, move content in)', false)
      + opt('cascade', 'cascade — DELETE this unit and its whole subtree', false)
      + '</select>') + '</div>';
    html += '<div class="frow" id="rmMigrate" style="display:none">' + fcol('Target unit', '<select id="rmTarget">' + targetOpts + '</select>') + '</div>';
    html += '<div class="frow" id="rmAlt" style="display:none">' + fcol('New slug', '<input id="rmSlug" placeholder="lowercase-slug" />') + fcol('New name', '<input id="rmName" placeholder="optional" />') + '</div>';
    html += '<div class="rowbtns"><button class="btn-primary danger" style="width:auto" id="rmGo">Remove unit</button> <button class="mini" id="rmCancel">Cancel</button> <span class="msg" id="rmMsg"></span></div></div>';
    box.innerHTML = html;
    function tog() {
      $('rmMigrate').style.display = $('rmKind').value === 'migrate' ? '' : 'none';
      $('rmAlt').style.display = $('rmKind').value === 'alternative' ? '' : 'none';
    }
    $('rmKind').addEventListener('change', tog); tog();
    $('rmCancel').addEventListener('click', function () { box.innerHTML = ''; });
    $('rmGo').addEventListener('click', function () {
      var msg = $('rmMsg'); msg.className = 'msg'; msg.textContent = 'Removing…';
      var disp = { kind: $('rmKind').value };
      if (disp.kind === 'migrate') disp.targetUnitId = $('rmTarget').value;
      if (disp.kind === 'alternative') { disp.newSlug = $('rmSlug').value.trim(); var nm = $('rmName').value.trim(); if (nm) disp.newName = nm; }
      postAndParse('/web/admin/org/units/remove', { unitId: u.id, disposition: disp }).then(function () { renderOrgPanel(el); })
        .catch(function (e) { msg.className = 'msg bad'; msg.textContent = e.message; });
    });
  }
  function placementForm(el, units) {
    var box = $('oForm');
    // The project ids come from the already-populated selector (fed by
    // /web/projects, the permission-rules-filtered listing).
    var pids = Array.prototype.map.call($('projSel').options, function (o) { return o.value; });
    var projCtl = pids.length ? '<select id="plProj">' + pids.map(function (pid) { return opt(pid, pid, false); }).join('') + '</select>' : '<input id="plProj" placeholder="projectId" />';
    var unitOpts = units.map(function (u) { return opt(u.id, u.name + ' (' + u.id + ')', false); }).join('');
    var html = '<div class="formcard"><h3>Place a project into a unit</h3>';
    html += '<div class="frow">' + fcol('Project', projCtl) + fcol('Unit', '<select id="plUnit">' + unitOpts + '</select>') + '</div>';
    html += '<div class="rowbtns"><button class="btn-primary" style="width:auto" id="plSave">Place</button> <button class="mini" id="plCancel">Cancel</button> <span class="msg" id="plMsg"></span></div></div>';
    box.innerHTML = html;
    $('plCancel').addEventListener('click', function () { box.innerHTML = ''; });
    $('plSave').addEventListener('click', function () {
      var msg = $('plMsg'); msg.className = 'msg'; msg.textContent = 'Placing…';
      postAndParse('/web/admin/org/placements', { projectId: $('plProj').value.trim(), unitId: $('plUnit').value })
        .then(function () { msg.className = 'msg ok'; msg.textContent = 'Placed.'; renderOrgPanel(el); })
        .catch(function (e) { msg.className = 'msg bad'; msg.textContent = e.message; });
    });
  }

  // ---- Roles (admin) ------------------------------------------------------
  // The permission model's role templates. Built-in reserved roles (e.g.
  // sso-admin) are intrinsic — the server refuses to create/edit/delete them, so
  // only admin-defined roles are listed here.
  var CAPS = ['project:read', 'project:create', 'project:write', 'project:admin', 'approval:decide'];
  var VALUES = ['yes', 'approval', 'no', 'inherit'];
  function renderRolesPanel(el) {
    el.innerHTML = '<div class="hint">Loading…</div>';
    adminGet('roles').then(function (d) {
      var roles = d.roles || [];
      var html = '<div class="toolbar"><button class="mini" id="rNew">New role</button></div><div id="rForm"></div>';
      if (!roles.length) html += '<div class="hint">No admin-defined roles yet. Built-in roles (like sso-admin) are intrinsic and not listed.</div>';
      else {
        html += '<table class="grid"><thead><tr><th>Role</th><th>ID</th><th>Permissions</th><th></th></tr></thead><tbody>';
        roles.forEach(function (r, i) {
          var perms = (r.permissions || []).map(function (p) { return esc(p.capability) + '=' + esc(p.value); }).join(', ');
          html += '<tr><td>' + esc(r.name || r.id) + '</td><td>' + esc(r.id) + '</td><td>' + perms + '</td>'
            + '<td style="white-space:nowrap"><button class="mini" data-edit="' + i + '">Edit</button> <button class="mini danger" data-del="' + esc(r.id) + '">Delete</button></td></tr>';
        });
        html += '</tbody></table>';
      }
      el.innerHTML = html;
      $('rNew').addEventListener('click', function () { roleForm(el, null); });
      Array.prototype.forEach.call(el.querySelectorAll('[data-edit]'), function (b) {
        b.addEventListener('click', function () { roleForm(el, roles[+b.getAttribute('data-edit')]); });
      });
      Array.prototype.forEach.call(el.querySelectorAll('[data-del]'), function (b) {
        b.addEventListener('click', function () {
          if (!confirm('Delete role "' + b.getAttribute('data-del') + '"? Bindings to it become inert.')) return;
          postAndParse('/web/admin/roles/remove', { id: b.getAttribute('data-del') }).then(function () { renderRolesPanel(el); })
            .catch(function (e) { alert(e.message); });
        });
      });
    }).catch(function (e) { el.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
  }
  function roleForm(el, r) {
    var box = $('rForm'); var creating = !r; r = r || {};
    var permByCap = {};
    (r.permissions || []).forEach(function (p) { permByCap[p.capability] = p.value; });
    var html = '<div class="formcard"><h3>' + (creating ? 'New role' : 'Edit ' + esc(r.name || r.id)) + '</h3>';
    html += '<div class="frow">'
      + fcol('Role ID', '<input id="rId" value="' + esc(r.id || '') + '"' + (creating ? '' : ' readonly') + ' placeholder="lowercase-slug" />')
      + fcol('Name', '<input id="rName" value="' + esc(r.name || '') + '" />')
      + '</div>';
    html += '<p style="color:var(--dim);font-size:12px;margin:6px 0">Roles GRANT only (yes / approval); a role never denies, so no / inherit is non-deciding. Leave a capability at "(none)" to omit it.</p>';
    html += '<table class="grid"><thead><tr><th>Capability</th><th>Value</th></tr></thead><tbody>';
    CAPS.forEach(function (cap) {
      var cur = permByCap[cap];
      var sel = '<select data-cap="' + esc(cap) + '">' + opt('', '(none)', !cur)
        + ['yes', 'approval', 'inherit'].map(function (v) { return opt(v, v, cur === v); }).join('') + '</select>';
      html += '<tr><td>' + esc(cap) + '</td><td>' + sel + '</td></tr>';
    });
    html += '</tbody></table>';
    html += '<div class="rowbtns"><button class="btn-primary" style="width:auto" id="rSave">' + (creating ? 'Create role' : 'Save') + '</button> <button class="mini" id="rCancel">Cancel</button> <span class="msg" id="rMsg"></span></div></div>';
    box.innerHTML = html;
    $('rCancel').addEventListener('click', function () { box.innerHTML = ''; });
    $('rSave').addEventListener('click', function () {
      var msg = $('rMsg'); msg.className = 'msg'; msg.textContent = 'Saving…';
      var perms = [];
      Array.prototype.forEach.call(box.querySelectorAll('[data-cap]'), function (s) {
        if (s.value) perms.push({ capability: s.getAttribute('data-cap'), value: s.value });
      });
      var rec = { id: $('rId').value.trim(), name: $('rName').value.trim() || $('rId').value.trim(), permissions: perms, createdAt: r.createdAt || '' };
      var path = creating ? '/web/admin/roles' : '/web/admin/roles/update';
      postAndParse(path, rec).then(function () { renderRolesPanel(el); })
        .catch(function (e) { msg.className = 'msg bad'; msg.textContent = e.message; });
    });
  }

  // ---- Permissions (admin) ------------------------------------------------
  // The assignment grid (subject × scope × capability → value) plus per-user
  // role bindings — THE surface for granting anything in the permission model.
  function renderPermissionsPanel(el) {
    el.innerHTML = '<div class="hint">Loading…</div>';
    Promise.all([
      adminGet('org/units').then(function (d) { return d.units || []; }),
      adminGet('users').then(function (d) { return d.users || []; }),
      adminGet('roles').then(function (d) { return d.roles || []; }).catch(function () { return []; }),
    ]).then(function (res) {
      var units = res[0], users = res[1], roles = res[2];
      var html = '<div class="cards"><div class="stat"><div class="k">Grant a permission</div><div class="v" style="font-size:13px;color:var(--dim)">subject × scope × capability → value</div></div></div>';
      // ── assignment form ──
      html += '<div class="formcard"><h3>Set an assignment</h3><div class="frow">'
        + fcol('Subject', '<select id="paSubjKind">' + opt('user', 'a user', true) + opt('everyone', 'everyone (scope default)', false) + '</select>')
        + fcol('User', '<select id="paUser">' + users.map(function (u) { return opt(u.id, (u.displayName || (u.subject && u.subject.userId) || u.id), false); }).join('') + '</select>')
        + '</div><div class="frow">'
        + fcol('Scope', '<select id="paScopeKind">' + opt('instance', 'instance', false) + opt('unit', 'a unit', true) + opt('project', 'a project', false) + '</select>')
        + fcol('Unit', '<select id="paUnit">' + units.map(function (u) { return opt(u.id, u.name + ' (' + u.id + ')', false); }).join('') + '</select>')
        + fcol('Project', (function () { var pids = Array.prototype.map.call($('projSel').options, function (o) { return o.value; }); return '<select id="paProject">' + pids.map(function (p) { return opt(p, p, false); }).join('') + '</select>'; })())
        + '</div><div class="frow">'
        + fcol('Capability', '<select id="paCap">' + CAPS.map(function (c) { return opt(c, c, c === 'project:read'); }).join('') + '</select>')
        + fcol('Value', '<select id="paVal">' + VALUES.map(function (v) { return opt(v, v, v === 'yes'); }).join('') + '</select>')
        + '</div>';
      html += '<div class="rowbtns"><button class="btn-primary" style="width:auto" id="paSet">Set assignment</button> <span class="msg" id="paMsg"></span></div></div>';
      // ── role binding form ──
      html += '<div class="formcard"><h3>Bind a role to a user</h3><div class="frow">'
        + fcol('User', '<select id="pbUser">' + users.map(function (u) { return opt(u.id, (u.displayName || (u.subject && u.subject.userId) || u.id), false); }).join('') + '</select>')
        + fcol('Role', '<select id="pbRole">' + [{ id: 'sso-admin', name: 'sso-admin (built-in)' }].concat(roles).map(function (r) { return opt(r.id, r.name || r.id, false); }).join('') + '</select>')
        + '</div><div class="frow">'
        + fcol('Scope', '<select id="pbScopeKind">' + opt('instance', 'instance', true) + opt('unit', 'a unit', false) + '</select>')
        + fcol('Unit', '<select id="pbUnit">' + units.map(function (u) { return opt(u.id, u.name + ' (' + u.id + ')', false); }).join('') + '</select>')
        + '</div><div class="rowbtns"><button class="btn-primary" style="width:auto" id="pbBind">Bind</button> <button class="mini" id="pbUnbind">Unbind</button> <span class="msg" id="pbMsg"></span></div></div>';
      // ── existing assignments listing ──
      html += '<div class="formcard"><h3>Assignments <button class="mini" id="paReload" style="font-weight:400">Reload</button></h3><div id="paList"><div class="hint">Loading…</div></div></div>';
      el.innerHTML = html;

      function toggleScope(kindSel, unitSel, projSel) {
        var k = $(kindSel).value;
        var u = $(unitSel); if (u) u.parentNode.parentNode.style.display = k === 'unit' ? '' : 'none';
        if (projSel) { var p = $(projSel); if (p) p.parentNode.parentNode.style.display = k === 'project' ? '' : 'none'; }
      }
      function toggleSubject() { var u = $('paUser'); u.parentNode.parentNode.style.display = $('paSubjKind').value === 'user' ? '' : 'none'; }
      $('paScopeKind').addEventListener('change', function () { toggleScope('paScopeKind', 'paUnit', 'paProject'); });
      $('paSubjKind').addEventListener('change', toggleSubject);
      $('pbScopeKind').addEventListener('change', function () { toggleScope('pbScopeKind', 'pbUnit', null); });
      toggleScope('paScopeKind', 'paUnit', 'paProject'); toggleSubject(); toggleScope('pbScopeKind', 'pbUnit', null);

      function scopeFields(kindSel, unitSel, projSel) {
        var k = $(kindSel).value, out = { scopeKind: k };
        if (k === 'unit') out.scopeId = $(unitSel).value;
        else if (k === 'project' && projSel) out.scopeId = $(projSel).value;
        return out;
      }
      $('paSet').addEventListener('click', function () {
        var msg = $('paMsg'); msg.className = 'msg'; msg.textContent = 'Setting…';
        var a = Object.assign({ id: '', subjectKind: $('paSubjKind').value, capability: $('paCap').value, value: $('paVal').value, createdAt: '' }, scopeFields('paScopeKind', 'paUnit', 'paProject'));
        if (a.subjectKind === 'user') a.subjectId = $('paUser').value;
        postAndParse('/web/admin/permissions', a).then(function () { msg.className = 'msg ok'; msg.textContent = 'Set.'; loadAssignments(); })
          .catch(function (e) { msg.className = 'msg bad'; msg.textContent = e.message; });
      });
      $('pbBind').addEventListener('click', function () { bindRole('/web/admin/roles/bind', 'Bound.'); });
      $('pbUnbind').addEventListener('click', function () { bindRole('/web/admin/roles/unbind', 'Unbound.'); });
      function bindRole(path, okText) {
        var msg = $('pbMsg'); msg.className = 'msg'; msg.textContent = '…';
        var b = Object.assign({ userId: $('pbUser').value, roleId: $('pbRole').value }, scopeFields('pbScopeKind', 'pbUnit', null));
        postAndParse(path, b).then(function () { msg.className = 'msg ok'; msg.textContent = okText; })
          .catch(function (e) { msg.className = 'msg bad'; msg.textContent = e.message; });
      }
      $('paReload').addEventListener('click', loadAssignments);
      function loadAssignments() {
        var host = $('paList'); host.innerHTML = '<div class="hint">Loading…</div>';
        api('/web/admin/permissions').then(function (r) { return r.ok ? r.json() : { assignments: [] }; }).then(function (d) {
          var rows = d.assignments || [];
          if (!rows.length) { host.innerHTML = '<div class="hint">No assignments yet.</div>'; return; }
          var t = '<table class="grid"><thead><tr><th>Subject</th><th>Scope</th><th>Capability</th><th>Value</th><th></th></tr></thead><tbody>';
          rows.forEach(function (a) {
            var subj = a.subjectKind === 'everyone' ? 'everyone' : a.subjectId;
            var scope = a.scopeKind + (a.scopeId ? ' ' + a.scopeId : '');
            t += '<tr><td>' + esc(subj) + '</td><td>' + esc(scope) + '</td><td>' + esc(a.capability) + '</td><td><span class="pill">' + esc(a.value) + '</span></td>'
              + '<td><button class="mini danger" data-rm="' + esc(a.id) + '">Remove</button></td></tr>';
          });
          host.innerHTML = t + '</tbody></table>';
          Array.prototype.forEach.call(host.querySelectorAll('[data-rm]'), function (b) {
            b.addEventListener('click', function () {
              postAndParse('/web/admin/permissions/remove', { id: b.getAttribute('data-rm') }).then(loadAssignments).catch(function (e) { alert(e.message); });
            });
          });
        }).catch(function (e) { host.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
      }
      loadAssignments();
    }).catch(function (e) { el.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
  }

  // ---- Packs (admin: server-global declarative packs) ---------------------
  function renderPacksPanel(el) {
    el.innerHTML = '<div class="hint">Loading…</div>';
    adminGet('packs').then(function (d) {
      var packs = d.packs || [];
      var html = '<div class="toolbar"><button class="mini" id="pkNew">Install a declarative pack</button></div><div id="pkForm"></div>';
      html += '<p style="color:var(--dim);font-size:12px;margin:6px 0">Only DECLARATIVE packs (profiles + language/platform tables) install here. Code packs stay filesystem-only.</p>';
      if (!packs.length) html += '<div class="hint">No server-global packs installed.</div>';
      else {
        html += '<table class="grid"><thead><tr><th>Name</th><th>Tier</th><th>Profiles</th><th>Languages</th><th></th></tr></thead><tbody>';
        packs.forEach(function (p) {
          var shadow = p.shadowed ? ' <span class="pill warn">shadowed</span>' : '';
          var rm = p.tier === 'instance' ? '<button class="mini danger" data-rm="' + esc(p.name) + '">Remove</button>' : '<span class="hint">image (immutable)</span>';
          html += '<tr><td>' + esc(p.name) + shadow + '</td><td>' + esc(p.tier || '—') + '</td><td>' + (p.profiles || 0) + '</td><td>' + (p.languages || 0) + '</td><td>' + rm + '</td></tr>';
        });
        html += '</tbody></table>';
      }
      el.innerHTML = html;
      $('pkNew').addEventListener('click', function () {
        $('pkForm').innerHTML = '<div class="formcard"><h3>Install a declarative pack</h3>'
          + '<div class="frow">' + fcol('Pack name', '<input id="pkName" placeholder="my-pack" />') + '</div>'
          + '<div class="frow">' + fcol('Content (YAML)', '<textarea id="pkContent" rows="8" style="width:100%;font-family:monospace"></textarea>', true) + '</div>'
          + '<div class="rowbtns"><button class="btn-primary" style="width:auto" id="pkSave">Install</button> <button class="mini" id="pkCancel">Cancel</button> <span class="msg" id="pkMsg"></span></div></div>';
        $('pkCancel').addEventListener('click', function () { $('pkForm').innerHTML = ''; });
        $('pkSave').addEventListener('click', function () {
          var msg = $('pkMsg'); msg.className = 'msg'; msg.textContent = 'Installing…';
          postAndParse('/web/admin/packs', { name: $('pkName').value.trim(), content: $('pkContent').value })
            .then(function () { renderPacksPanel(el); }).catch(function (e) { msg.className = 'msg bad'; msg.textContent = e.message; });
        });
      });
      Array.prototype.forEach.call(el.querySelectorAll('[data-rm]'), function (b) {
        b.addEventListener('click', function () {
          if (!confirm('Remove server-global pack "' + b.getAttribute('data-rm') + '"?')) return;
          postAndParse('/web/admin/packs/remove', { name: b.getAttribute('data-rm') }).then(function () { renderPacksPanel(el); }).catch(function (e) { alert(e.message); });
        });
      });
    }).catch(function (e) { el.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
  }

  // ---- Policy (admin: the instance pack/profile policy) -------------------
  function renderPolicyPanel(el) {
    el.innerHTML = '<div class="hint">Loading…</div>';
    adminGet('policy').then(function (p) {
      var modes = ['warn', 'block', 'auto_reconcile'];
      var html = '<div class="formcard"><h3>Instance pack &amp; profile policy</h3>';
      html += '<div class="frow">'
        + fcol('Required global packs (comma-sep)', '<input id="poReq" value="' + esc((p.requiredGlobalPacks || []).join(', ')) + '" />')
        + fcol('Default project packs (comma-sep)', '<input id="poDef" value="' + esc((p.defaultProjectPacks || []).join(', ')) + '" />')
        + '</div><div class="frow">'
        + fcol('Allowed profiles (comma-sep)', '<input id="poAllowed" value="' + esc((p.allowedProfileIds || []).join(', ')) + '" />')
        + fcol('Required profiles (comma-sep)', '<input id="poReqProf" value="' + esc((p.requiredProfileIds || []).join(', ')) + '" />')
        + '</div><div class="frow">'
        + fcol('Blocked packs (comma-sep)', '<input id="poBlocked" value="' + esc((p.blockedPackNames || []).join(', ')) + '" />')
        + fcol('Enforcement', '<select id="poMode">' + modes.map(function (m) { return opt(m, m, (p.enforcementMode || 'warn') === m); }).join('') + '</select>')
        + fcol('Require profile selection', '<select id="poRequireSel">' + opt('false', 'no', !p.requireProfileSelection) + opt('true', 'yes', !!p.requireProfileSelection) + '</select>')
        + '</div>';
      html += '<div class="rowbtns"><button class="btn-primary" style="width:auto" id="poSave">Save policy</button> <span class="msg" id="poMsg"></span></div></div>';
      el.innerHTML = html;
      $('poSave').addEventListener('click', function () {
        var msg = $('poMsg'); msg.className = 'msg'; msg.textContent = 'Saving…';
        var rec = Object.assign({}, p, {
          requiredGlobalPacks: commaList($('poReq').value),
          defaultProjectPacks: commaList($('poDef').value),
          allowedProfileIds: commaList($('poAllowed').value),
          requiredProfileIds: commaList($('poReqProf').value),
          blockedPackNames: commaList($('poBlocked').value),
          enforcementMode: $('poMode').value,
          requireProfileSelection: $('poRequireSel').value === 'true',
        });
        postAndParse('/web/admin/policy', rec).then(function () { msg.className = 'msg ok'; msg.textContent = 'Saved.'; })
          .catch(function (e) { msg.className = 'msg bad'; msg.textContent = e.message; });
      });
    }).catch(function (e) { el.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
  }

  // ---- Audit (admin: scope-filtered redacted viewer) ----------------------
  function renderAuditPanel(el) {
    var html = '<div class="formcard"><h3>Audit log</h3><div class="frow">'
      + fcol('Project', '<input id="auProj" placeholder="(all in scope)" />')
      + fcol('Category', '<input id="auCat" placeholder="(any)" />')
      + fcol('Action', '<input id="auAction" placeholder="(any)" />')
      + fcol('Min level', '<select id="auLevel">' + opt('', '(any)', true) + opt('info', 'info', false) + opt('security', 'security', false) + '</select>')
      + '</div><div class="rowbtns"><button class="mini" id="auGo">Search</button> <span class="msg" id="auMsg"></span></div></div>';
    html += '<div id="auList"><div class="hint">Search to load audit events.</div></div>';
    el.innerHTML = html;
    function query() {
      var qp = [];
      if ($('auProj').value.trim()) qp.push('projectId=' + encodeURIComponent($('auProj').value.trim()));
      if ($('auCat').value.trim()) qp.push('category=' + encodeURIComponent($('auCat').value.trim()));
      if ($('auAction').value.trim()) qp.push('action=' + encodeURIComponent($('auAction').value.trim()));
      if ($('auLevel').value) qp.push('minimumLevel=' + encodeURIComponent($('auLevel').value));
      qp.push('limit=200');
      return qp.join('&');
    }
    $('auGo').addEventListener('click', function () {
      var msg = $('auMsg'); msg.className = 'msg'; msg.textContent = 'Searching…';
      adminGet('audit?' + query()).then(function (d) {
        msg.textContent = '';
        var rows = d.events || [];
        if (!rows.length) { $('auList').innerHTML = '<div class="hint">No matching audit events in your scope.</div>'; return; }
        var t = '<table class="grid"><thead><tr><th>When</th><th>Level</th><th>Action</th><th>Actor</th><th>Project</th><th>Target</th></tr></thead><tbody>';
        rows.forEach(function (e2) {
          var lv = e2.level === 'security' ? 'warn' : 'ok';
          t += '<tr><td style="white-space:nowrap">' + esc(e2.timestamp) + '</td><td><span class="pill ' + lv + '">' + esc(e2.level) + '</span></td><td>' + esc(e2.action) + '</td><td>' + esc(e2.actor && (e2.actor.displayName || e2.actor.userId) || '—') + '</td><td>' + esc(e2.projectId || '—') + '</td><td>' + esc(e2.target || '—') + '</td></tr>';
        });
        $('auList').innerHTML = t + '</tbody></table>';
      }).catch(function (e) { msg.className = 'msg bad'; msg.textContent = e.message; });
    });
  }

  // ---- Backups (admin: container-level git backing) -----------------------
  function renderBackupsPanel(el) {
    el.innerHTML = '<div class="hint">Loading…</div>';
    Promise.all([
      adminGet('git-backing').then(function (d) { return d.bindings || []; }),
      adminGet('org/units').then(function (d) { return d.units || []; }).catch(function () { return []; }),
    ]).then(function (res) {
      var bindings = res[0], units = res[1];
      // Git credentials: the shared PAT the git adapters inject into https
      // remotes (clone/fetch/push). Write-only — set once, rotate any time.
      var html = '<div class="formcard"><h3>Git credentials (Personal Access Token)</h3>'
        + '<p class="hint" style="font-size:12px">Stored write-only as the <code>git-token</code> secret and injected into https remotes for clone/push. Set this before binding a private repo; re-set to rotate. Without it, private clones fail (<code>could not read Username</code>).</p>'
        + '<div class="rowbtns"><input id="gitPat" type="password" placeholder="ghp_… / PAT" style="flex:1;max-width:360px" /> <button class="mini" id="gitPatSave">Save token</button> <span class="msg" id="gitPatMsg"></span></div></div>';
      html += '<div class="toolbar"><button class="mini" id="bkNew">Bind a backup repo</button></div><div id="bkForm"></div>';
      html += '<p style="color:var(--dim);font-size:12px;margin:6px 0">A unit binding mirrors the .wai/ trees of its subtree projects; the instance binding backs up the whole instance structure. The secret store is never mirrored.</p>';
      if (!bindings.length) html += '<div class="hint">No backup repositories bound.</div>';
      else {
        html += '<table class="grid"><thead><tr><th>Scope</th><th>Remote</th><th>Branch</th><th>Sync</th><th>Last</th><th></th></tr></thead><tbody>';
        bindings.forEach(function (b) {
          var scope = b.scopeKind === 'instance' ? 'instance' : ('unit ' + b.scopeId);
          var sync = b.periodicSyncMinutes !== undefined ? ('every ' + b.periodicSyncMinutes + 'm') : 'manual';
          html += '<tr><td>' + esc(scope) + '</td><td>' + esc(b.remote) + '</td><td>' + esc(b.branch) + '</td><td>' + esc(sync) + '</td><td>' + esc(b.lastSyncAt || '—') + '</td>'
            + '<td style="white-space:nowrap"><button class="mini" data-sync="' + esc(b.id) + '">Sync now</button> <button class="mini danger" data-rm="' + esc(b.id) + '">Remove</button></td></tr>';
        });
        html += '</tbody></table>';
      }
      el.innerHTML = html;
      $('gitPatSave').addEventListener('click', function () {
        var m = $('gitPatMsg'); m.className = 'msg'; m.textContent = 'Saving…';
        postAndParse('/web/admin/secrets', { key: 'git-token', value: $('gitPat').value })
          .then(function () { m.className = 'msg ok'; m.textContent = 'Token saved.'; $('gitPat').value = ''; })
          .catch(function (e) { m.className = 'msg bad'; m.textContent = e.message; });
      });
      $('bkNew').addEventListener('click', function () {
        var unitOpts = units.map(function (u) { return opt(u.id, u.name + ' (' + u.id + ')', false); }).join('');
        $('bkForm').innerHTML = '<div class="formcard"><h3>Bind a backup repository</h3><div class="frow">'
          + fcol('Scope', '<select id="bkKind">' + opt('unit', 'a unit subtree', true) + opt('instance', 'the whole instance', false) + '</select>')
          + fcol('Unit', '<select id="bkUnit">' + unitOpts + '</select>')
          + '</div><div class="frow">'
          + fcol('Remote URL', '<input id="bkRemote" placeholder="git remote URL" />')
          + fcol('Branch', '<input id="bkBranch" value="main" />')
          + fcol('Sync every (min, blank=manual)', '<input id="bkInterval" placeholder="" />')
          + '</div><div class="rowbtns"><button class="btn-primary" style="width:auto" id="bkSave">Bind</button> <button class="mini" id="bkCancel">Cancel</button> <span class="msg" id="bkMsg"></span></div></div>';
        function tog() { $('bkUnit').parentNode.parentNode.style.display = $('bkKind').value === 'unit' ? '' : 'none'; }
        $('bkKind').addEventListener('change', tog); tog();
        $('bkCancel').addEventListener('click', function () { $('bkForm').innerHTML = ''; });
        $('bkSave').addEventListener('click', function () {
          var msg = $('bkMsg'); msg.className = 'msg'; msg.textContent = 'Binding…';
          var rec = { id: '', scopeKind: $('bkKind').value, remote: $('bkRemote').value.trim(), branch: $('bkBranch').value.trim() || 'main', createdAt: '', createdBy: (ctx && ctx.subject) || { userId: '', kind: 'human', issuer: 'local' } };
          if (rec.scopeKind === 'unit') rec.scopeId = $('bkUnit').value;
          var iv = $('bkInterval').value.trim(); if (iv) rec.periodicSyncMinutes = Number(iv);
          postAndParse('/web/admin/git-backing', rec).then(function () { renderBackupsPanel(el); }).catch(function (e) { msg.className = 'msg bad'; msg.textContent = e.message; });
        });
      });
      Array.prototype.forEach.call(el.querySelectorAll('[data-sync]'), function (b) {
        b.addEventListener('click', function () {
          b.disabled = true; b.textContent = 'Syncing…';
          postAndParse('/web/admin/git-backing/sync', { id: b.getAttribute('data-sync') }).then(function () { renderBackupsPanel(el); }).catch(function (e) { alert(e.message); b.disabled = false; b.textContent = 'Sync now'; });
        });
      });
      Array.prototype.forEach.call(el.querySelectorAll('[data-rm]'), function (b) {
        b.addEventListener('click', function () {
          if (!confirm('Remove this backup binding? The repository itself is untouched.')) return;
          postAndParse('/web/admin/git-backing/remove', { id: b.getAttribute('data-rm') }).then(function () { renderBackupsPanel(el); }).catch(function (e) { alert(e.message); });
        });
      });
    }).catch(function (e) { el.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
  }

  // ---- Exposure (admin: instance web/TLS posture) -------------------------
  function renderExposurePanel(el) {
    el.innerHTML = '<div class="hint">Loading…</div>';
    adminGet('exposure').then(function (x) {
      function toggle(id, label, val) {
        return fcol(label, '<select id="' + id + '">' + opt('false', 'off', !val) + opt('true', 'on', !!val) + '</select>');
      }
      var html = '<div class="formcard"><h3>Instance exposure</h3>';
      html += '<p style="color:var(--dim);font-size:12px;margin:0 0 8px">The exposure posture gates the whole web/admin surface. Changes take effect on the next server start for mount flags; the web UI flag gates immediately.</p>';
      html += '<div class="frow">'
        + toggle('exWebUi', 'Web UI enabled', x.webUiEnabled)
        + toggle('exTls', 'Require TLS', x.requireTls)
        + toggle('exAdminUi', 'Browser admin UI', x.adminUiEnabled)
        + '</div><div class="frow">'
        + toggle('exIdentity', 'Identity/audit API', x.identityApiEnabled)
        + toggle('exLandscape', 'Landscape API', x.landscapeApiEnabled)
        + toggle('exPolicy', 'Project-policy API', x.projectPolicyApiEnabled)
        + toggle('exOps', 'Operations API', x.operationsApiEnabled)
        + '</div>';
      html += '<div class="rowbtns"><button class="btn-primary" style="width:auto" id="exSave">Save exposure</button> <span class="msg" id="exMsg"></span></div></div>';
      el.innerHTML = html;
      $('exSave').addEventListener('click', function () {
        var msg = $('exMsg'); msg.className = 'msg'; msg.textContent = 'Saving…';
        var rec = Object.assign({}, x, {
          webUiEnabled: $('exWebUi').value === 'true',
          requireTls: $('exTls').value === 'true',
          adminUiEnabled: $('exAdminUi').value === 'true',
          identityApiEnabled: $('exIdentity').value === 'true',
          landscapeApiEnabled: $('exLandscape').value === 'true',
          projectPolicyApiEnabled: $('exPolicy').value === 'true',
          operationsApiEnabled: $('exOps').value === 'true',
        });
        postAndParse('/web/admin/exposure', rec).then(function () { msg.className = 'msg ok'; msg.textContent = 'Saved.'; })
          .catch(function (e) { msg.className = 'msg bad'; msg.textContent = e.message; });
      });
    }).catch(function (e) { el.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
  }

  // ---- Connect an agent (self-service; any signed-in user) ----------------
  function renderConnect() {
    var box = $('connectBody');
    // The project ids come from the already-populated selector (fed by
    // /web/projects, the permission-rules-filtered listing).
    var pids = Array.prototype.map.call($('projSel').options, function (o) { return o.value; });
    var html = '<h2 style="margin:0 0 4px">Connect an agent</h2>';
    html += '<p style="color:var(--dim);margin:0 0 12px;font-size:12.5px">Mint a single-project MCP token to hand to an AI agent.</p>';
    html += '<div class="note">This token is <strong>separate from your login</strong>. It is an agent credential scoped to exactly one project — signing out never affects it, and it can never sign in to this web UI. It is <strong>owned by you</strong>, so deactivating your account revokes it. Copy it now; the full token is shown only once.</div>';
    html += '<div class="formcard"><h3>Generate a token</h3>';
    if (!pids.length) html += '<div class="hint">You have no projects in scope to connect an agent to.</div>';
    else {
      var projOpts = pids.map(function (pid) { return opt(pid, pid, false); }).join('');
      html += '<div class="frow">'
        + fcol('Project', '<select id="tProj">' + projOpts + '</select>')
        + fcol('Access', '<select id="tWrite">' + opt('read', 'read only (mcp:read)', true) + opt('write', 'read + write (mcp:write)', false) + '</select>')
        + '</div>';
      html += '<div class="rowbtns"><button class="btn-primary" style="width:auto" id="tMint">Generate token</button> <span class="msg" id="tMsg"></span></div><div id="tResult"></div>';
    }
    html += '</div>';
    html += '<div class="formcard"><h3>Your agent tokens <span class="msg" id="tokMsg" style="font-weight:400"></span></h3>';
    html += '<div id="tokList"><div class="hint">Loading…</div></div></div>';
    box.innerHTML = html;
    if (pids.length) {
      $('tMint').addEventListener('click', function () {
        var msg = $('tMsg'); msg.className = 'msg'; msg.textContent = 'Generating…';
        postAndParse('/web/tokens', { projectId: $('tProj').value, write: $('tWrite').value === 'write' })
          .then(function (d) {
            msg.textContent = '';
            var tok = (d && d.token) || '';
            $('tResult').innerHTML = '<div class="note">Copy this token now — it will not be shown again.</div>'
              + '<div class="tokenout"><input id="tVal" readonly value="' + esc(tok) + '" /><button class="mini" id="tCopy">Copy</button></div>';
            $('tCopy').addEventListener('click', function () {
              var f = $('tVal'); f.focus(); f.select();
              try { document.execCommand('copy'); $('tCopy').textContent = 'Copied'; } catch (e) {}
            });
            loadTokens();
          })
          .catch(function (e) { msg.className = 'msg bad'; msg.textContent = e.message; });
      });
    }
    loadTokens();
  }

  // List the caller's OWN agent tokens (GET /web/tokens) with a per-row Revoke.
  function loadTokens() {
    var host = $('tokList');
    if (!host) return;
    var note = $('tokMsg'); if (note) { note.className = 'msg'; note.textContent = ''; }
    api('/web/tokens').then(function (r) {
      if (!r.ok) throw new Error('tokens ' + r.status);
      return r.json();
    }).then(function (d) {
      var toks = (d && d.tokens) || [];
      if (!toks.length) { host.innerHTML = '<div class="hint">You have not minted any agent tokens yet.</div>'; return; }
      var rows = toks.map(function (t) {
        var proj = (t.projects || []).join(', ');
        var created = t.createdAt ? String(t.createdAt).slice(0, 10) : '';
        var action = '<button class="mini danger" data-tok="' + esc(t.id) + '">Revoke</button>';
        return '<tr><td>' + esc(t.id) + '</td><td>' + esc(proj) + '</td><td>' + esc(created) + '</td><td>' + action + '</td></tr>';
      }).join('');
      host.innerHTML = '<table class="grid"><thead><tr><th>Token ID</th><th>Project</th><th>Created</th><th></th></tr></thead><tbody>' + rows + '</tbody></table>';
      Array.prototype.forEach.call(host.querySelectorAll('button[data-tok]'), function (btn) {
        btn.addEventListener('click', function () {
          btn.disabled = true; btn.textContent = 'Revoking…';
          postAndParse('/web/tokens/revoke', { id: btn.getAttribute('data-tok') })
            .then(function () { loadTokens(); })
            .catch(function (e) {
              btn.disabled = false; btn.textContent = 'Revoke';
              if (note) { note.className = 'msg bad'; note.textContent = e.message; }
            });
        });
      });
    }).catch(function (e) { host.innerHTML = '<div class="hint">' + esc(e.message) + '</div>'; });
  }

  // ---- Projects (lifecycle management; any signed-in user) ----------------
  // Lists the caller's in-scope projects (GET /web/projects — permission-rules-filtered).
  // The management affordances are always offered; the SERVER resolves the real
  // per-action permission, so a 403 is surfaced gracefully rather than trusted
  // to client-side flags. Scope-aware chrome returns with the roles UI.
  function projectsCanManage() { return true; }

  function renderProjects() {
    var box = $('projectsBody');
    var canManage = projectsCanManage();
    var html = '<h2 style="margin:0 0 4px">Projects</h2>';
    html += '<p style="color:var(--dim);margin:0 0 12px;font-size:12.5px">Manage the hosted projects in your scope. Each action is authorized by your grants — you can only act where your grants permit.</p>';
    if (canManage) {
      html += '<div class="formcard"><h3>Create a project</h3>';
      html += '<div class="frow">'
        + fcol('Project ID', '<input id="npId" placeholder="billing, my_service.v2 (lowercase letters, digits, - _ .)" />')
        + fcol('Organization unit', '<input id="npUnit" placeholder="required owner unit id" />')
        + fcol('Profiles (comma-sep, optional)', '<input id="npProfiles" placeholder="e.g. backend, strict" />')
        + '</div>';
      html += '<p style="color:var(--dim);font-size:12px;margin:2px 0 8px">The instance pack policy applies at creation (required/default packs, profile requirements). A profile selection is required only if the policy demands one.</p>';
      html += '<div class="rowbtns"><button class="btn-primary" style="width:auto" id="npCreate">Create project</button> <span class="msg" id="npMsg"></span></div></div>';
    }
    html += '<div class="formcard"><h3>Your projects <span class="msg" id="plNote" style="font-weight:400"></span></h3><div id="plList"><div class="hint">Loading…</div></div></div>';
    box.innerHTML = html;
    if (canManage) {
      $('npCreate').addEventListener('click', function () {
        var msg = $('npMsg'); msg.className = 'msg'; msg.textContent = 'Creating…';
        var id = $('npId').value.trim();
        if (!id) { msg.className = 'msg bad'; msg.textContent = 'Project ID is required.'; return; }
        var payload = { id: id };
        var unit = $('npUnit').value.trim(); if (unit) payload.unitId = unit;
        var profs = commaList($('npProfiles').value); if (profs.length) payload.profileSelection = { profileIds: profs };
        postAndParse('/web/projects', payload)
          .then(function () { msg.className = 'msg ok'; msg.textContent = 'Created.'; $('npId').value = ''; $('npUnit').value = ''; $('npProfiles').value = ''; loadProjects(); })
          .catch(function (e) { msg.className = 'msg bad'; msg.textContent = projectErr(e); });
      });
    }
    loadProjects();
  }

  function loadProjects() {
    var host = $('plList');
    if (!host) return;
    var canManage = projectsCanManage();
    var note = $('plNote'); if (note) { note.className = 'msg'; note.textContent = ''; }
    api('/web/projects').then(function (r) {
      if (r.status === 403) throw new Error('Your grants do not cover project management.');
      if (!r.ok) throw new Error('projects ' + r.status);
      return r.json();
    }).then(function (d) {
      var projs = (d && d.projects) || [];
      if (!projs.length) { host.innerHTML = '<div class="hint">No projects in your scope yet.</div>'; return; }
      var rows = projs.map(function (p) {
        var st = p.status === 'active' ? 'ok' : 'warn';
        var actions = (canManage
          ? '<button class="mini" data-lock="' + esc(p.id) + '">Lock</button> '
            + '<button class="mini danger" data-destroy="' + esc(p.id) + '">Destroy</button> '
          : '')
          + '<button class="mini" data-ops="' + esc(p.id) + '">Ops</button>';
        return '<tr><td>' + esc(p.id) + '</td><td><span class="pill ' + st + '">' + esc(p.status || '—') + '</span></td>'
          + '<td class="btnrow" style="white-space:nowrap">' + actions + '</td></tr>'
          + '<tr class="opsrow" id="ops-' + esc(p.id) + '" hidden><td colspan="3"></td></tr>';
      }).join('');
      host.innerHTML = '<table class="grid"><thead><tr><th>Project</th><th>Status</th><th></th></tr></thead><tbody>' + rows + '</tbody></table>';
      Array.prototype.forEach.call(host.querySelectorAll('[data-ops]'), function (b) {
        b.addEventListener('click', function () { toggleProjectOps(b.getAttribute('data-ops')); });
      });
      Array.prototype.forEach.call(host.querySelectorAll('[data-lock]'), function (b) {
        b.addEventListener('click', function () { projectAction('/web/projects/lock', { projectId: b.getAttribute('data-lock') }, b, 'Locking…', 'Lock'); });
      });
      Array.prototype.forEach.call(host.querySelectorAll('[data-destroy]'), function (b) {
        b.addEventListener('click', function () {
          if (!confirm('Destroy project "' + b.getAttribute('data-destroy') + '"? This removes its entire spec tree.')) return;
          projectAction('/web/projects/destroy', { id: b.getAttribute('data-destroy') }, b, 'Destroying…', 'Destroy');
        });
      });
    }).catch(function (e) { host.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
  }

  // A friendlier message for the server's grant-scope denial (the client's flags are
  // an affordance hint; the server is the authority, so a 403 is expected and shown).
  function projectErr(e) {
    return /^forbidden$/i.test(e.message) ? 'Not permitted — your grants do not cover this action.' : e.message;
  }
  // POST one lifecycle action and refresh, surfacing a graceful error (e.g. a 403 from
  // the server's per-action grant-scope check) instead of throwing.
  function projectAction(path, payload, btn, busyLabel, label) {
    var note = $('plNote'); if (note) { note.className = 'msg'; note.textContent = ''; }
    btn.disabled = true; btn.textContent = busyLabel;
    postAndParse(path, payload).then(function (out) {
      loadProjects();
      if (out && out.status === 'pending-approval' && note) {
        note.className = 'msg'; note.textContent = 'Approval requested; someone with approval rights decides it.';
      }
    }).catch(function (e) {
      btn.disabled = false; btn.textContent = label;
      if (note) { note.className = 'msg bad'; note.textContent = projectErr(e); }
    });
  }

  // ---- per-project ops (packs / policy / producers / git) -----------------
  // Reachable by any signed-in user; every action is authorized per project
  // server-side (project:read for the pack listing, project:write for policy and
  // git commit/sync, project:admin for pack install and producers).
  function toggleProjectOps(pid) {
    var row = $('ops-' + pid);
    if (!row) return;
    if (!row.hidden) { row.hidden = true; return; }
    row.hidden = false;
    var cell = row.firstChild;
    cell.innerHTML = '<div class="opsbox" style="padding:10px 6px"><div class="optabs" id="optabs-' + esc(pid) + '">'
      + '<button data-op="git" data-p="' + esc(pid) + '">Git backing</button>'
      + '<button data-op="packs" data-p="' + esc(pid) + '">Packs</button>'
      + '<button data-op="policy" data-p="' + esc(pid) + '">Policy</button>'
      + '<button data-op="producers" data-p="' + esc(pid) + '">Producers</button>'
      + '</div><div id="opsBody-' + esc(pid) + '"><div class="hint">Loading…</div></div></div>';
    Array.prototype.forEach.call(cell.querySelectorAll('[data-op]'), function (b) {
      b.addEventListener('click', function () { projectOpsSection(pid, b.getAttribute('data-op')); });
    });
    projectOpsSection(pid, 'git');
  }
  function projectOpsSection(pid, section) {
    var body = $('opsBody-' + pid);
    if (!body) return;
    // Highlight the active tab (subtab-style), like the primary admin subtabs.
    var tabs = $('optabs-' + pid);
    if (tabs) Array.prototype.forEach.call(tabs.children, function (b) { b.classList.toggle('active', b.getAttribute('data-op') === section); });
    body.innerHTML = '<div class="hint">Loading…</div>';
    var enc = encodeURIComponent(pid);
    if (section === 'git') {
      api('/web/projects/git?projectId=' + enc).then(function (r) { return r.json(); }).then(function (s) {
        var html;
        if (!s.enabled) {
          html = '<div class="frow">' + fcol('Remote URL', '<input id="gRemote-' + esc(pid) + '" placeholder="git remote URL" />')
            + fcol('Branch', '<input id="gBranch-' + esc(pid) + '" value="main" />') + '</div>'
            + '<div class="rowbtns"><button class="mini" id="gBind-' + esc(pid) + '">Bind repository</button> <span class="msg" id="gMsg-' + esc(pid) + '"></span></div>'
            + '<p class="hint">wairon commits ONLY the .wai/ tree — the repo can be shared with the project code.</p>';
        } else {
          html = '<table class="grid"><tbody>'
            + '<tr><td>Remote</td><td>' + esc(s.remote) + '</td></tr>'
            + '<tr><td>Branch</td><td>' + esc(s.branch) + ' (working: ' + esc(s.workingBranch) + ')</td></tr>'
            + '<tr><td>.wai/ changes</td><td>' + (s.dirty ? '<span class="pill warn">unpublished</span>' : '<span class="pill ok">clean</span>') + '</td></tr>'
            + '<tr><td>Periodic sync</td><td>' + (s.periodicSyncMinutes !== undefined ? ('every ' + s.periodicSyncMinutes + 'm') : 'manual') + '</td></tr>'
            + '</tbody></table>'
            + '<div class="btnrow" style="margin-top:8px"><button class="mini" id="gCommit-' + esc(pid) + '">Commit .wai/ now</button>'
            + '<button class="mini" id="gSync-' + esc(pid) + '">Sync from default</button>'
            + '<button class="mini danger" id="gUnbind-' + esc(pid) + '">Unbind</button></div>'
            + '<span class="msg" id="gMsg-' + esc(pid) + '"></span>';
        }
        body.innerHTML = html;
        var msg = function () { return $('gMsg-' + pid); };
        var reload = function () { projectOpsSection(pid, 'git'); };
        if (!s.enabled) {
          $('gBind-' + pid).addEventListener('click', function () {
            msg().textContent = 'Binding…';
            postAndParse('/web/projects/git', { projectId: pid, remote: $('gRemote-' + pid).value.trim(), branch: $('gBranch-' + pid).value.trim() || 'main' }).then(reload).catch(function (e) { msg().className = 'msg bad'; msg().textContent = e.message; });
          });
        } else {
          $('gCommit-' + pid).addEventListener('click', function () {
            msg().className = 'msg'; msg().textContent = 'Committing…';
            postAndParse('/web/projects/git/commit', { projectId: pid }).then(function (d) { msg().className = 'msg ok'; msg().textContent = d.published ? 'Published ' + (d.commitSha || '').slice(0, 12) : 'Nothing to publish (clean).'; reload(); }).catch(function (e) { msg().className = 'msg bad'; msg().textContent = e.message; });
          });
          $('gSync-' + pid).addEventListener('click', function () {
            msg().className = 'msg'; msg().textContent = 'Syncing…';
            postAndParse('/web/projects/git/sync', { projectId: pid }).then(function () { msg().className = 'msg ok'; msg().textContent = 'Synced.'; }).catch(function (e) { msg().className = 'msg bad'; msg().textContent = e.message; });
          });
          $('gUnbind-' + pid).addEventListener('click', function () {
            if (!confirm('Unbind the repository for "' + pid + '"? The checkout stays.')) return;
            postAndParse('/web/projects/git/disconnect', { projectId: pid }).then(reload).catch(function (e) { msg().className = 'msg bad'; msg().textContent = e.message; });
          });
        }
      }).catch(function (e) { body.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
    } else if (section === 'packs') {
      api('/web/projects/packs?projectId=' + enc).then(function (r) { if (r.status === 403) throw new Error('Requires project:read.'); return r.json(); }).then(function (d) {
        var packs = d.packs || [];
        var html = packs.length
          ? '<table class="grid"><thead><tr><th>Pack</th><th>Profiles</th><th></th></tr></thead><tbody>' + packs.map(function (p) { return '<tr><td>' + esc(p.name) + '</td><td>' + (p.profiles || 0) + '</td><td><button class="mini danger" data-rmp="' + esc(p.name) + '">Remove</button></td></tr>'; }).join('') + '</tbody></table>'
          : '<div class="hint">No project packs.</div>';
        html += '<div class="rowbtns" style="margin-top:8px"><input id="ppName-' + esc(pid) + '" placeholder="pack name" style="max-width:180px" /> <input id="ppContent-' + esc(pid) + '" placeholder="YAML content" style="flex:1" /> <button class="mini" id="ppAdd-' + esc(pid) + '">Install</button> <span class="msg" id="ppMsg-' + esc(pid) + '"></span></div>';
        body.innerHTML = html;
        var reload = function () { projectOpsSection(pid, 'packs'); };
        $('ppAdd-' + pid).addEventListener('click', function () {
          var m = $('ppMsg-' + pid); m.className = 'msg'; m.textContent = 'Installing…';
          postAndParse('/web/projects/packs', { projectId: pid, name: $('ppName-' + pid).value.trim(), content: $('ppContent-' + pid).value }).then(reload).catch(function (e) { m.className = 'msg bad'; m.textContent = e.message; });
        });
        Array.prototype.forEach.call(body.querySelectorAll('[data-rmp]'), function (b) {
          b.addEventListener('click', function () { postAndParse('/web/projects/packs/remove', { projectId: pid, name: b.getAttribute('data-rmp') }).then(reload).catch(function (e) { alert(e.message); }); });
        });
      }).catch(function (e) { body.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
    } else if (section === 'policy') {
      api('/web/projects/policy?projectId=' + enc).then(function (r) { if (r.status === 403) throw new Error('Requires project:write.'); return r.json(); }).then(function (ev) {
        var ok = ev.compliant !== false && (!ev.violations || !ev.violations.length);
        var html = '<div class="cards"><div class="stat"><div class="k">Compliance</div><div class="v">' + (ok ? '<span class="pill ok">compliant</span>' : '<span class="pill warn">drift</span>') + '</div></div></div>';
        if (ev.messages && ev.messages.length) html += '<ul>' + ev.messages.map(function (m) { return '<li>' + esc(m) + '</li>'; }).join('') + '</ul>';
        html += '<div class="rowbtns"><button class="mini" id="polRec-' + esc(pid) + '">Reconcile</button> <span class="msg" id="polMsg-' + esc(pid) + '"></span></div>';
        body.innerHTML = html;
        $('polRec-' + pid).addEventListener('click', function () {
          var m = $('polMsg-' + pid); m.className = 'msg'; m.textContent = 'Reconciling…';
          postAndParse('/web/projects/policy/reconcile', { projectId: pid }).then(function () { projectOpsSection(pid, 'policy'); }).catch(function (e) { m.className = 'msg bad'; m.textContent = e.message; });
        });
      }).catch(function (e) { body.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
    } else if (section === 'producers') {
      api('/web/projects/producers?projectId=' + enc).then(function (r) { if (r.status === 403) throw new Error('Requires project:admin.'); return r.json(); }).then(function (d) {
        var prods = d.producers || [];
        var html = prods.length
          ? '<table class="grid"><thead><tr><th>Target</th><th>Parent page</th><th></th></tr></thead><tbody>' + prods.map(function (p) { return '<tr><td>' + esc(p.target || p.id) + '</td><td>' + esc(p.parentPageId || '—') + '</td><td class="btnrow"><button class="mini" data-run="' + esc(p.target || p.id) + '">Run</button> <button class="mini danger" data-rmpr="' + esc(p.target || p.id) + '">Remove</button></td></tr>'; }).join('') + '</tbody></table>'
          : '<div class="hint">No producers configured.</div>';
        html += '<div class="rowbtns" style="margin-top:8px"><select id="prTarget-' + esc(pid) + '">' + opt('notion', 'notion', true) + opt('miro', 'miro', false) + '</select> <input id="prPage-' + esc(pid) + '" placeholder="parent page id" style="flex:1" /> <button class="mini" id="prAdd-' + esc(pid) + '">Configure</button> <span class="msg" id="prMsg-' + esc(pid) + '"></span></div>';
        body.innerHTML = html;
        var reload = function () { projectOpsSection(pid, 'producers'); };
        $('prAdd-' + pid).addEventListener('click', function () {
          var m = $('prMsg-' + pid); m.className = 'msg'; m.textContent = 'Configuring…';
          postAndParse('/web/projects/producers', { projectId: pid, target: $('prTarget-' + pid).value, parentPageId: $('prPage-' + pid).value.trim() }).then(reload).catch(function (e) { m.className = 'msg bad'; m.textContent = e.message; });
        });
        Array.prototype.forEach.call(body.querySelectorAll('[data-run]'), function (b) {
          b.addEventListener('click', function () { b.disabled = true; b.textContent = 'Running…'; postAndParse('/web/projects/producers/run', { projectId: pid, target: b.getAttribute('data-run') }).then(function () { b.textContent = 'Done'; }).catch(function (e) { alert(e.message); b.disabled = false; b.textContent = 'Run'; }); });
        });
        Array.prototype.forEach.call(body.querySelectorAll('[data-rmpr]'), function (b) {
          b.addEventListener('click', function () { postAndParse('/web/projects/producers/remove', { projectId: pid, target: b.getAttribute('data-rmpr') }).then(reload).catch(function (e) { alert(e.message); }); });
        });
      }).catch(function (e) { body.innerHTML = '<div class="hint bad">' + esc(e.message) + '</div>'; });
    }
  }

  boot();
})();
</script>
</body>
</html>`;
}

// ── Web admin plane (session-scoped /web/admin/*) ────────────────────────────
//
// The unified web UI's admin-settings surface on the PUBLIC data plane. Each of
// these thin portal handlers resolves the browser session id and forwards to the
// web admin orchestrator (webadmin.ts), which re-applies the exact control-plane
// authorization (user/IdP/key methods pass the session as the credential to the
// identity/admin orchestrators; org-unit methods require an instance-wide admin
// grant and mutate through the organization repository). Cookie-authenticated
// POSTs are CSRF-gated in http.ts (routeData) exactly like /web/logout.
//
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any;

/** Sign the built-in super-admin in with a username + password; forwards to
 *  web_session_orchestrator.signInWithPassword and returns the new session id. The
 *  router decodes {user, password} from the JSON body and sets the session cookie
 *  from the returned id exactly like the SSO callback (Secure follows requireTls). It
 *  ESTABLISHES a session (no prior cookie exists to ride), so it is intentionally
 *  NOT in the cookie-mutation CSRF set. An invalid credential (or disabled password
 *  login, or an active throttle lockout) maps to 401 with no distinguishing detail. */
function loginWithPassword(cfg: HostConfig, user: string, password: string): string {
  return signInWithPassword(cfg, user, password);
}

/** List hosted users in the caller's scope; forwards to web_admin_orchestrator.listUsers. */
function adminListUsers(cfg: HostConfig, sessionId: string, project?: string): HostedUserRecord[] {
  return webadmin.listUsers(cfg, sessionId, project);
}

/** Create or update a hosted user; forwards to web_admin_orchestrator.upsertUser. */
function adminUpsertUser(cfg: HostConfig, sessionId: string, record: HostedUserRecord): HostedUserRecord {
  return webadmin.upsertUser(cfg, sessionId, record);
}

/** Set a hosted user's lifecycle status; forwards to web_admin_orchestrator.setUserStatus. */
function adminSetUserStatus(cfg: HostConfig, sessionId: string, userId: string, status: string): HostedUserRecord {
  return webadmin.setUserStatus(cfg, sessionId, userId, status);
}

// Share links (owner-side; gated on share:create). Each forwards straight to the
// share admin orchestrator — the same portal→orchestrator shape as every other
// /web/admin route — passing the ws_ session as the credential.
/** Create a share link (mint the token once); forwards to share_admin_orchestrator.createShareLink. */
function adminCreateShareLink(cfg: HostConfig, sessionId: string, input: ShareLinkInput): ShareLinkCreated {
  return shareadmin.createShareLink(cfg, sessionId, input);
}

/** List a project's share links; forwards to share_admin_orchestrator.listShareLinks. */
function adminListShareLinks(cfg: HostConfig, sessionId: string, projectId: string): ShareLink[] {
  return shareadmin.listShareLinks(cfg, sessionId, projectId);
}

/** Re-capture a link's immutable snapshot; forwards to share_admin_orchestrator.refreshSnapshot. */
function adminRefreshShareSnapshot(cfg: HostConfig, sessionId: string, linkId: string): ShareLink {
  return shareadmin.refreshSnapshot(cfg, sessionId, linkId);
}

/** Update a link's mutable settings; forwards to share_admin_orchestrator.updateShareLink. */
function adminUpdateShareLink(cfg: HostConfig, sessionId: string, linkId: string, changes: ShareLinkUpdate): ShareLink {
  return shareadmin.updateShareLink(cfg, sessionId, linkId, changes);
}

/** Revoke a share link; forwards to share_admin_orchestrator.removeShareLink. */
function adminRemoveShareLink(cfg: HostConfig, sessionId: string, linkId: string): void {
  shareadmin.removeShareLink(cfg, sessionId, linkId);
}

/** Read a link's access log; forwards to share_admin_orchestrator.getShareAccessLog. */
function adminGetShareAccessLog(cfg: HostConfig, sessionId: string, linkId: string, limit: number): ShareAccessEntry[] {
  return shareadmin.getShareAccessLog(cfg, sessionId, linkId, limit);
}

/** List identity-provider (SSO) configurations; forwards to web_admin_orchestrator.listIdentityProviders. */
function adminListProviders(cfg: HostConfig, sessionId: string): IdentityProviderListing[] {
  return webadmin.listIdentityProviders(cfg, sessionId);
}

/** Create or update an identity-provider configuration; forwards to web_admin_orchestrator.upsertIdentityProvider. */
function adminUpsertProvider(cfg: HostConfig, sessionId: string, config: IdentityProviderConfig): IdentityProviderSaveResult {
  return webadmin.upsertIdentityProvider(cfg, sessionId, config);
}

/** Remove an identity-provider configuration by id; forwards to web_admin_orchestrator.removeIdentityProvider. */
function adminRemoveProvider(cfg: HostConfig, sessionId: string, id: string): void {
  webadmin.removeIdentityProvider(cfg, sessionId, id);
}

/** Mint a single-project MCP token for an AI agent (self-service, session-authorized);
 *  forwards to web_admin_orchestrator.mintProjectToken. The plaintext token is
 *  returned exactly once. */
function mintAgentToken(cfg: HostConfig, sessionId: string, projectId: string, write: boolean): string {
  return webadmin.mintProjectToken(cfg, sessionId, projectId, write);
}

/** Revoke an MCP token by id; forwards to web_admin_orchestrator.revokeProjectToken. */
function revokeAgentToken(cfg: HostConfig, sessionId: string, tokenId: string): void {
  webadmin.revokeProjectToken(cfg, sessionId, tokenId);
}

/** List the caller's own MCP tokens (redacted); forwards to
 *  web_admin_orchestrator.listMyTokens. */
function listAgentTokens(cfg: HostConfig, sessionId: string): OwnTokenSummary[] {
  return webadmin.listMyTokens(cfg, sessionId);
}

/** List organization units; forwards to web_admin_orchestrator.listOrganizationUnits. */
function adminListOrgUnits(cfg: HostConfig, sessionId: string): OrganizationUnitRecord[] {
  return webadmin.listOrganizationUnits(cfg, sessionId);
}

/** List configured secret KEY NAMES (never values); forwards to
 *  web_admin_orchestrator.listSecretRefs — for the IdP form's clientSecretRef picker. */
function adminListSecretRefs(cfg: HostConfig, sessionId: string): string[] {
  return webadmin.listSecretRefs(cfg, sessionId);
}

/** Set/update one integration secret (e.g. git-token); forwards to
 *  web_admin_orchestrator.setSecret. The value is write-only (never read back). */
function adminSetSecret(cfg: HostConfig, sessionId: string, key: string, value: string): void {
  webadmin.setSecret(cfg, sessionId, key, value);
}

/** Create or update an organization unit; forwards to web_admin_orchestrator.upsertOrganizationUnit. */
function adminUpsertOrgUnit(cfg: HostConfig, sessionId: string, record: OrganizationUnitRecord): OrganizationUnitRecord {
  return webadmin.upsertOrganizationUnit(cfg, sessionId, record);
}

/** Place a project into an organization unit; forwards to web_admin_orchestrator.placeProject. */
function adminPlaceProject(cfg: HostConfig, sessionId: string, projectId: string, unitId: string): void {
  webadmin.placeProject(cfg, sessionId, projectId, unitId);
}

/** Remove an organization unit per its disposition (migrate/alternative/absorb/
 *  cascade); forwards to web_admin_orchestrator.removeUnit. */
function adminRemoveUnit(cfg: HostConfig, sessionId: string, unitId: string, disposition: UnitDisposition): void {
  webadmin.removeUnit(cfg, sessionId, unitId, disposition);
}

/** The org-unit + project + relation graph in the caller's scope (landscape:read);
 *  forwards to landscape_orchestrator.generate. */
function adminGetLandscape(cfg: HostConfig, sessionId: string): LandscapeGraphModel {
  return generateLandscape(cfg, sessionId);
}

/** The instance health report (operations:read); forwards to
 *  operations_orchestrator.getHealthReport. */
function adminGetHealth(cfg: HostConfig, sessionId: string): InstanceHealthReport {
  return getHealthReport(cfg, sessionId);
}

/** Resource usage snapshots (operations:read); forwards to
 *  operations_orchestrator.getUsage. The router wraps them as { usage }. */
function adminGetUsage(cfg: HostConfig, sessionId: string): ResourceUsageSnapshot[] {
  return getUsage(cfg, sessionId);
}

/** Pending approval requests in the caller's scope (approval:decide); forwards to
 *  project_lifecycle_orchestrator.listPendingRequests. The router wraps them as
 *  { requests }. */
function adminListApprovals(cfg: HostConfig, sessionId: string): ApprovalRequest[] {
  return listPendingRequests(cfg, sessionId);
}

/** Accepted body of POST /web/admin/approvals/decide, named in every 400 so a caller can fix it. */
const APPROVAL_DECIDE_FIELDS_MESSAGE =
  'Body must be JSON {"requestId": string, "approved": boolean, "reason"?: string}.';

/** Decide a pending approval request; forwards the decision the router decoded
 *  to project_lifecycle_orchestrator.decideRequest, which sets decidedBy from the
 *  session principal and refuses self-approval. */
function adminDecideApproval(cfg: HostConfig, sessionId: string, decision: ApprovalDecision): ApprovalRequest {
  return decideRequest(cfg, sessionId, decision);
}

/** The optional {scopeKind, scopeId} pair from a request body (role bindings). */
function bodyScope(body: Body): { scopeKind?: ScopeKind; scopeId?: string } {
  return {
    scopeKind: body?.scopeKind ? (String(body.scopeKind) as ScopeKind) : undefined,
    scopeId: body?.scopeId !== undefined ? String(body.scopeId) : undefined,
  };
}

/** List permission roles; forwards to web_admin_orchestrator.listRoles. */
function adminListRoles(cfg: HostConfig, sessionId: string): Role[] {
  return webadmin.listRoles(cfg, sessionId);
}

/** Create a permission role; forwards to web_admin_orchestrator.createRole. */
function adminCreateRole(cfg: HostConfig, sessionId: string, role: Role): Role {
  return webadmin.createRole(cfg, sessionId, role);
}

/** Update a permission role; forwards to web_admin_orchestrator.updateRole. */
function adminUpdateRole(cfg: HostConfig, sessionId: string, role: Role): Role {
  return webadmin.updateRole(cfg, sessionId, role);
}

/** Delete a permission role by id; forwards to web_admin_orchestrator.deleteRole. */
function adminDeleteRole(cfg: HostConfig, sessionId: string, roleId: string): void {
  webadmin.deleteRole(cfg, sessionId, roleId);
}

/** Bind a role to a user at a scope; forwards to web_admin_orchestrator.bindRole. */
function adminBindRole(cfg: HostConfig, sessionId: string, userId: string, roleId: string, scopeKind?: ScopeKind, scopeId?: string): HostedUserRecord {
  return webadmin.bindRole(cfg, sessionId, userId, roleId, scopeKind, scopeId);
}

/** Unbind a role from a user at a scope; forwards to web_admin_orchestrator.unbindRole. */
function adminUnbindRole(cfg: HostConfig, sessionId: string, userId: string, roleId: string, scopeKind?: ScopeKind, scopeId?: string): HostedUserRecord {
  return webadmin.unbindRole(cfg, sessionId, userId, roleId, scopeKind, scopeId);
}

/** List permission assignments filtered by scope/subject; forwards to
 *  web_admin_orchestrator.listAssignments. */
function adminListAssignments(
  cfg: HostConfig,
  sessionId: string,
  scopeKind?: ScopeKind,
  scopeId?: string,
  subjectKind?: 'user' | 'everyone',
  subjectId?: string,
): PermissionAssignment[] {
  return webadmin.listAssignments(cfg, sessionId, scopeKind, scopeId, subjectKind, subjectId);
}

/** Explain one user's effective permission for a capability at a unit, project or
 *  subsystem scope ("why can or can't they"); forwards to web_admin_orchestrator.explainPermission. */
function adminExplainPermission(
  cfg: HostConfig,
  sessionId: string,
  userId: string,
  capability: string,
  scopeKind: ScopeKind,
  scopeId?: string,
): EffectivePermission {
  return webadmin.explainPermission(cfg, sessionId, userId, capability, scopeKind, scopeId ?? '');
}

/** Upsert a permission assignment; forwards to web_admin_orchestrator.setAssignment. */
function adminSetAssignment(cfg: HostConfig, sessionId: string, assignment: PermissionAssignment): PermissionAssignment {
  return webadmin.setAssignment(cfg, sessionId, assignment);
}

/** Remove a permission assignment by id; forwards to web_admin_orchestrator.removeAssignment. */
function adminRemoveAssignment(cfg: HostConfig, sessionId: string, assignmentId: string): void {
  webadmin.removeAssignment(cfg, sessionId, assignmentId);
}

// ── Web project-lifecycle plane (session-scoped /web/projects*) ──────────────
//
// The human project-lifecycle surface of the unified web UI on the PUBLIC data
// plane. Each thin portal handler takes the browser session id and forwards to
// the web project orchestrator (webproject.ts): projectList is a scoped read owned
// there; create/lock/destroy forward to the admin orchestrator with the
// session as the credential, so its per-action grant-scope authorization applies
// UNCHANGED (a caller lacking the grant is refused with AdminAuthError → 403).
// Cookie-authenticated POSTs are CSRF-gated in http.ts (routeData) like /web/logout.

/** List the projects the caller can manage, each annotated with its home unit;
 *  forwards to web_project_orchestrator.listProjects. */
function projectList(cfg: HostConfig, sessionId: string): HostedProjectRecord[] {
  return webproject.listProjects(cfg, sessionId);
}

/** Create a project placed in the REQUIRED owner unit, optionally with a
 *  profile selection; forwards to web_project_orchestrator.createProject, which
 *  routes through the policy-aware initialization (missing/unknown unit and
 *  policy violations reject upstream). Answers the GovernedProjectCreation: the
 *  record with the impact of every pack and of the governing-profile step the
 *  instance policy applied, which the SPA shows after creation. */
function projectCreate(
  cfg: HostConfig,
  sessionId: string,
  id: string,
  unitId: string,
  profileSelection?: ProjectProfileSelection,
): GovernedProjectCreation {
  return webproject.createProject(cfg, sessionId, id, unitId, profileSelection);
}

/** Lock a project; forwards to web_project_orchestrator.lockProject. */
function projectLock(cfg: HostConfig, sessionId: string, projectId: string): ProjectActionOutcome {
  return webproject.lockProject(cfg, sessionId, projectId);
}

/** Destroy a project; forwards to web_project_orchestrator.destroyProject. */
function projectDestroy(cfg: HostConfig, sessionId: string, id: string): void {
  webproject.destroyProject(cfg, sessionId, id);
}

// ── Project ops plane (packs / policy / producers / git / audit / exposure) ──
//
// Thin portal handlers forwarding to the project ops orchestrator with the
// session as the credential; the OWNING orchestrators re-apply the exact
// permission-rules authorization (instance-level project:admin for the global/instance
// surfaces; project:admin / project:write / project:read over the project for
// its surfaces). Cookie POSTs are CSRF-gated in http.ts like /web/logout.

const q = (url: URL, name: string): string | undefined => url.searchParams.get(name) ?? undefined;
/** The `projectId` query parameter; a missing one is refused by name, so a wrong
 *  parameter name never reads as a forbidden project. */
const projectIdParam = (url: URL): string => {
  const id = url.searchParams.get('projectId');
  if (id) return id;
  throw new Error(url.searchParams.has('project')
    ? 'The `projectId` query parameter is required (this request sent `project`).'
    : 'The `projectId` query parameter is required.');
};

/** The raw uploaded .wpack archive bytes (http.ts reads the raw body as a Buffer
 *  for the upload routes); a non-buffer body is a 400-mapped client error. */
function archiveBody(body: unknown): Uint8Array {
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) return body;
  throw new Error('expected a raw application/zip request body');
}

/** Optional X-Wairon-Pack-Name override header; the envelope name is used when absent. */
function packNameOverride(req: IncomingMessage): string | undefined {
  const h = req.headers['x-wairon-pack-name'];
  const v = Array.isArray(h) ? h[0] : h;
  return v && v.trim() ? v.trim() : undefined;
}

function opsListGlobalPacks(cfg: HostConfig, sessionId: string): PackDescriptor[] {
  return projectops.listGlobalPacks(cfg, sessionId);
}
function opsInstallGlobalPack(cfg: HostConfig, sessionId: string, name: string, content: string): PackDescriptor {
  return projectops.installGlobalPack(cfg, sessionId, name, content);
}
function opsRemoveGlobalPack(cfg: HostConfig, sessionId: string, name: string): void {
  projectops.removeGlobalPack(cfg, sessionId, name);
}
function opsListProjectPacks(cfg: HostConfig, sessionId: string, project: string): PackDescriptor[] {
  return projectops.listProjectPacks(cfg, sessionId, project);
}
function opsInstallProjectPack(cfg: HostConfig, sessionId: string, project: string, name: string, content: string): PackDescriptor {
  return projectops.installProjectPack(cfg, sessionId, project, name, content);
}
function opsRemoveProjectPack(cfg: HostConfig, sessionId: string, project: string, name: string): void {
  projectops.removeProjectPack(cfg, sessionId, project, name);
}
// ZIP (.wpack) archive installs: the raw application/zip body is the archive; the
// name comes from the envelope, or the optional X-Wairon-Pack-Name override.
function opsInstallGlobalPackArchive(cfg: HostConfig, sessionId: string, archive: Uint8Array, name?: string): PackDescriptor {
  return projectops.installGlobalPackArchive(cfg, sessionId, archive, name);
}
function opsInstallProjectPackArchive(cfg: HostConfig, sessionId: string, project: string, archive: Uint8Array, name?: string): PackDescriptor {
  return projectops.installProjectPackArchive(cfg, sessionId, project, archive, name);
}

// ── Spec-tree transfer (.waitree) ────────────────────────────────────────────
// The browser half of local↔hosted migration: download the whole tree, or
// replace it from an uploaded archive. Export answers raw bytes (the archive IS
// the payload; the router writes them); import takes a raw application/zip body
// like the pack upload.

/** GET /web/projects/tree/export?projectId=[&includeDerived=1][&allowPartial=1] — project:read.
 *  `allowPartial` is forwarded to project_ops_orchestrator.exportProjectTree but is not
 *  (yet) declared on this method's contract. */
function opsExportProjectTree(
  cfg: HostConfig,
  sessionId: string,
  project: string,
  includeDerived?: boolean,
  allowPartial?: boolean,
): TreeExportResult {
  return projectops.exportProjectTree(cfg, sessionId, project, includeDerived, allowPartial);
}

/** POST /web/projects/tree/import?projectId=[&replace=1] — project:admin, raw zip body. */
function opsImportProjectTree(
  cfg: HostConfig,
  sessionId: string,
  project: string,
  archive: Uint8Array,
  replaceExisting?: boolean,
): TreeImportResult {
  return projectops.importProjectTree(cfg, sessionId, project, archive, replaceExisting);
}
// Stage B+C: the selectable-profile catalog and server-global pack adoption.
function opsListAvailableProfiles(cfg: HostConfig, sessionId: string): AvailableProfile[] {
  return projectops.listAvailableProfiles(cfg, sessionId);
}
function opsListAdoptableProjectPacks(cfg: HostConfig, sessionId: string, project: string): PackDescriptor[] {
  return projectops.listAdoptableProjectPacks(cfg, sessionId, project);
}
function opsAdoptProjectPack(cfg: HostConfig, sessionId: string, project: string, name: string): PackDescriptor {
  return projectops.adoptProjectPack(cfg, sessionId, project, name);
}
/** POST /web/projects/packs/impact { projectId, name, content? } — what installing
 *  (content given) or adopting (content omitted) a declarative pack would change,
 *  writing nothing (project:read); forwards to project_ops_orchestrator. The SPA
 *  shows it before projectPackInstall / projectPackAdopt and asks. */
function projectPackImpact(cfg: HostConfig, sessionId: string, project: string, name: string, content?: string): PackImpact {
  return projectops.previewProjectPack(cfg, sessionId, project, name, content);
}
/** POST /web/projects/packs/removal-impact { projectId, name } — what removing a
 *  registered pack would change, writing nothing (project:read); the SPA shows it
 *  before projectPackRemove and asks. */
function projectPackRemovalImpact(cfg: HostConfig, sessionId: string, project: string, name: string): PackImpact {
  return projectops.previewProjectPackRemoval(cfg, sessionId, project, name);
}
function opsGetPackPolicy(cfg: HostConfig, sessionId: string): InstancePackPolicy {
  return projectops.getPackPolicy(cfg, sessionId);
}
function opsSetPackPolicy(cfg: HostConfig, sessionId: string, policy: InstancePackPolicy): InstancePackPolicy {
  return projectops.setPackPolicy(cfg, sessionId, policy);
}
function opsPolicyEvaluate(cfg: HostConfig, sessionId: string, projectId: string): PolicyEvaluationResult {
  return projectops.evaluateProjectPolicy(cfg, sessionId, projectId);
}
function opsPolicyReconcile(cfg: HostConfig, sessionId: string, projectId: string): PolicyEvaluationResult {
  return projectops.reconcileProjectPolicy(cfg, sessionId, projectId);
}
function opsGetProjectConfig(cfg: HostConfig, sessionId: string, projectId: string): ProjectConfigView {
  return projectops.getProjectConfig(cfg, sessionId, projectId);
}
function opsSetProjectConfig(cfg: HostConfig, sessionId: string, projectId: string, projectType: string): ProjectConfigView {
  return projectops.setProjectType(cfg, sessionId, projectId, projectType);
}
// The project-scoped profile catalog (built-ins + the project's own packs +
// server-global packs still needing adoption). Same envelope key as
// opsListAvailableProfiles (/web/admin/profiles) — the client's list-unwrapping
// helper reads both routes through the same 'profiles' key.
function opsListProjectProfiles(cfg: HostConfig, sessionId: string, project: string): AvailableProfile[] {
  return projectops.listProjectProfiles(cfg, sessionId, project);
}
function opsListProducers(cfg: HostConfig, sessionId: string, project: string): ProducerConfig[] {
  return projectops.listProducers(cfg, sessionId, project);
}
function opsConfigureProducer(cfg: HostConfig, sessionId: string, project: string, target: string, parentPageId: string): void {
  projectops.configureProducer(cfg, sessionId, project, target, parentPageId);
}
function opsRemoveProducer(cfg: HostConfig, sessionId: string, project: string, target: string): void {
  projectops.removeProducer(cfg, sessionId, project, target);
}
async function opsRunProducer(cfg: HostConfig, sessionId: string, project: string, target: string): Promise<void> {
  await projectops.produceProducer(cfg, sessionId, project, target);
}
function opsGitStatus(cfg: HostConfig, sessionId: string, project: string): GitBackingStatus {
  return projectops.getGitBinding(cfg, sessionId, project);
}
/** Bind the project's real repo. `pat` is forwarded to project_ops_orchestrator.enableGit
 *  but is not (yet) declared on this method's contract. */
function opsGitBind(cfg: HostConfig, sessionId: string, project: string, remote: string, branch: string, pat?: string): HostedProjectRecord {
  return projectops.enableGit(cfg, sessionId, project, remote, branch, pat);
}
function opsGitUnbind(cfg: HostConfig, sessionId: string, project: string): void {
  projectops.disableGit(cfg, sessionId, project);
}
function opsGitSync(cfg: HostConfig, sessionId: string, project: string): void {
  projectops.syncGit(cfg, sessionId, project);
}
function opsGitCommit(cfg: HostConfig, sessionId: string, project: string, subsystem?: string, message?: string): GitPublish {
  return projectops.commitProject(cfg, sessionId, project, subsystem, message);
}
function opsGitSyncConfig(cfg: HostConfig, sessionId: string, project: string, periodicSyncMinutes?: number, skipIfClean?: boolean): void {
  projectops.configureGitSync(cfg, sessionId, project, periodicSyncMinutes, skipIfClean);
}
function opsListGitBacking(cfg: HostConfig, sessionId: string): GitBackingBinding[] {
  return projectops.listBackingBindings(cfg, sessionId);
}
/** Bind a container-level backup repo. `pat` is forwarded to
 *  project_ops_orchestrator.bindBackingScope but is not (yet) declared on this
 *  method's contract. */
function opsBindGitBacking(cfg: HostConfig, sessionId: string, binding: GitBackingBinding, pat?: string): GitBackingBinding {
  return projectops.bindBackingScope(cfg, sessionId, binding, pat);
}
function opsUnbindGitBacking(cfg: HostConfig, sessionId: string, bindingId: string): void {
  projectops.unbindBackingScope(cfg, sessionId, bindingId);
}
function opsSyncGitBacking(cfg: HostConfig, sessionId: string, bindingId: string): boolean {
  return projectops.syncBackingScope(cfg, sessionId, bindingId);
}
/** Build an AuditQuery from the viewer's query params (all optional). */
function auditQueryFrom(url: URL): AuditQuery {
  const query: AuditQuery = {};
  const projectId = q(url, 'projectId');
  const actorUserId = q(url, 'actorUserId');
  const category = q(url, 'category');
  const action = q(url, 'action');
  const outcome = q(url, 'outcome');
  const minimumLevel = q(url, 'minimumLevel');
  const from = q(url, 'from');
  const to = q(url, 'to');
  const limit = q(url, 'limit');
  if (projectId) query.projectId = projectId;
  if (actorUserId) query.actorUserId = actorUserId;
  if (category) query.category = category;
  if (action) query.action = action;
  if (outcome) query.outcome = outcome;
  if (minimumLevel) query.minimumLevel = minimumLevel;
  if (from) query.from = from;
  if (to) query.to = to;
  if (limit !== undefined) query.limit = Number(limit);
  return query;
}
function opsAuditQuery(cfg: HostConfig, sessionId: string, query: AuditQuery): AuditEvent[] {
  return projectops.queryAuditEvents(cfg, sessionId, query);
}
function opsAuditCount(cfg: HostConfig, sessionId: string, query: AuditQuery): number {
  return projectops.countAuditEvents(cfg, sessionId, query);
}
function opsGetExposure(cfg: HostConfig, sessionId: string): HostExposurePolicy {
  return projectops.getExposurePolicy(cfg, sessionId);
}
function opsSetExposure(cfg: HostConfig, sessionId: string, policy: HostExposurePolicy): HostExposurePolicy {
  return projectops.setExposurePolicy(cfg, sessionId, policy);
}

// ── Review and approval settings (session-scoped /web/projects/review*, /web/projects/approval-settings, /web/admin/approval-default) ──

/** What the human reviewing a project's design is shown; forwards to web_project_orchestrator.review. */
function getProjectReview(cfg: HostConfig, sessionId: string, projectId: string): DevReviewState {
  return webproject.review(cfg, sessionId, projectId);
}

/** The human's Approve of a project's design as it stands; forwards to web_project_orchestrator.approve. */
function approveProjectDesign(cfg: HostConfig, sessionId: string, projectId: string): DesignReview {
  return webproject.approve(cfg, sessionId, projectId);
}

/** The approval settings in force for a project; forwards to web_project_orchestrator.approvalSettings. */
function getProjectApprovalSettings(cfg: HostConfig, sessionId: string, projectId: string): ApprovalSettings {
  return webproject.approvalSettings(cfg, sessionId, projectId);
}

/** Change a project's own approval settings; forwards to web_project_orchestrator.configureApprovalSettings. */
function setProjectApprovalSettings(
  cfg: HostConfig,
  sessionId: string,
  projectId: string,
  change: ApprovalSettingsOverride,
  reset?: boolean,
): ApprovalSettings {
  return webproject.configureApprovalSettings(cfg, sessionId, projectId, change, reset);
}

/** Read the instance approval default; forwards to project_ops_orchestrator.getApprovalDefault. */
function adminGetApprovalDefault(cfg: HostConfig, sessionId: string): HostedApprovalDefault {
  return projectops.getApprovalDefault(cfg, sessionId);
}

/** Change the instance approval default; forwards to project_ops_orchestrator.setApprovalDefault. */
function adminSetApprovalDefault(cfg: HostConfig, sessionId: string, change: HostedApprovalDefault, reset?: boolean): HostedApprovalDefault {
  return projectops.setApprovalDefault(cfg, sessionId, change, reset);
}

/** The fields a request body states as an object, or a refusal naming the field. */
function bodyObject(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${what} must be an object`);
  return value as Record<string, unknown>;
}

/**
 * Route one web UI request to the orchestrator and write the HTTP response,
 * managing the session cookie on the response. Owns its own error → status mapping
 * (401 unauthenticated, 403 forbidden, 404 unknown, 400 otherwise) so a fault never
 * escapes as an unhandled rejection. Called by http.ts (routeData) after gating on
 * exposure.webUiEnabled, extracting the credential, and enforcing CSRF. `body` is
 * the parsed request body; `ctx.sessionId` is the resolved credential (cookie or
 * bearer) presented for session-scoped routes; `ctx.secureCookie` decides Secure.
 */
export async function handleWebRequest(
  cfg: HostConfig,
  req: IncomingMessage,
  res: ServerResponse,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any,
  url: URL,
  ctx: { sessionId: string | null; secureCookie: boolean },
): Promise<void> {
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); // ['web', ...] or []
  const sessionId = ctx.sessionId ?? '';
  try {
    // GET / (or any in-app client route that isn't a /web/* API path) — the
    // single-page app document. http.ts only forwards genuine browser navigations
    // (GET + Accept: text/html) here, so this SPA history-fallback lets BrowserRouter
    // deep links (/projects, /admin/…) survive a refresh or a shared link.
    if (req.method === 'GET' && (url.pathname === '/' || parts[0] !== 'web')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(serveApp(url.pathname));
      return;
    }

    // GET /web/dev-login — DEV MODE ONLY. Mint/reuse the local-developer session,
    // set the cookie, and land on '/'. http.ts mounts this route only under devMode
    // (it 404s otherwise), and startDevSession itself refuses outside devMode, so it
    // can never establish a session in a hosted deployment.
    if (req.method === 'GET' && parts.length === 2 && parts[1] === 'dev-login') {
      const devSessionId = startDevSession(cfg);
      res.writeHead(302, {
        'set-cookie': setSessionCookie(devSessionId, ctx.secureCookie),
        location: '/',
      });
      res.end();
      return;
    }

    // POST /web/sso/start  { providerId, redirectUri } → { url }; also installs the
    // short-lived HttpOnly nonce cookie that binds this browser to the flow.
    if (req.method === 'POST' && parts.length === 3 && parts[1] === 'sso' && parts[2] === 'start') {
      const started = await startSignIn(cfg, body?.providerId as string, body?.redirectUri as string, body?.silent === true);
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': setNonceCookie(started.nonce, ctx.secureCookie),
      });
      res.end(JSON.stringify({ url: started.url }));
      return;
    }

    // GET /web/sso/callback?state=&code= → require the nonce cookie to match the
    // signed state, then set the session cookie, clear the nonce cookie, land on /.
    if (req.method === 'GET' && parts.length === 3 && parts[1] === 'sso' && parts[2] === 'callback') {
      // The provider answered with an error instead of a code (login_required after a
      // silent start, access_denied): no session is created, and the browser returns to
      // the login screen with the reason — never an error page.
      const providerError = url.searchParams.get('error');
      if (providerError && !url.searchParams.get('code')) {
        const reason = /^[a-z_]{1,64}$/.test(providerError) ? providerError : 'sign_in_failed';
        res.writeHead(302, {
          'set-cookie': clearNonceCookie(ctx.secureCookie),
          location: `/?sso_error=${encodeURIComponent(reason)}`,
        });
        res.end();
        return;
      }
      const newSessionId = await completeSignIn(
        cfg,
        url.searchParams.get('state') ?? '',
        url.searchParams.get('code') ?? '',
        ssoNonceCookieValue(req),
      );
      res.writeHead(302, {
        'set-cookie': [setSessionCookie(newSessionId, ctx.secureCookie), clearNonceCookie(ctx.secureCookie)],
        location: '/',
      });
      res.end();
      return;
    }

    // GET /web/login-options → the pre-auth sign-in methods the login screen
    // renders from. UNAUTHENTICATED (no session, no CSRF — it is a GET) and
    // 404-gated with every /web route on exposure.webUiEnabled in http.ts. The
    // payload carries only the password-login flag and enabled-provider
    // { id, displayName } pairs — never secrets, clientIds, or endpoint config.
    if (req.method === 'GET' && parts.length === 2 && parts[1] === 'login-options') {
      return sendJson(res, 200, getLoginOptions(cfg));
    }

    // POST /web/login { user, password } → built-in super-admin password sign-in.
    // ESTABLISHES a session (no prior cookie exists to ride), so it is NOT in the
    // cookie-mutation CSRF set — like the SSO callback, trust anchors on the
    // credential itself. Gated (with every /web route) on exposure.webUiEnabled.
    if (req.method === 'POST' && parts.length === 2 && parts[1] === 'login') {
      const loginSessionId = loginWithPassword(cfg, String(body?.user ?? ''), String(body?.password ?? ''));
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': setSessionCookie(loginSessionId, ctx.secureCookie),
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // POST /web/logout → end this session and clear the cookie.
    if (req.method === 'POST' && parts.length === 2 && parts[1] === 'logout') {
      signOut(cfg, sessionId);
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': clearSessionCookie(ctx.secureCookie) });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // POST /web/logout-all → revoke all of the caller's sessions and clear the cookie.
    if (req.method === 'POST' && parts.length === 2 && parts[1] === 'logout-all') {
      signOutEverywhere(cfg, sessionId);
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': clearSessionCookie(ctx.secureCookie) });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // GET /web/context → the session-principal context.
    if (req.method === 'GET' && parts.length === 2 && parts[1] === 'context') {
      return sendJson(res, 200, getCurrentContext(cfg, sessionId));
    }

    // GET /web/graph?tier=&projectId=&level= → the level-of-detail graph.
    if (req.method === 'GET' && parts.length === 2 && parts[1] === 'graph') {
      const tier = url.searchParams.get('tier') ?? 'landscape';
      const projectId = tier === 'project' ? projectIdParam(url) : (url.searchParams.get('projectId') ?? '');
      const level = Number(url.searchParams.get('level') ?? '0');
      return sendJsonTagged(req, res, await getGraph(cfg, sessionId, tier, projectId, level));
    }

    // GET /web/canvas?projectId= → one authorized project's interactive canvas HTML.
    // The web UI shell embeds this per selected project via a same-origin iframe,
    // reusing the SAME canvas engine as the static export. Cross-project → 403.
    if (req.method === 'GET' && parts.length === 2 && parts[1] === 'canvas') {
      const projectId = projectIdParam(url);
      const canvasHtml = getProjectCanvas(cfg, sessionId, projectId);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(canvasHtml);
      return;
    }

    // GET /web/canvas-model?projectId= → the same authorized project's CanvasModel
    // as JSON (the data sibling of /web/canvas). Lets the React app mount the shared
    // canvas renderer directly rather than iframing the HTML. Cross-project → 403.
    if (req.method === 'GET' && parts.length === 2 && parts[1] === 'canvas-model') {
      const projectId = projectIdParam(url);
      return sendJsonTagged(req, res, await getProjectCanvasModel(cfg, sessionId, projectId));
    }

    // GET /web/dev/status → what did not load of the dev server's family (unreadable
    // members, each with its reason). DEV MODE ONLY: under a hosted instance the
    // route does not exist.
    if (cfg.devMode === true && req.method === 'GET' && parts.length === 3 && parts[1] === 'dev' && parts[2] === 'status') {
      return sendJson(res, 200, getDevStatus(cfg, sessionId));
    }

    // The dev cockpit's routes — DEV MODE ONLY, mounted nowhere else: the served project's review,
    // the human's Approve, the approval settings, and the commands the CLI handed the server.
    // The session is authenticated by the orchestrator exactly as the other /web routes are.
    // GET /web/dev/review?member= → what the reviewing human is shown.
    if (cfg.devMode === true && req.method === 'GET' && parts.length === 3 && parts[1] === 'dev' && parts[2] === 'review') {
      const member = new URL(req.url ?? '/', 'http://local').searchParams.get('member');
      return sendJson(res, 200, getDevReview(cfg, sessionId, member === null || member === '' ? undefined : member));
    }
    // GET /web/dev/approval-settings → the approval settings in force, each with its level.
    if (cfg.devMode === true && req.method === 'GET' && parts.length === 3 && parts[1] === 'dev' && parts[2] === 'approval-settings') {
      return sendJson(res, 200, getDevApprovalSettings(cfg, sessionId));
    }
    // POST /web/dev/approval-settings { level, change, reset? } → the settings now in force.
    if (cfg.devMode === true && req.method === 'POST' && parts.length === 3 && parts[1] === 'dev' && parts[2] === 'approval-settings') {
      const level = String(body?.level ?? '');
      if (level !== 'project' && level !== 'machine') throw new Error('level must be "project" or "machine"');
      const change = body?.change;
      if (change === null || typeof change !== 'object' || Array.isArray(change)) throw new Error('change must be an object');
      return sendJson(res, 200, setDevApprovalSettings(cfg, sessionId, level, change as ApprovalSettingsOverride, body?.reset === true));
    }
    // POST /web/dev/review/approve { member? } → the human's approval, as recorded.
    if (cfg.devMode === true && req.method === 'POST' && parts.length === 4 && parts[1] === 'dev' && parts[2] === 'review' && parts[3] === 'approve') {
      return sendJson(res, 200, approveDevDesign(cfg, sessionId, memberOf(body)));
    }
    // GET /web/dev/approval → the served project's approval state (the lock bar and the lock confirmation).
    if (cfg.devMode === true && req.method === 'GET' && parts.length === 3 && parts[1] === 'dev' && parts[2] === 'approval') {
      return sendJson(res, 200, getDevApproval(cfg, sessionId));
    }
    // POST /web/dev/commands { command, member? } → { command, ok, output }.
    if (cfg.devMode === true && req.method === 'POST' && parts.length === 3 && parts[1] === 'dev' && parts[2] === 'commands') {
      return sendJson(res, 200, await runDevCommand(
        cfg,
        sessionId,
        String(body?.command ?? ''),
        memberOf(body),
      ));
    }
    // GET /web/dev/upgrade → { trees, runningMajor, uncommitted, command } | null.
    if (cfg.devMode === true && req.method === 'GET' && parts.length === 3 && parts[1] === 'dev' && parts[2] === 'upgrade') {
      return sendJson(res, 200, getDevUpgrade(cfg, sessionId));
    }
    // POST /web/dev/upgrade { report } → { command, ok, output }.
    if (cfg.devMode === true && req.method === 'POST' && parts.length === 3 && parts[1] === 'dev' && parts[2] === 'upgrade') {
      return sendJson(res, 200, await runDevUpgrade(cfg, sessionId, body?.report === true));
    }
    // POST /web/dev/open { file, line? } → { opened, editor?, reason? }.
    if (cfg.devMode === true && req.method === 'POST' && parts.length === 3 && parts[1] === 'dev' && parts[2] === 'open') {
      return sendJson(res, 200, await openDevSource(
        cfg,
        sessionId,
        typeof body?.file === 'string' ? body.file : '',
        typeof body?.line === 'number' && Number.isInteger(body.line) ? body.line : undefined,
      ));
    }
    // POST /web/dev/family { action, args, options, report } → { command, ok, output }. The orchestrator
    // checks the command against its action's shape; the body is passed on as decoded.
    if (cfg.devMode === true && req.method === 'POST' && parts.length === 3 && parts[1] === 'dev' && parts[2] === 'family') {
      return sendJson(res, 200, await runDevFamilyCommand(cfg, sessionId, {
        action: String(body?.action ?? '') as DevFamilyAction,
        args: Array.isArray(body?.args) ? (body.args as string[]) : [],
        options: body?.options && typeof body.options === 'object' && !Array.isArray(body.options) ? (body.options as Record<string, string>) : {},
        report: body?.report === true,
      }));
    }

    // GET /web/projects/externals?projectId= → one authorized project's relation
    // health: its externals status, one entry per external. Cross-project → 403.
    if (req.method === 'GET' && parts.length === 3 && parts[1] === 'projects' && parts[2] === 'externals') {
      const projectId = projectIdParam(url);
      return sendJson(res, 200, { externals: getProjectExternals(cfg, sessionId, projectId) });
    }

    // GET /web/projects/members?projectId= → the members one authorized project declares,
    // one row per member, read without validating. Cross-project → 403.
    if (req.method === 'GET' && parts.length === 3 && parts[1] === 'projects' && parts[2] === 'members') {
      const projectId = projectIdParam(url);
      return sendJson(res, 200, getProjectMembers(cfg, sessionId, projectId));
    }

    // GET /web/projects/network?projectId= → one authorized project's network
    // view (the canvas's network view): networks, workloads, gateways and the
    // allowed flows per workload pair, derived from the design. Cross-project → 403.
    if (req.method === 'GET' && parts.length === 3 && parts[1] === 'projects' && parts[2] === 'network') {
      const projectId = projectIdParam(url);
      return sendJson(res, 200, getProjectNetwork(cfg, sessionId, projectId));
    }

    // GET /web/openapi?projectId= → the project's full public surface as an
    // interactive Swagger UI page (owner view — all audiences). Cross-project → 403.
    if (req.method === 'GET' && parts.length === 2 && parts[1] === 'openapi') {
      const projectId = projectIdParam(url);
      const spec = url.searchParams.get('spec') ?? undefined;
      const html = getProjectOpenApi(cfg, sessionId, projectId, spec);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // ── Agent-token self-service (any signed-in user) ────────────────────────
    // GET /web/tokens → list the caller's OWN minted MCP tokens (redacted). A read,
    // so it carries no CSRF requirement (only cookie-auth POSTs are gated above).
    if (req.method === 'GET' && parts.length === 2 && parts[1] === 'tokens') {
      return sendJson(res, 200, { tokens: listAgentTokens(cfg, sessionId) });
    }
    // POST /web/tokens { projectId, write } → mint a single-project MCP token for an
    // AI agent. mintProjectToken forwards to the identity orchestrator's self-service
    // mint, which authorizes strictly against the caller's own access to that project
    // and OWNS the token to the caller. The plaintext token is returned once. Web-UI
    // login and MCP tokens are separate credentials (the token is owned by the human).
    if (req.method === 'POST' && parts.length === 2 && parts[1] === 'tokens') {
      const token = mintAgentToken(cfg, sessionId, String(body?.projectId ?? ''), body?.write === true);
      return sendJson(res, 201, { token });
    }
    // POST /web/tokens/revoke { id } → revoke a minted MCP token the caller OWNS.
    if (req.method === 'POST' && parts.length === 3 && parts[1] === 'tokens' && parts[2] === 'revoke') {
      revokeAgentToken(cfg, sessionId, String(body?.id ?? ''));
      return sendJson(res, 200, { ok: true });
    }

    // ── Project-lifecycle self-management (session-scoped) ───────────────────
    // The human project-lifecycle surface: list the projects the caller may manage
    // and create / lock / destroy within their grant scope. projectList is
    // a scoped read owned by the web project orchestrator; the mutations forward to
    // the admin orchestrator with the session as the credential (per-action grant
    // scope enforced there — a caller lacking the grant is refused 403). Cookie POSTs
    // are CSRF-gated in http.ts (routeData) exactly like /web/logout.
    if (parts.length >= 2 && parts[1] === 'projects') {
      // GET /web/projects — the projects the caller may manage (scoped).
      if (req.method === 'GET' && parts.length === 2) {
        return sendJson(res, 200, { projects: projectList(cfg, sessionId) });
      }
      // POST /web/projects { id, unitId? } — create a project (project:create scope).
      if (req.method === 'POST' && parts.length === 2) {
        return sendJson(
          res,
          201,
          projectCreate(
            cfg,
            sessionId,
            String(body?.id ?? ''),
            String(body?.unitId ?? ''),
            body?.profileSelection as ProjectProfileSelection | undefined,
          ),
        );
      }
      // POST /web/projects/lock { projectId } — the lock, an action: refused naming what is missing until the design is approved on its review page.
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'lock') {
        return sendJson(res, 200, projectLock(cfg, sessionId, String(body?.projectId ?? '')));
      }
      // GET /web/projects/review?projectId= — what the human reviewing the design is shown (project:read).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'review') {
        return sendJson(res, 200, getProjectReview(cfg, sessionId, projectIdParam(url)));
      }
      // POST /web/projects/review/approve { projectId } — the human's Approve (approval:decide over the project).
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'review' && parts[3] === 'approve') {
        const approvedProject = String(body?.projectId ?? '');
        const review = approveProjectDesign(cfg, sessionId, approvedProject);
        // The review pages open on this project (another reviewer's, an agent's wait) read it again.
        publishNudge('project:' + approvedProject);
        return sendJson(res, 200, review);
      }
      // GET /web/projects/approval-settings?projectId= — the settings in force, each with its level (project:read).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'approval-settings') {
        return sendJson(res, 200, getProjectApprovalSettings(cfg, sessionId, projectIdParam(url)));
      }
      // POST /web/projects/approval-settings { projectId, change, reset? } — the project's own override (project:admin).
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'approval-settings') {
        const change = bodyObject(body?.change, 'change') as ApprovalSettingsOverride;
        return sendJson(res, 200, setProjectApprovalSettings(cfg, sessionId, String(body?.projectId ?? ''), change, body?.reset === true));
      }
      // POST /web/projects/destroy { id } — deregister (project:destroy scope).
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'destroy') {
        projectDestroy(cfg, sessionId, String(body?.id ?? ''));
        return sendJson(res, 200, { ok: true });
      }

      // ── Per-project ops (packs / policy / producers / git) ────────────────
      // GET /web/projects/packs?projectId= — the project's registered packs (project:read).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'packs') {
        return sendJson(res, 200, { packs: opsListProjectPacks(cfg, sessionId, projectIdParam(url)) });
      }
      // POST /web/projects/packs { projectId, name, content } — declarative install (project:admin).
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'packs') {
        return sendJson(res, 200, opsInstallProjectPack(cfg, sessionId, String(body?.projectId ?? ''), String(body?.name ?? ''), String(body?.content ?? '')));
      }
      // POST /web/projects/packs/upload?projectId= — raw .wpack archive install
      // (project:admin). Body is the application/zip archive; name from the
      // envelope or the X-Wairon-Pack-Name header.
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'packs' && parts[3] === 'upload') {
        return sendJson(res, 200, opsInstallProjectPackArchive(cfg, sessionId, projectIdParam(url), archiveBody(body), packNameOverride(req)));
      }
      // POST /web/projects/packs/remove { projectId, name }
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'packs' && parts[3] === 'remove') {
        opsRemoveProjectPack(cfg, sessionId, String(body?.projectId ?? ''), String(body?.name ?? ''));
        return sendJson(res, 200, { ok: true });
      }
      // POST /web/projects/packs/impact { projectId, name, content? } — the impact
      // of an install (content) or an adoption (no content), writing nothing (project:read).
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'packs' && parts[3] === 'impact') {
        const content = typeof body?.content === 'string' ? body.content : undefined;
        return sendJson(res, 200, projectPackImpact(cfg, sessionId, String(body?.projectId ?? ''), String(body?.name ?? ''), content));
      }
      // POST /web/projects/packs/removal-impact { projectId, name } — the impact of a removal, writing nothing.
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'packs' && parts[3] === 'removal-impact') {
        return sendJson(res, 200, projectPackRemovalImpact(cfg, sessionId, String(body?.projectId ?? ''), String(body?.name ?? '')));
      }
      // GET /web/projects/packs/adoptable?projectId= — the server-global catalog
      // the project may adopt from (project:read).
      if (req.method === 'GET' && parts.length === 4 && parts[2] === 'packs' && parts[3] === 'adoptable') {
        return sendJson(res, 200, { packs: opsListAdoptableProjectPacks(cfg, sessionId, projectIdParam(url)) });
      }
      // POST /web/projects/packs/adopt { projectId, name } — vendor a server-global
      // pack into the project by name (project:admin).
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'packs' && parts[3] === 'adopt') {
        return sendJson(res, 200, opsAdoptProjectPack(cfg, sessionId, String(body?.projectId ?? ''), String(body?.name ?? '')));
      }
      // GET /web/projects/tree/export?projectId=[&includeDerived=1] — download the
      // whole spec tree as a .waitree archive (project:read).
      if (req.method === 'GET' && parts.length === 4 && parts[2] === 'tree' && parts[3] === 'export') {
        const result = opsExportProjectTree(
          cfg,
          sessionId,
          projectIdParam(url),
          q(url, 'includeDerived') === '1',
          q(url, 'allowPartial') === '1',
        );
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-disposition': `attachment; filename="${result.suggestedFileName}"`,
        });
        res.end(Buffer.from(result.archive));
        return;
      }
      // POST /web/projects/tree/import?projectId=[&replace=1] — replace the spec
      // tree from a raw application/zip .waitree body (project:admin).
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'tree' && parts[3] === 'import') {
        return sendJson(
          res,
          200,
          opsImportProjectTree(
            cfg,
            sessionId,
            projectIdParam(url),
            archiveBody(body),
            q(url, 'replace') === '1',
          ),
        );
      }
      // GET /web/projects/config?projectId= — the project's editable config (projectType + lock) (project:read).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'config') {
        return sendJson(res, 200, opsGetProjectConfig(cfg, sessionId, projectIdParam(url)));
      }
      // POST /web/projects/config { projectId, projectType } — set the project-level type (project:write).
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'config') {
        return sendJson(res, 200, opsSetProjectConfig(cfg, sessionId, String(body?.projectId ?? ''), String(body?.projectType ?? '')));
      }
      // GET /web/projects/profiles?projectId= — the profiles selectable FOR ONE
      // PROJECT (built-ins + the project's own registered packs + server-global
      // packs still adoptable on selection) (project:read). The project-type
      // picker reads this instead of the instance-wide /web/admin/profiles catalog.
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'profiles') {
        return sendJson(res, 200, { profiles: opsListProjectProfiles(cfg, sessionId, projectIdParam(url)) });
      }
      // GET /web/projects/policy?projectId= — pack/profile compliance (project:write).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'policy') {
        return sendJson(res, 200, opsPolicyEvaluate(cfg, sessionId, projectIdParam(url)));
      }
      // POST /web/projects/policy/reconcile { projectId }
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'policy' && parts[3] === 'reconcile') {
        return sendJson(res, 200, opsPolicyReconcile(cfg, sessionId, String(body?.projectId ?? '')));
      }
      // GET /web/projects/producers?projectId= — configured producer targets (project:admin).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'producers') {
        return sendJson(res, 200, { producers: opsListProducers(cfg, sessionId, projectIdParam(url)) });
      }
      // POST /web/projects/producers { projectId, target, parentPageId }
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'producers') {
        opsConfigureProducer(cfg, sessionId, String(body?.projectId ?? ''), String(body?.target ?? ''), String(body?.parentPageId ?? ''));
        return sendJson(res, 200, { ok: true });
      }
      // POST /web/projects/producers/remove { projectId, target }
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'producers' && parts[3] === 'remove') {
        opsRemoveProducer(cfg, sessionId, String(body?.projectId ?? ''), String(body?.target ?? ''));
        return sendJson(res, 200, { ok: true });
      }
      // POST /web/projects/producers/run { projectId, target }
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'producers' && parts[3] === 'run') {
        await opsRunProducer(cfg, sessionId, String(body?.projectId ?? ''), String(body?.target ?? ''));
        return sendJson(res, 200, { ok: true });
      }
      // GET /web/projects/git?projectId= — the git-backing status (project:admin).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'git') {
        return sendJson(res, 200, opsGitStatus(cfg, sessionId, projectIdParam(url)));
      }
      // POST /web/projects/git { projectId, remote, branch } — bind the REAL repo.
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'git') {
        const pat = body?.pat ? String(body.pat) : undefined;
        return sendJson(res, 200, opsGitBind(cfg, sessionId, String(body?.projectId ?? ''), String(body?.remote ?? ''), String(body?.branch ?? ''), pat));
      }
      // POST /web/projects/git/disconnect { projectId }
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'git' && parts[3] === 'disconnect') {
        opsGitUnbind(cfg, sessionId, String(body?.projectId ?? ''));
        return sendJson(res, 200, { ok: true });
      }
      // POST /web/projects/git/sync { projectId } — integrate the default branch (project:write).
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'git' && parts[3] === 'sync') {
        opsGitSync(cfg, sessionId, String(body?.projectId ?? ''));
        return sendJson(res, 200, { ok: true });
      }
      // POST /web/projects/git/commit { projectId, subsystem?, message? } — the
      // deliberate .wai/-scoped commit+push (project:write).
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'git' && parts[3] === 'commit') {
        return sendJson(
          res,
          200,
          opsGitCommit(
            cfg,
            sessionId,
            String(body?.projectId ?? ''),
            typeof body?.subsystem === 'string' && body.subsystem ? body.subsystem : undefined,
            typeof body?.message === 'string' && body.message ? body.message : undefined,
          ),
        );
      }
      // POST /web/projects/git/sync-config { projectId, periodicSyncMinutes?, skipIfClean? }
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'git' && parts[3] === 'sync-config') {
        opsGitSyncConfig(
          cfg,
          sessionId,
          String(body?.projectId ?? ''),
          typeof body?.periodicSyncMinutes === 'number' ? body.periodicSyncMinutes : undefined,
          typeof body?.skipIfClean === 'boolean' ? body.skipIfClean : undefined,
        );
        return sendJson(res, 200, { ok: true });
      }
    }

    // ── Admin control-plane, session-scoped (slice 3) ────────────────────────
    // These reuse the EXISTING Phase-6 scoped control-plane functions, passing the
    // browser session id as the credential (a ws_ session resolves to a Principal
    // exactly like a bearer token). Each function authenticates and FILTERS to the
    // caller's grants — a viewer session gets an empty/forbidden result, never
    // another tenant's data. No new authorization surface, just a browser-reachable
    // route onto the same scoped reads the admin API already exposes.
    if (parts.length >= 2 && parts[1] === 'admin') {
      // ── Web admin orchestrator surface (user / IdP / key / org-unit) ───────
      // Each route forwards to webadmin.ts (web_admin_orchestrator), which
      // re-applies the exact control-plane authorization with the session as the
      // credential. Cookie POSTs here are CSRF-gated in http.ts like /web/logout.
      //
      // GET /web/admin/users?project= — scoped user directory (user:admin scope).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'users') {
        const project = url.searchParams.get('project') ?? undefined;
        return sendJson(res, 200, { users: adminListUsers(cfg, sessionId, project) });
      }
      // POST /web/admin/users/status { userId, status }
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'users' && parts[3] === 'status') {
        return sendJson(res, 200, adminSetUserStatus(cfg, sessionId, String(body?.userId ?? ''), String(body?.status ?? '')));
      }
      // POST /web/admin/users { ...HostedUserRecord }
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'users') {
        return sendJson(res, 200, adminUpsertUser(cfg, sessionId, body as HostedUserRecord));
      }
      // GET /web/admin/providers — identity-provider (SSO) configs (instance-admin).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'providers') {
        return sendJson(res, 200, { providers: adminListProviders(cfg, sessionId) });
      }
      // POST /web/admin/providers/remove { id }
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'providers' && parts[3] === 'remove') {
        adminRemoveProvider(cfg, sessionId, String(body?.id ?? ''));
        return sendJson(res, 200, { ok: true });
      }
      // POST /web/admin/providers { ...IdentityProviderConfig }
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'providers') {
        return sendJson(res, 200, adminUpsertProvider(cfg, sessionId, body as IdentityProviderConfig));
      }
      // GET /web/admin/org/units — organization units (instance-admin).
      if (req.method === 'GET' && parts.length === 4 && parts[2] === 'org' && parts[3] === 'units') {
        return sendJson(res, 200, { units: adminListOrgUnits(cfg, sessionId) });
      }
      // GET /web/admin/secrets — configured secret ref NAMES (instance-admin; never values).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'secrets') {
        return sendJson(res, 200, { refs: adminListSecretRefs(cfg, sessionId) });
      }
      // POST /web/admin/secrets { key, value } — set/update an integration secret.
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'secrets') {
        adminSetSecret(cfg, sessionId, String(body?.key ?? ''), String(body?.value ?? ''));
        return sendJson(res, 200, { ok: true });
      }
      // POST /web/admin/org/units { ...OrganizationUnitRecord }
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'org' && parts[3] === 'units') {
        return sendJson(res, 200, adminUpsertOrgUnit(cfg, sessionId, body as OrganizationUnitRecord));
      }
      // POST /web/admin/org/units/remove { unitId, disposition } — dispose of a
      // unit (migrate/alternative/absorb/cascade); never a silent cascade.
      if (req.method === 'POST' && parts.length === 5 && parts[2] === 'org' && parts[3] === 'units' && parts[4] === 'remove') {
        adminRemoveUnit(cfg, sessionId, String(body?.unitId ?? ''), (body?.disposition ?? {}) as UnitDisposition);
        return sendJson(res, 200, { ok: true });
      }
      // POST /web/admin/org/placements { projectId, unitId }
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'org' && parts[3] === 'placements') {
        adminPlaceProject(cfg, sessionId, String(body?.projectId ?? ''), String(body?.unitId ?? ''));
        return sendJson(res, 200, { ok: true });
      }

      // ── Permission roles / assignments / bindings (permission_admin) ──────
      // GET /web/admin/roles — stored (admin-defined) roles (instance-admin upstream).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'roles') {
        return sendJson(res, 200, { roles: adminListRoles(cfg, sessionId) });
      }
      // POST /web/admin/roles { ...Role } — create a role.
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'roles') {
        return sendJson(res, 200, adminCreateRole(cfg, sessionId, body as Role));
      }
      // POST /web/admin/roles/update { ...Role } — update a role's metadata/permissions.
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'roles' && parts[3] === 'update') {
        return sendJson(res, 200, adminUpdateRole(cfg, sessionId, body as Role));
      }
      // POST /web/admin/roles/remove { id } — delete a role (bindings become inert).
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'roles' && parts[3] === 'remove') {
        adminDeleteRole(cfg, sessionId, String(body?.id ?? ''));
        return sendJson(res, 200, { ok: true });
      }
      // POST /web/admin/roles/bind { userId, roleId, scopeKind?, scopeId? }
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'roles' && parts[3] === 'bind') {
        const scope = bodyScope(body);
        return sendJson(res, 200, adminBindRole(cfg, sessionId, String(body?.userId ?? ''), String(body?.roleId ?? ''), scope.scopeKind, scope.scopeId));
      }
      // POST /web/admin/roles/unbind { userId, roleId, scopeKind?, scopeId? }
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'roles' && parts[3] === 'unbind') {
        const scope = bodyScope(body);
        return sendJson(res, 200, adminUnbindRole(cfg, sessionId, String(body?.userId ?? ''), String(body?.roleId ?? ''), scope.scopeKind, scope.scopeId));
      }
      // GET /web/admin/permissions?scopeKind=&scopeId=&subjectKind=&subjectId= —
      // the assignment grid, scope-authorized upstream.
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'permissions') {
        const q = (name: string): string | undefined => url.searchParams.get(name) ?? undefined;
        return sendJson(res, 200, {
          assignments: adminListAssignments(
            cfg,
            sessionId,
            q('scopeKind') as ScopeKind | undefined,
            q('scopeId'),
            q('subjectKind') as 'user' | 'everyone' | undefined,
            q('subjectId'),
          ),
        });
      }
      // GET /web/admin/permissions/explain?userId=&capability=&scopeKind=&scopeId= —
      // one user's effective permission with the rung that decided it.
      if (req.method === 'GET' && parts.length === 4 && parts[2] === 'permissions' && parts[3] === 'explain') {
        const q = (name: string): string => url.searchParams.get(name) ?? '';
        return sendJson(res, 200, adminExplainPermission(cfg, sessionId, q('userId'), q('capability'), (q('scopeKind') || 'instance') as ScopeKind, q('scopeId') || undefined));
      }
      // POST /web/admin/permissions { ...PermissionAssignment } — upsert one assignment.
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'permissions') {
        return sendJson(res, 200, adminSetAssignment(cfg, sessionId, body as PermissionAssignment));
      }
      // POST /web/admin/permissions/remove { id } — remove one assignment.
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'permissions' && parts[3] === 'remove') {
        adminRemoveAssignment(cfg, sessionId, String(body?.id ?? ''));
        return sendJson(res, 200, { ok: true });
      }

      // ── Instance ops (packs / policy / audit / exposure / git backing) ────
      // GET /web/admin/packs — server-global packs (instance-level project:admin).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'packs') {
        return sendJson(res, 200, { packs: opsListGlobalPacks(cfg, sessionId) });
      }
      // POST /web/admin/packs { name, content } — declarative install, instance tier.
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'packs') {
        return sendJson(res, 200, opsInstallGlobalPack(cfg, sessionId, String(body?.name ?? ''), String(body?.content ?? '')));
      }
      // POST /web/admin/packs/upload — raw .wpack archive install, instance tier
      // (instance-level project:admin). Body is the application/zip archive; name
      // from the envelope or the X-Wairon-Pack-Name header.
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'packs' && parts[3] === 'upload') {
        return sendJson(res, 200, opsInstallGlobalPackArchive(cfg, sessionId, archiveBody(body), packNameOverride(req)));
      }
      // POST /web/admin/packs/remove { name }
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'packs' && parts[3] === 'remove') {
        opsRemoveGlobalPack(cfg, sessionId, String(body?.name ?? ''));
        return sendJson(res, 200, { ok: true });
      }
      // GET /web/admin/profiles — the selectable architectural-profile catalog
      // (built-in + server-global pack profiles, each tagged with its source).
      // Any authenticated read.
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'profiles') {
        return sendJson(res, 200, { profiles: opsListAvailableProfiles(cfg, sessionId) });
      }
      // GET /web/admin/policy — the instance pack/profile policy (any authenticated read).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'policy') {
        return sendJson(res, 200, opsGetPackPolicy(cfg, sessionId));
      }
      // POST /web/admin/policy { ...InstancePackPolicy } — replace it (instance-level project:admin).
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'policy') {
        return sendJson(res, 200, opsSetPackPolicy(cfg, sessionId, body as InstancePackPolicy));
      }
      // GET /web/admin/audit?projectId=&category=&action=&minimumLevel=&from=&to=&limit= —
      // the scoped, redacted audit viewer (filtered to project:admin visible scopes).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'audit') {
        return sendJson(res, 200, { events: opsAuditQuery(cfg, sessionId, auditQueryFrom(url)) });
      }
      // GET /web/admin/audit/count — the scoped audit-event count for pagination.
      if (req.method === 'GET' && parts.length === 4 && parts[2] === 'audit' && parts[3] === 'count') {
        return sendJson(res, 200, { count: opsAuditCount(cfg, sessionId, auditQueryFrom(url)) });
      }
      // GET /web/admin/exposure — the effective instance exposure policy.
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'exposure') {
        return sendJson(res, 200, opsGetExposure(cfg, sessionId));
      }
      // POST /web/admin/exposure { ...HostExposurePolicy } — replace it (audited).
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'exposure') {
        return sendJson(res, 200, opsSetExposure(cfg, sessionId, body as HostExposurePolicy));
      }
      // GET /web/admin/approval-default — the instance approval default (instance-level project:admin).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'approval-default') {
        return sendJson(res, 200, adminGetApprovalDefault(cfg, sessionId));
      }
      // POST /web/admin/approval-default { change, reset? } — change it (audited).
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'approval-default') {
        const change = bodyObject(body?.change, 'change') as HostedApprovalDefault;
        return sendJson(res, 200, adminSetApprovalDefault(cfg, sessionId, change, body?.reset === true));
      }
      // GET /web/admin/git-backing — the container-level backup bindings in reach.
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'git-backing') {
        return sendJson(res, 200, { bindings: opsListGitBacking(cfg, sessionId) });
      }
      // POST /web/admin/git-backing { ...GitBackingBinding } — bind a unit container
      // repo or the instance-structure backup repo.
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'git-backing') {
        // Strip the inline PAT out of the binding shape — it is stored write-only in
        // the secret store, NEVER persisted into the binding record.
        const pat = body?.pat ? String(body.pat) : undefined;
        const binding = { ...(body ?? {}) } as Record<string, unknown>;
        delete binding.pat;
        return sendJson(res, 200, opsBindGitBacking(cfg, sessionId, binding as unknown as GitBackingBinding, pat));
      }
      // POST /web/admin/git-backing/remove { id }
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'git-backing' && parts[3] === 'remove') {
        opsUnbindGitBacking(cfg, sessionId, String(body?.id ?? ''));
        return sendJson(res, 200, { ok: true });
      }
      // POST /web/admin/git-backing/sync { id } — run the mirror sync now.
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'git-backing' && parts[3] === 'sync') {
        return sendJson(res, 200, { published: opsSyncGitBacking(cfg, sessionId, String(body?.id ?? '')) });
      }

      // ── Share links (owner-side; gated on share:create) ───────────────────
      // POST /web/admin/share { ...ShareLinkInput } — create a link (token once).
      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'share') {
        return sendJson(res, 201, adminCreateShareLink(cfg, sessionId, (body ?? {}) as unknown as ShareLinkInput));
      }
      // GET /web/admin/share?projectId= — a project's share links.
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'share') {
        return sendJson(res, 200, { links: adminListShareLinks(cfg, sessionId, projectIdParam(url)) });
      }
      // POST /web/admin/share/refresh { linkId } — re-capture the snapshot.
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'share' && parts[3] === 'refresh') {
        return sendJson(res, 200, adminRefreshShareSnapshot(cfg, sessionId, String(body?.linkId ?? '')));
      }
      // POST /web/admin/share/update { linkId, changes } — mutable settings.
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'share' && parts[3] === 'update') {
        return sendJson(res, 200, adminUpdateShareLink(cfg, sessionId, String(body?.linkId ?? ''), (body?.changes ?? {}) as ShareLinkUpdate));
      }
      // POST /web/admin/share/remove { linkId } — revoke.
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'share' && parts[3] === 'remove') {
        adminRemoveShareLink(cfg, sessionId, String(body?.linkId ?? ''));
        return sendJson(res, 200, { ok: true });
      }
      // GET /web/admin/share/access?linkId=&limit= — the link's access log.
      if (req.method === 'GET' && parts.length === 4 && parts[2] === 'share' && parts[3] === 'access') {
        const limit = Number(url.searchParams.get('limit') ?? '100') || 100;
        return sendJson(res, 200, { entries: adminGetShareAccessLog(cfg, sessionId, url.searchParams.get('linkId') ?? '', limit) });
      }

      // ── Existing scoped control-plane reads (unchanged) ───────────────────
      // GET /web/admin/landscape — the org-unit + project + relation graph (landscape:read).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'landscape') {
        return sendJson(res, 200, adminGetLandscape(cfg, sessionId));
      }
      // GET /web/admin/health — instance health report (operations:read).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'health') {
        return sendJson(res, 200, adminGetHealth(cfg, sessionId));
      }
      // GET /web/admin/usage — resource usage snapshots (operations:read).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'usage') {
        return sendJson(res, 200, { usage: adminGetUsage(cfg, sessionId) });
      }
      // GET /web/admin/approvals — pending approval requests in the caller's scope
      // (approval:decide).
      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'approvals') {
        return sendJson(res, 200, { requests: adminListApprovals(cfg, sessionId) });
      }
      // POST /web/admin/approvals/decide { requestId, approved, reason } — decide a
      // pending request. decidedBy is server-authoritative (the session principal);
      // self-approval is refused inside decideRequest.
      if (req.method === 'POST' && parts.length === 4 && parts[2] === 'approvals' && parts[3] === 'decide') {
        // Strict decoding: a body that does not carry exactly the accepted fields is
        // refused (400) and the request stays pending — it is never read as a denial.
        const requestId: unknown = body?.requestId;
        if (typeof requestId !== 'string' || requestId.trim() === '') {
          return sendJson(res, 400, { error: APPROVAL_DECIDE_FIELDS_MESSAGE + ' `requestId` must be a non-empty string.' });
        }
        if (typeof body?.approved !== 'boolean') {
          return sendJson(res, 400, { error: APPROVAL_DECIDE_FIELDS_MESSAGE + ' `approved` must be true or false.' });
        }
        if (body.reason !== undefined && typeof body.reason !== 'string') {
          return sendJson(res, 400, { error: APPROVAL_DECIDE_FIELDS_MESSAGE + ' `reason` must be a string.' });
        }
        const decision: ApprovalDecision = {
          requestId,
          approved: body.approved,
          reason: body.reason,
          decidedBy: { userId: '', kind: 'human', issuer: 'local' }, // overridden server-side
          decidedAt: '', // set server-side
        };
        try {
          return sendJson(res, 200, adminDecideApproval(cfg, sessionId, decision));
        } catch (err) {
          // An unknown request id is a malformed decision, not a missing route.
          if (err instanceof Error && /^Approval request ".*" not found\./.test(err.message)) {
            return sendJson(res, 400, { error: APPROVAL_DECIDE_FIELDS_MESSAGE + ' No pending approval request has that `requestId`.' });
          }
          throw err;
        }
      }
    }

    sendJson(res, 404, { error: 'not found' });
  } catch (err) {
    if (err instanceof UnauthenticatedError) return sendJson(res, 401, { error: 'unauthorized' });
    if (err instanceof ForbiddenError) return sendJson(res, 403, { error: 'forbidden' });
    // The project-lifecycle forwards authorize by grant scope in the admin
    // orchestrator, which throws AdminAuthError (missing credential OR insufficient
    // scope); both map to 403 here, so the client surfaces a graceful "not permitted".
    if (err instanceof AdminAuthError) return sendJson(res, 403, { error: 'forbidden' });
    // A lock that fails validate-as-complete is a conflict, not a client error —
    // return the validation errors like the admin plane does (409). Matched by name
    // (not an admin.ts class import) so the web portal takes no undeclared edge onto
    // the admin orchestrator; the forward itself rides web_project_orchestrator.
    if (err instanceof Error && err.name === 'LockValidationError') {
      const errors = (err as { errors?: { code: string; message: string; specId?: string }[] }).errors;
      return sendJson(res, 409, { error: err.message, errors });
    }
    // A lock that refused before writing anything is a conflict with the tree's state.
    if (err instanceof Error && err.name === 'LockRefusedError') return sendJson(res, 409, { error: err.message });
    const msg = errorText(err);
    if (/unsupported graph tier/i.test(msg)) return sendJson(res, 400, { error: msg });
    if (/not found|unknown/i.test(msg)) return sendJson(res, 404, { error: msg });
    return sendJson(res, 400, { error: msg });
  }
}

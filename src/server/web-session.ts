import * as crypto from 'crypto';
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
import type { ProviderGrant } from './idp.js';
import { ProviderGrantRefused, UnauthenticatedError, ForbiddenError } from './errors.js';
import * as loginThrottle from './login-throttle.js';
import { resolveEnabledProvider, auditSignIn, isInAdminGroup, type SsoStatePayload } from './identity.js';
import { SSO_ADMIN_ROLE_ID, providerSetupProblem, providerNotSetUpMessage } from './types.js';
import { listIdentityProviderRecords } from './policy.js';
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
import type {
  HostConfig,
  HostedUserRecord,
  IdentityProviderConfig,
  PrincipalSubject,
  SessionRenewal,
  WebContext,
  WebLoginOptions,
  WebSession,
} from './types.js';

// ---------------------------------------------------------------------------
// Web Session Orchestrator (sdd_host): the unified web UI's browser-session
// lifecycle — SSO sign-in start/complete (unauthenticated, trust anchored by the
// signed SSO state and the provider code exchange), the built-in super-admin
// password sign-in, sign-out on one device or all of them, the local-developer
// session, session renewal, the pre-auth login-options read and the
// session-principal context projection. MULTI-DEVICE: prior sessions are left
// intact on sign-in; each is independently revocable. Audit appends are
// best-effort. The portal (web.ts) reaches these directly.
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

  // steps 1–3: an active lockout rejects outright, without consulting credentials.
  if (loginThrottle.lockedOut(key, now)) {
    throw new UnauthenticatedError();
  }

  // step 4: constant-time verification of BOTH values (null on mismatch/disabled).
  const subject = verifyBuiltinAdmin(cfg, user, password);
  if (!subject) {
    // steps 5–7: record the failure (starting a short lockout at the threshold)
    // and reject — the same rejection for a wrong credential and disabled login.
    loginThrottle.recordFailure(key, now);
    throw new UnauthenticatedError();
  }

  // steps 8–9: success clears the throttle. The session stores NO permissions —
  // the subject IS the persisted built-in super-admin, so authentication
  // resolves instanceAdmin (the permission-rules bypass) live at authentication.
  loginThrottle.clear(key);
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

/** Constant-time equality for the two hex nonces (absent cookie fails closed). */
function nonceMatches(a: string | null, b: string | null): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { setSecret } from '../../src/utils/secrets.js';
import {
  startSignIn,
  completeSignIn,
  signInWithPassword,
  renewDueSessions,
  renew,
  signOut,
  signOutEverywhere,
  getCurrentContext,
} from '../../src/server/web-session.js';
import { getGraph, getProjectCanvas, getWebProjectCanvasModel } from '../../src/server/web-graph.js';
import { serveApp, serveLegacyApp } from '../../src/server/web.js';
import { allow, seedSubsystem, seedUnit } from './helpers.js';
import { existingProjectRoot as recordRoot } from '../../src/server/projects.js';
import { ensureInstanceIdentity } from '../../src/server/instance.js';
import { signSsoState, verifySsoState, authenticate } from '../../src/server/auth.js';
import { ForbiddenError, UnauthenticatedError, AdminAuthError } from '../../src/server/errors.js';
import * as identity from '../../src/server/identity.js';
import { upsertIdentityProviderRecord } from '../../src/server/policy.js';
import { findUserByExternalSubject, setUserStatus, upsertUser as repoUpsertUser } from '../../src/server/users.js';
import {
  createWebSession,
  getWebSessionById,
  listWebSessionsBySubject,
  renewWebSession,
} from '../../src/server/websessions.js';
import { createProjectRecord, listProjectRecords } from '../../src/server/projects.js';
import * as webproject from '../../src/server/webproject.js';
import { recordAgentReview as recordHostedAgentReview } from '../../src/server/projectlifecycle.js';
import { configureProject as configureHostedApproval } from '../../src/server/approval-policy.js';
import { createCredential, hashToken, findByTokenHash } from '../../src/server/credentials.js';
import { queryAuditEvents as auditQuery } from '../../src/server/audit.js';
import { createUnit as createOrgUnit, placeProject, listProjectPlacements } from '../../src/server/organization.js';
import * as webadmin from '../../src/server/webadmin.js';
import { replacePublicSurfaceSnapshot } from '../../src/server/surfaces.js';
import { upsertProjectRelation } from '../../src/server/relations.js';
import { validateAsComplete as validateProjectAsComplete } from '../../src/server/adapters/validator.js';
import { runWithProjectRoot } from '../../src/utils/fs.js';
import { provisionProject } from '../../src/core/provision.js';
import {
  saveSpec,
  saveComponentSpec,
  saveInterfaceSpec,
  saveTypeSpec,
  invalidateSpecCache,
} from '../../src/core/specs.js';
import { routeData, startSessionRenewal } from '../../src/server/http.js';
import type {
  ApiKeyRecord,
  OwnTokenSummary,
  HostConfig,
  IdentityProviderConfig,
  PrincipalSubject,
  WebSession,
} from '../../src/server/types.js';

// ---------------------------------------------------------------------------
// Web Orchestrator + Web Graph Orchestrator + Web Portal (sdd_host) — Phase 7
// wave 3 unified web UI foundation.
//
// The SSO sign-in pair mirrors identity-sso.test.ts's stub OIDC provider; the one
// difference is that sign-in creates a durable WebSession (a first-class credential)
// rather than minting an ApiKeyRecord token. The HTTP mount is driven over a real
// loopback listener wired to routeData so the opt-in gate, the session-cookie auth
// bridge, and the CSRF header rule are exercised end-to-end.
// ---------------------------------------------------------------------------

const MASTER = 'master-credential-secret-value';
const SECRET_REF = 'oidc-client-secret';
const SECRET_VALUE = 'super-secret-value';
const PROVIDER_ID = 'authentik-corp';
const CLIENT_ID = 'test-client';

// A real RSA signing key; its public half is published in the stub JWKS so the
// adapter verifies the RS256-signed id_tokens end-to-end during sign-in.
const { publicKey: SIGN_PUB, privateKey: SIGN_PRIV } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'test-key-1';
const JWK = { ...(SIGN_PUB.export({ format: 'jwk' }) as crypto.JsonWebKey), kid: KID, use: 'sig', alg: 'RS256' };

let tokenResponse: () => { status: number; json: unknown } = () => ({ status: 200, json: {} });
// What the stub /token endpoint last received, how long it takes to answer, and how many
// requests it had in flight at once (the one-at-a-time proof).
let lastTokenForm: Record<string, string> = {};
let tokenDelayMs = 0;
let inFlight = 0;
let maxInFlight = 0;
let userinfoResponse: () => { status: number; json: unknown } = () => ({ status: 404, json: {} });
let oidcServer: http.Server;
let issuerUrl: string;

beforeAll(async () => {
  oidcServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', issuerUrl);
      if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            issuer: issuerUrl,
            authorization_endpoint: `${issuerUrl}/authorize`,
            token_endpoint: `${issuerUrl}/token`,
            jwks_uri: `${issuerUrl}/jwks`,
            userinfo_endpoint: `${issuerUrl}/userinfo`,
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/jwks') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ keys: [JWK] }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/userinfo') {
        const r = userinfoResponse();
        res.writeHead(r.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(r.json));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/token') {
        lastTokenForm = Object.fromEntries(new URLSearchParams(raw));
        const r = tokenResponse();
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        setTimeout(() => {
          inFlight--;
          res.writeHead(r.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(r.json));
        }, tokenDelayMs);
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => oidcServer.listen(0, '127.0.0.1', resolve));
  issuerUrl = `http://127.0.0.1:${(oidcServer.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => oidcServer.close(() => resolve()));
});

function b64url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}
/** RS256-sign an id_token with the stub signing key so it verifies against the JWKS. */
function signIdToken(claims: Record<string, unknown>): string {
  const input = `${b64url({ alg: 'RS256', typ: 'JWT', kid: KID })}.${b64url(claims)}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(input), SIGN_PRIV).toString('base64url');
  return `${input}.${sig}`;
}
function stubClaims(claims: Record<string, unknown>): void {
  const full = { aud: CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 3600, ...claims };
  tokenResponse = () => ({
    status: 200,
    json: { access_token: 'ACCESS', id_token: signIdToken(full), token_type: 'Bearer' },
  });
}
function providerConfig(over: Partial<IdentityProviderConfig> = {}): IdentityProviderConfig {
  return {
    id: PROVIDER_ID,
    issuerUrl,
    clientId: 'test-client',
    clientSecretRef: SECRET_REF,
    enabled: true,
    // A provider must name the addresses it may return to (sign-in fails closed otherwise).
    allowedRedirectUris: ['https://app.example/web/sso/callback', 'https://app.example/cb', 'https://app/cb'],
    updatedAt: '2026-07-11T00:00:00.000Z',
    ...over,
  };
}
function stateFrom(authUrl: string): string {
  return new URL(authUrl).searchParams.get('state') ?? '';
}
/** Run startSignIn and surface the state + nonce for a completeSignIn call. */
function started(started: { url: string; nonce: string }): { state: string; nonce: string } {
  return { state: stateFrom(started.url), nonce: started.nonce };
}

const SUBJECT: PrincipalSubject = { userId: 'u-1', kind: 'human', issuer: 'local', displayName: 'Ada' };

// ── Web orchestrator: SSO sign-in ────────────────────────────────────────────

describe('web orchestrator SSO sign-in (sdd_host)', () => {
  let dataDir: string;
  let cfg: HostConfig;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-web-signin-'));
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    process.env.WAIRON_DATA_DIR = dataDir;
    setSecret(SECRET_REF, SECRET_VALUE);
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    stubClaims({ iss: issuerUrl, sub: 'ext-1', email: 'alice@corp.example', name: 'Alice' });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    process.env = { ...savedEnv };
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  });

  it('startSignIn returns a provider authorization URL for an enabled provider (info audit)', async () => {
    upsertIdentityProviderRecord(dataDir, providerConfig());
    const { url: authUrl } = await startSignIn(cfg, PROVIDER_ID, 'https://app.example/web/sso/callback');
    const url = new URL(authUrl);
    expect(url.origin).toBe(issuerUrl);
    expect(url.pathname).toBe('/authorize');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('test-client');

    const payload = JSON.parse(verifySsoState(stateFrom(authUrl)));
    expect(payload.providerId).toBe(PROVIDER_ID);
    expect(payload.redirectUri).toBe('https://app.example/web/sso/callback');
    expect(typeof payload.nonce).toBe('string');
    expect(payload.nonce.length).toBeGreaterThan(0);

    const events = auditQuery(dataDir, { action: 'web.signin.start' });
    expect(events).toHaveLength(1);
    expect(events[0].level).toBe('info');
  });

  it('startSignIn rejects an unknown and a disabled provider', async () => {
    await expect(startSignIn(cfg, 'ghost', 'https://app.example/cb')).rejects.toThrow(/unknown or disabled/i);
    upsertIdentityProviderRecord(dataDir, providerConfig({ enabled: false }));
    await expect(startSignIn(cfg, PROVIDER_ID, 'https://app.example/cb')).rejects.toThrow(/unknown or disabled/i);
  });

  it('startSignIn refuses a provider with no allowed redirect address before endpoint discovery, and audits web.signin.refused', async () => {
    upsertIdentityProviderRecord(dataDir, providerConfig({ allowedRedirectUris: undefined }));
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const attacker = 'https://evil.example/steal?x=1';
    let thrown: Error | undefined;
    try {
      await startSignIn(cfg, PROVIDER_ID, attacker);
    } catch (e) {
      thrown = e as Error;
    }
    expect(thrown?.message).toBe('Sign-in through authentik-corp is not set up yet. Ask an administrator to finish its setup.');
    expect(thrown?.message).not.toContain(attacker);
    expect(fetchSpy).not.toHaveBeenCalled(); // refused before discovery
    expect(auditQuery(dataDir, { action: 'web.signin.start' })).toHaveLength(0);
    const refused = auditQuery(dataDir, { action: 'web.signin.refused' });
    expect(refused).toHaveLength(1);
    expect(refused[0].level).toBe('warning');
    expect(refused[0].category).toBe('auth');
    expect(refused[0].target).toBe(PROVIDER_ID);
    expect(JSON.parse(refused[0].metadata ?? '{}')).toEqual({ reason: 'provider-not-set-up' });
  });

  it('startSignIn still requires an exact match once the allowlist is set', async () => {
    upsertIdentityProviderRecord(dataDir, providerConfig({ allowedRedirectUris: ['https://app.example/cb'] }));
    await expect(startSignIn(cfg, PROVIDER_ID, 'https://app.example/cb/')).rejects.toThrow(/redirect_uri not allowed/);
    await expect(startSignIn(cfg, PROVIDER_ID, 'https://app.example/cb')).resolves.toBeTruthy();
  });

  it('completeSignIn (first login): provisions an active binding-free user and creates a resolvable WebSession (no token minted)', async () => {
    upsertIdentityProviderRecord(dataDir, providerConfig());
    const { state, nonce } = started(await startSignIn(cfg, PROVIDER_ID, 'https://app.example/cb'));

    const sessionId = await completeSignIn(cfg, state, 'auth-code-1', nonce);
    expect(sessionId).toMatch(/^ws_[0-9a-f]+$/);

    // The user was provisioned: active, NO role bindings, id = the resolved subject id.
    const user = findUserByExternalSubject(dataDir, PROVIDER_ID, 'ext-1');
    expect(user).not.toBeNull();
    expect(user!.id).toBe(`sso:${PROVIDER_ID}:ext-1`);
    expect(user!.status).toBe('active');
    expect(user!.roleBindings).toEqual([]);

    // A resolvable WebSession was created (not a bearer token record); it stores
    // NO permissions — authority resolves live per request.
    const session = getWebSessionById(dataDir, sessionId);
    expect(session).not.toBeNull();
    expect(session!.subject.userId).toBe(`sso:${PROVIDER_ID}:ext-1`);
    expect(session!.projects).toEqual(['*']);
    expect(session!.providerId).toBe(PROVIDER_ID);
    expect(Date.parse(session!.expiresAt)).toBeGreaterThan(Date.now());

    // A security-level web.signin audit event exists.
    const events = auditQuery(dataDir, { action: 'web.signin' });
    expect(events).toHaveLength(1);
    expect(events[0].level).toBe('security');
  });

  it('completeSignIn refuses a returning user who has been deactivated (creates no new session)', async () => {
    upsertIdentityProviderRecord(dataDir, providerConfig());
    const f1 = started(await startSignIn(cfg, PROVIDER_ID, 'https://app.example/cb'));
    await completeSignIn(cfg, f1.state, 'code-1', f1.nonce);

    setUserStatus(dataDir, `sso:${PROVIDER_ID}:ext-1`, 'inactive');

    const f2 = started(await startSignIn(cfg, PROVIDER_ID, 'https://app.example/cb'));
    await expect(completeSignIn(cfg, f2.state, 'code-2', f2.nonce)).rejects.toThrow(ForbiddenError);

    // Only the first (pre-deactivation) session exists; the refused login minted nothing.
    expect(listWebSessionsBySubject(dataDir, `sso:${PROVIDER_ID}:ext-1`)).toHaveLength(1);
  });

  it('completeSignIn does NOT revoke prior sessions (multi-device): two logins yield two live sessions', async () => {
    upsertIdentityProviderRecord(dataDir, providerConfig());
    const fA = started(await startSignIn(cfg, PROVIDER_ID, 'https://app.example/cb'));
    const idA = await completeSignIn(cfg, fA.state, 'c1', fA.nonce);
    const fB = started(await startSignIn(cfg, PROVIDER_ID, 'https://app.example/cb'));
    const idB = await completeSignIn(cfg, fB.state, 'c2', fB.nonce);

    expect(idA).not.toBe(idB);
    expect(getWebSessionById(dataDir, idA)).not.toBeNull();
    expect(getWebSessionById(dataDir, idB)).not.toBeNull();
    expect(listWebSessionsBySubject(dataDir, `sso:${PROVIDER_ID}:ext-1`)).toHaveLength(2);
  });

  it('SECURITY: completeSignIn rejects a login-CSRF callback whose nonce cookie is absent or wrong', async () => {
    upsertIdentityProviderRecord(dataDir, providerConfig());
    const { state, nonce } = started(await startSignIn(cfg, PROVIDER_ID, 'https://app.example/cb'));

    // Victim's browser has NO nonce cookie (attacker-delivered callback) → refused.
    await expect(completeSignIn(cfg, state, 'code', null)).rejects.toThrow(ForbiddenError);
    // A DIFFERENT browser's nonce (mismatch) → refused.
    await expect(completeSignIn(cfg, state, 'code', 'deadbeef'.repeat(4))).rejects.toThrow(ForbiddenError);
    // No session was created by either refused attempt.
    expect(listWebSessionsBySubject(dataDir, `sso:${PROVIDER_ID}:ext-1`)).toHaveLength(0);

    // The matching nonce (the browser that started the flow) → succeeds.
    const id = await completeSignIn(cfg, state, 'code', nonce);
    expect(id).toMatch(/^ws_[0-9a-f]+$/);
  });

  it('completeSignIn rejects a tampered and an expired state', async () => {
    upsertIdentityProviderRecord(dataDir, providerConfig());
    // state verification runs BEFORE the nonce check, so the nonce arg is irrelevant here.
    await expect(completeSignIn(cfg, 'tampered-not-a-state', 'code', 'n')).rejects.toThrow(/invalid SSO state/i);

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-11T00:00:00.000Z'));
    const expired = signSsoState(
      JSON.stringify({ providerId: PROVIDER_ID, nonce: 'n', redirectUri: 'https://app.example/cb' }),
    );
    vi.setSystemTime(new Date('2026-07-11T00:11:00.000Z')); // past the 10-minute TTL
    await expect(completeSignIn(cfg, expired, 'code', 'n')).rejects.toThrow(/expired/i);
  });
});

// ── Web orchestrator: session lifecycle + context ────────────────────────────

describe('web orchestrator session lifecycle + context (sdd_host)', () => {
  let dataDir: string;
  let cfg: HostConfig;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-web-ctx-'));
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
  });
  afterEach(() => {
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  });

  function mkSession(over: Partial<WebSession> = {}): WebSession {
    return createWebSession(dataDir, {
      id: '',
      subject: SUBJECT,
      projects: ['*'],
      createdAt: '',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      ...over,
    });
  }

  /** A session bound to the persisted built-in super-admin (the instance-admin). */
  function adminCtxSession(): WebSession {
    const instance = ensureInstanceIdentity(dataDir);
    return mkSession({ subject: { userId: instance.superadminUserId, kind: 'human', issuer: 'local' } });
  }

  it('getCurrentContext returns the slim context and touches lastSeenAt', () => {
    const seeded = new Date(Date.now() - 5 * 60_000).toISOString();
    const s = mkSession({ lastSeenAt: seeded });

    const ctx = getCurrentContext(cfg, s.id);
    expect(ctx.subject.userId).toBe('u-1');
    expect(ctx.isAdmin).toBe(false);
    // The context carries NO permission projections: the client lists projects
    // via /web/projects (resolver-filtered) and drives admin chrome from its
    // project:admin visible scopes.
    expect('canWriteProjects' in ctx).toBe(false);
    expect('visibleProjectIds' in ctx).toBe(false);

    // lastSeenAt was advanced away from the seeded (old) value.
    const after = getWebSessionById(dataDir, s.id)!.lastSeenAt!;
    expect(after).not.toBe(seeded);
    expect(Date.parse(after)).toBeGreaterThan(Date.parse(seeded));
  });

  it('getCurrentContext: the built-in super-admin session is isAdmin, and the project selector source (listProjects) sees all', () => {
    createProjectRecord(dataDir, 'proj-a');
    createProjectRecord(dataDir, 'proj-b');
    const s = adminCtxSession();
    const ctx = getCurrentContext(cfg, s.id);
    expect(ctx.isAdmin).toBe(true);
    // The selector is fed by the resolver-filtered listing, not the context.
    expect(webproject.listProjects(cfg, s.id).map((r) => r.id).sort()).toEqual(['proj-a', 'proj-b']);
  });

  it('getCurrentContext: a DELEGATED instance-wide admin is NOT flagged isAdmin (the flag is the env-anchored bypass)', () => {
    allow(dataDir, 'u-1', 'project:admin', 'instance', undefined);
    const s = mkSession();
    const ctx = getCurrentContext(cfg, s.id);
    expect(ctx.isAdmin).toBe(false);
  });

  it('getCurrentContext rejects an absent and an expired session', () => {
    expect(() => getCurrentContext(cfg, 'ws_does-not-exist')).toThrow(UnauthenticatedError);
    const expired = mkSession({ expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(() => getCurrentContext(cfg, expired.id)).toThrow(UnauthenticatedError);
  });

  it('signOut removes one session while the principal\'s other sessions survive (info audit)', () => {
    const a = mkSession();
    const b = mkSession();
    signOut(cfg, a.id);
    expect(getWebSessionById(dataDir, a.id)).toBeNull();
    expect(getWebSessionById(dataDir, b.id)).not.toBeNull();

    const events = auditQuery(dataDir, { action: 'web.signout' });
    expect(events).toHaveLength(1);
    expect(events[0].level).toBe('info');
  });

  it('signOutEverywhere removes all of the subject\'s sessions but not another subject\'s (security audit)', () => {
    const a1 = mkSession();
    const a2 = mkSession();
    const other = mkSession({ subject: { userId: 'u-2', kind: 'human', issuer: 'local' } });

    signOutEverywhere(cfg, a1.id);
    expect(getWebSessionById(dataDir, a1.id)).toBeNull();
    expect(getWebSessionById(dataDir, a2.id)).toBeNull();
    expect(getWebSessionById(dataDir, other.id)).not.toBeNull();

    const events = auditQuery(dataDir, { action: 'web.signout.all' });
    expect(events).toHaveLength(1);
    expect(events[0].level).toBe('security');
  });

  it('signOutEverywhere is an idempotent no-op for an unauthenticated session (no audit, no collateral)', () => {
    const survivor = mkSession();
    expect(() => signOutEverywhere(cfg, 'ws_missing')).not.toThrow();
    expect(getWebSessionById(dataDir, survivor.id)).not.toBeNull();
    expect(auditQuery(dataDir, { action: 'web.signout.all' })).toHaveLength(0);
  });
});

// ── Web graph orchestrator ───────────────────────────────────────────────────

describe('web graph orchestrator (sdd_host)', () => {
  let dataDir: string;
  let cfg: HostConfig;

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-web-graph-'));
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    invalidateSpecCache();
  });
  afterEach(() => {
    invalidateSpecCache();
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  });

  function session(projects: string[], userId = 'u-1'): WebSession {
    // The subject's authority resolves live; give it project:read over the
    // narrowing so scoped landscape/graph reads see the projects.
    for (const p of projects) {
      if (p !== '*') allow(dataDir, userId, 'project:read', 'project', p);
    }
    return createWebSession(dataDir, {
      id: '',
      subject: { userId, kind: 'human', issuer: 'local' },
      projects,
      createdAt: '',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
  }

  /** A session bound to the persisted built-in super-admin (instance-admin). */
  function adminGraphSession(): WebSession {
    const instance = ensureInstanceIdentity(dataDir);
    return createWebSession(dataDir, {
      id: '',
      subject: { userId: instance.superadminUserId, kind: 'human', issuer: 'local' },
      projects: ['*'],
      createdAt: '',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
  }

  const now = new Date().toISOString();
  const createdBy: PrincipalSubject = { userId: 'u-admin', kind: 'human', issuer: 'local' };

  function seedProjectTree(projectRoot: string): void {
    fs.mkdirSync(path.join(projectRoot, '.wai', 'specs'), { recursive: true });
    runWithProjectRoot(projectRoot, () => {
      // provisionProject writes .wai/project.yaml + the L0 system spec 'GraphSys',
      // so the conformance gate (loadProjectConfig) treats the root as a real project.
      provisionProject('GraphSys');
      saveSpec('subsystem', {
        id: 'billing',
        name: 'Billing',
        description: 'billing',
        parentSystem: 'GraphSys',
        publicInterfaces: [{ details: 'api', component: 'billing-portal' }],
        createdAt: now,
        updatedAt: now,
      });
      const comp = (over: Record<string, unknown>) => ({
        id: '',
        name: '',
        description: 'd',
        subsystem: 'billing',
        componentType: 'Orchestrator' as const,
        owns: [] as string[],
        dependsOn: [] as string[],
        createdAt: now,
        updatedAt: now,
        ...over,
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      saveComponentSpec(comp({ id: 'billing-portal', name: 'Billing Portal', componentType: 'Portal', transport: 'HTTP', dependsOn: ['billing-orchestrator'] }) as any);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      saveComponentSpec(comp({ id: 'billing-orchestrator', name: 'Billing Orchestrator', componentType: 'Orchestrator' }) as any);
      saveInterfaceSpec({
        id: 'ibilling-portal',
        name: 'IBillingPortal',
        description: 'contract',
        component: 'billing-portal',
        methods: [{ name: 'authorize', description: 'auth', signature: 'authorize(): void', returns: 'void' }],
        createdAt: now,
        updatedAt: now,
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      saveTypeSpec({ kind: 'entity', id: 'invoice', name: 'Invoice', description: 'a bill', fields: [{ name: 'total', type: 'number', optional: false }], methods: [], createdAt: now, updatedAt: now } as any);
    });
    invalidateSpecCache();
  }

  it('project tier: returns a level-filtered graph with per-node issueCounts overlaid', async () => {
    const rec = createProjectRecord(dataDir, 'proj-a');
    seedProjectTree(rec.rootPath);
    // The web project listing gates the graph — a project must be PLACED to be
    // in anyone's visibility view.
    createOrgUnit(dataDir, { id: '', slug: 'unit-g', name: 'G', kind: 'team', status: 'active', createdAt: now, createdBy });
    placeProject(dataDir, { id: 'pl-g', projectId: 'proj-a', unitId: 'unit-g', role: 'owner', createdAt: now, createdBy });
    const s = session(['proj-a']);

    // Expected overlay: the same conformance gate over the same bound tree.
    const expected = runWithProjectRoot(rec.rootPath, () => {
      invalidateSpecCache();
      return validateProjectAsComplete();
    });
    invalidateSpecCache();
    const expectedCounts = new Map<string, number>();
    for (const iss of expected.issues) {
      // Notices are counted apart (noticeCount), never in issueCount.
      if (iss.severity === 'notice') continue;
      if (iss.specId) expectedCounts.set(iss.specId, (expectedCounts.get(iss.specId) ?? 0) + 1);
    }

    // A read whose gate runs longer than the wait is drawn with the findings pending, and a later
    // read draws the gate's answer. Read until the findings are current.
    let graph = await getGraph(cfg, s.id, 'project', 'proj-a', 3);
    for (let i = 0; i < 120 && graph.findingsState !== 'current'; i++) {
      await new Promise((r) => setTimeout(r, 250));
      graph = await getGraph(cfg, s.id, 'project', 'proj-a', 3);
    }
    expect(graph.findingsState).toBe('current');
    expect(graph.tier).toBe('project');
    expect(graph.scope).toBe('proj-a');
    expect(graph.level).toBe(3);
    expect(graph.nodes.map((n) => n.id)).toEqual(
      expect.arrayContaining(['GraphSys', 'billing', 'billing-portal', 'billing-orchestrator', 'ibilling-portal', 'invoice']),
    );
    // Every node's issueCount is exactly the count of issues referencing its id.
    for (const n of graph.nodes) {
      expect(n.issueCount).toBe(expectedCounts.get(n.id));
    }

    // Level filtering: level 1 keeps only the project + subsystem tier.
    const l1 = await getGraph(cfg, s.id, 'project', 'proj-a', 1);
    expect(l1.nodes.every((n) => n.level <= 1)).toBe(true);
    expect(l1.nodes.some((n) => n.kind === 'component' || n.kind === 'interface')).toBe(false);
  });

  it('project tier: throws Forbidden on a cross-project request', async () => {
    createProjectRecord(dataDir, 'proj-a');
    const s = session(['proj-a']);
    await expect(getGraph(cfg, s.id, 'project', 'proj-b', 3)).rejects.toThrow(ForbiddenError);
  });

  it('landscape tier: reshapes the scoped landscape and level-filters (scope instance)', async () => {
    createOrgUnit(dataDir, { id: '', slug: 'unit-1', name: 'Team One', kind: 'team', status: 'active', createdAt: now, createdBy });
    createProjectRecord(dataDir, 'proj-a');
    placeProject(dataDir, { id: 'pl-1', projectId: 'proj-a', unitId: 'unit-1', role: 'owner', createdAt: now, createdBy });
    replacePublicSurfaceSnapshot(dataDir, {
      projectId: 'proj-a',
      stateId: 'sha256:abc',
      systemName: 'ProjA',
      interfaces: [{ id: 'iface-1', name: 'Public API', type: 'REST', audience: 'public', methods: ['ping'], details: '' }],
      exportedAt: '',
    });
    const admin = adminGraphSession();

    const g2 = await getGraph(cfg, admin.id, 'landscape', '', 2);
    expect(g2.tier).toBe('landscape');
    expect(g2.scope).toBe('instance');
    expect(g2.level).toBe(2);
    const byId = new Map(g2.nodes.map((n) => [n.id, n]));
    expect(byId.get('unit:unit-1')).toMatchObject({ kind: 'unit', level: 0 });
    expect(byId.get('project:proj-a')).toMatchObject({ kind: 'project', level: 0, projectId: 'proj-a' });
    expect(byId.get('iface:proj-a:iface-1')).toMatchObject({ kind: 'interface', level: 2, projectId: 'proj-a' });
    // The placement edge is reused as-is.
    expect(g2.edges.some((e) => e.from === 'unit:unit-1' && e.to === 'project:proj-a')).toBe(true);

    // Level 0 drops the interface (level 2) node and any edge referencing it.
    const g0 = await getGraph(cfg, admin.id, 'landscape', '', 0);
    expect(g0.nodes.some((n) => n.kind === 'interface')).toBe(false);
    expect(g0.nodes.some((n) => n.id === 'unit:unit-1')).toBe(true);
    expect(g0.edges.every((e) => e.to !== 'iface:proj-a:iface-1')).toBe(true);
  });

  it('landscape tier: a relation targeting a published interface survives level 1 as a project→project edge', async () => {
    createOrgUnit(dataDir, { id: '', slug: 'unit-1', name: 'Team One', kind: 'team', status: 'active', createdAt: now, createdBy });
    createProjectRecord(dataDir, 'proj-a');
    createProjectRecord(dataDir, 'proj-b');
    placeProject(dataDir, { id: 'pl-1', projectId: 'proj-a', unitId: 'unit-1', role: 'owner', createdAt: now, createdBy });
    placeProject(dataDir, { id: 'pl-2', projectId: 'proj-b', unitId: 'unit-1', role: 'owner', createdAt: now, createdBy });
    // proj-b HAS a snapshot, so the landscape builder targets the relation edge
    // at the interface node — the case the level cutoff used to swallow.
    replacePublicSurfaceSnapshot(dataDir, {
      projectId: 'proj-b',
      stateId: 'sha256:abc',
      systemName: 'ProjB',
      interfaces: [{ id: 'b-api', name: 'B API', type: 'REST', audience: 'public', methods: ['ping'], details: '' }],
      exportedAt: '',
    });
    upsertProjectRelation(dataDir, {
      id: 'rel-1',
      sourceProjectId: 'proj-a',
      targetProjectId: 'proj-b',
      kind: 'consumes',
      targetPublicInterface: { projectId: 'proj-b', systemInterfaceId: 'b-api', reason: 'r' },
      reason: 'r',
      status: 'active',
      createdAt: now,
      createdBy,
    });
    const admin = adminGraphSession();

    // Level 2 keeps the interface node, so the relation edge ends on it untouched.
    const g2 = await getGraph(cfg, admin.id, 'landscape', '', 2);
    expect(g2.edges.some((e) => e.relationId === 'rel-1' && e.to === 'iface:proj-b:b-api')).toBe(true);

    // Level 1 (the environment canvas fetch) drops the interface node — the
    // relation edge retargets to the owning project instead of vanishing.
    const g1 = await getGraph(cfg, admin.id, 'landscape', '', 1);
    expect(g1.nodes.some((n) => n.kind === 'interface')).toBe(false);
    const rel = g1.edges.filter((e) => e.relationId === 'rel-1');
    expect(rel).toHaveLength(1);
    expect(rel[0]).toMatchObject({ from: 'project:proj-a', to: 'project:proj-b', edgeKind: 'consumes' });
    // Non-relation edges to the dropped interface stay dropped.
    expect(g1.edges.some((e) => e.edgeKind === 'publishes')).toBe(false);
  });

  it('rejects an unknown graph tier', async () => {
    const s = adminGraphSession();
    await expect(getGraph(cfg, s.id, 'galaxy', '', 0)).rejects.toThrow(/unsupported graph tier/i);
  });

  it('rejects an absent/expired session before any tier work', async () => {
    await expect(getGraph(cfg, 'ws_missing', 'landscape', '', 0)).rejects.toThrow(UnauthenticatedError);
  });

  // ── getProjectCanvas: the REAL renderCanvasHtml canvas, scoped per project ──

  it('getProjectCanvas returns the real interactive canvas HTML for an authorized project', () => {
    const rec = createProjectRecord(dataDir, 'proj-a');
    seedProjectTree(rec.rootPath);
    createOrgUnit(dataDir, { id: '', slug: 'unit-c', name: 'C', kind: 'team', status: 'active', createdAt: now, createdBy });
    placeProject(dataDir, { id: 'pl-c', projectId: 'proj-a', unitId: 'unit-c', role: 'owner', createdAt: now, createdBy });
    const s = session(['proj-a']);

    const cv = getProjectCanvas(cfg, s.id, 'proj-a');
    // The SAME renderCanvasHtml output as the static `wairon diagram --format canvas`
    // export: a self-contained document whose title is "<system> — architecture canvas".
    expect(cv.toLowerCase()).toContain('<!doctype html');
    expect(cv).toContain('architecture canvas');
    // It rendered THIS bound project's spec tree (the seeded system name is present).
    expect(cv).toContain('GraphSys');
  });

  it('getProjectCanvas throws Forbidden for a cross-project / unknown project id', () => {
    createProjectRecord(dataDir, 'proj-a');
    const s = session(['proj-a']);
    expect(() => getProjectCanvas(cfg, s.id, 'proj-b')).toThrow(ForbiddenError);
  });

  it('getProjectCanvas rejects an absent/expired session before any project work', () => {
    expect(() => getProjectCanvas(cfg, 'ws_missing', 'proj-a')).toThrow(UnauthenticatedError);
  });

  // ── getWebProjectCanvasModel: the CanvasModel as JSON (data sibling of the HTML) ──

  it('getWebProjectCanvasModel returns the bound project CanvasModel as data', async () => {
    const rec = createProjectRecord(dataDir, 'proj-a');
    seedProjectTree(rec.rootPath);
    createOrgUnit(dataDir, { id: '', slug: 'unit-cm', name: 'CM', kind: 'team', status: 'active', createdAt: now, createdBy });
    placeProject(dataDir, { id: 'pl-cm', projectId: 'proj-a', unitId: 'unit-cm', role: 'owner', createdAt: now, createdBy });
    const s = session(['proj-a']);

    const model = (await getWebProjectCanvasModel(cfg, s.id, 'proj-a')) as {
      system: { name: string };
      components: unknown[];
      subsystems: unknown[];
    };
    // Structured data (not HTML): the seeded system, with component/subsystem arrays.
    expect(model.system.name).toBe('GraphSys');
    expect(Array.isArray(model.components)).toBe(true);
    expect(Array.isArray(model.subsystems)).toBe(true);
  });

  it('getWebProjectCanvasModel throws Forbidden for a cross-project / unknown project id', async () => {
    createProjectRecord(dataDir, 'proj-a');
    const s = session(['proj-a']);
    await expect(getWebProjectCanvasModel(cfg, s.id, 'proj-b')).rejects.toThrow(ForbiddenError);
  });

  it('getWebProjectCanvasModel rejects an absent/expired session before any project work', async () => {
    await expect(getWebProjectCanvasModel(cfg, 'ws_missing', 'proj-a')).rejects.toThrow(UnauthenticatedError);
  });
});

// ── Web portal: legacy client app shell (serveLegacyApp) ─────────────────────
//
// serveApp now prefers the built React single-page bundle (dist/webapp.html) and
// only falls back to this hand-written shell when the bundle is absent. These
// guards still protect that fallback: while it ships, its inline script must
// parse and its same-origin wiring must hold. They target serveLegacyApp directly
// so they are independent of whether a web/dist bundle happens to be present.

describe('web portal legacy client app shell (sdd_host)', () => {
  const html = serveLegacyApp('/');

  it('returns exactly one self-contained HTML document', () => {
    expect(html.trimStart().slice(0, 15).toLowerCase()).toContain('<!doctype html');
    // A single document — not concatenated shells.
    expect((html.match(/<!doctype html/gi) || []).length).toBe(1);
    expect((html.match(/<\/html>/gi) || []).length).toBe(1);
    // Inline only: exactly one <script> and one <style>, both in-document.
    expect((html.match(/<script/gi) || []).length).toBe(1);
    expect((html.match(/<style/gi) || []).length).toBe(1);
  });

  it('the embedded client script is syntactically valid JS (a parse error would leave the page stuck on "Loading…")', () => {
    // The whole client lives inside serveApp's template literal, so a valid
    // template-literal escape (e.g. \') can still emit INVALID browser JS that
    // kills the entire <script> — the page then never boots. Compile the served
    // script body: new Function() throws SyntaxError on a parse error but never
    // executes it (so document/fetch are never touched).
    const body = /<script>([\s\S]*?)<\/script>/i.exec(html)?.[1];
    expect(body, 'the shell must carry exactly one inline <script>').toBeTruthy();
    expect(() => new Function(body as string)).not.toThrow();
  });

  it('wires every same-origin endpoint the client drives', () => {
    expect(html).toContain('/web/context');
    expect(html).toContain('/web/canvas'); // the embedded real canvas, per project
    expect(html).toContain('/web/sso/start');
    expect(html).toContain('/web/logout');
    expect(html).toContain('/web/logout-all');
    // CSRF header + cookie-attaching credentials mode on every fetch.
    expect(html).toContain('X-Wairon-Web');
    expect(html).toContain("credentials");
    expect(html).toContain('same-origin');
  });

  it('reuses the exported canvas --syw-* theme and embeds the REAL canvas via a same-origin iframe', () => {
    expect(html).toContain('--syw-deep-space');
    expect(html).toContain('--syw-primary-gradient');
    expect(html).toContain('#22ddff'); // cyan
    expect(html).toContain('#8b5cf6'); // purple
    // The shell embeds the SAME canvas engine via a per-project iframe — it does
    // NOT re-render a graph itself.
    expect(html).toContain('<iframe');
    expect(html).toContain('/web/canvas?projectId=');
  });

  it('has dropped the wave-4 from-scratch SVG renderer and the LOD slider entirely', () => {
    // No trace of the hand-rolled layout/renderer or the level-of-detail slider —
    // the iframe IS the canvas. The Specs authoring view DOES fetch /web/graph as a
    // plain JSON component index (not a renderer), so /web/graph is expected now.
    expect(html).not.toContain('data-tier');
    expect(html).not.toContain('data-node');
    expect(html).not.toContain('data-toggle');
    expect(html).not.toContain('levelRange');
    expect(html).not.toContain('renderGraph');
    expect(html).not.toContain('borderPt');
  });

  it('wires the admin management pages and the agent-token self-service page', () => {
    // Admin management routes for Users / Identity Providers / Organization.
    // (The grants editor is gone with the grant model; the roles/assignments
    // editor lands with the permission-admin UI phase.)
    expect(html).toContain('/web/admin/users/status');
    expect(html).not.toContain('/web/admin/users/grants');
    expect(html).toContain('/web/admin/providers');
    expect(html).toContain('/web/admin/providers/remove');
    expect(html).toContain('/web/admin/org/units');
    expect(html).toContain('/web/admin/org/placements');
    // The Identity-Provider form has no provider type (plain OIDC) and exposes the split-horizon
    // override fields that make self-hosted Keycloak/Authentik work.
    expect(html).not.toContain('google_workspace');
    expect(html).not.toContain('pType');
    expect(html).toContain('clientSecretRef');
    expect(html).toContain('authorizationEndpoint');
    expect(html).toContain('tokenEndpoint');
    expect(html).toContain('jwksUri');
    expect(html).toContain('userinfoEndpoint');
    expect(html).toContain('allowedRedirectUris');
    // The self-service "Connect an agent" token routes render for any signed-in user.
    expect(html).toContain('/web/tokens');
    expect(html).toContain('/web/tokens/revoke');
    // No stale API-key admin surface remains in the client.
    expect(html).not.toContain('/web/admin/keys');
  });

  it('references no external http(s):// assets — everything is inline', () => {
    // No external asset loads (CDN scripts, stylesheets, fonts, images, imports).
    expect(html).not.toMatch(/(?:src|href)\s*=\s*["']https?:/i);
    expect(html).not.toMatch(/@import\s+(?:url\()?["']?https?:/i);
    expect(html).not.toMatch(/url\(\s*["']?https?:/i);
    // And no bare http(s) URL anywhere in the served document.
    expect(html).not.toMatch(/https?:\/\//i);
  });
});

// ── Web portal: app document dispatch (serveApp) ─────────────────────────────

describe('web portal app document (serveApp, sdd_host)', () => {
  it('always returns exactly one self-contained HTML document', () => {
    // Regardless of whether the built React bundle is present (bundle) or absent
    // (legacy fallback), serveApp must yield a single, self-contained document with
    // no external asset loads — the CSP forbids them and the fallback must never
    // ship a half-page. This holds for both branches, so it does not depend on
    // whether web/dist was built in this environment.
    const html = serveApp('/');
    expect(html.trimStart().slice(0, 15).toLowerCase()).toContain('<!doctype html');
    expect((html.match(/<!doctype html/gi) || []).length).toBe(1);
    expect((html.match(/<\/html>/gi) || []).length).toBe(1);
    expect(html).not.toMatch(/(?:src|href)\s*=\s*["']https?:/i);
  });

  it('prefers the built React bundle when web/dist/index.html is present', () => {
    // The React SPA mounts into <div id="root">; the legacy shell never uses that
    // marker. When the bundle has been built (as in a full `npm run build:web`),
    // serveApp returns it. When it is absent, this environment has nothing to
    // assert against, so the check is skipped rather than made flaky.
    const bundlePath = path.resolve(process.cwd(), 'web/dist/index.html');
    if (!fs.existsSync(bundlePath)) return;
    const html = serveApp('/');
    expect(html).toContain('id="root"');
  });
});

// ── Web portal HTTP mount (routeData) ────────────────────────────────────────

describe('web portal HTTP mount (sdd_host)', () => {
  let dataDir: string;
  let cfg: HostConfig;
  let server: http.Server;
  let port: number;
  const savedEnv = { ...process.env };

  /** Enable the opt-in web UI (and drop the TLS-only Secure flag for test cookies). */
  function enableWebUi(): void {
    fs.writeFileSync(
      path.join(dataDir, 'exposure-policy.json'),
      JSON.stringify({ webUiEnabled: true, requireTls: false }),
    );
  }

  interface RawResponse {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: string;
  }
  function raw(opts: { method: string; path: string; headers?: Record<string, string>; body?: string }): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, method: opts.method, path: opts.path, headers: opts.headers },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
        },
      );
      req.on('error', reject);
      if (opts.body !== undefined) req.write(opts.body);
      req.end();
    });
  }

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-web-http-'));
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    process.env.WAIRON_DATA_DIR = dataDir;
    setSecret(SECRET_REF, SECRET_VALUE);
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    stubClaims({ iss: issuerUrl, sub: 'ext-1', email: 'alice@corp.example', name: 'Alice' });
    server = http.createServer((req, res) => routeData(cfg, req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env = { ...savedEnv };
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  });

  const rpc = (name: string): string =>
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } });

  it('webUiEnabled=false (default): the app shell and every /web path answer 404', async () => {
    expect((await raw({ method: 'GET', path: '/' })).status).toBe(404);
    expect((await raw({ method: 'GET', path: '/web/context' })).status).toBe(404);
    // The agent-token self-service routes are part of /web, so they are gated too.
    expect((await raw({ method: 'GET', path: '/web/tokens' })).status).toBe(404);
    expect(
      (await raw({
        method: 'POST',
        path: '/web/sso/start',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ providerId: PROVIDER_ID, redirectUri: 'https://app/cb' }),
      })).status,
    ).toBe(404);
  });

  it('POST /web/sso/start answers a clear 400 (not a 500) for a provider that is not set up', async () => {
    enableWebUi();
    upsertIdentityProviderRecord(dataDir, providerConfig({ allowedRedirectUris: undefined }));
    const res = await raw({
      method: 'POST',
      path: '/web/sso/start',
      headers: { 'content-type': 'application/json', 'x-wairon-web': '1' },
      body: JSON.stringify({ providerId: PROVIDER_ID, redirectUri: 'https://app/cb' }),
    });
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error).toBe('Sign-in through authentik-corp is not set up yet. Ask an administrator to finish its setup.');
  });

  it('webUiEnabled=true: serves the app shell and completes the SSO callback → session cookie', async () => {
    enableWebUi();
    upsertIdentityProviderRecord(dataDir, providerConfig());

    // App shell.
    const shell = await raw({ method: 'GET', path: '/' });
    expect(shell.status).toBe(200);
    expect(shell.headers['content-type']).toMatch(/text\/html/);
    expect(shell.body).toContain('/web/context');

    // start → 200 with the authorization URL.
    const start = await raw({
      method: 'POST',
      path: '/web/sso/start',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: PROVIDER_ID, redirectUri: 'https://app/cb' }),
    });
    expect(start.status).toBe(200);
    const state = new URL(JSON.parse(start.body).url).searchParams.get('state') ?? '';
    // start installs the HttpOnly SSO-nonce cookie that binds this browser to the flow.
    const startCookie = String(start.headers['set-cookie']?.[0] ?? '');
    expect(startCookie).toMatch(/^wairon_sso_nonce=[0-9a-f]+/);
    expect(startCookie).toMatch(/HttpOnly/);
    const nonceCookie = /wairon_sso_nonce=[0-9a-f]+/.exec(startCookie)![0];

    // callback WITHOUT the nonce cookie is refused (login-CSRF defense).
    const forged = await raw({ method: 'GET', path: `/web/sso/callback?state=${encodeURIComponent(state)}&code=c1` });
    expect(forged.status).toBe(403);

    // callback WITH the matching nonce cookie → 302 to '/', setting the session cookie.
    const cb = await raw({
      method: 'GET',
      path: `/web/sso/callback?state=${encodeURIComponent(state)}&code=c1`,
      headers: { cookie: nonceCookie },
    });
    expect(cb.status).toBe(302);
    expect(cb.headers['location']).toBe('/');
    const setCookie = String(cb.headers['set-cookie']?.[0] ?? '');
    expect(setCookie).toMatch(/^wairon_session=ws_[0-9a-f]+/);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Lax/);
    const sessionId = /wairon_session=(ws_[0-9a-f]+)/.exec(setCookie)![1];

    // The cookie authenticates /web/context.
    const ctx = await raw({ method: 'GET', path: '/web/context', headers: { cookie: `wairon_session=${sessionId}` } });
    expect(ctx.status).toBe(200);
    expect(JSON.parse(ctx.body).subject.userId).toBe(`sso:${PROVIDER_ID}:ext-1`);

    // logout clears the cookie and removes the session.
    const out = await raw({
      method: 'POST',
      path: '/web/logout',
      headers: { cookie: `wairon_session=${sessionId}`, 'x-wairon-web': '1' },
    });
    expect(out.status).toBe(200);
    expect(String(out.headers['set-cookie']?.[0] ?? '')).toMatch(/Max-Age=0/);
    expect(getWebSessionById(dataDir, sessionId)).toBeNull();
  });

  it('a cookie-authenticated web mutation without the CSRF header is 403', async () => {
    enableWebUi();
    const s = createWebSession(dataDir, {
      id: '',
      subject: SUBJECT,
      projects: ['*'],
      createdAt: '',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    // Missing X-Wairon-Web → 403; the session is untouched.
    const res = await raw({ method: 'POST', path: '/web/logout', headers: { cookie: `wairon_session=${s.id}` } });
    expect(res.status).toBe(403);
    expect(getWebSessionById(dataDir, s.id)).not.toBeNull();
  });

  it('the session cookie bridges /mcp (browser session drives spec authoring); no auth → 401', async () => {
    createProjectRecord(dataDir, 'proj-a');
    allow(dataDir, 'u-1', 'project:read', 'project', 'proj-a');
    const s = createWebSession(dataDir, {
      id: '',
      subject: SUBJECT,
      projects: ['proj-a'],
      createdAt: '',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const authed = await raw({
      method: 'POST',
      path: '/mcp?project=proj-a',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        cookie: `wairon_session=${s.id}`,
        'x-wairon-web': '1',
      },
      body: rpc('sdd_get_status'),
    });
    expect(authed.status).toBe(200);
    expect(authed.body).not.toContain('unauthorized');

    const anon = await raw({
      method: 'POST',
      path: '/mcp?project=proj-a',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: rpc('sdd_get_status'),
    });
    expect(anon.status).toBe(401);
  }, 20_000);

  it('CSRF: a cookie-auth /mcp mutation needs the header, but a bearer request is exempt', async () => {
    createProjectRecord(dataDir, 'proj-a');
    allow(dataDir, 'u-1', 'project:read', 'project', 'proj-a');
    const s = createWebSession(dataDir, {
      id: '',
      subject: SUBJECT,
      projects: ['proj-a'],
      createdAt: '',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });

    // Cookie-authenticated /mcp WITHOUT the header → 403 (never dispatched).
    const blocked = await raw({
      method: 'POST',
      path: '/mcp?project=proj-a',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', cookie: `wairon_session=${s.id}` },
      body: rpc('sdd_get_status'),
    });
    expect(blocked.status).toBe(403);

    // A BEARER token carries no ambient cookie, so it is exempt from the header.
    const bearer = 'wk_' + crypto.randomBytes(8).toString('hex');
    allow(dataDir, 'u-bearer', 'project:read', 'project', 'proj-a');
    const record: ApiKeyRecord = {
      id: 'bearer-1',
      keyHash: hashToken(bearer),
      projects: ['proj-a'],
      createdAt: new Date().toISOString(),
      ownerSubject: { userId: 'u-bearer', kind: 'human', issuer: 'local' },
    };
    createCredential(dataDir, record);
    const ok = await raw({
      method: 'POST',
      path: '/mcp?project=proj-a',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${bearer}`,
      },
      body: rpc('sdd_get_status'),
    });
    expect(ok.status).toBe(200);
  }, 20_000);

  it('GET /web/canvas serves an authorized project canvas (200 text/html) and forbids an out-of-scope project (403)', async () => {
    enableWebUi();
    const rec = createProjectRecord(dataDir, 'proj-a');
    // Seed a minimal real project tree so the canvas renders over actual specs.
    fs.mkdirSync(path.join(rec.rootPath, '.wai', 'specs'), { recursive: true });
    runWithProjectRoot(rec.rootPath, () => provisionProject('CanvasSys'));
    invalidateSpecCache();

    // The canvas gate goes through the visibility view: the project must be
    // PLACED and the subject must have project:read reach.
    createOrgUnit(dataDir, { id: '', slug: 'unit-cv', name: 'CV', kind: 'team', status: 'active', createdAt: new Date().toISOString(), createdBy: SUBJECT });
    placeProject(dataDir, { id: 'pl-cv', projectId: 'proj-a', unitId: 'unit-cv', role: 'owner', createdAt: new Date().toISOString(), createdBy: SUBJECT });
    allow(dataDir, 'u-1', 'project:read', 'project', 'proj-a');

    const s = createWebSession(dataDir, {
      id: '',
      subject: SUBJECT,
      projects: ['proj-a'],
      createdAt: '',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });

    // Authorized: 200 with the SAME renderCanvasHtml document the static export emits.
    const okCv = await raw({
      method: 'GET',
      path: '/web/canvas?projectId=proj-a',
      headers: { cookie: `wairon_session=${s.id}` },
    });
    expect(okCv.status).toBe(200);
    expect(okCv.headers['content-type']).toMatch(/text\/html/);
    expect(okCv.body.toLowerCase()).toContain('<!doctype html');
    expect(okCv.body).toContain('architecture canvas');

    // Out-of-scope project → 403 (no existence leak), never a rendered canvas.
    const forbidden = await raw({
      method: 'GET',
      path: '/web/canvas?projectId=proj-b',
      headers: { cookie: `wairon_session=${s.id}` },
    });
    expect(forbidden.status).toBe(403);
  }, 20_000);

  it('admin routes: an instance-admin session reads the scoped control-plane views', async () => {
    enableWebUi();
    const instance = ensureInstanceIdentity(dataDir);
    const admin = createWebSession(dataDir, {
      id: '',
      subject: { userId: instance.superadminUserId, kind: 'human', issuer: 'local' },
      projects: ['*'],
      createdAt: '',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const cookie = `wairon_session=${admin.id}`;

    const users = await raw({ method: 'GET', path: '/web/admin/users', headers: { cookie } });
    expect(users.status).toBe(200);
    expect(JSON.parse(users.body)).toHaveProperty('users');

    const health = await raw({ method: 'GET', path: '/web/admin/health', headers: { cookie } });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body)).toHaveProperty('status');

    const approvals = await raw({ method: 'GET', path: '/web/admin/approvals', headers: { cookie } });
    expect(approvals.status).toBe(200);
    expect(JSON.parse(approvals.body)).toHaveProperty('requests');

    const landscape = await raw({ method: 'GET', path: '/web/admin/landscape', headers: { cookie } });
    expect(landscape.status).toBe(200);
    expect(JSON.parse(landscape.body)).toHaveProperty('nodes');
  }, 20_000);

  it('admin routes: a viewer session (no admin permission) is refused with 403, no data leak', async () => {
    enableWebUi();
    const viewer = createWebSession(dataDir, {
      id: '',
      subject: SUBJECT,
      projects: ['demo'],
      createdAt: '',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const cookie = `wairon_session=${viewer.id}`;

    // listUsers and getHealthReport both throw ForbiddenError on empty scope → 403.
    expect((await raw({ method: 'GET', path: '/web/admin/users', headers: { cookie } })).status).toBe(403);
    expect((await raw({ method: 'GET', path: '/web/admin/health', headers: { cookie } })).status).toBe(403);
  }, 20_000);

  it('admin routes require the web UI to be enabled (404 when disabled)', async () => {
    // webUiEnabled defaults false — the admin routes are part of /web and 404 with it.
    expect((await raw({ method: 'GET', path: '/web/admin/users' })).status).toBe(404);
  });
});

// ── Web admin orchestrator (sdd_host) ────────────────────────────────────────
//
// The bridge exposing the control-plane admin capabilities on the PUBLIC data
// plane. User / IdP / key methods forward to the identity/admin orchestrators
// with the session as the credential; org-unit methods are owned here (require an
// instance-wide admin grant, mutate through the organization repository, audit).

describe('web admin orchestrator (sdd_host)', () => {
  let dataDir: string;
  let cfg: HostConfig;
  const savedEnv = { ...process.env };
  const FUTURE = (): string => new Date(Date.now() + 3_600_000).toISOString();

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-webadmin-'));
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    process.env.WAIRON_DATA_DIR = dataDir;
    setSecret(SECRET_REF, SECRET_VALUE);
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
  });
  afterEach(() => {
    process.env = { ...savedEnv };
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  });

  /** A session bound to the persisted built-in super-admin (the instance-admin). */
  function adminSession(): string {
    const instance = ensureInstanceIdentity(dataDir);
    return createWebSession(dataDir, {
      id: '',
      subject: { userId: instance.superadminUserId, kind: 'human', issuer: 'local' },
      projects: ['*'],
      createdAt: '',
      expiresAt: FUTURE(),
    }).id;
  }
  /** The persisted built-in super-admin's userId (token-ownership assertions). */
  function adminUserId(): string {
    return ensureInstanceIdentity(dataDir).superadminUserId;
  }
  function viewerSession(): string {
    return createWebSession(dataDir, {
      id: '',
      subject: { userId: 'viewer', kind: 'human', issuer: 'local' },
      projects: ['demo'],
      createdAt: '',
      expiresAt: FUTURE(),
    }).id;
  }

  it('org-unit methods require an instance-wide admin grant (owned auth) and audit writes', () => {
    const admin = adminSession();
    const viewer = viewerSession();

    // Admin creates + lists organization units; a security-level audit event is written.
    const unit = webadmin.upsertOrganizationUnit(cfg, admin, {
      id: '',
      name: 'Team One',
      slug: 'team-one',
      kind: 'business_entity',
      status: 'active',
      createdAt: '',
      createdBy: SUBJECT,
    });
    expect(unit.id).toBeTruthy();
    expect(webadmin.listOrganizationUnits(cfg, admin).map((u) => u.id)).toContain(unit.id);
    const up = auditQuery(dataDir, { action: 'org.unit.upsert' });
    expect(up).toHaveLength(1);
    expect(up[0].level).toBe('security');

    // A viewer session (no instance-admin grant) is denied on read AND write.
    expect(() => webadmin.listOrganizationUnits(cfg, viewer)).toThrow(ForbiddenError);
    expect(() =>
      webadmin.upsertOrganizationUnit(cfg, viewer, {
        id: '',
        name: 'X',
        slug: 'x',
        kind: 'team',
        status: 'active',
        createdAt: '',
        createdBy: SUBJECT,
      }),
    ).toThrow(ForbiddenError);
    expect(() => webadmin.placeProject(cfg, viewer, 'proj-a', unit.id)).toThrow(ForbiddenError);
  });

  it('placeProject binds a project to a unit through the repository and audits', () => {
    const admin = adminSession();
    const unit = webadmin.upsertOrganizationUnit(cfg, admin, {
      id: '',
      name: 'Team',
      slug: 'unit-1',
      kind: 'business_entity',
      status: 'active',
      createdAt: '',
      createdBy: SUBJECT,
    });
    createProjectRecord(dataDir, 'proj-a');

    webadmin.placeProject(cfg, admin, 'proj-a', unit.id);
    expect(listProjectPlacements(dataDir, 'proj-a', unit.id)).toHaveLength(1);
    const ev = auditQuery(dataDir, { action: 'org.placement.set' });
    expect(ev).toHaveLength(1);
    expect(ev[0].level).toBe('security');
  });

  it('placeProject MOVES the owner placement on re-place — one owner unit, never a duplicate', () => {
    const admin = adminSession();
    const mk = (slug: string) =>
      webadmin.upsertOrganizationUnit(cfg, admin, {
        id: '',
        name: slug,
        slug,
        kind: 'business_entity',
        status: 'active',
        createdAt: '',
        createdBy: SUBJECT,
      });
    const unitA = mk('move-a');
    const unitB = mk('move-b');
    createProjectRecord(dataDir, 'proj-move');

    webadmin.placeProject(cfg, admin, 'proj-move', unitA.id);
    webadmin.placeProject(cfg, admin, 'proj-move', unitB.id);

    // The owner placement MOVED (registry update path) — no stale row remains
    // to draw an empty "owner" frame on the environment canvas.
    const all = listProjectPlacements(dataDir, 'proj-move');
    expect(all).toHaveLength(1);
    expect(all[0].unitId).toBe(unitB.id);
    expect(all[0].role).toBe('owner');
  });

  it('user / IdP methods forward with the session as the credential (upstream scope applies)', () => {
    const admin = adminSession();
    const viewer = viewerSession();

    // IdP upsert/list forward to the identity orchestrator (instance-admin only).
    const stored = webadmin.upsertIdentityProvider(cfg, admin, providerConfig());
    expect(stored.provider.id).toBe(PROVIDER_ID);
    expect(stored.warnings).toEqual([]);
    expect(webadmin.listIdentityProviders(cfg, admin).map((l) => l.provider.id)).toContain(PROVIDER_ID);
    const unset = webadmin.upsertIdentityProvider(cfg, admin, providerConfig({ allowedRedirectUris: [] }));
    expect(unset.warnings).toHaveLength(1);
    expect(webadmin.listIdentityProviders(cfg, admin).find((l) => l.provider.id === PROVIDER_ID)?.setupProblem).toBe(unset.warnings[0]);
    // A viewer session is refused by the upstream orchestrator (no new auth surface).
    expect(() => webadmin.listIdentityProviders(cfg, viewer)).toThrow(ForbiddenError);

    // listUsers forwards + scope-filters; an admin sees the directory, a viewer is denied.
    expect(Array.isArray(webadmin.listUsers(cfg, admin))).toBe(true);
    expect(() => webadmin.listUsers(cfg, viewer)).toThrow(ForbiddenError);
  });

  // The exact shape an operator enters for a DELEGATED UNIT ADMIN: a project:admin
  // assignment bounded to org unit X. It must be treated as unit-scoped, NEVER the
  // instance super-admin.
  it('SECURITY (Finding A): a unit-scoped project:admin is NOT instance-admin — org + IdP methods reject it', () => {
    allow(dataDir, 'unit-admin', 'project:admin', 'unit', 'unit-x');
    const unitAdmin = createWebSession(dataDir, {
      id: '',
      subject: { userId: 'unit-admin', kind: 'human', issuer: 'local' },
      projects: ['*'],
      createdAt: '',
      expiresAt: FUTURE(),
    }).id;

    // Every instance-admin-gated surface must refuse the unit-scoped-wildcard grant.
    expect(() => webadmin.listOrganizationUnits(cfg, unitAdmin)).toThrow(ForbiddenError);
    expect(() =>
      webadmin.upsertOrganizationUnit(cfg, unitAdmin, {
        id: '',
        name: 'X',
        slug: 'x2',
        kind: 'team',
        status: 'active',
        createdAt: '',
        createdBy: SUBJECT,
      }),
    ).toThrow(ForbiddenError);
    expect(() => webadmin.placeProject(cfg, unitAdmin, 'proj-a', 'unit-x')).toThrow(ForbiddenError);
    expect(() => webadmin.upsertIdentityProvider(cfg, unitAdmin, providerConfig())).toThrow(ForbiddenError);

    // A GENUINE instance-admin (projectId '*', no orgUnitId) still passes.
    expect(webadmin.listOrganizationUnits(cfg, adminSession())).toBeDefined();
  });

  it('SECURITY (Finding B): a {projectId:*, orgUnitId} unit read/write holder mints ONLY within its unit, never cross-tenant', () => {
    const admin = adminSession();
    // Unit U owns proj-in-unit; proj-other belongs to a different tenant (unplaced).
    const unit = webadmin.upsertOrganizationUnit(cfg, admin, {
      id: '',
      name: 'U',
      slug: 'unit-u',
      kind: 'business_entity',
      status: 'active',
      createdAt: '',
      createdBy: SUBJECT,
    });
    createProjectRecord(dataDir, 'proj-in-unit');
    createProjectRecord(dataDir, 'proj-other');
    webadmin.placeProject(cfg, admin, 'proj-in-unit', unit.id);

    allow(dataDir, 'unit-rw', 'project:read', 'unit', unit.id);
    allow(dataDir, 'unit-rw', 'project:write', 'unit', unit.id);
    const unitRW = createWebSession(dataDir, {
      id: '',
      subject: { userId: 'unit-rw', kind: 'human', issuer: 'local' },
      projects: ['*'],
      createdAt: '',
      expiresAt: FUTURE(),
    }).id;

    // In-unit project: the mint is allowed (resolved scope covers it).
    expect(typeof webadmin.mintProjectToken(cfg, unitRW, 'proj-in-unit', true)).toBe('string');
    // Another tenant's project (outside the unit subtree): DENIED — no cross-tenant mint.
    expect(() => webadmin.mintProjectToken(cfg, unitRW, 'proj-other', false)).toThrow(ForbiddenError);
  });

  it('mintProjectToken mints a single-project agent token OWNED by the caller; revokeProjectToken revokes it', () => {
    const admin = adminSession();
    createProjectRecord(dataDir, 'proj-a');

    // A read-only agent token: it authenticates and is NARROWED to exactly one
    // project — it stores no permissions (it acts as the owner's live authority),
    // entirely separate from the human's web session, but OWNED by the minting
    // caller (for lifecycle/revocation).
    const token = webadmin.mintProjectToken(cfg, admin, 'proj-a', false);
    expect(token).toMatch(/^wk_[0-9a-f]+$/);
    const p = authenticate(dataDir, token);
    expect(p.authenticated).toBe(true);
    expect(p.projects).toEqual(['proj-a']);

    // The stored record is OWNED by the caller (the session's subject) — NOT an
    // ownerless service credential with an empty ownerUserId.
    const rec = findByTokenHash(dataDir, hashToken(token))!;
    expect(rec.ownerSubject?.userId).toBe(adminUserId());
    expect(rec.createdBySubject?.userId).toBe(adminUserId());

    // A write token is identically narrowing-only (write authority resolves live).
    const wToken = webadmin.mintProjectToken(cfg, admin, 'proj-a', true);
    expect(authenticate(dataDir, wToken).projects).toEqual(['proj-a']);

    // Revoke by id → the token no longer authenticates.
    webadmin.revokeProjectToken(cfg, admin, rec.id);
    expect(authenticate(dataDir, token).authenticated).toBe(false);
    // token.mint.self + token.revoke.self security events were written upstream.
    expect(auditQuery(dataDir, { action: 'token.mint.self' }).length).toBeGreaterThanOrEqual(1);
    expect(auditQuery(dataDir, { action: 'token.revoke.self' })).toHaveLength(1);
  });

  it('mintProjectToken is self-scoped: a viewer mints read for its own project, but write and out-of-scope are denied', () => {
    const viewer = viewerSession();
    createProjectRecord(dataDir, 'demo');
    // The viewer holds ONLY project:read on demo.
    allow(dataDir, 'viewer', 'project:read', 'project', 'demo');

    // Self-service mint of a READ token for that project SUCCEEDS — the mint is
    // self-scoped and the token acts as the owner's live authority afterwards.
    const token = webadmin.mintProjectToken(cfg, viewer, 'demo', false);
    const p = authenticate(dataDir, token);
    expect(p.projects).toEqual(['demo']);
    // Owned by the viewer (not service/empty).
    const rec = findByTokenHash(dataDir, hashToken(token))!;
    expect(rec.ownerSubject?.userId).toBe('viewer');

    // Requesting WRITE exceeds the viewer's own access (project:read only) → Forbidden.
    expect(() => webadmin.mintProjectToken(cfg, viewer, 'demo', true)).toThrow(ForbiddenError);
    // A project the viewer has NO access to → Forbidden (cannot mint beyond own reach).
    createProjectRecord(dataDir, 'other');
    expect(() => webadmin.mintProjectToken(cfg, viewer, 'other', false)).toThrow(ForbiddenError);
  });

  it('listMyTokens returns only the caller-owned tokens (summaries); revokeSelfToken by a non-owner is rejected', () => {
    createProjectRecord(dataDir, 'proj-a');
    createProjectRecord(dataDir, 'proj-b');
    // Two distinct users, each with their own session + read/write reach on one project.
    allow(dataDir, 'u-a', 'project:read', 'project', 'proj-a');
    allow(dataDir, 'u-a', 'project:write', 'project', 'proj-a');
    allow(dataDir, 'u-b', 'project:read', 'project', 'proj-b');
    const sessA = createWebSession(dataDir, {
      id: '', subject: { userId: 'u-a', kind: 'human', issuer: 'local' },
      projects: ['proj-a'],
      createdAt: '', expiresAt: FUTURE(),
    }).id;
    const sessB = createWebSession(dataDir, {
      id: '', subject: { userId: 'u-b', kind: 'human', issuer: 'local' },
      projects: ['proj-b'],
      createdAt: '', expiresAt: FUTURE(),
    }).id;

    const tokenA = webadmin.mintProjectToken(cfg, sessA, 'proj-a', true);
    webadmin.mintProjectToken(cfg, sessB, 'proj-b', false);

    // Each caller sees ONLY their own token, as a summary: neither the key nor its hash.
    const myA = webadmin.listMyTokens(cfg, sessA);
    expect(myA).toHaveLength(1);
    expect(myA[0].ownerSubject?.userId).toBe('u-a');
    expect(Object.keys(myA[0]).sort()).toEqual(['createdAt', 'id', 'label', 'ownerSubject', 'projects']);
    expect(Object.keys(webadmin.listMyTokens(cfg, sessB)[0])).toContain('readOnly');
    expect(myA.some((r) => r.ownerSubject?.userId === 'u-b')).toBe(false);
    expect(webadmin.listMyTokens(cfg, sessB).map((r) => r.ownerSubject?.userId)).toEqual(['u-b']);

    // A non-owner may NOT revoke someone else's token — rejected (not found), no
    // cross-user revocation, and A's token still authenticates.
    const recA = findByTokenHash(dataDir, hashToken(tokenA))!;
    expect(() => webadmin.revokeProjectToken(cfg, sessB, recA.id)).toThrow();
    expect(authenticate(dataDir, tokenA).authenticated).toBe(true);

    // The owner CAN revoke it → it stops authenticating.
    webadmin.revokeProjectToken(cfg, sessA, recA.id);
    expect(authenticate(dataDir, tokenA).authenticated).toBe(false);
  });

  it('SECURITY: deactivating the owning user revokes their self-minted agent token (owned, so the sweep catches it)', () => {
    createProjectRecord(dataDir, 'proj-a');
    // A hosted user who owns an agent token, plus their live session.
    repoUpsertUser(dataDir, {
      id: 'u-agent',
      subject: { userId: 'u-agent', kind: 'human', issuer: 'local' },
      status: 'active',
      roleBindings: [],
      createdAt: new Date().toISOString(),
    });
    allow(dataDir, 'u-agent', 'project:read', 'project', 'proj-a');
    const agentSession = createWebSession(dataDir, {
      id: '', subject: { userId: 'u-agent', kind: 'human', issuer: 'local' },
      projects: ['proj-a'],
      createdAt: '', expiresAt: FUTURE(),
    }).id;

    const token = webadmin.mintProjectToken(cfg, agentSession, 'proj-a', false);
    expect(authenticate(dataDir, token).authenticated).toBe(true);

    // An admin deactivates the OWNER. Because the token is OWNED by that user,
    // setUserStatus's revokeAllForOwner sweep catches it — the defect this closes.
    identity.setUserStatus(cfg, adminSession(), 'u-agent', 'inactive');
    expect(authenticate(dataDir, token).authenticated).toBe(false);
  });
});

// ── Web admin routes over HTTP (routeData) ───────────────────────────────────

describe('web admin routes over HTTP (sdd_host)', () => {
  let dataDir: string;
  let cfg: HostConfig;
  let server: http.Server;
  let port: number;
  const savedEnv = { ...process.env };
  const FUTURE = (): string => new Date(Date.now() + 3_600_000).toISOString();

  function raw(opts: { method: string; path: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, method: opts.method, path: opts.path, headers: opts.headers },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
        },
      );
      req.on('error', reject);
      if (opts.body !== undefined) req.write(opts.body);
      req.end();
    });
  }

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-webadmin-http-'));
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    process.env.WAIRON_DATA_DIR = dataDir;
    fs.writeFileSync(path.join(dataDir, 'exposure-policy.json'), JSON.stringify({ webUiEnabled: true, requireTls: false }));
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    server = http.createServer((req, res) => routeData(cfg, req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env = { ...savedEnv };
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  });

  // The admin session's subject IS the persisted superadmin UUID — instance
  // admin is a subject-identity check now, never a stored assignment.
  function adminSubject(): PrincipalSubject {
    const inst = ensureInstanceIdentity(dataDir);
    return { userId: inst.superadminUserId, kind: 'human', issuer: 'local' };
  }
  function adminCookie(): string {
    const s = createWebSession(dataDir, {
      id: '',
      subject: adminSubject(),
      projects: ['*'],
      createdAt: '',
      expiresAt: FUTURE(),
    });
    return `wairon_session=${s.id}`;
  }

  it('org-unit create forwards through the web admin orchestrator and is CSRF-gated', async () => {
    const cookie = adminCookie();
    const unitBody = JSON.stringify({ name: 'Team', slug: 'team', kind: 'business_entity', createdBy: { userId: 'u-1', kind: 'human', issuer: 'local' } });

    // A cookie-authenticated POST WITHOUT the CSRF header → 403 (never dispatched).
    const noCsrf = await raw({ method: 'POST', path: '/web/admin/org/units', headers: { cookie, 'content-type': 'application/json' }, body: unitBody });
    expect(noCsrf.status).toBe(403);

    // With the X-Wairon-Web header → 200; the unit is created.
    const create = await raw({
      method: 'POST',
      path: '/web/admin/org/units',
      headers: { cookie, 'content-type': 'application/json', 'x-wairon-web': '1' },
      body: unitBody,
    });
    expect(create.status).toBe(200);
    const unitId = JSON.parse(create.body).id as string;
    expect(unitId).toBeTruthy();

    // GET lists it back through the same route.
    const list = await raw({ method: 'GET', path: '/web/admin/org/units', headers: { cookie } });
    expect(list.status).toBe(200);
    expect(JSON.parse(list.body).units.map((u: { id: string }) => u.id)).toContain(unitId);
  }, 20_000);

  it('a viewer session is refused org administration over HTTP (403, no data leak)', async () => {
    const viewer = createWebSession(dataDir, {
      id: '',
      subject: { userId: 'viewer', kind: 'human', issuer: 'local' },
      projects: ['demo'],
      createdAt: '',
      expiresAt: FUTURE(),
    });
    const cookie = `wairon_session=${viewer.id}`;
    expect((await raw({ method: 'GET', path: '/web/admin/org/units', headers: { cookie } })).status).toBe(403);
  }, 20_000);

  it('provider upsert + list forward through /web/admin/providers', async () => {
    const cookie = adminCookie();
    const put = await raw({
      method: 'POST',
      path: '/web/admin/providers',
      headers: { cookie, 'content-type': 'application/json', 'x-wairon-web': '1' },
      body: JSON.stringify({ id: PROVIDER_ID, enabled: true, updatedAt: '' }),
    });
    expect(put.status).toBe(200);
    // The body names no redirect address: the save is answered with the warning.
    const saved = JSON.parse(put.body);
    expect(saved.provider.id).toBe(PROVIDER_ID);
    expect(saved.warnings).toHaveLength(1);
    expect(saved.warnings[0]).toContain('allowed redirect addresses');

    const list = await raw({ method: 'GET', path: '/web/admin/providers', headers: { cookie } });
    expect(list.status).toBe(200);
    const listed = JSON.parse(list.body).providers as { provider: { id: string }; setupProblem?: string }[];
    expect(listed.map((l) => l.provider.id)).toContain(PROVIDER_ID);
    expect(listed.find((l) => l.provider.id === PROVIDER_ID)?.setupProblem).toBe(saved.warnings[0]);
  }, 20_000);

  it('POST /web/tokens mints a single-project agent token (self-service), CSRF-gated; /web/tokens/revoke revokes it', async () => {
    const cookie = adminCookie();
    createProjectRecord(dataDir, 'proj-a');
    const body = JSON.stringify({ projectId: 'proj-a', write: true });

    // A cookie-authenticated POST WITHOUT the CSRF header → 403 (never dispatched).
    const noCsrf = await raw({ method: 'POST', path: '/web/tokens', headers: { cookie, 'content-type': 'application/json' }, body });
    expect(noCsrf.status).toBe(403);

    // With the X-Wairon-Web header → 201 with the plaintext token (shown once).
    const mint = await raw({
      method: 'POST',
      path: '/web/tokens',
      headers: { cookie, 'content-type': 'application/json', 'x-wairon-web': '1' },
      body,
    });
    expect(mint.status).toBe(201);
    const token = JSON.parse(mint.body).token as string;
    expect(token).toMatch(/^wk_[0-9a-f]+$/);
    // The minted token is NARROWED to exactly the one project, never instance-wide.
    const p = authenticate(dataDir, token);
    expect(p.projects).toEqual(['proj-a']);
    expect(p.subject?.userId).toBe(adminSubject().userId);

    // Revoke it by id through the self-service route → 200, and it stops authenticating.
    const rec = findByTokenHash(dataDir, hashToken(token))!;
    const revoke = await raw({
      method: 'POST',
      path: '/web/tokens/revoke',
      headers: { cookie, 'content-type': 'application/json', 'x-wairon-web': '1' },
      body: JSON.stringify({ id: rec.id }),
    });
    expect(revoke.status).toBe(200);
    expect(authenticate(dataDir, token).authenticated).toBe(false);
  }, 20_000);

  it('GET /web/tokens lists the caller-owned tokens (no CSRF header needed) and shows summaries, never the key or its hash', async () => {
    const cookie = adminCookie();
    createProjectRecord(dataDir, 'proj-a');

    // Mint one token for this session (CSRF-gated POST).
    const mint = await raw({
      method: 'POST',
      path: '/web/tokens',
      headers: { cookie, 'content-type': 'application/json', 'x-wairon-web': '1' },
      body: JSON.stringify({ projectId: 'proj-a', write: false }),
    });
    expect(mint.status).toBe(201);
    const token = JSON.parse(mint.body).token as string;
    const rec = findByTokenHash(dataDir, hashToken(token))!;

    // GET is a read — it needs NO X-Wairon-Web header (only cookie POSTs are gated).
    const list = await raw({ method: 'GET', path: '/web/tokens', headers: { cookie } });
    expect(list.status).toBe(200);
    const tokens = JSON.parse(list.body).tokens as OwnTokenSummary[];
    const mine = tokens.find((t) => t.id === rec.id)!;
    expect(mine).toBeTruthy();
    // Owned by the caller, and a summary: neither the key nor its hash, nor who minted it.
    expect(mine.ownerSubject?.userId).toBe(adminSubject().userId);
    expect(list.body).not.toContain(token);
    expect(list.body).not.toContain(rec.keyHash);
    expect(list.body).not.toContain('keyHash');
    expect(list.body).not.toContain('createdBySubject');
  }, 20_000);
});

// ── Web project orchestrator (session-scoped project lifecycle) ──────────────
//
// listProjects is OWNED here (the admin list is master-only): it resolves the
// session to a Principal, computes the caller's project:read visible scopes over
// the org tree, and returns only the in-scope project records (an instance admin
// sees all). create/lock/destroy are thin forwards to the admin
// orchestrator with the session AS the credential, so admin.ts's resolver
// authorization applies unchanged (a caller lacking permission is refused with
// AdminAuthError → 403).

describe('web project orchestrator (sdd_host)', () => {
  let dataDir: string;
  let cfg: HostConfig;
  const savedEnv = { ...process.env };
  const FUTURE = (): string => new Date(Date.now() + 3_600_000).toISOString();

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-webproject-'));
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    process.env.WAIRON_DATA_DIR = dataDir;
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
  });
  afterEach(() => {
    process.env = { ...savedEnv };
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  });

  function session(userId: string, projects: string[] = ['*']): string {
    return createWebSession(dataDir, {
      id: '',
      subject: { userId, kind: 'human', issuer: 'local' },
      projects,
      createdAt: '',
      expiresAt: FUTURE(),
    }).id;
  }
  // Instance admin = the persisted boot-UUID subject identity, never an assignment.
  const superAdmin = (): string => {
    const inst = ensureInstanceIdentity(dataDir);
    return createWebSession(dataDir, {
      id: '',
      subject: { userId: inst.superadminUserId, kind: 'human', issuer: 'local' },
      projects: ['*'],
      createdAt: '',
      expiresAt: FUTURE(),
    }).id;
  };

  it('listProjects returns only the caller-visible projects; an instance admin sees all', () => {
    const unit = seedUnit(dataDir, 'team-a');
    createProjectRecord(dataDir, 'proj-a');
    createProjectRecord(dataDir, 'proj-b');
    placeProject(dataDir, { id: '', projectId: 'proj-a', unitId: unit.id, role: 'owner', createdAt: '', createdBy: SUBJECT });

    // A reader assigned project:read over the PLACED proj-a sees exactly that.
    allow(dataDir, 'u-proj', 'project:read', 'project', 'proj-a');
    expect(webproject.listProjects(cfg, session('u-proj')).map((r) => r.id)).toEqual(['proj-a']);

    // The instance admin sees every hosted project — including the unplaced
    // proj-b, which no unit-scoped permission can reach.
    expect(webproject.listProjects(cfg, superAdmin()).map((r) => r.id).sort()).toEqual(['proj-a', 'proj-b']);

    // An absent/expired session resolves to no permissions → an empty list (never throws).
    expect(webproject.listProjects(cfg, 'ws_not-a-real-session')).toEqual([]);
  });

  it('listProjects unions read/write/admin — a WRITE-only user still sees (and can open) the project', () => {
    const unit = seedUnit(dataDir, 'team-a');
    createProjectRecord(dataDir, 'proj-a');
    placeProject(dataDir, { id: '', projectId: 'proj-a', unitId: unit.id, role: 'owner', createdAt: '', createdBy: SUBJECT });

    // project:write ONLY (no project:read) must still surface the project — a
    // user who can write specs has to be able to see the project and open its
    // canvas (the canvas gate reuses this listing).
    allow(dataDir, 'u-writer', 'project:write', 'project', 'proj-a');
    expect(webproject.listProjects(cfg, session('u-writer')).map((r) => r.id)).toEqual(['proj-a']);

    // project:admin-only likewise (the consumer-side capability union).
    allow(dataDir, 'u-adm', 'project:admin', 'project', 'proj-a');
    expect(webproject.listProjects(cfg, session('u-adm')).map((r) => r.id)).toEqual(['proj-a']);
  });

  it('listProjects expands a unit-scoped assignment across the org subtree (placed projects only)', () => {
    const eng = seedUnit(dataDir, 'eng');
    const web = seedUnit(dataDir, 'web', { parentId: eng.id });
    createProjectRecord(dataDir, 'web-proj');
    createProjectRecord(dataDir, 'sales-proj');
    placeProject(dataDir, { id: '', projectId: 'web-proj', unitId: web.id, role: 'owner', createdAt: '', createdBy: SUBJECT });

    // project:read assigned on the eng subtree covers the project placed in the
    // child unit — the sales-proj (unplaced) is in nobody's view.
    allow(dataDir, 'u-proj', 'project:read', 'unit', eng.id);
    expect(webproject.listProjects(cfg, session('u-proj')).map((r) => r.id)).toEqual(['web-proj']);
  });

  it('createProject forwards with the session: a permission-holder succeeds, a viewer is Forbidden (403)', () => {
    // The instance admin creates a project into the required unit (provisioned +
    // placed) — the create routes through the POLICY-AWARE initialization, so
    // the instance pack policy applies to web creates exactly as to MCP init.
    const unit = seedUnit(dataDir, 'team');
    const { record: rec } = webproject.createProject(cfg, superAdmin(), 'new-proj', unit.id);
    expect(rec.id).toBe('new-proj');
    expect(listProjectRecords(dataDir).some((r) => r.id === 'new-proj')).toBe(true);

    // A viewer (project:read only) holds no project:create authority → refused, nothing allocated.
    allow(dataDir, 'viewer', 'project:read', 'unit', unit.id);
    expect(() => webproject.createProject(cfg, session('viewer'), 'denied', unit.id)).toThrow(ForbiddenError);
    expect(listProjectRecords(dataDir).some((r) => r.id === 'denied')).toBe(false);
  }, 20_000);

  it('destroyProject forwards with the session: a permission-holder succeeds, a viewer is denied (403)', () => {
    const unit = seedUnit(dataDir, 'team');
    webproject.createProject(cfg, superAdmin(), 'gone-soon', unit.id);
    webproject.destroyProject(cfg, superAdmin(), 'gone-soon');
    expect(listProjectRecords(dataDir).some((r) => r.id === 'gone-soon')).toBe(false);

    createProjectRecord(dataDir, 'demo');
    allow(dataDir, 'viewer', 'project:read', 'project', 'demo');
    expect(() => webproject.destroyProject(cfg, session('viewer'), 'demo')).toThrow(AdminAuthError);
    expect(listProjectRecords(dataDir).some((r) => r.id === 'demo')).toBe(true);
  }, 20_000);

  it('lockProject forwards with the session: a viewer is denied (403); a permission-holder passes the gate', () => {
    createProjectRecord(dataDir, 'demo');
    allow(dataDir, 'viewer', 'project:read', 'project', 'demo');
    expect(() => webproject.lockProject(cfg, session('viewer'), 'demo')).toThrow(ForbiddenError);

    // The instance admin passes the authorization gate; the lock itself may fail
    // validate-as-complete, but that must NOT be an authorization denial.
    const unit = seedUnit(dataDir, 'team');
    webproject.createProject(cfg, superAdmin(), 'lockable', unit.id);
    let err: unknown;
    try {
      webproject.lockProject(cfg, superAdmin(), 'lockable');
    } catch (e) {
      err = e;
    }
    expect(err).not.toBeInstanceOf(AdminAuthError);
    expect(err).not.toBeInstanceOf(ForbiddenError);
  }, 20_000);

});

// ── Web project routes over HTTP (routeData) ─────────────────────────────────

describe('web project routes over HTTP (sdd_host)', () => {
  let dataDir: string;
  let cfg: HostConfig;
  let server: http.Server;
  let port: number;
  const savedEnv = { ...process.env };
  const FUTURE = (): string => new Date(Date.now() + 3_600_000).toISOString();

  function raw(opts: { method: string; path: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, method: opts.method, path: opts.path, headers: opts.headers },
        (res) => {
          let data = '';
          res.on('data', (c) => (data += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
        },
      );
      req.on('error', reject);
      if (opts.body !== undefined) req.write(opts.body);
      req.end();
    });
  }

  function enableWebUi(): void {
    fs.writeFileSync(path.join(dataDir, 'exposure-policy.json'), JSON.stringify({ webUiEnabled: true, requireTls: false }));
  }
  function adminCookie(): string {
    const inst = ensureInstanceIdentity(dataDir);
    const s = createWebSession(dataDir, {
      id: '', subject: { userId: inst.superadminUserId, kind: 'human', issuer: 'local' },
      projects: ['*'], createdAt: '', expiresAt: FUTURE(),
    });
    return `wairon_session=${s.id}`;
  }
  // The viewer's authority comes from allow() seeding in each test, never the session.
  function viewerCookie(): string {
    const s = createWebSession(dataDir, {
      id: '', subject: { userId: 'viewer', kind: 'human', issuer: 'local' },
      projects: ['demo'], createdAt: '', expiresAt: FUTURE(),
    });
    return `wairon_session=${s.id}`;
  }

  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-webproject-http-'));
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    process.env.WAIRON_DATA_DIR = dataDir;
    // webUiEnabled defaults OFF here so the 404 gate is exercised; enableWebUi() turns it on.
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    server = http.createServer((req, res) => routeData(cfg, req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });
  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env = { ...savedEnv };
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  });

  it('webUiEnabled=false (default): every /web/projects route answers 404', async () => {
    const cookie = adminCookie(); // a valid session exists, but the surface is gated off
    expect((await raw({ method: 'GET', path: '/web/projects', headers: { cookie } })).status).toBe(404);
    for (const p of ['/web/projects', '/web/projects/lock', '/web/projects/destroy']) {
      const r = await raw({ method: 'POST', path: p, headers: { cookie, 'content-type': 'application/json', 'x-wairon-web': '1' }, body: '{}' });
      expect(r.status).toBe(404);
    }
  });

  it('webUiEnabled=true: GET /web/projects returns the scoped list; create is CSRF-gated then created', async () => {
    enableWebUi();
    createProjectRecord(dataDir, 'proj-a');
    createProjectRecord(dataDir, 'proj-b');
    const unit = seedUnit(dataDir, 'made-here-home');
    const cookie = adminCookie();

    // GET lists all for the instance admin (a read — no CSRF header needed).
    const list = await raw({ method: 'GET', path: '/web/projects', headers: { cookie } });
    expect(list.status).toBe(200);
    expect((JSON.parse(list.body).projects as { id: string }[]).map((p) => p.id).sort()).toEqual(['proj-a', 'proj-b']);

    // A cookie-authenticated POST WITHOUT the CSRF header → 403 (never dispatched).
    const noCsrf = await raw({ method: 'POST', path: '/web/projects', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ id: 'made-here', unitId: unit.id }) });
    expect(noCsrf.status).toBe(403);
    expect(listProjectRecords(dataDir).some((r) => r.id === 'made-here')).toBe(false);

    // With the X-Wairon-Web header → 201 and the project is created into the unit.
    const created = await raw({
      method: 'POST',
      path: '/web/projects',
      headers: { cookie, 'content-type': 'application/json', 'x-wairon-web': '1' },
      body: JSON.stringify({ id: 'made-here', unitId: unit.id }),
    });
    expect(created.status).toBe(201);
    expect(JSON.parse(created.body).record.id).toBe('made-here');
    expect(listProjectRecords(dataDir).some((r) => r.id === 'made-here')).toBe(true);
    expect(listProjectPlacements(dataDir, 'made-here').map((p) => p.unitId)).toEqual([unit.id]);
  }, 20_000);

  it('the Lock route refuses a writer until the design is approved (409), a reader with 403, and locks for a decider once approved on the review page', async () => {
    enableWebUi();
    const unit = seedUnit(dataDir, 'lock-team');
    const cookieOf = (userId: string): string => {
      const s = createWebSession(dataDir, {
        id: '', subject: { userId, kind: 'human', issuer: 'local' },
        projects: ['*'], createdAt: '', expiresAt: FUTURE(),
      });
      return `wairon_session=${s.id}`;
    };
    const postAs = (cookie: string, p: string, body: unknown): Promise<{ status: number; body: string }> =>
      raw({ method: 'POST', path: p, headers: { cookie, 'content-type': 'application/json', 'x-wairon-web': '1' }, body: JSON.stringify(body) });
    const getAs = (cookie: string, p: string): Promise<{ status: number; body: string }> =>
      raw({ method: 'GET', path: p, headers: { cookie } });
    const lockAs = (cookie: string): Promise<{ status: number; body: string }> => postAs(cookie, '/web/projects/lock', { projectId: 'lockable' });
    webproject.createProject(cfg, adminCookie().slice('wairon_session='.length), 'lockable', unit.id);
    // A design below the L0, so the lock has something to approve.
    seedSubsystem(recordRoot(dataDir, 'lockable')!, 'core');
    invalidateSpecCache();
    allow(dataDir, 'route-writer', 'project:write', 'project', 'lockable');
    allow(dataDir, 'route-decider', 'approval:decide', 'project', 'lockable');
    allow(dataDir, 'route-reader', 'project:read', 'project', 'lockable');
    allow(dataDir, 'route-decider', 'project:read', 'project', 'lockable');

    // The lock is an action: refused, naming what is missing, until the design is approved.
    const writer = await lockAs(cookieOf('route-writer'));
    expect(writer.status).toBe(409);
    expect(JSON.parse(writer.body).error).toContain('not approved for the lock');

    const reader = await lockAs(cookieOf('route-reader'));
    expect(reader.status).toBe(403);

    // The review page: what is shown, then the human's Approve (approval:decide only).
    const decider = cookieOf('route-decider');
    const review = await getAs(decider, '/web/projects/review?projectId=lockable');
    expect(review.status).toBe(200);
    expect(JSON.parse(review.body)).toMatchObject({ member: null, readiness: { ready: false, settings: { approver: 'human', approverFrom: 'default' } } });
    const shown = JSON.parse(review.body).readiness.stateId as string;
    expect((await postAs(cookieOf('route-writer'), '/web/projects/review/approve', { projectId: 'lockable', expectedStateId: shown })).status).toBe(403);
    // An Approve that names no review shown is refused (400); one naming an earlier design, 409.
    expect((await postAs(decider, '/web/projects/review/approve', { projectId: 'lockable' })).status).toBe(400);
    const stale = await postAs(decider, '/web/projects/review/approve', { projectId: 'lockable', expectedStateId: 'sha256:' + '0'.repeat(64) });
    expect(stale.status).toBe(409);
    expect(JSON.parse(stale.body)).toMatchObject({ code: 'REVIEW_STATE_MOVED', stateId: shown });
    const approved = await postAs(decider, '/web/projects/review/approve', { projectId: 'lockable', expectedStateId: shown });
    expect(approved.status).toBe(200);
    expect(JSON.parse(approved.body)).toMatchObject({ by: 'human', verdict: 'approved', reviewer: { id: 'route-decider', source: 'hosted' } });
    expect(JSON.parse((await getAs(decider, '/web/projects/review?projectId=lockable')).body).readiness.ready).toBe(true);

    const locked = await lockAs(decider);
    expect(locked.status).toBe(200);
    expect(JSON.parse(locked.body)).toMatchObject({ status: 'completed', action: 'project:lock' });
  }, 30_000);

  it('the approval settings routes: a project administrator sets the override, an enforced instance default refuses it, the instance default is administered at instance level', async () => {
    enableWebUi();
    const unit = seedUnit(dataDir, 'settings-team');
    const cookieOf = (userId: string): string => {
      const s = createWebSession(dataDir, {
        id: '', subject: { userId, kind: 'human', issuer: 'local' },
        projects: ['*'], createdAt: '', expiresAt: FUTURE(),
      });
      return `wairon_session=${s.id}`;
    };
    const postAs = (cookie: string, p: string, body: unknown): Promise<{ status: number; body: string }> =>
      raw({ method: 'POST', path: p, headers: { cookie, 'content-type': 'application/json', 'x-wairon-web': '1' }, body: JSON.stringify(body) });
    const getAs = (cookie: string, p: string): Promise<{ status: number; body: string }> =>
      raw({ method: 'GET', path: p, headers: { cookie } });
    webproject.createProject(cfg, adminCookie().slice('wairon_session='.length), 'configurable', unit.id);
    allow(dataDir, 'set-admin', 'project:admin', 'project', 'configurable');
    allow(dataDir, 'set-admin', 'project:read', 'project', 'configurable');
    allow(dataDir, 'set-reader', 'project:read', 'project', 'configurable');
    const admin = cookieOf('set-admin');

    // Defaults: a human approves, no agent review, each from the built-in default.
    const initial = await getAs(cookieOf('set-reader'), '/web/projects/approval-settings?projectId=configurable');
    expect(JSON.parse(initial.body)).toEqual({ approver: 'human', approverFrom: 'default', agentReview: false, agentReviewFrom: 'default', reviewGate: 'error', reviewGateFrom: 'default', reviewRounds: 5, reviewRoundsFrom: 'default' });

    // A reader cannot change them; the project administrator can.
    expect((await postAs(cookieOf('set-reader'), '/web/projects/approval-settings', { projectId: 'configurable', change: { agentReview: true } })).status).toBe(403);
    const set = await postAs(admin, '/web/projects/approval-settings', { projectId: 'configurable', change: { agentReview: true } });
    expect(set.status).toBe(200);
    expect(JSON.parse(set.body)).toMatchObject({ agentReview: true, agentReviewFrom: 'project' });

    // The instance default is the instance administrator's: another user is refused.
    expect((await getAs(admin, '/web/admin/approval-default')).status).toBe(403);
    const adminSession = adminCookie();
    expect(JSON.parse((await getAs(adminSession, '/web/admin/approval-default')).body)).toEqual({});
    const enforced = await postAs(adminSession, '/web/admin/approval-default', { change: { approver: 'agent', agentReview: false, enforced: true } });
    expect(enforced.status).toBe(200);
    expect(JSON.parse(enforced.body)).toEqual({ approver: 'agent', agentReview: false, enforced: true });

    // Enforced fields override the project's own, and the project cannot set them any more.
    const now = await getAs(admin, '/web/projects/approval-settings?projectId=configurable');
    expect(JSON.parse(now.body)).toEqual({ approver: 'agent', approverFrom: 'instance', agentReview: false, agentReviewFrom: 'instance', reviewGate: 'error', reviewGateFrom: 'default', reviewRounds: 5, reviewRoundsFrom: 'default' });
    const refused = await postAs(admin, '/web/projects/approval-settings', { projectId: 'configurable', change: { approver: 'human' } });
    expect(refused.status).toBe(403);
  }, 30_000);

  it('the review rule route: a decider ignores findings in bulk and restores them, a writer is refused, a stale review is a 409, and each ruling is audited', async () => {
    enableWebUi();
    const unit = seedUnit(dataDir, 'rule-team');
    const sessionOf = (userId: string): string => createWebSession(dataDir, {
      id: '', subject: { userId, kind: 'human', issuer: 'local' },
      projects: ['*'], createdAt: '', expiresAt: FUTURE(),
    }).id;
    const postAs = (session: string, p: string, body: unknown): Promise<{ status: number; body: string }> =>
      raw({ method: 'POST', path: p, headers: { cookie: `wairon_session=${session}`, 'content-type': 'application/json', 'x-wairon-web': '1' }, body: JSON.stringify(body) });
    webproject.createProject(cfg, adminCookie().slice('wairon_session='.length), 'ruled', unit.id);
    configureHostedApproval(cfg, adminCookie().slice('wairon_session='.length), 'ruled', { agentReview: true });
    for (const c of ['project:read', 'project:write'] as const) allow(dataDir, 'rule-writer', c, 'project', 'ruled');
    for (const c of ['project:read', 'approval:decide'] as const) allow(dataDir, 'rule-decider', c, 'project', 'ruled');
    const writer = sessionOf('rule-writer');
    const decider = sessionOf('rule-decider');
    const review = recordHostedAgentReview(cfg, writer, 'ruled', {
      findings: [
        { ref: 'ruled/a', text: 'First.', origin: 'new', severity: 'error' },
        { ref: 'ruled/b', text: 'Second.', origin: 'new', severity: 'critical' },
      ],
      checked: [{ ref: 'ruled/c', claim: 'c holds', evidence: 'specs' }],
      unchecked: [],
    }, 'reviewer-agent', 's-1').review;
    expect(review.verdict).toBe('changes');
    const rule = (session: string, body: unknown) => postAs(session, '/web/projects/review/rule', body);

    // The writer (whom an agent reviewer acts for) may not ignore its findings.
    expect((await rule(writer, { projectId: 'ruled', reviewedAt: review.at, rulings: [{ index: 0, reason: 'x' }] })).status).toBe(403);
    // A malformed body is a 400; a stale review is a 409 naming its code.
    expect((await rule(decider, { projectId: 'ruled', reviewedAt: review.at, rulings: [] })).status).toBe(400);
    const stale = await rule(decider, { projectId: 'ruled', reviewedAt: '2026-01-01T00:00:00.000Z', rulings: [{ index: 0 }] });
    expect(stale.status).toBe(409);
    expect(JSON.parse(stale.body)).toMatchObject({ code: 'RULING_REVIEW_STALE' });
    const unknown = await rule(decider, { projectId: 'ruled', reviewedAt: review.at, rulings: [{ index: 7 }] });
    expect(unknown.status).toBe(409);
    expect(JSON.parse(unknown.body)).toMatchObject({ code: 'RULING_FINDING_UNKNOWN' });

    // Ignore both at once: the verdict derives to approved.
    const ignored = await rule(decider, { projectId: 'ruled', reviewedAt: review.at, rulings: [{ index: 0, reason: 'accepted' }, { index: 1, reason: 'later' }] });
    expect(ignored.status).toBe(200);
    const ignoredBody = JSON.parse(ignored.body);
    expect(ignoredBody.verdict).toBe('approved');
    expect(ignoredBody.report.findings.map((f: { ruling?: { reason?: string } }) => f.ruling?.reason)).toEqual(['accepted', 'later']);

    // Undo restores one.
    const restored = await rule(decider, { projectId: 'ruled', reviewedAt: review.at, rulings: [{ index: 1 }], undo: true });
    expect(restored.status).toBe(200);
    expect(JSON.parse(restored.body)).toMatchObject({ verdict: 'changes' });

    const events = auditQuery(dataDir, { action: 'review.findings.ruled' });
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.level === 'security' && e.projectId === 'ruled')).toBe(true);
  }, 30_000);

  it('a viewer is refused create/lock/destroy over HTTP (403, resolver denial) but can still read the scoped list', async () => {
    enableWebUi();
    const unit = seedUnit(dataDir, 'team');
    createProjectRecord(dataDir, 'demo');
    placeProject(dataDir, { id: '', projectId: 'demo', unitId: unit.id, role: 'owner', createdAt: '', createdBy: SUBJECT });
    allow(dataDir, 'viewer', 'project:read', 'project', 'demo');
    const cookie = viewerCookie();
    const post = (p: string, body: string): Promise<{ status: number; body: string }> =>
      raw({ method: 'POST', path: p, headers: { cookie, 'content-type': 'application/json', 'x-wairon-web': '1' }, body });

    expect((await post('/web/projects', JSON.stringify({ id: 'x', unitId: unit.id }))).status).toBe(403);
    expect((await post('/web/projects/lock', JSON.stringify({ projectId: 'demo' }))).status).toBe(403);
    expect((await post('/web/projects/destroy', JSON.stringify({ id: 'demo' }))).status).toBe(403);
    // Nothing was created or destroyed by the refused mutations.
    expect(listProjectRecords(dataDir).some((r) => r.id === 'demo')).toBe(true);
    expect(listProjectRecords(dataDir).some((r) => r.id === 'x')).toBe(false);

    // The viewer CAN read the scoped list (project:read on the placed demo → visible).
    const list = await raw({ method: 'GET', path: '/web/projects', headers: { cookie } });
    expect(list.status).toBe(200);
    expect((JSON.parse(list.body).projects as { id: string }[]).map((p) => p.id)).toEqual(['demo']);
  }, 20_000);
});

// ── Session renewal: an SSO session follows the identity provider ────────────

describe('web session renewal (sdd_host)', () => {
  let dataDir: string;
  let cfg: HostConfig;
  const savedEnv = { ...process.env };
  const MIN = 60_000;
  const DAY = 24 * 60 * MIN;
  const ext = 'ext-1';
  const userId = `sso:${PROVIDER_ID}:${ext}`;

  /** The token answer to the authorization-code exchange: tokens beside an id_token. */
  function codeAnswer(claims: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): void {
    const full = { aud: CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 3600, iss: issuerUrl, sub: ext, ...claims };
    tokenResponse = () => ({
      status: 200,
      json: { access_token: 'ACCESS-1', refresh_token: 'R1', expires_in: 600, id_token: signIdToken(full), token_type: 'Bearer', ...extra },
    });
  }

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-web-renew-'));
    process.env.WAIRON_ADMIN_TOKEN = MASTER;
    process.env.WAIRON_DATA_DIR = dataDir;
    setSecret(SECRET_REF, SECRET_VALUE);
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    tokenDelayMs = 0;
    inFlight = 0;
    maxInFlight = 0;
    userinfoResponse = () => ({ status: 404, json: {} });
    codeAnswer({ email: 'alice@corp.example', name: 'Alice' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...savedEnv };
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* windows file locks */
    }
  });

  async function signIn(): Promise<WebSession> {
    upsertIdentityProviderRecord(dataDir, providerConfig());
    const f = started(await startSignIn(cfg, PROVIDER_ID, 'https://app.example/cb'));
    return getWebSessionById(dataDir, await completeSignIn(cfg, f.state, 'code', f.nonce))!;
  }
  /** Make the session due: its renewAt moves to `msAgo` in the past. */
  function makeDue(s: WebSession, msAgo = 1000): WebSession {
    renewWebSession(dataDir, s.id, { renewAt: new Date(Date.now() - msAgo).toISOString(), subject: s.subject });
    return getWebSessionById(dataDir, s.id)!;
  }
  /** The refresh answer: a rotated token and a short access-token lifetime. */
  function refreshAnswer(json: Record<string, unknown> = {}): void {
    tokenResponse = () => ({ status: 200, json: { access_token: 'ACCESS-2', refresh_token: 'R2', expires_in: 120, token_type: 'Bearer', ...json } });
  }
  const ended = (): { metadata?: string; level: string }[] => auditQuery(dataDir, { action: 'web.session.ended' });

  it('startSignIn silent adds prompt=none; the default asks for offline_access without it', async () => {
    upsertIdentityProviderRecord(dataDir, providerConfig());
    const loud = new URL((await startSignIn(cfg, PROVIDER_ID, 'https://app.example/cb')).url);
    expect(loud.searchParams.get('scope')).toContain('offline_access');
    expect(loud.searchParams.has('prompt')).toBe(false);
    const quiet = new URL((await startSignIn(cfg, PROVIDER_ID, 'https://app.example/cb', true)).url);
    expect(quiet.searchParams.get('prompt')).toBe('none');
  });

  it('completeSignIn: a 30-day session with renewAt and the provider refresh token; the tokens are not audited', async () => {
    const s = await signIn();
    expect(s.providerRefreshToken).toBe('R1');
    expect(Date.parse(s.expiresAt) - Date.now()).toBeGreaterThan(29.9 * DAY);
    expect(Date.parse(s.expiresAt) - Date.now()).toBeLessThan(30.1 * DAY);
    // expires_in 600s → renewAt about ten minutes out.
    expect(Date.parse(s.renewAt!) - Date.now()).toBeGreaterThan(9 * MIN);
    expect(Date.parse(s.renewAt!) - Date.now()).toBeLessThan(11 * MIN);
    expect(JSON.stringify(auditQuery(dataDir, {}))).not.toMatch(/R1|ACCESS-1/);
  });

  it('completeSignIn bounds renewAt to 1 minute..1 hour, 15 minutes when the provider states none, and holds no token when none is granted', async () => {
    codeAnswer({}, { expires_in: 5, refresh_token: undefined });
    let s = await signIn();
    expect(s.providerRefreshToken).toBeUndefined();
    expect(Date.parse(s.renewAt!) - Date.now()).toBeGreaterThan(0.9 * MIN);
    expect(Date.parse(s.renewAt!) - Date.now()).toBeLessThan(1.1 * MIN);
    codeAnswer({}, { expires_in: 86400 });
    s = await signIn();
    expect(Date.parse(s.renewAt!) - Date.now()).toBeLessThan(61 * MIN);
    expect(Date.parse(s.renewAt!) - Date.now()).toBeGreaterThan(59 * MIN);
    codeAnswer({}, { expires_in: undefined });
    s = await signIn();
    expect(Date.parse(s.renewAt!) - Date.now()).toBeGreaterThan(14 * MIN);
    expect(Date.parse(s.renewAt!) - Date.now()).toBeLessThan(16 * MIN);
  });

  it('completeSignIn completes a name the id_token left out from userinfo, onto the session subject and the user record', async () => {
    codeAnswer({ email: undefined, name: undefined });
    userinfoResponse = () => ({ status: 200, json: { sub: ext, name: 'Alice From Userinfo', email: 'alice@corp.example' } });
    const s = await signIn();
    expect(s.subject.displayName).toBe('Alice From Userinfo');
    const user = findUserByExternalSubject(dataDir, PROVIDER_ID, ext)!;
    expect(user.displayName).toBe('Alice From Userinfo');
    expect(user.email).toBe('alice@corp.example');
  });

  it('completeSignIn refreshes a returning user\'s display name and email', async () => {
    await signIn();
    codeAnswer({ email: 'alice@new.example', name: 'Alice Renamed' });
    const s = await signIn();
    expect(s.subject.displayName).toBe('Alice Renamed');
    expect(findUserByExternalSubject(dataDir, PROVIDER_ID, ext)!.email).toBe('alice@new.example');
  });

  it('signInWithPassword mints a 7-day session without a provider or refresh token', () => {
    const identity = ensureInstanceIdentity(dataDir);
    void identity;
    const pw = { ...cfg, builtinAdminUser: 'root', builtinAdminPassword: 'hunter2-hunter2' };
    const id = signInWithPassword(pw, 'root', 'hunter2-hunter2');
    const s = getWebSessionById(dataDir, id)!;
    expect(Date.parse(s.expiresAt) - Date.now()).toBeGreaterThan(6.9 * DAY);
    expect(Date.parse(s.expiresAt) - Date.now()).toBeLessThan(7.1 * DAY);
    expect(s.providerId).toBeUndefined();
    expect(s.renewAt).toBeUndefined();
    expect(s.providerRefreshToken).toBeUndefined();
  });

  it('renew (success): rotates the token, moves renewAt, and refreshes the subject and user record', async () => {
    const due = makeDue(await signIn());
    refreshAnswer({ id_token: signIdToken({ aud: CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 3600, iss: issuerUrl, sub: ext, email: 'alice@corp.example', name: 'Alice Refreshed' }) });

    expect(await renew(cfg, due)).toBe(true);
    expect(lastTokenForm.grant_type).toBe('refresh_token');
    expect(lastTokenForm.refresh_token).toBe('R1');
    const after = getWebSessionById(dataDir, due.id)!;
    expect(after.providerRefreshToken).toBe('R2');
    expect(Date.parse(after.renewAt!) - Date.now()).toBeGreaterThan(1.5 * MIN);
    expect(Date.parse(after.renewAt!) - Date.now()).toBeLessThan(2.5 * MIN);
    expect(after.subject.displayName).toBe('Alice Refreshed');
    expect(findUserByExternalSubject(dataDir, PROVIDER_ID, ext)!.displayName).toBe('Alice Refreshed');
    expect(after.expiresAt).toBe(due.expiresAt);
    expect(ended()).toHaveLength(0);
  });

  it('renew (success, no rotation): keeps the held token', async () => {
    const due = makeDue(await signIn());
    refreshAnswer({ refresh_token: undefined });
    expect(await renew(cfg, due)).toBe(true);
    expect(getWebSessionById(dataDir, due.id)!.providerRefreshToken).toBe('R1');
  });

  it('renew (success): sso-admin membership follows a fresh id_token with groups', async () => {
    upsertIdentityProviderRecord(dataDir, providerConfig({ adminGroupClaims: ['admins'] }));
    const f = started(await startSignIn(cfg, PROVIDER_ID, 'https://app.example/cb'));
    const signedIn = getWebSessionById(dataDir, await completeSignIn(cfg, f.state, 'code', f.nonce))!;
    expect(findUserByExternalSubject(dataDir, PROVIDER_ID, ext)!.roleBindings ?? []).toEqual([]);
    refreshAnswer({ id_token: signIdToken({ aud: CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 3600, iss: issuerUrl, sub: ext, email: 'alice@corp.example', name: 'Alice', groups: ['admins'] }) });
    expect(await renew(cfg, makeDue(signedIn))).toBe(true);
    expect((findUserByExternalSubject(dataDir, PROVIDER_ID, ext)!.roleBindings ?? []).map((b) => b.roleId)).toContain('sso-admin');
  });

  it('renew: the provider refusing (invalid_grant) ends the session and audits why', async () => {
    const due = makeDue(await signIn());
    tokenResponse = () => ({ status: 400, json: { error: 'invalid_grant' } });
    expect(await renew(cfg, due)).toBe(false);
    expect(getWebSessionById(dataDir, due.id)).toBeNull();
    const events = ended();
    expect(events).toHaveLength(1);
    expect(events[0].level).toBe('security');
    expect(JSON.parse(events[0].metadata ?? '{}')).toEqual({ reason: 'refused-by-provider' });
    expect(JSON.stringify(auditQuery(dataDir, {}))).not.toMatch(/R1/);
  });

  it('renew: a fresh id_token for another subject is a refusal', async () => {
    const due = makeDue(await signIn());
    refreshAnswer({ id_token: signIdToken({ aud: CLIENT_ID, exp: Math.floor(Date.now() / 1000) + 3600, iss: issuerUrl, sub: 'someone-else' }) });
    expect(await renew(cfg, due)).toBe(false);
    expect(getWebSessionById(dataDir, due.id)).toBeNull();
  });

  it('renew: a transient failure within 15 minutes of renewAt keeps the session untouched; past it, the session ends', async () => {
    const due = makeDue(await signIn(), 5 * MIN);
    tokenResponse = () => ({ status: 503, json: {} });
    expect(await renew(cfg, due)).toBe(true);
    const kept = getWebSessionById(dataDir, due.id)!;
    expect(kept.providerRefreshToken).toBe('R1');
    expect(kept.renewAt).toBe(due.renewAt);
    expect(ended()).toHaveLength(0);

    const late = makeDue(due, 16 * MIN);
    expect(await renew(cfg, late)).toBe(false);
    expect(getWebSessionById(dataDir, due.id)).toBeNull();
    expect(JSON.parse(ended()[0].metadata ?? '{}')).toEqual({ reason: 'provider-unreachable' });
  });

  it('renew: a deactivated hosted user ends the session', async () => {
    const due = makeDue(await signIn());
    setUserStatus(dataDir, userId, 'inactive');
    refreshAnswer();
    expect(await renew(cfg, due)).toBe(false);
    expect(getWebSessionById(dataDir, due.id)).toBeNull();
    expect(JSON.parse(ended()[0].metadata ?? '{}')).toEqual({ reason: 'user-deactivated' });
  });

  it('renew: a provider no longer enabled ends the session without calling it', async () => {
    const due = makeDue(await signIn());
    upsertIdentityProviderRecord(dataDir, providerConfig({ enabled: false }));
    lastTokenForm = {};
    expect(await renew(cfg, due)).toBe(false);
    expect(lastTokenForm).toEqual({});
    expect(JSON.parse(ended()[0].metadata ?? '{}')).toEqual({ reason: 'provider-disabled' });
  });

  it('renew: a session holding no refresh token ends', async () => {
    codeAnswer({}, { refresh_token: undefined });
    const due = makeDue(await signIn());
    expect(due.providerRefreshToken).toBeUndefined();
    lastTokenForm = {};
    expect(await renew(cfg, due)).toBe(false);
    expect(lastTokenForm).toEqual({});
    expect(getWebSessionById(dataDir, due.id)).toBeNull();
    expect(JSON.parse(ended()[0].metadata ?? '{}')).toEqual({ reason: 'no-refresh-token' });
  });

  it('renewDueSessions renews the due sessions ONE AT A TIME, leaves the rest, and answers how many ended', async () => {
    const a = makeDue(await signIn());
    const b = makeDue(await signIn());
    const later = await signIn(); // renewAt ten minutes out: not due
    const gone = makeDue(await signIn());
    refreshAnswer();
    tokenDelayMs = 40;
    maxInFlight = 0;
    // The third due session is refused by the provider.
    let calls = 0;
    tokenResponse = () => (++calls === 3 ? { status: 400, json: { error: 'invalid_grant' } } : { status: 200, json: { access_token: 'A', refresh_token: `R-${calls}`, expires_in: 120 } });

    expect(await renewDueSessions(cfg)).toBe(1);
    expect(calls).toBe(3);
    expect(maxInFlight).toBe(1);
    expect(getWebSessionById(dataDir, a.id)!.providerRefreshToken).toBe('R-1');
    expect(getWebSessionById(dataDir, b.id)!.providerRefreshToken).toBe('R-2');
    expect(getWebSessionById(dataDir, later.id)!.providerRefreshToken).toBe('R1');
    expect(getWebSessionById(dataDir, gone.id)).toBeNull();
  });

  it('renewDueSessions prunes expired and idle-expired sessions', async () => {
    const idle = await signIn();
    renewWebSession(dataDir, idle.id, { renewAt: new Date(Date.now() + DAY).toISOString(), subject: idle.subject });
    // Age the session: idle for 8 days.
    const file = path.join(dataDir, 'web-sessions.json');
    const all = JSON.parse(fs.readFileSync(file, 'utf8')) as WebSession[];
    all[0].lastSeenAt = new Date(Date.now() - 8 * DAY).toISOString();
    fs.writeFileSync(file, JSON.stringify(all));
    expect(await renewDueSessions(cfg)).toBe(0);
    expect(getWebSessionById(dataDir, idle.id)).toBeNull();
  });

  it('startSessionRenewal ticks renewDueSessions on its timer, never overlapping, and stops', async () => {
    const due = makeDue(await signIn());
    refreshAnswer();
    const stop = startSessionRenewal(cfg, 25);
    try {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && getWebSessionById(dataDir, due.id)?.providerRefreshToken !== 'R2') {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(getWebSessionById(dataDir, due.id)!.providerRefreshToken).toBe('R2');
    } finally {
      stop();
    }
  });

  it('startSessionRenewal logs an error in a tick as a diagnostic and keeps ticking', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // An unreadable store makes every tick throw.
    fs.writeFileSync(path.join(dataDir, 'web-sessions.json'), '{ not json');
    const stop = startSessionRenewal(cfg, 20);
    try {
      await new Promise((r) => setTimeout(r, 120));
    } finally {
      stop();
    }
    expect(errSpy.mock.calls.filter((c) => String(c[0]).includes('renewal tick failed')).length).toBeGreaterThan(1);
  });

  describe('the refresh token never leaves the session', () => {
    it('is not in the context projection, the audit log, or the HTTP context answer', async () => {
      fs.writeFileSync(path.join(dataDir, 'exposure-policy.json'), JSON.stringify({ webUiEnabled: true, requireTls: false }));
      const s = await signIn();
      expect(s.providerRefreshToken).toBe('R1');
      expect(JSON.stringify(getCurrentContext(cfg, s.id))).not.toMatch(/R1|refresh/i);
      expect(JSON.stringify(auditQuery(dataDir, {}))).not.toMatch(/R1|ACCESS-1/);

      const server = http.createServer((req, res) => routeData(cfg, req, res));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const port = (server.address() as AddressInfo).port;
      try {
        const body = await new Promise<string>((resolve, reject) => {
          http
            .get({ host: '127.0.0.1', port, path: '/web/context', headers: { cookie: `wairon_session=${s.id}` } }, (res) => {
              let data = '';
              res.on('data', (c) => (data += c));
              res.on('end', () => resolve(data));
            })
            .on('error', reject);
        });
        expect(JSON.parse(body).subject.userId).toBe(userId);
        expect(body).not.toMatch(/R1|refresh/i);
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe('the callback over HTTP', () => {
    let server: http.Server;
    let port: number;
    beforeEach(async () => {
      fs.writeFileSync(path.join(dataDir, 'exposure-policy.json'), JSON.stringify({ webUiEnabled: true, requireTls: false }));
      server = http.createServer((req, res) => routeData(cfg, req, res));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      port = (server.address() as AddressInfo).port;
    });
    afterEach(async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    function get(pathAndQuery: string): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
      return new Promise((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port, path: pathAndQuery }, (res) => {
            res.resume();
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
          })
          .on('error', reject);
      });
    }

    it('POST /web/sso/start with silent=true answers a prompt=none URL', async () => {
      upsertIdentityProviderRecord(dataDir, providerConfig());
      const res = await new Promise<string>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, method: 'POST', path: '/web/sso/start', headers: { 'content-type': 'application/json' } },
          (r) => {
            let data = '';
            r.on('data', (c) => (data += c));
            r.on('end', () => resolve(data));
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify({ providerId: PROVIDER_ID, redirectUri: 'https://app/cb', silent: true }));
      });
      expect(new URL(JSON.parse(res).url).searchParams.get('prompt')).toBe('none');
    });

    it('a provider error instead of a code (login_required) creates no session and returns to the login screen with the reason', async () => {
      upsertIdentityProviderRecord(dataDir, providerConfig());
      const cb = await get('/web/sso/callback?error=login_required&error_description=nope&state=x');
      expect(cb.status).toBe(302);
      expect(cb.headers['location']).toBe('/?sso_error=login_required');
      const cookies = (cb.headers['set-cookie'] ?? []).join(';');
      expect(cookies).not.toMatch(/wairon_session=ws_/);
      expect(cookies).toMatch(/wairon_sso_nonce=;|wairon_sso_nonce=.*Max-Age=0/);
      expect(listWebSessionsBySubject(dataDir, userId)).toHaveLength(0);
    });

    it('an odd provider error value is reduced to a generic reason', async () => {
      const cb = await get(`/web/sso/callback?error=${encodeURIComponent('<script>x</script>')}`);
      expect(cb.status).toBe(302);
      expect(cb.headers['location']).toBe('/?sso_error=sign_in_failed');
    });
  });
});

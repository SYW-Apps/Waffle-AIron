import * as http from 'http';
import * as memberRegistration from './members.js';
import type { IncomingMessage, ServerResponse } from 'http';
import type { AddressInfo } from 'net';
import { files } from '../io/index.js';
import * as path from 'path';
import { handleMcpRequest, handleViewDiagram } from './request.js';
import { sendJson, bearerToken, sessionCookieValue, setSessionCookie, errorText, MAX_BODY_BYTES } from './httpio.js';
import { handleWebRequest } from './web.js';
import { startDevSession, renewDueSessions } from './web-session.js';
import { getRealtimeHub, channelsForWebMutation, publishChange } from './realtime.js';
import { handleShareRequest } from './sharehttp.js';
import * as admin from './admin.js';
import * as hostedProducers from './hosted-producers.js';
import * as packs from './packs.js';
import * as backupSchedule from './backup-schedule.js';
import * as devTreeWatcher from './dev-watcher.js';
import * as devCockpit from './dev-commands.js';
import { existingProjectRoot, recordCheckpointFolder, recordStageFolder } from './projects.js';
import { addCheckpointPlacement, addStagePlacement, removeCheckpointPlacement, removeStagePlacement, type CheckpointPlacement, type StagePlacement } from '../utils/fs.js';
import * as hostValidator from './adapters/validator.js';
import { bootstrapInstance } from './instance-bootstrap.js';
import * as identityPortal from './identity-portal.js';
import * as projectlifecycle from './projectlifecycle.js';
import * as policy from './policy.js';
import { providerSetupProblem } from './types.js';
import { adminTokenProblem, PLACEHOLDER_ADMIN_TOKEN, MIN_ADMIN_TOKEN_LENGTH } from '../utils/admin-token.js';
import * as policyPortal from './policy-portal.js';
import * as landscapePortal from './landscape-portal.js';
import * as operationsPortal from './operations-portal.js';
import { AdminAuthError, LockValidationError, UnauthenticatedError, ForbiddenError, TransferLinkNotFoundError, commitFailureContent } from './errors.js';
import * as transferLinks from './transfer-links.js';
import * as instanceUpgrade from './upgrade.js';
import type { ApprovalDecision, DisplayRole, HostConfig, HostExposurePolicy, TransferDownload } from './types.js';

// ---------------------------------------------------------------------------
// Host HTTP Portal + Host Server (sdd_host)
//
// Two separately-bound HTTP listeners: the public data plane (/mcp, /healthz,
// /readyz) and the admin plane (/admin/*, bound to localhost by default). The
// data plane routes to the request orchestrator; the admin plane routes to the
// admin orchestrator. host_server owns the listener lifecycle.
// ---------------------------------------------------------------------------

// ── Request body size cap (Fix S3) ──────────────────────────────────────────
//
// readBody runs on the public data plane (/mcp binds 0.0.0.0) BEFORE any
// authentication, so an unauthenticated client could stream an unbounded body
// and exhaust process memory. Cap the accumulated body: short-circuit an
// oversize Content-Length header, and stop buffering the moment the streamed
// bytes exceed the limit. Both cases reject with PayloadTooLargeError, which the
// route handlers map to HTTP 413. Breaking out of the read loop pauses the
// request stream, so TCP backpressure bounds any further buffering; the socket
// is left intact so the 413 response can be delivered.
// The cap itself (MAX_BODY_BYTES, 8 MB) lives in httpio.ts, so the transfer
// links can name it as an upload link's limit without importing this module.

/** Thrown by readBody when a request body exceeds MAX_BODY_BYTES (by declared
 *  Content-Length or by streamed bytes). Route handlers map it to HTTP 413. */
export class PayloadTooLargeError extends Error {
  constructor(message = `request body exceeds the maximum allowed size of ${MAX_BODY_BYTES} bytes`) {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  // Short-circuit an oversize declared Content-Length before reading a byte.
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new PayloadTooLargeError();
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const chunk = c as Buffer;
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      // Stop accumulating immediately; throwing settles this promise once and
      // exits the loop (pausing the stream) so we never buffer the whole body.
      throw new PayloadTooLargeError();
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Read the raw request body as a Buffer (NO JSON parse), bounded by the same
 *  MAX_BODY_BYTES cap as readBody. Used for binary uploads (e.g. .wpack pack
 *  archives), where the whole in-memory buffer is the payload. Rejects with
 *  PayloadTooLargeError (→ HTTP 413) on an oversize declared or streamed body. */
async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new PayloadTooLargeError();
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const chunk = c as Buffer;
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export { MAX_BODY_BYTES, readBody, readRawBody };

function diagramContentType(format: string): string {
  switch (format) {
    case 'canvas': return 'text/html; charset=utf-8';
    case 'mermaid': return 'text/markdown; charset=utf-8';
    case 'drawio': return 'application/xml; charset=utf-8';
    case 'excalidraw': return 'application/json; charset=utf-8';
    default: return 'text/plain; charset=utf-8';
  }
}

function diagramFileName(format: string): string {
  switch (format) {
    case 'canvas': return 'canvas.html';
    case 'mermaid': return 'diagram.md';
    case 'drawio': return 'architecture.drawio';
    case 'excalidraw': return 'architecture.excalidraw';
    default: return 'diagram.txt';
  }
}

// ── Data plane ────────────────────────────────────────────────────────────
//
// The data-plane auth bridge: a credential is `bearerToken(req) ?? the wairon_session
// cookie`, so a browser session drives /mcp exactly like a bearer. CSRF defense:
// SameSite=Lax already blocks the cookie on cross-site POSTs, and — for a
// COOKIE-authenticated state-changing request (POST /mcp, POST /web/logout,
// POST /web/logout-all) — we additionally REQUIRE the custom `X-Wairon-Web: 1`
// header (a cross-site HTML form cannot set it; a same-origin fetch can). BEARER
// requests carry no ambient cookie and are EXEMPT; GET requests are exempt; the SSO
// callback (a GET top-level nav) is protected by the signed SSO state.

/** True when the request carries the custom `X-Wairon-Web: 1` CSRF header. */
function webCsrfHeaderPresent(req: IncomingMessage): boolean {
  const h = req.headers['x-wairon-web'];
  return (Array.isArray(h) ? h[0] : h) === '1';
}

/** The cookie-authenticated state-changing /web POST routes that require the CSRF
 *  header (mirroring /web/logout): every /web/admin/* mutation plus the agent-token
 *  self-service routes. */
const WEB_MUTATION_PATHS = new Set<string>([
  '/web/admin/users',
  '/web/admin/users/status',
  '/web/admin/providers',
  '/web/admin/providers/remove',
  '/web/admin/org/units',
  '/web/admin/org/units/remove',
  '/web/admin/org/placements',
  '/web/admin/secrets',
  '/web/admin/roles',
  '/web/admin/roles/update',
  '/web/admin/roles/remove',
  '/web/admin/roles/bind',
  '/web/admin/roles/unbind',
  '/web/admin/permissions',
  '/web/admin/permissions/remove',
  '/web/admin/packs',
  '/web/admin/packs/upload',
  '/web/admin/packs/remove',
  '/web/admin/policy',
  '/web/admin/exposure',
  '/web/admin/git-backing',
  '/web/admin/git-backing/remove',
  '/web/admin/git-backing/sync',
  '/web/admin/share',
  '/web/admin/share/refresh',
  '/web/admin/share/update',
  '/web/admin/share/remove',
  '/web/admin/approvals/decide',
  '/web/inbox/dismiss',
  '/web/review-notice-channels',
  '/web/projects/packs',
  '/web/projects/packs/upload',
  '/web/projects/packs/remove',
  '/web/projects/packs/adopt',
  '/web/projects/packs/impact',
  '/web/projects/packs/removal-impact',
  '/web/projects/tree/import',
  '/web/projects/policy/reconcile',
  '/web/projects/producers',
  '/web/projects/producers/remove',
  '/web/projects/producers/run',
  '/web/projects/git',
  '/web/projects/git/disconnect',
  '/web/projects/git/sync',
  '/web/projects/git/commit',
  '/web/projects/git/sync-config',
  '/web/projects/config',
  '/web/tokens',
  '/web/tokens/revoke',
  '/web/projects',
  '/web/projects/lock',
  '/web/projects/destroy',
]);

/** host_server.isReady — whether the instance can serve requests: its data directory is writable. */
export function isReady(config: HostConfig): boolean {
  try {
    files.checkWritable(config.dataDir);
    return true;
  } catch {
    return false; // not writable
  }
}

// ── Transfer links (ihost_http_portal.downloadTransfer / uploadTransfer / uploadStageVersion) ─────

/** The transfer-link route as the portal contract names it (never the token, which is the capability). */
const TRANSFER_PATH = '/transfer/{token}';

/** The stage upload route as the portal contract names it (uploadStageVersion). */
const STAGE_TRANSFER_PATH = '/transfer/stage/{token}';

/** /transfer/<token>: exactly one segment after the prefix, the token. */
const TRANSFER_ROUTE = /^\/transfer\/([^/]+)$/;

/** The token named by /transfer/<token>, or '' when the path names none. */
function transferToken(req: IncomingMessage): string {
  return TRANSFER_ROUTE.exec(new URL(req.url ?? '/', 'http://localhost').pathname)?.[1] ?? '';
}

/** /transfer/stage/<token>: a stage upload link, exactly one segment after the prefix. */
const STAGE_TRANSFER_ROUTE = /^\/transfer\/stage\/([^/]+)$/;

/** The token named by /transfer/stage/<token>, or '' when the path names none. */
function stageTransferToken(req: IncomingMessage): string {
  return STAGE_TRANSFER_ROUTE.exec(new URL(req.url ?? '/', 'http://localhost').pathname)?.[1] ?? '';
}

/**
 * Whether a failure is a refusal the redemption's own rules raised, whose
 * message is meant for the caller — rather than an environment fault (a
 * filesystem error, which names server paths) or a programming fault.
 */
function isDomainRefusal(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if ((err as NodeJS.ErrnoException).syscall !== undefined || (err as NodeJS.ErrnoException).errno !== undefined) return false;
  return !(err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError || err instanceof SyntaxError);
}

/** The status a refused redemption answers: 404 not found, 403 forbidden, 409 a failed commit, 400 a domain refusal, 500 anything else. */
function transferFailureStatus(err: unknown): number {
  if (err instanceof TransferLinkNotFoundError) return 404;
  if (err instanceof ForbiddenError || err instanceof AdminAuthError) return 403;
  if (commitFailureContent(err)) return 409;
  return isDomainRefusal(err) ? 400 : 500;
}

/**
 * A refusal's text for a caller who presents no credential: an absolute server
 * path in it (a stage store read failure names its file) becomes <path>; the
 * operator log keeps the whole text.
 */
export function withoutServerPaths(text: string): string {
  return text
    .replace(/[A-Za-z]:[\\/][^\s'"`)]*/g, '<path>')
    .replace(/(^|[\s'"`(])\/(?:[^\s'"`/)]+\/)+[^\s'"`)]*/g, '$1<path>');
}

function sendTransferFailure(res: ServerResponse, err: unknown, route: string = TRANSFER_PATH): void {
  if (res.headersSent) return;
  const status = transferFailureStatus(err);
  // A refused redemption uses the link up without an audit event; the operator log keeps a line of it.
  console.warn(`[sdd_host] ${route} refused with ${status}: ${errorText(err)}`);
  // The caller presents no credential: a fault's detail stays in the operator log.
  const content = status === 409 ? commitFailureContent(err) : { error: status === 500 ? 'the transfer failed on the server' : withoutServerPaths(errorText(err)) };
  sendJson(res, status, content);
}

/** Answer a redeemed download: the kept file as an attachment in the media type it answers. */
function sendArchive(res: ServerResponse, download: TransferDownload): void {
  res.writeHead(200, {
    'content-type': download.contentType,
    'content-disposition': `attachment; filename="${download.suggestedFileName.replace(/["\\\r\n]/g, '_')}"`,
    'content-length': String(download.archive.byteLength),
    'cache-control': 'no-store',
  });
  res.end(Buffer.from(download.archive));
}

/** A failed upload: 413 for a body above the cap (before any redemption), else the refusal status. */
function sendUploadFailure(res: ServerResponse, err: unknown, route: string = TRANSFER_PATH): void {
  if (err instanceof PayloadTooLargeError) {
    if (!res.headersSent) sendJson(res, 413, { error: err.message });
    return;
  }
  sendTransferFailure(res, err, route);
}

export function routeData(cfg: HostConfig, req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/healthz') {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/readyz') {
    const ready = isReady(cfg);
    sendJson(res, ready ? 200 : 503, { ready });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/view/diagram') {
    handleViewDiagram(cfg, req, res);
    return;
  }

  // Public share surface: GET /share/:token[/model|/openapi|/download/:kind].
  // Unauthenticated + token-gated (the share access orchestrator resolves the
  // token, logs the access, and sets the hardening headers). Gated by the same
  // web-UI exposure switch as the app, so disabling the web UI disables sharing.
  if (req.method === 'GET' && url.pathname.startsWith('/share/')) {
    if (!resolveExposurePolicy(cfg).webUiEnabled && cfg.devMode !== true) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    handleShareRequest(cfg, req, res);
    return;
  }

  // Single-use transfer links: GET/PUT /transfer/<token>. No bearer — the token
  // in the path is the capability. Routed before the browser-navigation
  // fallback, so a browser fetching a download link gets the archive.
  if (req.method === 'GET' && TRANSFER_ROUTE.test(url.pathname)) {
    // downloadTransfer step 1: redeem the token from the path; the archive, or 404 / 403.
    try {
      sendArchive(res, transferLinks.redeemDownload(cfg, transferToken(req)));
    } catch (err) {
      sendTransferFailure(res, err);
    }
    return;
  }
  if (req.method === 'PUT' && TRANSFER_ROUTE.test(url.pathname)) {
    // uploadTransfer step 1: the raw body under the data plane's cap (413 above it, before any redemption).
    readRawBody(req)
      // uploadTransfer step 2: redeem the token from the path with the body; the import result, or 404 / 403 / 409 / 400.
      .then((body) => sendJson(res, 200, transferLinks.redeemUpload(cfg, transferToken(req), body)))
      .catch((err) => sendUploadFailure(res, err));
    return;
  }
  if (req.method === 'PUT' && STAGE_TRANSFER_ROUTE.test(url.pathname)) {
    // uploadStageVersion step 1: the raw body under the data plane's cap (413 above it, before any redemption).
    readRawBody(req)
      // uploadStageVersion step 2: redeem the token with the body; the version's record, or 404 / 403 / 400.
      .then((body) => sendJson(res, 200, transferLinks.redeemStageUpload(cfg, stageTransferToken(req), body)))
      .catch((err) => sendUploadFailure(res, err, STAGE_TRANSFER_PATH));
    return;
  }

  // Auth bridge: prefer a bearer; fall back to the session cookie. A request is
  // "cookie-authenticated" only when there is no bearer but there IS a session
  // cookie (an ambient credential a cross-site request could ride).
  const bearer = bearerToken(req);
  const cookie = sessionCookieValue(req);
  const credential = bearer ?? cookie;
  const cookieAuth = !bearer && !!cookie;

  if (req.method === 'POST' && url.pathname === '/mcp') {
    // CSRF: a cookie-authenticated mutation must carry the custom header.
    if (cookieAuth && !webCsrfHeaderPresent(req)) {
      sendJson(res, 403, { error: 'missing X-Wairon-Web header' });
      return;
    }
    readBody(req)
      .then((body) => handleMcpRequest(cfg, req, res, body, credential))
      .catch((err) => {
        if (res.headersSent) return;
        if (err instanceof PayloadTooLargeError) {
          sendJson(res, 413, { error: err.message });
        } else {
          sendJson(res, 500, { error: errorText(err) });
        }
      });
    return;
  }

  // Unified web UI (opt-in): the app shell at '/' and the thin /web/* routes.
  // The web UI is a client-routed single-page app (BrowserRouter), so a browser
  // navigation to an in-app path like /projects or /admin must also return the
  // app document — the SPA then renders the matching view. This history-fallback
  // is scoped to genuine browser navigations (GET + Accept: text/html) that are
  // NOT an API surface, so JSON fetches to unknown routes still get a JSON 404 and
  // asset requests (favicon, etc., which don't send text/html) fall through.
  const isApiWebPath = url.pathname === '/web' || url.pathname.startsWith('/web/');
  const isAppNavigation =
    req.method === 'GET' &&
    !isApiWebPath &&
    !url.pathname.startsWith('/view') &&
    !url.pathname.startsWith('/mcp') &&
    (req.headers['accept'] ?? '').includes('text/html');
  const isWebPath = url.pathname === '/' || isApiWebPath || isAppNavigation;
  if (isWebPath) {
    const exposure = resolveExposurePolicy(cfg);
    // LOCAL DEV MODE (`wairon dev`, strictly cfg.devMode): the web UI is always on,
    // regardless of the exposure policy — the dev server is loopback-bound with auth
    // off. In every other (hosted) mode NOTHING here changes: devMode is never set by
    // `serve`, so this whole branch of dev behavior is entirely absent in production.
    const devMode = cfg.devMode === true;
    // OPT-IN (hosted): every /web path and the app shell answer 404 unless enabled —
    // so an existing instance (compatible default) is entirely unaffected.
    if (!exposure.webUiEnabled && !devMode) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    // /web/dev-login is a DEV-ONLY route: in any non-devMode server it does not exist
    // (404), so the hosted UI never exposes the unauthenticated dev-session mint.
    if (url.pathname === '/web/dev-login' && !devMode) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    // CSRF: cookie-authenticated state-changing web routes require the header. The
    // /web/admin/* mutations are session-scoped writes on the public data plane, so
    // they carry the same cookie-mutation CSRF requirement as /web/logout.
    const isCookieMutation =
      req.method === 'POST' &&
      (url.pathname === '/web/logout' ||
        url.pathname === '/web/logout-all' ||
        WEB_MUTATION_PATHS.has(url.pathname));
    if (isCookieMutation && cookieAuth && !webCsrfHeaderPresent(req)) {
      sendJson(res, 403, { error: 'missing X-Wairon-Web header' });
      return;
    }
    const secureCookie = exposure.requireTls;

    // DEV auto-login (strictly devMode): on any bearerless GET, transparently establish
    // the local-developer session and install the cookie inline BEFORE dispatch, so
    // the REUSED client lands signed-in and never sees a 401 / login screen. The
    // presented cookie is OVERRIDDEN rather than trusted: session cookies are not
    // port-scoped, so a stale wairon_session from another project's dev server, a
    // hosted instance on the same host, a wiped ephemeral dev data dir, or an expired
    // session would otherwise resolve to nothing here and wedge the dev UI on a login
    // screen that has no login method (devMode configures none). The mint is
    // idempotent, so the Set-Cookie only goes out when the value actually changes.
    // Excludes /web/dev-login itself (that route mints + redirects on its own). Never
    // runs in hosted mode — so a hosted server sets no session cookie here.
    let sessionCredential = credential;
    if (devMode && req.method === 'GET' && !bearer && url.pathname !== '/web/dev-login') {
      const devSessionId = startDevSession(cfg);
      if (devSessionId !== cookie) res.setHeader('set-cookie', setSessionCookie(devSessionId, secureCookie));
      sessionCredential = devSessionId;
    }

    const proceed = (body: unknown): Promise<void> =>
      handleWebRequest(cfg, req, res, body, url, { sessionId: sessionCredential, secureCookie }).then(() => {
        // Realtime: after a state-changing web mutation succeeds, nudge the
        // channels it touched so other sessions refetch. The event carries NO
        // data (a bare refetch), and a spurious nudge after a failed mutation is
        // harmless — the refetch just returns the unchanged, scope-filtered view.
        if (req.method === 'POST' && res.statusCode < 400) {
          for (const ch of channelsForWebMutation(url.pathname, body, url.searchParams.get('projectId') ?? undefined)) {
            publishChange(ch);
          }
        }
      });
    // The .wpack and .waitree upload routes carry a raw application/zip body —
    // read it as a Buffer (bounded by the same cap) instead of JSON-parsing it.
    // Every other POST route stays JSON.
    const isArchiveUpload =
      req.method === 'POST' &&
      (url.pathname === '/web/admin/packs/upload' ||
        url.pathname === '/web/projects/packs/upload' ||
        url.pathname === '/web/projects/tree/import');
    const readInput: Promise<unknown> =
      req.method !== 'POST'
        ? Promise.resolve(undefined)
        : isArchiveUpload
          ? readRawBody(req)
          : readBody(req);
    readInput
      .then(proceed)
      .catch((err) => {
        if (res.headersSent) return;
        if (err instanceof PayloadTooLargeError) {
          sendJson(res, 413, { error: err.message });
        } else {
          sendJson(res, 500, { error: errorText(err) });
        }
      });
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}

// ── Control-plane exposure policy ───────────────────────────────────────────
//
// HostExposurePolicy governs which control-plane surfaces the admin listener
// mounts over HTTP. The COMPATIBLE default keeps current behavior for existing
// deployments — every surface on, admin API in loopback-only mode — so an
// instance with no policy configured behaves exactly as before. An explicit
// policy overrides it flag-by-flag: only what a policy DISABLES is gated off.
//
// Phase 5b policy source (smallest honest mechanism): an already-plumbed
// HostConfig.exposurePolicy wins; otherwise an optional JSON file
// <dataDir>/exposure-policy.json is read (a partial object is fine — its flags
// override the compatible default). Env/flag plumbing can come later.

// The compatible default posture lives with the exposure repository
// (policy.ts) so the admin edit surface and this gate share one source.

/** Read the optional persisted exposure override through the policy repository
 *  (a partial policy is fine); absent/malformed yields undefined so the
 *  compatible default stands — the gate never fails a request over it. */
/**
 * The stored exposure policy, or undefined when none was ever configured. A file
 * that cannot be read or holds a value the running major does not read fails
 * loudly: falling back to the default posture would silently ignore the
 * operator's policy.
 */
function readExposurePolicyFile(dataDir: string): Partial<HostExposurePolicy> | undefined {
  const stored: unknown = policy.getExposurePolicyRecord(dataDir);
  return stored && typeof stored === 'object' ? (stored as Partial<HostExposurePolicy>) : undefined;
}

/** Resolve the effective exposure policy: an explicit HostConfig.exposurePolicy
 *  or the <dataDir>/exposure-policy.json override, merged OVER the compatible
 *  default so unset flags keep current (mounted) behavior. */
export function resolveExposurePolicy(cfg: HostConfig): HostExposurePolicy {
  const override = cfg.exposurePolicy ?? readExposurePolicyFile(cfg.dataDir);
  return policy.effectiveExposure(override);
}

// ── Admin plane ───────────────────────────────────────────────────────────

export async function routeAdmin(cfg: HostConfig, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const cred = bearerToken(req);
  const url = new URL(req.url ?? '/', 'http://localhost');
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); // ['admin', ...]
  const exposure = resolveExposurePolicy(cfg);
  try {
    // adminApiMode 'disabled' → nothing on the admin listener is mounted; every
    // surface (admin API, identity, policy, landscape, operations, approvals,
    // UI) answers 404. The data plane rides a separate listener, unaffected.
    if (exposure.adminApiMode === 'disabled') {
      return sendJson(res, 404, { error: 'not found' });
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const body: any = req.method === 'POST' || req.method === 'PUT' ? (await readBody(req)) ?? {} : {};

    // Identity control plane rides the admin listener behind identityApiEnabled
    // (see identity-portal.ts). It owns its own error → status mapping, so it returns
    // before the admin catch. A disabled flag answers 404 (surface not mounted).
    if (parts[0] === 'identity') {
      if (!exposure.identityApiEnabled) return sendJson(res, 404, { error: 'not found' });
      identityPortal.handleIdentityRequest(cfg, cred, req, res, body, url);
      return;
    }

    // Project policy control plane (Phase 3) rides the admin listener behind
    // projectPolicyApiEnabled. It handles the bare /projects/init +
    // /projects/{id}/policy/* and /instance/pack-policy routes only — NOT
    // /admin/projects (parts[0] here is 'projects', never 'admin', so the admin
    // project block below is never shadowed). Owns its own error → status
    // mapping, returning before the admin catch.
    if (parts[0] === 'projects' || parts[0] === 'instance') {
      if (!exposure.projectPolicyApiEnabled) return sendJson(res, 404, { error: 'not found' });
      policyPortal.handlePolicyRequest(cfg, cred, req, res, body, url);
      return;
    }

    // Landscape control plane (Phase 4) rides the admin listener behind
    // landscapeApiEnabled. It owns its own error → status mapping, returning
    // before the admin catch. parts[0] here is 'landscape', never 'admin', so the
    // admin blocks below are never shadowed.
    if (parts[0] === 'landscape') {
      if (!exposure.landscapeApiEnabled) return sendJson(res, 404, { error: 'not found' });
      landscapePortal.handleLandscapeRequest(cfg, cred, req, res, body, url);
      return;
    }

    // Operations control plane (Phase 5b) rides the admin listener behind
    // operationsApiEnabled. Read-only health/usage/quota; owns its own error →
    // status mapping, returning before the admin catch. parts[0] here is
    // 'operations', never 'admin', so the admin blocks below are never shadowed.
    if (parts[0] === 'operations') {
      if (!exposure.operationsApiEnabled) return sendJson(res, 404, { error: 'not found' });
      operationsPortal.handleOperationsRequest(cfg, cred, req, res, url);
      return;
    }

    if (parts[1] === 'projects') {
      if (req.method === 'GET' && parts.length === 2) return sendJson(res, 200, admin.listProjects(cfg, cred));
      if (req.method === 'POST' && parts.length === 2) return sendJson(res, 201, admin.createProject(cfg, cred, body.id, String(body.unitId ?? '')));
      if (req.method === 'DELETE' && parts.length === 3) {
        admin.destroyProject(cfg, cred, parts[2]);
        return sendJson(res, 200, { ok: true });
      }
      // GET /admin/projects/:id/tree — download the whole spec tree as a
      // .waitree archive. POST the same path — replace it from one. The archive
      // rides base64 in the JSON body here rather than as a raw upload: the
      // admin plane is uniformly JSON, and the browser/CLI paths that want a
      // raw stream use /web/projects/tree/import.
      if (req.method === 'GET' && parts.length === 4 && parts[3] === 'tree') {
        const allowPartial = url.searchParams.get('allowPartial') === '1';
        const exported = admin.exportProjectTree(cfg, cred, parts[2], undefined, allowPartial);
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-disposition': `attachment; filename="${exported.suggestedFileName}"`,
        });
        res.end(Buffer.from(exported.archive));
        return;
      }
      if (req.method === 'POST' && parts.length === 4 && parts[3] === 'tree') {
        const archive = Buffer.from(String(body.archiveBase64 ?? ''), 'base64');
        return sendJson(
          res,
          200,
          admin.importProjectTree(cfg, cred, parts[2], archive, body.replaceExisting === true),
        );
      }
      if (req.method === 'POST' && parts.length === 4 && parts[3] === 'lock') return sendJson(res, 200, admin.lockProject(cfg, cred, parts[2]));
      if (req.method === 'POST' && parts.length === 4 && parts[3] === 'git') return sendJson(res, 201, admin.enableGit(cfg, cred, parts[2], body.remote, body.branch ?? 'main', body.pat));
      if (req.method === 'DELETE' && parts.length === 4 && parts[3] === 'git') {
        admin.disableGit(cfg, cred, parts[2]);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && parts.length === 5 && parts[3] === 'git' && parts[4] === 'sync') {
        admin.syncGit(cfg, cred, parts[2]);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'GET' && parts.length === 4 && parts[3] === 'producers') return sendJson(res, 200, hostedProducers.list(cfg, cred, parts[2]));
      if (req.method === 'POST' && parts.length === 5 && parts[3] === 'producers') {
        hostedProducers.configure(cfg, cred, parts[2], parts[4], body.parentPageId);
        return sendJson(res, 201, { ok: true });
      }
      if (req.method === 'DELETE' && parts.length === 5 && parts[3] === 'producers') {
        hostedProducers.remove(cfg, cred, parts[2], parts[4]);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && parts.length === 6 && parts[3] === 'producers' && parts[5] === 'produce') {
        await hostedProducers.produce(cfg, cred, parts[2], parts[4]);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'GET' && parts.length === 4 && parts[3] === 'canvas-link') {
        return sendJson(res, 200, { url: admin.diagramViewLink(cfg, cred, parts[2]) });
      }
      if (req.method === 'POST' && parts.length === 4 && parts[3] === 'diagram') {
        const format = (body.format as string) ?? 'canvas';
        const artifact = admin.generateDiagram(cfg, cred, parts[2], format);
        res.writeHead(200, { 'content-type': diagramContentType(format) });
        res.end(artifact);
        return;
      }
      if (req.method === 'GET' && parts.length === 5 && parts[3] === 'diagram') {
        const format = parts[4];
        const artifact = admin.downloadDiagram(cfg, cred, parts[2], format);
        res.writeHead(200, {
          'content-type': diagramContentType(format),
          'content-disposition': `attachment; filename="${diagramFileName(format)}"`,
        });
        res.end(artifact);
        return;
      }
      if (req.method === 'GET' && parts.length === 4 && parts[3] === 'packs') return sendJson(res, 200, packs.listProjectPacks(cfg, cred, parts[2]));
      if (req.method === 'PUT' && parts.length === 5 && parts[3] === 'packs') return sendJson(res, 200, packs.installProjectPack(cfg, cred, parts[2], parts[4], body.content));
      if (req.method === 'DELETE' && parts.length === 5 && parts[3] === 'packs') {
        packs.removeProjectPack(cfg, cred, parts[2], parts[4]);
        return sendJson(res, 200, { ok: true });
      }
      // POST /admin/projects/{id}/packs/{name}/impact — what installing the YAML in
      // the body (or, with no body content, adopting the server-global pack) would
      // change; POST …/removal-impact — what removing it would. Both write nothing
      // (project:read), and are what a client shows before the PUT / DELETE above.
      if (req.method === 'POST' && parts.length === 6 && parts[3] === 'packs' && parts[5] === 'impact') {
        const content = typeof body?.content === 'string' ? body.content : undefined;
        return sendJson(res, 200, packs.previewProjectPack(cfg, cred, parts[2], parts[4], content));
      }
      if (req.method === 'POST' && parts.length === 6 && parts[3] === 'packs' && parts[5] === 'removal-impact') {
        return sendJson(res, 200, packs.previewProjectPackRemoval(cfg, cred, parts[2], parts[4]));
      }
    }

    if (parts[1] === 'packs') {
      if (req.method === 'GET' && parts.length === 2) return sendJson(res, 200, packs.listGlobalPacks(cfg, cred));
      if (req.method === 'PUT' && parts.length === 3) return sendJson(res, 200, packs.installGlobalPack(cfg, cred, parts[2], body.content));
      if (req.method === 'DELETE' && parts.length === 3) {
        packs.removeGlobalPack(cfg, cred, parts[2]);
        return sendJson(res, 200, { ok: true });
      }
    }

    if (parts[1] === 'keys') {
      if (req.method === 'GET' && parts.length === 2) return sendJson(res, 200, admin.listKeys(cfg, cred, url.searchParams.get('project') ?? '*'));
      if (req.method === 'POST' && parts.length === 2) return sendJson(res, 201, { key: admin.mintKey(cfg, cred, body.project, (body.role ?? 'editor') as DisplayRole) });
      if (req.method === 'DELETE' && parts.length === 3) {
        admin.revokeKey(cfg, cred, parts[2]);
        return sendJson(res, 200, { ok: true });
      }
    }

    if (parts[1] === 'secrets') {
      if (req.method === 'GET' && parts.length === 2) return sendJson(res, 200, { keys: admin.listSecrets(cfg, cred) });
      if (req.method === 'PUT' && parts.length === 3) {
        admin.setSecret(cfg, cred, parts[2], body.value);
        return sendJson(res, 200, { ok: true });
      }
    }

    // ── Approval decision surface (Phase 2) ────────────────────────────────
    // The human decision surface for the project-lifecycle approval exception until
    // the admin UI lands: iadmin_portal.listApprovals/decideApproval/executeApproval
    // forward 1:1 to the project lifecycle orchestrator (admin_portal_impl →
    // listPendingRequests / decideRequest / executeApprovedRequest). Owns its own
    // error → status mapping (401/403/404/400), mirroring the identity mount, so
    // approval faults never fall through to the admin catch (which maps only
    // AdminAuthError/LockValidationError).
    if (parts[1] === 'approvals') {
      try {
        // GET /admin/approvals?status=&project=
        if (req.method === 'GET' && parts.length === 2) {
          // L3 (iadmin_portal.listApprovals) advertises a `status` filter, but the
          // project_lifecycle_orchestrator contract only lists PENDING requests this
          // phase (admin_portal_impl → listPendingRequests). Accept status=pending
          // explicitly and pass `project` through; reject any other status until
          // broader listing lands rather than silently returning pending-only.
          const status = url.searchParams.get('status');
          if (status !== null && status !== 'pending') {
            return sendJson(res, 400, {
              error: `unsupported status "${status}": only pending approvals can be listed in this phase`,
            });
          }
          return sendJson(res, 200, projectlifecycle.listPendingRequests(cfg, cred, url.searchParams.get('project') ?? undefined));
        }
        // POST /admin/approvals/{id}/decision  { approved: boolean, reason?: string }
        if (req.method === 'POST' && parts.length === 4 && parts[3] === 'decision') {
          if (typeof body.approved !== 'boolean') {
            return sendJson(res, 400, { error: '`approved` must be a boolean' });
          }
          // decidedBy/decidedAt are server-authoritative: decideRequest overwrites
          // both from the authenticated caller (the client value is never trusted),
          // so these are ignored placeholders the ApprovalDecision type requires.
          const decision: ApprovalDecision = {
            requestId: parts[2],
            approved: body.approved,
            decidedBy: { userId: '', kind: 'service', issuer: 'local' },
            decidedAt: '',
          };
          if (typeof body.reason === 'string') decision.reason = body.reason;
          return sendJson(res, 200, projectlifecycle.decideRequest(cfg, cred, decision));
        }
        // POST /admin/approvals/{id}/execute
        if (req.method === 'POST' && parts.length === 4 && parts[3] === 'execute') {
          return sendJson(res, 200, { outcome: projectlifecycle.executeApprovedRequest(cfg, cred, parts[2]) });
        }
        return sendJson(res, 404, { error: 'not found' });
      } catch (err) {
        if (err instanceof UnauthenticatedError) return sendJson(res, 401, { error: 'unauthorized' });
        if (err instanceof ForbiddenError) return sendJson(res, 403, { error: 'forbidden' });
        const msg = errorText(err);
        if (/not found/i.test(msg)) return sendJson(res, 404, { error: msg });
        return sendJson(res, 400, { error: msg });
      }
    }

    sendJson(res, 404, { error: 'not found' });
  } catch (err) {
    if (err instanceof PayloadTooLargeError) return sendJson(res, 413, { error: err.message });
    if (err instanceof UnauthenticatedError) return sendJson(res, 401, { error: 'unauthorized' });
    // Scope denials from the Phase 6 admin lifecycle throw ForbiddenError; map it
    // to 403 like every other plane (AdminAuthError stays 403 for compatibility).
    if (err instanceof ForbiddenError) return sendJson(res, 403, { error: err.message });
    if (err instanceof AdminAuthError) return sendJson(res, 403, { error: err.message });
    if (err instanceof LockValidationError) return sendJson(res, 409, { error: err.message, errors: err.errors });
    // A lock that refused before writing (the design moved since it was
    // requested, an input moved while it ran, or a required member is not
    // approved) is a conflict with the tree's state, not a malformed request.
    if (err instanceof Error && err.name === 'LockRefusedError') return sendJson(res, 409, { error: err.message });
    // A tree import whose commit failed (and was undone) answers its cause and
    // leftovers as data: { code: COMMIT_FAILED, cause, leftovers }.
    const commitFailure = commitFailureContent(err);
    if (commitFailure) return sendJson(res, 500, commitFailure);
    sendJson(res, 400, { error: errorText(err) });
  }
}

// ── Lifecycle ───────────────────────────────────────────────────────────────

export interface HostServerHandle {
  close(): void;
  /**
   * Resolves with the ports the two listeners are bound to once both accept
   * connections (so a configured port of 0 lets the OS pick, with no
   * free-port-then-bind race); rejects with the listen error (EADDRINUSE …).
   */
  readonly listening: Promise<{ port: number; adminPort: number }>;
}

// ihost_server.init — the lifecycle entrypoint's contract name, realized by
// the instance_bootstrap Orchestrator (src/server/instance-bootstrap.ts).
export { bootstrapInstance as init };

/**
 * The upgrade command as the tree at `root` runs wairon: the invocation the
 * CLI that started the dev server handed it (what the dev page's button runs),
 * else `npx wairon upgrade` when that tree's package.json declares @wairon/cli,
 * else `wairon upgrade`.
 */
export function upgradeCommandAt(cfg: HostConfig, root: string): string {
  const invocation = cfg.devCommands?.invocation?.trim();
  if (invocation) return `${invocation} upgrade`;
  try {
    const pkg = JSON.parse(files.readText(path.join(root, 'package.json'))) as Record<string, Record<string, string> | undefined>;
    const declared = ['dependencies', 'devDependencies'].some((k) => pkg[k]?.['@wairon/cli'] !== undefined);
    return declared ? 'npx wairon upgrade' : 'wairon upgrade';
  } catch {
    return 'wairon upgrade';
  }
}

/**
 * One startup line about the web UI, so an operator never meets a bare 404:
 * when the exposure policy leaves it off, where to turn it on; when it is on,
 * how a person signs in (the built-in admin account, the enabled identity
 * providers), or that no sign-in method is configured yet. The dev server is
 * always on and signs in by itself, so it is skipped. Reads only; any failure
 * is swallowed so it never prevents the server from starting.
 */
export function noteWebUiPosture(cfg: HostConfig): void {
  if (cfg.devMode === true) return;
  try {
    const guide = 'see "Web UI and sign-in" in docs/cli.md';
    // One warning per enabled provider that cannot sign anyone in yet, with its sentence.
    for (const p of policy.listIdentityProviderRecords(cfg.dataDir)) {
      const problem = p.enabled ? providerSetupProblem(p) : undefined;
      if (problem) console.warn(`[wairon sso] ${problem}`);
    }
    if (!resolveExposurePolicy(cfg).webUiEnabled) {
      console.log(
        `[wairon web UI] off — set "webUiEnabled": true in ${path.join(cfg.dataDir, 'exposure-policy.json')} `
          + `(or in the admin UI) to serve it at / on the data plane; ${guide}.`,
      );
      return;
    }
    const methods: string[] = [];
    if (cfg.builtinAdminUser && cfg.builtinAdminPassword) methods.push('the built-in admin account');
    const providers = policy.listIdentityProviderRecords(cfg.dataDir).filter((p) => p.enabled).map((p) => p.id);
    if (providers.length) methods.push(`single sign-on (${providers.join(', ')})`);
    console.log(
      methods.length
        ? `[wairon web UI] on at / on the data plane; sign in with ${methods.join(' or ')}.`
        : '[wairon web UI] on at / on the data plane, but nobody can sign in yet: set WAIRON_ADMIN_USER and '
          + `WAIRON_ADMIN_PASSWORD, or configure an identity provider (WAIRON_OIDC_ISSUER …); ${guide}.`,
    );
  } catch {
    /* a diagnostic never stops the server */
  }
}

/** How often the host takes the SSO browser sessions that are due to the identity provider. */
const SESSION_RENEWAL_TICK_MS = 60_000;

/**
 * Start the session renewal timer: every minute, one tick of
 * web_session_orchestrator.renewDueSessions. Ticks never overlap (a slow
 * provider cannot stack renewals, and a rotating refresh token is never
 * presented twice), an error in a tick is logged as a server diagnostic and
 * never crashes the process, and the timer is unref'd so it never keeps a
 * closing process alive. Returns the function that stops it.
 */
export function startSessionRenewal(cfg: HostConfig, tickMs: number = SESSION_RENEWAL_TICK_MS): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    renewDueSessions(cfg)
      .catch((err: unknown) => {
        console.error('[web sessions] renewal tick failed: ' + (err instanceof Error ? err.message : String(err)));
      })
      .finally(() => {
        running = false;
      });
  }, tickMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Bind the data-plane and admin-plane listeners and begin accepting connections. */
export { PLACEHOLDER_ADMIN_TOKEN, MIN_ADMIN_TOKEN_LENGTH };

export function startHostServer(cfg: HostConfig): HostServerHandle {
  if (cfg.authEnabled) {
    const adminToken = process.env['WAIRON_ADMIN_TOKEN'];
    if (!adminToken) {
      throw new Error(
        'Refusing to start: auth is enabled but WAIRON_ADMIN_TOKEN is not set, so the admin ' +
          'API would be unreachable and no keys could be minted. Set WAIRON_ADMIN_TOKEN, or pass ' +
          '--no-auth for a trusted network.',
      );
    }
    // Reject the shipped placeholder and trivially-short tokens: copying
    // .env.example without editing it would otherwise run the admin API with a
    // publicly known master credential.
    const weak = adminTokenProblem(adminToken);
    if (weak !== undefined) throw new Error(`Refusing to start: ${weak}`);
  }
  // Lifecycle init runs BEFORE the listeners bind: seed the persisted instance
  // identity (and, under devMode, the synthetic local development unit).
  bootstrapInstance(cfg);

  // Step 4: before serving, roll back what a crash left unfinished under the
  // data directory (a crashed member upgrade, a hosted detach or adopt) —
  // audited and logged; a failure never prevents the server from starting.
  memberRegistration.recoverData(cfg, true);
  // Step 5: bring the data directory and every hosted tree to the running major. Any
  // throw stops the start; its message names the backup once one was taken.
  const upgrade = instanceUpgrade.run(cfg);
  // The development server does not stop on a tree that failed to upgrade: say which, and serve the rest.
  if (cfg.devMode === true) {
    for (const tree of upgrade.trees) {
      if (tree.failure !== undefined) console.warn(`[wairon dev] ${tree.project} was not upgraded: ${tree.failure}`);
    }
    for (const tree of upgrade.behind ?? []) {
      console.warn(`[wairon dev] ${tree.root} was written by wairon ${tree.writtenMajor}: the dev page offers the upgrade (or run "${upgradeCommandAt(cfg, tree.root)}" there)`);
    }
  }
  // Step 6: outside the development server, place the stage and checkpoint stores before anything is
  // served: every binding in the process then places a root's stage store in its record's
  // own stage folder and its checkpoint store in its record's own checkpoint folder. The development server places nothing.
  const placement = placeStages(cfg);
  // A start that fails closes whichever listeners it opened and only then removes the placement
  // (serve does both): no placement outlives a server that never ran, and no listener serves without one.
  return serve(cfg, placement);
}

/** A hosting server's record placement: its stage placement and its checkpoint placement, added and removed together. */
interface RecordPlacement {
  stages: StagePlacement;
  checkpoints: CheckpointPlacement;
}

/**
 * host_server.start step 6: this server's record placement over its own data directory, added to
 * the process — a bound root's stage store in its record's stage folder and its checkpoint store in
 * its record's checkpoint folder; none in devMode.
 */
function placeStages(cfg: HostConfig): RecordPlacement | undefined {
  if (cfg.devMode === true) return undefined;
  return {
    stages: addStagePlacement((root) => recordStageFolder(cfg.dataDir, root)),
    checkpoints: addCheckpointPlacement((root) => recordCheckpointFolder(cfg.dataDir, root)),
  };
}

/** Remove this server's own record placement (another running server's stays). */
function removeRecordPlacement(placement: RecordPlacement): void {
  removeStagePlacement(placement.stages);
  removeCheckpointPlacement(placement.checkpoints);
}

/** host_server.start steps 7-17: the listeners, the development server's watches and the background schedules. */
function serve(cfg: HostConfig, placement: RecordPlacement | undefined): HostServerHandle {
  const dataServer = http.createServer((req, res) => routeData(cfg, req, res));
  const adminServer = http.createServer((req, res) => {
    void routeAdmin(cfg, req, res);
  });
  // A failed start: every listener that is open closes, and the placement goes once both are closed.
  const abandon = (then: () => void): void => {
    let pending = 2;
    const closed = (): void => {
      if (--pending === 0) {
        if (placement) removeRecordPlacement(placement);
        then();
      }
    };
    for (const server of [dataServer, adminServer]) {
      if (server.listening) {
        server.close(() => closed());
        server.closeAllConnections();
      } else closed();
    }
  };
  try {
    return serveListeners(cfg, placement, dataServer, adminServer, abandon);
  } catch (e) {
    abandon(() => undefined);
    throw e;
  }
}

/** host_server.start steps 7-17 over the two listeners serve created. */
function serveListeners(
  cfg: HostConfig,
  placement: RecordPlacement | undefined,
  dataServer: http.Server,
  adminServer: http.Server,
  abandon: (then: () => void) => void,
): HostServerHandle {
  // Step 7: say whether the web UI is served and how a person signs in to it.
  noteWebUiPosture(cfg);

  // Realtime channel: the web app opens a session-authenticated WebSocket at
  // /web/ws on the public data plane; the hub authenticates + authorizes each
  // subscription and broadcasts bare change nudges.
  dataServer.on('upgrade', (req, socket) => {
    getRealtimeHub().handleUpgrade(cfg, req, socket);
  });
  // A listen failure rejects `listening`. A caller that never asked for it keeps
  // the old behaviour (the error is thrown, so a busy port still stops the
  // process); one that did gets the error where it can name what failed.
  let listeningRead = false;
  const listening = new Promise<{ port: number; adminPort: number }>((resolve, reject) => {
    let up = 0;
    const onUp = () => {
      if (++up === 2) {
        resolve({
          port: (dataServer.address() as AddressInfo).port,
          adminPort: (adminServer.address() as AddressInfo).port,
        });
      }
    };
    let failed = false;
    const onError = (err: Error) => {
      if (failed) return;
      failed = true;
      // A listener that cannot bind fails the start: the other listener closes, and the placement goes once both are closed.
      abandon(() => {
        reject(err);
        if (!listeningRead) process.nextTick(() => { throw err; });
      });
    };
    dataServer.once('listening', onUp);
    adminServer.once('listening', onUp);
    dataServer.once('error', onError);
    adminServer.once('error', onError);
  });
  listening.catch(() => { /* surfaced through the handle, or thrown above */ });
  dataServer.listen(cfg.port, cfg.host);
  adminServer.listen(cfg.adminPort, cfg.adminHost);

  // Periodic backup schedule: each tick sweeps the git-bound projects (a
  // .wai/-scoped commit+push per due project, skip-if-clean — a quiet project
  // never commits noise) AND the container-level backup bindings whose interval
  // has elapsed. Both sweeps are pre-authorized internals; per-item failures
  // are recorded inside them and never abort the other.
  // On the local development server only: watch the served project's .wai/ folder, so a spec written
  // by another process (an agent's MCP server) or a terminal lock refreshes the open page and a new
  // review request pops up. A change is a bare nudge; the page refetches through its own session.
  // The projects on disk it reads are watched too: a member's change refreshes the page like its own,
  // an external's nudges the externals channel, so the page re-reads relation health and names a drift.
  let stopWatching: devTreeWatcher.DevStopWatching | undefined;
  let stopProducers: devTreeWatcher.DevStopWatching | undefined;
  if (cfg.devMode === true) {
    // Step 11: the served project's root.
    const servedRoot = existingProjectRoot(cfg.dataDir, 'local');
    if (servedRoot) {
      // Step 12: both gates start in the background, so the first page finds them remembered.
      hostValidator.warm(servedRoot);
      const watchProducers = (): void => {
        // Steps 14-15: the producers as the configuration now declares them, any earlier watch stopped.
        stopProducers?.();
        stopProducers = devTreeWatcher.watchProducers(devCockpit.producers(servedRoot), (producer) => {
          publishChange(producer.relation === 'member' ? 'project:local' : 'externals');
        });
      };
      stopWatching = devTreeWatcher.watch(servedRoot, (kind) => {
        publishChange(kind === 'reviews' ? 'reviews' : 'project:local');
        // Step 13: a tree change may declare or drop a producer.
        if (kind === 'tree') watchProducers();
      });
      watchProducers();
    }
  }

  // Step 16: the periodic backup schedule.
  backupSchedule.start(cfg);
  // The local dev server hosts no SSO, so it renews nothing.
  const stopSessionRenewal = cfg.devMode === true ? undefined : startSessionRenewal(cfg);

  return {
    get listening() {
      listeningRead = true;
      return listening;
    },
    close() {
      backupSchedule.stop();
      stopSessionRenewal?.();
      stopWatching?.();
      stopProducers?.();
      getRealtimeHub().closeAll();
      // Step 4: close both listeners. Step 5: once both drained, remove this server's own
      // stage placement (another running server's stays).
      let open = 2;
      const drained = (): void => {
        if (--open === 0 && placement) removeRecordPlacement(placement);
      };
      dataServer.close(drained);
      adminServer.close(drained);
      // Step 6: the validation thread stops; a thread that never ran is nothing to wait for.
      void hostValidator.stopBackground().catch(() => undefined);
    },
  };
}

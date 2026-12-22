import * as crypto from 'crypto';
import * as path from 'path';
import { files } from '../io/index.js';
import * as httpClient from '../io/http.js';
import { readJsonForUpdate, replaceFile } from '../utils/fs.js';
import { withFileLock } from '../utils/file-lock.js';
import * as secrets from '../utils/secrets.js';
import { authenticateCredential } from './auth.js';
import { authorize, explain } from './authorization.js';
import { appendAuditEvent, effectiveAuditPolicy } from './audit.js';
import { listUsers } from './users.js';
import { existingProjectRoot } from './projects.js';
import * as hostedLock from './hosted-lock.js';
import { UnauthenticatedError, ForbiddenError } from './errors.js';
import { approver } from './types.js';
import { describeApprover } from '../models/lock.js';
import type { LockReadiness } from '../core/index.js';
import type { AuditEvent, HostConfig, HostedUserRecord, PermissionSubject, Principal, PrincipalSubject } from './types.js';

// ---------------------------------------------------------------------------
// Review notices (sdd_host)
//
// Tells a hosted project's people that its design waits for a human, and lets
// them find it. Three components share this file:
//
//   review_notice_store         read-through file I/O over <dataDir>/review-notices.json:
//                               every read parses the file fresh (expired notices dropped),
//                               every change replaces it under the file's write lock.
//   notice_channel_store        the same over <dataDir>/review-notice-channels.json: the
//                               public URL, the instance webhook and each project's settings.
//   review_notice_orchestrator  raise (from the hosted wait), the inbox, dismiss, the review
//                               links, settle / forget / rename, the signed webhook delivery,
//                               and the notice settings' administration.
//
// A webhook's signing secret lives in the secret repository under
// `review-webhook:instance` or `review-webhook:project:<project id>`, never in
// the settings file and never answered.
// ---------------------------------------------------------------------------

/** review_notice_kind — what a notice tells its recipients the human now holds. */
export type ReviewNoticeKind = 'approval' | 'stopped';

/** review_notice — one notice that a hosted project's design waits for a human. */
export interface ReviewNotice {
  /** 32 random bytes in base64url: the notice's identity and its review link's token. */
  id: string;
  projectId: string;
  /** The approval identity of the design that waits. */
  stateId: string;
  kind: ReviewNoticeKind;
  /** One sentence for the recipient. */
  reason: string;
  /** The user record ids it is addressed to. */
  recipients: string[];
  /** The label of the approver identity of the subject whose agent waited. */
  raisedBy: string;
  /** The agent label of the call that waited, when it had one. */
  via?: string;
  at: string;
  expiresAt: string;
  /** The recipients who dismissed it from their inbox. */
  dismissedBy: string[];
}

/** webhook_channel — an outgoing webhook as kept: its URL and the secret repository key of its signing secret. */
export interface WebhookChannel {
  url: string;
  secretKey?: string;
}

/** project_notice_settings — one project's recipients and own webhook. */
export interface ProjectNoticeSettings {
  recipients?: string[];
  webhook?: WebhookChannel;
}

/** notice_channel_settings — what the instance holds about review notices. */
export interface NoticeChannelSettings {
  publicUrl?: string;
  webhook?: WebhookChannel;
  projects: Record<string, ProjectNoticeSettings>;
}

/** notice_channel_view — the settings of one level as an administrator reads them: never a secret nor a webhook URL whole. */
export interface NoticeChannelView {
  publicUrl?: string;
  /** The scheme and host of this level's webhook. */
  webhookUrl?: string;
  webhookSigned: boolean;
  inheritsWebhook: boolean;
  recipients?: string[];
  webhookSecretMissing: boolean;
}

/** notice_channel_change — a change to one level's settings; a field left out keeps its value. */
export interface NoticeChannelChange {
  publicUrl?: string;
  webhookUrl?: string;
  webhookSecret?: string;
  recipients?: string[];
}

/** review_link_target — where an opened review link leads. */
export interface ReviewLinkTarget {
  projectId: string;
  stateId: string;
  kind: ReviewNoticeKind;
  reason: string;
  moved: boolean;
}

/** review_notices_update — what the notices read fresh under the write lock become; one that throws writes nothing. */
export type ReviewNoticesUpdate = (notices: ReviewNotice[]) => ReviewNotice[];

/** notice_channels_update — what the settings read fresh under the write lock become; one that throws writes nothing. */
export type NoticeChannelsUpdate = (settings: NoticeChannelSettings) => NoticeChannelSettings;

/** How long a notice stands. */
const NOTICE_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
/** How long a webhook post may take. */
const WEBHOOK_TIMEOUT_MS = 10_000;
const INSTANCE_SECRET_KEY = 'review-webhook:instance';

/** The secret repository key of a project's webhook secret (never collides with the instance's). */
export function projectSecretKey(projectId: string): string {
  return `review-webhook:project:${projectId}`;
}

// ── shape checks ─────────────────────────────────────────────────────────────

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function checkNotice(value: unknown, p: string): ReviewNotice {
  const bad = (why: string): never => { throw new Error(`Malformed review notices at ${p}: ${why}.`); };
  if (!isObject(value)) return bad('a notice must be an object');
  for (const f of ['id', 'projectId', 'stateId', 'reason', 'raisedBy', 'at', 'expiresAt'] as const) {
    if (typeof value[f] !== 'string') bad(`a notice's ${f} must be a string`);
  }
  if (value.kind !== 'approval' && value.kind !== 'stopped') bad('a notice\'s kind must be "approval" or "stopped"');
  if (!isStringList(value.recipients)) bad('a notice\'s recipients must be a list of user ids');
  if (value.dismissedBy !== undefined && !isStringList(value.dismissedBy)) bad('a notice\'s dismissedBy must be a list of user ids');
  if (value.via !== undefined && typeof value.via !== 'string') bad('a notice\'s via must be a string');
  return {
    id: value.id as string,
    projectId: value.projectId as string,
    stateId: value.stateId as string,
    kind: value.kind as ReviewNoticeKind,
    reason: value.reason as string,
    recipients: value.recipients as string[],
    raisedBy: value.raisedBy as string,
    ...(value.via !== undefined ? { via: value.via as string } : {}),
    at: value.at as string,
    expiresAt: value.expiresAt as string,
    dismissedBy: (value.dismissedBy as string[] | undefined) ?? [],
  };
}

function checkNotices(parsed: unknown, p: string): ReviewNotice[] {
  if (!Array.isArray(parsed)) throw new Error(`Malformed review notices at ${p}: expected a list of notices.`);
  return parsed.map((n) => checkNotice(n, p));
}

function checkWebhook(value: unknown, p: string): WebhookChannel {
  if (!isObject(value) || typeof value.url !== 'string') {
    throw new Error(`Malformed review notice settings at ${p}: a webhook must be an object with a url.`);
  }
  if (value.secretKey !== undefined && typeof value.secretKey !== 'string') {
    throw new Error(`Malformed review notice settings at ${p}: a webhook's secretKey must be a string.`);
  }
  return { url: value.url, ...(typeof value.secretKey === 'string' ? { secretKey: value.secretKey } : {}) };
}

function checkSettings(parsed: unknown, p: string): NoticeChannelSettings {
  if (!isObject(parsed)) throw new Error(`Malformed review notice settings at ${p}: expected an object.`);
  const out: NoticeChannelSettings = { projects: {} };
  if (parsed.publicUrl !== undefined) {
    if (typeof parsed.publicUrl !== 'string') throw new Error(`Malformed review notice settings at ${p}: publicUrl must be a string.`);
    out.publicUrl = parsed.publicUrl;
  }
  if (parsed.webhook !== undefined) out.webhook = checkWebhook(parsed.webhook, p);
  if (parsed.projects !== undefined) {
    if (!isObject(parsed.projects)) throw new Error(`Malformed review notice settings at ${p}: projects must be an object.`);
    for (const [id, raw] of Object.entries(parsed.projects)) {
      if (!isObject(raw)) throw new Error(`Malformed review notice settings at ${p}: a project's settings must be an object.`);
      if (raw.recipients !== undefined && !isStringList(raw.recipients)) {
        throw new Error(`Malformed review notice settings at ${p}: a project's recipients must be a list of user ids.`);
      }
      out.projects[id] = {
        ...(raw.recipients !== undefined ? { recipients: raw.recipients as string[] } : {}),
        ...(raw.webhook !== undefined ? { webhook: checkWebhook(raw.webhook, p) } : {}),
      };
    }
  }
  return out;
}

function unexpired(notices: ReviewNotice[], now = Date.now()): ReviewNotice[] {
  return notices.filter((n) => Date.parse(n.expiresAt) > now);
}

/** Read a JSON file fresh: undefined when absent, a storage error naming it when unreadable or not JSON. */
function readJsonFile(p: string, what: string): unknown {
  let raw: string;
  try {
    raw = files.readText(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`Cannot read ${what} at ${p}: ${(err as Error).message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Malformed ${what} at ${p}: ${(err as Error).message}`);
  }
}

// ── review_notice_store ──────────────────────────────────────────────────────

/** review_notice_store — read-through file I/O over review-notices.json under the data root. */
export class ReviewNoticeStore {
  constructor(private readonly dataDir: string) {}

  private get file(): string {
    return path.join(this.dataDir, 'review-notices.json');
  }

  /** ireview_notice_store.load — every notice not past its expiry, read fresh; none when the file is absent. */
  load(): ReviewNotice[] {
    const p = this.file;
    const parsed = readJsonFile(p, 'review notices');
    return parsed === undefined ? [] : unexpired(checkNotices(parsed, p));
  }

  /** ireview_notice_store.update — under the write lock: read fresh, drop the expired, apply, replace. Answers the notices written. */
  update(change: ReviewNoticesUpdate): ReviewNotice[] {
    const p = this.file;
    return withFileLock(p, () => {
      const raw = readJsonForUpdate<unknown>(p, null);
      const stored = raw === null ? [] : checkNotices(raw, p);
      const current = unexpired(stored);
      const next = change(current);
      if (JSON.stringify(next) !== JSON.stringify(stored)) replaceFile(p, JSON.stringify(next, null, 2) + '\n');
      return next;
    });
  }
}

// ── notice_channel_store ─────────────────────────────────────────────────────

/** notice_channel_store — read-through file I/O over review-notice-channels.json under the data root. */
export class NoticeChannelStore {
  constructor(private readonly dataDir: string) {}

  private get file(): string {
    return path.join(this.dataDir, 'review-notice-channels.json');
  }

  /** inotice_channel_store.load — the settings, read fresh; empty when the file is absent. */
  load(): NoticeChannelSettings {
    const p = this.file;
    const parsed = readJsonFile(p, 'review notice settings');
    return parsed === undefined ? { projects: {} } : checkSettings(parsed, p);
  }

  /** inotice_channel_store.update — under the write lock: read fresh, apply, replace. Answers the settings written. */
  update(change: NoticeChannelsUpdate): NoticeChannelSettings {
    const p = this.file;
    return withFileLock(p, () => {
      const raw = readJsonForUpdate<unknown>(p, null);
      const current = raw === null ? { projects: {} } : checkSettings(raw, p);
      const before = JSON.stringify(current);
      const next = change(current);
      if (JSON.stringify(next) !== before) replaceFile(p, JSON.stringify(next, null, 2) + '\n');
      return next;
    });
  }
}

// ── review_notice_orchestrator ───────────────────────────────────────────────

/** Authenticate the caller credential or throw (401-mapping). */
function requirePrincipal(cfg: HostConfig, credential: string | null): Principal {
  const principal = authenticateCredential(cfg.dataDir, credential);
  if (!principal.authenticated) throw new UnauthenticatedError();
  return principal;
}

function principalSubject(principal: Principal): PrincipalSubject {
  return principal.subject ?? { userId: 'token:' + principal.tokenId, kind: 'service', issuer: 'local' };
}

/** The actor a delivery's audit names: the notice service itself (a delivery runs after its caller answered). */
const DELIVERY_ACTOR: PrincipalSubject = { userId: 'review-notices', kind: 'service', issuer: 'local' };

/** Build an audit event in the review category. */
function auditEvent(actor: PrincipalSubject, action: string, level: AuditEvent['level'], over: Partial<AuditEvent>): AuditEvent {
  return { id: '', timestamp: '', level, category: 'review', action, outcome: 'success', actor, ...over };
}

/** The ids a caller's user is known by: its subject id and the aliases its user record carries. */
function callerIds(principal: Principal): Set<string> {
  const ids = new Set<string>();
  const subject = principal.permissionSubject;
  if (subject?.subjectId) ids.add(subject.subjectId);
  for (const alias of subject?.aliasSubjectIds ?? []) if (alias) ids.add(alias);
  if (principal.subject?.userId) ids.add(principal.subject.userId);
  // The instance master credential (and the env-anchored built-in admin) has no user record.
  if (subject?.instanceAdmin === true || principal.subject?.kind === 'bootstrap') ids.clear();
  return ids;
}

/** A user record as the permission subject authentication resolves for it. */
function subjectOfUser(user: HostedUserRecord): PermissionSubject {
  const subjectId = user.subject.userId || user.id;
  const aliases = [user.id, user.subject.userId].filter((id) => !!id && id !== subjectId);
  return {
    subjectId,
    ...(aliases.length ? { aliasSubjectIds: [...new Set(aliases)] } : {}),
    roleBindings: user.roleBindings ?? [],
    instanceAdmin: false,
  };
}

/** The webhook by its scheme and host only: its path and query may be a credential. */
function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '(invalid url)';
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/** A short form of an approval identity for an audit event or a sentence. */
function shortIdentity(stateId: string): string {
  const hex = stateId.replace(/^sha256:/, '');
  return hex.slice(0, 12);
}

/** Whether the human's approval is the one piece missing (see raise step 1). */
function onlyHumanMissing(readiness: LockReadiness): boolean {
  if (readiness.ready || readiness.settings.approver !== 'human' || readiness.approval) return false;
  if (!readiness.settings.agentReview) return true;
  const review = readiness.agentReview;
  return review?.verdict === 'approved' && (review.kind !== 'delta' || readiness.series?.stopped !== undefined);
}

/** Whether the review series stopped while the latest agent review asks for changes. */
function stoppedOnChanges(readiness: LockReadiness): boolean {
  return !readiness.ready && readiness.series?.stopped !== undefined
    && readiness.lastAgentReview !== undefined && readiness.lastAgentReview.verdict !== 'approved';
}

/** Step 1 of raise: the notice's kind, or none when nothing waits for a human. */
function noticeKind(readiness: LockReadiness): ReviewNoticeKind | null {
  if (stoppedOnChanges(readiness)) return 'stopped';
  if (onlyHumanMissing(readiness)) return 'approval';
  return null;
}

function sameNotice(n: ReviewNotice, projectId: string, stateId: string, kind: ReviewNoticeKind): boolean {
  return n.projectId === projectId && n.stateId === stateId && n.kind === kind;
}

/** Record a failure as a server diagnostic. */
function diagnostic(what: string, err: unknown): void {
  console.error(`[review-notices] ${what}: ${err instanceof Error ? err.message : String(err)}`);
}

/**
 * ireview_notice_orchestrator.raise — raise the review notice a waiting agent's
 * readiness calls for, once per project, identity and kind while unexpired.
 * The caller was already authenticated and authorized by the project lifecycle.
 */
export function raise(
  cfg: HostConfig,
  principal: Principal,
  projectId: string,
  readiness: LockReadiness,
  via?: string,
): ReviewNotice | null {
  // Step 1.
  const kind = noticeKind(readiness);
  // Steps 2-3.
  if (kind === null) return null;
  const store = new ReviewNoticeStore(cfg.dataDir);
  // Step 4.
  const kept = store.load();
  // Steps 5-6: raised once.
  const earlier = kept.find((n) => sameNotice(n, projectId, readiness.stateId, kind));
  if (earlier) return earlier;
  // Step 7.
  const settings = new NoticeChannelStore(cfg.dataDir).load();
  // Step 8.
  const chosen = recipients(cfg, principal, projectId, settings);
  // Steps 9-10: a notice no one could receive is not raised.
  if (chosen.length === 0) return null;
  // Step 11.
  const now = Date.now();
  const reason = kind === 'approval'
    ? `The design of ${projectId} waits for a human approval: it is the one piece the lock still needs.`
    : `The review series of ${projectId} stopped converging (${readiness.series?.stopped ?? 'stopped'}): its ledger is the human's to decide on.`;
  const notice: ReviewNotice = {
    id: crypto.randomBytes(32).toString('base64url'),
    projectId,
    stateId: readiness.stateId,
    kind,
    reason,
    recipients: chosen,
    raisedBy: principal.subject
      ? describeApprover(approver(principal.subject))
      : describeApprover({ id: 'master', name: 'instance master credential', source: 'hosted' }),
    ...(via !== undefined && via.trim() ? { via: via.trim() } : {}),
    at: new Date(now).toISOString(),
    expiresAt: new Date(now + NOTICE_LIFETIME_MS).toISOString(),
    dismissedBy: [],
  };
  // Step 12: kept, unless a concurrent raise kept one first.
  let concurrent: ReviewNotice | undefined;
  store.update((notices) => {
    concurrent = notices.find((n) => sameNotice(n, projectId, readiness.stateId, kind));
    return concurrent ? notices : [...notices, notice];
  });
  // Steps 13-14.
  if (concurrent) return concurrent;
  // Step 15: posted without waiting.
  deliver(cfg, notice, settings);
  // Steps 16-19: audited, a failure a diagnostic.
  try {
    const event = auditEvent(principalSubject(principal), 'review.notice.raised', 'info', {
      target: projectId,
      projectId,
      metadata: JSON.stringify({ kind, stateId: shortIdentity(notice.stateId), recipients: notice.recipients }),
    });
    if (principal.tokenId) event.tokenId = principal.tokenId;
    appendAuditEvent(cfg.dataDir, event, effectiveAuditPolicy(cfg));
  } catch (err) {
    diagnostic('audit append failed for "review.notice.raised"', err);
  }
  // Step 20.
  return notice;
}

/**
 * ireview_notice_orchestrator.recipients — the project's configured recipients
 * when it names some, else the caller's own user when it may approve the
 * project, else every active user who may; only users who may read it.
 */
export function recipients(cfg: HostConfig, principal: Principal, projectId: string, settings: NoticeChannelSettings): string[] {
  // Step 1.
  const users = listUsers(cfg.dataDir, 'active');
  const reads = (u: HostedUserRecord): boolean => explain(cfg.dataDir, subjectOfUser(u), 'project:read', 'project', projectId).value === 'yes';
  const decides = (u: HostedUserRecord): boolean => explain(cfg.dataDir, subjectOfUser(u), 'approval:decide', 'project', projectId).value === 'yes';
  // Step 2.
  const configured = settings.projects[projectId]?.recipients ?? [];
  const byId = new Map(users.map((u) => [u.id, u]));
  let candidates: HostedUserRecord[];
  if (configured.length > 0) {
    candidates = configured.map((id) => byId.get(id)).filter((u): u is HostedUserRecord => u !== undefined);
  } else {
    const ids = callerIds(principal);
    candidates = users.filter((u) => ids.has(u.id) || ids.has(u.subject.userId)).slice(0, 1);
  }
  // Steps 3-4.
  const kept = candidates.filter((u) => reads(u) && (configured.length > 0 || decides(u)));
  // Steps 5-7: the default left no one: every active user who may approve and read it.
  if (configured.length === 0 && kept.length === 0) {
    return users.filter((u) => decides(u) && reads(u)).map((u) => u.id);
  }
  // Step 8.
  return [...new Set(kept.map((u) => u.id))];
}

/** Audit one delivery outcome, never throwing. */
function auditDelivery(cfg: HostConfig, action: string, notice: ReviewNotice, metadata: Record<string, unknown>): void {
  try {
    appendAuditEvent(cfg.dataDir, auditEvent(DELIVERY_ACTOR, action, 'warning', {
      outcome: 'failed',
      target: notice.projectId,
      projectId: notice.projectId,
      metadata: JSON.stringify({ notice: notice.id, ...metadata }),
    }), effectiveAuditPolicy(cfg));
  } catch (err) {
    diagnostic(`audit append failed for "${action}"`, err);
  }
}

/**
 * ireview_notice_orchestrator.deliver — post one notice to the project's
 * webhook, else the instance's, without waiting. A webhook naming a secret key
 * whose secret is missing or empty is refused and audited, never posted unsigned.
 */
export function deliver(cfg: HostConfig, notice: ReviewNotice, settings: NoticeChannelSettings): void {
  // Steps 1-2.
  const webhook = settings.projects[notice.projectId]?.webhook ?? settings.webhook;
  if (!webhook) return;
  // Step 3: an empty value is no secret.
  const secret = webhook.secretKey ? (secrets.resolveSecret(webhook.secretKey) ?? '') : '';
  // Steps 4-6: a lost secret never downgrades a signed channel silently.
  if (webhook.secretKey && !secret) {
    auditDelivery(cfg, 'review.notice.webhook_unsigned', notice, { webhook: originOf(webhook.url) });
    return;
  }
  // Step 7: the recipients' display names; step 8: the delivery.
  const link = `${settings.publicUrl ?? ''}/r/${notice.id}`;
  const names = new Map(listUsers(cfg.dataDir).map((u) => [u.id, u.displayName ?? u.subject.displayName ?? u.id]));
  const body = JSON.stringify({
    event: notice.kind === 'approval' ? 'review.waiting' : 'review.stopped',
    delivery: notice.id,
    projectId: notice.projectId,
    stateId: notice.stateId,
    reason: notice.reason,
    recipients: notice.recipients.map((id) => ({ id, name: names.get(id) ?? id })),
    link,
    at: notice.at,
    text: `wairon: ${notice.projectId} ${notice.kind === 'approval' ? 'waits for your approval' : 'review stopped'}: ${link}`,
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'X-Wairon-Delivery': notice.id,
    'X-Wairon-Timestamp': timestamp,
  };
  if (secret) {
    headers['X-Wairon-Signature'] = 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  }
  // Step 9: detached; a failure is audited and never raised.
  const where = originOf(webhook.url);
  let posted: Promise<httpClient.HttpFetchResponse>;
  try {
    posted = httpClient.request(webhook.url, { method: 'POST', headers, body, signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS) });
  } catch (err) {
    posted = Promise.reject(err);
  }
  void posted.then(
    (response) => {
      if (response.status < 200 || response.status >= 300) {
        auditDelivery(cfg, 'review.notice.webhook_failed', notice, { webhook: where, status: response.status });
      }
    },
    (err: unknown) => {
      auditDelivery(cfg, 'review.notice.webhook_failed', notice, { webhook: where, error: err instanceof Error ? err.message : String(err) });
    },
  );
  // Step 10.
}

/**
 * ireview_notice_orchestrator.inbox — the caller's current, undismissed,
 * unexpired notices, newest per project and kind, newest first.
 */
export function inbox(cfg: HostConfig, credential: string | null): ReviewNotice[] {
  // Step 1.
  const principal = requirePrincipal(cfg, credential);
  // Step 2.
  const kept = new ReviewNoticeStore(cfg.dataDir).load();
  // Step 3.
  const ids = callerIds(principal);
  if (ids.size === 0) return [];
  const mine = kept.filter((n) => {
    const me = n.recipients.find((r) => ids.has(r));
    return me !== undefined && !n.dismissedBy.includes(me);
  });
  // Steps 4-6: still readable, still the design as it stands.
  const current: ReviewNotice[] = [];
  for (const projectId of [...new Set(mine.map((n) => n.projectId))]) {
    if (authorize(cfg.dataDir, principal, 'project:read', 'project', projectId).value !== 'yes') continue;
    let stateId: string;
    try {
      stateId = hostedLock.identity(cfg, projectId);
    } catch (err) {
      diagnostic(`identity of "${projectId}" unreadable for the inbox`, err);
      continue;
    }
    current.push(...mine.filter((n) => n.projectId === projectId && n.stateId === stateId));
  }
  // Step 7: the newest per project and kind, newest first.
  const newest = new Map<string, ReviewNotice>();
  for (const n of current) {
    const key = `${n.projectId}\u0000${n.kind}`;
    const held = newest.get(key);
    if (!held || held.at < n.at) newest.set(key, n);
  }
  return [...newest.values()].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/** ireview_notice_orchestrator.dismiss — take one notice out of the caller's inbox. */
export function dismiss(cfg: HostConfig, credential: string | null, noticeId: string): void {
  // Step 1.
  const principal = requirePrincipal(cfg, credential);
  const ids = callerIds(principal);
  // Step 2: refused as not found, writing nothing, when it is gone or the caller is no recipient.
  new ReviewNoticeStore(cfg.dataDir).update((notices) => {
    const notice = notices.find((n) => n.id === noticeId);
    const me = notice?.recipients.find((r) => ids.has(r));
    if (!notice || me === undefined) throw new Error('review notice not found');
    if (notice.dismissedBy.includes(me)) return notices;
    return notices.map((n) => (n.id === noticeId ? { ...n, dismissedBy: [...n.dismissedBy, me] } : n));
  });
  // Step 3.
}

/** ireview_notice_orchestrator.settle — retire every notice of a project (approved or locked). */
export function settle(dataDir: string, projectId: string): void {
  // Steps 1-2.
  new ReviewNoticeStore(dataDir).update((notices) => notices.filter((n) => n.projectId !== projectId));
}

/**
 * ireview_notice_orchestrator.rename — carry a project's notices, settings and
 * webhook secret from its old record id to its new one. A secret is moved only
 * when one is stored under the old key; the new key is written before the
 * settings name it.
 */
export function rename(dataDir: string, fromId: string, toId: string): void {
  const oldKey = projectSecretKey(fromId);
  const newKey = projectSecretKey(toId);
  // Step 1.
  const secret = secrets.resolveSecret(oldKey) ?? '';
  // Step 2: written first, so the settings never name a key that holds no secret.
  if (secret) secrets.setSecret(newKey, secret);
  // Step 3.
  new NoticeChannelStore(dataDir).update((settings) => {
    const projects = { ...settings.projects };
    const held = projects[fromId];
    delete projects[fromId];
    delete projects[toId];
    if (held) {
      projects[toId] = {
        ...(held.recipients !== undefined ? { recipients: held.recipients } : {}),
        ...(held.webhook ? { webhook: { url: held.webhook.url, ...(held.webhook.secretKey ? { secretKey: newKey } : {}) } } : {}),
      };
    }
    return { ...settings, projects };
  });
  // Step 4.
  new ReviewNoticeStore(dataDir).update((notices) => notices
    .filter((n) => n.projectId !== toId)
    .map((n) => (n.projectId === fromId ? { ...n, projectId: toId } : n)));
  // Step 5: no secret stays under the old id.
  if (secret) secrets.setSecret(oldKey, '');
  // Step 6.
}

/**
 * ireview_notice_orchestrator.forget — drop everything held about a project
 * about to be destroyed: its notices, its settings and its signing secret.
 */
export function forget(dataDir: string, projectId: string): void {
  // Step 1.
  new ReviewNoticeStore(dataDir).update((notices) => notices.filter((n) => n.projectId !== projectId));
  // Step 2.
  let namedSecret = false;
  new NoticeChannelStore(dataDir).update((settings) => {
    namedSecret = settings.projects[projectId]?.webhook?.secretKey !== undefined;
    if (!(projectId in settings.projects)) return settings;
    const projects = { ...settings.projects };
    delete projects[projectId];
    return { ...settings, projects };
  });
  // Step 3: a secret is only ever stored while the settings name its key.
  if (namedSecret) secrets.setSecret(projectSecretKey(projectId), '');
  // Step 4.
}

/** ireview_notice_orchestrator.openLink — where a review link leads, for a caller who may read its project. */
export function openLink(cfg: HostConfig, credential: string | null, token: string): ReviewLinkTarget {
  // Step 1.
  const principal = requirePrincipal(cfg, credential);
  // Step 2.
  const notice = new ReviewNoticeStore(cfg.dataDir).load().find((n) => n.id === token);
  // Steps 3-4: unknown, expired and settled alike.
  if (!notice) throw new Error('review link not found');
  // Steps 5-7: a link never says that a project the caller may not read exists.
  if (authorize(cfg.dataDir, principal, 'project:read', 'project', notice.projectId).value !== 'yes') {
    throw new Error('review link not found');
  }
  // Step 8.
  const now = hostedLock.identity(cfg, notice.projectId);
  // Step 9.
  return { projectId: notice.projectId, stateId: notice.stateId, kind: notice.kind, reason: notice.reason, moved: now !== notice.stateId };
}

/** Whether a non-empty secret is stored under a key. */
function secretStored(key: string): boolean {
  return !!secrets.resolveSecret(key);
}

/** A level's view, as channels answers it (step 10), from the settings as read. */
function viewOf(settings: NoticeChannelSettings, projectId: string | undefined, showWebhook: boolean): NoticeChannelView {
  const own = projectId === undefined ? settings.webhook : settings.projects[projectId]?.webhook;
  // The webhook the level's notices post to: its own, or for a project without one the instance's.
  const target = own ?? (projectId === undefined ? undefined : settings.webhook);
  const missing = target?.secretKey !== undefined && !secretStored(target.secretKey);
  const view: NoticeChannelView = {
    webhookSigned: showWebhook && own?.secretKey !== undefined && secretStored(own.secretKey),
    inheritsWebhook: projectId !== undefined && !own && settings.webhook !== undefined,
    webhookSecretMissing: missing,
  };
  if (showWebhook && own) view.webhookUrl = originOf(own.url);
  if (projectId === undefined) {
    if (settings.publicUrl !== undefined) view.publicUrl = settings.publicUrl;
  } else {
    const configured = settings.projects[projectId]?.recipients;
    if (configured && configured.length > 0) view.recipients = configured;
  }
  return view;
}

/** Whether the caller administers the instance and, for a project, the project. */
function adminRights(cfg: HostConfig, principal: Principal, projectId?: string): { instance: boolean; project: boolean } {
  const instance = authorize(cfg.dataDir, principal, 'project:admin', 'instance', '').value === 'yes';
  const project = projectId !== undefined && authorize(cfg.dataDir, principal, 'project:admin', 'project', projectId).value === 'yes';
  return { instance, project };
}

/**
 * ireview_notice_orchestrator.channels — the review notice settings of the
 * instance or one existing project, never with a secret or a webhook URL whole.
 */
export function channels(cfg: HostConfig, credential: string | null, projectId?: string): NoticeChannelView {
  // Step 1.
  const principal = requirePrincipal(cfg, credential);
  // Step 2.
  const rights = adminRights(cfg, principal, projectId);
  // Steps 3-4.
  if (projectId === undefined ? !rights.instance : !rights.project) {
    throw new ForbiddenError(projectId === undefined
      ? 'reading the instance review notice settings requires project:admin at instance scope'
      : 'reading a project\'s review notice settings requires project:admin over the project');
  }
  // Steps 5-7.
  if (projectId !== undefined && existingProjectRoot(cfg.dataDir, projectId) === null) {
    throw new Error(`project "${projectId}" not found`);
  }
  // Step 8.
  const settings = new NoticeChannelStore(cfg.dataDir).load();
  // Steps 9-10.
  return viewOf(settings, projectId, rights.instance);
}

/**
 * ireview_notice_orchestrator.configureChannels — change the review notice
 * settings of the instance or one existing project. Webhooks and the instance
 * level need project:admin at instance scope; a project's recipients need
 * project:admin over it. The secret is written to the secret repository only.
 */
export function configureChannels(
  cfg: HostConfig,
  credential: string | null,
  change: NoticeChannelChange,
  projectId?: string,
): NoticeChannelView {
  // Step 1.
  const principal = requirePrincipal(cfg, credential);
  // Step 2.
  const rights = adminRights(cfg, principal, projectId);
  // Steps 3-4.
  const touchesWebhook = change.webhookUrl !== undefined || change.webhookSecret !== undefined;
  if (projectId === undefined || touchesWebhook) {
    if (!rights.instance) {
      throw new ForbiddenError(projectId === undefined
        ? 'changing the instance review notice settings requires project:admin at instance scope. Nothing was written.'
        : 'setting a project\'s webhook requires project:admin at instance scope. Nothing was written.');
    }
  }
  if (projectId !== undefined && !rights.project && !(touchesWebhook && change.recipients === undefined && rights.instance)) {
    throw new ForbiddenError('changing a project\'s review notice recipients requires project:admin over the project. Nothing was written.');
  }
  // Steps 5-7.
  if (projectId !== undefined && existingProjectRoot(cfg.dataDir, projectId) === null) {
    throw new Error(`project "${projectId}" not found. Nothing was written.`);
  }
  // Step 8.
  if (change.webhookUrl !== undefined && change.webhookUrl !== '' && !isHttpUrl(change.webhookUrl)) {
    throw new Error('the webhook URL must be an http or https URL. Nothing was written.');
  }
  if (change.publicUrl !== undefined) {
    if (projectId !== undefined) throw new Error('the public URL is an instance setting. Nothing was written.');
    if (change.publicUrl !== '' && !isHttpUrl(change.publicUrl)) {
      throw new Error('the public URL must be an http or https URL. Nothing was written.');
    }
  }
  if (change.recipients !== undefined) {
    if (projectId === undefined) throw new Error('recipients are a project setting. Nothing was written.');
    if (!isStringList(change.recipients)) throw new Error('recipients must be a list of user ids. Nothing was written.');
  }
  if (change.webhookSecret !== undefined && change.webhookSecret !== '') {
    const held = new NoticeChannelStore(cfg.dataDir).load();
    const level = projectId === undefined ? held.webhook : held.projects[projectId]?.webhook;
    const setsOne = change.webhookUrl !== undefined && change.webhookUrl !== '';
    if (!level && !setsOne) {
      throw new Error('a webhook secret needs a webhook at this level: set the webhook URL with it. Nothing was written.');
    }
    if (change.webhookUrl === '') {
      throw new Error('a webhook secret cannot be set while the webhook is removed. Nothing was written.');
    }
  }
  // Steps 9-13: each recipient an active user who may read the project.
  if (projectId !== undefined && change.recipients !== undefined && change.recipients.length > 0) {
    const users = new Map(listUsers(cfg.dataDir, 'active').map((u) => [u.id, u]));
    const refused: string[] = [];
    for (const id of change.recipients) {
      const user = users.get(id);
      if (!user || explain(cfg.dataDir, subjectOfUser(user), 'project:read', 'project', projectId).value !== 'yes') refused.push(id);
    }
    if (refused.length > 0) {
      throw new Error(`recipients must be active users who may read the project: ${refused.join(', ')}. Nothing was written.`);
    }
  }
  // Step 14: the secret, or an empty value that leaves none behind.
  const key = projectId === undefined ? INSTANCE_SECRET_KEY : projectSecretKey(projectId);
  if (change.webhookSecret !== undefined) secrets.setSecret(key, change.webhookSecret);
  else if (change.webhookUrl === '') secrets.setSecret(key, '');
  // Step 15.
  const written = new NoticeChannelStore(cfg.dataDir).update((settings) => {
    const next: NoticeChannelSettings = { ...settings, projects: { ...settings.projects } };
    const level: { webhook?: WebhookChannel; recipients?: string[] } = projectId === undefined
      ? { ...(next.webhook ? { webhook: next.webhook } : {}) }
      : { ...(next.projects[projectId] ?? {}) };
    if (change.webhookUrl !== undefined) {
      if (change.webhookUrl === '') delete level.webhook;
      else level.webhook = { url: change.webhookUrl, ...(level.webhook?.secretKey ? { secretKey: level.webhook.secretKey } : {}) };
    }
    if (change.webhookSecret !== undefined && level.webhook) {
      if (change.webhookSecret === '') level.webhook = { url: level.webhook.url };
      else level.webhook = { url: level.webhook.url, secretKey: key };
    }
    if (projectId === undefined) {
      if (level.webhook) next.webhook = level.webhook;
      else delete next.webhook;
      if (change.publicUrl !== undefined) {
        if (change.publicUrl === '') delete next.publicUrl;
        else next.publicUrl = change.publicUrl.replace(/\/+$/, '');
      }
    } else {
      if (change.recipients !== undefined) {
        if (change.recipients.length === 0) delete level.recipients;
        else level.recipients = [...new Set(change.recipients)];
      }
      const kept: ProjectNoticeSettings = {
        ...(level.recipients !== undefined ? { recipients: level.recipients } : {}),
        ...(level.webhook ? { webhook: level.webhook } : {}),
      };
      if (Object.keys(kept).length === 0) delete next.projects[projectId];
      else next.projects[projectId] = kept;
    }
    return next;
  });
  // Steps 16-19: audited at security level, never a secret nor a URL whole.
  try {
    const fields = Object.entries(change).filter(([, v]) => v !== undefined).map(([k]) => k);
    const event = auditEvent(principalSubject(principal), 'review.notice.channels_changed', 'security', {
      target: projectId ?? 'instance',
      ...(projectId !== undefined ? { projectId } : {}),
      metadata: JSON.stringify({ level: projectId === undefined ? 'instance' : 'project', fields }),
    });
    if (principal.tokenId) event.tokenId = principal.tokenId;
    appendAuditEvent(cfg.dataDir, event, effectiveAuditPolicy(cfg));
  } catch (err) {
    diagnostic('audit append failed for "review.notice.channels_changed"', err);
  }
  // Step 20.
  return viewOf(written, projectId, rights.instance);
}

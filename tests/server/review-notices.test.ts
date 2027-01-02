import { identity as shownIdentity } from '../../src/server/hosted-lock.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

// The webhook post goes through the http client adapter: stubbed, so no test reaches the network.
vi.mock('../../src/io/http.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/io/http.js')>();
  return { ...actual, request: vi.fn() };
});

import * as httpClient from '../../src/io/http.js';
import {
  channels,
  configureChannels,
  deliver,
  dismiss,
  forget,
  inbox,
  NoticeChannelStore,
  openLink,
  raise,
  recipients,
  rename,
  ReviewNoticeStore,
  type ReviewNotice,
} from '../../src/server/review-notices.js';
import { approveDesign, lockProject, readiness, recordAgentReview } from '../../src/server/projectlifecycle.js';
import * as admin from '../../src/server/admin.js';
import { configureProject } from '../../src/server/approval-policy.js';
import { authenticateCredential } from '../../src/server/auth.js';
import { queryAuditEvents } from '../../src/server/audit.js';
import { ForbiddenError } from '../../src/server/errors.js';
import { existingProjectRoot } from '../../src/server/projects.js';
import { upsertUser } from '../../src/server/users.js';
import { resolveSecret, setSecret } from '../../src/utils/secrets.js';
import { routeData } from '../../src/server/http.js';
import { createWebSession } from '../../src/server/websessions.js';
import * as hostedLock from '../../src/server/hosted-lock.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { allow, createPlacedProject, mintUserToken, seedSubsystem, subjectOf } from './helpers.js';
import type { HostConfig } from '../../src/server/types.js';

// ---------------------------------------------------------------------------
// Review notices (sdd_host): raised from the hosted wait once the human holds
// the next step, the inbox, the review links, settle / forget / rename, the
// signed webhook, the notice settings, and the web routes over them.
// ---------------------------------------------------------------------------

const MASTER = 'master-credential-secret-value';
const PROJECT = 'kb';

let dataDir: string;
let cfg: HostConfig;
const savedEnv = { ...process.env };
const requestMock = vi.mocked(httpClient.request);

type Severity = 'note' | 'warning' | 'error' | 'critical';
const report = (findings: { ref: string; text: string; origin: 'new' | 'recurrence'; severity: Severity }[] = []) => ({
  findings,
  checked: [{ ref: 'kb/x', claim: 'x holds', evidence: 'src/x.ts:1' }],
  unchecked: [],
});

beforeEach(() => {
  invalidateSpecCache();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-review-notices-'));
  process.env.WAIRON_ADMIN_TOKEN = MASTER;
  process.env.WAIRON_DATA_DIR = dataDir;
  cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
  createPlacedProject(cfg, MASTER, PROJECT);
  requestMock.mockReset();
  requestMock.mockResolvedValue(new Response('', { status: 200 }));
});

afterEach(() => {
  process.env = { ...savedEnv };
  vi.restoreAllMocks();
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* windows file locks */ }
});

/** An active user record holding the capabilities given on a project, and a token of theirs. */
function person(userId: string, capabilities: Parameters<typeof allow>[2][], project = PROJECT): string {
  upsertUser(dataDir, { id: userId, subject: subjectOf(userId), status: 'active', createdAt: new Date().toISOString(), displayName: `Name ${userId}` });
  for (const capability of capabilities) allow(dataDir, userId, capability, 'project', project);
  return mintUserToken(dataDir, { id: `k-${userId}`, userId, projects: ['*'] });
}

const principalOf = (token: string) => authenticateCredential(dataDir, token);
const noticesFile = () => path.join(dataDir, 'review-notices.json');
const stored = (): ReviewNotice[] => (fs.existsSync(noticesFile()) ? JSON.parse(fs.readFileSync(noticesFile(), 'utf8')) : []);

function editDesign(name: string, project = PROJECT): void {
  seedSubsystem(existingProjectRoot(dataDir, project)!, name);
  invalidateSpecCache();
}

/** Raise the notice the project's readiness calls for, as the caller. */
async function raiseAs(token: string, project = PROJECT, via?: string): Promise<ReviewNotice | null> {
  const ready = await readiness(cfg, token, project);
  return raise(cfg, principalOf(token), project, ready, via);
}

describe('raise', () => {
  it('raises an approval notice once per project, identity and kind, to the caller who may approve, and audits it', async () => {
    const lead = person('u-lead', ['project:read', 'approval:decide']);
    person('u-other', ['project:read', 'approval:decide']);

    const notice = await raiseAs(lead, PROJECT, 'agent token k-u-lead');

    expect(notice).toMatchObject({ projectId: PROJECT, kind: 'approval', recipients: ['u-lead'], via: 'agent token k-u-lead', dismissedBy: [] });
    expect(notice!.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(notice!.raisedBy).toContain('u-lead');
    expect(Date.parse(notice!.expiresAt) - Date.parse(notice!.at)).toBe(7 * 24 * 3600 * 1000);
    expect(queryAuditEvents(dataDir, { action: 'review.notice.raised' })).toHaveLength(1);

    // Waiting again answers the same notice: nothing new kept, audited or posted.
    const again = await raiseAs(lead);
    expect(again!.id).toBe(notice!.id);
    expect(stored()).toHaveLength(1);
    expect(queryAuditEvents(dataDir, { action: 'review.notice.raised' })).toHaveLength(1);

    // A moved design is a new identity: a new notice.
    editDesign('later');
    const moved = await raiseAs(lead);
    expect(moved!.id).not.toBe(notice!.id);
    expect(stored()).toHaveLength(2);
  });

  it('answers none when nothing waits for a human', async () => {
    const lead = person('u-lead', ['project:read', 'approval:decide']);
    approveDesign(cfg, lead, PROJECT, shownIdentity(cfg, PROJECT));
    expect(await raiseAs(lead)).toBeNull();
    // An agent review still owed: the agent's next step, not the human's.
    configureProject(cfg, MASTER, PROJECT, { agentReview: true });
    editDesign('more');
    expect(await raiseAs(lead)).toBeNull();
    expect(stored()).toEqual([]);
  });

  it('raises a stopped notice when the series stopped while the latest agent review asks for changes', async () => {
    configureProject(cfg, MASTER, PROJECT, { agentReview: true, reviewRounds: 1 });
    const lead = person('u-lead', ['project:read', 'project:write', 'approval:decide']);
    recordAgentReview(cfg, lead, PROJECT, report([{ ref: 'kb/x', text: 'Fix it.', origin: 'new', severity: 'error' }]), 'reviewer', 's-1');

    const notice = await raiseAs(lead);

    expect(notice).toMatchObject({ kind: 'stopped', recipients: ['u-lead'] });
    expect(notice!.reason).toContain('cap of 1');
  });

  it('a notice a concurrent raise kept first is answered, neither posted nor audited again', async () => {
    const lead = person('u-lead', ['project:read', 'approval:decide']);
    configureChannels(cfg, MASTER, { webhookUrl: 'https://hooks.example.com/x' });
    const first = await raiseAs(lead);
    expect(requestMock).toHaveBeenCalledTimes(1);
    // The second raise reads the store before the first kept its notice.
    vi.spyOn(ReviewNoticeStore.prototype, 'load').mockReturnValueOnce([]);

    const second = await raiseAs(lead);

    expect(second!.id).toBe(first!.id);
    expect(stored()).toHaveLength(1);
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(queryAuditEvents(dataDir, { action: 'review.notice.raised' })).toHaveLength(1);
  });

  it('is not raised when no one could receive it', async () => {
    const reader = person('u-reader', ['project:read']);
    expect(await raiseAs(reader)).toBeNull();
    expect(stored()).toEqual([]);
  });
});

describe('recipients', () => {
  it('chooses the configured list, else the caller who may approve, else every approver; only readers', async () => {
    const lead = person('u-lead', ['project:read', 'approval:decide']);
    const reader = person('u-reader', ['project:read']);
    person('u-a1', ['project:read', 'approval:decide']);
    person('u-a2', ['approval:decide']); // may approve, may not read: never notified
    const settings = new NoticeChannelStore(dataDir).load();

    expect(recipients(cfg, principalOf(lead), PROJECT, settings)).toEqual(['u-lead']);
    expect(recipients(cfg, principalOf(reader), PROJECT, settings).sort()).toEqual(['u-a1', 'u-lead']);
    expect(recipients(cfg, principalOf(MASTER), PROJECT, settings).sort()).toEqual(['u-a1', 'u-lead']);

    // A configured list replaces the default; a listed user who may not read the project is left out.
    const configured = { projects: { [PROJECT]: { recipients: ['u-reader', 'u-a2', 'u-gone'] } } };
    expect(recipients(cfg, principalOf(lead), PROJECT, configured)).toEqual(['u-reader']);
  });
});

describe('inbox, dismiss and openLink', () => {
  it('shows the caller its current, undismissed notices, newest per project and kind', async () => {
    const lead = person('u-lead', ['project:read', 'approval:decide']);
    const other = person('u-other', ['project:read', 'approval:decide']);
    const notice = await raiseAs(lead);

    expect(inbox(cfg, lead).map((n) => n.id)).toEqual([notice!.id]);
    expect(inbox(cfg, other)).toEqual([]);
    expect(inbox(cfg, MASTER)).toEqual([]);

    // Dismissed: gone from this inbox only; a stranger's dismissal is refused as not found.
    expect(() => dismiss(cfg, other, notice!.id)).toThrow(/not found/);
    dismiss(cfg, lead, notice!.id);
    expect(inbox(cfg, lead)).toEqual([]);
    expect(stored()[0].dismissedBy).toEqual(['u-lead']);
  });

  it('hides a notice once read access is revoked or the design moved, keeping the newest after the identity filter', async () => {
    const lead = person('u-lead', ['project:read', 'approval:decide']);
    const stateId = hostedLock.identity(cfg, PROJECT);
    const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    const expires = new Date(Date.now() + 3_600_000).toISOString();
    const base = { projectId: PROJECT, kind: 'approval' as const, reason: 'r', recipients: ['u-lead'], raisedBy: 'x', expiresAt: expires, dismissedBy: [] };
    // An older notice of the current identity, and a newer one of an earlier identity.
    fs.writeFileSync(noticesFile(), JSON.stringify([
      { ...base, id: 'current', stateId, at: at(10) },
      { ...base, id: 'stale', stateId: 'sha256+design+policy:' + '0'.repeat(64), at: at(1) },
    ]));
    expect(inbox(cfg, lead).map((n) => n.id)).toEqual(['current']);

    allow(dataDir, 'u-lead', 'project:read', 'project', PROJECT, 'no');
    expect(inbox(cfg, lead)).toEqual([]);
  });

  it('hides a notice whose design moved since', async () => {
    const lead = person('u-lead', ['project:read', 'approval:decide']);
    await raiseAs(lead);
    editDesign('moved');
    expect(inbox(cfg, lead)).toEqual([]);
  });

  it('opens a link for a reader, saying whether the design moved; unknown, expired and unreadable answer not found', async () => {
    const lead = person('u-lead', ['project:read', 'approval:decide']);
    const reader = person('u-reader', ['project:read']);
    const stranger = person('u-stranger', []);
    const notice = await raiseAs(lead);

    expect(openLink(cfg, reader, notice!.id)).toEqual({ projectId: PROJECT, stateId: notice!.stateId, kind: 'approval', reason: notice!.reason, moved: false });
    expect(() => openLink(cfg, stranger, notice!.id)).toThrow(/not found/);
    expect(() => openLink(cfg, reader, 'no-such-token')).toThrow(/not found/);
    expect(() => openLink(cfg, null, notice!.id)).toThrow(/Unauthenticated/);

    editDesign('moved');
    expect(openLink(cfg, reader, notice!.id).moved).toBe(true);

    const expired = stored().map((n) => ({ ...n, expiresAt: new Date(Date.now() - 1000).toISOString() }));
    fs.writeFileSync(noticesFile(), JSON.stringify(expired));
    expect(() => openLink(cfg, reader, notice!.id)).toThrow(/not found/);
  });
});

describe('settle, forget and rename', () => {
  it('settles on the human approval and on the lock, data plane and admin plane', async () => {
    const lead = person('u-lead', ['project:read', 'approval:decide']);
    const n1 = await raiseAs(lead);
    approveDesign(cfg, lead, PROJECT, shownIdentity(cfg, PROJECT));
    expect(stored()).toEqual([]);
    expect(() => openLink(cfg, lead, n1!.id)).toThrow(/not found/);

    editDesign('second');
    await raiseAs(lead);
    expect(stored()).toHaveLength(1);
    lockProject(cfg, lead, PROJECT);
    expect(stored()).toEqual([]);

    editDesign('third');
    await raiseAs(lead);
    expect(stored()).toHaveLength(1);
    admin.lockProject(cfg, lead, PROJECT);
    expect(stored()).toEqual([]);
  });

  it('a settle that fails never fails the approval', async () => {
    const lead = person('u-lead', ['project:read', 'approval:decide']);
    fs.writeFileSync(noticesFile(), '{ not json');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(approveDesign(cfg, lead, PROJECT, shownIdentity(cfg, PROJECT)).verdict).toBe('approved');
    expect(errors.mock.calls.some((c) => String(c[0]).includes('settling the review notices'))).toBe(true);
  });

  it('forgets a destroyed project before removing it; a failure leaves the project in place', async () => {
    const lead = person('u-lead', ['project:read', 'approval:decide', 'project:admin']);
    configureChannels(cfg, MASTER, { webhookUrl: 'https://hooks.example.com/p', webhookSecret: 's3cret', recipients: ['u-lead'] }, PROJECT);
    await raiseAs(lead);
    expect(resolveSecret(`review-webhook:project:${PROJECT}`)).toBe('s3cret');

    fs.writeFileSync(noticesFile(), '{ not json');
    expect(() => admin.destroyProject(cfg, lead, PROJECT)).toThrow();
    expect(existingProjectRoot(dataDir, PROJECT)).not.toBeNull();

    fs.rmSync(noticesFile());
    admin.destroyProject(cfg, lead, PROJECT);
    expect(existingProjectRoot(dataDir, PROJECT)).toBeNull();
    expect(new NoticeChannelStore(dataDir).load().projects[PROJECT]).toBeUndefined();
    expect(resolveSecret(`review-webhook:project:${PROJECT}`)).toBeNull();
  });

  it('forget leaves the secret store alone when the project named no secret', () => {
    const before = fs.existsSync(path.join(dataDir, 'auth', 'secrets.json'));
    forget(dataDir, PROJECT);
    expect(fs.existsSync(path.join(dataDir, 'auth', 'secrets.json'))).toBe(before);
  });

  it('rename carries the notices, the settings and the secret to the new id', async () => {
    const lead = person('u-lead', ['project:read', 'approval:decide']);
    configureChannels(cfg, MASTER, { webhookUrl: 'https://hooks.example.com/p', webhookSecret: 's3cret', recipients: ['u-lead'] }, PROJECT);
    const notice = await raiseAs(lead);

    rename(dataDir, PROJECT, 'kb2');

    expect(stored().map((n) => [n.id, n.projectId])).toEqual([[notice!.id, 'kb2']]);
    const settings = new NoticeChannelStore(dataDir).load();
    expect(settings.projects[PROJECT]).toBeUndefined();
    expect(settings.projects.kb2).toEqual({ recipients: ['u-lead'], webhook: { url: 'https://hooks.example.com/p', secretKey: 'review-webhook:project:kb2' } });
    expect(resolveSecret('review-webhook:project:kb2')).toBe('s3cret');
    expect(resolveSecret(`review-webhook:project:${PROJECT}`)).toBeNull();
  });

  it('rename moves no secret when none is stored', () => {
    rename(dataDir, PROJECT, 'kb2');
    expect(fs.existsSync(path.join(dataDir, 'auth', 'secrets.json'))).toBe(false);
  });
});

describe('channels and configureChannels', () => {
  it('needs instance-scope project:admin for the instance and any webhook, project:admin for recipients', () => {
    const owner = person('u-owner', ['project:read', 'project:admin']);
    const reader = person('u-reader', ['project:read']);

    expect(() => channels(cfg, owner)).toThrow(ForbiddenError);
    expect(() => configureChannels(cfg, owner, { publicUrl: 'https://w.example.com' })).toThrow(ForbiddenError);
    expect(() => configureChannels(cfg, owner, { webhookUrl: 'https://hooks.example.com/x' }, PROJECT)).toThrow(ForbiddenError);
    expect(() => channels(cfg, reader, PROJECT)).toThrow(ForbiddenError);
    expect(() => configureChannels(cfg, reader, { recipients: ['u-reader'] }, PROJECT)).toThrow(ForbiddenError);

    const view = configureChannels(cfg, owner, { recipients: ['u-reader'] }, PROJECT);
    expect(view).toMatchObject({ recipients: ['u-reader'], webhookSigned: false, inheritsWebhook: false, webhookSecretMissing: false });
    expect(queryAuditEvents(dataDir, { action: 'review.notice.channels_changed' })[0]).toMatchObject({ level: 'security' });
  });

  it('refuses an unknown project as not found, writing nothing', () => {
    expect(() => channels(cfg, MASTER, 'nope')).toThrow(/not found/);
    expect(() => configureChannels(cfg, MASTER, { webhookUrl: 'https://h.example.com/x', webhookSecret: 's' }, 'nope')).toThrow(/not found/);
    expect(resolveSecret('review-webhook:project:nope')).toBeNull();
    expect(fs.existsSync(path.join(dataDir, 'review-notice-channels.json'))).toBe(false);
  });

  it('refuses bad URLs, misplaced fields, unknown recipients and a secret without a webhook', () => {
    person('u-reader', ['project:read']);
    person('u-blind', []);
    expect(() => configureChannels(cfg, MASTER, { webhookUrl: 'ftp://x' })).toThrow(/http or https/);
    expect(() => configureChannels(cfg, MASTER, { publicUrl: 'https://x' }, PROJECT)).toThrow(/instance setting/);
    expect(() => configureChannels(cfg, MASTER, { recipients: ['u-reader'] })).toThrow(/project setting/);
    expect(() => configureChannels(cfg, MASTER, { recipients: ['u-blind', 'u-none'] }, PROJECT)).toThrow(/u-blind, u-none/);
    expect(() => configureChannels(cfg, MASTER, { webhookSecret: 's' })).toThrow(/needs a webhook/);
  });

  it('keeps the secret write-only, shows the webhook by scheme and host, and says when its secret is missing', () => {
    const owner = person('u-owner', ['project:read', 'project:admin']);
    const view = configureChannels(cfg, MASTER, { publicUrl: 'https://w.example.com/', webhookUrl: 'https://hooks.example.com/T0/B1/secretpath?x=1', webhookSecret: 'k' });
    expect(view).toEqual({ publicUrl: 'https://w.example.com', webhookUrl: 'https://hooks.example.com', webhookSigned: true, inheritsWebhook: false, webhookSecretMissing: false });
    expect(JSON.stringify(view)).not.toContain('secretpath');
    expect(fs.readFileSync(path.join(dataDir, 'review-notice-channels.json'), 'utf8')).not.toContain('"k"');
    expect(resolveSecret('review-webhook:instance')).toBe('k');

    // The project inherits the instance webhook; its owner never sees it, but sees the missing secret.
    expect(channels(cfg, owner, PROJECT)).toEqual({ webhookSigned: false, inheritsWebhook: true, webhookSecretMissing: false });
    setSecret('review-webhook:instance', '');
    expect(channels(cfg, MASTER)).toMatchObject({ webhookSigned: false, webhookSecretMissing: true });
    expect(channels(cfg, owner, PROJECT)).toMatchObject({ inheritsWebhook: true, webhookSecretMissing: true });

    // Turning signing off clears the warning; removing the webhook empties its secret.
    expect(configureChannels(cfg, MASTER, { webhookSecret: '' })).toMatchObject({ webhookSigned: false, webhookSecretMissing: false });
    configureChannels(cfg, MASTER, { webhookSecret: 'again' });
    expect(configureChannels(cfg, MASTER, { webhookUrl: '' }).webhookUrl).toBeUndefined();
    expect(resolveSecret('review-webhook:instance')).toBeNull();
  });
});

describe('deliver', () => {
  const notice = (): ReviewNotice => ({
    id: 'nid', projectId: PROJECT, stateId: 'sha256+design+policy:' + 'a'.repeat(64), kind: 'approval', reason: 'r',
    recipients: ['u-lead'], raisedBy: 'x', at: new Date().toISOString(), expiresAt: new Date(Date.now() + 1e6).toISOString(), dismissedBy: [],
  });

  it('posts signed JSON to the project webhook over the instance one, with delivery and timestamp headers', async () => {
    person('u-lead', ['project:read']);
    setSecret('review-webhook:project:kb', 'topsecret');
    deliver(cfg, notice(), {
      publicUrl: 'https://w.example.com',
      webhook: { url: 'https://instance.example.com/h' },
      projects: { [PROJECT]: { webhook: { url: 'https://project.example.com/h', secretKey: 'review-webhook:project:kb' } } },
    });
    expect(requestMock).toHaveBeenCalledTimes(1);
    const [url, init] = requestMock.mock.calls[0];
    expect(url).toBe('https://project.example.com/h');
    const headers = init!.headers as Record<string, string>;
    const body = String(init!.body);
    expect(headers['X-Wairon-Delivery']).toBe('nid');
    const expected = crypto.createHmac('sha256', 'topsecret').update(`${headers['X-Wairon-Timestamp']}.${body}`).digest('hex');
    expect(headers['X-Wairon-Signature']).toBe(`sha256=${expected}`);
    expect(JSON.parse(body)).toMatchObject({
      event: 'review.waiting', delivery: 'nid', projectId: PROJECT, link: 'https://w.example.com/r/nid',
      recipients: [{ id: 'u-lead', name: 'Name u-lead' }],
    });
    expect(init!.signal).toBeDefined();
  });

  it('refuses and audits a delivery whose named secret is missing, and audits a failed post', async () => {
    deliver(cfg, notice(), { webhook: { url: 'https://instance.example.com/h', secretKey: 'review-webhook:instance' }, projects: {} });
    expect(requestMock).not.toHaveBeenCalled();
    const [refused] = queryAuditEvents(dataDir, { action: 'review.notice.webhook_unsigned' });
    expect(JSON.parse(refused.metadata!)).toEqual({ notice: 'nid', webhook: 'https://instance.example.com' });

    requestMock.mockResolvedValueOnce(new Response('', { status: 500 }));
    deliver(cfg, notice(), { webhook: { url: 'https://instance.example.com/h' }, projects: {} });
    await vi.waitFor(() => expect(queryAuditEvents(dataDir, { action: 'review.notice.webhook_failed' })).toHaveLength(1));
    // Nothing to post without a webhook.
    deliver(cfg, notice(), { projects: {} });
    expect(requestMock).toHaveBeenCalledTimes(1);
  });
});

describe('the hosted wait', () => {
  it('answers at once when the series stopped on changes, raising the stopped notice', async () => {
    configureProject(cfg, MASTER, PROJECT, { agentReview: true, reviewRounds: 1 });
    const lead = person('u-lead', ['project:read', 'project:write', 'approval:decide']);
    recordAgentReview(cfg, lead, PROJECT, report([{ ref: 'kb/x', text: 'Fix it.', origin: 'new', severity: 'error' }]), 'reviewer', 's-1');

    const started = Date.now();
    const answer = await readiness(cfg, lead, PROJECT, undefined, 30);

    expect(Date.now() - started).toBeLessThan(5000);
    expect(answer.series?.stopped).toBeDefined();
    expect(stored().map((n) => n.kind)).toEqual(['stopped']);
    expect(stored()[0].via).toBe('agent token k-u-lead');
  }, 15_000);

  it('raises no notice for a single read', async () => {
    const lead = person('u-lead', ['project:read', 'approval:decide']);
    await readiness(cfg, lead, PROJECT);
    expect(stored()).toEqual([]);
  });

  it('keeps a call\'s notice open while raise answers none, and raises it once the human holds the next step', async () => {
    configureProject(cfg, MASTER, PROJECT, { agentReview: true });
    const lead = person('u-lead', ['project:read', 'project:write', 'approval:decide']);
    setTimeout(() => { recordAgentReview(cfg, lead, PROJECT, report(), 'reviewer', 's-1'); }, 700);

    const answer = await readiness(cfg, lead, PROJECT, undefined, 2);

    expect(answer.ready).toBe(false);
    expect(stored().map((n) => n.kind)).toEqual(['approval']);
  }, 15_000);

  it('a failing notice costs one diagnostic per call and never fails the wait', async () => {
    const lead = person('u-lead', ['project:read', 'approval:decide']);
    fs.writeFileSync(noticesFile(), '{ not json');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const answer = await readiness(cfg, lead, PROJECT, undefined, 2);

    expect(answer.ready).toBe(false);
    expect(errors.mock.calls.filter((c) => String(c[0]).includes('raising the review notice'))).toHaveLength(1);
  }, 15_000);
});

describe('web routes', () => {
  let server: http.Server;
  let port: number;

  beforeEach(async () => {
    fs.writeFileSync(path.join(dataDir, 'exposure-policy.json'), JSON.stringify({ webUiEnabled: true, requireTls: false }));
    server = http.createServer((req, res) => routeData(cfg, req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function call(method: string, p: string, cookie: string, body?: unknown, csrf = true): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, method, path: p,
        headers: { cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(csrf ? { 'x-wairon-web': '1' } : {}) },
      }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      });
      req.on('error', reject);
      if (body !== undefined) req.write(JSON.stringify(body));
      req.end();
    });
  }

  function cookieFor(userId: string): string {
    const s = createWebSession(dataDir, {
      id: '', subject: subjectOf(userId), projects: ['*'], createdAt: '', expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    return `wairon_session=${s.id}`;
  }

  it('serves the inbox, dismisses with the CSRF header only, and opens review links', async () => {
    const lead = person('u-lead', ['project:read', 'approval:decide']);
    const notice = await raiseAs(lead);
    const cookie = cookieFor('u-lead');

    const listed = await call('GET', '/web/inbox', cookie);
    expect(listed.status).toBe(200);
    expect(JSON.parse(listed.body).notices.map((n: ReviewNotice) => n.id)).toEqual([notice!.id]);

    const link = await call('GET', `/web/review-links/${notice!.id}`, cookie);
    expect(JSON.parse(link.body)).toMatchObject({ projectId: PROJECT, moved: false });
    expect((await call('GET', '/web/review-links/unknown', cookie)).status).toBe(404);

    const bare = await call('POST', '/web/inbox/dismiss', cookie, { noticeId: notice!.id }, false);
    expect(bare.status).toBe(403);
    expect(JSON.parse(bare.body)).toEqual({ error: 'missing X-Wairon-Web header' });
    expect((await call('POST', '/web/inbox/dismiss', cookie, { noticeId: notice!.id })).status).toBe(200);
    expect(JSON.parse((await call('GET', '/web/inbox', cookie)).body).notices).toEqual([]);
  });

  it('reads and changes the notice settings, refusing the forbidden and a write without the CSRF header', async () => {
    person('u-owner', ['project:read', 'project:admin']);
    const cookie = cookieFor('u-owner');

    expect((await call('GET', '/web/review-notice-channels', cookie)).status).toBe(403);
    expect((await call('GET', `/web/review-notice-channels?projectId=${PROJECT}`, cookie)).status).toBe(200);
    const bare = await call('POST', '/web/review-notice-channels', cookie, { projectId: PROJECT, change: { recipients: ['u-owner'] } }, false);
    expect(bare.status).toBe(403);
    const set = await call('POST', '/web/review-notice-channels', cookie, { projectId: PROJECT, change: { recipients: ['u-owner'] } });
    expect(set.status).toBe(200);
    expect(JSON.parse(set.body).recipients).toEqual(['u-owner']);
    expect((await call('POST', '/web/review-notice-channels', cookie, { projectId: PROJECT, change: { webhookUrl: 'https://h.example.com/x' } })).status).toBe(403);
    expect((await call('POST', '/web/review-notice-channels', cookie, { projectId: PROJECT, change: { recipients: 'u-owner' } })).status).toBe(400);
  });
});

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ApprovalPolicyStore,
  configureInstance,
  configureProject,
  enforcedFieldsSet,
  getInstance,
  resolveApprovalSettings,
  settings,
  settingsFor,
} from '../../src/server/approval-policy.js';
import { queryAuditEvents } from '../../src/server/audit.js';
import { ForbiddenError, UnauthenticatedError } from '../../src/server/errors.js';
import { allow, createPlacedProject, mintUserToken } from './helpers.js';
import type { HostConfig } from '../../src/server/types.js';

// ---------------------------------------------------------------------------
// approval_policy_store + approval_policy_orchestrator (sdd_host): the hosted
// approval settings. Levels: the project's override, the instance default
// (enforced or not), then the built-in default (a human approves, no agent
// review). No machine and no per-person level.
// ---------------------------------------------------------------------------

const MASTER = 'master-credential-secret-value';

let dataDir: string;
let cfg: HostConfig;
const savedEnv = { ...process.env };

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-approval-policy-'));
  process.env.WAIRON_ADMIN_TOKEN = MASTER;
  cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
});

afterEach(() => {
  process.env = { ...savedEnv };
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* windows file locks */ }
});

const policyFile = (): string => path.join(dataDir, 'approval-policy.json');

describe('the resolution of the settings in force', () => {
  it('is the built-in default with no policy: a human approves, no agent review', () => {
    expect(resolveApprovalSettings('p', null)).toEqual({ approver: 'human', approverFrom: 'default', agentReview: false, agentReviewFrom: 'default', reviewGate: 'error', reviewGateFrom: 'default', reviewRounds: 5, reviewRoundsFrom: 'default' });
    expect(settings(cfg, 'p')).toEqual({ approver: 'human', approverFrom: 'default', agentReview: false, agentReviewFrom: 'default', reviewGate: 'error', reviewGateFrom: 'default', reviewRounds: 5, reviewRoundsFrom: 'default' });
  });

  it('takes the project override over a plain instance default, and the instance default over the built-in one, per field', () => {
    const policy = { instance: { approver: 'agent' as const, agentReview: true }, projects: { p: { agentReview: false } } };
    expect(resolveApprovalSettings('p', policy)).toEqual({ approver: 'agent', approverFrom: 'instance', agentReview: false, agentReviewFrom: 'project', reviewGate: 'error', reviewGateFrom: 'default', reviewRounds: 5, reviewRoundsFrom: 'default' });
    expect(resolveApprovalSettings('other', policy)).toEqual({ approver: 'agent', approverFrom: 'instance', agentReview: true, agentReviewFrom: 'instance', reviewGate: 'error', reviewGateFrom: 'default', reviewRounds: 5, reviewRoundsFrom: 'default' });
  });

  it('takes an enforced instance default over the project override, only for the fields it states', () => {
    const policy = { instance: { approver: 'human' as const, enforced: true }, projects: { p: { approver: 'agent' as const, agentReview: true } } };
    expect(resolveApprovalSettings('p', policy)).toEqual({ approver: 'human', approverFrom: 'instance', agentReview: true, agentReviewFrom: 'project', reviewGate: 'error', reviewGateFrom: 'default', reviewRounds: 5, reviewRoundsFrom: 'default' });
  });

  it('names the fields a change sets that an enforced default states, and none for an unenforced one', () => {
    expect(enforcedFieldsSet({ approver: 'agent', agentReview: true }, { approver: 'human', enforced: true })).toEqual(['approver']);
    expect(enforcedFieldsSet({ agentReview: true }, { approver: 'human', enforced: true })).toEqual([]);
    expect(enforcedFieldsSet({ approver: 'agent' }, { approver: 'human' })).toEqual([]);
    expect(enforcedFieldsSet({ approver: 'agent' })).toEqual([]);
  });
});

describe('the store', () => {
  it('reads none for a missing file, and fresh on every read', () => {
    const store = new ApprovalPolicyStore(dataDir);
    expect(store.load()).toBeNull();
    fs.writeFileSync(policyFile(), JSON.stringify({ projects: { p: { agentReview: true } } }));
    expect(store.load()).toEqual({ projects: { p: { agentReview: true } } });
    fs.writeFileSync(policyFile(), JSON.stringify({ projects: {} }));
    expect(store.load()).toEqual({ projects: {} });
  });

  it('fails with a storage error naming the file for malformed or structurally invalid content, never dropping the policy', () => {
    fs.writeFileSync(policyFile(), '{ not json');
    expect(() => new ApprovalPolicyStore(dataDir).load()).toThrow(/Malformed approval policy at .*approval-policy\.json/);
    fs.writeFileSync(policyFile(), JSON.stringify({ instance: { approver: 'robot' }, projects: {} }));
    expect(() => new ApprovalPolicyStore(dataDir).load()).toThrow(/approver must be/);
    expect(() => settings(cfg, 'p')).toThrow(/approver must be/);
  });

  it('writes nothing when the change throws, and nothing when it keeps the policy it was given', () => {
    const store = new ApprovalPolicyStore(dataDir);
    expect(() => store.update(() => { throw new Error('refused'); })).toThrow('refused');
    expect(fs.existsSync(policyFile())).toBe(false);
    store.update(() => ({ projects: { p: { approver: 'agent' } } }));
    const before = fs.readFileSync(policyFile(), 'utf8');
    store.update((policy) => policy!);
    expect(fs.readFileSync(policyFile(), 'utf8')).toBe(before);
    // A malformed file refuses the change and is left as it was.
    fs.writeFileSync(policyFile(), '{ nope');
    expect(() => store.update(() => ({ projects: {} }))).toThrow(/not valid JSON|Nothing was written/);
    expect(fs.readFileSync(policyFile(), 'utf8')).toBe('{ nope');
  });
});

describe('a project override', () => {
  it('needs project:admin over the project (a reader and an unauthenticated caller are refused)', () => {
    createPlacedProject(cfg, MASTER, 'kb');
    const reader = mintUserToken(dataDir, { id: 'k-reader', userId: 'u-reader', projects: ['*'] });
    allow(dataDir, 'u-reader', 'project:read', 'project', 'kb');
    expect(() => configureProject(cfg, reader, 'kb', { agentReview: true })).toThrow(ForbiddenError);
    expect(() => configureProject(cfg, null, 'kb', { agentReview: true })).toThrow(UnauthenticatedError);
    expect(fs.existsSync(policyFile())).toBe(false);
  });

  it('merges the fields it states, answers the settings now in force and audits at security level', () => {
    createPlacedProject(cfg, MASTER, 'kb');
    const admin = mintUserToken(dataDir, { id: 'k-admin', userId: 'u-admin', projects: ['*'] });
    allow(dataDir, 'u-admin', 'project:admin', 'project', 'kb');

    expect(configureProject(cfg, admin, 'kb', { agentReview: true })).toMatchObject({ agentReview: true, agentReviewFrom: 'project', approver: 'human', approverFrom: 'default' });
    expect(configureProject(cfg, admin, 'kb', { approver: 'agent' })).toMatchObject({ agentReview: true, approver: 'agent', approverFrom: 'project' });
    const [event] = queryAuditEvents(dataDir, { action: 'approval.settings.changed' });
    expect(event).toMatchObject({ level: 'security', projectId: 'kb' });
    expect(JSON.parse(event.metadata!)).toEqual({ fields: ['approver'], reset: false });
  });

  it('refuses notify, writing nothing: a hosted server shows no desktop notification', () => {
    createPlacedProject(cfg, MASTER, 'kb');
    const admin = mintUserToken(dataDir, { id: 'k-admin', userId: 'u-admin', projects: ['*'] });
    allow(dataDir, 'u-admin', 'project:admin', 'project', 'kb');
    expect(() => configureProject(cfg, admin, 'kb', { agentReview: true, notify: false })).toThrow(/notify is a local setting/);
    expect(new ApprovalPolicyStore(dataDir).load()?.projects?.kb).toBeUndefined();
    expect(configureProject(cfg, admin, 'kb', { agentReview: true })).not.toHaveProperty('notify');
  });

  it('drops the override first with reset, so a field the change leaves out falls back, and prunes an empty override', () => {
    createPlacedProject(cfg, MASTER, 'kb');
    configureInstance(cfg, MASTER, { agentReview: true });
    const admin = mintUserToken(dataDir, { id: 'k-admin', userId: 'u-admin', projects: ['*'] });
    allow(dataDir, 'u-admin', 'project:admin', 'project', 'kb');

    configureProject(cfg, admin, 'kb', { agentReview: false, approver: 'agent' });
    expect(configureProject(cfg, admin, 'kb', { approver: 'human' }, true)).toMatchObject({ approver: 'human', approverFrom: 'project', agentReview: true, agentReviewFrom: 'instance' });
    expect(configureProject(cfg, admin, 'kb', {}, true)).toMatchObject({ approverFrom: 'default', agentReviewFrom: 'instance' });
    expect(new ApprovalPolicyStore(dataDir).load()!.projects).toEqual({});
  });

  it('is refused naming the field an enforced instance default states, and writes nothing', () => {
    createPlacedProject(cfg, MASTER, 'kb');
    const admin = mintUserToken(dataDir, { id: 'k-admin', userId: 'u-admin', projects: ['*'] });
    allow(dataDir, 'u-admin', 'project:admin', 'project', 'kb');
    configureInstance(cfg, MASTER, { approver: 'human', enforced: true });
    const before = fs.readFileSync(policyFile(), 'utf8');

    expect(() => configureProject(cfg, admin, 'kb', { approver: 'agent' })).toThrow(/enforced for approver/);
    expect(fs.readFileSync(policyFile(), 'utf8')).toBe(before);
    // A field the default does not state stays the project's to set.
    expect(configureProject(cfg, admin, 'kb', { agentReview: true })).toMatchObject({ agentReview: true, agentReviewFrom: 'project', approverFrom: 'instance' });
  });
});

describe('the settings a caller reads', () => {
  it('settingsFor needs project:read over the project', () => {
    createPlacedProject(cfg, MASTER, 'kb');
    const reader = mintUserToken(dataDir, { id: 'k-reader', userId: 'u-reader', projects: ['*'] });
    const stranger = mintUserToken(dataDir, { id: 'k-stranger', userId: 'u-stranger', projects: ['*'] });
    allow(dataDir, 'u-reader', 'project:read', 'project', 'kb');
    expect(settingsFor(cfg, reader, 'kb')).toMatchObject({ approver: 'human', approverFrom: 'default' });
    expect(() => settingsFor(cfg, stranger, 'kb')).toThrow(ForbiddenError);
  });
});

describe('the instance default', () => {
  it('is read and changed only at instance level project:admin (as the exposure policy)', () => {
    createPlacedProject(cfg, MASTER, 'kb');
    const projectAdmin = mintUserToken(dataDir, { id: 'k-padmin', userId: 'u-padmin', projects: ['*'] });
    allow(dataDir, 'u-padmin', 'project:admin', 'project', 'kb');
    expect(() => getInstance(cfg, projectAdmin)).toThrow(ForbiddenError);
    expect(() => configureInstance(cfg, projectAdmin, { agentReview: true })).toThrow(ForbiddenError);
    expect(fs.existsSync(policyFile())).toBe(false);

    const instanceAdmin = mintUserToken(dataDir, { id: 'k-iadmin', userId: 'u-iadmin', projects: ['*'] });
    allow(dataDir, 'u-iadmin', 'project:admin', 'instance', undefined);
    expect(getInstance(cfg, instanceAdmin)).toEqual({});
    expect(configureInstance(cfg, instanceAdmin, { approver: 'agent', enforced: true })).toEqual({ approver: 'agent', enforced: true });
    expect(getInstance(cfg, instanceAdmin)).toEqual({ approver: 'agent', enforced: true });
  });

  it('keeps a field left out, drops everything with reset, leaves the projects alone and audits', () => {
    createPlacedProject(cfg, MASTER, 'kb');
    const admin = mintUserToken(dataDir, { id: 'k-padmin', userId: 'u-padmin', projects: ['*'] });
    allow(dataDir, 'u-padmin', 'project:admin', 'project', 'kb');
    configureProject(cfg, admin, 'kb', { agentReview: true });

    configureInstance(cfg, MASTER, { approver: 'agent' });
    expect(configureInstance(cfg, MASTER, { enforced: true })).toEqual({ approver: 'agent', enforced: true });
    expect(configureInstance(cfg, MASTER, { agentReview: true }, true)).toEqual({ agentReview: true });
    expect(new ApprovalPolicyStore(dataDir).load()!.projects).toEqual({ kb: { agentReview: true } });
    expect(configureInstance(cfg, MASTER, {}, true)).toEqual({});
    expect(new ApprovalPolicyStore(dataDir).load()!.instance).toBeUndefined();

    const events = queryAuditEvents(dataDir, { action: 'approval.default.changed' });
    expect(events).toHaveLength(4);
    expect(events[0].level).toBe('security');
  });

  it('takes effect for the next read at once: an enforced default changes the settings of every project', () => {
    createPlacedProject(cfg, MASTER, 'kb');
    expect(settings(cfg, 'kb').approver).toBe('human');
    configureInstance(cfg, MASTER, { approver: 'agent', enforced: true });
    expect(settings(cfg, 'kb')).toMatchObject({ approver: 'agent', approverFrom: 'instance' });
  });
});

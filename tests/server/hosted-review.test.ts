import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  approveDesign,
  lockProject,
  readiness,
  recordAgentReview,
  reviewProject,
} from '../../src/server/projectlifecycle.js';
import { configureInstance, configureProject } from '../../src/server/approval-policy.js';
import { queryAuditEvents } from '../../src/server/audit.js';
import { ForbiddenError } from '../../src/server/errors.js';
import { existingProjectRoot } from '../../src/server/projects.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { allow, createPlacedProject, mintUserToken, seedSubsystem } from './helpers.js';
import type { HostConfig } from '../../src/server/types.js';

// ---------------------------------------------------------------------------
// The hosted review (sdd_host): what the reviewing human is shown, the human's
// Approve, an agent reviewer's verdict, and whether the lock may run, all under
// the approval settings hosted for the project, and all bound to the approval
// identity of the design as it stands.
// ---------------------------------------------------------------------------

const MASTER = 'master-credential-secret-value';

/** An accounted report: one claim checked with its evidence, optionally open findings. */
const report = (findings: { ref: string; text: string; origin: 'new' | 'recurrence'; ruling?: string }[] = []) => ({
  findings,
  checked: [{ ref: 'kb/x', claim: 'x holds', evidence: 'src/x.ts:1' }],
  unchecked: [],
});
const PROJECT = 'kb';

let dataDir: string;
let cfg: HostConfig;
const savedEnv = { ...process.env };

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-hosted-review-'));
  process.env.WAIRON_ADMIN_TOKEN = MASTER;
  cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
  createPlacedProject(cfg, MASTER, PROJECT);
});

afterEach(() => {
  process.env = { ...savedEnv };
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* windows file locks */ }
});

/** A bearer token for `userId` over everything, holding the capabilities given on the project. */
function person(userId: string, capabilities: Parameters<typeof allow>[2][]): string {
  for (const capability of capabilities) allow(dataDir, userId, capability, 'project', PROJECT);
  return mintUserToken(dataDir, { id: `k-${userId}`, userId, projects: ['*'] });
}

/** An edit of the design: a new subsystem moves the approval identity. */
function editDesign(name: string): void {
  seedSubsystem(existingProjectRoot(dataDir, PROJECT)!, name);
  invalidateSpecCache();
}

describe('reviewProject', () => {
  it('shows the settings in force and the readiness of the design as it stands, naming no member', () => {
    const reader = person('u-reader', ['project:read']);

    const state = reviewProject(cfg, reader, PROJECT);

    expect(state.member).toBeNull();
    expect(state.readiness).toMatchObject({
      ready: false,
      settings: { approver: 'human', approverFrom: 'default', agentReview: false, agentReviewFrom: 'default' },
      approval: null,
      agentReview: null,
    });
    expect(state.readiness.missing[0]).toContain('No human has approved');
    expect(state.changedComponents).toEqual([]);
    // Nothing locked yet: no baseline to measure the change against.
    expect(state.changed).toEqual({ since: null, baseline: null, diff: null, fields: null, approvedWith: null });
  });

  it('needs project:read over the project', () => {
    const stranger = person('u-stranger', []);
    expect(() => reviewProject(cfg, stranger, PROJECT)).toThrow(ForbiddenError);
    expect(() => reviewProject(cfg, null, PROJECT)).toThrow(/Unauthenticated/);
  });

  it('reads the settings the instance hosts: an enforced default shows at the instance level', () => {
    configureInstance(cfg, MASTER, { approver: 'agent', enforced: true });
    const reader = person('u-reader', ['project:read']);
    expect(reviewProject(cfg, reader, PROJECT).readiness.settings).toMatchObject({ approver: 'agent', approverFrom: 'instance' });
  });

  it('shows what changed since the approval, and marks the design ready only for the approved identity', () => {
    const decider = person('u-decider', ['project:read', 'approval:decide']);
    approveDesign(cfg, decider, PROJECT);
    expect(reviewProject(cfg, decider, PROJECT).readiness.ready).toBe(true);

    editDesign('late-sub');

    const after = reviewProject(cfg, decider, PROJECT);
    expect(after.readiness.ready).toBe(false);
    expect(after.readiness.missing[0]).toContain("moved since the human's approval");
    expect(after.changed.baseline).toBe('approval');
    expect(after.changed.diff?.added.some((p) => p.includes('late-sub'))).toBe(true);
  });
});

describe('approveDesign', () => {
  it('needs approval:decide over the project, never project:write', () => {
    const writer = person('u-writer', ['project:read', 'project:write']);
    expect(() => approveDesign(cfg, writer, PROJECT)).toThrow(/approval:decide over the project/);
    const lead = person('u-lead', ['approval:decide']);
    expect(approveDesign(cfg, lead, PROJECT).by).toBe('human');
  });

  it('records the caller as the reviewer, source hosted, bound to the identity as it stands, and audits at security level', () => {
    const decider = person('u-decider', ['approval:decide']);

    const review = approveDesign(cfg, decider, PROJECT);

    expect(review).toMatchObject({ by: 'human', verdict: 'approved', reviewer: { id: 'u-decider', source: 'hosted' } });
    expect(review.stateId).toMatch(/^sha256\+design\+policy:[0-9a-f]{64}$/);
    const [event] = queryAuditEvents(dataDir, { action: 'design.approved' });
    expect(event).toMatchObject({ level: 'security', projectId: PROJECT, target: PROJECT });
  });

  it('is the instance master credential for the bootstrap administrator', () => {
    expect(approveDesign(cfg, MASTER, PROJECT).reviewer.source).toBe('hosted');
  });
});

describe('recordAgentReview', () => {
  it('is refused with AGENT_REVIEW_NOT_ENABLED while the settings ask for no agent review', () => {
    const writer = person('u-writer', ['project:write']);
    expect(() => recordAgentReview(cfg, writer, PROJECT, 'approved', report(), 'reviewer-agent', 's-1')).toThrow(/AGENT_REVIEW_NOT_ENABLED/);
  });

  it('needs project:write, records verdict, findings, label and session, and audits', () => {
    configureProject(cfg, MASTER, PROJECT, { agentReview: true });
    const reader = person('u-reader', ['project:read']);
    const writer = person('u-writer', ['project:read', 'project:write']);
    expect(() => recordAgentReview(cfg, reader, PROJECT, 'approved', report(), 'agent', 's')).toThrow(ForbiddenError);
    expect(() => recordAgentReview(cfg, writer, PROJECT, 'maybe' as never, report(), 'agent', 's')).toThrow(/verdict must be/);
    expect(() => recordAgentReview(cfg, writer, PROJECT, 'changes', report(), 'agent', 's')).toThrow(/REVIEW_FINDINGS_MISSING/);
    expect(() => recordAgentReview(cfg, writer, PROJECT, 'approved', { findings: [], checked: [], unchecked: [] }, 'agent', 's')).toThrow(/REVIEW_UNACCOUNTED/);

    const found = [{ ref: 'kb/x', text: 'A finding.', origin: 'new' as const }];
    const review = recordAgentReview(cfg, writer, PROJECT, 'changes', report(found), 'reviewer-agent', 's-9');

    expect(review).toMatchObject({ by: 'agent', verdict: 'changes', report: { findings: found }, session: 's-9', reviewer: { id: 'reviewer-agent', source: 'agent' } });
    const [event] = queryAuditEvents(dataDir, { action: 'design.reviewed' });
    expect(event).toMatchObject({ level: 'security', projectId: PROJECT });
    expect(JSON.parse(event.metadata!)).toMatchObject({ verdict: 'changes', reviewer: 'reviewer-agent' });
  });

  it('defaults the session to the caller token when none is given', () => {
    configureProject(cfg, MASTER, PROJECT, { agentReview: true });
    const writer = person('u-writer', ['project:write']);
    expect(recordAgentReview(cfg, writer, PROJECT, 'approved', report(), 'agent', '').session).toBe('k-u-writer');
  });
});

describe('readiness', () => {
  it('answers one read without a timeout, naming what is missing', async () => {
    const reader = person('u-reader', ['project:read']);
    const started = Date.now();
    const answer = await readiness(cfg, reader, PROJECT);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(answer.ready).toBe(false);
    expect(answer.missing).toHaveLength(1);
  });

  it('needs project:read over the project', async () => {
    const stranger = person('u-stranger', []);
    await expect(readiness(cfg, stranger, PROJECT)).rejects.toThrow(ForbiddenError);
  });

  it('waits up to the timeout and returns as soon as the design is approved', async () => {
    const decider = person('u-decider', ['project:read', 'approval:decide']);
    setTimeout(() => { approveDesign(cfg, decider, PROJECT); }, 700);

    const started = Date.now();
    const answer = await readiness(cfg, decider, PROJECT, undefined, 15);

    expect(answer.ready).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);

  it('returns the latest readiness, still naming what is missing, when the timeout elapses first', async () => {
    const reader = person('u-reader', ['project:read']);
    const started = Date.now();
    const answer = await readiness(cfg, reader, PROJECT, undefined, 1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(answer.ready).toBe(false);
  }, 10_000);
});

describe('a lock under settings that ask for an agent review', () => {
  it('needs the approving agent review as well as the human approval, each for the identity as it stands', async () => {
    configureProject(cfg, MASTER, PROJECT, { agentReview: true });
    const decider = person('u-decider', ['project:read', 'project:write', 'approval:decide']);
    const reviewer = person('u-reviewer', ['project:read', 'project:write']);

    approveDesign(cfg, decider, PROJECT);
    expect(() => lockProject(cfg, decider, PROJECT, '')).toThrow(/No agent has reviewed this design/);

    recordAgentReview(cfg, reviewer, PROJECT, 'changes', report([{ ref: 'kb/x', text: 'Fix it.', origin: 'new' }]), 'reviewer-agent', 's-1');
    expect(() => lockProject(cfg, decider, PROJECT, '')).toThrow(/asked for changes.*Fix it\./s);

    recordAgentReview(cfg, reviewer, PROJECT, 'approved', report(), 'reviewer-agent', 's-2');
    expect((await readiness(cfg, decider, PROJECT)).ready).toBe(true);
    const outcome = lockProject(cfg, decider, PROJECT, '');
    expect(outcome.status).toBe('completed');
    expect(outcome.lock?.lockedBy).toMatchObject({ id: 'u-decider', source: 'hosted' });
  });

  it('a decider locking with no agent approves as it locks: no review, human or agent, is required', () => {
    configureProject(cfg, MASTER, PROJECT, { agentReview: true });
    const decider = person('u-decider', ['project:read', 'project:write', 'approval:decide']);
    const outcome = lockProject(cfg, decider, PROJECT);
    expect(outcome.status).toBe('completed');
    expect(outcome.lock?.lockedBy).toMatchObject({ id: 'u-decider', source: 'hosted' });
  });

  it('a review of an older design counts for nothing once the design moved', () => {
    configureProject(cfg, MASTER, PROJECT, { agentReview: true });
    const decider = person('u-decider', ['project:read', 'project:write', 'approval:decide']);
    approveDesign(cfg, decider, PROJECT);
    recordAgentReview(cfg, decider, PROJECT, 'approved', report(), 'reviewer-agent', 's-1');
    editDesign('moved-sub');

    expect(() => lockProject(cfg, decider, PROJECT, '')).toThrow(/not approved for the lock/);
  });
});

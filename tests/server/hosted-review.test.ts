import { identity as shownIdentity } from '../../src/server/hosted-lock.js';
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
  ruleFindings,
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

type Severity = 'note' | 'warning' | 'error' | 'critical';
/** An accounted report: one claim checked with its evidence, optionally open findings. */
const report = (findings: { ref: string; text: string; origin: 'new' | 'recurrence'; severity: Severity }[] = []) => ({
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
  // A design below the L0, so the lock has something to approve.
  seedSubsystem(existingProjectRoot(dataDir, PROJECT)!, 'core');
  invalidateSpecCache();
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
    approveDesign(cfg, decider, PROJECT, shownIdentity(cfg, PROJECT));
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
    expect(() => approveDesign(cfg, writer, PROJECT, shownIdentity(cfg, PROJECT))).toThrow(/approval:decide over the project/);
    const lead = person('u-lead', ['approval:decide']);
    expect(approveDesign(cfg, lead, PROJECT, shownIdentity(cfg, PROJECT)).by).toBe('human');
  });

  it('records the caller as the reviewer, source hosted, bound to the identity as it stands, and audits at security level', () => {
    const decider = person('u-decider', ['approval:decide']);

    const review = approveDesign(cfg, decider, PROJECT, shownIdentity(cfg, PROJECT));

    expect(review).toMatchObject({ by: 'human', verdict: 'approved', reviewer: { id: 'u-decider', source: 'hosted' } });
    expect(review.stateId).toMatch(/^sha256\+design\+policy:[0-9a-f]{64}$/);
    const [event] = queryAuditEvents(dataDir, { action: 'design.approved' });
    expect(event).toMatchObject({ level: 'security', projectId: PROJECT, target: PROJECT });
  });

  it('is the instance master credential for the bootstrap administrator', () => {
    expect(approveDesign(cfg, MASTER, PROJECT, shownIdentity(cfg, PROJECT)).reviewer.source).toBe('hosted');
  });
});

describe('recordAgentReview', () => {
  it('is refused with AGENT_REVIEW_NOT_ENABLED while the settings ask for no agent review', () => {
    const writer = person('u-writer', ['project:write']);
    expect(() => recordAgentReview(cfg, writer, PROJECT, report(), 'reviewer-agent', 's-1')).toThrow(/AGENT_REVIEW_NOT_ENABLED/);
  });

  it('needs project:write, records findings, label and session with the verdict derived against the gate, and audits', () => {
    configureProject(cfg, MASTER, PROJECT, { agentReview: true });
    const reader = person('u-reader', ['project:read']);
    const writer = person('u-writer', ['project:read', 'project:write']);
    expect(() => recordAgentReview(cfg, reader, PROJECT, report(), 'agent', 's')).toThrow(ForbiddenError);
    expect(() => recordAgentReview(cfg, writer, PROJECT, { findings: [], checked: [], unchecked: [] }, 'agent', 's')).toThrow(/REVIEW_UNACCOUNTED/);

    const found = [{ ref: 'kb/x', text: 'A finding.', origin: 'new' as const, severity: 'error' as const }];
    const { review, gate } = recordAgentReview(cfg, writer, PROJECT, report(found), 'reviewer-agent', 's-9');
    // Answered with the gate it was judged against.
    expect(gate).toBe('error');

    expect(review).toMatchObject({ by: 'agent', verdict: 'changes', report: { findings: found }, session: 's-9', reviewer: { id: 'reviewer-agent', source: 'agent' } });
    const [event] = queryAuditEvents(dataDir, { action: 'design.reviewed' });
    expect(event).toMatchObject({ level: 'security', projectId: PROJECT });
    expect(JSON.parse(event.metadata!)).toMatchObject({ verdict: 'changes', reviewer: 'reviewer-agent' });
  });

  it('defaults the session to the caller token when none is given', () => {
    configureProject(cfg, MASTER, PROJECT, { agentReview: true });
    const writer = person('u-writer', ['project:write']);
    expect(recordAgentReview(cfg, writer, PROJECT, report(), 'agent', '').review.session).toBe('k-u-writer');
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
    setTimeout(() => { approveDesign(cfg, decider, PROJECT, shownIdentity(cfg, PROJECT)); }, 700);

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

    approveDesign(cfg, decider, PROJECT, shownIdentity(cfg, PROJECT));
    expect(() => lockProject(cfg, decider, PROJECT, '')).toThrow(/No agent has reviewed this design/);

    recordAgentReview(cfg, reviewer, PROJECT, report([{ ref: 'kb/x', text: 'Fix it.', origin: 'new', severity: 'error' }]), 'reviewer-agent', 's-1');
    expect(() => lockProject(cfg, decider, PROJECT, '')).toThrow(/Finding 1 \[R1\.1\] \(error\) kb\/x: Fix it\..*blocks approval \(review gate error\)/s);

    // The second round approves from a delta round: the sweep round is still owed.
    expect(recordAgentReview(cfg, reviewer, PROJECT, report(), 'reviewer-agent', 's-2').review).toMatchObject({ round: 2, kind: 'delta' });
    expect(() => lockProject(cfg, decider, PROJECT, '')).toThrow(/a sweep round is owed/);
    expect(recordAgentReview(cfg, reviewer, PROJECT, report(), 'reviewer-agent', 's-3').review).toMatchObject({ round: 3, kind: 'sweep' });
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
    approveDesign(cfg, decider, PROJECT, shownIdentity(cfg, PROJECT));
    recordAgentReview(cfg, decider, PROJECT, report(), 'reviewer-agent', 's-1');
    editDesign('moved-sub');

    expect(() => lockProject(cfg, decider, PROJECT, '')).toThrow(/not approved for the lock/);
  });
});

describe('the review gate and specDigests', () => {
  it("approveDesign's REVIEW_FINDINGS_OPEN refusal keeps its code and names the review page, never `wairon review ignore`", () => {
    configureProject(cfg, MASTER, PROJECT, { agentReview: true });
    const decider = person('u-decider', ['project:read', 'project:write', 'approval:decide']);
    recordAgentReview(cfg, decider, PROJECT, report([{ ref: 'kb/x', text: 'The store loses writes.', origin: 'new', severity: 'error' }]), 'reviewer-agent', 's-1');
    let refusal: (Error & { code?: string }) | undefined;
    try {
      approveDesign(cfg, decider, PROJECT, shownIdentity(cfg, PROJECT));
    } catch (e) {
      refusal = e as Error & { code?: string };
    }
    expect(refusal?.code).toBe('REVIEW_FINDINGS_OPEN');
    expect(refusal?.message).toMatch(/^REVIEW_FINDINGS_OPEN: /);
    expect(refusal?.message).toContain("ignore them (on the project's review page), then approve.");
    expect(refusal?.message).not.toMatch(/`wairon|dev page/);
  });

  it('approveDesign judges the agent review against the hosted gate: a warning blocks under a gate of warning, not under the default', () => {
    configureProject(cfg, MASTER, PROJECT, { agentReview: true });
    const decider = person('u-decider', ['project:read', 'project:write', 'approval:decide']);
    recordAgentReview(cfg, decider, PROJECT, report([{ ref: 'kb/x', text: 'A wording slip.', origin: 'new', severity: 'warning' }]), 'reviewer-agent', 's-1');
    expect(reviewProject(cfg, decider, PROJECT).readiness.settings).toMatchObject({ reviewGate: 'error', reviewGateFrom: 'default' });

    configureProject(cfg, MASTER, PROJECT, { reviewGate: 'warning' });
    expect(reviewProject(cfg, decider, PROJECT).readiness.settings).toMatchObject({ reviewGate: 'warning', reviewGateFrom: 'project' });
    expect(() => approveDesign(cfg, decider, PROJECT, shownIdentity(cfg, PROJECT))).toThrow(/REVIEW_FINDINGS_OPEN/);

    configureProject(cfg, MASTER, PROJECT, { reviewGate: 'error' });
    expect(approveDesign(cfg, decider, PROJECT, shownIdentity(cfg, PROJECT)).verdict).toBe('approved');
  });

  it('refuses a gate of note for a project and for the instance, writing nothing', () => {
    expect(() => configureProject(cfg, MASTER, PROJECT, { reviewGate: 'note' })).toThrow(/warning, error or critical/);
    expect(() => configureInstance(cfg, MASTER, { reviewGate: 'note' })).toThrow(/warning, error or critical/);
    expect(fs.existsSync(path.join(dataDir, 'approval-policy.json'))).toBe(false);
  });

  it('an enforced instance gate binds every project and refuses a project override of it', () => {
    configureInstance(cfg, MASTER, { reviewGate: 'critical', enforced: true });
    expect(() => configureProject(cfg, MASTER, PROJECT, { reviewGate: 'warning' })).toThrow(/enforced for reviewGate/);
    const reader = person('u-reader', ['project:read']);
    expect(reviewProject(cfg, reader, PROJECT).readiness.settings).toMatchObject({ reviewGate: 'critical', reviewGateFrom: 'instance' });
  });

  it('carries the current design digest of each added or changed spec, keyed as the diff names it; empty with no baseline', () => {
    const decider = person('u-decider', ['project:read', 'approval:decide']);
    expect(reviewProject(cfg, decider, PROJECT).specDigests).toEqual({});
    approveDesign(cfg, decider, PROJECT, shownIdentity(cfg, PROJECT));
    editDesign('late-sub');

    const state = reviewProject(cfg, decider, PROJECT);
    const named = [...state.changed.diff!.added, ...state.changed.diff!.changed];
    expect(named.length).toBeGreaterThan(0);
    expect(Object.keys(state.specDigests).sort()).toEqual([...named].sort());
    for (const digest of Object.values(state.specDigests)) expect(digest).toMatch(/\S/);
  });
});

describe('ruleFindings', () => {
  const two = () => report([
    { ref: 'kb/x', text: 'First.', origin: 'new', severity: 'error' },
    { ref: 'kb/y', text: 'Second.', origin: 'new', severity: 'critical', },
  ]);

  it('needs approval:decide over the project: a writer (the reviewer it acts for) is refused', () => {
    configureProject(cfg, MASTER, PROJECT, { agentReview: true });
    const writer = person('u-writer', ['project:read', 'project:write']);
    const { review } = recordAgentReview(cfg, writer, PROJECT, two(), 'reviewer-agent', 's-1');
    expect(() => ruleFindings(cfg, writer, PROJECT, review.at, [{ index: 0, reason: 'mine' }])).toThrow(ForbiddenError);
    expect(() => ruleFindings(cfg, null, PROJECT, review.at, [{ index: 0 }])).toThrow(/Unauthenticated/);
  });

  it('ignores several findings at once, unblocks approval, restores them with undo, and audits each at security level', () => {
    configureProject(cfg, MASTER, PROJECT, { agentReview: true });
    const decider = person('u-decider', ['project:read', 'project:write', 'approval:decide']);
    const recorded = recordAgentReview(cfg, decider, PROJECT, two(), 'reviewer-agent', 's-1').review;
    expect(recorded.verdict).toBe('changes');

    const ruled = ruleFindings(cfg, decider, PROJECT, recorded.at, [{ index: 0, reason: 'accepted risk' }, { index: 1, reason: 'out of scope' }]);
    expect(ruled.verdict).toBe('approved');
    expect(ruled.report!.findings[0].ruling).toMatchObject({ by: expect.any(String), reason: 'accepted risk' });
    expect(ruled.report!.findings[1].ruling).toMatchObject({ reason: 'out of scope' });
    expect(approveDesign(cfg, decider, PROJECT, shownIdentity(cfg, PROJECT)).verdict).toBe('approved');

    const restored = ruleFindings(cfg, decider, PROJECT, recorded.at, [{ index: 1 }], true);
    expect(restored.verdict).toBe('changes');
    expect(restored.report!.findings[1].ruling).toBeUndefined();
    expect(restored.report!.findings[0].ruling).toBeDefined();

    const events = queryAuditEvents(dataDir, { action: 'review.findings.ruled' });
    expect(events).toHaveLength(2);
    for (const e of events) expect(e).toMatchObject({ level: 'security', projectId: PROJECT, target: PROJECT });
    const metas = events.map((e) => JSON.parse(e.metadata!));
    expect(metas).toEqual(expect.arrayContaining([
      expect.objectContaining({ findings: [1, 2], ruling: 'ignored', ruler: 'u-decider' }),
      expect.objectContaining({ findings: [2], ruling: 'restored', ruler: 'u-decider' }),
    ]));
  });

  it('refuses a stale reviewedAt, a position the review does not hold, and a project with no agent review, writing nothing', () => {
    configureProject(cfg, MASTER, PROJECT, { agentReview: true });
    const decider = person('u-decider', ['project:read', 'project:write', 'approval:decide']);
    expect(() => ruleFindings(cfg, decider, PROJECT, '2026-01-01T00:00:00.000Z', [{ index: 0 }])).toThrow(/RULING_REVIEW_MISSING/);
    const recorded = recordAgentReview(cfg, decider, PROJECT, two(), 'reviewer-agent', 's-1').review;
    expect(() => ruleFindings(cfg, decider, PROJECT, '2026-01-01T00:00:00.000Z', [{ index: 0 }])).toThrow(/RULING_REVIEW_STALE/);
    expect(() => ruleFindings(cfg, decider, PROJECT, recorded.at, [{ index: 5 }])).toThrow(/RULING_FINDING_UNKNOWN/);
    expect(queryAuditEvents(dataDir, { action: 'review.findings.ruled' })).toHaveLength(0);
  });
});

describe('Approve and Lock bound to the review shown (R1)', () => {
  it('refuses an Approve whose review showed an earlier design, recording and auditing nothing, and answers the identity now', () => {
    const decider = person('u-decider', ['project:read', 'approval:decide']);
    const shown = reviewProject(cfg, decider, PROJECT).readiness.stateId;
    editDesign('moved_between');
    let refusal: (Error & { code?: string; stateId?: string }) | undefined;
    try { approveDesign(cfg, decider, PROJECT, shown); } catch (err) { refusal = err as Error & { code?: string; stateId?: string }; }
    expect(refusal?.code).toBe('REVIEW_STATE_MOVED');
    expect(refusal?.stateId).toBe(shownIdentity(cfg, PROJECT));
    expect(reviewProject(cfg, decider, PROJECT).readiness.approval).toBeNull();
    expect(queryAuditEvents(dataDir, { action: 'design.approved' })).toHaveLength(0);
    // The review read again shows the new design; approving it is recorded.
    const again = reviewProject(cfg, decider, PROJECT).readiness.stateId;
    expect(approveDesign(cfg, decider, PROJECT, again).stateId).toBe(again);
  });

  it('refuses a human approver\'s Lock whose review showed an earlier design, and locks the one shown', () => {
    const decider = person('u-decider', ['project:read', 'approval:decide']);
    const shown = reviewProject(cfg, decider, PROJECT).readiness.stateId;
    editDesign('moved_before_lock');
    expect(() => lockProject(cfg, decider, PROJECT, undefined, shown)).toThrow(/REVIEW_STATE_MOVED/);
    const now = shownIdentity(cfg, PROJECT);
    const outcome = lockProject(cfg, decider, PROJECT, undefined, now);
    expect(outcome.status).toBe('completed');
  });

  it('a Lock from a page that showed no review (null) only carries out an approval already recorded', () => {
    const decider = person('u-decider', ['project:read', 'approval:decide']);
    expect(() => lockProject(cfg, decider, PROJECT, undefined, null)).toThrow(/No human has approved/);
    approveDesign(cfg, decider, PROJECT, shownIdentity(cfg, PROJECT));
    expect(lockProject(cfg, decider, PROJECT, undefined, null).status).toBe('completed');
  });
});

describe('the hosted lock keeps the local lock\'s invariants (R1.7)', () => {
  const recordOf = (): { lockedBy: { id: string; source: string }; lockedVia?: string; lockedAt: string } =>
    JSON.parse(fs.readFileSync(path.join(existingProjectRoot(dataDir, PROJECT)!, '.wai', 'lock.json'), 'utf8'));

  it('an agent never lowers a ratified record of the same design: under approver agent it is kept', () => {
    const decider = person('u-decider', ['project:read', 'approval:decide']);
    // A human's own lock: ratified.
    lockProject(cfg, decider, PROJECT);
    const ratified = recordOf();
    expect(ratified.lockedBy.source).not.toBe('agent');
    configureProject(cfg, MASTER, PROJECT, { approver: 'agent' });
    // The human's own lock is their approval of this design, so the agent's run names the human, never itself.
    const outcome = lockProject(cfg, decider, PROJECT, 'claude-code');
    expect(outcome.lock?.lockedBy.id).toBe(ratified.lockedBy.id);
    expect(recordOf().lockedBy.source).not.toBe('agent');
  });

  it('a record that already certifies the design stands as its own approval: kept as it is while the settings ask for more', async () => {
    const decider = person('u-decider', ['project:read', 'approval:decide']);
    lockProject(cfg, decider, PROJECT);
    const ratified = recordOf();
    // The settings now ask for an agent review nobody recorded: not ready, yet the record certifies this design.
    configureProject(cfg, MASTER, PROJECT, { agentReview: true });
    const outcome = lockProject(cfg, decider, PROJECT, 'claude-code');
    expect(outcome.kept).toBe(true);
    expect(outcome.lock?.lockedBy.id).toBe(ratified.lockedBy.id);
    expect(recordOf()).toEqual(ratified);
  });

  it('a human\'s approval of exactly this design names the human, whatever the approver setting', () => {
    const decider = person('u-decider', ['project:read', 'approval:decide']);
    configureProject(cfg, MASTER, PROJECT, { approver: 'agent' });
    // An agent's unratified lock first.
    lockProject(cfg, decider, PROJECT, 'claude-code');
    expect(recordOf().lockedBy.source).toBe('agent');
    // Then a human approves exactly this design, and the agent carries it out: the ratifying record.
    approveDesign(cfg, decider, PROJECT, shownIdentity(cfg, PROJECT));
    const outcome = lockProject(cfg, decider, PROJECT, 'claude-code');
    expect(outcome.kept).toBeUndefined();
    expect(recordOf().lockedBy.source).not.toBe('agent');
    expect(recordOf().lockedVia).toBe('claude-code');
  });
});

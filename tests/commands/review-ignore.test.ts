import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ApprovalSettings, DesignReview, FindingRulingRequest, LockReadiness, ReviewFinding } from '../../src/core/index.js';

// ---------------------------------------------------------------------------
// cli_runner.runReview and runApproval (src/commands/approval.ts) against a
// stubbed core: what `wairon review` prints about the agent review's findings,
// how `wairon review ignore` turns the numbers into rulings, and the review
// gate of `wairon approval`. The core's refusals reach the user unchanged.
// ---------------------------------------------------------------------------

const AT = '2026-12-21T10:00:00.000Z';
const STATE = 'sha256:abc';

const settings: ApprovalSettings = {
  approver: 'human', approverFrom: 'default',
  agentReview: true, agentReviewFrom: 'project',
  reviewGate: 'error', reviewGateFrom: 'machine',
  reviewRounds: 3, reviewRoundsFrom: 'project',
} as ApprovalSettings;

const findings: ReviewFinding[] = [
  { ref: 'auth_portal', spec: 'auth_portal', text: 'tokens are logged', severity: 'critical', security: true, origin: 'new' },
  { ref: 'store.save', text: 'no idempotency', severity: 'error', origin: 'recurrence' },
  { ref: 'docs', text: 'wording', severity: 'note', origin: 'new', ruling: { by: 'Robbe <r@x>', at: '2026-12-21T11:00:00.000Z', reason: 'false positive', via: 'carried' } },
];

function agentReview(list: ReviewFinding[], verdict: 'approved' | 'changes' = 'changes'): DesignReview {
  return {
    stateId: STATE, specs: {}, by: 'agent', reviewer: { id: 'claude', source: 'agent' }, session: 's1', verdict, at: AT,
    report: { findings: list, checked: [{ ref: 'a', claim: 'b', evidence: 'c' }], unchecked: [] },
  } as DesignReview;
}

const state = vi.hoisted(() => ({
  readiness: null as unknown as LockReadiness,
  ruled: [] as { stateId: string; reviewedAt: string; rulings: FindingRulingRequest[]; undo?: boolean }[],
  approvals: 0,
  ruleResult: null as unknown,
  approveError: null as Error | null,
  configured: [] as unknown[],
}));

vi.mock('../../src/commands/validate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/commands/validate.js')>();
  return { ...actual, computeApprovalId: () => ({ algorithm: 'sha256', digest: 'abc' }) };
});

vi.mock('../../src/commands/adapters/core.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/commands/adapters/core.js')>();
  return {
    ...actual,
    changedSinceReview: () => ({ since: null, baseline: null, diff: null, fields: null, approvedWith: null }),
    lockReadiness: () => state.readiness,
    approvalSettings: () => settings,
    configureApproval: (level: string, change: unknown, reset: boolean) => {
      state.configured.push({ level, change, reset });
      return { ...settings, ...(change as object) };
    },
    approveDesign: () => {
      if (state.approveError) throw state.approveError;
      state.approvals += 1;
      return { stateId: STATE, specs: {}, by: 'human', reviewer: { id: 'me', source: 'git' }, verdict: 'approved', at: AT };
    },
    ruleFindings: (stateId: string, reviewedAt: string, rulings: FindingRulingRequest[], undo?: boolean) => {
      state.ruled.push({ stateId, reviewedAt, rulings, undo });
      if (state.ruleResult instanceof Error) throw state.ruleResult;
      return state.ruleResult;
    },
  };
});

const { runReview, runApproval, parseApprovalFlags, parseFindingNumbers } = await import('../../src/commands/approval.js');
const { setLogLevel } = await import('../../src/utils/logger.js');

let out: string[] = [];

beforeEach(() => {
  out = [];
  setLogLevel('info');
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.join(' ')); });
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { out.push(args.join(' ')); });
  state.ruled = [];
  state.approvals = 0;
  state.configured = [];
  state.approveError = null;
  state.readiness = {
    ready: false, stateId: STATE, settings, approval: null,
    agentReview: agentReview(findings), lastAgentReview: agentReview(findings),
    missing: ['Finding 1 (critical, security) auth_portal: tokens are logged of the agent review by claude at T blocks approval (review gate error)'],
  } as LockReadiness;
});

afterEach(() => { vi.restoreAllMocks(); });

const printed = (): string => out.join('\n');

describe('wairon review — the agent review shown', () => {
  it('numbers each finding by its stored position with severity, security tag, spec and ruling', async () => {
    await runReview();
    const text = printed();
    expect(text).toContain('review gate: error (from this machine)');
    expect(text).toContain(`recorded at ${AT}`);
    expect(text).toContain('asks for changes under review gate error');
    expect(text).toContain('1. [critical, security] auth_portal [new]: tokens are logged');
    expect(text).toContain('2. [error] store.save [recurrence]: no idempotency');
    expect(text).toMatch(/3\. \[note\] docs \[new\]: wording .*IGNORED, ignored by Robbe <r@x> at 2026-12-21T11:00:00.000Z: false positive \(carried from the previous review\)/);
    expect(text).toContain(`wairon review ignore 1 2 --review ${AT} [--reason <text>]`);
    // The readiness lines are the core's own sentences.
    expect(text).toContain('Finding 1 (critical, security) auth_portal: tokens are logged');
  });

  it('marks an agent review of an earlier design and offers no ignore command', async () => {
    state.readiness = { ...state.readiness, agentReview: null };
    await runReview();
    const text = printed();
    expect(text).toContain('of an earlier design');
    expect(text).not.toContain('wairon review ignore');
  });
});

describe('wairon review ignore', () => {
  it('is refused without finding numbers or without --review, naming the command', async () => {
    await expect(runReview('ignore', [], { review: AT })).rejects.toThrow(/wairon review ignore <n\.\.\.> --review <at>/);
    await expect(runReview('ignore', [2], {})).rejects.toThrow(/wairon review ignore <n\.\.\.> --review <at>/);
    expect(state.ruled).toHaveLength(0);
  });

  it('turns each 1-based number into its 0-based position with the reason, and prints what was ignored', async () => {
    const ruled = findings.map((f, i) => (i === 1 ? { ...f, ruling: { by: 'Robbe <r@x>', at: '2026-12-21T12:00:00.000Z', reason: 'false positive' } } : f));
    state.ruleResult = agentReview(ruled);
    await runReview('ignore', [2], { review: AT, reason: 'false positive' });
    expect(state.ruled).toEqual([{ stateId: STATE, reviewedAt: AT, rulings: [{ index: 1, reason: 'false positive' }], undo: false }]);
    const text = printed();
    expect(text).toContain('Ignored finding 2 (error) store.save: ignored by Robbe <r@x> at 2026-12-21T12:00:00.000Z: false positive.');
    expect(text).toContain(`The agent review recorded at ${AT} now asks for changes under review gate error.`);
  });

  it('--undo restores the findings named', async () => {
    const restored = findings.map((f) => { const { ruling: _r, ...open } = f; return open; });
    state.ruleResult = agentReview(restored);
    await runReview('ignore', [3], { review: AT, undo: true });
    expect(state.ruled[0]).toMatchObject({ rulings: [{ index: 2 }], undo: true });
    expect(printed()).toContain('Restored finding 3 (note) docs: it is open again.');
  });

  it("passes the core's refusal through unchanged", async () => {
    state.ruleResult = new Error('RULING_REVIEW_STALE: the agent review recorded at X was replaced by a newer one');
    await expect(runReview('ignore', [1], { review: 'X' })).rejects.toThrow(/^RULING_REVIEW_STALE: /);
  });
});

describe('wairon review approve and unknown actions', () => {
  it("the approve refusal is the core's message", async () => {
    state.approveError = new Error(`REVIEW_FINDINGS_OPEN: ... (\`wairon review ignore 1 2 --review ${AT}\`, or the review page), then approve.`);
    await expect(runReview('approve')).rejects.toThrow(/REVIEW_FINDINGS_OPEN: .*wairon review ignore 1 2 --review/);
  });

  it('refuses an unknown action, naming approve and ignore', async () => {
    await expect(runReview('reject')).rejects.toThrow(/`approve` and `ignore <n\.\.\.> --review <at>`/);
  });
});

describe('wairon approval — the review gate', () => {
  it('with no flags prints the gate with the level it came from', async () => {
    await runApproval({});
    expect(printed()).toContain('review gate: error (from this machine)');
    expect(printed()).toContain('--review-gate warning|error|critical');
    expect(state.configured).toHaveLength(0);
  });

  it('--review-gate changes the setting at the project level', async () => {
    await runApproval({ reviewGate: 'critical' });
    expect(state.configured).toEqual([{ level: 'project', change: { reviewGate: 'critical' }, reset: false }]);
    expect(printed()).toContain('review gate: critical');
  });

  it('parseApprovalFlags refuses note and unknown gates, naming the values', () => {
    expect(() => parseApprovalFlags({ reviewGate: 'note' })).toThrow(/--review-gate takes warning, error or critical, not "note": a gate of note/);
    expect(() => parseApprovalFlags({ reviewGate: 'high' })).toThrow(/--review-gate takes warning, error or critical, not "high"/);
    expect(parseApprovalFlags({ reviewGate: 'warning' })).toEqual({ reviewGate: 'warning' });
  });

  it('parseFindingNumbers reads whole numbers from 1', () => {
    expect(parseFindingNumbers(['1', '12'])).toEqual([1, 12]);
    expect(parseFindingNumbers(undefined)).toEqual([]);
    expect(() => parseFindingNumbers(['-1'])).toThrow(/not a finding number/);
    expect(() => parseFindingNumbers(['1.5'])).toThrow(/not a finding number/);
  });
});

describe('wairon approval — the review round cap', () => {
  it('with no flags prints the cap with the level it came from and names the flag', async () => {
    await runApproval({});
    expect(printed()).toContain('review round cap: 3 (from this project)');
    expect(printed()).toContain('`--review-rounds <n>`');
    expect(state.configured).toHaveLength(0);
  });

  it('--review-rounds changes the cap at the project level, or the machine level with --machine', async () => {
    await runApproval(parseApprovalFlags({ reviewRounds: '7' }));
    await runApproval(parseApprovalFlags({ reviewRounds: '2', machine: true }));
    expect(state.configured).toEqual([
      { level: 'project', change: { reviewRounds: 7 }, reset: false },
      { level: 'machine', change: { reviewRounds: 2 }, reset: false },
    ]);
    expect(printed()).toContain('review round cap: 7');
  });

  it('parseApprovalFlags refuses a cap that is not a whole number of at least 1, naming the value', () => {
    for (const bad of ['0', '-1', '1.5', 'five', '']) {
      expect(() => parseApprovalFlags({ reviewRounds: bad })).toThrow(`--review-rounds takes a whole number of rounds, at least 1, not "${bad}"`);
    }
    expect(parseApprovalFlags({ reviewRounds: '1' })).toEqual({ reviewRounds: 1 });
  });
});

describe('wairon review — the review series', () => {
  const series = {
    rounds: 3, cap: 3, changedSinceRound: ['~ components/worker'],
    stopped: 'the series reached its cap of 3 rounds',
    ledger: [
      { id: 'R1.1', firstRound: 1, lastRound: 3, ref: 'auth_portal', text: 'tokens are logged', severity: 'critical' as const, security: true, status: 'open' as const },
      { id: 'R1.2', firstRound: 1, lastRound: 1, ref: 'store.save', text: 'no idempotency', severity: 'error' as const, status: 'settled' as const },
      { id: 'R3.3', firstRound: 3, lastRound: 3, ref: 'docs', text: 'wording', severity: 'note' as const, status: 'ignored' as const },
    ],
  };

  it('prints the round and kind of the agent review, the series id of each finding, and the series with its ledger', async () => {
    const withIds = findings.map((f, i) => ({ ...f, id: ['R1.1', 'R3.2', 'R3.3'][i] }));
    const review = { ...agentReview(withIds), round: 3, kind: 'delta' as const };
    state.readiness = { ...state.readiness, agentReview: review, lastAgentReview: review, series };
    await runReview();
    const text = printed();
    expect(text).toContain(`recorded at ${AT}, round 3 (delta)`);
    expect(text).toContain('1. R1.1 [critical, security] auth_portal [new]: tokens are logged');
    expect(text).toContain('2. R3.2 [error] store.save [recurrence]: no idempotency');
    expect(text).toContain('review series: 3 of 3 round(s)');
    expect(text).toContain('The series stopped converging: the series reached its cap of 3 rounds. The decision is yours');
    expect(text).toContain('changed since the latest round: ~ components/worker');
    expect(text).toContain('ledger (3 finding(s)):');
    expect(text).toContain('R1.1 [open] (critical, security) auth_portal, rounds 1-3: tokens are logged');
    expect(text).toContain('R1.2 [settled] (error) store.save, round 1: no idempotency');
    expect(text).toContain('R3.3 [ignored] (note) docs, round 3: wording');
  });

  it('names the round owed while the series converges, and prints no series with agent review off', async () => {
    state.readiness = { ...state.readiness, series: { rounds: 1, cap: 5, next: 'delta', changedSinceRound: [], ledger: [] } };
    await runReview();
    expect(printed()).toContain('review series: 1 of 5 round(s)');
    expect(printed()).toContain('next: a delta round, reading the ledger and the specs changed since the latest round');
    out = [];
    state.readiness = { ...state.readiness, series: undefined };
    await runReview();
    expect(printed()).not.toContain('review series');
  });
});

describe('wairon review approve --state (R1)', () => {
  it('shows the command that approves exactly the design shown', async () => {
    await runReview();
    expect(printed()).toContain(`wairon review approve --state ${STATE}`);
  });

  it('refuses, recording nothing, when the design moved since the review the human read', async () => {
    await expect(runReview('approve', [], { state: 'sha256:earlier' })).rejects.toThrow(/REVIEW_STATE_MOVED/);
    expect(state.approvals).toBe(0);
  });

  it('approves when the design is still the one shown, and without --state approves it as it stands', async () => {
    await runReview('approve', [], { state: STATE });
    await runReview('approve', [], {});
    expect(state.approvals).toBe(2);
  });
});

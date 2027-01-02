import { describe, it, expect } from 'vitest';
import { onlyHumanMissing } from '../../src/mcp/orchestrator.js';
import { seriesStoppedOnChanges } from '../../src/models/lock.js';
import type { DesignReview, LockReadiness } from '../../src/core/index.js';

// When sdd_await_review tells the human they hold the next step: only their approval is missing (an
// approving delta round still owes a sweep the agent starts), or the review series stopped on changes.

const settings = {
  approver: 'human', approverFrom: 'default', agentReview: true, agentReviewFrom: 'project',
  reviewGate: 'error', reviewGateFrom: 'default', reviewRounds: 5, reviewRoundsFrom: 'default',
} as LockReadiness['settings'];

function review(kind: DesignReview['kind'], verdict: DesignReview['verdict']): DesignReview {
  return { stateId: 's', specs: {}, by: 'agent', reviewer: { id: 'r', source: 'agent' }, verdict, at: 't', round: 2, kind };
}

function readiness(agentReview: DesignReview | null, stopped?: string): LockReadiness {
  return {
    ready: false, stateId: 's', settings, approval: null, agentReview,
    ...(agentReview ? { lastAgentReview: agentReview } : {}),
    missing: ['x'],
    series: { rounds: 2, cap: 5, changedSinceRound: [], ledger: [], ...(stopped ? { stopped } : {}) },
  };
}

describe('the await notice', () => {
  it('asks for the approval once an approving full or sweep round counts', () => {
    expect(onlyHumanMissing(readiness(review('full', 'approved')))).toBe(true);
    expect(onlyHumanMissing(readiness(review('sweep', 'approved')))).toBe(true);
    // A review stored before series existed names no round and reads as full.
    expect(onlyHumanMissing(readiness(review(undefined, 'approved')))).toBe(true);
  });

  it('does not ask while an approving delta round still owes a sweep, unless the series stopped', () => {
    expect(onlyHumanMissing(readiness(review('delta', 'approved')))).toBe(false);
    expect(onlyHumanMissing(readiness(review('delta', 'approved'), 'the series reached its cap of 5 rounds'))).toBe(true);
  });

  it('hands a stopped series to the human only while its latest review asks for changes', () => {
    expect(seriesStoppedOnChanges(readiness(review('delta', 'changes'), 'the series reached its cap of 5 rounds'))).toBe(true);
    expect(seriesStoppedOnChanges(readiness(review('delta', 'approved'), 'the series reached its cap of 5 rounds'))).toBe(false);
    expect(seriesStoppedOnChanges(readiness(review('delta', 'changes')))).toBe(false);
  });
});

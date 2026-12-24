import { describe, it, expect } from 'vitest';
import {
  approveBlockLine, blockingCount, blockingIndices, findingBlocks, findingKey, findingMarks, findingTarget, findingsAbout, gateOf, highestOpen,
  isStaleRuling, keyIndex, openFindingKeys, ruleBody, rulingLine, rulingToast, selectedIndices, serverDigestOf, severityCounts, severityOf, specDigest,
  toggleAll, toggleSelected, undoBody,
} from '../../web/src/views/reviewLogic.js';
import type { ScopeNode } from '../../web/src/views/devCockpitLogic.js';
import type { DesignReview, DevReviewState, FindingSeverity, ReviewFinding } from '../../web/src/types.js';

const nodes: ScopeNode[] = [
  { id: 'core', kind: 'subsystem' },
  { id: 'validator', kind: 'component', parentId: 'core' },
  { id: 'validator_contract', kind: 'interface', parentId: 'validator' },
  { id: 'validator_impl', kind: 'implementation', parentId: 'validator' },
  { id: 'portal', kind: 'component', parentId: 'core' },
];

const ruling = { by: 'robbe', at: '2026-12-21T10:00:00.000Z' };
const f = (over: Partial<ReviewFinding> = {}): ReviewFinding => ({ ref: 'validator', text: 't', origin: 'new', ...over });

const findings: ReviewFinding[] = [
  f({ severity: 'critical', security: true, ref: 'portal' }),
  f({ severity: 'error', spec: 'validator_impl', ref: 'somewhere else' }),
  f({ severity: 'warning' }),
  f({ severity: 'note' }),
  f({ severity: 'error', ruling }),
  f({}), // stored before severities: reads as error
];

const agent = (fs: ReviewFinding[], at = '2026-12-21T09:00:00.000Z'): DesignReview => ({
  stateId: 's', by: 'agent', reviewer: { id: 'r', source: 'agent' }, verdict: 'changes', at,
  report: { findings: fs, checked: [], unchecked: [] },
});
const state = (gate: FindingSeverity | undefined, over: Partial<DevReviewState['readiness']> = {}, extra: Partial<DevReviewState> = {}): DevReviewState => ({
  member: null,
  changed: { baseline: 'approval', since: 'x', diff: null },
  changedComponents: [],
  readiness: {
    ready: false, stateId: 's', approval: null, agentReview: agent(findings), missing: [],
    settings: { approver: 'human', approverFrom: 'default', agentReview: true, agentReviewFrom: 'default', ...(gate ? { reviewGate: gate, reviewGateFrom: 'project' } : {}) } as DevReviewState['readiness']['settings'],
    ...over,
  },
  ...extra,
});

describe('severity and the review gate', () => {
  it('reads a finding without a severity as error, and a missing gate as error', () => {
    expect(severityOf({})).toBe('error');
    expect(gateOf(undefined)).toBe('error');
    expect(gateOf({ reviewGate: 'critical' })).toBe('critical');
  });

  it('blocks open findings at or above the gate only; an ignored one never blocks', () => {
    expect(findingBlocks(f({ severity: 'warning' }), 'error')).toBe(false);
    expect(findingBlocks(f({ severity: 'error' }), 'error')).toBe(true);
    expect(findingBlocks(f({ severity: 'critical', ruling }), 'warning')).toBe(false);
    expect(blockingIndices({ findings }, 'error')).toEqual([0, 1, 5]);
    expect(blockingIndices({ findings }, 'warning')).toEqual([0, 1, 2, 5]);
    expect(blockingIndices({ findings }, 'critical')).toEqual([0]);
  });

  it('counts blocking findings of the review of the design as it stands only', () => {
    expect(blockingCount(state('error'))).toBe(3);
    expect(blockingCount(state(undefined))).toBe(3);
    expect(blockingCount(state('critical'))).toBe(1);
    // A review of an earlier version blocks nothing.
    expect(blockingCount(state('error', { agentReview: null, lastAgentReview: agent(findings) }))).toBe(0);
    expect(blockingCount(undefined)).toBe(0);
  });

  it('says what blocks, or what is open below the gate', () => {
    expect(approveBlockLine(state('error'))).toBe('3 open findings at or above error block approval');
    expect(approveBlockLine(state('critical'))).toBe('1 open finding at or above critical blocks approval');
    const light = state('error', { agentReview: agent([f({ severity: 'warning' }), f({ severity: 'note' }), f({ severity: 'note' })]) });
    expect(approveBlockLine(light)).toBe('Open below the gate: 1 warning, 2 notes');
    expect(approveBlockLine(state('error', { agentReview: agent([]) }))).toBe('');
  });

  it('counts open findings per severity, open security findings and ignored ones', () => {
    expect(severityCounts(findings)).toEqual({ critical: 1, error: 2, warning: 1, note: 1, security: 1, ignored: 1 });
    expect(severityCounts(undefined)).toEqual({ critical: 0, error: 0, warning: 0, note: 0, security: 0, ignored: 0 });
  });

  it('names the highest open severity', () => {
    expect(highestOpen(findings)).toBe('critical');
    expect(highestOpen([f({ severity: 'critical', ruling }), f({ severity: 'note' })])).toBe('note');
    expect(highestOpen([])).toBeNull();
  });
});

describe('which spec a finding is about', () => {
  it('prefers the finding spec over its reference, and falls back to the reference', () => {
    expect(findingTarget({ ref: 'somewhere else', spec: 'validator_impl' }, nodes)).toEqual({ kind: 'implementation', id: 'validator_impl' });
    expect(findingTarget({ ref: 'portal', spec: 'not_in_tree' }, nodes)).toEqual({ kind: 'component', id: 'portal' });
    expect(findingTarget({ ref: 'nothing' }, nodes)).toBeNull();
  });

  it('marks each component with the highest open severity, a contract or implementation counting for its component', () => {
    expect(findingMarks(findings, nodes)).toEqual({ portal: 'critical', validator: 'error' });
    expect(findingMarks([f({ severity: 'note', ruling })], nodes)).toEqual({});
  });

  it('lists the findings about some specs with their stored positions', () => {
    const about = findingsAbout({ findings, checked: [], unchecked: [] }, ['validator', 'validator_impl']);
    expect(about.map((x) => x.index)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('selection', () => {
  it('maps finding keys back to stored positions, ascending and once each', () => {
    const k = (n: number) => findingKey(findings[n], n);
    expect(keyIndex(k(3))).toBe(3);
    expect(keyIndex('junk')).toBeNull();
    expect(selectedIndices(new Set([k(5), k(0), k(2)]))).toEqual([0, 2, 5]);
  });

  it('select all open selects every open finding, and again none', () => {
    const open = openFindingKeys(findings);
    expect(open.map(keyIndex)).toEqual([0, 1, 2, 3, 5]);
    const all = toggleAll(new Set(), open);
    expect(selectedIndices(all)).toEqual([0, 1, 2, 3, 5]);
    expect(toggleAll(all, open).size).toBe(0);
    expect(selectedIndices(toggleSelected(all, open[0]))).toEqual([1, 2, 3, 5]);
  });
});

describe('ruling payloads', () => {
  it('builds the dev body: the shown review time, one ruling per position with the one reason, the member', () => {
    expect(ruleBody('T', [2, 0, 2], { reason: '  known  ', member: 'm' })).toEqual({
      reviewedAt: 'T', rulings: [{ index: 0, reason: 'known' }, { index: 2, reason: 'known' }], member: 'm',
    });
    expect(ruleBody('T', [1], { reason: '   ' })).toEqual({ reviewedAt: 'T', rulings: [{ index: 1 }] });
  });

  it('builds the hosted body with the project id, and a restore without reasons', () => {
    expect(ruleBody('T', [4], { projectId: 'p1', undo: true, reason: 'ignored on undo' })).toEqual({
      projectId: 'p1', reviewedAt: 'T', rulings: [{ index: 4 }], undo: true,
    });
  });

  it('undoes an ignore by restoring exactly those positions', () => {
    const body = ruleBody('T', [0, 3], { reason: 'why', member: 'm' });
    expect(undoBody(body)).toEqual({ reviewedAt: 'T', rulings: [{ index: 0 }, { index: 3 }], undo: true, member: 'm' });
  });

  it('undoes a restore by ignoring again with the reasons the findings carried', () => {
    const body = ruleBody('T', [1, 4], { undo: true, projectId: 'p' });
    expect(undoBody(body, { 4: 'was known' })).toEqual({ projectId: 'p', reviewedAt: 'T', rulings: [{ index: 1 }, { index: 4, reason: 'was known' }] });
  });

  it('words the toast and the ruling line', () => {
    expect(rulingToast(1, false)).toBe('Ignored 1 finding');
    expect(rulingToast(3, true)).toBe('Restored 3 findings');
    expect(rulingLine({ ...ruling, reason: 'fine', via: 'carried' }, () => 'today')).toBe('Ignored by robbe today: fine (carried from the previous review)');
    expect(rulingLine({ by: '', at: '' })).toBe('Ignored by unknown');
  });

  it('recognises the stale-review refusal', () => {
    expect(isStaleRuling(new Error('RULING_REVIEW_STALE: the agent review recorded at x was replaced'))).toBe(true);
    expect(isStaleRuling(new Error('RULING_FINDING_UNKNOWN: ...'))).toBe(false);
  });
});

describe('seen marks keyed by the server digest', () => {
  it('takes the digest the server gives for the spec path, whatever the separators', () => {
    const s = state('error', {}, { specDigests: { '.wai\\specs\\components\\a.yaml': 'abc' } });
    const m = { mark: '~' as const, path: '.wai/specs/components/a.yaml', id: 'a' };
    expect(serverDigestOf(s, m.path)).toBe('abc');
    expect(specDigest(s, m, serverDigestOf(s, m.path))).toBe('d:abc');
    expect(serverDigestOf(state('error'), m.path)).toBeUndefined();
  });
});

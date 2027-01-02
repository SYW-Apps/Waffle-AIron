import { describe, it, expect } from 'vitest';
import {
  canvasPath, canvasTarget, changeSummary, entryTarget, findingKey, groupChanges, kindLabel, nodesFromModel, placeSpec, readSeen, refNames, refSpecs, refTokens,
  relatedIds, reportAbout, resolveRef, seenKey, seenLine, shortHash, shownAgentReview, sliceSize, specDigest, toggleAll, toggleSelected, writeSeen, type MarkStore,
} from '../../web/src/views/reviewLogic.js';
import { parseMoved, type ScopeNode } from '../../web/src/views/devCockpitLogic.js';
import type { DesignReview, DevReviewState, ReviewReport } from '../../web/src/types.js';

const nodes: ScopeNode[] = [
  { id: 'core', kind: 'subsystem' },
  { id: 'core::inner', kind: 'subsystem', parentId: 'core' },
  { id: 'web', kind: 'subsystem' },
  { id: 'validator', kind: 'component', parentId: 'core' },
  { id: 'validator_contract', kind: 'interface', parentId: 'validator' },
  { id: 'validator_impl', kind: 'implementation', parentId: 'validator' },
  { id: 'deep', kind: 'component', parentId: 'core::inner' },
  { id: 'portal', kind: 'component', parentId: 'web' },
  { id: 'finding', kind: 'type', parentId: 'core' },
];

const settings = { approver: 'human' as const, approverFrom: 'default' as const, agentReview: true, agentReviewFrom: 'project' as const };
const review = (fields?: DevReviewState['changed']['fields'], over: Partial<DevReviewState['readiness']> = {}): DevReviewState => ({
  member: null,
  changed: { baseline: 'approval', since: 'x', diff: null, fields },
  changedComponents: [],
  readiness: { ready: false, stateId: 'state-1', settings, approval: null, agentReview: null, missing: [], ...over },
});

const P = '.wai/specs';
const moved = parseMoved([
  `~ ${P}/components/validator.yaml`,
  `~ ${P}/interfaces/validator_contract.yaml`,
  `+ ${P}/implementations/validator_impl.yaml`,
  `~ ${P}/subsystems/core.yaml`,
  `~ ${P}/types/finding.yaml`,
  `- ${P}/components/gone.yaml`,
  `~ ${P}/components/portal.yaml`,
]);

describe('review kinds and summaries', () => {
  it('labels each folder as the card badge names it', () => {
    expect(moved.map(kindLabel)).toEqual(['component', 'contract', 'implementation', 'subsystem', 'type', 'component', 'component']);
    expect(kindLabel({ folder: undefined, id: 'system' })).toBe('system');
    expect(kindLabel({ folder: 'groups', id: 'g' })).toBe('group');
  });
  it('summarizes field changes by count and kind', () => {
    expect(changeSummary({ mark: '+' }, undefined)).toBe('added');
    expect(changeSummary({ mark: '-' }, undefined)).toBe('removed');
    expect(changeSummary({ mark: '~' }, undefined)).toBe('changed as a whole');
    expect(changeSummary({ mark: '~' }, [{ path: 'a', change: 'set' }, { path: 'b', change: 'set' }, { path: 'c', change: 'added' }])).toBe('3 fields changed (2 set, 1 added)');
    expect(changeSummary({ mark: '~' }, [{ path: 'a', change: 'removed' }])).toBe('1 field changed (1 removed)');
  });
});

describe('grouping changed specs', () => {
  it('places a contract and an implementation under their component, types under their subsystem', () => {
    expect(placeSpec(moved[1], nodes)).toEqual({ subsystem: 'core', component: 'validator' });
    expect(placeSpec(moved[2], nodes)).toEqual({ subsystem: 'core', component: 'validator' });
    expect(placeSpec(moved[4], nodes)).toEqual({ subsystem: 'core', component: undefined });
    expect(placeSpec(moved[3], nodes)).toEqual({ subsystem: 'core' });
  });
  it('places a component in a nested subsystem by its parent chain', () => {
    expect(placeSpec({ folder: 'components', id: 'deep' }, nodes)).toEqual({ subsystem: 'core::inner', component: 'deep' });
  });
  it('groups by subsystem then component, unplaced last, the subsystem spec first', () => {
    const fields = { [`${P}/components/validator.yaml`]: [{ path: 'description', change: 'set' as const }] };
    const g = groupChanges(moved, nodes, review(fields));
    expect(g.map((x) => x.subsystem)).toEqual(['core', 'web', '']);
    const core = g[0];
    expect(core.own.map((e) => e.spec.id)).toEqual(['core', 'finding']);
    expect(core.components.map((c) => c.component)).toEqual(['validator']);
    expect(core.components[0].entries.map((e) => e.kind)).toEqual(['component', 'contract', 'implementation']);
    expect(core.components[0].entries[0].summary).toBe('1 field changed (1 set)');
    expect(core.count).toBe(5);
    // A removed component the tree no longer holds lands unplaced, under its own id.
    expect(g[2].components.map((c) => c.component)).toEqual(['gone']);
  });
});

describe('canvas targets', () => {
  it('opens a component in its subsystem view with it selected', () => {
    expect(canvasTarget('component', 'validator', nodes)).toEqual({ route: 'core', focus: 'validator' });
    expect(canvasTarget('component', 'deep', nodes)).toEqual({ route: 'core/inner', focus: 'deep' });
  });
  it('shows a contract or implementation as its component', () => {
    expect(canvasTarget('interface', 'validator_contract', nodes)).toEqual({ route: 'core', focus: 'validator' });
    expect(canvasTarget('contract', 'validator_contract', nodes)).toEqual({ route: 'core', focus: 'validator' });
    expect(canvasTarget('implementation', 'validator_impl', nodes)).toEqual({ route: 'core', focus: 'validator' });
    expect(canvasTarget('implementation', 'unknown', nodes)).toBeNull();
  });
  it('opens a subsystem and a type in their views', () => {
    expect(canvasTarget('subsystem', 'core::inner', nodes)).toEqual({ route: 'core/inner' });
    expect(canvasTarget('type', 'finding', nodes)).toEqual({ route: 'types/core' });
    expect(canvasTarget('group', 'g', nodes)).toBeNull();
  });
  it('builds the app path and skips removed specs', () => {
    expect(canvasPath('local', { route: 'core', focus: 'validator' })).toBe('/canvas/local/core#focus=validator');
    expect(canvasPath('local', { route: '' })).toBe('/canvas/local');
    const g = groupChanges(moved, nodes);
    expect(entryTarget(g[2].components[0].entries[0], nodes)).toBeNull();
  });
});

describe('references', () => {
  it('splits a reference into identifiers, keeping qualified ids and their last segment', () => {
    expect(refTokens('core/validator.check step 3 -> a::b.run')).toEqual(['core', 'validator', 'check', 'step', 'a::b', 'b', 'run']);
  });
  it('resolves the most specific spec a reference names', () => {
    expect(resolveRef('core/validator', nodes)).toEqual({ kind: 'component', id: 'validator' });
    expect(resolveRef('validator_impl.check step 2', nodes)).toEqual({ kind: 'implementation', id: 'validator_impl' });
    expect(resolveRef('.wai/specs/types/finding.yaml', nodes)).toEqual({ kind: 'type', id: 'finding' });
    expect(resolveRef('nothing here', nodes)).toBeNull();
    expect(refSpecs('core/validator', nodes).map((r) => r.id)).toEqual(['validator', 'core']);
  });
  it('matches whole identifiers only', () => {
    expect(refNames('validator_impl.check', ['validator'])).toBe(false);
    expect(refNames('validator.check', ['validator'])).toBe(true);
  });
  it('slices a report to what names a component, its contracts and implementations', () => {
    const report: ReviewReport = {
      findings: [{ ref: 'validator.check', text: 'x', origin: 'new' }, { ref: 'portal', text: 'y', origin: 'new' }],
      checked: [{ ref: 'validator_impl.check step 1', claim: 'c', evidence: 'e' }],
      unchecked: [{ ref: 'validator_contract', claim: 'u' }, { ref: 'web', claim: 'w' }],
    };
    const ids = relatedIds('component', 'validator', nodes);
    expect(ids.sort()).toEqual(['validator', 'validator_contract', 'validator_impl']);
    const s = reportAbout(report, ids);
    expect([s.findings.length, s.verified.length, s.notVerified.length]).toEqual([1, 1, 1]);
    expect(sliceSize(reportAbout(undefined, ids))).toBe(0);
    expect(relatedIds('subsystem', 'web', nodes)).toEqual(['web']);
  });
  it('shows the current agent review, else the last one of an earlier version', () => {
    const r: DesignReview = { stateId: 's', by: 'agent', reviewer: { id: 'a', source: 'mcp' }, verdict: 'changes', at: 't' };
    expect(shownAgentReview(review())).toBeNull();
    expect(shownAgentReview(review(undefined, { agentReview: r }))).toEqual({ review: r, current: true });
    expect(shownAgentReview(review(undefined, { lastAgentReview: r }))).toEqual({ review: r, current: false });
  });
});

describe('canvas model as nodes', () => {
  it('reads subsystems, components, contracts, implementations and types', () => {
    const n = nodesFromModel({
      subsystems: [{ id: 'core' }, { id: 'core::inner' }],
      components: [{ id: 'v', subsystem: 'core', interfaces: [{ id: 'v_c' }], narratives: [{ implementation: 'v_i' }, { implementation: 'v_i' }, {}] }],
      types: [{ id: 't', subsystem: 'core' }],
    });
    expect(n).toEqual([
      { id: 'core', kind: 'subsystem' },
      { id: 'core::inner', kind: 'subsystem', parentId: 'core' },
      { id: 'v', kind: 'component', parentId: 'core' },
      { id: 'v_c', kind: 'interface', parentId: 'v' },
      { id: 'v_i', kind: 'implementation', parentId: 'v' },
      { id: 't', kind: 'type', parentId: 'core' },
    ]);
    expect(nodesFromModel(undefined)).toEqual([]);
  });
});

describe('seen marks', () => {
  const memStore = (): MarkStore & { data: Map<string, string> } => {
    const data = new Map<string, string>();
    return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
  };
  it('keys a mark by project, path and digest', () => {
    expect(seenKey('my proj', '.wai/specs/components/a.yaml', 'f:1')).toBe('wairon:review-seen:my%20proj:.wai%2Fspecs%2Fcomponents%2Fa.yaml:f:1');
  });
  it('ties the digest to the server digest, else the field changes, else the design state', () => {
    const m = { mark: '~' as const, path: 'p', id: 'a' };
    expect(specDigest(review(), m, 'abc')).toBe('d:abc');
    const f1 = specDigest(review({ p: [{ path: 'x', change: 'set', before: 1, after: 2 }] }), m);
    const f2 = specDigest(review({ p: [{ path: 'x', change: 'set', before: 1, after: 3 }] }), m);
    expect(f1).toMatch(/^f:[0-9a-f]{8}$/);
    expect(f1).not.toBe(f2);
    expect(specDigest(review(), { ...m, mark: '+' })).toBe('s:+:state-1');
  });
  it('reads and writes through the store, and survives a store that throws', () => {
    const s = memStore();
    writeSeen(s, 'k', true);
    expect(readSeen(s, 'k')).toBe(true);
    writeSeen(s, 'k', false);
    expect(readSeen(s, 'k')).toBe(false);
    const broken: MarkStore = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem: () => { throw new Error('blocked'); } };
    expect(() => writeSeen(broken, 'k', true)).not.toThrow();
    expect(readSeen(broken, 'k')).toBe(false);
    expect(readSeen(null, 'k')).toBe(false);
    expect(seenLine(2, 5)).toBe('2 of 5 seen');
  });
  it('hashes stably', () => {
    expect(shortHash('abc')).toBe(shortHash('abc'));
    expect(shortHash('abc')).not.toBe(shortHash('abd'));
    expect(shortHash('')).toBe('811c9dc5');
  });
});

describe('selection model', () => {
  it('toggles one key and all keys without changing the old set', () => {
    const a = new Set<string>();
    const b = toggleSelected(a, 'x');
    expect([...a]).toEqual([]);
    expect([...b]).toEqual(['x']);
    expect([...toggleSelected(b, 'x')]).toEqual([]);
    const all = toggleAll(b, ['x', 'y']);
    expect([...all].sort()).toEqual(['x', 'y']);
    expect([...toggleAll(all, ['x', 'y'])]).toEqual([]);
  });
  it('keys a finding by position and content', () => {
    expect(findingKey({ ref: 'a', text: 'b' }, 0)).not.toBe(findingKey({ ref: 'a', text: 'b' }, 1));
    expect(findingKey({ ref: 'a', text: 'b' }, 0)).toBe(findingKey({ ref: 'a', text: 'b' }, 0));
  });
});

describe('the page says what a Lock did (R6.3)', () => {
  it('never says Locked for a lock that wrote nothing', async () => {
    const { lockAnswerText } = await import('../../web/src/views/reviewLogic');
    expect(lockAnswerText('kb', { status: 'completed', nothingToApprove: true } as never)).toBe('Nothing to approve in kb yet: it holds only its L0. Nothing was locked.');
    expect(lockAnswerText('kb', { kept: true, lock: { status: 'ready' } })).toBe('kb was already locked for this design: the record was kept, nothing was written.');
    expect(lockAnswerText('kb', { lock: { status: 'ready' } })).toBe('Locked kb');
    expect(lockAnswerText('kb', { nothingToApprove: true })).not.toMatch(/^Locked/);
  });
});

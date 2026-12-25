import { describe, it, expect } from 'vitest';
import {
  agentApproves, agentReviewLine, diffSummary, diffWords, formatValue, reviewPrompt, bannerState, barState, baselineLine, branchChipText, changeCount, changeMarks, designApproved, groupMoved, isUnratified, levelLabel,
  approveBody, reviewStateMoved, lockDialogState, lockDialogNotice, readNewDesign, canvasRefs, lockBody, markedSpecs, memberName, membersToLock, memberReason, memberReviewOffer, movedKind, offersLockInPlace, parseMoved, refComponent, refEdge, refMethod, refStep, reviewMoved, reviewQuery, reviewableMembers,
  fieldChangeRow, fieldChangesOf, missingLine, offersApprove, settingsBody, specRoute, subsystemOfRoute, subsystemOfSpec, toggled,
  projectActionsFor, type DevApprovalData, type ScopeNode,
} from '../../web/src/views/devCockpitLogic.js';
import type { DevReviewState } from '../../web/src/types.js';

const nodes: ScopeNode[] = [
  { id: 'a', kind: 'subsystem' },
  { id: 'b', kind: 'subsystem' },
  { id: 'a_comp', kind: 'component', parentId: 'a' },
  { id: 'a_iface', kind: 'interface', parentId: 'a_comp' },
  { id: 'b_comp', kind: 'component', parentId: 'b' },
];
const drifted = (moved: string[]): DevApprovalData => ({
  approved: true, approvedBy: 'Robbe', approvedAt: '2026-11-01T10:00:00Z', verdict: { text: 'x', drifted: true, moved },
});
const clean: DevApprovalData = { approved: true, verdict: { text: '', drifted: false } };

const settings = { approver: 'human' as const, approverFrom: 'default' as const, agentReview: false, agentReviewFrom: 'project' as const };
const reviewState = (over: Partial<DevReviewState['readiness']> = {}, diff?: DevReviewState['changed']): DevReviewState => ({
  changed: diff ?? { baseline: 'approval', since: '2026-11-01 by Robbe', diff: { added: ['.wai/specs/types/t.yaml'], changed: ['.wai/specs/components/a_comp.yaml'], removed: ['.wai/specs/components/gone.yaml'], unchangedPaths: [], moved: [] } },
  changedComponents: ['a_comp'],
  readiness: { ready: false, stateId: 's', settings, missing: ['A human has not approved'], ...over },
});
const approvedReview = { stateId: 's', by: 'human' as const, reviewer: { id: 'r', source: 'git' }, verdict: 'approved' as const, at: '2026-12-01T10:00:00Z' };

describe('dev cockpit member projects', () => {
  it('names why a member project is owed its own approval, in its own terms', () => {
    expect(memberReason({ key: 'm', state: 'never' })).toBe('never locked');
    expect(memberReason({ key: 'm', state: 'drifted', partsMoved: ['design', 'rules'] })).toBe('design, rules changed');
    expect(memberReason({ key: 'm', state: 'drifted', owed: 'its project id moved' })).toBe('its project id moved');
    expect(memberReason({ key: 'm', state: 'drifted', partsMoved: ['design'], inputs: [{ kind: 'unpinned', subject: 'x', sentence: 'external x is not pinned' }] }))
      .toBe('design changed; external x is not pinned');
  });
});

describe('dev cockpit action bar', () => {
  it('shows nothing for a locked, ratified, unmoved design', () => {
    expect(barState(clean).show).toBe(false);
    expect(barState({ ...clean, ratified: true }).show).toBe(false);
    expect(barState(undefined).show).toBe(false);
  });
  it('offers Approve (review) for a moved design no one approved, and says who locked and what moved', () => {
    const s = barState(drifted(['~ .wai/specs/components/a_comp.yaml', '+ .wai/specs/types/t.yaml']), reviewState());
    expect(s).toMatchObject({ show: true, action: 'review' });
    expect(s.line).toContain('A human has not approved');
  });
  it('says what is missing under approver agent even when a human approved: Review, never Lock', () => {
    const agentSettings = { ...settings, approver: 'agent' as const, agentReview: true };
    const r = reviewState({ settings: { ...settings, approver: "agent" as const }, approval: approvedReview, missing: ['An agent review is missing.', 'x'] });
    expect(designApproved(r)).toBe(false);
    expect(offersApprove(r)).toBe(false);
    const s = barState(drifted(['~ .wai/specs/components/a_comp.yaml']), r);
    expect(s).toMatchObject({ show: true, action: 'review' });
    expect(s.line).toContain('An agent review is missing. (and 1 more)');
    expect(s.line).not.toContain('Approved');
    expect(missingLine(reviewState({ missing: [] }))).toBe('');
  });
  it('offers Approve only to a human approver with no approval yet', () => {
    expect(offersApprove(reviewState())).toBe(true);
    expect(offersApprove(reviewState({ approval: approvedReview }))).toBe(false);
    expect(offersApprove(reviewState({ ready: true, missing: [] }))).toBe(false);
  });
  it('names drifted members on an unmoved root and offers no Lock for them', () => {
    const a: DevApprovalData = { ...clean, members: [{ key: 'svc', alias: 'svc', state: 'drifted' }] };
    const s = barState(a);
    expect(s).toMatchObject({ show: true, action: 'none' });
    expect(s.line).toBe('Member project svc changed since its approval.');
    expect(barState({ ...a, members: [{ key: 'n', state: 'never' }] }).line).toBe('Member project n is not approved.');
    expect(s.line).not.toContain('Lock');
    const own = barState({ ...a, verdict: { text: 'x', drifted: true, moved: [] } }, reviewState());
    expect(own.action).toBe('review');
    expect(own.line).toContain('svc');
    expect(barState({ ...a, ratified: false }).action).toBe('ratify');
  });
  it('renders field changes: before -> after per kind, short vs long, absent as a whole', () => {
    const fields = { '.wai/specs/components/a_comp.yaml': [
      { path: 'description', change: 'set' as const, before: 'old', after: 'new' },
      { path: 'tags', change: 'added' as const, after: ['x'] },
      { path: 'notes', change: 'cleared' as const, before: 'z'.repeat(100) },
    ] };
    const r = reviewState({}, { baseline: 'approval', since: null, diff: null, fields });
    const [a] = parseMoved(['~ .wai/specs/components/a_comp.yaml']);
    const rows = fieldChangesOf(r, a)!.map(fieldChangeRow);
    expect(rows[0]).toMatchObject({ path: 'description', change: 'set', before: { text: 'old' }, after: { text: 'new' }, long: false });
    expect(rows[0].diff).toBeUndefined();
    expect(rows[1]).toMatchObject({ before: null, after: { text: '["x"]' } });
    expect(rows[2]).toMatchObject({ before: { long: true }, after: null, long: true });
    expect(fieldChangesOf(reviewState(), a)).toBeUndefined();
    const byId = reviewState({}, { baseline: 'approval', since: null, diff: null, fields: { a_comp: fields['.wai/specs/components/a_comp.yaml'] } });
    expect(fieldChangesOf(byId, a)).toHaveLength(3);
  });
  it('shows strings as plain text and diffs a changed long text by word', () => {
    expect(formatValue('a "b"\nc')).toEqual({ text: 'a "b"\nc', long: true });
    const row = fieldChangeRow({ path: 'description', change: 'set', before: 'one two three\nfour', after: 'one 2 three\nfour' });
    expect(row.diff).toEqual([
      { op: 'same', text: 'one ' },
      { op: 'del', text: 'two' },
      { op: 'add', text: '2' },
      { op: 'same', text: ' three\nfour' },
    ]);
  });
  it('diffWords keeps unchanged words, marks removed and added ones, and handles empty and identical text', () => {
    expect(diffWords('a b c', 'a c d')).toEqual([
      { op: 'same', text: 'a ' }, { op: 'del', text: 'b ' }, { op: 'same', text: 'c' }, { op: 'add', text: ' d' },
    ]);
    expect(diffWords('', 'x')).toEqual([{ op: 'add', text: 'x' }]);
    expect(diffWords('same text', 'same text')).toEqual([{ op: 'same', text: 'same text' }]);
    const t = diffWords('x y z', 'x q z');
    expect(t.filter((x) => x.op !== 'add').map((x) => x.text).join('')).toBe('x y z');
    expect(t.filter((x) => x.op !== 'del').map((x) => x.text).join('')).toBe('x q z');
  });
  it('diffSummary keeps only the changed words and a little context', () => {
    const words = (n: number, p: string) => Array.from({ length: n }, (_, i) => `${p}${i}`).join(' ');
    const before = `${words(20, 'a')} old ${words(20, 'b')}`;
    const after = `${words(20, 'a')} new ${words(20, 'b')}`;
    const s = diffSummary(diffWords(before, after));
    expect(s.map((t) => t.text).join('')).toBe('... a17 a18 a19 oldnew b0 b1 b2 ...');
    expect(s.filter((t) => t.op === 'del')).toEqual([{ op: 'del', text: 'old' }]);
    expect(diffSummary(diffWords('a b', 'a c'))).toEqual(diffWords('a b', 'a c'));
  });
  it('builds the review prompt and knows when an agent approves', () => {
    expect(reviewPrompt('proj', ' fix it ')).toBe('Use the sdd-review skill to review the design of project proj. Intent of this change: fix it');
    expect(agentApproves(reviewState({ ready: false, settings: { ...settings, approver: 'agent' as const } }))).toBe(true);
    expect(agentApproves(reviewState({ ready: true, settings: { ...settings, approver: 'agent' as const } }))).toBe(false);
  });
  it('says the agent locks an approved design and still offers Lock', () => {
    const s = barState(drifted(['~ .wai/specs/components/a_comp.yaml']), reviewState({ approval: approvedReview, ready: true, missing: [] }));
    expect(s).toMatchObject({ show: true, action: 'lock' });
    expect(s.line).toContain('the agent locks it');
  });
  it('offers Approve when there is no lock at all', () => {
    expect(barState({ approved: false, verdict: { text: '', drifted: false } })).toMatchObject({ show: true, action: 'review' });
  });
  it('marks an agent lock unratified and offers Lock to ratify', () => {
    const a: DevApprovalData = { ...clean, ratified: false };
    expect(isUnratified(a)).toBe(true);
    expect(barState(a)).toMatchObject({ show: true, action: 'ratify' });
    expect(bannerState(a)).toMatchObject({ show: true });
    expect(offersLockInPlace(a)).toBe(true);
    expect(isUnratified({ approved: false, ratified: false })).toBe(false);
  });
  it('offers Lock in place only while something is to approve', () => {
    expect(offersLockInPlace(clean)).toBe(false);
    expect(offersLockInPlace(drifted([]))).toBe(true);
    expect(offersLockInPlace({ approved: false, verdict: { text: '', drifted: false } })).toBe(true);
  });
  it('treats only a ready lock as approved, whatever human approval exists', () => {
    expect(designApproved(undefined)).toBe(false);
    expect(designApproved(reviewState())).toBe(false);
    expect(designApproved(reviewState({ approval: approvedReview }))).toBe(false);
    expect(designApproved(reviewState({ ready: true, missing: [] }))).toBe(true);
  });
});

describe('dev cockpit review screen', () => {
  it('lists the diff as moved entries and says which baseline it is against', () => {
    expect(reviewMoved(reviewState())).toEqual(['~ .wai/specs/components/a_comp.yaml', '+ .wai/specs/types/t.yaml', '- .wai/specs/components/gone.yaml']);
    expect(reviewMoved(undefined)).toEqual([]);
    expect(baselineLine(reviewState())).toBe('Changed since the last approval (2026-11-01 by Robbe).');
    expect(baselineLine(reviewState({}, { }))).toContain('No approval or lock on record');
  });
  it('says what the agent review concluded', () => {
    expect(agentReviewLine(reviewState())).toBe('Agent review is off.');
    expect(agentReviewLine(reviewState({ settings: { ...settings, agentReview: true } }))).toBe('No agent review of this design yet.');
    expect(agentReviewLine(reviewState({ agentReview: { ...approvedReview, by: 'agent', verdict: 'changes' } }))).toBe('The agent review asked for changes.');
    expect(agentReviewLine(reviewState({ agentReview: { ...approvedReview, by: 'agent' } }))).toBe('The agent review approved this design.');
  });
  it('marks the components the server names beside the moved specs', () => {
    const moved = markedSpecs(parseMoved(['~ .wai/specs/components/a_comp.yaml']), ['a_comp', 'b_comp']);
    expect(moved.map((m) => m.id)).toEqual(['a_comp', 'b_comp']);
    expect(Object.fromEntries(changeMarks(moved, nodes))).toEqual({ a_comp: '~', b_comp: '~' });
    expect(markedSpecs([], undefined)).toEqual([]);
  });
  it('builds the settings requests and names the level a setting came from', () => {
    expect(toggled(settings, 'approver')).toEqual({ approver: 'agent' });
    expect(toggled(settings, 'agentReview')).toEqual({ agentReview: true });
    expect(settingsBody('machine', { approver: 'agent' })).toEqual({ level: 'machine', change: { approver: 'agent' } });
    expect(settingsBody('project', {}, true)).toEqual({ level: 'project', change: {}, reset: true });
    expect(levelLabel('machine')).toBe('this machine');
  });
  it('writes the copy references an agent understands', () => {
    expect(refComponent('sdd_host', 'dev_cockpit_orchestrator')).toBe('sdd_host/dev_cockpit_orchestrator');
    expect(refEdge('a', 'b')).toBe('a -> b (dependsOn)');
    expect(refStep('impl_a', 'run', 3, 'store', 'save')).toBe('impl_a.run step 3 -> store.save');
    expect(refStep('impl_a', 'run', 4)).toBe('impl_a.run step 4');
    expect(refMethod('store', 'save')).toBe('store.save');
    expect(canvasRefs.edge('a', 'b', 'calls')).toBe('a -> b (calls)');
  });
  it('addresses a member project in the review request and the approval', () => {
    expect(reviewQuery()).toBe('');
    expect(reviewQuery('pay ments')).toBe('?member=pay%20ments');
    expect(approveBody('sha256:aa')).toEqual({ expectedStateId: 'sha256:aa' });
    expect(approveBody('sha256:aa', 'payments')).toEqual({ expectedStateId: 'sha256:aa', member: 'payments' });
    expect(reviewStateMoved(new Error('REVIEW_STATE_MOVED: the design changed'))).toBe(true);
    expect(reviewStateMoved(new Error('REVIEW_FINDINGS_OPEN: ...'))).toBe(false);
    expect(reviewableMembers(undefined)).toEqual([]);
    expect(reviewableMembers({ members: [
      { key: 'a', alias: 'alpha', state: 'drifted' },
      { key: 'b', state: 'never' },
      { key: 'c', state: 'approved', approvable: false },
    ] })).toEqual(['alpha', 'b']);
  });
});

describe('dev cockpit specs', () => {
  it('parses moved entries and the new side of a relocation', () => {
    expect(parseMoved(['~ .wai/specs/components/a_comp.yaml', '+ .wai/specs/x/old.yaml -> .wai/specs/types/t.yaml'])).toEqual([
      { mark: '~', path: '.wai/specs/components/a_comp.yaml', folder: 'components', id: 'a_comp' },
      { mark: '+', path: '.wai/specs/types/t.yaml', folder: 'types', id: 't' },
    ]);
  });
  it('places a spec in its subsystem by walking parents', () => {
    expect(subsystemOfSpec('interface', 'a_iface', nodes)).toBe('a');
    expect(subsystemOfSpec('subsystem', 'b', nodes)).toBe('b');
    expect(subsystemOfSpec('type', 'unknown', nodes)).toBeUndefined();
  });
  it('finds the subsystem a canvas route is inside and builds the lock body', () => {
    expect(subsystemOfRoute('sub/b/x', nodes)).toBe('b');
    expect(subsystemOfRoute('', nodes)).toBeUndefined();
    expect(lockBody('sha256:aa')).toEqual({ command: 'lock', expectedStateId: 'sha256:aa' });
  });
});

describe('branch chip text', () => {
  it('shows the branch, else a short commit, else nothing', () => {
    expect(branchChipText({ branch: 'feat/x', commit: 'abcdef0123' })).toBe('feat/x');
    expect(branchChipText({ commit: 'abcdef0123' })).toBe('abcdef0');
    expect(branchChipText({})).toBeUndefined();
    expect(branchChipText(undefined)).toBeUndefined();
  });
});

describe('dev cockpit changes and member projects', () => {
  const member = (state: 'approved' | 'drifted' | 'never', extra = {}) => ({ key: 'svc', alias: 'svc', state, ...extra });
  const withMembers = (a: DevApprovalData, members: any[]): DevApprovalData => ({ ...a, members });
  const movedList = ['~ .wai/specs/components/a_comp.yaml', '~ .wai/specs/interfaces/a_iface.yaml', '+ .wai/specs/types/t.yaml', '- .wai/specs/components/gone.yaml'];

  it('lists the members that are owed a lock', () => {
    expect(membersToLock(withMembers(clean, [member('approved'), member('drifted'), { ...member('never'), key: 'x', alias: undefined, approvable: false }]))).toHaveLength(1);
    expect(membersToLock(undefined)).toEqual([]);
    expect(memberName({ key: 'k' })).toBe('k');
  });
  it('offers one review button for one member and one menu for several, never a row per member', () => {
    expect(memberReviewOffer([])).toEqual({ kind: 'none' });
    expect(memberReviewOffer([member('drifted') as any])).toEqual({ kind: 'single', label: 'Review svc' });
    const many = Array.from({ length: 12 }, (_, i) => ({ ...member('drifted'), key: `m${i}`, alias: `m${i}` })) as any[];
    expect(memberReviewOffer(many)).toEqual({ kind: 'menu', label: 'Review members (12)' });
  });
  it('shows the bar for a drifted member of an approved design', () => {
    const s = barState(withMembers(clean, [member('drifted')]));
    expect(s).toMatchObject({ show: true, action: 'none' });
    expect(s.line).toContain('svc');
    expect(barState(withMembers(clean, [member('approved')])).show).toBe(false);
  });
  it('shows no banner for an approved, unchanged design and one row when anything changed', () => {
    expect(bannerState(clean).show).toBe(false);
    expect(bannerState(withMembers(clean, [member('approved')])).show).toBe(false);
    expect(bannerState(undefined).show).toBe(false);
    const b = bannerState(drifted(movedList));
    expect(b).toMatchObject({ show: true, never: false, specs: 4 });
    expect(b.text).toBe('4 specs changed');
    const both = bannerState(withMembers(drifted(['~ .wai/specs/components/a_comp.yaml']), [member('drifted')]));
    expect(both.text).toBe('1 spec changed · member project svc changed');
    expect(bannerState(withMembers(clean, [member('drifted')])).text).toBe('Member project svc changed');
    expect(bannerState({ approved: false, verdict: { text: '', drifted: false } })).toMatchObject({ show: true, never: true });
  });
  it('counts moved specs plus members owed a lock', () => {
    expect(changeCount(withMembers(drifted(movedList), [member('drifted')]))).toBe(5);
    expect(changeCount(clean)).toBe(0);
  });
  it('marks changed tree nodes, rolling interfaces up to their component and skipping removals', () => {
    const typeNodes: ScopeNode[] = [...nodes, { id: 't', kind: 'type' }];
    const marks = changeMarks(parseMoved(movedList), typeNodes);
    expect(Object.fromEntries(marks)).toEqual({ a_comp: '~', t: '+' });
  });
  it('groups moved specs by subsystem with unplaced and removed ones last', () => {
    const groups = groupMoved(parseMoved(movedList), nodes);
    expect(groups.map((g) => g.subsystem)).toEqual(['a', '']);
    expect(groups[0].items.map((i) => i.id)).toEqual(['a_comp', 'a_iface']);
    expect(groups[1].items.map((i) => `${i.mark}${i.id}`)).toEqual(['-gone', '+t']);
  });
  it('builds spec routes, member lock bodies and kinds', () => {
    expect(specRoute('component', 'x::y z')).toBe('/specs/component/x/y%20z');
    expect(movedKind({ folder: 'interfaces' })).toBe('interface');
    expect(lockBody('sha256:aa', 'svc')).toEqual({ command: 'lock', expectedStateId: 'sha256:aa', member: 'svc' });
  });
});

describe('dev cockpit project actions (the canvas sidebar)', () => {
  const withMembers: DevApprovalData = {
    ...clean,
    members: [
      { key: 'services/core', alias: 'waffler_core', state: 'drifted' },
      { key: 'services/ok', alias: 'ok', state: 'approved' },
      { key: 'services/new', alias: 'fresh', state: 'never' },
    ],
  };
  it('says nothing without approval data', () => {
    expect(projectActionsFor(undefined, undefined, { kind: 'system' })).toBeNull();
  });
  it('gives the system its status line and a Review action', () => {
    const r = projectActionsFor(clean, undefined, { kind: 'system' });
    expect(r?.status).toContain('approved');
    expect(r?.actions.map((a) => a.id)).toEqual(['review']);
  });
  it('words a member project in the cockpit own terms, found by alias or key', () => {
    expect(projectActionsFor(withMembers, undefined, { kind: 'member', alias: 'waffler_core' })?.status).toBe('Member project waffler_core changed since its approval.');
    expect(projectActionsFor(withMembers, undefined, { kind: 'member', alias: 'services/new' })?.status).toBe('Member project fresh is not approved.');
    expect(projectActionsFor(withMembers, undefined, { kind: 'member', alias: 'ok' })?.actions[0].primary).toBe(false);
    expect(projectActionsFor(withMembers, undefined, { kind: 'member', alias: 'nobody' })).toBeNull();
  });
});

describe('the lock dialog is bound to what it shows (R2.1)', () => {
  it('confirms only the identity it snapshotted, while it is still the live one and nothing reloads', () => {
    expect(lockDialogState('sha256:a', 'sha256:a', false, false)).toEqual({ canConfirm: true, moved: false });
    // Edited while the dialog is open: Confirm is off and stays off, whatever the page reads next —
    // nothing re-arms it on its own, the reload of the findings included.
    expect(lockDialogState('sha256:a', 'sha256:b', false, false)).toEqual({ canConfirm: false, moved: true });
    expect(lockDialogState('sha256:a', 'sha256:b', true, false)).toEqual({ canConfirm: false, moved: true });
    expect(lockDialogState('sha256:a', 'sha256:c', false, false)).toEqual({ canConfirm: false, moved: true });
    // Only the human's Show the new design adopts the live identity as the one shown; then Confirm sends it.
    expect(lockDialogState('sha256:c', 'sha256:c', false, false)).toEqual({ canConfirm: true, moved: false });
    // No identity yet, or a lock already running: no Confirm.
    expect(lockDialogState(undefined, undefined, false, false).canConfirm).toBe(false);
    expect(lockDialogState('sha256:a', 'sha256:a', false, true).canConfirm).toBe(false);
  });

  it('Show the new design reads the findings once and adopts exactly that read, with the identity it was read for', async () => {
    let reads = 0;
    const old = { stateId: 'sha256:a', findings: { errors: ['old'] } };
    const adopted = await readNewDesign(old, 'sha256:c', async () => {
      reads += 1;
      return { errors: [`read ${reads}`] };
    });
    expect(reads).toBe(1);
    // The findings shown are the one read, never a second one the dialog did not check.
    expect(adopted).toEqual({ snapshot: { stateId: 'sha256:c', findings: { errors: ['read 1'] } } });
    expect(lockDialogState(adopted.snapshot?.stateId, 'sha256:c', false, false).canConfirm).toBe(true);
  });

  it('a dialog opened before the identity was read never says the design changed (R2.1)', () => {
    expect(lockDialogNotice(undefined, 'sha256:a')).toBe('unread');
    expect(lockDialogNotice(undefined, undefined)).toBeNull();
    expect(lockDialogNotice('sha256:a', 'sha256:a')).toBeNull();
    expect(lockDialogNotice('sha256:a', 'sha256:b')).toBe('changed');
  });

  it('a failed read adopts nothing: the old snapshot stays, the error is answered, and Confirm stays off', async () => {
    const old = { stateId: 'sha256:a', findings: { errors: [] } };
    const failed = await readNewDesign(old, 'sha256:c', async () => {
      throw new Error('validation thread busy');
    });
    expect(failed.snapshot).toBe(old);
    expect(failed.error).toBe('validation thread busy');
    expect(lockDialogState(failed.snapshot?.stateId, 'sha256:c', false, false).canConfirm).toBe(false);
  });
});

import { describe, it, expect } from 'vitest';
import {
  EMPTY_CLONE_FORM, cloneArgs, cloneProblem, cloneResult, fieldEntries, hasOrigin, originEmpty, originSections, reviewEntries, sourceLines, unchangedLine,
} from '../../web/src/views/originLogic.js';

const diff = (o: object = {}) => ({
  divergedHere: [], movedAtSource: [], removedAtSource: [], both: [], addedHere: [], removedHere: [], addedAtSource: [], droppedByDepth: [], unchanged: 4, ...o,
});
const report = (o: object = {}) => ({ clonedFrom: { project: 'src', stateId: 's1', at: 't' }, source: '../src', diff: diff(), toReview: {}, ...o }) as any;

describe('origin logic', () => {
  it('shows the tab only with clonedFrom', () => {
    expect(hasOrigin(undefined)).toBe(false);
    expect(hasOrigin(null)).toBe(false);
    expect(hasOrigin({ project: 'src', stateId: 's', at: 't' })).toBe(true);
  });
  it('lists only non-empty sections, labelled, with dropped-by-depth keys', () => {
    expect(originEmpty(report())).toBe(true);
    const r = report({ diff: diff({ both: ['a'], droppedByDepth: [{ key: 'k', kind: 'implementation', id: 'i' }] }) });
    expect(originSections(r).map((s) => [s.label, s.items])).toEqual([['Moved on both sides', ['a']], ['Dropped by depth', ['k']]]);
  });
  it('words the unchanged count by reach', () => {
    expect(unchangedLine(report())).toBe('4 unchanged');
    expect(unchangedLine(report({ sourceUnreached: 'gone' }))).toBe('4 unchanged in the clone');
  });
  it('states the source, its reach and a rename', () => {
    const l = sourceLines(report({ sourceUnreached: 'no path', sourceProject: 'renamed' }));
    expect(l.join('\n')).toMatch(/now named renamed/);
    expect(l.join('\n')).toMatch(/Source not reached: no path/);
  });
  it('drops empty review and field entries', () => {
    expect(reviewEntries(report({ toReview: { a: ['x'], b: [] } }))).toEqual([{ spec: 'a', reasons: ['x'] }]);
    expect(fieldEntries(report({ fields: { b: [{ path: 'p', change: 'set' }], a: [] } })).map((e) => e.spec)).toEqual(['b']);
  });
  it('builds clone arguments', () => {
    expect(cloneProblem(EMPTY_CLONE_FORM)).toMatch(/id/);
    expect(cloneProblem({ ...EMPTY_CLONE_FORM, id: 'x' })).toMatch(/unit/);
    expect(cloneArgs('src', { id: ' x ', ownerUnitId: 'u', depth: 'implementations', language: ' ' })).toEqual({ sourceProjectId: 'src', id: 'x', ownerUnitId: 'u' });
    expect(cloneArgs('src', { id: 'x', ownerUnitId: 'u', depth: 'interfaces', language: 'rust' })).toMatchObject({ depth: 'interfaces', language: 'rust' });
  });
  it('reads completed and pending outcomes', () => {
    const done = cloneResult({ status: 'completed', action: 'project:clone', summary: 'ok', clone: { projectId: 'n', sourceProjectId: 's', unresolvedPacks: ['p'], plan: { implementationsToReview: { i: ['lib1', 'lib2'], j: [] } } } }, 'n');
    expect(done).toMatchObject({ pending: false, projectId: 'n', unresolvedPacks: ['p'], toReview: ['i (lib1, lib2)', 'j'] });
    expect(cloneResult({ status: 'pending-approval', action: 'project:clone', summary: '' }, 'n')).toMatchObject({ pending: true, unresolvedPacks: [] });
  });
});

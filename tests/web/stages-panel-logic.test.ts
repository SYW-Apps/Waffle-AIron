import { describe, it, expect } from 'vitest';
import {
  checkpointProjects,
  hasStages,
  impactSummary,
  losesUnsaved,
  newestFirst,
  notHeld,
  parseResetSource,
  promoteArgs,
  resetArgs,
  resetLines,
  resetSourceOptions,
  resetSourceText,
  stageRows,
  takeArgs,
  versionLabel,
  versionNumbers,
} from '../../web/src/views/stagesPanelLogic.js';

const key = { stateId: 's', inputs: 'i' };
const v = (version: string, o: object = {}) => ({ version, key, passes: true, problems: [], ...o });
const ladder = [
  { stage: 'dev', versions: [], problems: [] },
  { stage: 'staging', holds: '3', versions: [v('1'), v('3'), v('2')], problems: [] },
  { stage: 'prod', versions: [], problems: [] },
];
const impact = (o: object = {}) => ({ lookedFor: true, searched: ['a'], broken: [], overridden: true, note: 'read the 1 hosted record(s): none', consumers: [], ...o });

describe('stages panel: the ladder', () => {
  it('knows a project without stages lists dev alone', () => {
    expect(hasStages([{ stage: 'dev', versions: [], problems: [] }])).toBe(false);
    expect(hasStages(ladder)).toBe(true);
  });

  it('orders versions newest first by number, keeping commits as listed', () => {
    expect(newestFirst([v('1'), v('10'), v('2')]).map((x) => x.version)).toEqual(['10', '2', '1']);
    expect(newestFirst([v('bbb'), v('aaa')]).map((x) => x.version)).toEqual(['bbb', 'aaa']);
  });

  it('gives each stage the one below it, dev none', () => {
    const rows = stageRows(ladder);
    expect(rows.map((r) => [r.stage, r.below, r.dev])).toEqual([
      ['dev', undefined, true],
      ['staging', 'dev', false],
      ['prod', 'staging', false],
    ]);
    expect(rows[1].versions.map((x) => x.version)).toEqual(['3', '2', '1']);
  });

  it('never offers the held version to a revert or a prune', () => {
    const staging = stageRows(ladder)[1];
    expect(notHeld(staging).map((x) => x.version)).toEqual(['2', '1']);
    expect(notHeld(stageRows(ladder)[2])).toEqual([]);
  });

  it('labels numbers and commits, and keeps only whole numbers for the tools', () => {
    expect(versionLabel('7')).toBe('#7');
    expect(versionLabel('0123456789abcdef')).toBe('01234567');
    expect(versionNumbers(['2', 'abc', '10'])).toEqual([2, 10]);
  });

  it('builds the promote arguments, the reason trimmed and dropped when blank', () => {
    expect(promoteArgs('prod', { dryRun: true })).toEqual({ stage: 'prod', dryRun: true });
    expect(promoteArgs('prod', { dryRun: false, version: 2, reason: '  hotfix ' })).toEqual({ stage: 'prod', version: 2, reason: 'hotfix' });
    expect(promoteArgs('prod', { dryRun: false, reason: '   ' })).toEqual({ stage: 'prod' });
  });
});

describe('stages panel: the impact report', () => {
  it('reads a clean dry run as answered, naming the version and what it replaces', () => {
    const s = impactSummary({
      stage: 'staging',
      promotion: { stage: 'staging', version: { number: 4, stage: 'staging', from: 'dev', promotedAt: '', promotedBy: 'x' }, replaces: 3, wrote: false },
      impact: impact(),
      answeredOnly: 'a dry run was asked for',
    });
    expect(s.state).toBe('answered');
    expect(s.headline).toBe('staging would hold version #4, replacing #3. Nothing was written: a dry run was asked for.');
    expect(s.needsReason).toBe(false);
    expect(s.breaking).toEqual([]);
  });

  it('asks for a reason when consumers break and no reason covers them', () => {
    const s = impactSummary({
      stage: 'prod',
      promotion: { stage: 'prod', version: { number: 4, stage: 'prod', from: 'staging', promotedAt: '', promotedBy: 'x' }, wrote: false },
      impact: impact({ broken: ['hosted:c1'], overridden: false, consumers: [{ project: 'hosted:c1', alias: 'p', audience: 'project', broken: ['api.get removed'] }] }),
      refusal: 'the promotion breaks consumers: hosted:c1. A reason (--reason <text>) promotes past them, kept with the promotion',
    });
    expect(s.state).toBe('refused');
    expect(s.needsReason).toBe(true);
    expect(s.breaking).toEqual([{ consumer: 'hosted:c1', uses: ['api.get removed'] }]);
  });

  it('counts a consumer the caller cannot read as breaking, and a member’s consumers too', () => {
    const hidden = impactSummary({ stage: 'prod', impact: impact({ overridden: false, hiddenConsumers: 1, hiddenBroken: 1, note: 'read the 0 hosted record(s): ...; 1 break (1 project(s) you cannot read)' }), refusal: 'x' });
    expect(hidden.needsReason).toBe(true);
    expect(hidden.breaking).toEqual([]);
    // The count decides it, never the note's wording.
    const unworded = impactSummary({ stage: 'prod', impact: impact({ overridden: false, hiddenBroken: 2, note: 'anything' }), refusal: 'x' });
    expect(unworded.needsReason).toBe(true);
    const hiddenIntact = impactSummary({ stage: 'prod', impact: impact({ overridden: false, hiddenConsumers: 1, note: '2 break (' }) });
    expect(hiddenIntact.needsReason).toBe(false);
    const member = impactSummary({
      stage: 'prod',
      impact: impact(),
      members: [{ alias: 'm', projectId: 'mid', impact: impact({ broken: ['hosted:c2'], overridden: false, consumers: [{ project: 'hosted:c2', alias: 'm', audience: 'project', broken: ['u'] }] }) }],
      refusal: 'x',
    });
    expect(member.needsReason).toBe(true);
    expect(member.breaking).toEqual([{ consumer: 'hosted:c2', member: 'm', uses: ['u'] }]);
    expect(member.notes.some((n) => n.startsWith('m: '))).toBe(true);
  });

  it('does not ask for a reason when one already covers the break, nor when the impact was not covered at all', () => {
    const covered = impactSummary({ stage: 'prod', impact: impact({ broken: ['hosted:c1'], overridden: true, overrideReason: 'ok' }) });
    expect(covered.needsReason).toBe(false);
    const notCovered = impactSummary({ stage: 'prod', impact: impact({ overridden: false, note: 'the impact is not covered: x; no consumer in y was judged' }), refusal: 'the impact is not covered' });
    expect(notCovered.needsReason).toBe(false);
    expect(notCovered.state).toBe('refused');
  });

  it('reads a written promotion and a stage already holding the release', () => {
    expect(impactSummary({ stage: 's', promotion: { stage: 's', version: { number: 2, stage: 's', from: 'dev', promotedAt: '', promotedBy: '' }, wrote: true } }).state).toBe('promoted');
    expect(impactSummary({ stage: 's', promotion: { stage: 's', wrote: false, held: true } }).state).toBe('held');
  });
});

describe('stages panel: dev history', () => {
  it('parses a reset source: a released version or a checkpoint', () => {
    expect(parseResetSource(' staging@3 ').source).toEqual({ kind: 'version', stage: 'staging', number: 3 });
    expect(parseResetSource('before-x').source).toEqual({ kind: 'checkpoint', name: 'before-x' });
    expect(parseResetSource('').problem).toMatch(/Choose/);
    expect(parseResetSource('staging@').problem).toMatch(/not a released version/);
    expect(parseResetSource('@3').problem).toMatch(/not a released version/);
    expect(resetSourceText({ kind: 'version', stage: 'prod', number: 1 })).toBe('prod@1');
  });

  it('offers every checkpoint, then every stage version', () => {
    const cp = [{ name: 'a', kept: true, takenAt: '', takenBy: '', projects: [] }];
    expect(resetSourceOptions(cp, ladder).map((o) => o.value)).toEqual(['a', 'staging@3', 'staging@2', 'staging@1']);
    expect(resetSourceOptions(cp, ladder)[1].label).toContain('held now');
  });

  it('offers the discard from the dry run\'s answer, never from a refusal\'s wording', () => {
    const dry = (discarded: boolean) => ({ source: 'a', projects: [{ projectId: 'p', from: 'a' }], discarded, wrote: false });
    expect(losesUnsaved(dry(true))).toBe(true);
    expect(losesUnsaved(dry(false))).toBe(false);
    expect(losesUnsaved({ ...dry(true), wrote: true })).toBe(false);
    expect(losesUnsaved(null)).toBe(false);
    // A dry run never discards; the reset after a dry run answering discarded sends discard.
    expect(resetArgs('a', { dryRun: true, discard: true })).toEqual({ source: 'a', dryRun: true });
    expect(resetArgs('a', { dryRun: false, discard: true })).toEqual({ source: 'a', discard: true });
    expect(resetArgs('a', { dryRun: false, discard: false })).toEqual({ source: 'a' });
  });

  it('states each project of a reset and a discard', () => {
    expect(resetLines({ source: 'a', projects: [{ projectId: 'p', from: 'a' }, { projectId: 'q', alias: 'm', from: 'a' }], discarded: true, wrote: false })).toEqual([
      'this project (p) → a',
      'member m (q) → a',
      'Dev holds changes no checkpoint holds: resetting loses them.',
    ]);
  });

  it('says what approval a written reset left in the reset\'s own words, never promising one it did not bring (R5, R6.9)', () => {
    const lines = [{ owed: true, text: 'Never approved: p came back with no lock record.' }, { owed: true, text: 'A new approval is owed: m (q) …' }];
    const owed = resetLines({ source: 'a', projects: [{ projectId: 'p', from: 'a', approval: 'absent' }], discarded: false, wrote: true, approvalLines: lines });
    expect(owed.slice(-2)).toEqual(lines.map((l) => l.text));
    // A reset that worded no approval is never read as none being owed.
    const silent = resetLines({ source: 'a', projects: [{ projectId: 'p', from: 'a', approval: 'current' }], discarded: false, wrote: true });
    expect(silent.at(-1)).toBe('The reset did not report the approval of the projects it restored: check it before code follows the design.');
    expect(silent.join(' ')).not.toContain('no new approval is owed');
    // A dry run says nothing of the approval.
    expect(resetLines({ source: 'a', projects: [{ projectId: 'p', from: 'a' }], discarded: false, wrote: false, approvalLines: lines }).join(' ')).not.toContain('approval');
  });

  it('builds take arguments and names a checkpoint’s projects', () => {
    expect(takeArgs('  ', false)).toEqual({ action: 'take' });
    expect(takeArgs(' x ', true)).toEqual({ action: 'take', name: 'x', keep: true });
    expect(checkpointProjects({ name: 'n', kept: false, takenAt: '', takenBy: '', projects: [
      { projectId: 'p', designDigest: '', archive: '' },
      { projectId: 'q', alias: 'm', designDigest: '', archive: '' },
    ] })).toBe('p, m (q)');
    expect(checkpointProjects({ name: 'n', kept: false, takenAt: '', takenBy: '', projects: [
      { projectId: 'p', designDigest: '', archive: '' },
    ], hiddenProjects: 2 })).toBe('p +2 members you cannot read');
    expect(checkpointProjects({ name: 'n', kept: false, takenAt: '', takenBy: '', projects: [
      { projectId: 'p', designDigest: '', archive: '' },
    ], hiddenProjects: 1 })).toBe('p +1 member you cannot read');
  });
});

import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, saveComponentSpec, updateSpec, invalidateSpecCache } from '../../src/core/specs.js';
import { captureApprovedSpecs } from '../../src/core/approval.js';
import { writeLockRecord, type LockRecord } from '../../src/core/lockfile.js';
import { computeApprovalId } from '../../src/core/validation.js';
import * as portal from '../../src/core/index.js';
import { ReviewStore } from '../../src/core/review-store.js';
import type { SubsystemSpec, ComponentSpec } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// The review series (review_orchestrator recordAgentReview / readiness,
// review_series, review_store series): the agent review rounds since the last
// lock, their kinds (full, delta, sweep), the series ids of their findings,
// the ledger, and the stop rule (round cap, or blocking findings that did not
// fall for two rounds). The settings file is redirected to a temp folder.
// ---------------------------------------------------------------------------

const now = '2026-09-11T10:00:00Z';
type Finding = portal.ReviewFinding;

function project(): string {
  invalidateSpecCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-series-'));
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', name: 'series-sys', projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {}, createdAt: now, updatedAt: now,
  }));
  setProjectRoot(root);
  saveSystemSpec({
    schemaVersion: '1.0.0', name: 'series-sys', vision: 'a review series fixture',
    boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now,
  });
  saveSpec('subsystem', {
    id: 'dom', name: 'dom', description: 'the domain', parentSystem: 'series-sys',
    publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now,
  } as SubsystemSpec);
  saveComponentSpec({
    id: 'worker', name: 'Worker', description: 'a worker component', subsystem: 'dom',
    componentType: 'Orchestrator', dependsOn: [], owns: [], status: 'draft', createdAt: now, updatedAt: now,
  } as ComponentSpec);
  invalidateSpecCache();
  return root;
}

function report(findings: Finding[] = []): portal.ReviewReport {
  return { findings, checked: [{ ref: 'dom/worker', claim: 'the worker exists', evidence: 'src/worker.ts:1' }], unchecked: [] };
}

function identity(): string {
  const id = computeApprovalId();
  return `${id.algorithm}:${id.digest}`;
}

function lock(): void {
  const record: LockRecord = {
    stateId: computeApprovalId(),
    lockedAt: '2026-09-12T08:00:00Z',
    lockedBy: { id: 'locker <l@example.com>', source: 'git' },
    validatorVersion: 'test',
    validationResult: { valid: true, errors: 0, warnings: 0 },
    status: 'ready',
    specs: captureApprovedSpecs(),
    format: 4, parts: {},
  };
  writeLockRecord(record);
}

function changeDesign(text: string): void {
  updateSpec('component', 'worker', { description: text });
  invalidateSpecCache();
}

const err = (ref: string, text: string, extra: Partial<Finding> = {}): Finding => ({ ref, text, severity: 'error', origin: 'new', ...extra });

/** Record one round; a distinct time per round, so a ruling never lands on an older review. */
async function round(findings: Finding[] = []): Promise<portal.DesignReview> {
  await new Promise((resolve) => setTimeout(resolve, 3));
  return portal.recordAgentReview(identity(), 'bot', 'r', report(findings));
}

function thrown(fn: () => unknown): { code?: string; message: string } | undefined {
  try { fn(); } catch (e) { return e as { code?: string; message: string }; }
  return undefined;
}

describe('the review series', () => {
  let root: string;
  let configDir: string;
  const before = process.env.WAIRON_CONFIG_DIR;

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-series-cfg-'));
    process.env.WAIRON_CONFIG_DIR = configDir;
    root = project();
    portal.configureApproval('project', { approver: 'agent', agentReview: true });
  });

  afterEach(() => {
    if (before === undefined) delete process.env.WAIRON_CONFIG_DIR;
    else process.env.WAIRON_CONFIG_DIR = before;
    setProjectRoot(null);
    invalidateSpecCache();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows keeps handles a moment */ }
    try { fs.rmSync(configDir, { recursive: true, force: true }); } catch { /* windows */ }
  });

  describe('rounds and kinds', () => {
    it('owes a full round first, and an approving full round counts with nothing more owed', async () => {
      const first = portal.lockReadiness(identity());
      expect(first.series).toMatchObject({ rounds: 0, cap: 5, next: 'full', changedSinceRound: [], ledger: [] });
      expect(first.missing[0]).toContain('for a full round, reading the whole change');
      expect(await round()).toMatchObject({ round: 1, kind: 'full', verdict: 'approved' });
      const ready = portal.lockReadiness(identity());
      expect(ready.ready).toBe(true);
      expect(ready.series).toMatchObject({ rounds: 1 });
      expect(ready.series?.next).toBeUndefined();
    });

    it('runs full, then delta rounds, and owes one sweep after an approving delta round', async () => {
      expect(await round([err('dom/worker', 'Broken.')])).toMatchObject({ round: 1, kind: 'full', verdict: 'changes' });
      const owed = portal.lockReadiness(identity());
      expect(owed.series?.next).toBe('delta');
      changeDesign('fixed');
      expect(portal.lockReadiness(identity()).missing[0]).toContain('for a delta round, reading the ledger and the specs changed since the latest round');
      expect(await round()).toMatchObject({ round: 2, kind: 'delta', verdict: 'approved' });
      const sweep = portal.lockReadiness(identity());
      expect(sweep.ready).toBe(false);
      expect(sweep.series?.next).toBe('sweep');
      expect(sweep.missing).toHaveLength(1);
      expect(sweep.missing[0]).toContain('approves from a delta round: a sweep round is owed before the lock');
      expect(await round()).toMatchObject({ round: 3, kind: 'sweep', verdict: 'approved' });
      const done = portal.lockReadiness(identity());
      expect(done.ready).toBe(true);
      expect(done.series?.next).toBeUndefined();
    });

    it('follows a sweep that asks for changes with a delta round', async () => {
      await round([err('a', 'one')]);
      await round();
      expect(await round([err('b', 'two')])).toMatchObject({ round: 3, kind: 'sweep', verdict: 'changes' });
      expect(portal.lockReadiness(identity()).series?.next).toBe('delta');
      expect(await round()).toMatchObject({ round: 4, kind: 'delta' });
    });

    it('lists the specs changed since the latest round, from the digests that round kept', async () => {
      await round([err('dom/worker', 'Broken.')]);
      expect(portal.lockReadiness(identity()).series?.changedSinceRound).toEqual([]);
      changeDesign('moved');
      const changed = portal.lockReadiness(identity()).series?.changedSinceRound ?? [];
      expect(changed).toHaveLength(1);
      expect(changed[0]).toMatch(/^~ .*worker/);
    });

    it('counts a legacy agent review with no round as full: its approval needs no sweep', () => {
      const id = identity();
      fs.mkdirSync(path.join(root, '.wai', '.local', 'reviews'), { recursive: true });
      fs.writeFileSync(path.join(root, '.wai', '.local', 'reviews', 'agent.yaml'), [
        `stateId: ${id}`, 'specs: {}', 'by: agent', 'reviewer:', '  id: old-bot', '  source: agent', 'verdict: approved',
        'report:', '  findings: []', '  checked:', '    - ref: a', '      claim: b', '      evidence: c', '  unchecked: []', `at: '${now}'`, '',
      ].join('\n'));
      const r = portal.lockReadiness(id);
      expect(r.agentReview?.round).toBeUndefined();
      expect(r.ready).toBe(true);
      expect(r.series).toMatchObject({ rounds: 0 });
      expect(r.series?.next).toBeUndefined();
    });

    it('carries no series while agent review is off', () => {
      portal.configureApproval('project', { agentReview: false });
      expect(portal.lockReadiness(identity()).series).toBeUndefined();
    });
  });

  describe('series ids', () => {
    it('gives each new finding R<round>.<n> by its stored position', async () => {
      const first = await round([
        { ref: 'n', text: 'a note', severity: 'note', origin: 'new' },
        err('e', 'an error'),
        { ref: 'c', text: 'critical', severity: 'critical', origin: 'new' },
      ]);
      expect(first.report?.findings.map((f) => [f.ref, f.id])).toEqual([['c', 'R1.1'], ['e', 'R1.2'], ['n', 'R1.3']]);
      expect(new ReviewStore().latest('agent')?.report?.findings.map((f) => f.id)).toEqual(['R1.1', 'R1.2', 'R1.3']);
    });

    it('keeps a sent id, keeps the latest round\'s id on a word-for-word repeat, and gives any other finding a new one', async () => {
      await round([err('a', 'one'), err('b', 'two'), err('c', 'three')]);
      const second = await round([
        err('a', 'one, reworded', { id: 'R1.1' }),
        err('b', 'two'),
        err('d', 'four'),
      ]);
      expect(second.report?.findings.map((f) => [f.ref, f.id])).toEqual([['a', 'R1.1'], ['b', 'R1.2'], ['d', 'R2.3']]);
      // A repeat word for word of a finding only an earlier round held is new: only the latest round is matched.
      const third = await round([err('c', 'three')]);
      expect(third.report?.findings[0].id).toBe('R3.1');
    });

    it('reserves the sent ids first, so a word-for-word repeat cannot take an id another finding sent', async () => {
      await round([err('a', 'one')]);
      const second = await round([err('a', 'one'), err('z', 'the same claim, moved', { id: 'R1.1' })]);
      expect(second.report?.findings.map((f) => [f.ref, f.id])).toEqual([['a', 'R2.1'], ['z', 'R1.1']]);
    });

    it('lets a claim found false again continue the id it had in an earlier round, as a recurrence', async () => {
      await round([err('a', 'one'), err('b', 'two')]);
      await round([err('b', 'two')]);
      const third = await round([err('a', 'one again', { id: 'R1.1', origin: 'recurrence' })]);
      expect(third.report?.findings[0]).toMatchObject({ id: 'R1.1', origin: 'recurrence' });
      const ledger = portal.lockReadiness(identity()).series?.ledger ?? [];
      expect(ledger.find((e) => e.id === 'R1.1')).toMatchObject({ firstRound: 1, lastRound: 3, status: 'open', text: 'one again' });
    });

    it('refuses an id the ledger does not hold and an id two findings name (REVIEW_FINDING_ID), storing nothing', async () => {
      const first = await round([err('a', 'one')]);
      const unknown = thrown(() => portal.recordAgentReview(identity(), 'bot', 'r', report([err('a', 'one', { id: 'R9.9' })])));
      expect(unknown?.code).toBe('REVIEW_FINDING_ID');
      expect(unknown?.message).toContain('R9.9 (a: one)');
      const twice = thrown(() => portal.recordAgentReview(identity(), 'bot', 'r', report([err('a', 'one', { id: 'R1.1' }), err('b', 'two', { id: 'R1.1' })])));
      expect(twice?.code).toBe('REVIEW_FINDING_ID');
      expect(new ReviewStore().latest('agent')?.at).toBe(first.at);
      expect(new ReviewStore().series()?.rounds).toHaveLength(1);
      // An id is refused in the first round too: the ledger holds none yet.
      fs.rmSync(path.join(root, '.wai', '.local', 'reviews', 'series.yaml'));
      expect(thrown(() => portal.recordAgentReview(identity(), 'bot', 'r', report([err('a', 'one', { id: 'R1.1' })])))?.code).toBe('REVIEW_FINDING_ID');
    });
  });

  describe('the ledger', () => {
    it('marks a finding open, ignored by the human, or settled when no later round reports it', async () => {
      const first = await round([err('a', 'one'), err('b', 'two'), err('c', 'three')]);
      expect(portal.lockReadiness(identity()).series?.ledger.map((e) => [e.id, e.status])).toEqual([['R1.1', 'open'], ['R1.2', 'open'], ['R1.3', 'open']]);
      portal.ruleFindings(identity(), first.at, [{ index: 1, reason: 'fine' }]);
      expect(portal.lockReadiness(identity()).series?.ledger.find((e) => e.id === 'R1.2')?.status).toBe('ignored');
      // The next round repeats a and b (b word for word, carrying its ruling) and drops c.
      await round([err('a', 'one', { id: 'R1.1' }), err('b', 'two')]);
      const ledger = portal.lockReadiness(identity()).series?.ledger ?? [];
      expect(ledger).toEqual([
        { id: 'R1.1', firstRound: 1, lastRound: 2, ref: 'a', text: 'one', severity: 'error', status: 'open' },
        { id: 'R1.2', firstRound: 1, lastRound: 2, ref: 'b', text: 'two', severity: 'error', status: 'ignored' },
        { id: 'R1.3', firstRound: 1, lastRound: 1, ref: 'c', text: 'three', severity: 'error', status: 'settled' },
      ]);
    });

    it('seriesLedger: no ruling counts from a latest review of another time', () => {
      const f = (id: string, ruled = false): Finding => ({ ...err('a', id), id, ...(ruled ? { ruling: { by: 'me', at: now } } : {}) });
      const series: portal.ReviewSeries = { rounds: [{ round: 1, kind: 'full', stateId: 's', reviewer: 'bot', at: 't1', blocking: 1, findings: [f('R1.1')] }] };
      const latest = { at: 't0', report: { findings: [f('R1.1', true)], checked: [], unchecked: [] } } as unknown as portal.DesignReview;
      expect(portal.seriesLedger(series, latest)[0].status).toBe('open');
      expect(portal.seriesLedger(series, { ...latest, at: 't1' })[0].status).toBe('ignored');
      expect(portal.seriesLedger({ rounds: [] }, null)).toEqual([]);
    });
  });

  describe('the stop rule', () => {
    it('stops at the round cap while the latest round blocks, with a stop sentence and no round owed', async () => {
      portal.configureApproval('project', { reviewRounds: 2 });
      await round([err('a', 'one'), err('b', 'two')]);
      expect(portal.lockReadiness(identity()).series?.stopped).toBeUndefined();
      const second = await round([err('a', 'one')]);
      const r = portal.lockReadiness(identity());
      expect(r.series).toMatchObject({ rounds: 2, cap: 2, stopped: 'the series reached its cap of 2 rounds' });
      expect(r.series?.next).toBeUndefined();
      expect(r.missing[0]).toContain('The review series stopped converging: the series reached its cap of 2 rounds. Do not start another reviewer: bring the ledger');
      expect(r.missing.join(' ')).toContain('Finding 1 [R1.1] (error) a: one');
      expect(r.missing.join(' ')).not.toContain('start the reviewer yourself');
      // Judged on the counts the rounds recorded: ignoring the blocking finding keeps the stop, and the design is
      // ready without the sweep the approving delta round would otherwise owe.
      portal.ruleFindings(identity(), second.at, [{ index: 0 }]);
      const ruled = portal.lockReadiness(identity());
      expect(ruled.agentReview).toMatchObject({ kind: 'delta', verdict: 'approved' });
      expect(ruled.series?.stopped).toBe('the series reached its cap of 2 rounds');
      expect(ruled.ready).toBe(true);
      expect(ruled.missing).toEqual([]);
    });

    it('stops when the blocking findings did not fall for two rounds, and not while they fall', async () => {
      portal.configureApproval('project', { reviewRounds: 10 });
      await round([err('a', '1'), err('b', '2'), err('c', '3')]);
      await round([err('a', '1'), err('b', '2')]);
      await round([err('a', '1')]);
      expect(portal.lockReadiness(identity()).series?.stopped).toBeUndefined();
      await round([err('a', '1')]);
      expect(portal.lockReadiness(identity()).series?.stopped).toBeUndefined();
      await round([err('a', '1'), err('d', '4')]);
      expect(portal.lockReadiness(identity()).series?.stopped).toBe('the blocking findings did not fall for two rounds: 1, 1, 2');
    });

    it('seriesStopped and seriesNext as pure rules', () => {
      const r = (round: number, blocking: number, kind: portal.ReviewRoundKind = 'delta'): portal.ReviewRound => ({ round, kind, stateId: 's', reviewer: 'b', at: `t${round}`, blocking, findings: [] });
      expect(portal.seriesStopped({ rounds: [] }, 1)).toBeUndefined();
      expect(portal.seriesStopped({ rounds: [r(1, 0)] }, 1)).toBeUndefined();
      expect(portal.seriesStopped({ rounds: [r(1, 2)] }, 1)).toBe('the series reached its cap of 1 rounds');
      expect(portal.seriesStopped({ rounds: [r(1, 3), r(2, 2), r(3, 2)] }, 5)).toBeUndefined();
      expect(portal.seriesStopped({ rounds: [r(1, 2), r(2, 2), r(3, 2)] }, 5)).toBe('the blocking findings did not fall for two rounds: 2, 2, 2');
      // A round with none blocking among the last three: the series had converged and found something new.
      expect(portal.seriesStopped({ rounds: [r(1, 0), r(2, 0), r(3, 1)] }, 5)).toBeUndefined();
      expect(portal.seriesStopped({ rounds: [r(1, 0), r(2, 1), r(3, 1)] }, 5)).toBeUndefined();
      expect(portal.seriesStopped({ rounds: [r(1, 1), r(2, 1), r(3, 1)] }, 5)).toBe('the blocking findings did not fall for two rounds: 1, 1, 1');
      expect(portal.seriesStopped({ rounds: [r(1, 0), r(2, 0), r(3, 1)] }, 3)).toBe('the series reached its cap of 3 rounds');
      expect(portal.seriesNext({ rounds: [] }, false)).toBe('full');
      expect(portal.seriesNext({ rounds: [r(1, 0, 'full')] }, true)).toBe('delta');
      expect(portal.seriesNext({ rounds: [r(1, 0, 'delta')] }, true)).toBe('sweep');
      expect(portal.seriesNext({ rounds: [r(1, 1, 'delta')] }, false)).toBe('delta');
      expect(portal.seriesNext({ rounds: [r(1, 0, 'sweep')] }, true)).toBe('delta');
    });
  });

  describe('a new series after the lock record moves', () => {
    it('starts again at round 1, full, once a lock records the design', async () => {
      await round([err('a', 'one')]);
      await round();
      expect(portal.lockReadiness(identity()).series?.rounds).toBe(2);
      expect(new ReviewStore().series()?.baseline).toBeUndefined();
      lock();
      const locked = computeApprovalId().digest;
      changeDesign('after the lock');
      const fresh = portal.lockReadiness(identity());
      expect(fresh.series).toMatchObject({ rounds: 0, next: 'full', ledger: [] });
      expect(await round([err('b', 'two')])).toMatchObject({ round: 1, kind: 'full' });
      const kept = new ReviewStore().series();
      expect(kept?.rounds.map((x) => x.round)).toEqual([1]);
      expect(kept?.baseline).toBe(locked);
    });
  });

  describe('the round cap setting', () => {
    it('resolves 5 by default, takes each level, and refuses a cap below 1 or not a whole number', () => {
      expect(portal.approvalSettings()).toMatchObject({ reviewRounds: 5, reviewRoundsFrom: 'default' });
      portal.configureApproval('machine', { reviewRounds: 4 });
      expect(portal.approvalSettings()).toMatchObject({ reviewRounds: 4, reviewRoundsFrom: 'machine' });
      portal.configureApproval('project', { reviewRounds: 2 });
      expect(portal.approvalSettings()).toMatchObject({ reviewRounds: 2, reviewRoundsFrom: 'project', reviewRoundsRoot: expect.any(String) });
      for (const bad of [0, -1, 1.5, Number.NaN]) {
        expect(() => portal.configureApproval('project', { reviewRounds: bad })).toThrow(/the review round cap is a whole number of rounds, at least 1/);
      }
      expect(portal.approvalSettings().reviewRounds).toBe(2);
      // Reset drops the project's cap back to the machine's.
      expect(portal.configureApproval('project', { approver: 'agent', agentReview: true }, true)).toMatchObject({ reviewRounds: 4, reviewRoundsFrom: 'machine' });
    });

    it('follows the family root for a member that states none', () => {
      const member = path.join(root, 'core');
      fs.mkdirSync(path.join(member, '.wai', 'specs'), { recursive: true });
      fs.writeFileSync(path.join(member, '.wai', 'project.yaml'), JSON.stringify({ schemaVersion: '1.0.0', name: 'core', projectType: 'backend', rules: {}, createdAt: now, updatedAt: now }));
      const config = JSON.parse(fs.readFileSync(path.join(root, '.wai', 'project.yaml'), 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({ ...config, members: { core: 'core' } }));
      portal.configureApproval('project', { reviewRounds: 3 });
      expect(portal.approvalSettings(member)).toMatchObject({ reviewRounds: 3, reviewRoundsFrom: 'family', reviewRoundsRoot: portal.approvalSettings().reviewRoundsRoot });
    });

    it('reads a stored cap below 1 as unset', () => {
      const file = path.join(configDir, 'approval.json');
      fs.writeFileSync(file, JSON.stringify({ machine: { reviewRounds: 0 }, projects: {} }));
      expect(portal.approvalSettings()).toMatchObject({ reviewRounds: 5, reviewRoundsFrom: 'default' });
    });
  });

  describe('the store', () => {
    it('keeps the series under .wai/.local/reviews and reads it back as written', async () => {
      await round([err('a', 'one')]);
      const file = path.join(root, '.wai', '.local', 'reviews', 'series.yaml');
      expect(fs.existsSync(file)).toBe(true);
      const store = new ReviewStore();
      const held = store.series();
      expect(held?.rounds).toHaveLength(1);
      store.saveSeries(held!);
      expect(store.series()).toEqual(held);
    });

    it('reads an absent or unparsable series as none, and starts again at round 1', async () => {
      const store = new ReviewStore();
      expect(store.series()).toBeNull();
      fs.mkdirSync(path.join(root, '.wai', '.local', 'reviews'), { recursive: true });
      const file = path.join(root, '.wai', '.local', 'reviews', 'series.yaml');
      for (const text of ['{ not yaml: [', 'rounds: nope', 'rounds:\n  - round: 1\n    kind: odd\n']) {
        fs.writeFileSync(file, text);
        expect(store.series()).toBeNull();
      }
      expect(portal.lockReadiness(identity()).series?.rounds).toBe(0);
      expect(await round()).toMatchObject({ round: 1, kind: 'full' });
    });
  });
});

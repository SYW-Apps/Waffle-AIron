import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { setProjectRoot } from '../../src/utils/fs.js';
import {
  saveSystemSpec, saveSpec, saveComponentSpec, updateSpec, invalidateSpecCache,
} from '../../src/core/specs.js';
import { captureApprovedSpecs, diffAgainstSpecs } from '../../src/core/approval.js';
import { writeLockRecord, type LockRecord } from '../../src/core/lockfile.js';
import { computeApprovalId } from '../../src/core/validation.js';
import * as portal from '../../src/core/index.js';
import { ReviewStore } from '../../src/core/review-store.js';
import { ApprovalSettingsStore } from '../../src/core/approval-settings.js';
import type { SubsystemSpec, ComponentSpec } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// The approval settings and the reviews (review_orchestrator, approval_settings_store,
// review_store): who approves before an agent may lock, a human's approval, an
// agent reviewer's verdict, readiness for the lock, and what changed since a
// human last approved. The settings file is redirected to a temp folder, so no
// test touches the real home folder.
// ---------------------------------------------------------------------------

const now = '2026-09-11T10:00:00Z';

function project(): string {
  invalidateSpecCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-reviews-'));
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', name: 'rev-sys', projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {}, createdAt: now, updatedAt: now,
  }));
  setProjectRoot(root);
  saveSystemSpec({
    schemaVersion: '1.0.0', name: 'rev-sys', vision: 'a review fixture',
    boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now,
  });
  saveSpec('subsystem', {
    id: 'dom', name: 'dom', description: 'the domain', parentSystem: 'rev-sys',
    publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now,
  } as SubsystemSpec);
  saveComponentSpec({
    id: 'worker', name: 'Worker', description: 'a worker component', subsystem: 'dom',
    componentType: 'Orchestrator', dependsOn: [], owns: [], status: 'draft', createdAt: now, updatedAt: now,
  } as ComponentSpec);
  invalidateSpecCache();
  return root;
}

/** An accounted report: one checked claim, optionally open findings. */
function okReport(findings: portal.ReviewReport['findings'] = []): portal.ReviewReport {
  return {
    findings,
    checked: [{ ref: 'dom/worker', claim: 'the worker exists', evidence: 'src/worker.ts:1' }],
    unchecked: [],
  };
}

function identity(): string {
  const id = computeApprovalId();
  return `${id.algorithm}:${id.digest}`;
}

function lock(lockedAt = '2026-09-12T08:00:00Z'): void {
  const record: LockRecord = {
    stateId: computeApprovalId(),
    lockedAt,
    lockedBy: { id: 'locker <l@example.com>', source: 'git' },
    validatorVersion: 'test',
    validationResult: { valid: true, errors: 0, warnings: 0 },
    status: 'ready',
    specs: captureApprovedSpecs(),
    format: 4, parts: {},
  };
  writeLockRecord(record);
}

function changeDesign(): void {
  updateSpec('component', 'worker', { description: 'a worker component, changed' });
  invalidateSpecCache();
}

function changeDesign2(): void {
  updateSpec('component', 'worker', { description: 'a worker component, changed again' });
  invalidateSpecCache();
}

describe('approval settings and reviews', () => {
  let root: string;
  let configDir: string;
  const before = process.env.WAIRON_CONFIG_DIR;

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-approval-cfg-'));
    process.env.WAIRON_CONFIG_DIR = configDir;
  });

  afterEach(() => {
    if (before === undefined) delete process.env.WAIRON_CONFIG_DIR;
    else process.env.WAIRON_CONFIG_DIR = before;
    setProjectRoot(null);
    invalidateSpecCache();
    try { if (root) fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows keeps handles a moment */ }
    try { fs.rmSync(configDir, { recursive: true, force: true }); } catch { /* windows */ }
  });

  describe('settings and configure', () => {
    it('resolves to a human approver with agent review off, from the built-in default', () => {
      root = project();
      expect(portal.approvalSettings()).toEqual({ approver: 'human', approverFrom: 'default', agentReview: false, agentReviewFrom: 'default' });
    });

    it('takes each field from the project, else the machine, and says which level it came from', () => {
      root = project();
      portal.configureApproval('machine', { approver: 'agent', agentReview: true });
      expect(portal.approvalSettings()).toEqual({ approver: 'agent', approverFrom: 'machine', agentReview: true, agentReviewFrom: 'machine' });
      portal.configureApproval('project', { agentReview: false });
      expect(portal.approvalSettings()).toEqual({ approver: 'agent', approverFrom: 'machine', agentReview: false, agentReviewFrom: 'project', agentReviewRoot: expect.any(String) });
      // Another project root sees only the machine default.
      expect(portal.approvalSettings(path.join(root, 'elsewhere'))).toMatchObject({ approverFrom: 'machine', agentReview: true, agentReviewFrom: 'machine' });
    });

    it('merges a change into the level, drops the override first on reset, and removes an emptied one', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent' });
      portal.configureApproval('project', { agentReview: true });
      expect(portal.approvalSettings()).toMatchObject({ approver: 'agent', agentReview: true });
      // reset with one field: the other falls back to the wider level.
      expect(portal.configureApproval('project', { approver: 'human' }, true)).toEqual({
        approver: 'human', approverFrom: 'project', approverRoot: expect.any(String), agentReview: false, agentReviewFrom: 'default',
      });
      // reset with nothing: the override is gone.
      expect(portal.configureApproval('project', {}, true)).toMatchObject({ approverFrom: 'default', agentReviewFrom: 'default' });
      expect(new ApprovalSettingsStore().load().projects).toEqual({});
    });

    it('lets a member project without its own setting follow the nearest family project stating it', () => {
      root = project();
      const member = path.join(root, 'core');
      fs.mkdirSync(path.join(member, '.wai', 'specs'), { recursive: true });
      fs.writeFileSync(path.join(member, '.wai', 'project.yaml'), JSON.stringify({ schemaVersion: '1.0.0', name: 'core', projectType: 'backend', rules: {}, createdAt: now, updatedAt: now }));
      const config = JSON.parse(fs.readFileSync(path.join(root, '.wai', 'project.yaml'), 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({ ...config, members: { core: 'core' } }));
      portal.configureApproval('machine', { approver: 'human' });
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const familyRoot = portal.approvalSettings().approverRoot;
      // The member states nothing: both fields come from the family root, which it names.
      expect(portal.approvalSettings(member)).toEqual({
        approver: 'agent', approverFrom: 'family', approverRoot: familyRoot,
        agentReview: true, agentReviewFrom: 'family', agentReviewRoot: familyRoot,
      });
      // The member's own setting wins for its field; the other still follows the family.
      portal.configureApproval('project', { agentReview: false }, false, member);
      expect(portal.approvalSettings(member)).toMatchObject({ approverFrom: 'family', agentReview: false, agentReviewFrom: 'project' });
      // A folder no project declares as its member sees only the machine default.
      expect(portal.approvalSettings(path.join(root, 'elsewhere'))).toMatchObject({ approver: 'human', approverFrom: 'machine' });
    });

    it('names where agent review was read when it refuses an agent review', () => {
      root = project();
      portal.configureApproval('project', { agentReview: false });
      expect(() => portal.recordAgentReview(identity(), 'reviewer', 'session', 'approved', okReport())).toThrow(/agent review is off, from this project's own setting/);
    });

    it('refuses the default level', () => {
      root = project();
      expect(() => portal.configureApproval('default', { approver: 'agent' })).toThrow(/default level cannot be changed/);
    });

    it('keeps the settings in the settings folder, under the normalized project root', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent' });
      const file = JSON.parse(fs.readFileSync(path.join(configDir, 'approval.json'), 'utf8')) as { projects: Record<string, unknown> };
      const keys = Object.keys(file.projects);
      expect(keys).toHaveLength(1);
      expect(keys[0]).not.toContain('\\');
      expect(keys[0].endsWith('/')).toBe(false);
      expect(file.projects[keys[0]]).toEqual({ approver: 'agent' });
    });

    it('reads an unreadable or invalid file as no settings, and an invalid field as unset', () => {
      root = project();
      fs.writeFileSync(path.join(configDir, 'approval.json'), '{ not json');
      expect(new ApprovalSettingsStore().load()).toEqual({ projects: {} });
      fs.writeFileSync(path.join(configDir, 'approval.json'), JSON.stringify({ machine: { approver: 'robot', agentReview: 'yes' }, projects: {} }));
      expect(portal.approvalSettings()).toMatchObject({ approver: 'human', approverFrom: 'default', agentReview: false });
    });
  });

  describe('approve, recordAgentReview and readiness', () => {
    it('under approver human, a human approval of exactly this identity is what is needed', () => {
      root = project();
      const id = identity();
      const none = portal.lockReadiness(id);
      expect(none.ready).toBe(false);
      expect(none.missing).toHaveLength(1);
      expect(none.missing[0]).toMatch(/No human has approved this design.*wairon review approve/);

      const review = portal.approveDesign(id);
      expect(review.by).toBe('human');
      expect(review.verdict).toBe('approved');
      expect(Object.keys(review.specs).length).toBeGreaterThan(0);
      const ready = portal.lockReadiness(id);
      expect(ready.ready).toBe(true);
      expect(ready.approval?.stateId).toBe(id);
      expect(ready.missing).toEqual([]);

      // The design moved: the approval counts for the old identity only.
      changeDesign();
      const moved = portal.lockReadiness(identity());
      expect(moved.ready).toBe(false);
      expect(moved.approval).toBeNull();
      expect(moved.missing[0]).toMatch(/moved since the human's approval/);
    });

    it('names the page that takes the approval when a dev server runs', () => {
      root = project();
      portal.announceDevServer('http://127.0.0.1:4200', process.pid);
      expect(portal.lockReadiness(identity()).missing[0]).toContain('http://127.0.0.1:4200');
    });

    it('under approver agent with agent review off, nothing is needed', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent' });
      expect(portal.lockReadiness(identity())).toMatchObject({ ready: true, missing: [] });
    });

    it('refuses an agent review while the settings ask for none, with a matchable code', () => {
      root = project();
      let thrown: unknown;
      try { portal.recordAgentReview(identity(), 'reviewer-bot', 's1', 'approved', okReport()); } catch (e) { thrown = e; }
      expect((thrown as { code?: string }).code).toBe('AGENT_REVIEW_NOT_ENABLED');
      expect((thrown as Error).message).toContain('wairon approval --agent-review on');
      expect(new ReviewStore().latest('agent')).toBeNull();
    });

    it('under approver agent with agent review on, an approving review by another session is the approval', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      expect(portal.lockReadiness(id, 'locker-session').missing[0]).toMatch(/No agent has reviewed/);

      const review = portal.recordAgentReview(id, 'reviewer-bot', 'reviewer-session', 'approved', okReport());
      expect(review.reviewer).toEqual({ id: 'reviewer-bot', source: 'agent' });
      expect(review.session).toBe('reviewer-session');

      const ready = portal.lockReadiness(id, 'locker-session');
      expect(ready.ready).toBe(true);
      expect(ready.agentReview?.reviewer.id).toBe('reviewer-bot');
      expect(ready.approval).toBeNull();
    });

    it('names the latest agent review of an earlier design instead of saying none was recorded', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const before = identity();
      expect(portal.lockReadiness(before).lastAgentReview).toBeUndefined();
      portal.recordAgentReview(before, 'reviewer-bot', 'reviewer-session', 'approved', okReport());
      updateSpec('component', 'worker', { description: 'the design moved' });
      invalidateSpecCache();
      const now2 = portal.lockReadiness(identity());
      expect(now2.ready).toBe(false);
      expect(now2.agentReview).toBeNull();
      expect(now2.lastAgentReview?.reviewer.id).toBe('reviewer-bot');
      expect(now2.missing[0]).toContain('reviewer-bot');
      expect(now2.missing[0]).toContain('approved');
      expect(now2.missing[0]).toContain('the design changed since');
      expect(now2.missing[0]).toContain('a new review is owed');
      expect(now2.missing[0]).toContain('sdd-review skill');
      expect(now2.missing[0]).not.toMatch(/No agent has reviewed/);
    });

    it('counts an agent review recorded by the session that asks to lock (a subagent review), keeping its session', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      portal.recordAgentReview(id, 'self', 'same-session', 'approved', okReport());
      const own = portal.lockReadiness(id, 'same-session');
      expect(own.ready).toBe(true);
      expect(own.agentReview?.session).toBe('same-session');
      expect(portal.lockReadiness(id, 'other-session').ready).toBe(true);
    });

    it('quotes the findings of an agent review that asked for changes', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      portal.recordAgentReview(id, 'reviewer-bot', 'r', 'changes', okReport([
        { ref: 'dom/worker', text: 'The store holds state in the orchestrator.', origin: 'new' },
      ]));
      const r = portal.lockReadiness(id, 'x');
      expect(r.ready).toBe(false);
      expect(r.agentReview?.verdict).toBe('changes');
      expect(r.missing[0]).toContain('dom/worker: The store holds state in the orchestrator.');
    });

    it('quotes only the open findings, leaving out the ones the human ruled on', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      portal.recordAgentReview(id, 'reviewer-bot', 'r', 'changes', okReport([
        { ref: 'dom/ruled', text: 'An overruled claim.', origin: 'new', ruling: 'The design stands.' },
        { ref: 'dom/open', text: 'An open claim.', origin: 'new' },
      ]));
      const missing = portal.lockReadiness(id, 'x').missing.join(' ');
      expect(missing).toContain('Its open findings: dom/open: An open claim.');
      expect(missing).not.toContain('dom/ruled');
      expect(missing).not.toContain('not kept');
    });

    it('says the findings of a review recorded before reports existed were not kept', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      fs.mkdirSync(path.join(root, '.wai', '.local', 'reviews'), { recursive: true });
      fs.writeFileSync(path.join(root, '.wai', '.local', 'reviews', 'agent.yaml'), [
        `stateId: ${id}`, 'specs: {}', 'by: agent', 'reviewer:', '  id: old-bot', '  source: agent',
        'verdict: changes', 'findings:', '  - an old sentence', `at: '${now}'`, '',
      ].join('\n'));
      const missing = portal.lockReadiness(id, 'x').missing.join(' ');
      expect(missing).toContain('The agent review by old-bot asked for changes.');
      expect(missing).toContain('Its findings were not kept');
      expect(missing).toContain("the reviewer's own answer names them, or a new review lists them again");
      expect(missing).not.toContain('an old sentence');
    });

    it('refuses changes with no open finding (none, or every one ruled), and a report that accounts for nothing', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      const code = (fn: () => unknown): string | undefined => {
        try { fn(); } catch (e) { return (e as { code?: string }).code; }
        return undefined;
      };
      expect(code(() => portal.recordAgentReview(id, 'bot', 'r', 'changes', okReport()))).toBe('REVIEW_FINDINGS_MISSING');
      expect(code(() => portal.recordAgentReview(id, 'bot', 'r', 'changes', okReport([
        { ref: 'dom/worker', text: 'A thing.', origin: 'recurrence', ruling: 'The design stands: reason.' },
      ])))).toBe('REVIEW_FINDINGS_MISSING');
      expect(code(() => portal.recordAgentReview(id, 'bot', 'r', 'approved', { findings: [], checked: [], unchecked: [] }))).toBe('REVIEW_UNACCOUNTED');
      expect(new ReviewStore().latest('agent')).toBeNull();
      // One open finding beside a ruled one is accepted.
      const review = portal.recordAgentReview(id, 'bot', 'r', 'changes', okReport([
        { ref: 'a', text: 'ruled', origin: 'new', ruling: 'stands' },
        { ref: 'b', text: 'open', origin: 'new' },
      ]));
      expect(review.report?.findings).toHaveLength(2);
    });

    it('loads a stored review written with string findings, without them', () => {
      root = project();
      const id = identity();
      fs.mkdirSync(path.join(root, '.wai', '.local', 'reviews'), { recursive: true });
      fs.writeFileSync(path.join(root, '.wai', '.local', 'reviews', 'agent.yaml'), [
        `stateId: ${id}`, 'specs: {}', 'by: agent', 'reviewer:', '  id: old-bot', '  source: agent',
        'verdict: changes', 'findings:', '  - an old sentence', `at: '${now}'`, '',
      ].join('\n'));
      const loaded = new ReviewStore().latest('agent');
      expect(loaded).toMatchObject({ verdict: 'changes', reviewer: { id: 'old-bot' } });
      expect(loaded).not.toHaveProperty('findings');
      expect(loaded?.report).toBeUndefined();
    });

    it('with approver human and agent review on, both are needed', () => {
      root = project();
      portal.configureApproval('project', { approver: 'human', agentReview: true });
      const id = identity();
      expect(portal.lockReadiness(id, 'x').missing).toHaveLength(2);
      portal.approveDesign(id);
      expect(portal.lockReadiness(id, 'x').missing).toHaveLength(1);
      portal.recordAgentReview(id, 'reviewer-bot', 'r', 'approved', okReport());
      const ready = portal.lockReadiness(id, 'x');
      expect(ready.ready).toBe(true);
      expect(ready.approval).toBeDefined();
      expect(ready.agentReview).toBeDefined();
    });

    it('keeps the latest review of each kind under .wai/.local/reviews and keeps .local/ out of git', () => {
      root = project();
      fs.writeFileSync(path.join(root, '.wai', '.gitignore'), '.spec-write.lock*');
      portal.approveDesign(identity());
      portal.approveDesign(identity());
      expect(fs.existsSync(path.join(root, '.wai', '.local', 'reviews', 'human.yaml'))).toBe(true);
      const lines = fs.readFileSync(path.join(root, '.wai', '.gitignore'), 'utf8').split(/\r?\n/).filter(Boolean);
      expect(lines).toEqual(['.spec-write.lock*', '.local/']);
      expect(new ReviewStore().latest('agent')).toBeNull();
    });
  });

  describe('changedSinceReview', () => {
    it('answers no baseline before any approval or lock', () => {
      root = project();
      expect(portal.changedSinceReview()).toEqual({ since: null, baseline: null, diff: null, fields: null, approvedWith: null });
    });

    it('carries the changed fields of a changed spec, against the approval and against the lock', () => {
      root = project();
      portal.approveDesign(identity());
      changeDesign();
      const since = portal.changedSinceReview();
      const key = Object.keys(since.fields ?? {}).find((p) => p.includes('worker'))!;
      expect(since.fields![key]).toEqual([
        expect.objectContaining({ path: 'description', change: 'set', before: expect.stringContaining('a worker component'), after: expect.stringContaining('changed') }),
      ]);
      lock('2999-01-01T00:00:00Z');
      changeDesign2();
      const afterLock = portal.changedSinceReview();
      expect(afterLock.baseline).toBe('lock');
      expect(afterLock.fields![key].map((c) => c.path)).toEqual(['description']);
    });

    it('has no entry for a changed spec whose approved view is not kept', () => {
      root = project();
      portal.approveDesign(identity());
      changeDesign();
      fs.rmSync(path.join(root, '.wai', '.local', 'approved-views'), { recursive: true, force: true });
      const since = portal.changedSinceReview();
      expect(since.diff?.changed.some((p) => p.includes('worker'))).toBe(true);
      expect(since.fields).toEqual({});
    });
  });

  describe('a human lock as the approval', () => {
    const agentLock = (): void => {
      writeLockRecord({
        stateId: computeApprovalId(), lockedAt: '2026-09-12T08:00:00Z', lockedBy: { id: 'bot', source: 'agent' },
        validatorVersion: 'test', validationResult: { valid: true, errors: 0, warnings: 0 }, status: 'ready',
        specs: captureApprovedSpecs(), format: 4, parts: {},
      });
    };

    it('stands as the human approval of exactly its identity when no review is kept', () => {
      root = project();
      lock();
      const ready = portal.lockReadiness(identity());
      expect(ready.ready).toBe(true);
      expect(ready.approval?.reviewer.id).toContain('locker');
      changeDesign();
      expect(portal.lockReadiness(identity())).toMatchObject({ ready: false, approval: null });
    });

    it('is not an agent\'s unratified lock', () => {
      root = project();
      agentLock();
      expect(portal.lockReadiness(identity())).toMatchObject({ ready: false, approval: null });
    });

    it('says the design is locked, and by whom, while the lock certifies exactly it', () => {
      root = project();
      lock();
      expect(portal.lockReadiness(identity()).locked).toBe('2026-09-12T08:00:00Z by locker <l@example.com>');
      changeDesign();
      expect(portal.lockReadiness(identity()).locked).toBeUndefined();
    });

    it('says an agent\'s lock is not yet ratified, and how to ratify it', () => {
      root = project();
      agentLock();
      expect(portal.lockReadiness(identity()).locked).toContain("an agent's lock, not yet ratified by a human: their `wairon lock` on this design ratifies it");
    });
  });

  describe('changedSinceReview baselines', () => {

    it('takes the human approval as the baseline and shows what moved since it', () => {
      root = project();
      portal.approveDesign(identity());
      expect(portal.changedSinceReview().diff?.changed).toEqual([]);
      changeDesign();
      const since = portal.changedSinceReview();
      expect(since.baseline).toBe('approval');
      expect(since.since).toMatch(/ by /);
      expect(since.diff?.changed.some((p) => p.includes('worker'))).toBe(true);
    });

    it('takes the lock as the baseline when it is the newer of the two', () => {
      root = project();
      portal.approveDesign(identity());
      changeDesign();
      lock('2999-01-01T00:00:00Z');
      const since = portal.changedSinceReview();
      expect(since.baseline).toBe('lock');
      expect(since.since).toContain('locker');
      expect(since.diff?.changed).toEqual([]);
    });

    it('keeps the approval as the baseline when it is newer than the lock', () => {
      root = project();
      lock('2000-01-01T00:00:00Z');
      changeDesign();
      portal.approveDesign(identity());
      const since = portal.changedSinceReview();
      expect(since.baseline).toBe('approval');
      expect(since.diff?.changed).toEqual([]);
    });

    it('counts a spec whose storage moved as moved, not as changed', () => {
      root = project();
      const specs = captureApprovedSpecs();
      const key = Object.keys(specs).find((p) => p.includes('worker'))!;
      const old = `${path.posix.dirname(key)}/relocated/${path.posix.basename(key)}`;
      const approved = { ...specs, [old]: specs[key] };
      delete approved[key];
      const diff = diffAgainstSpecs(approved);
      expect(diff.moved).toEqual([`${old} -> ${key}`]);
      expect(diff.added).toEqual([]);
      expect(diff.removed).toEqual([]);
      expect(diff.unchangedPaths).toContain(key);
      expect(portal.diffSize(diff)).toBe(0);
    });
  });

  describe('the dev server announcement', () => {
    it('is reported only while its process is alive', () => {
      root = project();
      portal.announceDevServer('http://127.0.0.1:4100', process.pid);
      expect(new ReviewStore().devServer()).toBe('http://127.0.0.1:4100');
    });

    it('ignores the announcement of a process that is gone', async () => {
      root = project();
      const child = spawn(process.execPath, ['-e', 'process.exit(0)']);
      await new Promise((resolve) => child.on('exit', resolve));
      portal.announceDevServer('http://127.0.0.1:4101', child.pid as number);
      expect(new ReviewStore().devServer()).toBeNull();
    });

    it('is withdrawn only by the process that announced it', () => {
      root = project();
      const file = path.join(root, '.wai', '.local', 'dev-server.json');
      portal.announceDevServer('http://127.0.0.1:4102', process.pid);
      portal.withdrawDevServer(process.pid + 100000);
      expect(fs.existsSync(file)).toBe(true);
      portal.withdrawDevServer(process.pid);
      expect(fs.existsSync(file)).toBe(false);
    });
  });
});

describe('design_review.summary and review_report.fromInput', () => {
  const report: portal.ReviewReport = {
    findings: [{ ref: 'dom/worker', text: 'A wrong claim.', origin: 'new' }],
    checked: [{ ref: 'dom/worker', claim: 'the worker exists', evidence: 'src/worker.ts:1' }],
    unchecked: [{ ref: 'dom/other', claim: 'not read' }],
  };
  const review: portal.DesignReview = {
    stateId: 'sha256:abc', specs: { 'components/worker': 'd1', 'types/t': 'd2' }, by: 'agent',
    reviewer: { id: 'bot', source: 'agent' }, session: 's1', verdict: 'changes', report, at: now,
  };

  it('summary drops the per-spec digests and keeps everything else, the report included', () => {
    const summary = portal.summarizeReview(review);
    expect(summary).not.toHaveProperty('specs');
    expect(summary).toEqual({
      stateId: 'sha256:abc', by: 'agent', reviewer: { id: 'bot', source: 'agent' }, session: 's1', verdict: 'changes', report, at: now,
    });
    expect(review.specs).toEqual({ 'components/worker': 'd1', 'types/t': 'd2' });
  });

  it('summary withoutReport drops the report too, as a lock record carries it', () => {
    const summary = portal.summarizeReview(review, true);
    expect(summary).not.toHaveProperty('specs');
    expect(summary).not.toHaveProperty('report');
    expect(summary).toMatchObject({ stateId: 'sha256:abc', verdict: 'changes', session: 's1' });
  });

  it('fromInput accepts a valid report and keeps only its own fields', () => {
    const full = {
      ...report,
      findings: [{ ...report.findings[0], ruling: 'stands', extra: 1 }],
      codeExamined: ['worker'], codeNotExamined: ['other'], stray: true,
    };
    expect(portal.reviewReportFromInput(full)).toEqual({
      findings: [{ ref: 'dom/worker', text: 'A wrong claim.', origin: 'new', ruling: 'stands' }],
      checked: report.checked, unchecked: report.unchecked, codeExamined: ['worker'], codeNotExamined: ['other'],
    });
    expect(portal.reviewReportFromInput(report)).toEqual(report);
  });

  it('fromInput refuses a malformed report, naming the field', () => {
    const refusal = (v: unknown): string => {
      try { portal.reviewReportFromInput(v); } catch (e) { return (e as Error).message; }
      return 'accepted';
    };
    expect(refusal(undefined)).toContain('report is missing');
    expect(refusal({ ...report, checked: undefined })).toContain('report.checked');
    expect(refusal({ ...report, findings: [{ ref: 'a', text: 'b', origin: 'old' }] })).toContain('report.findings[0].origin');
    expect(refusal({ ...report, findings: [{ ref: '', text: 'b', origin: 'new' }] })).toContain('report.findings[0].ref');
    expect(refusal({ ...report, checked: [{ ref: 'a', claim: 'b' }] })).toContain('report.checked[0].evidence');
    expect(refusal({ ...report, unchecked: [{ ref: 'a', claim: 'b', reason: 3 }] })).toContain('report.unchecked[0].reason');
    expect(refusal({ ...report, codeExamined: 'worker' })).toContain('report.codeExamined');
    expect(refusal({ ...report, codeNotExamined: [''] })).toContain('report.codeNotExamined[0]');
  });
});

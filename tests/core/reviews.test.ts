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
      expect(portal.approvalSettings()).toEqual({ approver: 'agent', approverFrom: 'machine', agentReview: false, agentReviewFrom: 'project' });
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
        approver: 'human', approverFrom: 'project', agentReview: false, agentReviewFrom: 'default',
      });
      // reset with nothing: the override is gone.
      expect(portal.configureApproval('project', {}, true)).toMatchObject({ approverFrom: 'default', agentReviewFrom: 'default' });
      expect(new ApprovalSettingsStore().load().projects).toEqual({});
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
      try { portal.recordAgentReview(identity(), 'reviewer-bot', 's1', 'approved'); } catch (e) { thrown = e; }
      expect((thrown as { code?: string }).code).toBe('AGENT_REVIEW_NOT_ENABLED');
      expect((thrown as Error).message).toContain('wairon approval --agent-review on');
      expect(new ReviewStore().latest('agent')).toBeNull();
    });

    it('under approver agent with agent review on, an approving review by another session is the approval', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      expect(portal.lockReadiness(id, 'locker-session').missing[0]).toMatch(/No agent has reviewed/);

      const review = portal.recordAgentReview(id, 'reviewer-bot', 'reviewer-session', 'approved');
      expect(review.reviewer).toEqual({ id: 'reviewer-bot', source: 'agent' });
      expect(review.session).toBe('reviewer-session');

      const ready = portal.lockReadiness(id, 'locker-session');
      expect(ready.ready).toBe(true);
      expect(ready.agentReview?.reviewer.id).toBe('reviewer-bot');
      expect(ready.approval).toBeNull();
    });

    it('sets aside an agent review recorded by the session that asks to lock', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      portal.recordAgentReview(id, 'self', 'same-session', 'approved');
      const own = portal.lockReadiness(id, 'same-session');
      expect(own.ready).toBe(false);
      expect(own.agentReview).toBeNull();
      expect(own.missing[0]).toMatch(/another session/);
      expect(portal.lockReadiness(id, 'other-session').ready).toBe(true);
    });

    it('quotes the findings of an agent review that asked for changes', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      portal.recordAgentReview(id, 'reviewer-bot', 'r', 'changes', ['The store holds state in the orchestrator.']);
      const r = portal.lockReadiness(id, 'x');
      expect(r.ready).toBe(false);
      expect(r.agentReview?.verdict).toBe('changes');
      expect(r.missing[0]).toContain('The store holds state in the orchestrator.');
    });

    it('with approver human and agent review on, both are needed', () => {
      root = project();
      portal.configureApproval('project', { approver: 'human', agentReview: true });
      const id = identity();
      expect(portal.lockReadiness(id, 'x').missing).toHaveLength(2);
      portal.approveDesign(id);
      expect(portal.lockReadiness(id, 'x').missing).toHaveLength(1);
      portal.recordAgentReview(id, 'reviewer-bot', 'r', 'approved');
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
      expect(portal.changedSinceReview()).toEqual({ since: null, baseline: null, diff: null });
    });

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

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
import { ReviewOrchestrator } from '../../src/core/reviews.js';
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
      expect(portal.approvalSettings()).toEqual({ approver: 'human', approverFrom: 'default', agentReview: false, agentReviewFrom: 'default', reviewGate: 'error', reviewGateFrom: 'default', reviewRounds: 5, reviewRoundsFrom: 'default', notify: true, notifyFrom: 'default' });
    });

    it('takes each field from the project, else the machine, and says which level it came from', () => {
      root = project();
      portal.configureApproval('machine', { approver: 'agent', agentReview: true });
      expect(portal.approvalSettings()).toEqual({ approver: 'agent', approverFrom: 'machine', agentReview: true, agentReviewFrom: 'machine', reviewGate: 'error', reviewGateFrom: 'default', reviewRounds: 5, reviewRoundsFrom: 'default', notify: true, notifyFrom: 'default' });
      portal.configureApproval('project', { agentReview: false });
      expect(portal.approvalSettings()).toEqual({ approver: 'agent', approverFrom: 'machine', agentReview: false, agentReviewFrom: 'project', agentReviewRoot: expect.any(String), reviewGate: 'error', reviewGateFrom: 'default', reviewRounds: 5, reviewRoundsFrom: 'default', notify: true, notifyFrom: 'default' });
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
        reviewGate: 'error', reviewGateFrom: 'default', reviewRounds: 5, reviewRoundsFrom: 'default', notify: true, notifyFrom: 'default',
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
        reviewGate: 'error', reviewGateFrom: 'default', reviewRounds: 5, reviewRoundsFrom: 'default', notify: true, notifyFrom: 'default',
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
      expect(() => portal.recordAgentReview(identity(), 'reviewer', 'session', okReport())).toThrow(/agent review is off, from this project's own setting/);
    });

    it('refuses the default level', () => {
      root = project();
      expect(() => portal.configureApproval('default', { approver: 'agent' })).toThrow(/default level cannot be changed/);
    });

    it('refuses a review gate of note, and takes the gate through every level like the other fields', () => {
      root = project();
      expect(() => portal.configureApproval('project', { reviewGate: 'note' })).toThrow(/review gate is warning, error or critical/);
      expect(new ApprovalSettingsStore().load().projects).toEqual({});
      portal.configureApproval('machine', { reviewGate: 'critical' });
      expect(portal.approvalSettings()).toMatchObject({ reviewGate: 'critical', reviewGateFrom: 'machine' });
      expect(portal.approvalSettings()).not.toHaveProperty('reviewGateRoot');
      portal.configureApproval('project', { reviewGate: 'warning' });
      expect(portal.approvalSettings()).toMatchObject({ reviewGate: 'warning', reviewGateFrom: 'project', reviewGateRoot: expect.any(String) });
      // A member project without its own gate follows the family root's.
      const member = path.join(root, 'core');
      fs.mkdirSync(path.join(member, '.wai', 'specs'), { recursive: true });
      fs.writeFileSync(path.join(member, '.wai', 'project.yaml'), JSON.stringify({ schemaVersion: '1.0.0', name: 'core', projectType: 'backend', rules: {}, createdAt: now, updatedAt: now }));
      const config = JSON.parse(fs.readFileSync(path.join(root, '.wai', 'project.yaml'), 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({ ...config, members: { core: 'core' } }));
      expect(portal.approvalSettings(member)).toMatchObject({ reviewGate: 'warning', reviewGateFrom: 'family', reviewGateRoot: portal.approvalSettings().reviewGateRoot });
      // A stored gate of note (never written by configure) reads as unset.
      fs.writeFileSync(path.join(configDir, 'approval.json'), JSON.stringify({ machine: { reviewGate: 'note' }, projects: {} }));
      expect(portal.approvalSettings()).toMatchObject({ reviewGate: 'error', reviewGateFrom: 'default', reviewRounds: 5, reviewRoundsFrom: 'default', notify: true, notifyFrom: 'default' });
    });

    it('takes the desktop notification through every level, on by default', () => {
      root = project();
      expect(portal.approvalSettings()).toMatchObject({ notify: true, notifyFrom: 'default' });
      portal.configureApproval('machine', { notify: false });
      expect(portal.approvalSettings()).toMatchObject({ notify: false, notifyFrom: 'machine' });
      expect(portal.approvalSettings()).not.toHaveProperty('notifyRoot');
      portal.configureApproval('project', { notify: true });
      expect(portal.approvalSettings()).toMatchObject({ notify: true, notifyFrom: 'project', notifyRoot: expect.any(String) });
      // A member project without its own setting follows the family root's.
      const member = path.join(root, 'core');
      fs.mkdirSync(path.join(member, '.wai', 'specs'), { recursive: true });
      fs.writeFileSync(path.join(member, '.wai', 'project.yaml'), JSON.stringify({ schemaVersion: '1.0.0', name: 'core', projectType: 'backend', rules: {}, createdAt: now, updatedAt: now }));
      const config = JSON.parse(fs.readFileSync(path.join(root, '.wai', 'project.yaml'), 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({ ...config, members: { core: 'core' } }));
      expect(portal.approvalSettings(member)).toMatchObject({ notify: true, notifyFrom: 'family' });
      // A stored value that is not a boolean reads as unset.
      fs.writeFileSync(path.join(configDir, 'approval.json'), JSON.stringify({ machine: { notify: 'yes' }, projects: {} }));
      expect(portal.approvalSettings()).toMatchObject({ notify: true, notifyFrom: 'default' });
      // A change of notify alone is an override of its own; clearing it removes the override.
      portal.configureApproval('project', { notify: false });
      expect(Object.values(new ApprovalSettingsStore().load().projects)).toEqual([{ notify: false }]);
      portal.configureApproval('project', {}, true);
      expect(new ApprovalSettingsStore().load().projects).toEqual({});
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
      try { portal.recordAgentReview(identity(), 'reviewer-bot', 's1', okReport()); } catch (e) { thrown = e; }
      expect((thrown as { code?: string }).code).toBe('AGENT_REVIEW_NOT_ENABLED');
      expect((thrown as Error).message).toContain('wairon approval --agent-review on');
      expect(new ReviewStore().latest('agent')).toBeNull();
    });

    it('under approver agent with agent review on, an approving review by another session is the approval', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      expect(portal.lockReadiness(id, 'locker-session').missing[0]).toMatch(/No agent has reviewed/);

      const review = portal.recordAgentReview(id, 'reviewer-bot', 'reviewer-session', okReport());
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
      portal.recordAgentReview(before, 'reviewer-bot', 'reviewer-session', okReport());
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
      portal.recordAgentReview(id, 'self', 'same-session', okReport());
      const own = portal.lockReadiness(id, 'same-session');
      expect(own.ready).toBe(true);
      expect(own.agentReview?.session).toBe('same-session');
      expect(portal.lockReadiness(id, 'other-session').ready).toBe(true);
    });

    it('names each blocking finding of an agent review that asks for changes, with its number and the ignore command', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      const review = portal.recordAgentReview(id, 'reviewer-bot', 'r', okReport([
        { ref: 'dom/worker', text: 'The store holds state in the orchestrator.', severity: 'error', origin: 'new' },
        { ref: 'dom/style', text: 'A clumsy name.', severity: 'note', origin: 'new' },
      ]));
      expect(review.verdict).toBe('changes');
      const r = portal.lockReadiness(id, 'x');
      expect(r.ready).toBe(false);
      expect(r.agentReview?.verdict).toBe('changes');
      expect(r.missing).toHaveLength(1);
      expect(r.missing[0]).toContain('Finding 1 [R1.1] (error) dom/worker: The store holds state in the orchestrator.');
      expect(r.missing[0]).toContain(`wairon review ignore 1 --review ${review.at}`);
      expect(r.missing.join(' ')).not.toContain('dom/style');
    });

    it('derives the verdict from the findings against the review gate, on record and on every read', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      // A note and a warning do not block under the default gate (error).
      const review = portal.recordAgentReview(id, 'bot', 'r', okReport([
        { ref: 'a', text: 'wording', severity: 'note', origin: 'new' },
        { ref: 'b', text: 'a gap', severity: 'warning', origin: 'new' },
      ]));
      expect(review.verdict).toBe('approved');
      expect(portal.lockReadiness(id).ready).toBe(true);
      // Lowering the gate to warning changes the answer without a new review.
      portal.configureApproval('project', { reviewGate: 'warning' });
      const lowered = portal.lockReadiness(id);
      expect(lowered.ready).toBe(false);
      expect(lowered.agentReview?.verdict).toBe('changes');
      expect(lowered.missing).toHaveLength(1);
      expect(lowered.missing[0]).toContain('Finding 1 [R1.1] (warning) b: a gap');
      // Raising it to critical clears an error finding.
      const second = portal.recordAgentReview(id, 'bot', 'r', okReport([{ ref: 'c', text: 'broken', severity: 'error', origin: 'new' }]));
      expect(second).toMatchObject({ round: 2, kind: 'delta' });
      expect(portal.lockReadiness(id).ready).toBe(false);
      portal.configureApproval('project', { reviewGate: 'critical' });
      // It approves now, from a delta round: the sweep round is what is still owed.
      const swept = portal.lockReadiness(id);
      expect(swept.agentReview?.verdict).toBe('approved');
      expect(swept.ready).toBe(false);
      expect(swept.series?.next).toBe('sweep');
      expect(swept.missing).toHaveLength(1);
      expect(swept.missing[0]).toContain('a sweep round is owed');
      expect(portal.recordAgentReview(id, 'bot', 'r', okReport())).toMatchObject({ round: 3, kind: 'sweep', verdict: 'approved' });
      expect(portal.lockReadiness(id).ready).toBe(true);
    });

    it('reads a finding without a severity as error', () => {
      const finding: portal.ReviewFinding = { ref: 'a', text: 'old', origin: 'new' };
      expect(portal.findingBlocks(finding, 'error')).toBe(true);
      expect(portal.findingBlocks(finding, 'critical')).toBe(false);
      expect(portal.findingBlocks({ ...finding, ruling: { by: 'me', at: now } }, 'note')).toBe(false);
      expect(portal.blockingFindings(okReport([finding, { ...finding, severity: 'note' }, { ...finding, severity: 'critical' }]), 'error')).toEqual([0, 2]);
    });

    it('stores the findings sorted: security first, then severity, highest first, otherwise in the given order', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const review = portal.recordAgentReview(identity(), 'bot', 'r', okReport([
        { ref: 'n1', text: 'a note', severity: 'note', origin: 'new' },
        { ref: 'e1', text: 'an error', severity: 'error', origin: 'new' },
        { ref: 'w1', text: 'a warning', severity: 'warning', origin: 'new', security: true },
        { ref: 'c1', text: 'critical', severity: 'critical', origin: 'new' },
        { ref: 'e2', text: 'another error', severity: 'error', origin: 'new' },
        { ref: 's1', text: 'security note', severity: 'note', origin: 'new', security: true },
      ]));
      const order = ['w1', 's1', 'c1', 'e1', 'e2', 'n1'];
      expect(review.report?.findings.map((f) => f.ref)).toEqual(order);
      expect(new ReviewStore().latest('agent')?.report?.findings.map((f) => f.ref)).toEqual(order);
    });

    it('refuses a report whose finding carries a ruling (REVIEW_RULING_SENT), and one that accounts for nothing, storing nothing', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      const thrown = (fn: () => unknown): { code?: string; message: string } | undefined => {
        try { fn(); } catch (e) { return e as { code?: string; message: string }; }
        return undefined;
      };
      const sent = thrown(() => portal.recordAgentReview(id, 'bot', 'r', okReport([
        { ref: 'dom/worker', text: 'A thing.', severity: 'error', origin: 'recurrence', ruling: { by: 'bot', at: now, reason: 'stands' } },
      ])));
      expect(sent?.code).toBe('REVIEW_RULING_SENT');
      expect(sent?.message).toContain('report.findings[0].ruling (dom/worker: A thing.)');
      expect(thrown(() => portal.recordAgentReview(id, 'bot', 'r', { findings: [], checked: [], unchecked: [] }))?.code).toBe('REVIEW_UNACCOUNTED');
      expect(new ReviewStore().latest('agent')).toBeNull();
      // A report of changes with no finding is no longer refused: its verdict is approved.
      expect(portal.recordAgentReview(id, 'bot', 'r', okReport()).verdict).toBe('approved');
    });

    it('carries a human ruling onto an identical finding of the next review, once, and lets a changed one open again', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      const same = { ref: 'dom/a', spec: 'worker', text: 'Same claim.', severity: 'error' as const, origin: 'new' as const };
      const first = portal.recordAgentReview(id, 'bot', 'r', okReport([same, { ...same, ref: 'dom/b', text: 'Will change.' }]));
      const ruled = portal.ruleFindings(id, first.at, [{ index: 0, reason: 'a false positive' }, { index: 1 }], false, undefined, { id: 'robbe', source: 'git' });
      expect(ruled.verdict).toBe('approved');
      const second = portal.recordAgentReview(id, 'bot', 'r', okReport([
        same, same, { ...same, ref: 'dom/b', text: 'Changed wording.' },
      ]));
      const findings = second.report?.findings ?? [];
      expect(findings[0].ruling).toMatchObject({ by: 'robbe', reason: 'a false positive', via: 'carried' });
      // The earlier ruling is carried at most once: the second identical finding stays open.
      expect(findings[1].ruling).toBeUndefined();
      // A finding changed in its text is open again.
      expect(findings[2].ruling).toBeUndefined();
      expect(second.verdict).toBe('changes');
      // A severity change is a change too.
      portal.ruleFindings(id, second.at, [{ index: 1 }, { index: 2 }]);
      const third = portal.recordAgentReview(id, 'bot', 'r', okReport([{ ...same, severity: 'critical' }]));
      expect(third.report?.findings[0].ruling).toBeUndefined();
    });

    it('refuses a human Approve while the agent review of this identity names a blocking finding (REVIEW_FINDINGS_OPEN)', () => {
      root = project();
      portal.configureApproval('project', { approver: 'human', agentReview: true });
      const id = identity();
      // No agent review of this identity yet: not refused here.
      expect(portal.approveDesign(id).verdict).toBe('approved');
      const review = portal.recordAgentReview(id, 'bot', 'r', okReport([
        { ref: 'dom/a', text: 'Broken.', severity: 'critical', origin: 'new', security: true },
        { ref: 'dom/b', text: 'Wording.', severity: 'note', origin: 'new' },
      ]));
      let thrown: { code?: string; message: string } | undefined;
      try { portal.approveDesign(id); } catch (e) { thrown = e as { code?: string; message: string }; }
      expect(thrown?.code).toBe('REVIEW_FINDINGS_OPEN');
      expect(thrown?.message).toContain('1 [R1.1] (critical, security) dom/a: Broken.');
      expect(thrown?.message).toContain(`wairon review ignore 1 --review ${review.at}`);
      expect(thrown?.message).not.toContain('dom/b');
      // Ignored, it no longer blocks.
      portal.ruleFindings(id, review.at, [{ index: 0, reason: 'decided knowingly' }]);
      expect(portal.approveDesign(id).verdict).toBe('approved');
      // The settings a caller passes are the ones judged: with agent review off nothing is refused.
      portal.ruleFindings(id, review.at, [{ index: 0 }], true);
      expect(() => portal.approveDesign(id)).toThrow(/REVIEW_FINDINGS_OPEN/);
      const off = { ...portal.approvalSettings(), agentReview: false };
      expect(portal.approveDesign(id, undefined, undefined, off).verdict).toBe('approved');
    });

    it('rules on several findings at once, records who and why, and undoes rulings', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      const review = portal.recordAgentReview(id, 'bot', 'r', okReport([
        { ref: 'a', text: 'one', severity: 'error', origin: 'new' },
        { ref: 'b', text: 'two', severity: 'error', origin: 'new' },
        { ref: 'c', text: 'three', severity: 'warning', origin: 'new' },
      ]));
      const ruled = portal.ruleFindings(id, review.at, [{ index: 0, reason: 'false positive' }, { index: 1 }], false, undefined, { id: 'host-user', source: 'hosted' });
      expect(ruled.report?.findings[0].ruling).toMatchObject({ by: 'host-user [authenticated]', reason: 'false positive' });
      expect(ruled.report?.findings[0].ruling?.via).toBeUndefined();
      expect(ruled.report?.findings[1].ruling).toMatchObject({ by: 'host-user [authenticated]' });
      expect(ruled.report?.findings[1].ruling).not.toHaveProperty('reason');
      expect(ruled.report?.findings[2].ruling).toBeUndefined();
      expect(ruled.verdict).toBe('approved');
      // Only the rulings changed: identity, reviewer, session and time stay.
      const stored = new ReviewStore().latest('agent');
      expect(stored).toMatchObject({ stateId: id, at: review.at, session: 'r', reviewer: { id: 'bot' } });
      expect(portal.lockReadiness(id).ready).toBe(true);
      // Undo: open again; an undo of a finding without a ruling leaves it as it is.
      const undone = portal.ruleFindings(id, review.at, [{ index: 1 }, { index: 2 }], true);
      expect(undone.report?.findings[0].ruling).toBeDefined();
      expect(undone.report?.findings[1].ruling).toBeUndefined();
      expect(undone.report?.findings[2].ruling).toBeUndefined();
      expect(undone.verdict).toBe('changes');
      expect(portal.lockReadiness(id).missing[0]).toContain('Finding 2 [R1.2] (error) b: two');
    });

    it('refuses a ruling with no review, on a stale review, or on an unknown position, writing nothing', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      const code = (fn: () => unknown): string | undefined => {
        try { fn(); } catch (e) { return (e as { code?: string }).code; }
        return undefined;
      };
      expect(code(() => portal.ruleFindings(id, now, [{ index: 0 }]))).toBe('RULING_REVIEW_MISSING');
      const review = portal.recordAgentReview(id, 'bot', 'r', okReport([{ ref: 'a', text: 'one', severity: 'error', origin: 'new' }]));
      // Another recorded time: a newer review replaced the one shown.
      expect(code(() => portal.ruleFindings(id, '2000-01-01T00:00:00Z', [{ index: 0 }]))).toBe('RULING_REVIEW_STALE');
      let unknown: Error | undefined;
      try { portal.ruleFindings(id, review.at, [{ index: 0 }, { index: 3 }]); } catch (e) { unknown = e as Error; }
      expect((unknown as { code?: string } | undefined)?.code).toBe('RULING_FINDING_UNKNOWN');
      expect(unknown?.message).toContain('holds 1 finding');
      expect(unknown?.message).toContain('no finding 4');
      expect(new ReviewStore().latest('agent')?.report?.findings[0].ruling).toBeUndefined();
      // The design moved since the review: a new review is owed.
      changeDesign();
      expect(code(() => portal.ruleFindings(identity(), review.at, [{ index: 0 }]))).toBe('RULING_REVIEW_STALE');
    });

    it('refuses a ruling whose save finds the stored review replaced (the swap answers false)', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      const review = portal.recordAgentReview(id, 'bot', 'r', okReport([{ ref: 'a', text: 'one', severity: 'error', origin: 'new' }]));
      class RacedStore extends ReviewStore {
        override swap(): boolean { return false; }
      }
      const orchestrator = new ReviewOrchestrator(new RacedStore());
      let thrown: { code?: string } | undefined;
      try { orchestrator.ruleFindings(id, review.at, [{ index: 0 }]); } catch (e) { thrown = e as { code?: string }; }
      expect(thrown?.code).toBe('RULING_REVIEW_STALE');
      expect(new ReviewStore().latest('agent')?.report?.findings[0].ruling).toBeUndefined();
    });

    it('swaps the agent review only while the stored one is the one expected', () => {
      root = project();
      portal.configureApproval('project', { approver: 'agent', agentReview: true });
      const id = identity();
      const store = new ReviewStore();
      const review = portal.recordAgentReview(id, 'bot', 'r', okReport([{ ref: 'a', text: 'one', severity: 'error', origin: 'new' }]));
      const held = store.latest('agent') as portal.DesignReview;
      expect(store.swap({ ...held, session: 'changed' }, id, '2000-01-01T00:00:00Z')).toBe(false);
      expect(store.swap({ ...held, session: 'changed' }, 'sha256:other', review.at)).toBe(false);
      expect(store.latest('agent')?.session).toBe('r');
      expect(store.swap({ ...held, session: 'changed' }, held.stateId, review.at)).toBe(true);
      expect(store.latest('agent')?.session).toBe('changed');
    });

    it('reads a ruling stored as plain text as one by unknown at the review\'s time', () => {
      root = project();
      const id = identity();
      fs.mkdirSync(path.join(root, '.wai', '.local', 'reviews'), { recursive: true });
      fs.writeFileSync(path.join(root, '.wai', '.local', 'reviews', 'agent.yaml'), [
        `stateId: ${id}`, 'specs: {}', 'by: agent', 'reviewer:', '  id: old-bot', '  source: agent', 'verdict: approved',
        'report:', '  findings:', '    - ref: a', '      text: old', '      origin: new', '      ruling: The design stands.',
        '  checked: []', '  unchecked: []', `at: '${now}'`, '',
      ].join('\n'));
      const loaded = new ReviewStore().latest('agent');
      expect(loaded?.report?.findings[0].ruling).toEqual({ by: 'unknown', at: now, reason: 'The design stands.' });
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
      portal.recordAgentReview(id, 'reviewer-bot', 'r', okReport());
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

    it('is named by the readiness as the dev page, and absent while none runs', () => {
      root = project();
      expect(portal.lockReadiness(identity())).not.toHaveProperty('devPage');
      portal.announceDevServer('http://127.0.0.1:4103', process.pid);
      const readiness = portal.lockReadiness(identity());
      expect(readiness.devPage).toBe('http://127.0.0.1:4103');
      expect(readiness.missing.join(' ')).toContain('the dev page (http://127.0.0.1:4103)');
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
    findings: [{ ref: 'dom/worker', text: 'A wrong claim.', severity: 'error', origin: 'new' }],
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
      findings: [{ ...report.findings[0], spec: 'worker', security: true, extra: 1 }],
      codeExamined: ['worker'], codeNotExamined: ['other'], stray: true,
    };
    expect(portal.reviewReportFromInput(full)).toEqual({
      findings: [{ ref: 'dom/worker', spec: 'worker', text: 'A wrong claim.', severity: 'error', security: true, origin: 'new' }],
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
    expect(refusal({ ...report, findings: [{ ref: 'a', text: 'b', severity: 'error', origin: 'old' }] })).toContain('report.findings[0].origin');
    expect(refusal({ ...report, findings: [{ ref: '', text: 'b', severity: 'error', origin: 'new' }] })).toContain('report.findings[0].ref');
    expect(refusal({ ...report, findings: [{ ref: 'a', text: 'b', origin: 'new' }] })).toContain('report.findings[0].severity');
    expect(refusal({ ...report, findings: [{ ref: 'a', text: 'b', severity: 'blocker', origin: 'new' }] })).toContain('report.findings[0].severity');
    expect(refusal({ ...report, findings: [{ ref: 'a', text: 'b', severity: 'note', security: 'yes', origin: 'new' }] })).toContain('report.findings[0].security');
    expect(refusal({ ...report, checked: [{ ref: 'a', claim: 'b' }] })).toContain('report.checked[0].evidence');
    expect(refusal({ ...report, unchecked: [{ ref: 'a', claim: 'b', reason: 3 }] })).toContain('report.unchecked[0].reason');
    expect(refusal({ ...report, codeExamined: 'worker' })).toContain('report.codeExamined');
    expect(refusal({ ...report, codeNotExamined: [''] })).toContain('report.codeNotExamined[0]');
  });

  it('fromInput refuses a finding that carries a ruling with REVIEW_RULING_SENT, naming the finding and the field', () => {
    let thrown: { code?: string; message: string } | undefined;
    try {
      portal.reviewReportFromInput({ ...report, findings: [report.findings[0], { ...report.findings[0], ref: 'dom/x', ruling: 'stands' }] });
    } catch (e) { thrown = e as { code?: string; message: string }; }
    expect(thrown?.code).toBe('REVIEW_RULING_SENT');
    expect(thrown?.message).toContain('report.findings[1].ruling (dom/x: A wrong claim.)');
    expect(thrown?.message).not.toContain('report.findings[0]');
  });
});

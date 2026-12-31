import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { routeData } from '../../src/server/http.js';
import { registerLocalDevProject } from '../../src/server/local-dev-registration.js';
import { bootstrapInstance } from '../../src/server/instance-bootstrap.js';
import { startDevSession } from '../../src/server/web-session.js';
import { approval, approve, configure, family, familyProblem, findings, origin, producers, review, ruleFindings, run, settings } from '../../src/server/dev-commands.js';
import { recordAgentReview as recordCoreAgentReview } from '../../src/core/index.js';
import { devStatus } from '../../src/server/webproject.js';
import { devCommandsFor } from '../../src/commands/host.js';
import { configureInstance as hostedConfigureInstance, configureProject as hostedConfigureProject, settings as hostedSettings } from '../../src/server/approval-policy.js';
import { lockProject as lifecycleLock, readiness as lifecycleReadiness } from '../../src/server/projectlifecycle.js';
import { dispatchProjectLifecycleTool } from '../../src/server/request.js';
import { cloneProject } from '../../src/core/index.js';
import type { DevCommandResult, DevCommands, DevFamilyCommand } from '../../src/server/dev-commands.js';
import { runWithProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, saveSystemSpec, saveSpec, saveComponentSpec } from '../../src/core/specs.js';
import { captureApprovedSpecs } from '../../src/core/approval.js';
import { writeLockRecord } from '../../src/core/lockfile.js';
import type { LockRecord } from '../../src/core/lockfile.js';
import { computeApprovalId } from '../../src/core/validation.js';
import { channelsForWebMutation } from '../../src/server/realtime.js';
import type { HostConfig } from '../../src/server/types.js';
import type { SubsystemSpec, ComponentSpec } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// dev_cockpit_orchestrator + the dev routes (sdd_host): the review, the human's
// Approve, the approval settings, and the commands the CLI hands the server.
// Local development server only. The settings file is redirected to a temp folder.
// ---------------------------------------------------------------------------

const now = '2026-09-11T10:00:00Z';

function makeProject(root: string): void {
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', name: 'cockpit-sys', projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {}, createdAt: now, updatedAt: now,
  }));
  runWithProjectRoot(root, () => {
    saveSystemSpec({
      schemaVersion: '1.0.0', name: 'cockpit-sys', vision: 'a cockpit fixture',
      boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now,
    });
    saveSpec('subsystem', {
      id: 'dom', name: 'dom', description: 'the domain', parentSystem: 'cockpit-sys',
      publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now,
    } as SubsystemSpec);
    saveComponentSpec({
      id: 'worker', name: 'Worker', description: 'a worker component', subsystem: 'dom',
      componentType: 'Orchestrator', dependsOn: [], owns: [], status: 'draft', createdAt: now, updatedAt: now,
    } as ComponentSpec);
  });
  invalidateSpecCache();
}

/** What a successful CLI lock leaves behind: a lock record covering the design. */
function writeLock(root: string, by: LockRecord['lockedBy'] = { id: 'locker <l@example.com>', source: 'git' }): void {
  runWithProjectRoot(root, () => {
    invalidateSpecCache();
    const record: LockRecord = {
      stateId: computeApprovalId(),
      lockedAt: '2026-09-12T08:00:00Z',
      lockedBy: by,
      validatorVersion: 'test',
      validationResult: { valid: true, errors: 0, warnings: 0 },
      status: 'ready',
      specs: captureApprovedSpecs(),
      format: 4, parts: {},
      children: {},
    };
    writeLockRecord(record);
  });
}

const ok = (command: string, output: string[] = []): DevCommandResult => ({ command, ok: true, output });

describe('dev cockpit (sdd_host)', () => {
  let dataDir: string;
  let root: string;
  let cfg: HostConfig;
  let session: string;
  let calls: { name: string; state?: string }[];
  let lockImpl: () => Promise<DevCommandResult>;
  let gate: Promise<void> | null;
  let familyCalls: DevFamilyCommand[];
  let configDir: string;
  let savedConfig: string | undefined;

  const commands = (): DevCommands => ({
    lock: (_at, state) => { calls.push({ name: 'lock', state }); return lockImpl(); },
    generate: async () => { calls.push({ name: 'generate' }); if (gate) await gate; return ok('generate', ['generated']); },
    doctor: async () => { calls.push({ name: 'doctor' }); return ok('doctor', ['\u001b[32mhealthy\u001b[39m']); },
    upgrade: async () => ok('upgrade'),
    invocation: 'wairon',
    family: async (c) => { calls.push({ name: c.action }); familyCalls.push(c); if (gate) await gate; return ok(c.action, ['\u001b[1mplanned\u001b[22m']); },
  });

  beforeEach(() => {
    savedConfig = process.env.WAIRON_CONFIG_DIR;
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-cockpit-cfg-'));
    process.env.WAIRON_CONFIG_DIR = configDir;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-cockpit-data-'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-cockpit-proj-'));
    makeProject(root);
    cfg = {
      host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir,
      authEnabled: false, devMode: true, devCommands: commands(),
    };
    registerLocalDevProject(cfg, 'local', root);
    bootstrapInstance(cfg);
    session = startDevSession(cfg);
    calls = [];
    familyCalls = [];
    gate = null;
    lockImpl = async () => { writeLock(root); return ok('lock', ['Specs locked']); };
  });
  afterEach(() => {
    if (savedConfig === undefined) delete process.env.WAIRON_CONFIG_DIR; else process.env.WAIRON_CONFIG_DIR = savedConfig;
    for (const d of [dataDir, root, configDir]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* windows file locks */ }
    }
  });

  const identity = (at: string = root): string => runWithProjectRoot(at, () => {
    invalidateSpecCache();
    const id = computeApprovalId();
    return `${id.algorithm}:${id.digest}`;
  });

  describe('review', () => {
    it('shows no baseline for a design never approved or locked, with what the lock still needs', () => {
      const state = review(cfg, session);
      expect(state.member).toBeNull();
      expect(state.changed.baseline).toBeNull();
      expect(state.readiness.ready).toBe(false);
      expect(state.readiness.missing.length).toBeGreaterThan(0);
      expect(state.readiness.settings.approver).toBe('human');
    });

    it('shows the specs and components changed since the last lock', () => {
      writeLock(root);
      runWithProjectRoot(root, () => {
        saveComponentSpec({
          id: 'worker', name: 'Worker', description: 'a worker component that changed', subsystem: 'dom',
          componentType: 'Orchestrator', dependsOn: [], owns: [], status: 'draft', createdAt: now, updatedAt: now,
        } as ComponentSpec);
      });
      invalidateSpecCache();
      const state = review(cfg, session);
      expect(state.changed.baseline).toBe('lock');
      expect(state.changed.diff?.changed.some((p) => p.includes('worker'))).toBe(true);
      expect(state.changedComponents).toEqual(['worker']);
      // Each changed spec carries its current design digest, keyed as the diff names it.
      const named = [...state.changed.diff!.added, ...state.changed.diff!.changed];
      expect(Object.keys(state.specDigests).sort()).toEqual([...named].sort());
      const current = runWithProjectRoot(root, () => captureApprovedSpecs(root));
      for (const [p, digest] of Object.entries(state.specDigests)) expect(digest).toBe(current[p]);
    });

    it('carries no spec digests without a baseline', () => {
      expect(review(cfg, session).specDigests).toEqual({});
    });

    it('is refused outside the local development server', () => {
      expect(() => review({ ...cfg, devMode: false }, session)).toThrow(/not the local development server/);
    });
  });

  describe('ruleFindings', () => {
    /** Turn agent review on for the served project and record a review of the design as it stands with two findings. */
    const recordTwo = () => {
      configure(cfg, session, 'project', { agentReview: true });
      return runWithProjectRoot(root, () => recordCoreAgentReview(identity(), 'reviewer-agent', 's-1', {
        findings: [
          { ref: 'dom/worker', text: 'First.', origin: 'new', severity: 'error' },
          { ref: 'dom/worker', text: 'Second.', origin: 'new', severity: 'warning' },
        ],
        checked: [{ ref: 'dom', claim: 'dom holds', evidence: 'specs' }],
        unchecked: [],
      }));
    };

    it('ignores findings in bulk with their reasons, then restores one with undo', () => {
      const recorded = recordTwo();
      expect(recorded.verdict).toBe('changes');
      const ruled = ruleFindings(cfg, session, recorded.at, [{ index: 0, reason: 'accepted' }, { index: 1, reason: 'wording' }]);
      expect(ruled.verdict).toBe('approved');
      expect(ruled.report!.findings.map((f) => f.ruling?.reason)).toEqual(['accepted', 'wording']);
      expect(review(cfg, session).readiness.agentReview?.verdict).toBe('approved');
      const restored = ruleFindings(cfg, session, recorded.at, [{ index: 0 }], true);
      expect(restored.verdict).toBe('changes');
      expect(restored.report!.findings[0].ruling).toBeUndefined();
    });

    it('refuses a stale review and a position it does not hold, and outside the local development server', () => {
      const recorded = recordTwo();
      expect(() => ruleFindings(cfg, session, '2026-01-01T00:00:00.000Z', [{ index: 0 }])).toThrow(/RULING_REVIEW_STALE/);
      expect(() => ruleFindings(cfg, session, recorded.at, [{ index: 4 }])).toThrow(/RULING_FINDING_UNKNOWN/);
      expect(() => ruleFindings({ ...cfg, devMode: false }, session, recorded.at, [{ index: 0 }])).toThrow(/not the local development server/);
      expect(() => ruleFindings(cfg, session, recorded.at, [{ index: 0 }], false, 'nope')).toThrow(/no member project of that alias/);
    });
  });

  describe('the project\'s own approval settings on the dev server (R4.2)', () => {
    it('sdd_lock and sdd_await_review judge by the settings `wairon approval` sets for the checkout, never the instance default', async () => {
      configure(cfg, session, 'project', { approver: 'agent', agentReview: true });
      expect(hostedSettings(cfg, 'local')).toMatchObject({ approver: 'agent', agentReview: true });
      // The agent's lock (sdd_lock on the dev /mcp) is refused for want of the agent review the project asks for.
      expect(() => lifecycleLock(cfg, session, 'local', 'claude-code')).toThrow(/agent review|No agent has reviewed/i);
      expect(fs.existsSync(path.join(root, '.wai', 'lock.json'))).toBe(false);
      // The wait reads the same settings.
      const ready = await lifecycleReadiness(cfg, session, 'local');
      expect(ready.ready).toBe(false);
      expect(ready.settings).toMatchObject({ approver: 'agent', agentReview: true });
    });

    it('the settings writers write what the readers read: the project write is the checkout\'s own, the instance default is refused (R4.2)', () => {
      const written = hostedConfigureProject(cfg, session, 'local', { approver: 'agent', agentReview: true });
      expect(written).toMatchObject({ approver: 'agent', agentReview: true });
      // Every reader on the dev server reads the write back: the dev page, the lifecycle, the checkout.
      expect(settings(cfg, session)).toMatchObject({ approver: 'agent', approverFrom: 'project', agentReview: true });
      expect(hostedSettings(cfg, 'local')).toMatchObject({ approver: 'agent', agentReview: true });
      // Nothing was written to the hosted policy the dev server never reads.
      const policy = path.join(dataDir, 'approval-policy.json');
      expect(fs.existsSync(policy) ? fs.readFileSync(policy, 'utf8') : '').not.toContain('"local"');
      // A reset through the same writer is read back too.
      hostedConfigureProject(cfg, session, 'local', {}, true);
      expect(settings(cfg, session)).toMatchObject({ approver: 'human', agentReview: false });
      // The instance default holds nowhere on the dev server: refused, writing nothing.
      expect(() => hostedConfigureInstance(cfg, session, { approver: 'agent' })).toThrow(/no instance approval default/);
      expect(settings(cfg, session).approver).toBe('human');
    });

    it('a lock of a served tree holding the L0 and nothing below it writes nothing (R5.9)', () => {
      for (const entry of fs.readdirSync(path.join(root, '.wai', 'specs'), { withFileTypes: true })) {
        if (entry.isDirectory()) fs.rmSync(path.join(root, '.wai', 'specs', entry.name), { recursive: true, force: true });
      }
      invalidateSpecCache();
      const outcome = lifecycleLock(cfg, session, 'local', 'claude-code');
      expect(outcome).toMatchObject({ status: 'completed', nothingToApprove: true });
      expect(fs.existsSync(path.join(root, '.wai', 'lock.json'))).toBe(false);
    });

    it('a timed-out wait answers in the local wording, never the hosted one (R4.9)', async () => {
      const answer = await dispatchProjectLifecycleTool(cfg, session, 'local', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sdd_await_review', arguments: { timeoutSeconds: 1 } } });
      const text = JSON.stringify(answer?.result);
      expect(text).toContain('dev page');
      expect(text).toContain('wairon review approve');
      expect(text).not.toContain("project's review page");
      expect(text).not.toContain('sdd_host_lock_project');
    }, 30_000);
  });

  describe('approve', () => {
    it('records the human approval of the design as it stands, so the readiness turns ready', () => {
      const approved = approve(cfg, session, review(cfg, session).readiness.stateId);
      expect(approved.by).toBe('human');
      expect(approved.stateId).toBe(identity());
      const state = review(cfg, session);
      expect(state.readiness.ready).toBe(true);
      expect(state.readiness.approval?.stateId).toBe(identity());
    });

    it('refuses the design the review showed once it moved, recording nothing, and approves the new one when it is shown (R1)', () => {
      const shown = review(cfg, session).readiness.stateId;
      // Another tab, an agent or an editor changes the design between the review and the Approve.
      runWithProjectRoot(root, () => {
        saveComponentSpec({
          id: 'worker', name: 'Worker', description: 'moved after the review was shown', subsystem: 'dom',
          componentType: 'Orchestrator', dependsOn: [], owns: [], status: 'draft', createdAt: now, updatedAt: now,
        } as ComponentSpec);
      });
      invalidateSpecCache();
      let refusal: (Error & { code?: string; stateId?: string }) | undefined;
      try { approve(cfg, session, shown); } catch (err) { refusal = err as Error & { code?: string; stateId?: string }; }
      expect(refusal?.code).toBe('REVIEW_STATE_MOVED');
      expect(refusal?.name).toBe('ReviewError');
      expect(refusal?.stateId).toBe(identity());
      expect(refusal?.stateId).not.toBe(shown);
      const after = review(cfg, session);
      expect(after.readiness.approval).toBeNull();
      expect(after.readiness.stateId).toBe(identity());
      // Shown again, the new design is the one approved.
      expect(approve(cfg, session, after.readiness.stateId).stateId).toBe(identity());
      expect(review(cfg, session).readiness.ready).toBe(true);
    });

    it('stops counting once the design moved', () => {
      approve(cfg, session, identity());
      runWithProjectRoot(root, () => {
        saveComponentSpec({
          id: 'worker', name: 'Worker', description: 'moved after the approval', subsystem: 'dom',
          componentType: 'Orchestrator', dependsOn: [], owns: [], status: 'draft', createdAt: now, updatedAt: now,
        } as ComponentSpec);
      });
      invalidateSpecCache();
      expect(review(cfg, session).readiness.ready).toBe(false);
    });

    it('is refused outside the local development server', () => {
      expect(() => approve({ ...cfg, devMode: false }, session, identity())).toThrow(/not the local development server/);
    });
  });

  describe('findings', () => {
    it('answers the served project\'s findings as the lock judges them, read off the serving thread', async () => {
      const pending = findings(cfg, session);
      // The serving thread stays free meanwhile: the approval state answers before the findings do.
      expect(approval(cfg, session).approved).toBe(false);
      const result = await pending;
      expect(Array.isArray(result.issues)).toBe(true);
      expect(typeof result.valid).toBe('boolean');
    }, 60_000);

    it('is refused outside the local development server', async () => {
      await expect(findings({ ...cfg, devMode: false }, session)).rejects.toThrow(/not the local development server/);
    });
  });

  describe('settings and configure', () => {
    it('answers the settings in force, then the ones a toggle changed, each with its level', () => {
      const before = settings(cfg, session);
      expect(before.approver).toBe('human');
      expect(before.agentReview).toBe(false);
      const after = configure(cfg, session, 'project', { agentReview: true });
      expect(after.agentReview).toBe(true);
      expect(after.agentReviewFrom).toBe('project');
      expect(settings(cfg, session).agentReview).toBe(true);
      expect(configure(cfg, session, 'project', {}, true).agentReview).toBe(false);
    });

    it('is refused outside the local development server', () => {
      const hosted = { ...cfg, devMode: false };
      expect(() => settings(hosted, session)).toThrow(/not the local development server/);
      expect(() => configure(hosted, session, 'project', { agentReview: true })).toThrow(/not the local development server/);
    });
  });

  describe('run', () => {
    it('runs a handed command and answers its output with colour codes removed', async () => {
      const out = await run(cfg, session, 'doctor');
      expect(out).toEqual({ command: 'doctor', ok: true, output: ['healthy'] });
    });

    it('runs a lock for the whole design, handed the identity the page showed, and refuses one that names none (R1.1)', async () => {
      await expect(run(cfg, session, 'lock')).rejects.toThrow(/names the identity of the review it shows/);
      expect(calls).toEqual([]);
      await run(cfg, session, 'lock', undefined, identity());
      expect(calls).toEqual([{ name: 'lock', state: identity() }]);
    });

    it('refuses an unknown command', async () => {
      await expect(run(cfg, session, 'rm-rf')).rejects.toThrow(/cannot run/);
    });

    it('refuses a second command while one runs, then runs again', async () => {
      let release!: () => void;
      gate = new Promise<void>((r) => { release = r; });
      const first = run(cfg, session, 'generate');
      await expect(run(cfg, session, 'doctor')).rejects.toThrow(/cannot run/);
      release();
      expect((await first).ok).toBe(true);
      expect((await run(cfg, session, 'doctor')).ok).toBe(true);
    });

    it('is refused outside the local development server and without handed commands', async () => {
      await expect(run({ ...cfg, devMode: false }, session, 'generate')).rejects.toThrow(/cannot run/);
      await expect(run({ ...cfg, devCommands: undefined }, session, 'generate')).rejects.toThrow(/cannot run/);
    });
  });

  describe('family', () => {
    const cmd = (c: Partial<DevFamilyCommand> & Pick<DevFamilyCommand, 'action'>): DevFamilyCommand =>
      ({ args: [], options: {}, report: false, ...c });

    it('runs a checked family command and answers its output with colour codes removed', async () => {
      const command = cmd({ action: 'member-add', args: ['admin', '../admin'], options: { project: 'true', description: 'the admin app' }, report: true });
      const out = await family(cfg, session, command);
      expect(out).toEqual({ command: 'member add', ok: true, output: ['planned'] });
      expect(familyCalls).toEqual([command]);
    });

    it('checks the shape: arguments, options, leading dashes and the preview', () => {
      expect(familyProblem(cmd({ action: 'member-promote', args: ['billing'], options: { id: 'billing-svc' }, report: true }))).toBeUndefined();
      expect(familyProblem(cmd({ action: 'externals-pin' }))).toBeUndefined();
      expect(familyProblem(cmd({ action: 'nope' as DevFamilyCommand['action'] }))).toMatch(/not a family command/);
      expect(familyProblem(cmd({ action: 'member-move', args: ['only-one'] }))).toMatch(/takes 2 argument/);
      expect(familyProblem(cmd({ action: 'externals-pin', args: ['a', 'b'] }))).toMatch(/takes 0 to 1/);
      expect(familyProblem(cmd({ action: 'member-adopt', args: ['--yes'] }))).toMatch(/starts with "-"/);
      expect(familyProblem(cmd({ action: 'member-update', args: ['x'], options: { ref: '-rf' } }))).toMatch(/starts with "-"/);
      expect(familyProblem(cmd({ action: 'member-update', args: ['x'], options: { widen: 'true' } }))).toMatch(/takes no --widen/);
      expect(familyProblem(cmd({ action: 'member-detach', args: ['x'], options: { widen: 'yes' } }))).toMatch(/is a flag/);
      expect(familyProblem(cmd({ action: 'member-move', args: ['x', 'y'], report: true }))).toMatch(/has no preview/);
      expect(familyProblem(cmd({ action: 'network-undeclare', report: true }))).toMatch(/has no preview/);
      expect(familyProblem(cmd({ action: 'member-adopt', args: [''] }))).toMatch(/empty/);
    });

    it('refuses a malformed command before running anything', async () => {
      await expect(family(cfg, session, cmd({ action: 'member-move', args: ['x'] }))).rejects.toThrow(/malformed/);
      expect(familyCalls).toEqual([]);
    });

    it('shares the one-at-a-time rule with run', async () => {
      let release!: () => void;
      gate = new Promise<void>((r) => { release = r; });
      const first = family(cfg, session, cmd({ action: 'externals-status' }));
      await expect(run(cfg, session, 'doctor')).rejects.toThrow(/cannot run/);
      await expect(family(cfg, session, cmd({ action: 'externals-status' }))).rejects.toThrow(/cannot run/);
      release();
      expect((await first).ok).toBe(true);
    });

    it('is refused outside the local development server and without handed commands', async () => {
      await expect(family({ ...cfg, devMode: false }, session, cmd({ action: 'externals-status' }))).rejects.toThrow(/cannot run/);
      await expect(family({ ...cfg, devCommands: undefined }, session, cmd({ action: 'externals-status' }))).rejects.toThrow(/cannot run/);
    });
  });

  describe('producers', () => {
    const declare = (extra: Record<string, unknown>): void => {
      const file = path.join(root, '.wai', 'project.yaml');
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...extra }));
      invalidateSpecCache();
    };

    it('names the members and path externals on disk, skipping git, hosted and folders without .wai/', () => {
      fs.mkdirSync(path.join(root, 'services', 'part', '.wai'), { recursive: true });
      fs.mkdirSync(path.join(root, 'services', 'empty'), { recursive: true });
      const sibling = path.join(root, '..', path.basename(root) + '-geo');
      fs.mkdirSync(path.join(sibling, '.wai'), { recursive: true });
      try {
        declare({
          members: { part: 'services/part', empty: 'services/empty', remote: 'git@example.com:acme/x.git#' + 'a'.repeat(40) },
          externals: { geo: { source: '../' + path.basename(sibling) }, cloud: { source: 'hosted:cloud' } },
        });
        expect(producers(root)).toEqual([
          { alias: 'part', root: path.join(root, 'services', 'part'), relation: 'member' },
          { alias: 'geo', root: sibling, relation: 'external' },
        ]);
      } finally {
        fs.rmSync(sibling, { recursive: true, force: true });
      }
    });

    it('answers none for a project without a configuration', () => {
      fs.rmSync(path.join(root, '.wai', 'project.yaml'));
      invalidateSpecCache();
      expect(producers(root)).toEqual([]);
    });
  });

  describe('approval', () => {
    it('answers an unlocked project as not approved', () => {
      const state = approval(cfg, session);
      expect(state.approved).toBe(false);
      expect(state.approvedAt).toBeUndefined();
      expect(state.verdict.drifted).toBe(false);
    });

    it('answers who locked when, and the specs that moved since', () => {
      writeLock(root);
      const locked = approval(cfg, session);
      expect(locked.approved).toBe(true);
      expect(locked.approvedAt).toBe('2026-09-12T08:00:00Z');
      expect(locked.approvedBy).toContain('locker');
      expect(locked.verdict.drifted).toBe(false);
      runWithProjectRoot(root, () => {
        saveComponentSpec({
          id: 'worker', name: 'Worker', description: 'a worker component that changed', subsystem: 'dom',
          componentType: 'Orchestrator', dependsOn: [], owns: [], status: 'draft', createdAt: now, updatedAt: now,
        } as ComponentSpec);
      });
      invalidateSpecCache();
      const moved = approval(cfg, session);
      expect(moved.verdict.drifted).toBe(true);
      expect((moved.verdict.moved ?? []).some((m) => m.includes('worker'))).toBe(true);
    });

    it('is refused outside the local development server', () => {
      expect(() => approval({ ...cfg, devMode: false }, session)).toThrow(/not the local development server/);
    });
  });

  describe('member projects', () => {
    let memberDir: string;
    let partDir: string;

    const declare = (extra: Record<string, unknown>): void => {
      const file = path.join(root, '.wai', 'project.yaml');
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...extra }));
      invalidateSpecCache();
    };

    beforeEach(() => {
      memberDir = path.join(root, 'services', 'billing');
      partDir = path.join(root, 'services', 'part');
      makeProject(memberDir);
      const memberFile = path.join(memberDir, '.wai', 'project.yaml');
      fs.writeFileSync(memberFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(memberFile, 'utf8')), id: 'billing-svc' }));
      fs.mkdirSync(path.join(partDir, '.wai'), { recursive: true });
      declare({ members: { billing: 'services/billing', part: { source: 'services/part', as: 'part' } } });
    });

    it('approval lists a direct member project with its state and not a part', () => {
      const state = approval(cfg, session);
      expect((state.members ?? []).map((m) => m.alias)).toEqual(['billing']);
      expect(state.members?.[0]?.as).not.toBe('part');
      expect(state.members?.[0]?.state).toBe('never');
    });

    it('approval says a human stands behind it, and not when an agent approved', () => {
      expect(approval(cfg, session).ratified).toBe(true);
      writeLock(root, { id: 'claude-code', source: 'agent' });
      const state = approval(cfg, session);
      expect(state.approved).toBe(true);
      expect(state.ratified).toBe(false);
    });

    it('review refuses an alias that names no direct member project, and a part', () => {
      expect(() => review(cfg, session, 'nope')).toThrow(/no member project of that alias/);
      expect(() => review(cfg, session, 'part')).toThrow(/no member project of that alias/);
      expect(() => approve(cfg, session, identity(), 'part')).toThrow(/no member project of that alias/);
    });

    it('review and approve of a member project are read and recorded at its own root, tagged with its alias', () => {
      const theirs = identity(memberDir);
      const state = review(cfg, session, 'billing');
      expect(state.member).toBe('billing');
      expect(state.readiness.stateId).toBe(theirs);
      const approved = approve(cfg, session, state.readiness.stateId, 'billing');
      expect(approved.stateId).toBe(theirs);
      expect(review(cfg, session, 'billing').readiness.ready).toBe(true);
      // The served project's own approval never moved.
      expect(review(cfg, session).readiness.ready).toBe(false);
    });

    it('refuses a member project\'s Approve once the member\'s design moved since its review was shown (R1)', () => {
      const shown = review(cfg, session, 'billing').readiness.stateId;
      runWithProjectRoot(memberDir, () => {
        saveComponentSpec({
          id: 'worker', name: 'Worker', description: 'the member moved after its review', subsystem: 'dom',
          componentType: 'Orchestrator', dependsOn: [], owns: [], status: 'draft', createdAt: now, updatedAt: now,
        } as ComponentSpec);
      });
      invalidateSpecCache();
      expect(() => approve(cfg, session, shown, 'billing')).toThrow(/REVIEW_STATE_MOVED/);
      expect(review(cfg, session, 'billing').readiness.approval).toBeNull();
      expect(approve(cfg, session, identity(memberDir), 'billing').stateId).toBe(identity(memberDir));
    });

    it('run lock with a member runs at the member root', async () => {
      const roots: (string | undefined)[] = [];
      cfg.devCommands = { ...commands(), lock: async (at) => { roots.push(at); return ok('lock'); } };
      await run(cfg, session, 'lock', 'billing', identity(memberDir));
      expect(roots).toEqual([memberDir]);
      await run(cfg, session, 'lock', undefined, identity());
      expect(roots).toEqual([memberDir, undefined]);
    });

    it('run with a member refuses any other command, and a part', async () => {
      await expect(run(cfg, session, 'generate', 'billing')).rejects.toThrow(/only a direct member project can be locked from here/);
      await expect(run(cfg, session, 'lock', 'part', identity())).rejects.toThrow(/only a direct member project can be locked from here/);
      expect(calls).toEqual([]);
    });
  });

  describe('routes', () => {
    let server: http.Server;
    let base: string;

    const startServer = async (c: HostConfig): Promise<void> => {
      server = http.createServer((req, res) => { void routeData(c, req, res); });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    afterEach(async () => {
      if (server) await new Promise<void>((r) => server.close(() => r()));
    });

    const call = async (method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> => {
      const res = await fetch(base + p, {
        method,
        headers: { cookie: `wairon_session=${session}`, 'content-type': 'application/json', origin: base },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { /* not json */ }
      return { status: res.status, json };
    };

    it('serves the review, approves, and reads and changes the approval settings in dev mode', async () => {
      await startServer(cfg);
      const shown = await call('GET', '/web/dev/review');
      expect(shown.status).toBe(200);
      expect(shown.json.readiness.ready).toBe(false);
      expect(shown.json.changedComponents).toEqual([]);

      expect((await call('POST', '/web/dev/review/approve', {})).status).toBe(400);
      const approved = await call('POST', '/web/dev/review/approve', { expectedStateId: shown.json.readiness.stateId });
      expect(approved.status).toBe(200);
      expect(approved.json.by).toBe('human');
      expect((await call('GET', '/web/dev/review')).json.readiness.ready).toBe(true);

      const before = await call('GET', '/web/dev/approval-settings');
      expect(before.status).toBe(200);
      expect(before.json.agentReview).toBe(false);
      const changed = await call('POST', '/web/dev/approval-settings', { level: 'project', change: { agentReview: true } });
      expect(changed.status).toBe(200);
      expect(changed.json.agentReview).toBe(true);
      const refused = await call('POST', '/web/dev/approval-settings', { level: 'galaxy', change: {} });
      expect(refused.status).not.toBe(200);

      const cmd = await call('POST', '/web/dev/commands', { command: 'generate' });
      expect(cmd.status).toBe(200);
      expect(cmd.json).toEqual({ command: 'generate', ok: true, output: ['generated'] });
    });

    it('serves the rule route: bulk ignore, undo, a 409 naming the code on a stale review, a 400 on a malformed body', async () => {
      await startServer(cfg);
      configure(cfg, session, 'project', { agentReview: true });
      const recorded = runWithProjectRoot(root, () => recordCoreAgentReview(identity(), 'reviewer-agent', 's-1', {
        findings: [
          { ref: 'dom/worker', text: 'First.', origin: 'new', severity: 'critical' },
          { ref: 'dom/worker', text: 'Second.', origin: 'new', severity: 'error' },
        ],
        checked: [{ ref: 'dom', claim: 'dom holds', evidence: 'specs' }],
        unchecked: [],
      }));
      expect((await call('POST', '/web/dev/review/rule', { reviewedAt: recorded.at, rulings: [{ index: -1 }] })).status).toBe(400);
      expect((await call('POST', '/web/dev/review/rule', { rulings: [{ index: 0 }] })).status).toBe(400);
      const stale = await call('POST', '/web/dev/review/rule', { reviewedAt: '2026-01-01T00:00:00.000Z', rulings: [{ index: 0 }] });
      expect(stale.status).toBe(409);
      expect(stale.json.code).toBe('RULING_REVIEW_STALE');
      const ruled = await call('POST', '/web/dev/review/rule', { reviewedAt: recorded.at, rulings: [{ index: 0, reason: 'a' }, { index: 1, reason: 'b' }] });
      expect(ruled.status).toBe(200);
      expect(ruled.json.verdict).toBe('approved');
      expect((await call('POST', '/web/dev/review/approve', { expectedStateId: identity() })).status).toBe(200);
      const undone = await call('POST', '/web/dev/review/rule', { reviewedAt: recorded.at, rulings: [{ index: 1 }], undo: true });
      expect(undone.status).toBe(200);
      expect(undone.json.verdict).toBe('changes');
    });

    it('does not serve the rule route outside dev mode', async () => {
      await startServer({ ...cfg, devMode: false });
      expect((await call('POST', '/web/dev/review/rule', { reviewedAt: 'x', rulings: [{ index: 0 }] })).status).not.toBe(200);
    });

    it('answers 409 REVIEW_STATE_MOVED with the identity as it stands when the design moved between the review and the Approve (R1, two tabs)', async () => {
      await startServer(cfg);
      // Tab one reads the review; the design is edited; tab two reads the new review.
      const tabOne = await call('GET', '/web/dev/review');
      runWithProjectRoot(root, () => {
        saveComponentSpec({
          id: 'worker', name: 'Worker', description: 'moved after the review was shown', subsystem: 'dom',
          componentType: 'Orchestrator', dependsOn: [], owns: [], status: 'draft', createdAt: now, updatedAt: now,
        } as ComponentSpec);
      });
      invalidateSpecCache();
      const tabTwo = await call('GET', '/web/dev/review');
      expect(tabTwo.json.readiness.stateId).not.toBe(tabOne.json.readiness.stateId);
      // Tab one's Approve of what it showed is refused, recording nothing.
      const stale = await call('POST', '/web/dev/review/approve', { expectedStateId: tabOne.json.readiness.stateId });
      expect(stale.status).toBe(409);
      expect(stale.json.code).toBe('REVIEW_STATE_MOVED');
      expect(stale.json.stateId).toBe(tabTwo.json.readiness.stateId);
      expect((await call('GET', '/web/dev/review')).json.readiness.approval).toBeNull();
      // Tab two's Approve of what it showed is recorded.
      const fresh = await call('POST', '/web/dev/review/approve', { expectedStateId: tabTwo.json.readiness.stateId });
      expect(fresh.status).toBe(200);
      expect(fresh.json.stateId).toBe(tabTwo.json.readiness.stateId);
    });

    it('serves the review of a member project by its alias', async () => {
      await startServer(cfg);
      expect((await call('GET', '/web/dev/review?member=nope')).status).not.toBe(200);
    });

    it('no longer serves the retired review-request routes', async () => {
      await startServer(cfg);
      expect((await call('GET', '/web/dev/reviews')).status).not.toBe(200);
      expect((await call('POST', '/web/dev/reviews/decide', { id: 'x', outcome: 'approved' })).status).not.toBe(200);
    });

    it('serves the approval state in dev mode only', async () => {
      await startServer(cfg);
      const state = await call('GET', '/web/dev/approval');
      expect(state.status).toBe(200);
      expect(state.json.approved).toBe(false);
      expect(state.json.ratified).toBe(true);
      expect(state.json.verdict).toBeDefined();
      server.close();
      await startServer({ ...cfg, devMode: false, devCommands: undefined, authEnabled: true });
      expect((await call('GET', '/web/dev/approval')).status).not.toBe(200);
    });

    it('runs a lock command through the commands route and answers the lock result', async () => {
      await startServer(cfg);
      expect((await call('POST', '/web/dev/commands', { command: 'lock' })).status).not.toBe(200);
      const shown = (await call('GET', '/web/dev/review')).json.readiness.stateId as string;
      const decided = await call('POST', '/web/dev/commands', { command: 'lock', expectedStateId: shown });
      expect(decided.status).toBe(200);
      expect(decided.json.ok).toBe(true);
      expect(calls).toEqual([{ name: 'lock', state: shown }]);
    });

    it('the page\'s Lock with the CLI\'s own lock refuses a design edited between the render and the click, writing no record (R1.1)', async () => {
      // The real lock the CLI hands `wairon dev`; the project pinned to a local server so nothing routes to a hosted one.
      fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { wairon: { command: 'wairon' } } }));
      cfg.devCommands = { ...commands(), lock: devCommandsFor(root).lock };
      await startServer(cfg);
      const shown = (await call('GET', '/web/dev/review')).json.readiness.stateId as string;
      runWithProjectRoot(root, () => {
        saveComponentSpec({
          id: 'worker', name: 'Worker', description: 'edited after the review was rendered', subsystem: 'dom',
          componentType: 'Orchestrator', dependsOn: [], owns: [], status: 'draft', createdAt: now, updatedAt: now,
        } as ComponentSpec);
      });
      invalidateSpecCache();
      const stale = await call('POST', '/web/dev/commands', { command: 'lock', expectedStateId: shown });
      expect(stale.status).toBe(200);
      expect(stale.json.ok).toBe(false);
      expect(stale.json.output.join('\n')).toContain('REVIEW_STATE_MOVED');
      expect(fs.existsSync(path.join(root, '.wai', 'lock.json'))).toBe(false);
      // The review read again names the design as it stands, and locking that one is recorded.
      const again = (await call('GET', '/web/dev/review')).json.readiness.stateId as string;
      expect(again).not.toBe(shown);
      const locked = await call('POST', '/web/dev/commands', { command: 'lock', expectedStateId: again });
      expect(locked.json.ok, locked.json.output.join('\n')).toBe(true);
      const record = JSON.parse(fs.readFileSync(path.join(root, '.wai', 'lock.json'), 'utf8')) as { stateId: { algorithm: string; digest: string } };
      expect(`${record.stateId.algorithm}:${record.stateId.digest}`).toBe(again);
    }, 60_000);

    it('refuses sdd_host_lock_project on /mcp, with the page session and without one, locking nothing', async () => {
      await startServer(cfg);
      const rpc = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sdd_host_lock_project', arguments: {} } };
      for (const headers of [
        { cookie: `wairon_session=${session}`, 'x-wairon-web': '1' },
        {} as Record<string, string>,
      ]) {
        const res = await fetch(`${base}/mcp?project=local`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify(rpc),
        });
        const text = await res.text();
        expect(text).toMatch(/not served by the local development server/);
        expect(text).not.toMatch(/"status":"completed"/);
      }
      expect(fs.existsSync(path.join(root, '.wai', 'lock.json'))).toBe(false);
    });

    it('runs a family command through the family route, and refuses a malformed one', async () => {
      await startServer(cfg);
      const planned = await call('POST', '/web/dev/family', { action: 'member-promote', args: ['billing'], options: { id: 'billing' }, report: true });
      expect(planned.status).toBe(200);
      expect(planned.json).toEqual({ command: 'member promote', ok: true, output: ['planned'] });
      expect(familyCalls).toEqual([{ action: 'member-promote', args: ['billing'], options: { id: 'billing' }, report: true }]);
      const refused = await call('POST', '/web/dev/family', { action: 'member-promote', args: ['--yes'], options: {}, report: false });
      expect(refused.status).not.toBe(200);
      expect(familyCalls.length).toBe(1);
    });

    it('does not mount the routes outside dev mode', async () => {
      const hosted: HostConfig = { ...cfg, devMode: false, devCommands: undefined, authEnabled: true };
      await startServer(hosted);
      const family = await call('POST', '/web/dev/family', { action: 'externals-status', args: [], options: {}, report: false });
      expect(family.status).not.toBe(200);
      const listed = await call('GET', '/web/dev/reviews');
      expect(listed.status).not.toBe(200);
      const cmd = await call('POST', '/web/dev/commands', { command: 'generate' });
      expect(cmd.status).not.toBe(200);
    });
  });

  it('nudges the reviews channel and the served project after a decision or command', () => {
    expect(channelsForWebMutation('/web/dev/reviews/decide', {})).toEqual(['reviews', 'project:local']);
    expect(channelsForWebMutation('/web/dev/commands', {})).toEqual(['project:local']);
    expect(channelsForWebMutation('/web/dev/family', {})).toEqual(['project:local', 'projects', 'externals']);
  });
});

// ---------------------------------------------------------------------------
// Clone phase 5: the dev page's Origin tab. dev_cockpit_orchestrator.origin
// reads the served clone's origin diff at its root outside any hosted binding
// (the recorded path read as the CLI reads it), on the local development server
// only, behind GET /web/dev/origin (?fields=1); the dev status carries the
// served project's clonedFrom so the tab is decided without computing a diff.
// ---------------------------------------------------------------------------

describe('dev cockpit: the Origin tab (clone phase 5)', () => {
  let dataDir: string;
  let parent: string;
  let source: string;
  let clone: string;
  let cfg: HostConfig;
  let session: string;
  let server: http.Server | undefined;
  let base: string;

  const serve = (dir: string): void => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-cockpit-origin-data-'));
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: false, devMode: true };
    registerLocalDevProject(cfg, 'local', dir);
    bootstrapInstance(cfg);
    session = startDevSession(cfg);
  };

  beforeEach(() => {
    parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-cockpit-origin-')));
    source = path.join(parent, 'src');
    clone = path.join(parent, 'clone');
    makeProject(source);
    runWithProjectRoot(source, () => cloneProject(clone, { id: 'cloned' }));
    invalidateSpecCache();
  });
  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;
    for (const d of [dataDir, parent]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* windows file locks */ }
    }
  });

  const startServer = async (c: HostConfig): Promise<void> => {
    server = http.createServer((req, res) => { void routeData(c, req, res); });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  };
  const get = async (p: string): Promise<{ status: number; json: any }> => {
    const res = await fetch(base + p, { headers: { cookie: `wairon_session=${session}`, origin: base } });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, json };
  };

  it('the dev status carries the served clone\'s clonedFrom, and none for a project that is not a clone', () => {
    serve(clone);
    expect(devStatus(cfg, session).clonedFrom).toMatchObject({ project: 'cockpit-sys' });
    serve(source);
    expect(devStatus(cfg, session).clonedFrom).toBeUndefined();
  });

  it('origin reads the recorded path at the served root, as the CLI reads it, with the field view when asked', () => {
    serve(clone);
    const report = origin(cfg, session);
    expect(report.source).toBe(source);
    expect(report.sourceUnreached).toBeNull();
    expect(report.fields).toBeNull();
    expect(origin(cfg, session, true).fields).toEqual({});
    expect(() => origin({ ...cfg, devMode: false }, session)).toThrow(/not the local development server/);
  });

  it('serves GET /web/dev/origin (?fields=1) in dev mode only, and raises the diff\'s own refusal', async () => {
    serve(clone);
    await startServer(cfg);
    const plain = await get('/web/dev/origin');
    expect(plain.status).toBe(200);
    expect(plain.json).toMatchObject({ source, sourceUnreached: null, fields: null, clonedFrom: { project: 'cockpit-sys' } });
    const withFields = await get('/web/dev/origin?fields=1');
    expect(withFields.status).toBe(200);
    expect(withFields.json.fields).toEqual({});
    await new Promise<void>((r) => server!.close(() => r()));
    await startServer({ ...cfg, devMode: false, authEnabled: true });
    expect((await get('/web/dev/origin')).status).not.toBe(200);
    await new Promise<void>((r) => server!.close(() => r()));
    serve(source);
    await startServer(cfg);
    const refused = await get('/web/dev/origin');
    expect(refused.status).not.toBe(200);
    expect(JSON.stringify(refused.json)).toMatch(/not-a-clone/);
  });
});

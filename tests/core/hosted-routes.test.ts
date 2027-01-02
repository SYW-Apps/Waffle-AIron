import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, saveComponentSpec, invalidateSpecCache } from '../../src/core/specs.js';
import { captureApprovedSpecs } from '../../src/core/approval.js';
import { writeLockRecord } from '../../src/core/lockfile.js';
import { computeApprovalId } from '../../src/core/validation.js';
import * as portal from '../../src/core/index.js';
import type { SubsystemSpec, ComponentSpec } from '../../src/models/index.js';
import type { ProjectApproval } from '../../src/models/lock.js';

// ---------------------------------------------------------------------------
// approval_portal.hostedRoutes against the core's REAL sentences: each one is
// produced by the function that writes it (the readiness, the review refusal,
// the status report), so a wording change in the core that the mapping no
// longer recognises fails here instead of leaking a local command to a hosted
// session.
// ---------------------------------------------------------------------------

const now = '2026-09-11T10:00:00Z';

function project(): string {
  invalidateSpecCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-hosted-routes-'));
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', name: 'hr-sys', projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {}, createdAt: now, updatedAt: now,
  }));
  setProjectRoot(root);
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'hr-sys', vision: 'a hosted routes fixture', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  saveSpec('subsystem', {
    id: 'dom', name: 'dom', description: 'the domain', parentSystem: 'hr-sys',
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

const REPORT = (severity: 'error' | 'warning' = 'error'): portal.ReviewReport => ({
  findings: [{ ref: 'dom/worker', text: 'the worker loses writes', severity, origin: 'new' }],
  checked: [{ ref: 'dom/worker', claim: 'the worker exists', evidence: 'src/worker.ts:1' }],
  unchecked: [],
});

/** A LOCAL way the core names: a wairon command or the dev page. */
const LOCAL = /`wairon [a-z]|dev page/;

/** The core's local sentence, and its hosted form naming no local way. */
function hosted(local: string, expected: string | RegExp): void {
  expect(local).toMatch(LOCAL);
  const mapped = portal.hostedRoutes(local);
  expect(mapped).not.toMatch(LOCAL);
  if (typeof expected === 'string') expect(mapped).toContain(expected);
  else expect(mapped).toMatch(expected);
}

describe('approval_portal.hostedRoutes on the core\'s own sentences', () => {
  let root: string;
  let configDir: string;
  const before = process.env.WAIRON_CONFIG_DIR;

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-hosted-routes-cfg-'));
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

  it('a missing human approval: approved on the review page, or by an approver\'s own lock', () => {
    root = project();
    const missing = portal.lockReadiness(identity()).missing.join(' ');
    hosted(missing, "No human has approved this design: an approver approves it on the project's review page, or locks it themselves.");
  });

  it('a human approval of an earlier design: re-approved on the review page', () => {
    root = project();
    portal.approveDesign(identity());
    portal.updateSpec('component', 'worker', { description: 'a worker component, changed' });
    invalidateSpecCache();
    const missing = portal.lockReadiness(identity()).missing.join(' ');
    hosted(missing, /The design moved since the human's approval of .*: an approver approves it on the project's review page, or locks it themselves\./);
  });

  it('a blocking finding: ignored on the review page, never with `wairon review ignore`', () => {
    root = project();
    portal.configureApproval('project', { agentReview: true });
    portal.recordAgentReview(identity(), 'reviewer', 'sess-1', REPORT());
    const missing = portal.lockReadiness(identity()).missing.join(' ');
    expect(missing).toContain('`wairon review ignore 1 --review');
    hosted(missing, "or a human ignores it (on the project's review page).");
  });

  it('a stopped review series: the ledger is read in sdd_get_status or on the review page', () => {
    root = project();
    portal.configureApproval('project', { agentReview: true, reviewRounds: 1 });
    portal.recordAgentReview(identity(), 'reviewer', 'sess-1', REPORT());
    const readiness = portal.lockReadiness(identity());
    expect(readiness.series?.stopped).toBeDefined();
    const missing = readiness.missing.join(' ');
    expect(missing).toContain('The review series stopped converging');
    hosted(missing, "bring the ledger (sdd_get_status with detail: review, or the project's review page) to the human");
  });

  it('an agent\'s unratified lock: ratified by a human approver\'s own lock', () => {
    root = project();
    writeLockRecord({
      stateId: computeApprovalId(), lockedAt: '2026-09-12T08:00:00Z', lockedBy: { id: 'bot', source: 'agent' },
      validatorVersion: 'test', validationResult: { valid: true, errors: 0, warnings: 0 }, status: 'ready',
      specs: captureApprovedSpecs(), format: 4, parts: {},
    });
    const locked = portal.lockReadiness(identity()).locked ?? '';
    hosted(locked, "a human approver's lock of this design (sdd_host_lock_project) ratifies it");
  });

  it('agent review turned off: a project administrator turns it on in the approval settings on the review page', () => {
    root = project();
    let message = '';
    try {
      portal.recordAgentReview(identity(), 'reviewer', 'sess-1', REPORT());
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('AGENT_REVIEW_NOT_ENABLED');
    hosted(message, "someone holding project:admin over the project, in its approval settings on the project's review page");
  });

  it('the status report: never approved, and drifted, each named the hosted way', () => {
    root = project();
    const approvals = (state: ProjectApproval['state']): ProjectApproval[] => [{ key: '', state, inputs: [] } as unknown as ProjectApproval];
    hosted(portal.getStatusReport({ approvals: approvals('never') }).text,
      "this project is not locked yet (an approver approves it on the project's review page, or locks it themselves with sdd_host_lock_project)");
    hosted(portal.getStatusReport({ approvals: approvals('drifted') }).text,
      "its lock no longer covers this tree (an approver re-approves it on the project's review page)");
  });

  it('leaves a text that names no local way as it is', () => {
    expect(portal.hostedRoutes('Approval: this project is approved\n')).toBe('Approval: this project is approved\n');
  });
});

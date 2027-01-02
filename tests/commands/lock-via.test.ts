import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, saveComponentSpec, updateSpec, invalidateSpecCache } from '../../src/core/specs.js';
import * as portal from '../../src/core/index.js';
import { readLockRecordAt } from '../../src/core/lockfile.js';
import { checkApproval, runLock } from '../../src/commands/lock.js';
import { computeApprovalId } from '../../src/core/validation.js';
import { lockRatified } from '../../src/models/lock.js';
import { logger } from '../../src/utils/logger.js';
import type { SubsystemSpec, ComponentSpec } from '../../src/models/index.js';

// `wairon lock --via <agent> --session <id>` (what sdd_lock runs) carries out an approval instead of being one:
// refused, writing nothing and printing no summary, unless the approval settings are satisfied for the design as it
// stands; recorded with the approver the settings name, lockedVia and the agent review it carried. And
// `lock-check --require-human` fails an approval an agent made.

const promptMock = vi.hoisted(() => vi.fn());
vi.mock('inquirer', () => ({ default: { prompt: promptMock } }));

const now = '2026-11-10T10:00:00Z';
const gate = { valid: true, issues: [] };
let root: string;
let configDir: string;
const before = process.env.WAIRON_CONFIG_DIR;

function project(): void {
  invalidateSpecCache();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-lockvia-'));
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', id: 'host', name: 'host', targets: [], rules: {}, createdAt: now, updatedAt: now,
  }));
  setProjectRoot(root);
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'host', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  saveSpec('subsystem', { id: 'dom', name: 'dom', description: 'd', parentSystem: 'host', publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now } as SubsystemSpec);
  saveComponentSpec({ id: 'worker', name: 'Worker', description: 'w', subsystem: 'dom', componentType: 'Orchestrator', dependsOn: [], owns: [], status: 'draft', createdAt: now, updatedAt: now } as ComponentSpec);
  invalidateSpecCache();
  setProjectRoot(root);
}

const OK_REPORT: portal.ReviewReport = {
  findings: [],
  checked: [{ ref: 'dom/worker', claim: 'the worker exists', evidence: 'src/worker.ts:1' }],
  unchecked: [],
};

const identity = (): string => { const id = computeApprovalId(); return `${id.algorithm}:${id.digest}`; };

beforeEach(() => {
  configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-lockvia-cfg-'));
  process.env.WAIRON_CONFIG_DIR = configDir;
  promptMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  if (before === undefined) delete process.env.WAIRON_CONFIG_DIR;
  else process.env.WAIRON_CONFIG_DIR = before;
  setProjectRoot(null);
  invalidateSpecCache();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows */ }
  try { fs.rmSync(configDir, { recursive: true, force: true }); } catch { /* windows */ }
});

describe('lock --via: an agent carries out an approval', () => {
  it('is refused without a human approval, before any summary, writing nothing', async () => {
    project();
    const lines: string[] = [];
    for (const level of ['info', 'warn', 'success', 'blank'] as const) {
      vi.spyOn(logger, level).mockImplementation((m?: string) => { lines.push(String(m ?? '')); });
    }
    await expect(runLock({ via: 'claude', session: 's1' }, gate, computeApprovalId()))
      .rejects.toThrow(/not approved for an agent's lock[\s\S]*wairon review approve[\s\S]*No lock record was written/);
    expect(readLockRecordAt(root)).toBeNull();
    expect(lines).toEqual([]);
  });

  it('is refused when the design moved after the human approved it, and names the way out', async () => {
    project();
    portal.approveDesign(identity());
    updateSpec('component', 'worker', { description: 'moved after the approval' });
    invalidateSpecCache();
    await expect(runLock({ via: 'claude', session: 's1' }, gate, computeApprovalId()))
      .rejects.toThrow(/moved since the human's approval/);
    expect(readLockRecordAt(root)).toBeNull();
  });

  it('under approver human records the approving human, the agent that ran it, and asks no confirmation', async () => {
    project();
    const review = portal.approveDesign(identity());
    const record = (await runLock({ via: 'claude', session: 's1' }, gate, computeApprovalId()))!;
    expect(promptMock).not.toHaveBeenCalled();
    expect(record.lockedBy).toEqual(review.reviewer);
    expect(record.lockedVia).toBe('claude');
    expect(record.review).toBeUndefined();
    expect(lockRatified(record)).toBe(true);
    expect(readLockRecordAt(root)?.lockedVia).toBe('claude');
  });

  it('under approver agent with agent review on, counts the own-session subagent review and records an unratified agent lock', async () => {
    project();
    portal.configureApproval('project', { approver: 'agent', agentReview: true });
    portal.recordAgentReview(identity(), 'reviewer-bot', 'reviewer-session', OK_REPORT);
    const record = (await runLock({ via: 'claude', session: 'reviewer-session' }, gate, computeApprovalId()))!;
    expect(record.lockedBy).toEqual({ id: 'claude', source: 'agent' });
    expect(record.lockedVia).toBe('claude');
    expect(record.review).toMatchObject({ verdict: 'approved', reviewer: { id: 'reviewer-bot' }, session: 'reviewer-session' });
    // The review carried into the lock record is the verdict without its report.
    expect(record.review).not.toHaveProperty('report');
    expect(readLockRecordAt(root)?.review).not.toHaveProperty('report');
    // Nor its per-spec digests: they are the record's own (DesignReview.summary withoutReport).
    expect(record.review).not.toHaveProperty('specs');
    expect(readLockRecordAt(root)?.review).not.toHaveProperty('specs');
    expect(Object.keys(record.specs ?? {}).length).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(root, '.wai', 'lock.json'), 'utf8')).not.toContain('the worker exists');
    expect(lockRatified(record)).toBe(false);
  });

  it('under approver agent with agent review off locks with no review at all', async () => {
    project();
    portal.configureApproval('project', { approver: 'agent' });
    const record = (await runLock({ via: 'claude', session: 's1' }, gate, computeApprovalId()))!;
    expect(record.lockedBy.source).toBe('agent');
    expect(record.review).toBeUndefined();
  });
});

describe('lock-check --require-human', () => {
  it('fails an approval an agent made, naming the agent and the remedy, until a human locks the same design', async () => {
    project();
    portal.configureApproval('project', { approver: 'agent', agentReview: true });
    portal.recordAgentReview(identity(), 'reviewer-bot', 'reviewer-session', OK_REPORT);
    await runLock({ via: 'claude', session: 'locker-session' }, gate, computeApprovalId());

    expect(checkApproval(false).approved).toBe(true);
    const refused = checkApproval(false, true);
    expect(refused.approved).toBe(false);
    expect(refused.message).toContain('claude');
    expect(refused.message).toContain('reviewer-bot');
    expect(refused.message).toMatch(/wairon lock/);

    // A human's own lock of the same design replaces the record and ratifies it.
    await runLock({ yes: true }, gate, computeApprovalId());
    const ratified = checkApproval(false, true);
    expect(ratified.approved).toBe(true);
    expect(readLockRecordAt(root)?.lockedBy.source).not.toBe('agent');
  });

  it('an agent lock of a design a human ratified leaves the record untouched under approver agent (R1.7)', async () => {
    project();
    await runLock({ yes: true }, gate, computeApprovalId());
    const file = path.join(root, '.wai', 'lock.json');
    // Another human than this checkout's approved it.
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/"lockedBy":\s*\{[^}]*\}/, '"lockedBy": { "id": "Human One <one@example.com>", "source": "git" }'));
    const ratified = fs.readFileSync(file, 'utf8');
    expect(ratified).toContain('Human One');
    expect(checkApproval(false, true).approved).toBe(true);
    portal.configureApproval('project', { approver: 'agent' });
    const lines: string[] = [];
    vi.spyOn(logger, 'info').mockImplementation((m?: string) => { lines.push(String(m ?? '')); });
    const kept = (await runLock({ via: 'claude', session: 's1' }, gate, computeApprovalId()))!;
    expect(lockRatified(kept)).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe(ratified);
    // The summary says what the run does: the record stays; it never claims to record anyone's new approval (R5.12).
    expect(lines.join('\n')).toContain('the approval on record stays as it is');
    expect(lines.join('\n')).not.toMatch(/YOUR approval|new lockedAt/);
    expect(checkApproval(false, true).approved).toBe(true);
  });

  it('passes a human approval, and an unlocked tree is the opt-in seam as before', async () => {
    project();
    expect(checkApproval(false, true).approved).toBe(true);
    await runLock({ yes: true }, gate, computeApprovalId());
    expect(checkApproval(true, true).approved).toBe(true);
  });
});

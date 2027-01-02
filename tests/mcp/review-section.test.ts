import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, saveComponentSpec, updateSpec, invalidateSpecCache } from '../../src/core/specs.js';
import { approveDesign, recordAgentReview } from '../../src/core/reviews.js';
import { configureApproval } from '../../src/core/index.js';
import { computeApprovalId } from '../../src/core/validation.js';
import { reviewSection } from '../../src/mcp/server.js';
import { writeLockRecord } from '../../src/core/lockfile.js';
import { captureApprovedSpecs } from '../../src/core/approval.js';
import type { SubsystemSpec, ComponentSpec } from '../../src/models/index.js';

// sdd_get_status' Review section: the changed field paths under each changed spec.

const now = '2026-09-11T10:00:00Z';

describe('reviewSection field lines', () => {
  let root: string;
  const before = process.env.WAIRON_CONFIG_DIR;
  afterEach(() => {
    if (before === undefined) delete process.env.WAIRON_CONFIG_DIR;
    else process.env.WAIRON_CONFIG_DIR = before;
    setProjectRoot(null);
    invalidateSpecCache();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows */ }
  });

  function fixture(): void {
    process.env.WAIRON_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-rs-cfg-'));
    invalidateSpecCache();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-rs-'));
    fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
      schemaVersion: '1.0.0', name: 'rs-sys', projectType: 'backend',
      targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }], rules: {}, createdAt: now, updatedAt: now,
    }));
    setProjectRoot(root);
    saveSystemSpec({ schemaVersion: '1.0.0', name: 'rs-sys', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
    saveSpec('subsystem', { id: 'dom', name: 'dom', description: 'd', parentSystem: 'rs-sys', publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now } as SubsystemSpec);
    saveComponentSpec({ id: 'worker', name: 'Worker', description: 'a worker', subsystem: 'dom', componentType: 'Orchestrator', dependsOn: [], owns: [], status: 'draft', createdAt: now, updatedAt: now } as ComponentSpec);
    invalidateSpecCache();
  }

  const approve = (): void => {
    const id = computeApprovalId();
    approveDesign(`${id.algorithm}:${id.digest}`);
  };

  it('names the changed field under the changed spec', () => {
    fixture();
    approve();
    updateSpec('component', 'worker', { description: 'a better worker' });
    invalidateSpecCache();
    const text = reviewSection();
    expect(text).toMatch(/changed:\n\s+- .*worker.*\n\s+description \[set\]: a worker -> a better worker/);
  });

  it('leaves the field lines out of the summary form', () => {
    fixture();
    approve();
    updateSpec('component', 'worker', { description: 'a better worker' });
    invalidateSpecCache();
    const text = reviewSection('summary');
    expect(text).toMatch(/changed: .*worker/);
    expect(text).not.toContain('description [set]');
  });

  it('says a changed spec without a kept view changed as a whole', () => {
    fixture();
    approve();
    updateSpec('component', 'worker', { description: 'a better worker' });
    invalidateSpecCache();
    fs.rmSync(path.join(root, '.wai', '.local', 'approved-views'), { recursive: true, force: true });
    expect(reviewSection()).toContain('(changed as a whole: no approved copy is kept here, and no commit of .wai/lock.json is in this checkout)');
  });

  it('says a locked design is locked instead of listing what a lock would need', () => {
    fixture();
    writeLockRecord({
      stateId: computeApprovalId(), lockedAt: '2026-09-12T08:00:00Z', lockedBy: { id: 'locker', source: 'git' },
      validatorVersion: 'test', validationResult: { valid: true, errors: 0, warnings: 0 }, status: 'ready',
      specs: captureApprovedSpecs(), format: 4, parts: {},
    });
    invalidateSpecCache();
    const text = reviewSection('summary');
    expect(text).toContain('- Locked: this design is locked, 2026-09-12T08:00:00Z by locker; no review or approval is owed for it.');
    expect(text).not.toContain('The lock still needs');
  });

  it('still names a blocking finding once a human locked over it', () => {
    fixture();
    configureApproval('project', { agentReview: true });
    const id = computeApprovalId();
    recordAgentReview(`${id.algorithm}:${id.digest}`, 'reviewer', 'sess-1', {
      findings: [{ ref: 'dom/worker', text: 'the worker loses writes', severity: 'error', origin: 'new' }],
      checked: [{ ref: 'dom/worker', claim: 'the worker exists', evidence: 'src/worker.ts:1' }], unchecked: [],
    });
    expect(reviewSection('summary')).toContain('Blocking: 1, named below in what the lock still needs.');
    writeLockRecord({
      stateId: computeApprovalId(), lockedAt: new Date(Date.now() + 1000).toISOString(), lockedBy: { id: 'robin', source: 'git' },
      validatorVersion: 'test', validationResult: { valid: true, errors: 0, warnings: 0 }, status: 'ready',
      specs: captureApprovedSpecs(), format: 4, parts: {},
    });
    invalidateSpecCache();
    const text = reviewSection('summary');
    expect(text).toContain('- Locked:');
    expect(text).not.toContain('named below');
    expect(text.split('the worker loses writes')).toHaveLength(2);
  });

  it('counts the allows with evidence and without, and says nothing when there are none', () => {
    fixture();
    expect(reviewSection('summary')).not.toContain('- Allows:');
    updateSpec('component', 'worker', { lint: { allow: [
      { code: 'UNUSED_COMPONENT', reason: 'a measured reason', evidence: ['grep worker: 0 callers'] },
      { code: 'GOD_COMPONENT', reason: 'an unmeasured reason' },
    ] } });
    invalidateSpecCache();
    expect(reviewSection('summary')).toContain('- Allows: 1 with evidence, 1 without');
  });
});

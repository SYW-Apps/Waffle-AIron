import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { setProjectRoot } from '../../src/utils/fs.js';
import {
  saveSystemSpec, saveSpec, saveComponentSpec, updateSpec, invalidateSpecCache, specChanges,
} from '../../src/core/specs.js';
import { captureApprovedSpecs, fieldChanges } from '../../src/core/approval.js';
import { ApprovedViewStore } from '../../src/core/approved-views.js';
import { ReviewStore } from '../../src/core/review-store.js';
import { fieldLines } from '../../src/core/reviews.js';
import type { SubsystemSpec, ComponentSpec } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// approved_view_store and the field changes of approval_comparison: a capture
// keeps each spec's design view under its digest, prunes the views no baseline
// names, and fieldChanges shows which fields of a changed spec moved.
// ---------------------------------------------------------------------------

const now = '2026-09-11T10:00:00Z';

function step(n: number, description: string): Record<string, unknown> {
  return { stepNumber: n, description, type: 'local' };
}

function project(): string {
  invalidateSpecCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-fieldchanges-'));
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', name: 'fc-sys', projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {}, createdAt: now, updatedAt: now,
  }));
  setProjectRoot(root);
  saveSystemSpec({
    schemaVersion: '1.0.0', name: 'fc-sys', vision: 'a fixture', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now,
  });
  saveSpec('subsystem', {
    id: 'dom', name: 'dom', description: 'the domain', parentSystem: 'fc-sys',
    publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now,
  } as SubsystemSpec);
  saveComponentSpec({
    id: 'worker', name: 'Worker', description: 'a worker component', subsystem: 'dom',
    componentType: 'Orchestrator', dependsOn: [], owns: [], status: 'draft', createdAt: now, updatedAt: now,
  } as ComponentSpec);
  saveSpec('interface', {
    id: 'iworker', name: 'IWorker', description: 'the worker contract', component: 'worker',
    methods: [{ name: 'run', description: 'runs', signature: 'run(): void', returns: 'void' }],
    status: 'draft', createdAt: now, updatedAt: now,
  } as never);
  saveSpec('implementation', {
    id: 'worker_impl', name: 'Worker Impl', description: 'the worker', contract: 'iworker',
    methods: [{ name: 'run', narrative: [step(1, 'first'), step(2, 'second')], detail: 'full' }],
    status: 'draft', createdAt: now, updatedAt: now,
  } as never);
  invalidateSpecCache();
  return root;
}

describe('approved views and field changes', () => {
  let root: string;
  afterEach(() => {
    setProjectRoot(null);
    invalidateSpecCache();
    try { if (root) fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows */ }
  });

  const keptFiles = (): string[] => {
    const dir = path.join(root, '.wai', '.local', 'approved-views');
    return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  };

  it('a capture keeps each spec\'s design view under its digest and ignores .local/ in git', () => {
    root = project();
    const specs = captureApprovedSpecs();
    expect(keptFiles().length).toBe(new Set(Object.values(specs)).size);
    const view = new ApprovedViewStore().view(Object.values(specs)[0]);
    expect(view).not.toBeNull();
    expect(JSON.stringify(view)).not.toContain('updatedAt');
    expect(fs.readFileSync(path.join(root, '.wai', '.gitignore'), 'utf8')).toContain('.local/');
    expect(new ApprovedViewStore().view('0'.repeat(64))).toBeNull();
  });

  it('a capture prunes the views no baseline names, and keeps those a human approval names', () => {
    root = project();
    const first = captureApprovedSpecs();
    const key = Object.keys(first).find((p) => p.includes('worker') && !p.includes('impl') && !p.includes('interface'))!;
    const oldDigest = first[key];
    updateSpec('component', 'worker', { description: 'moved' });
    invalidateSpecCache();
    // Nothing names the first capture any more: its view is pruned.
    const second = captureApprovedSpecs();
    expect(second[key]).not.toBe(oldDigest);
    expect(new ApprovedViewStore().view(oldDigest)).toBeNull();
    expect(new ApprovedViewStore().view(second[key])).not.toBeNull();
    // A human approval keeps its digests' views through a later capture.
    new ReviewStore().save({
      stateId: 'x', specs: second, by: 'human', reviewer: { id: 'me', source: 'git' }, verdict: 'approved', at: now,
    });
    updateSpec('component', 'worker', { description: 'moved again' });
    invalidateSpecCache();
    captureApprovedSpecs();
    expect(new ApprovedViewStore().view(second[key])).not.toBeNull();
  });

  it('a changed description shows as set with before and after', () => {
    root = project();
    const approved = captureApprovedSpecs();
    updateSpec('component', 'worker', { description: 'a better worker' });
    invalidateSpecCache();
    const fields = fieldChanges(approved);
    const key = Object.keys(fields);
    expect(key).toHaveLength(1);
    expect(fields[key[0]]).toEqual([
      expect.objectContaining({ path: 'description', change: 'set', before: expect.stringContaining('a worker component'), after: expect.stringContaining('a better worker') }),
    ]);
  });

  it('a long description carries its whole old and new text in a field change', () => {
    root = project();
    const long = `${'x'.repeat(200)} the middle ${'y'.repeat(200)}`;
    updateSpec('component', 'worker', { description: long });
    invalidateSpecCache();
    const approved = captureApprovedSpecs();
    const revised = long.replace('the middle', 'the revised middle');
    updateSpec('component', 'worker', { description: revised });
    invalidateSpecCache();
    const [change] = Object.values(fieldChanges(approved)).flat();
    expect(change.before).toBe(long);
    expect(change.after).toBe(revised);
  });

  it('specChanges summarizes by default and carries whole values when asked', () => {
    const before = { description: `${'a'.repeat(300)} one ${'b'.repeat(100)}` };
    const after = { description: `${'a'.repeat(300)} two ${'b'.repeat(100)}` };
    const cut = specChanges(before, after)[0];
    expect(cut.before!.length).toBeLessThan(before.description.length);
    const whole = specChanges(before, after, '', true)[0];
    expect(whole.before).toBe(before.description);
    expect(whole.after).toBe(after.description);
  });

  it('an inserted narrative step shows its step paths', () => {
    root = project();
    const approved = captureApprovedSpecs();
    updateSpec('implementation', 'worker_impl', {
      methods: [{ name: 'run', narrative: [step(1, 'first'), step(2, 'inserted'), step(3, 'second')], detail: 'full' }],
    } as never);
    invalidateSpecCache();
    const fields = fieldChanges(approved);
    const changes = Object.values(fields).flat();
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.some((c) => c.path.includes('narrative') && c.path.includes('step'))).toBe(true);
  });

  it('a changed spec with no kept view is absent, and an unchanged one is too', () => {
    root = project();
    const approved = captureApprovedSpecs();
    expect(fieldChanges(approved)).toEqual({});
    updateSpec('component', 'worker', { description: 'changed' });
    invalidateSpecCache();
    fs.rmSync(path.join(root, '.wai', '.local', 'approved-views'), { recursive: true, force: true });
    expect(fieldChanges(approved)).toEqual({});
  });

  /** Init a git repo in the root and commit everything (the lock record included) as the approval. */
  const commitApproval = (): void => {
    const git = (...args: string[]): void => {
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'ignore' });
    };
    git('init', '-q');
    fs.writeFileSync(path.join(root, '.wai', 'lock.json'), '{}');
    git('add', '-A', '-f');
    git('commit', '-q', '-m', 'approve');
  };

  it('a spec with no kept view is read from the lock commit when the committed copy is the approved one', () => {
    root = project();
    const approved = captureApprovedSpecs();
    commitApproval();
    updateSpec('component', 'worker', { description: 'a better worker' });
    invalidateSpecCache();
    fs.rmSync(path.join(root, '.wai', '.local', 'approved-views'), { recursive: true, force: true });
    const fields = fieldChanges(approved);
    expect(Object.keys(fields)).toHaveLength(1);
    expect(Object.values(fields)[0]).toEqual([
      expect.objectContaining({ path: 'description', change: 'set', before: expect.stringContaining('a worker component'), after: expect.stringContaining('a better worker') }),
    ]);
    // The view is kept now: the next read needs no git.
    expect(keptFiles().length).toBeGreaterThan(0);
  });

  it('a committed copy that is not the approved one leaves the spec absent', () => {
    root = project();
    const approved = captureApprovedSpecs();
    commitApproval();
    // The committed file is not what the (different) approved digest names.
    const key = Object.keys(approved).find((p) => p.includes('worker') && !p.includes('impl') && !p.includes('interface'))!;
    updateSpec('component', 'worker', { description: 'changed after' });
    invalidateSpecCache();
    fs.rmSync(path.join(root, '.wai', '.local', 'approved-views'), { recursive: true, force: true });
    expect(fieldChanges({ ...approved, [key]: '1'.repeat(64) })).toEqual({});
  });

  it('fieldLines cuts a long list after twelve and names a spec with no view as changed as a whole', () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ path: `f${i}`, change: 'set' as const, before: 'a', after: 'b' }));
    const at = (fields: Record<string, typeof many> | null) => ({ since: null, baseline: null, diff: null, fields });
    const lines = fieldLines(at({ s: many }), 's');
    expect(lines).toHaveLength(13);
    expect(lines[12]).toContain('3 more');
    expect(fieldLines(at({}), 's')[0]).toContain('changed as a whole: no approved view kept on this checkout');
  });
});

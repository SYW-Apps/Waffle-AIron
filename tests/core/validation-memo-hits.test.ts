import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { validateProject, validateAsComplete } from '../../src/core/validation.js';
import { runWithProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, saveSystemSpec, saveSpec, saveComponentSpec } from '../../src/core/specs.js';
import type { SubsystemSpec, ComponentSpec } from '../../src/models/index.js';

// The validation memo, wired to its real collaborators (the spec loader, the
// files adapter, the source fingerprint and the owner's gate). A remembered
// answer is proven by counting the gate's runs: a hit runs no gate. The memo
// compares files by content, its held digests keyed by each file's full
// identity (inode, size, modification and change times), so even a rewrite
// that keeps a file's size and puts its old modification time back is seen.

const gateRuns = { owner: 0, asComplete: 0 };
vi.mock('../../src/core/spec-validator.js', async (orig) => {
  const actual = await orig<typeof import('../../src/core/spec-validator.js')>();
  return {
    ...actual,
    validateProjectFresh: (...args: Parameters<typeof actual.validateProjectFresh>) => {
      gateRuns.owner += 1;
      return actual.validateProjectFresh(...args);
    },
    validateAsCompleteFresh: (...args: Parameters<typeof actual.validateAsCompleteFresh>) => {
      gateRuns.asComplete += 1;
      return actual.validateAsCompleteFresh(...args);
    },
  };
});

// Result files go to a throwaway cache folder, never the user's.
process.env.WAIRON_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-memo-cache-'));

const now = '2026-11-07T10:00:00Z';

function makeProject(root: string): void {
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', name: 'memo-sys', projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {}, createdAt: now, updatedAt: now,
  }));
  runWithProjectRoot(root, () => {
    saveSystemSpec({
      schemaVersion: '1.0.0', name: 'memo-sys', vision: 'a memo fixture',
      boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now,
    });
    saveSpec('subsystem', {
      id: 'dom', name: 'dom', description: 'the domain', parentSystem: 'memo-sys',
      publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now,
    } as SubsystemSpec);
    saveComponentSpec({
      id: 'worker', name: 'Worker', description: 'a worker component', subsystem: 'dom',
      componentType: 'Orchestrator', dependsOn: ['ghostaaa'], owns: [], status: 'draft', createdAt: now, updatedAt: now,
    } as ComponentSpec);
  });
  // A whole-second modification time, which a later swap can restore exactly.
  fs.utimesSync(workerFile(root), FIXED, FIXED);
  invalidateSpecCache();
}

const FIXED = new Date('2026-01-01T00:00:00Z');

/** The worker's spec file. */
function workerFile(root: string): string {
  return path.join(root, '.wai', 'specs', 'dom', 'worker', '.index.yaml');
}

/** Rename the worker's missing dependency in place, keeping the file's size and putting its modification time back. */
function swapUnseen(root: string): void {
  const file = workerFile(root);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('ghostaaa').join('ghostbbb'));
  fs.utimesSync(file, FIXED, FIXED);
  invalidateSpecCache();
}

/** Whether the run's findings name this dependency id. */
function names(result: ReturnType<typeof validateProject>, id: string): boolean {
  return result.issues.some((i) => i.message.includes(id));
}

describe('validation memo', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-memo-'));
    makeProject(root);
    gateRuns.owner = 0;
    gateRuns.asComplete = 0;
  });
  afterEach(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows file locks */ }
  });

  const run = (options?: Parameters<typeof validateProject>[0]) =>
    runWithProjectRoot(root, () => validateProject(options));

  it('answers an identical run from memory while nothing it reads changed, as a copy', () => {
    const first = run({ projectType: 'backend' });
    expect(names(first, 'ghostaaa')).toBe(true);
    invalidateSpecCache();
    const second = run({ projectType: 'backend' });
    expect(gateRuns.owner).toBe(1);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    second.issues.length = 0;
    expect(run({ projectType: 'backend' }).issues.length).toBe(first.issues.length);
    expect(gateRuns.owner).toBe(1);
  });

  it('runs the gate again for other options', () => {
    run({ projectType: 'backend' });
    run({ projectType: 'backend', treatAllAsComplete: true });
    expect(gateRuns.owner).toBe(2);
  });

  it('runs the gate again once a file under .wai/ changed, even one rewritten to its old size and modification time', () => {
    run({ projectType: 'backend' });
    swapUnseen(root);
    expect(names(run({ projectType: 'backend' }), 'ghostbbb')).toBe(true);
    expect(gateRuns.owner).toBe(2);
  });

  it('remembers the as-complete gate apart from the owner\'s gate', () => {
    const asComplete = () => runWithProjectRoot(root, () => validateAsComplete({ projectType: 'backend' }));
    const first = asComplete();
    expect(names(first, 'ghostaaa')).toBe(true);
    // The as-complete run is remembered, as a copy ...
    const second = asComplete();
    expect(gateRuns.asComplete).toBe(1);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    // ... but never answers the owner's gate, which runs fresh.
    run({ projectType: 'backend' });
    expect(gateRuns.owner).toBe(1);
    // A change under .wai/ runs the as-complete gate again.
    swapUnseen(root);
    expect(names(asComplete(), 'ghostbbb')).toBe(true);
    expect(gateRuns.asComplete).toBe(2);
  });

  it('runs the gate again once a declared member folder changed', () => {
    const member = path.join(root, 'services', 'part');
    fs.mkdirSync(path.join(member, '.wai'), { recursive: true });
    fs.writeFileSync(path.join(member, '.wai', 'note.txt'), 'one');
    const config = JSON.parse(fs.readFileSync(path.join(root, '.wai', 'project.yaml'), 'utf8'));
    fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({ ...config, members: { part: 'services/part' } }));
    invalidateSpecCache();
    run({ projectType: 'backend' });
    run({ projectType: 'backend' });
    expect(gateRuns.owner).toBe(1);
    fs.writeFileSync(path.join(member, '.wai', 'note.txt'), 'two, longer');
    run({ projectType: 'backend' });
    expect(gateRuns.owner).toBe(2);
  });
});

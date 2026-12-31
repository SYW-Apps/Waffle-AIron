import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { validateProject } from '../../src/core/validation.js';
import { runWithProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, saveSystemSpec, saveSpec, saveComponentSpec } from '../../src/core/specs.js';
import type { SubsystemSpec, ComponentSpec } from '../../src/models/index.js';

// The validation memo's entries and its result file, wired to its real
// collaborators. The memory hits, proven by counting the gate's runs, are in
// validation-memo-hits.test.ts.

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

/** Whether the run's findings name this dependency id. */
function names(result: ReturnType<typeof validateProject>, id: string): boolean {
  return result.issues.some((i) => i.message.includes(id));
}

describe('validation memo: memory entries and the result file', () => {
  let root: string;
  let cacheDir: string;
  let previous: string | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-memo2-'));
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-memo2-cache-'));
    previous = process.env.WAIRON_CACHE_DIR;
    process.env.WAIRON_CACHE_DIR = cacheDir;
    makeProject(root);
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.WAIRON_CACHE_DIR; else process.env.WAIRON_CACHE_DIR = previous;
    for (const dir of [root, cacheDir]) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* windows file locks */ }
    }
  });

  const entry = (n: number) => ({
    optionsKey: 'owner:k', treeFingerprint: `t${n}`, codeFingerprint: `c${n}`, inputs: { paths: [], listed: [] }, inputsFingerprint: 'none',
    result: { valid: true, issues: [], validatorVersion: String(n) },
  }) as never;

  it('keeps up to eight entries per root and options, newest first, found by both fingerprints', async () => {
    const memo = await import('../../src/core/validation-memo.js');
    for (let n = 1; n <= 9; n++) memo.put(root, entry(n));
    expect(memo.get(root, 'owner:k', 't1', 'c1')).toBeUndefined();
    expect(memo.get(root, 'owner:k', 't2', 'c2')).toBeDefined();
    expect(memo.get(root, 'owner:k', 't9', 'c2')).toBeUndefined();
    expect(memo.get(root, 'owner:k', 't9', 'c9')).toBeDefined();
  });

  it('remembers no rehearsal, neither in memory nor in a result file', () => {
    const results = path.join(cacheDir, 'validation-results');
    runWithProjectRoot(root, () => validateProject({ projectType: 'backend', rehearsal: true }));
    expect(fs.existsSync(results) ? fs.readdirSync(results) : []).toEqual([]);
  });

  it('removes the results older than 30 days with the first it writes, and renews one still in use', async () => {
    const results = path.join(cacheDir, 'validation-results');
    fs.mkdirSync(results, { recursive: true });
    const old = path.join(results, `${'a'.repeat(32)}.json`);
    const recent = path.join(results, `${'b'.repeat(32)}.json`);
    const other = path.join(results, 'notes.json');
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
    for (const [file, age] of [[old, 40], [recent, 10], [other, 40]] as const) {
      fs.writeFileSync(file, '[]');
      fs.utimesSync(file, daysAgo(age), daysAgo(age));
    }
    vi.resetModules();
    const memo = await import('../../src/core/validation-memo.js');
    memo.filePut(root, entry(1));
    await vi.waitFor(() => expect(fs.existsSync(old)).toBe(false));
    expect(fs.existsSync(recent) && fs.existsSync(other)).toBe(true);

    // A result of this root last written two days ago is written again, unchanged.
    const own = path.join(results, fs.readdirSync(results).find((n) => !n.startsWith('a') && !n.startsWith('b') && n !== 'notes.json')!);
    const text = fs.readFileSync(own, 'utf8');
    fs.utimesSync(own, daysAgo(2), daysAgo(2));
    memo.renew(root);
    expect(Date.now() - fs.statSync(own).mtimeMs).toBeLessThan(60_000);
    expect(fs.readFileSync(own, 'utf8')).toBe(text);
    // A root with no result file is left without one.
    const count = fs.readdirSync(results).length;
    memo.renew(path.join(root, 'none'));
    expect(fs.readdirSync(results)).toHaveLength(count);
  });

  it('does not answer from an entry written by another build of the same release', async () => {
    const memo = await import('../../src/core/validation-memo.js');
    memo.filePut(root, entry(1));
    expect(memo.fileGet(root, 'owner:k', 't1', 'c1')).toBeDefined();
    const file = path.join(cacheDir, 'validation-results', fs.readdirSync(path.join(cacheDir, 'validation-results'))[0]);
    const rows = JSON.parse(fs.readFileSync(file, 'utf8')) as { release: string }[];
    rows[0].release = rows[0].release.split('|')[0] + '|1|1';
    fs.writeFileSync(file, JSON.stringify(rows));
    expect(memo.fileGet(root, 'owner:k', 't1', 'c1')).toBeUndefined();
  });

  it('answers a fresh process from the result file, and a corrupt file is a miss', async () => {
    const first = runWithProjectRoot(root, () => validateProject({ projectType: 'backend' }));
    expect(names(first, 'ghostaaa')).toBe(true);
    const resultFiles = fs.readdirSync(path.join(cacheDir, 'validation-results'));
    expect(resultFiles).toHaveLength(1);
    swapUnseenKeepingContent(root);
    // A fresh module graph has an empty memory cache: only the file can answer.
    vi.resetModules();
    const fresh = await import('../../src/core/validation-memo.js');
    const fsUtils = await import('../../src/utils/fs.js');
    const specs = await import('../../src/core/specs.js');
    specs.invalidateSpecCache();
    const second = fsUtils.runWithProjectRoot(root, () => fresh.validateProject({ projectType: 'backend' }));
    expect(second).toEqual(first);
    // Corrupt the file: the next fresh process runs the gate instead of failing.
    fs.writeFileSync(path.join(cacheDir, 'validation-results', resultFiles[0]), '{ not json');
    vi.resetModules();
    const again = await import('../../src/core/validation-memo.js');
    const fsUtils2 = await import('../../src/utils/fs.js');
    const specs2 = await import('../../src/core/specs.js');
    specs2.invalidateSpecCache();
    expect(() => fsUtils2.runWithProjectRoot(root, () => again.validateProject({ projectType: 'backend' }))).not.toThrow();
    expect(again.fileGet(root, 'owner:x', 'a', 'b')).toBeUndefined();
  });
});

/** Rewrite the worker spec with the same bytes it already has, a new modification time: the content is unchanged. */
function swapUnseenKeepingContent(root: string): void {
  const file = workerFile(root);
  fs.writeFileSync(file, fs.readFileSync(file));
  invalidateSpecCache();
}

import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { setProjectRoot } from '../../src/utils/fs.js';
import {
  saveSystemSpec, saveSpec, saveComponentSpec, saveInterfaceSpec, saveGroupSpec, updateSpec, invalidateSpecCache,
} from '../../src/core/specs.js';
import { diffAgainstApproval, approvalVerdict } from '../../src/core/approval.js';
import { fieldLines, type ReviewBaselineDiff } from '../../src/core/reviews.js';
import { lastCommitOf, isShallow } from '../../src/core/adapters/git-source.js';
import { runLock } from '../../src/commands/lock.js';
import { computeApprovalId } from '../../src/core/validation.js';
import type { ComponentSpec, SubsystemSpec } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// A review says what it could not read. The lock commit's copies pair a
// regroup in a clone that keeps no approved views; a shallow clone's cut is
// never taken for the lock commit, and the history gap is named; a spec no one
// edited whose digest moved is told apart from a design change.
// ---------------------------------------------------------------------------

vi.mock('inquirer', () => ({ default: { prompt: vi.fn() } }));

const now = '2026-12-09T10:00:00.000Z';
const REASON = { intent: 'These members belong apart from the rest because they change together.', responsibility: 'Holds exactly the members that serve that one purpose, and nothing else.' };
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
const dirs: string[] = [];

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-history-gap-'));
  dirs.push(d);
  return d;
}

function project(rootDir: string): void {
  fs.mkdirSync(path.join(rootDir, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', id: 'gap', name: 'gap-system', targets: [], rules: {}, createdAt: now, updatedAt: now,
  }));
  fs.writeFileSync(path.join(rootDir, '.gitignore'), '.wai/.local/\n');
  setProjectRoot(rootDir);
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'gap-system', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  saveSpec('subsystem', {
    id: 'core-sub', name: 'core-sub', description: 'd', parentSystem: 'gap-system', publicInterfaces: [], trustedLinks: [],
    status: 'complete', createdAt: now, updatedAt: now,
  } as SubsystemSpec);
  for (const id of ['alpha', 'beta']) {
    saveGroupSpec({ kind: 'group', id, name: id, holds: 'components', subsystem: 'core-sub', ...REASON, createdAt: now, updatedAt: now } as never);
  }
  saveComponentSpec({
    id: 'worker', name: 'worker', description: 'component under test', subsystem: 'core-sub', componentType: 'Orchestrator',
    group: 'alpha', owns: [], dependsOn: [], status: 'complete', createdAt: now, updatedAt: now,
  } as ComponentSpec);
  saveInterfaceSpec({
    id: 'iworker', name: 'iworker', description: 'contract', component: 'worker', status: 'complete', createdAt: now, updatedAt: now,
    methods: [{ name: 'work', description: 'Does the work.', signature: 'work(): void', returns: 'void', params: [] }],
  });
  invalidateSpecCache();
}

async function lock(rootDir: string): Promise<void> {
  setProjectRoot(rootDir);
  invalidateSpecCache();
  await runLock({ yes: true }, { valid: true, issues: [] }, computeApprovalId());
  invalidateSpecCache();
}

/** A project locked and committed, then one more commit that does not touch the lock. */
async function lockedRepository(): Promise<string> {
  const rootDir = tempDir();
  git(rootDir, 'init', '-q');
  project(rootDir);
  await lock(rootDir);
  git(rootDir, 'add', '-A');
  git(rootDir, 'commit', '-qm', 'lock');
  fs.writeFileSync(path.join(rootDir, 'README.md'), 'later\n');
  git(rootDir, 'add', '-A');
  git(rootDir, 'commit', '-qm', 'later');
  return rootDir;
}

/** A clone of the repository (depth 1 when asked), bound as the project root. */
function cloneOf(origin: string, depth?: number): string {
  const target = path.join(tempDir(), 'clone');
  execFileSync('git', ['clone', '-q', ...(depth ? ['--depth', String(depth)] : []), `file://${origin.split(path.sep).join('/')}`, target], { env: GIT_ENV, stdio: 'ignore' });
  setProjectRoot(target);
  invalidateSpecCache();
  return target;
}

function regroup(): void {
  updateSpec('component', 'worker', { group: 'beta' });
  invalidateSpecCache();
}

afterEach(() => {
  vi.restoreAllMocks();
  setProjectRoot(null);
  invalidateSpecCache();
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* win locks */ }
  }
});

describe('the lock commit in a shallow clone', () => {
  it('is none at the cut, and the clone says it is shallow', async () => {
    const origin = await lockedRepository();
    const full = cloneOf(origin);
    expect(isShallow(full)).toBe(false);
    expect(lastCommitOf(full, '.wai/lock.json')).toBe(git(full, 'rev-parse', 'HEAD~1').trim());
    const shallow = cloneOf(origin, 1);
    expect(isShallow(shallow)).toBe(true);
    expect(lastCommitOf(shallow, '.wai/lock.json')).toBeNull();
  });
});

describe('a regroup in a clone that keeps no approved views', () => {
  it('is paired from the lock commit when the clone holds it', async () => {
    const origin = await lockedRepository();
    cloneOf(origin);
    regroup();
    const diff = diffAgainstApproval()!;
    expect(diff.historyGap).toBeNull();
    expect(diff.movedAndChanged).toHaveLength(1);
    expect(diff.movedAndChanged[0]).toMatch(/\(group alpha -> beta\)$/);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
  });

  it('stays added plus removed in a shallow clone, and the verdict says why and what restores it', async () => {
    const origin = await lockedRepository();
    cloneOf(origin, 1);
    regroup();
    const diff = diffAgainstApproval()!;
    expect(diff.historyGap).toBe('shallow');
    expect(diff.movedAndChanged).toEqual([]);
    expect(diff.added.some((p) => /worker/.test(p))).toBe(true);
    const verdict = approvalVerdict().text;
    expect(verdict).toMatch(/history is cut before the commit that wrote \.wai\/lock\.json/);
    expect(verdict).toMatch(/fetch-depth: 0/);
  });

  it('names the gap as absent outside any work tree', async () => {
    const rootDir = tempDir();
    project(rootDir);
    await lock(rootDir);
    fs.rmSync(path.join(rootDir, '.wai', '.local', 'approved-views'), { recursive: true, force: true });
    regroup();
    const diff = diffAgainstApproval()!;
    expect(diff.historyGap).toBe('absent');
    expect(approvalVerdict().text).toMatch(/no commit of \.wai\/lock\.json is in this checkout/);
  });
});

describe('a spec no one edited whose digest moved', () => {
  it('is re-read only: still changed, and the verdict and the review say it is no design change', async () => {
    const rootDir = tempDir();
    git(rootDir, 'init', '-q');
    project(rootDir);
    await lock(rootDir);
    // Stand in for an older build's reading: the record's digest of the contract differs, its file does not.
    const lockPath = path.join(rootDir, '.wai', 'lock.json');
    const record = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { specs: Record<string, string>; validatorVersion: string };
    const key = Object.keys(record.specs).find((k) => /iworker|interface/.test(k) && /worker/.test(k))!;
    expect(key).toBeDefined();
    record.specs[key] = 'sha256:' + '0'.repeat(64);
    record.validatorVersion = '7.0.0-dev.29';
    fs.writeFileSync(lockPath, JSON.stringify(record, null, 2));
    git(rootDir, 'add', '-A');
    git(rootDir, 'commit', '-qm', 'lock');
    invalidateSpecCache();
    const diff = diffAgainstApproval()!;
    expect(diff.changed).toContain(key);
    expect(diff.rereadOnly).toEqual([key]);
    expect(approvalVerdict().text).toMatch(/not edited since the approval: this build reads it differently than 7\.0\.0-dev\.29, which approved it/);
    const review: ReviewBaselineDiff = { since: 'x', baseline: 'lock', diff, fields: {}, approvedWith: '7.0.0-dev.29' };
    expect(fieldLines(review, key)[0]).toMatch(/not edited since the approval/);
  });

  it('is not re-read only once someone edits it', async () => {
    const rootDir = tempDir();
    git(rootDir, 'init', '-q');
    project(rootDir);
    await lock(rootDir);
    git(rootDir, 'add', '-A');
    git(rootDir, 'commit', '-qm', 'lock');
    updateSpec('interface', 'iworker', { description: 'contract, edited' });
    invalidateSpecCache();
    const diff = diffAgainstApproval()!;
    expect(diff.changed.some((p) => /worker/.test(p))).toBe(true);
    expect(diff.rereadOnly).toEqual([]);
  });
});

describe('field review without fields', () => {
  it('says the history is cut, never an empty list', () => {
    const diff = { added: [], changed: ['a.yaml'], removed: [], unchangedPaths: [], moved: [], movedAndChanged: [], rereadOnly: [], historyGap: 'shallow' as const };
    const review: ReviewBaselineDiff = { since: 'x', baseline: 'lock', diff, fields: {}, approvedWith: null };
    expect(fieldLines(review, 'a.yaml')[0]).toMatch(/history is cut .*fetch-depth: 0/);
  });
});

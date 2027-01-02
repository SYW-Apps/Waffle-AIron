import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import * as yaml from 'js-yaml';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { diffAgainstApproval, approvalVerdict } from '../../src/core/approval.js';
import { approvedRevision, memberRevisions } from '../../src/core/external-producers.js';
import { runLock } from '../../src/commands/lock.js';
import { computeApprovalId } from '../../src/core/validation.js';
import { materializeFixtureProject, BASE_FIXTURE_RULES, type FixtureTree } from '../rules-matrix/harness.js';

// ---------------------------------------------------------------------------
// While a lock record carries `upgraded`, the commit that last changed
// .wai/lock.json may hold specs the upgrade itself rewrote: no changed spec is
// called unedited, and a surface baseline read there is labelled as an
// upgrade's, never as the approval. Real commits in a throwaway repository.
// ---------------------------------------------------------------------------

vi.mock('inquirer', () => ({ default: { prompt: vi.fn() } }));

const TS = '2026-12-09T10:00:00.000Z';
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
const dirs: string[] = [];

const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd: dir, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const commitAll = (dir: string, message: string): void => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', message);
};

function bind(dir: string): void {
  setProjectRoot(dir);
  invalidateSpecCache();
}

function project(dir: string, id: string, extra: Record<string, unknown> = {}): void {
  fs.mkdirSync(dir, { recursive: true });
  materializeFixtureProject(dir, {
    system: { name: id, vision: 'A system that does one thing well for people.' },
    subsystems: [{ id: 'app', description: 'App.' }],
    components: [{ id: 'worker', componentType: 'Orchestrator', description: 'Works.', dependsOn: [] }],
    interfaces: [{ id: 'iworker', component: 'worker', methods: [{ name: 'run', description: 'Run.', params: [], returns: 'void', effect: 'none' }] }],
  } as unknown as FixtureTree);
  fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), yaml.dump({
    schemaVersion: '1.0.0', id, name: id, targets: [], rules: BASE_FIXTURE_RULES,
    extensions: { packs: [], useGlobalPacks: false }, ...extra, createdAt: TS, updatedAt: TS,
  }, { noRefs: true, lineWidth: 200 }));
  fs.writeFileSync(path.join(dir, '.gitignore'), '.wai/.local/\n');
}

function tempRepo(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-upgraded-')));
  dirs.push(d);
  git(d, 'init', '-q');
  git(d, 'config', 'core.autocrlf', 'false');
  return d;
}

async function lock(dir: string): Promise<void> {
  bind(dir);
  await runLock({ yes: true }, { valid: true, issues: [] }, computeApprovalId());
  invalidateSpecCache();
}

/** Rewrite a committed lock record as \`wairon upgrade\` leaves it. */
function asUpgraded(dir: string, carried: boolean, edit: (record: { specs: Record<string, string> }) => void = () => {}): void {
  const file = path.join(dir, '.wai', 'lock.json');
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  record.upgraded = { fromFormat: 3, carried };
  edit(record);
  fs.writeFileSync(file, JSON.stringify(record, null, 2) + '\n');
}

afterEach(() => {
  vi.restoreAllMocks();
  setProjectRoot(null);
  invalidateSpecCache();
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* windows locks */ }
  }
});

describe('a spec that moved under an upgraded record', () => {
  it.each([true, false])('is never called unedited (approval carried: %s)', async (carried) => {
    const dir = tempRepo();
    project(dir, 'shop');
    await lock(dir);
    let key = '';
    asUpgraded(dir, carried, (record) => {
      key = Object.keys(record.specs).find((k) => k.includes('iworker'))!;
      record.specs[key] = 'sha256:' + '0'.repeat(64);
    });
    commitAll(dir, 'upgrade');
    bind(dir);
    const diff = diffAgainstApproval()!;
    expect(diff.changed).toContain(key);
    expect(diff.rereadOnly).toEqual([]);
    expect(approvalVerdict().text).not.toMatch(/not edited since the approval/);
  });
});

describe('the label of a surface baseline', () => {
  it('names the approval, or the upgrade of it when the commit holds an upgraded record', async () => {
    const dir = tempRepo();
    project(dir, 'shop');
    await lock(dir);
    commitAll(dir, 'lock');
    bind(dir);
    expect(approvedRevision().label).toMatch(/^the last approval, committed at [0-9a-f]{12}$/);
    asUpgraded(dir, true);
    commitAll(dir, 'upgrade');
    bind(dir);
    expect(approvedRevision().label).toMatch(/^the upgrade of the last approval, committed at [0-9a-f]{12}$/);
    expect(approvedRevision('HEAD').label).toMatch(/^HEAD \([0-9a-f]{12}\)$/);
  });

  it('says the same of a member\'s own revision', async () => {
    const dir = tempRepo();
    const lib = path.join(dir, 'lib');
    const app = path.join(dir, 'app');
    project(lib, 'lib');
    project(app, 'shop', { members: { lib: '../lib' } });
    await lock(lib);
    commitAll(dir, 'lock');
    bind(app);
    expect(memberRevisions()[0]?.revision?.label).toMatch(/^its own last committed approval \([0-9a-f]{12}\)$/);
    asUpgraded(lib, false);
    commitAll(dir, 'upgrade');
    bind(app);
    expect(memberRevisions()[0]?.revision?.label).toMatch(/^the upgrade of its own last committed approval \([0-9a-f]{12}\)$/);
  });
});

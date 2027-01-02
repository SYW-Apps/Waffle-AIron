import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { setProjectRoot, runWithProjectRoot } from '../../src/utils/fs.js';
import { writeSpecFile } from '../../src/core/spec-files.js';
import { invalidateSpecCache, reviseProject } from '../../src/core/specs.js';
import { projectFamilyGraph } from '../../src/core/project-family.js';
import { validateProject, validateAsComplete } from '../../src/core/validation.js';
import { memberSource } from '../../src/core/external-producers.js';
import { stageRecorder } from '../../src/core/stage-recorder.js';
import { StageGate } from '../../src/validator/stages.js';
import { SubsystemSpecSchema, SystemSpecSchema } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// 2c.3b wave A — families on git, the core half:
//  - one routing rule for member declaration problems (spec_index step 3):
//    each problem reported by exactly one error finding, and recorded as a
//    member-refused family problem with its cause;
//  - external_producers.memberSource: where a member keeps its stages,
//    classified relative to its parent;
//  - stage_gate.sourceVersion: the version a source holds, with its key;
//  - stage_recorder.held over git stage branches (fail closed);
//  - core_orchestrator.reviseProject: family ladder notes.
// Real temp directories and local git repositories; nothing needs a network.
// ---------------------------------------------------------------------------

const STAMP = '2026-12-19T00:00:00.000Z';
const COMMIT = 'a'.repeat(40);
const cleanups: (() => void)[] = [];
const REDIRECTED = ['WAIRON_CACHE_DIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(REDIRECTED.map((k) => [k, process.env[k]]));
  const home = tempDir('wairon-home-');
  for (const k of REDIRECTED) process.env[k] = k === 'WAIRON_CACHE_DIR' ? tempDir('wairon-cache-') : home;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  vi.restoreAllMocks();
  for (const k of REDIRECTED) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const c of cleanups.splice(0)) {
    try { c(); } catch { /* windows file locks */ }
  }
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

function bind(dir: string): void {
  setProjectRoot(dir);
  invalidateSpecCache();
}

/** git, quietly, with an identity so a commit works on any machine. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Wave A', '-c', 'user.email=wave-a@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** A project at `dir`: its configuration (id, name, extra fields), an L0 and one subsystem. */
function project(dir: string, id: string, extra: Record<string, unknown> = {}): string {
  fs.mkdirSync(path.join(dir, '.wai'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), yaml.dump({
    schemaVersion: '1.0.0', id, name: id, targets: [], createdAt: STAMP, updatedAt: STAMP, ...extra,
  }));
  writeSpecFile(path.join(dir, '.wai', 'specs', '.index.yaml'), SystemSpecSchema.parse({
    schemaVersion: '1.0.0', name: id, vision: `The ${id} project`, boundaries: [], globalRequirements: [], createdAt: STAMP, updatedAt: STAMP,
  }));
  writeSpecFile(path.join(dir, '.wai', 'specs', 'core', '.index.yaml'), SubsystemSpecSchema.parse({
    id: 'core', name: 'core', description: `The ${id} core`, parentSystem: id,
    publicInterfaces: [], trustedLinks: [], status: 'complete', createdAt: STAMP, updatedAt: STAMP,
  }));
  return dir;
}

/** The member-refused problems of the bound root, by alias. */
function refusedAt(root: string): Map<string, { cause?: string; loaderCode?: string; detail: string; fault?: string }> {
  bind(root);
  const out = new Map<string, { cause?: string; loaderCode?: string; detail: string; fault?: string }>();
  for (const p of projectFamilyGraph().problems) {
    if (p.kind !== 'member-refused' || p.projects[0] !== '') continue;
    expect(out.has(p.id!), `one member-refused problem per declaration (${p.id})`).toBe(false);
    out.set(p.id!, { cause: p.cause, loaderCode: p.loaderCode, detail: p.detail, fault: p.fault });
  }
  return out;
}

/** The codes that could report a member declaration problem. */
const MEMBER_CODES = new Set(['PROJECTPATH_ESCAPE', 'CIRCULAR_SUBPROJECT_REFERENCE', 'MEMBER_KIND_MISMATCH', 'MEMBER_DECLARATION_INVALID', 'PART_UNAVAILABLE', 'MEMBER_NOT_FOUND']);

describe('spec_index step 3 — one routing rule for member declaration problems', () => {
  // The fix each declaration fault names (integrity_rules memberDeclarations step 7).
  const FIXES = { use: 'write the `use` as a list', as: 'write `as: part` or `as: project`', source: 'give exactly one source in the location grammar', 'no-source': 'give the member exactly one source', 'long-form-path': 'run `wairon upgrade`', 'git-only-field': 'drop `ref` or `dir`', externals: 'keep the alias in one of the two sections' };
  // Each declaration problem, and the one error finding that reports it.
  const table: { name: string; member: unknown; externals?: Record<string, unknown>; code: string; cause: string; loaderCode?: string; fault: string }[] = [
    { name: 'a malformed `use`', member: { source: 'services/x', use: ['Not A Name'] }, code: 'MEMBER_DECLARATION_INVALID', cause: 'declaration', fault: 'use' },
    { name: 'an unknown `as`', member: { source: 'services/x', as: 'module' }, code: 'MEMBER_DECLARATION_INVALID', cause: 'declaration', fault: 'as' },
    { name: 'a git source without its commit', member: 'file:///srv/repos/x.git', code: 'MEMBER_DECLARATION_INVALID', cause: 'declaration', fault: 'source' },
    { name: 'a git source with a branch for a commit', member: 'file:///srv/repos/x.git#main', code: 'MEMBER_DECLARATION_INVALID', cause: 'declaration', fault: 'source' },
    { name: 'no source', member: { description: 'nowhere' }, code: 'MEMBER_DECLARATION_INVALID', cause: 'declaration', fault: 'no-source' },
    { name: 'an empty source', member: '', code: 'MEMBER_DECLARATION_INVALID', cause: 'declaration', fault: 'source' },
    { name: 'both `source` and `path`', member: { source: 'services/x', path: 'services/x' }, code: 'MEMBER_DECLARATION_INVALID', cause: 'declaration', fault: 'long-form-path' },
    { name: 'the wairon-5 long-form `path`', member: { path: 'services/x' }, code: 'MEMBER_DECLARATION_INVALID', cause: 'declaration', fault: 'long-form-path' },
    { name: 'an absolute path', member: '/srv/x', code: 'MEMBER_DECLARATION_INVALID', cause: 'declaration', fault: 'source' },
    { name: '`ref` on a path source', member: { source: 'services/x', ref: 'main' }, code: 'MEMBER_DECLARATION_INVALID', cause: 'declaration', fault: 'git-only-field' },
    { name: 'an alias also under `externals`', member: 'services/x', externals: { x: { project: 'x' } }, code: 'MEMBER_DECLARATION_INVALID', cause: 'declaration', fault: 'externals' },
    { name: 'an inner `..`', member: 'services/../../x', code: 'PROJECTPATH_ESCAPE', cause: 'loader', loaderCode: 'PROJECTPATH_ESCAPE', fault: 'escape' },
    { name: 'a hosted source asserted `as: part`', member: { source: 'hosted:x', as: 'part' }, code: 'MEMBER_KIND_MISMATCH', cause: 'routed', fault: 'hosted-part' },
  ];

  for (const row of table) {
    it(`${row.name} is reported once, as ${row.code}, and recorded member-refused (cause ${row.cause})`, () => {
      const root = project(tempDir('wairon-route-'), 'clinic', { members: { x: row.member }, ...(row.externals ? { externals: row.externals } : {}) });
      // The member's folder exists, so nothing but the declaration could be reported.
      project(path.join(root, 'services', 'x'), 'x');
      const refused = refusedAt(root);
      expect(refused.get('x')).toMatchObject({ cause: row.cause, fault: row.fault, ...(row.loaderCode ? { loaderCode: row.loaderCode } : {}) });
      if (row.cause !== 'loader') expect(refused.get('x')!.loaderCode).toBeUndefined();
      const reports = validateProject().issues.filter((i) => i.severity === 'error' && MEMBER_CODES.has(i.code));
      expect(reports.map((i) => i.code)).toEqual([row.code]);
      // The fix is picked from the fault, never from the detail's words.
      const fix = (FIXES as Record<string, string>)[row.fault];
      if (row.code === 'MEMBER_DECLARATION_INVALID') expect(reports[0].message).toContain(`Fix: ${fix}`);
      // Never a part-unavailable: that is only a part whose files cannot be read.
      expect(projectFamilyGraph().problems.some((p) => p.kind === 'part-unavailable')).toBe(false);
    });
  }

  it('names the fix: `wairon upgrade` for the long-form `path`, one section for the externals conflict', () => {
    const root = project(tempDir('wairon-route-'), 'clinic', {
      members: { old: { path: 'services/old' }, x: 'services/x' },
      externals: { x: { project: 'x' } },
    });
    bind(root);
    const messages = validateProject().issues.filter((i) => i.code === 'MEMBER_DECLARATION_INVALID').map((i) => i.message);
    expect(messages.find((m) => m.includes('"old"'))).toMatch(/wairon upgrade/);
    expect(messages.find((m) => m.includes('"x"'))).toMatch(/keep the alias in one of the two sections/);
    // The alias conflict is still recorded for the externals side.
    expect(projectFamilyGraph().problems.some((p) => p.kind === 'alias-conflict' && p.id === 'x')).toBe(true);
  });

  it('records a containment loop as member-refused (cause loader, CIRCULAR_SUBPROJECT_REFERENCE), its loader issue standing', () => {
    const root = project(tempDir('wairon-loop-'), 'clinic', { members: { inner: 'inner' } });
    project(path.join(root, 'inner'), 'inner', { members: { back: 'loop' } });
    // A link inside the member back to its own folder: the walk meets a directory already on it.
    const link = path.join(root, 'inner', 'loop');
    try {
      fs.symlinkSync(path.join(root, 'inner'), link, 'junction');
    } catch {
      return; // no links on this machine
    }
    bind(root);
    const graph = projectFamilyGraph();
    const loop = graph.problems.find((p) => p.kind === 'member-refused' && p.id === 'back');
    expect(loop).toMatchObject({ cause: 'loader' });
    expect(['CIRCULAR_SUBPROJECT_REFERENCE', 'PROJECTPATH_ESCAPE']).toContain(loop.loaderCode);
  });

  it('an `as` the content contradicts is found on the followed member, never member-refused', () => {
    const root = project(tempDir('wairon-route-'), 'clinic', { members: { x: { source: 'services/x', as: 'part' } } });
    project(path.join(root, 'services', 'x'), 'x');
    expect(refusedAt(root).size).toBe(0);
    expect(validateProject().issues.filter((i) => i.code === 'MEMBER_KIND_MISMATCH')).toHaveLength(1);
  });

  it('MEMBER_DECLARATION_INVALID fails the lock\'s gate (validateAsComplete), as every error does', () => {
    const root = project(tempDir('wairon-lock-'), 'clinic', { members: { x: { source: 'services/x', as: 'module' } } });
    bind(root);
    const gate = validateAsComplete({});
    expect(gate.valid).toBe(false);
    expect(gate.issues.some((i) => i.code === 'MEMBER_DECLARATION_INVALID' && i.severity === 'error')).toBe(true);
  });
});

describe('external_producers.memberSource — where a member keeps its stages, relative to its parent', () => {
  const ladder = [{ name: 'dev', branch: 'main' }, { name: 'prod', branch: 'release' }];

  it('answers the problem for an alias with no member, a hosted member and a part', () => {
    const root = project(tempDir('wairon-ms-'), 'clinic', { members: { cloud: 'hosted:cloud', piece: 'piece' } });
    fs.mkdirSync(path.join(root, 'piece', '.wai', 'specs'), { recursive: true });
    bind(root);
    expect(memberSource('nobody', 'prod').problem).toMatch(/no member is declared under the alias "nobody"/);
    expect(memberSource('cloud', 'prod').problem).toMatch(/hosted record, read on its hosting server only/);
    expect(memberSource('piece', 'prod').problem).toMatch(/is a part/);
  });

  it('reads a git source through its full-history mirror in the cache', () => {
    const work = project(tempDir('wairon-ms-src-'), 'lib');
    git(work, 'init', '-q', '-b', 'main');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'lib');
    const commit = git(work, 'rev-parse', 'HEAD');
    const url = `file:///${work.replace(/\\/g, '/').replace(/^\//, '')}`;
    const root = project(tempDir('wairon-ms-'), 'clinic', { members: { lib: `${url}#${commit}` } });
    bind(root);
    const source = memberSource('lib', 'prod');
    expect(source.problem).toBeUndefined();
    expect(source).toMatchObject({ alias: 'lib', stage: 'prod', mirror: true, dir: '' });
    expect(fs.existsSync(source.repository!)).toBe(true);
    // Offline with the mirror held: the same; a fresh cache offline: not compared.
    expect(memberSource('lib', 'prod', true).repository).toBe(source.repository);
    process.env.WAIRON_CACHE_DIR = tempDir('wairon-cache-');
    expect(memberSource('lib', 'prod', true).problem).toMatch(/not compared offline/);
  });

  it('a member of a parent read from the fetch cache travels with it inside the entry, and is refused outside it', () => {
    const entry = path.join(process.env.WAIRON_CACHE_DIR!, 'git', 'f'.repeat(64), COMMIT);
    const parent = project(path.join(entry, 'apps', 'clinic'), 'clinic', { members: { lib: 'lib', side: '../side' } });
    project(path.join(parent, 'lib'), 'lib');
    project(path.join(entry, 'apps', 'side'), 'side');
    bind(parent);
    expect(memberSource('lib', 'prod')).toEqual({ alias: 'lib', stage: 'prod', inParentRepository: true });
    // `../side` resolves inside the entry too (the parent is not at its top): it travels with it.
    expect(memberSource('side', 'prod').inParentRepository).toBe(true);

    const top = project(path.join(entry.replace(COMMIT, 'b'.repeat(40))), 'top', { members: { beside: '../beside' } });
    bind(top);
    expect(memberSource('beside', 'prod').problem).toMatch(/lies outside top's pinned commit.*declare it by its own git source/);
  });

  it('a contained or `../` member in its parent\'s own repository travels with it', () => {
    const repo = tempDir('wairon-ms-repo-');
    git(repo, 'init', '-q', '-b', 'main');
    const parent = project(path.join(repo, 'apps', 'clinic'), 'clinic', { stages: ladder, members: { lib: 'lib', side: '../side' } });
    project(path.join(parent, 'lib'), 'lib', { stages: ladder });
    project(path.join(repo, 'apps', 'side'), 'side', { stages: ladder });
    bind(parent);
    expect(memberSource('lib', 'prod')).toEqual({ alias: 'lib', stage: 'prod', inParentRepository: true });
    expect(memberSource('side', 'prod')).toEqual({ alias: 'side', stage: 'prod', inParentRepository: true });
  });

  it('refuses a contained member that is a nested repository of its own (a submodule)', () => {
    const repo = tempDir('wairon-ms-repo-');
    git(repo, 'init', '-q', '-b', 'main');
    const parent = project(repo, 'clinic', { members: { lib: 'lib' } });
    project(path.join(parent, 'lib'), 'lib');
    git(path.join(parent, 'lib'), 'init', '-q', '-b', 'main');
    bind(parent);
    expect(memberSource('lib', 'prod').problem).toMatch(/nested repository of its own \(a submodule\)/);
  });

  it('answers a member whose folder is not present: a contained one missing (sparse), a `../` one not checked out', () => {
    const root = project(tempDir('wairon-ms-'), 'clinic', { members: { lib: 'lib', side: '../side-missing' } });
    bind(root);
    expect(memberSource('lib', 'prod').problem).toMatch(/not in its parent's working tree \(a sparse or partial checkout\)/);
    expect(memberSource('side', 'prod').problem).toMatch(/not checked out beside its parent/);
  });

  describe('a `../` member in a repository of its own', () => {
    function family(withOrigin: boolean): { parent: string; side: string; bare?: string } {
      const base = tempDir('wairon-ms-own-');
      const parent = project(path.join(base, 'clinic'), 'clinic', { members: { side: '../side' } });
      const side = project(path.join(base, 'side'), 'side', { stages: ladder });
      git(side, 'init', '-q', '-b', 'main');
      git(side, 'add', '-A');
      git(side, 'commit', '-q', '-m', 'side');
      if (!withOrigin) return { parent, side };
      const bare = path.join(tempDir('wairon-ms-bare-'), 'side.git');
      git(path.dirname(bare), 'clone', '-q', '--bare', side, bare);
      git(bare, 'branch', 'release', 'main');
      git(side, 'remote', 'add', 'origin', bare);
      return { parent, side, bare };
    }

    it('fetches its stage branch from origin first and answers its repository and ladder', () => {
      const { parent, side } = family(true);
      bind(parent);
      const source = memberSource('side', 'prod');
      expect(source.problem).toBeUndefined();
      expect(source).toMatchObject({ alias: 'side', stage: 'prod', repository: side, mirror: false, dir: '', ladder, fetched: true });
      expect(git(side, 'rev-parse', '--verify', 'origin/release')).toMatch(/^[0-9a-f]{40}$/);
    });

    it('fails closed when the fetch fails (no origin) or nothing may be fetched (offline)', () => {
      const { parent } = family(false);
      bind(parent);
      expect(memberSource('side', 'prod').problem).toMatch(/could not read side's stage branch "release"/);
      expect(memberSource('side', 'prod', true).problem).toMatch(/could not read side's stage branch "release": offline/);
    });

    it('answers a ladder lacking the stage unfetched, so sourceVersion reports unknownStage', () => {
      const { parent } = family(false);
      bind(parent);
      const source = memberSource('side', 'qa');
      expect(source.problem).toBeUndefined();
      expect(source.repository).toBeDefined();
      // Nothing was fetched, so the source is not marked fetched.
      expect(source.fetched).toBeUndefined();
      const version = new StageGate(parent).sourceVersion(source);
      expect(version).toMatchObject({ unknownStage: true, problem: expect.stringMatching(/has no stage "qa"/) });
    });

    it('refuses a stage branch origin lacks: one only local is never read in its place', () => {
      const { parent, side, bare } = family(true);
      git(bare!, 'branch', '-D', 'release');
      git(side, 'branch', 'release', 'main');
      bind(parent);
      const source = memberSource('side', 'prod');
      expect(source.problem).toMatch(/origin has no stage branch "release" for side: not released — push it first/);
      expect(source.repository).toBeUndefined();
    });

    it('refuses a stage branch origin has deleted, though a stale origin/<branch> is left unpruned', () => {
      const { parent, side, bare } = family(true);
      bind(parent);
      expect(memberSource('side', 'prod').problem).toBeUndefined();
      git(bare!, 'branch', '-D', 'release');
      expect(git(side, 'rev-parse', '--verify', 'origin/release')).toMatch(/^[0-9a-f]{40}$/);
      expect(memberSource('side', 'prod').problem).toMatch(/origin has no stage branch "release" for side/);
      // fetchBranch pruned the stale origin/release: it is never read in place of origin's.
      expect(() => git(side, 'rev-parse', '--verify', '--quiet', 'origin/release')).toThrow();
    });

    it('fetches every lower stage branch too, and refuses one origin lacks', { timeout: 120_000 }, () => {
      const three = [{ name: 'dev', branch: 'main' }, { name: 'staging', branch: 'staging' }, { name: 'prod', branch: 'release' }];
      const base = tempDir('wairon-ms-own-');
      const parent = project(path.join(base, 'clinic'), 'clinic', { members: { side: '../side' } });
      const side = project(path.join(base, 'side'), 'side', { stages: three });
      git(side, 'init', '-q', '-b', 'main');
      git(side, 'add', '-A');
      git(side, 'commit', '-q', '-m', 'side');
      const bare = path.join(tempDir('wairon-ms-bare-'), 'side.git');
      git(path.dirname(bare), 'clone', '-q', '--bare', side, bare);
      git(bare, 'branch', 'staging', 'main');
      git(bare, 'branch', 'release', 'main');
      git(side, 'remote', 'add', 'origin', bare);
      bind(parent);
      expect(memberSource('side', 'prod').problem).toBeUndefined();
      expect(git(side, 'rev-parse', '--verify', 'origin/staging')).toMatch(/^[0-9a-f]{40}$/);
      // The lower branch gone from origin (a stale origin/staging stays): refused, naming it.
      git(bare, 'branch', '-D', 'staging');
      expect(memberSource('side', 'prod').problem).toMatch(/origin has no branch "staging" for side \(its lower stage "staging", which the held tests read\): push it first/);
      // A higher branch origin lacks is not cut yet: staging is judged with release absent.
      git(bare, 'branch', 'staging', 'main');
      git(bare, 'branch', '-D', 'release');
      expect(memberSource('side', 'staging').problem).toBeUndefined();
    });
  });

  it('refuses a member of a cached parent declared inside its entry but absent from the pinned commit', () => {
    const entry = path.join(process.env.WAIRON_CACHE_DIR!, 'git', 'e'.repeat(64), COMMIT);
    const parent = project(path.join(entry, 'apps', 'clinic'), 'clinic', { members: { lib: 'lib' } });
    bind(parent);
    const problem = memberSource('lib', 'prod').problem;
    expect(problem).toMatch(/"lib" is declared at "lib", but clinic's pinned commit does not hold that folder/);
    expect(problem).not.toMatch(/lies outside/);
  });

  it('without git: its ladder and its stage store\'s record for the stage', () => {
    const base = tempDir('wairon-ms-plain-');
    const parent = project(path.join(base, 'clinic'), 'clinic', { members: { side: '../side' } });
    project(path.join(base, 'side'), 'side', { stages: [{ name: 'dev' }, { name: 'prod' }] });
    bind(parent);
    const source = memberSource('side', 'prod');
    expect(source).toEqual({ alias: 'side', stage: 'prod', ladder: [{ name: 'dev' }, { name: 'prod' }] });
    expect(new StageGate(parent).sourceVersion(source).problem).toMatch(/holds no version yet: nothing is released there/);
  });
});

describe('stage_gate.sourceVersion', () => {
  it('answers a source\'s own problem as the version\'s, and a git-less record\'s version with its release key', () => {
    const gate = new StageGate(os.tmpdir());
    expect(gate.sourceVersion({ alias: 'a', stage: 'prod', problem: 'nope' })).toEqual({ alias: 'a', stage: 'prod', problem: 'nope' });
    const key = { stateId: 's', inputs: 'i' };
    const version = { number: 2, stage: 'prod', key, from: 'dev', promotedAt: STAMP, promotedBy: 'robbe', surface: { projectName: 'x' }, surfaceDigest: 'd' };
    const answered = gate.sourceVersion({ alias: 'a', stage: 'prod', ladder: [{ name: 'dev' }, { name: 'prod' }], record: { stage: 'prod', holds: version, entries: [] } as never });
    expect(answered).toMatchObject({ number: 2, key });
  });
});

describe('stage_gate over a fetched repository view', () => {
  it('reads origin/<branch> only once fetched: a branch only local is not cut, never read in its place', () => {
    const ladder = [{ name: 'dev', branch: 'main' }, { name: 'prod', branch: 'release' }];
    const dir = project(tempDir('wairon-fetched-'), 'side', { stages: ladder });
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'side');
    git(dir, 'branch', 'release', 'main');
    const gate = new StageGate(dir);
    const source = { alias: 'side', stage: 'prod', repository: dir, mirror: false, dir: '', ladder };
    // Fetched: origin/release only — the local release is never read.
    expect(gate.sourceVersion({ ...source, fetched: true }).problem).toMatch(/the stage branch "release" of "side" is not cut yet/);
    const fetched = new StageGate(dir, { prefix: '', ladder, mirror: false, fetched: true }).versions(true).find((h) => h.stage === 'prod');
    expect(fetched).toEqual({ stage: 'prod', branch: 'release', versions: [], problems: [] });
    // Read in place (nothing fetched): the local branch stands in for an absent origin/release.
    expect(gate.sourceVersion(source).problem).not.toMatch(/not cut yet/);
  });
});

describe('stage_recorder.held over git stage branches', () => {
  const ladder = [{ name: 'dev', branch: 'main' }, { name: 'staging', branch: 'staging' }, { name: 'prod', branch: 'release' }];

  function repoProject(): string {
    const dir = project(tempDir('wairon-held-'), 'ledger', { stages: ladder });
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'ledger');
    return dir;
  }

  it('lists a stage branch whose tip, fetched from origin, carries the lock record; one not cut holds nothing', () => {
    const dir = repoProject();
    const bare = path.join(tempDir('wairon-held-bare-'), 'ledger.git');
    git(path.dirname(bare), 'clone', '-q', '--bare', dir, bare);
    git(dir, 'remote', 'add', 'origin', bare);
    // A staging branch on origin carrying a lock record; no release branch yet.
    git(dir, 'checkout', '-q', '-b', 'staging');
    fs.writeFileSync(path.join(dir, '.wai', 'lock.json'), '{}\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'locked');
    git(dir, 'push', '-q', 'origin', 'staging');
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'branch', '-D', 'staging');
    expect(runWithProjectRoot(dir, () => stageRecorder.held())).toEqual(['staging']);
  });

  it('raises when a stage branch cannot be fetched (no origin), naming the branch: the caller refuses', () => {
    const dir = repoProject();
    expect(() => runWithProjectRoot(dir, () => stageRecorder.held())).toThrow(/could not read the stage branch "staging"/);
  });
});

describe('core_orchestrator.reviseProject — family ladder notes', () => {
  it('notes a contained member and a `../` member in its own repository whose ladder differs; never refuses', () => {
    const repo = tempDir('wairon-revise-');
    git(repo, 'init', '-q', '-b', 'main');
    const stages = [{ name: 'dev', branch: 'main' }, { name: 'prod', branch: 'release' }];
    const root = project(path.join(repo, 'apps', 'clinic'), 'clinic', { stages, members: { lib: 'lib', side: '../side', same: 'same' } });
    project(path.join(root, 'lib'), 'lib', { stages });
    project(path.join(repo, 'apps', 'side'), 'side', { stages: [{ name: 'dev', branch: 'main' }, { name: 'prod', branch: 'prod' }] });
    project(path.join(root, 'same'), 'same', { stages: [...stages, { name: 'staging', branch: 'staging' }] });
    bind(root);
    // HEAD must name a commit for the checkout to count as git.
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'family');
    const revision = reviseProject({ stages: [stages[0], { name: 'staging', branch: 'staging' }, stages[1]] }, true);
    const notes = revision.stageNotes ?? [];
    expect(notes.find((n) => n.includes('"lib"'))).toMatch(/lacks the stage "staging"/);
    expect(notes.find((n) => n.includes('"side"'))).toMatch(/lacks the stage "staging".*its stage "prod" is the branch "prod", not "release"/);
    expect(notes.some((n) => n.includes('"same"'))).toBe(false);
  });

  it('notes the parent when this project is a contained member whose new ladder differs from its root\'s', () => {
    const root = project(tempDir('wairon-revise-'), 'clinic', { members: { lib: 'lib' } });
    const lib = project(path.join(root, 'lib'), 'lib');
    bind(lib);
    const revision = reviseProject({ stages: [{ name: 'dev' }, { name: 'prod' }] }, true);
    expect((revision.stageNotes ?? []).find((n) => n.includes('member "lib" stored inside its parent'))).toMatch(/lacks the stage "prod"/);
  });
});

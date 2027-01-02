import { describe, it, expect, afterAll, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setProjectRoot } from '../../src/utils/fs.js';
import { releaseKeyId } from '../../src/models/stages.js';

// The stage gate and the promotion gate over REAL git repositories (a bare
// origin and a working clone in the temp folder). What they read from sdd_core,
// sdd_surfaces and their validator siblings is stood in for: the configuration
// is the checkout's project.yaml, a spec's design digest is the sha256 of its
// text, the policy part is the digest of the whole project.yaml (a build
// reading every key), the approvals answer the fixture's debts, the staged
// sources are the fixture's, and the consumers a release is judged against are
// the fixture's answer (the folder handed in recorded with what it holds).
const fixture = vi.hoisted(() => ({
  root: '',
  debts: [] as Array<{ kind: string; subject: string; sentence: string }>,
  holding: null as unknown,
  versions: [] as unknown[],
  sources: [] as unknown[],
  consumers: [] as unknown[],
  judged: [] as Array<{ stage: string; search: string[]; root?: string; surface?: unknown; files: string[] }>,
}));

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
// The policy part as a build that reads every key of project.yaml would digest it.
const rulesPart = (projectYaml: string): string => sha(projectYaml);

vi.mock('../../src/core/adapters/validator-core.js', async () => {
  const { ProjectConfigSchema } = await import('../../src/models/project.js');
  const { parseYaml: parse } = await import('../../src/utils/yaml.js');
  const nodeFs = await import('node:fs');
  const nodePath = await import('node:path');
  const { createHash: hash } = await import('node:crypto');
  return {
    loadProjectConfig: () => {
      const file = nodePath.join(fixture.root, '.wai', 'project.yaml');
      if (!nodeFs.existsSync(file)) return null;
      return ProjectConfigSchema.parse(parse(nodeFs.readFileSync(file, 'utf8')));
    },
    designDigestsOf: (files: Record<string, string>) =>
      Object.fromEntries(Object.entries(files).map(([k, t]) => [k, hash('sha256').update(t).digest('hex')])),
    stageHolding: () => fixture.holding,
    stageVersions: () => fixture.versions,
    stagedSources: () => fixture.sources,
    projectFamily: () => ({ nodes: [{ namespace: '', parts: [], externals: [] }], problems: [] }),
  };
});
vi.mock('../../src/core/adapters/validator-surfaces.js', async () => {
  const nodeFs = await import('node:fs');
  const nodePath = await import('node:path');
  const walk = (dir: string, rel = ''): string[] => nodeFs.readdirSync(nodePath.join(dir, rel), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(dir, `${rel}${e.name}/`) : [`${rel}${e.name}`]));
  return {
    stageConsumers: (stage: string, search: string[], root?: string, surface?: unknown) => {
      fixture.judged.push({ stage, search, root, surface, files: root !== undefined && nodeFs.existsSync(root) ? walk(root).sort() : [] });
      return fixture.consumers;
    },
  };
});
vi.mock('../../src/core/spec-validator.js', async () => {
  const { createHash: hash } = await import('node:crypto');
  return {
    policyPartsOf: (files: Record<string, string>) => {
      const text = files['.wai/project.yaml'];
      return text === undefined ? {} : { rules: hash('sha256').update(text).digest('hex') };
    },
  };
});
vi.mock('../../src/core/family-validation.js', () => ({
  projectApprovals: () => [{ key: '', state: 'approved', inputs: fixture.debts }],
}));

import { StageGate } from '../../src/validator/stages.js';
import { PromotionGate } from '../../src/validator/promotion-gate.js';

const dirs: string[] = [];
const kept: string[] = [];
const tmp = (label: string, keep = false): string => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `wairon-stagegate-${label}-`)));
  (keep ? kept : dirs).push(d);
  return d;
};
// Every test spawns git processes over real repositories: under the full
// suite's load they need more than the default per-test timeout.
const GIT_TIMEOUT = { timeout: 120_000 };
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=Tester', '-c', 'user.email=t@x.io', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

const LADDER = ['dev', 'staging', 'prod'];
const projectYaml = (extra = ''): string =>
  `name: shop\ncreatedAt: "2026-01-01T00:00:00Z"\nupdatedAt: "2026-01-01T00:00:00Z"\nstages:\n${LADDER.map((s) => `  - name: ${s}\n    branch: ${s}\n`).join('')}${extra}`;

/** A project in a working clone of a bare origin; a copy of `from` (origin and clone) when given. */
class Repo {
  readonly root: string;
  readonly origin: string;
  constructor(from?: Repo, keep = false) {
    this.origin = tmp('origin', keep);
    this.root = tmp('work', keep);
    if (from !== undefined) {
      fs.cpSync(from.origin, this.origin, { recursive: true });
      fs.cpSync(from.root, this.root, { recursive: true });
      git(this.root, 'remote', 'set-url', 'origin', this.origin);
      return;
    }
    git(this.origin, 'init', '-q', '--bare', '-b', 'dev');
    git(this.root, 'clone', '-q', this.origin, '.');
    git(this.root, 'config', 'core.autocrlf', 'false');
    git(this.root, 'checkout', '-q', '-b', 'dev');
  }
  write(rel: string, text: string): void {
    fs.mkdirSync(path.dirname(path.join(this.root, rel)), { recursive: true });
    fs.writeFileSync(path.join(this.root, rel), text);
  }
  remove(rel: string): void {
    fs.rmSync(path.join(this.root, rel));
  }
  read(rel: string): string {
    return fs.readFileSync(path.join(this.root, rel), 'utf8');
  }
  git(...args: string[]): string {
    return git(this.root, ...args);
  }
  commit(msg: string): string {
    this.git('add', '-A');
    this.git('commit', '-q', '--allow-empty', '-m', msg);
    return this.head();
  }
  head(): string {
    return this.git('rev-parse', 'HEAD');
  }
  /** Write a lock record over the working tree's specs and project.yaml, as `wairon lock` would. */
  lock(source: 'git' | 'agent' = 'git'): void {
    const specs: Record<string, string> = {};
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(path.join(this.root, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) walk(rel);
        else if (rel.endsWith('.yaml')) specs[rel] = sha(this.read(rel));
      }
    };
    walk('.wai/specs');
    const rules = rulesPart(this.read('.wai/project.yaml'));
    const sorted = Object.fromEntries(Object.entries(specs).sort(([a], [b]) => a.localeCompare(b)));
    const record = {
      stateId: { algorithm: 'sha256+design+policy', digest: sha(JSON.stringify(sorted) + rules) },
      lockedAt: '2026-12-18T00:00:00.000Z',
      lockedBy: { id: source === 'agent' ? 'claude' : 'robbe', source },
      validatorVersion: 'test',
      validationResult: { valid: true, errors: 0, warnings: 0 },
      status: 'ready',
      specs: sorted,
      format: 4,
      parts: { design: 'd', rules },
    };
    this.write('.wai/lock.json', JSON.stringify(record, null, 2) + '\n');
  }
  /** A design change on the checked-out branch, locked and committed. */
  design(name: string, body: string, msg = `design ${name}`): string {
    this.write(`.wai/specs/components/${name}.yaml`, `id: ${name}\nbody: ${body}\n`);
    this.lock();
    return this.commit(msg);
  }
  push(branch: string): void {
    this.git('push', '-q', 'origin', `${branch}:${branch}`);
  }
  checkout(branch: string, create = false): void {
    this.git('checkout', '-q', ...(create ? ['-b'] : []), branch);
  }
  /** Merge with --no-ff into the checked-out branch. */
  merge(from: string, msg = `merge ${from}`): string {
    this.git('merge', '-q', '--no-ff', '-m', msg, from);
    return this.head();
  }
}

let repo: Repo;
const gate = (): StageGate => new StageGate(repo.root);
const promotion = (): PromotionGate => new PromotionGate(repo.root);

/** The base repositories, built once and copied per test (fewer git processes). */
let template: { repo: Repo; d1: string };
beforeAll(() => {
  const r = new Repo(undefined, true);
  r.write('.wai/project.yaml', projectYaml());
  const d1 = r.design('a', 'one');
  r.push('dev');
  r.checkout('staging', true);
  r.push('staging');
  r.checkout('dev');
  template = { repo: r, d1 };
}, 120_000);
afterAll(() => {
  for (const d of kept.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* windows */ }
  }
});

/** dev with one locked design, pushed; staging cut from it and pushed. */
function base(): { d1: string } {
  repo = new Repo(template.repo);
  fixture.root = repo.root;
  setProjectRoot(repo.root);
  return { d1: template.d1 };
}

/** Lock a second design on dev, push it, and promote it to staging with --no-ff. */
function promoteToStaging(body = 'two'): { d: string; s: string } {
  repo.checkout('dev');
  const d = repo.design('a', body);
  repo.push('dev');
  repo.checkout('staging');
  const s = repo.merge('dev');
  repo.push('staging');
  return { d, s };
}

beforeEach(() => {
  fixture.debts = [];
  fixture.holding = null;
  fixture.versions = [];
  fixture.sources = [];
  fixture.consumers = [];
  fixture.judged = [];
});
afterEach(() => {
  setProjectRoot(null);
  for (const d of dirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* windows */ }
  }
});

describe('promotion_gate.check: the fast-forward guard', GIT_TIMEOUT, () => {
  it('passes a new commit on dev: dev\'s check is the guard alone', () => {
    base();
    repo.design('b', 'x');
    repo.push('dev');
    const check = promotion().check('dev', 'human');
    expect(check.passed).toBe(true);
    expect(check.problems).toEqual([]);
  });

  it('fails a stage branch fast-forwarded onto dev (a fast-forward promotes nothing)', () => {
    base();
    repo.design('b', 'x');
    repo.push('dev');
    repo.checkout('staging');
    repo.git('merge', '-q', '--ff-only', 'dev');
    repo.push('staging');
    const check = promotion().check('staging', 'human');
    expect(check.passed).toBe(false);
    expect(check.problems[0]).toMatch(/fast-forward promotes nothing; merge with --no-ff or squash/);
  });

  it('fails the push that creates a stage branch from the stage below', () => {
    base();
    repo.checkout('staging');
    expect(promotion().check('staging', 'human').problems[0]).toMatch(/if this push created the stage branch/);
  });

  it('fails dev fast-forwarded onto a higher stage\'s release, the checked branch left out of the lower histories', () => {
    base();
    const { s } = promoteToStaging();
    repo.checkout('dev');
    repo.git('merge', '-q', '--ff-only', 'staging');
    repo.push('dev');
    expect(repo.head()).toBe(s);
    const check = promotion().check('dev', 'human');
    expect(check.passed).toBe(false);
    expect(check.problems[0]).toMatch(new RegExp(`dev fast-forwarded onto staging's release ${s}: back-merge with --no-ff`));
  });

  it('passes a --no-ff back-merge of staging into dev', () => {
    base();
    promoteToStaging();
    repo.checkout('dev');
    repo.merge('staging', 'back-merge');
    repo.push('dev');
    expect(promotion().check('dev', 'human').passed).toBe(true);
  });

  it('skips a higher stage branch that is not cut yet', () => {
    base();
    const { s } = promoteToStaging();
    const check = promotion().check('staging', 'human');
    expect(check.passed).toBe(true);
    expect(check.commit).toBe(s);
  });
});

describe('stage_gate.heldAt: a lock record \'wairon upgrade\' rewrote', GIT_TIMEOUT, () => {
  /** An upgrade's commit on dev: the record marked, the spec rewritten in the same commit when asked, its approved digest kept. */
  function upgradeCommit(carried: boolean, rewrite: boolean): string {
    base();
    const record = JSON.parse(repo.read('.wai/lock.json')) as Record<string, unknown>;
    record.upgraded = { fromFormat: 3, carried };
    repo.write('.wai/lock.json', JSON.stringify(record, null, 2) + '\n');
    if (rewrite) repo.write('.wai/specs/components/a.yaml', 'id: a\nbody: rewritten by the upgrade\n');
    return repo.commit('wairon upgrade');
  }

  it('never holds when the approval was not carried, and asks for one lock', () => {
    const c = upgradeCommit(false, false);
    const held = gate().heldAt(c);
    expect(held.holds).toBe(false);
    expect(held.problems.join(' ')).toMatch(/could not carry the approval.*`wairon lock`/);
  });

  it('holds a carried one whose specs still digest to what it states, allowing none', () => {
    const c = upgradeCommit(true, false);
    expect(gate().heldAt(c)).toMatchObject({ holds: true, allowed: [], problems: [] });
  });

  it('judges a carried one by digest, so a spec the upgrade rewrote is not held by its unchanged bytes', () => {
    const c = upgradeCommit(true, true);
    const held = gate().heldAt(c);
    expect(held.holds).toBe(false);
    expect(held.problems).toEqual(['the spec .wai/specs/components/a.yaml changed since the lock']);
  });
});

describe('promotion_gate.check: a stage above dev', GIT_TIMEOUT, () => {
  it('passes a --no-ff promotion of a locked design, held by dev', () => {
    base();
    const { d, s } = promoteToStaging();
    const check = promotion().check('staging', 'human');
    expect(check).toMatchObject({ stage: 'staging', commit: s, passed: true, heldBy: `dev at ${d}`, problems: [], leftovers: [] });
    expect(check.key?.stateId).toMatch(/^sha256\+design\+policy:/);
    expect(check.impact).toMatchObject({ lookedFor: false, broken: [], overridden: true });
    expect(check.impact?.note).toMatch(/no consumer was looked for/);
  });

  it('passes a squash promotion whose key dev holds', () => {
    base();
    repo.checkout('dev');
    repo.design('a', 'two');
    repo.push('dev');
    repo.checkout('staging');
    repo.git('merge', '-q', '--squash', 'dev');
    repo.commit('squash dev');
    repo.push('staging');
    const check = promotion().check('staging', 'human');
    expect(check.passed).toBe(true);
    expect(check.heldBy).toMatch(/^dev at /);
  });

  it('fails a merge whose lock does not hold at the commit', () => {
    base();
    repo.checkout('dev');
    repo.design('a', 'two');
    repo.write('.wai/specs/components/a.yaml', 'id: a\nbody: edited after the lock\n');
    repo.commit('edit after lock');
    repo.push('dev');
    repo.checkout('staging');
    repo.merge('dev');
    repo.push('staging');
    const check = promotion().check('staging', 'human');
    expect(check.passed).toBe(false);
    expect(check.problems[0]).toMatch(/the lock does not hold at .*: the spec \.wai\/specs\/components\/a\.yaml changed since the lock/);
    expect(check.problems.at(-1)).toMatch(/lock dev and merge the locked design/);
  });

  it('fails a commit with no lock record', () => {
    repo = new Repo();
    fixture.root = repo.root;
    repo.write('.wai/project.yaml', projectYaml());
    repo.commit('no lock');
    repo.push('dev');
    repo.checkout('staging', true);
    repo.push('staging');
    repo.commit('empty');
    repo.push('staging');
    const check = promotion().check('staging', 'human');
    expect(check.problems[0]).toMatch(/records no lock/);
  });

  it('fails a key nothing held below, naming the single-parent hotfix rule', () => {
    base();
    repo.checkout('staging');
    repo.design('a', 'made on staging');
    repo.push('staging');
    const check = promotion().check('staging', 'human');
    expect(check.passed).toBe(false);
    expect(check.heldBy).toBeUndefined();
    expect(check.problems.join('\n')).toMatch(/no lower branch holds the release key/);
    expect(check.problems.join('\n')).toMatch(/a hotfix needs a true merge commit/);
  });

  it('fails a feature branch cut from dev and merged straight into staging (it cannot skip dev)', () => {
    base();
    repo.checkout('feature', true);
    repo.design('a', 'feature');
    repo.checkout('staging');
    repo.merge('feature');
    repo.push('staging');
    const check = promotion().check('staging', 'human');
    expect(check.passed).toBe(false);
    expect(check.problems.join('\n')).toMatch(/no lower branch holds the release key/);
    expect(check.problems.join('\n')).not.toMatch(/single parent/);
  });

  it('holds a hotfix branched from a staging version and merged back, and lists its leftovers', () => {
    base();
    const { s } = promoteToStaging();
    repo.checkout('hotfix', true);
    const h = repo.design('a', 'hotfix');
    repo.checkout('staging');
    repo.git('merge', '-q', '--no-ff', '--no-commit', 'hotfix');
    repo.write('.wai/leftover.txt', 'left behind');
    const m = repo.commit('merge hotfix');
    repo.push('staging');
    const check = promotion().check('staging', 'human');
    expect(check.heldBy).toBe(`hotfix ${h}, forked at ${s} on staging`);
    expect(check.leftovers).toEqual(['.wai/leftover.txt']);
    expect(check.commit).toBe(m);
    expect(check.passed).toBe(true);
  });

  it('does not hold a hotfix forked from a staging commit that is no version', () => {
    base();
    promoteToStaging();
    repo.checkout('staging');
    repo.write('code.txt', 'code only');
    const code = repo.commit('code-only commit on staging');
    repo.push('staging');
    repo.checkout('hotfix', true);
    repo.design('a', 'hotfix');
    repo.checkout('staging');
    repo.merge('hotfix');
    repo.push('staging');
    const check = promotion().check('staging', 'human');
    expect(code).toBeTruthy();
    expect(check.heldBy).toBeUndefined();
    expect(check.passed).toBe(false);
  });

  it('holds a revert to an earlier version that a hotfix held', () => {
    base();
    promoteToStaging();
    repo.checkout('dev');
    repo.design('c', 'dev work');
    repo.push('dev');
    repo.checkout('staging');
    repo.checkout('hotfix', true);
    repo.design('b', 'hotfix');
    repo.checkout('staging');
    const v1 = repo.merge('hotfix');
    repo.push('staging');
    // The hotfix back-merged into dev (its lock re-taken there), then a later
    // dev promotion, reverted back to the hotfix's design.
    repo.checkout('dev');
    try { repo.git('merge', '-q', '--no-ff', '-m', 'back-merge', 'staging'); } catch { /* lock.json conflicts */ }
    repo.lock();
    repo.commit('back-merge staging');
    repo.push('dev');
    repo.checkout('staging');
    const v2 = repo.merge('dev');
    repo.git('revert', '--no-edit', '-m', '1', v2);
    repo.push('staging');
    const check = promotion().check('staging', 'human');
    expect(check.heldBy).toBe(`revert of ${v1}`);
    expect(check.passed).toBe(true);
  });

  it('records an unratified agent lock under --by human, input debts and live externals', () => {
    base();
    repo.checkout('dev');
    repo.write('.wai/specs/components/a.yaml', 'id: a\nbody: agent\n');
    repo.write('.wai/project.yaml', projectYaml('externals:\n  geo:\n    source: ../geo\n'));
    repo.lock('agent');
    repo.commit('agent lock');
    repo.push('dev');
    repo.checkout('staging');
    repo.merge('dev');
    repo.push('staging');
    fixture.debts = [{ kind: 'unpinned', subject: 'pay', sentence: 'the external "pay" is not pinned: run `wairon externals pin pay`' }];
    const human = promotion().check('staging', 'human');
    expect(human.passed).toBe(false);
    const text = human.problems.join('\n');
    expect(text).toMatch(/not ratified/);
    expect(text).toMatch(/wairon externals pin pay/);
    expect(text).toMatch(/the external "geo" is a path external that reads dev live/);
    const agent = promotion().check('staging', 'agent');
    expect(agent.problems.join('\n')).not.toMatch(/not ratified/);
  });

  it('carries a committed override\'s reason into the impact', () => {
    base();
    repo.checkout('dev');
    repo.design('a', 'two');
    repo.push('dev');
    repo.checkout('staging');
    repo.git('merge', '-q', '--no-ff', '--no-commit', 'dev');
    const key = new StageGate(repo.root).keysAt([repo.git('rev-parse', 'dev')]);
    const id = releaseKeyId(Object.values(key)[0]);
    repo.write(`.wai/overrides/staging-${id}.yaml`, 'reason: ship it\nconsumers: [shop-web]\n');
    repo.commit('merge with override');
    repo.push('staging');
    fixture.consumers = [{ project: 'shop-web', directory: '/c/shop-web', alias: 'shop', audience: 'instance', broken: ['shop.getCart removed'] }];
    const check = promotion().check('staging', 'human', ['../consumers']);
    expect(check.passed).toBe(true);
    expect(check.impact).toMatchObject({ lookedFor: true, searched: ['../consumers'], broken: ['shop-web'], overridden: true, overrideReason: 'ship it' });
    expect(check.impact?.note).toMatch(/1 break \("shop-web"\)/);
    // The release was the checked commit's design, written to a folder removed afterwards.
    expect(fixture.judged[0]).toMatchObject({ stage: 'staging', search: ['../consumers'] });
    expect(fixture.judged[0].files).toContain('.wai/specs/components/a.yaml');
    expect(fs.existsSync(fixture.judged[0].root!)).toBe(false);
  });

  it('holds prod by the staging branch below it, and guards staging against prod\'s own history', () => {
    base();
    repo.checkout('staging');
    repo.checkout('prod', true);
    repo.push('prod');
    const { s } = promoteToStaging();
    repo.checkout('prod');
    const p = repo.merge('staging', 'promote to prod');
    repo.push('prod');
    const prod = promotion().check('prod', 'human');
    expect(prod.heldBy).toBe(`staging at ${s}`);
    expect(prod.passed).toBe(true);
    // staging fast-forwarded onto prod's release: the guard refuses it.
    repo.checkout('staging');
    repo.git('reset', '-q', '--hard', p);
    repo.git('push', '-q', '-f', 'origin', 'staging:staging');
    const staging = promotion().check('staging', 'human');
    expect(staging.problems[0]).toMatch(new RegExp(`staging fast-forwarded onto prod's release ${p}`));
  });

  it('cannot run for an unknown stage, a part, a stage with no branch or a folder without git', () => {
    base();
    expect(promotion().check('qa', 'human').problems[0]).toMatch(/the ladder has no stage "qa"/);
    repo.write('.wai/project.yaml', 'name: shop\ncreatedAt: "2026-01-01T00:00:00Z"\nupdatedAt: "2026-01-01T00:00:00Z"\nstages:\n  - name: dev\n  - name: staging\n    branch: staging\n');
    expect(promotion().check('staging', 'human').problems[0]).toMatch(/the stage "dev" names no branch/);
    repo.write('.wai/project.yaml', `${projectYaml()}partOf:\n  project: parent\n`);
    expect(promotion().check('staging', 'human').problems[0]).toMatch(/is a part/);
    const bare = tmp('nogit');
    fs.mkdirSync(path.join(bare, '.wai'));
    fs.writeFileSync(path.join(bare, '.wai', 'project.yaml'), projectYaml());
    fixture.root = bare;
    const none = new PromotionGate(bare).check('staging', 'human');
    expect(none.problems.at(-1)).toMatch(/no git checkout/);
  });

  it('fails when origin lacks the checked stage\'s branch', () => {
    base();
    repo.git('push', '-q', 'origin', '--delete', 'staging');
    repo.checkout('staging');
    expect(promotion().check('staging', 'human').problems[0]).toMatch(/origin has no branch "staging"/);
  });
});

describe('promotion_gate.check: no impact when the check ends before it', GIT_TIMEOUT, () => {
  it('answers no impact for dev\'s guard, a fast-forward, a check that cannot run and a lock that does not hold', () => {
    base();
    expect(promotion().check('dev', 'human').impact).toBeUndefined();
    expect(promotion().check('qa', 'human').impact).toBeUndefined();
    repo.checkout('staging');
    const ff = promotion().check('staging', 'human');
    expect(ff.problems[0]).toMatch(/fast-forward promotes nothing/);
    expect(ff.impact).toBeUndefined();
    repo.write('.wai/specs/components/a.yaml', 'id: a\nbody: unlocked\n');
    repo.commit('unlocked on staging');
    repo.push('staging');
    const unlocked = promotion().check('staging', 'human');
    expect(unlocked.problems.at(-1)).toMatch(/lock dev and merge the locked design/);
    expect(unlocked.impact).toBeUndefined();
  });
});

describe('stage_gate.releasedAt: what the branch below released', GIT_TIMEOUT, () => {
  /** prod cut from staging at the base design (staging holding its key, cut from dev). */
  function withProd(): { d1: string } {
    const b = base();
    repo.checkout('staging');
    repo.checkout('prod', true);
    repo.push('prod');
    return b;
  }

  it('dev releases the newest commit of its first-parent history recording the key', () => {
    const { d1 } = withProd();
    const g = gate();
    const key = g.keysAt([d1])[d1];
    expect(g.releasedAt('dev', key)).toBe(d1);
    // The key was locked on dev before staging was cut: staging never released it.
    expect(g.releasedAt('staging', key)).toBeNull();
  });

  it('does not hold a prod promotion of a key staging only carried on in a plain CI commit', () => {
    const { d1 } = withProd();
    repo.checkout('staging');
    repo.write('ci.txt', 'ci');
    repo.commit('ci: bump');
    repo.push('staging');
    repo.checkout('prod');
    repo.merge('staging', 'promote to prod');
    repo.push('prod');
    const g = gate();
    expect(g.releasedAt('staging', g.keysAt([d1])[d1])).toBeNull();
    const check = promotion().check('prod', 'human');
    expect(check.heldBy).toBeUndefined();
    expect(check.passed).toBe(false);
    expect(check.problems.join('\n')).toMatch(/no lower branch holds the release key/);
  });

  it('does not hold a prod promotion of a key staging only carried on in a code-only --no-ff merge', () => {
    withProd();
    repo.checkout('staging');
    repo.checkout('feature', true);
    repo.write('code.txt', 'code');
    repo.commit('code only');
    repo.checkout('staging');
    repo.merge('feature');
    repo.push('staging');
    repo.checkout('prod');
    repo.merge('staging', 'promote to prod');
    repo.push('prod');
    const check = promotion().check('prod', 'human');
    expect(check.heldBy).toBeUndefined();
    expect(check.passed).toBe(false);
  });

  it('holds a prod promotion of a key a real staging version released', () => {
    withProd();
    const { s } = promoteToStaging();
    repo.checkout('staging');
    repo.write('ci.txt', 'ci after the version');
    repo.commit('ci: bump');
    repo.push('staging');
    repo.checkout('prod');
    repo.merge('staging', 'promote to prod');
    repo.push('prod');
    const g = gate();
    expect(g.releasedAt('staging', g.keysAt([s])[s])).toBe(s);
    const check = promotion().check('prod', 'human');
    expect(check.heldBy).toBe(`staging at ${s}`);
    expect(check.passed).toBe(true);
  });

  it('skips a staging version whose lock does not hold, and answers none for an unknown stage', () => {
    withProd();
    repo.checkout('staging');
    repo.write('.wai/specs/components/a.yaml', 'id: a\nbody: made on staging\n');
    repo.lock();
    // A spec the record does not name, committed with it: the version's lock does not hold.
    repo.write('.wai/specs/components/b.yaml', 'id: b\n');
    const c = repo.commit('a version whose lock does not hold');
    repo.push('staging');
    const g = gate();
    const key = g.keysAt([c])[c];
    expect(g.heldAt(c).holds).toBe(false);
    expect(g.releasedAt('staging', key)).toBeNull();
    expect(g.releasedAt('qa', key)).toBeNull();
  });
});

describe('stage_gate.heldAt: the lock judged from git objects', GIT_TIMEOUT, () => {
  it('holds by blob equality without reading, and remembers the verdict for the run', () => {
    base();
    repo.write('code.txt', 'code');
    const c = repo.commit('code only');
    const g = gate();
    const v = g.heldAt(c);
    expect(v).toMatchObject({ holds: true, commit: c, ratified: true, problems: [] });
    expect(g.heldAt(c)).toBe(v);
  });

  it('holds when only stage-ladder fields of project.yaml moved (the policy parts are unchanged)', () => {
    base();
    repo.write('.wai/project.yaml', projectYaml().replace('  - name: prod\n', '  - name: qa\n    branch: qa\n  - name: prod\n'));
    const c = repo.commit('a stage inserted');
    const v = gate().heldAt(c);
    // The policy digest moved (it reads the whole file), but the parsed rules fields did not: the allowance holds it.
    expect(v).toMatchObject({ holds: true, allowed: ['rules'], problems: [] });
  });

  it('does not hold when a policy part moved', () => {
    base();
    repo.write('.wai/project.yaml', `${projectYaml()}rules:\n  naming:\n    methods: camelCase\n`);
    const c = repo.commit('rules moved');
    const v = gate().heldAt(c);
    expect(v.holds).toBe(false);
    expect(v.problems).toEqual(['the policy part rules moved since the lock']);
  });

  it('names a spec added since the lock', () => {
    base();
    repo.write('.wai/specs/components/new.yaml', 'id: new\n');
    const c = repo.commit('added');
    expect(gate().heldAt(c).problems).toEqual(['the spec .wai/specs/components/new.yaml was added since the lock']);
  });

  it('does not hold with a part stored outside the repository', () => {
    base();
    repo.write('.wai/project.yaml', `${projectYaml()}members:\n  admin:\n    source: ../admin\n    as: part\n`);
    repo.lock();
    const c = repo.commit('outside part');
    const v = gate().heldAt(c);
    expect(v.holds).toBe(false);
    expect(v.problems[0]).toMatch(/the part "admin" is stored outside the repository/);
  });

  it('judges a contained part\'s specs as own specs, keyed under members/<alias>/', () => {
    base();
    repo.write('.wai/project.yaml', `${projectYaml()}members:\n  sched: services/sched\n`);
    repo.write('services/sched/.wai/specs/components/s.yaml', 'id: s\n');
    repo.lock();
    // The test lock helper keys only the root's specs: the part's spec reads as added.
    const c = repo.commit('contained part');
    expect(gate().heldAt(c).problems).toEqual(['the spec members/sched/.wai/specs/components/s.yaml was added since the lock']);
  });

  it('skips a contained member whose project.yaml declares an id (a project), and judges one without an id as a part', () => {
    base();
    repo.write('.wai/project.yaml', `${projectYaml()}members:\n  sched: services/sched\n`);
    repo.write('services/sched/.wai/project.yaml', 'id: sched\nname: sched\n');
    repo.write('services/sched/.wai/specs/components/s.yaml', 'id: s\n');
    repo.lock();
    const project = repo.commit('contained project');
    expect(gate().heldAt(project)).toMatchObject({ holds: true, problems: [] });
    repo.write('services/sched/.wai/project.yaml', 'name: sched\n');
    const part = repo.commit('contained part');
    expect(gate().heldAt(part).problems).toEqual(['the spec members/sched/.wai/specs/components/s.yaml was added since the lock']);
  });

  it('judges a contained member that says `as: part` as a part, whatever its content', () => {
    base();
    repo.write('.wai/project.yaml', `${projectYaml()}members:\n  sched:\n    source: services/sched\n    as: part\n`);
    repo.write('services/sched/.wai/project.yaml', 'id: sched\nname: sched\n');
    repo.write('services/sched/.wai/lock.json', '{}\n');
    repo.write('services/sched/.wai/specs/components/s.yaml', 'id: s\n');
    repo.lock();
    const c = repo.commit('forced part');
    expect(gate().heldAt(c).problems).toEqual(['the spec members/sched/.wai/specs/components/s.yaml was added since the lock']);
  });

  it('reads a lock record with a key named twice as no readable lock', () => {
    base();
    const text = repo.read('.wai/lock.json').replace('"format": 4,', '"format": 4,\n  "format": 4,');
    repo.write('.wai/lock.json', text);
    const c = repo.commit('duplicate key');
    expect(gate().heldAt(c)).toMatchObject({ holds: false, problems: ['its .wai/lock.json is no readable format-4 lock record'] });
  });

  it('reads a project in a subfolder of its repository with the folder prefixed', () => {
    repo = new Repo();
    const sub = path.join(repo.root, 'app');
    fs.mkdirSync(sub);
    repo.write('app/.wai/project.yaml', projectYaml());
    repo.write('app/.wai/specs/components/a.yaml', 'id: a\n');
    // lock written over the subfolder's files
    const specs = { '.wai/specs/components/a.yaml': sha('id: a\n') };
    const rules = rulesPart(projectYaml());
    repo.write('app/.wai/lock.json', JSON.stringify({ stateId: { algorithm: 'a', digest: 'b' }, lockedBy: { id: 'x', source: 'git' }, specs, parts: { design: 'd', rules }, format: 4 }));
    const c = repo.commit('sub');
    fixture.root = sub;
    const g = new StageGate(sub);
    expect(g.heldAt(c)).toMatchObject({ holds: true, problems: [] });
    expect(g.keysAt([c])[c]).toMatchObject({ stateId: 'a:b' });
  });
});

describe('stage_gate.versions', GIT_TIMEOUT, () => {
  it('lists each stage\'s version commits newest first, never the creation point, with a failing admin merge never held', () => {
    base();
    const first = promoteToStaging('two');
    const second = promoteToStaging('three');
    // An admin merge past the check: an unlocked edit merged into staging.
    repo.checkout('dev');
    repo.write('.wai/specs/components/a.yaml', 'id: a\nbody: unlocked\n');
    repo.lock();
    repo.write('.wai/specs/components/a.yaml', 'id: a\nbody: unlocked edit\n');
    repo.commit('unlocked');
    repo.checkout('staging');
    const admin = repo.merge('dev');
    repo.push('staging');
    // A code-only merge moves the tip, not the version.
    repo.write('code.txt', 'x');
    repo.commit('code');
    repo.push('staging');

    const full = gate().versions(true);
    expect(full.map((h) => h.stage)).toEqual(['dev', 'staging', 'prod']);
    expect(full[0]).toEqual({ stage: 'dev', branch: 'dev', versions: [], problems: [] });
    const staging = full[1];
    expect(staging.versions.map((v) => v.version)).toEqual([admin, second.s, first.s]);
    expect(staging.versions[0].passes).toBe(false);
    expect(staging.versions[0].problems.length).toBeGreaterThan(0);
    expect(staging.versions[1]).toMatchObject({ passes: true, by: 'Tester <t@x.io>' });
    expect(staging.holds).toBe(second.s);
    expect(full[2]).toEqual({ stage: 'prod', branch: 'prod', versions: [], problems: [] });

    const status = gate().versions(false);
    expect(status[1].holds).toBe(second.s);
    expect(status[1].versions.map((v) => v.version)).toEqual([admin, second.s]);
  });

  it('answers dev alone without a ladder, and a git-less project\'s stage store', () => {
    const bare = tmp('gitless');
    fs.mkdirSync(path.join(bare, '.wai'));
    fs.writeFileSync(path.join(bare, '.wai', 'project.yaml'), 'name: shop\ncreatedAt: "2026-01-01T00:00:00Z"\nupdatedAt: "2026-01-01T00:00:00Z"\n');
    fixture.root = bare;
    expect(new StageGate(bare).versions(true)).toEqual([{ stage: 'dev', versions: [], problems: [] }]);
    fs.writeFileSync(path.join(bare, '.wai', 'project.yaml'), 'name: shop\ncreatedAt: "2026-01-01T00:00:00Z"\nupdatedAt: "2026-01-01T00:00:00Z"\nstages:\n  - name: dev\n  - name: prod\n');
    const key = { stateId: 's', inputs: 'i' };
    const v = (number: number) => ({ number, stage: 'prod', key, from: 'dev', promotedAt: `2026-12-1${number}T00:00:00Z`, promotedBy: 'robbe' });
    fixture.holding = { stage: 'prod', holds: v(2), held: [1] };
    fixture.versions = [v(1), v(2)];
    const listed = new StageGate(bare).versions(true);
    expect(listed[1]).toMatchObject({ stage: 'prod', holds: '2', problems: [] });
    expect(listed[1].versions.map((x) => x.version)).toEqual(['2', '1']);
    expect(listed[1].versions.every((x) => x.passes)).toBe(true);
    expect(new StageGate(bare).versions(false)[1].versions.map((x) => x.version)).toEqual(['2']);
  });
});

describe('promotion_gate.impact', GIT_TIMEOUT, () => {
  const key = { stateId: 's', inputs: 'i' };
  const broken = { project: 'shop-web', directory: '/c/shop-web', alias: 'shop', audience: 'instance', broken: ['shop.getCart removed'] };
  const fits = { project: 'shop-admin', directory: '/c/shop-admin', alias: 'shop', audience: 'instance', broken: [] };
  const surface = { projectName: 'shop', audience: 'project', entries: [] } as never;

  it('looks for no consumer without search folders, carrying an override\'s reason', () => {
    const g = new PromotionGate(os.tmpdir());
    expect(g.impact('prod', key, null)).toEqual({ lookedFor: false, searched: [], broken: [], consumers: [], overridden: true, note: expect.stringMatching(/no consumer was looked for/) });
    expect(g.impact('prod', key, { reason: 'why', consumers: [] }, [])).toMatchObject({ lookedFor: false, overrideReason: 'why' });
    expect(fixture.judged).toEqual([]);
  });

  it('judges a git-less release against the version\'s snapshot: a reason given to the promotion covers every broken consumer', () => {
    const g = new PromotionGate(os.tmpdir());
    fixture.consumers = [broken, fits];
    const bare = g.impact('prod', key, null, ['../c'], undefined, surface);
    expect(bare).toMatchObject({ lookedFor: true, searched: ['../c'], broken: ['shop-web'], overridden: false });
    expect(bare.consumers).toEqual([broken, fits]);
    expect(bare.note).toMatch(/2 consumer\(s\) pin this project at "prod".*1 break/);
    expect(fixture.judged[0]).toMatchObject({ stage: 'prod', search: ['../c'], root: undefined, surface });
    expect(g.impact('prod', key, { reason: 'known', consumers: [] }, ['../c'], undefined, surface)).toMatchObject({ broken: ['shop-web'], overridden: true, overrideReason: 'known' });
  });

  it('answers covered when no consumer breaks, and says when none pins the stage', () => {
    const g = new PromotionGate(os.tmpdir());
    fixture.consumers = [fits];
    expect(g.impact('prod', key, null, ['../c'], undefined, surface)).toMatchObject({ broken: [], overridden: true, note: expect.stringMatching(/none breaks/) });
    fixture.consumers = [];
    expect(g.impact('prod', key, null, ['../c'], undefined, surface).note).toMatch(/no consumer there pins this project at "prod"/);
  });

  it('covers broken consumers with a committed override only when it names every one', () => {
    base();
    const c = repo.head();
    fixture.consumers = [broken, { ...broken, project: 'shop-app' }];
    expect(promotion().impact('staging', key, { reason: 'r', consumers: ['shop-web'] }, ['../c'], c)).toMatchObject({ broken: ['shop-web', 'shop-app'], overridden: false });
    expect(promotion().impact('staging', key, { reason: 'r', consumers: ['shop-web', 'shop-app'] }, ['../c'], c)).toMatchObject({ overridden: true, overrideReason: 'r' });
  });

  it('writes the released design of the commit — the own .wai and each contained part\'s — and removes it afterwards', () => {
    base();
    repo.write('.wai/project.yaml', projectYaml('members:\n  billing:\n    source: billing\n    as: part\n'));
    repo.write('billing/.wai/specs/components/b.yaml', 'id: b\n');
    repo.write('billing/src/code.ts', 'export {};\n');
    const c = repo.commit('a contained part');
    // The working tree moves on: the release is the commit's, never the checkout's.
    repo.write('.wai/specs/components/later.yaml', 'id: later\n');
    fixture.consumers = [fits];
    const impact = promotion().impact('staging', key, null, ['../c'], c);
    expect(impact).toMatchObject({ lookedFor: true, overridden: true });
    const judged = fixture.judged[0];
    expect(judged.root).toBeDefined();
    expect(judged.surface).toBeUndefined();
    expect(judged.files).toEqual(expect.arrayContaining(['.wai/project.yaml', '.wai/lock.json', '.wai/specs/components/a.yaml', 'billing/.wai/specs/components/b.yaml']));
    expect(judged.files).not.toContain('.wai/specs/components/later.yaml');
    expect(judged.files).not.toContain('billing/src/code.ts');
    expect(fs.existsSync(judged.root!)).toBe(false);
  });

  it('leaves the impact not covered when a part is stored outside the repository, or the commit cannot be read', () => {
    base();
    repo.write('.wai/project.yaml', projectYaml('members:\n  ext:\n    source: ../ext\n    as: part\n'));
    const c = repo.commit('an outside part');
    fixture.consumers = [fits];
    const outside = promotion().impact('staging', key, { reason: 'r', consumers: [] }, ['../c'], c);
    expect(outside).toMatchObject({ lookedFor: true, broken: [], consumers: [], overridden: false, overrideReason: 'r' });
    expect(outside.note).toMatch(/the part "ext" is stored outside the repository.*no consumer in "\.\.\/c" was judged/);
    const unreadable = promotion().impact('staging', key, null, ['../c'], 'f'.repeat(40));
    expect(unreadable).toMatchObject({ overridden: false });
    expect(unreadable.note).toMatch(/cannot be read/);
    expect(fixture.judged).toEqual([]);
  });
});

describe('stage_gate.producerVersions', GIT_TIMEOUT, () => {
  const LADDER_DECL = LADDER.map((name) => ({ name, branch: name }));
  const sibling = (stage: string, extra: Record<string, unknown> = {}) => ({ alias: 'shop', stage, repository: repo.root, mirror: false, dir: '', ladder: LADDER_DECL, ...extra });
  const resolve = () => new StageGate(os.tmpdir()).producerVersions(true);

  it('answers the version a sibling repository\'s stage holds: its newest own version commit that passes', () => {
    base();
    const { s } = promoteToStaging('two');
    fixture.sources = [sibling('staging')];
    expect(resolve()).toEqual([{ alias: 'shop', stage: 'staging', branch: 'staging', commit: s, key: expect.objectContaining({ stateId: expect.any(String) }), repository: repo.root, dir: '' }]);
  });

  it('answers the version from a mirror (a bare repository as the URL), the ladder read at its default branch', () => {
    base();
    const { s } = promoteToStaging('two');
    const mirror = tmp('mirror');
    git(mirror, 'clone', '-q', '--mirror', repo.origin, '.');
    fixture.sources = [{ alias: 'shop', stage: 'staging', repository: mirror, mirror: true, dir: '' }];
    expect(resolve()).toEqual([{ alias: 'shop', stage: 'staging', branch: 'staging', commit: s, key: expect.objectContaining({ stateId: expect.any(String) }), repository: mirror, dir: '' }]);
    fixture.sources = [{ alias: 'shop', stage: 'qa', repository: mirror, mirror: true, dir: '' }];
    expect(resolve()[0]).toMatchObject({ unknownStage: true, problem: expect.stringMatching(/its stages are "dev", "staging", "prod"/) });
  });

  it('answers EXTERNAL_STAGE_UNKNOWN for a stage the ladder lacks, and the problem for a branch not cut or holding nothing', () => {
    base();
    fixture.sources = [sibling('qa'), sibling('prod'), sibling('staging')];
    const [qa, prod, staging] = resolve();
    expect(qa).toEqual({ alias: 'shop', stage: 'qa', unknownStage: true, problem: expect.stringMatching(/has no stage "qa": its stages are "dev", "staging", "prod"/) });
    expect(prod).toEqual({ alias: 'shop', stage: 'prod', branch: 'prod', problem: expect.stringMatching(/the stage branch "prod" of "shop" is not cut yet/) });
    // staging was cut from dev and never promoted to: its creation point is no version.
    expect(staging).toMatchObject({ problem: expect.stringMatching(/holds no version yet/) });
    expect(staging.commit).toBeUndefined();
  });

  it('refuses a stage branch whose own project.yaml maps the stage to another branch', () => {
    base();
    promoteToStaging('two');
    repo.checkout('prod', true);
    repo.write('.wai/project.yaml', projectYaml().replace('  - name: prod\n    branch: prod\n', '  - name: prod\n    branch: release\n'));
    repo.commit('prod says release');
    repo.push('prod');
    fixture.sources = [sibling('prod')];
    expect(resolve()[0]).toMatchObject({ branch: 'prod', problem: expect.stringMatching(/prod of "shop" does not declare itself the "prod" branch: its ladder there says .*"prod" → release/) });
    expect(resolve()[0].commit).toBeUndefined();
  });

  it('carries the reason of the override the producer committed for the promotion', () => {
    base();
    repo.checkout('dev');
    repo.design('a', 'two');
    repo.push('dev');
    repo.checkout('staging');
    repo.git('merge', '-q', '--no-ff', '--no-commit', 'dev');
    const k = new StageGate(repo.root).keysAt([repo.git('rev-parse', 'dev')]);
    repo.write(`.wai/overrides/staging-${releaseKeyId(Object.values(k)[0])}.yaml`, 'reason: ship it\nconsumers: [shop-web]\n');
    const s = repo.commit('merge with override');
    repo.push('staging');
    fixture.sources = [sibling('staging')];
    expect(resolve()[0]).toMatchObject({ commit: s, overrideReason: 'ship it' });
  });

  it('answers a git-less producer\'s record, its problem, and a source\'s own problem', () => {
    const k = { stateId: 's', inputs: 'i' };
    const version = { number: 3, stage: 'prod', key: k, from: 'staging', promotedAt: '2026-12-18T00:00:00Z', promotedBy: 'robbe', overrideReason: 'known', surface: { projectName: 'shop' }, surfaceDigest: 'd' };
    const ladder = [{ name: 'dev' }, { name: 'prod' }];
    fixture.sources = [
      { alias: 'a', stage: 'prod', ladder, record: { stage: 'prod', holds: version, held: [1, 2] } },
      { alias: 'b', stage: 'prod', ladder },
      { alias: 'c', stage: 'qa', ladder },
      { alias: 'd', stage: 'prod', problem: 'not compared offline: `wairon externals status` fetches it' },
    ];
    const [a, b, c, d] = resolve();
    expect(a).toEqual({ alias: 'a', stage: 'prod', number: 3, surface: { projectName: 'shop' }, key: k, overrideReason: 'known' });
    expect(b).toEqual({ alias: 'b', stage: 'prod', problem: expect.stringMatching(/holds no version yet/) });
    expect(c).toEqual({ alias: 'c', stage: 'qa', unknownStage: true, problem: expect.stringMatching(/its stages are "dev", "prod"/) });
    expect(d).toEqual({ alias: 'd', stage: 'prod', problem: 'not compared offline: `wairon externals status` fetches it' });
  });
});

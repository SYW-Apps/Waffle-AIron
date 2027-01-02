import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { getProjectRoot, runWithProjectBinding, runWithProjectRoot, setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { computeApprovalId, validateAsComplete, familyApprovals } from '../../src/core/validation.js';
import { readLockRecordAt, type LockRecord } from '../../src/core/lockfile.js';
import { projectConfigRepositoryAt } from '../../src/config/project-config.js';
import { runLock } from '../../src/commands/lock.js';
import { designOnly } from '../../src/models/lock.js';
import { releaseKeyId, type PromotionOutcome, type PromotionRun, type StageRecord } from '../../src/models/stages.js';
import { stageStore } from '../../src/core/stage-store.js';
import { PromotionGate } from '../../src/validator/promotion-gate.js';
import { buildStagedFamily, type StagedFamily } from '../helpers/reference-family.js';
import { bareFrom, isolateGlobals } from '../helpers/stage8-family.js';
import { pinExternals } from '../../src/core/surface-portal.js';

// ---------------------------------------------------------------------------
// Integration sim for promotion_gate.promote over a FAMILY (2c.3a): a local
// git-less root R ⊃ M ⊃ G (contained) with a `../` sibling member S, each
// locked bottom-up by the real lock workflow, promoted through the real
// family validator, surfaces portal and stage portal over real folders. One
// fault is injected: a write that fails at a chosen root, to prove the family
// is put back project by project.
// ---------------------------------------------------------------------------

const fault = vi.hoisted(() => ({ failAt: null as string | null, failAfterWrite: false, restoreFailAt: null as string | null, writes: [] as string[] }));

vi.mock('../../src/core/adapters/validator-core.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/core/adapters/validator-core.js')>();
  const { getProjectRoot: rootNow } = await import('../../src/utils/fs.js');
  const key = (d: string): string => path.resolve(d).toLowerCase();
  return {
    ...real,
    promoteStage: (request: Parameters<typeof real.promoteStage>[0], dryRun: boolean) => {
      // Every write's root, in the order written.
      if (!dryRun) fault.writes.push(key(rootNow()));
      if (!dryRun && fault.failAt !== null && key(rootNow()) === key(fault.failAt)) {
        // With failAfterWrite, the write lands first and then fails: its own record moved before the throw.
        if (fault.failAfterWrite) real.promoteStage(request, dryRun);
        throw new Error('the stage folder cannot be written (injected)');
      }
      return real.promoteStage(request, dryRun);
    },
    restoreStage: (...args: Parameters<typeof real.restoreStage>) => {
      if (fault.restoreFailAt !== null && key(rootNow()) === key(fault.restoreFailAt)) throw new Error('the stage record cannot be put back (injected)');
      return real.restoreStage(...args);
    },
  };
});

let fam: StagedFamily | null = null;

afterEach(() => {
  vi.restoreAllMocks();
  fault.failAt = null;
  fault.failAfterWrite = false;
  fault.restoreFailAt = null;
  fault.writes = [];
  setProjectRoot(null);
  invalidateSpecCache();
  try { fam?.cleanup(); } catch { /* windows file locks */ }
  fam = null;
});

function bind(dir: string): void {
  setProjectRoot(dir);
  invalidateSpecCache();
}

async function lockAt(dir: string): Promise<LockRecord> {
  bind(dir);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const captured = computeApprovalId();
  const config = projectConfigRepositoryAt(dir).load();
  const gate = validateAsComplete({ rules: config?.rules, projectType: config?.projectType });
  expect(designOnly(gate).issues.filter((i) => i.severity === 'error')).toEqual([]);
  const record = await runLock({ yes: true }, gate, captured);
  expect(record).not.toBeNull();
  return record!;
}

async function lockAll(f: StagedFamily): Promise<void> {
  await lockAt(f.leaf);
  await lockAt(f.mid);
  await lockAt(f.sibling);
  await lockAt(f.root);
}

const run = (stage: string, extra: Partial<PromotionRun> = {}, request: Record<string, unknown> = {}): PromotionRun => ({
  request: { stage, promotedBy: 'robbe', ...request },
  dryRun: false,
  requireHuman: false,
  ...extra,
});

function promote(dir: string, r: PromotionRun): PromotionOutcome {
  bind(dir);
  return new PromotionGate(dir).promote(r);
}

const held = (dir: string, stage: string): StageRecord | null => runWithProjectRoot(dir, () => stageStore.record(stage));
const ownKey = (dir: string): string => {
  bind(dir);
  return familyApprovals(0).find((a) => a.key === '')!.releaseKey!;
};

describe('promotion_gate.promote — a family root promotes its whole family', () => {
  it('from dev moves every project member at every depth, each matched by the key its parent records by project id', async () => {
    fam = buildStagedFamily();
    await lockAll(fam);
    const outcome = promote(fam.root, run('staging'));
    expect(outcome.refusal).toBeUndefined();
    expect(outcome.members!.map((m) => m.alias)).toEqual(['m', 'g', 's']);
    expect(outcome.members!.map((m) => m.parent)).toEqual([undefined, 'm', undefined]);
    for (const m of outcome.members!) expect(m.promotion?.wrote, m.alias).toBe(true);
    const rootRecord = held(fam.root, 'staging')!;
    expect(rootRecord.holds.key.members).toEqual({ m: ownKey(fam.mid), s: ownKey(fam.sibling) });
    expect(releaseKeyId(held(fam.mid, 'staging')!.holds.key)).toBe(rootRecord.holds.key.members!.m);
    expect(releaseKeyId(held(fam.leaf, 'staging')!.holds.key)).toBe(held(fam.mid, 'staging')!.holds.key.members!.g);
    expect(releaseKeyId(held(fam.sibling, 'staging')!.holds.key)).toBe(rootRecord.holds.key.members!.s);
    // Moving it up moves the family the same way.
    const up = promote(fam.root, run('prod'));
    expect(up.refusal).toBeUndefined();
    expect(held(fam.leaf, 'prod')!.holds.number).toBe(held(fam.leaf, 'staging')!.holds.number);
  });

  it('a member whose stage already holds the recorded key is left as it is', async () => {
    fam = buildStagedFamily();
    await lockAll(fam);
    // S is a `../` member: it may promote alone, ahead of its root.
    expect(promote(fam.sibling, run('staging')).refusal).toBeUndefined();
    const before = held(fam.sibling, 'staging')!;
    const outcome = promote(fam.root, run('staging'));
    expect(outcome.refusal).toBeUndefined();
    const s = outcome.members!.find((m) => m.alias === 's')!;
    expect(s.promotion).toMatchObject({ held: true, wrote: false });
    expect(s.impact).toBeUndefined();
    expect(held(fam.sibling, 'staging')).toEqual(before);
  });

  it('a family differing from the authorized members (a hosted request\'s) is refused, each differing project named', async () => {
    fam = buildStagedFamily();
    await lockAll(fam);
    const refused = promote(fam.root, run('staging', { members: ['m', 'g', 'gone'] }));
    expect(refused.refusal).toMatch(/^a project member refuses[\s\S]*the family changed since the promotion was authorized — ask again: 1 member project\(s\) you cannot read was authorized but is no longer in the family/);
    // Entries exist only for declarations: the authorized id no longer in the family is counted in the refusal text only (a hosted run: never named).
    expect(refused.members!.map((m) => [m.alias, /authorized/.test(m.refusal ?? '')])).toEqual([['s', true]]);
    // The gate words a hosted run's refusal itself: the entry outside the authorized members is left out of the text and counted.
    expect(refused.refusal).toMatch(/; and 1 member project\(s\) not authorized$/);
    expect(refused.refusal).not.toMatch(/"s":/);
    expect(refused.refusal).not.toMatch(/"gone"/);
    for (const dir of [fam.root, fam.mid, fam.leaf, fam.sibling]) expect(held(dir, 'staging')).toBeNull();
    expect(promote(fam.root, run('staging', { members: ['m', 'g', 's'] })).refusal).toBeUndefined();
  });

  it('on a hosted request a declaration that cannot be opened is the caller\'s own: named by its alias, never counted as not authorized', async () => {
    fam = buildStagedFamily();
    await lockAll(fam);
    expect(promote(fam.root, run('staging')).refusal).toBeUndefined();
    // M declares a member that is not in this checkout: an id-less entry under M when the family moves up.
    fam.configure(fam.mid, ['g: g', 'x: x']);
    const refused = promote(fam.root, run('prod', { members: ['m', 'g', 's'] }));
    expect(refused.refusal).toMatch(/^a project member refuses/);
    const x = refused.members!.find((m) => m.alias === 'x')!;
    expect(x.projectId).toBeUndefined();
    expect(refused.refusal).toMatch(/"x": "x" is not present in this checkout/);
    expect(refused.refusal).not.toMatch(/not authorized/);
    for (const dir of [fam.root, fam.mid, fam.leaf, fam.sibling]) expect(held(dir, 'prod')).toBeNull();
  });

  it('a contained member alone is refused, naming its root; it promotes only with it', async () => {
    fam = buildStagedFamily();
    await lockAll(fam);
    const refused = promote(fam.mid, run('staging'));
    expect(refused.refusal).toMatch(/contained member "m"[\s\S]*promote the root/);
    expect(held(fam.mid, 'staging')).toBeNull();
  });

  it('from dev, a member re-locked since its parent locked refuses naming the lock chain, and nothing is written', async () => {
    fam = buildStagedFamily();
    await lockAll(fam);
    fam.touch(fam.leaf, 'edited');
    await lockAt(fam.leaf);
    const refused = promote(fam.root, run('staging'));
    expect(refused.refusal).toMatch(/^a project member refuses, so nothing is promoted/);
    const g = refused.members!.find((m) => m.alias === 'g')!;
    expect(g.refusal).toMatch(/is not the [0-9a-f]{64} its parent's version records[\s\S]*lock "g" at its own root[\s\S]*re-lock its parent and every project above it, then promote from dev/);
    for (const dir of [fam.root, fam.mid, fam.leaf, fam.sibling]) expect(held(dir, 'staging')).toBeNull();
  });

  it('a moved-up version whose family changed since is refused: promote from dev', async () => {
    fam = buildStagedFamily();
    await lockAll(fam);
    expect(promote(fam.root, run('staging')).refusal).toBeUndefined();
    fam.configure(fam.root, ['m: m']);
    const refused = promote(fam.root, run('prod'));
    expect(refused.refusal).toMatch(/it records project id "s", no longer a project member of the root[\s\S]*the family changed since[\s\S]*promote from dev/);
    expect(held(fam.root, 'prod')).toBeNull();
    expect(held(fam.mid, 'prod')).toBeNull();
  });

  it('a write failing mid-way puts back every moved stage record, each in its own project', async () => {
    fam = buildStagedFamily();
    await lockAll(fam);
    expect(promote(fam.root, run('staging')).refusal).toBeUndefined();
    const before = [fam.root, fam.mid, fam.leaf, fam.sibling].map((d) => held(d, 'staging'));
    // A new design at every depth, locked bottom-up, then a promotion whose root write fails (written last).
    fam.touch(fam.leaf, 'v2');
    fam.touch(fam.sibling, 'v2');
    await lockAll(fam);
    fault.failAt = fam.root;
    const refused = promote(fam.root, run('staging'));
    expect(refused.refusal).toMatch(/^the write of the root failed: the stage folder cannot be written \(injected\)[\s\S]*put back/);
    const after = [fam.root, fam.mid, fam.leaf, fam.sibling].map((d) => held(d, 'staging'));
    expect(after).toEqual(before);
    // A member failing: the deeper one already written is put back too.
    fault.failAt = fam.mid;
    const midFailed = promote(fam.root, run('staging'));
    expect(midFailed.refusal).toMatch(/^the write of "m" failed/);
    expect([fam.root, fam.mid, fam.leaf, fam.sibling].map((d) => held(d, 'staging'))).toEqual(before);
    // With no fault it goes through.
    fault.failAt = null;
    expect(promote(fam.root, run('staging')).refusal).toBeUndefined();
    expect(held(fam.leaf, 'staging')!.holds.number).not.toBe(before[2]!.holds.number);
  });

  it('a write that lands and then fails mid-family puts back its own record and every earlier one; a failing put-back stops none of the others and is named', async () => {
    fam = buildStagedFamily();
    await lockAll(fam);
    expect(promote(fam.root, run('staging')).refusal).toBeUndefined();
    const all = [fam.root, fam.mid, fam.leaf, fam.sibling];
    const before = all.map((d) => held(d, 'staging'));
    fam.touch(fam.leaf, 'v2');
    fam.touch(fam.sibling, 'v2');
    await lockAll(fam);
    // M's write lands, then fails: M's own record and G's (written before it) are put back.
    fault.failAt = fam.mid;
    fault.failAfterWrite = true;
    const midFailed = promote(fam.root, run('staging'));
    expect(midFailed.refusal).toMatch(/^the write of "m" failed[\s\S]*Every stage record the promotion had moved was put back/);
    expect(all.map((d) => held(d, 'staging'))).toEqual(before);
    // The root's write lands and fails, and M's record cannot be put back: every other one still is, M's is named.
    fault.failAt = fam.root;
    fault.restoreFailAt = fam.mid;
    const rootFailed = promote(fam.root, run('staging'));
    expect(rootFailed.refusal).toMatch(/^the write of the root failed[\s\S]*put back except "m" \(the stage record cannot be put back \(injected\)\)/);
    expect([fam.root, fam.leaf, fam.sibling].map((d) => held(d, 'staging'))).toEqual([before[0], before[2], before[3]]);
    expect(held(fam.mid, 'staging')!.holds.number).not.toBe(before[1]!.holds.number);
  });

  it('a revert of the root puts back the version each member held with the key the root\'s version recorded', async () => {
    fam = buildStagedFamily();
    await lockAll(fam);
    expect(promote(fam.root, run('staging')).refusal).toBeUndefined();
    const first = [fam.root, fam.mid, fam.leaf, fam.sibling].map((d) => held(d, 'staging')!.holds);
    fam.touch(fam.leaf, 'v2');
    await lockAll(fam);
    expect(promote(fam.root, run('staging')).refusal).toBeUndefined();
    expect(held(fam.leaf, 'staging')!.holds.number).not.toBe(first[2].number);
    const reverted = promote(fam.root, run('staging', {}, { version: first[0].number }));
    expect(reverted.refusal).toBeUndefined();
    const now = [fam.root, fam.mid, fam.leaf, fam.sibling].map((d) => held(d, 'staging')!.holds);
    expect(now.map((v) => releaseKeyId(v.key))).toEqual(first.map((v) => releaseKeyId(v.key)));
    // S never moved (its key was the same both times): left as it is.
    expect(reverted.members!.find((m) => m.alias === 's')!.promotion?.held).toBe(true);
  });
});

describe('promotion_gate.promote — a `../` member on its own git branches is verified only', () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  /** S gets a bare origin holding every branch it has: its stage branch is fetched from there before it is read. */
  const withOrigin = (s: string): void => {
    const bare = `${s}-origin.git`;
    execFileSync('git', ['init', '-q', '--bare', bare]);
    git(s, 'remote', 'add', 'origin', bare);
    git(s, 'push', '-q', 'origin', '--all');
  };

  it('passes when its stage branch holds the recorded key; refused otherwise, naming "promote in its own repository first"', { timeout: 120_000 }, async () => {
    fam = buildStagedFamily();
    const s = fam.sibling;
    // S becomes a git project whose stages are branches.
    const yaml = path.join(s, '.wai', 'project.yaml');
    fs.writeFileSync(yaml, fs.readFileSync(yaml, 'utf8')
      .replace('  - name: dev', '  - name: dev\n    branch: dev')
      .replace('  - name: staging', '  - name: staging\n    branch: staging')
      .replace('  - name: prod', '  - name: prod\n    branch: prod'));
    git(s, 'init', '-q', '-b', 'dev');
    fs.writeFileSync(path.join(s, 'README.md'), 'S\n');
    git(s, 'add', 'README.md');
    git(s, 'commit', '-q', '-m', 'base');
    git(s, 'branch', 'staging');
    await lockAll(fam);
    git(s, 'add', '-A');
    git(s, 'commit', '-q', '-m', 'locked design');
    withOrigin(s);

    // Staging holds nothing yet: refused, nothing written anywhere.
    const refused = promote(fam.root, run('staging'));
    const sAnswer = refused.members!.find((m) => m.alias === 's')!;
    expect(sAnswer.refusal).toMatch(/"s" cannot be verified at its stage staging: [\s\S]*does not declare itself the "staging" branch[\s\S]*promote "s" in its own repository first/);
    expect(held(fam.root, 'staging')).toBeNull();
    expect(held(fam.mid, 'staging')).toBeNull();

    // Promoted in its own repository: a --no-ff merge of dev into staging.
    git(s, 'checkout', '-q', 'staging');
    git(s, 'merge', '-q', '--no-ff', '-m', 'promote', 'dev');
    git(s, 'push', '-q', 'origin', 'staging');
    git(s, 'checkout', '-q', 'dev');
    const outcome = promote(fam.root, run('staging'));
    expect(outcome.refusal).toBeUndefined();
    const verified = outcome.members!.find((m) => m.alias === 's')!;
    expect(verified).toMatchObject({ verified: true });
    expect(verified.promotion).toBeUndefined();
    expect(held(s, 'staging')).toBeNull();
    expect(held(fam.mid, 'staging')).not.toBeNull();
    expect(getProjectRoot()).toBe(fam.root);
  });

  it('a contained member below the verified `../` member is refused when the held version records no key for it', async () => {
    fam = buildStagedFamily();
    const s = fam.sibling;
    const yaml = path.join(s, '.wai', 'project.yaml');
    fs.writeFileSync(yaml, fs.readFileSync(yaml, 'utf8')
      .replace('  - name: dev', '  - name: dev\n    branch: dev')
      .replace('  - name: staging', '  - name: staging\n    branch: staging')
      .replace('  - name: prod', '  - name: prod\n    branch: prod'));
    git(s, 'init', '-q', '-b', 'dev');
    fs.writeFileSync(path.join(s, 'README.md'), 'S\n');
    git(s, 'add', 'README.md');
    git(s, 'commit', '-q', '-m', 'base');
    git(s, 'branch', 'staging');
    await lockAll(fam);
    git(s, 'add', '-A');
    git(s, 'commit', '-q', '-m', 'locked design');
    git(s, 'checkout', '-q', 'staging');
    git(s, 'merge', '-q', '--no-ff', '-m', 'promote', 'dev');
    git(s, 'checkout', '-q', 'dev');
    withOrigin(s);
    // S declares a contained project member C after its released version: that version records no key for C.
    const c = path.join(s, 'c');
    fs.mkdirSync(path.join(c, '.wai'), { recursive: true });
    fs.writeFileSync(path.join(c, '.wai', 'project.yaml'), "schemaVersion: 1.0.0\nid: c\nname: C\ntargets: []\nstages:\n  - name: dev\n  - name: staging\n  - name: prod\ncreatedAt: '2026-12-19T00:00:00.000Z'\nupdatedAt: '2026-12-19T00:00:00.000Z'\n");
    fs.writeFileSync(yaml, `${fs.readFileSync(yaml, 'utf8').replace(/\s*$/, '')}\nmembers:\n  c: c\n`);
    invalidateSpecCache();
    const refused = promote(fam.root, run('staging'));
    expect(refused.members!.find((m) => m.alias === 's')).toMatchObject({ verified: true });
    const cAnswer = refused.members!.find((m) => m.alias === 'c')!;
    expect(cAnswer.verified).toBeUndefined();
    expect(cAnswer.refusal).toMatch(/the version of its parent records no release key for "c"/);
    expect(refused.refusal).toMatch(/^a project member refuses/);
    for (const dir of [fam.root, fam.mid, fam.leaf]) expect(held(dir, 'staging')).toBeNull();
  });
});

describe('promotion_gate.promote — a git-source member is verified through the mirror, never moved', () => {
  it('a git-source member with a git-less ladder cannot be verified on its branches: refused (never moved inside the fetch cache), and nothing is written', async () => {
    const cleanups: (() => void)[] = [];
    cleanups.push(isolateGlobals(cleanups));
    try {
      fam = buildStagedFamily();
      await lockAt(fam.leaf);
      await lockAt(fam.mid);
      await lockAt(fam.sibling);
      // S served from a git repository: R declares it by URL at a commit.
      const repo = bareFrom(cleanups, fam.sibling, 'sibling');
      fam.configure(fam.root, ['m: m', `s: ${repo.url}#${repo.commit}`]);
      bind(fam.root);
      pinExternals(['s']);
      await lockAt(fam.root);
      const refused = promote(fam.root, run('staging'));
      expect(refused.refusal).toMatch(/^a project member refuses/);
      const sAnswer = refused.members!.find((m) => m.alias === 's')!;
      expect(sAnswer.refusal).toMatch(/"s" cannot be verified at its stage staging: [\s\S]*promote "s" in its own repository first/);
      for (const dir of [fam.root, fam.mid, fam.leaf, fam.sibling]) expect(held(dir, 'staging')).toBeNull();
      const cache = process.env.WAIRON_CACHE_DIR!;
      const written = (dir: string): string[] => fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => /[\\/]stages[\\/]/.test(f) || f.startsWith('stages'));
      expect(written(cache)).toEqual([]);
    } finally {
      for (const c of cleanups.reverse()) c();
    }
  });
});

describe('promotion_gate.promote — 2c.3b: drift notes, held first, shared members, hosted backstop, git members through the mirror', () => {
  it('a stage already holding the root\'s key writes nothing and notes each member that promoted alone since (never a refusal)', async () => {
    fam = buildStagedFamily();
    await lockAll(fam);
    expect(promote(fam.root, run('staging')).refusal).toBeUndefined();
    // S (a `../` member) runs ahead of its root: a new design promoted alone.
    fam.touch(fam.sibling, 'ahead');
    await lockAt(fam.sibling);
    expect(promote(fam.sibling, run('staging')).refusal).toBeUndefined();
    const before = [fam.root, fam.mid, fam.leaf, fam.sibling].map((d) => held(d, 'staging'));
    const again = promote(fam.root, run('staging'));
    expect(again.refusal).toBeUndefined();
    expect(again.promotion?.held).toBe(true);
    expect(again.notes).toHaveLength(1);
    expect(again.notes![0]).toMatch(/^"s": its stage staging holds the release key [0-9a-f]{64}, not the release key [0-9a-f]{64} the held version records for it[\s\S]*re-lock the root over the members as they are and promote from dev/);
    expect([fam.root, fam.mid, fam.leaf, fam.sibling].map((d) => held(d, 'staging'))).toEqual(before);
  });

  it('a member whose stage already holds the recorded key is left as it is before anything else is judged of it (its dev may have moved on)', async () => {
    fam = buildStagedFamily();
    await lockAll(fam);
    expect(promote(fam.root, run('staging')).refusal).toBeUndefined();
    const gBefore = held(fam.leaf, 'staging');
    // The root's design moves; G's dev moves on without a lock (not releasable from dev), but its stage holds the recorded key.
    fam.touch(fam.root, 'v2');
    await lockAt(fam.root);
    fam.touch(fam.leaf, 'unlocked edit');
    const outcome = promote(fam.root, run('staging'));
    expect(outcome.refusal).toBeUndefined();
    expect(outcome.members!.find((m) => m.alias === 'g')!.promotion).toMatchObject({ held: true, wrote: false });
    expect(held(fam.leaf, 'staging')).toEqual(gBefore);
  });

  it('a member two projects declare is judged and moved once, written before the deepest project declaring it', async () => {
    fam = buildStagedFamily();
    // S also declares G (`../r/m/g`): G has two parents, M and S.
    fam.configure(fam.sibling, ['g: ../r/m/g']);
    await lockAll(fam);
    const outcome = promote(fam.root, run('staging'));
    expect(outcome.refusal).toBeUndefined();
    expect(outcome.members!.filter((m) => m.alias === 'g')).toHaveLength(1);
    const g = held(fam.leaf, 'staging')!;
    expect(g.entries).toHaveLength(1);
    expect(releaseKeyId(g.holds.key)).toBe(held(fam.sibling, 'staging')!.holds.key.members!.g);
    // G counts at its deepest occurrence (R → M → G and R → S → G: 2), deeper than M and S (1), so the writes are G, M, S, then the root.
    expect(fault.writes).toEqual([fam.leaf, fam.mid, fam.sibling, fam.root].map((d) => path.resolve(d).toLowerCase()));
    // No answer carries a walk-internal field.
    for (const m of outcome.members!) expect(Object.keys(m).filter((k) => ['root', 'repository', 'folder', 'asked'].includes(k)), m.alias).toEqual([]);
    expect(outcome.members!.find((m) => m.alias === 'g')!.depth).toBe(2);
  });

  it('a member declared at two depths is written at its deepest, before every project declaring it', async () => {
    fam = buildStagedFamily();
    // R declares G itself (depth 1) besides M (R → M → G: depth 2); S declares M (R → S → M → G: depth 3).
    fam.configure(fam.root, ['s: ../s', 'm: m', 'g: m/g']);
    fam.configure(fam.sibling, ['m: ../r/m']);
    await lockAt(fam.leaf);
    await lockAt(fam.mid);
    await lockAt(fam.sibling);
    await lockAt(fam.root);
    const outcome = promote(fam.root, run('staging'));
    expect(outcome.refusal).toBeUndefined();
    const depth = Object.fromEntries(outcome.members!.map((m) => [m.alias, m.depth]));
    expect(depth).toEqual({ s: 1, m: 2, g: 3 });
    // The writes, deepest first: G, M, S, then the root — never the walk order (S, M, G).
    expect(fault.writes).toEqual([fam.leaf, fam.mid, fam.sibling, fam.root].map((d) => path.resolve(d).toLowerCase()));
  });

  it('a member two projects declare is refused when its parents record different release keys for it', async () => {
    fam = buildStagedFamily();
    fam.configure(fam.sibling, ['g: ../r/m/g']);
    await lockAll(fam);
    expect(promote(fam.root, run('staging')).refusal).toBeUndefined();
    // G moves on and S re-locks over it, while M still records the key it released with.
    fam.touch(fam.leaf, 'v2');
    await lockAt(fam.leaf);
    await lockAt(fam.sibling);
    await lockAt(fam.root);
    const before = [fam.root, fam.mid, fam.leaf, fam.sibling].map((d) => held(d, 'staging'));
    const refused = promote(fam.root, run('staging'));
    expect(refused.refusal).toMatch(/^a project member refuses/);
    expect(refused.members!.find((m) => m.alias === 'g')!.refusal).toMatch(/the projects declaring "g" record different release keys for it \("s" records [0-9a-f]{64}, its first parent [0-9a-f]{64}\)/);
    expect([fam.root, fam.mid, fam.leaf, fam.sibling].map((d) => held(d, 'staging'))).toEqual(before);
  });

  it('a contained member that is a nested repository of its own (a submodule) is refused, as the stage check refuses it', async () => {
    fam = buildStagedFamily();
    await lockAll(fam);
    execFileSync('git', ['init', '-q'], { cwd: fam.leaf });
    const refused = promote(fam.root, run('staging'));
    expect(refused.refusal).toMatch(/^a project member refuses/);
    expect(refused.members!.find((m) => m.alias === 'g')!.refusal).toMatch(/"g" is declared inside its parent but is a nested repository of its own \(a submodule\)/);
    for (const dir of [fam.root, fam.mid, fam.leaf, fam.sibling]) expect(held(dir, 'staging')).toBeNull();
  });

  it('on a hosting server a family holding a `../` member is refused before any member\'s stages are read, writing nothing', async () => {
    fam = buildStagedFamily();
    await lockAll(fam);
    bind(fam.root);
    const refused = runWithProjectBinding(fam.root, { topRoot: fam.root, parentReach: true, hostedLookup: () => null }, () => new PromotionGate(fam!.root).promote(run('staging')));
    expect(refused.refusal).toMatch(/the family holds "s", a git-source or `\.\.\/` member or part, which a hosting server can neither read nor move/);
    expect(refused.members).toBeUndefined();
    for (const dir of [fam.root, fam.mid, fam.leaf, fam.sibling]) expect(held(dir, 'staging')).toBeNull();
  });

  it('a git member on its own stage branches is verified through the cache\'s mirror, never moved', async () => {
    const cleanups: (() => void)[] = [];
    cleanups.push(isolateGlobals(cleanups));
    try {
      fam = buildStagedFamily();
      const s = fam.sibling;
      const yaml = path.join(s, '.wai', 'project.yaml');
      fs.writeFileSync(yaml, fs.readFileSync(yaml, 'utf8')
        .replace('  - name: dev', '  - name: dev\n    branch: dev')
        .replace('  - name: staging', '  - name: staging\n    branch: staging')
        .replace('  - name: prod', '  - name: prod\n    branch: prod'));
      const git = (cwd: string, ...args: string[]): string =>
        execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
      git(s, 'init', '-q', '-b', 'dev');
      fs.writeFileSync(path.join(s, 'README.md'), 'S\n');
      git(s, 'add', 'README.md');
      git(s, 'commit', '-q', '-m', 'base');
      git(s, 'branch', 'staging');
      await lockAt(fam.leaf);
      await lockAt(fam.mid);
      await lockAt(s);
      git(s, 'add', '-A');
      git(s, 'commit', '-q', '-m', 'locked design');
      const devCommit = git(s, 'rev-parse', 'HEAD');
      git(s, 'checkout', '-q', 'staging');
      git(s, 'merge', '-q', '--no-ff', '-m', 'promote', 'dev');
      git(s, 'checkout', '-q', 'dev');
      const bare = path.join(fam.base, 's.git');
      execFileSync('git', ['clone', '-q', '--bare', s, bare]);
      const url = `file:///${bare.replace(/\\/g, '/').replace(/^\//, '')}`;
      fam.configure(fam.root, ['m: m', `s: ${url}#${devCommit}`]);
      bind(fam.root);
      pinExternals(['s']);
      await lockAt(fam.root);
      const outcome = promote(fam.root, run('staging'));
      expect(outcome.refusal).toBeUndefined();
      expect(outcome.members!.find((m) => m.alias === 's')).toMatchObject({ verified: true });
      expect(outcome.members!.find((m) => m.alias === 's')!.promotion).toBeUndefined();
      expect(held(fam.mid, 'staging')).not.toBeNull();
      const cache = process.env.WAIRON_CACHE_DIR!;
      const written = (dir: string): string[] => fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => /[\\/]\.wai[\\/]stages[\\/]/.test(f));
      expect(written(cache)).toEqual([]);
    } finally {
      for (const c of cleanups.reverse()) c();
    }
  });
});

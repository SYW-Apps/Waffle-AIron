import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { computeApprovalId, validateAsComplete } from '../../src/core/validation.js';
import { projectConfigRepositoryAt } from '../../src/config/project-config.js';
import { runLock } from '../../src/commands/lock.js';
import { designOnly } from '../../src/models/lock.js';
import { releaseKeyId, type ReleaseKey } from '../../src/models/stages.js';
import { PromotionGate } from '../../src/validator/promotion-gate.js';
import { stageLadder } from '../../src/models/project.js';
import { StageGate } from '../../src/validator/stages.js';
import { pinExternals } from '../../src/core/surface-portal.js';
import { buildStagedFamily, type StagedFamily } from '../helpers/reference-family.js';
import { isolateGlobals } from '../helpers/stage8-family.js';

// ---------------------------------------------------------------------------
// Integration sim for promotion_gate.check over a FAMILY with git (2c.3b): the
// family root R ⊃ M ⊃ G (contained) with a `../` sibling member S, every
// ladder mapping dev → staging → prod to branches. R, M, G and (by default) S
// live in ONE git repository with a bare origin; each project is locked
// bottom-up by the real lock workflow and the design is merged --no-ff into
// staging. `wairon stage check staging` then verifies every project member at
// the checked commit (familyAt / memberAt) through the real core (memberSource),
// stage gate (heldAt, keysAt, sourceVersion) and family validator.
// ---------------------------------------------------------------------------

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

let fam: StagedFamily | null = null;
const cleanups: (() => void)[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  setProjectRoot(null);
  invalidateSpecCache();
  for (const c of cleanups.splice(0).reverse()) {
    try { c(); } catch { /* windows file locks */ }
  }
  try { fam?.cleanup(); } catch { /* windows file locks */ }
  fam = null;
});

/** The root's ladder as the check reads it, handed to familyAt. */
function rootLadder(root: string) {
  return stageLadder(projectConfigRepositoryAt(root).load() ?? {});
}

function bind(dir: string): void {
  setProjectRoot(dir);
  invalidateSpecCache();
}

async function lockAt(dir: string): Promise<void> {
  bind(dir);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const captured = computeApprovalId();
  const config = projectConfigRepositoryAt(dir).load();
  const gate = validateAsComplete({ rules: config?.rules, projectType: config?.projectType });
  expect(designOnly(gate).issues.filter((i) => i.severity === 'error')).toEqual([]);
  expect(await runLock({ yes: true }, gate, captured)).not.toBeNull();
}

/** Map every stage of a project's ladder to a branch of the same name (or as `rename` says). */
function branchLadder(dir: string, rename: Record<string, string> = {}): void {
  const yaml = path.join(dir, '.wai', 'project.yaml');
  const eol = fs.readFileSync(yaml, 'utf8').includes('\r\n') ? '\r\n' : '\n';
  // Each stage entry gets exactly one branch line: one it already has is replaced, never doubled.
  const lines = fs.readFileSync(yaml, 'utf8').split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    out.push(line);
    const stage = /^  - name: (dev|staging|prod)$/.exec(line)?.[1];
    if (stage === undefined) continue;
    if (/^    branch: /.test(lines[i + 1] ?? '')) i++;
    out.push(`    branch: ${rename[stage] ?? stage}`);
  }
  fs.writeFileSync(yaml, out.join(eol));
  invalidateSpecCache();
}

/** A repository at `dir` on dev with staging and prod cut from its first commit, and a bare origin holding all three. */
function repository(dir: string, name: string): string {
  git(dir, 'init', '-q', '-b', 'dev');
  fs.writeFileSync(path.join(dir, 'README.md'), `${name}\n`);
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'branch', 'staging');
  git(dir, 'branch', 'prod');
  const bare = `${dir}-origin.git`;
  execFileSync('git', ['init', '-q', '--bare', bare]);
  execFileSync('git', ['--git-dir', bare, 'symbolic-ref', 'HEAD', 'refs/heads/dev']);
  cleanups.push(() => fs.rmSync(bare, { recursive: true, force: true }));
  git(dir, 'remote', 'add', 'origin', bare);
  git(dir, 'push', '-q', 'origin', '--all');
  return bare;
}

/** Commit everything on dev, push it, and merge dev --no-ff into staging (the pull request's merge result, checked out). */
function mergeIntoStaging(dir: string): string {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'the locked design');
  git(dir, 'push', '-q', 'origin', 'dev');
  git(dir, 'checkout', '-q', 'staging');
  git(dir, 'merge', '-q', '--no-ff', '-m', 'promote dev', 'dev');
  return git(dir, 'rev-parse', 'HEAD');
}

/** R, M, G and S in one repository at the family's base, every ladder on branches, locked bottom-up and merged into staging. */
async function oneRepositoryFamily(): Promise<StagedFamily> {
  const f = buildStagedFamily();
  for (const dir of [f.root, f.mid, f.leaf, f.sibling]) branchLadder(dir);
  repository(f.base, 'family');
  for (const dir of [f.leaf, f.mid, f.sibling, f.root]) await lockAt(dir);
  mergeIntoStaging(f.base);
  return f;
}

function check(root: string): ReturnType<PromotionGate['check']> {
  bind(root);
  return new PromotionGate(root).check('staging', 'agent');
}

describe('promotion_gate.check — a family root\'s members verified at the checked commit', () => {
  it('verifies contained members and a `../` member in the root\'s repository; the same verdict on the merge result and after the merge', async () => {
    fam = await oneRepositoryFamily();
    const before = check(fam.root);
    expect(before.problems).toEqual([]);
    expect(before.passed).toBe(true);
    expect(before.members!.map((m) => [m.alias, m.verified, m.refusal])).toEqual([['m', true, undefined], ['g', true, undefined], ['s', true, undefined]]);
    // The members carry the keys their parents record.
    expect(before.members!.find((m) => m.alias === 'm')!.key).toBe(before.key!.members!.m);
    // After the merge is pushed, the same commit gets the same verdict.
    git(fam.base, 'push', '-q', 'origin', 'staging');
    const after = check(fam.root);
    expect(after.passed).toBe(true);
    expect(after.members).toEqual(before.members);
  }, 180_000);

  it('a member whose ladder maps a stage to another branch than the root\'s is refused, naming each difference', async () => {
    fam = await oneRepositoryFamily();
    // The checkout is the checked commit: change M's ladder there and commit it into the merge result.
    branchLadder(fam.mid, { staging: 'stage' });
    const yaml = path.join(fam.mid, '.wai', 'project.yaml');
    fs.writeFileSync(yaml, fs.readFileSync(yaml, 'utf8').replace('branch: staging', 'branch: stage'));
    git(fam.base, 'commit', '-q', '-am', 'm on another branch');
    const result = check(fam.root);
    expect(result.passed).toBe(false);
    const m = result.members!.find((x) => x.alias === 'm')!;
    expect(m.refusal).toMatch(/ladder differs from the root's \(its stage "staging" is on stage, the root's on staging\)[\s\S]*align its ladder/);
    // Its member is not judged below a refusing parent.
    expect(result.members!.find((x) => x.alias === 'g')!.refusal).toMatch(/not judged: skipped by its parent "m"'s refusal/);
    expect(result.problems.some((p) => /^member "m": /.test(p))).toBe(true);
  }, 180_000);

  it('the root\'s family refuses as changed when the checked key records another set of direct members than it declares', async () => {
    fam = await oneRepositoryFamily();
    // The checkout declares S no longer (the key at the commit still records it).
    fam.configure(fam.root, ['m: m']);
    branchLadder(fam.root);
    const result = check(fam.root);
    expect(result.passed).toBe(false);
    expect(result.problems.join('\n')).toMatch(/the root's family changed: it records project id "s", no longer a project member of the root: the root's lock records another family than it declares — lock each member at its own root, re-lock the root on dev and merge again/);
    expect(result.members).toBeUndefined();
  }, 180_000);

  it('a member absent from the checkout (a sparse or partial checkout) refuses the family as members unreadable', async () => {
    fam = await oneRepositoryFamily();
    fs.renameSync(fam.mid, `${fam.mid}-away`);
    cleanups.push(() => fs.rmSync(`${fam!.mid}-away`, { recursive: true, force: true }));
    const result = check(fam.root);
    expect(result.passed).toBe(false);
    expect(result.problems.join('\n')).toMatch(/the root's members unreadable: the declaration "m" cannot be opened[\s\S]*the checked key also records project id "m", which no readable member accounts for/);
    expect(result.members!.map((m) => m.alias)).toEqual(['m']);
    expect(result.members![0].refusal).toMatch(/"m" is not present in this checkout[\s\S]*check out the whole tree/);
  }, 180_000);

  it('a contained member that is a nested repository of its own (a submodule) is refused', async () => {
    fam = await oneRepositoryFamily();
    const commit = git(fam.base, 'rev-parse', 'HEAD');
    const key = new StageGate(fam.root).keysAt([commit])[commit];
    git(fam.leaf, 'init', '-q');
    bind(fam.root);
    const judgement = new PromotionGate(fam.root).familyAt('staging', commit, key, rootLadder(fam.root));
    expect(judgement.members.find((m) => m.alias === 'g')!.refusal).toMatch(/"g" is declared inside its parent but is a nested repository of its own \(a submodule\)/);
  }, 180_000);

  it('a hosted member is refused: a local check does not read its hosting server', async () => {
    fam = await oneRepositoryFamily();
    const commit = git(fam.base, 'rev-parse', 'HEAD');
    const key = new StageGate(fam.root).keysAt([commit])[commit];
    fam.configure(fam.root, ['m: m', 's: ../s', 'h: hosted:h']);
    branchLadder(fam.root);
    bind(fam.root);
    const judgement = new PromotionGate(fam.root).familyAt('staging', commit, { ...key, members: { ...key.members, h: 'a'.repeat(64) } } as ReleaseKey, rootLadder(fam.root));
    expect(judgement.refusal).toBeUndefined();
    expect(judgement.members.find((m) => m.alias === 'h')!.refusal).toMatch(/"h" is a hosted member: its stages live on its hosting server, which a local stage check does not read/);
  }, 180_000);
});

describe('promotion_gate.check — a `../` member in a repository of its own is verified on its own stage branch', () => {
  /** R ⊃ M ⊃ G in one repository at R, S its own repository beside it: each with a bare origin. */
  async function twoRepositoryFamily(promoteS: boolean): Promise<StagedFamily> {
    const f = buildStagedFamily();
    for (const dir of [f.root, f.mid, f.leaf, f.sibling]) branchLadder(dir);
    repository(f.root, 'r');
    repository(f.sibling, 's');
    for (const dir of [f.leaf, f.mid, f.sibling, f.root]) await lockAt(dir);
    mergeIntoStaging(f.sibling);
    if (promoteS) git(f.sibling, 'push', '-q', 'origin', 'staging');
    git(f.sibling, 'checkout', '-q', 'dev');
    mergeIntoStaging(f.root);
    return f;
  }

  it('passes when its stage branch, fetched from its origin, holds the recorded key', async () => {
    fam = await twoRepositoryFamily(true);
    const result = check(fam.root);
    expect(result.problems).toEqual([]);
    expect(result.members!.find((m) => m.alias === 's')).toMatchObject({ verified: true });
  }, 180_000);

  it('is refused while its origin\'s stage branch does not hold the release yet', async () => {
    fam = await twoRepositoryFamily(false);
    const result = check(fam.root);
    expect(result.passed).toBe(false);
    expect(result.members!.find((m) => m.alias === 's')!.refusal).toMatch(/"s" cannot be verified at its stage staging: [\s\S]*promote "s" in its own repository first/);
  }, 180_000);

  it('its own contained members travel on its branches, each matched by the key its lock records at its version commit', async () => {
    // R declares only S; S (its own repository) holds M ⊃ G: both travel on S's branches.
    const f = buildStagedFamily();
    fam = f;
    for (const dir of [f.root, f.mid, f.leaf, f.sibling]) branchLadder(dir);
    f.configure(f.root, ['s: ../s']);
    branchLadder(f.root);
    f.configure(f.sibling, ['m: m']);
    branchLadder(f.sibling);
    const mid = path.join(f.sibling, 'm');
    fs.renameSync(f.mid, mid);
    const leaf = path.join(mid, 'g');
    repository(f.root, 'r');
    repository(f.sibling, 's');
    for (const dir of [leaf, mid, f.sibling, f.root]) await lockAt(dir);
    mergeIntoStaging(f.sibling);
    git(f.sibling, 'push', '-q', 'origin', 'staging');
    git(f.sibling, 'checkout', '-q', 'dev');
    mergeIntoStaging(f.root);
    const result = check(f.root);
    expect(result.problems).toEqual([]);
    expect(result.members!.map((m) => [m.alias, m.verified, m.verifiedBy, m.refusal])).toEqual([
      ['s', true, 'branches', undefined],
      ['m', true, 'travel', undefined],
      ['g', true, 'travel', undefined],
    ]);
    // M carries the members its key records, so G is matched (never "no key recorded").
    const m = result.members!.find((x) => x.alias === 'm')!;
    expect(m.members).toEqual({ g: result.members!.find((x) => x.alias === 'g')!.key });
    // No answer carries a disk path of the walk.
    for (const e of result.members!) expect(Object.keys(e).filter((k) => ['root', 'repository', 'folder', 'asked'].includes(k)), e.alias).toEqual([]);
  }, 240_000);

  it('is refused when its stage branch cannot be fetched', async () => {
    fam = await twoRepositoryFamily(true);
    git(fam.sibling, 'remote', 'set-url', 'origin', path.join(fam.base, 'nowhere.git'));
    const result = check(fam.root);
    expect(result.members!.find((m) => m.alias === 's')!.refusal).toMatch(/could not read s's stage branch "staging"/);
  }, 180_000);

  it('refuses the family as members unreadable when it is not checked out beside its parent', async () => {
    fam = await twoRepositoryFamily(true);
    fs.renameSync(fam.sibling, `${fam.sibling}-away`);
    cleanups.push(() => fs.rmSync(`${fam!.sibling}-away`, { recursive: true, force: true }));
    const result = check(fam.root);
    expect(result.passed).toBe(false);
    expect(result.problems.join('\n')).toMatch(/the root's members unreadable: the declaration "s" cannot be opened/);
  }, 180_000);
});

describe('promotion_gate.check — a git member is verified through the cache\'s mirror', () => {
  it('passes when its stage branch in the mirror holds the recorded key, and is refused when it does not', async () => {
    cleanups.push(isolateGlobals(cleanups));
    const f = buildStagedFamily();
    fam = f;
    for (const dir of [f.root, f.mid, f.leaf, f.sibling]) branchLadder(dir);
    // S: its own repository, locked on dev and merged into staging, served by a bare repository.
    repository(f.sibling, 's');
    await lockAt(f.sibling);
    git(f.sibling, 'add', '-A');
    git(f.sibling, 'commit', '-q', '-m', 'the locked design');
    const devCommit = git(f.sibling, 'rev-parse', 'HEAD');
    git(f.sibling, 'push', '-q', 'origin', 'dev');
    const bare = `${f.sibling}-origin.git`;
    const url = `file:///${bare.replace(/\\/g, '/').replace(/^\//, '')}`;
    // R declares S by its git source at the locked commit.
    f.configure(f.root, ['m: m', `s: ${url}#${devCommit}`]);
    branchLadder(f.root);
    repository(f.root, 'r');
    await lockAt(f.leaf);
    await lockAt(f.mid);
    bind(f.root);
    pinExternals(['s']);
    await lockAt(f.root);
    mergeIntoStaging(f.root);
    // S's staging holds nothing yet: refused.
    const refused = check(f.root);
    expect(refused.members!.find((m) => m.alias === 's')!.refusal).toMatch(/"s" cannot be verified at its stage staging[\s\S]*promote "s" in its own repository first/);
    // S promoted in its own repository: verified through the mirror, which is fetched again.
    git(f.sibling, 'checkout', '-q', 'staging');
    git(f.sibling, 'merge', '-q', '--no-ff', '-m', 'promote dev', 'dev');
    git(f.sibling, 'push', '-q', 'origin', 'staging');
    const verified = check(f.root);
    expect(verified.members!.find((m) => m.alias === 's')).toMatchObject({ verified: true });
    expect(verified.problems).toEqual([]);
    expect(releaseKeyId(verified.key!)).toBeDefined();
    // Its remote out of reach (offline): never passed on the mirror the cache still holds — refused, naming why.
    fs.renameSync(bare, `${bare}-away`);
    cleanups.push(() => fs.rmSync(`${bare}-away`, { recursive: true, force: true }));
    const offline = check(f.root);
    expect(offline.passed).toBe(false);
    expect(offline.members!.find((m) => m.alias === 's')!.refusal).toMatch(/"s" cannot be verified at its stage staging: git producer unavailable: cannot update the mirror/);
  }, 240_000);
});

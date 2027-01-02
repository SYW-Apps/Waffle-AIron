import { describe, it, expect } from 'vitest';
import {
  ladderProblems, liveExternals, ProjectConfigSchema, stageBelow, stageLadder, stageOfBranch,
  type ProjectConfig, type StageDeclaration,
} from '../../src/models/project.js';
import { InputsLockSchema, releaseDigest, type InputsLock } from '../../src/models/specs.js';

// ---------------------------------------------------------------------------
// project_config: stages, stageLadder, stageOfBranch, stageBelow,
// ladderProblems, liveExternals; inputs_lock.releaseDigest.
// ---------------------------------------------------------------------------

const config = (extra: Record<string, unknown> = {}): ProjectConfig =>
  ProjectConfigSchema.parse({ name: 'p', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...extra });

const LADDER: StageDeclaration[] = [
  { name: 'dev', branch: 'dev' },
  { name: 'staging', branch: 'staging' },
  { name: 'prod', branch: 'main' },
];

describe('project_config.stages', () => {
  it('is optional in the schema and kept when declared', () => {
    expect(config().stages).toBeUndefined();
    expect(config({ stages: LADDER }).stages).toEqual(LADDER);
  });
});

describe('project_config.stageLadder', () => {
  it('is dev alone, with no branch, when none is declared (or the list is empty)', () => {
    expect(stageLadder(config())).toEqual([{ name: 'dev' }]);
    expect(stageLadder(config({ stages: [] }))).toEqual([{ name: 'dev' }]);
  });
  it('is the declared ladder, lowest first', () => {
    expect(stageLadder(config({ stages: LADDER }))).toEqual(LADDER);
  });
});

describe('project_config.stageOfBranch', () => {
  it('names the stage whose branch it is, and nothing for another branch', () => {
    const c = config({ stages: LADDER });
    expect(stageOfBranch(c, 'main')).toBe('prod');
    expect(stageOfBranch(c, 'dev')).toBe('dev');
    expect(stageOfBranch(c, 'feat/x')).toBeUndefined();
    expect(stageOfBranch(config(), 'dev')).toBeUndefined();
  });
});

describe('project_config.stageBelow', () => {
  it('is the rung directly below, dev for the second rung, none for dev and for an unknown name', () => {
    const c = config({ stages: LADDER });
    expect(stageBelow(c, 'prod')).toEqual({ name: 'staging', branch: 'staging' });
    expect(stageBelow(c, 'staging')?.name).toBe('dev');
    expect(stageBelow(c, 'dev')).toBeUndefined();
    expect(stageBelow(c, 'qa')).toBeUndefined();
  });
});

describe('project_config.ladderProblems', () => {
  const c = config({ stages: LADDER });
  it('accepts a valid ladder, an empty one and a growth at the top', () => {
    expect(ladderProblems(c, LADDER, true)).toEqual([]);
    expect(ladderProblems(c, [], true)).toEqual([]);
    expect(ladderProblems(config(), LADDER, true)).toEqual([]);
    expect(ladderProblems(c, [...LADDER, { name: 'dr', branch: 'dr' }], true)).toEqual([]);
  });
  it('accepts removing a stage above dev', () => {
    expect(ladderProblems(c, [LADDER[0], LADDER[2]], true)).toEqual([]);
  });
  it('refuses a ladder without dev, and one whose first stage is not dev', () => {
    expect(ladderProblems(c, [LADDER[1], LADDER[2]], true).join(' ')).toMatch(/no stage named dev/);
    expect(ladderProblems(c, [LADDER[1], LADDER[0]], true).join(' ')).toMatch(/first stage is "staging"/);
  });
  it('refuses a name or a branch used twice, naming the stage', () => {
    expect(ladderProblems(config(), [LADDER[0], { name: 'dev', branch: 'x' }], true).join(' ')).toMatch(/"dev" is named twice/);
    expect(ladderProblems(config(), [LADDER[0], { name: 'qa', branch: 'dev' }], true).join(' ')).toMatch(/"qa" names the branch "dev", which "dev" names too/);
  });
  it('refuses a reorder of the stages that stay', () => {
    const next = [LADDER[0], LADDER[2], LADDER[1]];
    expect(ladderProblems(c, next, true).join(' ')).toMatch(/another order/);
  });
  it('refuses a stage without a branch in a git repository only', () => {
    const bare = [{ name: 'dev', branch: 'dev' }, { name: 'prod' }];
    expect(ladderProblems(config(), bare, true).join(' ')).toMatch(/"prod" names no branch/);
    expect(ladderProblems(config(), bare, false)).toEqual([]);
  });
  it('refuses a part declaring stages', () => {
    const part = config({ partOf: { project: 'parent', path: '..' } });
    expect(ladderProblems(part, LADDER, false).join(' ')).toMatch(/a part declares no stages/);
  });
});

describe('project_config.liveExternals', () => {
  it('lists the path externals and no other', () => {
    const c = config({
      externals: {
        sibling: { source: '../sibling' },
        hosted: { source: 'hosted:thing' },
        remote: { source: 'https://example.com/x.git#' + 'a'.repeat(40) },
      },
    });
    expect(liveExternals(c)).toEqual(['sibling']);
    expect(liveExternals(config())).toEqual([]);
  });
});

describe('inputs_lock.releaseDigest', () => {
  const lock: InputsLock = InputsLockSchema.parse({
    externals: { a: { project: 'a', snapshot: '.wai/externals/a.yaml', digest: 'sha256:1', used: { n: { m: 'x' } }, commit: 'c1', role: 'external' } },
    packs: { p: { declared: '1', resolved: '1.0.0', source: 'installed', digest: 'd' } },
  });
  it('is sha256 hex, and the same for the same inputs whatever the key order', () => {
    const d = releaseDigest(lock);
    expect(d).toMatch(/^[0-9a-f]{64}$/);
    expect(releaseDigest({ packs: lock.packs, externals: lock.externals })).toBe(d);
  });
  it('leaves provenance out: a moved commit or pack source changes nothing', () => {
    const moved = structuredClone(lock);
    moved.externals.a.commit = 'c2';
    (moved.externals.a as Record<string, unknown>).stage = 'prod';
    (moved.externals.a as Record<string, unknown>).version = 7;
    moved.packs.p.source = 'https://elsewhere';
    expect(releaseDigest(moved)).toBe(releaseDigest(lock));
  });
  it('moves with a changed snapshot digest or use, and an empty lock has a digest of its own', () => {
    const repinned = structuredClone(lock);
    repinned.externals.a.digest = 'sha256:2';
    expect(releaseDigest(repinned)).not.toBe(releaseDigest(lock));
    const used = structuredClone(lock);
    used.externals.a.used = { n: { m: 'y' } };
    expect(releaseDigest(used)).not.toBe(releaseDigest(lock));
    expect(releaseDigest({ externals: {}, packs: {} })).not.toBe(releaseDigest(lock));
  });
});

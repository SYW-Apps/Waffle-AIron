import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { invalidateSpecCache, reviseProject } from '../../src/core/specs.js';
import { captureApprovedSpecs } from '../../src/core/approval.js';
import { designDigestsOf } from '../../src/core/index.js';
import { computeApprovalId } from '../../src/core/validation.js';
import { policyPartsOf } from '../../src/core/spec-validator.js';
import { heldBy, releaseKey, type LockRecord } from '../../src/core/lockfile.js';
import { releaseKeyId } from '../../src/models/stages.js';
import { releaseDigest } from '../../src/models/specs.js';
import { addStagePlacement, removeStagePlacement, runWithProjectBinding, runWithProjectRoot } from '../../src/utils/fs.js';

// ---------------------------------------------------------------------------
// approval_comparison.digestsOf (and approval_portal.designDigestsOf),
// spec_validator.policyPartsOf, lock_record.releaseKey / heldBy and
// core_orchestrator.reviseProject's ladder rules.
// ---------------------------------------------------------------------------

let dir: string;
afterEach(() => {
  invalidateSpecCache();
  vi.restoreAllMocks();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* windows file locks */ }
});

const STAMP = "createdAt: '2026-07-03T10:00:00Z'\nupdatedAt: '2026-07-03T10:00:00Z'";

/** A small project on disk; every file as written, by project-relative path. */
function project(extraConfig: Record<string, unknown> = {}): Record<string, string> {
  invalidateSpecCache();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-stage-arith-'));
  const files: Record<string, string> = {
    '.wai/specs/.index.yaml': `schemaVersion: 1.0.0\nname: TestSystem\nvision: testing\n${STAMP}\n`,
    '.wai/specs/subsystems/sub-a.yaml': `schemaVersion: 1.0.0\nid: sub-a\nname: SubA\ndescription: d\nparentSystem: TestSystem\n${STAMP}\n`,
    '.wai/specs/components/comp-a.yaml': `schemaVersion: 1.0.0\nid: comp-a\nname: CompA\ndescription: d\nsubsystem: sub-a\ncomponentType: Orchestrator\nowns: []\ndependsOn: []\n${STAMP}\n`,
    '.wai/project.yaml': JSON.stringify({
      schemaVersion: '1.0.0', name: 'test-project', projectType: 'backend',
      targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }], rules: {},
      createdAt: '2026-07-03T10:00:00Z', updatedAt: '2026-07-03T10:00:00Z', ...extraConfig,
    }),
  };
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  return files;
}

describe('approval_comparison.digestsOf / approval_portal.designDigestsOf', () => {
  it('digests the texts exactly as the lock records the files on disk', () => {
    const files = project();
    const specs = Object.fromEntries(Object.entries(files).filter(([k]) => k.startsWith('.wai/specs/')));
    const recorded = captureApprovedSpecs(dir);
    expect(Object.keys(recorded).sort()).toEqual(Object.keys(specs).sort());
    expect(designDigestsOf(specs)).toEqual(recorded);
  });

  it('leaves out a text that does not parse, and is not moved by line endings or key order', () => {
    const files = project();
    const comp = files['.wai/specs/components/comp-a.yaml'];
    const digests = designDigestsOf({
      '.wai/specs/components/comp-a.yaml': comp.replace(/\n/g, '\r\n'),
      '.wai/specs/components/broken.yaml': 'id: [unclosed',
    });
    expect(Object.keys(digests)).toEqual(['.wai/specs/components/comp-a.yaml']);
    expect(digests['.wai/specs/components/comp-a.yaml']).toBe(designDigestsOf({ '.wai/specs/components/comp-a.yaml': comp })['.wai/specs/components/comp-a.yaml']);
  });
});

describe('spec_validator.policyPartsOf', () => {
  it('answers the parts the approval identity records, every one but design', () => {
    const files = project({ composition: { requirePolicies: [] }, stages: [{ name: 'dev', branch: 'dev' }, { name: 'prod', branch: 'main' }] });
    const { design: _design, ...recorded } = computeApprovalId().parts!;
    const parts = policyPartsOf({ '.wai/project.yaml': files['.wai/project.yaml'] });
    expect(parts).toEqual(recorded);
    expect(Object.keys(parts)).toEqual(expect.arrayContaining(['rules', 'composition', 'selections']));
  });

  it('is not moved by the ladder, and answers nothing for a project.yaml the schema refuses', () => {
    const files = project();
    const base = policyPartsOf({ '.wai/project.yaml': files['.wai/project.yaml'] });
    const withLadder = JSON.stringify({ ...JSON.parse(files['.wai/project.yaml']), stages: [{ name: 'dev', branch: 'dev' }] });
    expect(policyPartsOf({ '.wai/project.yaml': withLadder })).toEqual(base);
    expect(policyPartsOf({ '.wai/project.yaml': '{"name": 3}' })).toEqual({});
    expect(policyPartsOf({})).toEqual({});
  });

  it('moves the rules part with the project type', () => {
    const files = project();
    const other = JSON.stringify({ ...JSON.parse(files['.wai/project.yaml']), projectType: 'frontend-reactive' });
    const a = policyPartsOf({ '.wai/project.yaml': files['.wai/project.yaml'] });
    const b = policyPartsOf({ '.wai/project.yaml': other });
    expect(b.rules).not.toBe(a.rules);
    expect(b.composition).toBe(a.composition);
  });
});

const record = (specs: Record<string, string>, parts: Record<string, string>, source = 'git'): LockRecord => ({
  stateId: { algorithm: 'sha256+design+policy', digest: 'abc' },
  lockedAt: 't', lockedBy: { id: 'me', source: source as 'git' }, validatorVersion: '1',
  validationResult: { valid: true, errors: 0, warnings: 0 }, status: 'ready', specs, format: 4, parts,
});

describe('lock_record.releaseKey', () => {
  it('is the stateId as one string and the inputs digest, the empty lock when there are none', () => {
    const key = releaseKey(record({}, {}));
    expect(key).toEqual({ stateId: 'sha256+design+policy:abc', inputs: releaseDigest({ externals: {}, packs: {} }) });
    const inputs = { externals: {}, packs: { p: { digest: 'd' } } };
    expect(releaseKey(record({}, {}), inputs).inputs).toBe(releaseDigest(inputs));
    expect(releaseKeyId(key)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('lock_record.heldBy', () => {
  const rec = record({ 'a.yaml': 'da', 'b.yaml': 'db' }, { design: 'x', rules: 'r', composition: 'c' });

  it('holds when every digest and policy part matches', () => {
    const v = heldBy(rec, 'c1', { 'a.yaml': 'da' }, new Set(['b.yaml']), { rules: 'r' }, new Set(['composition']));
    expect(v).toMatchObject({ holds: true, commit: 'c1', ratified: true, allowed: [], problems: [] });
    expect(v.key).toEqual(releaseKey(rec));
  });

  it('names a spec changed, gone or added, and a policy part moved', () => {
    const v = heldBy(rec, 'c1', { 'a.yaml': 'other', 'new.yaml': 'n' }, new Set(), { rules: 'moved' }, new Set());
    expect(v.holds).toBe(false);
    expect(v.problems).toEqual(expect.arrayContaining([
      expect.stringContaining('a.yaml changed'),
      expect.stringContaining('b.yaml is gone'),
      expect.stringContaining('new.yaml was added'),
      expect.stringContaining('rules moved'),
      expect.stringContaining('composition cannot be read'),
    ]));
  });

  it('holds under the digest-drift allowance when the bytes or parsed fields are unchanged, and names it', () => {
    const v = heldBy(rec, 'c1', { 'a.yaml': 'newer-build-digest' }, new Set(['a.yaml', 'b.yaml']), { rules: 'newer' }, new Set(['rules', 'composition']));
    expect(v.holds).toBe(true);
    expect(v.allowed.sort()).toEqual(['a.yaml', 'rules']);
  });

  it('reports an agent lock as unratified', () => {
    expect(heldBy(record({}, {}, 'agent'), 'c', {}, new Set(), {}, new Set()).ratified).toBe(false);
  });
});

describe('core_orchestrator.reviseProject — the stage ladder', () => {
  const ladder = [{ name: 'dev', branch: 'dev' }, { name: 'staging', branch: 'staging' }, { name: 'prod', branch: 'main' }];
  const run = <T>(f: () => T): T => runWithProjectRoot(dir, f);
  const stored = (): Record<string, unknown> => yaml.load(fs.readFileSync(path.join(dir, '.wai', 'project.yaml'), 'utf8')) as Record<string, unknown>;

  it('writes a valid ladder, moves no part of the approval, and notes nothing removed', () => {
    project();
    const r = run(() => reviseProject({ stages: ladder }, false));
    expect(r).toMatchObject({ wrote: true, approvalMoves: [], stageNotes: [] });
    expect(stored().stages).toEqual(ladder);
  });

  it('dry run writes nothing', () => {
    project();
    const r = run(() => reviseProject({ stages: ladder }, true));
    expect(r.wrote).toBe(false);
    expect(stored().stages).toBeUndefined();
  });

  it('refuses a bad ladder whole, naming each problem and writing nothing', () => {
    project({ stages: ladder });
    expect(() => run(() => reviseProject({ stages: [ladder[1], ladder[0]] }, false))).toThrow(/first stage is "staging"/);
    expect(stored().stages).toEqual(ladder);
  });

  it('requires a branch for every stage in a git checkout only', () => {
    project();
    const bare = [{ name: 'dev' }, { name: 'prod' }];
    expect(run(() => reviseProject({ stages: bare }, true)).wrote).toBe(false);
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/dev\n');
    expect(() => run(() => reviseProject({ stages: bare }, false))).toThrow(/"dev" names no branch/);
  });

  it('on a hosting server\'s record (a stage folder bound) refuses a stage naming a branch, and needs none even in git', () => {
    project();
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/dev\n');
    const hosted = <T>(f: () => T): T => {
      const placement = addStagePlacement(() => path.join(dir, '..', 'stages-x'));
      try {
        return runWithProjectBinding(dir, { topRoot: dir, parentReach: true }, f);
      } finally {
        removeStagePlacement(placement);
      }
    };
    expect(hosted(() => reviseProject({ stages: [{ name: 'dev' }, { name: 'prod' }] }, true)).wrote).toBe(false);
    expect(() => hosted(() => reviseProject({ stages: ladder }, false))).toThrow(/"staging" names the branch "staging": a hosted project's stages live in its stage store/);
    expect(stored().stages).toBeUndefined();
  });

  it('notes each stage a change removes, and an empty ladder removes the key', () => {
    project({ stages: ladder });
    const r = run(() => reviseProject({ stages: [ladder[0], ladder[2]] }, false));
    expect(r.stageNotes).toHaveLength(1);
    expect(r.stageNotes![0]).toMatch(/"staging" is removed.*held by no stage.*no consumer pinning it was looked for/);
    const cleared = run(() => reviseProject({ stages: [] }, false));
    expect(cleared.stageNotes).toHaveLength(1);
    expect(stored().stages).toBeUndefined();
  });

  it('leaves a change that states no ladder to the Repository', () => {
    project();
    const r = run(() => reviseProject({ description: 'd' }, false));
    expect(r.stageNotes).toBeUndefined();
    expect(r.wrote).toBe(true);
  });
});

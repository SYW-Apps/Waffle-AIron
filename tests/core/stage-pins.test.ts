import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { setProjectRoot, runWithProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { getExternalsStatus, pinExternals, stageConsumers } from '../../src/core/surfaces.js';
import { declareExternal, updateExternalUse } from '../../src/core/surface-portal.js';
import { projectOwnSurface } from '../../src/core/surface-projector.js';
import { bindStaged, stagedSources } from '../../src/core/external-producers.js';
import * as gitSource from '../../src/core/adapters/git-source.js';
import { stageStore } from '../../src/core/stage-store.js';
import { externalsRepository } from '../../src/core/externals.js';
import { contentDigest, declaredExternals, liveExternals, narrowTo, SURFACE_AUDIENCES, type ProducerStageVersion, type SurfaceSnapshot } from '../../src/models/index.js';
import { buildPathExternalPair, type PathExternalPair } from '../helpers/reference-family.js';
import { approveAt, bareFrom, component, contract, git, isolateGlobals, projectYaml, specs, subsystem, system, tempDir, type } from '../helpers/stage8-family.js';

// ---------------------------------------------------------------------------
// Consumers pin a producer's stage (stages-and-versioning §4): a staged
// external is pinned from the version its stage holds, handed in by the stage
// gate, whatever its source — a path producer with a stage is never read live;
// drift compares versions; a stage beside a git ref is refused (a hosted
// source's stage is read from its hosted stage store); a promotion's impact judges each consumer pinning the stage; and a
// git-less version's snapshot narrows to any audience exactly as a live
// projection would. Real temp directories, nothing mocked.
// ---------------------------------------------------------------------------

const COMMIT = '0123456789abcdef0123456789abcdef01234567';

const cleanups: (() => void)[] = [];
afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  for (const c of cleanups.splice(0)) {
    try { c(); } catch { /* windows file locks */ }
  }
});

function bind(dir: string): void {
  setProjectRoot(dir);
  invalidateSpecCache();
}

/** The path pair with billing pinning ledger at stage `stage`. */
function stagedPair(stage = 'prod'): PathExternalPair {
  const p = buildPathExternalPair();
  cleanups.push(() => p.cleanup());
  p.setBillingConfig(['id: billing', 'name: Billing', 'externals:', '  ledger:', '    source: ../ledger', `    stage: ${stage}`]);
  return p;
}

/** Ledger's design projected at project audience: what a git-less stage version records. */
function ledgerSurface(p: PathExternalPair): SurfaceSnapshot {
  const snapshot = runWithProjectRoot(p.ledger, () => {
    invalidateSpecCache();
    return projectOwnSurface('project');
  });
  invalidateSpecCache();
  return snapshot;
}

function gitless(p: PathExternalPair, number: number, extra: Partial<ProducerStageVersion> = {}): ProducerStageVersion {
  return { alias: 'ledger', stage: 'prod', number, surface: ledgerSurface(p), ...extra };
}

/** Strip what a projection stamps per run, and order the closure, so two projections compare by content. */
function comparable(s: SurfaceSnapshot): unknown {
  const { generatedAt: _g, audience: _a, stateId: _s, ...rest } = s;
  return { ...rest, types: [...rest.types].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) };
}

describe('surface_snapshot.narrowTo equals a live projection at every audience (§4.2)', () => {
  it('drops narrower entries and exported types, and the types only they reached', () => {
    const c: (() => void)[] = [];
    cleanups.push(() => { for (const f of c) f(); });
    const dir = tempDir(c, 'wairon-narrow-');
    projectYaml(dir, { id: 'atlas', name: 'Atlas' });
    system(dir, 'Atlas', [
      { from: 'maps', component: 'public-api', audience: 'external' },
      { from: 'maps', component: 'partner-api', audience: 'partner' },
      { from: 'maps', component: 'team-api', audience: 'department' },
      { from: 'maps', component: 'internal-api', audience: 'project' },
      { from: 'maps', typeDef: 'shared_ref', audience: 'instance' },
      { from: 'maps', typeDef: 'secret_note', audience: 'project' },
    ]);
    subsystem(dir, 'Atlas', 'maps', { publicInterfaces: [
      { details: 'public', component: 'public-api' }, { details: 'partner', component: 'partner-api' },
      { details: 'team', component: 'team-api' }, { details: 'internal', component: 'internal-api' },
      { details: 'a ref', typeDef: 'shared_ref' }, { details: 'a note', typeDef: 'secret_note' },
    ] });
    const method = (name: string, param: string, returns: string) => ({
      name, description: name, signature: `${name}(x: ${param}): ${returns}`, returns, params: [{ name: 'x', type: param, description: 'x' }],
    });
    for (const [id, m] of [
      ['public-api', method('get', 'string', 'shared_ref')],
      ['partner-api', method('trade', 'trade_order', 'void')],
      ['team-api', method('load', 'team_query', 'team_result')],
      ['internal-api', method('sync', 'internal_cmd', 'void')],
    ] as const) {
      component(dir, 'maps', id, 'Portal');
      contract(dir, 'maps', id, [m]);
    }
    type(specs(dir, 'maps', 'types', 'shared_ref.yaml'), 'shared_ref', [{ name: 'id', type: 'string' }]);
    type(specs(dir, 'maps', 'types', 'trade_order.yaml'), 'trade_order', [{ name: 'ref', type: 'shared_ref' }]);
    type(specs(dir, 'maps', 'types', 'team_query.yaml'), 'team_query', [{ name: 'q', type: 'string' }]);
    type(specs(dir, 'maps', 'types', 'team_result.yaml'), 'team_result', [{ name: 'ref', type: 'shared_ref' }, { name: 'note', type: 'secret_note' }]);
    type(specs(dir, 'maps', 'types', 'internal_cmd.yaml'), 'internal_cmd', [{ name: 'n', type: 'int' }]);
    type(specs(dir, 'maps', 'types', 'secret_note.yaml'), 'secret_note', [{ name: 't', type: 'string' }]);

    bind(dir);
    const whole = projectOwnSurface('project');
    expect(whole.interfaces.map((e) => e.id).sort()).toEqual(['internal-api', 'partner-api', 'public-api', 'team-api']);
    for (const audience of SURFACE_AUDIENCES) {
      const live = projectOwnSurface(audience);
      const narrowed = narrowTo(whole, audience);
      expect(comparable(narrowed), audience).toEqual(comparable(live));
      expect(contentDigest(narrowed), audience).toBe(contentDigest(live));
    }
    // At external only the public api and the type it reaches remain.
    const outside = narrowTo(whole, 'external');
    expect(outside.interfaces.map((e) => e.id)).toEqual(['public-api']);
    expect(outside.types.map((t) => t.id)).toEqual(['shared_ref']);
    expect(outside.exportedTypes).toBeUndefined();
    expect(outside.audience).toBe('external');
    // A snapshot holding nothing narrower is answered unchanged.
    expect(narrowTo(outside, 'partner')).toBe(outside);
  });
});

describe('declared_external.stage — dev reads as none; a stage beside a git ref is refused', () => {
  it('reads the stage, dev as none, refuses it beside a ref and keeps it on a hosted source', () => {
    const read = declaredExternals({ externals: {
      a: { source: '../a', stage: 'prod' },
      b: { source: '../b', stage: 'dev' },
      c: { source: { git: 'https://example.invalid/c.git', ref: 'main' }, stage: 'prod' },
      d: { source: `https://example.invalid/d.git#${COMMIT}`, stage: 'staging' },
      e: { source: 'hosted:e', stage: 'prod' },
      f: { source: 'https://example.invalid/f.git', stage: 'prod' },
    } });
    const by = Object.fromEntries(read.map((e) => [e.alias, e]));
    expect(by.a).toMatchObject({ stage: 'prod' });
    expect(by.a.problem).toBeUndefined();
    expect(by.b.stage).toBeUndefined();
    expect(by.c.problem).toContain('the stage names the branch');
    expect(by.d.problem).toContain('the stage names the branch');
    // A hosted source's stage is read from the producer's hosted stage store (2c.1): no problem.
    expect(by.e).toMatchObject({ stage: 'prod' });
    expect(by.e.problem).toBeUndefined();
    expect(by.f).toMatchObject({ stage: 'prod' });
    expect(by.f.problem).toBeUndefined();
    // A staged path external no longer reads dev live.
    expect(liveExternals({ externals: { a: { source: '../a', stage: 'prod' }, b: { source: '../b', stage: 'dev' } } })).toEqual(['b']);
  });

  it('declare refuses a stage beside a ref, writing nothing, and never refuses a hosted source for its stage', () => {
    const p = buildPathExternalPair();
    cleanups.push(() => p.cleanup());
    p.setBillingConfig(['id: billing', 'name: Billing']);
    bind(p.billing);
    const ref = declareExternal({ alias: 'ledger', source: `https://example.invalid/ledger.git#${COMMIT}`, stage: 'prod' });
    expect(ref.written).toBe(false);
    expect(ref.refusal).toContain('the stage names the branch');
    const hosted = declareExternal({ alias: 'ledger', source: 'hosted:ledger', stage: 'prod' });
    expect(hosted.refusal ?? '').not.toContain('stage');
  });

  it('declare writes a staged path external without pinning it; update moves it back to dev and pins nothing live', () => {
    const p = buildPathExternalPair();
    cleanups.push(() => p.cleanup());
    p.setBillingConfig(['id: billing', 'name: Billing']);
    bind(p.billing);
    const added = declareExternal({ alias: 'ledger', source: '../ledger', stage: 'prod' });
    expect(added.written).toBe(true);
    expect(added.declaration).toMatchObject({ source: { path: '../ledger' }, stage: 'prod' });
    expect(added.pin).toBeUndefined();
    const onDisk = yaml.load(fs.readFileSync(path.join(p.billing, '.wai', 'project.yaml'), 'utf8')) as { externals: Record<string, { stage?: string }> };
    expect(onDisk.externals.ledger.stage).toBe('prod');
    bind(p.billing);
    const moved = updateExternalUse({ alias: 'ledger', stage: 'dev' });
    expect(moved.written).toBe(true);
    const after = yaml.load(fs.readFileSync(path.join(p.billing, '.wai', 'project.yaml'), 'utf8')) as { externals: Record<string, { stage?: string }> };
    expect(after.externals.ledger.stage).toBeUndefined();
  });

  it('update never refuses a stage on a hosted external for its source', () => {
    const p = buildPathExternalPair();
    cleanups.push(() => p.cleanup());
    p.setBillingConfig(['id: billing', 'name: Billing', 'externals:', '  ledger:', '    source: hosted:ledger']);
    bind(p.billing);
    const change = updateExternalUse({ alias: 'ledger', stage: 'prod' });
    expect(change.refusal ?? '').not.toContain('hosted source');
  });
});

describe('a staged path producer without git: pinned from its stage version, never read live', () => {
  it('pins from a git-less version, recording the stage and the version', () => {
    const p = stagedPair();
    const versions = [gitless(p, 3)];
    bind(p.billing);
    const [pin] = pinExternals(undefined, versions);
    expect(pin).toMatchObject({ alias: 'ledger', outcome: 'pinned' });
    bind(p.billing);
    const entry = externalsRepository.readLock()?.externals.ledger;
    expect(entry).toMatchObject({ stage: 'prod', version: 3 });
    expect(entry?.commit).toBeUndefined();
    expect(entry?.used['ledger-portal']).toHaveProperty('post');
  });

  it('refuses a pin with no version handed in, and names an unknown stage', () => {
    const p = stagedPair();
    bind(p.billing);
    const [none] = pinExternals();
    expect(none.outcome).toBe('unresolved');
    expect(none.detail).toContain('wairon externals pin ledger');
    bind(p.billing);
    const [unknown] = pinExternals(undefined, [{ alias: 'ledger', stage: 'prod', unknownStage: true, problem: 'ledger has no stage "prod" (its stages: dev)' }]);
    expect(unknown.outcome).toBe('unresolved');
    expect(unknown.detail).toMatch(/^EXTERNAL_STAGE_UNKNOWN: /);
    bind(p.billing);
    expect(externalsRepository.readLock()?.externals.ledger).toBeUndefined();
  });

  it('a change to the live producer moves nothing; a new version is drift by version, with the override reason', () => {
    const p = stagedPair();
    const v3 = gitless(p, 3);
    bind(p.billing);
    pinExternals(undefined, [v3]);
    // The producer's dev design breaks the used method; the stage still holds v3.
    p.setLedgerContract({ postName: 'record' });
    bind(p.billing);
    const [same] = getExternalsStatus(true, [v3]);
    expect(same).toMatchObject({ stage: 'prod', pinnedVersion: 'v3', liveVersion: 'v3', drifted: false, stale: false, reachable: true });
    expect(same.uses.every((u) => u.state === 'unchanged')).toBe(true);
    // Without a version handed in, the staged producer is unavailable — never read live.
    bind(p.billing);
    const [unresolved] = getExternalsStatus(true);
    expect(unresolved.reachable).toBe(false);
    expect(unresolved.uses.every((u) => u.state === 'unavailable')).toBe(true);
    // v4 released the break: drifted by version, the removal named, the override carried.
    const v4 = gitless(p, 4, { overrideReason: 'billing moves next sprint' });
    bind(p.billing);
    const [moved] = getExternalsStatus(true, [v4]);
    expect(moved).toMatchObject({ pinnedVersion: 'v3', liveVersion: 'v4', drifted: true, stale: true, overrideReason: 'billing moves next sprint' });
    expect(moved.uses).toEqual([expect.objectContaining({ publicName: 'ledger-portal', member: 'post', state: 'removed' })]);
  });

  it('stagedSources answers a git-less path producer with its ladder and its stage record', () => {
    const p = stagedPair();
    const surface = ledgerSurface(p);
    runWithProjectRoot(p.ledger, () => stageStore.writeRecord({
      stage: 'prod', entries: [],
      holds: { number: 2, stage: 'prod', key: { stateId: 'sha256:x', inputs: 'y' }, from: 'dev', promotedAt: '2026-12-19T00:00:00.000Z', promotedBy: 'tester', surface, surfaceDigest: contentDigest(surface) },
    }));
    bind(p.billing);
    const [source] = stagedSources(true);
    expect(source).toMatchObject({ alias: 'ledger', stage: 'prod', ladder: [{ name: 'dev' }] });
    expect(source.record?.holds.number).toBe(2);
    expect(source.repository).toBeUndefined();
  });
});

describe('a staged path producer with git: pinned from its version commit', () => {
  it('pins the version commit, and reads it there whatever the work tree holds now', () => {
    const p = stagedPair();
    const c: (() => void)[] = [];
    const restore = isolateGlobals(c);
    cleanups.push(() => { restore(); for (const f of c) { try { f(); } catch { /* locks */ } } });
    approveAt(p.ledger);
    git(p.ledger, 'init', '-q');
    git(p.ledger, 'add', '-A');
    git(p.ledger, 'commit', '-q', '-m', 'ledger v1');
    const commit = git(p.ledger, 'rev-parse', 'HEAD');
    const version: ProducerStageVersion = { alias: 'ledger', stage: 'prod', branch: 'main', commit, repository: p.ledger, dir: '' };
    bind(p.billing);
    const [pin] = pinExternals(undefined, [version]);
    expect(pin).toMatchObject({ outcome: 'pinned' });
    bind(p.billing);
    expect(externalsRepository.readLock()?.externals.ledger).toMatchObject({ stage: 'prod', commit });
    // The sibling's work tree moves on, uncommitted: the stage version is what is read.
    p.setLedgerContract({ postName: 'record' });
    bind(p.billing);
    const [status] = getExternalsStatus(true, [version]);
    expect(status).toMatchObject({ pinnedVersion: commit, liveVersion: commit, drifted: false, stale: false });
    // stagedSources finds the sibling's own repository.
    bind(p.billing);
    expect(stagedSources(true)[0]).toMatchObject({ repository: p.ledger, mirror: false, dir: '' });
  });

  it('bindStaged materializes the version commit, or answers the version\'s problem without reading live', () => {
    const p = stagedPair();
    const c: (() => void)[] = [];
    const restore = isolateGlobals(c);
    cleanups.push(() => { restore(); for (const f of c) { try { f(); } catch { /* locks */ } } });
    const repo = bareFrom(c, p.ledger, 'ledger', { approved: true });
    const external = { alias: 'ledger', project: 'ledger', sourceKind: 'path' as const, directory: p.ledger, audience: 'instance', role: 'external' as const, stage: 'prod' };
    const bound = bindStaged(external, [{ alias: 'ledger', stage: 'prod', commit: repo.commit, repository: repo.bare, dir: '' }]);
    expect(bound.commit).toBe(repo.commit);
    expect(bound.directory).toBeDefined();
    expect(bound.directory).not.toBe(p.ledger);
    expect(fs.existsSync(path.join(bound.directory!, '.wai', 'project.yaml'))).toBe(true);
    const missing = bindStaged(external, []);
    expect(missing.directory).toBeUndefined();
    expect(missing.problem).toContain('wairon externals pin ledger');
    const problem = bindStaged(external, [{ alias: 'ledger', stage: 'prod', problem: 'the stage holds no version yet' }]);
    expect(problem).toMatchObject({ problem: 'the stage holds no version yet' });
    expect(problem.directory).toBeUndefined();
  });
});

describe('stageConsumers — the consumers pinning a stage, judged against what a promotion releases (§4.3)', () => {
  function pinnedConsumer(): { p: PathExternalPair; v3: ProducerStageVersion } {
    const p = stagedPair();
    const v3 = gitless(p, 3);
    bind(p.billing);
    pinExternals(undefined, [v3]);
    return { p, v3 };
  }

  it('finds the consumer and judges a release that keeps its uses as fitting', () => {
    const { p, v3 } = pinnedConsumer();
    bind(p.ledger);
    const impact = stageConsumers('prod', [p.root], undefined, v3.surface);
    expect(impact).toEqual([expect.objectContaining({ project: 'billing', alias: 'ledger', broken: [] })]);
    // No consumer pins another stage.
    bind(p.ledger);
    expect(stageConsumers('staging', [p.root], undefined, v3.surface)).toEqual([]);
  });

  it('names a removed use, and a changed one', () => {
    const { p } = pinnedConsumer();
    p.setLedgerContract({ postName: 'record' });
    const removed = ledgerSurface(p);
    bind(p.ledger);
    expect(stageConsumers('prod', [p.root], undefined, removed)[0].broken).toEqual(['ledger-portal.post removed']);
    p.setLedgerContract({ amountType: 'string' });
    const changed = ledgerSurface(p);
    bind(p.ledger);
    const [judged] = stageConsumers('prod', [p.root], undefined, changed);
    expect(judged.broken).toHaveLength(1);
    expect(judged.broken[0]).toMatch(/^ledger-portal\.post changed/);
  });

  it('names a lower stage at which the consumer already pins the released version', () => {
    const p = buildPathExternalPair();
    cleanups.push(() => p.cleanup());
    p.setBillingConfig(['id: billing', 'name: Billing', 'externals:',
      '  ledger:', '    source: ../ledger', '    stage: prod',
      '  ledger-next:', '    project: ledger', '    source: ../ledger', '    stage: staging']);
    const v3 = gitless(p, 3);
    bind(p.billing);
    pinExternals(undefined, [v3, { ...v3, alias: 'ledger-next', stage: 'staging' }]);
    bind(p.ledger);
    const impact = stageConsumers('prod', [p.root], undefined, v3.surface);
    expect(impact).toEqual([expect.objectContaining({ alias: 'ledger', broken: [], alsoPinsAt: 'staging' })]);
  });

  it('projects the released design from a folder (with git, the promoted commit)', () => {
    const { p } = pinnedConsumer();
    const c: (() => void)[] = [];
    cleanups.push(() => { for (const f of c) { try { f(); } catch { /* locks */ } } });
    const released = path.join(tempDir(c, 'wairon-released-'), 'ledger');
    fs.cpSync(p.ledger, released, { recursive: true });
    p.setLedgerContract({ postName: 'record' });
    // The released folder still holds post; the bound work tree does not matter.
    bind(p.ledger);
    expect(stageConsumers('prod', [p.root], released)[0].broken).toEqual([]);
  });
});

describe('git_source_adapter.mirror', () => {
  it('holds none until fetched, clones a full mirror, and follows the remote\'s branches', () => {
    const c: (() => void)[] = [];
    const restore = isolateGlobals(c);
    cleanups.push(() => { restore(); for (const f of c) { try { f(); } catch { /* locks */ } } });
    const work = tempDir(c, 'wairon-mirror-work-');
    fs.writeFileSync(path.join(work, 'a.txt'), 'a');
    const repo = bareFrom(c, work, 'producer');
    expect(gitSource.mirror(repo.url, false)).toBeNull();
    const folder = gitSource.mirror(repo.url, true)!;
    expect(fs.existsSync(path.join(folder, 'HEAD'))).toBe(true);
    expect(gitSource.mirror(repo.url, false)).toBe(folder);
    // A branch the remote gains reaches the mirror on the next fetch.
    git(work, 'checkout', '-q', '-b', 'staging');
    fs.writeFileSync(path.join(work, 'b.txt'), 'b');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'staging');
    git(work, 'push', '-q', repo.bare, 'staging');
    expect(git(folder, 'branch', '--list', 'staging')).toBe('');
    gitSource.mirror(repo.url, true);
    expect(git(folder, 'rev-parse', 'refs/heads/staging')).toBe(git(work, 'rev-parse', 'HEAD'));
  });

  it('throws SourceUnavailable for an unreachable remote, leaving no folder', () => {
    const c: (() => void)[] = [];
    const restore = isolateGlobals(c);
    cleanups.push(() => { restore(); for (const f of c) { try { f(); } catch { /* locks */ } } });
    const url = `file:///${path.join(tempDir(c, 'wairon-gone-'), 'none.git').replace(/\\/g, '/').replace(/^\//, '')}`;
    expect(() => gitSource.mirror(url, true)).toThrow(gitSource.SourceUnavailable);
    expect(gitSource.mirror(url, false)).toBeNull();
    expect(fs.existsSync(gitSource.cacheEntryOf(url, 'mirror.git'))).toBe(false);
  });

  it('fetch finds a commit a local repository reaches only through a remote-tracking branch', () => {
    const c: (() => void)[] = [];
    const restore = isolateGlobals(c);
    cleanups.push(() => { restore(); for (const f of c) { try { f(); } catch { /* locks */ } } });
    const origin = tempDir(c, 'wairon-origin-');
    fs.writeFileSync(path.join(origin, 'a.txt'), 'a');
    git(origin, 'init', '-q');
    git(origin, 'add', '-A');
    git(origin, 'commit', '-q', '-m', 'one');
    const sibling = path.join(tempDir(c, 'wairon-sibling-'), 'sibling');
    git(path.dirname(sibling), 'clone', '-q', origin, sibling);
    git(origin, 'checkout', '-q', '-b', 'prod');
    fs.writeFileSync(path.join(origin, 'b.txt'), 'b');
    git(origin, 'add', '-A');
    git(origin, 'commit', '-q', '-m', 'two');
    const commit = git(origin, 'rev-parse', 'HEAD');
    git(sibling, 'fetch', '-q', 'origin');
    // The sibling holds the commit only as origin/prod.
    expect(git(sibling, 'branch', '--list', 'prod')).toBe('');
    const entry = gitSource.fetch(sibling, commit);
    expect(fs.readFileSync(path.join(entry, 'b.txt'), 'utf8')).toBe('b');
  });
});

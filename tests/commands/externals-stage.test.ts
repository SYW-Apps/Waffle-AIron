import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { setProjectRoot, runWithProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { projectOwnSurface } from '../../src/core/surface-projector.js';
import { stageStore } from '../../src/core/stage-store.js';
import { contentDigest, type StageRecord } from '../../src/models/index.js';
import { runExternals } from '../../src/commands/externals.js';
import { listConsumers } from '../../src/core/surfaces.js';
import { buildPathExternalPair, type PathExternalPair } from '../helpers/reference-family.js';

// ---------------------------------------------------------------------------
// `wairon externals add --stage`, `pin`, `status` and `list` over a real
// git-less pair: billing consumes ledger, whose stage store holds the version
// the stage answers. Nothing on the path under test is mocked; only the
// output is captured.
// ---------------------------------------------------------------------------

let pair: PathExternalPair;
let out: string[];

beforeEach(() => {
  pair = buildPathExternalPair();
  pair.setBillingConfig(['id: billing', 'name: Billing']);
  // The producer's ladder: without git a stage needs no branch.
  const ledgerConfig = path.join(pair.ledger, '.wai', 'project.yaml');
  fs.appendFileSync(ledgerConfig, ['', 'stages:', '  - name: dev', '  - name: staging', '  - name: prod', ''].join('\n'));
  out = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { out.push(args.map(String).join(' ')); });
  }
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => { out.push(String(chunk)); return true; }) as never);
  setProjectRoot(pair.billing);
  invalidateSpecCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
  setProjectRoot(null);
  invalidateSpecCache();
  try { pair.cleanup(); } catch { /* windows locks */ }
});

const text = (): string => out.join('\n').replace(/\u001b\[[0-9;]*m/g, '');

/** Ledger's stage store: the version `number` the stage (`prod` by default) holds, its surface optionally reshaped. */
function release(number: number, stage = 'prod', reshape: (surface: ReturnType<typeof projectOwnSurface>) => ReturnType<typeof projectOwnSurface> = (x) => x): void {
  const surface = runWithProjectRoot(pair.ledger, () => {
    invalidateSpecCache();
    return reshape(projectOwnSurface('project'));
  });
  const record: StageRecord = {
    stage,
    holds: { number, stage, key: { stateId: `s${number}`, inputs: 'i' }, from: stage === 'prod' ? 'staging' : 'dev', promotedAt: '2026-12-19T00:00:00.000Z', promotedBy: 'robbe', surface, surfaceDigest: contentDigest(surface) },
    entries: [],
  };
  runWithProjectRoot(pair.ledger, () => stageStore.writeRecord(record));
  invalidateSpecCache();
}

const lock = (): string => fs.readFileSync(path.join(pair.billing, '.wai', 'inputs.lock.yaml'), 'utf8');

describe('wairon externals add --stage', () => {
  it('declares a staged sibling and pins it from the version its stage holds', async () => {
    release(1);
    await runExternals('add', ['ledger', '../ledger'], { stage: 'prod' });
    expect(process.exitCode).toBeUndefined();
    expect(fs.readFileSync(path.join(pair.billing, '.wai', 'project.yaml'), 'utf8')).toMatch(/stage: prod/);
    expect(lock()).toMatch(/stage: prod/);
    expect(lock()).toMatch(/version: 1/);
    expect(text()).toMatch(/ledger: stage prod at v1/);
  });

  it('declares without pinning under --no-pin', async () => {
    release(1);
    await runExternals('add', ['ledger', '../ledger'], { stage: 'prod', pin: false });
    expect(fs.existsSync(path.join(pair.billing, '.wai', 'inputs.lock.yaml'))).toBe(false);
  });

  it('leaves it declared and unpinned, with the version\'s problem and exit 2, when the stage holds nothing yet', async () => {
    await runExternals('add', ['ledger', '../ledger'], { stage: 'prod' });
    expect(fs.readFileSync(path.join(pair.billing, '.wai', 'project.yaml'), 'utf8')).toMatch(/stage: prod/);
    expect(fs.existsSync(path.join(pair.billing, '.wai', 'inputs.lock.yaml'))).toBe(false);
    expect(text()).toMatch(/holds no version yet/);
    expect(process.exitCode).toBe(2);
  });
});

describe('external_producers.listConsumers over a staged consumer found by the search', () => {
  it('counts its usage by the public names it spells through the alias (pinnedUsage), never against the live table', async () => {
    release(1);
    await runExternals('add', ['ledger', '../ledger'], { stage: 'prod' });
    setProjectRoot(pair.ledger);
    invalidateSpecCache();
    const found = listConsumers([pair.root]);
    expect(found).toEqual([expect.objectContaining({ project: 'billing', alias: 'ledger', section: 'externals', found: 'search', names: ['ledger-portal'] })]);
    expect(found[0].uses).toEqual([expect.objectContaining({ publicName: 'ledger-portal', members: ['post'] })]);
  });
});

describe('wairon externals use --stage', () => {
  it('moves a declared external to a stage and pins it from the version that stage holds', async () => {
    await runExternals('add', ['ledger', '../ledger'], {});
    release(1);
    out.length = 0;
    process.exitCode = undefined;
    await runExternals('use', ['ledger'], { stage: 'prod' });
    expect(process.exitCode).toBeUndefined();
    expect(fs.readFileSync(path.join(pair.billing, '.wai', 'project.yaml'), 'utf8')).toMatch(/stage: prod/);
    expect(lock()).toMatch(/stage: prod/);
    expect(lock()).toMatch(/version: 1/);
    expect(text()).toMatch(/ledger pin: pinned at stage prod v1/);
    expect(text()).toMatch(/ledger: stage prod at v1/);
  });

  it('keeps the previous pin and exits 2 when the new stage holds no version yet', async () => {
    release(1);
    await runExternals('add', ['ledger', '../ledger'], { stage: 'prod' });
    const before = lock();
    out.length = 0;
    await runExternals('use', ['ledger'], { stage: 'staging' });
    expect(fs.readFileSync(path.join(pair.billing, '.wai', 'project.yaml'), 'utf8')).toMatch(/stage: staging/);
    expect(lock()).toBe(before);
    expect(text()).toMatch(/not re-taken: .*holds no version yet.*\(the previous pin stays\)/);
    expect(process.exitCode).toBe(2);
  });

  it('keeps the previous pin and exits 2 when the pin from the new stage is refused', async () => {
    release(1);
    await runExternals('add', ['ledger', '../ledger'], { stage: 'prod' });
    expect(lock()).toMatch(/post/);
    // Staging holds a version without the used verb: the pin refuses it, the previous pin stays.
    release(2, 'staging', (surface) => ({ ...surface, interfaces: surface.interfaces.map((e) => ({ ...e, methods: e.methods.filter((m) => m.name !== 'post') })) }));
    const before = lock();
    out.length = 0;
    process.exitCode = undefined;
    await runExternals('use', ['ledger'], { stage: 'staging' });
    expect(fs.readFileSync(path.join(pair.billing, '.wai', 'project.yaml'), 'utf8')).toMatch(/stage: staging/);
    expect(lock()).toBe(before);
    expect(text()).toMatch(/ledger pin: refused at stage staging v2/);
    expect(process.exitCode).toBe(2);
  });

  it('reads --stage dev (and a padded dev) as no stage: the stage dropped, nothing pinned from a stage', async () => {
    release(1);
    await runExternals('add', ['ledger', '../ledger'], { stage: 'prod' });
    out.length = 0;
    process.exitCode = undefined;
    await runExternals('use', ['ledger'], { stage: ' dev ' });
    expect(process.exitCode).toBeUndefined();
    expect(fs.readFileSync(path.join(pair.billing, '.wai', 'project.yaml'), 'utf8')).not.toMatch(/stage:/);
    expect(text()).not.toMatch(/at stage/);
  });

  it('writes nothing and pins nothing on a dry run', async () => {
    await runExternals('add', ['ledger', '../ledger'], {});
    release(1);
    const config = fs.readFileSync(path.join(pair.billing, '.wai', 'project.yaml'), 'utf8');
    await runExternals('use', ['ledger'], { stage: 'prod', dryRun: true });
    expect(fs.readFileSync(path.join(pair.billing, '.wai', 'project.yaml'), 'utf8')).toBe(config);
    expect(fs.existsSync(path.join(pair.billing, '.wai', 'inputs.lock.yaml')) ? lock() : '').not.toMatch(/stage: prod/);
  });
});

describe('wairon externals pin, status and list on a staged external', () => {
  it('prints each staged alias\'s stage and version, then the pinned and live versions, then the stage in list', async () => {
    release(1);
    await runExternals('add', ['ledger', '../ledger'], { stage: 'prod' });
    out.length = 0;
    await runExternals('pin', [], {});
    expect(text()).toMatch(/ledger: stage prod at v1/);
    out.length = 0;
    release(2);
    await runExternals('status', [], {});
    expect(text()).toMatch(/stage prod: pinned v1, live v2 \(moved\)/);
    expect(text()).toMatch(/drifted/);
    out.length = 0;
    await runExternals('pin', ['ledger'], {});
    expect(text()).toMatch(/stage prod at v2/);
    expect(lock()).toMatch(/version: 2/);
    out.length = 0;
    await runExternals('list', [], {});
    expect(text()).toMatch(/ledger → ledger: .*stage prod/);
  });

  it('prints the version\'s problem and exits 1 when the stage no longer holds a version', async () => {
    release(1);
    await runExternals('add', ['ledger', '../ledger'], { stage: 'prod' });
    fs.rmSync(path.join(pair.ledger, '.wai', 'stages'), { recursive: true, force: true });
    out.length = 0;
    await runExternals('pin', [], {});
    expect(text()).toMatch(/holds no version yet/);
    expect(process.exitCode).toBe(1);
  });
});

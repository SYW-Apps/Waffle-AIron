import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { setProjectRoot, runWithProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { projectOwnSurface } from '../../src/core/surface-projector.js';
import { stageStore } from '../../src/core/stage-store.js';
import { contentDigest, type StageRecord } from '../../src/models/index.js';
import { runExternals } from '../../src/commands/externals.js';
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

/** Ledger's stage store: the version `number` the stage `prod` holds. */
function release(number: number): void {
  const surface = runWithProjectRoot(pair.ledger, () => {
    invalidateSpecCache();
    return projectOwnSurface('project');
  });
  const record: StageRecord = {
    stage: 'prod',
    holds: { number, stage: 'prod', key: { stateId: `s${number}`, inputs: 'i' }, from: 'staging', promotedAt: '2026-12-19T00:00:00.000Z', promotedBy: 'robbe', surface, surfaceDigest: contentDigest(surface) },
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

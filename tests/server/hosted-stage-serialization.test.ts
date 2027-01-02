import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as yaml from 'js-yaml';

// The tree write lock is watched, the rest of the core adapter stays real.
const order: string[] = [];
vi.mock('../../src/server/adapters/core.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/server/adapters/core.js')>();
  return {
    ...real,
    lockTree: () => { order.push('lock'); real.lockTree(); },
    unlockTree: () => { order.push('unlock'); real.unlockTree(); },
    pruneStage: (stage: string, numbers: number[]) => {
      order.push('prune');
      if (stage === 'boom') throw new Error('the prune failed');
      return real.pruneStage(stage, numbers);
    },
  };
});
vi.mock('../../src/server/adapters/validator.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/server/adapters/validator.js')>();
  return {
    ...real,
    stagePromote: (run: Parameters<typeof real.stagePromote>[0]) => {
      order.push('promote');
      if (run.request.stage === 'boom') throw new Error('the gate failed');
      return real.stagePromote(run);
    },
  };
});

import { createProjectRecord, recordStageFolder } from '../../src/server/projects.js';
import * as hostCore from '../../src/server/adapters/core.js';
import * as hostedPromotion from '../../src/server/hosted-promotion.js';
import * as hostedLock from '../../src/server/hosted-lock.js';
import { addStagePlacement, removeStagePlacement, runWithProjectRoot, runWithProjectBinding } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import type { HostConfig } from '../../src/server/types.js';

// ---------------------------------------------------------------------------
// The hosted lock, promotion and prune each hold the bound project's tree
// write lock around their work and release it on success and on failure
// (hosted_lock.execute / hosted_promotion.promote and prune), so one project's
// lock, promotion, prune and spec writes run one at a time.
// ---------------------------------------------------------------------------

describe('hosted lock and promotion serialize on the tree write lock', () => {
  let base: string;
  let cfg: HostConfig;
  let root: string;

  beforeEach(() => {
    order.length = 0;
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-stage-serial-'));
    const dataDir = path.join(base, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    cfg = { host: '127.0.0.1', port: 0, adminHost: '127.0.0.1', adminPort: 0, dataDir, authEnabled: true };
    root = createProjectRecord(dataDir, 'demo').rootPath;
    runWithProjectRoot(root, () => hostCore.provisionProject('demo'));
    const file = path.join(root, '.wai', 'project.yaml');
    const config = yaml.load(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(file, yaml.dump({ ...config, stages: [{ name: 'dev' }, { name: 'staging' }] }));
    invalidateSpecCache();
  });

  afterEach(() => {
    invalidateSpecCache();
    try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* windows */ }
  });

  /** Run as the hosting server does: the project bound under the server's stage placement. */
  const hosted = <T>(fn: () => T): T => {
    const placement = addStagePlacement((dir) => recordStageFolder(cfg.dataDir, dir));
    try {
      return runWithProjectBinding(root, { topRoot: root, parentReach: false }, fn);
    } finally {
      removeStagePlacement(placement);
    }
  };

  it('promote takes the lock, runs the gate and releases it; a failing gate releases it and is re-raised', () => {
    const outcome = hosted(() => hostedPromotion.promote(cfg, 'demo', { request: { stage: 'staging', promotedBy: 'robbe' }, dryRun: true, requireHuman: false, search: ['/elsewhere'] }, []));
    expect(outcome.refusal).toMatch(/dev holds no approved design/);
    expect(order).toEqual(['lock', 'promote', 'unlock']);
    order.length = 0;
    expect(() => hosted(() => hostedPromotion.promote(cfg, 'demo', { request: { stage: 'boom', promotedBy: 'robbe' }, dryRun: true, requireHuman: false }, []))).toThrow('the gate failed');
    expect(order).toEqual(['lock', 'promote', 'unlock']);
  });

  it('promote with no stage placement (no hosting server) refuses before any lock is taken', () => {
    expect(() => hostedPromotion.promote(cfg, 'demo', { request: { stage: 'staging', promotedBy: 'robbe' }, dryRun: true, requireHuman: false }, [])).toThrow(/no stage placement is in force/);
    expect(order).toEqual([]);
  });

  it('prune takes the lock and releases it, on a failure too', () => {
    expect(hostedPromotion.prune(cfg, 'demo', 'staging', [3])).toEqual([]);
    expect(order).toEqual(['lock', 'prune', 'unlock']);
    order.length = 0;
    expect(() => hostedPromotion.prune(cfg, 'demo', 'boom', [1])).toThrow('the prune failed');
    expect(order).toEqual(['lock', 'prune', 'unlock']);
  });

  it('the hosted lock holds the tree write lock around certify and releases it when certify refuses', () => {
    expect(() => hostedLock.execute(cfg, 'demo', { id: 'robbe', source: 'hosted' }, 'sha256:not-this-design')).toThrow(/changed since it was approved/);
    expect(order).toEqual(['lock', 'unlock']);
    order.length = 0;
    const outcome = hostedLock.execute(cfg, 'demo', { id: 'robbe', source: 'hosted' });
    expect(outcome.record.status).toBe('ready');
    expect(order).toEqual(['lock', 'unlock']);
  });

  it('an unknown record refuses before any lock is taken', () => {
    expect(() => hostedPromotion.versions(cfg, 'ghost')).toThrow(/Unknown project "ghost"/);
    expect(order).toEqual([]);
  });
});

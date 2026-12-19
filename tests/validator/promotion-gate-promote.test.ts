import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PromotionRun } from '../../src/models/stages.js';

// promotion_gate.promote — the one gated promotion into a stage store. Its
// collaborators (the core adapter's configuration, lock record and stage
// store, the surfaces adapter's snapshot and consumers, the family
// validator's approvals) are stood in for; the real ones run in
// tests/validator/promotion-gate.sim.test.ts.

const fx = vi.hoisted(() => ({
  config: { name: 'shop', stages: [{ name: 'dev' }, { name: 'staging' }, { name: 'prod' }] } as Record<string, unknown>,
  approval: { key: '', state: 'approved', inputs: [] } as Record<string, unknown>,
  lockedBy: { source: 'git' } as { source: string },
  consumers: [] as unknown[],
}));

const mocks = vi.hoisted(() => ({
  promoteStage: vi.fn(),
  exportSurface: vi.fn(),
  stageConsumers: vi.fn(),
}));

vi.mock('../../src/core/adapters/validator-core.js', () => ({
  loadProjectConfig: () => fx.config,
  readLockRecord: () => ({ lockedBy: fx.lockedBy }),
  promoteStage: mocks.promoteStage,
  resolveChainingParent: () => null,
  stageHolding: () => null,
  restoreStage: () => undefined,
  projectFamily: () => ({ nodes: [{ namespace: '', parts: [], externals: [] }], problems: [] }),
}));
vi.mock('../../src/core/adapters/validator-surfaces.js', () => ({
  exportSurface: mocks.exportSurface,
  stageConsumers: mocks.stageConsumers,
}));
vi.mock('../../src/core/family-validation.js', () => ({
  projectApprovals: () => [fx.approval],
}));

import { PromotionGate } from '../../src/validator/promotion-gate.js';

const KEY = { stateId: 'sha256+design+policy:aaa', inputs: 'inp' };
const SNAPSHOT = { projectName: 'shop', interfaces: [], types: [] };
const version = { number: 1, stage: 'staging', key: KEY, from: 'dev', promotedAt: 'now', promotedBy: 'robbe', surface: SNAPSHOT, surfaceDigest: 'd' };

const run = (extra: Partial<PromotionRun> = {}, request: Record<string, unknown> = {}): PromotionRun => ({
  request: { stage: 'staging', promotedBy: 'robbe', ...request },
  dryRun: false,
  requireHuman: true,
  ...extra,
});

beforeEach(() => {
  fx.config = { name: 'shop', stages: [{ name: 'dev' }, { name: 'staging' }, { name: 'prod' }] };
  fx.approval = { key: '', state: 'approved', inputs: [] };
  fx.lockedBy = { source: 'git' };
  fx.consumers = [];
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.exportSurface.mockReturnValue({ snapshot: SNAPSHOT });
  mocks.stageConsumers.mockImplementation(() => fx.consumers);
  mocks.promoteStage.mockImplementation((_request: unknown, dryRun: boolean) => ({ stage: 'staging', version, replaces: 0, wrote: !dryRun }));
});

const gate = (): PromotionGate => new PromotionGate('/nowhere');

describe('promotion_gate.promote: dev must be releasable', () => {
  it('refuses a dev never approved, or changed since, writing nothing', () => {
    fx.approval = { key: '', state: 'never', inputs: [] };
    expect(gate().promote(run()).refusal).toMatch(/dev's design is not releasable: dev holds no approved design[\s\S]*wairon lock/);
    fx.approval = { key: '', state: 'drifted', inputs: [] };
    expect(gate().promote(run()).refusal).toMatch(/not releasable: dev's design changed since its approval/);
    expect(mocks.promoteStage).not.toHaveBeenCalled();
    expect(mocks.exportSurface).not.toHaveBeenCalled();
  });

  it('refuses an agent\'s unratified lock only when a human is required', () => {
    fx.lockedBy = { source: 'agent' };
    expect(gate().promote(run()).refusal).toMatch(/agent's and is not ratified/);
    expect(gate().promote(run({ requireHuman: false })).refusal).toBeUndefined();
  });

  it('refuses an input debt, naming it and the fix', () => {
    fx.approval = { key: '', state: 'approved', inputs: [{ sentence: 'the external "ledger" is not pinned' }] };
    expect(gate().promote(run()).refusal).toMatch(/the external "ledger" is not pinned[\s\S]*wairon externals pin/);
  });

  it('refuses a path external that reads dev live, naming it', () => {
    fx.config = { ...fx.config, externals: { billing: { source: '../billing' } } };
    expect(gate().promote(run()).refusal).toMatch(/a path external reads dev live: billing/);
    expect(mocks.promoteStage).not.toHaveBeenCalled();
  });

  it('takes dev\'s snapshot at project audience onto the request, never the caller\'s', () => {
    gate().promote(run({}, { surface: { projectName: 'forged' } }));
    expect(mocks.exportSurface).toHaveBeenCalledWith('project', 'native');
    expect(mocks.promoteStage.mock.calls[0][0]).toMatchObject({ stage: 'staging', surface: SNAPSHOT });
  });

  it('judges neither dev nor takes a snapshot for a revert or a move up from a higher stage', () => {
    fx.approval = { key: '', state: 'never', inputs: [] };
    expect(gate().promote(run({}, { version: 1 })).refusal).toBeUndefined();
    expect(gate().promote(run({}, { stage: 'prod' })).refusal).toBeUndefined();
    expect(mocks.exportSurface).not.toHaveBeenCalled();
    expect(mocks.promoteStage.mock.calls[0][0]).not.toHaveProperty('surface');
  });
});

describe('promotion_gate.promote: the store, the impact and the write', () => {
  it('answers the store\'s refusal, or that the stage already holds the key, with no impact judged', () => {
    mocks.promoteStage.mockReturnValue({ stage: 'staging', wrote: false, refusal: 'stage staging never held version 4' });
    expect(gate().promote(run({}, { version: 4 }))).toMatchObject({ refusal: 'stage staging never held version 4' });
    mocks.promoteStage.mockReturnValue({ stage: 'staging', version, held: true, wrote: false });
    const held = gate().promote(run());
    expect(held.refusal).toBeUndefined();
    expect(held.promotion?.held).toBe(true);
    expect(held.impact).toBeUndefined();
    expect(mocks.stageConsumers).not.toHaveBeenCalled();
    expect(mocks.promoteStage).toHaveBeenCalledTimes(2);
  });

  it('writes after the dry run, the impact carried', () => {
    const outcome = gate().promote(run({ search: ['../apps'] }));
    expect(mocks.promoteStage.mock.calls.map((c) => c[1])).toEqual([true, false]);
    expect(mocks.stageConsumers).toHaveBeenCalledWith('staging', ['../apps'], undefined, SNAPSHOT);
    expect(outcome).toMatchObject({ stage: 'staging', promotion: { wrote: true }, impact: { lookedFor: true, searched: ['../apps'], overridden: true } });
    expect(outcome.refusal).toBeUndefined();
    expect(outcome.answeredOnly).toBeUndefined();
  });

  it('refuses broken consumers no reason covers; a reason promotes past them, kept as the override', () => {
    fx.consumers = [{ project: 'storefront', directory: '/x', alias: 'shop', audience: 'project', broken: ['shop.ping removed'] }];
    const refused = gate().promote(run({ search: ['../apps'] }));
    expect(refused.refusal).toMatch(/the promotion breaks consumers: storefront/);
    expect(mocks.promoteStage).toHaveBeenCalledTimes(1);
    const past = gate().promote(run({ search: ['../apps'] }, { reason: 'storefront moves next sprint' }));
    expect(past.refusal).toBeUndefined();
    expect(past.impact).toMatchObject({ broken: ['storefront'], overridden: true, overrideReason: 'storefront moves next sprint' });
    expect(mocks.promoteStage.mock.calls.at(-1)![1]).toBe(false);
  });

  it('two broken consumers sharing a project id stay two broken consumers, told apart by folder', () => {
    fx.consumers = [
      { project: 'storefront', directory: '/a', alias: 'shop', audience: 'project', broken: ['shop.ping removed'] },
      { project: 'storefront', directory: '/b', alias: 'shop', audience: 'project', broken: ['shop.ping removed'] },
    ];
    const refused = gate().promote(run({ search: ['../apps'] }));
    expect(refused.impact!.broken).toEqual(['storefront (/a)', 'storefront (/b)']);
    expect(refused.refusal).toContain('storefront (/a), storefront (/b)');
  });

  it('answers only the dry run when one is asked for, writing nothing', () => {
    const outcome = gate().promote(run({ dryRun: true }));
    expect(outcome.answeredOnly).toBe('a dry run was asked for');
    expect(outcome.impact).toMatchObject({ lookedFor: false, overridden: true });
    expect(mocks.promoteStage).toHaveBeenCalledTimes(1);
  });

  it('answers an agent\'s promotion under a human approver as its dry run; an agent approver writes it', () => {
    const agent = gate().promote(run({}, { via: 'claude' }));
    expect(agent.answeredOnly).toMatch(/agent's promotion a dry run \(approver human\)[\s\S]*wairon promote staging/);
    expect(mocks.promoteStage).toHaveBeenCalledTimes(1);
    const written = gate().promote(run({ requireHuman: false }, { via: 'claude' }));
    expect(written.answeredOnly).toBeUndefined();
    expect(written.promotion?.wrote).toBe(true);
  });

  it('answers the store\'s refusal at the write', () => {
    mocks.promoteStage.mockImplementation((_request: unknown, dryRun: boolean) => (dryRun
      ? { stage: 'staging', version, wrote: false }
      : { stage: 'staging', wrote: false, refusal: 'the stage folder cannot be written' }));
    expect(gate().promote(run()).refusal).toMatch(/^the write of the root failed: the stage folder cannot be written. Every stage record the promotion had moved was put back/);
  });
});

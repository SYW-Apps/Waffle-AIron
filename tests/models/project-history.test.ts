import { describe, it, expect } from 'vitest';
import { historySettings, ProjectConfigSchema, resetProblems, withPolicyOf, type ProjectConfig } from '../../src/models/project.js';
import { holds, type Checkpoint } from '../../src/models/history.js';

// ProjectConfig's dev history methods: the settings in force, the policy a
// reset writes, and what refuses a reset; and Checkpoint.holds.

const config = (raw: Record<string, unknown>): ProjectConfig =>
  ProjectConfigSchema.parse({ name: 'Shop', id: 'shop', createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z', ...raw });

describe('ProjectConfig.historySettings', () => {
  it('answers the defaults for what history leaves out', () => {
    expect(historySettings(config({}))).toEqual({ log: true, logEntries: 200, checkpoints: 10 });
    expect(historySettings(config({ history: { checkpoints: 3 } }))).toEqual({ log: true, logEntries: 200, checkpoints: 3 });
    expect(historySettings(config({ history: { log: false, logEntries: 5 } }))).toEqual({ log: false, logEntries: 5, checkpoints: 10 });
  });

  it('reads a hand-written count below 1 as its default', () => {
    expect(historySettings(config({ history: { logEntries: 0, checkpoints: -2 } }))).toEqual({ log: true, logEntries: 200, checkpoints: 10 });
  });
});

describe('ProjectConfig.withPolicyOf', () => {
  it('takes the source policy fields, set or absent, and keeps every other field dev\'s', () => {
    const dev = config({
      name: 'Dev name', projectType: 'backend', stages: [{ name: 'dev' }, { name: 'prod' }], history: { checkpoints: 4 },
      network: { description: 'dev net' }, catalogue: '.wai/cat', composition: { requireApprovedMembers: true },
      extensions: { packs: [{ name: 'a' }], useGlobalPacks: false },
    });
    const source = config({ name: 'Old name', projectType: 'frontend-reactive', extensions: { packs: [{ name: 'b' }] } });
    const next = withPolicyOf(dev, source);
    expect(next.name).toBe('Dev name');
    expect(next.stages).toEqual([{ name: 'dev' }, { name: 'prod' }]);
    expect(next.history).toEqual({ checkpoints: 4 });
    expect(next.projectType).toBe('frontend-reactive');
    expect(next.network).toBeUndefined();
    expect(next.catalogue).toBeUndefined();
    expect(next.composition).toBeUndefined();
    expect((next.extensions as { packs: unknown; useGlobalPacks: unknown }).packs).toEqual([{ name: 'b' }]);
    expect((next.extensions as { useGlobalPacks: unknown }).useGlobalPacks).toBe(false);
  });
});

describe('ProjectConfig.resetProblems', () => {
  it('answers none for the same configuration', () => {
    const c = config({ members: { api: 'services/api' }, externals: { geo: { source: '../geo', use: ['a', 'b'] } } });
    expect(resetProblems(c, c, ['api'])).toEqual([]);
  });

  it('refuses another project id', () => {
    expect(resetProblems(config({}), config({ id: 'other' }), []).join()).toMatch(/project "other"/);
  });

  it('refuses other parts: one side only, or the same alias at another path', () => {
    const dev = config({ members: { core: 'parts/core' } });
    expect(resetProblems(dev, config({}), []).join()).toMatch(/dev declares the part "core"/);
    expect(resetProblems(config({}), dev, ['core']).join()).toMatch(/the source declares the part "core"/);
    expect(resetProblems(dev, config({ members: { core: 'parts/other' } }), ['core']).join()).toMatch(/stores the part "core" at parts\/other/);
  });

  it('refuses another specs folder and a different catalogue outside .wai, not one inside', () => {
    expect(resetProblems(config({}), config({ paths: { specsDir: 'design' } }), []).join()).toMatch(/keeps its specs in design/);
    expect(resetProblems(config({}), config({ catalogue: '../catalogue' }), []).join()).toMatch(/outside \.wai/);
    expect(resetProblems(config({ catalogue: '../catalogue' }), config({ catalogue: '../catalogue' }), [])).toEqual([]);
    expect(resetProblems(config({}), config({ catalogue: '.wai/other' }), [])).toEqual([]);
  });

  it('refuses an alias the source uses that dev declares differently: missing, another source, another stage, another use', () => {
    const source = config({ externals: { pay: { source: 'hosted:pay', stage: 'prod', use: ['charge'] } } });
    expect(resetProblems(config({}), source, ['pay']).join()).toMatch(/dev does not declare/);
    expect(resetProblems(config({ externals: { pay: { source: 'hosted:other', stage: 'prod', use: ['charge'] } } }), source, ['pay']).join()).toMatch(/another source/);
    expect(resetProblems(config({ externals: { pay: { source: 'hosted:pay', use: ['charge'] } } }), source, ['pay']).join()).toMatch(/at stage prod, dev at dev/);
    expect(resetProblems(config({ externals: { pay: { source: 'hosted:pay', stage: 'prod', use: ['refund'] } } }), source, ['pay']).join()).toMatch(/another `use` list/);
  });

  it('compares use lists as sets and ignores a description', () => {
    const source = config({ externals: { pay: { source: 'hosted:pay', use: ['a', 'b', 'a'], description: 'then' } } });
    const dev = config({ externals: { pay: { source: 'hosted:pay', use: ['b', 'a'], description: 'now' } } });
    expect(resetProblems(dev, source, ['pay'])).toEqual([]);
  });

  it('counts every path external the source declares as used, pinned or not', () => {
    const source = config({ externals: { geo: { source: '../geo' } } });
    expect(resetProblems(config({}), source, []).join()).toMatch(/alias "geo"/);
    expect(resetProblems(config({ externals: { geo: { source: '../geo2' } } }), source, []).join()).toMatch(/another source/);
  });

  it('leaves alone an alias dev declares that the source does not use', () => {
    expect(resetProblems(config({ externals: { extra: { source: 'hosted:x' } } }), config({}), [])).toEqual([]);
  });
});

describe('Checkpoint.holds', () => {
  const checkpoint: Checkpoint = {
    name: 'a', kept: false, takenAt: 't', takenBy: 'me',
    projects: [{ projectId: 'shop', designDigest: 'd1', archive: '0.waitree' }, { projectId: 'api', alias: 'api', designDigest: 'd2', archive: '1.waitree' }],
  };
  it('holds exactly the digests of every project and no other', () => {
    expect(holds(checkpoint, { shop: 'd1', api: 'd2' })).toBe(true);
    expect(holds(checkpoint, { shop: 'd1', api: 'changed' })).toBe(false);
    expect(holds(checkpoint, { shop: 'd1' })).toBe(false);
    expect(holds(checkpoint, { shop: 'd1', api: 'd2', extra: 'd3' })).toBe(false);
  });
});

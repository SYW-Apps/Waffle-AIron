import { describe, it, expect, vi } from 'vitest';

// The stage portal, the validator core adapter's stage forwards and the
// validator portal's stage verbs: each forwards 1:1 to its collaborator.
const calls = vi.hoisted(() => [] as Array<[string, unknown[]]>);

vi.mock('../../src/core/stage-recorder.js', () => {
  const record = (name: string, answer: unknown) => (...args: unknown[]) => {
    calls.push([name, args]);
    return answer;
  };
  return {
    stageRecorder: {
      promote: record('promote', { stage: 'prod', wrote: true }),
      prune: record('prune', [1]),
      exportVersion: record('exportVersion', { archive: new Uint8Array() }),
      importVersion: record('importVersion', { number: 3 }),
      holding: record('holding', { stage: 'prod', held: [] }),
      versions: record('versions', [{ number: 2 }]),
    },
  };
});
vi.mock('../../src/validator/stages.js', () => ({
  StageGate: class {
    versions(...args: unknown[]) { calls.push(['versions', args]); return [{ stage: 'dev' }]; }
    producerVersions(...args: unknown[]) { calls.push(['producerVersions', args]); return [{ alias: 'shop', stage: 'prod' }]; }
  },
}));
vi.mock('../../src/validator/promotion-gate.js', () => ({
  PromotionGate: class {
    check(...args: unknown[]) { calls.push(['check', args]); return { passed: true }; }
    impact(...args: unknown[]) { calls.push(['impact', args]); return { lookedFor: false }; }
  },
}));

import * as core from '../../src/core/index.js';
import * as adapter from '../../src/core/adapters/validator-core.js';
import { stageCheck, stageVersions, stageImpact, stageProducerVersions } from '../../src/core/validation.js';

describe('stage_portal: every verb forwarded to the stage recorder', () => {
  it('forwards promote, prune, export, import, holding and versions with their arguments', () => {
    calls.length = 0;
    const request = { stage: 'prod', promotedBy: 'robbe' };
    expect(core.promote(request, true)).toEqual({ stage: 'prod', wrote: true });
    expect(core.prune('prod', [1, 2])).toEqual([1]);
    expect(core.exportVersion('prod', 2, 'v2.yaml')).toEqual({ archive: new Uint8Array() });
    expect(core.importVersion('v2.yaml')).toEqual({ number: 3 });
    expect(core.holding('prod')).toEqual({ stage: 'prod', held: [] });
    expect(core.versions('prod')).toEqual([{ number: 2 }]);
    expect(calls).toEqual([
      ['promote', [request, true]],
      ['prune', ['prod', [1, 2]]],
      ['exportVersion', ['prod', 2, 'v2.yaml']],
      ['importVersion', ['v2.yaml']],
      ['holding', ['prod']],
      ['versions', ['prod']],
    ]);
  });
});

describe('validator_core_adapter: the stage and digest forwards are the portals\' own functions', () => {
  it('re-exports them by identity', () => {
    expect(adapter.stageHolding).toBe(core.holding);
    expect(adapter.stageVersions).toBe(core.versions);
    expect(adapter.designDigestsOf).toBe(core.designDigestsOf);
  });
});

describe('validator_portal: the stage verbs forwarded to a stage or promotion gate built per call', () => {
  it('forwards check and impact to the promotion gate, versions and producer versions to the stage gate', () => {
    calls.length = 0;
    const key = { stateId: 's', inputs: 'i' };
    const surface = { projectName: 'shop' } as never;
    expect(stageCheck('prod', 'human', ['../x'])).toEqual({ passed: true });
    expect(stageVersions(false)).toEqual([{ stage: 'dev' }]);
    expect(stageImpact('prod', key, null)).toEqual({ lookedFor: false });
    expect(stageImpact('prod', key, null, ['../x'], undefined, surface)).toEqual({ lookedFor: false });
    expect(stageImpact('prod', key, null, ['../x'], 'abc')).toEqual({ lookedFor: false });
    expect(stageProducerVersions(true)).toEqual([{ alias: 'shop', stage: 'prod' }]);
    expect(calls).toEqual([
      ['check', ['prod', 'human', ['../x']]],
      ['versions', [false]],
      ['impact', ['prod', key, null, undefined, undefined, undefined]],
      ['impact', ['prod', key, null, ['../x'], undefined, surface]],
      ['impact', ['prod', key, null, ['../x'], 'abc', undefined]],
      ['producerVersions', [true]],
    ]);
  });
});

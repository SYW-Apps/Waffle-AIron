import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The stage commands (`wairon promote`, `stage check|versions|prune|export|import`):
// the workflows' decisions, with the adapters they call stood in for. The
// adapters themselves are identity forwards, covered where their portals are.

const fx = vi.hoisted(() => ({
  git: undefined as { branch?: string; commit?: string } | undefined,
  config: { name: 'shop', stages: [{ name: 'dev' }, { name: 'prod' }] } as Record<string, unknown> | null,
  approver: 'human' as 'human' | 'agent',
  approval: { state: 'locked', approved: true, message: 'ok' } as { state: string; approved: boolean; message: string },
  promotion: undefined as unknown,
  impact: { lookedFor: false, searched: [], broken: [] as string[], overridden: true, note: 'no consumer was looked for' } as Record<string, unknown>,
  check: undefined as unknown,
  holdings: [] as unknown[],
}));

const mocks = vi.hoisted(() => ({
  promoteStage: vi.fn(),
  pruneStage: vi.fn(),
  exportStageVersion: vi.fn(),
  importStageVersion: vi.fn(),
  stageCheck: vi.fn(),
  stageVersions: vi.fn(),
  stageImpact: vi.fn(),
  checkApproval: vi.fn(),
  exportSurface: vi.fn(),
}));

vi.mock('../../src/io/index.js', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  gitHead: { head: () => fx.git },
}));
vi.mock('../../src/config/paths.js', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  assertProjectInitialized: () => undefined,
}));
vi.mock('../../src/commands/adapters/core.js', () => ({
  loadProjectConfig: () => fx.config,
  approvalSettings: () => ({ approver: fx.approver, agentReview: false }),
  localApprover: () => ({ id: 'robbe <r@example.com>', source: 'git' }),
  promoteStage: mocks.promoteStage,
  pruneStage: mocks.pruneStage,
  exportStageVersion: mocks.exportStageVersion,
  importStageVersion: mocks.importStageVersion,
}));
vi.mock('../../src/commands/validate.js', () => ({
  stageCheck: mocks.stageCheck,
  stageVersions: mocks.stageVersions,
  stageImpact: mocks.stageImpact,
}));
vi.mock('../../src/commands/lock.js', () => ({ checkApproval: mocks.checkApproval }));
vi.mock('../../src/commands/adapters/surfaces.js', () => ({ exportSurface: mocks.exportSurface }));

import { runPromote, runStageCheck, runStageVersions, runStagePrune, runStageExport, runStageImport } from '../../src/commands/stages.js';

const KEY = { stateId: 'sha256+design+policy:aaa', inputs: 'inp' };
const versionOf = (number: number, promotedAt: string) => ({ number, stage: 'prod', key: KEY, from: 'dev', promotedAt, promotedBy: 'robbe', surface: {}, surfaceDigest: 'd' });

let out: string[];
let exits: number[];

function lines(): string {
  return out.join('\n');
}

beforeEach(() => {
  out = [];
  exits = [];
  fx.git = undefined;
  fx.config = { name: 'shop', stages: [{ name: 'dev' }, { name: 'prod' }] };
  fx.approver = 'human';
  fx.approval = { state: 'locked', approved: true, message: 'ok' };
  fx.impact = { lookedFor: false, searched: [], broken: [], overridden: true, note: 'no consumer was looked for' };
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.checkApproval.mockImplementation(() => fx.approval);
  mocks.exportSurface.mockReturnValue({ snapshot: { projectName: 'shop', interfaces: [], types: [] } });
  mocks.stageImpact.mockImplementation(() => fx.impact);
  // A dry run builds the version now: it is stamped after the run started.
  mocks.promoteStage.mockImplementation((_request: unknown, dryRun: boolean) => ({
    stage: 'prod', version: versionOf(1, new Date(Date.now() + 5).toISOString()), wrote: !dryRun,
  }));
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { out.push(args.map(String).join(' ')); });
  }
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { exits.push(code ?? 0); return undefined as never; }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const options = (extra: Record<string, unknown> = {}) => ({ dryRun: false, search: [] as string[], ...extra });

describe('wairon promote', () => {
  it('refuses with git, writing nothing, naming the pull request and stage check flow', async () => {
    fx.git = { branch: 'main', commit: 'abc' };
    await expect(runPromote('prod', options())).rejects.toThrow(/with git a stage is a branch[\s\S]*wairon stage check prod/);
    expect(mocks.promoteStage).not.toHaveBeenCalled();
  });

  it('refuses a part, an unknown stage and dev, naming why', async () => {
    fx.config = { name: 'shop', stages: [{ name: 'dev' }, { name: 'prod' }], partOf: { project: 'parent' } };
    await expect(runPromote('prod', options())).rejects.toThrow(/the stage cannot be promoted to[\s\S]*part/);
    fx.config = { name: 'shop', stages: [{ name: 'dev' }, { name: 'prod' }] };
    await expect(runPromote('qa', options())).rejects.toThrow(/the stage cannot be promoted to[\s\S]*dev, prod/);
    await expect(runPromote('dev', options())).rejects.toThrow(/the stage cannot be promoted to[\s\S]*dev is where specs are locked/);
    expect(mocks.promoteStage).not.toHaveBeenCalled();
  });

  it('refuses a dev that is not releasable, with the verdict', async () => {
    fx.approval = { state: 'stale', approved: false, message: 'The design moved past its approval.' };
    await expect(runPromote('prod', options())).rejects.toThrow(/dev's design is not releasable: The design moved past its approval/);
    expect(mocks.checkApproval).toHaveBeenCalledWith(true, true);
    expect(mocks.promoteStage).not.toHaveBeenCalled();
  });

  it('asks for a human behind the lock only under approver human', async () => {
    fx.approver = 'agent';
    await runPromote('prod', options({ dryRun: true }));
    expect(mocks.checkApproval).toHaveBeenCalledWith(true, false);
  });

  it('refuses a path external that reads dev live, naming it', async () => {
    fx.config = { name: 'shop', stages: [{ name: 'dev' }, { name: 'prod' }], externals: { billing: { source: '../billing' } } };
    await expect(runPromote('prod', options())).rejects.toThrow(/a path external reads dev live: billing/);
    expect(mocks.promoteStage).not.toHaveBeenCalled();
  });

  it('writes the promotion and prints the stage, the version, who promoted and the impact note', async () => {
    await runPromote('prod', options());
    expect(mocks.exportSurface).toHaveBeenCalledWith('project', 'native');
    expect(mocks.promoteStage).toHaveBeenCalledTimes(2);
    expect(mocks.promoteStage.mock.calls[0][1]).toBe(true);
    expect(mocks.promoteStage.mock.calls[1][1]).toBe(false);
    expect(mocks.promoteStage.mock.calls[1][0]).toMatchObject({ stage: 'prod', promotedBy: 'robbe <r@example.com>' });
    expect(lines()).toMatch(/Promoted stage prod: it holds version 1/);
    expect(lines()).toMatch(/promoted by robbe <r@example.com>/);
    expect(lines()).toMatch(/no consumer was looked for/);
  });

  it('answers only the dry run under --dry-run, writing nothing', async () => {
    await runPromote('prod', options({ dryRun: true }));
    expect(mocks.promoteStage).toHaveBeenCalledTimes(1);
    expect(lines()).toMatch(/Dry run: stage prod would hold version 1/);
    expect(lines()).not.toMatch(/Promoted stage/);
  });

  it('answers an agent promoting under approver human as its dry run and says a human runs the command', async () => {
    await runPromote('prod', options({ via: 'claude', session: 's1' }));
    expect(mocks.promoteStage).toHaveBeenCalledTimes(1);
    expect(mocks.promoteStage.mock.calls[0][0]).toMatchObject({ via: 'claude' });
    expect(lines()).toMatch(/Dry run: stage prod would hold/);
    expect(lines()).toMatch(/approver human[\s\S]*A human runs `wairon promote prod`/);
  });

  it('lets an agent write when the approver is the agent', async () => {
    fx.approver = 'agent';
    await runPromote('prod', options({ via: 'claude', session: 's1' }));
    expect(mocks.promoteStage).toHaveBeenCalledTimes(2);
    expect(lines()).toMatch(/Promoted stage prod[\s\S]*via claude/);
  });

  it('prints a refusal of the store as the command\'s error', async () => {
    mocks.promoteStage.mockReturnValue({ stage: 'prod', wrote: false, refusal: 'stage prod never held version 4' });
    await expect(runPromote('prod', options({ version: 4 }))).rejects.toThrow(/never held version 4/);
  });

  it('says so when the stage already holds the key', async () => {
    mocks.promoteStage.mockReturnValue({ stage: 'prod', version: versionOf(1, '2020-01-01T00:00:00.000Z'), held: true, wrote: false });
    await runPromote('prod', options());
    expect(lines()).toMatch(/already holds this release: version 1/);
    expect(mocks.promoteStage).toHaveBeenCalledTimes(1);
  });

  it('refuses a promotion that breaks consumers, unless a reason covers it', async () => {
    fx.impact = { lookedFor: true, searched: ['..'], broken: ['storefront'], overridden: false, note: 'storefront breaks' };
    await expect(runPromote('prod', options())).rejects.toThrow(/the promotion breaks consumers: storefront[\s\S]*--reason/);
    expect(mocks.promoteStage).toHaveBeenCalledTimes(1);
    fx.impact = { ...fx.impact, overridden: true, overrideReason: 'known' };
    await runPromote('prod', options({ reason: 'known' }));
    expect(mocks.stageImpact.mock.calls.at(-1)![2]).toEqual({ reason: 'known', consumers: [] });
    expect(lines()).toMatch(/Promoted stage prod/);
  });

  it('hands the snapshot of the version and the searched folders to the impact step, and refuses a broken consumer without --reason', async () => {
    const surface = { projectName: 'shop', interfaces: [], types: [] };
    mocks.promoteStage.mockImplementation((_request: unknown, dryRun: boolean) => ({
      stage: 'prod', version: { ...versionOf(1, new Date(Date.now() + 5).toISOString()), surface }, wrote: !dryRun,
    }));
    fx.impact = { lookedFor: true, searched: ['../apps'], broken: ['storefront'], overridden: false, note: 'storefront breaks' };
    await expect(runPromote('prod', options({ search: ['../apps'] }))).rejects.toThrow(/the promotion breaks consumers: storefront\.\s--reason/);
    expect(mocks.stageImpact).toHaveBeenCalledWith('prod', KEY, null, ['../apps'], undefined, surface);
    expect(mocks.promoteStage).toHaveBeenCalledTimes(1);
  });

  it('judges neither the dev lock nor takes a snapshot for a revert', async () => {
    await runPromote('prod', options({ version: 1 }));
    expect(mocks.checkApproval).not.toHaveBeenCalled();
    expect(mocks.exportSurface).not.toHaveBeenCalled();
    expect(mocks.promoteStage.mock.calls[0][0]).toMatchObject({ stage: 'prod', version: 1 });
  });

  it('judges the stage below, not dev, when it promotes a version up', async () => {
    fx.config = { name: 'shop', stages: [{ name: 'dev' }, { name: 'staging' }, { name: 'prod' }] };
    await runPromote('prod', options());
    expect(mocks.checkApproval).not.toHaveBeenCalled();
    expect(mocks.exportSurface).not.toHaveBeenCalled();
  });
});

describe('wairon stage prune | export | import', () => {
  it('refuse with git: a version is a commit', async () => {
    fx.git = { branch: 'main' };
    await expect(runStagePrune('prod', [1])).rejects.toThrow(/git projects prune with git/);
    await expect(runStageExport('prod', 1, 'v.yaml')).rejects.toThrow(/with git a version is a commit/);
    await expect(runStageImport('v.yaml')).rejects.toThrow(/with git a version is a commit/);
    expect(mocks.pruneStage).not.toHaveBeenCalled();
    expect(mocks.exportStageVersion).not.toHaveBeenCalled();
    expect(mocks.importStageVersion).not.toHaveBeenCalled();
  });

  it('prune prints the numbers removed and each skipped', async () => {
    mocks.pruneStage.mockReturnValue([2]);
    await runStagePrune('prod', [2, 9]);
    expect(mocks.pruneStage).toHaveBeenCalledWith('prod', [2, 9]);
    expect(lines()).toMatch(/Pruned from prod: 2/);
    expect(lines()).toMatch(/Skipped[\s\S]*9/);
  });

  it('export prints where it was written', async () => {
    mocks.exportStageVersion.mockReturnValue({ version: versionOf(3, 'x'), archive: new Uint8Array() });
    await runStageExport('prod', 3, 'out.yaml');
    expect(mocks.exportStageVersion).toHaveBeenCalledWith('prod', 3, 'out.yaml');
    expect(lines()).toMatch(/Exported prod version 3 to out\.yaml/);
  });

  it('import prints the stage and number and how to put it back', async () => {
    mocks.importStageVersion.mockReturnValue(versionOf(3, 'x'));
    await runStageImport('out.yaml');
    expect(lines()).toMatch(/Imported prod version 3[\s\S]*wairon promote prod --revert 3/);
  });
});

describe('wairon stage versions', () => {
  it('asks for every version recomputed and prints each stage with what it holds, a failing version marked', async () => {
    mocks.stageVersions.mockReturnValue([
      { stage: 'dev', versions: [], problems: [] },
      {
        stage: 'prod', holds: '2', versions: [
          { version: '2', key: KEY, at: '2026-12-01', by: 'robbe', passes: true, problems: [] },
          { version: '1', key: KEY, passes: false, problems: ['its archive is gone'] },
        ], problems: [],
      },
    ]);
    await runStageVersions();
    expect(mocks.stageVersions).toHaveBeenCalledWith(true);
    expect(lines()).toMatch(/prod holds 2/);
    expect(lines()).toMatch(/2 \* key/);
    expect(lines()).toMatch(/its archive is gone/);
  });
});

describe('wairon stage check', () => {
  const report = (extra: Record<string, unknown>) => ({
    stage: 'prod', commit: 'abcdef0123456789', passed: true, key: KEY, problems: [], leftovers: [],
    impact: { lookedFor: false, searched: [], broken: [], overridden: true, note: 'no consumer was looked for' }, ...extra,
  });

  it('prints the report and exits zero when it passed, asking as human by default', async () => {
    mocks.stageCheck.mockReturnValue(report({ heldBy: 'abc' }));
    await runStageCheck('prod');
    expect(mocks.stageCheck).toHaveBeenCalledWith('prod', 'human', undefined);
    expect(lines()).toMatch(/Stage check: prod at abcdef012345/);
    expect(lines()).toMatch(/Held below by: abc/);
    expect(lines()).toMatch(/Stage check passed/);
    expect(exits).toEqual([]);
  });

  it('prints each problem and the leftovers, and exits non-zero when it failed', async () => {
    mocks.stageCheck.mockReturnValue(report({ passed: false, problems: ['the lock does not hold: fix by locking dev'], leftovers: ['.wai/specs/a.yaml'] }));
    await runStageCheck('prod', 'agent', ['..']);
    expect(mocks.stageCheck).toHaveBeenCalledWith('prod', 'agent', ['..']);
    expect(lines()).toMatch(/the lock does not hold: fix by locking dev/);
    expect(lines()).toMatch(/\.wai\/specs\/a\.yaml/);
    expect(lines()).toMatch(/Stage check failed/);
    expect(exits).toEqual([1]);
  });
});

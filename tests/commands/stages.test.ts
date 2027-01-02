import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The stage commands (`wairon promote`, `stage check|versions|prune|export|import`):
// the workflows' decisions, with the adapters they call stood in for. The
// adapters themselves are identity forwards, covered where their portals are.

const fx = vi.hoisted(() => ({
  git: undefined as { branch?: string; commit?: string } | undefined,
  config: { name: 'shop', stages: [{ name: 'dev' }, { name: 'prod' }] } as Record<string, unknown> | null,
  approver: 'human' as 'human' | 'agent',
  check: undefined as unknown,
  holdings: [] as unknown[],
}));

const mocks = vi.hoisted(() => ({
  stagePromote: vi.fn(),
  pruneStage: vi.fn(),
  exportStageVersion: vi.fn(),
  importStageVersion: vi.fn(),
  stageCheck: vi.fn(),
  stageVersions: vi.fn(),
  resolveTarget: vi.fn(),
  promoteAttached: vi.fn(),
  stageVersionsAttached: vi.fn(),
  pruneAttached: vi.fn(),
  exportAttached: vi.fn(),
  importAttached: vi.fn(),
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
  pruneStage: mocks.pruneStage,
  exportStageVersion: mocks.exportStageVersion,
  importStageVersion: mocks.importStageVersion,
}));
vi.mock('../../src/commands/remote.js', () => ({
  resolveTarget: mocks.resolveTarget,
  promoteAttached: mocks.promoteAttached,
  stageVersionsAttached: mocks.stageVersionsAttached,
  pruneAttached: mocks.pruneAttached,
  exportAttached: mocks.exportAttached,
  importAttached: mocks.importAttached,
}));
vi.mock('../../src/commands/validate.js', () => ({
  stageCheck: mocks.stageCheck,
  stageVersions: mocks.stageVersions,
  stagePromote: mocks.stagePromote,
}));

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
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.resolveTarget.mockReturnValue(null);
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
  const promoted = (extra: Record<string, unknown> = {}) => ({
    stage: 'prod',
    promotion: { stage: 'prod', version: versionOf(1, '2026-12-19T00:00:00.000Z'), replaces: 0, wrote: true },
    impact: { lookedFor: false, searched: [], broken: [], consumers: [], overridden: true, note: 'no consumer was looked for' },
    ...extra,
  });

  it('refuses with git, writing nothing, naming the pull request and stage check flow', async () => {
    fx.git = { branch: 'main', commit: 'abc' };
    await expect(runPromote('prod', options())).rejects.toThrow(/with git a stage is a branch[\s\S]*wairon stage check prod/);
    expect(mocks.stagePromote).not.toHaveBeenCalled();
  });

  it('hands the gated promotion the request, the dry run, requireHuman from the settings and --search', async () => {
    mocks.stagePromote.mockReturnValue(promoted());
    await runPromote('prod', options({ version: 2, reason: 'known', via: 'claude', search: ['../apps'] }));
    expect(mocks.stagePromote).toHaveBeenCalledWith({
      request: { stage: 'prod', promotedBy: 'robbe <r@example.com>', version: 2, via: 'claude', reason: 'known' },
      dryRun: false,
      requireHuman: true,
      search: ['../apps'],
    });
    fx.approver = 'agent';
    await runPromote('prod', options({ dryRun: true }));
    expect(mocks.stagePromote.mock.calls.at(-1)![0]).toEqual({ request: { stage: 'prod', promotedBy: 'robbe <r@example.com>' }, dryRun: true, requireHuman: false });
  });

  it('prints the stage, the version, the one replaced, who promoted it and the impact note', async () => {
    mocks.stagePromote.mockReturnValue(promoted());
    await runPromote('prod', options({ via: 'claude' }));
    expect(lines()).toMatch(/Promoted stage prod: it holds version 1[\s\S]*replacing version 0[\s\S]*promoted by robbe <r@example.com> via claude/);
    expect(lines()).toMatch(/no consumer was looked for/);
  });

  it('refuses with the outcome\'s refusal (exit non-zero), never printing a promotion', async () => {
    mocks.stagePromote.mockReturnValue({ stage: 'prod', refusal: 'dev\'s design is not releasable: lock dev first' });
    await expect(runPromote('prod', options())).rejects.toThrow(/not releasable: lock dev first/);
    expect(lines()).not.toMatch(/Promoted stage/);
  });

  it('says so when the stage already holds the key', async () => {
    mocks.stagePromote.mockReturnValue({ stage: 'prod', promotion: { stage: 'prod', version: versionOf(1, 'x'), held: true, wrote: false } });
    await runPromote('prod', options());
    expect(lines()).toMatch(/already holds this release: version 1/);
  });

  it('prints each project member the family root moved, left or verified, at every depth', async () => {
    mocks.stagePromote.mockReturnValue(promoted({
      members: [
        { alias: 'ledger', projectId: 'ledger', key: 'k1', promotion: { stage: 'prod', version: versionOf(4, 'x'), replaces: 3, wrote: true } },
        { alias: 'books', projectId: 'books', parent: 'ledger', key: 'k2', promotion: { stage: 'prod', version: versionOf(2, 'x'), held: true, wrote: false } },
        { alias: 'billing', projectId: 'billing', key: 'k3', verified: true },
      ],
    }));
    await runPromote('prod', options());
    expect(lines()).toMatch(/member "ledger": holds version 4[\s\S]*replacing version 3/);
    expect(lines()).toMatch(/member "books" \(of "ledger"\): its stage prod already holds the recorded release/);
    expect(lines()).toMatch(/member "billing": verified/);
  });

  it('prints the dry run, its impact note and why it was not written', async () => {
    mocks.stagePromote.mockReturnValue(promoted({ answeredOnly: 'the approval setting makes an agent\'s promotion a dry run (approver human): a human promotes prod (`wairon promote prod`)' }));
    await runPromote('prod', options({ via: 'claude' }));
    expect(lines()).toMatch(/Dry run: stage prod would hold version 1/);
    expect(lines()).toMatch(/Not written: [\s\S]*approver human[\s\S]*wairon promote prod/);
    expect(lines()).not.toMatch(/Promoted stage/);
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

describe('an attached checkout forwards to the instance', () => {
  const target = { url: 'https://hub.example', projectId: 'shop', token: 't' };
  beforeEach(() => {
    mocks.resolveTarget.mockReturnValue(target);
  });

  it('promote forwards the stage, revert, dry run, reason and --via as the agent, and prints the answer verbatim', async () => {
    mocks.promoteAttached.mockResolvedValue('Dry run only: nothing was written.');
    await runPromote('prod', options({ version: 2, dryRun: true, reason: 'known', via: 'claude', search: ['../x'] }));
    expect(mocks.promoteAttached).toHaveBeenCalledWith(target, 'prod', 2, true, 'known', 'claude');
    expect(lines()).toMatch(/Dry run only/);
    expect(mocks.stagePromote).not.toHaveBeenCalled();
  });

  it('promote without --via carries no agent (a human\'s promotion)', async () => {
    mocks.promoteAttached.mockResolvedValue('Promoted.');
    await runPromote('prod', options());
    expect(mocks.promoteAttached).toHaveBeenCalledWith(target, 'prod', undefined, false, undefined, undefined);
  });

  it('a refusal inside the instance\'s outcome throws, like the local path (exit non-zero)', async () => {
    mocks.promoteAttached.mockResolvedValue(JSON.stringify({ stage: 'prod', refusal: 'dev holds no approved design' }));
    await expect(runPromote('prod', options())).rejects.toThrow(/dev holds no approved design/);
    expect(lines()).not.toMatch(/Promoted/);
  });

  it('an answered-only outcome reports that nothing was written', async () => {
    mocks.promoteAttached.mockResolvedValue(JSON.stringify({ stage: 'prod', answeredOnly: 'a dry run was asked' }));
    await runPromote('prod', options({ dryRun: true }));
    expect(lines()).toMatch(/Not written: a dry run was asked/);
    expect(lines()).not.toMatch(/Promoted/);
  });

  it('a written outcome prints as a promotion', async () => {
    mocks.promoteAttached.mockResolvedValue(JSON.stringify({ stage: 'prod', promotion: { wrote: true, version: versionOf(3, '2026-01-01') } }));
    await runPromote('prod', options({ via: 'claude' }));
    expect(lines()).toMatch(/Promoted stage prod: it holds version 3.*via claude/);
  });

  it('a revert prints the instance, not the original promoter the reverted version records', async () => {
    mocks.promoteAttached.mockResolvedValue(JSON.stringify({ stage: 'prod', promotion: { wrote: true, version: versionOf(2, '2026-01-01') } }));
    await runPromote('prod', options({ version: 2 }));
    expect(lines()).toMatch(/Promoted stage prod.*promoted by the instance/);
    expect(lines()).not.toMatch(/promoted by robbe/);
  });

  it('a hosted refusal propagates, never printed as a promotion', async () => {
    mocks.promoteAttached.mockRejectedValue(new Error('refused: dev not releasable'));
    await expect(runPromote('prod', options())).rejects.toThrow(/refused/);
    expect(lines()).not.toMatch(/Promoted/);
  });

  it('versions and prune forward and touch nothing local', async () => {
    mocks.stageVersionsAttached.mockResolvedValue('dev\nprod holds 1');
    await runStageVersions();
    expect(mocks.stageVersionsAttached).toHaveBeenCalledWith(target);
    expect(lines()).toMatch(/prod holds 1/);
    expect(mocks.stageVersions).not.toHaveBeenCalled();
    mocks.pruneAttached.mockResolvedValue('Pruned 1');
    await runStagePrune('prod', [1, 2]);
    expect(mocks.pruneAttached).toHaveBeenCalledWith(target, 'prod', [1, 2]);
    expect(mocks.pruneStage).not.toHaveBeenCalled();
  });

  it('stage export and import forward to the instance before the git check, touching nothing local', async () => {
    // A git checkout attached to a hosted project still exports and imports the instance's versions.
    fx.git = { branch: 'main', commit: 'abc' };
    mocks.exportAttached.mockResolvedValue(undefined);
    await runStageExport('prod', 2, 'v2.yaml');
    expect(mocks.exportAttached).toHaveBeenCalledWith(target, 'prod', 2, 'v2.yaml');
    expect(lines()).toMatch(/Exported prod version 2 of the hosted project "shop" to v2.yaml/);
    mocks.importAttached.mockResolvedValue(JSON.stringify(versionOf(2, '2026-01-01')));
    await runStageImport('v2.yaml');
    expect(mocks.importAttached).toHaveBeenCalledWith(target, 'v2.yaml');
    expect(lines()).toMatch(/Imported prod version 2 from v2.yaml into the hosted project "shop".*wairon promote prod --revert 2/);
    expect(mocks.exportStageVersion).not.toHaveBeenCalled();
    expect(mocks.importStageVersion).not.toHaveBeenCalled();
  });

  it('a hosted export or import refusal propagates (a non-zero exit), never printed as done', async () => {
    mocks.exportAttached.mockRejectedValue(new Error('stage prod has no version 9'));
    await expect(runStageExport('prod', 9, 'v9.yaml')).rejects.toThrow(/no version 9/);
    mocks.importAttached.mockRejectedValue(new Error('not a version this stage released'));
    await expect(runStageImport('v9.yaml')).rejects.toThrow(/not a version this stage released/);
    expect(lines()).not.toMatch(/Exported|Imported/);
  });
});

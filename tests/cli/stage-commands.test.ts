import { describe, it, expect, vi, beforeEach } from 'vitest';

// The stage commands as the portal registers them: each parsed command hands its
// arguments and flags to one workflow in src/commands/stages.ts.

const stages = vi.hoisted(() => ({
  runStageCheck: vi.fn(async () => undefined),
  runPromote: vi.fn(async () => undefined),
  runStageVersions: vi.fn(async () => undefined),
  runStagePrune: vi.fn(async () => undefined),
  runStageExport: vi.fn(async () => undefined),
  runStageImport: vi.fn(async () => undefined),
}));
vi.mock('../../src/commands/stages.js', () => stages);

import { buildProgram } from '../../src/cli/program.js';

async function run(...argv: string[]): Promise<void> {
  const program = buildProgram();
  program.exitOverride();
  // The preAction hook binds a project; these commands are dispatch only.
  await program.parseAsync(['node', 'wairon', '--silent', ...argv]);
}

beforeEach(() => {
  for (const fn of Object.values(stages)) fn.mockClear();
});

describe('wairon stage / promote registration', () => {
  it('stage check <stage> hands --by and --search through', async () => {
    await run('stage', 'check', 'prod', '--by', 'agent', '--search', '..', '../x');
    expect(stages.runStageCheck).toHaveBeenCalledWith('prod', 'agent', ['..', '../x']);
    await run('stage', 'check', 'dev');
    expect(stages.runStageCheck).toHaveBeenLastCalledWith('dev', undefined, undefined);
  });

  it('stage check refuses a --by that is neither human nor agent', async () => {
    await expect(run('stage', 'check', 'prod', '--by', 'robot')).rejects.toThrow(/--by takes human or agent/);
    expect(stages.runStageCheck).not.toHaveBeenCalled();
  });

  it('promote <stage> hands every flag through', async () => {
    await run('promote', 'prod', '--revert', '3', '--dry-run', '--reason', 'known', '--search', '..', '--via', 'claude', '--session', 's1');
    expect(stages.runPromote).toHaveBeenCalledWith('prod', {
      version: 3, dryRun: true, reason: 'known', search: ['..'], via: 'claude', session: 's1',
    });
    await run('promote', 'staging');
    expect(stages.runPromote).toHaveBeenLastCalledWith('staging', { dryRun: false, search: [] });
  });

  it('stage versions, prune, export and import dispatch', async () => {
    await run('stage', 'versions');
    expect(stages.runStageVersions).toHaveBeenCalledTimes(1);
    await run('stage', 'prune', 'prod', '1', '2');
    expect(stages.runStagePrune).toHaveBeenCalledWith('prod', [1, 2]);
    await run('stage', 'export', 'prod', '2', 'out.yaml');
    expect(stages.runStageExport).toHaveBeenCalledWith('prod', 2, 'out.yaml');
    await run('stage', 'import', 'out.yaml');
    expect(stages.runStageImport).toHaveBeenCalledWith('out.yaml');
  });

  it('refuses a version that is not a number', async () => {
    await expect(run('stage', 'prune', 'prod', 'x')).rejects.toThrow(/not a version number/);
    expect(stages.runStagePrune).not.toHaveBeenCalled();
  });
});

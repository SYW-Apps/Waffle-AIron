import { describe, it, expect, vi, beforeEach } from 'vitest';

// The dev history commands as the portal registers them: each parsed command
// hands its arguments and flags to one workflow in src/commands/history.ts.

const history = vi.hoisted(() => ({
  runCheckpoint: vi.fn(async () => undefined),
  runCheckpointList: vi.fn(async () => undefined),
  runCheckpointRemove: vi.fn(async () => undefined),
  runReset: vi.fn(async () => undefined),
}));
vi.mock('../../src/commands/history.js', () => history);

import { buildProgram } from '../../src/cli/program.js';

async function run(...argv: string[]): Promise<void> {
  const program = buildProgram();
  program.exitOverride();
  await program.parseAsync(['node', 'wairon', '--silent', ...argv]);
}

beforeEach(() => {
  for (const fn of Object.values(history)) fn.mockClear();
});

describe('wairon checkpoint / reset registration', () => {
  it('checkpoint [name] hands the name, --keep and --via through', async () => {
    await run('checkpoint', 'before-refactor', '--keep', '--via', 'claude');
    expect(history.runCheckpoint).toHaveBeenCalledWith('before-refactor', true, 'claude');
    await run('checkpoint');
    expect(history.runCheckpoint).toHaveBeenLastCalledWith(undefined, false, undefined);
  });

  it('checkpoint list and checkpoint remove <name> dispatch to their own workflows', async () => {
    await run('checkpoint', 'list');
    expect(history.runCheckpointList).toHaveBeenCalledTimes(1);
    expect(history.runCheckpoint).not.toHaveBeenCalled();
    await run('checkpoint', 'remove', 'old', '--via', 'claude');
    expect(history.runCheckpointRemove).toHaveBeenCalledWith('old', 'claude');
  });

  it('reset <source> hands --discard, --dry-run and --via through', async () => {
    await run('reset', 'prod@3', '--discard', '--dry-run', '--via', 'claude');
    expect(history.runReset).toHaveBeenCalledWith('prod@3', true, true, 'claude');
    await run('reset', 'before-refactor');
    expect(history.runReset).toHaveBeenLastCalledWith('before-refactor', false, false, undefined);
  });
});

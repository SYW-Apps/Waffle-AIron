import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The dev history commands (`wairon checkpoint [name] | list | remove`, `wairon
// reset`): the workflows' decisions, with the adapters they call stood in for.

const mocks = vi.hoisted(() => ({
  resolveTarget: vi.fn(),
  takeCheckpoint: vi.fn(),
  listCheckpoints: vi.fn(),
  removeCheckpoint: vi.fn(),
  resetDev: vi.fn(),
  checkpointAttached: vi.fn(),
  checkpointsAttached: vi.fn(),
  removeCheckpointAttached: vi.fn(),
  resetAttached: vi.fn(),
}));

vi.mock('../../src/config/paths.js', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  assertProjectInitialized: () => undefined,
}));
vi.mock('../../src/commands/remote.js', () => ({
  resolveTarget: mocks.resolveTarget,
  checkpointAttached: mocks.checkpointAttached,
  checkpointsAttached: mocks.checkpointsAttached,
  removeCheckpointAttached: mocks.removeCheckpointAttached,
  resetAttached: mocks.resetAttached,
}));
vi.mock('../../src/commands/adapters/core.js', () => ({
  localApprover: () => ({ id: 'robbe <r@example.com>', source: 'git' }),
  takeCheckpoint: mocks.takeCheckpoint,
  listCheckpoints: mocks.listCheckpoints,
  removeCheckpoint: mocks.removeCheckpoint,
  resetDev: mocks.resetDev,
}));

import { runCheckpoint, runCheckpointList, runCheckpointRemove, runReset } from '../../src/commands/history.js';

const checkpoint = {
  name: 'one', kept: false, takenAt: '2026-12-20T10:00:00.000Z', takenBy: 'robbe <r@example.com>',
  projects: [{ projectId: 'shop', designDigest: 'sha256:abc', archive: '0.waitree' }, { projectId: 'api', alias: 'api', designDigest: 'sha256:def', archive: '1.waitree' }],
};

let out: string[];
beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.resolveTarget.mockReturnValue(null);
  out = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.join(' ')); });
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { out.push(args.join(' ')); });
});
afterEach(() => vi.restoreAllMocks());

describe('wairon checkpoint', () => {
  it('takes a checkpoint as the local identity, --keep and --via passed on, and prints it with what the cap dropped', async () => {
    mocks.takeCheckpoint.mockReturnValue({ checkpoint: { ...checkpoint, via: 'claude' }, dropped: ['old'] });
    await runCheckpoint('one', true, 'claude');
    expect(mocks.takeCheckpoint).toHaveBeenCalledWith({ name: 'one', keep: true, by: 'robbe <r@example.com>', via: 'claude' });
    const text = out.join('\n');
    expect(text).toMatch(/Took checkpoint one/);
    expect(text).toMatch(/api \(api\): sha256:def/);
    expect(text).toMatch(/removed the oldest unkept checkpoint\(s\): old/);
  });

  it('asks for the default name when none is given', async () => {
    mocks.takeCheckpoint.mockReturnValue({ checkpoint, dropped: [] });
    await runCheckpoint();
    expect(mocks.takeCheckpoint).toHaveBeenCalledWith({ keep: false, by: 'robbe <r@example.com>' });
  });

  it('lists every checkpoint, or says there are none', async () => {
    mocks.listCheckpoints.mockReturnValue([]);
    await runCheckpointList();
    expect(out.join('\n')).toMatch(/No checkpoints/);
    out.length = 0;
    mocks.listCheckpoints.mockReturnValue([{ ...checkpoint, kept: true }]);
    await runCheckpointList();
    expect(out.join('\n')).toMatch(/one \[kept\] — taken 2026-12-20T10:00:00.000Z by robbe <r@example.com>; holds shop, api \(api\)/);
  });

  it('removes one checkpoint as the local identity', async () => {
    mocks.removeCheckpoint.mockReturnValue(checkpoint);
    await runCheckpointRemove('one', 'claude');
    expect(mocks.removeCheckpoint).toHaveBeenCalledWith('one', 'robbe <r@example.com>', 'claude');
    expect(out.join('\n')).toMatch(/Removed checkpoint one/);
  });

  it('forwards to the instance in an attached checkout, never touching the local one', async () => {
    const target = { url: 'https://x', projectId: 'p', token: 't' };
    mocks.resolveTarget.mockReturnValue(target);
    mocks.checkpointAttached.mockResolvedValue('Took checkpoint one on https://x');
    mocks.checkpointsAttached.mockResolvedValue('one — taken');
    mocks.removeCheckpointAttached.mockResolvedValue('Removed checkpoint one on https://x.');
    mocks.resetAttached.mockResolvedValue('Reset dev to one on https://x.');
    await runCheckpoint('one', true, 'claude');
    await runCheckpointList();
    await runCheckpointRemove('one', 'claude');
    await runReset('one', true, false, 'claude');
    expect(mocks.checkpointAttached).toHaveBeenCalledWith(target, 'one', true, 'claude');
    expect(mocks.checkpointsAttached).toHaveBeenCalledWith(target);
    expect(mocks.removeCheckpointAttached).toHaveBeenCalledWith(target, 'one', 'claude');
    expect(mocks.resetAttached).toHaveBeenCalledWith(target, 'one', true, false, 'claude');
    expect(out.join('\n')).toMatch(/Took checkpoint one on https:\/\/x[\s\S]*Reset dev to one on https:\/\/x/);
    expect(mocks.takeCheckpoint).not.toHaveBeenCalled();
    expect(mocks.listCheckpoints).not.toHaveBeenCalled();
    expect(mocks.removeCheckpoint).not.toHaveBeenCalled();
    expect(mocks.resetDev).not.toHaveBeenCalled();
  });

  it('lets an attached refusal through as an error, never printed as a reset', async () => {
    mocks.resolveTarget.mockReturnValue({ url: 'https://x', projectId: 'p', token: 't' });
    mocks.resetAttached.mockRejectedValue(new Error('Forbidden — caller may not reset this project\'s dev'));
    await expect(runReset('one')).rejects.toThrow(/may not reset/);
    expect(out.join('\n')).not.toMatch(/Reset dev to/);
  });
});

describe('wairon reset', () => {
  it('passes --discard, --dry-run and --via on, and prints a dry run as one', async () => {
    mocks.resetDev.mockReturnValue({ source: 'prod@3', projects: [{ projectId: 'shop', from: 'prod@3', key: 'f'.repeat(64), changes: { added: ['.wai/specs/types/b.yaml'], changed: ['.wai/specs/.index.yaml'], removed: [], moved: ['.wai/specs/a.yaml -> .wai/specs/types/a.yaml (changed)'] } }], discarded: true, wrote: false });
    await runReset('prod@3', true, true, 'claude');
    expect(mocks.resetDev).toHaveBeenCalledWith({ source: 'prod@3', discard: true, dryRun: true, by: 'robbe <r@example.com>', via: 'claude', identity: expect.any(Function) });
    const text = out.join('\n');
    expect(text).toMatch(/Dry run: dev would be reset to prod@3/);
    expect(text).not.toMatch(/Reset dev to/);
    expect(text).toMatch(/would discard them/);
    // What the reset would change, under the project's line.
    expect(text).toContain('    + .wai/specs/types/b.yaml');
    expect(text).toContain('    ~ .wai/specs/.index.yaml');
    expect(text).toContain('    > .wai/specs/a.yaml -> .wai/specs/types/a.yaml (changed)');
  });

  it('prints what each project was reset to', async () => {
    mocks.resetDev.mockReturnValue({ source: 'one', projects: [{ projectId: 'shop', from: 'one', approval: 'current' }, { projectId: 'api', alias: 'api', from: 'one', approval: 'current' }], discarded: false, wrote: true });
    await runReset('one');
    expect(mocks.resetDev).toHaveBeenCalledWith({ source: 'one', discard: false, dryRun: false, by: 'robbe <r@example.com>', identity: expect.any(Function) });
    const text = out.join('\n');
    expect(text).toMatch(/Reset dev to one/);
    expect(text).toMatch(/api \(api\): one/);
    expect(text).toMatch(/no new approval is owed/);
  });

  it('lets a refusal through as an error (exit non-zero)', async () => {
    mocks.resetDev.mockImplementation(() => { throw new Error('dev holds changes no checkpoint holds'); });
    await expect(runReset('one')).rejects.toThrow(/no checkpoint holds/);
  });
});

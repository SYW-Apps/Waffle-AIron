import { describe, it, expect, vi, beforeEach } from 'vitest';

// `wairon review` and `wairon approval` as the portal registers them: the finding
// numbers after the action and the --review, --reason, --undo and --review-gate
// flags reach the workflows in src/commands/approval.ts, parsed by the runner.

const approval = vi.hoisted(() => ({
  runReview: vi.fn(async () => undefined),
  runApproval: vi.fn(async () => undefined),
}));
vi.mock('../../src/commands/approval.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/commands/approval.js')>();
  return { ...actual, ...approval };
});
vi.mock('../../src/config/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config/paths.js')>();
  return { ...actual, assertProjectInitialized: () => undefined };
});

import { buildProgram } from '../../src/cli/program.js';

async function run(...argv: string[]): Promise<void> {
  const program = buildProgram();
  program.exitOverride();
  await program.parseAsync(['node', 'wairon', '--silent', ...argv]);
}

beforeEach(() => {
  for (const fn of Object.values(approval)) fn.mockClear();
});

describe('wairon review registration', () => {
  it('review with no action shows', async () => {
    await run('review');
    expect(approval.runReview).toHaveBeenCalledWith(undefined, [], {});
  });

  it('review ignore hands the numbers, --review and --reason through', async () => {
    await run('review', 'ignore', '2', '3', '--review', '2026-12-21T10:00:00.000Z', '--reason', 'false positive');
    expect(approval.runReview).toHaveBeenCalledWith('ignore', [2, 3], { review: '2026-12-21T10:00:00.000Z', reason: 'false positive' });
  });

  it('review ignore --undo hands undo through', async () => {
    await run('review', 'ignore', '--undo', '2', '--review', 'T');
    expect(approval.runReview).toHaveBeenCalledWith('ignore', [2], { review: 'T', undo: true });
  });

  it('refuses a finding number that is not a whole number from 1', async () => {
    await expect(run('review', 'ignore', '0', '--review', 'T')).rejects.toThrow(/not a finding number/);
    await expect(run('review', 'ignore', 'x', '--review', 'T')).rejects.toThrow(/not a finding number/);
    expect(approval.runReview).not.toHaveBeenCalled();
  });
});

describe('wairon approval registration', () => {
  it('--review-gate reaches the options', async () => {
    await run('approval', '--review-gate', 'critical', '--machine');
    expect(approval.runApproval).toHaveBeenCalledWith({ reviewGate: 'critical', machine: true });
  });

  it('refuses a --review-gate of note or anything else, naming the values', async () => {
    await expect(run('approval', '--review-gate', 'note')).rejects.toThrow(/--review-gate takes warning, error or critical, not "note"/);
    await expect(run('approval', '--review-gate', 'high')).rejects.toThrow(/--review-gate takes warning, error or critical/);
    expect(approval.runApproval).not.toHaveBeenCalled();
  });

  it('--notify reaches the options, and anything but on or off is refused', async () => {
    await run('approval', '--notify', 'off');
    expect(approval.runApproval).toHaveBeenCalledWith({ notify: false });
    await expect(run('approval', '--notify', 'maybe')).rejects.toThrow(/--notify takes on or off, not "maybe"/);
  });

  it('no flags shows', async () => {
    await run('approval');
    expect(approval.runApproval).toHaveBeenCalledWith({});
  });
});

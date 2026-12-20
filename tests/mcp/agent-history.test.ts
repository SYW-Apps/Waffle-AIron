import { describe, it, expect } from 'vitest';
import { checkpoint, resetDev } from '../../src/mcp/agent-history.js';

// sdd_checkpoint and sdd_reset_dev run the CLI's own `wairon checkpoint` and
// `wairon reset` unattended, as the agent (--via), and read what they printed.

const invocation = { command: 'node', args: ['cli.js'] };

function runner(output: string | Error) {
  const calls: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
  const run = (command: string, args: readonly string[], cwd: string): string => {
    calls.push({ command, args, cwd });
    if (output instanceof Error) throw output;
    return output;
  };
  return { calls, run };
}

describe('sdd_checkpoint', () => {
  it('take runs `wairon checkpoint [name] [--keep]` as the agent and answers that it wrote', async () => {
    const { calls, run } = runner('\u001b[32m✔\u001b[39m  Took checkpoint one.\n  shop: sha256:abc');
    const answer = await checkpoint('claude', 'take', 'one', true, { root: '/p', invocation, run });
    expect(calls[0]).toEqual({ command: 'node', args: ['cli.js', 'checkpoint', '--keep', '--via', 'claude', '--', 'one'], cwd: '/p' });
    expect(answer).toEqual({ succeeded: true, wrote: true, output: '✔  Took checkpoint one.\n  shop: sha256:abc' });
  });

  it('list reads only; remove needs a name and runs `checkpoint remove <name>`', async () => {
    const listed = runner('one — taken ...');
    expect(await checkpoint('claude', 'list', undefined, undefined, { root: '/p', invocation, run: listed.run })).toMatchObject({ succeeded: true, wrote: false });
    expect(listed.calls[0].args).toEqual(['cli.js', 'checkpoint', 'list']);
    await expect(checkpoint('claude', 'remove', undefined, undefined, { root: '/p', invocation, run: listed.run })).rejects.toThrow(/needs the checkpoint's name/);
    const removed = runner('Removed checkpoint one.');
    expect(await checkpoint('claude', 'remove', 'one', undefined, { root: '/p', invocation, run: removed.run })).toMatchObject({ wrote: true });
    expect(removed.calls[0].args).toEqual(['cli.js', 'checkpoint', 'remove', '--via', 'claude', '--', 'one']);
  });

  it('answers a refusal as not succeeded, with what the command printed', async () => {
    const failure = Object.assign(new Error('exit 1'), { stdout: '', stderr: 'with git a checkpoint is a commit' });
    const { run } = runner(failure);
    expect(await checkpoint('claude', 'take', undefined, undefined, { root: '/p', invocation, run })).toEqual({
      succeeded: false, wrote: false, output: 'with git a checkpoint is a commit',
    });
  });
});

describe('sdd_reset_dev', () => {
  it('runs `wairon reset <source>` with --discard, --dry-run and --via, and a dry run never wrote', async () => {
    const { calls, run } = runner('Dry run: dev would be reset to one. Nothing was written.');
    const answer = await resetDev('claude', 'one', true, true, { root: '/p', invocation, run });
    expect(calls[0].args).toEqual(['cli.js', 'reset', '--discard', '--dry-run', '--via', 'claude', '--', 'one']);
    expect(answer).toMatchObject({ succeeded: true, wrote: false });
  });

  it('answers that dev was written when the reset printed it', async () => {
    const { run } = runner('✔  Reset dev to prod@3.');
    expect(await resetDev('claude', 'prod@3', undefined, undefined, { root: '/p', invocation, run })).toMatchObject({ succeeded: true, wrote: true });
  });
});

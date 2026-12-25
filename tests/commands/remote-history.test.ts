import { describe, it, expect, vi, beforeEach } from 'vitest';

// The attached dev history commands' client hop (`wairon checkpoint` and
// `wairon reset` in a checkout attached to a hosted project): which hosted tool
// each call reaches, with what arguments, and how its answer is rendered. The
// instance itself is stood in for by the http edge.

const calls = vi.hoisted(() => ({ requests: [] as { name: string; args: Record<string, unknown> }[], answer: { content: [{ type: 'text', text: 'ok' }] } as unknown }));

vi.mock('../../src/io/index.js', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  http: {
    request: async (_url: string, init: { body: string }) => {
      const { params } = JSON.parse(init.body) as { params: { name: string; arguments: Record<string, unknown> } };
      calls.requests.push({ name: params.name, args: params.arguments });
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, result: calls.answer });
      return { ok: true, status: 200, text: async () => body };
    },
  },
}));

import { takeRemoteCheckpoint, remoteCheckpoints, removeRemoteCheckpoint, resetRemoteDev } from '../../src/commands/adapters/remote.js';
import { checkpointAttached, checkpointsAttached, removeCheckpointAttached, resetAttached } from '../../src/commands/remote.js';

const target = { url: 'https://hub.example', projectId: 'shop', token: 't' };

const checkpoint = {
  name: 'before-fix', kept: true, takenAt: '2026-12-20T10:00:00.000Z', takenBy: 'u-robbe', via: 'agent token tok-1',
  projects: [{ projectId: 'shop', designDigest: 'sha256:abc', archive: '0.waitree' }, { projectId: 'api', alias: 'api', designDigest: 'sha256:def', archive: '1.waitree' }],
};

function answer(value: unknown): void {
  calls.answer = { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

beforeEach(() => {
  calls.requests = [];
  calls.answer = { content: [{ type: 'text', text: 'ok' }] };
});

describe('the checkpoint tools over the instance', () => {
  it('takes a checkpoint through sdd_checkpoint (action take), rendering it with the names the cap dropped', async () => {
    answer({ action: 'take', taken: { checkpoint, dropped: ['old'] } });
    const text = await takeRemoteCheckpoint(target, 'before-fix', true);
    expect(calls.requests).toEqual([{ name: 'sdd_checkpoint', args: { action: 'take', name: 'before-fix', keep: true } }]);
    expect(text).toMatch(/^Took checkpoint before-fix \(kept until removed\) on https:\/\/hub\.example, by u-robbe via agent token tok-1\./);
    expect(text).toMatch(/api \(api\): sha256:def/);
    expect(text).toMatch(/removed the oldest unkept checkpoint\(s\): old/);
  });

  it('leaves the name out when none is given, so the instance takes the default', async () => {
    answer({ action: 'take', taken: { checkpoint, dropped: [] } });
    await takeRemoteCheckpoint(target, undefined, false);
    expect(calls.requests).toEqual([{ name: 'sdd_checkpoint', args: { action: 'take', keep: false } }]);
  });

  it('names the agent running it when one does, and sends none otherwise', async () => {
    answer({ action: 'take', taken: { checkpoint, dropped: [] } });
    await takeRemoteCheckpoint(target, 'one', false, 'claude');
    answer({ action: 'remove', removed: checkpoint });
    await removeRemoteCheckpoint(target, 'one', 'claude');
    await removeRemoteCheckpoint(target, 'one');
    expect(calls.requests).toEqual([
      { name: 'sdd_checkpoint', args: { action: 'take', name: 'one', keep: false, agent: 'claude' } },
      { name: 'sdd_checkpoint', args: { action: 'remove', name: 'one', agent: 'claude' } },
      { name: 'sdd_checkpoint', args: { action: 'remove', name: 'one' } },
    ]);
  });

  it('lists the checkpoints (action list), or says there are none', async () => {
    answer({ action: 'list', checkpoints: [] });
    expect(await remoteCheckpoints(target)).toMatch(/No checkpoints on the instance/);
    answer({ action: 'list', checkpoints: [checkpoint] });
    expect(await remoteCheckpoints(target)).toBe('before-fix [kept] — taken 2026-12-20T10:00:00.000Z by u-robbe via agent token tok-1; holds shop, api (api)');
    expect(calls.requests.map((r) => r.args)).toEqual([{ action: 'list' }, { action: 'list' }]);
  });

  it('removes one (action remove) with its name', async () => {
    answer({ action: 'remove', removed: checkpoint });
    expect(await removeRemoteCheckpoint(target, 'before-fix')).toBe('Removed checkpoint before-fix (it was kept) on https://hub.example.');
    expect(calls.requests).toEqual([{ name: 'sdd_checkpoint', args: { action: 'remove', name: 'before-fix' } }]);
  });

  it('raises a hosted refusal verbatim, never a success', async () => {
    calls.answer = { isError: true, content: [{ type: 'text', text: 'Forbidden — caller may not take this project\'s checkpoints: it needs project:write over it' }] };
    await expect(takeRemoteCheckpoint(target, 'x', false)).rejects.toThrow(/may not take this project's checkpoints/);
  });
});

describe('the reset over the instance', () => {
  it('calls sdd_reset_dev with the source, discard and dryRun, rendering a dry run as one', async () => {
    answer({ source: 'prod@3', projects: [{ projectId: 'shop', from: 'prod@3', key: 'f'.repeat(64), changes: { added: [], changed: [], removed: [], moved: [] } }], discarded: true, wrote: false });
    const text = await resetRemoteDev(target, 'prod@3', true, true);
    expect(calls.requests).toEqual([{ name: 'sdd_reset_dev', args: { source: 'prod@3', discard: true, dryRun: true } }]);
    expect(text).toMatch(/^Dry run: dev would be reset to prod@3 on https:\/\/hub\.example\. Nothing was written\./);
    expect(text).not.toMatch(/Reset dev to/);
    expect(text).toMatch(/would discard them/);
    expect(text).toContain('    no spec would change');
  });

  it('renders each project a written reset reset, and sends no flag that was not asked', async () => {
    answer({ source: 'before-fix', projects: [{ projectId: 'shop', from: 'before-fix' }, { projectId: 'api', alias: 'api', from: 'before-fix' }], discarded: false, wrote: true });
    const text = await resetRemoteDev(target, 'before-fix', false, false);
    expect(calls.requests).toEqual([{ name: 'sdd_reset_dev', args: { source: 'before-fix' } }]);
    expect(text).toMatch(/^Reset dev to before-fix on https:\/\/hub\.example\./);
    expect(text).toMatch(/api \(api\): before-fix/);
  });

  it('says what the instance answered of each project\'s approval, never that none is owed when one is (R1.5)', async () => {
    answer({ source: 'before-fix', projects: [{ projectId: 'shop', from: 'before-fix', approval: 'current' }], discarded: false, wrote: true });
    expect(await resetRemoteDev(target, 'before-fix', false, false)).toContain('no new approval is owed');
    answer({ source: 'before-fix', projects: [{ projectId: 'shop', from: 'before-fix', approval: 'stale' }, { projectId: 'api', alias: 'api', from: 'before-fix', approval: 'absent' }], discarded: false, wrote: true });
    const owed = await resetRemoteDev(target, 'before-fix', false, false);
    expect(owed).toMatch(/A new approval is owed: the lock record that came back with shop/);
    expect(owed).toMatch(/Never approved: api \(api\) came back with no lock record/);
    expect(owed).not.toContain('no new approval is owed');
    // An instance that answered no approval for a project is never read as current.
    answer({ source: 'before-fix', projects: [{ projectId: 'shop', from: 'before-fix' }], discarded: false, wrote: true });
    const unreported = await resetRemoteDev(target, 'before-fix', false, false);
    expect(unreported).toMatch(/The approval of shop was not reported by the reset/);
    expect(unreported).not.toContain('no new approval is owed');
    // The instance's own wording, when it answers one, is what is printed.
    answer({ source: 'before-fix', projects: [{ projectId: 'shop', from: 'before-fix', approval: 'current' }], discarded: false, wrote: true, approvalLines: [{ owed: true, text: 'Worded by the instance.' }] });
    expect(await resetRemoteDev(target, 'before-fix', false, false)).toContain('Worded by the instance.');
    // A dry run writes nothing and says nothing of the approval.
    answer({ source: 'before-fix', projects: [{ projectId: 'shop', from: 'before-fix', approval: 'stale' }], discarded: false, wrote: false });
    expect(await resetRemoteDev(target, 'before-fix', false, true)).not.toMatch(/approval/);
  });

  it('names the agent running the reset when one does', async () => {
    answer({ source: 'one', projects: [{ projectId: 'shop', from: 'one' }], discarded: false, wrote: true });
    await resetRemoteDev(target, 'one', false, true, 'claude');
    expect(calls.requests).toEqual([{ name: 'sdd_reset_dev', args: { source: 'one', dryRun: true, agent: 'claude' } }]);
  });

  it('raises a refusal verbatim (the CLI exits non-zero, never printing a reset)', async () => {
    calls.answer = { isError: true, content: [{ type: 'text', text: 'dev holds changes no checkpoint holds: take a checkpoint, or pass --discard' }] };
    await expect(resetRemoteDev(target, 'before-fix', false, false)).rejects.toThrow(/no checkpoint holds/);
  });
});

describe('the orchestrator forwards unchanged', () => {
  it('reaches the four calls through the remote adapter', async () => {
    answer({ action: 'list', checkpoints: [] });
    await checkpointAttached(target, 'one', false);
    await checkpointsAttached(target);
    await removeCheckpointAttached(target, 'one');
    await resetAttached(target, 'one', false, true);
    await checkpointAttached(target, 'one', false, 'claude');
    await removeCheckpointAttached(target, 'one', 'claude');
    await resetAttached(target, 'one', false, true, 'claude');
    expect(calls.requests).toEqual([
      { name: 'sdd_checkpoint', args: { action: 'take', name: 'one', keep: false } },
      { name: 'sdd_checkpoint', args: { action: 'list' } },
      { name: 'sdd_checkpoint', args: { action: 'remove', name: 'one' } },
      { name: 'sdd_reset_dev', args: { source: 'one', dryRun: true } },
      { name: 'sdd_checkpoint', args: { action: 'take', name: 'one', keep: false, agent: 'claude' } },
      { name: 'sdd_checkpoint', args: { action: 'remove', name: 'one', agent: 'claude' } },
      { name: 'sdd_reset_dev', args: { source: 'one', dryRun: true, agent: 'claude' } },
    ]);
  });
});

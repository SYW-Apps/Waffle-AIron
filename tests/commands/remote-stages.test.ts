import { describe, it, expect, vi, beforeEach } from 'vitest';

// The attached stage commands' client hop: which hosted tool each call reaches
// and with what arguments. The instance itself is stood in for by the http edge.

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

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promoteRemoteStage, remoteStageVersions, pruneRemoteStage, exportRemoteStage, importRemoteStage } from '../../src/commands/adapters/remote.js';
import { promoteAttached, stageVersionsAttached, pruneAttached, exportAttached, importAttached } from '../../src/commands/remote.js';

const target = { url: 'https://hub.example', projectId: 'shop', token: 't' };

beforeEach(() => {
  calls.requests = [];
  calls.answer = { content: [{ type: 'text', text: 'ok' }] };
});

describe('promoteRemoteStage', () => {
  it('with an agent calls sdd_promote_stage naming it (never the human tool)', async () => {
    await promoteRemoteStage(target, 'prod', 2, true, 'why', 'claude');
    expect(calls.requests).toEqual([{ name: 'sdd_promote_stage', args: { stage: 'prod', version: 2, dryRun: true, reason: 'why', agent: 'claude' } }]);
  });

  it('without an agent calls sdd_host_promote_stage', async () => {
    await promoteRemoteStage(target, 'prod');
    expect(calls.requests).toEqual([{ name: 'sdd_host_promote_stage', args: { stage: 'prod' } }]);
  });

  it('returns a hosted refusal as an error, never a success', async () => {
    calls.answer = { isError: true, content: [{ type: 'text', text: 'dev is not releasable' }] };
    await expect(promoteRemoteStage(target, 'prod')).rejects.toThrow(/not releasable/);
  });
});

describe('remoteStageVersions and pruneRemoteStage', () => {
  it('read sdd_stage_versions and call sdd_host_stage_prune with the stage and numbers', async () => {
    expect(await remoteStageVersions(target)).toBe('ok');
    await pruneRemoteStage(target, 'prod', [1, 3]);
    expect(calls.requests).toEqual([
      { name: 'sdd_stage_versions', args: {} },
      { name: 'sdd_host_stage_prune', args: { stage: 'prod', numbers: [1, 3] } },
    ]);
  });
});

describe('the orchestrator forwards unchanged', () => {
  it('carries the agent from --via through to sdd_promote_stage', async () => {
    await promoteAttached(target, 'prod', undefined, false, undefined, 'claude');
    await stageVersionsAttached(target);
    await pruneAttached(target, 'prod', [2]);
    expect(calls.requests.map((r) => r.name)).toEqual(['sdd_promote_stage', 'sdd_stage_versions', 'sdd_host_stage_prune']);
    expect(calls.requests[0]!.args).toMatchObject({ stage: 'prod', agent: 'claude' });
  });
});

describe('the stage export and import over the instance', () => {
  const bundle = ['version:', '  number: 2', '  stage: prod', 'archive: AQID', ''].join('\n');

  it('exportRemoteStage asks for inline delivery and decodes the bundle; exportAttached writes it to the file', async () => {
    calls.answer = { content: [{ type: 'text', text: JSON.stringify({ stage: 'prod', number: 2, delivery: 'inline', bundleBase64: Buffer.from(bundle).toString('base64') }) }] };
    expect(await exportRemoteStage(target, 'prod', 2)).toBe(bundle);
    expect(calls.requests).toEqual([{ name: 'sdd_host_stage_export', args: { stage: 'prod', number: 2, delivery: 'inline' } }]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-remote-stage-'));
    try {
      const file = path.join(dir, 'v2.yaml');
      await exportAttached(target, 'prod', 2, file);
      expect(fs.readFileSync(file, 'utf8')).toBe(bundle);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('importAttached reads the file and sends it as bundleBase64, answering the instance record', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-remote-stage-'));
    try {
      const file = path.join(dir, 'v2.yaml');
      fs.writeFileSync(file, bundle);
      calls.answer = { content: [{ type: 'text', text: JSON.stringify({ stage: 'prod', number: 2 }) }] };
      expect(JSON.parse(await importAttached(target, file))).toEqual({ stage: 'prod', number: 2 });
      expect(calls.requests).toEqual([{ name: 'sdd_host_stage_import', args: { bundleBase64: Buffer.from(bundle).toString('base64') } }]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('raises a hosted refusal of either verbatim', async () => {
    calls.answer = { isError: true, content: [{ type: 'text', text: 'Forbidden: exporting a stage version requires project:read over the project' }] };
    await expect(exportRemoteStage(target, 'prod', 2)).rejects.toThrow(/requires project:read/);
    calls.answer = { isError: true, content: [{ type: 'text', text: 'not a version this stage released' }] };
    await expect(importRemoteStage(target, bundle)).rejects.toThrow(/not a version this stage released/);
  });
});

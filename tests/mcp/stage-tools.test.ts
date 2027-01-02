import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, invalidateSpecCache } from '../../src/core/specs.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { promoteStage } from '../../src/mcp/agent-promote.js';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';
import type { SubsystemSpec } from '../../src/models/index.js';

// sdd_promote_stage runs `wairon promote` the way sdd_lock runs `wairon lock`
// (unattended, as this agent); sdd_stage_versions reads the ladder offline and
// sdd_get_status carries a Stages section. The two stage tools stay off the hosted list.

const now = '2026-12-18T10:00:00Z';
let root: string;

function project(stages: { name: string; branch?: string }[] | undefined): string {
  invalidateSpecCache();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-stage-tools-')));
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', waironMajor: WAIRON_MAJOR, name: 'shop', id: 'shop', projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {}, createdAt: now, updatedAt: now, ...(stages ? { stages } : {}),
  }));
  setProjectRoot(root);
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'shop', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  saveSpec('subsystem', { id: 'dom', name: 'dom', description: 'd', parentSystem: 'shop', publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now } as SubsystemSpec);
  invalidateSpecCache();
  setProjectRoot(root);
  return root;
}

async function connect(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'stage-test', version: '0.0.1' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

const textOf = (result: unknown): string => (result as { content: { text: string }[] }).content[0].text;

afterEach(() => {
  setProjectRoot(null);
  invalidateSpecCache();
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows */ }
});

describe('mcp_orchestrator.promoteStage', () => {
  it('runs the CLI promote as this agent, spelling every option, and strips colour codes', async () => {
    project(undefined);
    const seen: string[][] = [];
    const answer = await promoteStage('claude-code', 'sess', 'prod', 3, true, 'known', {
      root,
      invocation: { command: 'node', args: ['cli.js'] },
      run: (command, args) => { seen.push([command, ...args]); return '\u001b[32m✔\u001b[0m  Dry run: stage prod would hold version 3.'; },
    });
    expect(seen[0]).toEqual(['node', 'cli.js', 'promote', 'prod', '--revert', '3', '--dry-run', '--reason', 'known', '--via', 'claude-code', '--session', 'sess']);
    expect(answer).toEqual({ promoted: false, dryRun: true, output: '✔  Dry run: stage prod would hold version 3.' });
  });

  it('answers promoted when the CLI wrote the store', async () => {
    project(undefined);
    const answer = await promoteStage('claude-code', 'sess', 'prod', undefined, undefined, undefined, {
      root, invocation: { command: 'node', args: [] }, run: () => 'Promoted stage prod: it holds version 1 (key abc).',
    });
    expect(answer.promoted).toBe(true);
    expect(answer.dryRun).toBe(false);
  });

  it('answers not promoted with what the refusal printed', async () => {
    project(undefined);
    const answer = await promoteStage('claude-code', 'sess', 'prod', undefined, undefined, undefined, {
      root,
      invocation: { command: 'node', args: [] },
      run: () => { throw Object.assign(new Error('exit 1'), { stderr: 'with git a stage is a branch' }); },
    });
    expect(answer).toEqual({ promoted: false, dryRun: false, output: 'with git a stage is a branch' });
  });
});

describe('sdd_stage_versions and the status Stages section', () => {
  it('lists every stage of the ladder with what it holds, offline', async () => {
    project([{ name: 'dev' }, { name: 'prod' }]);
    const client = await connect(createMcpServer());
    const result = await client.callTool({ name: 'sdd_stage_versions', arguments: {} });
    expect(textOf(result)).toMatch(/- dev: where specs are locked/);
    expect(textOf(result)).toMatch(/- prod: holds nothing/);
    const data = (result as { structuredContent: { stages: { stage: string }[] } }).structuredContent;
    expect(data.stages.map((s) => s.stage)).toEqual(['dev', 'prod']);
  });

  it('sdd_get_status names the Stages when the project declares a ladder, and none for dev alone', async () => {
    project([{ name: 'dev' }, { name: 'prod' }]);
    let client = await connect(createMcpServer());
    expect(textOf(await client.callTool({ name: 'sdd_get_status', arguments: {} }))).toMatch(/Stages:\n- dev[\s\S]*- prod: holds nothing/);
    project(undefined);
    client = await connect(createMcpServer());
    expect(textOf(await client.callTool({ name: 'sdd_get_status', arguments: {} }))).not.toMatch(/Stages:/);
  });

  it('the local server advertises both stage tools', async () => {
    project(undefined);
    const client = await connect(createMcpServer());
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toContain('sdd_promote_stage');
    expect(tools).toContain('sdd_stage_versions');
  });

  it('is on the hosted tool list too: an agent uses the same tools locally and hosted', async () => {
    project(undefined);
    const client = await connect(createMcpServer({ hostedTools: true }));
    const tools = (await client.listTools()).tools.map((t) => t.name);
    expect(tools).toContain('sdd_promote_stage');
    expect(tools).toContain('sdd_stage_versions');
  });
});

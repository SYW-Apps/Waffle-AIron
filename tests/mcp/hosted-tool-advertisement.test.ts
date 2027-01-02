import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, saveSystemSpec, saveSpec } from '../../src/core/specs.js';
import type { SubsystemSpec } from '../../src/models/index.js';
import * as yaml from 'js-yaml';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';

// ---------------------------------------------------------------------------
// mcp_portal.advertiseHostedTools.
//
// The hosted data plane's twenty-three tools are ADVERTISED by this server and
// executed by nobody in it: the hosting request orchestrator intercepts them
// upstream and owns their contracts. The registrations exist so an MCP client
// can find them, which makes "which ones, and only when hosted" the whole
// behaviour — and it had no test. A stray entry on the LOCAL stdio server
// offers an agent a tool that can only ever answer that it is unavailable.
// ---------------------------------------------------------------------------

const HOSTED_TOOLS = [
  'sdd_host_await_approval',
  'sdd_host_clone_project',
  'sdd_host_commit_project',
  'sdd_host_export_tree',
  'sdd_host_get_approval_status',
  'sdd_host_import_tree',
  'sdd_host_initialize_project',
  'sdd_host_lock_project',
  'sdd_host_pack_impact',
  'sdd_host_pack_install',
  'sdd_host_pack_list',
  'sdd_host_policy_evaluate',
  'sdd_host_policy_reconcile',
  'sdd_host_produce',
  'sdd_host_promote_stage',
  'sdd_host_stage_export',
  'sdd_host_stage_import',
  'sdd_host_stage_prune',
  'sdd_host_withdraw_request',
  'sdd_landscape_get_project_surface',
  'sdd_landscape_list_reachable_project_interfaces',
  'sdd_landscape_list_reachable_projects',
  'sdd_landscape_list_visible_surfaces',
];

const ARGUMENTS_REQUIRED = new Set([
  'sdd_host_await_approval',
  'sdd_host_clone_project',
  'sdd_host_get_approval_status',
  'sdd_host_initialize_project',
  'sdd_host_pack_impact',
  'sdd_host_pack_install',
  'sdd_host_produce',
  'sdd_host_promote_stage',
  'sdd_host_stage_export',
  'sdd_host_stage_prune',
  'sdd_host_withdraw_request',
  'sdd_landscape_get_project_surface',
  'sdd_landscape_list_reachable_project_interfaces',
]);

const now = '2026-09-20T10:00:00Z';

function project(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-hosted-ads-'));
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), yaml.dump({
    schemaVersion: '1.0.0', waironMajor: WAIRON_MAJOR, name: 'hosted-ads', projectType: 'backend',
    targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {}, createdAt: now, updatedAt: now,
  }));
  setProjectRoot(root);
  return root;
}

async function connect(hostedTools: boolean): Promise<Client> {
  const server = createMcpServer(hostedTools ? { hostedTools: true } : {});
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'hosted-advertisement-test', version: '0.0.1' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

const hostedNames = (names: string[]): string[] =>
  names.filter((n) => n.startsWith('sdd_host_') || n.startsWith('sdd_landscape_')).sort();

describe('advertiseHostedTools', () => {
  let root: string;
  let client: Client | null = null;

  afterEach(async () => {
    if (client) await client.close();
    client = null;
    setProjectRoot(null);
    invalidateSpecCache();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('advertises the twenty-three hosted and landscape entries when hosted tools are on', async () => {
    root = project();
    client = await connect(true);
    const { tools } = await client.listTools();
    expect(hostedNames(tools.map((t) => t.name))).toEqual([...HOSTED_TOOLS].sort());
  });

  it('on the local development server lists every hosted entry but sdd_host_lock_project, and its status recommends it nowhere (R3.8)', async () => {
    root = project();
    // A design never approved: the status names how to approve and lock it.
    saveSystemSpec({ schemaVersion: '1.0.0', name: 'hosted-ads', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
    saveSpec('subsystem', { id: 'billing', name: 'billing', description: 'Manages invoices.', parentSystem: 'hosted-ads', publicInterfaces: [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now } as SubsystemSpec);
    invalidateSpecCache();
    const server = createMcpServer({ hostedTools: true, localDev: true });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'hosted-advertisement-test', version: '0.0.1' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(hostedNames(names)).toEqual(HOSTED_TOOLS.filter((n) => n !== 'sdd_host_lock_project').sort());
    const status = await client.callTool({ name: 'sdd_get_status', arguments: {} });
    expect(JSON.stringify(status)).not.toContain('sdd_host_lock_project');
    // The hosted server's status of the same tree names it (the control: the wording differs, not the tree).
    await client.close();
    client = await connect(true);
    expect(JSON.stringify(await client.callTool({ name: 'sdd_get_status', arguments: {} }))).toContain('sdd_host_lock_project');
  });

  // Clone phase 5: the origin diff is served on the hosted data plane too, where it
  // reads no path and reaches a source only as hosted:<id> through the record lookup.
  it('registers sdd_origin_diff on the hosted server as on the local one', async () => {
    root = project();
    client = await connect(true);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('sdd_origin_diff');
    await client.close();
    client = await connect(false);
    expect((await client.listTools()).tools.map((t) => t.name)).toContain('sdd_origin_diff');
  });

  it('advertises none of them on the local stdio server', async () => {
    root = project();
    client = await connect(false);
    const { tools } = await client.listTools();
    expect(hostedNames(tools.map((t) => t.name))).toEqual([]);
    // The rest of the surface is untouched by the switch.
    expect(tools.map((t) => t.name)).toContain('sdd_get_status');
  });

  // Only the entries whose whole input is optional reach a handler at all: the
  // SDK validates arguments first, so a tool with a required field answers a
  // schema refusal instead. These eight are enough to prove what the binding IS.
  it('binds an advertised entry to a handler that only says it is dispatched upstream', async () => {
    root = project();
    client = await connect(true);
    for (const name of HOSTED_TOOLS.filter((n) => !ARGUMENTS_REQUIRED.has(n))) {
      const result = await client.callTool({ name, arguments: {} }) as {
        isError?: boolean; content?: { type: string; text: string }[];
      };
      expect(result.isError, name).toBe(true);
      expect(result.content?.[0]?.text, name).toContain('unavailable outside a hosted request');
    }
  });

  // Tree transfer by link: the export chooses its delivery, and the import's
  // archive is optional (without it the tool hands out an upload link).
  it('advertises the transfer-by-link inputs: delivery on export, an optional archive on import', async () => {
    root = project();
    client = await connect(true);
    const { tools } = await client.listTools();
    const exp = tools.find((t) => t.name === 'sdd_host_export_tree')!;
    const imp = tools.find((t) => t.name === 'sdd_host_import_tree')!;
    const expProps = exp.inputSchema.properties as Record<string, { enum?: string[]; description?: string }>;
    expect(expProps.delivery?.enum).toEqual(['inline', 'link']);
    expect(expProps.delivery?.description).toMatch(/32 KiB/);
    expect(exp.inputSchema.required ?? []).not.toContain('delivery');
    expect(Object.keys(imp.inputSchema.properties as object)).toContain('archiveBase64');
    expect(imp.inputSchema.required ?? []).not.toContain('archiveBase64');
  });

  // Stage transfer: the export names the stage, the number and the delivery; the import's bundle is
  // optional (without it the tool hands out a stage upload link).
  it('advertises the stage transfer inputs: stage, number and delivery on export, an optional bundle on import', async () => {
    root = project();
    client = await connect(true);
    const { tools } = await client.listTools();
    const exp = tools.find((t) => t.name === 'sdd_host_stage_export')!;
    const imp = tools.find((t) => t.name === 'sdd_host_stage_import')!;
    const expProps = exp.inputSchema.properties as Record<string, { enum?: string[]; description?: string }>;
    expect(Object.keys(expProps).sort()).toEqual(['delivery', 'number', 'stage']);
    expect(expProps.delivery?.enum).toEqual(['inline', 'link']);
    expect([...(exp.inputSchema.required ?? [])].sort()).toEqual(['number', 'stage']);
    expect(Object.keys(imp.inputSchema.properties as object)).toEqual(['bundleBase64']);
    expect(imp.inputSchema.required ?? []).not.toContain('bundleBase64');
  });
});

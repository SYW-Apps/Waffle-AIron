import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import {
  saveSystemSpec, saveSpec, saveComponentSpec, saveInterfaceSpec, loadInterfaceSpec, invalidateSpecCache,
} from '../../src/core/specs.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { writeYamlFile } from '../../src/utils/yaml.js';
import type { ComponentSpec, InterfaceSpec, SubsystemSpec } from '../../src/models/index.js';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';

// ---------------------------------------------------------------------------
// sdd_derive_params (mcp_portal -> mcp_orchestrator -> mcp_core_adapter ->
// core): dry run by default; dryRun false writes; the report is structured
// content beside a readable text block.
// ---------------------------------------------------------------------------

const now = new Date().toISOString();

function books(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-mcp-derive-params-'));
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  writeYamlFile(path.join(root, '.wai', 'project.yaml'), {
    schemaVersion: '1.0.0', waironMajor: WAIRON_MAJOR, name: 'books', targets: [{ type: 'claude', outputDir: '.claude/agents', enabled: true }],
    rules: {}, extensions: { packs: [], useGlobalPacks: false }, createdAt: now, updatedAt: now,
  });
  setProjectRoot(root);
  saveSystemSpec({ schemaVersion: '1.0.0', name: 'books-sys', vision: 'v', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now });
  saveSpec('subsystem', {
    id: 'books', name: 'books', description: 'd', parentSystem: 'books-sys', publicInterfaces: [], trustedLinks: [],
    status: 'draft', createdAt: now, updatedAt: now,
  } as SubsystemSpec);
  saveComponentSpec({
    id: 'ledger', name: 'ledger', description: 'd', subsystem: 'books', componentType: 'Orchestrator', owns: [], dependsOn: [],
    createdAt: now, updatedAt: now,
  } as ComponentSpec);
  saveInterfaceSpec({
    id: 'iledger', name: 'ILedger', description: 'd', component: 'ledger', createdAt: now, updatedAt: now,
    methods: [
      { name: 'post', description: 'd', signature: 'post(id: Uuid, note?: string): void', returns: 'void' },
      { name: 'broken', description: 'd', signature: 'broken(x): void', returns: 'void' },
    ],
  } as InterfaceSpec);
  invalidateSpecCache();
  return root;
}

async function connect(server: McpServer): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'derive-params-test', version: '0.0.1' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

type ToolResult = { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: Record<string, unknown> };
const textOf = (result: ToolResult): string => result.content?.[0]?.text ?? '';

describe('sdd_derive_params', () => {
  let root: string | undefined;
  let client: Client | undefined;

  afterEach(async () => {
    try { await client?.close(); } catch { /* already gone */ }
    client = undefined;
    setProjectRoot(null);
    invalidateSpecCache();
    try { if (root) fs.rmSync(root, { recursive: true, force: true }); } catch { /* win locks */ }
    root = undefined;
  });

  const call = async (args: Record<string, unknown>): Promise<ToolResult> =>
    await client!.callTool({ name: 'sdd_derive_params', arguments: args }) as ToolResult;

  it('is published with no required input', async () => {
    root = books();
    client = await connect(createMcpServer());
    const tool = (await client.listTools()).tools.find((t) => t.name === 'sdd_derive_params');
    expect(tool).toBeDefined();
    expect(tool!.inputSchema.required ?? []).toEqual([]);
  });

  it('plans by default: the report as structured content, a readable text block, nothing written', async () => {
    root = books();
    client = await connect(createMcpServer());
    const result = await call({ replacements: { Uuid: 'uuid-value', Typo: 'string' } });
    expect(result.isError ?? false).toBe(false);
    const report = result.structuredContent as { proseOnly: number; derivable: number; adopted: number; unusedReplacements: string[] };
    expect(report).toMatchObject({ proseOnly: 2, derivable: 1, adopted: 0, unusedReplacements: ['Typo'] });
    const text = textOf(result);
    expect(text).toContain('dry run');
    expect(text).toContain('2 prose-only');
    expect(text).toContain('iledger.post(id: uuid-value, note?: string)');
    expect(text).toContain('iledger.broken');
    expect(text).toContain('Typo');
    invalidateSpecCache();
    expect(loadInterfaceSpec('iledger')!.methods[0].params).toBeUndefined();
  });

  it('writes with dryRun false and says the approval re-opens', async () => {
    root = books();
    client = await connect(createMcpServer());
    const result = await call({ replacements: { Uuid: 'uuid-value' }, dryRun: false });
    expect(result.isError ?? false).toBe(false);
    expect(result.structuredContent).toMatchObject({ derivable: 1, adopted: 1 });
    expect(textOf(result)).toContain('wairon lock');
    invalidateSpecCache();
    const post = loadInterfaceSpec('iledger')!.methods.find((m) => m.name === 'post')!;
    expect(post.params?.map((p) => p.name)).toEqual(['id', 'note']);
    expect(post.signature).toBe('post(id: uuid-value, note?: string): void');
  });

  it('answers a replacement that does not read as a tool error', async () => {
    root = books();
    client = await connect(createMcpServer());
    const result = await call({ replacements: { Uuid: 'Map<string' } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('invalid-replacement');
  });
});

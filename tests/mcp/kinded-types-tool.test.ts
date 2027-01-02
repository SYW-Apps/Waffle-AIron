import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';

// ---------------------------------------------------------------------------
// sdd_add_type over a real stdio server keeps a kinded value-object's
// discriminator and each field's `when` (the receipt, the stored spec, the
// validation), and the tool schema advertises both.
// ---------------------------------------------------------------------------

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const WAIRON_CLI = path.join(REPO_ROOT, 'src', 'cli', 'index.ts');
const now = new Date().toISOString();

describe('MCP sdd_add_type: kinded value-objects', () => {
  let projDir: string;
  let client: Client;
  const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const result: any = await client.callTool({ name, arguments: args });
    expect(!!result.isError, result.content?.[0]?.text).toBe(false);
    return result.content?.[0]?.text ?? '';
  };

  beforeAll(async () => {
    projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-mcp-kinded-'));
    fs.mkdirSync(path.join(projDir, '.wai', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(projDir, '.wai', 'project.yaml'), [
      "schemaVersion: '1.0.0'", `waironMajor: ${WAIRON_MAJOR}`, 'name: mcp-kinded',
      'targets:', '  - type: claude', '    outputDir: .claude/agents', '    enabled: true',
      `createdAt: '${now}'`, `updatedAt: '${now}'`,
    ].join('\n'));
    client = new Client({ name: 'wairon-kinded-test', version: '0.0.1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [TSX_CLI, WAIRON_CLI, 'mcp', 'serve'], cwd: projDir, stderr: 'ignore' }));
    await call('sdd_initialize_system', { name: 'Shipping', vision: 'Shipping events', targetLanguage: 'typescript' });
  }, 60_000);

  afterAll(async () => {
    try { await client?.close(); } catch { /* already gone */ }
    try { fs.rmSync(projDir, { recursive: true, force: true }); } catch { /* windows file locks */ }
  });

  it('advertises discriminator and a field when', async () => {
    const listed = await client.listTools();
    const props: any = listed.tools.find((t: any) => t.name === 'sdd_add_type')!.inputSchema.properties;
    expect(Object.keys(props)).toContain('discriminator');
    expect(Object.keys(props.fields.items.properties)).toContain('when');
  });

  it('round-trips the discriminator and when, validates clean, and reports a bad when', async () => {
    await call('sdd_add_type', { kind: 'enum', id: 'event-kind', name: 'EventKind', values: [{ name: 'picked' }, { name: 'delivered' }] });
    await call('sdd_add_type', {
      kind: 'value-object', id: 'shipment-event', name: 'ShipmentEvent', discriminator: 'kind',
      fields: [{ name: 'kind', type: 'event-kind' }, { name: 'signedBy', type: 'string', when: ['delivered'] }],
    });
    const got = JSON.parse(await call('sdd_get_spec', { kind: 'type', id: 'shipment-event' }));
    expect(got.discriminator).toBe('kind');
    expect(got.fields.find((f: any) => f.name === 'signedBy').when).toEqual(['delivered']);
    expect(await call('sdd_validate_tree', {})).not.toContain('KINDED_TYPE_INVALID');
    // A re-authoring without the discriminator is an upsert that states none: the type is no longer kinded, and says so.
    await call('sdd_add_type', {
      kind: 'value-object', id: 'shipment-event', name: 'ShipmentEvent', discriminator: 'kind',
      fields: [{ name: 'kind', type: 'event-kind' }, { name: 'signedBy', type: 'string', when: ['lost'] }],
    });
    expect(await call('sdd_validate_tree', {})).toContain('KINDED_TYPE_INVALID');
  }, 60_000);
});

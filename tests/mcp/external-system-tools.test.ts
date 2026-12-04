import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';

// ---------------------------------------------------------------------------
// The catalogue of external systems as tools (mcp_orchestrator
// setExternalSystem / removeExternalSystem), the `reaches` field of
// sdd_write_narrative, and the Catalogue section of sdd_get_status. Driven
// through the real stdio server.
// ---------------------------------------------------------------------------

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const WAIRON_CLI = path.join(REPO_ROOT, 'src', 'cli', 'index.ts');
const now = new Date().toISOString();

describe('sdd_set_external_system and sdd_remove_external_system', () => {
  let projDir: string;
  let client: Client;

  const raw = async (name: string, args: Record<string, unknown>): Promise<any> => client.callTool({ name, arguments: args });
  const call = async (name: string, args: Record<string, unknown>): Promise<any> => {
    const result = await raw(name, args);
    expect(result.isError ?? false, `tool failed: ${JSON.stringify(result.content)}`).toBe(false);
    return result;
  };
  const receipt = (result: any): any => JSON.parse(result.content[0].text);
  const entryFile = (id: string): string => path.join(projDir, '.wai', 'catalogue', `${id}.yaml`);

  beforeAll(async () => {
    projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-external-tools-'));
    fs.mkdirSync(path.join(projDir, '.wai', 'specs'), { recursive: true });
    fs.writeFileSync(path.join(projDir, '.wai', 'project.yaml'), [
      "schemaVersion: '1.0.0'", `waironMajor: ${WAIRON_MAJOR}`, 'name: external-tools', 'targets: []',
      `createdAt: '${now}'`, `updatedAt: '${now}'`,
    ].join('\n'));
    client = new Client({ name: 'wairon-external-tools-test', version: '0.0.1' });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [TSX_CLI, WAIRON_CLI, 'mcp', 'serve'],
      cwd: projDir,
      stderr: 'ignore',
    }));
    await call('sdd_initialize_system', { name: 'Couriers', vision: 'parcel tracking', targetLanguage: 'typescript' });
    await call('sdd_add_subsystem', { id: 'tracking', name: 'Tracking', description: 'The tracking service' });
  }, 90_000);

  afterAll(async () => {
    try { await client?.close(); } catch { /* already gone */ }
    try { fs.rmSync(projDir, { recursive: true, force: true }); } catch { /* windows file locks */ }
  });

  it('lists both tools', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('sdd_set_external_system');
    expect(names).toContain('sdd_remove_external_system');
    expect(names).toHaveLength(63);
  });

  it('adds, re-adds unchanged, updates and dry-runs an entry', async () => {
    const entry = { id: 'postnl', name: 'PostNL', kind: 'partner', versions: [{ id: 'v5' }, { id: 'v4', status: 'deprecated' }] };
    const dry = receipt(await call('sdd_set_external_system', { entry, dryRun: true }));
    expect(dry).toMatchObject({ id: 'postnl', action: 'added', dryRun: true });
    expect(fs.existsSync(entryFile('postnl'))).toBe(false);

    const added = receipt(await call('sdd_set_external_system', { entry }));
    expect(added).toMatchObject({ id: 'postnl', action: 'added', dryRun: false, file: '.wai/catalogue/postnl.yaml', reachedBy: [] });
    expect(fs.existsSync(entryFile('postnl'))).toBe(true);

    expect(receipt(await call('sdd_set_external_system', { entry }))).toMatchObject({ action: 'unchanged' });
    const updated = receipt(await call('sdd_set_external_system', { entry: { ...entry, docs: 'https://example.com/postnl' } }));
    expect(updated).toMatchObject({ action: 'updated' });
    expect(fs.readFileSync(entryFile('postnl'), 'utf8')).toContain('https://example.com/postnl');
  }, 60_000);

  it("refuses an entry naming the project's own code, and a malformed one, writing nothing", async () => {
    const own = await raw('sdd_set_external_system', { entry: { id: 'tracking', name: 'Tracking', kind: 'library' } });
    expect(own.isError).toBe(true);
    expect(own.content[0].text).toMatch(/own code/);
    expect(fs.existsSync(entryFile('tracking'))).toBe(false);
    const short = await raw('sdd_set_external_system', { entry: { id: 'x1', name: 'X', kind: 'library', matches: ['ab'] } });
    expect(short.isError).toBe(true);
    expect(fs.existsSync(entryFile('x1'))).toBe(false);
  });

  it('shows the catalogue in sdd_get_status, carries reaches through sdd_write_narrative, and refuses a removal while reached', async () => {
    const status = await call('sdd_get_status', {});
    expect(status.content[0].text).toMatch(/Catalogue \(\.wai\/catalogue\):/);
    expect(status.content[0].text).toMatch(/- postnl \[partner\] \(v5, v4 deprecated\) — reached by nothing/);

    await call('sdd_add_component', { id: 'carrier_adapter', subsystem: 'tracking', name: 'Carrier Adapter', componentType: 'Adapter', description: 'Reaches the carrier' });
    await call('sdd_define_interface', { id: 'icarrier_adapter', component: 'carrier_adapter', name: 'ICarrierAdapter', description: 'The carrier port', methods: [{ name: 'fetchStatus', description: 'Fetch a parcel status', params: [{ name: 'code', type: 'string' }], returns: 'string' }] });
    await call('sdd_write_narrative', { id: 'carrier_adapter_impl', name: 'Carrier Adapter Impl', description: 'impl', contract: 'icarrier_adapter', reaches: ['postnl@v5'], methods: [{ name: 'fetchStatus', detail: 'intent', intent: 'Asks the carrier for the status of the parcel.' }] });

    const spec = JSON.parse((await call('sdd_get_spec', { kind: 'implementation', id: 'carrier_adapter_impl' })).content[0].text);
    expect(spec.reaches).toEqual(['postnl@v5']);
    expect(spec).not.toHaveProperty('technologies');

    const reached = receipt(await call('sdd_set_external_system', { entry: { id: 'postnl', name: 'PostNL', kind: 'partner', versions: [{ id: 'v5' }, { id: 'v4', status: 'deprecated' }], docs: 'https://example.com/postnl' }, dryRun: true }));
    expect(reached.reachedBy).toEqual(['carrier_adapter_impl: postnl@v5']);
    expect((await call('sdd_get_status', {})).content[0].text).toMatch(/- postnl \[partner\].* — reached by carrier_adapter_impl: postnl@v5/);

    const refused = await raw('sdd_remove_external_system', { id: 'postnl' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/carrier_adapter_impl/);
    expect(fs.existsSync(entryFile('postnl'))).toBe(true);
  }, 90_000);

  it('removes an entry no implementation reaches (dry run first), refusing an unknown id', async () => {
    await call('sdd_set_external_system', { entry: { id: 'mysql', name: 'MySQL', kind: 'library' } });
    const dry = receipt(await call('sdd_remove_external_system', { id: 'mysql', dryRun: true }));
    expect(dry).toMatchObject({ id: 'mysql', action: 'removed', dryRun: true });
    expect(fs.existsSync(entryFile('mysql'))).toBe(true);
    expect(receipt(await call('sdd_remove_external_system', { id: 'mysql' }))).toMatchObject({ action: 'removed', dryRun: false });
    expect(fs.existsSync(entryFile('mysql'))).toBe(false);
    const unknown = await raw('sdd_remove_external_system', { id: 'mysql' });
    expect(unknown.isError).toBe(true);
  }, 60_000);
});

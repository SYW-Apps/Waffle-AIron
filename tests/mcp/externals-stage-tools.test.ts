import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { setProjectRoot, runWithProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache } from '../../src/core/specs.js';
import { projectOwnSurface } from '../../src/core/surface-projector.js';
import { stageStore } from '../../src/core/stage-store.js';
import { contentDigest, type StageRecord } from '../../src/models/index.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { buildPathExternalPair, type PathExternalPair } from '../helpers/reference-family.js';

// ---------------------------------------------------------------------------
// The externals tools over staged externals, through a real MCP client: a
// git-less pair, billing consuming ledger, whose stage store holds the version
// its stage answers. sdd_add_external takes a stage and pins it;
// sdd_pin_externals and sdd_get_externals_status resolve the version first;
// sdd_configure_project, with search folders, names a consumer a ladder change
// strands. Nothing on the path under test is mocked.
// ---------------------------------------------------------------------------

let pair: PathExternalPair;
let client: Client | undefined;

beforeEach(() => {
  pair = buildPathExternalPair();
  pair.setBillingConfig(['id: billing', 'name: Billing']);
  fs.appendFileSync(path.join(pair.ledger, '.wai', 'project.yaml'), ['', 'stages:', '  - name: dev', '  - name: staging', '  - name: prod', ''].join('\n'));
});

afterEach(async () => {
  await client?.close();
  client = undefined;
  setProjectRoot(null);
  invalidateSpecCache();
  try { pair.cleanup(); } catch { /* windows locks */ }
});

async function connect(root: string): Promise<Client> {
  setProjectRoot(root);
  invalidateSpecCache();
  const server = createMcpServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'externals-stage-test', version: '0.0.1' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function release(number: number): void {
  const surface = runWithProjectRoot(pair.ledger, () => {
    invalidateSpecCache();
    return projectOwnSurface('project');
  });
  const record: StageRecord = {
    stage: 'prod',
    holds: { number, stage: 'prod', key: { stateId: `s${number}`, inputs: 'i' }, from: 'staging', promotedAt: '2026-12-19T00:00:00.000Z', promotedBy: 'robbe', surface, surfaceDigest: contentDigest(surface) },
    entries: [],
  };
  runWithProjectRoot(pair.ledger, () => stageStore.writeRecord(record));
  invalidateSpecCache();
}

describe('sdd_add_external with a stage', () => {
  it('declares a staged sibling and pins it from the version its stage holds', async () => {
    release(1);
    const c = await connect(pair.billing);
    const { tools } = await c.listTools();
    const add = tools.find((t) => t.name === 'sdd_add_external')!;
    expect(Object.keys((add.inputSchema as { properties: object }).properties)).toContain('stage');
    const added: any = await c.callTool({ name: 'sdd_add_external', arguments: { alias: 'ledger', source: '../ledger', stage: 'prod' } });
    expect(added.isError ?? false).toBe(false);
    expect(added.structuredContent.declaration).toMatchObject({ stage: 'prod' });
    expect(added.structuredContent.pin).toMatchObject({ alias: 'ledger', outcome: 'pinned' });
    const lock = fs.readFileSync(path.join(pair.billing, '.wai', 'inputs.lock.yaml'), 'utf8');
    expect(lock).toMatch(/stage: prod/);
    expect(lock).toMatch(/version: 1/);
  });

  it('leaves it declared and unpinned, saying why, when the stage holds nothing yet', async () => {
    const c = await connect(pair.billing);
    const added: any = await c.callTool({ name: 'sdd_add_external', arguments: { alias: 'ledger', source: '../ledger', stage: 'prod' } });
    expect(added.isError ?? false).toBe(false);
    expect(added.structuredContent.written).toBe(true);
    expect(added.structuredContent.pin ?? null).toBeNull();
    expect(added.structuredContent.unreachable).toMatch(/holds no version yet/);
  });

  it('names the stage and version on pin and status, and moves a stage with sdd_update_external', async () => {
    release(1);
    const c = await connect(pair.billing);
    await c.callTool({ name: 'sdd_add_external', arguments: { alias: 'ledger', source: '../ledger', stage: 'prod' } });
    release(2);
    const status: any = await c.callTool({ name: 'sdd_get_externals_status', arguments: {} });
    expect(status.structuredContent.statuses[0]).toMatchObject({ alias: 'ledger', stage: 'prod', pinnedVersion: 'v1', liveVersion: 'v2', drifted: true });
    expect(status.content[0].text).toMatch(/stage prod \(pinned v1, live v2\)/);
    const pinned: any = await c.callTool({ name: 'sdd_pin_externals', arguments: {} });
    expect(pinned.structuredContent.stages).toEqual([{ alias: 'ledger', stage: 'prod', version: 'v2' }]);
    expect(pinned.content[0].text).toMatch(/\[stage prod at v2\]/);
    const moved: any = await c.callTool({ name: 'sdd_update_external', arguments: { alias: 'ledger', stage: 'staging' } });
    expect(moved.isError ?? false).toBe(false);
    expect(moved.structuredContent.pin).toMatch(/holds no version yet|unresolved/);
  });
});

describe('sdd_configure_project with search', () => {
  it('names the consumer that pins a stage the new ladder removes', async () => {
    release(1);
    const consumer = await connect(pair.billing);
    await consumer.callTool({ name: 'sdd_add_external', arguments: { alias: 'ledger', source: '../ledger', stage: 'prod' } });
    await consumer.close();
    client = undefined;
    const c = await connect(pair.ledger);
    const stages = [{ name: 'dev' }, { name: 'staging' }];
    const without: any = await c.callTool({ name: 'sdd_configure_project', arguments: { stages, dryRun: true } });
    expect(without.structuredContent.strandedConsumers).toBeUndefined();
    const searched: any = await c.callTool({ name: 'sdd_configure_project', arguments: { stages, dryRun: true, search: [pair.root] } });
    expect(searched.isError ?? false).toBe(false);
    expect(searched.structuredContent.strandedConsumers).toEqual([expect.objectContaining({ project: 'billing', alias: 'ledger', stage: 'prod' })]);
    expect(searched.content[0].text).toMatch(/Stranded consumers \(1\): billing/);
    expect(searched.structuredContent.stageNotes.join(' ')).toMatch(/"prod" is removed.*billing/);
    // A change that keeps every stage strands nobody.
    const kept: any = await c.callTool({ name: 'sdd_configure_project', arguments: { stages: [{ name: 'dev' }, { name: 'staging' }, { name: 'prod' }], dryRun: true, search: [pair.root] } });
    expect(kept.structuredContent.strandedConsumers).toEqual([]);
  });
});

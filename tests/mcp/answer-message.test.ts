import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import { saveSystemSpec, saveSpec, saveComponentSpec, invalidateSpecCache } from '../../src/core/specs.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { awaitReview } from '../../src/mcp/orchestrator.js';
import { computeApprovalId } from '../../src/core/validation.js';
import * as portal from '../../src/core/index.js';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';
import type { SubsystemSpec, ComponentSpec } from '../../src/models/index.js';

// ---------------------------------------------------------------------------
// The `message` of a structured answer: what the text tells the agent to know
// or do next and no other field says. A client can hand its agent the
// structured answer alone. The client here listed the tools first, so it also
// refuses an answer its published schema does not allow.
// ---------------------------------------------------------------------------

const now = '2027-01-01T10:00:00Z';
let root = '';
let client: Client;
let saved: string | undefined;

/** The L0 and the subsystem, the worker in both export tables or in none. */
function exportWorker(exported: boolean): void {
  saveSystemSpec({
    schemaVersion: '1.0.0', name: 'msg-sys', vision: 'a message fixture', boundaries: [], globalRequirements: [],
    publicInterfaces: exported ? [{ component: 'worker', from: 'dom', as: 'worker' }] : [], createdAt: now, updatedAt: now,
  } as never);
  saveSpec('subsystem', {
    id: 'dom', name: 'dom', description: 'the domain', parentSystem: 'msg-sys',
    publicInterfaces: exported ? [{ component: 'worker', details: 'the worker' }] : [], trustedLinks: [], status: 'draft', createdAt: now, updatedAt: now,
  } as unknown as SubsystemSpec);
}

beforeEach(async () => {
  saved = process.env.WAIRON_CONFIG_DIR;
  invalidateSpecCache();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-message-'));
  process.env.WAIRON_CONFIG_DIR = path.join(root, 'cfg');
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', waironMajor: WAIRON_MAJOR, name: 'msg-sys', id: 'msg-sys', projectType: 'backend',
    targets: [], rules: {}, createdAt: now, updatedAt: now,
  }));
  setProjectRoot(root);
  exportWorker(true);
  saveComponentSpec({
    id: 'worker', name: 'Worker', description: 'a worker component', subsystem: 'dom',
    componentType: 'Orchestrator', dependsOn: [], owns: [], status: 'draft', createdAt: now, updatedAt: now,
  } as ComponentSpec);
  saveSpec('interface', {
    id: 'iworker', name: 'Worker Interface', description: 'what the worker does', component: 'worker',
    methods: [{ name: 'work', description: 'work on it', signature: 'work(): void', returns: 'void', params: [] }],
    status: 'draft', createdAt: now, updatedAt: now,
  } as never);
  invalidateSpecCache();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'message-test', version: '0.0.1' });
  await Promise.all([createMcpServer().connect(serverTransport), client.connect(clientTransport)]);
  await client.listTools();
});

afterEach(async () => {
  await client?.close();
  setProjectRoot(null);
  invalidateSpecCache();
  if (saved === undefined) delete process.env.WAIRON_CONFIG_DIR; else process.env.WAIRON_CONFIG_DIR = saved;
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows keeps handles a moment */ }
});

const message = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
  const answer = await client.callTool({ name, arguments: args }) as { isError?: boolean; structuredContent?: { message?: unknown }; content: { text: string }[] };
  expect(answer.isError ?? false, answer.content[0]!.text).toBe(false);
  return answer.structuredContent?.message;
};

describe('the message of a structured answer', () => {
  it('says what a change of the project\'s configuration owes', async () => {
    expect(await message('sdd_set_network', { declared: true })).toMatch(/Run sdd_validate_tree.*re-locks/);
    expect(await message('sdd_update_rules', { add: { 'conformance.unclaimed': ['src/x.ts'] } })).toMatch(/the human re-locks/);
    // Nothing was written, so nothing is owed.
    expect(await message('sdd_update_rules', { add: { 'conformance.unclaimed': ['src/y.ts'] }, dryRun: true })).toBeUndefined();
    expect(await message('sdd_configure_project', { description: 'said again', dryRun: true })).toMatch(/what the lock approves|nothing the lock approves/);
  });

  it('names the export a replaced table leaves naming nothing', async () => {
    expect(await message('sdd_set_public_interfaces', { subsystem: 'dom', publicInterfaces: [] })).toMatch(/L0 export "worker".*EXPORT_INVALID/s);
  });

  it('says that consumers outside the family were not searched when a published component goes', async () => {
    expect(await message('sdd_delete_spec', { kind: 'component', id: 'worker', dryRun: true, force: true })).toMatch(/outside it were not searched/);
  });

  it('says what a review blocks, and where consumers were looked for', async () => {
    // An Orchestrator in an export table is an error, and a design with errors is not reviewed.
    exportWorker(false);
    invalidateSpecCache();
    portal.configureApproval('project', { agentReview: true });
    const report = { findings: [{ ref: 'dom/worker', text: 'the worker loses writes', severity: 'error', origin: 'new' }], checked: [{ ref: 'dom/worker', claim: 'the worker exists', evidence: 'src/worker.ts:1' }], unchecked: [] };
    expect(await message('sdd_review', { report })).toMatch(/gate in force \(error\): finding\(s\) 1 block the lock\. Fix them and start a new reviewer/);
    expect(await message('sdd_review', { report: { ...report, findings: [] } })).toMatch(/nothing blocks the lock/);
    expect(await message('sdd_list_consumers', {})).toMatch(/Only the family in reach was looked at/);
    expect(await message('sdd_list_consumers', { search: [root] })).toBeUndefined();
  });

  it('says what to do once a wait for the approval ends, approved or not', async () => {
    const said = async (): Promise<string> => ((await awaitReview(1, 'sess', {}, { pollMs: 50, progressMs: 60_000 })).structuredContent as { message: string }).message;
    expect(await said()).toMatch(/normal outcome.*end your turn.*sdd_lock/);
    const id = computeApprovalId();
    portal.approveDesign(`${id.algorithm}:${id.digest}`);
    expect(await said()).toMatch(/approved: call sdd_lock now/);
  });
});

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { setProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, specChanges } from '../../src/core/specs.js';
import { updateSpecGated } from '../../src/core/authoring.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { materializeFixtureProject, type FixtureTree } from '../rules-matrix/harness.js';

// A write says whether the findings it brings were checked: a dry run always
// rehearses, a real write only when it touches an abstraction.

const roots: string[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  setProjectRoot(null);
  invalidateSpecCache();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

const tree: FixtureTree = {
  system: { name: 'habits', vision: 'Habits.', targetLanguage: 'TypeScript' },
  subsystems: [{ id: 'habit', status: 'complete' }],
  components: [{ id: 'habit_flow', subsystem: 'habit', componentType: 'Orchestrator', status: 'complete' }],
  interfaces: [{ id: 'ihabit_flow', component: 'habit_flow', methods: [{ name: 'track', description: 'Track.', params: [], returns: 'void' }] }],
  implementations: [{
    id: 'habit_flow_impl', contract: 'ihabit_flow',
    methods: [{ name: 'track', narrative: [{ stepNumber: 1, type: 'local', description: 'Track it.' }] }],
  }],
  types: [{ id: 'cadence', kind: 'value-object', subsystem: 'habit', fields: [{ name: 'n', type: 'int' }] }],
};

function project(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-findings-checked-')));
  roots.push(root);
  materializeFixtureProject(root, tree);
  setProjectRoot(root);
  invalidateSpecCache();
  return root;
}

const ENTRY = { invokedBy: { kind: 'entry', caller: 'a person at a terminal' } };

describe('findingsChecked', () => {
  it('a dry run rehearses and reports ENTRY_ON_NON_PORTAL', () => {
    project();
    const report = updateSpecGated('component', 'habit_flow', ENTRY, true);
    expect(report.findingsChecked).toBe(true);
    expect(report.findings?.some((f) => f.includes('ENTRY_ON_NON_PORTAL'))).toBe(true);
  });

  it('a dry run of a clean delta is checked with no findings', () => {
    project();
    const report = updateSpecGated('component', 'habit_flow', { description: 'Tracks habits.' }, true);
    expect(report.findingsChecked).toBe(true);
    expect(report.findings).toEqual([]);
  });

  it('a real write that touches no abstraction is not checked and carries no findings', () => {
    project();
    const report = updateSpecGated('component', 'habit_flow', ENTRY);
    expect(report.written).toBe(true);
    expect(report.findingsChecked).toBe(false);
    expect(report.findings).toBeUndefined();
  });

  it('the tool text says the findings were not checked and names sdd_validate_tree', async () => {
    project();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'findings-checked', version: '0.0.1' });
    await Promise.all([createMcpServer().connect(serverTransport), client.connect(clientTransport)]);
    clients.push(client);
    const r = await client.callTool({ name: 'sdd_update_spec', arguments: { kind: 'component', id: 'habit_flow', delta: ENTRY } }) as { structuredContent?: Record<string, unknown>; content?: { text?: string }[] };
    const text = r.content?.map((c) => c.text ?? '').join('\n') ?? '';
    expect(text).toContain('not checked');
    expect(text).toContain('sdd_validate_tree');
    expect(r.structuredContent?.findingsChecked).toBe(false);
    expect(r.structuredContent?.findingsNote).toMatch(/Not an error.*sdd_validate_tree/);
    const dry = await client.callTool({ name: 'sdd_update_spec', arguments: { kind: 'component', id: 'habit_flow', delta: { description: 'another one' }, dryRun: true } }) as { structuredContent?: Record<string, unknown> };
    expect(dry.structuredContent?.findingsChecked).toBe(true);
    expect(dry.structuredContent?.findingsNote).toBeUndefined();
  });
});

describe('a narrative step excerpt keeps its jump fields', () => {
  it('an added branch shows onFalseStep even when its description is long', () => {
    const long = 'Check whether the habit has already been tracked today and decide what to do about it, at length.';
    const before = [{ stepNumber: 1, type: 'local', description: 'Start.' }];
    const after = [
      { stepNumber: 1, type: 'local', description: 'Start.' },
      { stepNumber: 2, type: 'if', label: 'tracked', description: long, onTrueStep: 3, onFalseStep: 4 },
    ];
    const added = specChanges(before, after, 'narrative').find((c) => c.change === 'added');
    expect(added?.after).toContain('"onFalseStep":4');
    expect(added?.after).toContain('"onTrueStep":3');
  });
});

describe('the code linkage notice', () => {
  it('a description-only change naming a linkage field in prose is not a linkage change', () => {
    project();
    const report = updateSpecGated('implementation', 'habit_flow_impl', {
      methods: [{ name: 'track', description: 'Tracks it; the sourcePath: and symbol: are set elsewhere.' }],
    });
    expect(report.notices.join('\n')).not.toContain('changed code linkage');
  });

  it('a real sourcePath change still says so', () => {
    project();
    const report = updateSpecGated('implementation', 'habit_flow_impl', { sourcePath: 'src/habit.ts' });
    expect(report.notices.join('\n')).toContain('changed code linkage');
  });
});

describe('unsetting the group of a type that sits outside its group folder', () => {
  it('removes group from the file when the receipt says so', async () => {
    const root = project();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'findings-checked-group', version: '0.0.1' });
    await Promise.all([createMcpServer().connect(serverTransport), client.connect(clientTransport)]);
    clients.push(client);
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }) as Promise<{ isError?: boolean; content?: { text?: string }[] }>;
    expect((await call('sdd_add_group', { id: 'cadences', name: 'Cadences', subsystem: 'habit' })).isError ?? false).toBe(false);
    await call('sdd_update_spec', { kind: 'type', id: 'cadence', delta: { group: 'cadences' } });
    invalidateSpecCache();
    // Move the file out of the group folder by hand: TYPE_GROUP_MISPLACED.
    const specs = path.join(root, '.wai', 'specs');
    const find = (dir: string): string | undefined => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { const hit = find(p); if (hit) return hit; } else if (e.name === 'cadence.yaml') return p;
      }
      return undefined;
    };
    const grouped = find(specs)!;
    const home = path.join(specs, 'types', 'cadence.yaml');
    fs.mkdirSync(path.dirname(home), { recursive: true });
    fs.renameSync(grouped, home);
    invalidateSpecCache();
    expect((yaml.load(fs.readFileSync(home, 'utf8')) as Record<string, unknown>).group).toBe('cadences');
    const r = await call('sdd_update_spec', { kind: 'type', id: 'cadence', delta: { unset: ['group'] } });
    const text = r.content?.map((c) => c.text ?? '').join('\n') ?? '';
    invalidateSpecCache();
    const onDisk = yaml.load(fs.readFileSync(find(specs)!, 'utf8')) as Record<string, unknown>;
    if (/group/.test(text) && !r.isError && !/No change/.test(text)) expect('group' in onDisk, text).toBe(false);
    expect('group' in onDisk).toBe(false);
  });
});

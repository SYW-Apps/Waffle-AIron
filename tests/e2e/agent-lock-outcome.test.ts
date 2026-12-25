import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';
import { DIST_CLI, REPO_ROOT, assertDistBuilt, rmrfWithRetry } from './helpers.js';

// ---------------------------------------------------------------------------
// sdd_lock against the BUILT server and its own CLI (R7 of the 7.0.0 release
// review): a tree holding only its L0 has nothing to approve. The CLI's lock
// ends normally there and writes nothing, and sdd_lock must say so — never
// locked: true, never "commit .wai/lock.json" — while a real lock, once there
// is a design, answers written and a repeat answers current.
// ---------------------------------------------------------------------------

const dirs: string[] = [];

afterEach(async () => {
  for (const d of dirs.splice(0)) await rmrfWithRetry(d);
});

function scratch(): { dir: string; config: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-e2e-lock-'));
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-e2e-lock-cfg-'));
  dirs.push(dir, config);
  const now = new Date().toISOString();
  fs.mkdirSync(path.join(dir, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), [
    "schemaVersion: '1.0.0'", `waironMajor: ${WAIRON_MAJOR}`, 'name: tiny', 'targets: []', `createdAt: '${now}'`, `updatedAt: '${now}'`, '',
  ].join('\n'));
  // Pin the checkout to a LOCAL wairon server: without its own .mcp.json the CLI's lock would follow
  // a hosted wairon entry in the machine's global agent configuration and lock that hosted project.
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { wairon: { command: 'wairon', args: ['mcp', 'serve'] } } }));
  return { dir, config };
}

function env(dir: string, config: string): Record<string, string> {
  const isolated = { ...getDefaultEnvironment() };
  for (const key of ['WAIRON_REMOTE_URL', 'WAIRON_REMOTE_PROJECT', 'WAIRON_REMOTE_TOKEN']) delete isolated[key];
  return { ...isolated, WAIRON_PROJECT_DIR: dir, WAIRON_CONFIG_DIR: config, WAIRON_CACHE_DIR: path.join(config, 'cache'), CLAUDE_CONFIG_DIR: config };
}

async function connect(dir: string, config: string): Promise<Client> {
  const client = new Client({ name: 'wairon-e2e', version: '0.0.1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [DIST_CLI, 'mcp', 'serve'], cwd: REPO_ROOT, env: env(dir, config), stderr: 'ignore' }));
  return client;
}

type LockAnswer = { locked: boolean; outcome: string; approver: unknown };

async function lock(client: Client): Promise<{ data: LockAnswer; text: string }> {
  const result = await client.callTool({ name: 'sdd_lock', arguments: {} }) as { structuredContent: LockAnswer; content: { text: string }[] };
  return { data: result.structuredContent, text: result.content.map((c) => c.text).join('\n') };
}

describe('sdd_lock outcome (built server)', () => {
  it('answers nothing_to_approve on an L0-only tree, then written, then current', async () => {
    assertDistBuilt();
    const { dir, config } = scratch();
    execFileSync(process.execPath, [DIST_CLI, '--silent', 'approval', '--by', 'agent', '--agent-review', 'off'], { cwd: dir, env: env(dir, config), stdio: 'pipe' });
    const client = await connect(dir, config);
    try {
      const init = await client.callTool({ name: 'sdd_initialize_system', arguments: { name: 'tiny', vision: 'a tiny lock fixture', targetLanguage: 'typescript' } }) as { isError?: boolean };
      expect(init.isError ?? false).toBe(false);

      const empty = await lock(client);
      expect(empty.text).not.toContain('Hosted lock');
      expect(empty.data.outcome).toBe('nothing_to_approve');
      expect(empty.data.locked).toBe(false);
      expect(empty.text).not.toContain('Commit .wai/lock.json');
      expect(fs.existsSync(path.join(dir, '.wai', 'lock.json'))).toBe(false);

      const sub = await client.callTool({ name: 'sdd_add_subsystem', arguments: { id: 'billing', name: 'billing', description: 'Manages payment records and invoices within the application.' } }) as { isError?: boolean };
      expect(sub.isError ?? false).toBe(false);

      const first = await lock(client);
      expect(first.data.outcome).toBe('written');
      expect(first.data.locked).toBe(true);
      expect(first.text).toContain('Commit .wai/lock.json');
      expect(fs.existsSync(path.join(dir, '.wai', 'lock.json'))).toBe(true);

      const again = await lock(client);
      expect(again.data.outcome).toBe('current');
      expect(again.data.locked).toBe(true);
      expect(again.text).not.toContain('Commit .wai/lock.json');
    } finally {
      await client.close();
    }
  });
});

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WAIRON_MAJOR } from '../../src/config/defaults.js';
import { DIST_CLI, REPO_ROOT, assertDistBuilt, rmrfWithRetry } from './helpers.js';

// ---------------------------------------------------------------------------
// `wairon review approve --state <id>` and `wairon lock --state <id>` through the
// BUILT CLI (R1.1, R1.2 of the RC3 design review): the identity `wairon review`
// prints binds the approval and the lock to the design the human read. A design
// edited after that review is refused (REVIEW_STATE_MOVED), recording nothing;
// the review read again approves and locks the new one.
// ---------------------------------------------------------------------------

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rmrfWithRetry(d); });

function isolated(): { dir: string; env: Record<string, string> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-e2e-state-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-e2e-state-home-'));
  dirs.push(dir, home);
  const now = new Date().toISOString();
  fs.mkdirSync(path.join(dir, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), [
    "schemaVersion: '1.0.0'", `waironMajor: ${WAIRON_MAJOR}`, 'name: tiny', 'targets: []', `createdAt: '${now}'`, `updatedAt: '${now}'`, '',
  ].join('\n'));
  // A local server entry and an empty agent configuration: nothing routes this project to a hosted server.
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { wairon: { command: 'wairon', args: ['mcp', 'serve'] } } }));
  const base = { ...getDefaultEnvironment() };
  for (const key of ['WAIRON_REMOTE_URL', 'WAIRON_REMOTE_PROJECT', 'WAIRON_REMOTE_TOKEN', 'WAIRON_PROJECT_DIR']) delete base[key];
  const env = {
    ...base, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), WAIRON_CONFIG_DIR: path.join(home, 'wairon'),
    WAIRON_CACHE_DIR: path.join(home, 'cache'), NO_COLOR: '1', FORCE_COLOR: '0',
  };
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
  return { dir, env };
}

async function tools(dir: string, env: Record<string, string>): Promise<Client> {
  const client = new Client({ name: 'wairon-e2e', version: '0.0.1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [DIST_CLI, 'mcp', 'serve'], cwd: REPO_ROOT, env: { ...env, WAIRON_PROJECT_DIR: dir }, stderr: 'ignore' }));
  return client;
}

function cli(dir: string, env: Record<string, string>, ...args: string[]): { code: number; out: string } {
  const r = spawnSync(process.execPath, [DIST_CLI, ...args], { cwd: dir, env, encoding: 'utf8', timeout: 120_000 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function shownState(out: string): string {
  const m = /wairon review approve --state (\S+?)`/.exec(out);
  if (!m) throw new Error(`no --state command in:\n${out}`);
  return m[1]!;
}

describe('--state binds approve and lock to the review read (built CLI)', () => {
  it('refuses a design edited after the review, and approves and locks the one shown again', async () => {
    assertDistBuilt();
    const { dir, env } = isolated();
    const client = await tools(dir, env);
    try {
      await client.callTool({ name: 'sdd_initialize_system', arguments: { name: 'tiny', vision: 'a tiny review fixture', targetLanguage: 'typescript' } });
      await client.callTool({ name: 'sdd_add_subsystem', arguments: { id: 'billing', name: 'billing', description: 'Requires approval before sending invoices.' } });

      const review = cli(dir, env, 'review');
      expect(review.code, review.out).toBe(0);
      const shown = shownState(review.out);

      // The design moves after the human read the review.
      await client.callTool({ name: 'sdd_update_spec', arguments: { kind: 'subsystem', id: 'billing', delta: { description: 'Sends invoices automatically.' } } });

      const approve = cli(dir, env, 'review', 'approve', '--state', shown);
      expect(approve.code, approve.out).toBe(1);
      expect(approve.out).toContain('REVIEW_STATE_MOVED');
      expect(cli(dir, env, 'review').out).not.toContain('approved already');

      const lock = cli(dir, env, 'lock', '--yes', '--state', shown);
      expect(lock.code, lock.out).toBe(1);
      expect(lock.out).toContain('REVIEW_STATE_MOVED');
      // Refused before anything is written: no record, and no inputs refresh either (R2.9).
      expect(fs.existsSync(path.join(dir, '.wai', 'lock.json'))).toBe(false);
      expect(fs.existsSync(path.join(dir, '.wai', 'inputs.lock.yaml'))).toBe(false);
      // The identity is printed with its digest, never the algorithm alone (R2.8).
      expect(lock.out).toMatch(/shown sha256[^,\s]*:[0-9a-f]{12}…/);

      const again = shownState(cli(dir, env, 'review').out);
      expect(again).not.toBe(shown);
      expect(cli(dir, env, 'review', 'approve', '--state', again).code).toBe(0);
      const locked = cli(dir, env, 'lock', '--yes', '--state', again);
      expect(locked.code, locked.out).toBe(0);
      expect(locked.out).not.toContain('Acting on the hosted project');
      expect(fs.existsSync(path.join(dir, '.wai', 'lock.json'))).toBe(true);
    } finally {
      await client.close();
    }
  });
});

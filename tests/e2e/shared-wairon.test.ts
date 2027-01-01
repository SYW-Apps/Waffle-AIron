import { describe, it, expect, afterEach, beforeAll, beforeEach } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { assertDistBuilt, callTool, DIST_CLI, rmrfWithRetry, type ToolOutcome } from './helpers.js';

// ---------------------------------------------------------------------------
// The shared wairon as AI tools meet it, built: `wairon mcp serve` with shared
// mode on, each session relayed to the one shared process and served there on
// the thread of its project. An idle session costs its relay and nothing else;
// its next call goes on as if it had never stopped; and a session follows its
// client's workspace to the thread of the project it works in.
// ---------------------------------------------------------------------------

let base = '';
let clients: Client[] = [];
let children: ChildProcess[] = [];

beforeAll(() => assertDistBuilt());
beforeEach(() => { base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-shr-'))); });
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => { /* gone */ });
  for (const c of children.splice(0)) c.kill();
  // Every shared wairon of this test ends by itself within its idle period.
  await until('the shared wairon ended', () => tokens().length === 0, 20_000);
  await rmrfWithRetry(base);
});

const runFolder = (): string => (process.platform === 'win32' ? path.join(base, 'local', 'wairon', 'run') : path.join(base, 'local', 'wairon'));
const files = (ending: string): string[] => { try { return fs.readdirSync(runFolder()).filter((n) => n.endsWith(ending)); } catch { return []; } };
/** The token file of a running shared wairon: gone once it ended. */
const tokens = (): string[] => files('.token');

async function until(what: string, holds: () => boolean, boundMs = 10_000): Promise<void> {
  const deadline = Date.now() + boundMs;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error(`not within ${boundMs} ms: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** The environment of a session: shared mode on, short countdowns, and every folder wairon could read its own. */
function environment(): Record<string, string> {
  const env: Record<string, string> = { ...getDefaultEnvironment(), WAIRON_MCP_SHARED: '1', WAIRON_SHARED_PARK: '1s', WAIRON_SHARED_THREAD_LINGER: '1s', WAIRON_SHARED_IDLE: '1s', WAIRON_NO_PLUGIN_DETECT: '1' };
  for (const [name, dir] of [['HOME', 'home'], ['USERPROFILE', 'home'], ['LOCALAPPDATA', 'local'], ['XDG_RUNTIME_DIR', 'local'], ['WAIRON_CONFIG_DIR', 'cfg'], ['CLAUDE_CONFIG_DIR', 'claude'], ['WAIRON_CACHE_DIR', 'cache']] as const) {
    env[name] = path.join(base, dir);
    fs.mkdirSync(env[name]!, { recursive: true });
  }
  return env;
}

const dated = "createdAt: '2027-01-01T00:00:00.000Z'\nupdatedAt: '2027-01-01T00:00:00.000Z'\n";
/** A project with an L0 and a pack that declares one practice. */
function project(id: string): string {
  const root = path.join(base, id);
  fs.mkdirSync(path.join(root, '.wai', 'specs', 'types'), { recursive: true });
  fs.mkdirSync(path.join(root, '.wai', 'packs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'packs', 'ways.yaml'), 'name: ways\nversion: 1.0.0\npractices:\n  - id: test-first\n    description: Tests first.\n    guidance: Write the test first.\n');
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), `name: ${id}\nid: ${id}\nschemaVersion: 1.0.0\nwaironMajor: 7\nprojectType: backend\nextensions:\n  packs:\n    - .wai/packs/ways.yaml\n${dated}`);
  fs.writeFileSync(path.join(root, '.wai', 'specs', '.index.yaml'), `name: ${id}\nvision: v\ndescription: d\nboundaries: []\nrequirements: []\ntargetLanguage: typescript\nstatus: draft\n${dated}`);
  return root;
}

interface Session { client: Client; said: () => string; tool: (name: string, args?: Record<string, unknown>) => Promise<ToolOutcome> }

/** An AI tool's session launched in a folder, its workspace roots (when it has any) named to the server that asks. */
async function session(cwd: string, roots?: string[]): Promise<Session> {
  const client = new Client({ name: 'e2e', version: '1' }, { capabilities: roots ? { roots: { listChanged: true } } : {} });
  if (roots) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: roots.map((dir) => ({ uri: pathToFileURL(dir).href })) }));
  const transport = new StdioClientTransport({ command: process.execPath, args: [DIST_CLI, 'mcp', 'serve'], cwd, env: environment(), stderr: 'pipe' });
  let said = '';
  transport.stderr!.on('data', (c: Buffer) => { said += c.toString('utf8'); });
  clients.push(client);
  await client.connect(transport);
  return { client, said: () => said, tool: (name, args = {}) => callTool(client, name, args) };
}

/** The process ids of the shared wairons a session was relayed to, one per connection, and the projects they announced. */
const relays = (s: Session): { pid: string; project: string }[] =>
  [...s.said().matchAll(/relayed to the shared wairon \(process (\d+), log [^)]*\): \S+ — project (\S+) at/g)].map((m) => ({ pid: m[1]!, project: m[2]! }));
const type = (id: string) => ({ id, name: id, kind: 'value-object', description: 'd', fields: [{ name: 'f', type: 'string', description: 'x' }] });
const types = (root: string): string[] => fs.readdirSync(path.join(root, '.wai', 'specs', 'types')).sort();
const practices = (r: ToolOutcome): unknown => (r.json as { session?: unknown } | undefined)?.session;

describe('the shared wairon, built', () => {
  it('serves the sessions of two projects from one process, and an idle one costs its relay alone until its next call', async () => {
    const a = await session(project('first'));
    const b = await session(project('second'));
    expect(a.said()).not.toMatch(/in its own process/);
    expect(new Set([...relays(a), ...relays(b)].map((r) => r.pid)).size).toBe(1);
    const picked = await a.tool('sdd_use_practices', { add: ['test-first'] });
    expect(practices(picked), picked.text).toEqual(['test-first']);
    // The park, the linger and the idle period: nothing is left of the shared wairon while both sessions stand open.
    await until('the shared wairon ended', () => tokens().length === 0, 15_000);
    const before = relays(a).length;
    // The next call goes on where the session was: the same project, its practices kept, nothing shown to the client.
    expect(practices(await a.tool('sdd_use_practices'))).toEqual(['test-first']);
    expect((await a.tool('sdd_add_type', type('after_the_park'))).ok).toBe(true);
    expect(types(path.join(base, 'first'))).toEqual(['after_the_park.yaml']);
    expect(relays(a).length).toBe(before + 1);
    expect(relays(a).at(-1)!.pid).not.toBe(relays(a)[0]!.pid);
    expect(a.said()).not.toMatch(/dropped|in its own process/);
  }, 90_000);

  it('follows the client\'s workspace to its project\'s thread, and back there after every park', async () => {
    const launch = project('launch');
    const workspace = project('workspace');
    const s = await session(launch, [workspace]);
    expect((await s.tool('sdd_add_type', type('first_write'))).ok).toBe(true);
    await until('the move', () => relays(s).at(-1)?.project === 'workspace');
    // Parked, then opened again on the next call: that call already runs in the workspace's project.
    await until('the shared wairon ended', () => tokens().length === 0, 15_000);
    expect((await s.tool('sdd_add_type', type('after_the_park'))).ok).toBe(true);
    expect(types(workspace)).toContain('after_the_park.yaml');
    expect(types(launch)).not.toContain('after_the_park.yaml');
    expect(relays(s).at(-1)!.project).toBe('workspace');
    const moves = relays(s).length;
    expect((await s.tool('sdd_get_status')).ok).toBe(true);
    expect(relays(s)).toHaveLength(moves);
  }, 90_000);

  it('goes on after the shared wairon is gone without a word', async () => {
    const s = await session(project('solo'));
    expect((await s.tool('sdd_get_status')).ok).toBe(true);
    process.kill(Number(relays(s)[0]!.pid));
    await until('the drop', () => /dropped/.test(s.said()));
    expect((await s.tool('sdd_add_type', type('after_the_drop'))).ok).toBe(true);
    expect(types(path.join(base, 'solo'))).toEqual(['after_the_drop.yaml']);
    expect(relays(s)).toHaveLength(2);
  }, 90_000);

  it('a relay takes at most 15 MB more memory than a Node process that does nothing', async () => {
    const report = path.join(base, 'report.cjs');
    fs.writeFileSync(report, "const fs = require('fs'); const out = process.env.RSS_FILE + '-' + process.pid; setInterval(() => fs.writeFileSync(out, String(process.memoryUsage().rss)), 250).unref();\n");
    const idle = path.join(base, 'idle.cjs');
    fs.writeFileSync(idle, 'process.stdin.resume();\n');
    const env = { ...environment(), RSS_FILE: path.join(base, 'rss'), WAIRON_SHARED_PARK: '1h' };
    const start = (args: string[]): ChildProcess => {
      const c = spawn(process.execPath, ['-r', report, ...args], { cwd: project('memory'), env, stdio: ['pipe', 'pipe', 'pipe'] });
      children.push(c);
      return c;
    };
    const node = start([idle]);
    const relay = start([DIST_CLI, 'mcp', 'serve']);
    let said = '';
    let out = '';
    relay.stderr!.on('data', (c: Buffer) => { said += c.toString('utf8'); });
    relay.stdout!.on('data', (c: Buffer) => { out += c.toString('utf8'); });
    relay.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } } })}\n`);
    relay.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`);
    await until('the tool list', () => out.includes('"id":1'), 30_000);
    expect(said).toMatch(/relayed to the shared wairon/);
    await new Promise((r) => setTimeout(r, 1_500));
    const rss = (c: ChildProcess): number => Number(fs.readFileSync(path.join(base, `rss-${c.pid}`), 'utf8')) / (1024 * 1024);
    const [idleMb, relayMb] = [rss(node), rss(relay)];
    relay.stdin!.end();
    expect(relayMb - idleMb, `relay ${relayMb.toFixed(1)} MB, idle node ${idleMb.toFixed(1)} MB`).toBeLessThanOrEqual(15);
  }, 90_000);
});

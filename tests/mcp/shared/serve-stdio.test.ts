import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// ---------------------------------------------------------------------------
// `wairon mcp serve` run from source through the thin dispatcher, shared mode
// off: the session is served in its own process exactly as before the shared
// wairon — the binding announced on stderr, the MCP server answering on stdout,
// and no run folder touched. Every folder the CLI could read is a fresh one.
// ---------------------------------------------------------------------------

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const WAIRON_CLI = path.join(REPO_ROOT, 'src', 'cli', 'index.ts');

let base = '';
let child: ChildProcess | null = null;

afterEach(() => {
  if (child && child.exitCode === null) child.kill();
  child = null;
  if (base) fs.rmSync(base, { recursive: true, force: true });
  base = '';
});

describe('wairon mcp serve, shared mode off', () => {
  it('serves the session in its own process as before', async () => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-serve-')));
    const folder = (name: string): string => { const p = path.join(base, name); fs.mkdirSync(p); return p; };
    const [home, cfg, claude, local, work] = ['home', 'cfg', 'claude', 'local', 'work'].map(folder) as [string, string, string, string, string];
    const env: NodeJS.ProcessEnv = {
      ...process.env, HOME: home, USERPROFILE: home, WAIRON_CONFIG_DIR: cfg, CLAUDE_CONFIG_DIR: claude,
      LOCALAPPDATA: local, XDG_RUNTIME_DIR: local, WAIRON_NO_PLUGIN_DETECT: '1',
    };
    delete env['WAIRON_MCP_SHARED'];
    delete env['WAIRON_PROJECT_DIR'];
    const proc = spawn(process.execPath, [TSX_CLI, WAIRON_CLI, 'mcp', 'serve'], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
    child = proc;
    let out = '';
    let err = '';
    proc.stdout!.on('data', (c: Buffer) => { out += c.toString('utf8'); });
    proc.stderr!.on('data', (c: Buffer) => { err += c.toString('utf8'); });
    proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })}\n`);
    const answer = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => { clearInterval(iv); reject(new Error(`no initialize answer; stderr:\n${err}`)); }, 90_000);
      const iv = setInterval(() => {
        for (const line of out.split('\n')) {
          try {
            const m = JSON.parse(line) as Record<string, unknown>;
            if (m['id'] === 'init' && 'result' in m) { clearInterval(iv); clearTimeout(timer); resolve(m); return; }
          } catch { /* a partial line */ }
        }
      }, 50);
    });
    expect(answer).toMatchObject({ result: { serverInfo: { name: 'wairon' } } });
    expect(err).toMatch(/^\[wairon mcp\] v\S+ — project work at .* \[via cwd \(no project binds this folder\)\] \(\.wai NOT found/m);
    expect(err).not.toMatch(/relayed|shared wairon/);
    proc.stdin!.end();
    await new Promise((resolve) => proc.once('exit', resolve));
    // No endpoint was computed: the run folder was never made.
    expect(fs.existsSync(path.join(local, 'wairon'))).toBe(false);
  }, 120_000);
});

describe('wairon mcp serve served here, when its client goes away', () => {
  it('exits with code 0 within seconds once stdin closes after the session was initialized', async () => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-serve-exit-')));
    const folder = (name: string): string => { const p = path.join(base, name); fs.mkdirSync(p); return p; };
    const [home, cfg, claude, local, work] = ['home', 'cfg', 'claude', 'local', 'work'].map(folder) as [string, string, string, string, string];
    const env: NodeJS.ProcessEnv = {
      ...process.env, HOME: home, USERPROFILE: home, WAIRON_CONFIG_DIR: cfg, CLAUDE_CONFIG_DIR: claude,
      LOCALAPPDATA: local, XDG_RUNTIME_DIR: local, WAIRON_NO_PLUGIN_DETECT: '1',
    };
    delete env['WAIRON_MCP_SHARED'];
    delete env['WAIRON_PROJECT_DIR'];
    const proc = spawn(process.execPath, [TSX_CLI, WAIRON_CLI, 'mcp', 'serve'], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
    child = proc;
    let out = '';
    let err = '';
    proc.stdout!.on('data', (c: Buffer) => { out += c.toString('utf8'); });
    proc.stderr!.on('data', (c: Buffer) => { err += c.toString('utf8'); });
    const exited = new Promise<number | null>((resolve) => proc.once('exit', (code) => resolve(code)));
    proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })}\n`);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { clearInterval(iv); reject(new Error(`no initialize answer; stderr:\n${err}`)); }, 90_000);
      const iv = setInterval(() => {
        if (/"id":"init"/.test(out)) { clearInterval(iv); clearTimeout(timer); resolve(); }
      }, 50);
    });
    proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    // The client goes away: it closes stdin, and sends no signal.
    const closedAt = Date.now();
    proc.stdin!.end();
    const code = await Promise.race([exited, new Promise<'alive'>((resolve) => setTimeout(() => resolve('alive'), 10_000))]);
    expect(code).toBe(0);
    expect(Date.now() - closedAt).toBeLessThan(10_000);
  }, 120_000);

  it('hands over an answer larger than a pipe holds before it exits, to a client that closed its end and reads on', async () => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-serve-whole-')));
    const folder = (name: string): string => { const p = path.join(base, name); fs.mkdirSync(p); return p; };
    const [home, cfg, claude, local, work] = ['home', 'cfg', 'claude', 'local', 'work'].map(folder) as [string, string, string, string, string];
    const env: NodeJS.ProcessEnv = {
      ...process.env, HOME: home, USERPROFILE: home, WAIRON_CONFIG_DIR: cfg, CLAUDE_CONFIG_DIR: claude,
      LOCALAPPDATA: local, XDG_RUNTIME_DIR: local, WAIRON_NO_PLUGIN_DETECT: '1',
    };
    delete env['WAIRON_MCP_SHARED'];
    delete env['WAIRON_PROJECT_DIR'];
    const proc = spawn(process.execPath, [TSX_CLI, WAIRON_CLI, 'mcp', 'serve'], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
    child = proc;
    const exited = new Promise<number | null>((resolve) => proc.once('exit', (code) => resolve(code)));
    const says = (message: object): string => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`;
    proc.stdin!.end(says({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
      + says({ method: 'notifications/initialized' }) + says({ id: 2, method: 'tools/list' }));
    // The client reads only later: the pipe fills meanwhile.
    await new Promise((resolve) => { proc.stderr!.once('data', () => setTimeout(resolve, 2_000)); });
    let out = '';
    proc.stdout!.on('data', (c: Buffer) => { out += c.toString('utf8'); });
    expect(await exited).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const answer = out.split('\n').find((line) => line.includes('"id":2')) ?? '';
    expect(Buffer.byteLength(answer)).toBeGreaterThan(70_000);
    expect((JSON.parse(answer) as { result: { tools: unknown[] } }).result.tools.length).toBeGreaterThan(50);
  }, 120_000);
});

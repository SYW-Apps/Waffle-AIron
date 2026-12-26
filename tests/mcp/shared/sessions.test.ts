import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

// ---------------------------------------------------------------------------
// mcp_session_supervisor.serveShared with the endpoint portal, in this process:
// a session is admitted only after both proofs, its server answers on the
// connection, a wrong proof is refused, and what a closed session opened is
// released after the grace period — unless the session came back. The log
// redirect and the validator's limits are stood in for; everything else is real.
// ---------------------------------------------------------------------------

const released = vi.hoisted(() => ({ sessions: [] as string[], roots: [] as unknown[], limits: [] as unknown[] }));

vi.mock('../../../src/mcp/adapters/core.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  releaseSession: (session: string) => { released.sessions.push(session); return { roots: [`/root/${session}`], keep: [], session }; },
}));
vi.mock('../../../src/mcp/adapters/validator.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  releaseRoot: (release: unknown) => { released.roots.push(release); },
  limitValidation: (limits: unknown) => { released.limits.push(limits); },
}));
vi.mock('../../../src/mcp/shared/server-adapter.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  redirectLog: () => 'the-log-file',
}));

const { McpSessionSupervisor } = await import('../../../src/mcp/shared/sessions.js');
const { handleConnection } = await import('../../../src/mcp/shared/listener.js');
const adapter = await import('../../../src/mcp/shared/server-adapter.js');

const savedEnv = { ...process.env };
const savedCwd = process.cwd();
let dirs: string[] = [];
let sockets: net.Socket[] = [];

beforeEach(() => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-sessions-')));
  dirs.push(base);
  process.env['LOCALAPPDATA'] = base;
  process.env['XDG_RUNTIME_DIR'] = base;
  process.env['WAIRON_CONFIG_DIR'] = base;
  process.env['WAIRON_SHARED_RELEASE_GRACE'] = '1s';
  process.env['WAIRON_SHARED_IDLE'] = '1h';
  released.sessions = []; released.roots = []; released.limits = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  for (const s of sockets) s.destroy();
  sockets = [];
  process.chdir(savedCwd);
  vi.restoreAllMocks();
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  for (const dir of dirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a pipe still open */ } }
  dirs = [];
});

const tinyServer = (): McpServer => new McpServer({ name: 'stand-in', version: '1.0.0' });

/** A started shared wairon of a fresh supervisor, its servers stand-ins. */
async function sharedWairon(): Promise<{ supervisor: InstanceType<typeof McpSessionSupervisor>; built: unknown[] }> {
  const supervisor = new McpSessionSupervisor(handleConnection);
  const built: unknown[] = [];
  await supervisor.serveShared((options) => { built.push(options); return tinyServer(); });
  return { supervisor, built };
}

/** Read the next newline-delimited frame from a socket. */
function nextFrame(socket: net.Socket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buffered = '';
    const onData = (c: Buffer): void => {
      buffered += c.toString('utf8');
      const end = buffered.indexOf('\n');
      if (end < 0) return;
      socket.off('data', onData);
      resolve(JSON.parse(buffered.slice(0, end)) as Record<string, unknown>);
    };
    socket.on('data', onData);
    socket.once('close', () => reject(new Error('closed')));
  });
}

const hello = (sessionId: string) => ({ launchFolder: dirs[0]!, sessionId, practices: ['tdd'] });
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('the shared wairon', () => {
  it('sets the validator limits, writes its token and admits a proven session whose server answers on the connection', async () => {
    const { built } = await sharedWairon();
    expect(released.limits).toEqual([expect.objectContaining({ maxThreads: 2, idlePeriod: '5m' })]);
    const ep = adapter.endpoint();
    expect(fs.existsSync(path.join(ep.runFolder, `${ep.key}.token`))).toBe(true);
    const result = await adapter.connect(ep, hello('session-A'), false, Date.now() + 3000);
    expect(result.outcome).toBe('admitted');
    expect(result.admission).toMatchObject({ accepted: true, processId: process.pid, logFile: 'the-log-file' });
    expect(result.admission!.announcement).toMatch(/project .* at /);
    // The session's server was built with the hello's practice entries.
    expect(built).toEqual([{ practices: ['tdd'] }]);
    const socket = result.connection!;
    sockets.push(socket);
    socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })}\n`);
    socket.resume();
    // The session rescopes as soon as it is connected (a roots/list ahead of the answer, as today).
    let answer = await nextFrame(socket);
    while (answer['id'] !== 0 || answer['method'] !== undefined) answer = await nextFrame(socket);
    expect(answer).toMatchObject({ id: 0, result: { serverInfo: { name: 'stand-in' } } });
  });

  it('refuses a wrong proof with an admission saying so, and builds no session', async () => {
    const { built } = await sharedWairon();
    const ep = adapter.endpoint();
    const socket = net.connect(ep.address);
    sockets.push(socket);
    await new Promise((r) => socket.once('connect', r));
    socket.write(`${JSON.stringify({ verb: 'challenge', nonce: crypto.randomBytes(32).toString('hex') })}\n`);
    const challenge = await nextFrame(socket);
    expect(challenge).toEqual({ proof: expect.stringMatching(/^[0-9a-f]{64}$/), nonce: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // A reflection: the endpoint's own proof sent back as the relay's.
    socket.write(`${JSON.stringify({ verb: 'openSession', proof: challenge['proof'], hello: hello('session-R') })}\n`);
    const admission = await nextFrame(socket);
    expect(admission).toMatchObject({ accepted: false, reason: expect.stringMatching(/proof/) });
    expect(built).toEqual([]);
  });

  it('closes a connection whose first frame is not the challenge, unanswered', async () => {
    await sharedWairon();
    const socket = net.connect(adapter.endpoint().address);
    sockets.push(socket);
    await new Promise((r) => socket.once('connect', r));
    const closed = new Promise<string>((resolve) => {
      let got = '';
      socket.on('data', (c) => { got += c.toString('utf8'); });
      socket.on('close', () => resolve(got));
    });
    socket.write(`${JSON.stringify({ verb: 'openSession', proof: 'x', hello: hello('s') })}\n`);
    expect(await closed).toBe('');
  });

  it('releases what a closed session alone opened after the grace period, here and in the validator', async () => {
    await sharedWairon();
    const ep = adapter.endpoint();
    const result = await adapter.connect(ep, hello('session-B'), false, Date.now() + 3000);
    expect(result.outcome).toBe('admitted');
    result.connection!.destroy();
    await wait(300);
    expect(released.sessions).not.toContain('session-B');
    await wait(1200);
    expect(released.sessions.filter((s) => s === 'session-B')).toEqual(['session-B']);
    expect(released.roots).toContainEqual({ roots: ['/root/session-B'], keep: [], session: 'session-B' });
  });

  it('keeps what a session opened when it comes back within the grace period', async () => {
    await sharedWairon();
    const ep = adapter.endpoint();
    const first = await adapter.connect(ep, hello('session-C'), false, Date.now() + 3000);
    first.connection!.destroy();
    await wait(200);
    const again = await adapter.connect(ep, hello('session-C'), false, Date.now() + 3000);
    expect(again.outcome).toBe('admitted');
    sockets.push(again.connection!);
    await wait(1300);
    expect(released.sessions).not.toContain('session-C');
  });
});

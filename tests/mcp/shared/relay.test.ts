import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { pathToFileURL } from 'url';
import { serve } from '../../../src/mcp/shared/relay.js';
import { answerChallenge, checkProof, endpoint, writeToken } from '../../../src/mcp/shared/server-adapter.js';
import type { SharedSessionHello } from '../../../src/mcp/shared/types.js';

// ---------------------------------------------------------------------------
// shared_relay_orchestrator.serve against a stand-in shared wairon: shared mode
// off serves here as today; an endpoint that cannot prove the token is fallen
// back from; a connection that drops mid-session answers the call in flight,
// reaches the shared wairon again on the client's next bytes and replays the
// initialization, holding back the duplicate initialize answer; an idle session
// lets go of its connection; and one whose client works in another project is
// opened again there. stdin and stdout are streams of the test.
// ---------------------------------------------------------------------------

const savedEnv = { ...process.env };
const realStdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
const realStdout = Object.getOwnPropertyDescriptor(process, 'stdout')!;
let dirs: string[] = [];
let servers: net.Server[] = [];
let stdin: PassThrough;
let stdout: PassThrough;
let written: string[];

beforeEach(() => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-relay-')));
  dirs.push(base);
  process.env['LOCALAPPDATA'] = base;
  process.env['XDG_RUNTIME_DIR'] = base;
  process.env['WAIRON_CONFIG_DIR'] = base;
  stdin = new PassThrough();
  stdout = new PassThrough();
  written = [];
  stdout.on('data', (c: Buffer) => written.push(c.toString('utf8')));
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  Object.defineProperty(process, 'stdout', { value: stdout, configurable: true });
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(async () => {
  Object.defineProperty(process, 'stdin', realStdin);
  Object.defineProperty(process, 'stdout', realStdout);
  vi.restoreAllMocks();
  for (const s of servers) await new Promise((resolve) => s.close(() => resolve(null)));
  servers = [];
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

const launch = { root: process.cwd(), folder: process.cwd(), how: 'cwd' };
const hello: SharedSessionHello = { binding: launch, sessionId: 'session-1', practices: [] };
const frame = (value: unknown): string => `${JSON.stringify(value)}\n`;
const initialize = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } };
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };
const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** What one admitted connection of the stand-in received after its handshake, its hello, and the socket. */
interface Admitted { socket: net.Socket; hello: SharedSessionHello; frames: Record<string, unknown>[] }

/** What reached the client so far, frame by frame. */
const toClient = (): Record<string, unknown>[] => written.join('').split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Record<string, unknown>);

/** Wait until a condition holds, at most the bound. */
async function until(what: string, holds: () => boolean, boundMs = 5000): Promise<void> {
  const deadline = Date.now() + boundMs;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error(`not within ${boundMs} ms: ${what}`);
    await tick(10);
  }
}

/** A stand-in shared wairon: proves the token, admits each session, and hands each admitted connection to `onSession`. */
async function standInSharedWairon(onSession: (session: Admitted) => void): Promise<void> {
  const ep = endpoint();
  const token = writeToken(ep);
  const server = net.createServer((socket) => {
    let buffered = '';
    let relayNonce = '';
    let endpointNonce = '';
    let session: Admitted | null = null;
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffered += chunk.toString('utf8');
      let end: number;
      while ((end = buffered.indexOf('\n')) >= 0) {
        const f = JSON.parse(buffered.slice(0, end)) as Record<string, unknown>;
        buffered = buffered.slice(end + 1);
        if (session) { session.frames.push(f); onSession(session); continue; }
        if (f['verb'] === 'challenge') {
          relayNonce = String(f['nonce']);
          const c = answerChallenge(token, relayNonce);
          endpointNonce = c.nonce;
          socket.write(frame(c));
        } else if (f['verb'] === 'openSession' && checkProof(token, endpointNonce, String(f['proof']), relayNonce)) {
          socket.write(frame({ accepted: true, announcement: 'project demo', processId: 7, logFile: 'log' }));
          session = { socket, hello: f['hello'] as SharedSessionHello, frames: [] };
          onSession(session);
        } else {
          socket.destroy();
        }
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(ep.address, () => resolve()));
}

describe('shared_relay_orchestrator.serve', () => {
  it('with shared mode off, hands the session back at once with an empty journal, touching no endpoint', async () => {
    delete process.env['WAIRON_MCP_SHARED'];
    const result = await serve(hello);
    expect(result.outcome).toBe('serve_here');
    expect(result.journal).toMatchObject({ sessionId: 'session-1', initializeRequest: null, inFlight: [], practices: [], binding: launch, roots: [] });
    expect(fs.readdirSync(dirs[0]!)).toEqual([]);
  });

  it('falls back when what listens on the endpoint cannot prove the token, and sends it nothing of the session', async () => {
    process.env['WAIRON_MCP_SHARED'] = '1';
    const ep = endpoint();
    writeToken(ep);
    const seen: string[] = [];
    const impostor = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.on('data', (c) => {
        seen.push(c.toString('utf8'));
        socket.write(frame({ proof: '0'.repeat(64), nonce: '1'.repeat(64) }));
      });
    });
    servers.push(impostor);
    await new Promise<void>((resolve) => impostor.listen(ep.address, () => resolve()));
    stdin.write(frame(initialize));
    const result = await serve(hello);
    expect(result.outcome).toBe('serve_here');
    expect(seen.join('')).not.toContain('openSession');
    expect(seen.join('')).not.toContain('initialize');
    expect(written).toEqual([]);
  });

  it('relays the session, and after a drop answers the call in flight, reconnects on the next call and replays the initialization', async () => {
    process.env['WAIRON_MCP_SHARED'] = '1';
    const sessions: Admitted[] = [];
    await standInSharedWairon((session) => {
      if (!sessions.includes(session)) sessions.push(session);
      const last = session.frames[session.frames.length - 1];
      if (last?.['method'] === 'initialize') {
        session.socket.write(frame({ jsonrpc: '2.0', id: last['id'], result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'wairon', version: String(sessions.length) } } }));
      }
      if (last?.['method'] === 'tools/call' && sessions.length === 1) session.socket.destroy();
      if (last?.['method'] === 'tools/list') session.socket.write(frame({ jsonrpc: '2.0', id: last['id'], result: { tools: [] } }));
    });
    const served = serve(hello);
    stdin.write(frame(initialize));
    await tick(150);
    stdin.write(frame(initialized));
    stdin.write(frame({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sdd_get_status', arguments: {} } }));
    await tick(600);
    // Nothing is reached for while the client has nothing to say.
    expect(sessions).toHaveLength(1);
    stdin.write(frame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    await until('the answer after the drop', () => toClient().some((m) => m['id'] === 2));
    stdin.end();
    const result = await served;
    expect(result.outcome).toBe('relayed');
    // The second connection was initialized again as the client believes the session stands.
    expect(sessions).toHaveLength(2);
    expect(sessions[1]!.frames.map((f) => f['method'])).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
    const out = toClient();
    // One initialize answer reached the client; the replayed one was held back.
    expect(out.filter((m) => m['id'] === 0)).toHaveLength(1);
    expect((out[0]!['result'] as { serverInfo: { version: string } }).serverInfo.version).toBe('1');
    // The call in flight was answered with an error to call it again.
    expect(out.find((m) => m['id'] === 1)).toMatchObject({ error: { code: -32000 } });
    expect(out.find((m) => m['id'] === 2)).toMatchObject({ result: { tools: [] } });
    expect(result.journal.inFlight).toEqual([]);
  });
});

const answer = (id: unknown, result: unknown = {}): string => frame({ jsonrpc: '2.0', id, result });
const serverInfo = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'wairon', version: '1' } };
const call = (id: number, name = 'sdd_get_status'): string => frame({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } });

/** A stand-in that answers initialize and every tool call but those named 'slow'; its sessions, in their order. */
async function answering(onConnected?: (session: Admitted, nth: number) => void): Promise<Admitted[]> {
  const sessions: Admitted[] = [];
  await standInSharedWairon((session) => {
    if (!sessions.includes(session)) { sessions.push(session); onConnected?.(session, sessions.length); return; }
    const last = session.frames[session.frames.length - 1]!;
    if (last['method'] === 'initialize') session.socket.write(answer(last['id'], serverInfo));
    if (last['method'] !== 'tools/call') return;
    const { name } = last['params'] as { name: string };
    // The tool's report as the server answers it: JSON text, a notice beside it.
    const report = { type: 'text', text: `⚠ STALE SERVER: rebuilt\n\n${JSON.stringify({ available: [{ id: 'tdd' }], session: ['tdd'], guidance: '{' }, null, 2)}\n\n⚠ {another}` };
    if (name === 'sdd_use_practices') session.socket.write(answer(last['id'], { content: [report] }));
    else if (name !== 'slow') session.socket.write(answer(last['id'], { content: [] }));
  });
  return sessions;
}

/** A relayed session, initialized. */
async function relayed(sessions: Admitted[]): Promise<Promise<Awaited<ReturnType<typeof serve>>>[]> {
  const served = serve(hello);
  stdin.write(frame(initialize));
  await until('the initialize answer', () => toClient().some((m) => m['id'] === 0));
  stdin.write(frame(initialized));
  await until('the initialized notification', () => sessions[0]!.frames.length === 2);
  // In a list, so awaiting this never awaits the session's end.
  return [served];
}

describe('a relayed client that closed its end and reads on', () => {
  beforeEach(() => { process.env['WAIRON_MCP_SHARED'] = '1'; });

  it('gets every answer it still waits for, the one to its initialize included, and the relay ends with the last', async () => {
    const held: Array<() => void> = [];
    await standInSharedWairon(({ socket, frames }) => {
      const asked = frames.at(-1);
      if (asked && asked['id'] !== undefined) held.push(() => socket.write(frame({ jsonrpc: '2.0', id: asked['id'], result: { content: [] } })));
    });
    const served = serve(hello);
    // A script: everything at once, then the end of its input.
    stdin.end(frame(initialize) + frame(initialized) + call(1) + call(2));
    await until('the three requests', () => held.length === 3);
    await tick(200);
    let over = false;
    void served.then(() => { over = true; });
    held[0]!(); held[2]!();
    await until('two answers', () => toClient().length === 2);
    await tick(100);
    expect(over).toBe(false);
    held[1]!();
    expect((await served).outcome).toBe('relayed');
    expect(toClient().map((m) => m['id'])).toEqual([0, 2, 1]);
  });

  it('is let go after ten seconds when an answer does not come', async () => {
    const sessions = await answering();
    const [served] = await relayed(sessions);
    stdin.end(call(1, 'slow'));
    const at = Date.now();
    expect((await served!).outcome).toBe('relayed');
    expect(Date.now() - at).toBeGreaterThan(9_000);
    expect(Date.now() - at).toBeLessThan(13_000);
  }, 30_000);
});

describe('an idle relayed session', () => {
  beforeEach(() => {
    process.env['WAIRON_MCP_SHARED'] = '1';
    process.env['WAIRON_SHARED_PARK'] = '1s';
  });

  it('lets go of its connection, and the client\'s next call opens it again with its binding and practices', async () => {
    const sessions = await answering();
    const [served] = await relayed(sessions);
    stdin.write(call(1, 'sdd_use_practices'));
    await until('the practices', () => toClient().some((m) => m['id'] === 1));
    await until('the park', () => sessions[0]!.socket.destroyed, 3000);
    await tick(300);
    expect(sessions).toHaveLength(1);
    stdin.write(call(2));
    await until('the call after the park', () => toClient().some((m) => m['id'] === 2));
    expect(sessions).toHaveLength(2);
    expect(sessions[1]!.hello).toEqual({ ...hello, practices: ['tdd'] });
    expect(sessions[1]!.frames.map((f) => f['method'])).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
    // Neither the park nor the replay shows at the client: one answer to each of its requests, and no error.
    expect(toClient().map((m) => m['id'])).toEqual([0, 1, 2]);
    expect(toClient().every((m) => m['error'] === undefined)).toBe(true);
    // Ended while parked: the session is over, with no connection made for it.
    await until('the second park', () => sessions[1]!.socket.destroyed, 3000);
    stdin.end();
    expect((await served!).outcome).toBe('relayed');
    expect(sessions).toHaveLength(2);
  });

  it('is kept awake by a request in flight and by a half-read frame, and not by a cancelled request', async () => {
    const sessions = await answering();
    const [served] = await relayed(sessions);
    stdin.write(call(1, 'slow'));
    await tick(1400);
    expect(sessions[0]!.socket.destroyed).toBe(false);
    // The client gives the request up: it is never answered, and no longer waited for.
    const cancel = frame({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
    stdin.write(cancel.slice(0, 20));
    await tick(1200);
    expect(sessions[0]!.socket.destroyed).toBe(false);
    stdin.write(cancel.slice(20));
    await until('the park after the cancellation', () => sessions[0]!.socket.destroyed, 3000);
    expect(toClient().some((m) => m['id'] === 1)).toBe(false);
    stdin.end();
    expect((await served!).journal.inFlight).toEqual([]);
  });
});

describe('a session whose client works in another project', () => {
  /** A folder holding a spec tree, or none. */
  const folder = (name: string, tree: boolean): string => {
    const dir = path.join(dirs[0]!, name);
    fs.mkdirSync(tree ? path.join(dir, '.wai') : dir, { recursive: true });
    return dir;
  };
  const uri = (dir: string): string => pathToFileURL(dir).href;

  it('is opened again there once nothing is in flight, the roots looked at once and never passed on', async () => {
    process.env['WAIRON_MCP_SHARED'] = '1';
    const plain = folder('plain', false);
    const workspace = folder('workspace', true);
    const sessions = await answering((session) => session.socket.write(frame({ jsonrpc: '2.0', id: 0, method: 'roots/list' })));
    const [served] = await relayed(sessions);
    await until('the roots request', () => toClient().some((m) => m['method'] === 'roots/list'));
    stdin.write(call(1, 'slow'));
    stdin.write(frame({ jsonrpc: '2.0', id: 0, result: { roots: [{ uri: uri(plain) }, { uri: uri(workspace), name: 'w' }] } }));
    await until('the roots answer', () => sessions[0]!.frames.some((f) => f['id'] === 0 && f['method'] === undefined));
    const binding = { root: workspace, folder: plain, how: 'client workspace root' };
    expect(sessions[0]!.frames.find((f) => f['id'] === 0 && f['method'] === undefined))
      .toEqual({ jsonrpc: '2.0', id: 0, result: { roots: [], _meta: { 'wairon/binding': binding } } });
    // The call in flight is answered on the connection it was sent on.
    await tick(200);
    expect(sessions).toHaveLength(1);
    fs.mkdirSync(path.join(plain, '.wai'));
    sessions[0]!.socket.write(answer(1, { content: [] }));
    await until('the session opened again', () => sessions.length === 2 && sessions[1]!.frames.length === 2);
    expect(sessions[1]!.hello.binding).toEqual(binding);
    // Named the same again, the roots are not looked at again, and the session stays where it is.
    stdin.write(frame({ jsonrpc: '2.0', id: 0, result: { roots: [{ uri: uri(plain) }, { uri: uri(workspace) }] } }));
    await until('the second roots answer', () => sessions[1]!.frames.some((f) => f['id'] === 0 && f['method'] === undefined));
    expect(sessions[1]!.frames.at(-1)).toMatchObject({ result: { _meta: { 'wairon/binding': binding } } });
    await tick(300);
    expect(sessions).toHaveLength(2);
    stdin.end();
    const result = await served!;
    expect(result.journal).toMatchObject({ binding, roots: [uri(plain), uri(workspace)] });
  });

  it('stays on its connection when the client\'s roots leave the project as it is, or the client has none', async () => {
    process.env['WAIRON_MCP_SHARED'] = '1';
    const plain = folder('plain', false);
    const sessions = await answering((session) => {
      session.socket.write(frame({ jsonrpc: '2.0', id: 7, method: 'roots/list' }) + frame({ jsonrpc: '2.0', id: 8, method: 'roots/list' }));
    });
    const [served] = await relayed(sessions);
    const refused = { jsonrpc: '2.0', id: 7, error: { code: -32601, message: 'no roots' } };
    stdin.write(frame(refused));
    stdin.write(frame({ jsonrpc: '2.0', id: 8, result: { roots: [{ uri: uri(plain) }] } }));
    await until('both answers', () => sessions[0]!.frames.length === 4);
    expect(sessions[0]!.frames[2]).toEqual(refused);
    expect(sessions[0]!.frames[3]).toMatchObject({ result: { roots: [], _meta: { 'wairon/binding': { ...launch, folder: plain } } } });
    await tick(300);
    expect(sessions).toHaveLength(1);
    stdin.end();
    await served;
  });
});

describe('a session whose opening keeps failing', () => {
  it('is served in this process after its connection dropped twice before its initialize was answered', async () => {
    process.env['WAIRON_MCP_SHARED'] = '1';
    let connections = 0;
    await standInSharedWairon((session) => {
      if (session.frames.length === 0) connections++;
      else session.socket.destroy();
    });
    const served = serve(hello);
    stdin.write(frame(initialize));
    const result = await served;
    expect(result.outcome).toBe('serve_here');
    expect(connections).toBe(2);
    expect(result.journal).toMatchObject({ initializeAnswered: false, unansweredDrops: 2, inFlight: [] });
    expect(JSON.parse(result.journal.initializeRequest!.toString('utf8'))).toEqual(initialize);
    expect(written).toEqual([]);
  });
});

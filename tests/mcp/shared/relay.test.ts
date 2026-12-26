import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { serve } from '../../../src/mcp/shared/relay.js';
import { answerChallenge, checkProof, endpoint, writeToken } from '../../../src/mcp/shared/server-adapter.js';
import type { SharedSessionHello } from '../../../src/mcp/shared/types.js';

// ---------------------------------------------------------------------------
// shared_relay_orchestrator.serve against a stand-in shared wairon: shared mode
// off serves here as today; an endpoint that cannot prove the token is fallen
// back from; a connection that drops mid-session answers the call in flight,
// reaches the shared wairon again and replays the initialization, holding back
// the duplicate initialize answer. stdin and stdout are streams of the test.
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

const hello: SharedSessionHello = { launchFolder: process.cwd(), sessionId: 'session-1', practices: [] };
const frame = (value: unknown): string => `${JSON.stringify(value)}\n`;
const initialize = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } };
const initialized = { jsonrpc: '2.0', method: 'notifications/initialized' };
const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** What one admitted connection of the stand-in received after its handshake, and the socket. */
interface Admitted { socket: net.Socket; frames: Record<string, unknown>[] }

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
          session = { socket, frames: [] };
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
    expect(result.journal).toMatchObject({ sessionId: 'session-1', initializeRequest: null, inFlight: [], practices: [] });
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

  it('relays the session, and after a drop answers the call in flight, reconnects and replays the initialization', async () => {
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
    stdin.write(frame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    await tick(150);
    stdin.end();
    const result = await served;
    expect(result.outcome).toBe('relayed');
    // The second connection was initialized again as the client believes the session stands.
    expect(sessions).toHaveLength(2);
    expect(sessions[1]!.frames.map((f) => f['method'])).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
    const out = written.join('').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    // One initialize answer reached the client; the replayed one was held back.
    expect(out.filter((m) => m['id'] === 0)).toHaveLength(1);
    expect((out[0]!['result'] as { serverInfo: { version: string } }).serverInfo.version).toBe('1');
    // The call in flight was answered with an error to call it again.
    expect(out.find((m) => m['id'] === 1)).toMatchObject({ error: { code: -32000 } });
    expect(out.find((m) => m['id'] === 2)).toMatchObject({ result: { tools: [] } });
    expect(result.journal.inFlight).toEqual([]);
  });
});

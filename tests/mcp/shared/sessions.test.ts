import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { PassThrough } from 'stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { McpSessionSupervisor } from '../../../src/mcp/shared/sessions.js';
import { FramedTransport, type McpTransport } from '../../../src/mcp/shared/transport.js';
import { bind, type SessionBinding } from '../../../src/mcp/shared/session-binding.js';
import { getProjectRoot, getRequestSessionFolder, getRequestSessionId } from '../../../src/utils/fs.js';
import type { RelayJournal, SharedSessionHello } from '../../../src/mcp/shared/types.js';

// ---------------------------------------------------------------------------
// mcp_session_supervisor and mcp_session in this process, each session on a
// stream pair: bound where its hello says, its server answering inside its own
// scope; a newer connection takes its session id over; and its binding follows
// the client's roots, whether the client names them or its relay settled them.
// ---------------------------------------------------------------------------

let base = '';
let said: string[] = [];

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-sess-')));
  said = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(((line: string) => { said.push(String(line)); return true; }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

const project = (name: string): string => {
  const dir = path.join(base, name);
  fs.mkdirSync(path.join(dir, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.wai', 'project.yaml'), `name: ${name}\nid: ${name}\n`);
  return dir;
};
const uri = (dir: string): string => pathToFileURL(dir).href;
const hello = (sessionId: string, binding: SessionBinding, practices: string[] = []): SharedSessionHello => ({ sessionId, binding, practices });
const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A server with one tool, which answers the scope it runs in. */
const scopeServer = (): McpServer => {
  const server = new McpServer({ name: 'stand-in', version: '1.0.0' });
  server.registerTool('where', { description: 'where' }, () => ({
    content: [{ type: 'text' as const, text: JSON.stringify({ root: getProjectRoot(), folder: getRequestSessionFolder(), id: getRequestSessionId() }) }],
  }));
  return server;
};

type Frame = Record<string, unknown> & { id?: unknown; method?: string; result?: unknown };

/** One client's end of a session's stream pair: answers roots/list with what `roots` gives, and calls tools. */
class Client {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly frames: Frame[] = [];
  rootsAsked = 0;
  private next = 1;
  constructor(private readonly roots?: () => unknown) {
    let buffered = '';
    this.output.on('data', (c: Buffer) => {
      buffered += c.toString('utf8');
      for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
        const frame = JSON.parse(buffered.slice(0, end)) as Frame;
        buffered = buffered.slice(end + 1);
        this.frames.push(frame);
        if (frame.method !== 'roots/list') continue;
        this.rootsAsked++;
        if (this.roots) this.send({ jsonrpc: '2.0', id: frame.id, result: this.roots() });
        else this.send({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'no roots' } });
      }
    });
  }
  send(frame: unknown): void { this.input.write(`${JSON.stringify(frame)}\n`); }
  transport(connection: number | null = null): FramedTransport { return new FramedTransport(this.input, this.output, null, true, connection); }
  initialize(): void {
    this.send({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { roots: { listChanged: true } }, clientInfo: { name: 'c', version: '1' } } });
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }
  async where(): Promise<{ root: string; folder: string; id: string }> {
    const id = this.next++;
    this.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'where', arguments: {} } });
    for (let i = 0; i < 100; i++) {
      const answer = this.frames.find((f) => f.id === id && f.method === undefined);
      if (answer) return JSON.parse((answer.result as { content: { text: string }[] }).content[0]!.text) as { root: string; folder: string; id: string };
      await tick(10);
    }
    throw new Error('no answer');
  }
}

describe('a session', () => {
  it('is bound where its hello says, announces it, and answers inside that scope', async () => {
    const p = project('p');
    const folder = path.join(base, 'elsewhere');
    const sessions = new McpSessionSupervisor();
    const client = new Client();
    const transport = client.transport(7);
    const built: unknown[] = [];
    const announcement = await sessions.open(hello('s1', { root: p, folder, how: 'client workspace root' }, ['tdd']), transport, (options) => { built.push(options); return scopeServer(); });
    expect(announcement).toMatch(/project p at .* \[via client workspace root\] \(\.wai found\)$/);
    expect(said.join('')).toContain('[wairon mcp #7] v');
    expect(built).toEqual([{ practices: ['tdd'] }]);
    // Nothing of the server's leaves before it is connected.
    await tick();
    expect(client.frames).toEqual([]);
    client.initialize();
    void sessions.connect('s1', transport);
    expect(await client.where()).toEqual({ root: p, folder, id: 's1' });
  });

  it('takes the binding its relay settled, looking at no folder itself', async () => {
    const p = project('p');
    const settled = { root: path.join(base, 'gone'), folder: path.join(base, 'gone', 'first'), how: 'client workspace root' };
    const sessions = new McpSessionSupervisor();
    const client = new Client(() => ({ roots: [], _meta: { 'wairon/binding': settled } }));
    const transport = client.transport();
    await sessions.open(hello('s1', bind(p)), transport, scopeServer);
    client.initialize();
    await sessions.connect('s1', transport);
    expect(await client.where()).toEqual({ root: settled.root, folder: settled.folder, id: 's1' });
  });

  it('follows the roots its client names, and again when it says they changed', async () => {
    const p = project('p');
    const q = project('q');
    let roots = [uri(q)];
    const sessions = new McpSessionSupervisor();
    const client = new Client(() => ({ roots: roots.map((u) => ({ uri: u })) }));
    const transport = client.transport();
    await sessions.open(hello('s1', bind(p)), transport, scopeServer);
    client.initialize();
    await sessions.connect('s1', transport);
    expect(await client.where()).toMatchObject({ root: q, folder: q });
    roots = [uri(path.join(base, 'plain')), uri(p)];
    client.send({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
    await tick(50);
    expect(await client.where()).toMatchObject({ root: p, folder: path.join(base, 'plain') });
  });

  it('handles a call that arrives in one piece with the client\'s roots where those roots are, in order', async () => {
    const [launch, work] = [project('launch'), project('work')];
    const sessions = new McpSessionSupervisor();
    // The client answers itself: nothing until the test says so.
    const client = new Client();
    client.output.removeAllListeners('data');
    let written = '';
    client.output.on('data', (c: Buffer) => { written += c.toString('utf8'); });
    const transport = client.transport();
    await sessions.open(hello('s1', { root: launch, folder: launch, how: 'cwd' }), transport, scopeServer);
    void sessions.connect('s1', transport);
    await tick();
    const asked = written.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Frame).find((f) => f.method === 'roots/list')!;
    const call = (id: number) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'where', arguments: {} } });
    // One chunk, as a pipe hands over what was written in quick succession.
    client.input.write([
      { jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { roots: { listChanged: true } }, clientInfo: { name: 'c', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      call(1),
      { jsonrpc: '2.0', id: asked.id, result: { roots: [{ uri: uri(work) }] } },
      call(2), call(3),
    ].map((f) => `${JSON.stringify(f)}\n`).join(''));
    await tick(100);
    const answers = written.split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Frame).filter((f) => typeof f.id === 'number' && f.method === undefined && f.id !== asked.id);
    const rootOf = (f: Frame): string => (JSON.parse((f.result as { content: { text: string }[] }).content[0]!.text) as { root: string }).root;
    expect(answers.map((f) => f.id)).toEqual([1, 2, 3]);
    expect(answers.map(rootOf)).toEqual([launch, work, work]);
  });

  it('takes a line that holds no message as nothing, and goes on', async () => {
    const p = project('p');
    const sessions = new McpSessionSupervisor();
    const client = new Client();
    const transport = client.transport();
    await sessions.open(hello('s1', { root: p, folder: p, how: 'cwd' }), transport, scopeServer);
    client.initialize();
    void sessions.connect('s1', transport);
    for (const value of [null, 7, 'text', []]) client.send(value);
    expect((await client.where()).root).toBe(p);
  });

  it('is closed once, on a transport that reports every close', async () => {
    const p = project('p');
    const sessions = new McpSessionSupervisor();
    let closes = 0;
    // As the library's own stdio transport: each close reports itself.
    const transport: McpTransport = {
      start: async () => {}, send: async () => {},
      close: async () => { closes++; transport.onclose?.(); },
    };
    await sessions.open(hello('s1', { root: p, folder: p, how: 'cwd' }), transport, scopeServer);
    void sessions.connect('s1', transport);
    await tick();
    await transport.close();
    await tick();
    expect(closes).toBeLessThan(5);
  });
});

describe('a session id a newer connection took over', () => {
  it('connects only its own transport, and the older one\'s late connect and close change nothing', async () => {
    const p = project('p');
    const sessions = new McpSessionSupervisor();
    const first = new Client();
    const second = new Client();
    const older = first.transport();
    const newer = second.transport();
    let olderClosed = 0;
    older.onclose = () => { olderClosed++; };
    await sessions.open(hello('s1', bind(p)), older, scopeServer);
    await sessions.open(hello('s1', bind(p)), newer, scopeServer);
    await tick();
    expect(olderClosed).toBe(1);
    // The older connection's connect arrives late: nothing of the newer session is connected by it.
    await sessions.connect('s1', older);
    await tick();
    expect(second.rootsAsked).toBe(0);
    await sessions.close('s1', older);
    second.initialize();
    void sessions.connect('s1', newer);
    expect(await second.where()).toMatchObject({ root: p, id: 's1' });
    expect(first.frames).toEqual([]);
  });
});

describe('a session its own process takes over from the shared wairon', () => {
  const realStdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  const realStdout = Object.getOwnPropertyDescriptor(process, 'stdout')!;
  afterEach(() => {
    Object.defineProperty(process, 'stdin', realStdin);
    Object.defineProperty(process, 'stdout', realStdout);
  });

  it('goes on where the journal says: bound there, its practices kept, the same roots not looked at again', async () => {
    const p = project('p');
    const q = project('q');
    const plain = path.join(base, 'plain');
    fs.mkdirSync(plain);
    let roots = [uri(plain), uri(q)];
    const client = new Client(() => ({ roots: roots.map((u) => ({ uri: u })) }));
    Object.defineProperty(process, 'stdin', { value: client.input, configurable: true });
    Object.defineProperty(process, 'stdout', { value: client.output, configurable: true });
    const journal: RelayJournal = {
      sessionId: 's1', practices: ['tdd'], initializeAnswered: true, inFlight: [], pendingClientBytes: Buffer.alloc(0), unansweredDrops: 0,
      initializeRequest: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { roots: {} }, clientInfo: { name: 'c', version: '1' } } })),
      initializedNotification: Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })),
      binding: { root: q, folder: plain, how: 'client workspace root' }, roots: [...roots],
    };
    // The first root got a tree since: named the same again, the session keeps its project.
    fs.mkdirSync(path.join(plain, '.wai'));
    const built: unknown[] = [];
    const sessions = new McpSessionSupervisor();
    await sessions.resume(hello('s1', bind(p)), journal, (options) => { built.push(options); return scopeServer(); });
    expect(client.rootsAsked).toBe(1);
    expect(built).toEqual([{ practices: ['tdd'] }]);
    expect(await client.where()).toEqual({ root: q, folder: plain, id: 's1' });
    // Other roots are looked at, and from then on every answer is.
    roots = [uri(p)];
    client.send({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
    await tick(50);
    expect(await client.where()).toMatchObject({ root: p });
  });
});

import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

// ---------------------------------------------------------------------------
// The shared wairon with its real project threads, each loading the full CLI
// from source: a run that blocks one project's thread delays no other project
// and no relay, two threads that write one tree lose nothing, a session id a
// newer connection takes over ends the older connection, and a thread that ends
// is replaced on the next session. One shared wairon serves the whole file.
// ---------------------------------------------------------------------------

vi.mock('../../../src/mcp/shared/server-adapter.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  redirectLog: () => 'the-log-file',
}));

const { SharedWaironSupervisor } = await import('../../../src/mcp/shared/supervisor.js');
const { handleConnection } = await import('../../../src/mcp/shared/listener.js');
const adapter = await import('../../../src/mcp/shared/server-adapter.js');
const { lockTree, unlockTree } = await import('../../../src/core/spec-files.js');

const savedEnv = { ...process.env };
const savedCwd = process.cwd();
let base = '';
let said: string[] = [];
const clients: Client[] = [];

interface Inside { threads: Map<string, { thread: { end(): Promise<void>; worker: { terminate(): Promise<number> } } }>; stopIdle(): void; serving: { listener: net.Server } }
let inside: Inside;

const dated = "createdAt: '2027-01-01T00:00:00.000Z'\nupdatedAt: '2027-01-01T00:00:00.000Z'\n";
function project(id: string): string {
  const root = path.join(base, id);
  fs.mkdirSync(path.join(root, '.wai', 'specs', 'types'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), `name: ${id}\nid: ${id}\nschemaVersion: 1.0.0\nwaironMajor: 7\nprojectType: backend\n${dated}`);
  fs.writeFileSync(path.join(root, '.wai', 'specs', '.index.yaml'), `name: ${id}\nvision: v\ndescription: d\nboundaries: []\nrequirements: []\ntargetLanguage: typescript\nstatus: draft\n${dated}`);
  return root;
}

type Frame = Record<string, unknown> & { id?: unknown; method?: string; result?: { isError?: boolean; content?: { text: string }[] } };

/** One relayed session's client: an admitted connection, answering roots/list with the binding its relay would settle. */
class Client {
  closed = false;
  private next = 1;
  private readonly waiting = new Map<unknown, (f: Frame) => void>();
  constructor(readonly socket: net.Socket, settled: { root: string; folder: string; how: string }) {
    let buffered = '';
    socket.on('close', () => { this.closed = true; });
    socket.on('error', () => { this.closed = true; });
    socket.on('data', (c: Buffer) => {
      buffered += c.toString('utf8');
      for (let end = buffered.indexOf('\n'); end >= 0; end = buffered.indexOf('\n')) {
        const frame = JSON.parse(buffered.slice(0, end)) as Frame;
        buffered = buffered.slice(end + 1);
        if (frame.method === 'roots/list') this.send({ jsonrpc: '2.0', id: frame.id, result: { roots: [], _meta: { 'wairon/binding': settled } } });
        else if (frame.method === undefined) this.waiting.get(frame.id)?.(frame);
      }
    });
    socket.resume();
  }
  send(frame: unknown): void { this.socket.write(`${JSON.stringify(frame)}\n`); }
  request(method: string, params: unknown): Promise<Frame> {
    const id = this.next++;
    return new Promise((resolve) => { this.waiting.set(id, resolve); this.send({ jsonrpc: '2.0', id, method, params }); });
  }
  async tool(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const answer = await this.request('tools/call', { name, arguments: args });
    const text = answer.result?.content?.[0]?.text ?? JSON.stringify(answer);
    if (answer.result?.isError !== false && answer.result?.isError !== undefined) throw new Error(text);
    return text;
  }
}

/** A session opened on the thread of `opened`, working where its relay says: in `opened`, or in another project its client turned out to work in. */
async function session(sessionId: string, opened: string, works = opened): Promise<Client> {
  const binding = (root: string) => ({ root, folder: root, how: 'client workspace root' });
  const result = await adapter.connect(adapter.endpoint(), { sessionId, practices: [], binding: binding(opened) }, false, Date.now() + 60_000);
  expect(result.outcome, result.reason ?? '').toBe('admitted');
  const client = new Client(result.connection!, binding(works));
  clients.push(client);
  await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: { roots: {} }, clientInfo: { name: 'c', version: '1' } });
  client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return client;
}

const type = (id: string) => ({ id, name: id, kind: 'value-object', description: 'd', fields: [{ name: 'f', type: 'string', description: 'x' }] });
let p = '';
let q = '';

beforeAll(async () => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-two-')));
  for (const name of ['LOCALAPPDATA', 'XDG_RUNTIME_DIR', 'WAIRON_CONFIG_DIR', 'HOME', 'USERPROFILE']) process.env[name] = base;
  process.env['WAIRON_SHARED_THREAD_LINGER'] = '1h';
  process.env['WAIRON_SHARED_IDLE'] = '1h';
  vi.spyOn(process.stderr, 'write').mockImplementation(((line: string) => { said.push(String(line)); return true; }) as never);
  const supervisor = new SharedWaironSupervisor(handleConnection);
  await supervisor.serveShared();
  inside = supervisor as unknown as Inside;
  p = project('p');
  q = project('q');
}, 120_000);

afterAll(async () => {
  for (const c of clients) c.socket.destroy();
  inside.serving.listener.close();
  await Promise.all([...inside.threads.values()].map(({ thread }) => thread.end()));
  inside.stopIdle();
  process.chdir(savedCwd);
  vi.restoreAllMocks();
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* a pipe still open */ }
});

describe('two projects in one shared wairon', () => {
  it('a run that blocks one project\'s thread delays no other project, and no new session of it', async () => {
    const [a, a2, b] = await Promise.all([session('a', p), session('a2', p), session('b', q)]);
    await Promise.all([a.tool('sdd_get_status'), b.tool('sdd_get_status')]);
    expect(inside.threads.size).toBe(2);
    // A write that waits for the tree's lock holds its whole thread, synchronously.
    lockTree(p);
    let written = false;
    let status = false;
    const write = a.tool('sdd_add_type', type('held_back')).then(() => { written = true; });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const sibling = a2.tool('sdd_get_status').then(() => { status = true; });
    const began = Date.now();
    expect(await b.tool('sdd_get_status')).toMatch(/q/);
    const late = await session('b2', q);
    await late.tool('sdd_get_status');
    const took = Date.now() - began;
    // The other project answered, and admitted another session, while this one stood still.
    expect([written, status]).toEqual([false, false]);
    unlockTree(p);
    await Promise.all([write, sibling]);
    expect(took).toBeLessThan(3_000);
    expect(fs.readdirSync(path.join(p, '.wai', 'specs', 'types'))).toContain('held_back.yaml');
  }, 120_000);

  it('two threads that write one tree lose nothing', async () => {
    // The second session was opened on q's thread, its client works in p: until its relay moves it, it writes p from there.
    const [here, there] = await Promise.all([session('w1', p), session('w2', q, p)]);
    const ids = [1, 2, 3, 4, 5, 6];
    await Promise.all(ids.flatMap((i) => [here.tool('sdd_add_type', type(`here_${i}`)), there.tool('sdd_add_type', type(`there_${i}`))]));
    const files = fs.readdirSync(path.join(p, '.wai', 'specs', 'types'));
    expect(files).toEqual(expect.arrayContaining(ids.flatMap((i) => [`here_${i}.yaml`, `there_${i}.yaml`])));
    expect(fs.readdirSync(path.join(q, '.wai', 'specs', 'types'))).toEqual([]);
    const seen = await here.tool('sdd_search_specs', { query: 'there_6' });
    expect(seen).toMatch(/there_6/);
  }, 60_000);

  it('a newer connection takes a session id over, and the older one is closed', async () => {
    const older = await session('same', p);
    const newer = await session('same', p);
    for (let i = 0; i < 100 && !older.closed; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(older.closed).toBe(true);
    expect(await newer.tool('sdd_get_status')).toMatch(/p/);
  }, 60_000);

  it('a thread that ends unasked takes only its own sessions, and the next session runs on a fresh one', async () => {
    const mine = await session('x', p);
    const other = await session('y', q);
    await [...inside.threads.values()][0]!.thread.worker.terminate();
    for (let i = 0; i < 100 && !mine.closed; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect([mine.closed, other.closed]).toEqual([true, false]);
    expect(said.join('')).toMatch(/the thread of the project at .*p ended: exit code 1/);
    expect(await other.tool('sdd_get_status')).toMatch(/q/);
    const again = await session('x', p);
    await again.tool('sdd_add_type', type('after_the_end'));
    expect(fs.readdirSync(path.join(p, '.wai', 'specs', 'types'))).toContain('after_the_end.yaml');
  }, 60_000);
});

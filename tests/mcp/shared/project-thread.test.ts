import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

// ---------------------------------------------------------------------------
// project_thread under the shared wairon's supervisor, its workers real threads
// running a small stand-in for the thread's own side: each connection's bytes
// carried whole and in order both ways, a thread that throws or exits taking
// only its own sessions along, a session closed by either side, a worker that
// cannot be started, and the table of live threads kept as threads come and go.
// ---------------------------------------------------------------------------

const seam = vi.hoisted(() => ({ entry: '' }));

vi.mock('worker_threads', async (original) => {
  const real = await original<typeof import('worker_threads')>();
  return {
    ...real,
    Worker: class extends real.Worker {
      constructor(_file: string, options: import('worker_threads').WorkerOptions) { super(seam.entry, { ...options, execArgv: [] }); }
    },
  };
});
vi.mock('../../../src/mcp/shared/server-adapter.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  redirectLog: () => 'the-log-file',
}));

const { SharedWaironSupervisor } = await import('../../../src/mcp/shared/supervisor.js');
const { handleConnection } = await import('../../../src/mcp/shared/listener.js');
const adapter = await import('../../../src/mcp/shared/server-adapter.js');

const savedEnv = { ...process.env };
const savedCwd = process.cwd();
let base = '';
let standIn = '';
let said: string[] = [];
let sockets: net.Socket[] = [];
let letGo: Array<() => Promise<unknown>> = [];

beforeAll(() => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-pt-entry-')));
  standIn = path.join(dir, 'stand-in.cjs');
  fs.writeFileSync(standIn, `
const { parentPort, workerData, threadId } = require('worker_threads');
const closed = [];
parentPort.on('message', (m) => {
  if (m.kind === 'open') {
    const what = m.hello.sessionId;
    if (what === 'refuse') parentPort.postMessage({ kind: 'failed', session: m.session, reason: 'no such project' });
    else if (what === 'exit') process.exit(3);
    else if (what !== 'silent') parentPort.postMessage({ kind: 'opened', session: m.session,
      announcement: JSON.stringify({ thread: threadId, live: [...workerData.liveThreads].filter((id) => id !== 0), dispatcher: workerData.dispatcher, closed }) });
  } else if (m.kind === 'bytes') {
    const text = Buffer.from(m.chunk).toString('latin1');
    if (text.startsWith('throw')) throw new Error('boom');
    else if (text.startsWith('close')) parentPort.postMessage({ kind: 'closed', session: m.session });
    else parentPort.postMessage({ kind: 'bytes', session: m.session, chunk: m.chunk });
  } else if (m.kind === 'closed') closed.push(m.session);
  else if (m.kind === 'end') process.exit(0);
});
`);
});

beforeEach(() => {
  seam.entry = standIn;
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-pt-')));
  process.env['LOCALAPPDATA'] = base;
  process.env['XDG_RUNTIME_DIR'] = base;
  process.env['WAIRON_CONFIG_DIR'] = base;
  process.env['WAIRON_SHARED_THREAD_LINGER'] = '1s';
  process.env['WAIRON_SHARED_IDLE'] = '1h';
  said = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(((line: string) => { said.push(String(line)); return true; }) as never);
});

afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const stop of letGo.splice(0)) await stop();
  process.chdir(savedCwd);
  vi.restoreAllMocks();
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* a pipe still open */ }
});

interface Inside { threads: Map<string, { thread: { end(): Promise<void>; isGone(): boolean }; linger: NodeJS.Timeout | null }>; stopIdle(): void; serving: { listener: net.Server } }

async function sharedWairon(): Promise<Inside> {
  const supervisor = new SharedWaironSupervisor(handleConnection);
  await supervisor.serveShared();
  const inside = supervisor as unknown as Inside;
  letGo.push(async () => {
    inside.serving.listener.close();
    await Promise.all([...inside.threads.values()].map(({ thread, linger }) => { if (linger) clearTimeout(linger); return thread.end(); }));
    inside.stopIdle();
  });
  return inside;
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const reach = (sessionId: string, name: string, boundMs = 5000) => {
  const root = path.join(base, name);
  return adapter.connect(adapter.endpoint(), { sessionId, practices: [], binding: { root, folder: root, how: 'cwd' } }, false, Date.now() + boundMs);
};

/** What the stand-in's announcement says. */
interface Announced { thread: number; live: number[]; dispatcher: string; closed: number[] }

/** An admitted session: its announcement, what it received, and whether its connection closed. */
async function session(sessionId: string, name: string): Promise<{ socket: net.Socket; said: Announced; got: () => Buffer; closed: () => boolean }> {
  const result = await reach(sessionId, name);
  expect(result.outcome, result.reason ?? '').toBe('admitted');
  const socket = result.connection!;
  sockets.push(socket);
  const chunks: Buffer[] = [];
  let closed = false;
  socket.on('data', (c: Buffer) => chunks.push(c));
  socket.on('close', () => { closed = true; });
  socket.on('error', () => { closed = true; });
  socket.resume();
  return { socket, said: JSON.parse(result.admission!.announcement!) as Announced, got: () => Buffer.concat(chunks), closed: () => closed };
}

async function until(what: string, holds: () => boolean, boundMs = 5000): Promise<void> {
  const deadline = Date.now() + boundMs;
  while (!holds()) {
    if (Date.now() > deadline) throw new Error(`not within ${boundMs} ms: ${what}`);
    await wait(10);
  }
}

describe('a project\'s thread', () => {
  it('serves its project\'s sessions together, listed as live, and carries each one\'s bytes whole and in order', async () => {
    await sharedWairon();
    const a = await session('a', 'p');
    const b = await session('b', 'p');
    const other = await session('c', 'q');
    expect(a.said.thread).toBe(b.said.thread);
    expect(other.said.thread).not.toBe(a.said.thread);
    expect(other.said.live).toEqual(expect.arrayContaining([a.said.thread, other.said.thread]));
    expect(a.said.dispatcher).toBe(process.argv[1]);
    const big = Buffer.alloc(1_500_000, 0);
    for (let i = 0; i < big.length; i++) big[i] = 65 + (i % 23);
    a.socket.write(big);
    b.socket.write('only b');
    await until('the bytes back', () => a.got().length === big.length && b.got().length === 6);
    expect(a.got().equals(big)).toBe(true);
    expect(b.got().toString()).toBe('only b');
  });

  it('that throws takes only its own sessions along, and the next one gets a fresh thread', async () => {
    const inside = await sharedWairon();
    const a = await session('a', 'p');
    const b = await session('b', 'p');
    const other = await session('c', 'q');
    a.socket.write('throw');
    await until('the sessions of the thread that ended', () => a.closed() && b.closed());
    expect(said.join('')).toMatch(/the thread of the project at .*p ended: boom/);
    expect(inside.threads.size).toBe(1);
    other.socket.write('still here');
    await until('the other project', () => other.got().toString() === 'still here');
    const again = await session('a', 'p');
    expect(again.said.thread).not.toBe(a.said.thread);
    // The thread that ended is out of the table, and its place is free.
    expect(again.said.live.sort()).toEqual([other.said.thread, again.said.thread].sort());
  });

  it('that ends while it opens a session has that session refused, with the reason', async () => {
    const inside = await sharedWairon();
    expect(await reach('exit', 'p')).toMatchObject({ outcome: 'refused', reason: expect.stringMatching(/ended before it answered \(exit code 3\)/) });
    expect(inside.threads.size).toBe(0);
    expect(await reach('refuse', 'p')).toMatchObject({ outcome: 'refused', reason: expect.stringMatching(/no such project/) });
  });

  it.each([
    ['throws at once', 'not-a-path'],
    ['fails as it loads', path.join(os.tmpdir(), 'wairon-no-such-entry.cjs')],
  ])('whose worker %s is refused and not kept', async (_what, entry) => {
    const inside = await sharedWairon();
    seam.entry = entry;
    expect((await reach('a', 'p')).outcome).toBe('refused');
    expect(inside.threads.size).toBe(0);
    seam.entry = standIn;
    expect((await session('a', 'p')).said.live).toHaveLength(1);
  });

  it('a connection closed while the thread opens its session is told to the thread, and a later one is served', async () => {
    await sharedWairon();
    const first = await session('a', 'p');
    expect((await reach('silent', 'p', 400)).outcome).toBe('unreachable');
    await wait(100);
    const later = await session('b', 'p');
    expect(later.said.thread).toBe(first.said.thread);
    expect(later.said.closed).toEqual([2]);
  });

  it('a session the thread closes has its connection ended; one the relay closes is told to the thread', async () => {
    await sharedWairon();
    const a = await session('a', 'p');
    const b = await session('b', 'p');
    a.socket.write('close');
    await until('the closed session', () => a.closed());
    b.socket.end();
    await until('the ended one', () => b.closed());
    await wait(50);
    expect((await session('c', 'p')).said.closed).toEqual([2]);
  });

  it('with no session for the linger ends its worker, and leaves the table', async () => {
    const inside = await sharedWairon();
    const a = await session('a', 'p');
    a.socket.end();
    await until('the thread\'s end', () => inside.threads.size === 0, 4000);
    const b = await session('b', 'q');
    await until('the worker gone', () => !b.said.live.includes(a.said.thread));
    expect(said.join('')).not.toMatch(/the thread of the project/);
  });

  it('ended with a session, when the shared wairon stops, closes its connection after what was written to it', async () => {
    const inside = await sharedWairon();
    const result = await reach('s1', 'p');
    expect(result.outcome, result.reason ?? '').toBe('admitted');
    const connection = result.connection!;
    sockets.push(connection);
    let got = '';
    connection.on('data', (c: Buffer) => { got += c.toString('latin1'); });
    const over = new Promise<void>((resolve) => connection.once('end', resolve));
    connection.write('the last answer');
    await vi.waitFor(() => expect(got).toContain('the last answer'), 3000);
    const [held] = [...inside.threads.values()];
    await held!.thread.end();
    await over;
    expect(held!.thread.isGone()).toBe(true);
  });

  it('asked to end before it ever ran is gone at once, and told so', async () => {
    const { ProjectThread } = await import('../../../src/mcp/shared/project-thread.js');
    let ended = 0;
    const thread = new ProjectThread(base, { dispatcher: 'd', buildStamp: adapter.endpoint().stamp }, () => { ended++; });
    await thread.end();
    expect([thread.isGone(), ended]).toEqual([true, 1]);
    await expect(thread.openSession(1, { sessionId: 's', practices: [], binding: { root: base, folder: base, how: '' } }, new net.Socket())).rejects.toThrow(/ending/);
    expect(ended).toBe(1);
  });
});

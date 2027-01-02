import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

// ---------------------------------------------------------------------------
// shared_wairon_supervisor with the endpoint portal, in this process: a relay is
// admitted only after both proofs, the admission its first frame; one thread per
// project folder, kept for the linger and forgotten when it ends; no thread
// started from a build that is not this process's own; and the end after the
// idle period. The project threads and the log redirect are stood in for;
// project-thread.test.ts runs the real ones.
// ---------------------------------------------------------------------------

const seam = vi.hoisted(() => ({ stale: false, failOpen: '', busy: null as Promise<void> | null }));

vi.mock('../../../src/mcp/shared/server-adapter.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  redirectLog: () => 'the-log-file',
}));
vi.mock('../../../src/mcp/build.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  isBuildStale: () => seam.stale,
}));
vi.mock('../../../src/mcp/shared/project-thread.js', () => {
  /** A project thread without a worker: it notes what it is asked, and answers as one that opened the session. */
  class ProjectThread {
    static readonly all: ProjectThread[] = [];
    readonly opened: number[] = [];
    readonly connected: number[] = [];
    private readonly connections = new Map<number, net.Socket>();
    private gone = false;
    endAsked = false;
    constructor(readonly root: string, readonly build: unknown, private readonly onEnded: () => void) { ProjectThread.all.push(this); }
    async openSession(session: number, _hello: unknown, connection: net.Socket): Promise<string> {
      this.opened.push(session);
      if (seam.failOpen) throw new Error(seam.failOpen);
      this.connections.set(session, connection);
      return `project stand-in at ${this.root}`;
    }
    async connectSession(session: number): Promise<void> {
      this.connected.push(session);
      this.connections.get(session)!.write(`${JSON.stringify({ from: 'the session' })}\n`);
    }
    /** A worker reads the request to end only when the call it runs is over. */
    async end(): Promise<void> { this.endAsked = true; await seam.busy; this.stop(); }
    /** The worker is gone, asked or unasked. */
    stop(): void { this.gone = true; this.onEnded(); }
    isGone(): boolean { return this.gone; }
  }
  return { ProjectThread };
});

const { SharedWaironSupervisor } = await import('../../../src/mcp/shared/supervisor.js');
const { handleConnection } = await import('../../../src/mcp/shared/listener.js');
const adapter = await import('../../../src/mcp/shared/server-adapter.js');
const { ProjectThread } = await import('../../../src/mcp/shared/project-thread.js') as unknown as {
  ProjectThread: { all: Array<{ root: string; build: { dispatcher: string; buildStamp: unknown }; opened: number[]; connected: number[]; isGone(): boolean; endAsked: boolean; stop(): void }> };
};

const savedEnv = { ...process.env };
const savedCwd = process.cwd();
let base = '';
let sockets: net.Socket[] = [];
let exits: unknown[] = [];
/** Lets go of what each test's supervisor holds, its countdowns with it. */
let letGo: Array<() => void> = [];

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-sup-')));
  process.env['LOCALAPPDATA'] = base;
  process.env['XDG_RUNTIME_DIR'] = base;
  process.env['WAIRON_CONFIG_DIR'] = base;
  process.env['WAIRON_SHARED_THREAD_LINGER'] = '1s';
  process.env['WAIRON_SHARED_IDLE'] = '1h';
  seam.stale = false;
  seam.failOpen = '';
  seam.busy = null;
  ProjectThread.all.length = 0;
  exits = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  vi.spyOn(process, 'exit').mockImplementation(((code?: unknown) => { exits.push(code); }) as never);
});

afterEach(() => {
  for (const stop of letGo.splice(0)) stop();
  for (const s of sockets) s.destroy();
  sockets = [];
  process.chdir(savedCwd);
  vi.restoreAllMocks();
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* a pipe still open */ }
});

async function sharedWairon(): Promise<InstanceType<typeof SharedWaironSupervisor>> {
  const supervisor = new SharedWaironSupervisor(handleConnection);
  await supervisor.serveShared();
  const inside = supervisor as unknown as { threads: Map<string, { linger: NodeJS.Timeout | null }>; stopIdle(): void; serving: { listener: net.Server } };
  letGo.push(() => {
    for (const { linger } of inside.threads.values()) if (linger) clearTimeout(linger);
    inside.threads.clear();
    inside.stopIdle();
    inside.serving.listener.close();
  });
  return supervisor;
}

const hello = (sessionId: string, root = path.join(base, 'p')) =>
  ({ sessionId, practices: ['tdd'], binding: { root, folder: root, how: 'cwd' } });
const reach = (sessionId: string, root?: string) => adapter.connect(adapter.endpoint(), hello(sessionId, root), false, Date.now() + 3000);
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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
    socket.resume();
  });
}

/** An admitted session of a project; its connection closed after the test. */
async function admitted(sessionId: string, root?: string): Promise<net.Socket> {
  const result = await reach(sessionId, root);
  expect(result.outcome, result.reason ?? '').toBe('admitted');
  sockets.push(result.connection!);
  return result.connection!;
}

describe('the shared wairon\'s admission', () => {
  it('writes its token, and admits a proven session: the admission first, then the session connected', async () => {
    await sharedWairon();
    const ep = adapter.endpoint();
    expect(fs.existsSync(path.join(ep.runFolder, `${ep.key}.token`))).toBe(true);
    const result = await reach('session-A');
    sockets.push(result.connection!);
    expect(result.outcome).toBe('admitted');
    expect(result.admission).toEqual({
      accepted: true, processId: process.pid, logFile: 'the-log-file', announcement: `project stand-in at ${path.join(base, 'p')}`,
    });
    expect(await nextFrame(result.connection!)).toEqual({ from: 'the session' });
    // The thread stands for the build this process was started from, and starts CLI runs through the same dispatcher.
    expect(ProjectThread.all[0]!.build).toEqual({ dispatcher: process.argv[1], buildStamp: ep.stamp });
  });

  it('refuses a wrong proof with an admission saying so, and starts no thread', async () => {
    await sharedWairon();
    const socket = net.connect(adapter.endpoint().address);
    sockets.push(socket);
    await new Promise((r) => socket.once('connect', r));
    socket.write(`${JSON.stringify({ verb: 'challenge', nonce: crypto.randomBytes(32).toString('hex') })}\n`);
    const challenge = await nextFrame(socket);
    expect(challenge).toEqual({ proof: expect.stringMatching(/^[0-9a-f]{64}$/), nonce: expect.stringMatching(/^[0-9a-f]{64}$/) });
    // A reflection: the endpoint's own proof sent back as the relay's.
    socket.write(`${JSON.stringify({ verb: 'openSession', proof: challenge['proof'], hello: hello('session-R') })}\n`);
    expect(await nextFrame(socket)).toMatchObject({ accepted: false, reason: expect.stringMatching(/proof/) });
    expect(ProjectThread.all).toEqual([]);
  });

  it.each([
    ['a first frame that is not the challenge', { verb: 'openSession', proof: 'x', hello: { sessionId: 's' } }, false],
    ['a hello that says nowhere the session works', { verb: 'openSession', proof: 'x', hello: { sessionId: 's', practices: [] } }, true],
  ])('closes the connection unanswered on %s', async (_what, frame, challenged) => {
    await sharedWairon();
    const socket = net.connect(adapter.endpoint().address);
    sockets.push(socket);
    await new Promise((r) => socket.once('connect', r));
    if (challenged) {
      socket.write(`${JSON.stringify({ verb: 'challenge', nonce: 'aa' })}\n`);
      await nextFrame(socket);
    }
    const closed = new Promise<string>((resolve) => {
      let got = '';
      socket.on('data', (c) => { got += c.toString('utf8'); });
      socket.on('close', () => resolve(got));
    });
    socket.write(`${JSON.stringify(frame)}\n`);
    expect(await closed).toBe('');
  });

  it('refuses a session its thread could not open, with the thread\'s reason', async () => {
    await sharedWairon();
    seam.failOpen = 'the thread said no';
    expect(await reach('session-F')).toMatchObject({ outcome: 'refused', reason: expect.stringMatching(/could not be opened \(the thread said no\)/) });
    // The refused connection is not counted any more: its thread ends after the linger.
    await wait(1300);
    expect(ProjectThread.all[0]!.endAsked).toBe(true);
  });
});

describe('one thread per project', () => {
  it('sessions of one project share its thread, two projects have one each', async () => {
    await sharedWairon();
    await admitted('s1');
    await admitted('s2');
    await admitted('s3', path.join(base, 'q'));
    expect(ProjectThread.all.map((t) => t.opened)).toEqual([[1, 2], [3]]);
    expect(ProjectThread.all.map((t) => t.connected)).toEqual([[1, 2], [3]]);
  });

  it.runIf(process.platform === 'win32' || process.platform === 'darwin')('two spellings of one folder share a thread', async () => {
    await sharedWairon();
    await admitted('s1', path.join(base, 'Project'));
    await admitted('s2', `${path.join(base, 'pROJECT')}${path.sep}`);
    expect(ProjectThread.all.map((t) => t.opened)).toEqual([[1, 2]]);
  });

  it('a thread is kept for the linger after its last session, and ended after it; the next session gets a fresh one', async () => {
    await sharedWairon();
    (await admitted('s1')).destroy();
    await wait(300);
    // A session that comes back within the linger keeps the thread.
    const again = await admitted('s1');
    await wait(1200);
    expect(ProjectThread.all.map((t) => t.endAsked)).toEqual([false]);
    again.destroy();
    await wait(1300);
    expect(ProjectThread.all.map((t) => t.endAsked)).toEqual([true]);
    await admitted('s1');
    expect(ProjectThread.all.map((t) => t.opened)).toEqual([[1, 2], [3]]);
  });

  it('a thread that ended unasked is forgotten, and a late close of its sessions touches the fresh one in nothing', async () => {
    await sharedWairon();
    const old = await admitted('s1');
    ProjectThread.all[0]!.stop();
    await admitted('s1');
    expect(ProjectThread.all).toHaveLength(2);
    old.destroy();
    await wait(1300);
    expect(ProjectThread.all[1]!.endAsked).toBe(false);
  });

  it('a changed build refuses a session that needs a new thread, and keeps serving the threads that run', async () => {
    await sharedWairon();
    await admitted('s1');
    seam.stale = true;
    await admitted('s2');
    expect(await reach('s3', path.join(base, 'q'))).toMatchObject({ outcome: 'refused', reason: expect.stringMatching(/build on disk changed/) });
    expect(ProjectThread.all).toHaveLength(1);
  });
});

describe('the end of the shared wairon', () => {
  it('ends after the idle period without a thread, its token gone and its endpoint closed', async () => {
    process.env['WAIRON_SHARED_IDLE'] = '1s';
    await sharedWairon();
    const ep = adapter.endpoint();
    const session = await admitted('s1');
    await wait(1300);
    expect(exits).toEqual([]);
    session.destroy();
    // The linger, then the idle period.
    await wait(1400);
    expect(ProjectThread.all[0]!.isGone()).toBe(true);
    expect(exits).toEqual([]);
    await wait(1000);
    expect(exits).toEqual([0]);
    expect(adapter.readToken(ep)).toBeNull();
    expect((await adapter.connect(ep, hello('s2'), false, Date.now() + 1000)).outcome).toBe('unreachable');
  });

  it('a stop takes no new session and waits for the call each thread runs', async () => {
    const supervisor = await sharedWairon();
    const ep = adapter.endpoint();
    await admitted('s1');
    await admitted('s2', path.join(base, 'q'));
    let finish = (): void => {};
    seam.busy = new Promise<void>((resolve) => { finish = resolve; });
    const stopped = supervisor.stop();
    expect(adapter.readToken(ep)).toBeNull();
    expect((await reach('s3')).outcome).toBe('unreachable');
    expect(ProjectThread.all.map((thread) => thread.endAsked)).toEqual([true, true]);
    // A relay whose challenge was answered just before: nobody is taken any more, and no thread is started for it.
    await expect(supervisor.admit('a proof', 'a nonce', hello('s4', path.join(base, 'r')), new net.Socket(), 'a nonce')).rejects.toThrow(/ending/);
    expect(ProjectThread.all).toHaveLength(2);
    expect(exits).toEqual([]);
    finish();
    await stopped;
    expect(ProjectThread.all.every((thread) => thread.isGone())).toBe(true);
    expect(exits).toEqual([0]);
  });

  it('a stop waits at most ten seconds for a thread that does not finish', async () => {
    const supervisor = await sharedWairon();
    await admitted('s1');
    seam.busy = new Promise<void>(() => { /* never over */ });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      void supervisor.stop();
      await vi.advanceTimersByTimeAsync(9_900);
      expect(exits).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      expect(exits).toEqual([0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reaches the collector without a start flag to give an ended thread\'s memory back', async () => {
    const supervisor = new SharedWaironSupervisor(handleConnection);
    supervisor.reclaimMemory();
    const { collectGarbage } = supervisor as unknown as { collectGarbage: unknown };
    expect(typeof collectGarbage).toBe('function');
    supervisor.reclaimMemory();
  });

  it('a start that loses the endpoint to another shared wairon ends quietly, the winner\'s token left alone', async () => {
    await sharedWairon();
    const token = adapter.readToken(adapter.endpoint());
    await new SharedWaironSupervisor(handleConnection).serveShared();
    expect(exits).toEqual([0]);
    expect(adapter.readToken(adapter.endpoint())).toBe(token);
  });
});

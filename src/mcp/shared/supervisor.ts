// ---------------------------------------------------------------------------
// shared_wairon_supervisor — the shared wairon's lifetime, on its main thread,
// which does nothing but this and carrying bytes, so it answers every relay at
// once whatever the projects are doing. It takes the endpoint of its build and
// environment, proves itself to each relay, admits the relays that prove they
// know the token, and keeps one project_thread per project folder in use: started
// with the folder's first session, ended after it had none for the linger. With
// no thread left for the idle period it ends the process.
// It runs no tool, reads no spec and looks at no session's folder.
// ---------------------------------------------------------------------------

import * as net from 'net';
import * as v8 from 'v8';
import * as vm from 'vm';
import { folderKey } from '../../utils/fs.js';
import { isBuildStale } from '../build.js';
import { durationSetting } from './common.js';
import { ProjectThread } from './project-thread.js';
import * as server from './server-adapter.js';
import type { SharedAdmission, SharedChallenge, SharedConnection, SharedEndpoint, SharedSessionHello, SocketIdentity } from './types.js';

/** idlePeriod: how long the shared wairon keeps running with no project thread (WAIRON_SHARED_IDLE). */
const idlePeriodMs = (): number => durationSetting('WAIRON_SHARED_IDLE', 10 * 60_000);
/** threadLinger: how long a project's thread is kept after its last session closed (WAIRON_SHARED_THREAD_LINGER). */
const threadLingerMs = (): number => durationSetting('WAIRON_SHARED_THREAD_LINGER', 2 * 60_000);

/**
 * How long after a thread ended its memory is given back: a worker's pages reach the process's pool
 * only after its exit was told, and V8 lets go only of pages that lay there for a while (measured:
 * a collection frees them from 12 seconds on, none before).
 */
const RECLAIM_AFTER_MS = 30_000;

/** How long a stop waits for all project threads together to finish the call each is running. */
const STOP_BOUND_MS = 10_000;

/**
 * What the shared endpoint's listener runs on each connection: the shared endpoint portal's router,
 * handed to the supervision by whoever builds it, so this module never imports the Portal that calls it.
 */
export type ConnectionHandler = (socket: net.Socket, supervisor: SharedWaironSupervisor) => void;

/** One project's thread, the numbers of its open sessions, and its linger once it has none. */
interface HeldThread { thread: ProjectThread; sessions: Set<number>; linger: NodeJS.Timeout | null }

/** What the process holds once it serves: its endpoint, token, log, listener and the socket it bound. */
interface Serving {
  ep: SharedEndpoint;
  token: string;
  logFile: string;
  listener: net.Server;
  identity: SocketIdentity | null;
  /** Set once the socket path holds another process's socket: no new connection is admitted. */
  displaced: boolean;
}

/** shared_wairon_supervisor — one per shared process. */
export class SharedWaironSupervisor {
  /** The thread each project folder is served on, by the folder's key. */
  private readonly threads = new Map<string, HeldThread>();
  /** Set once stop has begun: nobody is admitted any more. */
  private stopping = false;
  /** The threads let go of that have not ended yet. */
  private readonly ending = new Set<ProjectThread>();
  private serving: Serving | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private admitted = 0;
  private collectGarbage: (() => void) | null | undefined;

  /** onConnection: the shared endpoint portal's router, run on each connection the listener accepts. */
  constructor(private readonly onConnection: ConnectionHandler) {}

  /** shared_wairon_supervisor.serveShared — be the shared wairon until it has had no project thread for the idle period. */
  async serveShared(): Promise<void> {
    // Step 1: the same endpoint the relay that started this process computed, and the build its threads stand for.
    const ep = server.endpoint();
    // Step 2: the start attempt its starter set, before it is removed.
    const attempt = process.env['WAIRON_SHARED_ATTEMPT'] ?? '';
    // Step 3.
    server.forgetSessionVariables(ep);
    // Step 4: no session's folder is the process's own.
    process.chdir(ep.runFolder);
    // Step 5: this process's stderr, its threads' included.
    const logFile = server.redirectLog(ep);
    process.stderr.write(`[wairon mcp] shared wairon ${ep.key}, process ${process.pid}\n`);
    // Step 6.
    await server.clearStaleSocket(ep);
    // Step 7.
    const listener = net.createServer((socket) => this.onConnection(socket, this));
    const unbound = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      listener.once('error', (e: NodeJS.ErrnoException) => resolve(e));
      listener.listen(ep.address, () => {
        // Steps 9-10: the identity of the socket bound, then the token, before any connection is served.
        this.serving = { ep, logFile, listener, identity: server.socketIdentity(ep), token: server.writeToken(ep), displaced: false };
        resolve(null);
      });
    });
    // Step 8: could the listener bind?
    if (unbound !== null) return this.endUnbound(ep, unbound, attempt);
    listener.on('error', (e) => process.stderr.write(`[wairon mcp] listener error: ${e.message}\n`));
    // Step 11: a termination signal ends it.
    this.onSignals();
    // Step 12: no session has arrived yet.
    this.armIdle();
    // Step 13: the listener keeps the process running until idleExpired ends it.
  }

  /** shared_wairon_supervisor.prove — this shared wairon's proof of the token over a relay's nonce. */
  prove(nonce: string): SharedChallenge {
    // Step 1: serveShared kept the token before any connection was served.
    const serving = this.requireServing();
    // Steps 2-3, 8: a socket path that holds another process's socket admits no new connection.
    if (serving.displaced || !this.ownsSocket(serving)) {
      serving.displaced = true;
      throw new Error('the socket path holds another shared wairon');
    }
    // Steps 4-5: a token file another start overwrote is written again, so the relays read the token of the process at the path.
    if (server.readToken(serving.ep) !== serving.token) serving.token = server.writeToken(serving.ep);
    // Steps 6-7.
    return server.answerChallenge(serving.token, nonce);
  }

  /** shared_wairon_supervisor.admit — admit one connection whose proof is right, its session opened on its project's thread. */
  async admit(proof: string, endpointNonce: string, hello: SharedSessionHello, connection: SharedConnection, relayNonce: string): Promise<SharedAdmission> {
    const serving = this.requireServing();
    const base = { processId: process.pid, logFile: serving.logFile };
    const refused = (reason: string): SharedAdmission => ({ ...base, accepted: false, reason });
    // Steps 1, 18: once stop has begun nobody is taken; closed unanswered, the relay reaches again.
    if (this.stopping) throw new Error('the shared wairon is ending');
    // Steps 2-3, 15: a wrong proof is refused (logged, never the token).
    if (!server.checkProof(serving.token, endpointNonce, proof, relayNonce)) {
      process.stderr.write('[wairon mcp] refused a connection: its proof of the connection token is wrong\n');
      return refused('the proof of the connection token is wrong');
    }
    // Step 4: the connection's number, and its close heard of before anything is waited for.
    const session = ++this.admitted;
    const { root } = hello.binding;
    connection.once('close', () => this.sessionClosed(root, session));
    // Steps 5-6: the project's thread, one that is not ending.
    let held = this.threads.get(folderKey(root));
    if (!held) {
      // Steps 7-8, 16: a thread started now would load the build that is on disk now.
      if (isBuildStale(serving.ep.stamp)) return refused('the build on disk changed since this shared wairon started');
      // Step 9: a new thread, its end heard of.
      held = this.hold(root, serving.ep);
    }
    // Step 10: the session counted, which stops the thread's linger and the idle countdown.
    held.sessions.add(session);
    if (held.linger) { clearTimeout(held.linger); held.linger = null; }
    this.stopIdle();
    // Steps 11, 17: opened on the thread, its server not connected.
    let announcement: string;
    try {
      announcement = await held.thread.openSession(session, hello, connection);
    } catch (e) {
      return refused(`the session could not be opened (${e instanceof Error ? e.message : String(e)})`);
    }
    // Step 12: the accepted admission is the first frame on the connection.
    const admission: SharedAdmission = { ...base, accepted: true, announcement };
    connection.write(`${JSON.stringify(admission)}\n`);
    // Step 13: only now the session is connected and its bytes carried.
    await held.thread.connectSession(session);
    // Step 14.
    return admission;
  }

  /** shared_wairon_supervisor.sessionClosed — a session's connection closed. */
  sessionClosed(root: string, session: number): void {
    // Step 1: one not counted, or a root whose thread is another by now, changes nothing.
    const held = this.threads.get(folderKey(root));
    if (!held || !held.sessions.delete(session)) return;
    // Steps 2-3: the thread's last session starts its linger.
    if (held.sessions.size === 0) {
      held.linger = setTimeout(() => { void this.lingerExpired(root); }, threadLingerMs());
      // The listener keeps the process running; a countdown never does.
      held.linger.unref();
    }
    // Step 4.
  }

  /** shared_wairon_supervisor.lingerExpired — a thread's linger ran out: end it when it still has no session. */
  async lingerExpired(root: string): Promise<void> {
    const key = folderKey(root);
    const held = this.threads.get(key);
    // Steps 1, 5: a session that arrived meanwhile keeps the thread.
    if (!held || held.sessions.size > 0) return;
    // Step 2: let go of it first, so a session that arrives while it ends gets a fresh one.
    this.threads.delete(key);
    this.ending.add(held.thread);
    // Steps 3-4: threadEnded hears of its end.
    await held.thread.end();
  }

  /** shared_wairon_supervisor.threadEnded — a project's thread is gone, asked or unasked. */
  threadEnded(root: string): void {
    // Step 1: forget it when it is still the one held for its root (a fresh one there runs on), and stop its linger.
    const key = folderKey(root);
    const held = this.threads.get(key);
    if (held?.thread.isGone()) {
      if (held.linger) clearTimeout(held.linger);
      this.threads.delete(key);
    }
    for (const thread of this.ending) if (thread.isGone()) this.ending.delete(thread);
    // Step 2: its memory goes back to the system once V8 lets go of it.
    setTimeout(() => this.reclaimMemory(), RECLAIM_AFTER_MS).unref();
    // Steps 3-5: with no thread left the idle countdown starts.
    if (this.threads.size === 0 && this.ending.size === 0) this.armIdle();
  }

  /**
   * shared_wairon_supervisor.reclaimMemory — collect this thread's garbage once (milliseconds on its
   * small heap), which makes V8 hand back the pages ended threads left in the process's pool. Where the
   * collector cannot be reached nothing happens, and the next thread uses that memory again.
   */
  reclaimMemory(): void {
    if (this.collectGarbage === undefined) {
      try {
        v8.setFlagsFromString('--expose-gc');
        const gc = vm.runInNewContext('gc') as unknown;
        this.collectGarbage = typeof gc === 'function' ? gc as () => void : null;
      } catch {
        this.collectGarbage = null;
      }
    }
    this.collectGarbage?.();
  }

  /** shared_wairon_supervisor.idleExpired — no project thread for the idle period: end the shared process. */
  async idleExpired(): Promise<void> {
    this.idleTimer = null;
    // Steps 1, 7: a session that arrived meanwhile keeps it running.
    if (this.threads.size > 0 || this.ending.size > 0) return;
    process.stderr.write('[wairon mcp] no project in use for the idle period: the shared wairon ends\n');
    // Steps 2-4.
    this.shutdown();
    // Steps 5-6.
    process.exit(0);
  }

  /**
   * shared_wairon_supervisor.stop — a signal tells the process to end: every project thread finishes the
   * call it is running first, so no write of several files is cut half way, for at most STOP_BOUND_MS together.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    // Steps 1-3: no session is taken from here on; a second signal finds no handler of ours and ends the process at once.
    this.shutdown();
    // Step 4: a thread reads the request to end only when the call it runs is over.
    const threads = [...this.ending, ...[...this.threads.values()].map((held) => held.thread)];
    const bound = new Promise<void>((resolve) => { setTimeout(resolve, STOP_BOUND_MS); });
    await Promise.race([Promise.all(threads.map((thread) => thread.end())), bound]);
    // Steps 5-6.
    process.exit(0);
  }

  /** Hold a new thread for a project folder, to hear of when its worker ends. */
  private hold(root: string, ep: SharedEndpoint): HeldThread {
    const build = { dispatcher: process.argv[1] ?? ep.stamp.path, buildStamp: ep.stamp };
    const held: HeldThread = { thread: new ProjectThread(root, build, () => this.threadEnded(root)), sessions: new Set(), linger: null };
    this.threads.set(folderKey(root), held);
    return held;
  }

  /** Steps 14-17 of serveShared: end a process that could not listen. */
  private endUnbound(ep: SharedEndpoint, unbound: NodeJS.ErrnoException, attempt: string): void {
    if (unbound.code === 'EADDRINUSE') {
      // Step 15: another shared wairon already listens here: end quietly, its token left alone.
      process.stderr.write(`[wairon mcp] another shared wairon already serves ${ep.address}; this one ends\n`);
      process.exit(0);
    } else {
      // Steps 16-17: the bind error recorded under this start attempt, then the end.
      server.recordStartFailure(ep, unbound.message, attempt);
      process.stderr.write(`[wairon mcp] the shared wairon could not listen on ${ep.address}: ${unbound.message}\n`);
      process.exit(1);
    }
  }

  private requireServing(): Serving {
    if (!this.serving) throw new Error('this process is not the shared wairon');
    return this.serving;
  }

  private armIdle(): void {
    this.stopIdle();
    this.idleTimer = setTimeout(() => { void this.idleExpired(); }, idlePeriodMs());
    // The listener keeps the process running; the countdown alone never does.
    this.idleTimer.unref();
  }

  private stopIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /**
   * Whether the socket path still holds the socket this process bound. With no identity kept (always on
   * Windows, and on POSIX when the look right after the bind failed) the endpoint counts as its own.
   */
  private ownsSocket(serving: Serving): boolean {
    if (serving.identity === null) return true;
    const now = server.socketIdentity(serving.ep);
    return now !== null && now.dev === serving.identity.dev && now.ino === serving.identity.ino;
  }

  /** Stop listening (POSIX: only while the path holds this process's socket) and remove this process's token. */
  private shutdown(): void {
    const serving = this.serving;
    if (!serving) return;
    if (this.ownsSocket(serving)) { try { serving.listener.close(); } catch { /* closed */ } }
    server.clearEndpoint(serving.ep, serving.token);
  }

  /** A termination signal stops the process once; any signal after it has its default effect, the end at once. */
  private onSignals(): void {
    const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
    const end = (): void => {
      for (const signal of signals) process.removeListener(signal, end);
      void this.stop();
    };
    for (const signal of signals) process.on(signal, end);
  }
}

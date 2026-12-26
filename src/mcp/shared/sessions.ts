// ---------------------------------------------------------------------------
// mcp_session_supervisor — the live MCP sessions of this process: opens a
// session Actor for each session it is handed (the one stdio session of
// `wairon mcp serve`, or each connection the shared wairon admits), counts it
// live until its transport closes, and closes it then. In the shared process it
// is also the process's lifetime and memory: the endpoint, the log, the
// validator's limits, the listener, the token, the proofs, the release of what
// a closed session alone opened, and the end after the idle period.
// Out of memory is not caught: the heap limit ends the process, and every relay
// sees its connection drop and recovers its session.
// ---------------------------------------------------------------------------

import * as net from 'net';
import * as path from 'path';
import * as v8 from 'v8';
import { files } from '../../io/index.js';
import { releaseSession } from '../adapters/core.js';
import { limitValidation, releaseRoot } from '../adapters/validator.js';
import * as server from './server-adapter.js';
import { McpSession } from './session.js';
import type { FramedTransport } from './transport.js';
import type { McpServerFactory, McpTransport, RelayJournal, SharedAdmission, SharedChallenge, SharedEndpoint, SharedSessionHello } from './types.js';

/** A duration setting read from the environment ("10m", "2s", "500ms"), at least 1 s; the default when unset or invalid. */
function durationSetting(name: string, fallbackMs: number): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec((process.env[name] ?? '').trim());
  if (!m) return fallbackMs;
  const ms = Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] as 'ms' | 's' | 'm' | 'h'];
  return ms >= 1000 ? ms : fallbackMs;
}

/** idlePeriod: how long the shared wairon keeps running with no session (WAIRON_SHARED_IDLE). */
const idlePeriodMs = (): number => durationSetting('WAIRON_SHARED_IDLE', 10 * 60_000);
/** releaseGrace: how long the shared wairon keeps what a closed session opened (WAIRON_SHARED_RELEASE_GRACE). */
const releaseGraceMs = (): number => durationSetting('WAIRON_SHARED_RELEASE_GRACE', 2 * 60_000);

/**
 * What the shared endpoint's listener runs on each connection: the shared endpoint portal's router,
 * handed to the supervision by whoever builds it, so this module never imports the Portal that calls it.
 */
export type ConnectionHandler = (socket: net.Socket, sessions: McpSessionSupervisor) => void;

/** One live session: its Actor and the transport it holds now. */
interface LiveSession { actor: McpSession; transport: McpTransport }

/** What only the shared process holds: its endpoint, token, log, listener and the inode it bound. */
interface SharedState {
  ep: SharedEndpoint;
  token: string | null;
  logFile: string;
  listener: net.Server;
  inode: { dev: number; ino: number } | null;
  /** Set once the socket path holds another process's socket: no new connection is admitted. */
  displaced: boolean;
  buildServer: McpServerFactory;
}

/** mcp_session_supervisor — one per process. */
export class McpSessionSupervisor {
  private readonly live = new Map<string, LiveSession>();
  private readonly releases = new Map<string, NodeJS.Timeout>();
  private idleTimer: NodeJS.Timeout | null = null;
  private shared: SharedState | null = null;
  private admitted = 0;

  /** onConnection: the shared endpoint portal's router, run on each connection the listener accepts. */
  constructor(private readonly onConnection: ConnectionHandler) {}

  /** mcp_session_supervisor.serveShared — be the shared wairon until it has had no session for the idle period. */
  async serveShared(buildServer: McpServerFactory): Promise<void> {
    // Step 1: the same endpoint the relay that started this process computed.
    const ep = server.endpoint();
    // Step 2: the heap limit and the start attempt its starter set, before they are removed.
    const heapAsked = process.env['WAIRON_SHARED_HEAP_MB'] ?? null;
    const attempt = process.env['WAIRON_SHARED_ATTEMPT'] ?? '';
    // Step 3.
    server.forgetSessionVariables(ep);
    // Step 4: no session's folder is the process's own.
    process.chdir(ep.runFolder);
    // Step 5.
    const logFile = server.redirectLog(ep);
    // Step 6: which heap limit took effect.
    const heapMb = Math.floor(v8.getHeapStatistics().heap_size_limit / (1024 * 1024));
    process.stderr.write(`[wairon mcp] shared wairon ${ep.key}, process ${process.pid}: heap limit ${heapMb} MB (asked ${heapAsked ?? 'none'} MB)\n`);
    // Step 7: two threads, so one long gate never holds every session.
    limitValidation({ maxThreads: 2, idlePeriod: '5m', heapLimitMb: Math.min(4096, Math.max(2048, Math.floor(heapMb / 2))) });
    // Step 8: listen on the endpoint.
    const listener = net.createServer((socket) => this.onConnection(socket, this));
    this.shared = { ep, token: null, logFile, listener, inode: null, displaced: false, buildServer };
    await this.clearStaleSocket(ep);
    const bound = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      listener.once('error', (e: NodeJS.ErrnoException) => resolve(e));
      listener.listen(ep.address, () => resolve(null));
    });
    // Steps 9, 13: could the listener bind?
    if (bound !== null) {
      if (bound.code === 'EADDRINUSE') {
        // Step 14: another shared wairon already listens here: end quietly, its token left alone.
        process.stderr.write(`[wairon mcp] another shared wairon already serves ${ep.address}; this one ends\n`);
        process.exit(0);
      }
      // Steps 15-16: the bind error recorded under this start attempt, then the end.
      server.recordStartFailure(ep, bound.message, attempt);
      process.stderr.write(`[wairon mcp] the shared wairon could not listen on ${ep.address}: ${bound.message}\n`);
      process.exit(1);
    }
    listener.on('error', (e) => process.stderr.write(`[wairon mcp] listener error: ${e.message}\n`));
    this.shared.inode = this.socketInode(ep);
    // Step 10: the token, only now that this process holds the endpoint.
    this.shared.token = server.writeToken(ep);
    this.onExit();
    // Step 11: no session has arrived yet.
    this.armIdle();
    // Step 12: the listener keeps the process running until idleExpired ends it.
  }

  /** mcp_session_supervisor.prove — this shared wairon's proof of the token over a relay's nonce. */
  prove(nonce: string): SharedChallenge {
    const shared = this.requireShared();
    // Step 1: a socket path that holds another process's socket admits no new connection.
    if (shared.displaced || !this.ownsSocket(shared)) {
      shared.displaced = true;
      throw new Error('the socket path holds another shared wairon');
    }
    // A token file another start overwrote is written again, so the relays read the token of the process at the path.
    if (shared.token === null || this.tokenOnDisk(shared.ep) !== shared.token) shared.token = server.writeToken(shared.ep);
    // Steps 2-3.
    return server.answerChallenge(shared.token, nonce);
  }

  /** mcp_session_supervisor.admit — admit one connection whose proof is right; the admission is its first frame. */
  async admit(proof: string, endpointNonce: string, hello: SharedSessionHello, transport: FramedTransport, relayNonce: string): Promise<SharedAdmission> {
    const shared = this.requireShared();
    const base = { processId: process.pid, logFile: shared.logFile };
    // Steps 1-2, 7: a wrong proof is refused (logged, never the token).
    if (shared.token === null || !server.checkProof(shared.token, endpointNonce, proof, relayNonce)) {
      process.stderr.write('[wairon mcp] refused a connection: its proof of the connection token is wrong\n');
      return { ...base, accepted: false, reason: 'the proof of the connection token is wrong' };
    }
    // Step 3: open the session, its server built but not connected.
    let announcement: string;
    try {
      announcement = await this.open(hello, transport, shared.buildServer);
    } catch (e) {
      return { ...base, accepted: false, reason: `the session could not be opened (${e instanceof Error ? e.message : String(e)})` };
    }
    // Step 4: the accepted admission is the first frame on the connection.
    const admission: SharedAdmission = { ...base, accepted: true, announcement };
    await transport.writeFrame(admission);
    // Step 5: only now the session's server is connected.
    await this.connect(hello.sessionId);
    // Step 6.
    return admission;
  }

  /** mcp_session_supervisor.open — open a session on a transport without connecting its server. */
  async open(hello: SharedSessionHello, transport: McpTransport, buildServer: McpServerFactory): Promise<string> {
    // Step 1: counted live; the idle countdown and a pending release of the same id stopped; an older holder closed.
    const id = hello.sessionId;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const pending = this.releases.get(id);
    if (pending) { clearTimeout(pending); this.releases.delete(id); }
    const older = this.live.get(id);
    const actor = new McpSession(this.shared ? `[wairon mcp #${++this.admitted}]` : '[wairon mcp]');
    this.live.set(id, { actor, transport });
    if (older) void older.actor.close();
    // Step 2: the session's Actor on its transport.
    let announcement: string;
    try {
      announcement = await actor.open(hello, transport, buildServer);
    } catch (e) {
      if (this.live.get(id)?.transport === transport) this.live.delete(id);
      throw e;
    }
    // Step 3: closed when its transport closes.
    const before = transport.onclose;
    transport.onclose = () => { before?.(); void this.close(id, transport); };
    // Step 4.
    return announcement;
  }

  /** mcp_session_supervisor.close — a session's transport closed. */
  async close(sessionId: string, transport: McpTransport): Promise<void> {
    // Steps 1, 9: only the connection the session holds now; an older one is ignored.
    const held = this.live.get(sessionId);
    if (!held || held.transport !== transport) return;
    // Steps 2-3.
    this.live.delete(sessionId);
    await held.actor.close();
    // Step 4: what follows is the shared wairon's.
    if (!this.shared) return;
    // Step 5: what the session opened is released after the grace period.
    const timer = setTimeout(() => { void this.release(sessionId); }, releaseGraceMs());
    timer.unref();
    this.releases.set(sessionId, timer);
    // Steps 6-7: the last session starts the idle countdown.
    if (this.live.size === 0) this.armIdle();
    // Step 8.
  }

  /** mcp_session_supervisor.release — the grace period ran out: give back what only this session opened. */
  async release(sessionId: string): Promise<void> {
    this.releases.delete(sessionId);
    // Steps 1, 6: a session live again keeps what it opened.
    if (this.live.has(sessionId)) return;
    // Step 2: only what no other session opened.
    const released = releaseSession(sessionId);
    // Step 3: the validator's memory of the released roots, here and in its threads.
    releaseRoot(released);
    // Steps 4-5.
    process.stderr.write(`[wairon mcp] released what session ${sessionId} alone opened: ${released.roots.length > 0 ? released.roots.join(', ') : 'nothing'}\n`);
  }

  /** mcp_session_supervisor.idleExpired — no session for the idle period: end the shared process. */
  async idleExpired(): Promise<void> {
    this.idleTimer = null;
    // Steps 1, 6: a session that arrived meanwhile keeps it running.
    if (this.live.size > 0) return;
    // Steps 2-4.
    process.stderr.write('[wairon mcp] no session for the idle period: the shared wairon ends\n');
    this.shutdown();
    process.exit(0);
  }

  /** mcp_session_supervisor.resume — open the rest of a session that lost the shared wairon on this process's stdio. */
  async resume(hello: SharedSessionHello, journal: RelayJournal, buildServer: McpServerFactory): Promise<string> {
    // Step 1: the transport primed with the journal.
    const transport = server.resumeHere(journal);
    // Step 2: opened with the journal's practice entries.
    const announcement = await this.open({ ...hello, practices: [...journal.practices] }, transport, buildServer);
    // Step 3: then connected, in the same order as an admission.
    await this.connect(hello.sessionId);
    // Step 4.
    return announcement;
  }

  /** mcp_session_supervisor.connect — connect an opened session's server and let it follow the client's roots. */
  async connect(sessionId: string): Promise<void> {
    const held = this.live.get(sessionId);
    if (!held) throw new Error(`no open session ${sessionId}`);
    // Steps 1-2.
    await held.actor.connect();
  }

  /** The token the endpoint's token file holds now, or null when it is absent. */
  private tokenOnDisk(ep: SharedEndpoint): string | null {
    try { return files.readText(path.join(ep.runFolder, `${ep.key}.token`)).trim(); } catch { return null; }
  }

  private requireShared(): SharedState {
    if (!this.shared) throw new Error('this process is not the shared wairon');
    return this.shared;
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => { void this.idleExpired(); }, idlePeriodMs());
    // The listener keeps the process running; the countdown alone never does.
    this.idleTimer.unref();
  }

  /** POSIX: a socket path a connect answers with ECONNREFUSED is a crashed shared wairon's leftover, unlinked before the bind. */
  private async clearStaleSocket(ep: SharedEndpoint): Promise<void> {
    if (process.platform === 'win32' || !files.exists(ep.address)) return;
    const refused = await new Promise<boolean>((resolve) => {
      const probe = net.connect(ep.address);
      probe.once('connect', () => { probe.destroy(); resolve(false); });
      probe.once('error', (e: NodeJS.ErrnoException) => { probe.destroy(); resolve(e.code === 'ECONNREFUSED'); });
    });
    if (refused) { try { files.removeFileIfPresent(ep.address); } catch { /* the bind then says why */ } }
  }

  /** The inode of the socket this process bound (POSIX), or null on Windows. */
  private socketInode(ep: SharedEndpoint): { dev: number; ino: number } | null {
    if (process.platform === 'win32') return null;
    try { const s = files.stat(ep.address); return { dev: s.dev, ino: s.ino }; } catch { return null; }
  }

  /** Whether the socket path still holds the inode this process bound (always true for a Windows pipe). */
  private ownsSocket(shared: SharedState): boolean {
    if (process.platform === 'win32' || shared.inode === null) return true;
    const now = this.socketInode(shared.ep);
    return now !== null && now.dev === shared.inode.dev && now.ino === shared.inode.ino;
  }

  /** Stop listening (POSIX: only while the path holds this process's socket) and remove this process's token. */
  private shutdown(): void {
    const shared = this.shared;
    if (!shared) return;
    if (this.ownsSocket(shared)) { try { shared.listener.close(); } catch { /* closed */ } }
    if (shared.token !== null) server.clearEndpoint(shared.ep, shared.token);
  }

  /** The same care on every other exit: a signal ends the process only after shutdown. */
  private onExit(): void {
    const end = (): void => { this.shutdown(); process.exit(0); };
    process.once('SIGTERM', end);
    process.once('SIGINT', end);
    process.once('SIGHUP', end);
  }
}

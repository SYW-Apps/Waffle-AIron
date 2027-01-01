// ---------------------------------------------------------------------------
// project_thread_portal — the inside of a project's thread: what the shared
// wairon's main thread (project_thread) asks of it over the worker's port. It
// opens each session through the thread's own session supervision on a transport
// made of that session's bytes, connects it when told to, and ends the thread.
// One number is one connection; what a session's server writes is posted back
// under its number, and a session the supervision closes is told too.
// ---------------------------------------------------------------------------

import { Duplex } from 'stream';
import type { MessagePort } from 'worker_threads';
import { FramedTransport } from './transport.js';
import type { McpSessionSupervisor } from './sessions.js';
import type { FromProjectThread, McpServerFactory, SharedSessionHello, ToProjectThread } from './types.js';

/** How long an ending thread waits for the CLI child runs it started: a run's own timeout. */
const CHILD_RUNS_BOUND_MS = 10 * 60_000;

/** One session of this thread: the bytes of its connection as they arrive, and the transport made of them. */
interface ThreadSession { sessionId: string; bytes: Duplex; transport: FramedTransport }

/** project_thread_portal — one per project thread. */
class ProjectThreadPortal {
  private readonly held = new Map<number, ThreadSession>();

  constructor(
    private readonly port: MessagePort,
    private readonly sessions: McpSessionSupervisor,
    private readonly buildServer: McpServerFactory,
  ) {}

  /** project_thread_portal.openSession — open a session on this thread, its server not connected; answers its binding announcement. */
  async openSession(session: number, hello: SharedSessionHello): Promise<string> {
    const bytes = new Duplex({
      read: () => { /* the bytes are pushed as they arrive */ },
      // A copy of the chunk's own: it is handed over with its memory, which small chunks share.
      write: (chunk: Buffer, _encoding, done) => { this.post({ kind: 'bytes', session, chunk: new Uint8Array(chunk) }); done(); },
    });
    const transport = new FramedTransport(bytes, bytes, null, true, session);
    // However the session ends here (its connection closed, a newer one took its id over), the main thread hears of it.
    transport.onclose = () => { if (this.held.delete(session)) this.post({ kind: 'closed', session }); };
    this.held.set(session, { sessionId: hello.sessionId, bytes, transport });
    try {
      // Steps 1-2.
      return await this.sessions.open(hello, transport, this.buildServer);
    } catch (e) {
      this.held.delete(session);
      throw e;
    }
  }

  /** project_thread_portal.connectSession — connect the session opened under this number: its frames flow from here on. */
  async connectSession(session: number): Promise<void> {
    const held = this.held.get(session);
    // One whose connection closed, or whose session a newer number took over, is left alone.
    if (!held) return;
    // Steps 1-2.
    await this.sessions.connect(held.sessionId, held.transport);
  }

  /** project_thread_portal.endThread — end this thread, and only it, once the CLI child runs in flight settled. */
  async endThread(): Promise<void> {
    // Steps 1-2: an exit inside a worker ends the worker.
    await this.sessions.exitWhenSettled(CHILD_RUNS_BOUND_MS);
  }

  /** Take one message of the main thread to its verb, and post the answer back. */
  take(message: ToProjectThread): void {
    switch (message.kind) {
      case 'open': {
        const { session } = message;
        this.openSession(session, message.hello).then(
          // A session closed while it was opened has been told as closed already.
          (announcement) => { if (this.held.has(session)) this.post({ kind: 'opened', session, announcement }); },
          (e: unknown) => this.post({ kind: 'failed', session, reason: e instanceof Error ? e.message : String(e) }),
        );
        return;
      }
      case 'connect':
        this.connectSession(message.session).catch((e: unknown) => {
          process.stderr.write(`[wairon mcp #${message.session}] the session could not be connected: ${e instanceof Error ? e.message : String(e)}\n`);
          void this.held.get(message.session)?.transport.close();
        });
        return;
      case 'bytes':
        this.held.get(message.session)?.bytes.push(message.chunk);
        return;
      case 'closed':
        void this.held.get(message.session)?.transport.close();
        return;
      case 'end':
        void this.endThread();
    }
  }

  private post(message: FromProjectThread): void {
    this.port.postMessage(message, message.kind === 'bytes' ? [message.chunk.buffer] : []);
  }
}

/**
 * The Portal's router: answer everything the shared wairon's main thread says over this thread's
 * port, each session opened through the supervision given and served by a server built as given.
 */
export function answerMainThread(port: MessagePort, sessions: McpSessionSupervisor, buildServer: McpServerFactory): void {
  const portal = new ProjectThreadPortal(port, sessions, buildServer);
  port.on('message', (message: ToProjectThread) => portal.take(message));
}

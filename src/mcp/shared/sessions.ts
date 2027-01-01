// ---------------------------------------------------------------------------
// mcp_session_supervisor — the live MCP sessions of this process, or of one
// project thread of the shared wairon: opens a session Actor for each session it
// is handed (the one stdio session of `wairon mcp serve`, or each session whose
// bytes the thread carries), counts it live until its transport closes, and
// closes it then. It also ends what it runs in once the client is gone and the
// CLI child runs and the validations its calls wait for have settled: a process serving its one session, or a thread
// the shared wairon ends. Out of memory is not caught: it ends the process, or
// the thread, that ran into it.
// ---------------------------------------------------------------------------

import * as processes from '../../io/process.js';
import { settleBackground } from '../adapters/validator.js';
import * as server from './server-adapter.js';
import { McpSession } from './session.js';
import { FramedTransport, type McpTransport } from './transport.js';
import type { McpServerFactory, RelayJournal, SharedSessionHello } from './types.js';

/** How long an ending process waits for its client to take the last answers. */
const OUTPUT_BOUND_MS = 10_000;

/** Wait until standard output took what was written to it, at most the bound (ms); a closed pipe ends the wait. A project's thread writes nothing there. */
function outputTaken(bound: number): Promise<void> {
  if (process.stdout.writableLength === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, bound);
    process.stdout.write('', () => { clearTimeout(timer); resolve(); });
  });
}

/** One live session: its Actor and the transport it holds now. */
interface LiveSession { actor: McpSession; transport: McpTransport }

/** mcp_session_supervisor — one in a process that serves its session itself, and one in each project thread of the shared wairon. */
export class McpSessionSupervisor {
  private readonly live = new Map<string, LiveSession>();

  /** mcp_session_supervisor.open — open a session on a transport without connecting its server; answers its binding announcement. */
  async open(hello: SharedSessionHello, transport: McpTransport, buildServer: McpServerFactory): Promise<string> {
    // Step 1: counted live with this transport, the one the session holds now.
    const id = hello.sessionId;
    const older = this.live.get(id);
    const connection = transport instanceof FramedTransport ? transport.connection : null;
    const actor = new McpSession(connection === null ? '[wairon mcp]' : `[wairon mcp #${connection}]`);
    this.live.set(id, { actor, transport });
    // Step 2: an older connection of the same session is taken over, its Actor closed in the background.
    if (older) void older.actor.close();
    // Step 3: the session's Actor on its transport.
    let announcement: string;
    try {
      announcement = await actor.open(hello, transport, buildServer);
    } catch (e) {
      if (this.live.get(id)?.transport === transport) this.live.delete(id);
      throw e;
    }
    // Step 4: closed when its transport closes.
    const before = transport.onclose;
    transport.onclose = () => { before?.(); void this.close(id, transport); };
    // Step 5.
    return announcement;
  }

  /** mcp_session_supervisor.close — a session's transport closed. */
  async close(sessionId: string, transport: McpTransport): Promise<void> {
    // Steps 1, 5: only the connection the session holds now; an older one, which a reconnect took over, is ignored.
    const held = this.live.get(sessionId);
    if (!held || held.transport !== transport) return;
    // Steps 2-3: its Actor closed, and no longer counted from this moment on.
    const closed = held.actor.close();
    this.live.delete(sessionId);
    await closed;
    // Step 4.
  }

  /** mcp_session_supervisor.resume — open the rest of a session that lost the shared wairon on this process's stdio. */
  async resume(hello: SharedSessionHello, journal: RelayJournal, buildServer: McpServerFactory): Promise<string> {
    // Step 1: the transport primed with the journal.
    const transport = server.resumeHere(journal);
    // Step 2: opened where the client works, with its practice entries and the roots its binding was made of.
    const rest: SharedSessionHello = { ...hello, binding: journal.binding, practices: [...journal.practices], roots: [...journal.roots] };
    const announcement = await this.open(rest, transport, buildServer);
    // Step 3: then connected, in the same order as an admission.
    await this.connect(hello.sessionId, transport);
    // Step 4.
    return announcement;
  }

  /** mcp_session_supervisor.connect — connect an opened session's server to the transport it was opened on, and let it follow the client's roots. */
  async connect(sessionId: string, transport: McpTransport): Promise<void> {
    // Steps 1, 4: a newer connection took the session over, or this one closed: nothing of the newer one is connected by it.
    const held = this.live.get(sessionId);
    if (!held || held.transport !== transport) return;
    // Steps 2-3.
    await held.actor.connect();
  }

  /**
   * mcp_session_supervisor.exitWhenSettled — end what this supervision runs in once its client went
   * away (a process serving its one session here), or once the shared wairon ends it (a project's
   * thread, where the exit ends that thread only): wait for the CLI child runs and the validations its
   * calls wait for, within the bound (ms), then exit 0.
   */
  async exitWhenSettled(bound: number): Promise<void> {
    const deadline = Date.now() + bound;
    const settle = async (): Promise<boolean> => {
      const runs = await processes.settled(Math.max(0, deadline - Date.now()));
      const validations = await settleBackground(Math.max(0, deadline - Date.now()));
      return runs || validations;
    };
    // Steps 1-2: what is in flight at the call.
    await settle();
    // Steps 3-6: a tool call delivered but not yet dispatched starts its run a few microtasks later, and
    // one whose validation answered does its write then.
    let waited: boolean;
    do {
      await new Promise<void>((resolve) => setImmediate(resolve));
      waited = await settle();
    } while (waited && Date.now() < deadline);
    // Step 7: the last answers leave whole.
    await outputTaken(Math.max(0, Math.min(OUTPUT_BOUND_MS, deadline - Date.now())));
    // Steps 8-9: no session is closed and nothing is drained.
    process.exit(0);
  }
}

// ---------------------------------------------------------------------------
// mcp_session — one connected MCP session and its scope: the root it binds,
// its session folder and its session id, its own MCP server, and its transport.
// Every message the transport delivers is handled inside the session's scope
// (runWithProjectRoot with the session folder and id beside the root), so many
// sessions in one process never see each other's root, folder or id; the
// process-wide root override is not used by a session. Which root it binds is
// decided before it (session_binding_resolver): it only takes the answer, from
// its hello and from the client's roots. Ordering rule: open builds the server
// and answers the announcement without connecting it; connect, called only after
// the admission is written, connects it and only then rescopes.
// ---------------------------------------------------------------------------

import * as path from 'path';
import { RootsListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getProjectRoot, runWithProjectRoot } from '../../utils/fs.js';
import { isProjectInitialized } from '../../config/paths.js';
import { WAIRON_VERSION } from '../../config/defaults.js';
import { loadProjectConfig } from '../adapters/core.js';
import { effectiveProjectId } from '../../models/project.js';
import { BINDING_META, CLIENT_ROOT } from './common.js';
import { follow, type SessionBinding } from './session-binding.js';
import { ScopedTransport, type McpTransport } from './transport.js';
import type { McpServerFactory, SharedSessionHello } from './types.js';

/** The binding as every surface announces it: `project <id> at <root>` (read inside the session's scope). */
function bindingLine(root: string): string {
  let id: string | null = null;
  try {
    const config = loadProjectConfig();
    if (config) id = effectiveProjectId(config);
  } catch { /* an unreadable configuration names no id */ }
  return `project ${id ?? path.basename(root)} at ${root}`;
}

/** The binding a session's relay settled, carried in its answer to a roots/list request; null when the answer carries none. */
function settledBinding(answer: { _meta?: Record<string, unknown> | undefined }): SessionBinding | null {
  const { root, folder, how } = (answer._meta?.[BINDING_META] ?? {}) as Record<string, unknown>;
  return typeof root === 'string' && typeof folder === 'string' && typeof how === 'string' ? { root, folder, how } : null;
}

/** mcp_session — one MCP session (an Actor): its scope, its server and its transport. */
export class McpSession {
  private hello: SharedSessionHello | null = null;
  private transport: McpTransport | null = null;
  private server: McpServer | null = null;
  private binding: SessionBinding = { root: '', folder: '', how: '' };
  /** The client's roots the binding was made of before this process served the session; null once it named others. */
  private knownRoots: string[] | null = null;

  /** label: the prefix of this session's lines on stderr (`[wairon mcp]`, with its number in the shared wairon). */
  constructor(private readonly label: string) {}

  /** mcp_session.open — bind the session where its hello says, build its server in its scope, connect nothing yet. */
  async open(hello: SharedSessionHello, transport: McpTransport, buildServer: McpServerFactory): Promise<string> {
    this.hello = hello;
    this.transport = transport;
    // Step 1: the root, the session folder and how the root was found, as the hello names them.
    this.binding = hello.binding;
    this.knownRoots = hello.roots && hello.roots.length > 0 ? hello.roots : null;
    // Step 2: the binding announcement, on stderr only (never the JSON-RPC channel).
    const announcement = this.inScope(() => `v${WAIRON_VERSION} — ${bindingLine(getProjectRoot())} [via ${this.binding.how}] `
      + `(.wai ${isProjectInitialized() ? 'found' : 'NOT found — sdd_* tools will report no project'})`);
    process.stderr.write(`${this.label} ${announcement}\n`);
    // Step 3: the session's server, built in its scope, its practice store from the hello's entries.
    this.server = this.inScope(() => buildServer({ practices: [...hello.practices] }));
    // Step 4: nothing reaches the transport before connect.
    return announcement;
  }

  /** mcp_session.rescope — follow the client's workspace roots. */
  async rescope(): Promise<void> {
    const server = this.server;
    if (!server) return;
    // Step 1: a client without the roots capability, or an answer the library refuses, leaves the binding as it is.
    let answer: Awaited<ReturnType<McpServer['server']['listRoots']>>;
    try {
      answer = await server.server.listRoots();
    } catch {
      return;
    }
    // Step 2: did the session's relay settle the binding already?
    const settled = settledBinding(answer);
    if (settled) {
      // Steps 4-5.
      this.bindTo(settled, 'no client workspace root contains .wai/ — keeping current project root');
      return;
    }
    const roots = (answer.roots ?? []).map((r) => r.uri);
    // The roots the session was bound by before this process served it are not looked at again.
    if (this.knownRoots?.length === roots.length && this.knownRoots.every((uri, i) => uri === roots[i])) return;
    this.knownRoots = null;
    if (roots.length === 0) return;
    // Steps 3-5.
    this.bindTo(follow(this.binding, roots), `client provided ${roots.length} root(s), none containing .wai/ — keeping current project root`);
  }

  /** mcp_session.close — close the session's server and its transport; what its tools read stays in the process's (or thread's) caches. Never rejects. */
  async close(): Promise<void> {
    // Step 1.
    try { await this.server?.close(); } catch { /* closed already */ }
    try { await this.transport?.close(); } catch { /* closed already */ }
    // Step 2.
  }

  /** mcp_session.connect — connect the server with every message in the session's scope, then rescope and follow the roots. */
  async connect(): Promise<void> {
    if (!this.server || !this.transport) throw new Error('the session is not open');
    // Step 1.
    await this.server.connect(new ScopedTransport(this.transport, (fn) => this.inScope(fn)));
    // Step 2: prefer the client's workspace over the launch folder.
    await this.rescope();
    // Step 3: and follow it whenever it changes.
    try {
      this.server.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
        await this.rescope();
      });
    } catch { /* roots-changed notifications unsupported — ignore */ }
    // Step 4: the session runs until its transport closes.
  }

  /** Bind the session's scope, for every message from now on, and say on stderr which root it took, or that it keeps the one it has. */
  private bindTo(binding: SessionBinding, kept: string): void {
    this.binding = binding;
    process.stderr.write(`${this.label} ${binding.how === CLIENT_ROOT ? `scoped to client workspace root: ${binding.root}` : kept}\n`);
  }

  /** Run fn inside the session's scope: its bound root, its session folder and its session id. */
  private inScope<T>(fn: () => T): T {
    return runWithProjectRoot(this.binding.root, fn, { folder: this.binding.folder, id: this.hello?.sessionId });
  }
}

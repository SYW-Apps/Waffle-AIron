// ---------------------------------------------------------------------------
// mcp_session — one connected MCP session and its scope: the root it binds,
// its session folder and its session id, its own MCP server, and its transport.
// Every message the transport delivers is handled inside the session's scope
// (runWithProjectRoot with the session folder and id beside the root), so many
// sessions in one process never see each other's root, folder or id; the
// process-wide root override is not used by a session. Ordering rule: open
// builds the server and answers the announcement without connecting it;
// connect, called only after the admission is written, connects it and only
// then rescopes.
// ---------------------------------------------------------------------------

import * as path from 'path';
import { fileURLToPath } from 'url';
import { RootsListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import { files } from '../../io/index.js';
import { getProjectRoot, runWithProjectRoot, resolveProjectBinding } from '../../utils/fs.js';
import { isProjectInitialized } from '../../config/paths.js';
import { WAIRON_VERSION } from '../../config/defaults.js';
import { loadProjectConfig } from '../../core/index.js';
import { effectiveProjectId } from '../../models/project.js';
import { holdsTree } from '../server.js';
import type { McpServerFactory, McpTransport, SharedSessionHello } from './types.js';

/** The binding as every surface announces it: `project <id> at <root>` (read inside the session's scope). */
function bindingLine(root: string): string {
  let id: string | null = null;
  try {
    const config = loadProjectConfig();
    if (config) id = effectiveProjectId(config);
  } catch { /* an unreadable configuration names no id */ }
  return `project ${id ?? path.basename(root)} at ${root}`;
}

/**
 * The root a session binds, and HOW it resolved: a pinned project folder holding a .wai, else the
 * binding rule from the launch folder (the nearest folder with an L0, never past the repository
 * root unless an ancestor declares the crossing as a member), else a launch folder holding a .wai
 * of its own, else the launch folder.
 */
function serveRoot(launch: string, pinned: string | undefined): { root: string; how: string } {
  if (pinned && holdsWai(pinned)) return { root: path.resolve(pinned), how: 'WAIRON_PROJECT_DIR (pinned at install)' };
  const binding = resolveProjectBinding(launch);
  if (binding?.via === 'here') return { root: binding.root, how: 'cwd' };
  if (binding?.via === 'ancestor') return { root: binding.root, how: `walked up to ancestor inside the repository — cwd (${launch}) holds no project` };
  if (binding) return { root: binding.root, how: `walked up past the repository root to the project that declares it as a member — cwd (${launch})` };
  if (holdsWai(launch)) return { root: launch, how: 'cwd (its .wai holds no L0 yet)' };
  return { root: launch, how: 'cwd (no project binds this folder)' };
}

/** Whether a folder holds a .wai of its own (a v5 .wairon is not one). */
function holdsWai(dir: string): boolean {
  return files.exists(path.join(dir, '.wai'));
}

/** A folder a client root names, or null when it names none. */
function rootFolder(uri: string): string | null {
  try { return path.resolve(uri.startsWith('file:') ? fileURLToPath(uri) : uri); } catch { return null; }
}

/**
 * The session's transport as its server sees it: every message delivered inside the session's
 * scope; everything else is the transport's own.
 */
class ScopedTransport implements Transport {
  constructor(private readonly inner: Transport, private readonly inScope: <T>(fn: () => T) => T) {}

  get onclose(): (() => void) | undefined { return this.inner.onclose; }
  set onclose(handler: (() => void) | undefined) { this.inner.onclose = handler; }
  get onerror(): ((error: Error) => void) | undefined { return this.inner.onerror; }
  set onerror(handler: ((error: Error) => void) | undefined) { this.inner.onerror = handler; }
  set onmessage(handler: ((message: JSONRPCMessage, extra?: unknown) => void) | undefined) {
    this.inner.onmessage = handler
      ? (message, extra) => this.inScope(() => (handler as (m: JSONRPCMessage, e?: unknown) => void)(message, extra))
      : undefined;
  }
  get onmessage(): ((message: JSONRPCMessage, extra?: unknown) => void) | undefined { return this.inner.onmessage as never; }

  start(): Promise<void> { return this.inner.start(); }
  send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> { return this.inner.send(message, options); }
  close(): Promise<void> { return this.inner.close(); }
  setProtocolVersion(version: string): void { this.inner.setProtocolVersion?.(version); }
}

/** mcp_session — one MCP session (an Actor): its scope, its server and its transport. */
export class McpSession {
  private hello: SharedSessionHello | null = null;
  private transport: McpTransport | null = null;
  private server: McpServer | null = null;
  private root = '';
  private folder = '';

  /** label: the prefix of this session's lines on stderr (`[wairon mcp]`, with its number in the shared wairon). */
  constructor(private readonly label: string) {}

  /** mcp_session.open — resolve the session's root and folder, build its server in its scope, connect nothing yet. */
  async open(hello: SharedSessionHello, transport: McpTransport, buildServer: McpServerFactory): Promise<string> {
    this.hello = hello;
    this.transport = transport;
    // Step 1: does the pinned folder hold a .wai or a .wairon?
    const pinned = hello.projectDir;
    const pinnedHolds = pinned ? holdsTree(pinned) : false;
    // Step 2: the root and how it resolved, and the session folder.
    const launch = path.resolve(hello.launchFolder);
    const { root, how } = serveRoot(launch, pinned);
    this.root = root;
    this.folder = path.resolve(pinned && pinnedHolds ? pinned : launch);
    // Step 3: the binding announcement, on stderr only (never the JSON-RPC channel).
    const announcement = this.inScope(() => `v${WAIRON_VERSION} — ${bindingLine(getProjectRoot())} [via ${how}] `
      + `(.wai ${isProjectInitialized() ? 'found' : 'NOT found — sdd_* tools will report no project'})`);
    process.stderr.write(`${this.label} ${announcement}\n`);
    // Step 4: the session's server, built in its scope, its practice store from the hello's entries.
    this.server = this.inScope(() => buildServer({ practices: [...hello.practices] }));
    // Step 5: nothing reaches the transport before connect.
    return announcement;
  }

  /** mcp_session.rescope — follow the client's workspace roots. */
  async rescope(): Promise<void> {
    const server = this.server;
    if (!server) return;
    // Step 1: a client without the roots capability keeps the binding the session has.
    let roots: { uri: string; name?: string }[];
    try {
      const result = await server.server.listRoots();
      roots = (result?.roots ?? []) as { uri: string; name?: string }[];
    } catch {
      return;
    }
    // Steps 2, 11.
    if (roots.length === 0) return;
    // Step 3: the first root that names a folder is the session folder.
    for (const r of roots) {
      const dir = rootFolder(r.uri);
      if (dir !== null) { this.folder = dir; break; }
    }
    // Steps 4-9: bind to the first root that holds a tree.
    for (const r of roots) {
      const dir = rootFolder(r.uri);
      if (dir !== null && holdsTree(dir)) {
        this.root = dir;
        process.stderr.write(`${this.label} scoped to client workspace root: ${dir}\n`);
        return;
      }
    }
    // Step 10.
    process.stderr.write(`${this.label} client provided ${roots.length} root(s), none containing .wai/ — keeping current project root\n`);
  }

  /** mcp_session.close — close the session's server and its transport; the process caches stay. */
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

  /** Run fn inside the session's scope: its bound root, its session folder and its session id. */
  private inScope<T>(fn: () => T): T {
    return runWithProjectRoot(this.root, fn, { folder: this.folder, id: this.hello?.sessionId });
  }
}

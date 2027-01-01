// ---------------------------------------------------------------------------
// The newline-delimited JSON-RPC transport the shared wairon's sessions run on:
// one framing for this process's stdio and for the bytes of one connection to the
// shared endpoint, as they reach the thread of its project, as the MCP stdio
// transport frames it (one JSON message per line, a trailing \r dropped). A primed transport first delivers a lost session's
// initialize request, initialized notification and pending client bytes, and
// holds back only the server's answer to that initialize when the client
// already had one. It fires onclose when its input ends. A scoped transport
// wraps a session's transport so every message is delivered inside its scope.
// No spec names this file: it is the transport the project thread's portal and the
// shared server adapter's resumeHere hand to a session (mcp_transport), and it
// imports nothing of the protocol library at run time, so the relay's bundle
// stays small.
// ---------------------------------------------------------------------------

import type { Readable, Writable } from 'stream';
import type { Transport, TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

/**
 * mcp_transport — the channel one MCP session's messages travel on: the protocol library's Transport,
 * which FramedTransport and the library's own stdio transport both implement.
 */
export type McpTransport = Transport;

/** What a resumed session's transport delivers before any new frame of its input. */
export interface TransportPrime {
  /** Whole frames (without their newline) delivered to the server first, in order. */
  frames: Buffer[];
  /** The bytes of an incomplete client frame, read before any new input. */
  pending: Buffer;
  /** The JSON text of the replayed initialize's id, when the client already had its answer: that answer is swallowed. */
  swallowAnswerTo: string | null;
}

/** A transport over a readable and a writable stream, one JSON-RPC message per line. */
export class FramedTransport implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;

  private buffer: Buffer = Buffer.alloc(0);
  private started = false;
  private closed = false;
  private swallowAnswerTo: string | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly listeners: Array<[string, (...args: any[]) => void]> = [];

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly prime: TransportPrime | null = null,
    private readonly endOnClose = false,
    /** The number the shared wairon gave the connection these bytes belong to, which the session's log lines name; none for this process's own stdio. */
    readonly connection: number | null = null,
  ) {
    this.swallowAnswerTo = prime?.swallowAnswerTo ?? null;
  }

  async start(): Promise<void> {
    if (this.started) throw new Error('the transport is already started');
    this.started = true;
    if (this.prime) {
      for (const frame of this.prime.frames) this.deliver(frame.toString('utf8'));
      this.buffer = Buffer.from(this.prime.pending);
    }
    this.listen('data', (chunk: Buffer | string) => this.received(chunk));
    this.listen('end', () => { void this.close(); });
    this.listen('close', () => { void this.close(); });
    this.listen('error', (e: Error) => this.onerror?.(e));
    this.input.resume();
  }

  /** Write one frame (any JSON value) on the output, resolving once it is flushed to the stream. */
  writeFrame(value: unknown): Promise<void> {
    return new Promise((resolve) => {
      if (this.closed) { resolve(); return; }
      if (this.output.write(`${JSON.stringify(value)}\n`)) resolve();
      else this.output.once('drain', () => resolve());
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.swallowed(message)) return;
    await this.writeFrame(message);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const [event, listener] of this.listeners) this.input.off(event, listener);
    this.listeners.length = 0;
    if (this.input.listenerCount('data') === 0) this.input.pause();
    if (this.endOnClose) (this.output as Writable & { destroySoon?: () => void }).end();
    this.buffer = Buffer.alloc(0);
    this.onclose?.();
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private listen(event: string, listener: (...args: any[]) => void): void {
    this.input.on(event, listener);
    this.listeners.push([event, listener]);
  }

  private received(chunk: Buffer | string): void {
    this.buffer = Buffer.concat([this.buffer, typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk]);
    for (;;) {
      const end = this.buffer.indexOf(10);
      if (end < 0) return;
      const line = this.buffer.toString('utf8', 0, end).replace(/\r$/, '');
      this.buffer = this.buffer.subarray(end + 1);
      this.deliver(line);
    }
  }

  private deliver(line: string): void {
    if (line.trim() === '') return;
    let message: JSONRPCMessage;
    try {
      message = JSON.parse(line) as JSONRPCMessage;
    } catch (e) {
      this.onerror?.(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    this.onmessage?.(message);
  }

  /** Whether this is the server's answer to the replayed initialize the client already had: held back, once. */
  private swallowed(message: JSONRPCMessage): boolean {
    if (this.swallowAnswerTo === null) return false;
    const m = message as { id?: unknown; method?: unknown };
    if (m.method !== undefined || m.id === undefined || JSON.stringify(m.id) !== this.swallowAnswerTo) return false;
    this.swallowAnswerTo = null;
    return true;
  }
}

/** One message as the inner transport hands it over. */
type Delivery = [message: JSONRPCMessage, extra: unknown];

/**
 * The session's transport as its server sees it: every message delivered inside the session's
 * scope, in the order the client sent them. The client's answer about its roots can move that scope,
 * which the session does once the promise it waits on is settled, so what came after that answer, in
 * the same chunk maybe, is held until then: a call is never handled in the project the answer leaves.
 * Everything else is the transport's own.
 */
export class ScopedTransport implements Transport {
  /** The ids of the roots/list requests the client has not answered yet, as JSON text. */
  private readonly rootsAsked = new Set<string>();
  /** What came after an answer about the roots the session has not taken yet; null when nothing is held. */
  private held: Delivery[] | null = null;

  constructor(private readonly inner: Transport, private readonly inScope: <T>(fn: () => T) => T) {}

  get onclose(): (() => void) | undefined { return this.inner.onclose; }
  set onclose(handler: (() => void) | undefined) { this.inner.onclose = handler; }
  get onerror(): ((error: Error) => void) | undefined { return this.inner.onerror; }
  set onerror(handler: ((error: Error) => void) | undefined) { this.inner.onerror = handler; }
  set onmessage(handler: ((message: JSONRPCMessage, extra?: unknown) => void) | undefined) {
    const inner = this.inner as { onmessage?: (message: JSONRPCMessage, extra?: unknown) => void };
    if (!handler) { inner.onmessage = undefined; return; }
    const deliver = (queue: Delivery[]): void => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [message, extra] = next;
        const moves = this.answersRoots(message);
        this.inScope(() => handler(message, extra));
        if (!moves) continue;
        // The session takes the answer in the promise callbacks that follow: all of them run before the next turn.
        this.held = queue;
        setImmediate(() => { this.held = null; deliver(queue); });
        return;
      }
    };
    inner.onmessage = (message, extra) => {
      if (this.held) this.held.push([message, extra]);
      else deliver([[message, extra]]);
    };
  }
  get onmessage(): ((message: JSONRPCMessage, extra?: unknown) => void) | undefined { return this.inner.onmessage as never; }

  start(): Promise<void> { return this.inner.start(); }
  send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    const m = message as { id?: unknown; method?: unknown };
    if (m.method === 'roots/list' && m.id !== undefined) this.rootsAsked.add(JSON.stringify(m.id));
    return this.inner.send(message, options);
  }
  close(): Promise<void> { return this.inner.close(); }
  setProtocolVersion(version: string): void { this.inner.setProtocolVersion?.(version); }

  /** Whether a message is the client's answer to one of the roots/list requests, which is then no longer waited for. A line can hold any JSON value, `null` too. */
  private answersRoots(message: JSONRPCMessage): boolean {
    const m = (message ?? {}) as { id?: unknown; method?: unknown };
    return m.method === undefined && m.id !== undefined && this.rootsAsked.delete(JSON.stringify(m.id));
  }
}

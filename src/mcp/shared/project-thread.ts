// ---------------------------------------------------------------------------
// project_thread — one project's worker thread in the shared wairon, seen from
// the main thread: it starts the worker with the project's first session, has it
// open and connect each session, carries each session's bytes between the relay's
// connection and the worker without reading them, and ends the worker when the
// supervision asks. A worker that ends unasked takes only its own sessions along.
// No resourceLimits are set: a worker has Node's default heap limit for itself.
//
// This file also holds the table of the process's live project threads: one block
// of shared memory, made once on the main thread, written by this Actor only and
// handed to every worker, so any thread sees at once whether the thread a spec
// tree's lock names still lives.
//
// Both sides speak plain messages over the worker's port (ToProjectThread and
// FromProjectThread of ./types.ts); the worker's side of them is ./thread-portal.ts.
// ---------------------------------------------------------------------------

import * as path from 'path';
import { pathToFileURL } from 'url';
import { Worker } from 'worker_threads';
import type { BuildStamp } from '../build.js';
import type { FromProjectThread, ProjectThreadData, SharedConnection, SharedSessionHello, ToProjectThread } from './types.js';

// -- The table of live project threads ----------------------------------------------

/** How many project threads the table has a place for. */
const PLACES = 1024;

let table: Int32Array | null = null;

/** The process's one table of live project threads, made with its first thread. */
function liveThreads(): Int32Array {
  table ??= new Int32Array(new SharedArrayBuffer(PLACES * Int32Array.BYTES_PER_ELEMENT));
  return table;
}

// -- The worker's entry ----------------------------------------------------------------

/**
 * The worker's entry file: dist/cli/project-thread.js beside the built full bundle, or this folder's
 * project-thread-entry.ts with the tsx loader when run from source (the loader found from this file,
 * never the working folder).
 */
function workerEntry(): { file: string; execArgv: string[] } {
  if (path.extname(__filename) !== '.ts') return { file: path.join(__dirname, 'project-thread.js'), execArgv: [] };
  const loader = path.resolve(__dirname, '..', '..', '..', 'node_modules', 'tsx', 'dist', 'loader.mjs');
  return { file: path.join(__dirname, 'project-thread-entry.ts'), execArgv: ['--import', pathToFileURL(loader).href] };
}

// -- The Actor ----------------------------------------------------------------------------

/** How long an ending worker may take for the CLI child runs it started (their own timeout and a minute), before it is terminated. */
const END_BOUND_MS = 11 * 60_000;

/** One connection this thread carries: paused and unread until it is connected. */
interface Carried {
  connection: SharedConnection;
  /** Settles an open still waiting for the thread's answer; null once it is answered. */
  opening: { resolve: (announcement: string) => void; reject: (why: Error) => void } | null;
  /** Stops watching the connection. */
  forget: () => void;
}

/** project_thread — one per project folder in use. */
export class ProjectThread {
  private worker: Worker | null = null;
  /** The worker's thread id, kept from its start: a worker that ended answers -1. */
  private threadId = 0;
  /** Set once the worker ran and is gone, or could not be started: this thread starts no other. */
  private gone = false;
  private endAsked = false;
  /** Why the worker failed, from its error event: what its exit is logged with. */
  private failure: string | null = null;
  private readonly carried = new Map<number, Carried>();
  private ended: Array<() => void> = [];

  /**
   * root: the project folder this thread serves. onEnded: hears once that no worker runs any more —
   * it ended, asked or not, or could not be started, or was asked to end before it ever ran.
   */
  constructor(
    private readonly root: string,
    private readonly build: { dispatcher: string; buildStamp: BuildStamp },
    private readonly onEnded: () => void,
  ) {}

  /** project_thread.isGone — whether this thread has no worker any more and will have none: it ended, could not be started, or was ended before it ever ran. */
  isGone(): boolean {
    return this.gone;
  }

  /** project_thread.openSession — open a session on the project's thread without connecting it; answers its binding announcement. */
  async openSession(session: number, hello: SharedSessionHello, connection: SharedConnection): Promise<string> {
    // Steps 1-3: start the worker when none runs.
    const worker = this.worker ?? this.start();
    // Step 4: the connection kept under its number, paused; the hello posted, then the thread's answer or the connection's close.
    connection.pause();
    return new Promise<string>((resolve, reject) => {
      const onClose = (): void => this.connectionClosed(session);
      const forget = (): void => { connection.off('close', onClose); connection.off('end', onClose); };
      connection.on('close', onClose);
      connection.on('end', onClose);
      this.carried.set(session, { connection, opening: { resolve, reject }, forget });
      this.post(worker, { kind: 'open', session, hello });
      // Steps 5-7: settled by answered, connectionClosed or lost.
    });
  }

  /** project_thread.connectSession — connect an opened session and carry its bytes until either side closes. */
  async connectSession(session: number): Promise<void> {
    const held = this.carried.get(session);
    const worker = this.worker;
    // A connection that closed already is left alone.
    if (!held || !worker) return;
    // Step 1: the thread connects the session, and each chunk of the connection goes to it, whole and in order.
    this.post(worker, { kind: 'connect', session });
    held.connection.on('data', (chunk: Buffer) => {
      // A copy of the chunk's own: it is handed over with its memory, which a socket may share with other chunks.
      if (this.carried.get(session) === held && this.worker === worker) this.post(worker, { kind: 'bytes', session, chunk: new Uint8Array(chunk) });
    });
    // Step 2: both ends are watched already: openSession watches the connection, start the thread's messages.
    held.connection.resume();
    // Step 3: the bytes flow until either side closes.
  }

  /**
   * project_thread.end — end the thread: it waits for the CLI child runs and the validations its calls
   * wait for, then exits. The connections it still carries, when the shared wairon itself stops, end with it.
   */
  async end(): Promise<void> {
    // Step 1: marked as asked, posted, and the worker's exit waited for; one that outlasts the bound is terminated.
    this.endAsked = true;
    const worker = this.worker;
    if (!worker) {
      this.finish();
      return;
    }
    const timer = setTimeout(() => { void worker.terminate(); }, END_BOUND_MS);
    const exited = new Promise<void>((resolve) => this.ended.push(resolve));
    this.post(worker, { kind: 'end' });
    await exited;
    clearTimeout(timer);
    await this.release();
    // Step 2.
  }

  /** project_thread.lost — the worker ended unasked: say so, and close every connection it carried. */
  lost(reason: string): void {
    // Step 1: its id is out of the table (finish); the log names the project; each relay sees its session drop.
    process.stderr.write(`[wairon mcp] the thread of the project at ${this.root} ended: ${reason}\n`);
    const held = [...this.carried.values()];
    this.carried.clear();
    for (const { connection, opening, forget } of held) {
      forget();
      // A connection whose session is still opening is told why in its admission; any other one drops.
      if (opening) opening.reject(new Error(`the project's thread ended before it answered (${reason})`));
      else connection.destroy();
    }
    // Step 2.
  }

  /** End every connection an ended worker still carried, after what was written to it: its relay goes on with another wairon. */
  private async release(): Promise<void> {
    const held = [...this.carried.values()];
    this.carried.clear();
    await Promise.all(held.map(({ connection, opening, forget }) => {
      forget();
      opening?.reject(new Error('the shared wairon ends'));
      return new Promise<void>((resolve) => {
        connection.once('close', () => resolve());
        connection.end(() => resolve());
      });
    }));
  }

  /** Start the worker, its id in the table before anything is posted to it. Throws, this thread then gone, when it cannot be started. */
  private start(): Worker {
    try {
      if (this.gone || this.endAsked) throw new Error('the project\'s thread is ending');
      const live = liveThreads();
      const place = live.indexOf(0);
      if (place < 0) throw new Error(`the shared wairon runs ${PLACES} project threads already`);
      const { file, execArgv } = workerEntry();
      const workerData: ProjectThreadData = { ...this.build, liveThreads: live };
      const worker = new Worker(file, { execArgv, workerData });
      this.threadId = worker.threadId;
      Atomics.store(live, place, this.threadId);
      this.worker = worker;
      worker.on('message', (message: FromProjectThread) => this.answered(message));
      // Step 3 of openSession: an error event says why (out of memory, an uncaught error); the exit that follows is the end.
      worker.on('error', (e) => { this.failure = e instanceof Error ? e.message : String(e); });
      worker.on('exit', (code) => {
        const asked = this.endAsked;
        this.worker = null;
        Atomics.store(live, place, 0);
        if (!asked) this.lost(this.failure ?? `exit code ${code}`);
        this.finish();
      });
      return worker;
    } catch (e) {
      this.finish();
      throw e;
    }
  }

  /** A message of the thread. */
  private answered(message: FromProjectThread): void {
    const held = this.carried.get(message.session);
    if (!held) return;
    if (message.kind === 'opened') {
      const { opening } = held;
      held.opening = null;
      opening?.resolve(message.announcement);
    } else if (message.kind === 'failed') {
      this.carried.delete(message.session);
      held.forget();
      held.opening?.reject(new Error(message.reason));
    } else if (message.kind === 'bytes') {
      // A connection that cannot take more holds its bytes itself.
      held.connection.write(message.chunk);
    } else {
      // The thread closed the session (a newer connection took its session id over): its connection ends with it.
      this.carried.delete(message.session);
      held.forget();
      if (held.opening) held.opening.reject(new Error('the session was taken over by a newer connection'));
      else held.connection.end();
    }
  }

  /** A connection closed: forgotten and told to the thread; an open still waiting for its answer fails. */
  private connectionClosed(session: number): void {
    const held = this.carried.get(session);
    if (!held) return;
    this.carried.delete(session);
    held.forget();
    if (this.worker) this.post(this.worker, { kind: 'closed', session });
    held.opening?.reject(new Error('the connection closed while the session was being opened'));
  }

  private post(worker: Worker, message: ToProjectThread): void {
    worker.postMessage(message, message.kind === 'bytes' ? [message.chunk.buffer] : []);
  }

  /** No worker runs any more: told once. */
  private finish(): void {
    if (this.gone) return;
    this.gone = true;
    for (const resolve of this.ended.splice(0)) resolve();
    this.onEnded();
  }
}

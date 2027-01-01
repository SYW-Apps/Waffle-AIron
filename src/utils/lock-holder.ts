import { files } from '../io/index.js';
import * as os from 'os';
import { isMainThread, threadId } from 'worker_threads';

// ---------------------------------------------------------------------------
// Who a file lock names as its holder (the lock_holder type)
//
// A process id means something only inside one PID namespace, and the same
// host name does not prove a shared one (containers started with one hostname,
// a data directory bind-mounted into a container and also used from the host).
// The record therefore carries the namespace, and "local" is host AND namespace.
// It also carries the worker thread the lock was taken in: the shared wairon
// serves each project on a thread of its own, and a thread that ended while it
// held a lock leaves the process alive.
// ---------------------------------------------------------------------------

/** lock_holder: pid, worker thread, time taken, machine and PID namespace of the process holding a lock. */
export interface LockHolder {
  /** The holder's process id, meaningful only inside its PID namespace. */
  pid: number;
  /** Milliseconds since the epoch at which the lock was taken. */
  takenAt: number;
  /** The machine name the lock was taken on; absent in a record an older wairon wrote. */
  host?: string;
  /** The PID namespace identity (Linux: the target of /proc/self/ns/pid); absent where there is none or it cannot be read. */
  pidNamespace?: string;
  /** The worker thread of that process the lock was taken in; absent for its main thread. A thread id is never used twice in one process. */
  thread?: number;
}

const NAMESPACE_PREFIX = 'pidns=';
const THREAD_PREFIX = 'thread=';

let ownNamespace: string | null | undefined;

/** This process's PID namespace: the target of /proc/self/ns/pid on Linux when readable, otherwise absent. */
export function ownPidNamespace(): string | undefined {
  if (ownNamespace === undefined) {
    try {
      ownNamespace = process.platform === 'linux' ? files.readLink('/proc/self/ns/pid') : null;
    } catch {
      ownNamespace = null;
    }
  }
  return ownNamespace ?? undefined;
}

/** The shared wairon's table of live project threads, one thread id per place, as its main thread handed it to this thread; null where there is none. */
let liveThreads: Int32Array | null = null;

/** Take over the table of live project threads the main thread keeps, which the liveness of a holder in another thread of this process is read from (null: none is at hand). */
export function useLiveThreads(table: Int32Array | null): void {
  liveThreads = table;
}

/**
 * Whether a thread of this process still lives: its main thread (no id) as long as the process does,
 * another one while the table of live project threads lists it, and null (unknown) where no table is at hand.
 */
function threadAlive(thread: number | undefined): boolean | null {
  if (thread === undefined) return true;
  if (liveThreads === null) return null;
  for (let place = 0; place < liveThreads.length; place++) if (Atomics.load(liveThreads, place) === thread) return true;
  return false;
}

/** Whether a holder is this very thread: the same process id and the same thread of it. */
export function isThisThread(holder: LockHolder, here: LockHolder): boolean {
  return holder.pid === here.pid && holder.thread === here.thread;
}

/**
 * Whether a LOCAL holder can be seen to be gone: its process no longer runs, or it is another thread
 * of this process that ended. Anything that cannot be seen (a thread, with no table at hand) is not
 * gone, so such a lock is judged by its age alone.
 */
export function localHolderGone(holder: LockHolder, here: LockHolder): boolean {
  if (holder.pid !== here.pid) return !pidAlive(holder.pid);
  return holder.thread !== here.thread && threadAlive(holder.thread) === false;
}

/** The holder identity of this thread of this process, taken now. */
export function currentHolder(now: number = Date.now()): LockHolder {
  const pidNamespace = ownPidNamespace();
  return {
    pid: process.pid, takenAt: now, host: os.hostname(),
    ...(pidNamespace !== undefined ? { pidNamespace } : {}),
    ...(isMainThread ? {} : { thread: threadId }),
  };
}

/**
 * lock_holder.isLocalTo — whether `holder` runs where `here` does, so its pid
 * can be checked for liveness: the host names are equal (an absent host counts
 * as equal) AND the namespaces are equal (the same identity, or both absent).
 * A namespace on one side only is unequal: a Linux process judging a record
 * without one treats the holder as remote.
 */
export function holderIsLocal(holder: LockHolder, here: LockHolder): boolean {
  const sameHost = holder.host === undefined || here.host === undefined || holder.host === here.host;
  return sameHost && holder.pidNamespace === here.pidNamespace;
}

/** Whether a process of that id is alive here: only "no such process" means gone; any other refusal leaves it unknown, so alive. A pid that is not positive names none. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * The text of a lock file: pid, time, host, a nonce (one line each) and, when
 * the namespace is known, a trailing `pidns=<id>` line, and in a worker thread
 * a trailing `thread=<id>` line, so an older reader ignores them and no
 * positional line moves.
 */
export function serializeHolder(holder: LockHolder, nonce: string): string {
  const base = `${holder.pid}\n${holder.takenAt}\n${holder.host ?? ''}\n${nonce}\n`;
  const namespace = holder.pidNamespace !== undefined ? `${NAMESPACE_PREFIX}${holder.pidNamespace}\n` : '';
  const thread = holder.thread !== undefined ? `${THREAD_PREFIX}${holder.thread}\n` : '';
  return `${base}${namespace}${thread}`;
}

/** The holder a lock file's text names, or null when it names none (empty, foreign or truncated). */
export function parseHolder(text: string): LockHolder | null {
  const lines = text.split(/\r?\n/);
  if (!/^\d+$/.test(lines[0] ?? '') || !/^\d+$/.test(lines[1] ?? '')) return null;
  const host = lines[2];
  const ns = lines.slice(3).find((l) => l.startsWith(NAMESPACE_PREFIX));
  const thread = lines.slice(3).map((l) => new RegExp(`^${THREAD_PREFIX}(\\d+)$`).exec(l)).find((m) => m !== null);
  return {
    pid: Number(lines[0]),
    takenAt: Number(lines[1]),
    ...(host ? { host } : {}),
    ...(ns !== undefined && ns.length > NAMESPACE_PREFIX.length ? { pidNamespace: ns.slice(NAMESPACE_PREFIX.length) } : {}),
    ...(thread ? { thread: Number(thread[1]) } : {}),
  };
}

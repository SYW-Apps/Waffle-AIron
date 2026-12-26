// ---------------------------------------------------------------------------
// validation_runner (sdd_validator).
//
// Keys every gate request by root, gate and options and lets identical callers
// share the run in flight. Keeps up to its limits' maxThreads validation
// threads (./validation-runner.ts, which is also the worker's entry) and which
// root keeps to which, so a root's thread keeps its memo warm.
// ---------------------------------------------------------------------------
import * as path from 'path';
import { getProjectRoot } from '../utils/fs.js';
import { ValidationThread } from './validation-runner.js';
import { isDurationLiteral } from '../models/specs.js';
import type { ValidationGate } from './validation-runner.js';
import type { RootRelease } from '../utils/root-release.js';
import type { ValidationOptions, ValidationResult } from './validation.js';

/**
 * validation_limits — how a process runs its validation threads. The default
 * is today's: one thread, kept alive for the life of the process, with Node's
 * default heap. The shared MCP wairon hands its own through limit.
 */
export interface ValidationLimits {
  /** How many validation threads may run at once: 1 or 2. */
  maxThreads: number;
  /** How long a thread may go without a job before it is ended (a duration literal: 5m); null: never. */
  idlePeriod: string | null;
  /** The old-generation heap limit of each thread in MB (resourceLimits.maxOldGenerationSizeMb); null: Node's default. */
  heapLimitMb: number | null;
}

const DEFAULT_LIMITS: ValidationLimits = { maxThreads: 1, idlePeriod: null, heapLimitMb: null };

/** The limits threads started from now on run under. */
let heldLimits: ValidationLimits = DEFAULT_LIMITS;
/** The live validation threads, oldest first. */
let threads: ValidationThread[] = [];
/** Which thread each project root keeps to. */
const keepsTo = new Map<string, ValidationThread>();
const inFlight = new Map<string, Promise<ValidationResult>>();

function stable(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v);
}

/** validation_runner.run — the gate for the bound project from a validation thread. */
export async function run(gate: ValidationGate, options?: ValidationOptions): Promise<ValidationResult> {
  // Steps 1-2: loaded extensions are code and cannot cross to the thread.
  if (options?.extensions) {
    throw new Error('options with loaded extensions cannot run off the thread');
  }
  // Step 3: the key.
  const root = path.resolve(getProjectRoot());
  const key = `${root}\u0000${gate}\u0000${stable(options ?? null)}`;
  // Steps 4-5: share a run in flight.
  const shared = inFlight.get(key);
  if (shared) return await shared;
  // Step 6: pick the job's thread.
  const thread = pick(root);
  // Steps 7-8: the run is held in flight under the key while the thread answers, and the key is
  // released once it settles, answered or failed. The job reaches the thread before this returns
  // (the async body runs up to its first await at once). A job refused at once settles before the
  // key is set, so it is never held.
  let held: Promise<ValidationResult> | undefined;
  let settled = false;
  held = (async (): Promise<ValidationResult> => {
    try {
      return await thread.runOnThread({ root, gate, ...(options ? { options } : {}) }, heldLimits);
    } finally {
      settled = true;
      if (inFlight.get(key) === held) inFlight.delete(key);
    }
  })();
  if (!settled) inFlight.set(key, held);
  // Step 9: answer the result.
  return await held;
}

/**
 * Step 6 of run: the thread the root keeps to, unless that one is running
 * another root's job while another thread is free (an idle one, or room for a
 * new one); else a free thread, or a new one while fewer than the limits'
 * maxThreads run; else the one with the fewest jobs waiting. The root keeps to
 * the thread picked.
 */
function pick(root: string): ValidationThread {
  const own = keepsTo.get(root);
  const free = threads.find((t) => t !== own && t.waitingRoots().length === 0);
  const room = threads.length < heldLimits.maxThreads;
  const ownBusyElsewhere = own !== undefined && own.waitingRoots().some((r) => r !== root);
  const chosen = own && !(ownBusyElsewhere && (free || room))
    ? own
    : free ?? (room ? newThread() : fewestWaiting());
  keepsTo.set(root, chosen);
  return chosen;
}

/** A new validation thread, forgotten with the roots that kept to it once its worker ends. */
function newThread(): ValidationThread {
  const thread = new ValidationThread(forget);
  threads.push(thread);
  return thread;
}

/** The live thread with the fewest jobs waiting, the oldest first among equals. */
function fewestWaiting(): ValidationThread {
  return threads.reduce((best, t) => (t.waitingRoots().length < best.waitingRoots().length ? t : best));
}

/** Forget a thread whose worker ended (lost, failed, stopped or ended idle), and the roots that kept to it. */
function forget(thread: ValidationThread): void {
  threads = threads.filter((t) => t !== thread);
  for (const [root, t] of [...keepsTo]) if (t === thread) keepsTo.delete(root);
}

/** validation_runner.stop — stop each validation thread that runs. */
export async function stop(): Promise<void> {
  // Step 1: stop each validation thread.
  const all = threads;
  threads = [];
  keepsTo.clear();
  await Promise.all(all.map((t) => t.stopThread()));
  // Step 2: stopped.
}

/**
 * validation_runner.limit — set how this process runs its validation threads
 * from now on. Threads already running keep the limits they were started
 * under; a thread started later takes the new ones.
 */
export function limit(limits: ValidationLimits): void {
  if (!Number.isInteger(limits.maxThreads) || limits.maxThreads < 1 || limits.maxThreads > 2) {
    throw new RangeError(`maxThreads is 1 or 2, not ${limits.maxThreads}`);
  }
  if (limits.idlePeriod !== null && !isDurationLiteral(limits.idlePeriod)) {
    throw new RangeError(`idlePeriod is a duration literal (500ms, 30s, 5m, 2h), not ${limits.idlePeriod}`);
  }
  // Step 1: hold the limits for the threads started from now on.
  heldLimits = { ...limits };
  // Step 2: limited.
}

/**
 * validation_runner.releaseRoot — have every live validation thread give back
 * what it holds for the roots to release, never a kept root's, and forget
 * which thread those roots kept to.
 */
export async function releaseRoot(release: RootRelease): Promise<void> {
  // Steps 1-2: for each live thread, have it release the roots.
  for (const thread of [...threads]) await thread.releaseRoot(release);
  // Step 3: forget which thread the released roots kept to.
  const kept = new Set(release.keep.map((k) => path.resolve(k)));
  for (const root of release.roots.map((r) => path.resolve(r))) if (!kept.has(root)) keepsTo.delete(root);
  // Step 4: released.
}

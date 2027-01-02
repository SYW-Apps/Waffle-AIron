// ---------------------------------------------------------------------------
// validation_runner (sdd_validator).
//
// Keys every gate request by root, gate and options, runs them one after another
// and lets identical callers share a run that has not begun. One that has begun
// may have read the tree before the caller's own write, so it is never shared.
// The thread it hands the job to is validation_thread's
// (./validation-runner.ts, which is also the worker's entry).
// ---------------------------------------------------------------------------
import * as path from 'path';
import { getProjectRoot } from '../utils/fs.js';
import { runOnThread, stopThread } from './validation-runner.js';
import type { ValidationGate } from './validation-runner.js';
import type { ValidationOptions, ValidationResult } from './validation.js';

/** The runs that have not begun yet, by key: the only ones a later caller may share. */
const waiting = new Map<string, Promise<ValidationResult>>();
/** The end of the newest run, whatever it is; null when no run waits or is in flight. */
let last: Promise<void> | null = null;
/** How often stop was called: a run that waited over one fails instead of beginning. */
let stops = 0;

function stable(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v);
}

/** validation_runner.run — the gate for the bound project from the validation thread, for the tree as it stands at the call or later. */
export async function run(gate: ValidationGate, options?: ValidationOptions): Promise<ValidationResult> {
  // Steps 1-2: extensions are code, which cannot cross to the thread.
  if (options?.extensions) {
    throw new Error('options with loaded extensions cannot run off the thread');
  }
  // Step 3.
  const root = path.resolve(getProjectRoot());
  const key = `${root}\u0000${gate}\u0000${stable(options ?? null)}`;
  // Steps 4-5: a run that waits reads the tree after this call, so its result is this caller's too.
  const shared = waiting.get(key);
  if (shared) return await shared;
  // Step 6: held as the waiting run, behind the runs before it. Without one it begins within this
  // call, before anything else can run, so nothing waits under its key.
  const before = last;
  const begun = stops;
  const held = (async (): Promise<ValidationResult> => {
    if (before) {
      await before;
      // Steps 7-8.
      if (stops !== begun) throw new Error('the validation thread was stopped');
      // Step 9: from here on the run may have read the tree: a later caller gets a run of its own.
      waiting.delete(key);
    }
    // Step 10.
    return await runOnThread({ root, gate, ...(options ? { options } : {}) });
  })();
  if (before) waiting.set(key, held);
  const over = held.then(() => undefined, () => undefined);
  last = over;
  void over.then(() => { if (last === over) last = null; });
  // Step 11.
  return await held;
}

/** validation_runner.stop — stop the validation thread: the run in flight and the runs that wait fail. */
export async function stop(): Promise<void> {
  // Step 1: a run that waits sees the count move on when its turn comes.
  stops += 1;
  waiting.clear();
  await stopThread();
}

/** validation_runner.settled — wait until no run waits or is in flight, at most the bound (ms); whether there was any. */
export async function settled(bound: number): Promise<boolean> {
  if (!last) return false;
  const deadline = Date.now() + bound;
  while (last) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([last, new Promise<void>((resolve) => { timer = setTimeout(resolve, left); })]);
    clearTimeout(timer);
  }
  return true;
}

// ---------------------------------------------------------------------------
// validation_runner (sdd_validator).
//
// Keys every gate request by root, gate and options and lets identical callers
// share the run in flight. The thread it hands the job to is validation_thread's
// (./validation-runner.ts, which is also the worker's entry).
// ---------------------------------------------------------------------------
import * as path from 'path';
import { getProjectRoot } from '../utils/fs.js';
import { runOnThread, stopThread } from './validation-runner.js';
import type { ValidationGate } from './validation-runner.js';
import type { ValidationOptions, ValidationResult } from './validation.js';

const inFlight = new Map<string, Promise<ValidationResult>>();

function stable(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v);
}

/** validation_runner.run — the gate for the bound project from the validation thread. */
export async function run(gate: ValidationGate, options?: ValidationOptions): Promise<ValidationResult> {
  if (options?.extensions) {
    throw new Error('options with loaded extensions cannot run off the thread');
  }
  const root = path.resolve(getProjectRoot());
  const key = `${root}\u0000${gate}\u0000${stable(options ?? null)}`;
  const shared = inFlight.get(key);
  if (shared) return await shared;
  // The run is held in flight under the key while the thread answers, and the
  // key is released once it settles, answered or failed.
  // The job reaches the thread before this returns (the async body runs up to
  // its first await at once). A job refused at once settles before the key is
  // set, so it is never held.
  let held: Promise<ValidationResult> | undefined;
  let settled = false;
  held = (async (): Promise<ValidationResult> => {
    try {
      return await runOnThread({ root, gate, ...(options ? { options } : {}) });
    } finally {
      settled = true;
      if (inFlight.get(key) === held) inFlight.delete(key);
    }
  })();
  if (!settled) inFlight.set(key, held);
  return await held;
}

/** validation_runner.stop — stop the validation thread. */
export async function stop(): Promise<void> {
  await stopThread();
}

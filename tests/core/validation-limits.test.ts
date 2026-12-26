import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { limitValidation, stopBackground } from '../../src/core/validation.js';
import * as gateRunner from '../../src/core/validation-gate-runner.js';
import * as threadHost from '../../src/core/validation-runner.js';
import { runWithProjectRoot } from '../../src/utils/fs.js';
import { invalidateSpecCache, saveSystemSpec } from '../../src/core/specs.js';

// validation_runner + validation_thread under validation_limits, against real
// worker threads: today's default (one thread, never ended idle, Node's heap),
// the shared wairon's limits (two threads with root affinity, a heap limit,
// an idle end), and the release posted to live threads.
process.env.WAIRON_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-limits-cache-'));
const now = '2026-12-26T10:00:00Z';
const DEFAULT = { maxThreads: 1, idlePeriod: null, heapLimitMb: null };

function makeProject(name: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `wairon-limits-${name}-`));
  fs.mkdirSync(path.join(root, '.wai', 'specs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.wai', 'project.yaml'), JSON.stringify({
    schemaVersion: '1.0.0', name, projectType: 'backend', targets: [], rules: {}, createdAt: now, updatedAt: now,
  }));
  runWithProjectRoot(root, () => saveSystemSpec({
    schemaVersion: '1.0.0', name, vision: 'a limits fixture', boundaries: [], globalRequirements: [], createdAt: now, updatedAt: now,
  }));
  invalidateSpecCache();
  return root;
}

const runIn = (root: string, gate: 'owner' | 'as_complete' = 'owner', session?: string) =>
  runWithProjectRoot(root, () => gateRunner.run(gate), session ? { id: session, folder: root } : undefined);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('validation limits', () => {
  let a: string;
  let b: string;
  beforeAll(() => {
    a = makeProject('alpha');
    b = makeProject('beta');
  });
  afterEach(async () => {
    await stopBackground();
    limitValidation(DEFAULT);
  });

  it('by default keeps one thread for every root, alive while idle', async () => {
    const before = threadHost.startedWorkers().count;
    await Promise.all([runIn(a), runIn(b)]);
    await sleep(300);
    await runIn(a, 'as_complete');
    expect(threadHost.startedWorkers().count - before).toBe(1);
  }, 120_000);

  it('with two threads, a root busy elsewhere moves to the free one, and each runs under the heap limit', async () => {
    limitValidation({ maxThreads: 2, idlePeriod: null, heapLimitMb: 1536 });
    const before = threadHost.startedWorkers().count;
    // a's thread is running a's job when b asks: b gets a thread of its own.
    await Promise.all([runIn(a), runIn(b)]);
    expect(threadHost.startedWorkers().count - before).toBe(2);
    expect(threadHost.startedWorkers().resourceLimits?.maxOldGenerationSizeMb).toBe(1536);
    // Each root keeps to its thread: no third worker.
    await Promise.all([runIn(a, 'as_complete'), runIn(b, 'as_complete')]);
    expect(threadHost.startedWorkers().count - before).toBe(2);
  }, 180_000);

  it('moves a root off its own thread only when that one runs another root\'s job and another is free', async () => {
    const c = makeProject('gamma');
    limitValidation({ maxThreads: 2, idlePeriod: null, heapLimitMb: null });
    const before = threadHost.startedWorkers().count;
    await runIn(c); // c keeps to the first thread
    // a takes the free first thread; c's own is now running a's job while a second may start: c moves.
    await Promise.all([runIn(a), runIn(c, 'as_complete')]);
    expect(threadHost.startedWorkers().count - before).toBe(2);
    await stopBackground();
    // With one thread the same requests queue on it.
    limitValidation(DEFAULT);
    const one = threadHost.startedWorkers().count;
    await runIn(c);
    await Promise.all([runIn(a, 'as_complete'), runIn(c, 'owner')]);
    expect(threadHost.startedWorkers().count - one).toBe(1);
  }, 180_000);

  it('ends a thread idle past its period only when the limits name one, and the next job starts a fresh one', async () => {
    limitValidation({ maxThreads: 1, idlePeriod: '300ms', heapLimitMb: null });
    const before = threadHost.startedWorkers().count;
    await runIn(a);
    await sleep(1500);
    // Ended idle: a new job starts a new worker, and still answers.
    const again = await runIn(a, 'as_complete');
    expect(again.validatorVersion).toBeTruthy();
    expect(threadHost.startedWorkers().count - before).toBe(2);
    // A job within the period keeps the same worker.
    await runIn(a);
    expect(threadHost.startedWorkers().count - before).toBe(2);
  }, 180_000);

  it('limits started threads take only from then on, and refuses limits out of range', async () => {
    expect(() => limitValidation({ maxThreads: 3, idlePeriod: null, heapLimitMb: null })).toThrow(/1 or 2/);
    expect(() => limitValidation({ maxThreads: 1, idlePeriod: 'five minutes', heapLimitMb: null })).toThrow(/duration/);
    await runIn(a);
    const running = threadHost.startedWorkers().count;
    limitValidation({ maxThreads: 1, idlePeriod: null, heapLimitMb: 1024 });
    await runIn(a);
    // The running thread keeps the limits it started under: no restart for new limits.
    expect(threadHost.startedWorkers().count).toBe(running);
  }, 120_000);

  it('posts a release to every live thread, after its jobs, and starts none for it', async () => {
    const before = threadHost.startedWorkers().count;
    // No thread runs: the release answers at once and starts nothing.
    await gateRunner.releaseRoot({ roots: [path.resolve(a)], keep: [], session: 's1' });
    expect(threadHost.startedWorkers().count).toBe(before);
    // A live thread: the release waits behind the job before it and is acknowledged.
    const job = runIn(a, 'owner', 's1');
    const released = gateRunner.releaseRoot({ roots: [path.resolve(a)], keep: [], session: 's1' });
    const [result] = await Promise.all([job, released]);
    expect(result.validatorVersion).toBeTruthy();
    // The root runs again after it, on the same thread.
    await runIn(a, 'owner', 's2');
    expect(threadHost.startedWorkers().count - before).toBe(1);
  }, 120_000);
});

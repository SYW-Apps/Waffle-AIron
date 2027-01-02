import { describe, it, expect, afterEach, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { Worker } from 'worker_threads';
import { inspectLock, lockTree, unlockTree } from '../../src/core/spec-files.js';
import { currentHolder, serializeHolder, useLiveThreads } from '../../src/utils/lock-holder.js';

// ---------------------------------------------------------------------------
// The spec tree's write lock between the worker threads of one process, as the
// shared wairon serves each project on a thread of its own: threads exclude
// each other as processes do, and a lock a thread left behind when it ended is
// taken at once, seen through the table of live project threads — while one
// judged without that table is held until it is a minute old.
// ---------------------------------------------------------------------------

const REPO = path.resolve(__dirname, '..', '..');
const LOADER = pathToFileURL(path.join(REPO, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
const source = (rel: string): string => JSON.stringify(path.join(REPO, 'src', rel));

const roots: string[] = [];
afterEach(() => {
  useLiveThreads(null);
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function tree(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-thr-lock-')));
  roots.push(dir);
  fs.mkdirSync(path.join(dir, '.wai', 'specs'), { recursive: true });
  return dir;
}

/** What a stand-in project thread does: one job, then it ends (or is left sleeping with the lock). */
type Job = 'count' | 'die-holding' | 'take' | 'hold';

let script = '';
beforeAll(() => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wairon-thr-job-')));
  script = path.join(dir, 'job.cts');
  fs.writeFileSync(script, `
const fs = require('fs');
const { parentPort, workerData } = require('worker_threads');
const { lockTree, unlockTree, touchTree } = require(${source('core/spec-files.ts')});
const { useLiveThreads } = require(${source('utils/lock-holder.ts')});
const { root, table, job, counter } = workerData;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
if (table) useLiveThreads(table);
parentPort.postMessage('ready');
parentPort.once('message', () => {
  if (job === 'count') {
    for (let i = 0; i < 40; i++) {
      lockTree(root);
      const n = Number(fs.readFileSync(counter, 'utf8'));
      pause(2);
      fs.writeFileSync(counter, String(n + 1));
      unlockTree(root);
    }
  } else if (job === 'take') {
    const t = Date.now();
    lockTree(root);
    parentPort.postMessage({ waited: Date.now() - t });
    unlockTree(root);
  } else {
    lockTree(root);
    parentPort.postMessage({ holds: touchTree(root) });
    if (job === 'hold') pause(60_000);
    else throw new Error('the thread dies holding the lock');
  }
});
`);
});

interface StandIn { worker: Worker; id: number; said: unknown[]; ended: Promise<void>; go(): void; heard(count: number): Promise<void> }

/** Start a stand-in project thread, in the table from its start until its exit, as project_thread keeps it. */
async function thread(root: string, job: Job, table: Int32Array | null): Promise<StandIn> {
  const worker = new Worker(script, { execArgv: ['--import', LOADER], workerData: { root, table, job, counter: path.join(root, '.wai', 'n') } });
  const id = worker.threadId;
  const place = table ? table.indexOf(0) : -1;
  if (table) Atomics.store(table, place, id);
  const said: unknown[] = [];
  let wake: (() => void) | null = null;
  worker.on('message', (m) => { said.push(m); wake?.(); });
  worker.on('error', () => { /* the thread that dies on purpose */ });
  const ended = new Promise<void>((resolve) => worker.on('exit', () => { if (table) Atomics.store(table, place, 0); resolve(); }));
  const heard = async (count: number): Promise<void> => { while (said.length < count) await new Promise<void>((resolve) => { wake = resolve; }); };
  await heard(1);
  return { worker, id, said, ended, go: () => worker.postMessage('go'), heard };
}

const newTable = (): Int32Array => new Int32Array(new SharedArrayBuffer(16 * 4));

describe('the spec tree lock between threads of one process', () => {
  it('three threads writing one tree lose nothing', async () => {
    const root = tree();
    fs.writeFileSync(path.join(root, '.wai', 'n'), '0');
    const table = newTable();
    const threads = await Promise.all([1, 2, 3].map(() => thread(root, 'count', table)));
    for (const t of threads) t.go();
    await Promise.all(threads.map((t) => t.ended));
    expect(fs.readFileSync(path.join(root, '.wai', 'n'), 'utf8')).toBe('120');
    expect(inspectLock(root)).toBeNull();
  }, 60_000);

  it('a lock names the thread that holds it, and one a dead thread left is taken at once', async () => {
    const root = tree();
    const table = newTable();
    useLiveThreads(table);
    const holder = await thread(root, 'die-holding', table);
    holder.go();
    await holder.ended;
    expect(holder.said).toContainEqual({ holds: true });
    expect(inspectLock(root)).toMatchObject({ holder: 'gone', breaks: true, pid: process.pid, identity: { thread: holder.id } });
    const next = await thread(root, 'take', table);
    next.go();
    await next.ended;
    expect((next.said[1] as { waited: number }).waited).toBeLessThan(2_000);
  }, 60_000);

  it('a live thread is waited for, by another thread and by the main thread alike, and a thread ended meanwhile frees it', async () => {
    const root = tree();
    const table = newTable();
    useLiveThreads(table);
    const holder = await thread(root, 'hold', table);
    holder.go();
    await holder.heard(2);
    expect(inspectLock(root)).toMatchObject({ holder: 'live', breaks: false });
    const next = await thread(root, 'take', table);
    next.go();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(next.said).toHaveLength(1);
    await holder.worker.terminate();
    await next.ended;
    expect((next.said[1] as { waited: number }).waited).toBeGreaterThanOrEqual(300);
    expect(inspectLock(root)).toBeNull();
  }, 60_000);

  it('with no table at hand, another thread\'s lock is judged by its age alone', () => {
    const root = tree();
    const dir = path.join(root, '.wai', '.spec-write.lock');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'tree.lock.1');
    fs.writeFileSync(file, serializeHolder({ ...currentHolder(), thread: 987_654 }, 'nonce'));
    expect(inspectLock(root)).toMatchObject({ holder: 'live', breaks: false });
    useLiveThreads(newTable());
    expect(inspectLock(root)).toMatchObject({ holder: 'gone', breaks: true });
    useLiveThreads(null);
    const old = new Date(Date.now() - 61_000);
    fs.utimesSync(file, old, old);
    expect(inspectLock(root)).toMatchObject({ holder: 'live', breaks: true });
    lockTree(root);
    unlockTree(root);
  });
});

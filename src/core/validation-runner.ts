// ---------------------------------------------------------------------------
// validation_thread (sdd_validator). validation_runner lives in ./validation-gate-runner.ts.
//
// The gates take tens of seconds cold. A serving process hands them to a
// worker thread instead of running them on its own: the worker loads the
// validator once, keeps its memo warm between jobs, and binds each job's root
// (and the session of the scope that posted it) for that job alone. One
// ValidationThread is one worker; the runner keeps up to its limits' maxThreads
// of them, keys every request by root, gate and options and lets identical
// callers share the run in flight.
// ---------------------------------------------------------------------------
import * as path from 'path';
import { existsSync } from 'fs';
import { pathToFileURL } from 'url';
import { Worker, isMainThread, parentPort, workerData } from 'worker_threads';
import { runWithProjectRoot, getRequestSessionFolder, getRequestSessionId, type SessionScope } from '../utils/fs.js';
import * as validationMemo from './validation-memo.js';
import * as codeModelLoader from './lookup/code-model-loader.js';
import { releaseSession } from './adapters/validator-core.js';
import type { RootRelease } from '../utils/root-release.js';
import type { ValidationOptions, ValidationResult } from './validation.js';
import type { ValidationLimits } from './validation-gate-runner.js';

/** Which remembered gate a background run answers. */
export type ValidationGate = 'owner' | 'as_complete';

/** One gate run handed to the validation thread: plain data only. */
export interface ValidationJob {
  root: string;
  gate: ValidationGate;
  options?: ValidationOptions;
}

interface Waiting {
  job: ValidationJob;
  /** The session of the scope that posted the job: bound beside its root wherever it runs. */
  scope: SessionScope | undefined;
  resolve: (result: ValidationResult) => void;
  reject: (error: Error) => void;
}

/** What the serving side posts to the thread: a job, or a release after the jobs before it. */
type ToThread =
  | { kind: 'job'; id: number; job: ValidationJob; scope?: SessionScope }
  | { kind: 'release'; id: number; release: RootRelease };

/** What the thread answers: a job's result or error, or a release's acknowledgement. */
interface FromThread {
  id: number;
  result?: ValidationResult;
  error?: string;
  released?: true;
}

/**
 * The worker entry is this module itself: its own built entry in dist, the TS source under tsx/vitest.
 * None when neither is at hand — a packaged executable built without the worker file, or a source
 * run with no tsx loader beside it — and the caller then runs the job on its own thread.
 */
function workerEntry(): { file: string; execArgv: string[] } | null {
  const base = 'validation-runner';
  const built = [
    path.resolve(__dirname, 'core', `${base}.js`), // dist/index.js
    path.resolve(__dirname, '..', 'core', `${base}.js`), // dist/cli/index.js
    path.resolve(__dirname, `${base}.js`),
  ].find((p) => existsSync(p));
  if (built) return { file: built, execArgv: [] };
  // Source run (tsx, vitest): the loader is found from this file, not the process cwd.
  const source = path.resolve(__dirname, `${base}.ts`);
  const loader = path.resolve(__dirname, '..', '..', 'node_modules', 'tsx', 'dist', 'loader.mjs');
  if (!existsSync(source) || !existsSync(loader)) return null;
  return { file: source, execArgv: ['--import', pathToFileURL(loader).href] };
}

/** Test seam: pretend the worker's entry is missing, as in a packaged executable built without it. */
let entryMissing = false;
export function simulateMissingWorkerEntry(missing: boolean): void {
  entryMissing = missing;
}

/**
 * Set once a thread exited before answering without raising an error — a packaged executable whose
 * file was replaced on disk after the process started, so the thread loads a build that is not its
 * own. Every job of this process runs on the calling thread from then on, whichever thread it was
 * handed to.
 */
let threadLost = false;

/**
 * Test seam: the next thread started exits on its first job without raising an error, as one loading
 * from a replaced executable does. Turning it off also forgets a thread already lost.
 */
let exitOnJob = false;
export function simulateLostThread(lost: boolean): void {
  exitOnJob = lost;
  if (!lost) threadLost = false;
}

/** Test seam: how many workers this process has started, and the resource limits the last one runs under. */
let workersStarted = 0;
let lastWorker: Worker | null = null;
export function startedWorkers(): { count: number; resourceLimits: Worker['resourceLimits'] | undefined } {
  return { count: workersStarted, resourceLimits: lastWorker?.resourceLimits };
}

/** One job answered on the calling thread, bound to the job's root and the session that posted it. */
function runHere(job: ValidationJob, scope: SessionScope | undefined): Promise<ValidationResult> {
  return runWithProjectRoot(job.root, () =>
    Promise.resolve(job.gate === 'owner' ? validationMemo.validateProject(job.options) : validationMemo.validateAsComplete(job.options)),
  scope);
}

/** The session of the current scope, as a job carries it to the thread; none outside a session. */
function postingScope(): SessionScope | undefined {
  const id = getRequestSessionId();
  const folder = getRequestSessionFolder();
  if (id === null && folder === null) return undefined;
  return { ...(id !== null ? { id } : {}), ...(folder !== null ? { folder } : {}) };
}

/** Whether this code runs inside the worker the thread started. */
function onValidationThread(): boolean {
  return !isMainThread && (workerData as { validationThread?: boolean } | null)?.validationThread === true;
}

/** A duration literal (500ms, 30s, 5m, 2h) in milliseconds; null for none. Throws on any other spelling. */
function durationMs(literal: string | null): number | null {
  if (literal === null) return null;
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(literal);
  if (!match) throw new RangeError(`not a duration literal: ${literal} (a number and a unit of ms, s, m or h: 500ms, 30s, 5m, 2h)`);
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[match[2] as 'ms' | 's' | 'm' | 'h'];
  return Number(match[1]) * unit;
}

// ---------------------------------------------------------------------------
// validation_thread — one instance per thread the validation runner keeps.
// ---------------------------------------------------------------------------
export class ValidationThread {
  private worker: Worker | null = null;
  private nextJob = 1;
  private readonly waiting = new Map<number, Waiting>();
  private readonly releasing = new Map<number, () => void>();
  /** The idle period (ms) of the limits the running worker was started under; null: never ended for idleness. */
  private idleMs: number | null = null;
  private idleTimer: NodeJS.Timeout | null = null;

  /** `onEnd` hears when this thread's worker ended (idle, stopped, failed or lost): its owner forgets it. */
  private readonly onEnd: ((thread: ValidationThread) => void) | undefined;

  constructor(onEnd?: (thread: ValidationThread) => void) {
    this.onEnd = onEnd;
  }

  /** Whether the worker thread runs. */
  get running(): boolean {
    return this.worker !== null;
  }

  /** The roots of the jobs waiting on this thread, the one it runs now first. */
  waitingRoots(): string[] {
    return [...this.waiting.values()].map((w) => w.job.root);
  }

  /** validation_thread.run — one job on the worker thread, after the jobs before it. */
  runOnThread(job: ValidationJob, limits: ValidationLimits): Promise<ValidationResult> {
    const scope = postingScope();
    // Step 1: no entry to start the thread from, or a thread already lost — the job runs here (step 14).
    const entry = this.worker ? null : entryMissing || threadLost ? null : workerEntry();
    if (!this.worker && !entry) return runHere(job, scope);
    // Step 2: start the worker when none runs, under the limits' heap limit, and stop its idle countdown.
    const w = this.worker ?? this.start(entry as { file: string; execArgv: string[] }, limits);
    this.stopIdleCountdown();
    // Step 3: post the job after the jobs before it; steps 4-7 run on the thread, 8-13 in the handlers.
    const id = this.nextJob++;
    return new Promise<ValidationResult>((resolve, reject) => {
      this.waiting.set(id, { job, scope, resolve, reject });
      w.ref();
      w.postMessage({ kind: 'job', id, job, ...(scope ? { scope } : {}) } satisfies ToThread);
    });
  }

  /** validation_thread.stop — terminate the thread, failing every job still waiting. */
  async stopThread(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    this.stopIdleCountdown();
    this.settleAll(new Error('the validation thread was stopped'));
    if (w) await w.terminate();
  }

  /**
   * validation_thread.releaseRoot — post a release to the thread, after the
   * jobs before it, and wait for its acknowledgement. A thread not running
   * holds nothing and is not started for it.
   */
  releaseRoot(release: RootRelease): Promise<void> {
    // On the thread itself: steps 3-5 run here.
    if (onValidationThread()) {
      releaseOnThread(release);
      return Promise.resolve();
    }
    // Step 1: does the worker thread run?
    const w = this.worker;
    // Step 7: no thread runs — nothing is held, and none is started for it.
    if (!w) return Promise.resolve();
    // Step 2: post the release after the jobs before it and wait for its acknowledgement; steps 3-5 run on the thread.
    const id = this.nextJob++;
    return new Promise<void>((resolve) => {
      this.releasing.set(id, resolve);
      w.ref();
      w.postMessage({ kind: 'release', id, release } satisfies ToThread);
    });
  }

  /** Start the worker under the limits: their heap limit as its resourceLimits, their idle period kept for its countdown. */
  private start(entry: { file: string; execArgv: string[] }, limits: ValidationLimits): Worker {
    const { file, execArgv } = entry;
    const w = new Worker(file, {
      execArgv,
      workerData: { validationThread: true, exitOnJob },
      ...(limits.heapLimitMb !== null ? { resourceLimits: { maxOldGenerationSizeMb: limits.heapLimitMb } } : {}),
    });
    workersStarted++;
    lastWorker = w;
    this.idleMs = durationMs(limits.idlePeriod);
    w.on('message', (msg: FromThread) => this.answered(w, msg));
    // Steps 11-12: a thread that raises an error fails its jobs (re-running an out-of-memory gate here
    // could take the process down); the next job starts a new thread. The exit that follows finds no job.
    w.on('error', (e) => {
      if (this.worker !== w) return;
      this.worker = null;
      this.settleAll(e instanceof Error ? e : new Error(String(e)));
    });
    w.on('exit', (code) => this.exited(w, code));
    w.unref();
    this.worker = w;
    return w;
  }

  /** The worker exited: a newer worker of this thread is no concern of it; otherwise its jobs are lost (steps 8-10) and its owner forgets it. */
  private exited(w: Worker, code: number): void {
    if (this.worker !== null && this.worker !== w) return;
    this.worker = null;
    this.stopIdleCountdown();
    this.ackReleases();
    if (this.waiting.size > 0) this.lostRunHere(code);
    this.onEnd?.(this);
  }

  /** A job's answer (steps 11-13) or a release's acknowledgement, from the thread. */
  private answered(w: Worker, msg: FromThread): void {
    const release = this.releasing.get(msg.id);
    if (release) {
      this.releasing.delete(msg.id);
      release();
    } else {
      const job = this.waiting.get(msg.id);
      if (!job) return;
      this.waiting.delete(msg.id);
      if (msg.error !== undefined) job.reject(new Error(msg.error));
      else job.resolve(msg.result as ValidationResult);
    }
    this.syncRef(w);
    // Step 13: with no job left waiting and an idle period in the limits, the idle countdown starts.
    if (this.waiting.size === 0) this.startIdleCountdown(w);
  }

  /** Keep the process alive only while a job or a release waits. */
  private syncRef(w: Worker): void {
    if (this.waiting.size > 0 || this.releasing.size > 0) w.ref();
    else w.unref();
  }

  /** Start the idle countdown of the period the running worker was started under, when it names one. */
  private startIdleCountdown(w: Worker): void {
    if (this.idleMs === null || this.idleTimer !== null) return;
    const timer = setTimeout(() => {
      this.idleTimer = null;
      if (this.worker === w && this.waiting.size === 0) this.endIdle(w);
    }, this.idleMs);
    timer.unref();
    this.idleTimer = timer;
  }

  private stopIdleCountdown(): void {
    if (this.idleTimer === null) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** End the worker on purpose once its idle period ran out: its caches go with it, and the exit tells its owner to forget it. */
  private endIdle(w: Worker): void {
    this.worker = null;
    this.ackReleases();
    void w.terminate();
  }

  /** A worker that is gone holds nothing: every release still waiting on it is answered. */
  private ackReleases(): void {
    const all = [...this.releasing.values()];
    this.releasing.clear();
    for (const done of all) done();
  }

  private settleAll(error: Error): void {
    const all = [...this.waiting.values()];
    this.waiting.clear();
    this.ackReleases();
    for (const w of all) w.reject(error);
  }

  /**
   * Steps 8-10: the thread exited before answering without raising an error. Mark it lost for the life
   * of the process, say so once on stderr, and run every job still waiting on the calling thread.
   */
  private lostRunHere(code: number): void {
    if (!threadLost) {
      threadLost = true;
      process.stderr.write(`[wairon] the validation thread exited (code ${code}) before answering without raising an error; `
        + 'validation runs on the server\'s own thread from now on. The wairon build on disk may have changed after this '
        + 'process started: reconnect to run it.\n');
    }
    const all = [...this.waiting.values()];
    this.waiting.clear();
    for (const w of all) runHere(w.job, w.scope).then(w.resolve, w.reject);
  }
}

// ---------------------------------------------------------------------------
// The thread's side: per job, bind the job's root and the posting session and
// answer the gate through the validation memo; per release, give back what
// the closed session's jobs alone looked up. Runs only inside the worker.
// ---------------------------------------------------------------------------

/**
 * Steps 3-5 of releaseRoot, on the thread: the thread's own workspaces for the
 * session, then its memo and code models. Exported for tests, which run it on
 * the calling thread against the same real collaborators.
 */
export function releaseOnThread(release: RootRelease): void {
  // Step 3: the workspaces and kept parses only the closed session's jobs looked up here; the roots
  // to drop are those and the release's own, never a root either side still holds.
  const own = releaseSession(release.session);
  const keep = new Set([...own.keep, ...release.keep].map((r) => path.resolve(r)));
  const roots = [...new Set([...own.roots, ...release.roots].map((r) => path.resolve(r)))].filter((r) => !keep.has(r));
  const drop: RootRelease = { roots, keep: [...keep], session: release.session };
  // Step 4: its remembered runs for the roots to drop.
  validationMemo.releaseRemembered(drop);
  // Step 5: its code models and file digests under them.
  codeModelLoader.releaseRoot(drop);
}

if (onValidationThread() && parentPort) {
  const port = parentPort;
  port.on('message', (msg: ToThread) => {
    if (msg.kind === 'release') {
      try {
        releaseOnThread(msg.release);
      } finally {
        port.postMessage({ id: msg.id, released: true } satisfies FromThread);
      }
      return;
    }
    if ((workerData as { exitOnJob?: boolean }).exitOnJob) process.exit(1);
    // Steps 4-7, on the thread: the job's root and session bound for this run alone.
    runHere(msg.job, msg.scope).then(
      (result) => port.postMessage({ id: msg.id, result } satisfies FromThread),
      (e: unknown) => port.postMessage({ id: msg.id, error: e instanceof Error ? e.message : String(e) } satisfies FromThread),
    );
  });
}

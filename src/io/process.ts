import { execFile, execFileSync, execSync, spawn } from 'child_process';
import type { StdioOptions } from 'child_process';
import { markUntraceable } from './files.js';

// ---------------------------------------------------------------------------
// io/process — child processes, one call per outside action
//
// wairon's one place to run another program. `run` is a program and its
// arguments (no shell); `runShell` is a command line a shell reads, for the
// few places that need one; `start` launches a program and leaves it running.
// Behaviour is exactly the child_process call each wraps, so a library or
// runtime change is made here once.
// ---------------------------------------------------------------------------

/** What a call to run or runShell takes; the names are child_process's, passed through. */
export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  stdio?: StdioOptions;
  windowsHide?: boolean;
  /** Text written to the child's standard input, as UTF-8. */
  input?: string;
  /**
   * The caller has noted, in every open read trace (io/files), each file the
   * program's answer depends on: the run leaves those traces traceable. Unset,
   * a run marks them untraceable, as what a program reads no trace sees.
   */
  readsNoted?: boolean;
}

/** The options child_process takes: the run options without the trace flag. */
function childOptions(options: RunOptions): Omit<RunOptions, 'readsNoted'> {
  const { readsNoted, ...rest } = options;
  if (!readsNoted) markUntraceable('ran a program');
  return rest;
}

/**
 * How much output run and runBytes take in by default: 1 GiB. Node's own
 * default (1 MiB) is far below what a read answers — one `git cat-file
 * --batch` over a spec tree is many megabytes — and past it the child is
 * killed and the read fails as ENOBUFS.
 */
const OUTPUT_LIMIT = 1024 * 1024 * 1024;

/** Run a program with arguments and answer its standard output as UTF-8 text. Throws as execFileSync does (a non-zero exit, a timeout, a missing program). */
export function run(command: string, args: readonly string[], options: RunOptions = {}): string {
  return execFileSync(command, args, { maxBuffer: OUTPUT_LIMIT, ...childOptions(options), encoding: 'utf8' });
}

/** Run a program with arguments and answer its standard output as the raw bytes it wrote, never decoded. Throws as execFileSync does (a non-zero exit, a timeout, a missing program). */
export function runBytes(command: string, args: readonly string[], options: RunOptions = {}): Uint8Array {
  const out: Buffer = execFileSync(command, args, { maxBuffer: OUTPUT_LIMIT, ...childOptions(options), encoding: null });
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/** Run a command line through the shell and answer its standard output as UTF-8 text. Throws as execSync does. */
export function runShell(commandLine: string, options: RunOptions = {}): string {
  return execSync(commandLine, { ...childOptions(options), encoding: 'utf8' });
}

/**
 * Run a program with arguments without blocking this process (execFile, no shell) and resolve with its
 * standard output as UTF-8 text: what run answers, with run's options and output limit. Rejects as run
 * throws: a non-zero exit (the error carrying stdout and stderr), a timeout, a missing program, output
 * past the limit. Only cwd, env, timeout and windowsHide are passed on: stdout and stderr are always
 * piped (an 'inherit' stdio is not supported), and stdin is ended at once unless `input` is given, which
 * is written to it before it is ended.
 */
export function runAsync(command: string, args: readonly string[], options: RunOptions = {}): Promise<string> {
  const { input, cwd, env, timeout, windowsHide } = childOptions(options);
  return new Promise((resolve, reject) => {
    // execFile's callback fires exactly once, after the child ended or failed to spawn (an 'error'
    // with no 'exit'), so the count it takes away always matches the one added below.
    const child = execFile(command, args, { cwd, env, timeout, windowsHide, maxBuffer: OUTPUT_LIMIT, encoding: 'utf8' }, (error, stdout, stderr) => {
      runEnded();
      if (error) {
        reject(Object.assign(error, { stdout, stderr }));
        return;
      }
      resolve(stdout);
    });
    // Standard output and error are always piped (an 'inherit' stdio is not supported). Standard input
    // is written and ended when input is given, else ended at once: stdio 'ignore', a stdio array whose
    // first entry is 'ignore', and a piped stdin with no input all leave the program no input to wait on.
    runStarted();
    child.stdin?.on('error', () => { /* the program ended before reading its input */ });
    if (input !== undefined) child.stdin?.end(input, 'utf8');
    else child.stdin?.end();
  });
}

// -- The runs in flight ---------------------------------------------------------

/** The runAsync children in flight: spawned and not yet ended. The adapter's own live handles, not domain state. */
let runsInFlight = 0;
/** The settled calls waiting for the count to reach zero. */
const settledWaiters = new Set<() => void>();

function runStarted(): void {
  runsInFlight += 1;
}

function runEnded(): void {
  runsInFlight = Math.max(0, runsInFlight - 1);
  if (runsInFlight === 0) for (const wake of [...settledWaiters]) wake();
}

/**
 * process_adapter.settled — answer once no runAsync run is in flight, or once the bound (ms) passed,
 * whichever comes first: false at once when none is in flight, true when the call waited. Never rejects.
 */
export function settled(bound: number): Promise<boolean> {
  if (runsInFlight === 0) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const wake = (): void => {
      clearTimeout(timer);
      settledWaiters.delete(wake);
      resolve(true);
    };
    const timer = setTimeout(wake, Math.max(0, bound));
    settledWaiters.add(wake);
  });
}

/** A program startDetached started and left running (detached_child). */
export interface DetachedChild {
  /** The child's process id. */
  pid: number;
  /** Its exit code once it exited while the caller listens; null while it runs (a signal's end is -1). */
  exitCode: number | null;
}

/**
 * Start a program detached (its own process group, its streams ignored, no window) with exactly the
 * environment and working folder given — process.env is neither passed nor changed — and unref it.
 * Resolves on its spawn with a handle on which its exit code is noted when it exits; rejects with the
 * reason when it cannot be started.
 */
export function startDetached(command: string, args: readonly string[], env: Record<string, string>, cwd: string): Promise<DetachedChild> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true, env, cwd });
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    const handle: DetachedChild = { pid: child.pid ?? -1, exitCode: null };
    child.once('error', (e) => reject(e));
    child.once('exit', (code) => { handle.exitCode = code ?? -1; });
    child.once('spawn', () => {
      handle.pid = child.pid ?? handle.pid;
      child.unref();
      resolve(handle);
    });
  });
}

/** Start a program detached with its streams ignored and answer once it is running, or why it could not start (the program is not there): null when started, else the error's message. */
export function startChecked(command: string, args: readonly string[]): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const child = spawn(command, args, { stdio: 'ignore', detached: true });
      child.once('error', (e) => resolve(e.message));
      child.once('spawn', () => {
        child.unref();
        resolve(null);
      });
    } catch (e) {
      resolve(e instanceof Error ? e.message : String(e));
    }
  });
}

/** Start a program detached with its streams ignored and leave it running (opening a browser). A program that cannot be started is not an error here: it is fire-and-forget. */
export function start(command: string, args: readonly string[]): void {
  // windowsHide: a console program started this way (cmd, PowerShell) opens no window of its own.
  const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
  child.on('error', () => {
    /* the program is not there — nothing to wait for */
  });
  child.unref();
}

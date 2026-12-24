import { execFileSync, execSync, spawn } from 'child_process';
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

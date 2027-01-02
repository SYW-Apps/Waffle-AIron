// ---------------------------------------------------------------------------
// What the relay, the shared wairon and its project threads spell alike: the
// name a binding travels under, how a root the client named is said to be found,
// how a duration setting is read from the environment, and how a process whose
// client goes away treats its standard output. No spec names this
// file. It imports nothing, so the relay's bundle stays small.
// ---------------------------------------------------------------------------

/** The name the binding of the client's roots travels under, in the _meta of the relay's answer to a roots/list request. */
export const BINDING_META = 'wairon/binding';

/** How a root the client's workspace named was found, as a binding says it. */
export const CLIENT_ROOT = 'client workspace root';

/** How long an ending process waits for its client to take the last answers. */
export const OUTPUT_BOUND_MS = 10_000;

/**
 * Wait until standard output took what was written to it, at most the bound (ms); a closed pipe ends the
 * wait. Answers whether it did. A project's thread writes nothing there.
 */
export function outputTaken(bound: number): Promise<boolean> {
  if (process.stdout.writableLength === 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), bound);
    process.stdout.write('', () => { clearTimeout(timer); resolve(true); });
  });
}

/**
 * Ignore a broken pipe on standard output and standard error (the client stopped reading; that it went
 * away is told by the end of standard input). Any other error is thrown again, so the process ends on it
 * exactly as it would with no listener.
 */
export function ignoreBrokenPipes(): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (e: NodeJS.ErrnoException) => { if (e.code !== 'EPIPE') throw e; });
  }
}

/** A duration setting read from the environment ("10m", "2s", "1500ms"), at least 1 s; the default when unset or invalid. */
export function durationSetting(name: string, fallbackMs: number): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec((process.env[name] ?? '').trim());
  if (!m) return fallbackMs;
  const ms = Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] as 'ms' | 's' | 'm' | 'h'];
  return ms >= 1000 ? ms : fallbackMs;
}

// ---------------------------------------------------------------------------
// What the relay, the shared wairon and its project threads spell alike: the
// name a binding travels under, how a root the client named is said to be found,
// and how a duration setting is read from the environment. No spec names this
// file. It imports nothing, so the relay's bundle stays small.
// ---------------------------------------------------------------------------

/** The name the binding of the client's roots travels under, in the _meta of the relay's answer to a roots/list request. */
export const BINDING_META = 'wairon/binding';

/** How a root the client's workspace named was found, as a binding says it. */
export const CLIENT_ROOT = 'client workspace root';

/** A duration setting read from the environment ("10m", "2s", "1500ms"), at least 1 s; the default when unset or invalid. */
export function durationSetting(name: string, fallbackMs: number): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec((process.env[name] ?? '').trim());
  if (!m) return fallbackMs;
  const ms = Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] as 'ms' | 's' | 'm' | 'h'];
  return ms >= 1000 ? ms : fallbackMs;
}

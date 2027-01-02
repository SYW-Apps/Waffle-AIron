import { createRequire, syncBuiltinESMExports } from 'module';

/**
 * How often node's fs was asked about each path while the work ran: the named
 * function replaced on the module object, which the ES namespace follows once
 * it is synced. `counts` tells which calls count, by their second argument.
 */
export function countingFs(name: 'statSync' | 'readFileSync', work: () => void, counts: (option: unknown) => boolean = () => true): Map<string, number> {
  const fs = createRequire(import.meta.url)('fs') as Record<string, (...args: unknown[]) => unknown>;
  const real = fs[name];
  const asked = new Map<string, number>();
  fs[name] = (...args: unknown[]): unknown => {
    if (counts(args[1])) asked.set(String(args[0]), (asked.get(String(args[0])) ?? 0) + 1);
    return real(...args);
  };
  syncBuiltinESMExports();
  try {
    work();
  } finally {
    fs[name] = real;
    syncBuiltinESMExports();
  }
  return asked;
}

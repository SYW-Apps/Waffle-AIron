// ---------------------------------------------------------------------------
// login_throttle_store — failed password sign-ins per presented username.
//
// Held in memory only and lost on restart on purpose: an anti-bruteforce speed
// bump, not authoritative state. Five consecutive failures lock the username
// out for five minutes.
// ---------------------------------------------------------------------------

/** Consecutive failures per username before a short lockout begins. */
const MAX_FAILS = 5;
/** Lockout duration once the failure threshold is reached. */
const LOCKOUT_MS = 5 * 60 * 1000; // 5 minutes

const entries = new Map<string, { fails: number; lockedUntil: number }>();

/** login_throttle_store.lockedOut — whether the username is locked out now; a lapsed lockout is dropped. */
export function lockedOut(user: string, now: number): boolean {
  const entry = entries.get(user);
  if (entry && entry.lockedUntil > now) return true;
  // A lockout that has lapsed resets the counter (fresh window).
  if (entry && entry.lockedUntil !== 0 && entry.lockedUntil <= now) entries.delete(user);
  return false;
}

/** login_throttle_store.recordFailure — one more consecutive failure; the fifth starts the lockout. */
export function recordFailure(user: string, now: number): void {
  const fails = (entries.get(user)?.fails ?? 0) + 1;
  entries.set(user, { fails, lockedUntil: fails >= MAX_FAILS ? now + LOCKOUT_MS : 0 });
}

/** login_throttle_store.clear — forget the username's failures after a successful sign-in. */
export function clear(user: string): void {
  entries.delete(user);
}

/** Clear every entry. Test hook only (mirrors __clearIdpCaches). */
export function __resetLoginThrottle(): void {
  entries.clear();
}

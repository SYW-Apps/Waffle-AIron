// Keeping the browser signed in. An SSO session follows the identity provider: the
// host renews it behind the scenes, and when it still ends (a 401 on any request) the
// app asks the provider to sign the user straight back in without showing a page
// (a silent sign-in, prompt=none), then returns to where they were. A password
// session cannot do that: it goes to the login screen, remembering the page to
// return to. No loops: one silent attempt per sign-in (a marker in the tab's own
// storage), and a failed or refused one shows the login screen with a short reason.
//
// Every storage access is guarded: storage can be missing, full or blocked (a
// private window, site data cleared), and the app must still work without it.

const PROVIDER_KEY = 'wairon.sso.provider'; // localStorage: which provider signed this browser in
const RETURN_KEY = 'wairon.signin.return'; // sessionStorage: the page to come back to
const SILENT_KEY = 'wairon.signin.silent'; // sessionStorage: a silent attempt is under way / failed

function readLocal(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeLocal(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    /* storage unavailable: the app still works, it just cannot remember */
  }
}
function readTab(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeTab(key: string, value: string | null): void {
  try {
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
}

/** Remember which SSO provider signed this browser in (the context's subject issuer). */
export function rememberProvider(providerId: string): void {
  writeLocal(PROVIDER_KEY, providerId);
}

/** The provider that signed this browser in, if it was SSO. */
export function rememberedProvider(): string | null {
  return readLocal(PROVIDER_KEY);
}

/** Forget the provider and any pending return: a deliberate sign-out must not sign back in. */
export function forgetSignIn(): void {
  writeLocal(PROVIDER_KEY, null);
  writeTab(RETURN_KEY, null);
  writeTab(SILENT_KEY, null);
}

// ── the reason shown on the login screen ─────────────────────────────────────

const ENDED_NOTICE = 'Your session ended. Sign in again.';

/** What the provider's error code means to a person. */
function noticeForProviderError(code: string): string {
  switch (code) {
    case 'login_required':
    case 'interaction_required':
    case 'consent_required':
    case 'account_selection_required':
      return ENDED_NOTICE;
    case 'access_denied':
      return 'Sign-in was declined by the identity provider.';
    default:
      return 'Sign-in did not complete. Try again.';
  }
}

let notice: string | null = null;

/** The reason to show on the login screen, if any. */
export function signInNotice(): string | null {
  return notice;
}

/** Drop the reason (the user is signing in again). */
export function clearSignInNotice(): void {
  notice = null;
}

// The callback sends the browser back to /?sso_error=<code> when the provider answered
// with an error instead of a code. Read it once at load and tidy the address bar.
try {
  const url = new URL(window.location.href);
  const code = url.searchParams.get('sso_error');
  if (code) {
    notice = noticeForProviderError(code);
    url.searchParams.delete('sso_error');
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
  }
} catch {
  /* no window, or a blocked history: nothing to read */
}

// ── returning to the page the user was on ────────────────────────────────────

function currentLocation(): string {
  return window.location.pathname + window.location.search + window.location.hash;
}

/** Only a same-origin path is ever navigated back to. */
function safeReturn(value: string | null): string | null {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/web/')) return null;
  return value;
}

/** True when a silent sign-in was already tried since the last successful sign-in. */
function silentTried(): boolean {
  return readTab(SILENT_KEY) !== null;
}

/**
 * The session ended (any request answered 401, or the page loaded signed out).
 * Remember the page, then — for a user the identity provider signed in — start a
 * silent sign-in and answer true (the browser is leaving). Otherwise answer false:
 * show the login screen. "ended" says a session existed a moment ago, so the login
 * screen explains itself; a first visit shows no notice.
 */
export async function reSignIn(
  startSilent: (providerId: string) => Promise<string>,
  ended: boolean,
): Promise<boolean> {
  if (!silentTried()) writeTab(RETURN_KEY, currentLocation());
  const providerId = rememberedProvider();
  if (ended && notice === null) notice = ENDED_NOTICE;
  if (!providerId || silentTried()) return false;
  writeTab(SILENT_KEY, '1');
  try {
    const url = await startSilent(providerId);
    window.location.href = url;
    return true;
  } catch {
    return false;
  }
}

/**
 * Signed in again (the context loaded): clear the silent marker, and return to the
 * page the user was on when the session ended. Answers true when it navigated.
 */
export function restoreAfterSignIn(): boolean {
  const saved = safeReturn(readTab(RETURN_KEY));
  writeTab(RETURN_KEY, null);
  writeTab(SILENT_KEY, null);
  notice = null;
  if (saved && saved !== currentLocation()) {
    window.location.replace(saved);
    return true;
  }
  return false;
}

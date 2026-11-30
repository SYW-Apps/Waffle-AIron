import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { get, post, raw, onUnauthorized, ApiError } from './api';
import { reSignIn, rememberProvider, restoreAfterSignIn } from './signin';

/** The slim principal context the server returns from GET /web/context. */
export interface WebContext {
  subject: {
    userId: string;
    kind: string;
    issuer: string;
    displayName?: string;
    email?: string;
  };
  /** True only for the env-anchored instance super-admin. */
  isAdmin: boolean;
  /** True under `wairon dev` (single local project, no tenancy chrome). */
  local?: boolean;
}

type Status = 'loading' | 'authenticated' | 'anonymous' | 'error';

interface SessionState {
  status: Status;
  ctx: WebContext | null;
  /** Whether the Admin surfaces are reachable — the env super-admin OR a
   *  delegated/SSO admin holding instance-level project:admin (probed, since the
   *  slim context only carries the env-super flag). */
  adminVisible: boolean;
  error?: string;
  reload: () => void;
}

const SessionContext = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status>('loading');
  const [ctx, setCtx] = useState<WebContext | null>(null);
  const [adminVisible, setAdminVisible] = useState(false);
  const [error, setError] = useState<string>();
  // The latest status and context, for the 401 handler (which outlives renders).
  const live = useRef<{ status: Status; ctx: WebContext | null }>({ status: 'loading', ctx: null });
  live.current = { status, ctx };

  /** Ask the identity provider to sign the user straight back in, without a page. */
  const startSilent = useCallback(async (providerId: string): Promise<string> => {
    const { url } = await post<{ url: string }>('/web/sso/start', {
      providerId,
      redirectUri: window.location.origin + '/web/sso/callback',
      silent: true,
    });
    return url;
  }, []);

  const load = useCallback(() => {
    setStatus('loading');
    get<WebContext>('/web/context')
      .then(async (c) => {
        setCtx(c);
        setStatus('authenticated');
        // A user the identity provider signed in carries the provider's id as the
        // subject's issuer (the built-in and local subjects use 'local'): remember it,
        // so a session that ends can be re-established silently.
        if (!c.local && c.subject.issuer && c.subject.issuer !== 'local') rememberProvider(c.subject.issuer);
        // After a silent or interrupted sign-in, return to the page the user was on.
        if (restoreAfterSignIn()) return;
        // The Admin tab shows for any instance-level admin; the slim context
        // only flags the env super-admin, so probe a resolver-gated
        // instance-admin read to detect a delegated/SSO admin.
        if (c.isAdmin) {
          setAdminVisible(true);
        } else {
          try {
            setAdminVisible((await raw('/web/admin/roles')).ok);
          } catch {
            setAdminVisible(false);
          }
        }
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 401) {
          setStatus('anonymous');
          // Signed out at load (a long-gone session): try a silent sign-in once.
          void reSignIn(startSilent, false);
        } else {
          setError(e instanceof Error ? e.message : String(e));
          setStatus('error');
        }
      });
  }, [startSilent]);

  useEffect(load, [load]);

  // ANY request answered 401 while signed in means the session ended: flip to signed
  // out at once. An SSO user is signed straight back in silently (no loop: one attempt
  // per sign-in); a password user lands on the login screen, which returns here.
  useEffect(
    () =>
      onUnauthorized(() => {
        const { status: now, ctx: current } = live.current;
        if (now !== 'authenticated' || current?.local) return;
        live.current = { status: 'anonymous', ctx: null };
        setCtx(null);
        setAdminVisible(false);
        setStatus('anonymous');
        void reSignIn(startSilent, true);
      }),
    [startSilent],
  );

  return (
    <SessionContext.Provider value={{ status, ctx, adminVisible, error, reload: load }}>
      {children}
    </SessionContext.Provider>
  );
}

export function useSession(): SessionState {
  const s = useContext(SessionContext);
  if (!s) throw new Error('useSession must be used within a SessionProvider');
  return s;
}

import { useEffect, useState } from 'react';
import { get, post } from '../api';
import { ThemeCog } from '../ThemeControls';
import { clearSignInNotice, signInNotice } from '../signin';

interface LoginOptions {
  passwordLogin: boolean;
  providers: { id: string; displayName: string; available: boolean; unavailableReason?: string }[];
}

/** The dynamic sign-in screen: renders exactly the methods the server reports
 *  on the pre-auth GET /web/login-options (password login and/or one button per
 *  enabled SSO provider). Mirrors the previous client's behaviour. */
export function Login({ onSignedIn }: { onSignedIn: () => void }) {
  const [opts, setOpts] = useState<LoginOptions | null>(null);
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  // Why the screen is here: the session ended, or the provider could not sign the user in silently.
  const [notice] = useState<string | null>(signInNotice);

  useEffect(() => {
    get<LoginOptions>('/web/login-options')
      .then(setOpts)
      .catch(() => setOpts({ passwordLogin: false, providers: [] }));
  }, []);

  async function signInPassword() {
    setBusy(true);
    setErr('');
    try {
      await post('/web/login', { user, password });
      clearSignInNotice();
      onSignedIn();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Sign-in failed.');
      setBusy(false);
    }
  }

  async function signInSso(providerId: string) {
    setBusy(true);
    setErr('');
    clearSignInNotice();
    try {
      const { url } = await post<{ url: string }>('/web/sso/start', {
        providerId,
        redirectUri: window.location.origin + '/web/sso/callback',
      });
      window.location.href = url;
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Sign-in failed.');
      setBusy(false);
    }
  }

  const nothing = opts && !opts.passwordLogin && opts.providers.length === 0;

  return (
    <div className="login-wrap">
      <ThemeCog />
      <div className="syw-card login-card">
        <div className="brand">wairon</div>
        {notice && <p className="hint" role="status">{notice}</p>}
        {!opts && <p className="hint">Loading sign-in options…</p>}
        {nothing && <p className="hint">No sign-in method is configured on this instance.</p>}
        {opts?.passwordLogin && (
          <div className="stack">
            <input
              className="syw-input"
              placeholder="Admin username"
              value={user}
              onChange={(e) => setUser(e.target.value)}
            />
            <input
              className="syw-input"
              type="password"
              placeholder="Password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && signInPassword()}
            />
            <button className="syw-button syw-button--primary" disabled={busy} onClick={signInPassword}>
              Sign in
            </button>
          </div>
        )}
        {opts && opts.providers.length > 0 && (
          <div className="stack">
            {opts.passwordLogin && <div className="or">or</div>}
            {opts.providers.map((p) => (
              <div key={p.id} className="stack">
                <button
                  className="syw-button"
                  disabled={busy || !p.available}
                  data-tip={p.available ? undefined : p.unavailableReason}
                  onClick={() => signInSso(p.id)}
                >
                  Sign in with {p.displayName}
                </button>
                {!p.available && <p className="hint">{p.unavailableReason}</p>}
              </div>
            ))}
          </div>
        )}
        {err && <p className="err">{err}</p>}
      </div>
    </div>
  );
}

import { createSignal, onSettled, Show, type Component } from 'solid-js';
import {
  cancelOidcLoopback,
  completeOidcCallback,
  consumePendingCallbackUrl,
  getOidcSession,
  isAndroid,
  isTauri,
  openOidcUrl,
  startAndroidNotifications,
  startFortLogin,
  startOidcLogin,
} from '../lib/mobile';
import { builtInFortUrl, consumeSignedOut } from '../lib/app-variant';
import { voidOn } from '../lib/void-events';

interface SignInFormProps {
  fort: string;
  onComplete: () => void;
}

function defaultRedirect(): string {
  return isAndroid()
    ? 'workfort://auth/callback'
    : 'http://127.0.0.1:16199/auth/callback';
}

const SignInForm: Component<SignInFormProps> = (props) => {
  // The tester build signs in to one fort: no address field, no other methods.
  const builtInFort = builtInFortUrl();

  // Primary Fort URL discovery state (Tauri / mobile)
  const [fortUrl, setFortUrl] = createSignal('');
  const [httpFallback, setHttpFallback] = createSignal<{
    httpUrl: string;
    httpsUrl: string;
    reason: string;
  } | null>(null);

  // Manual OIDC + PKCE fallback state (Tauri / mobile)
  const [serverUrl, setServerUrl] = createSignal('');
  const [issuerUrl, setIssuerUrl] = createSignal('');
  const [clientId, setClientId] = createSignal('');
  const [redirectUri, setRedirectUri] = createSignal(defaultRedirect());
  const [awaitingCallback, setAwaitingCallback] = createSignal(false);
  const [manualCallbackUrl, setManualCallbackUrl] = createSignal('');

  // Legacy Passport email/password state
  const [email, setEmail] = createSignal('');
  const [password, setPassword] = createSignal('');

  const [error, setError] = createSignal('');
  const [loading, setLoading] = createSignal(false);

  async function finishOidcCallback(callbackUrl: string) {
    if (!callbackUrl.trim()) return;
    setError('');
    setLoading(true);
    try {
      const session = await completeOidcCallback(props.fort, callbackUrl.trim());
      if (isAndroid() && session.notification_url) {
        startAndroidNotifications(
          session.notification_url,
          session.session_token,
          session.fort_name,
        );
      }
      setAwaitingCallback(false);
      void cancelOidcLoopback();
      props.onComplete();
    } catch (err: any) {
      setError(typeof err === 'string' ? err : err?.message ?? 'OIDC sign-in failed');
    } finally {
      setLoading(false);
    }
  }

  onSettled(() => {
    if (!isTauri()) return;
    const signedOut = consumeSignedOut();
    let disposed = false;
    const onCallbackEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<string>).detail;
      if (detail) {
        void finishOidcCallback(detail);
      }
    };

    void (async () => {
      try {
        const existing = await getOidcSession(props.fort);
        if (existing && !disposed) {
          setFortUrl(existing.pylon_url || existing.server_url);
          setServerUrl(existing.server_url);
          setIssuerUrl(existing.issuer_url);
          setClientId(existing.client_id);
          setRedirectUri(existing.redirect_uri || defaultRedirect());
        }
      } catch {
        // Ignore initial load error; user can enter config cleanly.
      }
      if (disposed) return;

      const pending = consumePendingCallbackUrl();
      if (pending) {
        await finishOidcCallback(pending);
      }
      if (disposed) return;
      window.addEventListener('workfort:oidc-callback', onCallbackEvent);
      if (builtInFort && !pending && !signedOut) await submitFortLogin(builtInFort, false);
    })();

    return () => {
      disposed = true;
      window.removeEventListener('workfort:oidc-callback', onCallbackEvent);
      void cancelOidcLoopback();
    };
  });

  async function submitFortLogin(targetUrl: string, allowInsecureHttp: boolean) {
    setError('');
    setLoading(true);
    try {
      const res = await startFortLogin({
        fort: props.fort,
        fortUrl: targetUrl,
        redirectUri: redirectUri().trim() || defaultRedirect(),
        allowInsecureHttp,
      });
      if (res.status === 'http_fallback_required') {
        setHttpFallback({
          httpUrl: res.http_url,
          httpsUrl: res.https_url,
          reason: res.reason,
        });
        return;
      }
      setHttpFallback(null);
      setAwaitingCallback(true);
      openOidcUrl(res.auth_url);
    } catch (err: any) {
      setError(typeof err === 'string' ? err : err?.message ?? 'Failed to discover fort');
    } finally {
      setLoading(false);
    }
  }

  async function handleFortStart(e: Event) {
    e.preventDefault();
    setError('');
    setHttpFallback(null);

    if (!fortUrl().trim()) {
      setError('Fort address is required');
      return;
    }

    await submitFortLogin(fortUrl().trim(), false);
  }

  async function handleOidcStart(e: Event) {
    e.preventDefault();
    setError('');

    if (!serverUrl().trim() || !issuerUrl().trim() || !clientId().trim()) {
      setError('Server URL, OIDC issuer URL, and client ID are required');
      return;
    }

    setLoading(true);
    try {
      const { auth_url } = await startOidcLogin({
        fort: props.fort,
        server_url: serverUrl().trim(),
        issuer_url: issuerUrl().trim(),
        client_id: clientId().trim(),
        redirect_uri: redirectUri().trim() || defaultRedirect(),
      });
      setAwaitingCallback(true);
      openOidcUrl(auth_url);
    } catch (err: any) {
      setError(typeof err === 'string' ? err : err?.message ?? 'Failed to start OIDC login');
    } finally {
      setLoading(false);
    }
  }

  async function handlePasswordSubmit(e: Event) {
    e.preventDefault();
    setError('');

    if (!email() || !password()) {
      setError('Email and password are required');
      return;
    }

    setLoading(true);
    try {
      const res = await fetch(`/forts/${props.fort}/api/auth/v1/sign-in/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email(),
          password: password(),
        }),
      });

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setError(body.message ?? body.error ?? `Sign-in failed (${res.status})`);
        return;
      }

      props.onComplete();
    } catch (err: any) {
      setError(err.message ?? 'Network error');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div style="max-width: 26rem; margin: 3rem auto; padding: var(--void-space-lg);">
      <h1 style="font-size: var(--void-text-lg); font-weight: var(--void-weight-semibold); margin-bottom: var(--void-space-md); color: var(--void-color-text);">
        Sign In
      </h1>

      <Show when={error()}>
        <void-banner color="error" style="margin-bottom: var(--void-space-md);">
          <void-banner-description>{error()}</void-banner-description>
        </void-banner>
      </Show>

      <Show
        when={isTauri()}
        fallback={
          <form onSubmit={handlePasswordSubmit} style="display: flex; flex-direction: column; gap: var(--void-space-md);">
            <void-field label="Email" required>
              <void-input
                type="email"
                name="email"
                autocomplete="email"
                required
                prop:value={email()}
                ref={voidOn('void-input', 'void-input', (e) => setEmail(e.detail.value))}
              />
            </void-field>
            <void-field label="Password" required>
              <void-input
                type="password"
                name="password"
                autocomplete="current-password"
                required
                prop:value={password()}
                ref={voidOn('void-input', 'void-input', (e) => setPassword(e.detail.value))}
              />
            </void-field>
            <void-button variant="filled" type="submit" prop:disabled={loading()} style="margin-top: var(--void-space-sm);">
              {loading() ? 'Signing in...' : 'Sign In'}
            </void-button>
          </form>
        }
      >
        <Show
          when={!builtInFort}
          fallback={
            <void-button
              variant="filled"
              prop:disabled={loading()}
              ref={voidOn('void-button', 'void-click', () => void submitFortLogin(builtInFort!, false))}
            >
              {loading() ? 'Connecting...' : 'Sign In'}
            </void-button>
          }
        >
          <form onSubmit={handleFortStart} style="display: flex; flex-direction: column; gap: var(--void-space-md);">
            <void-field label="Fort Address" helper="Enter a hostname or URL. HTTPS is tried first automatically." required>
              <void-input
                type="text"
                inputmode="url"
                autocapitalize="none"
                autocomplete="url"
                spellcheck="false"
                name="fort_url"
                placeholder="fort.example.com"
                required
                prop:value={fortUrl()}
                ref={voidOn('void-input', 'void-input', (e) => {
                  setFortUrl(e.detail.value);
                  setHttpFallback(null);
                })}
              />
            </void-field>
            <void-button variant="filled" type="submit" prop:disabled={loading()} style="margin-top: var(--void-space-sm);">
              {loading() ? 'Connecting...' : 'Sign In'}
            </void-button>
          </form>
        </Show>

        <Show when={httpFallback()}>
          {(fb) => (
            <void-banner color="warning" style="margin-top: var(--void-space-md);">
              <void-banner-title>Unencrypted HTTP connection</void-banner-title>
              <void-banner-description>
                {`Could not connect securely over HTTPS (${fb().httpsUrl}). ${fb().httpUrl} responded over plain HTTP, which does not encrypt credentials or traffic.`}
              </void-banner-description>
              <void-banner-actions>
                <void-button
                  size="sm"
                  variant="outline"
                  prop:disabled={loading()}
                  ref={voidOn('void-button', 'void-click', () => void submitFortLogin(fb().httpUrl, true))}
                >
                  Continue over HTTP
                </void-button>
                <void-button
                  size="sm"
                  variant="ghost"
                  prop:disabled={loading()}
                  ref={voidOn('void-button', 'void-click', () => setHttpFallback(null))}
                >
                  Cancel
                </void-button>
              </void-banner-actions>
            </void-banner>
          )}
        </Show>

        <Show when={awaitingCallback()}>
          <div style="margin-top: var(--void-space-lg); display: flex; flex-direction: column; gap: var(--void-space-sm);">
            <void-banner color="info">
              <void-banner-description>
                Complete sign-in in your browser. WorkFort picks up the redirect automatically; if it does not, paste the callback URL from the browser's address bar below.
              </void-banner-description>
            </void-banner>
            <void-field label="Callback URL">
              <void-input
                type="text"
                name="callback_url"
                placeholder={`${defaultRedirect()}?code=...&state=...`}
                prop:value={manualCallbackUrl()}
                ref={voidOn('void-input', 'void-input', (e) => setManualCallbackUrl(e.detail.value))}
              />
            </void-field>
            <void-button
              variant="outline"
              prop:disabled={loading() || !manualCallbackUrl().trim()}
              ref={voidOn('void-button', 'void-click', () => void finishOidcCallback(manualCallbackUrl()))}
            >
              Complete OIDC Sign-In
            </void-button>
          </div>
        </Show>

        <Show when={!builtInFort}>
          <div style="margin-top: var(--void-space-xl);">
            <void-accordion>
              <void-accordion-item>
                <void-accordion-trigger>Direct server / manual OIDC config</void-accordion-trigger>
                <void-accordion-content>
                  <form onSubmit={handleOidcStart} style="display: flex; flex-direction: column; gap: var(--void-space-md); padding-top: var(--void-space-sm);">
                    <void-field label="Sharkfin Server URL" required>
                      <void-input
                        type="url"
                        name="server_url"
                        placeholder="https://chat.example.com"
                        required
                        prop:value={serverUrl()}
                        ref={voidOn('void-input', 'void-input', (e) => setServerUrl(e.detail.value))}
                      />
                    </void-field>
                    <void-field label="OIDC Issuer URL" required>
                      <void-input
                        type="url"
                        name="issuer_url"
                        placeholder="https://id.example.com"
                        required
                        prop:value={issuerUrl()}
                        ref={voidOn('void-input', 'void-input', (e) => setIssuerUrl(e.detail.value))}
                      />
                    </void-field>
                    <void-field label="OIDC Public Client ID" required>
                      <void-input
                        type="text"
                        name="client_id"
                        placeholder="your-public-client-id"
                        required
                        prop:value={clientId()}
                        ref={voidOn('void-input', 'void-input', (e) => setClientId(e.detail.value))}
                      />
                    </void-field>
                    <void-field label="Redirect URI" required>
                      <void-input
                        type="text"
                        name="redirect_uri"
                        required
                        prop:value={redirectUri()}
                        ref={voidOn('void-input', 'void-input', (e) => setRedirectUri(e.detail.value))}
                      />
                    </void-field>
                    <void-button variant="outline" type="submit" prop:disabled={loading()}>
                      {loading() ? 'Connecting...' : 'Sign in with Manual OIDC'}
                    </void-button>
                  </form>
                </void-accordion-content>
              </void-accordion-item>
              <void-accordion-item>
                <void-accordion-trigger>Legacy password sign-in</void-accordion-trigger>
                <void-accordion-content>
                  <form onSubmit={handlePasswordSubmit} style="display: flex; flex-direction: column; gap: var(--void-space-md); padding-top: var(--void-space-sm);">
                    <void-field label="Email" required>
                      <void-input
                        type="email"
                        name="legacy_email"
                        autocomplete="email"
                        required
                        prop:value={email()}
                        ref={voidOn('void-input', 'void-input', (e) => setEmail(e.detail.value))}
                      />
                    </void-field>
                    <void-field label="Password" required>
                      <void-input
                        type="password"
                        name="legacy_password"
                        autocomplete="current-password"
                        required
                        prop:value={password()}
                        ref={voidOn('void-input', 'void-input', (e) => setPassword(e.detail.value))}
                      />
                    </void-field>
                    <void-button variant="outline" type="submit" prop:disabled={loading()}>
                      {loading() ? 'Signing in...' : 'Sign In with Password'}
                    </void-button>
                  </form>
                </void-accordion-content>
              </void-accordion-item>
            </void-accordion>
          </div>
        </Show>
      </Show>
    </div>
  );
};

export default SignInForm;

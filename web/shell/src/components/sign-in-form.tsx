import { createSignal, onSettled, Show, type Component } from 'solid-js';
import {
  cancelOidcLoopback,
  completeOidcCallback,
  consumePendingCallbackUrl,
  getOidcSession,
  hostHas,
  isAndroid,
  isAndroidApp,
  isNativeApp,
  NATIVE_SIGN_IN_EVENT,
  type NativeSignIn,
  openOidcUrl,
  startAndroidNotifications,
  startFortLogin,
  startOidcLogin,
} from '../lib/mobile';
import { fetchSignInMethods, startBrowserSignIn, takeSignInProblem, type SignInMethods } from '../lib/browser-sign-in';
import { forts, leave, loadForts } from '../lib/forts';
import { UNENCRYPTED_TEXT, UNENCRYPTED_TITLE, fortUnencrypted, isUnencrypted } from '../lib/unencrypted-fort';
import { voidOn } from '../lib/void-events';

interface SignInFormProps {
  fort: string;
  onComplete: () => void;
}

function defaultRedirect(): string {
  return isAndroidApp()
    ? 'workfort://auth/callback'
    : 'http://127.0.0.1:16199/auth/callback';
}

const SignInForm: Component<SignInFormProps> = (props) => {
  // Primary Fort URL discovery state (apps)
  const [fortUrl, setFortUrl] = createSignal('');
  const [httpFallback, setHttpFallback] = createSignal<{
    httpUrl: string;
    httpsUrl: string;
    reason: string;
  } | null>(null);

  // Manual OIDC + PKCE fallback state (apps)
  const [serverUrl, setServerUrl] = createSignal('');
  const [issuerUrl, setIssuerUrl] = createSignal('');
  const [clientId, setClientId] = createSignal('');
  const [redirectUri, setRedirectUri] = createSignal(defaultRedirect());
  const [awaitingCallback, setAwaitingCallback] = createSignal(false);
  const [manualCallbackUrl, setManualCallbackUrl] = createSignal('');
  /** Looking up the fort, before the browser opens. */
  const [starting, setStarting] = createSignal(false);
  /** The sign-in page of the attempt that waits for its callback. */
  const [authUrl, setAuthUrl] = createSignal('');
  const [copyNote, setCopyNote] = createSignal('');
  /** The newest attempt: answers to an older or cancelled one are dropped. */
  let attempt = 0;

  // Legacy Passport email/password state
  const [email, setEmail] = createSignal('');
  const [password, setPassword] = createSignal('');

  // Browser: what this fort offers. null while asking, 'unknown' when it didn't answer.
  const [methods, setMethods] = createSignal<SignInMethods | 'unknown' | null>(null);

  /** Browser: the provider's page on plain HTTP that waits for the user's word, or "". */
  const [httpProvider, setHttpProvider] = createSignal('');

  const [error, setError] = createSignal(isNativeApp() ? '' : takeSignInProblem());
  const [loading, setLoading] = createSignal(false);

  function errorText(err: any, fallback: string): string {
    return typeof err === 'string' ? err : err?.message ?? fallback;
  }

  /** Runs one attempt: `lookup` returns the sign-in page, or null to stop there. */
  async function startAttempt(lookup: () => Promise<string | null>, failure: string) {
    const current = ++attempt;
    setError('');
    setAwaitingCallback(false);
    setStarting(true);
    setLoading(true);
    try {
      const url = await lookup();
      if (current !== attempt || !url) return;
      setAuthUrl(url);
      setManualCallbackUrl('');
      setCopyNote('');
      setAwaitingCallback(true);
      void openBrowser(url);
    } catch (err: any) {
      if (current === attempt) setError(errorText(err, failure));
    } finally {
      if (current === attempt) {
        setStarting(false);
        setLoading(false);
      }
    }
  }

  async function openBrowser(url: string) {
    const current = attempt;
    setError('');
    try {
      await openOidcUrl(url);
    } catch (err: any) {
      if (current !== attempt) return;
      setError(
        `Could not open your browser (${errorText(err, 'unknown error')}). Try again, or copy the sign-in link and open it yourself.`,
      );
    }
  }

  async function copySignInLink() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(authUrl());
      setCopyNote('Copied');
    } catch {
      setCopyNote("Couldn't copy");
    }
  }

  function cancelSignIn() {
    attempt += 1;
    void cancelOidcLoopback();
    setError('');
    setStarting(false);
    setLoading(false);
    setAwaitingCallback(false);
    setAuthUrl('');
    setManualCallbackUrl('');
  }

  async function finishOidcCallback(callbackUrl: string) {
    if (!callbackUrl.trim()) return;
    // The browser came back: a lookup that is still running has lost.
    attempt += 1;
    setStarting(false);
    setError('');
    setLoading(true);
    try {
      const session = await completeOidcCallback(props.fort, callbackUrl.trim());
      if (!session) { // The user kept the other account's messages.
        setAwaitingCallback(false);
        void cancelOidcLoopback();
        return;
      }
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

  const offers = (method: keyof SignInMethods) => {
    const m = methods();
    return m !== null && m !== 'unknown' && m[method];
  };

  async function loadMethods() {
    setMethods(null);
    setMethods(await fetchSignInMethods(props.fort).catch(() => 'unknown' as const));
  }

  async function handleBrowserSignIn() {
    setError('');
    setHttpProvider('');
    setLoading(true);
    try {
      const url = await startBrowserSignIn(props.fort);
      // A page that is on plain HTTP itself already says so.
      if (!fortUnencrypted(undefined) && isUnencrypted(url)) {
        setHttpProvider(url);
        setLoading(false);
        return;
      }
      leave.to(url);
      // Stays busy: the page is about to go.
    } catch {
      setLoading(false);
      setError("Couldn't open your Fort's sign-in page. Try again.");
    }
  }

  function continueOverHttp(url: string) {
    setHttpProvider('');
    setLoading(true);
    leave.to(url);
  }

  onSettled(() => {
    if (!isNativeApp()) {
      void loadMethods();
      // Back from the provider's page: the browser may show this one as it was left.
      const onShow = (ev: PageTransitionEvent) => {
        if (ev.persisted) setLoading(false);
      };
      window.addEventListener('pageshow', onShow);
      return () => window.removeEventListener('pageshow', onShow);
    }
    let disposed = false;
    const onCallbackEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<string>).detail;
      if (detail) {
        void finishOidcCallback(detail);
      }
    };
    // A loopback host takes the callback itself and says how the sign-in ended.
    const onNativeSignIn = (ev: Event) => {
      const detail = (ev as CustomEvent<NativeSignIn | undefined>).detail;
      if (detail?.fort !== props.fort || detail.waiting) return;
      attempt += 1;
      setStarting(false);
      setLoading(false);
      if (detail.error) return void setError(detail.error);
      setAwaitingCallback(false);
      if (!detail.cancelled) props.onComplete();
    };
    window.addEventListener(NATIVE_SIGN_IN_EVENT, onNativeSignIn);

    void (async () => {
      try {
        const existing = await getOidcSession(props.fort);
        if (existing && !disposed) {
          setFortUrl(existing.pylon_url || existing.server_url);
          setServerUrl(existing.server_url);
          setIssuerUrl(existing.issuer_url);
          setClientId(existing.client_id);
          setRedirectUri(existing.redirect_uri || defaultRedirect());
        } else if (!disposed && isNativeApp()) {
          // The address that the fort was added with.
          const list = await loadForts().catch(() => forts());
          const known = list.find((f) => f.name === props.fort)?.pylon;
          if (known && !disposed && !fortUrl()) setFortUrl(known);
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
    })();

    return () => {
      disposed = true;
      attempt += 1;
      window.removeEventListener('workfort:oidc-callback', onCallbackEvent);
      window.removeEventListener(NATIVE_SIGN_IN_EVENT, onNativeSignIn);
      void cancelOidcLoopback();
    };
  });

  async function submitFortLogin(targetUrl: string, allowInsecureHttp: boolean) {
    await startAttempt(async () => {
      const mine = attempt;
      const res = await startFortLogin({
        fort: props.fort,
        fortUrl: targetUrl,
        redirectUri: redirectUri().trim() || defaultRedirect(),
        allowInsecureHttp,
      });
      if (mine !== attempt) return null;
      if (res.status === 'http_fallback_required') {
        setHttpFallback({
          httpUrl: res.http_url,
          httpsUrl: res.https_url,
          reason: res.reason,
        });
        return null;
      }
      setHttpFallback(null);
      return res.auth_url;
    }, 'Failed to discover fort');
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

    await startAttempt(async () => {
      const { auth_url } = await startOidcLogin({
        fort: props.fort,
        server_url: serverUrl().trim(),
        issuer_url: issuerUrl().trim(),
        client_id: clientId().trim(),
        redirect_uri: redirectUri().trim() || defaultRedirect(),
      });
      return auth_url;
    }, 'Failed to start OIDC login');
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

  const passwordForm = (variant: 'filled' | 'outline') => (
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
      <void-button variant={variant} type="submit" prop:disabled={loading()} style="margin-top: var(--void-space-sm);">
        {loading() ? 'Signing in...' : 'Sign In'}
      </void-button>
    </form>
  );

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
        when={isNativeApp()}
        fallback={
          <>
            <Show when={fortUnencrypted(undefined)}>
              <void-banner color="warning" data-unencrypted style="margin-bottom: var(--void-space-md);">
                <void-banner-title>{UNENCRYPTED_TITLE}</void-banner-title>
                <void-banner-description>{UNENCRYPTED_TEXT}</void-banner-description>
              </void-banner>
            </Show>
            <Show when={methods() === null}>
              <p role="status" style="color: var(--void-color-text-secondary);">Loading…</p>
            </Show>
            <Show when={methods() === 'unknown'}>
              <div style="display: flex; flex-direction: column; align-items: flex-start; gap: var(--void-space-md);">
                <p role="status">Can't reach this Fort's sign-in.</p>
                <void-button
                  variant="outline"
                  data-action="retry-methods"
                  ref={voidOn('void-button', 'void-click', () => void loadMethods())}
                >
                  Try again
                </void-button>
              </div>
            </Show>
            <Show when={offers('oidc')}>
              <div style="display: flex; flex-direction: column; gap: var(--void-space-sm);">
                <void-button
                  variant="filled"
                  data-action="browser-sign-in"
                  prop:disabled={loading()}
                  ref={voidOn('void-button', 'void-click', () => void handleBrowserSignIn())}
                >
                  {loading() ? 'Signing in...' : 'Sign In'}
                </void-button>
                <p style="margin: 0; font-size: var(--void-text-sm); color: var(--void-color-text-secondary);">
                  You continue on your Fort's sign-in page, with a passkey or any other method it offers.
                </p>
                <Show when={httpProvider()}>
                  {(url) => (
                    <void-banner
                      color="warning"
                      data-http-provider
                      style="margin-top: var(--void-space-sm); flex-direction: column; align-items: flex-start;"
                    >
                      <void-banner-title>Unencrypted sign-in page</void-banner-title>
                      <void-banner-description>
                        {`Your Fort's sign-in page (${new URL(url()).origin}) uses HTTP without encryption.`}
                      </void-banner-description>
                      <void-banner-actions style="margin-inline-start: 0;">
                        <void-button
                          size="sm"
                          variant="outline"
                          ref={voidOn('void-button', 'void-click', () => continueOverHttp(url()))}
                        >
                          Continue over HTTP
                        </void-button>
                        <void-button
                          size="sm"
                          variant="ghost"
                          ref={voidOn('void-button', 'void-click', () => setHttpProvider(''))}
                        >
                          Cancel
                        </void-button>
                      </void-banner-actions>
                    </void-banner>
                  )}
                </Show>
              </div>
            </Show>
            <Show when={offers('oidc') && offers('password')}>
              <void-accordion style="display: block; margin-top: var(--void-space-lg);">
                <void-accordion-item>
                  <void-accordion-trigger>Sign in with email and password</void-accordion-trigger>
                  <void-accordion-content>
                    <div style="padding-top: var(--void-space-sm);">{passwordForm('outline')}</div>
                  </void-accordion-content>
                </void-accordion-item>
              </void-accordion>
            </Show>
            <Show when={!offers('oidc') && offers('password')}>{passwordForm('filled')}</Show>
            <Show when={methods() !== null && methods() !== 'unknown' && !offers('oidc') && !offers('password')}>
              <p role="status">This Fort has no sign-in set up for browsers. Ask its administrator.</p>
            </Show>
          </>
        }
      >
        <form onSubmit={handleFortStart} style="display: flex; flex-direction: column; gap: var(--void-space-md);">
          <void-field label="Fort Address" required>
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
            <void-field-helper>Enter a hostname or URL. HTTPS is tried first automatically.</void-field-helper>
          </void-field>
          <void-button variant="filled" type="submit" prop:disabled={loading()} style="margin-top: var(--void-space-sm);">
            {loading() ? 'Connecting...' : 'Sign In'}
          </void-button>
        </form>

        <Show when={httpFallback()}>
          {(fb) => (
            <void-banner color="warning" style="margin-top: var(--void-space-md);">
              <void-banner-title>Unencrypted HTTP connection</void-banner-title>
              <void-banner-description>
                {fb().httpUrl.startsWith('https:') ? fb().reason : `Could not connect securely over HTTPS (${fb().httpsUrl}). ${fb().httpUrl} responded over plain HTTP, which does not encrypt credentials or traffic.`}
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

        <Show when={starting()}>
          <void-button
            variant="ghost"
            data-action="cancel-sign-in"
            style="margin-top: var(--void-space-sm); width: 100%;"
            ref={voidOn('void-button', 'void-click', cancelSignIn)}
          >
            Cancel
          </void-button>
        </Show>

        <Show when={awaitingCallback()}>
          <div style="margin-top: var(--void-space-lg); display: flex; flex-direction: column; gap: var(--void-space-sm);">
            <void-banner color="info">
              <void-banner-description>
                Complete sign-in in your browser. WorkFort picks up the redirect automatically; if it does not, paste the callback URL from the browser's address bar below.
              </void-banner-description>
            </void-banner>
            <div style="display: flex; flex-wrap: wrap; align-items: center; gap: var(--void-space-sm);">
              <void-button
                size="sm"
                variant="outline"
                data-action="reopen-browser"
                prop:disabled={loading()}
                ref={voidOn('void-button', 'void-click', () => void openBrowser(authUrl()))}
              >
                Open browser again
              </void-button>
              <void-button
                size="sm"
                variant="outline"
                data-action="copy-sign-in-link"
                ref={voidOn('void-button', 'void-click', () => void copySignInLink())}
              >
                Copy sign-in link
              </void-button>
              <void-button
                size="sm"
                variant="ghost"
                data-action="cancel-sign-in"
                prop:disabled={loading()}
                ref={voidOn('void-button', 'void-click', cancelSignIn)}
              >
                Cancel
              </void-button>
              <span role="status" style="font-size: var(--void-text-sm); color: var(--void-color-text-secondary);">
                {copyNote()}
              </span>
            </div>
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

        <Show when={hostHas('start_oidc_login')}>
          <div style="margin-top: var(--void-space-xl);">
            <void-accordion>
              <void-accordion-item>
                <void-accordion-trigger>Direct server / manual OIDC config</void-accordion-trigger>
                <void-accordion-content>
                  <form onSubmit={handleOidcStart} style="display: flex; flex-direction: column; gap: var(--void-space-md); padding-top: var(--void-space-sm);">
                    <void-field label="Server URL" required>
                      <void-input
                        type="url"
                        name="server_url"
                        placeholder="https://fort.example.com"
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

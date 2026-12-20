/**
 * Signs the local user in to Local WorkFort. Pylon logs that user in without a
 * prompt (`docs/local-mode-design.md`, Auth), so this opens the system browser
 * for a moment and waits for the loopback callback.
 */
import {
  checkOidcSession,
  completeOidcCallback,
  consumePendingCallbackUrl,
  getOidcSession,
  openOidcUrl,
  startOidcLogin,
} from '../mobile';
import { LOCAL_FORT } from '../local-onboarding';

const CALLBACK_TIMEOUT_MS = 120_000;

function waitForCallback(timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const pending = consumePendingCallbackUrl();
    if (pending) return resolve(pending);
    const timer = setTimeout(() => {
      window.removeEventListener('workfort:oidc-callback', onCallback);
      reject(new Error('The sign-in did not finish. Try again.'));
    }, timeoutMs);
    function onCallback(ev: Event) {
      const url = (ev as CustomEvent<string>).detail;
      if (!url) return;
      clearTimeout(timer);
      window.removeEventListener('workfort:oidc-callback', onCallback);
      resolve(url);
    }
    window.addEventListener('workfort:oidc-callback', onCallback);
  });
}

export async function ensureLocalSession(timeoutMs = CALLBACK_TIMEOUT_MS): Promise<void> {
  const current = await checkOidcSession(LOCAL_FORT);
  if (current.authenticated) return;
  const saved = await getOidcSession(LOCAL_FORT);
  if (!saved) throw new Error('Local WorkFort has no sign-in settings yet.');
  const { auth_url } = await startOidcLogin({
    fort: LOCAL_FORT,
    server_url: saved.server_url,
    issuer_url: saved.issuer_url,
    client_id: saved.client_id,
    redirect_uri: saved.redirect_uri,
  });
  // Listen before the browser opens, so a quick callback is not missed.
  const callback = waitForCallback(timeoutMs);
  openOidcUrl(auth_url);
  await completeOidcCallback(LOCAL_FORT, await callback);
}

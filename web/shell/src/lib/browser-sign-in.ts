// SPDX-License-Identifier: Apache-2.0
/**
 * Signing in with OpenID Connect in a browser. scope-server does all of it and keeps
 * the tokens; the page only learns where to go and whether it worked.
 */

export interface SignInMethods {
  /** The fort's identity provider: passkeys and whatever else it offers. */
  oidc: boolean;
  /** Email and password at the fort's own sign-in service. */
  password: boolean;
}

const ERROR_PARAM = 'sign_in_error';

const PROBLEMS: Record<string, string> = {
  expired: 'This sign-in has expired or was started somewhere else. Try again.',
  declined: 'You were not signed in. Try again, or use another sign-in method.',
  failed: "Your Fort didn't accept the sign-in. Try again. If that keeps happening, ask your Fort's administrator.",
};

/** The page's address without the server's note about a failed sign-in. */
export function returnPath(location: Pick<Location, 'pathname' | 'search' | 'hash'>): string {
  const query = new URLSearchParams(location.search);
  if (!query.has(ERROR_PARAM)) return location.pathname + location.search + location.hash;
  query.delete(ERROR_PARAM);
  const rest = query.toString();
  return location.pathname + (rest ? `?${rest}` : '') + location.hash;
}

/** Reads that note and takes it out of the address, so that a reload doesn't repeat it. */
export function readProblem(): string {
  const code = new URLSearchParams(window.location.search).get(ERROR_PARAM);
  if (code === null) return '';
  window.history.replaceState(window.history.state, '', returnPath(window.location));
  return Object.hasOwn(PROBLEMS, code) ? PROBLEMS[code] : PROBLEMS.failed;
}

// Read when the page loads: the router may send "/" on to a fort before the form shows.
let problem = readProblem();

/** Why the sign-in that led to this page failed, once, or "". */
export function takeSignInProblem(): string {
  const text = problem;
  problem = '';
  return text;
}

const base = (fort: string) => `/forts/${encodeURIComponent(fort)}/api`;

export async function fetchSignInMethods(fort: string): Promise<SignInMethods> {
  const res = await fetch(`${base(fort)}/sign-in`);
  if (!res.ok) throw new Error(`sign-in methods: ${res.status}`);
  const body = await res.json();
  return { oidc: body?.oidc === true, password: body?.password === true };
}

/** Prepares a sign-in and returns the provider's page to go to. */
export async function startBrowserSignIn(fort: string): Promise<string> {
  const res = await fetch(`${base(fort)}/sign-in/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ return_to: returnPath(window.location) }),
  });
  if (!res.ok) throw new Error(`sign-in start: ${res.status}`);
  const url = new URL((await res.json()).auth_url);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('sign-in start: bad address');
  return url.href;
}

/** Ends the browser's session. */
export async function browserSignOut(fort: string): Promise<void> {
  await fetch(`${base(fort)}/sign-out`, { method: 'POST' }).catch(() => {});
}

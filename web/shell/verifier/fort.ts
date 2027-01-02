// SPDX-License-Identifier: Apache-2.0
/**
 * The synthetic fort. It answers every request of the page from memory, so nothing
 * leaves the browser: the shell's files, the app's files, the shell's own backend with
 * no user data, and the app's API from the fixtures that it declares.
 */
import type { BrowserContext, Route } from '@playwright/test';
import type { FileSet } from './digest.ts';
import type { Fixture } from './journeys.ts';

export const ORIGIN = 'https://scope-verifier.invalid';
export const FORT = 'verify';
export const HOME = { name: 'verifier-home', label: 'Verifier home', route: '/verifier-home' };

/** As the desktop app serves the shell (go/scope/internal/loopback/loopback.go; report.test.ts compares them). */
export const CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; media-src 'self' https: blob:; " +
  "font-src 'self' data:; connect-src 'self' https:; frame-src 'self'; frame-ancestors 'none'; " +
  "object-src 'none'; base-uri 'none'; form-action 'self'";

export interface AppInfo {
  name: string;
  label: string;
  route: string;
}

export interface Subject {
  app: AppInfo;
  /** The files that the app serves below `/ui/`. */
  files: FileSet;
  fixtures: Fixture[];
}

const TYPES: Record<string, string> = {
  css: 'text/css',
  gif: 'image/gif',
  html: 'text/html; charset=utf-8',
  ico: 'image/x-icon',
  jpg: 'image/jpeg',
  js: 'text/javascript',
  json: 'application/json',
  mjs: 'text/javascript',
  mp3: 'audio/mpeg',
  png: 'image/png',
  svg: 'image/svg+xml',
  txt: 'text/plain; charset=utf-8',
  wasm: 'application/wasm',
  wav: 'audio/wav',
  webp: 'image/webp',
  woff2: 'font/woff2',
};
const typeOf = (path: string) => TYPES[path.slice(path.lastIndexOf('.') + 1)] ?? 'application/octet-stream';

/** The app beside the tested one, to come from and go to. It has no style or script of its own. */
const HOME_ENTRY = `
const manifest = ${JSON.stringify({ ...HOME, display: 'nav' })};
const mount = (el) => {
  const p = document.createElement('p');
  p.dataset.verifierHome = '';
  p.textContent = 'Verifier home';
  el.append(p);
};
const unmount = (el) => el.replaceChildren();
export const init = async () => {};
export const get = async () => () => ({ manifest, mount, unmount });
`;

/** What the page asked for during one try. */
export class Traffic {
  /** Files of the shell and of the app that were served, by path. */
  readonly shellFiles = new Set<string>();
  readonly appFiles = new Set<string>();
  /** Files below the app's `/ui/` that it doesn't have. */
  readonly missingFiles = new Set<string>();
  /** Requests that no fixture answers: what the app does with a real answer isn't known. */
  readonly unanswered = new Set<string>();
  readonly answered = new Set<string>();
}

/** `settings`: what the user has saved at the start. The shell reads and changes them. */
export async function serveFort(context: BrowserContext, shell: FileSet, subject: Subject, traffic: Traffic, settings: Record<string, string> = {}): Promise<void> {
  const { app } = subject;
  const api = `/forts/${FORT}/api`;
  const entry = ({ name, label, route }: AppInfo) => ({
    name, label, route, connected: true, ui: true, version: '1', display: 'nav', from_pylon: true, fort_wide: true,
  });
  const backend: Record<string, unknown> = {
    '/api/forts': [{ name: FORT, local: false }],
    '/api/notifications': { notifications: [], unread: 0, critical: [] },
    [`${api}/services`]: { fort: FORT, services: [entry(HOME), entry(app)], conflicts: [] },
    [`${api}/session`]: { authenticated: true, role: 'user' },
    [`${api}/config`]: { fort: FORT },
  };
  const saved = new Map(Object.entries(settings));
  const preferences = (route: Route) => {
    if (route.request().method() !== 'PATCH') return route.fulfill({ json: { preferences: Object.fromEntries(saved) } });
    for (const [key, value] of Object.entries(route.request().postDataJSON().changes as Record<string, string | null>)) {
      if (value === null) saved.delete(key);
      else saved.set(key, value);
    }
    return route.fulfill({ status: 200 });
  };
  const file = (route: Route, body: Buffer | string, contentType: string) =>
    route.fulfill({ body, contentType, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });

  const answer = async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    const base = `${api}/${app.name}`;
    const own = url.origin === ORIGIN && (url.pathname === base || url.pathname.startsWith(`${base}/`));

    if (own && url.pathname.startsWith(`${base}/ui/`)) {
      const path = decodeURIComponent(url.pathname.slice(`${base}/ui/`.length));
      const body = subject.files.get(path);
      if (!body) {
        traffic.missingFiles.add(path);
        return route.fulfill({ status: 404, body: 'not found' });
      }
      traffic.appFiles.add(url.pathname);
      return file(route, body, typeOf(path));
    }
    if (url.origin === ORIGIN && !own) {
      if (url.pathname === `${api}/${HOME.name}/ui/remoteEntry.js`) return file(route, HOME_ENTRY, TYPES.js!);
      if (url.pathname === '/api/shell-preferences') return preferences(route);
      if (url.pathname in backend && request.method() === 'GET') return route.fulfill({ json: backend[url.pathname] });
      if (url.pathname === `${api}/theme`) return route.fulfill({ status: 204 });
      const path = decodeURIComponent(url.pathname.slice(1));
      const body = shell.get(path);
      if (body && path !== 'index.html') {
        traffic.shellFiles.add(url.pathname);
        return file(route, body, typeOf(path));
      }
      if (request.isNavigationRequest()) {
        return route.fulfill({
          body: shell.get('index.html')!,
          contentType: TYPES.html!,
          headers: { 'cache-control': 'no-store', 'content-security-policy': CSP, 'referrer-policy': 'same-origin' },
        });
      }
    }
    const path = own ? url.pathname.slice(base.length) || '/' : url.origin === ORIGIN ? undefined : url.origin + url.pathname;
    const fixture = subject.fixtures.find(
      (f) => f.method === request.method() && path !== undefined && (f.path === path + url.search || f.path === path),
    );
    const name = `${request.method()} ${path ?? url.pathname}`.slice(0, 300);
    if (!fixture) {
      traffic.unanswered.add(name);
      return url.origin === ORIGIN ? route.fulfill({ status: 404, json: { error: 'no fixture' } }) : route.abort('internetdisconnected');
    }
    traffic.answered.add(name);
    return route.fulfill({
      status: fixture.status,
      body: fixture.body,
      contentType: fixture.contentType,
      headers: { 'access-control-allow-origin': ORIGIN },
    });
  };
  // A request that is still open when the page closes has nobody to answer any more.
  await context.route('**', (route) => answer(route).catch(() => undefined));
  await context.routeWebSocket(/.*/, (ws) => {
    const url = new URL(ws.url());
    if (url.host === new URL(ORIGIN).host && url.pathname === '/ws/shell') return;
    traffic.unanswered.add(`WebSocket ${url.pathname}`.slice(0, 300));
  });
}

/**
 * Opening a hosted app (for Arcade: a game) or a project's service on its own
 * address, outside Scope.
 *
 * Scope asks the fort's Pylon for a launch URL (`workfort.pylon.v1`,
 * `app_access.proto`). The URL carries a single-use ticket in its fragment:
 * never log it, store it or put it in an error.
 */
import { create } from '@bufbuild/protobuf';
import {
  AppAccessErrorSchema,
  CreateAppLaunchRequestSchema,
  CreateAppLaunchResponseSchema,
  fromWireJson,
  toWireJson,
  type CreateAppLaunchResponse,
} from '@workfort/proto';
import { AppLaunchError } from './app-launch-error';
import { openGameUrl, opensLocally, readyBrowser, type LocalBrowserReady, type LocalPlay } from './local-games';
import { isNativeApp, openInSystemBrowser } from './mobile';
import { stripNulls } from './wire';

export { AppLaunchError };

const LAUNCH_TIMEOUT_MS = 30_000;

/** One build of a hosted app. */
export interface AppBuild {
  projectId: string;
  appId: string;
  digest: string;
}

/** A hosted service, by the Pylon route that opens it. */
interface ServiceRoute {
  routeId: string;
}

const LABEL = '[a-z0-9](?:[a-z0-9-]*[a-z0-9])?';
const HOST_LABEL = new RegExp(`^${LABEL}$`);
const APP_DOMAIN = new RegExp(`^${LABEL}(?:\\.${LABEL})+$`);

/**
 * The address to open, or null when Scope must not open it. The host has to be
 * exactly one label under `appDomain`, on https. Plain http is only for Local
 * WorkFort: under `localhost`, on `localPort`, the port Scope chose for it.
 */
export function checkedLaunchUrl(raw: string, appDomain: string, localPort?: number): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  // The ticket is the fragment.
  if (url.username || url.password || url.hash.length < 2) return null;
  if (!url.hostname.endsWith(`.${appDomain}`)) return null;
  if (!HOST_LABEL.test(url.hostname.slice(0, -appDomain.length - 1))) return null;
  if (appDomain === 'localhost') {
    const local = url.protocol === 'http:' && localPort !== undefined && url.port === String(localPort);
    return local ? url.href : null;
  }
  return url.protocol === 'https:' && APP_DOMAIN.test(appDomain) ? url.href : null;
}

async function requestLaunch(fort: string, target: AppBuild | ServiceRoute): Promise<CreateAppLaunchResponse> {
  let res: Response;
  let body: unknown;
  try {
    res = await fetch(`/forts/${encodeURIComponent(fort)}/api/apps/launch`, {
      method: 'POST',
      cache: 'no-store',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(toWireJson(CreateAppLaunchRequestSchema, create(CreateAppLaunchRequestSchema, target))),
      signal: AbortSignal.timeout(LAUNCH_TIMEOUT_MS),
    });
    // A refusal can be plain text (a proxy, or a Pylon without this route).
    body = await res.json().catch(() => null);
  } catch {
    throw new AppLaunchError('unreachable');
  }
  if (res.ok) {
    try {
      return fromWireJson(CreateAppLaunchResponseSchema, stripNulls(body));
    } catch {
      // The decoder's own error may quote the answer.
      throw new AppLaunchError('');
    }
  }
  let code = '';
  try {
    code = fromWireJson(AppAccessErrorSchema, stripNulls(body)).code;
  } catch {
    // Not an AppAccessError.
  }
  if (!code) {
    if (res.status === 401) code = 'signed_out';
    else if (res.status === 404) code = 'not_served';
    else if (res.status >= 502 && res.status <= 504) code = 'unreachable';
  }
  throw new AppLaunchError(code);
}

/**
 * Opens an empty tab. Browsers only allow that during the click, so it has to
 * happen before Pylon is asked. The tab is cut off from Scope at once.
 */
export function openTab(title: string): Window {
  const tab = window.open('about:blank', '_blank');
  if (!tab) throw new AppLaunchError('tab_blocked');
  tab.opener = null;
  tab.document.title = title;
  tab.document.body.textContent = `Starting ${title}…`;
  return tab;
}

/** Sends the tab to `url` without a referrer, which `location` would send. */
export function follow(tab: Window, url: string): void {
  const link = tab.document.createElement('a');
  link.href = url;
  link.rel = 'noreferrer';
  tab.document.body.append(link);
  link.click();
}

/**
 * Opens a build in a new tab, or in the system browser from the desktop and
 * Android apps. Call it directly from the click. Every call asks for a new
 * ticket. Throws an {@link AppLaunchError}.
 *
 * On Local WorkFort the browser is checked before its first game; see `local`.
 */
export async function launchApp(
  fort: string,
  build: AppBuild,
  title: string,
  local: LocalPlay = {},
): Promise<void> {
  return openTarget(fort, build, title, () => readyBrowser(fort, build, local));
}

/**
 * Opens a project's service like {@link launchApp} opens a build. `routeId` is
 * the `route_id` Pylon lists for the service. Only a person's click may start
 * one: without it nothing is asked of Pylon.
 */
export async function launchService(fort: string, routeId: string, title: string): Promise<void> {
  // Undefined in older webviews. There only the callers' click handlers count.
  if (navigator.userActivation?.isActive === false) throw new AppLaunchError('no_click');
  return openTarget(fort, { routeId }, title, () => readyBrowser(fort, null, {}));
}

async function openTarget(
  fort: string,
  target: AppBuild | ServiceRoute,
  title: string,
  readyLocally: () => Promise<LocalBrowserReady>,
): Promise<void> {
  if (opensLocally(fort)) {
    // Before the ticket is made: it would run out during the check.
    const { port, browser } = await readyLocally();
    const launch = await requestLaunch(fort, target);
    const url = checkedLaunchUrl(launch.launchUrl, launch.appDomain, port);
    if (!url) throw new AppLaunchError('unsafe_url');
    return openGameUrl(url, browser);
  }
  const tab = isNativeApp() ? null : openTab(title);
  try {
    const launch = await requestLaunch(fort, target);
    const url = checkedLaunchUrl(launch.launchUrl, launch.appDomain);
    if (!url) throw new AppLaunchError('unsafe_url');
    if (tab) {
      // Closed by the user meanwhile: they changed their mind.
      if (!tab.closed) follow(tab, url);
    } else {
      await openInSystemBrowser(url).catch(() => {
        throw new AppLaunchError('browser_failed');
      });
    }
  } catch (e) {
    tab?.close();
    throw e;
  }
}

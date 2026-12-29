import { createSyncSignal } from './sync-signal';
import { consumePendingRoute } from './mobile';
import { fortInRoute, requestFort, unsavedWork, routeInFort } from './forts';
import { ceremonyInRoute, OPEN_CEREMONY_EVENT } from './ceremony-route';

export interface DeepLinkTarget {
  rawRoute: string;
  serviceRoute: string;
  path: string;
  search: string;
  hash: string;
  channel: string | null;
  messageId: string | null;
  /** Per-channel message sequence (`/chat?channel=<uuid>&seq=<n>`), if any. */
  seq: string | null;
}

const [pendingDeepLink, setPendingDeepLinkSignal] = createSyncSignal<DeepLinkTarget | null>(null);

export { pendingDeepLink };

export function setPendingDeepLink(target: DeepLinkTarget | null): void {
  setPendingDeepLinkSignal(target);
}

export function clearPendingDeepLink(): void {
  setPendingDeepLinkSignal(null);
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Parses an incoming app or notification route (`/chat?channel=...`, `/chat/general`,
 * Sharkfin `/c/<channel>/<seq>`, `/nexus#/jobs`) into normalized service navigation components.
 */
export function parseDeepLink(rawRoute: string): DeepLinkTarget | null {
  const trimmed = rawRoute.trim();
  if (!trimmed) return null;

  let normalized = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const fortMatch = normalized.match(/^\/forts\/[^/]+(\/.*)$/);
  if (fortMatch?.[1]) {
    normalized = fortMatch[1];
  }

  let parsed: URL;
  try {
    parsed = new URL(normalized, 'http://app.localhost');
  } catch {
    return null;
  }

  let pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(parsed.search);

  // Sharkfin's own web routes (`/?channel=ops&message_id=5`, `/channels/ops`,
  // `/c/ops/12`) address the chat service, which the shell mounts at `/chat`.
  const shortLink = pathname.match(/^(?:\/chat)?\/c(?:\/([^/]+)(?:\/([^/]+))?)?$/);
  if (shortLink) {
    const [, channelSegment, seqSegment] = shortLink;
    if (channelSegment && !params.get('channel')) {
      params.set('channel', safeDecode(channelSegment));
    }
    if (seqSegment && !params.get('seq')) {
      params.set('seq', safeDecode(seqSegment));
    }
    pathname = '/chat';
  } else if (pathname === '/') {
    if (!params.get('channel')) return null;
    pathname = '/chat';
  } else if (pathname === '/channels' || pathname.startsWith('/channels/')) {
    pathname = `/chat${pathname.slice('/channels'.length)}`;
  }

  const segments = pathname.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  const serviceRoute = `/${segments[0]}`;

  let channel = params.get('channel');
  if (serviceRoute === '/chat' && segments.length > 1) {
    if (!channel) {
      channel = safeDecode(segments.slice(1).join('/'));
      params.set('channel', channel);
    }
    pathname = '/chat';
  }

  if (!params.has('message_id') && params.has('messageId')) {
    params.set('message_id', params.get('messageId') ?? '');
    params.delete('messageId');
  }

  const messageId = params.get('message_id');
  const seq = params.get('seq');
  const query = params.toString();

  return {
    rawRoute: normalized,
    serviceRoute,
    path: pathname,
    search: query ? `?${query}` : '',
    hash: parsed.hash,
    channel: channel || null,
    messageId: messageId || null,
    seq: seq || null,
  };
}

/**
 * Notifies mounted micro-UI services of an incoming deep-link target.
 */
export function dispatchDeepLink(target: DeepLinkTarget): void {
  window.dispatchEvent(new CustomEvent('workfort:deep-link', { detail: target }));
  if (target.serviceRoute === '/chat' && target.channel) {
    window.dispatchEvent(
      new CustomEvent('workfort:open-channel', {
        detail: {
          channel: target.channel,
          messageId: target.messageId,
          ...(target.seq ? { seq: target.seq } : {}),
        },
      }),
    );
  }
}

/** Router navigate function (`useNavigate()`), or a test double. */
export type DeepLinkNavigate = (to: string, options?: { replace?: boolean }) => void;

/**
 * Query parameters that address a one-shot jump (a message) and must not stay
 * in the URL. Shallow parameters (`channel`, `view`, …) are part of the
 * address and are kept, so reload and restart restore them.
 */
const ONE_SHOT_CHAT_PARAMS = ['seq', 'message_id', 'messageId'];

/**
 * Returns `search` without the one-shot jump parameters (`seq`, `message_id`,
 * `messageId`), or null when it has none of them. Shallow parameters
 * (`channel`, `view`, …) are kept.
 */
export function stripOneShotParams(search: string): string | null {
  const params = new URLSearchParams(search);
  if (!ONE_SHOT_CHAT_PARAMS.some((key) => params.has(key))) return null;
  for (const key of ONE_SHOT_CHAT_PARAMS) params.delete(key);
  const query = params.toString();
  return query ? `?${query}` : '';
}

/**
 * Rewrites a chat permalink path (`/forts/<fort>/chat/c/<channel>[/<seq>]`) to
 * the query form (`/forts/<fort>/chat?channel=<channel>&seq=<seq>`). Returns
 * null for every other path.
 */
export function chatPermalinkLocation(
  pathname: string,
  search: string,
): { pathname: string; search: string } | null {
  const match = pathname.match(/^(\/forts\/[^/]+\/chat)\/c\/[^/]+(?:\/[^/]+)?\/?$/);
  const target = match && parseDeepLink(`${pathname}${search}`);
  return target ? { pathname: match[1], search: target.search } : null;
}

/** `search` without one-shot jump parameters (unchanged when it has none). */
function shallowSearch(search: string): string {
  return stripOneShotParams(search) ?? search;
}

/**
 * The shallow chat query for opening `target`: the current shallow query
 * (`?view=…`) with the target's channel, without one-shot jump parameters.
 */
function chatSearchFor(target: DeepLinkTarget, currentSearch: string): string {
  const params = new URLSearchParams(shallowSearch(currentSearch));
  if (target.channel) params.set('channel', target.channel);
  const query = params.toString();
  return query ? `?${query}` : '';
}

/**
 * Opens a deep-link target.
 *
 * Chat (`/chat`): only the shallow part of the target (`?channel=…`) is
 * written into the page URL; the one-shot jump (`seq`, `message_id`) is never
 * written, so a later reload, remount or restart does not replay it:
 *
 * - Same service already mounted: dispatches the deep-link events right away.
 *   The URL is brought to the target channel without one-shot parameters,
 *   keeping other shallow parameters (`?view=…`). When the page URL is already
 *   on the chat path (a micro-UI may have written its own query with
 *   `history.replaceState`), it is corrected in place, keeping
 *   `history.state`; otherwise the router navigates (replace).
 * - Other service: navigates to the shallow target URL and leaves the target
 *   in {@link pendingDeepLink} for `ServiceMount` to deliver on mount.
 *
 * Other services (`/flow`, `/hive`, …): the query (`?project_id=…`) is part of
 * the address and is kept in the URL, so reload and back/forward keep it. A
 * same-service navigation to a different path or query pushes a history entry.
 *
 * A route with an explicit `/forts/<name>/` prefix opens in that fort.
 */
export function navigateDeepLink(
  rawRoute: string,
  fort: string,
  currentPathname: string,
  navigate: DeepLinkNavigate,
  currentSearch = '',
): void {
  const ceremonyId = ceremonyInRoute(rawRoute);
  if (ceremonyId && (fortInRoute(rawRoute) ?? fort) === fort) {
    // Shown over the open page, which keeps its state.
    window.dispatchEvent(new CustomEvent(OPEN_CEREMONY_EVENT, { detail: { fort, id: ceremonyId } }));
    return;
  }
  const target = parseDeepLink(rawRoute);
  if (!target) {
    navigate(`/forts/${fort}${rawRoute.startsWith('/') ? rawRoute : `/${rawRoute}`}`);
    return;
  }
  const targetFort = fortInRoute(rawRoute) ?? fort;
  const sameService =
    targetFort === fort &&
    (currentPathname === `/forts/${fort}${target.serviceRoute}` ||
      currentPathname.startsWith(`/forts/${fort}${target.serviceRoute}/`));
  const cleanPath = `/forts/${targetFort}${target.path}`;
  const isChat = target.serviceRoute === '/chat';
  if (sameService) {
    clearPendingDeepLink();
    if (isChat) {
      const win = typeof window === 'undefined' ? null : window;
      const windowOnPath = win?.location.pathname === cleanPath;
      if (win && windowOnPath && currentPathname === cleanPath) {
        // The page URL is the source of truth here (micro-UIs write their
        // shallow query behind the router): fix it in place, keep the state.
        const search = chatSearchFor(target, win.location.search);
        const hash = target.hash || win.location.hash;
        if (win.location.search !== search || win.location.hash !== hash) {
          win.history.replaceState(win.history.state, '', `${cleanPath}${search}${hash}`);
        }
      } else {
        const search = chatSearchFor(target, currentPathname === cleanPath ? currentSearch : '');
        if (currentPathname !== cleanPath || currentSearch !== search) {
          navigate(`${cleanPath}${search}${target.hash}`, { replace: true });
        }
      }
    } else if (currentPathname !== cleanPath || currentSearch !== target.search) {
      navigate(`${cleanPath}${target.search}${target.hash}`);
    }
    queueMicrotask(() => dispatchDeepLink(target));
    return;
  }
  setPendingDeepLink(target);
  const urlSearch = isChat ? shallowSearch(target.search) : target.search;
  navigate(`${cleanPath}${urlSearch}${target.hash}`);
}

/** Window event carrying a route to open (Android `MainActivity`, desktop toast clicks). */
export const OPEN_ROUTE_EVENT = 'workfort:open-route';

/**
 * Routes `workfort:open-route` window events through {@link navigateDeepLink}.
 * Each event re-dispatches the deep-link events when the service is already
 * mounted, so clicking the same notification twice still reaches chat. The
 * Android pending route is consumed, so a later shell reload (MFE auto-reload,
 * Force Refresh) does not replay it.
 * A route of another fort opens that fort first (`forts.ts`).
 * Returns a cleanup function.
 */
export function listenOpenRoute(
  context: () => { fort: string; pathname: string; search?: string },
  navigate: DeepLinkNavigate,
): () => void {
  const handler = (ev: Event) => {
    const route = (ev as CustomEvent<unknown>).detail;
    if (typeof route !== 'string' || !route.startsWith('/')) return;
    // Handled here: Android must not replay it on a later shell reload.
    consumePendingRoute();
    const { fort, pathname, search } = context();
    const other = fortInRoute(route);
    if (other && other !== fort) return requestFort(other, route, unsavedWork());
    navigateDeepLink(route, fort, pathname, navigate, search);
  };
  window.addEventListener(OPEN_ROUTE_EVENT, handler);
  return () => window.removeEventListener(OPEN_ROUTE_EVENT, handler);
}

/** Fields of a shell notification that can address a deep-link target. */
export interface NotificationLinkFields {
  service?: string | null;
  route?: string | null;
  /** Upstream channel name (scope-core `Notification.source_channel`). */
  source_channel?: string | null;
  /** Upstream immutable channel UUID; preferred over the name. */
  source_channel_uuid?: string | null;
  /** Upstream message ID (`Notification.source_id`). */
  source_id?: number | string | null;
}

/** What a notification link needs of a discovered service. */
export interface LinkService {
  name: string;
  route?: string;
}

let linkServices: () => readonly LinkService[] = () => [];

/** Wires notification links to the fort's discovered services (done by `stores/services.ts`). */
export function registerLinkServices(services: () => readonly LinkService[]): void {
  linkServices = services;
}

/**
 * Returns the route a notification opens, or null when it has none. Without a
 * route of its own it opens the route of the discovered service with exactly
 * its `service` name, with `?channel=<uuid-or-name>&message_id=<source_id>`
 * when it names a channel.
 */
export function notificationRoute(n: NotificationLinkFields): string | null {
  const route = n.route?.trim();
  if (route) return route;
  const base = n.service ? linkServices().find((s) => s.name === n.service)?.route?.trim() : '';
  if (!base) return null;
  const channel = n.source_channel_uuid?.trim() || n.source_channel?.trim();
  if (!channel) return base;
  const params = new URLSearchParams({ channel });
  const messageId = n.source_id == null ? '' : String(n.source_id).trim();
  if (messageId) params.set('message_id', messageId);
  return `${base}?${params.toString()}`;
}

/** Opens a notification's target; returns false when it has nothing to open. */
export function openNotificationTarget(
  n: NotificationLinkFields,
  fort: string | undefined,
  currentPathname: string,
  navigate: DeepLinkNavigate,
  currentSearch = '',
): boolean {
  const route = notificationRoute(n);
  if (!route || !fort) return false;
  // The bell has this fort's notifications only, whatever their routes say.
  navigateDeepLink(fortInRoute(route) ? routeInFort(route, fort) : route, fort, currentPathname, navigate, currentSearch);
  return true;
}

import { createSyncSignal } from './sync-signal';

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
 * `/nexus#/jobs`) into normalized service navigation components.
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
    parsed = new URL(normalized, 'http://tauri.localhost');
  } catch {
    return null;
  }

  let pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(parsed.search);

  // Sharkfin's own web routes (`/?channel=ops&message_id=5`, `/channels/ops`)
  // address the chat service, which the shell mounts at `/chat`.
  if (pathname === '/') {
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

/** Query parameters that address a one-shot chat target and must not stay in the URL. */
const ONE_SHOT_CHAT_PARAMS = ['channel', 'seq', 'message_id', 'messageId'];

/**
 * Returns `search` without the one-shot chat deep-link parameters (`channel`,
 * `seq`, `message_id`, `messageId`), or null when it has none of them.
 */
export function stripOneShotParams(search: string): string | null {
  const params = new URLSearchParams(search);
  if (!ONE_SHOT_CHAT_PARAMS.some((key) => params.has(key))) return null;
  for (const key of ONE_SHOT_CHAT_PARAMS) params.delete(key);
  const query = params.toString();
  return query ? `?${query}` : '';
}

/**
 * Drops one-shot chat parameters that are in `window.location` but not in the
 * router's location: a `history.replaceState` the router never saw (a micro-UI
 * or other script writing `?channel=…&seq=…`). The router already holds the
 * clean URL, so the address bar is brought back in line with it directly,
 * keeping the history state, other query parameters and the hash.
 */
function stripStaleWindowQuery(cleanPath: string): void {
  if (typeof window === 'undefined' || window.location.pathname !== cleanPath) return;
  const search = stripOneShotParams(window.location.search);
  if (search === null) return;
  window.history.replaceState(window.history.state, '', `${cleanPath}${search}${window.location.hash}`);
}

/** Fort named by an explicit `/forts/<fort>/...` route prefix, if any. */
function explicitFort(rawRoute: string): string | null {
  const match = rawRoute.trim().match(/^\/?forts\/([^/?#]+)(?:[/?#]|$)/);
  return match?.[1] || null;
}

/**
 * Opens a deep-link target.
 *
 * Chat (`/chat`): the one-shot query (`?channel=…&seq=…`) is never written
 * into the page URL, so a later reload or remount does not replay it:
 *
 * - Same service already mounted: dispatches the deep-link events right away;
 *   if the URL differs from the clean target path (e.g. stale query params,
 *   also ones only `window.location` has), it is replaced.
 * - Other service: navigates to the clean target path and leaves the target in
 *   {@link pendingDeepLink} for `ServiceMount` to deliver on mount.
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
  const target = parseDeepLink(rawRoute);
  if (!target) {
    navigate(`/forts/${fort}${rawRoute.startsWith('/') ? rawRoute : `/${rawRoute}`}`);
    return;
  }
  const targetFort = explicitFort(rawRoute) ?? fort;
  const sameService =
    targetFort === fort &&
    (currentPathname === `/forts/${fort}${target.serviceRoute}` ||
      currentPathname.startsWith(`/forts/${fort}${target.serviceRoute}/`));
  const cleanPath = `/forts/${targetFort}${target.path}`;
  const isChat = target.serviceRoute === '/chat';
  const urlSearch = isChat ? '' : target.search;
  if (sameService) {
    clearPendingDeepLink();
    if (isChat) {
      if (currentPathname !== cleanPath || currentSearch) {
        navigate(`${cleanPath}${target.hash}`, { replace: true });
      } else {
        stripStaleWindowQuery(cleanPath);
      }
    } else if (currentPathname !== cleanPath || currentSearch !== urlSearch) {
      navigate(`${cleanPath}${urlSearch}${target.hash}`);
    }
    queueMicrotask(() => dispatchDeepLink(target));
    return;
  }
  setPendingDeepLink(target);
  navigate(`${cleanPath}${urlSearch}${target.hash}`);
}

/** Window event carrying a route to open (Android `MainActivity`, desktop toast clicks). */
export const OPEN_ROUTE_EVENT = 'workfort:open-route';

/**
 * Routes `workfort:open-route` window events through {@link navigateDeepLink}.
 * Each event re-dispatches the deep-link events when the service is already
 * mounted, so clicking the same notification twice still reaches chat.
 * Returns a cleanup function.
 */
export function listenOpenRoute(
  context: () => { fort: string; pathname: string; search?: string },
  navigate: DeepLinkNavigate,
): () => void {
  const handler = (ev: Event) => {
    const route = (ev as CustomEvent<unknown>).detail;
    if (typeof route !== 'string' || !route.startsWith('/')) return;
    const { fort, pathname, search } = context();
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

const CHAT_SERVICES = new Set(['sharkfin', 'chat']);

/**
 * Returns the route a notification opens, or null when it has none. For chat
 * (Sharkfin) notifications without a route, falls back to
 * `/chat?channel=<uuid-or-name>&message_id=<source_id>`.
 */
export function notificationRoute(n: NotificationLinkFields): string | null {
  const route = n.route?.trim();
  if (route) return route;
  if (n.service && !CHAT_SERVICES.has(n.service.trim().toLowerCase())) return null;
  const channel = n.source_channel_uuid?.trim() || n.source_channel?.trim();
  if (!channel) return null;
  const params = new URLSearchParams({ channel });
  const messageId = n.source_id == null ? '' : String(n.source_id).trim();
  if (messageId) params.set('message_id', messageId);
  return `/chat?${params.toString()}`;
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
  navigateDeepLink(route, fort, currentPathname, navigate, currentSearch);
  return true;
}

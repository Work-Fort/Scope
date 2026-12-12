import { createSignal } from 'solid-js';

export interface DeepLinkTarget {
  rawRoute: string;
  serviceRoute: string;
  path: string;
  search: string;
  hash: string;
  channel: string | null;
  messageId: string | null;
}

const [pendingDeepLink, setPendingDeepLinkSignal] = createSignal<DeepLinkTarget | null>(null);

export { pendingDeepLink };

export function setPendingDeepLink(target: DeepLinkTarget | null): void {
  setPendingDeepLinkSignal(target);
}

export function clearPendingDeepLink(): void {
  setPendingDeepLinkSignal(null);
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

  let pathname = parsed.pathname;
  if (pathname === '/' || pathname.length === 0) return null;

  const segments = pathname.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  const serviceRoute = `/${segments[0]}`;
  const params = new URLSearchParams(parsed.search);

  let channel = params.get('channel');
  if (serviceRoute === '/chat' && segments.length > 1 && !channel) {
    channel = decodeURIComponent(segments.slice(1).join('/'));
    params.set('channel', channel);
    pathname = '/chat';
  }

  const messageId = params.get('message_id') ?? params.get('messageId');
  const query = params.toString();

  return {
    rawRoute: normalized,
    serviceRoute,
    path: pathname,
    search: query ? `?${query}` : '',
    hash: parsed.hash,
    channel: channel || null,
    messageId: messageId || null,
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
        },
      }),
    );
  }
}

export function navigateDeepLink(
  rawRoute: string,
  fort: string,
  currentPathname: string,
  navigate: (to: string) => void,
): void {
  const target = parseDeepLink(rawRoute);
  if (!target) {
    navigate(`/forts/${fort}${rawRoute.startsWith('/') ? rawRoute : `/${rawRoute}`}`);
    return;
  }
  const sameService =
    currentPathname === `/forts/${fort}${target.serviceRoute}` ||
    currentPathname.startsWith(`/forts/${fort}${target.serviceRoute}/`);
  setPendingDeepLink(target);
  navigate(`/forts/${fort}${target.path}${target.search}${target.hash}`);
  if (sameService) {
    queueMicrotask(() => {
      dispatchDeepLink(target);
      clearPendingDeepLink();
    });
  }
}

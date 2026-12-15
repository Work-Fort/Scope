import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearPendingDeepLink,
  listenOpenRoute,
  navigateDeepLink,
  notificationRoute,
  openNotificationTarget,
  parseDeepLink,
  pendingDeepLink,
} from './deep-link';

describe('parseDeepLink', () => {
  it('parses a chat route with channel and message_id', () => {
    const t = parseDeepLink('/chat?channel=ops&message_id=42');
    expect(t).toMatchObject({
      serviceRoute: '/chat',
      path: '/chat',
      search: '?channel=ops&message_id=42',
      channel: 'ops',
      messageId: '42',
    });
  });

  it('maps /chat/<channel> to a channel query', () => {
    expect(parseDeepLink('/chat/my%20room?message_id=3')).toMatchObject({
      path: '/chat',
      channel: 'my room',
      messageId: '3',
    });
  });

  it('maps Sharkfin /channels/<name> routes to chat', () => {
    expect(parseDeepLink('/channels/ops')).toMatchObject({
      serviceRoute: '/chat',
      path: '/chat',
      search: '?channel=ops',
      channel: 'ops',
    });
  });

  it('maps Sharkfin root routes with a channel to chat', () => {
    expect(parseDeepLink('/?channel=ops&messageId=9')).toMatchObject({
      serviceRoute: '/chat',
      search: '?channel=ops&message_id=9',
      channel: 'ops',
      messageId: '9',
    });
  });

  it('strips a /forts/<name> prefix', () => {
    expect(parseDeepLink('/forts/home/chat?channel=x')?.channel).toBe('x');
  });

  it('keeps non-chat routes and hashes', () => {
    expect(parseDeepLink('/nexus#/jobs')).toMatchObject({
      serviceRoute: '/nexus',
      path: '/nexus',
      hash: '#/jobs',
      channel: null,
    });
  });

  it('keeps a seq-addressed chat route and exposes seq', () => {
    const uuid = '3f1c0e9a-1b2c-4d5e-8f90-123456789abc';
    expect(parseDeepLink(`/chat?channel=${uuid}&seq=42`)).toMatchObject({
      path: '/chat',
      search: `?channel=${uuid}&seq=42`,
      channel: uuid,
      messageId: null,
      seq: '42',
    });
  });

  it('rejects empty and bare-root routes', () => {
    expect(parseDeepLink('')).toBeNull();
    expect(parseDeepLink('/')).toBeNull();
  });
});

describe('notificationRoute', () => {
  it('prefers an explicit route', () => {
    expect(notificationRoute({ route: '/chat?channel=a', source_channel: 'b' })).toBe('/chat?channel=a');
  });

  it('builds a chat route from the source channel and id', () => {
    expect(notificationRoute({ service: 'sharkfin', source_channel: 'ops', source_id: 7 })).toBe(
      '/chat?channel=ops&message_id=7',
    );
    expect(notificationRoute({ source_channel: 'ops' })).toBe('/chat?channel=ops');
  });

  it('prefers the channel uuid over the name', () => {
    expect(
      notificationRoute({ source_channel: 'ops', source_channel_uuid: 'u-ops', source_id: 7 }),
    ).toBe('/chat?channel=u-ops&message_id=7');
  });

  it('only builds a fallback for the chat service', () => {
    expect(notificationRoute({ service: 'nexus', source_channel: 'ops', source_id: 1 })).toBeNull();
  });

  it('returns null when nothing is addressable', () => {
    expect(notificationRoute({})).toBeNull();
    expect(notificationRoute({ route: '  ', source_id: 3 })).toBeNull();
  });
});

describe('navigateDeepLink', () => {
  afterEach(() => clearPendingDeepLink());

  it('navigates to another service and leaves the link pending for its mount', () => {
    const navigate = vi.fn();
    navigateDeepLink('/chat?channel=ops&message_id=5', 'home', '/forts/home/nexus', navigate);
    expect(navigate).toHaveBeenCalledWith('/forts/home/chat?channel=ops&message_id=5');
    expect(pendingDeepLink()?.messageId).toBe('5');
  });

  it('dispatches open-channel when chat is already mounted', async () => {
    const navigate = vi.fn();
    const seen: unknown[] = [];
    const listener = (ev: Event) => seen.push((ev as CustomEvent).detail);
    window.addEventListener('workfort:open-channel', listener);
    navigateDeepLink('/channels/ops?message_id=5', 'home', '/forts/home/chat', navigate);
    await Promise.resolve();
    window.removeEventListener('workfort:open-channel', listener);
    expect(navigate).toHaveBeenCalledWith('/forts/home/chat?message_id=5&channel=ops');
    expect(seen).toEqual([{ channel: 'ops', messageId: '5' }]);
    expect(pendingDeepLink()).toBeNull();
  });
});

describe('openNotificationTarget', () => {
  it('does nothing without a route or fort', () => {
    const navigate = vi.fn();
    expect(openNotificationTarget({}, 'home', '/forts/home', navigate)).toBe(false);
    expect(openNotificationTarget({ route: '/chat' }, undefined, '/', navigate)).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('listenOpenRoute', () => {
  const uuid = '3f1c0e9a-1b2c-4d5e-8f90-123456789abc';
  const route = `/chat?channel=${uuid}&seq=42`;

  afterEach(() => clearPendingDeepLink());

  function capture() {
    const deepLinks: unknown[] = [];
    const openChannels: unknown[] = [];
    const onDeepLink = (ev: Event) => deepLinks.push((ev as CustomEvent).detail);
    const onOpenChannel = (ev: Event) => openChannels.push((ev as CustomEvent).detail);
    window.addEventListener('workfort:deep-link', onDeepLink);
    window.addEventListener('workfort:open-channel', onOpenChannel);
    return {
      deepLinks,
      openChannels,
      stop: () => {
        window.removeEventListener('workfort:deep-link', onDeepLink);
        window.removeEventListener('workfort:open-channel', onOpenChannel);
      },
    };
  }

  it('navigates and dispatches deep-link events on every open-route, even on /chat', async () => {
    const navigate = vi.fn();
    const stop = listenOpenRoute(() => ({ fort: 'home', pathname: '/forts/home/chat' }), navigate);
    const seen = capture();

    window.dispatchEvent(new CustomEvent('workfort:open-route', { detail: route }));
    await Promise.resolve();
    window.dispatchEvent(new CustomEvent('workfort:open-route', { detail: route }));
    await Promise.resolve();
    seen.stop();
    stop();

    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenLastCalledWith(`/forts/home${route}`);
    expect(seen.deepLinks).toHaveLength(2);
    expect(seen.deepLinks[0]).toMatchObject({ channel: uuid, seq: '42', messageId: null });
    expect(seen.openChannels).toEqual([
      { channel: uuid, messageId: null, seq: '42' },
      { channel: uuid, messageId: null, seq: '42' },
    ]);
    expect(pendingDeepLink()).toBeNull();
  });

  it('leaves the target pending when chat is not mounted yet', () => {
    const navigate = vi.fn();
    const stop = listenOpenRoute(() => ({ fort: 'home', pathname: '/forts/home/nexus' }), navigate);
    window.dispatchEvent(new CustomEvent('workfort:open-route', { detail: route }));
    stop();
    expect(navigate).toHaveBeenCalledWith(`/forts/home${route}`);
    expect(pendingDeepLink()).toMatchObject({ channel: uuid, seq: '42' });
  });

  it('ignores non-route payloads and stops after cleanup', () => {
    const navigate = vi.fn();
    const stop = listenOpenRoute(() => ({ fort: 'home', pathname: '/forts/home/chat' }), navigate);
    window.dispatchEvent(new CustomEvent('workfort:open-route', { detail: 'chat' }));
    window.dispatchEvent(new CustomEvent('workfort:open-route', { detail: 42 }));
    stop();
    window.dispatchEvent(new CustomEvent('workfort:open-route', { detail: route }));
    expect(navigate).not.toHaveBeenCalled();
  });
});

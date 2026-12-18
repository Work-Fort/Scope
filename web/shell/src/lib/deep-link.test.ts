import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearPendingDeepLink,
  listenOpenRoute,
  navigateDeepLink,
  stripOneShotParams,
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
    // The one-shot query stays out of the page URL; ServiceMount delivers it.
    expect(navigate).toHaveBeenCalledWith('/forts/home/chat');
    expect(pendingDeepLink()?.messageId).toBe('5');
    expect(pendingDeepLink()?.search).toBe('?channel=ops&message_id=5');
  });

  it('replaces a stale deep-link query on the same service with the clean path', async () => {
    const navigate = vi.fn();
    const seen: unknown[] = [];
    const listener = (ev: Event) => seen.push((ev as CustomEvent).detail);
    window.addEventListener('workfort:open-channel', listener);
    navigateDeepLink('/chat?channel=dev&seq=3', 'home', '/forts/home/chat', navigate, '?channel=ops&seq=9');
    await Promise.resolve();
    window.removeEventListener('workfort:open-channel', listener);
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/forts/home/chat', { replace: true });
    expect(seen).toEqual([{ channel: 'dev', messageId: null, seq: '3' }]);
    expect(pendingDeepLink()).toBeNull();
  });

  it('cleans a stale query that only window.location has (history.replaceState behind the router)', async () => {
    const navigate = vi.fn();
    const seen: unknown[] = [];
    const listener = (ev: Event) => seen.push((ev as CustomEvent).detail);
    window.addEventListener('workfort:open-channel', listener);
    const before = window.location.href;
    window.history.replaceState({ router: 'state' }, '', '/forts/home/chat?channel=A&seq=95&view=compact#m');
    try {
      // The router still sees the clean path: its `search` is empty.
      navigateDeepLink('/chat?channel=C&seq=7', 'home', '/forts/home/chat', navigate, '');
      await Promise.resolve();
      expect(navigate).not.toHaveBeenCalled();
      expect(window.location.pathname).toBe('/forts/home/chat');
      expect(window.location.search).toBe('?view=compact');
      expect(window.location.hash).toBe('#m');
      expect(window.history.state).toEqual({ router: 'state' });
      expect(seen).toEqual([{ channel: 'C', messageId: null, seq: '7' }]);
    } finally {
      window.removeEventListener('workfort:open-channel', listener);
      window.history.replaceState(null, '', before);
    }
  });

  it('leaves window.location alone when it is on another path', () => {
    const navigate = vi.fn();
    const before = window.location.href;
    window.history.replaceState(null, '', '/elsewhere?channel=A&seq=95');
    try {
      navigateDeepLink('/chat?channel=C&seq=7', 'home', '/forts/home/chat', navigate, '');
      expect(window.location.pathname + window.location.search).toBe('/elsewhere?channel=A&seq=95');
    } finally {
      window.history.replaceState(null, '', before);
    }
  });

  it('dispatches open-channel when chat is already mounted', async () => {
    const navigate = vi.fn();
    const seen: unknown[] = [];
    const listener = (ev: Event) => seen.push((ev as CustomEvent).detail);
    window.addEventListener('workfort:open-channel', listener);
    navigateDeepLink('/channels/ops?message_id=5', 'home', '/forts/home/chat', navigate);
    await Promise.resolve();
    window.removeEventListener('workfort:open-channel', listener);
    // Already on the clean chat path: no navigation, events only.
    expect(navigate).not.toHaveBeenCalled();
    expect(seen).toEqual([{ channel: 'ops', messageId: '5' }]);
    expect(pendingDeepLink()).toBeNull();
  });
});

describe('navigateDeepLink (non-chat query params)', () => {
  afterEach(() => clearPendingDeepLink());

  it('keeps ?project_id on cross-service navigation', () => {
    const navigate = vi.fn();
    navigateDeepLink('/flow/work-items/wi_abc12345?project_id=prj_1', 'home', '/forts/home/chat', navigate);
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/forts/home/flow/work-items/wi_abc12345?project_id=prj_1');
    expect(pendingDeepLink()?.search).toBe('?project_id=prj_1');
  });

  it('keeps ?project_id for a /forts/<fort>/ prefixed route', () => {
    const navigate = vi.fn();
    navigateDeepLink('/forts/home/flow/work-items/wi_abc12345?project_id=prj_1', 'home', '/forts/home/hive', navigate);
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/forts/home/flow/work-items/wi_abc12345?project_id=prj_1');
  });

  it('pushes history on same-service item-to-item navigation and dispatches deep-link', async () => {
    const navigate = vi.fn();
    const seen: unknown[] = [];
    const listener = (ev: Event) => seen.push((ev as CustomEvent).detail);
    window.addEventListener('workfort:deep-link', listener);
    navigateDeepLink(
      '/forts/home/flow/work-items/wi_abc12345?project_id=prj_1',
      'home',
      '/forts/home/flow/work-items/wi_old',
      navigate,
      '?project_id=prj_1',
    );
    await Promise.resolve();
    window.removeEventListener('workfort:deep-link', listener);
    // No `replace`: browser Back returns to the previous item.
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/forts/home/flow/work-items/wi_abc12345?project_id=prj_1');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ serviceRoute: '/flow', search: '?project_id=prj_1' });
    expect(pendingDeepLink()).toBeNull();
  });

  it('pushes history when only the query differs on the same service', () => {
    const navigate = vi.fn();
    navigateDeepLink('/hive?doc=doc_2', 'home', '/forts/home/hive', navigate, '?doc=doc_1');
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/forts/home/hive?doc=doc_2');
  });

  it('does not navigate when already on the same path and query', () => {
    const navigate = vi.fn();
    navigateDeepLink('/flow/work-items/wi_1?project_id=prj_1', 'home', '/forts/home/flow/work-items/wi_1', navigate, '?project_id=prj_1');
    expect(navigate).not.toHaveBeenCalled();
  });

  it('opens an explicit other fort as cross-service navigation', () => {
    const navigate = vi.fn();
    navigateDeepLink('/forts/other/flow/work-items/wi_1', 'home', '/forts/home/flow/work-items/wi_0', navigate);
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/forts/other/flow/work-items/wi_1');
    expect(pendingDeepLink()?.path).toBe('/flow/work-items/wi_1');
  });
});

describe('stripOneShotParams', () => {
  it('drops chat target params and keeps the rest', () => {
    expect(stripOneShotParams('?channel=ops&seq=4&x=1')).toBe('?x=1');
    expect(stripOneShotParams('?message_id=5&messageId=6')).toBe('');
    expect(stripOneShotParams('?x=1')).toBeNull();
    expect(stripOneShotParams('')).toBeNull();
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

    // Already on /chat with a clean URL: the page URL is left alone.
    expect(navigate).not.toHaveBeenCalled();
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
    expect(navigate).toHaveBeenCalledWith('/forts/home/chat');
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

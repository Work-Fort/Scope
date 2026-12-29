import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { enterNative, leaveNative } from './native.fixture';

vi.mock('./host', async (original) => (await import('./native.fixture')).hostWithNative(original));

// The apps' bell end to end in the page: `/ws/shell` frames and the
// `/api/notifications*` endpoints in, badge count out. `FakeDesktop` stands in
// for the app: it changes its store first and then sends the frame, as the app does.

/** A frame on `/ws/shell`. */
let receive: (frame: unknown) => void = () => {};
/** Every command the shell called. */
const invoked: string[] = [];

interface Row {
  id: number;
  read: boolean;
}

class FakeDesktop {
  rows: Row[] = [];
  /** Runs after a list response is built but before the page gets it. */
  beforeListArrives: (() => void) | null = null;

  seed(count: number): void {
    for (let i = 0; i < count; i += 1) this.rows.push({ id: this.rows.length + 1, read: false });
  }
  unread = () => this.rows.filter((r) => !r.read).length;

  store(): number {
    this.seed(1);
    return this.rows.length;
  }
  markRead(ids: number[]): void {
    for (const r of this.rows) if (ids.includes(r.id)) r.read = true;
  }
  emitNotification(id: number): void {
    receive({ type: 'notification', data: this.toJson({ id, read: false }) });
  }
  emitRead(ids: number[]): void {
    receive({ type: 'notifications_read', data: { read_ids: ids } });
  }
  message(): void {
    this.emitNotification(this.store());
  }
  dismiss(ids: number[]): void {
    this.markRead(ids);
    this.emitRead(ids);
  }

  private toJson = (r: Row) => ({
    ...r,
    service: 'sharkfin',
    title: `#ops ${r.id}`,
    urgency: 'passive',
    created_at: '2026-12-15T10:00:00Z',
  });

  fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const { pathname } = new URL(input, 'http://localhost');
    if (init?.method === 'POST') {
      // The write lands a little after the click.
      await new Promise((r) => setTimeout(r, 20));
      const one = /^\/api\/notifications\/(\d+)\/read$/.exec(pathname);
      if (one) this.markRead([Number(one[1])]);
      else {
        const upTo = JSON.parse(String(init.body)).up_to_id;
        this.markRead(this.rows.filter((r) => r.id <= upTo).map((r) => r.id));
      }
      return new Response('{}');
    }
    const body = JSON.stringify({
      notifications: [...this.rows].reverse().slice(0, 20).map(this.toJson),
      unread: this.unread(),
    });
    const hook = this.beforeListArrives;
    this.beforeListArrives = null;
    hook?.();
    return new Response(body);
  };
}

const settle = () => vi.advanceTimersByTimeAsync(1_000);

describe('desktop bell', () => {
  let desktop: FakeDesktop;

  /** Loads fresh modules, as an app start does. */
  async function launch() {
    invoked.length = 0;
    vi.resetModules();
    const store = await import('../stores/notifications');
    (await import('./desktop-bridge')).installDesktopBridge();
    const { handleShellWsMessage } = await import('../stores/services');
    receive = (frame) => handleShellWsMessage('home', frame);
    // As the shell does when it connects `/ws/shell`.
    void store.fetchNotifications();
    return store;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    desktop = new FakeDesktop();
    enterNative((command) => {
      invoked.push(command);
      return null;
    });
    vi.stubGlobal('fetch', vi.fn(desktop.fetch));
  });

  afterEach(() => {
    leaveNative();
    delete window.WorkFortAndroid;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('a message raises the badge and reading it in Sharkfin lowers it', async () => {
    const bell = await launch();
    await settle();
    desktop.message();
    desktop.message();
    expect(bell.unreadCount()).toBe(2);
    desktop.dismiss([1]);
    // At once, not only after the reload.
    expect(bell.unreadCount()).toBe(1);
    await settle();
    expect(bell.unreadCount()).toBe(1);
    expect(bell.notifications().map((n) => [n.id, n.read])).toEqual([
      [2, false],
      [1, true],
    ]);
  });

  it('counts a dismiss that lands while the first list is loading', async () => {
    desktop.seed(38);
    desktop.beforeListArrives = () => desktop.dismiss(Array.from({ length: 27 }, (_, i) => i + 1));
    const bell = await launch();
    await settle();
    expect(bell.unreadCount()).toBe(11);
  });

  it('does not count twice when the list already includes a later event', async () => {
    desktop.seed(40);
    const bell = await launch();
    await settle();
    // Stored, loaded, and only then announced.
    for (let i = 0; i < 15; i += 1) desktop.store();
    desktop.markRead([51, 52, 53, 54, 55]);
    await bell.fetchNotifications();
    expect(bell.unreadCount()).toBe(50);
    for (let id = 41; id <= 55; id += 1) desktop.emitNotification(id);
    desktop.emitRead([51, 52, 53, 54, 55]);
    await settle();
    expect(bell.unreadCount()).toBe(50);
  });

  it('a reconnect that catches up on reads and new messages stays exact', async () => {
    desktop.seed(10);
    const bell = await launch();
    await settle();
    desktop.dismiss([1, 2, 3]);
    desktop.emitRead([1, 2, 3]);
    desktop.message();
    await settle();
    expect(bell.unreadCount()).toBe(8);
  });

  it('mark all read and click-to-read persist across a restart', async () => {
    desktop.seed(30);
    let bell = await launch();
    await settle();
    bell.markNotificationRead(30);
    expect(bell.unreadCount()).toBe(29);
    await settle();
    bell = await launch();
    await settle();
    expect(bell.unreadCount()).toBe(29);

    bell.markAllRead();
    expect(bell.unreadCount()).toBe(0);
    await settle();
    bell = await launch();
    await settle();
    expect(bell.unreadCount()).toBe(0);
  });

  it('a reload does not undo "mark all read" before it is stored', async () => {
    desktop.seed(5);
    const bell = await launch();
    await settle();
    desktop.beforeListArrives = () => bell.markAllRead();
    const seen: number[] = [];
    const reload = bell.fetchNotifications().then(() => seen.push(bell.unreadCount()));
    await settle();
    await reload;
    expect(seen).toEqual([0]);
    expect(bell.unreadCount()).toBe(0);
  });

  it('works on Android, where the service owns toasts and everything else', async () => {
    window.WorkFortAndroid = {} as typeof window.WorkFortAndroid;
    // Stored by the service while the app was closed.
    desktop.seed(3);
    const bell = await launch();
    await settle();
    expect(bell.unreadCount()).toBe(3);

    desktop.message();
    expect(bell.unreadCount()).toBe(4);
    desktop.dismiss([1, 2]);
    expect(bell.unreadCount()).toBe(2);
    await settle();
    expect(bell.unreadCount()).toBe(2);

    expect(invoked).not.toContain('show_desktop_notification');
  });
});

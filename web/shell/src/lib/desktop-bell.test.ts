import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The desktop bell end to end in the webview: Tauri events and the local
// `/api/notifications*` endpoints in, badge count out. `FakeDesktop` stands in
// for the Rust side: it changes its store first and then emits, as Rust does.

type Handler = (e: { payload: unknown }) => void;
const handlers = new Map<string, Handler>();
/** Every Rust command the shell called. */
const invoked: string[] = [];
/** Held back by tests that need events before the listeners exist. */
let listenGate: Promise<void> = Promise.resolve();

/** The part of Tauri's injected IPC that `listen()` uses. */
const tauriInternals = {
  transformCallback: (handler: Handler) => handler,
  invoke: async (cmd: string, args: { event: string; handler: Handler }) => {
    invoked.push(cmd);
    if (cmd !== 'plugin:event|listen') return null;
    await listenGate;
    handlers.set(args.event, args.handler);
    return 1;
  },
};

interface Row {
  id: number;
  read: boolean;
}

class FakeDesktop {
  rows: Row[] = [];
  /** Runs after a list response is built but before the webview gets it. */
  beforeListArrives: (() => void) | null = null;
  lists = 0;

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
    handlers.get('workfort://notification')?.({ payload: this.toJson({ id, read: false }) });
  }
  emitRead(ids: number[]): void {
    handlers.get('workfort://notifications-read')?.({ payload: { read_ids: ids } });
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
    this.lists += 1;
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
    handlers.clear();
    invoked.length = 0;
    vi.resetModules();
    const store = await import('../stores/notifications');
    (await import('./desktop-bridge')).installDesktopBridge();
    // `listen` is imported lazily, which fake timers do not wait for.
    await vi.dynamicImportSettled();
    return store;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    listenGate = Promise.resolve();
    desktop = new FakeDesktop();
    window.__TAURI_INTERNALS__ = tauriInternals;
    vi.stubGlobal('fetch', vi.fn(desktop.fetch));
  });

  afterEach(() => {
    delete window.__TAURI_INTERNALS__;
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

  it('counts a dismiss emitted before the listeners exist', async () => {
    desktop.seed(38);
    let open = () => {};
    listenGate = new Promise((r) => (open = r));
    const bell = await launch();
    // The shell's own first load finishes before the catch-up dismiss.
    await bell.fetchNotifications();
    expect(bell.unreadCount()).toBe(38);
    desktop.dismiss(Array.from({ length: 27 }, (_, i) => i + 1));
    open();
    await settle();
    expect(bell.unreadCount()).toBe(11);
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
    // Stored, loaded, and only then announced; ids 41.. push 1..5 off the page.
    for (let i = 0; i < 30; i += 1) desktop.store();
    desktop.markRead([1, 2, 3, 4, 5]);
    await bell.fetchNotifications();
    expect(bell.unreadCount()).toBe(65);
    for (let id = 41; id <= 70; id += 1) desktop.emitNotification(id);
    desktop.emitRead([1, 2, 3, 4, 5]);
    await settle();
    expect(bell.unreadCount()).toBe(65);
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

  it('shares one reload between events in a burst', async () => {
    const bell = await launch();
    await settle();
    const before = desktop.lists;
    for (let i = 0; i < 25; i += 1) desktop.message();
    await settle();
    expect(bell.unreadCount()).toBe(25);
    expect(desktop.lists - before).toBe(1);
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

    expect([...handlers.keys()].sort()).toEqual(['workfort://notification', 'workfort://notifications-read']);
    expect(new Set(invoked)).toEqual(new Set(['plugin:event|listen']));
  });
});

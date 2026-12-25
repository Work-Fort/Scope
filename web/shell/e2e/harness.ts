// SPDX-License-Identifier: Apache-2.0
/**
 * Real-browser harness for the Scope shell: runs the real `App` from the Vite
 * dev server and stubs only the backend (`/api/*`, `/forts/<fort>/api/*`,
 * `/ws/shell`), the mock Chat micro-UI (a Module Federation remote entry) and,
 * in `tauri` mode, the Tauri IPC (`window.__TAURI_INTERNALS__`) so the desktop
 * bridge (`workfort://notification`, `workfort://notifications-read`,
 * `workfort://open-route`) runs for real.
 */
import { readFileSync } from 'node:fs';
import { expect, type Page, type WebSocketRoute } from '@playwright/test';

export type Mode = 'web' | 'tauri';

export const FORT = 'home';
export const CHAT_PATH = `/forts/${FORT}/chat`;

const CHAT_REMOTE_ENTRY = readFileSync(new URL('./fixtures/chat-remote-entry.js', import.meta.url), 'utf8');

/** Counts history writes and shell deep-link events from the first script on the page. */
function installProbes(): void {
  const w = window as any;
  w.__nav = { push: 0, replace: 0, popstate: 0 };
  const push = history.pushState.bind(history);
  const replace = history.replaceState.bind(history);
  history.pushState = (...args: Parameters<History['pushState']>) => {
    w.__nav.push += 1;
    return push(...args);
  };
  history.replaceState = (...args: Parameters<History['replaceState']>) => {
    w.__nav.replace += 1;
    return replace(...args);
  };
  window.addEventListener('popstate', () => {
    w.__nav.popstate += 1;
  });
  w.__events = { openChannel: 0, deepLink: 0 };
  window.addEventListener('workfort:open-channel', () => {
    w.__events.openChannel += 1;
  });
  window.addEventListener('workfort:deep-link', () => {
    w.__events.deepLink += 1;
  });
}

/** Minimal Tauri v2 IPC: commands the shell calls at start, plus event listen/emit. */
export function installTauriMock(): void {
  const w = window as any;
  let next = 1;
  const callbacks = new Map<number, (data: unknown) => unknown>();
  const listeners = new Map<string, { eventId: number; handler: number }[]>();
  w.__tauriInvokes = [] as string[];
  w.__tauriCalls = [] as { cmd: string; args: any }[];
  w.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: 'main' },
      currentWebview: { windowLabel: 'main', label: 'main' },
    },
    transformCallback(cb: (data: unknown) => unknown, once = false) {
      const id = next++;
      callbacks.set(id, (data) => {
        if (once) callbacks.delete(id);
        return cb(data);
      });
      return id;
    },
    unregisterCallback(id: number) {
      callbacks.delete(id);
    },
    convertFileSrc: (path: string) => path,
    async invoke(cmd: string, args: any) {
      w.__tauriInvokes.push(cmd);
      w.__tauriCalls.push({ cmd, args });
      switch (cmd) {
        case 'plugin:event|listen': {
          const eventId = next++;
          const list = listeners.get(args.event) ?? [];
          list.push({ eventId, handler: args.handler });
          listeners.set(args.event, list);
          return eventId;
        }
        case 'plugin:event|unlisten': {
          const list = listeners.get(args.event) ?? [];
          listeners.set(args.event, list.filter((l) => l.eventId !== args.eventId));
          return null;
        }
        case 'get_ws_proxy_port':
          return 0;
        case 'get_media_proxy':
          return { port: 9, secret: 'test' };
        case 'check_oidc_session':
          return { authenticated: true, identity: { role: 'user' } };
        // The shell sends writes through Rust: the stand-in server has to see them.
        case 'proxy_http':
          await w.__serverMarkRead(args.path);
          return { status: 204, content_type: '', body: '' };
        // Stand-in for the crash-safe `last-location.json`: kept apart from
        // the shell's own `localStorage` key so specs can drop one of them.
        case 'get_last_location': {
          const raw = localStorage.getItem('__mock_last_location_file');
          return raw ? JSON.parse(raw) : null;
        }
        case 'get_service_badges':
          return JSON.parse(localStorage.getItem('__mock_service_badges') ?? '{}');
        case 'set_last_location':
          localStorage.setItem('__mock_last_location_file', JSON.stringify(args.location));
          return null;
        default:
          // Commands of one spec only.
          return w.__tauriCommands?.[cmd]?.(args) ?? null;
      }
    },
  };
  w.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener(event: string, eventId: number) {
      const list = listeners.get(event) ?? [];
      listeners.set(event, list.filter((l) => l.eventId !== eventId));
    },
  };
  w.__tauriEmit = (event: string, payload: unknown) => {
    for (const l of listeners.get(event) ?? []) {
      callbacks.get(l.handler)?.({ event, id: l.eventId, payload });
    }
  };
  w.__tauriListening = (event: string) => (listeners.get(event) ?? []).length > 0;
}

interface ServerNotification {
  id: number;
  service: string;
  title: string;
  body?: string;
  urgency: 'passive' | 'active' | 'critical';
  route?: string;
  read: boolean;
  created_at: string;
}

export interface Snapshot {
  mounts: number;
  unmounts: number;
  mockOpenChannel: number;
  mockDeepLink: number;
  openChannelEvents: number;
  deepLinkEvents: number;
  highlights: number;
  activeChannel: string | null;
  containerConnected: boolean;
  sameChatRoot: boolean;
  scrollTop: number;
  windowScrollY: number;
  focus: string;
  textareaSelection: [number, number] | null;
  shadowSelection: [number, number] | null;
  pathname: string;
  search: string;
  nav: { push: number; replace: number; popstate: number };
}

export class ShellHarness {
  private sockets: WebSocketRoute[] = [];
  private notifications: ServerNotification[] = [];
  private nextId = 1000;
  private nexusConnected = true;
  servicePolls = 0;
  /** The fort as `/api/forts` lists it. */
  fort: Record<string, unknown> = { name: FORT, local: true };

  constructor(
    readonly page: Page,
    readonly mode: Mode,
  ) {}

  /** Installs probes, backend stubs and (tauri mode) the IPC mock. Call before `goto`. */
  async install(): Promise<void> {
    const { page } = this;
    await page.clock.install();
    await page.addInitScript(installProbes);
    if (this.mode === 'tauri') {
      await page.exposeFunction('__serverMarkRead', (path: string) => this.serverMarkRead(path));
      await page.addInitScript(installTauriMock);
    }

    await page.routeWebSocket(/\/ws\/shell$/, (ws) => {
      this.sockets.push(ws);
    });

    await page.route(
      (url) => url.pathname === '/api/forts',
      (route) => route.fulfill({ json: [this.fort] }),
    );
    await page.route(
      (url) => url.pathname === '/api/notifications',
      (route) => {
        const unread = this.notifications.filter((n) => !n.read).length;
        return route.fulfill({
          json: {
            notifications: [...this.notifications].reverse().slice(0, 20),
            unread,
            critical: this.notifications.filter((n) => !n.read && n.urgency === 'critical').reverse(),
          },
        });
      },
    );
    await page.route(
      (url) => /^\/api\/notifications\/.+\/read$|^\/api\/notifications\/read$/.test(url.pathname),
      (route) => {
        this.serverMarkRead(new URL(route.request().url()).pathname);
        return route.fulfill({ status: 204 });
      },
    );
    await page.route(
      (url) => url.pathname.startsWith(`/forts/${FORT}/api/`),
      (route) => {
        const path = new URL(route.request().url()).pathname.slice(`/forts/${FORT}/api`.length);
        switch (path) {
          case '/services':
            this.servicePolls += 1;
            return route.fulfill({
              json: { fort: FORT, services: this.serviceEntries(), conflicts: [] },
            });
          case '/session':
            return route.fulfill({ json: { authenticated: true, role: 'user' } });
          case '/theme':
            return route.fulfill({ status: 204 });
          case '/chat/ui/remoteEntry.js':
            return route.fulfill({
              body: CHAT_REMOTE_ENTRY,
              contentType: 'text/javascript',
              headers: { 'cache-control': 'no-store' },
            });
          default:
            return route.fulfill({ status: 404, body: 'not stubbed' });
        }
      },
    );
  }

  serviceEntries(): unknown[] {
    return [
      { name: 'chat', label: 'Chat', route: '/chat', connected: true, ui: true, version: '1.0.0', display: 'nav' },
      { name: 'nexus', label: 'Nexus', route: '/nexus', connected: this.nexusConnected, ui: false, display: 'nav' },
    ];
  }

  /** Waits until the shell shows its nav bar and opened `/ws/shell` (and, in tauri mode, its listeners). */
  async waitForShell(): Promise<void> {
    await expect(this.page.locator('.notification-bell')).toBeVisible();
    const android = await this.page.evaluate(() => 'WorkFortAndroid' in window);
    // Android gets its notifications from the service, not from `/ws/shell`.
    if (!android) {
      await expect.poll(() => this.sockets.length).toBeGreaterThan(0);
    }
    if (this.mode === 'tauri') {
      for (const ev of ['workfort://notification', 'workfort://notifications-read', ...(android ? [] : ['workfort://open-route'])]) {
        await expect
          .poll(() => this.page.evaluate((e) => (window as any).__tauriListening(e), ev))
          .toBe(true);
      }
    }
  }

  /** Waits until the mock chat is mounted and shows `channel`. */
  async waitForChat(channel: string): Promise<void> {
    await expect(this.page.locator('.mock-chat')).toHaveAttribute('data-channel', channel);
  }

  /** Opens `route` the way a clicked desktop toast / Android intent does. */
  async openRoute(route: string): Promise<void> {
    if (this.mode === 'tauri') {
      await this.page.evaluate((r) => (window as any).__tauriEmit('workfort://open-route', r), route);
    } else {
      await this.page.evaluate(
        (r) => window.dispatchEvent(new CustomEvent('workfort:open-route', { detail: r })),
        route,
      );
    }
  }

  /** Pushes one frame on the latest `/ws/shell` socket. */
  sendShellFrame(frame: unknown): void {
    this.wsSend(frame);
  }

  /** Reports the Nexus service as connected or not, the way the server pushes it. */
  setNexusConnected(connected: boolean): void {
    this.nexusConnected = connected;
    this.wsSend({ type: 'services_changed', data: this.serviceEntries() });
  }

  private wsSend(frame: unknown): void {
    const ws = this.sockets.at(-1);
    if (!ws) throw new Error('no /ws/shell socket');
    ws.send(JSON.stringify(frame));
  }

  /** Delivers one critical notification the way this mode receives them. */
  async sendCritical(title: string, body: string): Promise<number> {
    const n: ServerNotification = {
      id: this.nextId++,
      service: 'sharkfin',
      title,
      body,
      urgency: 'critical',
      route: '/chat?channel=A&seq=7',
      read: false,
      created_at: new Date().toISOString(),
    };
    this.notifications.push(n);
    if (this.mode === 'tauri') {
      await this.page.evaluate((p) => (window as any).__tauriEmit('workfort://notification', p), {
        ...n,
        source_id: n.id + 5000,
        channel: 'A',
      });
    } else {
      this.wsSend({ type: 'notification', data: n });
    }
    return n.id;
  }

  /** Handles a read request as the server does: "mark all read" leaves the critical ones. */
  private serverMarkRead(path: string): void {
    const match = /^\/api\/notifications\/(?:(\d+)\/)?read$/.exec(path);
    if (!match) return;
    for (const n of this.notifications) {
      if (match[1] ? n.id === Number(match[1]) : n.urgency !== 'critical') n.read = true;
    }
  }

  /** Whether the server has the notification as read. */
  isReadOnServer(id: number): boolean {
    return this.notifications.some((n) => n.id === id && n.read);
  }

  /** Marks a notification read on the server only, as another device does. */
  markReadElsewhere(id: number): void {
    for (const n of this.notifications) if (n.id === id) n.read = true;
  }

  private newNotification(channel: string, seq: number): ServerNotification {
    const n: ServerNotification = {
      id: this.nextId++,
      service: 'sharkfin',
      title: `#${channel}`,
      body: `message ${seq} in ${channel}`,
      urgency: 'active',
      route: `/chat?channel=${channel}&seq=${seq}`,
      read: false,
      created_at: new Date().toISOString(),
    };
    this.notifications.push(n);
    return n;
  }

  private unreadBadge(): Promise<string | null> {
    return this.page.evaluate(() => document.querySelector('.notification-badge')?.textContent ?? null);
  }

  /**
   * One burst of live traffic: new notifications for channels C and A, a
   * read-receipt, a `services_changed` push (over `/ws/shell`, and in tauri mode
   * also the desktop bridge events), then the 30 s service poll. Resolves once
   * the bell shows the new unread count and the poll was answered.
   */
  async burst(rounds = 3): Promise<void> {
    const items = this.page.locator('.notification-dropdown .notification-item__title');
    const firstTitles = await items.allTextContents();
    for (let r = 0; r < rounds; r++) {
      const before = this.notifications.filter((n) => !n.read).length;
      const c = this.newNotification('C', 10 + r);
      const a = this.newNotification('A', 200 + r);
      this.wsSend({ type: 'notification', data: c });
      this.wsSend({ type: 'notification', data: a });
      if (this.mode === 'tauri') {
        const t = this.newNotification('C', 300 + r);
        await this.page.evaluate(
          (p) => (window as any).__tauriEmit('workfort://notification', p),
          { ...t, channel: 'C' },
        );
      }
      c.read = true;
      this.wsSend({ type: 'notifications_read', data: { read_ids: [c.id] } });
      if (this.mode === 'tauri') {
        await this.page.evaluate(
          (ids) => (window as any).__tauriEmit('workfort://notifications-read', { read_ids: ids }),
          [c.id],
        );
      }
      this.nexusConnected = !this.nexusConnected;
      this.wsSend({ type: 'services_changed', data: this.serviceEntries() });

      const unread = this.notifications.filter((n) => !n.read).length;
      expect(unread).toBeGreaterThan(before);
      await expect.poll(() => this.unreadBadge()).toBe(String(unread));

      const polls = this.servicePolls;
      await this.page.clock.fastForward(31_000);
      await expect.poll(() => this.servicePolls).toBeGreaterThan(polls);
    }
    // The bell's dropdown list took the new notifications too (newest first).
    await expect.poll(() => items.allTextContents()).not.toEqual(firstTitles);
    await expect(items.first()).toHaveText(this.mode === 'tauri' ? '#C' : '#A');
    // Let pending resyncs, microtasks and animation frames run out.
    await this.page.clock.fastForward(1_000);
    await this.page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
  }

  async snapshot(): Promise<Snapshot> {
    return this.page.evaluate(() => {
      const w = window as any;
      const S = w.__chatMock ?? {};
      const root = document.querySelector<HTMLElement>('.mock-chat');
      w.__chatRoot ??= root;
      const list = root?.querySelector<HTMLElement>('.mock-chat__messages');
      const ta = root?.querySelector<HTMLTextAreaElement>('.mock-chat__composer');
      const host = root?.querySelector('mock-shadow-composer');
      const si = host?.shadowRoot?.querySelector<HTMLInputElement>('input') ?? null;
      let focus = document.activeElement?.tagName.toLowerCase() ?? 'none';
      if (document.activeElement === ta) focus = 'composer';
      else if (document.activeElement === host && host?.shadowRoot?.activeElement === si) focus = 'shadow-input';
      return {
        mounts: S.mounts ?? 0,
        unmounts: S.unmounts ?? 0,
        mockOpenChannel: S.openChannel?.length ?? 0,
        mockDeepLink: S.deepLink?.length ?? 0,
        openChannelEvents: w.__events.openChannel,
        deepLinkEvents: w.__events.deepLink,
        highlights: S.highlights?.length ?? 0,
        activeChannel: S.activeChannel ?? null,
        containerConnected: Boolean(S.container?.isConnected),
        sameChatRoot: root !== null && root === w.__chatRoot,
        scrollTop: list?.scrollTop ?? -1,
        windowScrollY: window.scrollY,
        focus,
        textareaSelection: ta ? [ta.selectionStart, ta.selectionEnd] : null,
        shadowSelection: si ? [si.selectionStart ?? -1, si.selectionEnd ?? -1] : null,
        pathname: window.location.pathname,
        search: window.location.search,
        nav: { ...w.__nav },
      } satisfies Snapshot;
    });
  }

  /** Switches the mock chat to `channel`, scrolls its list up and types a draft with a mid-text caret. */
  async prepareComposer(channel: string): Promise<void> {
    const { page } = this;
    await page.locator(`.mock-chat button[data-channel="${channel}"]`).click();
    await this.waitForChat(channel);
    await page.locator('.mock-chat__messages').evaluate((el) => {
      el.scrollTop = 1200;
    });
    await expect.poll(() => page.locator('.mock-chat__messages').evaluate((el) => el.scrollTop)).toBe(1200);
    const composer = page.locator('.mock-chat__composer');
    await composer.fill('');
    await composer.click();
    await page.keyboard.type('hello brave new world');
    // Caret in the middle of "brave": real key presses, not a scripted selection.
    for (let i = 0; i < 13; i++) await page.keyboard.press('ArrowLeft');
    await expect.poll(() => composer.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([8, 8]);
  }

  /** Focuses the input inside the mock's open shadow root with a mid-text caret. */
  async prepareShadowInput(): Promise<void> {
    const { page } = this;
    const input = page.locator('mock-shadow-composer .shadow-input');
    await input.fill('');
    await input.click();
    await page.keyboard.type('draft in shadow');
    for (let i = 0; i < 7; i++) await page.keyboard.press('ArrowLeft');
    await expect
      .poll(() => input.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd]))
      .toEqual([8, 8]);
  }
}

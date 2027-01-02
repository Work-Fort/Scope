// SPDX-License-Identifier: Apache-2.0
/**
 * Real-browser harness for the Scope shell: runs the real `App` from the Vite
 * dev server and stubs only the backend (`/api/*`, `/forts/<fort>/api/*`,
 * `/ws/shell`), the synthetic micro-UI (a Module Federation remote entry) and,
 * in `desktop` mode, the app around the page: its commands (`POST /_host/invoke`)
 * and its events, so that the shell's side of both runs for real
 * (`docs/frontend/host-bridge.md`).
 */
import { readFileSync } from 'node:fs';
import { expect, type Page, type WebSocketRoute } from '@playwright/test';
import { saveSettings } from './settings';

export type Mode = 'web' | 'desktop';

export const FORT = 'home';
export const CHAT_PATH = `/forts/${FORT}/chat`;

const SYNTHETIC_REMOTE_ENTRY = readFileSync(new URL('./fixtures/synthetic-remote-entry.js', import.meta.url), 'utf8');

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

/**
 * The loopback host, inside the page: sets `__WORKFORT_HOST__`, answers
 * `POST /_host/invoke` below the shell, and sends events as the Go host does.
 * `window.__host`:
 * - `calls`: every command so far, `{ cmd, args }`.
 * - `commands[name] = (args) => answer`: the commands of one spec; a thrown string is the app's refusal.
 * - `emit(event, detail)` / `listening(event)`.
 *
 * The shell's settings are at the server (`settings.ts`), as there is no
 * `get_shell_preferences`; `loopback-host.spec.ts` covers the ones that the host keeps.
 */
export function installHostMock(): void {
  const w = window as any;
  const host = (w.__host = {
    calls: [] as { cmd: string; args: any }[],
    commands: {
      check_oidc_session: () => ({ authenticated: true, identity: { role: 'user' } }),
      // Stand-in for the app's own file, which outlives the page.
      get_last_location: () => JSON.parse(localStorage.getItem('__mock_last_location_file') ?? 'null'),
      set_last_location: ({ location }) => localStorage.setItem('__mock_last_location_file', JSON.stringify(location)),
    } as Record<string, (args: any) => unknown>,
    emit: (event: string, detail: unknown) => void window.dispatchEvent(new CustomEvent(event, { detail })),
    listening: (event: string) => (listeners.get(event) ?? 0) > 0,
  });

  const listeners = new Map<string, number>();
  const count = (event: string, by: number) => listeners.set(event, (listeners.get(event) ?? 0) + by);
  const { addEventListener, removeEventListener } = window;
  window.addEventListener = (...args: any[]) => {
    count(args[0], 1);
    return (addEventListener as any).apply(window, args);
  };
  window.removeEventListener = (...args: any[]) => {
    count(args[0], -1);
    return (removeEventListener as any).apply(window, args);
  };

  const network = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (input !== '/_host/invoke') return network(input, init);
    const { command, args } = JSON.parse(String(init!.body));
    host.calls.push({ cmd: command, args });
    try {
      return Response.json((await host.commands[command]?.(args)) ?? null);
    } catch (e) {
      return Response.json({ error: String(e) }, { status: 422 });
    }
  };

  w.__WORKFORT_HOST__ = {
    version: 1,
    transport: 'loopback',
    platform: 'WorkFortAndroid' in w ? 'android' : 'desktop',
    token: 'page-token-of-the-test',
    // Those that the shell asks for before it uses them.
    capabilities: [
      'get_device_bridge_status', 'set_device_kind_enabled', 'set_device_sharing_enabled', 'lend_device_locally', 'take_back_local_device', 'get_last_location', 'set_last_location', 'start_media_download',
      'start_oidc_login', 'start_provider_sign_in',
    ],
  };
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
  sameRemoteRoot: boolean;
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
  /** More forts in that list; the page opens none of their services. */
  otherForts: Record<string, unknown>[] = [];

  constructor(
    readonly page: Page,
    readonly mode: Mode,
  ) {}

  /** Installs probes, backend stubs and (desktop mode) the app. Call before `goto`. */
  async install(): Promise<void> {
    const { page } = this;
    await page.clock.install();
    await page.addInitScript(installProbes);
    await saveSettings(page);
    if (this.mode === 'desktop') await page.addInitScript(installHostMock);

    await page.routeWebSocket(/\/ws\/shell(\?.*)?$/, (ws) => {
      this.sockets.push(ws);
    });

    await page.route(
      (url) => url.pathname === '/api/forts',
      (route) => route.fulfill({ json: [this.fort, ...this.otherForts] }),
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
              body: SYNTHETIC_REMOTE_ENTRY,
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

  /** Waits until the shell shows its nav bar and opened `/ws/shell` (and, in desktop mode, listens to the app). */
  async waitForShell(): Promise<void> {
    await expect(this.page.locator('.notification-bell')).toBeVisible();
    await expect.poll(() => this.sockets.length).toBeGreaterThan(0);
    const android = await this.page.evaluate(() => 'WorkFortAndroid' in window);
    if (this.mode === 'desktop' && !android) {
      await expect.poll(() => this.page.evaluate(() => (window as any).__host.listening('workfort://open-route'))).toBe(true);
    }
  }

  /** Waits until the synthetic remote is mounted and shows `channel`. */
  async waitForRemote(channel: string): Promise<void> {
    await expect(this.page.locator('.synthetic-remote')).toHaveAttribute('data-channel', channel);
  }

  /** Opens `route` the way a clicked desktop toast / Android intent does. */
  async openRoute(route: string): Promise<void> {
    if (this.mode === 'desktop') {
      await this.page.evaluate((r) => (window as any).__host.emit('workfort://open-route', r), route);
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

  /** Delivers one critical notification. */
  async sendCritical(title: string, body: string, { opens = true, minutesAgo = 0 } = {}): Promise<number> {
    const n: ServerNotification = {
      id: this.nextId++,
      service: opens ? 'chat' : 'backup', // the shell knows no app to open for 'backup'
      title,
      body,
      urgency: 'critical',
      ...(opens ? { route: '/chat?channel=A&seq=7' } : {}),
      read: false,
      created_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    };
    this.notifications.push(n);
    const source = opens ? { source_id: n.id + 5000, source_channel: 'A' } : {};
    this.wsSend({ type: 'notification', data: { ...n, ...source } });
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
      service: 'chat',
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
   * read-receipt, a `services_changed` push over `/ws/shell`, then the 30 s service poll. Resolves once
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
      c.read = true;
      this.wsSend({ type: 'notifications_read', data: { read_ids: [c.id] } });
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
    await expect(items.first()).toHaveText('#A');
    // Let pending resyncs, microtasks and animation frames run out.
    await this.page.clock.fastForward(1_000);
    await this.page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
  }

  async snapshot(): Promise<Snapshot> {
    return this.page.evaluate(() => {
      const w = window as any;
      const S = w.__syntheticRemote ?? {};
      const root = document.querySelector<HTMLElement>('.synthetic-remote');
      w.__remoteRoot ??= root;
      const list = root?.querySelector<HTMLElement>('.synthetic-remote__messages');
      const ta = root?.querySelector<HTMLTextAreaElement>('.synthetic-remote__composer');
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
        sameRemoteRoot: root !== null && root === w.__remoteRoot,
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

  /** Switches the synthetic remote to `channel`, scrolls its list up and types a draft with a mid-text caret. */
  async prepareComposer(channel: string): Promise<void> {
    const { page } = this;
    await page.locator(`.synthetic-remote button[data-channel="${channel}"]`).click();
    await this.waitForRemote(channel);
    await page.locator('.synthetic-remote__messages').evaluate((el) => {
      el.scrollTop = 1200;
    });
    await expect.poll(() => page.locator('.synthetic-remote__messages').evaluate((el) => el.scrollTop)).toBe(1200);
    const composer = page.locator('.synthetic-remote__composer');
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

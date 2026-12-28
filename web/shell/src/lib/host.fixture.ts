// SPDX-License-Identifier: Apache-2.0
import { vi } from 'vitest';
import type { WorkFortHost, WorkFortHostBoot } from './host';

/** The Go host as the page sees it: its settings outlive a launch, the page's storage doesn't. */
export class FakeHost {
  readonly settings = new Map<string, string>();
  readonly requests: Array<{ url: string; method: string; headers: Headers; body: unknown }> = [];
  readonly sockets: Array<{ url: string; protocols: unknown }> = [];
  /** Answers commands with this status instead. */
  failing: number | null = null;

  static readonly commands = [
    'get_oidc_session', 'start_fort_login', 'complete_oidc_callback', 'check_oidc_session', 'oidc_logout',
    'cancel_oidc_loopback', 'open_external_url', 'get_shell_preferences', 'set_shell_preferences',
  ];

  readonly calls = (command: string) =>
    this.requests.filter((r) => (r.body as { command?: string } | null)?.command === command)
      .map((r) => (r.body as { args: unknown }).args);

  /** The network below the page. */
  readonly fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : new URL(String(input), window.location.href).href;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
    this.requests.push({ url, method: init?.method ?? 'GET', headers: new Headers(init?.headers), body });
    if (new URL(url).pathname !== '/_host/invoke') return new Response('ok');
    if (this.failing) return Response.json({ error: 'the host is busy' }, { status: this.failing });
    if (body.command === 'get_shell_preferences') return Response.json({ preferences: Object.fromEntries(this.settings) });
    if (body.command === 'set_shell_preferences') {
      for (const [k, v] of Object.entries(body.args.changes as Record<string, string | null>)) {
        if (v === null) this.settings.delete(k);
        else this.settings.set(k, v);
      }
    }
    return Response.json(null);
  });

  /** A new launch: new origin, so empty storage, and fresh modules. */
  launch(boot: Partial<WorkFortHostBoot> = {}): void {
    localStorage.clear();
    sessionStorage.clear();
    vi.resetModules();
    const { sockets } = this;
    vi.stubGlobal('fetch', this.fetch);
    vi.stubGlobal('WebSocket', class {
      static readonly OPEN = 1;
      constructor(url: string | URL, protocols?: unknown) {
        sockets.push({ url: String(url), protocols });
      }
    });
    delete window.__WORKFORT_HOST__;
    window.__WORKFORT_HOST__ = {
      version: 1, transport: 'loopback', platform: 'desktop', token: 'page-token', capabilities: FakeHost.commands, ...boot,
    } as WorkFortHost;
  }

  /** Puts the page back as it was in a browser. */
  static leave(): void {
    vi.unstubAllGlobals();
    delete window.__WORKFORT_HOST__;
    vi.resetModules();
  }
}

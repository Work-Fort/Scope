// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeHost } from './host.fixture';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const nativeOpen = XMLHttpRequest.prototype.open;
afterEach(() => {
  FakeHost.leave();
  XMLHttpRequest.prototype.open = nativeOpen;
  delete window.__TAURI_INTERNALS__;
  vi.restoreAllMocks();
});

describe('loopback host', () => {
  let go: FakeHost;
  beforeEach(() => {
    invoke.mockReset();
    go = new FakeHost();
  });
  const start = async (boot = {}) => {
    go.launch(boot);
    const host = await import('./host');
    host.startHost();
    return host;
  };

  it('is taken over: the page sees what it runs in, but not the token', async () => {
    const host = await start({ pendingCallbackUrl: 'workfort://auth/callback?code=c' });
    expect(window.__WORKFORT_HOST__).toEqual({
      version: 1, transport: 'loopback', platform: 'desktop', capabilities: FakeHost.commands,
    });
    expect(Object.isFrozen(window.__WORKFORT_HOST__)).toBe(true);
    expect(JSON.stringify(host.loopbackHost())).not.toContain('page-token');
    expect([host.isTauri(), host.isNativeApp()]).toEqual([false, true]);
    expect([host.hostHas('open_external_url'), host.hostHas('sudo_approval_answer')]).toEqual([true, false]);
  });

  it('gives the pending callback and route once', async () => {
    const host = await start({ pendingCallbackUrl: 'workfort://auth/callback?code=c', pendingRoute: '/forts/a/chat' });
    expect([host.takePendingCallbackUrl(), host.takePendingCallbackUrl()]).toEqual(['workfort://auth/callback?code=c', '']);
    expect([host.takePendingRoute(), host.takePendingRoute()]).toEqual(['/forts/a/chat', '']);
  });

  it('sends the token with requests to its own origin only', async () => {
    await start();
    const own = window.location.origin;
    await window.fetch('/forts/a/api/x', { method: 'PATCH', headers: { 'If-Match': '"1"' }, body: '{}' });
    await window.fetch(new URL('/y', own));
    await window.fetch(new Request(`${own}/z`, { headers: { Accept: 'text/plain' } }));
    await window.fetch('https://elsewhere.example/x');
    await window.fetch(`http://${window.location.hostname}:1/x`);
    const sent = go.requests.map((r) => r.headers.get('X-Workfort-Loopback'));
    expect(sent).toEqual(['page-token', 'page-token', 'page-token', null, null]);
    expect(go.requests[0].headers.get('If-Match')).toBe('"1"');
    expect(go.requests[2].headers.get('Accept')).toBe('text/plain');
  });

  it('sends the token as a subprotocol of its own WebSockets only', async () => {
    await start();
    new WebSocket(`ws://${window.location.host}/ws/shell`);
    new WebSocket(`ws://${window.location.host}/forts/a/ws/x`, 'mine');
    new WebSocket('wss://elsewhere.example/ws', ['theirs']);
    expect(go.sockets.map((s) => s.protocols)).toEqual([
      ['workfort-loopback', 'workfort-token.page-token'],
      ['workfort-loopback', 'workfort-token.page-token', 'mine'],
      ['theirs'],
    ]);
    expect(WebSocket.OPEN).toBe(1);
  });

  it('sends the token with XMLHttpRequest', async () => {
    const opened: string[] = [];
    XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, _method: string, url: string | URL) {
      opened.push(String(url));
      this.setRequestHeader = (name, value) => void opened.push(`${name}: ${value}`);
    } as typeof nativeOpen;
    await start();
    new XMLHttpRequest().open('POST', '/upload');
    new XMLHttpRequest().open('GET', 'https://elsewhere.example/');
    expect(opened).toEqual(['/upload', 'X-Workfort-Loopback: page-token', 'https://elsewhere.example/']);
  });

  it('runs commands over HTTP, and rejects with the sentence of the host', async () => {
    const host = await start();
    await expect(host.invokeHost('open_external_url', { url: 'https://x.example' })).resolves.toBeNull();
    expect(go.requests[0]).toMatchObject({
      method: 'POST', body: { command: 'open_external_url', args: { url: 'https://x.example' } },
    });
    go.failing = 422;
    await expect(host.invokeHost('open_external_url')).rejects.toBe('the host is busy');
    go.fetch.mockResolvedValueOnce(new Response('refused', { status: 401 }));
    await expect(host.invokeHost('open_external_url')).rejects.toBe('The app refused this (401)');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('leaves fetch and WebSocket to the host adapter: no Tauri shims', async () => {
    await start();
    const { fetch: hostFetch, WebSocket: HostWebSocket } = window;
    const mobile = await import('./mobile');
    mobile.installTauriShims();
    await mobile.tauriShimsReady();
    expect(window.fetch).toBe(hostFetch);
    expect(window.WebSocket).toBe(HostWebSocket);
    expect(window.__WORKFORT_MEDIA__).toBeUndefined();
    const bytes = new Uint8Array([0xff, 0xfe]);
    await window.fetch('/forts/a/api/upload', { method: 'POST', body: bytes });
    expect(go.requests[0].body).toBe(bytes);
  });

  it('offers the provider sign-in of a host that has it', async () => {
    await start();
    (await import('./mobile')).installTauriShims();
    expect(window.__WORKFORT_PROVIDER_SIGNIN__).toBeUndefined();
    await start({ capabilities: ['start_provider_sign_in', 'cancel_provider_sign_in'] });
    (await import('./mobile')).installTauriShims();
    const signIn = window.__WORKFORT_PROVIDER_SIGNIN__!;
    delete window.__WORKFORT_PROVIDER_SIGNIN__;
    await signIn.start({ provider: 'openai-chatgpt', account: 'a' });
    await signIn.cancel();
    expect(go.calls('start_provider_sign_in')).toMatchObject([{ provider: 'openai-chatgpt', account: 'a' }]);
    expect(go.calls('cancel_provider_sign_in')).toHaveLength(1);
  });

  it('opens links that leave the app in the system browser', async () => {
    await start({ platform: 'android' });
    const mobile = await import('./mobile');
    expect([mobile.isAndroid(), mobile.isAndroidApp(), mobile.isTauriDesktop()]).toEqual([false, true, false]);
    mobile.openExternalUrl('https://one.example/');
    await mobile.openOidcUrl('https://two.example/');
    await vi.waitFor(() => expect(go.calls('open_external_url')).toEqual([
      { url: 'https://one.example/' }, { url: 'https://two.example/' },
    ]));
  });

  it('asks for the native session, and not for commands the host lacks', async () => {
    await start();
    const mobile = await import('./mobile');
    await mobile.getOidcSession('home');
    expect(go.calls('get_oidc_session')).toEqual([{ fort: 'home' }]);
    await expect(mobile.getMobileServiceCredentials('home')).resolves.toBeNull();
    expect(go.calls('get_mobile_service_credentials')).toEqual([]);
  });

  it('gives the desktop shell its commands and events', async () => {
    await start({ capabilities: ['desktop_prefs_get', 'start_media_download', 'open_external_url'] });
    const mobile = await import('./mobile');
    expect([mobile.isDesktopApp(), mobile.isTauriDesktop(), mobile.showsMediaDownloads()]).toEqual([true, false, true]);
    await mobile.getDesktopPrefs();
    expect(go.calls('desktop_prefs_get')).toEqual([{}]);

    const seen: unknown[] = [];
    const stop = await mobile.listenTauri('workfort://open-settings', (tab) => seen.push(tab));
    window.dispatchEvent(new CustomEvent('workfort://open-settings', { detail: 'about' }));
    stop();
    window.dispatchEvent(new CustomEvent('workfort://open-settings', { detail: 'late' }));
    expect(seen).toEqual(['about']);

    mobile.installTauriShims();
    const link = document.body.appendChild(document.createElement('a'));
    link.href = '/forts/home/api/sharkfin/media/a?sig=1';
    link.download = '';
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    link.remove();
    expect(click.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(go.calls('start_media_download')).toEqual([{ url: '/forts/home/api/sharkfin/media/a?sig=1' }]));
  });

  it('is no desktop app on Android', async () => {
    await start({ platform: 'android' });
    expect((await import('./mobile')).isDesktopApp()).toBe(false);
  });

  it.each([
    ['a newer version', { version: 2 }], ['another transport', { transport: 'pipe' }],
    ['no token', { token: '' }], ['no capabilities', { capabilities: undefined }], ['an unknown platform', { platform: 'x' }],
  ])('refuses %s, and drops the token', async (_, boot) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const host = await start(boot);
    expect(error).toHaveBeenCalledTimes(1);
    expect(host.isNativeApp()).toBe(false);
    expect(window.__WORKFORT_HOST__).toBeUndefined();
    expect(window.fetch).toBe(go.fetch);
  });
});

describe('Tauri', () => {
  it('stays on its IPC, with its shims', async () => {
    vi.resetModules();
    vi.stubGlobal('fetch', vi.fn());
    vi.stubGlobal('WebSocket', class {});
    window.__TAURI_INTERNALS__ = {};
    invoke.mockReset().mockImplementation(async (cmd: string) =>
      cmd === 'get_media_proxy' ? { port: 9, secret: 's' } : cmd === 'get_ws_proxy_port' ? 7 : 'answer');
    const nativeFetch = window.fetch;
    const host = await import('./host');
    const mobile = await import('./mobile');
    host.startHost();
    expect([host.isTauri(), host.isNativeApp(), host.loopbackHost()]).toEqual([true, true, null]);
    expect(host.hostHas('get_mobile_service_credentials')).toBe(true);
    expect(window.fetch).toBe(nativeFetch);
    await expect(mobile.getOidcSession('home')).resolves.toBe('answer');
    expect(invoke).toHaveBeenCalledWith('get_oidc_session', { fort: 'home' });
    mobile.installTauriShims();
    await mobile.tauriShimsReady();
    expect(window.fetch).not.toBe(nativeFetch);
    expect(window.__WORKFORT_MEDIA__).toBeDefined();
    delete window.__WORKFORT_MEDIA__;
    delete window.__WORKFORT_PROVIDER_SIGNIN__;
  });
});

describe('browser', () => {
  it('has no host', async () => {
    vi.resetModules();
    const host = await import('./host');
    host.startHost();
    expect([host.isTauri(), host.isNativeApp(), host.hostHas('open_external_url')]).toEqual([false, false, false]);
  });
});

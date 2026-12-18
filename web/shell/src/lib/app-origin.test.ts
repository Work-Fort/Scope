// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { isSameAppOrigin, isTauriOrigin, rewriteWsUrl, shouldProxyFetch } from './mobile';

/** The app origin each desktop/mobile WebView serves the shell from. */
const origins = {
  'Linux WebKitGTK / macOS WKWebView': {
    href: 'tauri://localhost/forts/default/chat',
    protocol: 'tauri:',
    hostname: 'localhost',
    host: 'localhost',
  },
  'Windows WebView2 (http)': {
    href: 'http://tauri.localhost/forts/default/chat',
    protocol: 'http:',
    hostname: 'tauri.localhost',
    host: 'tauri.localhost',
  },
  'Windows WebView2 (useHttpsScheme) / Android': {
    href: 'https://tauri.localhost/forts/default/chat',
    protocol: 'https:',
    hostname: 'tauri.localhost',
    host: 'tauri.localhost',
  },
} as const;

describe.each(Object.entries(origins))('%s', (_name, location) => {
  const origin = location.href.slice(0, location.href.indexOf('/forts/'));
  const wsOrigin = origin.replace(/^tauri:\/\/localhost/, 'ws://localhost').replace(/^http/, 'ws');

  it('is a Tauri app origin', () => {
    expect(isTauriOrigin(location)).toBe(true);
  });

  it('treats relative and absolute app URLs as same-origin', () => {
    expect(isSameAppOrigin(new URL('/forts/default/api/x', location.href), location)).toBe(true);
    expect(isSameAppOrigin(new URL(`${origin}/api/forts`), location)).toBe(true);
    expect(isSameAppOrigin(new URL('https://example.com/api/forts'), location)).toBe(false);
    expect(isSameAppOrigin(new URL('http://127.0.0.1:4567/api/forts'), location)).toBe(false);
  });

  it('routes non-GET fort API calls through proxy_http', () => {
    const api = new URL('/forts/default/api/sharkfin/messages?x=1', location.href);
    expect(shouldProxyFetch(api, 'POST', location)).toBe(true);
    expect(shouldProxyFetch(api, 'delete', location)).toBe(true);
    expect(shouldProxyFetch(new URL('/api/forts', location.href), 'PUT', location)).toBe(true);
    expect(shouldProxyFetch(api, 'GET', location)).toBe(false);
    expect(shouldProxyFetch(api, 'HEAD', location)).toBe(false);
    expect(shouldProxyFetch(new URL('/assets/app.js', location.href), 'POST', location)).toBe(false);
    expect(
      shouldProxyFetch(new URL('https://example.com/forts/default/api/x'), 'POST', location),
    ).toBe(false);
  });

  it('rewrites fort WebSockets to the loopback proxy', () => {
    expect(rewriteWsUrl(`${wsOrigin}/forts/default/ws?t=1`, location, 4321)).toBe(
      'ws://127.0.0.1:4321/forts/default/ws?t=1',
    );
    // A `tauri.localhost` socket is always the app's.
    expect(rewriteWsUrl('wss://tauri.localhost/forts/a/ws', location, 4321)).toBe(
      'ws://127.0.0.1:4321/forts/a/ws',
    );
    expect(rewriteWsUrl(`${wsOrigin}/other`, location, 4321)).toBe(`${wsOrigin}/other`);
    expect(rewriteWsUrl('wss://example.com/forts/a/ws', location, 4321)).toBe(
      'wss://example.com/forts/a/ws',
    );
    expect(rewriteWsUrl(`${wsOrigin}/forts/a/ws`, location, 0)).toBe(`${wsOrigin}/forts/a/ws`);
  });
});

describe('non-Tauri origins', () => {
  const dev = {
    href: 'http://localhost:5173/',
    protocol: 'http:',
    hostname: 'localhost',
    host: 'localhost:5173',
  };

  it('are not app origins and keep WebSockets as-is', () => {
    expect(isTauriOrigin(dev)).toBe(false);
    expect(rewriteWsUrl('ws://localhost:5173/forts/a/ws', dev, 4321)).toBe(
      'ws://localhost:5173/forts/a/ws',
    );
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  checkSession: vi.fn(),
  fetchNotifications: vi.fn(() => Promise.resolve()),
  tauri: false,
}));

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  fetchServices: vi.fn((fort: string) => Promise.resolve({ fort, services: [], conflicts: [] })),
  fetchFortTheme: vi.fn(() => Promise.resolve(null)),
  checkSession: mocks.checkSession,
}));
vi.mock('./notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./notifications')>()),
  fetchNotifications: mocks.fetchNotifications,
}));
vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isTauri: () => mocks.tauri,
  isNativeApp: () => mocks.tauri,
  isAndroid: () => false,
  getServiceBadges: () => Promise.resolve({}),
  checkOidcSession: () => Promise.resolve({ authenticated: false }),
}));

import { isSessionChecked, startPolling, stopPolling } from './services';

const sockets: Array<{ onclose: (() => void) | null; close(): void }> = [];
const signedIn = { authenticated: true, role: 'user' };
const signedOut = { authenticated: false, role: null };

describe('live updates in the browser', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sockets.length = 0;
    mocks.fetchNotifications.mockClear();
    mocks.tauri = false;
    vi.stubGlobal('WebSocket', class {
      onclose: (() => void) | null = null;
      constructor() { sockets.push(this); }
      close() {}
    });
  });
  afterEach(() => {
    stopPolling();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const settle = () => vi.advanceTimersByTimeAsync(1);

  it('start with the session, not before sign-in', async () => {
    mocks.checkSession.mockResolvedValue(signedOut);
    startPolling('home');
    await settle();
    expect(isSessionChecked()).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sockets).toHaveLength(0);
    expect(mocks.fetchNotifications).not.toHaveBeenCalled();

    // The sign-in form polls the fort again when it is done.
    mocks.checkSession.mockResolvedValue(signedIn);
    startPolling('home');
    await settle();
    expect(sockets).toHaveLength(1);
    expect(mocks.fetchNotifications).toHaveBeenCalledTimes(1);
  });

  it('wait for a new session after theirs ended', async () => {
    mocks.checkSession.mockResolvedValue(signedIn);
    startPolling('home');
    await settle();
    expect(sockets).toHaveLength(1);

    mocks.checkSession.mockResolvedValue(signedOut);
    sockets[0].onclose?.();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);

    mocks.checkSession.mockResolvedValue(signedIn);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets).toHaveLength(2);
    expect(mocks.fetchNotifications).toHaveBeenCalledTimes(2);
  });

  it('stay off when the fort was left during the session check', async () => {
    let answer = (_: typeof signedIn) => {};
    mocks.checkSession.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    startPolling('home');
    await settle();
    stopPolling();
    answer(signedIn);
    await settle();
    expect(sockets).toHaveLength(0);
  });

  it('start at once in the desktop app', async () => {
    mocks.tauri = true;
    mocks.checkSession.mockResolvedValue(signedOut);
    startPolling('home');
    expect(sockets).toHaveLength(1);
    expect(mocks.fetchNotifications).toHaveBeenCalledTimes(1);
  });
});

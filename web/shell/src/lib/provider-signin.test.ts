import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.fn();

const params = { provider: 'openai-chatgpt', account: 'my account' };

/** Loads a fresh copy of the shims, as on a page load. */
async function installShims() {
  vi.resetModules();
  (await import('./mobile')).installTauriShims();
  return window.__WORKFORT_PROVIDER_SIGNIN__;
}

describe('window.__WORKFORT_PROVIDER_SIGNIN__', () => {
  const { fetch, WebSocket, open } = window;

  beforeEach(() => {
    invoke.mockReset().mockResolvedValue({ port: 4567, secret: 's3cret' });
    window.history.replaceState(null, '', '/forts/my%20fort/hive/accounts');
  });

  afterEach(() => {
    Object.assign(window, { fetch, WebSocket, open });
    delete window.__WORKFORT_PROVIDER_SIGNIN__;
    delete window.__TAURI_INTERNALS__;
    delete window.WorkFortAndroid;
    vi.restoreAllMocks();
  });

  it('is missing in a browser and on Android', async () => {
    expect(await installShims()).toBeUndefined();
    window.__TAURI_INTERNALS__ = { invoke };
    window.WorkFortAndroid = {} as typeof window.WorkFortAndroid;
    expect(await installShims()).toBeUndefined();
  });

  it('passes the fort and the account to Rust and returns the status', async () => {
    window.__TAURI_INTERNALS__ = { invoke };
    const signin = (await installShims())!;
    expect(signin.providers).toEqual(['openai-chatgpt']);

    const failed = { status: 'failed', reason: 'because' };
    invoke.mockResolvedValue(failed);
    expect(await signin.start(params)).toEqual(failed);
    expect(invoke.mock.lastCall?.slice(0, 2)).toEqual([
      'start_provider_sign_in',
      { fort: 'my%20fort', ...params },
    ]);

    await signin.cancel();
    expect(invoke.mock.lastCall?.[0]).toBe('cancel_provider_sign_in');
  });

  it('never rejects', async () => {
    window.__TAURI_INTERNALS__ = { invoke };
    const signin = (await installShims())!;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    invoke.mockRejectedValue(new Error('no such command'));
    expect((await signin.start(params)).status).toBe('failed');
    await expect(signin.cancel()).resolves.toBeUndefined();
  });
});

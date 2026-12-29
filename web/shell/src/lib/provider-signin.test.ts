import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enterNative, leaveNative } from './native.fixture';

vi.mock('./host', async (original) => (await import('./native.fixture')).hostWithNative(original));

const invoke = vi.fn();

const params = { provider: 'openai-chatgpt', account: 'my account' };

/** Loads the page again. */
async function install() {
  vi.resetModules();
  (await import('./mobile')).installHostPage();
  return window.__WORKFORT_PROVIDER_SIGNIN__;
}

describe('window.__WORKFORT_PROVIDER_SIGNIN__', () => {
  const { fetch, WebSocket, open } = window;

  beforeEach(() => {
    invoke.mockReset().mockResolvedValue(null);
    window.history.replaceState(null, '', '/forts/my%20fort/hive/accounts');
  });

  afterEach(() => {
    Object.assign(window, { fetch, WebSocket, open });
    delete window.__WORKFORT_PROVIDER_SIGNIN__;
    leaveNative();
    delete window.WorkFortAndroid;
    vi.restoreAllMocks();
  });

  it('is missing in a browser and on Android', async () => {
    expect(await install()).toBeUndefined();
    enterNative(invoke, { capabilities: ['open_external_url'] });
    window.WorkFortAndroid = {} as typeof window.WorkFortAndroid;
    expect(await install()).toBeUndefined();
  });

  it('passes the fort and the account to the app and returns the status', async () => {
    enterNative(invoke);
    const signin = (await install())!;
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
    enterNative(invoke);
    const signin = (await install())!;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    invoke.mockRejectedValue(new Error('no such command'));
    expect((await signin.start(params)).status).toBe('failed');
    await expect(signin.cancel()).resolves.toBeUndefined();
  });
});

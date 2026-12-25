import { afterEach, describe, expect, it, vi } from 'vitest';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)';
const media = 'http://127.0.0.1:4567/forts/default/api/sharkfin/media/att_1?exp=1&disp=attachment&sig=a';

describe('the iOS app', () => {
  const invoke = vi.fn();
  const { fetch, WebSocket } = window;

  const on = async (userAgent: string, maxTouchPoints: number) => {
    vi.stubGlobal('navigator', { userAgent, maxTouchPoints });
    window.__TAURI_INTERNALS__ = { invoke };
    vi.resetModules();
    return import('./mobile');
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    Object.assign(window, { fetch, WebSocket });
    delete window.__TAURI_INTERNALS__;
    delete window.WorkFortAndroid;
    delete window.__WORKFORT_MEDIA__;
  });

  it('is not a desktop app, but shows downloads', async () => {
    const platform = async (userAgent: string, touch: number) => {
      const m = await on(userAgent, touch);
      return [m.isTauriIos(), m.isTauriDesktop(), m.showsMediaDownloads()];
    };
    expect(await platform(IPHONE, 5)).toEqual([true, false, true]);
    expect(await platform(MAC, 5), 'iPad with a desktop user agent').toEqual([true, false, true]);
    expect(await platform(MAC, 0)).toEqual([false, true, true]);
    window.WorkFortAndroid = {} as typeof window.WorkFortAndroid;
    expect(await platform('Mozilla/5.0 (Linux; Android 16)', 5)).toEqual([false, false, false]);
  });

  it('hands media files to Rust, which can’t catch the navigation there', async () => {
    invoke.mockImplementation(async (cmd: string) => (cmd === 'get_media_proxy' ? { port: 4567, secret: 's3cret' } : 0));
    const shims = await on(IPHONE, 5);
    shims.installTauriShims();
    await shims.tauriShimsReady();
    const a = document.createElement('a');
    a.href = media;
    a.target = '_blank';
    document.body.append(a);
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    a.remove();
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith('open_link', { url: media }, undefined));
  });
});

import { afterAll, describe, expect, it, vi } from 'vitest';

// Its own file: the shims install document-wide handlers.
const media =
  'http://127.0.0.1:4567/forts/default/api/sharkfin/media/att_1?exp=1&disp=attachment&sig=a';

describe('installTauriShims on Android', () => {
  const invoke = vi.fn();
  const { fetch, WebSocket, open } = window;

  afterAll(() => {
    Object.assign(window, { fetch, WebSocket, open });
    delete window.__TAURI_INTERNALS__;
    delete window.WorkFortAndroid;
    delete window.__WORKFORT_MEDIA__;
  });

  it('sends leaving links and media files to Rust’s link rules', async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === 'get_media_proxy') return { port: 4567, secret: 's3cret' };
      return cmd === 'open_link' ? 'save_media' : 0;
    });
    window.__TAURI_INTERNALS__ = { invoke };
    window.WorkFortAndroid = {} as typeof window.WorkFortAndroid;
    vi.resetModules();
    const shims = await import('./mobile');
    shims.installTauriShims();
    await shims.tauriShimsReady();

    const a = document.createElement('a');
    a.href = media;
    a.target = '_blank';
    document.body.append(a);
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    window.open('https://example.com/x');

    const linkCalls = () =>
      invoke.mock.calls.filter(([cmd]) => cmd === 'open_link').map(([, args]) => args);
    await vi.waitFor(() =>
      expect(linkCalls()).toEqual([{ url: media }, { url: 'https://example.com/x' }]),
    );
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import App from './app';

class FakeSocket extends EventTarget {
  static OPEN = 1;
  readyState = 0;
  close() {}
  send() {}
}

function stubApi(forts: Array<{ name: string; local: boolean }>) {
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/forts') return Promise.resolve(Response.json(forts));
      return Promise.resolve(new Response('{}', { status: 404 }));
    }),
  );
}

describe('App routing', () => {
  let dispose: (() => void) | undefined;

  const start = (path: string) => {
    window.history.replaceState(null, '', path);
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <App />, root);
  };

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
  });

  it('lists the forts and opens the one picked', async () => {
    stubApi([
      { name: 'alpha', local: true },
      { name: 'beta', local: false },
    ]);
    start('/');
    await vi.waitFor(() => expect(document.querySelectorAll('void-list-item')).toHaveLength(2));
    const items = [...document.querySelectorAll('void-list-item')];
    expect(items.map((el) => el.textContent)).toEqual(['alpha', 'beta']);

    items[1].dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await vi.waitFor(() => expect(window.location.pathname).toBe('/forts/beta'));
    await vi.waitFor(() => expect(document.querySelector('.fort-picker')).toBeNull());
    // The fort shell mounts: no session, so it asks to sign in.
    await vi.waitFor(() => expect(document.querySelector('form void-input')).not.toBeNull());
  });

  it('goes straight to the only fort', async () => {
    stubApi([{ name: 'solo', local: true }]);
    start('/');
    await vi.waitFor(() => expect(window.location.pathname).toBe('/forts/solo'));
    expect(document.querySelector('.fort-picker')).toBeNull();
  });
});

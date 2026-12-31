// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@voidable/ui';

class FakeSocket extends EventTarget {
  static OPEN = 1;
  readyState = 0;
  close() {}
  send() {}
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('shell startup', () => {
  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = '<div id="app"></div>';
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
      String(input) === '/api/forts'
        ? Response.json([{ name: 'alpha', local: true }, { name: 'beta', local: false }])
        : new Response('{}', { status: 404 })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('colours <void-code> of any app once idle, without a fort notice being opened', async () => {
    let idle: (() => void) | undefined;
    vi.stubGlobal('requestIdleCallback', vi.fn((run: () => void) => { idle = run; return 1; }));
    // Not in the shell's own tree, as in a hosted app.
    const code = document.createElement('void-code');
    code.setAttribute('language', 'json');
    code.innerHTML = '<pre><code>{"a": 1}</code></pre>';
    document.body.append(code);

    await import('./main');
    await vi.waitFor(() => expect(idle).toBeDefined());
    await tick();
    expect(code.querySelector('span[class]')).toBeNull();

    idle!();
    await vi.waitFor(() => expect(code.querySelector('pre span[class]')).not.toBeNull(), 5000);
    expect(code.textContent).toBe('{"a": 1}');
    expect(document.querySelector('.fort-report')).toBeNull();
  });
});

describe('loadHighlightWhenIdle', () => {
  afterEach(() => {
    vi.doUnmock('./lib/highlight');
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('loads the highlighter after a short delay without requestIdleCallback', async () => {
    vi.resetModules();
    vi.stubGlobal('requestIdleCallback', undefined);
    const loaded = vi.fn();
    vi.doMock('./lib/highlight', () => { loaded(); return {}; });
    const { loadHighlightWhenIdle } = await import('./lib/highlight-idle');
    loadHighlightWhenIdle();
    expect(loaded).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(loaded).toHaveBeenCalledOnce());
  });

  it('ignores a highlighter that cannot be loaded', async () => {
    vi.resetModules();
    let idle: (() => void) | undefined;
    vi.stubGlobal('requestIdleCallback', (run: () => void) => { idle = run; return 1; });
    const loaded = vi.fn();
    vi.doMock('./lib/highlight', () => { loaded(); throw new Error('offline'); });
    // Vitest fails the run on an unhandled rejection.
    const { loadHighlightWhenIdle } = await import('./lib/highlight-idle');
    loadHighlightWhenIdle();
    idle!();
    await vi.waitFor(() => expect(loaded).toHaveBeenCalled());
    await tick();
  });
});

// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import LoadingView, { SLOW_AFTER_MS } from './loading-view';

const SLOW = 'Still loading — this can take a moment on a slow connection.';

describe('LoadingView', () => {
  let dispose: (() => void) | undefined;
  const root = () => document.querySelector<HTMLElement>('#root')!;
  const status = () => root().querySelector('.loading-view__text')!;
  const button = () => root().querySelector('void-button');
  const mount = (view: () => ReturnType<typeof LoadingView>) => {
    document.body.innerHTML = '<div id="root"></div>';
    dispose = render(view, root());
    flush();
  };
  const pass = (ms: number) => {
    vi.advanceTimersByTime(ms);
    flush();
  };

  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('names what is loading, beside a spinner, and announces it politely', () => {
    mount(() => <LoadingView label="Chat" />);
    expect(status().textContent).toBe('Loading Chat…');
    expect(status().getAttribute('role')).toBe('status');
    expect(status().getAttribute('aria-live')).toBe('polite');
    expect(root().querySelector('void-spinner')).not.toBeNull();
    expect(root().querySelector('[style*="200px"]')).toBeNull();
    expect(button()).toBeNull();
  });

  it('says that it is still loading, with a bordered Reload button, only after the delay', () => {
    mount(() => <LoadingView label="Chat" />);
    pass(SLOW_AFTER_MS - 1);
    expect(root().textContent).not.toContain(SLOW);
    expect(button()).toBeNull();
    pass(1);
    expect(status().textContent).toBe(`Loading Chat…${SLOW}`);
    expect(button()!.textContent!.trim()).toBe('Reload');
    expect(button()!.getAttribute('variant')).toBe('outline');
    // Not read out with the status text.
    expect(status().contains(button())).toBe(false);
  });

  it('reloads when Reload is pressed', () => {
    const onReload = vi.fn();
    mount(() => <LoadingView label="Chat" slowAfterMs={100} onReload={onReload} />);
    pass(100);
    button()!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('leaves no timer behind when it goes away', () => {
    mount(() => <LoadingView label="Chat" />);
    expect(vi.getTimerCount()).toBe(1);
    dispose!();
    dispose = undefined;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the notice back where the page has its own, and still shows the extra', () => {
    mount(() => <LoadingView label="home" slowAfterMs={100} slowNotice={false} slowExtra={<a href="/x">Way out</a>} />);
    expect(root().querySelector('a')).toBeNull();
    pass(100);
    expect(status().textContent).toBe('Loading home…');
    expect(button()).toBeNull();
    expect(root().querySelector('a')!.textContent).toBe('Way out');
  });
});

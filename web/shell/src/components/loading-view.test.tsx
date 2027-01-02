// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import LoadingView, { SLOW_AFTER_MS } from './loading-view';

const SLOW = 'Still loading. This can take a moment on a slow connection.';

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
    expect(status().textContent).toBe('Loading Chat');
    expect(status().getAttribute('role')).toBe('status');
    expect(status().getAttribute('aria-live')).toBe('polite');
    expect(root().querySelector('void-spinner')).not.toBeNull();
    expect(root().querySelector('.loading-view__icon img')).not.toBeNull();
    expect(root().querySelector('void-skeleton')).toBeNull();
    expect(button()).toBeNull();
  });

  it('says that it is still loading, with a bordered Reload button, only after the delay', () => {
    mount(() => <LoadingView label="Chat" />);
    pass(SLOW_AFTER_MS - 1);
    expect(root().textContent).not.toContain(SLOW);
    expect(button()).toBeNull();
    pass(1);
    expect(status().textContent).toBe(`Loading Chat${SLOW}`);
    expect(button()!.textContent!.trim()).toBe('Reload');
    expect(button()!.getAttribute('variant')).toBe('outline');
    // Read out once, with the name: the sentence that is seen is hidden from screen readers.
    const seen = root().querySelector('[data-loading-slow] p')!;
    expect(seen.textContent).toBe(SLOW);
    expect(seen.getAttribute('aria-hidden')).toBe('true');
    expect(status().contains(button())).toBe(false);
  });

  it('shows shapes in place of the icon and the spinner, and still announces the name', () => {
    mount(() => <LoadingView label="Chat" shapes={<void-skeleton />} />);
    expect(root().querySelector('.loading-view__shapes')!.getAttribute('aria-hidden')).toBe('true');
    expect(root().querySelector('void-skeleton')).not.toBeNull();
    expect(root().querySelector('.loading-view__icon')).toBeNull();
    expect(root().querySelector('void-spinner')).toBeNull();
    expect(status().textContent).toBe('Loading Chat');
    pass(SLOW_AFTER_MS);
    expect(button()).not.toBeNull();
  });

  it('waits before it shows, but not again when it follows another one', () => {
    const delay = () => parseInt(root().querySelector<HTMLElement>('[data-loading-view]')!.style.animationDelay, 10);
    // Past the views of the tests before: each starts its clock at 0.
    pass(60_000);
    mount(() => <LoadingView label="home" />);
    expect(delay()).toBe(200);
    pass(1_000);
    dispose!();
    mount(() => <LoadingView label="Files" />);
    expect(delay()).toBe(-800);
    dispose!();
    pass(1_000);
    mount(() => <LoadingView label="Files" />);
    expect(delay()).toBe(200);
  });

  it('shows at once as the first on a page, and so does the one that follows', () => {
    const delay = () => parseInt(root().querySelector<HTMLElement>('[data-loading-view]')!.style.animationDelay, 10);
    pass(120_000);
    mount(() => <LoadingView label="home" atOnce />);
    // The 200 ms of fading in are over too.
    expect(delay()).toBe(-200);
    pass(50);
    dispose!();
    mount(() => <LoadingView label="Files" />);
    expect(delay()).toBe(-250);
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
    expect(status().textContent).toBe('Loading home');
    expect(button()).toBeNull();
    expect(root().querySelector('a')!.textContent).toBe('Way out');
  });
});

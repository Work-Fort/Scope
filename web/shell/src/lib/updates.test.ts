import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { banners } from '../stores/banners';
import { installUpdateHandler, isShellBusyForReload } from './updates';

function announce(service: string, uiHash: string): void {
  window.dispatchEvent(
    new CustomEvent('workfort:update-available', { detail: { service, ui_hash: uiHash } }),
  );
}

function bannerFor(service: string) {
  return banners().find((b) => b.key === `update:${service}`);
}

describe('update handler', () => {
  let reload: ReturnType<typeof vi.fn<() => void>>;
  let uninstall: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    history.replaceState(null, '');
    document.body.innerHTML = '';
    reload = vi.fn<() => void>();
    uninstall = installUpdateHandler({ reload });
  });

  afterEach(() => {
    uninstall();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('reloads shortly after an update when the shell is idle', () => {
    announce('sharkfin', 'h1');
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload again for the same build on the page that the reload brought', () => {
    history.replaceState({ router: 1 }, '');
    announce('sharkfin', 'h1');
    vi.advanceTimersByTime(300);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(history.state).toMatchObject({ router: 1 });

    uninstall(); // the browser keeps `history.state` over the reload
    uninstall = installUpdateHandler({ reload });
    announce('sharkfin', 'h1');
    vi.advanceTimersByTime(10_000);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(bannerFor('sharkfin')?.details).toContain('Reload when ready');
    announce('sharkfin', 'h2');
    vi.advanceTimersByTime(10_000);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('defers while busy, then reloads exactly once when settled', () => {
    const drawer = document.createElement('void-drawer');
    drawer.setAttribute('open', '');
    document.body.append(drawer);
    expect(isShellBusyForReload()).toBe(true);

    announce('sharkfin', 'h1');
    expect(bannerFor('sharkfin')?.details).toContain('automatically');
    vi.advanceTimersByTime(6000);
    expect(reload).not.toHaveBeenCalled();

    drawer.remove();
    vi.advanceTimersByTime(2000);
    expect(reload).toHaveBeenCalledTimes(1);

    // Timers and listeners are cleared after the reload.
    vi.advanceTimersByTime(10000);
    document.dispatchEvent(new Event('visibilitychange'));
    vi.runOnlyPendingTimers();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('re-checks on focusout and visibilitychange', () => {
    const busy = document.createElement('div');
    busy.dataset.wfBusy = 'true';
    document.body.append(busy);

    announce('sharkfin', 'h1');
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(0);
    expect(reload).not.toHaveBeenCalled();

    busy.remove();
    document.dispatchEvent(new FocusEvent('focusout'));
    vi.advanceTimersByTime(0);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('tracks multiple pending services and dedupes them after the reload', () => {
    const dialog = document.createElement('dialog');
    dialog.setAttribute('open', '');
    document.body.append(dialog);

    announce('sharkfin', 'h1');
    announce('hive', 'h2');
    expect(bannerFor('sharkfin')).toBeTruthy();
    expect(bannerFor('hive')).toBeTruthy();

    dialog.remove();
    vi.advanceTimersByTime(2000);
    expect(reload).toHaveBeenCalledTimes(1);

    // Same builds announced again after the reload: no second auto-reload.
    announce('sharkfin', 'h1');
    announce('hive', 'h2');
    vi.advanceTimersByTime(10000);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(bannerFor('hive')?.details).toContain('Reload when ready.');
  });

  it('manual Reload clears the deferred watch', () => {
    const busy = document.createElement('div');
    busy.dataset.wfBusy = 'true';
    document.body.append(busy);

    announce('sharkfin', 'h1');
    bannerFor('sharkfin')?.onAction?.();
    expect(reload).toHaveBeenCalledTimes(1);

    busy.remove();
    vi.advanceTimersByTime(10000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('defers while an input inside an open shadow root holds text', () => {
    const host = document.createElement('void-a2ui-surface');
    document.body.append(host);
    const inner = document.createElement('div');
    host.attachShadow({ mode: 'open' }).append(inner);
    const nested = inner.attachShadow({ mode: 'open' });
    const field = document.createElement('textarea');
    field.getBoundingClientRect = () => ({ width: 10, height: 10 }) as DOMRect;
    field.value = 'half an answer';
    nested.append(field);
    expect(isShellBusyForReload()).toBe(true);

    announce('sharkfin', 'h1');
    vi.advanceTimersByTime(6000);
    expect(reload).not.toHaveBeenCalled();

    field.value = '';
    vi.advanceTimersByTime(2000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('sees busy markers and open dialogs inside open shadow roots', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<div data-wf-busy="true"></div>';
    expect(isShellBusyForReload()).toBe(true);
    shadow.innerHTML = '<void-dialog open></void-dialog>';
    expect(isShellBusyForReload()).toBe(true);
    shadow.innerHTML = '<div data-wf-busy="false"></div>';
    expect(isShellBusyForReload()).toBe(false);
  });
});

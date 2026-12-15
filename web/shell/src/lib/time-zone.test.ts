import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const EVENT = 'workfort:time-zone';

const listeners: Array<[string, EventListenerOrEventListenerObject]> = [];
let seen: unknown[] = [];

async function load() {
  vi.resetModules();
  return import('./time-zone');
}

function host(displayZone: string | null) {
  return { systemOffsetMinutes: 0, systemZone: null, displayZone };
}

function published() {
  return [window.__WORKFORT_TIME_ZONE__, document.documentElement.dataset.timeZone];
}

beforeEach(() => {
  seen = [];
  invoke.mockReset();
  window.__TAURI_INTERNALS__ = {};
  // Fake only the hourly re-check, so no interval outlives its test.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, 'addEventListener').mockImplementation(
    (type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      listeners.push([type, fn]);
      add(type, fn, opts);
    },
  );
  window.addEventListener(EVENT, (e) => seen.push((e as CustomEvent).detail));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const [type, fn] of listeners.splice(0)) window.removeEventListener(type, fn);
  delete window.__TAURI_INTERNALS__;
  delete window.WorkFortAndroid;
  delete window.__WORKFORT_TIME_ZONE__;
  delete document.documentElement.dataset.timeZone;
});

describe('installTimeZone', () => {
  it('sends the WebView offset and publishes the zone the host returns', async () => {
    vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(420);
    invoke.mockResolvedValue(host('Etc/GMT+6'));
    const tz = await load();
    tz.installTimeZone();
    await tz.timeZoneReady();

    expect(invoke).toHaveBeenCalledWith('get_host_time_zone', { webviewOffsetMinutes: 420 });
    expect(published()).toEqual(['Etc/GMT+6', 'Etc/GMT+6']);
    expect(seen).toEqual([{ timeZone: 'Etc/GMT+6' }]);
  });

  it.each([
    ['the WebView agrees', host(null)],
    ['the system offset is unknown', null],
    ['Intl cannot use the zone', host('Not/AZone')],
  ])('publishes nothing when %s', async (_name, result) => {
    invoke.mockResolvedValue(result);
    const tz = await load();
    tz.installTimeZone();
    await tz.timeZoneReady();

    expect(invoke).toHaveBeenCalled();
    expect(published()).toEqual([undefined, undefined]);
    expect(seen).toEqual([]);
  });

  it('re-checks on focus and hourly, dispatching only on change', async () => {
    invoke.mockResolvedValue(host('Etc/GMT+6'));
    const tz = await load();
    tz.installTimeZone();
    await tz.timeZoneReady();

    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(seen).toHaveLength(1);

    invoke.mockResolvedValue(host('Etc/GMT+7'));
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(published()).toEqual(['Etc/GMT+7', 'Etc/GMT+7']));

    invoke.mockResolvedValue(host(null));
    vi.advanceTimersByTime(60 * 60 * 1000);
    await vi.waitFor(() => expect(published()).toEqual([undefined, undefined]));
    expect(seen).toEqual([{ timeZone: 'Etc/GMT+6' }, { timeZone: 'Etc/GMT+7' }, {}]);
  });

  it('keeps the last zone and still resolves when the command fails', async () => {
    invoke.mockRejectedValue(new Error('no such command'));
    const tz = await load();
    tz.publishTimeZone('Etc/GMT+6');
    tz.installTimeZone();
    await tz.timeZoneReady();
    expect(published()).toEqual(['Etc/GMT+6', 'Etc/GMT+6']);
  });

  it('does nothing in a browser or on Android', async () => {
    delete window.__TAURI_INTERNALS__;
    const browser = await load();
    browser.installTimeZone();
    await browser.timeZoneReady();

    window.__TAURI_INTERNALS__ = {};
    window.WorkFortAndroid = {} as typeof window.WorkFortAndroid;
    const android = await load();
    android.installTimeZone();
    await android.timeZoneReady();

    expect(invoke).not.toHaveBeenCalled();
  });
});

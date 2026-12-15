import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

const EVENT = 'workfort:hour-cycle';

// The module keeps state and window listeners: load a fresh copy per test and
// drop the previous copy's listeners.
const listeners: Array<[string, EventListenerOrEventListenerObject]> = [];
let seen: unknown[] = [];

async function load() {
  vi.resetModules();
  return import('./hour-cycle');
}

/** Listens like a service remote, i.e. registered after the shell's handler. */
function listenAsRemote() {
  window.addEventListener(EVENT, (e) => seen.push((e as CustomEvent).detail));
}

function published() {
  return [window.__WORKFORT_HOUR_CYCLE__, document.documentElement.dataset.hourCycle];
}

/** What the Android bridge does when the system clock format changes. */
function nativeChange(hourCycle: 'h12' | 'h23') {
  window.__WORKFORT_HOUR_CYCLE__ = hourCycle;
  document.documentElement.dataset.hourCycle = hourCycle;
  window.dispatchEvent(
    new CustomEvent(EVENT, { detail: { hourCycle, is24Hour: hourCycle === 'h23' } }),
  );
}

beforeEach(() => {
  seen = [];
  localStorage.clear();
  invoke.mockReset();
  window.__TAURI_INTERNALS__ = {};
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, 'addEventListener').mockImplementation(
    (type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      listeners.push([type, fn]);
      add(type, fn, opts);
    },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const [type, fn] of listeners.splice(0)) window.removeEventListener(type, fn);
  delete window.__TAURI_INTERNALS__;
  delete window.__WORKFORT_HOUR_CYCLE__;
  delete document.documentElement.dataset.hourCycle;
});

describe('system hour cycle', () => {
  it.each(['h23', 'h12'] as const)('publishes the OS value %s before remotes mount', async (os) => {
    invoke.mockResolvedValue(os);
    const hc = await load();
    hc.installHourCycle();
    listenAsRemote();
    await hc.hourCycleReady();

    expect(invoke).toHaveBeenCalledWith('get_system_hour_cycle');
    expect(published()).toEqual([os, os]);
    expect(seen).toEqual([{ hourCycle: os, is24Hour: os === 'h23' }]);
  });

  it.each([null, 'nonsense'])('publishes nothing when the OS value is %s', async (os) => {
    invoke.mockResolvedValue(os);
    const hc = await load();
    hc.installHourCycle();
    listenAsRemote();
    await hc.hourCycleReady();

    expect(published()).toEqual([undefined, undefined]);
    expect(seen).toEqual([]);
  });

  it('does not block remotes when detection fails or hangs', async () => {
    invoke.mockRejectedValue(new Error('no such command'));
    const failing = await load();
    failing.installHourCycle();
    await failing.hourCycleReady();
    expect(published()).toEqual([undefined, undefined]);

    vi.useFakeTimers();
    invoke.mockReturnValue(new Promise(() => {}));
    const hanging = await load();
    hanging.installHourCycle();
    const ready = vi.fn();
    void hanging.hourCycleReady().then(ready);
    await vi.advanceTimersByTimeAsync(500);
    expect(ready).toHaveBeenCalled();
  });

  it('does not ask the OS in a browser', async () => {
    delete window.__TAURI_INTERNALS__;
    const hc = await load();
    hc.installHourCycle();
    await hc.hourCycleReady();
    expect(invoke).not.toHaveBeenCalled();
    expect(published()).toEqual([undefined, undefined]);
  });
});

describe('clock override', () => {
  it('wins over the system value, including one that arrives later', async () => {
    localStorage.setItem('wf-clock', 'h23');
    invoke.mockResolvedValue('h12');
    const hc = await load();
    hc.installHourCycle();
    expect(published()).toEqual(['h23', 'h23']);
    listenAsRemote();
    await hc.hourCycleReady();

    expect(hc.systemHourCycle()).toBe('h12');
    expect(published()).toEqual(['h23', 'h23']);
    expect(seen).toEqual([]);
  });

  it('dispatches on each effective change only, and "system" restores the OS value', async () => {
    invoke.mockResolvedValue('h23');
    const hc = await load();
    hc.installHourCycle();
    await hc.hourCycleReady();
    listenAsRemote();

    hc.setClockPreference('h23'); // same effective value
    expect(seen).toEqual([]);
    hc.setClockPreference('h12');
    expect(published()).toEqual(['h12', 'h12']);
    expect(localStorage.getItem('wf-clock')).toBe('h12');
    hc.setClockPreference('system');
    expect(published()).toEqual(['h23', 'h23']);
    expect(localStorage.getItem('wf-clock')).toBeNull();
    expect(seen).toEqual([
      { hourCycle: 'h12', is24Hour: false },
      { hourCycle: 'h23', is24Hour: true },
    ]);
  });

  it('ignores an invalid stored value', async () => {
    localStorage.setItem('wf-clock', '24');
    const hc = await load();
    expect(hc.clockPreference()).toBe('system');
  });

  it('cycles System, 12-hour, 24-hour with matching labels', async () => {
    invoke.mockResolvedValue('h23');
    const hc = await load();
    hc.installHourCycle();
    await hc.hourCycleReady();

    const labels = [hc.clockPreferenceLabel()];
    for (let i = 0; i < 3; i++) {
      hc.cycleClockPreference();
      labels.push(hc.clockPreferenceLabel());
    }
    expect(labels).toEqual(['System (24h)', '12-hour', '24-hour', 'System (24h)']);
  });
});

describe('native (Android) change events', () => {
  it('reach remotes when following the system', async () => {
    invoke.mockResolvedValue('h12');
    const hc = await load();
    hc.installHourCycle();
    await hc.hourCycleReady();
    listenAsRemote();

    nativeChange('h23');
    expect(published()).toEqual(['h23', 'h23']);
    expect(seen).toEqual([{ hourCycle: 'h23', is24Hour: true }]);
  });

  it('are hidden from remotes while an override is set', async () => {
    localStorage.setItem('wf-clock', 'h12');
    invoke.mockResolvedValue('h12');
    const hc = await load();
    hc.installHourCycle();
    await hc.hourCycleReady();
    listenAsRemote();

    nativeChange('h23');
    expect(published()).toEqual(['h12', 'h12']);
    expect(seen).toEqual([]);

    hc.setClockPreference('system'); // picks up the change it was told about
    expect(published()).toEqual(['h23', 'h23']);
  });
});

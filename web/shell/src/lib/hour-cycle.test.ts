import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from './saved-settings.fixture';
import { enterNative, leaveNative } from './native.fixture';

vi.mock('./host', async (original) => (await import('./native.fixture')).hostWithNative(original));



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
  savedSettings.clear();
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
  leaveNative();
  delete window.__WORKFORT_HOUR_CYCLE__;
  delete document.documentElement.dataset.hourCycle;
});

/** The app tells the page the system's clock format when it starts. */
const systemClock = (hourCycle?: 'h12' | 'h23') => enterNative(() => null, { hourCycle });

describe('system hour cycle', () => {
  it.each(['h23', 'h12'] as const)('publishes the OS value %s before remotes mount', async (os) => {
    systemClock(os);
    const hc = await load();
    listenAsRemote();
    hc.installHourCycle();
    expect(published()).toEqual([os, os]);
    expect(seen).toEqual([{ hourCycle: os, is24Hour: os === 'h23' }]);
  });

  it.each([['a host that does not know it', true], ['a browser', false]])('publishes nothing in %s', async (_, app) => {
    if (app) systemClock();
    const hc = await load();
    listenAsRemote();
    hc.installHourCycle();
    expect(published()).toEqual([undefined, undefined]);
    expect(seen).toEqual([]);
  });
});

describe('clock override', () => {
  it('wins over the system value', async () => {
    savedSettings.setItem('wf-clock', 'h23');
    systemClock('h12');
    const hc = await load();
    hc.installHourCycle();
    expect(published()).toEqual(['h23', 'h23']);
    listenAsRemote();

    expect(hc.systemHourCycle()).toBe('h12');
    expect(published()).toEqual(['h23', 'h23']);
    expect(seen).toEqual([]);
  });

  it('dispatches on each effective change only, and "system" restores the OS value', async () => {
    systemClock('h23');
    const hc = await load();
    hc.installHourCycle();
    listenAsRemote();

    hc.setClockPreference('h23'); // same effective value
    expect(seen).toEqual([]);
    hc.setClockPreference('h12');
    expect(published()).toEqual(['h12', 'h12']);
    expect(savedSettings.getItem('wf-clock')).toBe('h12');
    hc.setClockPreference('system');
    expect(published()).toEqual(['h23', 'h23']);
    expect(savedSettings.getItem('wf-clock')).toBeNull();
    expect(seen).toEqual([
      { hourCycle: 'h12', is24Hour: false },
      { hourCycle: 'h23', is24Hour: true },
    ]);
  });

  it('ignores an invalid stored value', async () => {
    savedSettings.setItem('wf-clock', '24');
    const hc = await load();
    expect(hc.clockPreference()).toBe('system');
  });
});

describe('native (Android) change events', () => {
  it('reach remotes when following the system', async () => {
    systemClock('h12');
    const hc = await load();
    hc.installHourCycle();
    listenAsRemote();

    nativeChange('h23');
    expect(published()).toEqual(['h23', 'h23']);
    expect(seen).toEqual([{ hourCycle: 'h23', is24Hour: true }]);
  });

  it('are hidden from remotes while an override is set', async () => {
    savedSettings.setItem('wf-clock', 'h12');
    systemClock('h12');
    const hc = await load();
    hc.installHourCycle();
    listenAsRemote();

    nativeChange('h23');
    expect(published()).toEqual(['h12', 'h12']);
    expect(seen).toEqual([]);

    hc.setClockPreference('system'); // picks up the change it was told about
    expect(published()).toEqual(['h23', 'h23']);
  });
});

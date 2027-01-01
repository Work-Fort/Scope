import { createSyncSignal } from './sync-signal';
import { loopbackHost } from './host';
import { syncAndroidHourCycle } from './mobile';
import { shellStorage } from './shell-storage';

/**
 * Host hour cycle exposed to service remotes.
 *
 * Contract for remotes (e.g. Sharkfin's `hostHourCycle`):
 * - `window.__WORKFORT_HOUR_CYCLE__` is `'h23'`, `'h12'` or undefined (use locale default).
 * - `<html data-hour-cycle>` mirrors it.
 * - `window` receives a `workfort:hour-cycle` CustomEvent
 *   (`detail: { hourCycle, is24Hour }`) whenever it changes.
 *
 * Effective value = user override (Clock setting) if set, else the OS value
 * (Android bridge or the app's host).
 */
export type HourCycle = 'h23' | 'h12';
export type ClockPreference = 'system' | HourCycle;

const CLOCK_KEY = 'wf-clock';
const EVENT = 'workfort:hour-cycle';

export const CLOCK_OPTIONS: ReadonlyArray<{ value: ClockPreference; label: string }> = [
  { value: 'system', label: 'System' },
  { value: 'h12', label: '12-hour' },
  { value: 'h23', label: '24-hour' },
];

function readPreference(): ClockPreference {
  if (typeof window === 'undefined') return 'system';
  const raw = shellStorage.getItem(CLOCK_KEY);
  return raw === 'h12' || raw === 'h23' ? raw : 'system';
}

const [clockPreference, setClockPreferenceSignal] = createSyncSignal<ClockPreference>(readPreference());
const [systemHourCycle, setSystemHourCycle] = createSyncSignal<HourCycle | undefined>(undefined);
export { clockPreference, systemHourCycle };

let applied: HourCycle | undefined;
let dispatching = false;

/** The cycle to write times with; undefined: the locale's own. */
export function hourCycle(): HourCycle | undefined {
  const pref = clockPreference();
  return pref === 'system' ? systemHourCycle() : pref;
}

function publish(cycle: HourCycle | undefined): void {
  if (cycle) {
    window.__WORKFORT_HOUR_CYCLE__ = cycle;
    document.documentElement.dataset.hourCycle = cycle;
  } else {
    delete window.__WORKFORT_HOUR_CYCLE__;
    delete document.documentElement.dataset.hourCycle;
  }
}

function apply(): void {
  if (typeof window === 'undefined') return;
  const next = hourCycle();
  publish(next);
  if (next === applied) return;
  applied = next;
  dispatching = true;
  try {
    window.dispatchEvent(
      new CustomEvent(EVENT, { detail: { hourCycle: next ?? null, is24Hour: next ? next === 'h23' : null } }),
    );
  } finally {
    dispatching = false;
  }
}

export function setClockPreference(next: ClockPreference): void {
  setClockPreferenceSignal(next);
  if (next === 'system') shellStorage.removeItem(CLOCK_KEY);
  else shellStorage.setItem(CLOCK_KEY, next);
  apply();
}

let installed = false;

/**
 * Publishes the host hour cycle. Call once at startup, before remotes mount.
 */
export function installHourCycle(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  // Android's native bridge (or a loopback host) dispatches its own event when the system setting
  // changes. Registered first, so the shell sees it before remotes and can
  // keep a user override authoritative.
  window.addEventListener(EVENT, (e) => {
    if (dispatching) return;
    const cycle = (e as CustomEvent<{ hourCycle?: string }>).detail?.hourCycle;
    if (cycle === 'h23' || cycle === 'h12') setSystemHourCycle(cycle);
    if (clockPreference() !== 'system') {
      // Override unchanged: hide the event from remotes and restore globals.
      e.stopImmediatePropagation();
    } else {
      applied = hourCycle(); // the native event itself carries the new value
    }
    publish(hourCycle());
  });

  const native = syncAndroidHourCycle() ?? loopbackHost()?.hourCycle;
  if (native) setSystemHourCycle(native);
  apply();
}

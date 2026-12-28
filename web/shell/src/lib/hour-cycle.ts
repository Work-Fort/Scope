import { createSyncSignal } from './sync-signal';
import { loopbackHost } from './host';
import { isAndroid, isTauri, syncAndroidHourCycle } from './mobile';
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
 * (Android bridge, loopback host or the desktop `get_system_hour_cycle` command).
 */
export type HourCycle = 'h23' | 'h12';
export type ClockPreference = 'system' | HourCycle;

const CLOCK_KEY = 'wf-clock';
const EVENT = 'workfort:hour-cycle';
const DETECT_TIMEOUT_MS = 500;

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

function effective(): HourCycle | undefined {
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
  const next = effective();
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

let ready: Promise<void> = Promise.resolve();
let installed = false;

/**
 * Publishes the host hour cycle. Call once at startup, before remotes mount.
 * The override and Android value apply synchronously; the desktop OS value is
 * fetched asynchronously (await {@link hourCycleReady} before mounting).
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
      applied = effective(); // the native event itself carries the new value
    }
    publish(effective());
  });

  const native = syncAndroidHourCycle() ?? loopbackHost()?.hourCycle;
  if (native) setSystemHourCycle(native);
  apply();

  if (isTauri() && !isAndroid()) {
    const detect = import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke<HourCycle | null>('get_system_hour_cycle'))
      .then((cycle) => {
        if (cycle === 'h23' || cycle === 'h12') {
          setSystemHourCycle(cycle);
          apply();
        }
      })
      .catch(() => {});
    ready = Promise.race([detect, new Promise<void>((r) => setTimeout(r, DETECT_TIMEOUT_MS))]);
  }
}

/** Resolves once the OS hour cycle is known (or detection timed out). */
export function hourCycleReady(): Promise<void> {
  return ready;
}

// SPDX-License-Identifier: Apache-2.0
/**
 * How long a device is lent for unless changed in the dialog (Settings > General):
 * `defaultLoanMinutes` in the `scope` preference namespace. The tray menu's
 * quick extend adds the same time; the desktop app keeps its own copy for it.
 */
import { untrack } from 'solid-js';
import { DEFAULT_DURATION, DURATIONS } from './lending';

const NAMESPACE = 'scope';

/** The choices of the setting. A custom length is picked for one loan at a time. */
export const DEFAULT_DURATIONS = DURATIONS.filter((d) => d.value !== 'custom');
/** What the tray's quick extend adds when the setting isn't a number of minutes. */
const TRAY_MINUTES = 1440;

/** One of `DEFAULT_DURATIONS`' values. */
export function loanDurationFrom(prefs: unknown): string {
  const stored = (prefs as { defaultLoanMinutes?: unknown } | null | undefined)?.defaultLoanMinutes;
  // 7 days was a choice before; a day is the longest one with an end now.
  if (stored === 10080) return '1440';
  return DEFAULT_DURATIONS.find((d) => (Number(d.value) || d.value) === stored)?.value ?? DEFAULT_DURATION;
}

export const trayMinutes = (duration: string): number => Number(duration) || TRAY_MINUTES;

export function readLoanDuration(): string {
  // The bridge reads the active fort's signal; changes come through `subscribeLoanDuration`.
  return untrack(() => loanDurationFrom(window.__WORKFORT_PREFERENCES__?.get(NAMESPACE)));
}

/** Older apps read minutes only and take a day for anything else. */
export async function saveLoanDuration(duration: string): Promise<void> {
  await window.__WORKFORT_PREFERENCES__?.patch(NAMESPACE, { defaultLoanMinutes: Number(duration) || duration }, { immediate: true });
}

/** Calls back on every change, also from another device or after a fort switch. */
export function subscribeLoanDuration(cb: (duration: string) => void): () => void {
  return window.__WORKFORT_PREFERENCES__?.subscribe(NAMESPACE, (prefs) => cb(loanDurationFrom(prefs))) ?? (() => {});
}

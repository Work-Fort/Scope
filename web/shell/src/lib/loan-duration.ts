// SPDX-License-Identifier: Apache-2.0
/**
 * How long a phone is lent for unless changed in the dialog (Settings > General):
 * `defaultLoanMinutes` in the `scope` preference namespace. The tray menu's
 * quick extend adds the same time; the desktop app keeps its own copy for it.
 */
import { untrack } from 'solid-js';
import { DEFAULT_MINUTES, DURATIONS } from './lending';

const NAMESPACE = 'scope';

/** One of `DURATIONS`' values; a day when unset or not one of them. */
export function loanMinutesFrom(prefs: unknown): string {
  const stored = (prefs as { defaultLoanMinutes?: unknown } | null | undefined)?.defaultLoanMinutes;
  return DURATIONS.find((d) => Number(d.value) === stored)?.value ?? DEFAULT_MINUTES;
}

export function readLoanMinutes(): string {
  // The bridge reads the active fort's signal; changes come through `subscribeLoanMinutes`.
  return untrack(() => loanMinutesFrom(window.__WORKFORT_PREFERENCES__?.get(NAMESPACE)));
}

export async function saveLoanMinutes(minutes: string): Promise<void> {
  await window.__WORKFORT_PREFERENCES__?.patch(NAMESPACE, { defaultLoanMinutes: Number(minutes) }, { immediate: true });
}

/** Calls back on every change, also from another device or after a fort switch. */
export function subscribeLoanMinutes(cb: (minutes: string) => void): () => void {
  return window.__WORKFORT_PREFERENCES__?.subscribe(NAMESPACE, (prefs) => cb(loanMinutesFrom(prefs))) ?? (() => {});
}

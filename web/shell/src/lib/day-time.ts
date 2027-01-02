// SPDX-License-Identifier: Apache-2.0
import type { HourCycle } from './hour-cycle';

const DAY = 86_400_000;
const midnight = (t: Date) => new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();

/** "6:00 PM", or "18:00". */
export const timeOfDay = (t: Date, cycle?: HourCycle): string =>
  t.toLocaleTimeString('en-US', { hour: cycle === 'h23' ? '2-digit' : 'numeric', minute: '2-digit', hourCycle: cycle ?? 'h12' });

/** "today", "tomorrow", "yesterday", a day of the week within one, else a date. */
export function dayOf(t: Date, now: Date): string {
  const days = Math.round((midnight(t) - midnight(now)) / DAY);
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days === -1) return 'yesterday';
  if (days > 1 && days < 7) return t.toLocaleDateString('en-US', { weekday: 'long' });
  return t.toLocaleDateString('en-US', { month: 'long', day: 'numeric', ...(t.getFullYear() !== now.getFullYear() && { year: 'numeric' }) });
}

/** "Tomorrow, 6:00 PM", or with `small` "tomorrow, 6:00 PM". */
export function dayAndTime(t: Date, now: Date, cycle?: HourCycle, small = false): string {
  const day = dayOf(t, now);
  return `${small ? day : day[0]!.toUpperCase() + day.slice(1)}, ${timeOfDay(t, cycle)}`;
}

// SPDX-License-Identifier: Apache-2.0
import { dayAndTime, dayOf, timeOfDay } from '../lib/day-time';
import type { HourCycle } from '../lib/hour-cycle';
import type { RestartNotice } from './api';

const MINUTE = 60_000;
/** From here on minutes count, and not the time of day. */
const SOON = 15 * MINUTE;

const left = (n: RestartNotice, now: Date) => new Date(n.at).getTime() - now.getTime();
const soon = (n: RestartNotice, now: Date) => n.urgent || left(n, now) <= SOON;

export function title(n: RestartNotice, now: Date, cycle?: HourCycle): string {
  const minutes = n.restarting ? 1 : Math.max(1, Math.round(left(n, now) / MINUTE));
  if (n.restarting || (soon(n, now) && minutes < 60)) return `Restart in ${minutes === 1 ? '1 minute' : `${minutes} minutes`}`;
  const at = new Date(n.at);
  return `Restart ${dayOf(at, now)} at ${timeOfDay(at, cycle)}`;
}

export function text(n: RestartNotice, now: Date): string {
  if (n.restarting) return 'Save your work now.';
  return `${n.reason} ${soon(n, now) ? 'Save your work now.' : 'Save your work.'}`.trim();
}

/** How long it can wait. */
export function limit(n: RestartNotice, now: Date, cycle?: HourCycle): string {
  if (n.restarting) return '';
  if (n.urgent) return 'This one cannot wait.';
  return n.until && n.later.length ? `You can wait until ${dayAndTime(new Date(n.until), now, cycle, true)}.` : '';
}

export function choice(l: RestartNotice['later'][number], now: Date, cycle?: HourCycle): string {
  if (l.hours) return l.hours === 1 ? 'In 1 hour' : `In ${l.hours} hours`;
  return dayAndTime(new Date(l.until), now, cycle);
}

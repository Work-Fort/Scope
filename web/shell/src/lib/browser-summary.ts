// SPDX-License-Identifier: Apache-2.0
/** Where an isolated browser may go and for how long, in one line that tells it from the others. */
import { websiteLabel } from '../new-browser/website';
import { hourCycle } from './hour-cycle';
import type { BrowserAccess } from './mobile';
import { formatHostDate } from './time-zone';

const NAMED = 3;
/** Up to here a day and month say which one is meant, also over New Year. */
const NEAR_MS = 330 * 24 * 60 * 60 * 1000;

/** Such as "shop.example, pay.example and 2 more". */
export function websites(b: BrowserAccess): string {
  if (b.allow_any_origin) return 'Any website';
  const names = b.origins.slice(0, NAMED).map(websiteLabel);
  const more = b.origins.length - names.length;
  return more ? `${names.join(', ')} and ${more} more` : names.join(', ');
}

/** Such as "January 31, 6:30 PM", with the year when that is far away. */
function ending(at: Date): string {
  const near = at.getTime() - Date.now() < NEAR_MS;
  const day = formatHostDate(at, { month: 'long', day: 'numeric', year: near ? undefined : 'numeric' });
  // Apart, as together some WebViews write "at" between them.
  return `${day}, ${formatHostDate(at, { hour: 'numeric', minute: '2-digit', hourCycle: hourCycle() })}`;
}

/** When something ends: only the time if that is today. */
export function endTime(at: Date): string {
  const day = (d: Date) => formatHostDate(d, { year: 'numeric', month: 'numeric', day: 'numeric' });
  return day(at) === day(new Date()) ? formatHostDate(at, { hour: 'numeric', minute: '2-digit', hourCycle: hourCycle() }) : ending(at);
}

function term(b: BrowserAccess): string {
  if (b.term === 'session') return 'Until the browser closes.';
  if (b.term === 'until' && b.expires_at) return `Until ${ending(new Date(b.expires_at))}.`;
  return 'Until you remove it.';
}

export const browserSummary = (b: BrowserAccess): string => `${websites(b)}. ${term(b)}`;

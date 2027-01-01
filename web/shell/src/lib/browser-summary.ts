// SPDX-License-Identifier: Apache-2.0
/** Where an isolated browser may go, in one line. */
import { websiteLabel } from '../new-browser/website';
import type { BrowserAccess } from './mobile';

const NAMED = 3;

/** Such as "shop.example, pay.example and 2 more". */
export function websites(b: BrowserAccess): string {
  if (b.allow_any_origin) return 'Any website';
  const names = b.origins.slice(0, NAMED).map(websiteLabel);
  const more = b.origins.length - names.length;
  return more ? `${names.join(', ')} and ${more} more` : names.join(', ');
}

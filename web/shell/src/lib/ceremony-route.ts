// SPDX-License-Identifier: Apache-2.0
/** Links to a hardware-key ceremony (`/ceremonies/cer_1`), apart from what shows it. */

/** Window event asking the shell to show a ceremony, with `{ fort, id }`. */
export const OPEN_CEREMONY_EVENT = 'workfort:open-ceremony';

export const isCeremonyId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(id);

/** The ceremony in a route such as `/ceremonies/cer_1`, with or without its fort. */
export function ceremonyInRoute(route: string): string | null {
  const id = /^(?:\/forts\/[^/?#]+)?\/ceremonies\/([^/?#]+)\/?$/.exec(route.trim())?.[1];
  return isCeremonyId(id) ? id : null;
}

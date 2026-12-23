// SPDX-License-Identifier: Apache-2.0
/**
 * The user's own preferences in Flow (`/v1/me/preferences`, `workfort.flow.v1`),
 * through the fort's API proxy. Flow applies them itself: it counts the action
 * badge and sends it again when the window changes.
 */
import { create } from '@bufbuild/protobuf';
import { durationFromMs, durationMs } from '@bufbuild/protobuf/wkt';
import {
  fromWireJson,
  GetMyPreferencesResponseSchema,
  toWireJson,
  UpdateMyPreferencesRequestSchema,
  UpdateMyPreferencesResponseSchema,
  type UserPreferences,
} from '@workfort/proto';
import { stripNulls } from './wire';

/** How soon an item must be due to count on the badge, in seconds; null counts every item. */
export type BadgeWindow = number | null;

const preferencesUrl = (fort: string) => `/forts/${encodeURIComponent(fort)}/api/flow/v1/me/preferences`;

const badgeWindow = (p: UserPreferences | undefined): BadgeWindow =>
  p?.badgeDueWithin ? durationMs(p.badgeDueWithin) / 1000 : null;

/** The stored window, or undefined when this Flow is too old to have preferences. */
export async function getBadgeWindow(fort: string, signal?: AbortSignal): Promise<BadgeWindow | undefined> {
  const res = await fetch(preferencesUrl(fort), { headers: { accept: 'application/json' }, signal });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`Flow answered ${res.status}`);
  return badgeWindow(fromWireJson(GetMyPreferencesResponseSchema, stripNulls(await res.json())).preferences);
}

/** Saves the window and returns what Flow stored. */
export async function setBadgeWindow(fort: string, window: BadgeWindow): Promise<BadgeWindow> {
  const body = create(
    UpdateMyPreferencesRequestSchema,
    window === null
      ? { clearBadgeDueWithin: true }
      : { preferences: { badgeDueWithin: durationFromMs(window * 1000) } },
  );
  const res = await fetch(preferencesUrl(fort), {
    method: 'PATCH',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(toWireJson(UpdateMyPreferencesRequestSchema, body)),
  });
  if (!res.ok) throw new Error(`Flow answered ${res.status}`);
  return badgeWindow(fromWireJson(UpdateMyPreferencesResponseSchema, stripNulls(await res.json())).preferences);
}

// SPDX-License-Identifier: Apache-2.0
/**
 * A fort's own icon. Pylon keeps it and gives it only to users who are signed in.
 *
 * The shell's settings (`shell-storage.ts`) remember which version a fort had last, never the
 * picture: the next page can then ask for it before the fort answered anything else. In a
 * browser they are the signed-in user's own, so a page that nobody is signed in to has none.
 * Whoever has no icon to show shows the WorkFort icon.
 */
import { createSyncSignal } from './sync-signal';
import { shellStorage } from './shell-storage';
import { FortIconInfoSchema, decodeWire } from './wire';

/** The sizes that Pylon makes of every icon, in pixels. */
export const ICON_SIZES: readonly number[] = [16, 24, 32, 48, 64, 128, 256, 512];

export interface FortIconState {
  /** Names the icon; '' when the fort has none, as far as the shell knows. */
  version: string;
  /** What the fort said of this user. False until it did. */
  canEdit: boolean;
}

const NONE: FortIconState = { version: '', canEdit: false };
const VERSION = /^[0-9a-f]{64}$/;
const storageKey = (fort: string) => `wf-fort-icon:${fort}`;

function remembered(fort: string): string {
  try {
    const version = shellStorage.getItem(storageKey(fort)) ?? '';
    return VERSION.test(version) ? version : '';
  } catch {
    return '';
  }
}

function remember(fort: string, version: string): void {
  try {
    if (version) shellStorage.setItem(storageKey(fort), version);
    else shellStorage.removeItem(storageKey(fort));
  } catch {
    // Then the next page shows the icon a moment later.
  }
}

type IconSignal = [() => FortIconState, (next: FortIconState) => unknown];
const icons = new Map<string, IconSignal>();
function iconOf(fort: string): IconSignal {
  let signal = icons.get(fort);
  if (!signal) icons.set(fort, (signal = createSyncSignal<FortIconState>({ ...NONE, version: remembered(fort) })));
  return signal;
}

export const fortIcon = (fort: string): FortIconState => iconOf(fort)[0]();

function update(fort: string, next: FortIconState): void {
  const [get, set] = iconOf(fort);
  const now = get();
  if (now.version === next.version && now.canEdit === next.canEdit) return;
  remember(fort, next.version);
  set(next);
}

/**
 * Takes in `workfort.pylon.v1.FortIconInfo`, as the fort's services and the answer to a
 * change have it. Without one nothing is known, such as while the fort is down: what was
 * there stays. `pushed`: everybody gets the same, so it doesn't say who may change the icon.
 */
export function applyFortIcon(fort: string, raw: unknown, pushed = false): void {
  if (!fort || raw === undefined || raw === null) return;
  try {
    const info = decodeWire(FortIconInfoSchema, raw);
    const version = info.sha256 ?? '';
    update(fort, {
      version: VERSION.test(version) ? version : '',
      canEdit: pushed ? fortIcon(fort).canEdit : info.canEdit,
    });
  } catch {
    // Not an icon: what was there stays.
  }
}

/** After a sign-out, or when the fort says that the user is signed out. */
export const forgetFortIcon = (fort: string): void => {
  remember(fort, '');
  update(fort, NONE);
};

/** The smallest picture that is sharp at `width` CSS pixels on this display. */
export function iconSize(width: number, scale = window.devicePixelRatio || 1): number {
  return ICON_SIZES.find((size) => size >= width * scale) ?? ICON_SIZES[ICON_SIZES.length - 1];
}

const address = (fort: string) => `/forts/${encodeURIComponent(fort)}/api/fort-icon`;

/** Where the picture for `width` CSS pixels is, or '' when the fort has none. */
export function fortIconUrl(fort: string, width: number): string {
  const { version } = fortIcon(fort);
  return version && `${address(fort)}?size=${iconSize(width)}&v=${version}`;
}

/**
 * A picture didn't load, and the browser doesn't say why. Signed out or removed: then it
 * is forgotten. Anything else can be over the next time.
 */
export async function checkFortIcon(fort: string): Promise<void> {
  const { version } = fortIcon(fort);
  if (!version) return;
  const res = await fetch(`${address(fort)}?size=16&v=${version}`, { method: 'HEAD', cache: 'no-store' }).catch(() => null);
  if (res && [401, 403, 404].includes(res.status) && fortIcon(fort).version === version) forgetFortIcon(fort);
}

// ---- Changing it ----

/** Why a picture was refused, for the user. */
export class FortIconError extends Error {}

const refusal = (status: number, otherwise: string) =>
  status === 403 ? "You can't change the icon of this Fort."
  : status === 413 ? 'This picture is too large. Choose one under 2 MB.'
  : status === 400 || status === 415 ? "This file type doesn't work. Use PNG, JPEG or WebP."
  : otherwise;

async function change(fort: string, init: RequestInit, otherwise: string): Promise<Response> {
  const res = await fetch(address(fort), init).catch(() => null);
  if (!res?.ok) throw new FortIconError(refusal(res?.status ?? 0, otherwise));
  return res;
}

export async function saveFortIcon(fort: string, png: Blob): Promise<void> {
  const otherwise = 'The icon could not be saved. Try again.';
  const res = await change(fort, { method: 'PUT', headers: { 'Content-Type': 'image/png' }, body: png }, otherwise);
  applyFortIcon(fort, await res.json().catch(() => null));
}

export async function removeFortIcon(fort: string): Promise<void> {
  await change(fort, { method: 'DELETE' }, 'The icon could not be removed. Try again.');
  update(fort, { version: '', canEdit: true });
}

/** Test helper. */
export function resetFortIconsForTests(): void {
  icons.clear();
}

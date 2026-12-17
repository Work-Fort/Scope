// SPDX-License-Identifier: Apache-2.0
import { isTauriDesktop } from './mobile';

/**
 * Value for `data-tauri-drag-region` on undecorated desktop windows.
 *
 * Put it on the non-interactive parts of a title/top bar (the bar itself,
 * spacers). Tauri only starts a window drag when the pressed
 * element itself carries the attribute, so buttons and links inside stay
 * clickable. Outside Tauri desktop (browser, Android) it is `undefined`, which
 * Solid omits, so the attribute never renders.
 *
 * Solid 2 renders it as a real attribute on native and custom (`void-*`)
 * elements alike, which is what Tauri looks for.
 *
 * Needs `core:window:allow-start-dragging` (and
 * `core:window:allow-internal-toggle-maximize` for double-click) in the
 * window's capability.
 */
export const dragRegion: '' | undefined = isTauriDesktop() ? '' : undefined;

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
 * On custom elements (`void-*`) write `attr:data-tauri-drag-region`: Solid sets
 * a plain `data-*` there as a DOM property, which Tauri does not see.
 *
 * Needs `core:window:allow-start-dragging` (and
 * `core:window:allow-internal-toggle-maximize` for double-click) in the
 * window's capability.
 */
export const dragRegion: '' | undefined = isTauriDesktop() ? '' : undefined;

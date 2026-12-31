// SPDX-License-Identifier: Apache-2.0
/** The rules every tab of Settings keeps: a button with a word has a border or a fill, and a line has at most four controls. */

export const MAX_CONTROLS = 4;
const CONTROLS =
  'void-button, void-switch, void-segmented-control, void-select, void-slider, void-number-input, void-input, void-textarea';

/** Without a variant, a void-button is outlined. */
export const variantOf = (button: Element): string =>
  button.getAttribute('variant') ?? (button as Element & { variant?: string }).variant ?? 'outline';

/** The words of buttons that have neither a border nor a fill. Icon buttons may be plain. */
export const plainWordButtons = (root: ParentNode): string[] =>
  [...root.querySelectorAll('void-button')]
    .filter((b) => b.textContent!.trim() && !['outline', 'filled'].includes(variantOf(b)))
    .map((b) => b.textContent!.trim());

/** Lines with more controls than fit one glance. */
export const crowdedLines = (root: ParentNode): string[] =>
  [...root.querySelectorAll('void-row, void-actions, .settings-actions')]
    .filter((line) => line.querySelectorAll(CONTROLS).length > MAX_CONTROLS)
    .map((line) => line.textContent!.trim());

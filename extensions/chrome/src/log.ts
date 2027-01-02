// SPDX-License-Identifier: Apache-2.0

/**
 * Writes one event to the console of the extension's worker, at the level that the browser
 * hides by default. Callers give no address beyond its origin, and no text of a page.
 */
export function log(event: string, fields: Record<string, string | boolean>): void {
  console.debug('[workfort-copilot]', JSON.stringify({ event, ...fields }));
}

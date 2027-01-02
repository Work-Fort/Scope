// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, vi } from 'vitest';
import { BROWSER_STORAGE } from './lib/browser-storage.fixture';

// Nothing of the shell may use the browser's storage (#workfort-product#881). The test that
// reaches it fails, also when the code catches the error.
const reached: string[] = [];
/** Reads a debug flag there, and never writes: the one library that may ask. */
const LIBRARY = /node_modules\/@module-federation\/sdk\//;
const trap = (name: string) => ({
  configurable: true,
  get(): never {
    const error = new Error(`${name} is not for the shell: use shell-storage.ts`);
    // The line below this getter's is who asks.
    if (!LIBRARY.test(error.stack?.split('\n').filter((line) => /^\s+at /.test(line))[1] ?? '')) reached.push(name);
    throw error;
  },
});
for (const name of BROWSER_STORAGE) {
  Object.defineProperty(globalThis, name, trap(name));
}
Object.defineProperty(document, 'cookie', { ...trap('document.cookie'), set: trap('document.cookie').get });
afterEach(() => {
  expect(reached.splice(0), 'browser storage that the code under test reached for').toEqual([]);
});

vi.mock('./lib/shell-storage', async () => (await import('./lib/saved-settings.fixture')).shellStorageFixture);

// jsdom does not implement scrolling; the router calls it after navigation.
window.scrollTo = () => {};

// jsdom's ElementInternals has no form-association methods; Voidable form
// controls (registered once a module imports `@voidable/ui`) call them.
if (typeof ElementInternals !== 'undefined') {
  const proto = ElementInternals.prototype as unknown as Record<string, unknown>;
  for (const method of ['setFormValue', 'setValidity'] as const) {
    if (typeof proto[method] !== 'function') proto[method] = () => {};
  }
}

// SPDX-License-Identifier: Apache-2.0
/**
 * Stands in for `shell-storage.ts` in every unit test (`src/test-setup.ts`): what the
 * server or the app keeps, which outlives the page's modules (`vi.resetModules`).
 */
const KEY = Symbol.for('workfort.test.settings');
const all = ((globalThis as Record<symbol, unknown>)[KEY] ??= new Map<string, string>()) as Map<string, string>;

/** The saved settings, for tests to fill and to look at. */
export const savedSettings = {
  get length() {
    return all.size;
  },
  clear: (): void => all.clear(),
  getItem: (key: string): string | null => all.get(key) ?? null,
  setItem: (key: string, value: string): void => void all.set(key, value),
  removeItem: (key: string): void => void all.delete(key),
};

export const shellStorageFixture = {
  loadShellStorage: async (): Promise<void> => {},
  shellStorageSignedIn: async (): Promise<boolean> => true,
  again: { load: (): void => {} },
  shellStorage: {
    getItem: savedSettings.getItem,
    setItem: savedSettings.setItem,
    removeItem: savedSettings.removeItem,
    keys: (prefix: string): string[] => [...all.keys()].filter((key) => key.startsWith(prefix)),
  },
};

// SPDX-License-Identifier: Apache-2.0
/**
 * The signed-in user's settings at scope-server (`/api/shell-preferences`), for the real
 * shell to read and change. They outlive the page's reloads, and the browser has none of them.
 */
import type { Page } from '@playwright/test';

const PATH = '/api/shell-preferences';
const kept = new WeakMap<Page, Map<string, string>>();

/** Adds `values` to what the server has of the page's user. Call it before `goto`. */
export async function saveSettings(page: Page, values: Record<string, string> = {}): Promise<Map<string, string>> {
  let settings = kept.get(page);
  if (!settings) {
    const mine = (settings = new Map<string, string>());
    kept.set(page, mine);
    await page.route(
      (url) => url.pathname === PATH,
      (route) => {
        const request = route.request();
        if (request.method() !== 'PATCH') return route.fulfill({ json: { preferences: Object.fromEntries(mine) } });
        for (const [key, value] of Object.entries(request.postDataJSON().changes as Record<string, string | null>)) {
          if (value === null) mine.delete(key);
          else mine.set(key, value);
        }
        return route.fulfill({ status: 200 });
      },
    );
  }
  for (const [key, value] of Object.entries(values)) settings.set(key, value);
  return settings;
}

/**
 * Serves the page as the Go server does (`withLook` in go/scope/internal/server/shellpreferences.go):
 * with the colour scheme in the html element. Vite's own server knows no settings.
 */
export async function serveLook(page: Page): Promise<void> {
  await page.route('**/*', async (route) => {
    if (!route.request().isNavigationRequest()) return route.fallback();
    const response = await route.fetch();
    const scheme = savedSettings(page).get('wf-theme') === 'light' ? 'light' : 'dark';
    await route.fulfill({ response, body: (await response.text()).replace(/(<html[^>]*) data-theme="\w+"/, `$1 data-theme="${scheme}"`) });
  });
}

/** What the server has now of the page's user. */
export const savedSettings = (page: Page): ReadonlyMap<string, string> => kept.get(page) ?? new Map();

/** One setting that the shell keeps as JSON; `{}` without it. */
export const savedJson = (page: Page, key: string): any => JSON.parse(savedSettings(page).get(key) ?? '{}');

// SPDX-License-Identifier: Apache-2.0
/** The globals that keep something in the browser. `document.cookie` does too. */
export const BROWSER_STORAGE = ['localStorage', 'sessionStorage', 'indexedDB', 'caches', 'cookieStore'] as const;

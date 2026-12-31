// SPDX-License-Identifier: Apache-2.0
/** What answers the setup window: the commands of `go/scope/cmd/scope-desktop/newbrowser.go`. The app refuses these from any other window. */
import { invokeHost } from '../lib/host';

export type Term = 'session' | 'until' | 'until_revoked';

export interface BrowserChoices {
  any_website: boolean;
  /** Origins; empty with `any_website`. */
  websites: string[];
  allow_downloads: boolean;
  place_orders: boolean;
  term: Term;
  /** With `until` only: a `datetime-local` value, which the app reads by the computer's clock. */
  until?: string;
}

export const newBrowserTheme = () => invokeHost<string>('new_browser_theme');
/** Makes the browser and closes the window. */
export const createBrowser = (choices: BrowserChoices) => invokeHost<void>('new_browser_create', { ...choices });
export const closeNewBrowser = () => invokeHost<void>('new_browser_close');

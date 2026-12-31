// SPDX-License-Identifier: Apache-2.0
/** What answers the window: the commands of `go/scope/cmd/scope-desktop/browserrequest.go`. The app refuses these from any other window. */
import { invokeHost } from '../lib/host';

/** A step to another website that waits for the user. */
export interface BrowserQuestion {
  id: string;
  /** A tab of the user's own Chrome. Else it is a browser for agents. */
  shared: boolean;
  /** Empty when the app doesn't know it. */
  agent: string;
  /** The website that the tab is on. Empty when that isn't certain, as in a shared tab. */
  current: string;
  origin: string;
  url: string;
}

/** The app dispatches it when another step has taken the place of the one shown. */
export const REQUEST_CHANGED = 'workfort:browser-request';

export const browserRequestTheme = () => invokeHost<string>('browser_request_theme');
/** Null when nothing waits any more: the app then closes the window. */
export const getBrowserRequest = () => invokeHost<BrowserQuestion | null>('browser_request_get');
/** Gives the page this many pixels of height. */
export const fitBrowserRequest = (height: number) => invokeHost<void>('browser_request_fit', { height });

/** The app goes on with the step, or gives it up, and closes the window. */
export const denyWebsite = (id: string) => invokeHost<void>('browser_request_deny', { id });
export const allowWebsite = (id: string) => invokeHost<void>('browser_request_allow', { id });
export const allowAnyWebsite = (id: string) => invokeHost<void>('browser_request_allow_any', { id });

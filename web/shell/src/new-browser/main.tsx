// SPDX-License-Identifier: Apache-2.0
/**
 * The desktop app's window to set up a browser for agents. It has its own page, not a
 * route of the shell: the fort services' web interfaces run in the shell and must never
 * get to decide what agents may do (`go/scope/cmd/scope-desktop/newbrowser.go`).
 */
import '@voidable/ui';
import '@voidable/theme';
import '@voidable/theme/themes/aurora.css';
import '../global.css';
import './new-browser.css';
import { render } from '@solidjs/web';
import { startHost } from '../lib/host';
import { applyTheme } from '../stores/theme';
import { installTheme } from '../stores/theme-knobs';
import { newBrowserTheme } from './api';
import NewBrowserWindow from './new-browser-window';

startHost(); // this window has a server and a token of its own
installTheme(null);
// Not in this page's storage: each window has a new origin.
void newBrowserTheme()
  .then((theme) => applyTheme(theme === 'light' ? 'light' : 'dark', false))
  .catch((e: unknown) => console.error('theme:', e))
  .finally(() => render(() => <NewBrowserWindow />, document.getElementById('app')!));

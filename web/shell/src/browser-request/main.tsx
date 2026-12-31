// SPDX-License-Identifier: Apache-2.0
/**
 * The desktop app's window that asks about a step to another website. It has its own page, not a
 * route of the shell: the fort services' web interfaces run in the shell and must never
 * get to answer (`go/scope/cmd/scope-desktop/browserrequest.go`).
 */
import '@voidable/ui';
import '@voidable/theme';
import '@voidable/theme/themes/aurora.css';
import '../global.css';
import './browser-request.css';
import { render } from '@solidjs/web';
import { startHost } from '../lib/host';
import { applyTheme } from '../stores/theme';
import { installTheme } from '../stores/theme-knobs';
import { browserRequestTheme } from './api';
import BrowserRequestWindow from './browser-request-window';

startHost(); // this window has a server and a token of its own
installTheme(null);
// Not in this page's storage: each window has a new origin.
void browserRequestTheme()
  .then((theme) => applyTheme(theme === 'light' ? 'light' : 'dark', false))
  .catch((e: unknown) => console.error('theme:', e))
  .finally(() => render(() => <BrowserRequestWindow />, document.getElementById('app')!));

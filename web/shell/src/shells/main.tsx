// SPDX-License-Identifier: Apache-2.0
/**
 * The desktop app's window that gives agents a shell of this computer. It has its own page, not a route
 * of the shell: the fort services' web interfaces run in the shell, and must not get to share a shell, or
 * to add somebody who can use one, by themselves (`go/scope/cmd/scope-desktop/shellwindow.go`).
 */
import '@voidable/ui';
import '@voidable/theme';
import '@voidable/theme/themes/aurora.css';
import '../global.css';
import './shells.css';
import { render } from '@solidjs/web';
import { startHost } from '../lib/host';
import { askThrough } from '../lib/lending';
import { applyTheme } from '../stores/theme';
import { installTheme } from '../stores/theme-knobs';
import AccessWindow from './access-window';
import AccountWindow from './account-window';
import { askNames, shellWindowState } from './api';

startHost(); // this window has a server and a token of its own
askThrough(askNames);
installTheme(null);
void shellWindowState().then(
  (state) => {
    applyTheme(state.theme === 'light' ? 'light' : 'dark', false);
    render(() => (state.task === 'account' ? <AccountWindow state={state} /> : <AccessWindow state={state} />), document.getElementById('app')!);
  },
  (e: unknown) => console.error('shells window:', e),
);

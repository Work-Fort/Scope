// SPDX-License-Identifier: Apache-2.0
/**
 * The desktop app's window to let a Fort manage this computer. It has its own page, not a route of the shell: the
 * Forts' services run in the shell, and must not get to enroll the computer by themselves
 * (`go/scope/cmd/scope-desktop/thiscomputer.go`).
 */
import '@voidable/ui';
import '@voidable/theme';
import '@voidable/theme/themes/aurora.css';
import '../global.css';
import './enroll.css';
import { render } from '@solidjs/web';
import { startHost } from '../lib/host';
import { applyTheme } from '../stores/theme';
import { installTheme } from '../stores/theme-knobs';
import { enrollWindowState } from './api';
import EnrollWindow from './enroll-window';

startHost(); // this window has a server and a token of its own
installTheme(null);
void enrollWindowState().then(
  (state) => {
    applyTheme(state.theme === 'light' ? 'light' : 'dark', false);
    render(() => <EnrollWindow forts={state.forts} />, document.getElementById('app')!);
  },
  (e: unknown) => console.error('enroll window:', e),
);

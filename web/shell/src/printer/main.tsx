// SPDX-License-Identifier: Apache-2.0
/**
 * The desktop app's window to add a 3D printer, to choose what the Fort can do with it, or
 * for its access code. It has its own page, not a route of the shell: the fort services'
 * web interfaces run in the shell, and must neither see an access code nor get to control a
 * printer by themselves
 * (`go/scope/cmd/scope-desktop/printers.go`).
 */
import '@voidable/ui';
import '@voidable/theme';
import '@voidable/theme/themes/aurora.css';
import '../global.css';
import './printer.css';
import { render } from '@solidjs/web';
import { startHost } from '../lib/host';
import { applyTheme } from '../stores/theme';
import { installTheme } from '../stores/theme-knobs';
import { printerWindowState, type PrinterWindowState } from './api';
import PrinterWindow from './printer-window';

startHost(); // this window has a server and a token of its own
installTheme(null);
void printerWindowState().then(
  (state: PrinterWindowState) => {
    applyTheme(state.theme === 'light' ? 'light' : 'dark', false);
    render(() => <PrinterWindow state={state} />, document.getElementById('app')!);
  },
  (e: unknown) => console.error('printer window:', e),
);

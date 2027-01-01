// SPDX-License-Identifier: Apache-2.0
/**
 * `workfort:open-printer-credentials`: the fort's 3D Printers page asks for the window where
 * the user enters a new access code for a printer that this computer connects to the fort.
 *
 * The page dispatches it on `window`, cancelable, with `{ printerId }`. `defaultPrevented`
 * tells it right away that the app opens its own window. Otherwise (a browser, a phone, a
 * printer of another computer) it shows its note. The event is only a request: the app
 * checks the fort, the sign-in and the printer again, and no code is ever in this page.
 */
import { fortName } from '../stores/services';
import { addToast } from '../stores/toasts';
import {
  getPrinters, hostHas, isDesktopApp, listenHost, openPrinterCredentials, PRINTERS_CREDENTIALS, PRINTERS_STATUS_EVENT, type PrintersStatus,
} from './mobile';

export const OPEN_PRINTER_CREDENTIALS_EVENT = 'workfort:open-printer-credentials';

/** Call once at startup, before remotes mount. The answer has to be there when they ask. */
export function installPrinterCredentials(): void {
  if (!isDesktopApp() || !hostHas(PRINTERS_CREDENTIALS)) return;
  let status: PrintersStatus | undefined;
  void listenHost<PrintersStatus>(PRINTERS_STATUS_EVENT, (s) => { status = s; })
    .then(getPrinters)
    // An event that came meanwhile is newer.
    .then((s) => { status ??= s; })
    .catch((e: unknown) => console.error('printers:', e));

  window.addEventListener(OPEN_PRINTER_CREDENTIALS_EVENT, (event) => {
    const id = (event as CustomEvent<{ printerId?: unknown } | null>).detail?.printerId;
    const fort = fortName();
    if (!fort || !status?.printers.some((p) => p.id === id && p.shared && p.bridged && p.fort === fort)) return;
    event.preventDefault();
    openPrinterCredentials(id as string).catch((e: unknown) => {
      console.error('printers:', e);
      addToast('error', 'That did not work. Try again.');
    });
  });
}

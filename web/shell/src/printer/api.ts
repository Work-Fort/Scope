// SPDX-License-Identifier: Apache-2.0
/** What answers the window for a 3D printer: the commands of `go/scope/cmd/scope-desktop/printers.go`. The app refuses these from any other window. */
import { invokeHost } from '../lib/host';

/** The printer that a window is about. */
export interface PrinterInWindow {
  name: string;
  /** The kind of printer, for its help texts. */
  driver: string;
  /** The maker and the model. */
  model: string;
  fort_name: string;
  allow_control: boolean;
  storage: string[];
}

/** `edit`: what the Fort can do. `code`: a new access code. `reconnect`: trust the printer that answers now. */
export type PrinterWindowState = { theme: string } & (
  | { task: 'add'; printer: null }
  | { task: 'edit' | 'code' | 'reconnect'; printer: PrinterInWindow }
);

/** `model` is the maker and the model. */
export interface FoundPrinter { host: string; name: string; model: string; driver: string }

/** The entry that is wrong, what the printer said, or '' when it is done and the window closes. */
export interface PrinterResult {
  problem: '' | 'host' | 'name' | 'access_code' | 'storage' | 'refused' | 'unreachable' | 'other' | 'busy';
}

export const printerWindowState = () => invokeHost<PrinterWindowState>('printer_window_state');
/** Asks the local network for a few seconds. */
export const findPrinters = () => invokeHost<FoundPrinter[]>('printer_window_find');
export const addPrinter = (host: string, name: string, accessCode: string) =>
  invokeHost<PrinterResult>('printer_window_add', { host, name, access_code: accessCode });
/** `storage`: addresses on the user's own network that files may come from. */
export const editPrinter = (allowControl: boolean, storage: string[]) =>
  invokeHost<PrinterResult>('printer_window_edit', { allow_control: allowControl, storage });
/** Saves the code once the printer took it. Until then the old one stays. */
export const updateCode = (accessCode: string) => invokeHost<PrinterResult>('printer_window_code', { access_code: accessCode });
/** Saves it without trying, for a printer that is off. */
export const saveCode = (accessCode: string) => invokeHost<PrinterResult>('printer_window_save_code', { access_code: accessCode });
export const reconnectPrinter = (accessCode: string) => invokeHost<PrinterResult>('printer_window_reconnect', { access_code: accessCode });
export const closePrinterWindow = () => invokeHost<void>('printer_window_close');

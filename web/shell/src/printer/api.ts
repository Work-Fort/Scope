// SPDX-License-Identifier: Apache-2.0
/** What answers the window for a 3D printer: the commands of `go/scope/cmd/scope-desktop/printers.go`. The app refuses these from any other window. */
import { invokeHost } from '../lib/host';

export interface PrinterWindowState {
  theme: string;
  /** The printer that the Fort asks to control; null in the window to add one. */
  control: { name: string; fort_name: string; storage: string[] } | null;
}

export interface FoundPrinter { host: string; name: string; model: string }

/** The entry that is wrong, or '' when it is done and the window closes. */
export interface PrinterResult { problem: '' | 'host' | 'name' | 'access_code' | 'storage' }

export const printerWindowState = () => invokeHost<PrinterWindowState>('printer_window_state');
/** Asks the local network for a few seconds. */
export const findPrinters = () => invokeHost<FoundPrinter[]>('printer_window_find');
export const addPrinter = (host: string, name: string, accessCode: string) =>
  invokeHost<PrinterResult>('printer_window_add', { host, name, access_code: accessCode });
/** `storage`: addresses on the user's own network that files may come from. */
export const allowControl = (storage: string[]) => invokeHost<PrinterResult>('printer_window_allow', { storage });
export const closePrinterWindow = () => invokeHost<void>('printer_window_close');

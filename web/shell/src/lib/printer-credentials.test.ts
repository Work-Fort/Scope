// SPDX-License-Identifier: Apache-2.0
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Printer, PrintersStatus } from './mobile';

const app = vi.hoisted(() => ({
  desktop: true, can: true, fort: 'home',
  getPrinters: vi.fn(), openPrinterCredentials: vi.fn(), openPrinterCode: vi.fn(), openReconnectPrinter: vi.fn(), addToast: vi.fn(),
  tell: undefined as ((s: PrintersStatus) => void) | undefined,
}));
vi.mock('./mobile', () => ({
  PRINTERS_CREDENTIALS: 'printers_credentials', PRINTERS_STATUS_EVENT: 'workfort://printers-status',
  isDesktopApp: () => app.desktop, hostHas: (c: string) => c === 'printers_credentials' && app.can,
  listenHost: async (_: string, handler: (s: PrintersStatus) => void) => { app.tell = handler; return () => {}; },
  getPrinters: app.getPrinters, openPrinterCredentials: app.openPrinterCredentials,
  openPrinterCode: app.openPrinterCode, openReconnectPrinter: app.openReconnectPrinter,
}));
vi.mock('../stores/services', () => ({ fortName: () => app.fort }));
vi.mock('../stores/toasts', () => ({ addToast: app.addToast }));
const { installPrinterCredentials } = await import('./printer-credentials');

const printer = (over: Partial<Printer> = {}): Printer => ({
  id: 'prt_1', name: 'Workshop', model: 'Elegoo Centauri Carbon 2', shared: true, allow_control: false, state: 'printer_access_code', fort: 'home', bridged: true, ...over,
});
const settle = () => new Promise((done) => setTimeout(done));

describe('workfort:open-printer-credentials', () => {
  let listener: ((e: Event) => void) | undefined;
  /** What the page sees: whether the app took the request. */
  const ask = (detail: unknown = { printerId: 'prt_1' }) => {
    const event = new CustomEvent('workfort:open-printer-credentials', { detail, cancelable: true });
    listener?.(event);
    return event.defaultPrevented;
  };
  const install = async (...printers: Printer[]) => {
    app.getPrinters.mockResolvedValue({ printers });
    installPrinterCredentials();
    await settle();
  };

  beforeEach(() => {
    Object.assign(app, { desktop: true, can: true, fort: 'home', tell: undefined });
    for (const f of Object.values(app)) if (vi.isMockFunction(f)) f.mockReset();
    app.openPrinterCredentials.mockResolvedValue({ printers: [] });
    listener = undefined;
    vi.spyOn(window, 'addEventListener').mockImplementation((type, l) => {
      if (type === 'workfort:open-printer-credentials') listener = l as (e: Event) => void;
    });
  });

  it("opens the app's window for a printer that this computer connects to the open Fort", async () => {
    await install(printer());
    expect(ask()).toBe(true);
    expect(app.openPrinterCredentials.mock.calls).toEqual([['prt_1']]);
  });

  it('only ever asks for the access code, also when a different printer answered', async () => {
    await install(printer({ state: 'printer_changed' }));
    expect(ask()).toBe(true);
    expect(app.openPrinterCredentials).toHaveBeenCalledOnce();
    expect(app.openReconnectPrinter).not.toHaveBeenCalled();
    expect(app.openPrinterCode).not.toHaveBeenCalled();
  });

  it.each([
    ['is shared with another Fort', { fort: 'work' }],
    ['is not shared', { shared: false, state: 'off', fort: undefined, bridged: undefined }],
    ['is signed out', { state: 'signed_out', bridged: undefined }],
    ['was refused by the Fort', { state: 'not_allowed', bridged: undefined }],
    ['is on another computer now', { state: 'replaced', bridged: undefined }],
    ['is on another computer now, and refuses the code here', { bridged: undefined }],
  ] as [string, Partial<Printer>][])('leaves it to the page when the printer %s', async (_, over) => {
    await install(printer(over));
    expect(ask()).toBe(false);
    expect(app.openPrinterCredentials).not.toHaveBeenCalled();
  });

  it('leaves unknown printers and unreadable requests to the page', async () => {
    await install(printer());
    for (const detail of [{ printerId: 'prt_2' }, { printerId: ['prt_1'] }, {}, null, 'prt_1']) expect(ask(detail)).toBe(false);
    app.fort = '';
    expect(ask()).toBe(false);
    expect(app.openPrinterCredentials).not.toHaveBeenCalled();
  });

  it('follows the app, whose news is newer than its first answer', async () => {
    let answer!: (s: PrintersStatus) => void;
    app.getPrinters.mockReturnValue(new Promise((done) => { answer = done; }));
    installPrinterCredentials();
    await settle();
    expect(ask()).toBe(false);
    app.tell!({ printers: [printer()] });
    answer({ printers: [] });
    await settle();
    expect(ask()).toBe(true);
    app.tell!({ printers: [] });
    expect(ask()).toBe(false);
  });

  it('says so when the app refuses after all', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await install(printer());
    app.openPrinterCredentials.mockRejectedValue(new Error('detail'));
    expect(ask()).toBe(true);
    await settle();
    expect(app.addToast.mock.calls).toEqual([['error', 'That did not work. Try again.']]);
  });

  it.each([['a browser or a phone', { desktop: false }], ['an app without printers', { can: false }]])('is not there in %s', async (_, over) => {
    Object.assign(app, over);
    await install(printer());
    expect(listener).toBeUndefined();
    expect(app.getPrinters).not.toHaveBeenCalled();
  });
});

// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import { crowdedLines, plainWordButtons } from '../lib/settings-rules.fixture';
import type { Printer, PrintersStatus, PrinterState } from '../lib/mobile';

const app = vi.hoisted(() => ({
  printers: true,
  getPrinters: vi.fn(), openAddPrinter: vi.fn(), sharePrinter: vi.fn(), openEditPrinter: vi.fn(), openPrinterCode: vi.fn(),
  openReconnectPrinter: vi.fn(), removePrinter: vi.fn(),
  listeners: [] as Array<(s: PrintersStatus) => void>,
}));
vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isDesktopApp: () => true,
  hostHas: (command: string) => command === 'get_device_bridge_status' || (command === 'printers_status' && app.printers),
  getDeviceBridgeStatus: async () => ({
    enabled: true, phones_enabled: true, serial_enabled: true, browsers_enabled: true, connection: 'connected', error: null, devices: [], local_listen: null,
  }),
  getPrinters: app.getPrinters, openAddPrinter: app.openAddPrinter, sharePrinter: app.sharePrinter, openEditPrinter: app.openEditPrinter,
  openPrinterCode: app.openPrinterCode, openReconnectPrinter: app.openReconnectPrinter, removePrinter: app.removePrinter,
  listenHost: async (event: string, handler: never) => {
    if (event === 'workfort://printers-status') app.listeners.push(handler);
    return () => {};
  },
}));
const narrow = vi.hoisted(() => ({ is: false }));
vi.mock('../lib/narrow', () => ({ createNarrow: () => () => narrow.is }));
vi.mock('../stores/services', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stores/services')>()), fortName: () => 'home',
}));
const { default: SharingSettings } = await import('./sharing-settings');
type SharingPage = import('./sharing-settings').SharingPage;
const { toasts } = await import('../stores/toasts');

const MODEL = 'Elegoo Centauri Carbon 2';
const printer = (over: Partial<Printer> = {}): Printer =>
  ({ id: 'p1', name: 'Workshop', model: MODEL, shared: false, allow_control: false, state: 'off', ...over });
const shared = (over: Partial<Printer> = {}) => printer({ shared: true, state: 'connected', fort: 'home', fort_name: 'Home', ...over });
const of = (...printers: Printer[]): PrintersStatus => ({ printers });

describe('3D printers in Settings > Sharing', () => {
  let dispose: () => void;
  let page: SharingPage | null;
  const settle = async () => {
    for (let i = 0; i < 3; i += 1) await new Promise((done) => setTimeout(done));
    flush();
  };
  const mount = async (...printers: Printer[]) => {
    app.getPrinters.mockResolvedValue(of(...printers));
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <SharingSettings open active onPage={(p) => { page = p; }} />, root);
    await settle();
    const kind = document.querySelector<HTMLElement>('[data-sharing-kind=printer]');
    (kind?.querySelector('button') ?? kind)?.click();
    await settle();
  };
  const row = (id = 'p1') => document.querySelector<HTMLElement>(`[data-printer=${id}]`)!;
  const state = (id = 'p1') => row(id).querySelector('[data-printer-state]')!;
  const button = (label: string) => document.querySelector(`void-button[aria-label="${label}"]`);
  const send = async (el: Element, type: string, detail: unknown = {}) => {
    el.dispatchEvent(new CustomEvent(type, { bubbles: true, detail }));
    await settle();
  };
  const toggle = () => document.querySelector<HTMLElement & { checked: boolean }>('void-switch[aria-label="Share Workshop with the Fort"]')!;
  const flip = async (checked: boolean) => {
    toggle().checked = checked; // as the component does before it tells
    await send(toggle(), 'void-change', { checked });
  };

  beforeEach(() => {
    app.printers = true;
    app.listeners = [];
    narrow.is = false;
    page = null;
    for (const f of Object.values(app)) if (vi.isMockFunction(f)) f.mockReset().mockResolvedValue(of());
  });
  afterEach(() => {
    dispose();
    document.body.replaceChildren();
  });

  it('are only there where the app has printers', async () => {
    app.printers = false;
    await mount(printer());
    expect(document.querySelector('[data-sharing-kind=printer]')).toBeNull();
    expect(document.querySelector('[data-sharing-kind=adb]')).not.toBeNull();
    expect(app.getPrinters).not.toHaveBeenCalled();
  });

  it('start unshared, and are shared to watch only', async () => {
    await mount(printer());
    expect(document.querySelector('h3')!.textContent).toBe('Share 3D printers with the Fort');
    expect(document.querySelector('[data-sharing-caption]')!.textContent).toBe('Printer addresses and access codes stay on this computer.');
    expect([toggle().checked, state().textContent, row().querySelector('[data-printer-can]')]).toEqual([false, `Not shared · ${MODEL}`, null]);
    app.sharePrinter.mockResolvedValue(of(shared()));
    await flip(true);
    expect(app.sharePrinter.mock.calls).toEqual([['p1', true]]);
    expect([toggle().checked, state().textContent, row().querySelector('[data-printer-can]')!.textContent]).toEqual([true, `Ready · ${MODEL}`, 'Watch only']);
    expect(crowdedLines(document.body)).toEqual([]);
    expect(plainWordButtons(document.body)).toEqual([]);
  });

  it('say each state, and only color what is wrong', async () => {
    const said = async (name: PrinterState, over: Partial<Printer> = {}) => {
      app.listeners.forEach((l) => l(of(shared({ state: name, ...over }))));
      await settle();
      const label = state().querySelector('.printer__model > span')!;
      return [label.textContent, label.getAttribute('data-color')];
    };
    await mount(shared());
    expect(await said('connecting')).toEqual(['Connecting…', null]);
    expect(await said('printer_offline')).toEqual(['Not reachable', null]);
    expect(await said('printer_busy')).toEqual(['Too many programs are connected to the printer', null]);
    expect(await said('fort_offline')).toEqual(['Fort not reachable', null]);
    expect(await said('signed_out')).toEqual(['Sign in to the Fort again', null]);
    expect(await said('no_service')).toEqual(['This Fort has no 3D Printers app', null]);
    expect(await said('not_allowed')).toEqual(['You may not share printers with this Fort', 'error']);
    expect(await said('replaced')).toEqual(['Shared from another computer', null]);
    expect(await said('developer_mode_off')).toEqual(['Ready', null]);
    expect(await said('developer_mode_off', { allow_control: true })).toEqual(['Developer Mode is off', 'caution']);
    expect(await said('printer_access_code')).toEqual(['Wrong access code', 'error']);
    await send(button('Update code: Workshop')!, 'void-click');
    expect(app.openPrinterCode.mock.calls).toEqual([['p1']]);
  });

  it('offer to connect again only when a different printer answered', async () => {
    await mount(shared());
    expect(button('Connect again: Workshop')).toBeNull();
    app.openReconnectPrinter.mockResolvedValue(of(shared({ state: 'printer_changed' })));
    app.listeners.forEach((l) => l(of(shared({ state: 'printer_changed' }))));
    await settle();
    expect(state().textContent).toBe(`A different printer answered · ${MODEL}`);
    await send(button('Connect again: Workshop')!, 'void-click');
    expect(app.openReconnectPrinter.mock.calls).toEqual([['p1']]);
  });

  it('name the Fort when it is not the one that is open', async () => {
    await mount(shared({ fort: 'work', fort_name: 'Work' }));
    expect(state().textContent).toBe(`Ready · ${MODEL} · Work`);
  });

  it('leave what the Fort can do to the window of the app', async () => {
    await mount(shared());
    app.openEditPrinter.mockResolvedValue(of(shared()));
    await send(button('Edit what the Fort can do with Workshop')!, 'void-click');
    expect(app.openEditPrinter.mock.calls).toEqual([['p1']]);
    expect(row().querySelector('[data-printer-can]')!.textContent).toBe('Watch only');
    app.listeners.forEach((l) => l(of(shared({ allow_control: true }))));
    await settle();
    expect(row().querySelector('[data-printer-can]')!.textContent).toBe('Print and stop');
  });

  it('go back to what is so when a command fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await mount(printer());
    app.sharePrinter.mockRejectedValue(new Error('detail'));
    await flip(true);
    expect(toggle().checked).toBe(false);
    expect(toasts().at(-1)).toMatchObject({ variant: 'error', message: 'That did not work. Try again.' });
  });

  it('are removed only after asking', async () => {
    await mount(printer());
    await send(row().querySelector('[data-action=remove]')!, 'void-select');
    expect(app.removePrinter).not.toHaveBeenCalled();
    expect(document.querySelector('[data-dialog=remove-printer]')!.textContent).toContain('You can add it again later.');
    await send(document.querySelector('[data-action=confirm-remove-printer]')!, 'void-click');
    expect(app.removePrinter.mock.calls).toEqual([['p1']]);
    expect(row()).toBeNull();
  });

  it('have pages of their own in a narrow window', async () => {
    narrow.is = true;
    await mount(shared({ state: 'printer_access_code' }), printer({ id: 'p2', name: 'Attic' }));
    expect(page!.title).toBe('3D printers');
    expect([...document.querySelectorAll('[data-printer]')].map((r) => r.textContent)).toEqual(['AtticNot shared', 'WorkshopWrong access code']);
    row().querySelector('button')!.click();
    await settle();
    expect([page!.title, page!.remove, page!.actions!.map((a) => a.label)]).toEqual(['Workshop', undefined, ['Update access code', 'Remove']]);
    expect(button('Update code: Workshop')).not.toBeNull();
    app.openEditPrinter.mockResolvedValue(of(shared()));
    document.querySelector<HTMLElement>('[data-printer-can] button')!.click();
    await settle();
    expect(app.openEditPrinter.mock.calls).toEqual([['p1']]);
    page!.back();
    await settle();
    page!.back();
    await settle();
    expect(page).toBeNull();
  });
});

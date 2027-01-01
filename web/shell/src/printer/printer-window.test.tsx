// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import '@voidable/ui';
import type { PrinterInWindow, PrinterWindowState } from './api';

const app = vi.hoisted(() => ({
  addPrinter: vi.fn(), editPrinter: vi.fn(), updateCode: vi.fn(), saveCode: vi.fn(), reconnectPrinter: vi.fn(), closePrinterWindow: vi.fn(), findPrinters: vi.fn(),
}));
vi.mock('./api', () => app);
const { default: PrinterWindow } = await import('./printer-window');

const settle = async () => {
  for (let i = 0; i < 3; i += 1) await new Promise((done) => setTimeout(done));
  flush();
};
const send = async (el: Element, type: string, detail?: unknown) => {
  el.dispatchEvent(new CustomEvent(type, { bubbles: true, cancelable: true, detail }));
  await settle();
};
const button = (name: string) =>
  [...document.querySelectorAll<HTMLElement & { disabled: boolean }>('void-button')].find((b) => b.textContent!.trim() === name)!;
const press = (name: string) => send(button(name), 'void-click');
const field = (name: string) => document.querySelector<HTMLElement & { error: string }>(`[data-field=${name}]`)!;
const input = (name: string) => field(name).querySelector<HTMLElement & { value: string; type: string }>('void-input')!;
const type = (name: string, value: string) => send(input(name), 'void-input', { value });
const choose = async (value: string) => {
  document.querySelector<HTMLElement>(`[data-choice="${value}"]`)!.click();
  await settle();
};
const heading = () => document.querySelector('h1')!.textContent;
const CC2 = 'On the printer, open the Device screen. The code is under LAN-Only Mode.';
const printer = (over: Partial<PrinterInWindow> = {}): PrinterInWindow =>
  ({ name: 'Workshop', driver: 'elegoo_cc2', fort_name: 'Home', allow_control: false, storage: [], ...over });

describe('PrinterWindow', () => {
  let dispose: () => void;
  const mount = async (task: PrinterWindowState['task'] = 'add', about: PrinterInWindow | null = task === 'add' ? null : printer()) => {
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <PrinterWindow state={{ theme: 'dark', task, printer: about } as PrinterWindowState} />, root);
    await settle();
  };
  beforeEach(() => {
    for (const f of Object.values(app)) f.mockReset().mockResolvedValue({ problem: '' });
    app.findPrinters.mockResolvedValue([{ host: '192.0.2.7', name: '', model: 'Elegoo Centauri Carbon 2', driver: 'elegoo_cc2' }]);
  });
  afterEach(() => {
    dispose();
    document.body.replaceChildren();
  });

  it('adds a printer that was found, and shows the access code as it is typed', async () => {
    await mount();
    expect(document.querySelector('[data-choice="192.0.2.7"]')!.textContent!.trim()).toBe('Elegoo Centauri Carbon 2');
    expect(field('access_code').textContent).toContain('You find it in the network settings on the printer.');
    await choose('192.0.2.7');
    expect([input('host').value, input('name').value]).toEqual(['192.0.2.7', 'Elegoo Centauri Carbon 2']);
    expect(field('access_code').textContent).toContain(CC2);
    expect(input('access_code').type).toBe('text');
    await type('access_code', ' Ab3d ');
    await press('Add printer');
    expect(app.addPrinter.mock.calls).toEqual([['192.0.2.7', 'Elegoo Centauri Carbon 2', 'Ab3d']]);
  });

  it('shows what is wrong at its field until that changes', async () => {
    app.addPrinter.mockResolvedValue({ problem: 'host' });
    app.findPrinters.mockResolvedValue([]);
    await mount();
    expect(document.querySelector('[data-none-found]')!.textContent).toBe('No printer found. Turn it on, or enter its address.');
    await press('Add printer');
    expect(field('host').error).toBe('No printer found at this address.');
    expect([field('name').error, field('access_code').error]).toEqual(['', '']);
    await type('host', '192.0.2.8');
    expect(field('host').error).toBe('');
  });

  it('can be used when the search or the command fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    app.findPrinters.mockRejectedValue(new Error('no network'));
    app.addPrinter.mockRejectedValue(new Error('secret detail'));
    await mount();
    expect(button('Search again').disabled).toBe(false);
    await press('Add printer');
    expect(document.querySelector('.printer-window__failed')!.textContent).toBe('That did not work. Try again.');
    expect(button('Add printer').disabled).toBe(false);
  });

  it('lets the Fort print only when that is chosen and saved', async () => {
    await mount('edit', printer({ storage: ['10.0.0.5:9000'] }));
    expect(heading()).toBe('What the Fort can do with Workshop');
    expect(document.querySelector('[data-about]')!.textContent).toBe('Fort: Home');
    expect(field('storage')).toBeNull();
    await press('Cancel');
    expect(app.closePrinterWindow).toHaveBeenCalledOnce();
    expect(app.editPrinter).not.toHaveBeenCalled();
    await choose('control');
    await type('storage', '10.0.0.5:9000, 10.0.0.6');
    await press('Save');
    await choose('watch');
    await press('Save');
    expect(app.editPrinter.mock.calls).toEqual([[true, ['10.0.0.5:9000', '10.0.0.6']], [false, []]]);
  });

  it('tries a new access code, and offers to save it only when the printer is off', async () => {
    await mount('code');
    expect([heading(), document.querySelector('[data-about]')!.textContent]).toEqual(['Update access code', 'Workshop']);
    expect(field('access_code').textContent).toContain(CC2);
    let answer!: (r: { problem: string }) => void;
    app.updateCode.mockReturnValueOnce(new Promise((done) => { answer = done; }));
    await type('access_code', ' K7M2QX9P ');
    await press('Update');
    expect(document.querySelector<HTMLElement & { disabled: boolean }>('[data-action=try-code]')).toMatchObject({ disabled: true });
    expect(document.querySelector('[data-action=try-code]')!.textContent).toContain('Connecting…');
    answer({ problem: 'refused' });
    await settle();
    expect(field('access_code').error).toBe('The printer did not accept this code. Check it on the printer, then try again.');
    expect(button('Save anyway')).toBeUndefined();
    app.updateCode.mockResolvedValueOnce({ problem: 'other' });
    await press('Update');
    expect(field('access_code').error).toBe('A different printer answered. Check which printer is connected.');
    app.updateCode.mockResolvedValueOnce({ problem: 'unreachable' });
    await press('Update');
    expect(field('access_code').textContent).toContain('Printer not reachable. Turn it on and try again, or save the code now. It is used as soon as the printer is back.');
    expect(button('Try again')).toBeDefined();
    await press('Save anyway');
    expect(app.updateCode.mock.calls).toEqual([['K7M2QX9P'], ['K7M2QX9P'], ['K7M2QX9P']]);
    expect(app.saveCode.mock.calls).toEqual([['K7M2QX9P']]);
  });

  it('connects again to another printer, without a way to save an untried code', async () => {
    await mount('reconnect');
    expect(heading()).toBe('Connect to this printer again?');
    expect(document.body.textContent).toContain('A different printer answered. Only continue if you reset or replaced this printer yourself.');
    expect(input('access_code').value).toBe('');
    app.reconnectPrinter.mockResolvedValueOnce({ problem: 'unreachable' });
    await type('access_code', 'K7M2QX9P');
    await press('Connect again');
    expect(field('access_code').textContent).toContain('Printer not reachable. Turn it on and try again.');
    expect(button('Save anyway')).toBeUndefined();
    await press('Try again');
    expect(app.reconnectPrinter.mock.calls).toEqual([['K7M2QX9P'], ['K7M2QX9P']]);
    expect([app.updateCode, app.saveCode].flatMap((f) => f.mock.calls)).toEqual([]);
  });
});

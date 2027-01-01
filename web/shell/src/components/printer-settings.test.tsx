// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import { crowdedLines, plainWordButtons } from '../lib/settings-rules.fixture';
import type { Printer, PrintersStatus } from '../lib/mobile';

const app = vi.hoisted(() => ({
  has: true,
  getPrinters: vi.fn(), openAddPrinter: vi.fn(), sharePrinter: vi.fn(), controlPrinter: vi.fn(), removePrinter: vi.fn(),
  listeners: [] as Array<(s: PrintersStatus) => void>,
}));
vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isDesktopApp: () => true,
  hostHas: () => app.has,
  getPrinters: app.getPrinters, openAddPrinter: app.openAddPrinter, sharePrinter: app.sharePrinter,
  controlPrinter: app.controlPrinter, removePrinter: app.removePrinter,
  listenHost: async (_: string, handler: never) => {
    app.listeners.push(handler);
    return () => {};
  },
}));
const { default: PrinterSettings } = await import('./printer-settings');
const { toasts } = await import('../stores/toasts');

const printer = (over: Partial<Printer> = {}): Printer => ({ id: 'p1', name: 'Workshop', shared: false, allow_control: false, state: 'off', ...over });
const shared = (over: Partial<Printer> = {}) => printer({ shared: true, state: 'connected', fort: 'home', fort_name: 'Home', ...over });
const of = (...printers: Printer[]): PrintersStatus => ({ printers });

describe('PrinterSettings', () => {
  let dispose: () => void;
  const settle = async () => {
    for (let i = 0; i < 3; i += 1) await new Promise((done) => setTimeout(done));
    flush();
  };
  const mount = async (...printers: Printer[]) => {
    app.getPrinters.mockResolvedValue(of(...printers));
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <PrinterSettings />, root);
    await settle();
  };
  const toggle = (name: string) => document.querySelector<HTMLElement & { checked: boolean }>(`void-switch[aria-label="${name}"]`);
  const flip = async (name: string, checked: boolean) => {
    const el = toggle(name)!;
    el.checked = checked; // as the component does before it tells
    el.dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { checked } }));
    await settle();
  };
  const SHARE = 'Share Workshop';
  const CONTROL = 'Allow control of Workshop';

  beforeEach(() => {
    app.has = true;
    app.listeners = [];
    for (const f of [app.getPrinters, app.openAddPrinter, app.sharePrinter, app.controlPrinter, app.removePrinter]) f.mockReset();
  });
  afterEach(() => {
    dispose();
    document.body.replaceChildren();
  });

  it('is only there where the app has printers', async () => {
    app.has = false;
    await mount(printer());
    expect(document.body.textContent).toBe('');
    expect(app.getPrinters).not.toHaveBeenCalled();
  });

  it('shows a new printer as not shared, without control', async () => {
    await mount(printer());
    expect(toggle(SHARE)!.checked).toBe(false);
    expect(toggle(CONTROL)).toBeNull();
    expect(document.querySelector('[data-printer-state]')!.textContent).toBe('Not shared');
    expect(document.body.textContent).toContain('Printer addresses and access codes stay on this computer.');
  });

  it('shares it read-only', async () => {
    await mount(printer());
    app.sharePrinter.mockResolvedValue(of(shared()));
    await flip(SHARE, true);
    expect(app.sharePrinter.mock.calls).toEqual([['p1', true]]);
    expect(toggle(SHARE)!.checked).toBe(true);
    expect(toggle(CONTROL)!.checked).toBe(false);
    expect(document.querySelector('[data-printer-control]')!.textContent).toContain(
      'Read-only until turned on. Turning this on lets your Fort send prints and stop the printer.',
    );
    expect(crowdedLines(document.body)).toEqual([]);
    expect(plainWordButtons(document.body)).toEqual([]);
  });

  it('keeps control off until the app says it is on', async () => {
    await mount(shared());
    app.controlPrinter.mockResolvedValue(of(shared()));
    await flip(CONTROL, true);
    expect(app.controlPrinter.mock.calls).toEqual([['p1', true]]);
    expect(toggle(CONTROL)!.checked).toBe(false);
    app.listeners.forEach((l) => l(of(shared({ allow_control: true }))));
    await settle();
    expect(toggle(CONTROL)!.checked).toBe(true);
    app.controlPrinter.mockResolvedValue(of(shared()));
    await flip(CONTROL, false);
    expect(app.controlPrinter).toHaveBeenLastCalledWith('p1', false);
    expect(toggle(CONTROL)!.checked).toBe(false);
  });

  it('goes back to what is so when a command fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await mount(printer());
    app.sharePrinter.mockRejectedValue(new Error('detail'));
    await flip(SHARE, true);
    expect(toggle(SHARE)!.checked).toBe(false);
    expect(toasts().at(-1)).toMatchObject({ variant: 'error' });
  });

  it('removes a printer only after asking', async () => {
    await mount(printer());
    app.removePrinter.mockResolvedValue(of());
    const item = document.querySelector('[data-action=remove]')!;
    item.dispatchEvent(new CustomEvent('void-select', { bubbles: true, detail: { value: 'remove' } }));
    await settle();
    expect(app.removePrinter).not.toHaveBeenCalled();
    document.querySelector('[data-action=confirm-remove]')!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await settle();
    expect(app.removePrinter.mock.calls).toEqual([['p1']]);
    expect(document.querySelector('[data-printer]')).toBeNull();
  });
});

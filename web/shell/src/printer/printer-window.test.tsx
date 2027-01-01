// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import '@voidable/ui';
import type { PrinterWindowState } from './api';

const app = vi.hoisted(() => ({ addPrinter: vi.fn(), allowControl: vi.fn(), closePrinterWindow: vi.fn(), findPrinters: vi.fn() }));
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
const field = (name: string) => document.querySelector<HTMLElement & { error: string }>(`[data-field=${name}]`)!;
const input = (name: string) => field(name).querySelector<HTMLElement & { value: string; type: string }>('void-input')!;
const type = (name: string, value: string) => send(input(name), 'void-input', { value });

describe('PrinterWindow', () => {
  let dispose: () => void;
  const mount = async (control: PrinterWindowState['control'] = null) => {
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <PrinterWindow control={control} />, root);
    await settle();
  };
  beforeEach(() => {
    app.addPrinter.mockReset().mockResolvedValue({ problem: '' });
    app.allowControl.mockReset().mockResolvedValue({ problem: '' });
    app.closePrinterWindow.mockReset().mockResolvedValue(undefined);
    app.findPrinters.mockReset().mockResolvedValue([{ host: '192.0.2.7', name: '', model: 'Centauri Carbon 2' }]);
  });
  afterEach(() => {
    dispose();
    document.body.replaceChildren();
  });

  it('adds a printer that was found', async () => {
    await mount();
    document.querySelector<HTMLElement>('void-radio')!.click();
    await settle();
    expect([input('host').value, input('name').value]).toEqual(['192.0.2.7', 'Centauri Carbon 2']);
    expect(input('access_code').type).toBe('password');
    await type('access_code', ' Ab3d ');
    await send(button('Add printer'), 'void-click');
    expect(app.addPrinter.mock.calls).toEqual([['192.0.2.7', 'Centauri Carbon 2', 'Ab3d']]);
    expect(app.allowControl).not.toHaveBeenCalled();
  });

  it('shows what is wrong at its field until that changes', async () => {
    app.addPrinter.mockResolvedValue({ problem: 'host' });
    app.findPrinters.mockResolvedValue([]);
    await mount();
    expect(document.querySelector('void-radio')).toBeNull();
    await send(button('Add printer'), 'void-click');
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
    await send(button('Add printer'), 'void-click');
    expect(document.querySelector('[role=alert]')!.textContent).toBe('Something went wrong.');
    expect(button('Add printer').disabled).toBe(false);
  });

  it('allows control only when asked to, for the fort it names', async () => {
    await mount({ name: 'Workshop', fort_name: 'Home', storage: ['10.0.0.5:9000'] });
    expect(document.querySelector('h1')!.textContent).toBe('Allow control of Workshop?');
    expect(document.querySelector('[data-fort]')!.textContent).toBe('Fort: Home');
    expect(app.findPrinters).not.toHaveBeenCalled();
    await send(button('Cancel'), 'void-click');
    expect(app.closePrinterWindow).toHaveBeenCalledOnce();
    expect(app.allowControl).not.toHaveBeenCalled();
    await type('storage', '10.0.0.5:9000, 10.0.0.6');
    await send(button('Allow control'), 'void-click');
    expect(app.allowControl.mock.calls).toEqual([[['10.0.0.5:9000', '10.0.0.6']]]);
  });

  it('allows control without a trusted address', async () => {
    await mount({ name: 'Workshop', fort_name: 'Home', storage: [] });
    await send(button('Allow control'), 'void-click');
    expect(app.allowControl.mock.calls).toEqual([[[]]]);
  });
});

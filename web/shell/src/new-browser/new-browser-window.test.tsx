// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import '@voidable/ui';

const app = vi.hoisted(() => ({ createBrowser: vi.fn(), closeNewBrowser: vi.fn() }));
vi.mock('./api', () => app);
const { default: NewBrowserWindow } = await import('./new-browser-window');

const settle = async () => {
  for (let i = 0; i < 3; i += 1) await new Promise((done) => setTimeout(done));
  flush();
};
const one = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const send = async (el: Element, type: string, detail?: unknown) => {
  el.dispatchEvent(new CustomEvent(type, { bubbles: true, cancelable: true, detail }));
  await settle();
};
const button = (name: string) =>
  [...document.querySelectorAll<HTMLElement & { disabled: boolean }>('void-button')].find((b) => b.textContent!.trim() === name)!;
const press = (name: string) => send(button(name), 'void-click');
const type = (value: string) => send(one('[data-websites] void-input'), 'void-input', { value });
const chips = () => [...document.querySelectorAll('[data-website]')].map((c) => c.getAttribute('data-website'));
const choose = async (value: string) => {
  one(`void-radio[value=${value}]`).click();
  await settle();
};
const allow = (id: string) => send(one(`[data-permission=${id}]`), 'void-change', { value: 'on', checked: true });
const term = async (value: string) => {
  const select = one<HTMLSelectElement>('void-select select');
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
};
const until = (value: string) => send(one('[data-until]'), 'void-input', { value });

describe('NewBrowserWindow', () => {
  let dispose: () => void;
  beforeEach(async () => {
    app.createBrowser.mockReset().mockResolvedValue(undefined);
    app.closeNewBrowser.mockReset().mockResolvedValue(undefined);
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <NewBrowserWindow />, root);
    await settle();
  });
  afterEach(() => {
    dispose();
    document.body.innerHTML = '';
  });

  it('starts with the safe choices, and makes nothing without a website', async () => {
    expect(one<HTMLElement & { value: string }>('void-radio-group').value).toBe('listed');
    expect(one('[data-websites]').hidden).toBe(false);
    for (const box of document.querySelectorAll<HTMLElement & { checked: boolean }>('void-checkbox')) expect(box.checked).toBe(false);
    expect(one<HTMLSelectElement>('void-select select').value).toBe('session');
    expect(one('[data-until]')).toBeNull();
    expect(button('Create browser').disabled).toBe(true);
    await press('Create browser');
    expect(app.createBrowser).not.toHaveBeenCalled();
  });

  it('adds and removes websites, each once', async () => {
    for (const typed of ['shop.example', 'https://SHOP.example/cart', 'pay.example']) {
      await type(typed);
      await press('Add');
    }
    expect(chips()).toEqual(['https://shop.example', 'https://pay.example']);
    await send(one('[data-website="https://shop.example"]'), 'void-remove');
    expect(chips()).toEqual(['https://pay.example']);
    await press('Create browser');
    expect(app.createBrowser).toHaveBeenCalledExactlyOnceWith({
      any_website: false, websites: ['https://pay.example'], allow_downloads: false, place_orders: false, term: 'session',
    });
  });

  it('keeps an address that is no website in the field, and makes no browser', async () => {
    await type('file:///etc/passwd');
    await press('Create browser');
    expect(chips()).toEqual([]);
    expect(one('[data-websites] void-input').getAttribute('error') ?? one<HTMLElement & { error: string }>('[data-websites] void-input').error)
      .toBe('Use an http:// or https:// URL');
    expect(app.createBrowser).not.toHaveBeenCalled();
  });

  it('takes a website that was typed but not added', async () => {
    await type('shop.example');
    await press('Create browser');
    expect(app.createBrowser.mock.calls[0][0].websites).toEqual(['https://shop.example']);
  });

  it('hides the websites for any website, and sends none', async () => {
    await type('shop.example');
    await press('Add');
    await choose('any');
    expect(one('[data-websites]').hidden).toBe(true);
    await allow('downloads');
    await allow('orders');
    await term('until_revoked');
    await press('Create browser');
    expect(app.createBrowser).toHaveBeenCalledExactlyOnceWith({
      any_website: true, websites: [], allow_downloads: true, place_orders: true, term: 'until_revoked',
    });
    await choose('listed');
    expect(one('[data-websites]').hidden).toBe(false);
    expect(chips()).toEqual(['https://shop.example']);
  });

  it('asks for the date only with Until a date, and needs one to come', async () => {
    await choose('any');
    await term('until');
    expect(one('[data-until]')).not.toBeNull();
    expect(button('Create browser').disabled).toBe(true);
    await until('2020-01-01T10:00');
    expect(button('Create browser').disabled).toBe(true);
    await until('2099-01-31T18:30');
    await press('Create browser');
    expect(app.createBrowser.mock.calls[0][0]).toMatchObject({ term: 'until', until: '2099-01-31T18:30' });
    await term('session');
    expect(one('[data-until]')).toBeNull();
  });

  it('says so when the app refuses, and can try again', async () => {
    app.createBrowser.mockRejectedValueOnce('disk full');
    await choose('any');
    await press('Create browser');
    expect(one('[role=alert]').textContent).toBe('Something went wrong.');
    await press('Create browser');
    expect(app.createBrowser).toHaveBeenCalledTimes(2);
    expect(one('[role=alert]').textContent).toBe('');
  });

  it('Cancel closes the window and makes nothing', async () => {
    await press('Cancel');
    expect(app.closeNewBrowser).toHaveBeenCalledOnce();
    expect(app.createBrowser).not.toHaveBeenCalled();
  });
});

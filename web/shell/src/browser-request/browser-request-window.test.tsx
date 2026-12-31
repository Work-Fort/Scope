// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import '@voidable/ui';
import type { BrowserQuestion } from './api';

const app = vi.hoisted(() => ({
  getBrowserRequest: vi.fn(), fitBrowserRequest: vi.fn(), denyWebsite: vi.fn(), allowWebsite: vi.fn(), allowAnyWebsite: vi.fn(),
}));
vi.mock('./api', () => ({ ...app, REQUEST_CHANGED: 'workfort:browser-request' }));
let resized = () => {};
vi.stubGlobal('ResizeObserver', class {
  constructor(call: () => void) { resized = call; }
  observe() {}
  unobserve() {}
  disconnect() {}
});
const { default: BrowserRequestWindow, SETTLE_MS } = await import('./browser-request-window');

const SHARED: BrowserQuestion = {
  id: 'tab_1/b1', shared: true, agent: 'sales-helper', current: 'https://shop.example',
  origin: 'https://pay.example', url: 'https://pay.example/checkout?order=1042',
};
const ISOLATED: BrowserQuestion = { ...SHARED, id: 'bgr_1/b1', shared: false, agent: '' };

const settle = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((done) => setTimeout(done));
  flush();
};
const text = (selector: string) => document.querySelector(selector)?.textContent?.trim();
const button = (name: string) =>
  [...document.querySelectorAll<HTMLElement & { disabled: boolean }>('.browser-request__footer void-button')].find((b) => b.textContent!.trim() === name);
const press = async (name: string) => {
  button(name)!.dispatchEvent(new CustomEvent('void-click', { bubbles: true, cancelable: true }));
  await settle();
};
const chooseAny = async () => {
  document.querySelector('[data-action=any]')!.dispatchEvent(new CustomEvent('void-select', { bubbles: true, cancelable: true }));
  await settle();
};
const replaceWith = async (q: BrowserQuestion | null) => {
  app.getBrowserRequest.mockResolvedValue(q);
  window.dispatchEvent(new CustomEvent('workfort:browser-request'));
  await settle();
};
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe('BrowserRequestWindow', () => {
  let dispose = () => {};
  const open = async (q: BrowserQuestion) => {
    app.getBrowserRequest.mockResolvedValue(q);
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <BrowserRequestWindow />, root);
    await settle();
  };
  beforeEach(() => {
    for (const f of Object.values(app)) f.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    dispose();
    document.body.innerHTML = '';
  });

  it('asks about a shared tab', async () => {
    await open(SHARED);
    expect(text('h1')).toBe('Open another website?');
    expect(text('.browser-request__lead')).toBe('The tab you share with sales-helper is on shop.example. It wants to go to:');
    expect(text('.browser-request__website')).toBe('pay.example');
    expect(text('.browser-request__url')).toBe('https://pay.example/checkout?order=1042');
    expect(text('.browser-request__note')).toBe('If you allow it, sales-helper can also work on this website until you stop sharing the tab.');
    resized();
    expect(app.fitBrowserRequest).toHaveBeenCalledOnce();
    await chooseAny();
    expect(text('h1')).toBe('Allow any website?');
    expect(text('.browser-request__lead')).toBe("sales-helper can open every website in this tab until you stop sharing it. You won't be asked again.");
    expect(text('.browser-request__warning')).toBe("This is your own Chrome. sales-helper can use the accounts you're logged in to.");
    expect(document.querySelector('.browser-request__address')).toBeNull();
    expect(document.body.textContent).not.toContain('—');
  });

  it('says "an agent" when the name is unknown', async () => {
    await open({ ...SHARED, agent: '' });
    expect(text('.browser-request__lead')).toBe('The tab you share with an agent is on shop.example. It wants to go to:');
    expect(text('.browser-request__note')).toBe('If you allow it, an agent can also work on this website until you stop sharing the tab.');
    await chooseAny();
    expect(text('.browser-request__lead')).toBe("An agent can open every website in this tab until you stop sharing it. You won't be asked again.");
    expect(text('.browser-request__warning')).toBe("This is your own Chrome. An agent can use the accounts you're logged in to.");
  });

  it('asks about a browser for agents, without the line about the own Chrome', async () => {
    await open(ISOLATED);
    expect(text('.browser-request__lead')).toBe('The browser for agents is on shop.example. It wants to go to:');
    expect(text('.browser-request__note')).toBe('If you allow it, agents can also work on this website as long as they can use this browser.');
    await chooseAny();
    expect(text('.browser-request__lead')).toBe("Agents can open every website in this browser. You won't be asked again.");
    expect(document.querySelector('.browser-request__warning')).toBeNull();
  });

  it('leaves out where the tab is when nobody knows', async () => {
    await open({ ...ISOLATED, current: '' });
    expect(text('.browser-request__lead')).toBe('The browser for agents wants to go to:');
  });

  it('marks a website without https', async () => {
    await open({ ...SHARED, origin: 'http://pay.example:8080', url: 'http://pay.example:8080/' });
    expect(text('.browser-request__website')).toBe('http://pay.example:8080');
  });

  it.each([["Don't allow", 'denyWebsite'], ['Allow this website', 'allowWebsite']] as const)('%s answers this question, once', async (name, command) => {
    await open(SHARED);
    await press(name);
    await press(name);
    expect(app[command]).toHaveBeenCalledExactlyOnceWith('tab_1/b1');
    for (const other of ['denyWebsite', 'allowWebsite', 'allowAnyWebsite'] as const) if (other !== command) expect(app[other]).not.toHaveBeenCalled();
  });

  it('Cancel goes back to the question, and only the red button allows every website', async () => {
    await open(SHARED);
    await chooseAny();
    expect(button('Allow this website')).toBeUndefined();
    await press('Cancel');
    expect(text('h1')).toBe('Open another website?');
    for (const f of [app.denyWebsite, app.allowWebsite, app.allowAnyWebsite]) expect(f).not.toHaveBeenCalled();
    await chooseAny();
    await press('Allow any website');
    expect(app.allowAnyWebsite).toHaveBeenCalledExactlyOnceWith('tab_1/b1');
    expect(app.allowWebsite).not.toHaveBeenCalled();
  });

  it('shows the step that took the place of another, and takes no press meant for that one', async () => {
    await open(SHARED);
    await chooseAny();
    await replaceWith({ ...SHARED, id: 'tab_1/b2', origin: 'https://evil.example', url: 'https://evil.example/' });
    expect(text('h1')).toBe('Open another website?');
    expect(text('.browser-request__website')).toBe('evil.example');
    await press('Allow this website');
    expect(app.allowWebsite).not.toHaveBeenCalled();
    await wait(SETTLE_MS);
    await press('Allow this website');
    expect(app.allowWebsite).toHaveBeenCalledExactlyOnceWith('tab_1/b2');
  });

  it('keeps the view when the same step is told again, or none', async () => {
    await open(SHARED);
    await chooseAny();
    await replaceWith({ ...SHARED });
    expect(text('h1')).toBe('Allow any website?');
    await replaceWith(null);
    expect(text('h1')).toBe('Allow any website?');
  });

  it('says so when the app fails, and can try again', async () => {
    app.allowWebsite.mockRejectedValueOnce('disk full');
    await open(SHARED);
    await press('Allow this website');
    expect(text('[role=alert]')).toBe('Something went wrong.');
    await press('Allow this website');
    expect(app.allowWebsite).toHaveBeenCalledTimes(2);
    expect(text('[role=alert]')).toBe('');
  });
});

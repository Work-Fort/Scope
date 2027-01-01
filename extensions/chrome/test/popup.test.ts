// @vitest-environment jsdom
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { View } from '../src/copilot';
import { main, render, TEXT } from '../src/popup';
import { FakePort } from './fake-chrome';

const read = (path: string) => readFileSync(`${import.meta.dirname}/../${path}`, 'utf8');
const SHOP = 'https://shop.example';
const TITLE = 'WorkFort Browser Co-Pilot';
const get = (id: string) => document.getElementById(id)!;
/** The mark, then every text, from top to bottom. */
const visible = () => [
  !get('dot').hidden ? (get('dot').className ? 'green dot' : 'blue dot') : get('warning').hasAttribute('hidden') ? 'no mark' : 'warning',
  ...[...document.body.querySelectorAll<HTMLElement>('h1, p, void-button')].filter((e) => !e.hidden).map((e) => e.textContent),
];
const shared = (agent: string, origin = SHOP, access = true): View => ({ status: 'shared', working: agent !== '', agent, origin, access });

beforeEach(() => {
  document.documentElement.innerHTML = read('public/popup.html').replace(/<script.*<\/script>/, '');
});
afterEach(() => vi.unstubAllGlobals());

it.each<[string, View, string, string[]]>([
  ['ready', { status: 'idle' }, SHOP, ['no mark', TITLE, 'Share this tab with an agent.', 'shop.example', 'Share this tab']],
  ['connecting', { status: 'connecting' }, SHOP, ['no mark', TITLE, 'Share this tab with an agent.', 'shop.example', 'Share this tab']],
  ['shared, no agent yet', shared(''), SHOP, ['blue dot', TITLE, 'Shared, waiting for an agent', 'shop.example', 'Edit access…', 'Share files', 'Stop sharing']],
  ['shared, older app', shared('', SHOP, false), SHOP, ['blue dot', TITLE, 'Shared, waiting for an agent', 'shop.example', 'Share files', 'Stop sharing']],
  ['agent at work', shared('sales-helper'), SHOP, ['green dot', TITLE, 'Shared with sales-helper', 'shop.example', 'Edit access…', 'Share files', 'Stop sharing']],
  [
    'agent without a name',
    { status: 'shared', working: true, agent: '', origin: SHOP, access: true },
    SHOP,
    ['green dot', TITLE, 'Shared with an agent', 'shop.example', 'Edit access…', 'Share files', 'Stop sharing'],
  ],
  [
    'app not running',
    { status: 'disconnected' },
    SHOP,
    ['warning', TITLE, 'WorkFort desktop app is not running.', 'Start it, then open this window again.'],
  ],
  ["page that can't be shared", { status: 'idle' }, '', ['no mark', TITLE, 'This page can’t be shared.', 'Open a website, then try again.']],
  ['sharing failed', { status: 'failed' }, SHOP, ['warning', TITLE, 'This tab couldn’t be shared.', 'shop.example', 'Share this tab']],
])('shows exactly the approved texts: %s', (_, view, origin, texts) => {
  // After another state, of which nothing may stay.
  render(document, shared('before', 'https://before.example'), SHOP);
  render(document, { status: 'disconnected' }, SHOP);
  render(document, view, origin);
  expect(visible()).toEqual(texts);
});

it('writes no em-dash', () => {
  const texts = Object.values(TEXT).map((t) => (typeof t === 'function' ? t('a') : t));
  expect([...texts, read('public/popup.html')].join()).not.toContain('\u2014');
});

it('names the scheme only of an unencrypted website', () => {
  render(document, { status: 'idle' }, 'http://shop.example:8080');
  expect(get('detail').textContent).toBe('http://shop.example:8080');
  render(document, shared('', 'http://shop.example'), SHOP);
  expect(get('detail').textContent).toBe('http://shop.example');
});

it('writes the name of an agent as text', () => {
  render(document, shared('<img id=x>'), SHOP);
  expect(get('status').textContent).toBe('Shared with <img id=x>');
  expect(document.getElementById('x')).toBeNull();
});

it('has a filled button to share, a plain outlined one to stop, and turns it off while connecting', () => {
  const button = () => ['variant', 'color', 'disabled'].map((a) => get('button').getAttribute(a));
  render(document, { status: 'connecting' }, SHOP);
  expect(button()).toEqual(['filled', 'default', '']);
  render(document, { status: 'idle' }, SHOP);
  expect(button()).toEqual(['filled', 'default', null]);
  render(document, shared(''), '');
  expect(button()).toEqual(['outline', 'default', null]);
  render(document, { status: 'failed' }, SHOP);
  expect(button()).toEqual(['filled', 'default', null]);
});

it('asks to share the tab in front, again after a failure, and to stop', async () => {
  const port = new FakePort('popup');
  vi.stubGlobal('chrome', {
    tabs: { query: async () => [{ id: 7, url: `${SHOP}/cart` }] },
    runtime: { connect: () => port },
  });
  await main();
  const press = () => get('button').click();
  press(); // still connecting
  expect(port.sent).toEqual([]);
  for (const view of [{ status: 'idle' }, { status: 'failed' }, shared('')]) {
    port.onMessage.fire(view);
    await (get('button') as HTMLElement & { updateComplete: Promise<unknown> }).updateComplete;
    press();
  }
  expect(port.sent).toEqual([{ share: 7 }, { share: 7 }, { stop: true }]);
});

it('asks for the window with files, from the moment that the tab is shared', async () => {
  const port = new FakePort('popup');
  vi.stubGlobal('chrome', {
    tabs: { query: async () => [{ id: 7, url: `${SHOP}/cart` }] },
    runtime: { connect: () => port },
  });
  await main();
  for (const view of [{ status: 'idle' }, { status: 'connecting' }, { status: 'failed' }, { status: 'disconnected' }]) {
    port.onMessage.fire(view);
    expect(get('files').hidden, view.status).toBe(true);
  }
  for (const view of [shared(''), shared('sales-helper')]) {
    port.onMessage.fire(view);
    expect(get('files').hidden).toBe(false);
    expect(['variant', 'color', 'size'].map((a) => get('files').getAttribute(a))).toEqual(
      ['variant', 'color', 'size'].map((a) => get('button').getAttribute(a)),
    );
    get('files').click();
  }
  expect(get('files').nextElementSibling).toBe(get('button'));
  expect(port.sent).toEqual([{ files: true }, { files: true }]);
});

it('asks for the window with who can use the tab, if the app has one', async () => {
  const port = new FakePort('popup');
  vi.stubGlobal('chrome', {
    tabs: { query: async () => [{ id: 7, url: `${SHOP}/cart` }] },
    runtime: { connect: () => port },
  });
  await main();
  for (const view of [{ status: 'idle' }, shared('', SHOP, false)]) {
    port.onMessage.fire(view);
    expect(get('access').hidden).toBe(true);
    get('access').click();
  }
  expect(port.sent).toEqual([]);
  port.onMessage.fire(shared(''));
  expect(get('access').getAttribute('variant')).toBe('filled');
  get('access').click();
  expect(port.sent).toEqual([{ access: true }]);
});

it('asks for no more than it needs', () => {
  const manifest = JSON.parse(read('public/manifest.json'));
  expect(manifest.permissions.sort()).toEqual(['activeTab', 'debugger', 'nativeMessaging', 'storage', 'tabs']);
  for (const key of ['host_permissions', 'optional_host_permissions', 'content_scripts', 'externally_connectable']) {
    expect(manifest).not.toHaveProperty(key);
  }
});

// @vitest-environment jsdom
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { State, Tab, View } from '../src/copilot';
import { main, render as renderView, TEXT } from '../src/popup';
import { FakePort } from './fake-chrome';

const read = (path: string) => readFileSync(`${import.meta.dirname}/../${path}`, 'utf8');
const SHOP = 'https://shop.example';
const TITLE = 'WorkFort Browser Co-Pilot';
const render = (root: Document, state: State, origin: string, others: Tab[] = []) => renderView(root, { ...state, others }, origin);
const get = (id: string) => document.getElementById(id)!;
/** The mark, then every text, from top to bottom. */
const visible = () => [
  !get('dot').hidden ? (get('dot').classList.contains('working') ? 'green dot' : 'blue dot') : get('warning').hasAttribute('hidden') ? 'no mark' : 'warning',
  ...[...document.body.querySelectorAll<HTMLElement>('h1, p, body > void-button')].filter((e) => !e.hidden).map((e) => e.textContent),
];
const shared = (agent: string, origin = SHOP, access = true): State => ({ status: 'shared', working: agent !== '', agent, origin, access });

beforeEach(() => {
  document.documentElement.innerHTML = read('public/popup.html').replace(/<script.*<\/script>/, '');
});
afterEach(() => vi.unstubAllGlobals());

it.each<[string, State, string, string[]]>([
  ['ready', { status: 'idle' }, SHOP, ['no mark', TITLE, 'Share this tab with an agent.', 'shop.example', 'Share this tab']],
  ['connecting', { status: 'connecting' }, SHOP, ['no mark', TITLE, 'Share this tab with an agent.', 'shop.example', 'Share this tab']],
  ['shared, no agent yet', shared(''), SHOP, ['blue dot', TITLE, 'Shared, waiting for an agent', 'shop.example', 'Edit access…', 'Share files', 'Stop sharing this tab']],
  ['shared, older app', shared('', SHOP, false), SHOP, ['blue dot', TITLE, 'Shared, waiting for an agent', 'shop.example', 'Share files', 'Stop sharing this tab']],
  ['agent at work', shared('sales-helper'), SHOP, ['green dot', TITLE, 'Shared with sales-helper', 'shop.example', 'Edit access…', 'Share files', 'Stop sharing this tab']],
  [
    'agent without a name',
    { status: 'shared', working: true, agent: '', origin: SHOP, access: true },
    SHOP,
    ['green dot', TITLE, 'Shared with an agent', 'shop.example', 'Edit access…', 'Share files', 'Stop sharing this tab'],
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
  const texts = Object.values(TEXT).map((t) => (typeof t === 'function' ? (t as (x: unknown) => string)('a') : t));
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

it('has a filled button to share, a red outlined one to stop, and turns it off while connecting', () => {
  const button = () => ['variant', 'color', 'disabled'].map((a) => get('button').getAttribute(a));
  render(document, { status: 'connecting' }, SHOP);
  expect(button()).toEqual(['filled', 'default', '']);
  render(document, { status: 'idle' }, SHOP);
  expect(button()).toEqual(['filled', 'default', null]);
  render(document, shared(''), '');
  expect(button()).toEqual(['outline', 'error', null]);
  render(document, { status: 'failed' }, SHOP);
  expect(button()).toEqual(['filled', 'default', null]);
});

it('asks to share the tab in front, again after a failure, and to stop', async () => {
  const port = new FakePort('popup');
  vi.stubGlobal('chrome', {
    tabs: { TAB_ID_NONE: -1, query: async () => [{ id: 7, url: `${SHOP}/cart` }] },
    runtime: { connect: () => port },
  });
  await main();
  const press = () => get('button').click();
  press(); // still connecting
  expect(port.sent).toEqual([{ tab: 7 }]);
  for (const view of [{ status: 'idle' }, { status: 'failed' }, shared('')]) {
    port.onMessage.fire({ ...view, others: [] } as View);
    await (get('button') as HTMLElement & { updateComplete: Promise<unknown> }).updateComplete;
    press();
  }
  expect(port.sent).toEqual([{ tab: 7 }, { share: 7 }, { share: 7 }, { stop: 7 }]);
});

it('asks for the window with files, from the moment that the tab is shared', async () => {
  const port = new FakePort('popup');
  vi.stubGlobal('chrome', {
    tabs: { TAB_ID_NONE: -1, query: async () => [{ id: 7, url: `${SHOP}/cart` }] },
    runtime: { connect: () => port },
  });
  await main();
  for (const view of [{ status: 'idle' }, { status: 'connecting' }, { status: 'failed' }, { status: 'disconnected' }]) {
    port.onMessage.fire({ ...view, others: [] } as View);
    expect(get('files').hidden, view.status).toBe(true);
  }
  for (const view of [shared(''), shared('sales-helper')]) {
    port.onMessage.fire({ ...view, others: [] } as View);
    expect(get('files').hidden).toBe(false);
    expect(['variant', 'color'].map((a) => get('files').getAttribute(a))).toEqual(['outline', 'default']);
    get('files').click();
  }
  expect(get('files').nextElementSibling).toBe(get('button'));
  expect(port.sent).toEqual([{ tab: 7 }, { files: 7 }, { files: 7 }]);
});

it('asks for the window with who can use the tab, if the app has one', async () => {
  const port = new FakePort('popup');
  vi.stubGlobal('chrome', {
    tabs: { TAB_ID_NONE: -1, query: async () => [{ id: 7, url: `${SHOP}/cart` }] },
    runtime: { connect: () => port },
  });
  await main();
  for (const view of [{ status: 'idle' }, shared('', SHOP, false)]) {
    port.onMessage.fire({ ...view, others: [] } as View);
    expect(get('access').hidden).toBe(true);
    get('access').click();
  }
  expect(port.sent).toEqual([{ tab: 7 }]);
  port.onMessage.fire({ ...shared(''), others: [] });
  expect(get('access').getAttribute('variant')).toBe('filled');
  get('access').click();
  expect(port.sent).toEqual([{ tab: 7 }, { access: 7 }]);
});

const tab = (tabId: number, over: Partial<Tab> = {}): Tab => ({ tabId, title: `Tab ${tabId}`, working: false, agent: '', origin: SHOP, ...over });
const list = () => (get('others').hidden ? null : [...get('tabs').children].map((li) => ['.title', '.by'].map((c) => li.querySelector(c)!.textContent)));

it.each<[string, State, string]>([
  ['a tab that is not shared', { status: 'idle' }, SHOP],
  ['a shared tab', shared('sales-helper'), SHOP],
  ["a page that can't be shared", { status: 'idle' }, ''],
  ['a tab that could not be shared', { status: 'failed' }, SHOP],
])('lists the other shared tabs below %s', (_, state, origin) => {
  render(document, state, origin);
  expect(list()).toBeNull();
  render(document, state, origin, [
    tab(1, { title: 'API dashboard', working: true, agent: 'scope-lead', origin: 'https://console.example' }),
    tab(2, { title: '', origin: 'http://plain.example' }),
    tab(3, { working: true, origin: '' }),
  ]);
  expect(list()).toEqual([
    ['API dashboard', 'scope-lead, console.example'],
    ['http://plain.example', 'Waiting for an agent, http://plain.example'],
    ['Tab 3', 'An agent'],
  ]);
  expect([...document.querySelectorAll('#tabs .dot')].map((d) => d.classList.contains('working'))).toEqual([true, false, true]);
});

it('has the number and Stop all from two other tabs on', () => {
  const head = () => [get('others-title').textContent, get('stop-others').hidden ? null : get('stop-others').textContent];
  render(document, { status: 'idle' }, SHOP, [tab(1)]);
  expect(head()).toEqual(['Other shared tabs', null]);
  render(document, { status: 'idle' }, SHOP, [tab(1), tab(2)]);
  expect(head()).toEqual(['Other shared tabs (2)', 'Stop all']);
});

it('has red outlined buttons in the list', () => {
  render(document, { status: 'idle' }, SHOP, [tab(1), tab(2)]);
  const buttons = [...document.querySelectorAll('#others void-button')];
  expect(buttons.map((b) => [b.textContent, b.getAttribute('variant'), b.getAttribute('color')])).toEqual(
    ['Stop all', 'Stop', 'Stop'].map((text) => [text, 'outline', 'error']),
  );
});

it('keeps the rows that stay, and writes titles as text', () => {
  render(document, { status: 'idle' }, SHOP, [tab(1), tab(2), tab(3)]);
  const [, second, third] = get('tabs').children;
  render(document, { status: 'idle' }, SHOP, [tab(2, { title: '<img id=x>' }), tab(3), tab(4)]);
  expect([...get('tabs').children].slice(0, 2)).toEqual([second, third]);
  expect(list()!.map(([title]) => title)).toEqual(['<img id=x>', 'Tab 3', 'Tab 4']);
  expect(document.getElementById('x')).toBeNull();
});

it.each([
  [200, 4.7],
  [330, 3.7], // three buttons above it
  [590, 1.7],
])('cuts a row off when the list begins at %i', (top, rows) => {
  get('tabs').getBoundingClientRect = () => ({ top }) as DOMRect;
  render(document, { status: 'idle' }, SHOP, [tab(1)]);
  expect(Number(get('tabs').style.getPropertyValue('--rows'))).toBeCloseTo(rows);
});

it('asks to stop another tab, all others, or to go to one', async () => {
  const port = new FakePort('popup');
  vi.stubGlobal('chrome', { tabs: { TAB_ID_NONE: -1, query: async () => [{ id: 7, url: 'chrome://settings/' }] }, runtime: { connect: () => port } });
  await main();
  port.onMessage.fire({ status: 'idle', others: [tab(1), tab(2)] });
  const row = get('tabs').children[1]!;
  row.querySelector<HTMLElement>('.title')!.click();
  row.querySelector<HTMLElement>('void-button')!.click();
  get('stop-others').click();
  expect(port.sent).toEqual([{ tab: 7 }, { goTo: 2 }, { stop: 2 }, { stopOthers: true }]);
});

it('asks for no more than it needs', () => {
  const manifest = JSON.parse(read('public/manifest.json'));
  expect(manifest.permissions.sort()).toEqual(['activeTab', 'debugger', 'nativeMessaging', 'storage', 'tabs']);
  for (const key of ['host_permissions', 'optional_host_permissions', 'content_scripts', 'externally_connectable']) {
    expect(manifest).not.toHaveProperty(key);
  }
});

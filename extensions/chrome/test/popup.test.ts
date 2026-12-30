// @vitest-environment jsdom
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs';
import { beforeEach, expect, it } from 'vitest';
import type { View } from '../src/copilot';
import { render } from '../src/popup';

const read = (path: string) => readFileSync(`${import.meta.dirname}/../${path}`, 'utf8');
const visible = () =>
  [...document.body.querySelectorAll<HTMLElement>('h1, p, button')].filter((e) => !e.hidden).map((e) => e.textContent);

beforeEach(() => {
  document.documentElement.innerHTML = read('public/popup.html').replace(/<script.*<\/script>/, '');
});

it.each<[View, (string | null)[]]>([
  [{ status: 'idle' }, ['WorkFort Browser Co-Pilot', 'Share this tab with an agent.', 'Share this tab']],
  [
    { status: 'shared', agent: 'pcb-designer', origin: 'https://shop.example' },
    ['WorkFort Browser Co-Pilot', 'Shared with pcb-designer', 'https://shop.example', 'Stop sharing'],
  ],
  [
    { status: 'shared', agent: '', origin: 'https://shop.example' },
    ['WorkFort Browser Co-Pilot', 'Connected to WorkFort', 'https://shop.example', 'Stop sharing'],
  ],
  [{ status: 'disconnected' }, ['WorkFort Browser Co-Pilot', 'WorkFort desktop app is not running.']],
])('shows exactly the approved texts for %j', (view, texts) => {
  render(document, view, true);
  expect(visible()).toEqual(texts);
});

it('writes the name of an agent as text', () => {
  render(document, { status: 'shared', agent: '<img src=x>', origin: '' }, true);
  expect(document.querySelector('img')).toBeNull();
});

it('can share only a web page, but always stop', () => {
  const button = () => document.querySelector('button')!.disabled;
  render(document, { status: 'idle' }, false);
  expect(button()).toBe(true);
  render(document, { status: 'idle' }, true);
  expect(button()).toBe(false);
  render(document, { status: 'shared', agent: '', origin: '' }, false);
  expect(button()).toBe(false);
});

it('asks for no more than it needs', () => {
  const manifest = JSON.parse(read('public/manifest.json'));
  expect(manifest.permissions.sort()).toEqual(['activeTab', 'debugger', 'nativeMessaging', 'storage', 'tabs']);
  for (const key of ['host_permissions', 'optional_host_permissions', 'content_scripts', 'externally_connectable']) {
    expect(manifest).not.toHaveProperty(key);
  }
});

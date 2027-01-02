// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from '../lib/saved-settings.fixture';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import FortSettings from './fort-settings';
import { leave, resetFortsForTests } from '../lib/forts';
import { LOCAL_FORT } from '../lib/local-onboarding';
import { crowdedLines, plainWordButtons, variantOf } from '../lib/settings-rules.fixture';
import { enterNative, leaveNative } from '../lib/native.fixture';

vi.mock('../lib/host', async (original) => (await import('../lib/native.fixture')).hostWithNative(original));

const SEPARATOR = 'void-dropdown-menu-separator';
const FORTS = [
  { name: 'acme', label: 'Acme', local: false, pylon: 'https://acme.example', signed_in: true },
  { name: 'down', label: 'Lab', local: false, pylon: 'https://down.example', signed_in: true },
  { name: 'out', label: 'Outpost', local: false, pylon: 'https://out.example', signed_in: false },
  { name: LOCAL_FORT, label: 'This computer', local: true, signed_in: true },
];

const row = (fort: string) => document.querySelector(`[data-fort="${fort}"]`)!;
const inline = (fort: string) =>
  [...row(fort).querySelectorAll('void-actions void-button')].map((b) => b.getAttribute('aria-label') ?? b.textContent!.trim());
const menu = (fort: string) =>
  [...row(fort).querySelector('void-dropdown-menu-content')!.children].map((el) => el.textContent!.trim() || el.localName);
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
  flush();
};
const choose = async (fort: string, label: string) => {
  const item = [...row(fort).querySelectorAll('void-dropdown-menu-item')].find((i) => i.textContent!.trim() === label)!;
  item.dispatchEvent(new CustomEvent('void-select', { bubbles: true, detail: {} }));
  flush();
  await settle();
};

describe('Settings > Forts', () => {
  let dispose: () => void;
  let calls: Array<[string, unknown]>;
  const { to } = leave;

  const mount = async (capabilities = ['add_fort', 'rename_fort', 'remove_fort', 'check_fort']) => {
    enterNative(
      (command, args) => {
        calls.push([command, args]);
        if (command === 'check_fort') return { reachable: (args as { fort: string }).fort !== 'down' };
        if (command === 'remove_fort') return { fort: 'acme' };
        return null;
      },
      { capabilities },
    );
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <FortSettings />, root);
    await settle();
  };
  const called = (command: string) => calls.filter(([c]) => c === command).map(([, args]) => args);

  beforeEach(() => {
    calls = [];
    leave.to = () => {};
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(FORTS), { headers: { 'content-type': 'application/json' } })));
  });
  afterEach(() => {
    dispose();
    leave.to = to;
    leaveNative();
    resetFortsForTests();
    document.body.innerHTML = '';
    savedSettings.clear();
    vi.unstubAllGlobals();
  });

  it('never shows more than two buttons in a row: Try again only when unreachable, and the three-dot menu', async () => {
    await mount();
    expect(inline('acme')).toEqual(['More actions for Acme']);
    expect(inline('down')).toEqual(['Try again to connect to Lab', 'More actions for Lab']);
    expect(inline('out')).toEqual(['More actions for Outpost']);
    expect(inline(LOCAL_FORT)).toEqual(['More actions for This computer']);
  });

  it('borders every button with a word, and keeps a line at four controls or fewer', async () => {
    await mount();
    const retry = [...row('down').querySelectorAll('void-button')].find((b) => b.textContent!.trim() === 'Try again')!;
    expect(variantOf(retry)).toBe('outline');
    expect(plainWordButtons(document)).toEqual([]);
    expect(crowdedLines(document)).toEqual([]);
    await choose('acme', 'Rename');
    expect(plainWordButtons(document)).toEqual([]);
    expect(crowdedLines(document)).toEqual([]);
  });

  it('says how each fort is as a dot and a word', async () => {
    await mount();
    const state = (fort: string) => {
      const el = row(fort).querySelector('void-state[data-fort-state]')!;
      return [el.getAttribute('color'), el.textContent!.trim()];
    };
    expect(state('acme')).toEqual(['success', 'Connected']);
    expect(state('down')).toEqual(['error', "Can't connect"]);
    expect(state('out')).toEqual(['default', 'Signed out']);
  });

  it('has Rename, Sign out and Remove in the menu, with Remove last and destructive', async () => {
    await mount();
    expect(menu('acme')).toEqual(['Rename', 'Sign out', SEPARATOR, 'Remove']);
    expect(menu('out')).toEqual(['Rename', SEPARATOR, 'Remove']);
    expect(menu(LOCAL_FORT)).toEqual(['Rename', 'Sign out']);
    const destructive = [...row('acme').querySelectorAll('void-dropdown-menu-item[destructive]')];
    expect(destructive.map((el) => el.textContent!.trim())).toEqual(['Remove']);
  });

  it('renames from the menu, in the form with Cancel and Save', async () => {
    await mount();
    await choose('acme', 'Rename');
    const form = row('acme').querySelector('[data-form="rename-fort"]')!;
    expect(inline('acme')).toEqual(['Cancel', 'Save']);
    form.querySelector('void-input')!.dispatchEvent(new CustomEvent('void-input', { detail: { value: 'Acme Inc' } }));
    flush();
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    expect(called('rename_fort')).toEqual([{ fort: 'acme', name: 'Acme Inc' }]);
    expect(inline('acme')).toEqual(['More actions for Acme']);
  });

  it('signs out from the menu', async () => {
    await mount();
    await choose('acme', 'Sign out');
    expect(called('oidc_logout')).toEqual([{ fort: 'acme' }]);
  });

  it('removes from the menu, only after the confirmation', async () => {
    await mount();
    await choose('acme', 'Remove');
    const dialog = document.querySelector('[data-dialog="remove-fort"]') as HTMLElement & { open: boolean };
    expect(dialog.open).toBe(true);
    expect(called('remove_fort')).toEqual([]);
    dialog.querySelector('[data-action="confirm-remove"]')!.dispatchEvent(new CustomEvent('void-click', { detail: {} }));
    await settle();
    expect(called('remove_fort')).toEqual([{ fort: 'acme' }]);
  });

  it('has no menu in a browser, where forts are managed on the server', async () => {
    await mount([]);
    expect(document.querySelectorAll('[data-fort]')).toHaveLength(FORTS.length);
    expect(document.querySelector('void-dropdown-menu')).toBeNull();
  });
});

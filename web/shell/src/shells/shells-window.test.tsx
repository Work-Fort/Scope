// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import '@voidable/ui';
import type { Grantee } from '../lib/device-grants';
import type { ShellState } from '../lib/mobile';
import type { AccessState, AccountState } from './api';

const app = vi.hoisted(() => ({
  checkAccounts: vi.fn(), saveAccount: vi.fn(), allowedRecipients: vi.fn(), addRecipients: vi.fn(), removeRecipients: vi.fn(), closeShellWindow: vi.fn(),
}));
vi.mock('./api', () => app);
const { default: AccountWindow } = await import('./account-window');
const { default: AccessWindow } = await import('./access-window');

const settle = async () => {
  for (let i = 0; i < 4; i += 1) { await new Promise((done) => setTimeout(done)); flush(); }
};
const send = async (el: Element, type: string, detail?: unknown) => {
  el.dispatchEvent(new CustomEvent(type, { bubbles: true, cancelable: true, detail }));
  await settle();
};
const button = (name: string) =>
  [...document.querySelectorAll<HTMLElement & { disabled: boolean }>('void-button')].find((b) => b.textContent!.trim() === name)!;
const press = (name: string) => send(button(name), 'void-click');
const text = (selector: string) => document.querySelector(selector)?.textContent?.trim();
const agent = (id: string): Grantee => ({ kind: 'agent', id });

let dispose: () => void;
const show = async (window: () => ReturnType<typeof AccountWindow>) => {
  const root = document.createElement('div');
  document.body.append(root);
  dispose = render(window, root);
  await settle();
};
beforeEach(() => {
  for (const f of Object.values(app)) f.mockReset().mockResolvedValue(undefined);
  const agents = Array.from({ length: 1200 }, (_, i) => ({ ID: `a${i}`, Name: `Agent ${i}`, TeamID: 't1' }));
  vi.stubGlobal('fetch', vi.fn(async (url: string) =>
    new Response(JSON.stringify(url.endsWith('/directory/teams') ? { etag: '1', teams: [{ id: 't1', slug: 'web', display_name: 'Web' }] } : agents))));
});
afterEach(() => {
  dispose();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe('AccountWindow', () => {
  const shells = (over: Partial<ShellState> = {}): ShellState => ({
    account: 'separate', default: 'separate', allowed: ['separate', 'own'], separate: 'ready', approver: 'yes', install_command: 'set it up', windows: false, ...over,
  });
  const state = (over: Partial<ShellState> = {}, more: Partial<AccountState> = {}): AccountState =>
    ({ theme: 'dark', task: 'account', fort_name: 'Home', turn_on: false, shells: shells(over), shared: [], ...more });
  const mount = async (s: AccountState) => {
    app.checkAccounts.mockResolvedValue(s);
    await show(() => <AccountWindow state={s} />);
  };
  const pick = (value: string) => send(document.querySelector('void-radio-group')!, 'void-change', { value });
  const here = (account: string) => text(`[data-shell-choice="${account}"] [data-shell-here]`);
  const note = () => document.querySelector('[data-shell-note]')?.getAttribute('data-shell-note');

  it('names the fort, and every shell and everybody that Save turns on', async () => {
    await mount(state({}, { turn_on: true, shared: [{ local_id: 'shell:posix', label: 'This computer', recipients: [agent('a7'), { kind: 'team', id: 't1' }, agent('gone')] }] }));
    expect([text('h1'), text('[data-fort]')]).toEqual(['Account for agents', 'Fort: Home']);
    expect(text('[data-shared]')).toBe('Who can use itThis computerAgent 7, Web, gone');
    expect(app.saveAccount).not.toHaveBeenCalled();
    await press('Save');
    expect(app.saveAccount).toHaveBeenCalledExactlyOnceWith('separate');
  });

  it('closes without a change', async () => {
    await mount(state({}, { turn_on: true }));
    await press('Cancel');
    expect(app.closeShellWindow).toHaveBeenCalledOnce();
    expect(app.saveAccount).not.toHaveBeenCalled();
  });

  it('never replaces a chosen account that is blocked now: the user chooses', async () => {
    await mount(state({ separate: 'not_answering', default: 'own_unless_approver', allowed: ['own_unless_approver', 'own'], approver: 'no' }, { turn_on: true }));
    expect([button('Save').disabled, here('separate')]).toEqual([true, 'The separate account does not answer.']);
    await pick('own_unless_approver');
    app.saveAccount.mockRejectedValue('no');
    await press('Save');
    expect(app.saveAccount).toHaveBeenCalledExactlyOnceWith('own_unless_approver');
    expect(text('.shells-window__failed')).toBe('That did not work. Try again.');
  });

  it('says why an account is blocked, and saves only a change while shells are on', async () => {
    await mount(state());
    expect(here('own_unless_approver')).toBe('Blocked here: you can approve sudo on this computer');
    expect([button('Save').disabled, note()]).toEqual([true, undefined]);
    await pick('own');
    expect([button('Save').disabled, note()]).toEqual([false, 'approver']);
    dispose();
    await mount(state({ approver: 'unknown', allowed: ['separate'] }));
    expect(here('own_unless_approver')).toBe('Blocked here: WorkFort cannot check if you can approve sudo');
  });

  it('says why the separate account is still not ready, and chooses it once it is', async () => {
    await mount(state({ account: 'own', separate: 'not_set_up', allowed: ['own'], windows: true }));
    await press('Show steps…');
    expect(text('[data-dialog="shell-steps"]')).toContain('1. Run this command in PowerShell as administrator.');
    await press('Check now');
    expect(text('[data-shell-note="not-ready"]')).toBe('Not found yet. Run the command, then check again.');
    app.checkAccounts.mockResolvedValue(state({ account: 'own', separate: 'unsafe', allowed: ['own'] }));
    await press('Check now');
    expect(text('[data-shell-note="not-ready"]')).toBe('The separate account has other rights than it should.');
    app.checkAccounts.mockResolvedValue(state({ account: 'own' }));
    await press('Check now');
    expect(document.querySelector('[data-dialog="shell-steps"]')).toBeNull();
    expect(app.saveAccount).not.toHaveBeenCalled();
    await press('Save');
    expect(app.saveAccount).toHaveBeenCalledExactlyOnceWith('separate');
  });

  it('says in the window that the command could not be copied', async () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: () => Promise.reject(new Error('no')) } });
    await mount(state({ account: 'own', separate: 'not_set_up', allowed: ['own'] }));
    await press('Show steps…');
    await press('Copy');
    expect(text('[data-shell-note="not-copied"]')).toBe('Could not copy. Select the text and copy it yourself.');
  });
});

describe('AccessWindow', () => {
  const mount = async (turn_on: boolean, allowed: Grantee[]) => {
    app.allowedRecipients.mockResolvedValue(allowed);
    const state: AccessState = { theme: 'dark', task: 'access', fort_name: 'Home', turn_on, shell: { local_id: 'shell:posix', label: 'This computer' } };
    await show(() => <AccessWindow state={state} />);
  };
  const tab = () => (document.querySelector('void-tabs') as HTMLElement & { value: string }).value;
  const showTab = (value: string) => send(document.querySelector('void-tabs')!, 'void-change', { value });
  const tick = (where: string, key: string, checked = true) =>
    send(document.querySelector(`[data-access-pane="${where}"] [data-grantee="${key}"]`)!, 'void-change', { checked });
  const save = () => document.querySelector('[data-access-save]') as HTMLElement & { disabled: boolean };
  const action = () => [save().textContent!.trim(), save().disabled];

  it('turns on for those who are on the list, whom it shows, and closes', async () => {
    const all = [agent('a1'), agent('a2'), { kind: 'team', id: 't1' }];
    await mount(true, all);
    expect([text('h1'), text('[data-fort]')]).toEqual(['Who can use This computer', 'Fort: Home']);
    expect(tab()).toBe('allowed');
    expect([...document.querySelectorAll('[data-access-pane="allowed"] .who-dialog__name')].map((n) => n.textContent)).toEqual(['Agent 1', 'Agent 2', 'Web']);
    expect(action()).toEqual(['Turn on for 3', false]);
    app.addRecipients.mockResolvedValue(all);
    await send(save(), 'void-click');
    expect(app.addRecipients).toHaveBeenCalledExactlyOnceWith([]);
    expect(app.closeShellWindow).toHaveBeenCalledOnce();
  });

  it('removes some first, without turning on', async () => {
    await mount(true, [agent('a1'), agent('a2')]);
    await tick('allowed', 'agent:a1');
    expect(action()).toEqual(['Remove 1', false]);
    app.removeRecipients.mockResolvedValue([agent('a2')]);
    await send(save(), 'void-click');
    expect(app.removeRecipients).toHaveBeenCalledExactlyOnceWith([agent('a1')]);
    expect(action()).toEqual(['Turn on for 1', false]);
    expect(app.addRecipients).not.toHaveBeenCalled();
    expect(app.closeShellWindow).not.toHaveBeenCalled();
  });

  it('starts at the agents while there is nobody, and stays open after they were added', async () => {
    await mount(true, []);
    expect(tab()).toBe('agent');
    expect(action()).toEqual(['Add', true]);
    await tick('agent', 'agent:a3');
    app.addRecipients.mockResolvedValue([agent('a3')]);
    await send(save(), 'void-click');
    expect(app.addRecipients).toHaveBeenCalledExactlyOnceWith([agent('a3')]);
    expect(app.closeShellWindow).not.toHaveBeenCalled();
    await showTab('allowed');
    // It is on now.
    expect(action()).toEqual(['Remove', true]);
  });

  it('puts the new ones first, and says what went wrong', async () => {
    await mount(false, [agent('a1')]);
    expect(action()).toEqual(['Remove', true]);
    await showTab('team');
    await tick('team', 'team:t1');
    app.addRecipients.mockRejectedValueOnce('Could not reach the Fort.');
    await send(save(), 'void-click');
    expect(text('[data-access-error]')).toBe('Could not save. Could not reach the Fort.');
    app.addRecipients.mockResolvedValue([agent('a1'), { kind: 'team', id: 't1' }]);
    await send(save(), 'void-click');
    expect([...document.querySelectorAll('[data-access-pane="allowed"] [data-grantee]')].map((g) => g.getAttribute('data-grantee'))).toEqual(['team:t1', 'agent:a1']);
  });
});

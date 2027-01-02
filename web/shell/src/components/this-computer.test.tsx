// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import ThisComputerSettings from './this-computer';
import { enterNative, leaveNative } from '../lib/native.fixture';
import type { ThisComputer } from '../lib/mobile';

vi.mock('../lib/host', async (original) => (await import('../lib/native.fixture')).hostWithNative(original));

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
  flush();
};
const words = (el: Element) => el.textContent!.replace(/\s+/g, ' ').trim();

describe('Settings > Forts > This computer', () => {
  let dispose = () => {};
  let calls: string[] = [];
  let status: ThisComputer;
  const details = { fort_name: 'Home Fort', name: 'kitchen-laptop', type: '', no_type: false, enrolled_at: new Date().toISOString(), last_contact_at: '' };
  const mount = async (s: ThisComputer, capabilities = ['this_computer_status']) => {
    calls = [];
    status = s;
    enterNative((command) => {
      calls.push(command);
      return command === 'this_computer_status' ? status : command === 'this_computer_details' ? details : null;
    }, { capabilities });
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <ThisComputerSettings />, root);
    await settle();
  };
  const row = () => document.querySelector('[data-this-computer]');
  const buttons = () => [...row()!.querySelectorAll('void-button')].map(words);
  const press = async () => {
    row()!.querySelector('void-button')!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await settle();
  };
  afterEach(() => {
    dispose();
    leaveNative();
    document.body.innerHTML = '';
  });

  it.each([
    [{ state: 'not_managed', can_enroll: true }, 'Not managed No Fort controls this computer. Enroll…', ['Enroll…']],
    [{ state: 'not_managed', can_enroll: false }, 'Not managed None of your Forts has Devices.', []],
    [{ state: 'managed', fort_name: 'Home Fort', can_enroll: false }, 'Managed by Home Fort Only Home Fort can release it. Details…', ['Details…']],
    [{ state: 'checking', fort_name: 'Home Fort', can_enroll: false }, 'Checking…', []],
    [{ state: 'unsupported', can_enroll: false }, 'Linux only for now', []],
  ] as [ThisComputer, string, string[]][])('shows %o', async (s, text, offered) => {
    await mount(s);
    expect([...row()!.querySelectorAll('.fort-settings__name, [data-void-type], void-button')].map(words).join(' ')).toBe(text);
    expect(buttons()).toEqual(offered);
  });

  it('is not there in a browser', async () => {
    await mount({ state: 'managed', can_enroll: false }, []);
    expect([row(), calls]).toEqual([null, []]);
  });

  it('only opens the window of the app, and shows what came of it', async () => {
    await mount({ state: 'not_managed', can_enroll: true });
    await press();
    expect(calls).toEqual(['this_computer_status', 'this_computer_enroll_open']);
    status = { state: 'managed', fort_name: 'Home Fort', can_enroll: false };
    window.dispatchEvent(new CustomEvent('workfort://this-computer'));
    await settle();
    expect(buttons()).toEqual(['Details…']);
  });

  it('says "Unknown" in the details for what nobody told', async () => {
    await mount({ state: 'managed', fort_name: 'Home Fort', can_enroll: false });
    await press();
    const facts = [...document.querySelectorAll('[data-fact]')].map((f) => [f.getAttribute('data-fact'), words(f)]);
    expect(facts).toEqual([['Name in Devices', 'kitchen-laptop'], ['Type', 'Unknown'], ['Enrolled', expect.stringMatching(/^Today, /)], ['Last contact', 'Unknown']]);
    expect([...document.querySelectorAll('[data-dialog=this-computer] void-button')].map(words)).toEqual(['Close']);
  });
});

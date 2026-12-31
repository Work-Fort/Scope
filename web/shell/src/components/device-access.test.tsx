// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSignal, flush } from 'solid-js';
import { render } from '@solidjs/web';
import { DeviceAccessRow } from './device-access';
import { toasts } from '../stores/toasts';
import type { DeviceBridgeDevice } from '../lib/mobile';

const HIVE = '/forts/default/api/hive/v1';
const GRANTS = `${HIVE}/me/devices/adb/SER1/grants`;
const phone: DeviceBridgeDevice = {
  enabled: true,
  local_id: 'usb:A', kind: 'adb', serial: 'SER1', label: 'Pixel 5', device_id: 'rdev_1', lease: null, streaming: false, last_error: null, busy: false,
};
type Grant = { kind: string; id: string };

describe('DeviceAccessRow', () => {
  let dispose: (() => void) | undefined;
  let grants: Grant[];
  let refuse: Record<string, [status: number, body: unknown]>;
  let writes: Array<{ method: string; body?: unknown }>;
  let reads: string[];

  const settle = async () => {
    for (let i = 0; i < 4; i += 1) { await new Promise((r) => setTimeout(r, 0)); flush(); }
  };
  const mount = async (over: { active?: boolean; signedIn?: boolean } = {}) => {
    const [active, setActive] = createSignal(over.active ?? true);
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <DeviceAccessRow device={phone} active={active()} signedIn={over.signedIn ?? true} />, root);
    await settle();
    return setActive;
  };
  const caption = () => document.querySelector('[data-device-access-caption]')!.textContent;
  const dialog = () => document.querySelector('.device-dialog');
  const button = (name: string, within: ParentNode = document) =>
    [...within.querySelectorAll('void-button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent!.trim()) === name) as
      (HTMLElement & { disabled: boolean }) | undefined;
  const press = async (name: string, within?: ParentNode) => {
    button(name, within)!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await settle();
  };
  const search = async (value: string) => {
    dialog()!.querySelector('void-input')!.dispatchEvent(new CustomEvent('void-input', { bubbles: true, detail: { value } }));
    await settle();
  };
  const showKind = async (value: string) => {
    dialog()!.querySelector('void-segmented-control')!.dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { value } }));
    await settle();
  };
  const keys = (part: string) => [...document.querySelectorAll(`[data-access-${part}] [data-grantee]`)].map((e) => e.getAttribute('data-grantee'));
  const text = (part: string) => document.querySelector(`[data-access-${part}]`)?.textContent;

  beforeEach(() => {
    grants = [{ kind: 'agent', id: 'a1' }, { kind: 'team', id: 't2' }];
    refuse = {};
    writes = [];
    reads = [];
    const agents = Array.from({ length: 1500 }, (_, i) => ({ ID: `a${i}`, Name: `Agent ${i}`, TeamID: `t${i % 1100}` }));
    const teams = Array.from({ length: 1100 }, (_, i) => ({ id: `t${i}`, slug: `team-${i}`, display_name: `Team ${i}` }));
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      const no = refuse[`${method} ${url}`];
      if (no) return new Response(JSON.stringify(no[1]), { status: no[0] });
      if (method === 'GET') reads.push(url);
      if (url === GRANTS) {
        if (method !== 'GET') writes.push({ method, ...(init.body ? { body: JSON.parse(init.body as string) } : {}) });
        if (method === 'DELETE') { grants = []; return new Response(null, { status: 204 }); }
        if (method === 'PUT') grants = JSON.parse(init.body as string).grants;
        return new Response(JSON.stringify({ kind: 'adb', serial: 'SER1', grants }));
      }
      const lists: Record<string, unknown> = { [`${HIVE}/agents`]: agents, [`${HIVE}/directory/teams`]: { etag: '1', teams } };
      return new Response(JSON.stringify(lists[url] ?? []));
    }));
  });
  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  it('names who may use the phone, and reads again each time Settings opens', async () => {
    const setActive = await mount({ active: false });
    expect(reads).toEqual([]);
    setActive(true);
    await settle();
    expect(caption()).toBe('Agent 1, Team 2 (team)');
    setActive(false);
    await settle();
    grants = [];
    setActive(true);
    await settle();
    expect(caption()).toMatch(/^None/);
    expect(caption()).toBe('None. Only you can use this phone.');
    expect(button('Edit access to Pixel 5')!.textContent!.trim()).toBe('Edit access…');
  });

  it('asks nothing of the fort before signing in', async () => {
    await mount({ signedIn: false });
    expect(reads).toEqual([]);
    expect(caption()).toMatch(/Sign in/);
    expect(button('Edit access to Pixel 5')!.disabled).toBe(true);
  });

  it('adds an agent and a team found among thousands, and removes one', async () => {
    await mount();
    await press('Edit access to Pixel 5');
    expect(dialog()!.querySelector('p')!.textContent).toBe(
      'These agents and teams can use the phone whenever you plug it in and share it, until you remove them.',
    );
    // Those allowed before stay allowed.
    expect(keys('allowed')).toEqual(['agent:a1', 'team:t2']);
    expect(keys('results')).toHaveLength(5);
    expect(text('count')).toBe('Showing 5 of 1,500 agents. Search to find the others.');
    expect(button('Save')!.disabled).toBe(true);

    await search('agent 1499');
    expect(keys('results')).toEqual(['agent:a1499']);
    await press('Add Agent 1499');
    // The button of the same entry now takes it back.
    expect(button('Remove Agent 1499', document.querySelector('[data-access-results]')!)).toBeDefined();
    await showKind('team');
    await search('team 1099');
    expect(keys('results')).toEqual(['team:t1099']);
    await press('Add Team 1099');
    await search('nobody');
    expect(text('count')).toBe('No teams match.');
    await press('Remove Agent 1', document.querySelector('[data-access-allowed]')!);
    expect(text('summary')).toBe('2 to add, 1 to remove. Nothing changes until you save.');
    expect(writes).toEqual([]);

    await press('Save');
    expect(writes).toEqual([{
      method: 'PUT', body: { grants: [{ kind: 'team', id: 't2' }, { kind: 'agent', id: 'a1499' }, { kind: 'team', id: 't1099' }] },
    }]);
    expect(dialog()).toBeNull();
    expect(caption()).toBe('Team 2 (team), Agent 1499, Team 1099 (team)');
    expect(toasts().some((t) => t.variant === 'success' && t.message === 'Saved who can use Pixel 5.')).toBe(true);
  });

  it('clears the list, after saying what that means', async () => {
    await mount();
    await press('Edit access to Pixel 5');
    await press('Remove all');
    expect(writes).toEqual([]);
    expect(text('summary')).toMatch(/^Saving removes all access/);
    await press('Remove all access');
    expect(writes).toEqual([{ method: 'DELETE' }]);
    expect(caption()).toMatch(/^None/);
    expect(toasts().some((t) => t.message === 'Removed all access to Pixel 5.')).toBe(true);
  });

  it('cancels without a change', async () => {
    await mount();
    await press('Edit access to Pixel 5');
    await press('Remove all');
    await press('Cancel');
    expect(writes).toEqual([]);
    expect(caption()).toBe('Agent 1, Team 2 (team)');
  });

  it('keeps the changes when saving fails', async () => {
    refuse[`PUT ${GRANTS}`] = [422, { detail: 'no such agent: a0' }];
    await mount();
    await press('Edit access to Pixel 5');
    await press('Add Agent 0');
    await press('Save');
    expect(text('error')).toBe('Could not save. no such agent: a0');
    expect(keys('allowed')).toEqual(['agent:a1', 'team:t2', 'agent:a0']);
    refuse = {};
    await press('Save');
    expect(dialog()).toBeNull();
    expect(writes).toHaveLength(1);
  });

  it.each([[401, /aren’t signed in/], [403, /your own account/]])('explains a %i and can try again', async (status, message) => {
    refuse[`GET ${GRANTS}`] = [status, {}];
    await mount();
    expect(caption()).toMatch(message);
    await press('Edit access to Pixel 5');
    expect(text('failed')).toMatch(message);
    // Without the list there is nothing to change.
    expect(text('results')).toBeUndefined();
    expect(button('Save')!.disabled).toBe(true);
    refuse = {};
    await press('Try again');
    expect(keys('allowed')).toEqual(['agent:a1', 'team:t2']);
    expect(caption()).toBe('Agent 1, Team 2 (team)');
  });

  it('still offers teams when the agents can’t be loaded', async () => {
    refuse[`GET ${HIVE}/agents`] = [500, {}];
    await mount();
    await press('Edit access to Pixel 5');
    expect(text('results')).toMatch(/Could not load the agents/);
    await showKind('team');
    expect(keys('results')).toHaveLength(5);
  });

  it('stops at Hive’s limit', async () => {
    grants = Array.from({ length: 256 }, (_, i) => ({ kind: 'agent', id: `a${i}` }));
    await mount();
    await press('Edit access to Pixel 5');
    expect(text('summary')).toMatch(/list is full/);
    await search('agent 1000');
    expect(button('Add Agent 1000')!.disabled).toBe(true);
    await press('Remove Agent 0', document.querySelector('[data-access-allowed]')!);
    expect(button('Add Agent 1000')!.disabled).toBe(false);
  });
});

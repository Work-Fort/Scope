// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import { accessTerm, DeviceAccessDialog, ROWS } from './device-access';
import { toasts } from '../stores/toasts';
import type { DeviceBridgeDevice } from '../lib/mobile';

const HIVE = '/forts/default/api/hive/v1';
const GRANTS = `${HIVE}/me/devices/adb/SER1/grants`;
const SESSION = '/forts/default/api/nexus/v1/remote-devices/rdev_t/session-grants';
const phone: DeviceBridgeDevice = {
  enabled: true,
  local_id: 'usb:A', kind: 'adb', serial: 'SER1', label: 'Pixel 5', device_id: 'rdev_1', lease: null, streaming: false, last_error: null, busy: false,
};
const tab: DeviceBridgeDevice = { ...phone, local_id: 'browser:T', kind: 'browser', serial: 'tab_1', session_only: true, device_id: 'rdev_t' };
const onLoaded = vi.fn();
const onClose = vi.fn();
type Grant = { kind: string; id: string };

describe('accessTerm', () => {
  it('says how long it lasts for each kind of device', () => {
    const of = (over: Partial<DeviceBridgeDevice>) => accessTerm({ ...phone, ...over });
    expect(of({})).toBe('They can use the phone whenever you plug it in and share it, until you remove them.');
    expect(of({ kind: 'serial' })).toBe('They can use the serial port whenever you connect and share it, until you remove them.');
    expect(of({ kind: 'serial', session_only: true })).toBe('They can use the serial port until you stop sharing it.');
    expect(of({ kind: 'browser' })).toBe('They can use the browser whenever you share it, until you remove them.');
    expect(of({ kind: 'shell' })).toBe('They can use this shell whenever you share it, until you remove them.');
    expect(of({ kind: 'browser', session_only: true })).toBe('They can use the tab until you stop sharing it.');
  });
});

describe('DeviceAccessDialog', () => {
  let dispose: (() => void) | undefined;
  let grants: Grant[];
  let refuse: Record<string, [status: number, body: unknown]>;
  let writes: Array<{ method: string; body?: unknown }>;
  let reads: string[];

  const settle = async () => {
    for (let i = 0; i < 4; i += 1) { await new Promise((r) => setTimeout(r, 0)); flush(); }
  };
  const mount = async (device = phone) => {
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <DeviceAccessDialog device={device} onLoaded={onLoaded} onClose={onClose} />, root);
    await settle();
  };
  const pane = (tab: string) => document.querySelector(`[data-access-pane="${tab}"]`)!;
  const keys = (tab: string) => [...pane(tab).querySelectorAll('[data-grantee]')].map((e) => e.getAttribute('data-grantee'));
  const text = (part: string, within: ParentNode = document) => within.querySelector(`[data-access-${part}]`)?.textContent?.trim();
  const fire = async (el: Element, type: string, detail?: object) => {
    el.dispatchEvent(new CustomEvent(type, { bubbles: true, detail }));
    await settle();
  };
  const showTab = (value: string) => fire(document.querySelector('void-tabs')!, 'void-change', { value });
  const search = (tab: string, value: string) => fire(pane(tab).querySelector('void-input')!, 'void-input', { value });
  const tick = (tab: string, key: string, checked = true) => fire(pane(tab).querySelector(`[data-grantee="${key}"]`)!, 'void-change', { checked });
  const all = () => document.querySelector('[data-access-all]') as HTMLElement & { checked: boolean; indeterminate: boolean };
  const save = () => document.querySelector('[data-access-save]') as HTMLElement & { disabled: boolean };
  const press = (el: Element) => fire(el, 'void-click');

  beforeEach(() => {
    grants = [{ kind: 'agent', id: 'a1' }, { kind: 'team', id: 't2' }];
    refuse = {};
    writes = [];
    onLoaded.mockReset();
    onClose.mockReset();
    reads = [];
    const agents = Array.from({ length: 1500 }, (_, i) => ({ ID: `a${i}`, Name: `Agent ${i}`, TeamID: `t${i % 1100}` }));
    const teams = Array.from({ length: 1100 }, (_, i) => ({ id: `t${i}`, slug: `team-${i}`, display_name: `Team ${i}` }));
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      const no = refuse[`${method} ${url}`];
      if (no) return new Response(JSON.stringify(no[1]), { status: no[0] });
      if (method === 'GET') reads.push(url);
      if (url === GRANTS || url === SESSION) {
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

  it('lists who is allowed, and offers only the others to add', async () => {
    await mount();
    expect(text('count')).toBe('2');
    expect(keys('allowed')).toEqual(['agent:a1', 'team:t2']);
    expect(pane('allowed').textContent).toMatch(/Agent 1\s*Agent, Team 1/);
    expect(onLoaded).toHaveBeenCalledWith(grants);
    expect(keys('agent')).toHaveLength(ROWS);
    expect(keys('agent')).not.toContain('agent:a1');
    expect(keys('team')).not.toContain('team:t2');
    expect(pane('agent').querySelector('void-input')!.outerHTML).toContain('Search 1,499 agents');
    expect([save().textContent!.trim(), save().disabled]).toEqual(['Remove', true]);
  });

  it('adds all of over 1,200 agents at once', async () => {
    await mount();
    await showTab('agent');
    expect(all().textContent!.trim()).toBe('Select all 1,499');
    await fire(all(), 'void-change', { checked: true });
    expect(save().textContent!.trim()).toBe('Add 1,499');
    expect(writes).toEqual([]);
    await press(save());
    expect(writes).toHaveLength(1);
    expect((writes[0]!.body as { grants: Grant[] }).grants).toHaveLength(1501);
    expect(text('count')).toBe('1,501');
    expect(text('none', pane('agent'))).toBe('No more agents to add.');
    // The new ones first.
    expect(keys('allowed')[0]).toMatch(/^agent:a/);
  });

  it('keeps what is ticked in each tab, also when a search hides it', async () => {
    await mount();
    await tick('allowed', 'team:t2');
    expect([all().checked, all().indeterminate]).toEqual([false, true]);
    await showTab('agent');
    await search('agent', 'agent 1499');
    expect(keys('agent')).toEqual(['agent:a1499']);
    await tick('agent', 'agent:a1499');
    expect(all().checked).toBe(true);
    await search('agent', 'nobody');
    expect(text('none', pane('agent'))).toBe('No agents match.');
    expect(save().textContent!.trim()).toBe('Add 1');
    await showTab('allowed');
    // Yellow with dark text in both colour schemes.
    expect([save().textContent!.trim(), save().getAttribute('color'), save().getAttribute('data-theme')]).toEqual(['Remove 1', 'caution', 'dark']);
    await press(save());
    expect(writes).toEqual([{ method: 'PUT', body: { grants: [{ kind: 'agent', id: 'a1' }] } }]);
    expect([save().disabled, save().getAttribute('data-theme')]).toEqual([true, null]);
    await showTab('agent');
    expect(save().textContent!.trim()).toBe('Add 1');
  });

  it('removes the last one, and then says that only the owner can use it', async () => {
    await mount();
    await fire(all(), 'void-change', { checked: true });
    await press(save());
    expect(writes).toEqual([{ method: 'DELETE' }]);
    expect(text('none', pane('allowed'))).toBe('None. Only you can use this phone.');
    expect(onLoaded).toHaveBeenLastCalledWith([]);
  });

  describe('notices to the agents that are added', () => {
    const notified = () => writes.map((w) => (w.body as { notify_direct?: boolean }).notify_direct);
    const selectAll = () => fire(all(), 'void-change', { checked: true });

    it('asks for them when agents are ticked one by one', async () => {
      await mount(tab);
      await showTab('agent');
      await tick('agent', 'agent:a0');
      await press(save());
      expect(writes).toEqual([{ method: 'PUT', body: { grants: [{ kind: 'agent', id: 'a0' }, { kind: 'agent', id: 'a1' }, { kind: 'team', id: 't2' }], notify_direct: true } }]);
    });

    it('asks for none after “Select all”, even if it is one agent or only one stays ticked', async () => {
      await mount(tab);
      await showTab('agent');
      await search('agent', 'agent 1499');
      await selectAll();
      await press(save());
      await search('agent', 'agent 149');
      await selectAll();
      for (const key of keys('agent').slice(1)) await tick('agent', key!, false);
      expect(save().textContent!.trim()).toBe('Add 1');
      await press(save());
      expect(notified()).toEqual([undefined, undefined]);
    });

    it('asks for them again once what “Select all” ticked is cleared', async () => {
      await mount(tab);
      await showTab('agent');
      await search('agent', 'agent 149');
      await selectAll();
      await fire(all(), 'void-change', { checked: false });
      await tick('agent', 'agent:a149');
      await press(save());
      expect(notified()).toEqual([true]);
    });

    it('asks for none for teams and removals', async () => {
      await mount(tab);
      await showTab('team');
      await tick('team', 'team:t0');
      await press(save());
      await showTab('allowed');
      await tick('allowed', 'agent:a1');
      await press(save());
      expect(writes).toHaveLength(2);
      expect(notified()).toEqual([undefined, undefined]);
    });
  });

  it('keeps the ticks and says why when saving fails', async () => {
    refuse[`PUT ${GRANTS}`] = [422, { detail: 'no such agent: a0' }];
    await mount();
    await showTab('agent');
    await tick('agent', 'agent:a0');
    await press(save());
    expect(text('error')).toBe('Could not save. no such agent: a0');
    expect([save().textContent!.trim(), save().disabled]).toEqual(['Add 1', false]);
    refuse = {};
    await press(save());
    expect(text('error')).toBeUndefined();
    expect(keys('allowed')).toEqual(['agent:a0', 'agent:a1', 'team:t2']);
  });

  it('says so in a toast when saving fails after the dialog was closed', async () => {
    refuse[`PUT ${GRANTS}`] = [503, { detail: 'read-only' }];
    await mount();
    await tick('allowed', 'agent:a1');
    save().dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    dispose!();
    dispose = undefined;
    await settle();
    expect(toasts().some((t) => t.message === 'Could not save who can use Pixel 5. read-only')).toBe(true);
  });

  it.each([[401, /aren’t signed in/], [403, /your own account/]])('explains a %i and can try again', async (status, message) => {
    refuse[`GET ${GRANTS}`] = [status, {}];
    await mount();
    expect(text('failed', pane('allowed'))).toMatch(message);
    // Without the list nothing can be added to it.
    expect(text('failed', pane('agent'))).toMatch(message);
    expect(save().disabled).toBe(true);
    refuse = {};
    await press(pane('allowed').querySelector('[data-access-failed] void-button')!);
    expect(keys('allowed')).toEqual(['agent:a1', 'team:t2']);
  });

  it('still offers teams when the agents can’t be loaded', async () => {
    refuse[`GET ${HIVE}/agents`] = [500, {}];
    await mount();
    expect(text('failed', pane('agent'))).toMatch(/Could not load the agents/);
    expect(keys('team')).toHaveLength(ROWS);
  });
});

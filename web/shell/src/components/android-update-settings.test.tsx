// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FakeHost } from '../lib/host.fixture';
import type { WorkFortHostBoot } from '../lib/host';
import type { StoreUpdateState } from '../lib/android-host';

const COMMANDS = [...FakeHost.commands, 'android_state', 'android_store_update_check', 'android_store_update_open'];
const phone = (storeUpdatesSupported?: boolean) => ({
  status: { isAndroid: true }, notificationPreferences: {}, sudo: { open: 0, notices: 0 }, is24Hour: true, soundSources: {},
  storeUpdatesSupported,
});
const UP_TO_DATE: StoreUpdateState = { supported: true, available: false, downloaded: false };
const AVAILABLE: StoreUpdateState = { supported: true, available: true, downloaded: false, availableVersionCode: 46000 };
const READY: StoreUpdateState = { ...AVAILABLE, downloaded: true };

let go: FakeHost;
let dispose: (() => void) | undefined;
let flush: () => void;
/** What Google Play says to the next check. */
let answer: () => Response | Promise<Response>;

beforeEach(() => {
  go = new FakeHost();
  answer = () => Response.json(UP_TO_DATE);
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = '';
  FakeHost.leave();
  delete window.WorkFortAndroid;
  vi.restoreAllMocks();
});

async function mount(boot: Partial<WorkFortHostBoot> | null, supported?: boolean) {
  if (boot) {
    go.launch({ capabilities: COMMANDS, ...boot });
    const below = go.fetch.getMockImplementation()!;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await below(input, init);
      const command = typeof init?.body === 'string' ? JSON.parse(init.body).command : '';
      if (command === 'android_state') return Response.json(phone(supported));
      return command === 'android_store_update_check' ? answer() : res;
    }));
    (await import('../lib/host')).startHost();
    await (await import('../lib/android-host')).loadAndroidHost();
  }
  // Loaded only now: the shell looks for its host when it starts.
  ({ flush } = await import('solid-js'));
  const { render } = await import('@solidjs/web');
  const { default: AndroidUpdateSettings } = await import('./android-update-settings');
  const root = document.createElement('div');
  document.body.append(root);
  dispose = render(() => <AndroidUpdateSettings />, root);
  flush();
}
const play = () => mount({ platform: 'android' }, true);
const el = (name: string) => document.querySelector(`[data-store-update="${name}"]`) as (HTMLElement & { disabled?: boolean }) | null;
const text = (name: string) => el(name)?.textContent?.trim();
const click = (name: string) => el(name)!.dispatchEvent(new CustomEvent('void-click'));
const buttons = () => [...document.querySelectorAll('void-button')].map((b) => b.textContent!.trim());
const status = (want: string) => vi.waitFor(() => { flush(); expect(text('status')).toBe(want); });

it.each([
  ['in a browser', null, undefined],
  ['on the desktop', { platform: 'desktop' as const }, true],
  ['in a self-hosted Android build', { platform: 'android' as const }, false],
  ['in an Android app that does not say', { platform: 'android' as const }, undefined],
  ['without the command', { platform: 'android' as const, capabilities: [...FakeHost.commands, 'android_state'] }, true],
])('is absent %s', async (_where, boot, supported) => {
  await mount(boot, supported);
  expect(document.querySelector('[data-store-update]')).toBeNull();
  expect(go.calls('android_store_update_check')).toHaveLength(0);
});

it('checks when it opens, and again on request', async () => {
  let resolve!: (r: Response) => void;
  answer = () => new Promise((r) => (resolve = r));
  await play();
  await status('Checking Google Play for updates...');
  expect(el('check')!.disabled).toBe(true);
  await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
  resolve(Response.json(UP_TO_DATE));
  await status('WorkFort is up to date');
  expect(el('check')!.disabled).toBe(false);
  expect(el('badge')).toBeNull();
  expect(buttons()).toEqual(['Check for updates', 'Open in Google Play']);

  answer = () => Response.json(AVAILABLE);
  click('check');
  await vi.waitFor(() => { flush(); expect(text('badge')).toBe('Update available'); });
  expect(go.calls('android_store_update_check')).toHaveLength(2);
});

it('starts an update that is available', async () => {
  answer = () => Response.json(AVAILABLE);
  await play();
  await status('');
  expect(text('badge')).toBe('Update available');
  expect(buttons()).toEqual(['Update now', 'Check for updates']);
  expect(el('update')!.getAttribute('variant')).toBe('filled');
  click('update');
  await vi.waitFor(() => expect(go.calls('android_store_update_open')).toEqual([{ listing: false }]));
});

it('restarts into a downloaded update, also one that finishes now', async () => {
  answer = () => Response.json(AVAILABLE);
  await play();
  await status('');
  window.dispatchEvent(new CustomEvent('workfort:store-update', { detail: READY }));
  flush();
  expect(text('badge')).toBe('Update ready');
  expect(buttons()).toEqual(['Restart to update']);
  click('update');
  await vi.waitFor(() => expect(go.calls('android_store_update_open')).toEqual([{ listing: false }]));
});

it('keeps a finished download when an earlier check answers late', async () => {
  let resolve!: (r: Response) => void;
  answer = () => new Promise((r) => (resolve = r));
  await play();
  await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
  window.dispatchEvent(new CustomEvent('workfort:store-update', { detail: READY }));
  resolve(Response.json(AVAILABLE));
  await status('');
  expect(text('badge')).toBe('Update ready');
});

it.each([
  ['Google Play has no answer', () => Response.json({ ...UP_TO_DATE, error: 'play_-10' })],
  ['the app refuses', () => Response.json({ error: 'no' }, { status: 502 })],
])('still leads to the store when %s', async (_why, result) => {
  answer = result;
  await play();
  await status('Unable to check right now');
  expect(buttons()).toEqual(['Check for updates', 'Open in Google Play']);
  click('listing');
  await vi.waitFor(() => expect(go.calls('android_store_update_open')).toEqual([{ listing: true }]));
});

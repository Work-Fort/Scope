// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { savedSettings } from '../lib/saved-settings.fixture';

const TITLE = 'Direct notifications (skip Google and WorkFort relay)';
const CAPTION = 'Connect directly to your Fort instead of using Google push or WorkFort relay.';
const WARNING =
  'Direct mode keeps a persistent connection open to your Fort. It uses more battery, keeps a permanent notification in your notification shade, and may require turning off Android battery optimization so alerts are not delayed.';

let dispose: (() => void) | undefined;
let flush: () => void;
beforeEach(() => {
  vi.resetModules();
  savedSettings.clear();
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = '';
  delete window.WorkFortAndroid;
});

/** The settings on a phone with this state; without one, in a browser. */
async function mount(phone?: { pushAvailable?: boolean; direct?: boolean }) {
  const save = vi.fn((json: string) => json);
  if (phone) {
    window.WorkFortAndroid = {
      getServiceStatus: () => JSON.stringify({ isAndroid: true, pushAvailable: phone.pushAvailable }),
      getNotificationPreferences: () => JSON.stringify({ criticalFlash: true, directNotifications: phone.direct }),
      setNotificationPreferences: save,
    } as unknown as typeof window.WorkFortAndroid;
  }
  // Loaded only now: the settings are read when the store loads.
  ({ flush } = await import('solid-js'));
  const { render } = await import('@solidjs/web');
  const { default: DirectNotificationSettings } = await import('./direct-notification-settings');
  const root = document.createElement('div');
  document.body.append(root);
  dispose = render(() => <DirectNotificationSettings />, root);
  flush();
  return save;
}
const toggle = () => document.querySelector('void-switch') as (HTMLElement & { checked: boolean }) | null;
const text = (selector: string) => document.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim();
const change = (checked: boolean) => {
  toggle()!.dispatchEvent(new CustomEvent('void-change', { detail: { checked } }));
  flush();
};

it.each([
  ['in a browser', undefined],
  ['in a self-hosted Android build', { pushAvailable: false }],
  ['in an Android app that does not say', {}],
])('is absent %s', async (_where, phone) => {
  await mount(phone);
  expect(document.querySelector('void-row, void-banner')).toBeNull();
});

it('says what it does, and is off at first', async () => {
  await mount({ pushAvailable: true });
  expect(document.querySelector('.settings-group > void-panel[variant="bordered"] [data-direct-notifications]')).not.toBeNull();
  expect(text('void-row-text > span')).toBe(TITLE);
  expect(text('[data-void-type="caption"]')).toBe(CAPTION);
  expect(toggle()!.getAttribute('aria-label')).toBe(TITLE);
  expect(toggle()!.checked).toBe(false);
  expect(document.querySelector('void-banner')).toBeNull();
});

it('is handed to Android with the other settings, and warns while it is on', async () => {
  const save = await mount({ pushAvailable: true });
  change(true);
  expect(JSON.parse(save.mock.lastCall![0])).toMatchObject({ directNotifications: true, criticalFlash: true });
  expect(toggle()!.checked).toBe(true);
  expect(document.querySelector('.settings-group:has([data-direct-notifications]) + void-banner')!.getAttribute('color')).toBe('warning');
  expect(text('void-banner-description')).toBe(WARNING);

  change(false);
  expect(JSON.parse(save.mock.lastCall![0])).toMatchObject({ directNotifications: false, criticalFlash: true });
  expect(document.querySelector('void-banner')).toBeNull();
});

it('is still on after a restart, and other settings keep it', async () => {
  const save = await mount({ pushAvailable: true, direct: true });
  expect(toggle()!.checked).toBe(true);
  expect(text('void-banner-description')).toBe(WARNING);
  (await import('../stores/notifications')).setNotificationsMuted(true);
  expect(JSON.parse(save.mock.lastCall![0])).toMatchObject({ directNotifications: true, muted: true });
});

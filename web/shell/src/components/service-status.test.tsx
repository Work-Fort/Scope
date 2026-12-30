// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FakeHost } from '../lib/host.fixture';

const phone = (pushDisconnecting: boolean) => ({
  status: { isAndroid: true, running: true, connected: true, lastNotificationId: 1, notificationsGranted: true, batteryOptimizationIgnored: true, pushDisconnecting },
  notificationPreferences: {}, sudo: { open: 0, notices: 0 }, is24Hour: true, soundSources: {},
});
const banner = () => document.querySelector('[data-push-disconnecting]');

let go: FakeHost;
let dispose: (() => void) | undefined;
beforeEach(() => { go = new FakeHost(); });
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = '';
  FakeHost.leave();
  delete window.WorkFortAndroid;
  vi.restoreAllMocks();
});

it('shows a push disconnect that is pending, tries again, and follows the phone', async () => {
  go.launch({ platform: 'android', capabilities: [...FakeHost.commands, 'android_state', 'android_push_retry'] });
  const below = go.fetch.getMockImplementation()!;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await below(input, init);
    const command = typeof init?.body === 'string' ? JSON.parse(init.body).command : '';
    return command === 'android_state' ? Response.json(phone(true)) : res;
  }));
  const host = await import('../lib/host');
  host.startHost();
  await (await import('../lib/android-host')).loadAndroidHost();

  // Loaded only now: the shell looks for its host when it starts.
  const { flush } = await import('solid-js');
  const { renderAtRoute } = await import('../test-router');
  const { default: ServiceStatus } = await import('./service-status');
  const root = document.createElement('div');
  document.body.append(root);
  ({ dispose } = renderAtRoute('/forts/home/status', () => <ServiceStatus />, root));
  await vi.waitFor(() => { flush(); expect(banner()).not.toBeNull(); });
  expect(banner()!.querySelector('void-banner-description')!.textContent!.trim())
    .toBe('Disconnecting push notifications is still pending. Will retry automatically.');
  const button = banner()!.querySelector('void-button')!;
  expect(button.textContent!.trim()).toBe('Retry now');

  button.dispatchEvent(new CustomEvent('void-click'));
  await vi.waitFor(() => expect(go.calls('android_push_retry')).toHaveLength(1));
  expect(banner()).not.toBeNull();

  window.dispatchEvent(new CustomEvent('workfort:android-state', { detail: phone(false) }));
  flush();
  expect(banner()).toBeNull();
});

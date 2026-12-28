// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeHost } from './host.fixture';

const ANDROID = [
  'android_state', 'android_open_custom_tab', 'android_sudo_open', 'android_notification_preferences_set',
  'android_sounds_set', 'android_back_intercept',
];
const phone = {
  status: { isAndroid: true, running: true, connected: true },
  notificationPreferences: { muted: false, quietStart: '22:00' },
  sudo: { open: 1, notices: 0 },
  is24Hour: true,
  soundSources: { sharkfin: 'v1|' },
  pendingCallbackUrl: '',
  pendingRoute: '/forts/a/chat',
};

const nativeOpen = XMLHttpRequest.prototype.open;
let go: FakeHost;
beforeEach(() => {
  go = new FakeHost();
  delete window.WorkFortAndroid;
});
afterEach(() => {
  FakeHost.leave();
  XMLHttpRequest.prototype.open = nativeOpen;
  delete window.WorkFortAndroid;
  vi.restoreAllMocks();
});

async function start(boot = {}, answers: Record<string, unknown> = {}) {
  go.launch({ platform: 'android', capabilities: [...FakeHost.commands, ...ANDROID], ...boot });
  const below = go.fetch.getMockImplementation()!;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await below(input, init);
    const command = typeof init?.body === 'string' ? JSON.parse(init.body).command : '';
    if (command in answers) return Response.json(answers[command]);
    return command === 'android_state' ? Response.json(phone) : res;
  }));
  const host = await import('./host');
  host.startHost();
  await (await import('./android-host')).loadAndroidHost();
  return import('./mobile');
}
const say = (name: string, detail: unknown) => window.dispatchEvent(new CustomEvent(name, { detail }));

describe('the Android app on a loopback host', () => {
  it('has the bridge of the Tauri app, filled before the shell starts', async () => {
    const mobile = await start();
    expect([mobile.isAndroid(), mobile.isTauriDesktop(), mobile.isTauriIos()]).toEqual([true, false, false]);
    expect(mobile.getMobileServiceStatus()).toMatchObject({ running: true, connected: true });
    expect(mobile.syncAndroidHourCycle()).toBe('h23');
    expect([mobile.consumePendingRoute(), mobile.consumePendingRoute()]).toEqual(['/forts/a/chat', '']);
    expect(JSON.parse(window.WorkFortAndroid!.getSudoSummary!())).toEqual({ open: 1, notices: 0 });
  });

  it('is not there on other hosts', async () => {
    await start({ platform: 'desktop' });
    expect(window.WorkFortAndroid).toBeUndefined();
    await start({ capabilities: FakeHost.commands });
    expect(window.WorkFortAndroid).toBeUndefined();
  });

  it('follows the phone', async () => {
    const mobile = await start();
    say('workfort:android-state', { ...phone, status: { ...phone.status, connected: false }, is24Hour: false });
    expect(mobile.getMobileServiceStatus()?.connected).toBe(false);
    expect(mobile.syncAndroidHourCycle()).toBe('h12');
    say('workfort:sudo-approvals', { open: 3, notices: 0 });
    expect(JSON.parse(window.WorkFortAndroid!.getSudoSummary!()).open).toBe(3);
    say('workfort:android-state', 'nonsense');
    expect(mobile.getMobileServiceStatus()?.connected).toBe(false);
  });

  it('keeps a callback and a route that come before the shell listens', async () => {
    const mobile = await start();
    mobile.consumePendingRoute();
    say('workfort:oidc-callback', 'workfort://auth/callback?code=c');
    say('workfort:open-route', '/forts/b/tasks');
    expect([mobile.consumePendingCallbackUrl(), mobile.consumePendingCallbackUrl()]).toEqual(['workfort://auth/callback?code=c', '']);
    expect([mobile.consumePendingRoute(), mobile.consumePendingRoute()]).toEqual(['/forts/b/tasks', '']);
  });

  it('sends commands, and never a token', async () => {
    const mobile = await start({}, { android_notification_preferences_set: { ...phone, notificationPreferences: { muted: true, suppressedNow: true } } });
    await mobile.openOidcUrl('https://id.example/authorize');
    window.WorkFortAndroid!.openSudoApprovals!('list');
    mobile.startAndroidNotifications('https://sf.example', 'secret-session', 'a');
    mobile.setAndroidNotificationAuth({ oidc_token: 'secret-oidc' } as never);
    expect(mobile.setAndroidNotificationPreferences({ muted: true } as never)).toMatchObject({ muted: true, quietStart: '22:00' });
    await vi.waitFor(() => expect(mobile.getAndroidNotificationPreferences()?.suppressedNow).toBe(true));
    expect(go.calls('android_open_custom_tab')).toEqual([{ url: 'https://id.example/authorize' }]);
    expect(go.calls('android_sudo_open')).toEqual([{ view: 'list' }]);
    expect(JSON.stringify(go.requests.map((r) => r.body))).not.toContain('secret-');
  });

  it('sends sounds again when Android did not store them', async () => {
    await start({}, { android_sounds_set: false });
    const b = window.WorkFortAndroid as unknown as import('./android-sounds').AndroidSoundBridge;
    expect(b.getNotificationSoundSource!('sharkfin')).toBe('v1|');
    b.setNotificationSounds!('sharkfin', JSON.stringify({ source: 'v2|', sounds: {} }));
    await vi.waitFor(() => expect(b.getNotificationSoundSource!('sharkfin')).toBe(''));
  });

  it('starts without an answer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const mobile = await start({}, { android_state: null });
    expect(mobile.isAndroid()).toBe(true);
    expect(mobile.consumePendingRoute()).toBe('');
  });
});

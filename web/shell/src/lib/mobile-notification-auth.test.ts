import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ANDROID_NOTIFICATION_AUTH_EVENT,
  installAndroidNotificationAuthRefresh,
  setAndroidNotificationAuth,
  type MobileServiceCredentials,
} from './mobile';

const creds = (token: string): MobileServiceCredentials => ({
  fort_name: 'default',
  server_url: 'https://sf.example',
  session_token: 'sess',
  last_notification_id: 0,
  oidc_token: token,
  notification_services: [
    { name: 'flow', base_url: 'https://flow.example', notification_path: '/notifications/subscribe' },
  ],
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('Android notification auth', () => {
  afterEach(() => {
    delete (window as { WorkFortAndroid?: unknown }).WorkFortAndroid;
  });

  it('hands the OIDC token and services JSON to the bridge', () => {
    const setNotificationAuth = vi.fn();
    (window as unknown as { WorkFortAndroid: unknown }).WorkFortAndroid = { setNotificationAuth };
    setAndroidNotificationAuth(creds('jwt-1'));
    expect(setNotificationAuth).toHaveBeenCalledWith(
      'jwt-1',
      '[{"name":"flow","base_url":"https://flow.example","notification_path":"/notifications/subscribe"}]',
    );
  });

  it('is a no-op on bridges without setNotificationAuth', () => {
    (window as unknown as { WorkFortAndroid: unknown }).WorkFortAndroid = {};
    expect(() => setAndroidNotificationAuth({ ...creds(''), oidc_token: null })).not.toThrow();
  });

  it('answers the refresh event with force-refreshed credentials for the latest fort', async () => {
    const setNotificationAuth = vi.fn();
    (window as unknown as { WorkFortAndroid: unknown }).WorkFortAndroid = { setNotificationAuth };
    const fetchCreds = vi.fn(async () => creds('jwt-2'));
    installAndroidNotificationAuthRefresh('a', fetchCreds);
    installAndroidNotificationAuthRefresh('b', fetchCreds);

    window.dispatchEvent(new CustomEvent(ANDROID_NOTIFICATION_AUTH_EVENT, { detail: 'flow' }));
    await flush();

    expect(fetchCreds).toHaveBeenCalledTimes(1);
    expect(fetchCreds).toHaveBeenCalledWith('b', true);
    expect(setNotificationAuth).toHaveBeenCalledWith('jwt-2', expect.stringContaining('"flow"'));
  });
});

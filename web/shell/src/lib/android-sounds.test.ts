import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from './saved-settings.fixture';
import { installAndroidSoundModeSync, soundSource, syncAndroidNotificationSounds } from './android-sounds';
import { clearSoundCache, registerSoundSources, setAppSoundMode, type SoundService } from './notification-sounds';
import { makeWav } from './wav.fixture';

describe('syncAndroidNotificationSounds', () => {
  let stored: Record<string, string>;
  let sent: Array<[string, Record<string, unknown>]>;
  let retained: string[][];
  let modes: Array<[string, string]>;
  let svcs: (SoundService & { label?: string })[];

  beforeEach(() => {
    stored = {};
    sent = [];
    retained = [];
    modes = [];
    svcs = [
      { name: 'alpha', label: 'Alpha', ui_hash: 'h1', notification_sounds: { default: '/ui/d.wav', urgent: '/ui/u.wav' } },
      { name: 'beta', label: 'Beta' },
    ];
    savedSettings.clear();
    setAppSoundMode('alpha', 'app');
    setAppSoundMode('beta', 'app');
    clearSoundCache();
    registerSoundSources({ fort: () => 'home', services: () => svcs, suppressed: () => false });
    window.fetch = vi.fn(async () => new Response(makeWav())) as unknown as typeof fetch;
    (window as unknown as { WorkFortAndroid: unknown }).WorkFortAndroid = {
      getNotificationSoundSource: (s: string) => stored[s] ?? '',
      setNotificationSounds: (s: string, json: string) => {
        const parsed = JSON.parse(json) as Record<string, unknown>;
        sent.push([s, parsed]);
        stored[s] = parsed.source as string;
        return true;
      },
      setNotificationSoundMode: (s: string, m: string) => modes.push([s, m]),
      retainNotificationSoundServices: (json: string) => retained.push(JSON.parse(json) as string[]),
    };
  });

  afterEach(() => {
    delete (window as unknown as { WorkFortAndroid?: unknown }).WorkFortAndroid;
  });

  it('sends validated sounds once per sound set and keeps the catalog in step', async () => {
    await syncAndroidNotificationSounds(svcs);
    expect(retained).toEqual([['alpha', 'beta']]);
    expect(sent.map(([s]) => s)).toEqual(['alpha']);
    const [, payload] = sent[0];
    expect(payload).toMatchObject({ source: soundSource(svcs[0]), label: 'Alpha', mode: 'app' });
    const sounds = payload.sounds as Record<string, string>;
    expect(Object.keys(sounds).sort()).toEqual(['default', 'urgent']);
    expect(atob(sounds.default).slice(0, 4)).toBe('RIFF');

    // Unchanged: nothing is re-sent.
    await syncAndroidNotificationSounds(svcs);
    expect(sent).toHaveLength(1);

    // A new UI build rotates the sounds (new channels natively).
    svcs[0] = { ...svcs[0], ui_hash: 'h2' };
    await syncAndroidNotificationSounds(svcs);
    expect(sent).toHaveLength(2);
  });

  it('retries a set that failed to load, and ignores an empty catalog', async () => {
    window.fetch = vi.fn(async () => new Response('', { status: 500 })) as unknown as typeof fetch;
    await syncAndroidNotificationSounds(svcs);
    expect(sent[0][1]).toMatchObject({ source: '', sounds: {} });
    window.fetch = vi.fn(async () => new Response(makeWav())) as unknown as typeof fetch;
    await syncAndroidNotificationSounds(svcs);
    expect(sent).toHaveLength(2);
    await syncAndroidNotificationSounds([]);
    expect(retained).toHaveLength(2);
  });

  it('sends a muted app without sounds, and mirrors mode changes', async () => {
    setAppSoundMode('beta', 'muted');
    await syncAndroidNotificationSounds(svcs);
    expect(sent.find(([s]) => s === 'beta')?.[1]).toMatchObject({ mode: 'muted', sounds: {} });
    installAndroidSoundModeSync();
    setAppSoundMode('alpha', 'system');
    expect(modes).toEqual([['alpha', 'system']]);
  });

  it('hands over a mute set before the catalog loaded, once', async () => {
    svcs = [{ name: 'gamma', label: 'Gamma', ui_hash: 'h1', notification_sounds: { default: '/ui/d.wav' } }];
    stored.gamma = soundSource(svcs[0]);
    installAndroidSoundModeSync();
    setAppSoundMode('gamma', 'muted');
    await syncAndroidNotificationSounds(svcs);
    await syncAndroidNotificationSounds(svcs);
    expect(sent).toHaveLength(0);
    expect(modes).toEqual([['gamma', 'muted']]);
    setAppSoundMode('gamma', 'app');
  });

  it('sends the mode as it is after the sounds were downloaded', async () => {
    window.fetch = vi.fn(async () => {
      setAppSoundMode('alpha', 'muted');
      return new Response(makeWav());
    }) as unknown as typeof fetch;
    await syncAndroidNotificationSounds(svcs);
    expect(sent[0][1]).toMatchObject({ mode: 'muted' });
  });

  it('does nothing outside Android', async () => {
    delete (window as unknown as { WorkFortAndroid?: unknown }).WorkFortAndroid;
    await syncAndroidNotificationSounds(svcs);
    expect(sent).toEqual([]);
  });
});

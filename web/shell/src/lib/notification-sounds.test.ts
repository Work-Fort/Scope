import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from './saved-settings.fixture';
import {
  MAX_WAV_BYTES,
  appSoundMode,
  clearSoundCache,
  expectsScopeSound,
  handledByScope,
  installSoundBridge,
  isValidSoundKey,
  isValidSoundPath,
  loadSound,
  playNotificationSound,
  registerSoundSources,
  resetAudioContext,
  resetSoundCooldowns,
  resolveSoundKey,
  sanitizeNotificationSounds,
  setAppSoundMode,
  toAudioBuffer,
  validateWav,
  type SoundService,
} from './notification-sounds';
import { isNotificationsSuppressed } from '../stores/notifications';
import { makeWav } from './wav.fixture';


describe('keys and paths', () => {
  it('accepts only ^[a-z0-9_-]{1,32}$ keys', () => {
    for (const ok of ['default', 'urgent', 'a', 'x_y-2', 'a'.repeat(32)]) expect(isValidSoundKey(ok)).toBe(true);
    for (const bad of ['', 'Default', 'a b', 'a.b', 'ü', 'a'.repeat(33), 3, null]) {
      expect(isValidSoundKey(bad)).toBe(false);
    }
  });

  it('accepts only safe relative /ui/... paths', () => {
    for (const ok of ['/ui/sounds/ping.wav', '/ui/a', `/ui/${'a'.repeat(252)}`]) expect(isValidSoundPath(ok)).toBe(true);
    for (const bad of [
      '',
      '/ui/',
      '/ui',
      'ui/a.wav',
      '/api/a.wav',
      'https://x/ui/a.wav',
      '//evil/ui/a.wav',
      '/ui//a.wav',
      '/ui/./a.wav',
      '/ui/../a.wav',
      '/ui/a/..',
      '/ui/a\\b.wav',
      '/ui/a.wav?x',
      '/ui/a.wav#f',
      '/ui/a b.wav',
      '/ui/a\u0007.wav',
      '/ui/%2e%2e/a.wav',
      '/ui/sounds/',
      `/ui/${'a'.repeat(253)}`,
      `/ui/${'é'.repeat(127)}`,
      42,
    ]) {
      expect(isValidSoundPath(bad), String(bad)).toBe(false);
    }
  });

  it('keeps valid entries and drops maps with more than 8 keys', () => {
    expect(
      sanitizeNotificationSounds({ default: '/ui/d.wav', Bad: '/ui/b.wav', urgent: '/ui/../u.wav', mention: 5 }),
    ).toEqual({ default: '/ui/d.wav' });
    const nine = Object.fromEntries([...Array(9).keys()].map((i) => [`k${i}`, `/ui/${i}.wav`]));
    expect(sanitizeNotificationSounds(nine)).toEqual({});
    expect(sanitizeNotificationSounds(null)).toEqual({});
    expect(sanitizeNotificationSounds(['/ui/a.wav'])).toEqual({});
  });
});

describe('resolveSoundKey', () => {
  const all = { mention: '/ui/m.wav', urgent: '/ui/u.wav', default: '/ui/d.wav' };
  it('follows explicit -> urgency -> default -> system', () => {
    expect(resolveSoundKey('mention', 'passive', all)).toBe('mention');
    expect(resolveSoundKey('nope', 'active', all)).toBe('urgent');
    expect(resolveSoundKey(undefined, 'passive', all)).toBe('default');
    expect(resolveSoundKey(undefined, 'active', { default: '/ui/d.wav' })).toBe('default');
    expect(resolveSoundKey(undefined, 'passive', { urgent: '/ui/u.wav' })).toBeNull();
    expect(resolveSoundKey('mention', 'active', {})).toBeNull();
    // Inherited properties never count as declared keys.
    expect(resolveSoundKey('constructor', 'passive', {})).toBeNull();
  });
});

describe('validateWav', () => {
  it('accepts 16-bit PCM mono up to 3 s and 256 KiB', () => {
    expect(validateWav(makeWav())).toMatchObject({ sampleRate: 8000, dataOffset: 44, dataLength: 1600, durationMs: 100 });
    expect(validateWav(makeWav({ oddChunk: true }))?.dataOffset).toBe(56);
    expect(validateWav(makeWav({ dataBytes: 48_000 }))?.durationMs).toBe(3000);
  });

  it('fails closed on anything else', () => {
    expect(validateWav(makeWav({ channels: 2 }))).toBeNull();
    expect(validateWav(makeWav({ bits: 8 }))).toBeNull();
    expect(validateWav(makeWav({ format: 3 }))).toBeNull();
    expect(validateWav(makeWav({ sampleRate: 4000 }))).toBeNull();
    expect(validateWav(makeWav({ dataBytes: 48_002 }))).toBeNull();
    expect(validateWav(makeWav({ sampleRate: 96_000, dataBytes: MAX_WAV_BYTES }))).toBeNull();
    expect(validateWav(new ArrayBuffer(10))).toBeNull();
    const notRiff = makeWav();
    new DataView(notRiff).setUint8(0, 0x58);
    expect(validateWav(notRiff)).toBeNull();
    expect(validateWav(makeWav().slice(0, 100))).toBeNull();
    // A data chunk before fmt.
    const swapped = makeWav();
    const v = new DataView(swapped);
    'data'.split('').forEach((c, i) => v.setUint8(12 + i, c.charCodeAt(0)));
    expect(validateWav(swapped)).toBeNull();
  });

  it('converts samples without a decoder', () => {
    const sound = { bytes: makeWav({ samples: [0, 16384, -32768] }), info: validateWav(makeWav({ samples: [0, 16384, -32768] }))! };
    const channel = new Float32Array(3);
    const ctx = {
      createBuffer: vi.fn((_c: number, frames: number, rate: number) => ({ frames, rate, getChannelData: () => channel })),
    } as unknown as BaseAudioContext;
    toAudioBuffer(ctx, sound);
    expect(ctx.createBuffer).toHaveBeenCalledWith(1, 3, 8000);
    expect([...channel]).toEqual([0, 0.5, -1]);
  });
});

describe('playback', () => {
  let svcs: SoundService[];
  let suppressed = false;
  let fetchMock: ReturnType<typeof vi.fn>;
  let started: number;
  let now = 10_000;

  beforeEach(() => {
    svcs = [
      { name: 'alpha', ui_hash: 'h1', notification_sounds: { default: '/ui/sounds/d.wav', urgent: '/ui/sounds/u.wav' } },
      { name: 'beta' },
    ];
    suppressed = false;
    now = 10_000;
    registerSoundSources({ fort: () => 'home', services: () => svcs, suppressed: () => suppressed });
    fetchMock = vi.fn(async () => new Response(makeWav(), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    window.fetch = fetchMock as unknown as typeof fetch;
    started = 0;
    class FakeCtx {
      state = 'running';
      destination = {};
      resume = vi.fn(async () => {});
      createBuffer() {
        return { getChannelData: () => new Float32Array(800) };
      }
      createBufferSource() {
        return { connect: () => {}, start: () => (started += 1), buffer: null };
      }
    }
    vi.stubGlobal('AudioContext', FakeCtx);
    (window as unknown as { AudioContext: unknown }).AudioContext = FakeCtx;
    clearSoundCache();
    resetSoundCooldowns();
    resetAudioContext();
    savedSettings.clear();
    setAppSoundMode('alpha', 'app');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const play = (req: Parameters<typeof playNotificationSound>[0]) => playNotificationSound(req, () => now);

  it('plays the urgency sound from /forts/<fort>/api/<service>/ui/...', async () => {
    expect(await play({ service: 'alpha', urgency: 'active' })).toBe('played');
    expect(fetchMock.mock.calls[0][0]).toBe('/forts/home/api/alpha/ui/sounds/u.wav');
    expect(started).toBe(1);
  });

  it('falls back to the system sound without a declared or valid sound', async () => {
    expect(await play({ service: 'beta' })).toBe('system');
    fetchMock.mockImplementation(async () => new Response(makeWav({ channels: 2 })));
    expect(await play({ service: 'alpha' })).toBe('system');
    fetchMock.mockImplementation(async () => new Response('', { status: 404 }));
    now += 5000;
    expect(await play({ service: 'alpha' })).toBe('system');
    fetchMock.mockImplementation(async () => new Response(makeWav(), { headers: { 'content-length': String(MAX_WAV_BYTES + 1) } }));
    now += 5000;
    expect(await play({ service: 'alpha' })).toBe('system');
    expect(started).toBe(0);
  });

  it('honours mute / quiet hours and the per-app mode', async () => {
    suppressed = true;
    expect(await play({ service: 'alpha' })).toBe('suppressed');
    suppressed = false;
    setAppSoundMode('alpha', 'muted');
    expect(appSoundMode('alpha')).toBe('muted');
    expect(await play({ service: 'alpha' })).toBe('muted');
    setAppSoundMode('alpha', 'system');
    expect(await play({ service: 'alpha' })).toBe('system');
    expect(JSON.parse(savedSettings.getItem('wf-notification-sounds')!)).toEqual({ alpha: 'system' });
    // A preview ignores all of them.
    suppressed = true;
    expect(await play({ service: 'alpha', preview: true })).toBe('played');
    expect(started).toBe(1);
  });

  it('chimes once per app within the cooldown (no double chimes)', async () => {
    expect(await play({ service: 'alpha' })).toBe('played');
    now += 500;
    expect(await play({ service: 'alpha' })).toBe('muted');
    now += 2000;
    expect(await play({ service: 'alpha' })).toBe('played');
    expect(started).toBe(2);
  });

  it('caches by UI build and refetches when ui_hash changes', async () => {
    await loadSound('alpha', 'default');
    await loadSound('alpha', 'default');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    svcs[0] = { ...svcs[0], ui_hash: 'h2' };
    await loadSound('alpha', 'default');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports the system sound when audio cannot start (autoplay blocked)', async () => {
    class Blocked {
      state = 'suspended';
      resume = async () => {};
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = Blocked;
    resetAudioContext();
    expect(await play({ service: 'alpha' })).toBe('system');
    // The failed attempt does not start a cooldown.
    (window as unknown as { AudioContext: unknown }).AudioContext = undefined;
    resetAudioContext();
    expect(await play({ service: 'alpha' })).toBe('system');
    expect(handledByScope('system')).toBe(false);
    expect(handledByScope('played')).toBe(true);
    expect(handledByScope('muted')).toBe(true);
    expect(handledByScope('suppressed')).toBe(true);
  });

  it('publishes a frozen window.__WORKFORT_SOUNDS__ bridge', async () => {
    installSoundBridge();
    installSoundBridge();
    const bridge = window.__WORKFORT_SOUNDS__!;
    expect(bridge.handlesBackground).toBe(true);
    expect(Object.isFrozen(bridge)).toBe(true);
    expect(() => {
      (window as unknown as Record<string, unknown>).__WORKFORT_SOUNDS__ = {};
    }).toThrow();
    expect(window.__WORKFORT_SOUNDS__).toBe(bridge);
    // Real calls go through Date.now for the cooldown.
    expect(await bridge.play('alpha', 'urgent')).toBe(true);
    expect(await bridge.play('alpha', 'urgent')).toBe(true); // cooldown: still handled, silent
    expect(started).toBe(1);
    expect(await bridge.play('beta')).toBe(false);
  });
});

describe('service names and expectations', () => {
  beforeEach(() => {
    savedSettings.clear();
    for (const name of ['gamma', 'gamma-two', 'beta']) setAppSoundMode(name, 'app');
    clearSoundCache();
    resetSoundCooldowns();
    registerSoundSources({
      fort: () => 'home',
      services: () => [
        { name: 'gamma', notification_sounds: { default: '/ui/d.wav' } },
        { name: 'gamma-two', notification_sounds: { default: '/ui/d.wav' } },
        { name: 'beta' },
      ],
      suppressed: () => false,
    });
    window.fetch = vi.fn(async () => new Response(makeWav())) as unknown as typeof fetch;
  });

  it('finds a service by its exact name only', async () => {
    expect(await loadSound('gamma', 'default')).not.toBeNull();
    expect((window.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe('/forts/home/api/gamma/ui/d.wav');
    for (const name of ['Gamma', 'gamma-three', 'gam']) {
      expect(await loadSound(name, 'default')).toBeNull();
      expect(expectsScopeSound({ service: name })).toBe(false);
    }
  });

  it('predicts whether Scope takes care of the sound', () => {
    expect(expectsScopeSound({ service: 'gamma' })).toBe(true);
    expect(expectsScopeSound({ service: 'beta' })).toBe(false);
    setAppSoundMode('beta', 'muted');
    expect(expectsScopeSound({ service: 'beta' })).toBe(true);
    setAppSoundMode('gamma', 'system');
    expect(expectsScopeSound({ service: 'gamma' })).toBe(false);
  });

  describe('with audio', () => {
    let started = 0;
    beforeEach(() => {
      started = 0;
      class FakeCtx {
        state = 'running';
        destination = {};
        resume = vi.fn(async () => {});
        createBuffer() {
          return { getChannelData: () => new Float32Array(800) };
        }
        createBufferSource() {
          return { connect: () => {}, start: () => (started += 1), buffer: null };
        }
      }
      (window as unknown as { AudioContext: unknown }).AudioContext = FakeCtx;
      resetAudioContext();
    });
    afterEach(() => {
      (window as unknown as { AudioContext: unknown }).AudioContext = undefined;
      resetAudioContext();
    });

    it('keeps modes and cooldowns apart for similar names', async () => {
      const now = () => 50_000;
      setAppSoundMode('gamma-two', 'muted');
      expect(appSoundMode('gamma')).toBe('app');
      expect(await playNotificationSound({ service: 'gamma-two' }, now)).toBe('muted');
      setAppSoundMode('gamma-two', 'app');
      expect(await playNotificationSound({ service: 'gamma-two' }, now)).toBe('played');
      expect(await playNotificationSound({ service: 'gamma' }, now)).toBe('played');
      expect(await playNotificationSound({ service: 'gamma' }, now)).toBe('muted');
      expect(started).toBe(2);
    });
  });
});

describe('per-app mute bridge', () => {
  let listed: SoundService[];
  let started: number;
  const stops: Array<() => void> = [];
  const bridge = () => window.__WORKFORT_SOUNDS__!;
  const stored = () => JSON.parse(savedSettings.getItem('wf-notification-sounds') ?? '{}') as unknown;
  const follow = (service: string, cb: (muted: boolean) => void = () => {}) => {
    const spy = vi.fn(cb);
    stops.push(bridge().onMutedChange(service, spy));
    return spy;
  };

  beforeEach(() => {
    installSoundBridge();
    listed = [];
    registerSoundSources({ fort: () => 'home', services: () => listed, suppressed: () => false });
    for (const name of ['gamma', 'gamma-two', 'alpha', 'beta']) setAppSoundMode(name, 'app');
    savedSettings.clear();
    listed = [
      { name: 'gamma', notification_sounds: { default: '/ui/d.wav' } },
      { name: 'alpha', notification_sounds: { default: '/ui/d.wav' } },
      { name: 'beta' },
    ];
    clearSoundCache();
    resetSoundCooldowns();
    started = 0;
    window.fetch = vi.fn(async () => new Response(makeWav())) as unknown as typeof fetch;
    (window as unknown as { AudioContext: unknown }).AudioContext = class {
      state = 'running';
      destination = {};
      resume = async () => {};
      createBuffer = () => ({ getChannelData: () => new Float32Array(800) });
      createBufferSource = () => ({ connect: () => {}, start: () => (started += 1), buffer: null });
    };
    resetAudioContext();
  });

  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    (window as unknown as { AudioContext: unknown }).AudioContext = undefined;
    resetAudioContext();
    vi.restoreAllMocks();
  });

  it('applies and persists at once, and silences the sound', async () => {
    expect(bridge().isMuted('alpha')).toBe(false);
    bridge().setMuted('alpha', true);
    expect(bridge().isMuted('alpha')).toBe(true);
    expect(appSoundMode('alpha')).toBe('muted');
    expect(stored()).toEqual({ alpha: 'muted' });
    expect(await bridge().play('alpha')).toBe(true); // handled: deliberately silent
    expect(started).toBe(0);
    bridge().setMuted('alpha', false);
    expect(await bridge().play('alpha')).toBe(true);
    expect(started).toBe(1);
  });

  it('does not start a sound that was muted while it loaded', async () => {
    const playing = playNotificationSound({ service: 'alpha' });
    bridge().setMuted('alpha', true);
    expect(await playing).toBe('muted');
    expect(started).toBe(0);
  });

  it.each(['app', 'system'] as const)('unmuting restores %s, however it was muted', (mode) => {
    setAppSoundMode('alpha', mode);
    bridge().setMuted('alpha', true);
    bridge().setMuted('alpha', true); // a repeat must not forget the mode
    bridge().setMuted('alpha', false);
    expect(appSoundMode('alpha')).toBe(mode);
    setAppSoundMode('alpha', 'muted'); // Settings
    setAppSoundMode('alpha', 'muted');
    bridge().setMuted('alpha', false);
    expect(appSoundMode('alpha')).toBe(mode);
  });

  it('forgets the earlier mode once Settings picks another', () => {
    setAppSoundMode('alpha', 'system');
    bridge().setMuted('alpha', true);
    setAppSoundMode('alpha', 'app');
    bridge().setMuted('alpha', true);
    bridge().setMuted('alpha', false);
    expect(appSoundMode('alpha')).toBe('app');
  });

  it('restores the earlier mode after a reload', async () => {
    setAppSoundMode('alpha', 'system');
    bridge().setMuted('alpha', true);
    bridge().setMuted('beta', true);
    vi.resetModules();
    const reloaded = await import('./notification-sounds');
    expect(reloaded.isAppMuted('alpha')).toBe(true);
    reloaded.setAppMuted('alpha', false);
    reloaded.setAppMuted('beta', false);
    expect(reloaded.appSoundMode('alpha')).toBe('system');
    expect(reloaded.appSoundMode('beta')).toBe('app');
  });

  it('calls back only on a change, from Settings or setMuted, until unsubscribed', () => {
    const cb = vi.fn();
    const stop = bridge().onMutedChange('alpha', cb);
    expect(cb).not.toHaveBeenCalled();
    setAppSoundMode('alpha', 'system');
    bridge().setMuted('alpha', false);
    expect(cb).not.toHaveBeenCalled();
    setAppSoundMode('alpha', 'muted');
    bridge().setMuted('alpha', true);
    bridge().setMuted('alpha', false);
    expect(cb.mock.calls).toEqual([[true], [false]]);
    stop();
    stop();
    bridge().setMuted('alpha', true);
    expect(cb).toHaveBeenCalledTimes(2);
  });

  it('an error in one callback does not stop the others', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    follow('alpha', () => {
      throw new Error('boom');
    });
    const second = follow('alpha');
    expect(() => bridge().setMuted('alpha', true)).not.toThrow();
    expect(second.mock.calls).toEqual([[true]]);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('never leaves a callback with an outdated value when another one changes it back', () => {
    const seen: boolean[] = [];
    follow('alpha', (muted) => {
      if (muted) bridge().setMuted('alpha', false);
    });
    let last = false;
    follow('alpha', (muted) => {
      seen.push(muted);
      last = muted;
    });
    bridge().setMuted('alpha', true);
    expect(bridge().isMuted('alpha')).toBe(false);
    expect(last).toBe(false);
    expect(seen.every((v, i) => v !== (seen[i - 1] ?? false))).toBe(true);
  });

  it('muting Gamma leaves every other app and the global mute alone', async () => {
    setAppSoundMode('beta', 'system');
    const globalMute = window.__WORKFORT_NOTIFICATIONS_MUTED__;
    const others = [follow('alpha'), follow('beta')];
    const own = follow('gamma');
    bridge().setMuted('gamma', true);
    expect(own.mock.calls).toEqual([[true]]);
    for (const cb of others) expect(cb).not.toHaveBeenCalled();
    expect([appSoundMode('alpha'), appSoundMode('beta')]).toEqual(['app', 'system']);
    expect([bridge().isMuted('alpha'), bridge().isMuted('beta')]).toEqual([false, false]);
    expect(isNotificationsSuppressed()).toBe(false);
    expect(window.__WORKFORT_NOTIFICATIONS_MUTED__).toBe(globalMute);
    expect(await playNotificationSound({ service: 'gamma' })).toBe('muted');
    expect(await playNotificationSound({ service: 'alpha' })).toBe('played');
    expect(started).toBe(1);
    bridge().setMuted('gamma', false);
    for (const cb of others) expect(cb).not.toHaveBeenCalled();
    expect([appSoundMode('alpha'), appSoundMode('beta')]).toEqual(['app', 'system']);
  });

  it('does not count the global mute', () => {
    registerSoundSources({ suppressed: () => true });
    expect(bridge().isMuted('alpha')).toBe(false);
  });

  it('keeps a setting saved before the catalog loads, under that name only', () => {
    listed = [];
    setAppSoundMode('gamma', 'system');
    bridge().setMuted('gamma', true);
    expect(stored()).toEqual({ gamma: 'muted' });
    listed = [{ name: 'gamma' }, { name: 'gamma-two' }];
    expect([bridge().isMuted('gamma'), bridge().isMuted('gamma-two')]).toEqual([true, false]);
    bridge().setMuted('gamma', false);
    expect(stored()).toEqual({ gamma: 'system' });
  });

  it('ignores invalid arguments', () => {
    const b = bridge() as unknown as Record<string, (...args: unknown[]) => unknown>;
    expect(b.isMuted(undefined)).toBe(false);
    b.setMuted('', true);
    b.setMuted('alpha', 'yes');
    expect(appSoundMode('alpha')).toBe('app');
    expect(b.onMutedChange('alpha', null)).toBeTypeOf('function');
  });
});

describe('critical urgency', () => {
  it('falls back critical -> urgent -> default -> system', () => {
    const all = { critical: '/ui/c.wav', urgent: '/ui/u.wav', default: '/ui/d.wav', mention: '/ui/m.wav' };
    const { critical: _c, ...noCritical } = all;
    expect(resolveSoundKey(undefined, 'critical', all)).toBe('critical');
    expect(resolveSoundKey('mention', 'critical', all)).toBe('mention');
    expect(resolveSoundKey('critical', 'critical', noCritical)).toBe('urgent');
    expect(resolveSoundKey(undefined, 'critical', { default: '/ui/d.wav' })).toBe('default');
    expect(resolveSoundKey(undefined, 'critical', {})).toBeNull();
    expect(resolveSoundKey(undefined, 'active', all)).toBe('urgent');
  });
});

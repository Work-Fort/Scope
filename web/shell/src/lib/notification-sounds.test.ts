import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
      { name: 'flow', ui_hash: 'h1', notification_sounds: { default: '/ui/sounds/d.wav', urgent: '/ui/sounds/u.wav' } },
      { name: 'hive' },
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
    localStorage.clear();
    setAppSoundMode('flow', 'app');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const play = (req: Parameters<typeof playNotificationSound>[0]) => playNotificationSound(req, () => now);

  it('plays the urgency sound from /forts/<fort>/api/<service>/ui/...', async () => {
    expect(await play({ service: 'flow', urgency: 'active' })).toBe('played');
    expect(fetchMock.mock.calls[0][0]).toBe('/forts/home/api/flow/ui/sounds/u.wav');
    expect(started).toBe(1);
  });

  it('falls back to the system sound without a declared or valid sound', async () => {
    expect(await play({ service: 'hive' })).toBe('system');
    fetchMock.mockImplementation(async () => new Response(makeWav({ channels: 2 })));
    expect(await play({ service: 'flow' })).toBe('system');
    fetchMock.mockImplementation(async () => new Response('', { status: 404 }));
    now += 5000;
    expect(await play({ service: 'flow' })).toBe('system');
    fetchMock.mockImplementation(async () => new Response(makeWav(), { headers: { 'content-length': String(MAX_WAV_BYTES + 1) } }));
    now += 5000;
    expect(await play({ service: 'flow' })).toBe('system');
    expect(started).toBe(0);
  });

  it('honours mute / quiet hours and the per-app mode', async () => {
    suppressed = true;
    expect(await play({ service: 'flow' })).toBe('suppressed');
    suppressed = false;
    setAppSoundMode('flow', 'muted');
    expect(appSoundMode('flow')).toBe('muted');
    expect(await play({ service: 'flow' })).toBe('muted');
    setAppSoundMode('flow', 'system');
    expect(await play({ service: 'flow' })).toBe('system');
    expect(JSON.parse(localStorage.getItem('wf-notification-sounds')!)).toEqual({ flow: 'system' });
    // A preview ignores all of them.
    suppressed = true;
    expect(await play({ service: 'flow', preview: true })).toBe('played');
    expect(started).toBe(1);
  });

  it('chimes once per app within the cooldown (no double chimes)', async () => {
    expect(await play({ service: 'flow' })).toBe('played');
    now += 500;
    expect(await play({ service: 'flow' })).toBe('muted');
    now += 2000;
    expect(await play({ service: 'flow' })).toBe('played');
    expect(started).toBe(2);
  });

  it('caches by UI build and refetches when ui_hash changes', async () => {
    await loadSound('flow', 'default');
    await loadSound('flow', 'default');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    svcs[0] = { ...svcs[0], ui_hash: 'h2' };
    await loadSound('flow', 'default');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports the system sound when audio cannot start (autoplay blocked)', async () => {
    class Blocked {
      state = 'suspended';
      resume = async () => {};
    }
    (window as unknown as { AudioContext: unknown }).AudioContext = Blocked;
    resetAudioContext();
    expect(await play({ service: 'flow' })).toBe('system');
    // The failed attempt does not start a cooldown.
    (window as unknown as { AudioContext: unknown }).AudioContext = undefined;
    resetAudioContext();
    expect(await play({ service: 'flow' })).toBe('system');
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
    expect(await bridge.play('flow', 'urgent')).toBe(true);
    expect(await bridge.play('flow', 'urgent')).toBe(true); // cooldown: still handled, silent
    expect(started).toBe(1);
    expect(await bridge.play('hive')).toBe(false);
  });
});

describe('chat aliases and expectations', () => {
  beforeEach(() => {
    localStorage.clear();
    for (const name of ['sharkfin', 'chat', 'hive']) setAppSoundMode(name, 'app');
    clearSoundCache();
    resetSoundCooldowns();
    registerSoundSources({
      fort: () => 'home',
      services: () => [{ name: 'chat', notification_sounds: { default: '/ui/d.wav' } }, { name: 'hive' }],
      suppressed: () => false,
    });
    window.fetch = vi.fn(async () => new Response(makeWav())) as unknown as typeof fetch;
  });

  it('resolves sharkfin deliveries against a catalog entry named chat', async () => {
    expect(await loadSound('sharkfin', 'default')).not.toBeNull();
    expect((window.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe('/forts/home/api/chat/ui/d.wav');
  });

  it('predicts whether Scope takes care of the sound', () => {
    expect(expectsScopeSound({ service: 'sharkfin' })).toBe(true);
    expect(expectsScopeSound({ service: 'hive' })).toBe(false);
    setAppSoundMode('hive', 'muted');
    expect(expectsScopeSound({ service: 'hive' })).toBe(true);
    setAppSoundMode('sharkfin', 'system');
    expect(expectsScopeSound({ service: 'sharkfin' })).toBe(false);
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

    it('applies a mode set on the chat catalog entry to sharkfin deliveries', async () => {
      setAppSoundMode('chat', 'muted');
      expect(expectsScopeSound({ service: 'sharkfin' })).toBe(true);
      expect(await playNotificationSound({ service: 'sharkfin' })).toBe('muted');
      setAppSoundMode('chat', 'system');
      expect(expectsScopeSound({ service: 'sharkfin' })).toBe(false);
      expect(await playNotificationSound({ service: 'sharkfin' })).toBe('system');
      setAppSoundMode('chat', 'app');
      expect(await playNotificationSound({ service: 'sharkfin' })).toBe('played');
      expect(started).toBe(1);
    });

    it('shares one cooldown between sharkfin and chat', async () => {
      let now = 50_000;
      expect(await playNotificationSound({ service: 'sharkfin' }, () => now)).toBe('played');
      now += 200;
      expect(await playNotificationSound({ service: 'chat' }, () => now)).toBe('muted');
      now += 5000;
      expect(await playNotificationSound({ service: 'chat' }, () => now)).toBe('played');
      now += 200;
      expect(await playNotificationSound({ service: 'sharkfin' }, () => now)).toBe('muted');
      expect(started).toBe(2);
    });
  });
});

describe('per-app mute bridge', () => {
  let listed: SoundService[];
  let started: number;
  const stops: Array<() => void> = [];
  const bridge = () => window.__WORKFORT_SOUNDS__!;
  const stored = () => JSON.parse(localStorage.getItem('wf-notification-sounds') ?? '{}') as unknown;
  const follow = (service: string, cb: (muted: boolean) => void = () => {}) => {
    const spy = vi.fn(cb);
    stops.push(bridge().onMutedChange(service, spy));
    return spy;
  };

  beforeEach(() => {
    installSoundBridge();
    listed = [];
    registerSoundSources({ fort: () => 'home', services: () => listed, suppressed: () => false });
    for (const name of ['sharkfin', 'chat', 'flow', 'hive']) setAppSoundMode(name, 'app');
    localStorage.clear();
    listed = [
      { name: 'sharkfin', notification_sounds: { default: '/ui/d.wav' } },
      { name: 'flow', notification_sounds: { default: '/ui/d.wav' } },
      { name: 'hive' },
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
    expect(bridge().isMuted('flow')).toBe(false);
    bridge().setMuted('flow', true);
    expect(bridge().isMuted('flow')).toBe(true);
    expect(appSoundMode('flow')).toBe('muted');
    expect(stored()).toEqual({ flow: 'muted' });
    expect(await bridge().play('flow')).toBe(true); // handled: deliberately silent
    expect(started).toBe(0);
    bridge().setMuted('flow', false);
    expect(await bridge().play('flow')).toBe(true);
    expect(started).toBe(1);
  });

  it('does not start a sound that was muted while it loaded', async () => {
    const playing = playNotificationSound({ service: 'flow' });
    bridge().setMuted('flow', true);
    expect(await playing).toBe('muted');
    expect(started).toBe(0);
  });

  it.each(['app', 'system'] as const)('unmuting restores %s, however it was muted', (mode) => {
    setAppSoundMode('flow', mode);
    bridge().setMuted('flow', true);
    bridge().setMuted('flow', true); // a repeat must not forget the mode
    bridge().setMuted('flow', false);
    expect(appSoundMode('flow')).toBe(mode);
    setAppSoundMode('flow', 'muted'); // Settings
    setAppSoundMode('flow', 'muted');
    bridge().setMuted('flow', false);
    expect(appSoundMode('flow')).toBe(mode);
  });

  it('forgets the earlier mode once Settings picks another', () => {
    setAppSoundMode('flow', 'system');
    bridge().setMuted('flow', true);
    setAppSoundMode('flow', 'app');
    bridge().setMuted('flow', true);
    bridge().setMuted('flow', false);
    expect(appSoundMode('flow')).toBe('app');
  });

  it('restores the earlier mode after a reload', async () => {
    setAppSoundMode('flow', 'system');
    bridge().setMuted('flow', true);
    bridge().setMuted('hive', true);
    vi.resetModules();
    const reloaded = await import('./notification-sounds');
    expect(reloaded.isAppMuted('flow')).toBe(true);
    reloaded.setAppMuted('flow', false);
    reloaded.setAppMuted('hive', false);
    expect(reloaded.appSoundMode('flow')).toBe('system');
    expect(reloaded.appSoundMode('hive')).toBe('app');
  });

  it('calls back only on a change, from Settings or setMuted, until unsubscribed', () => {
    const cb = vi.fn();
    const stop = bridge().onMutedChange('flow', cb);
    expect(cb).not.toHaveBeenCalled();
    setAppSoundMode('flow', 'system');
    bridge().setMuted('flow', false);
    expect(cb).not.toHaveBeenCalled();
    setAppSoundMode('flow', 'muted');
    bridge().setMuted('flow', true);
    bridge().setMuted('flow', false);
    expect(cb.mock.calls).toEqual([[true], [false]]);
    stop();
    stop();
    bridge().setMuted('flow', true);
    expect(cb).toHaveBeenCalledTimes(2);
  });

  it('an error in one callback does not stop the others', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    follow('flow', () => {
      throw new Error('boom');
    });
    const second = follow('flow');
    expect(() => bridge().setMuted('flow', true)).not.toThrow();
    expect(second.mock.calls).toEqual([[true]]);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('never leaves a callback with an outdated value when another one changes it back', () => {
    const seen: boolean[] = [];
    follow('flow', (muted) => {
      if (muted) bridge().setMuted('flow', false);
    });
    let last = false;
    follow('flow', (muted) => {
      seen.push(muted);
      last = muted;
    });
    bridge().setMuted('flow', true);
    expect(bridge().isMuted('flow')).toBe(false);
    expect(last).toBe(false);
    expect(seen.every((v, i) => v !== (seen[i - 1] ?? false))).toBe(true);
  });

  it('muting Sharkfin leaves every other app and the global mute alone', async () => {
    setAppSoundMode('hive', 'system');
    const globalMute = window.__WORKFORT_NOTIFICATIONS_MUTED__;
    const others = [follow('flow'), follow('hive')];
    const own = follow('sharkfin');
    bridge().setMuted('sharkfin', true);
    expect(own.mock.calls).toEqual([[true]]);
    for (const cb of others) expect(cb).not.toHaveBeenCalled();
    expect([appSoundMode('flow'), appSoundMode('hive')]).toEqual(['app', 'system']);
    expect([bridge().isMuted('flow'), bridge().isMuted('hive')]).toEqual([false, false]);
    expect(isNotificationsSuppressed()).toBe(false);
    expect(window.__WORKFORT_NOTIFICATIONS_MUTED__).toBe(globalMute);
    expect(await playNotificationSound({ service: 'sharkfin' })).toBe('muted');
    expect(await playNotificationSound({ service: 'flow' })).toBe('played');
    expect(started).toBe(1);
    bridge().setMuted('sharkfin', false);
    for (const cb of others) expect(cb).not.toHaveBeenCalled();
    expect([appSoundMode('flow'), appSoundMode('hive')]).toEqual(['app', 'system']);
  });

  it('does not count the global mute', () => {
    registerSoundSources({ suppressed: () => true });
    expect(bridge().isMuted('flow')).toBe(false);
  });

  it.each([
    ['sharkfin', 'chat'],
    ['chat', 'sharkfin'],
  ])('shares one setting when the catalog lists %s', (name, other) => {
    listed = [{ name }];
    const cb = follow(other);
    bridge().setMuted(other, true);
    expect(stored()).toEqual({ [name]: 'muted' });
    expect([bridge().isMuted(name), bridge().isMuted(other)]).toEqual([true, true]);
    setAppSoundMode(name, 'system');
    expect(cb.mock.calls).toEqual([[true], [false]]);
    expect(appSoundMode(other)).toBe('system');
  });

  it('honours, then replaces, a value saved under the other name', () => {
    listed = []; // before the catalog loads
    setAppSoundMode('sharkfin', 'system');
    bridge().setMuted('sharkfin', true);
    expect(stored()).toEqual({ sharkfin: 'muted' });
    listed = [{ name: 'chat' }];
    expect(appSoundMode('chat')).toBe('muted');
    bridge().setMuted('chat', false);
    expect(stored()).toEqual({ chat: 'system' });
    setAppSoundMode('chat', 'app');
    expect(stored()).toEqual({});
    expect(appSoundMode('sharkfin')).toBe('app');
  });

  it('ignores invalid arguments', () => {
    const b = bridge() as unknown as Record<string, (...args: unknown[]) => unknown>;
    expect(b.isMuted(undefined)).toBe(false);
    b.setMuted('', true);
    b.setMuted('flow', 'yes');
    expect(appSoundMode('flow')).toBe('app');
    expect(b.onMutedChange('flow', null)).toBeTypeOf('function');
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

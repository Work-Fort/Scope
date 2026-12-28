// SPDX-License-Identifier: Apache-2.0
// @ts-expect-error The shell has no types for Node.
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  clearSoundCache,
  registerSoundSources,
  resetAudioContext,
  resetSoundCooldowns,
  setAppSoundMode,
  type SoundService,
} from '../lib/notification-sounds';
import { makeWav } from '../lib/wav.fixture';
import { isUrgencySuppressed, setNotificationsMuted, setQuietHours } from './notifications';
import { startSudoRequests } from './sudo-requests';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => null),
  listeners: new Map<string, (payload: unknown) => void>(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: tauri.invoke }));
vi.mock('../lib/mobile', async (original) => ({
  ...(await original<object>()),
  isTauriDesktop: () => true,
  isDesktopApp: () => true,
  listenTauri: async (event: string, handler: (payload: unknown) => void) => {
    tauri.listeners.set(event, handler);
    return () => {};
  },
}));

const TONE = 'public/sounds/tone.wav';
let services: SoundService[];
let started: number;
let audio: string;
let last = 0;

beforeEach(() => {
  services = [];
  started = 0;
  audio = 'running';
  setNotificationsMuted(false);
  setQuietHours(false);
  setAppSoundMode('flow', 'app');
  clearSoundCache();
  resetSoundCooldowns();
  resetAudioContext();
  registerSoundSources({ fort: () => 'home', services: () => services, suppressed: isUrgencySuppressed });
  // The file that ships, so that it must pass the checks.
  window.fetch = vi.fn(async (url: string) =>
    new Response(url === '/sounds/tone.wav' ? new Uint8Array(readFileSync(TONE)) : makeWav()),
  ) as unknown as typeof fetch;
  (window as any).AudioContext = class {
    state = audio;
    destination = {};
    resume = async () => {};
    createBuffer = (_: number, frames: number) => ({ getChannelData: () => new Float32Array(frames) });
    createBufferSource = () => ({ connect: () => {}, start: () => (started += 1), buffer: null });
  };
  startSudoRequests();
});

afterEach(() => {
  (window as any).AudioContext = undefined;
  resetAudioContext();
});

/** A new request: whether its toast is to stay silent. */
async function arrives(): Promise<boolean> {
  const id = ++last;
  tauri.listeners.get('workfort://sudo-chime')!(id);
  return vi.waitFor(() => {
    const call = tauri.invoke.mock.calls.find(([c, a]) => c === 'sudo_approval_chimed' && (a as any).id === id);
    expect(call).toBeDefined();
    return (call![1] as { handled: boolean }).handled;
  });
}

const fetched = () => vi.mocked(window.fetch).mock.calls.map(([url]) => url);

it("plays WorkFort's own sound without a fort or a sound of Flow's", async () => {
  expect(await arrives()).toBe(true);
  expect(started).toBe(1);
  expect(fetched()).toEqual(['/sounds/tone.wav']);
});

it("plays Flow's sound for urgent notifications if it has one", async () => {
  services = [{ name: 'flow', notification_sounds: { default: '/ui/d.wav', urgent: '/ui/u.wav' } }];
  expect(await arrives()).toBe(true);
  expect(started).toBe(1);
  expect(fetched()).toEqual(['/forts/home/api/flow/ui/u.wav']);
});

it('makes one sound for several requests at once', async () => {
  expect(await Promise.all([arrives(), arrives(), arrives()])).toEqual([true, true, true]);
  expect(started).toBe(1);
});

it('is silent, toast included, while muted, in quiet hours, or with Flow muted', async () => {
  setNotificationsMuted(true);
  expect(await arrives()).toBe(true);
  setNotificationsMuted(false);

  const at = (hours: number) => new Date(Date.now() + hours * 3_600_000).toTimeString().slice(0, 5);
  setQuietHours(true, at(-2), at(2));
  expect(await arrives()).toBe(true);
  setQuietHours(false);

  setAppSoundMode('flow', 'muted');
  expect(await arrives()).toBe(true);
  expect(started).toBe(0);
});

it('leaves the sound to the toast if the user chose that, or audio is blocked', async () => {
  setAppSoundMode('flow', 'system');
  expect(await arrives()).toBe(false);
  setAppSoundMode('flow', 'app');
  audio = 'suspended';
  expect(await arrives()).toBe(false);
  expect(started).toBe(0);
});

it('changes of the open requests make no sound', async () => {
  for (const open of [1, 2, 1]) tauri.listeners.get('workfort://sudo-approvals')!({ open, notices: 0 });
  await Promise.resolve();
  expect(started).toBe(0);
});

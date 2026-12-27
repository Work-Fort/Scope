/**
 * Per-application notification sounds (v1).
 *
 * A service declares `notification_sounds` in its `/ui/health` manifest
 * (`workfort.common.v1.ServiceManifest.notification_sounds`, passed through
 * Pylon and the BFF as `ServiceEntry.notification_sounds`): a map of sound key
 * to a service-relative `/ui/...` path of a 16-bit PCM mono `.wav`. A
 * notification may name a key in `workfort.common.v1.Notification.sound`.
 *
 * Scope plays the sound centrally, so foreground and background deliveries
 * honour per-app overrides, mute / quiet hours and a per-app cooldown, and
 * micro-UIs get the same behaviour through the frozen
 * `window.__WORKFORT_SOUNDS__` bridge (see docs/frontend/service-contract.md).
 *
 * Everything a service sends is untrusted: keys, paths and the audio itself
 * are validated here (defense in depth after Pylon and scope-core), and any
 * failure falls back to the system default sound.
 *
 * Fallback chain: explicit `sound` -> urgency (`critical` -> `"critical"` ->
 * `"urgent"`, `active` -> `"urgent"`) -> `"default"` -> system default.
 * A notification of Scope itself has a sound of Scope's before the last step
 * (`SoundRequest.builtin`).
 */
import { untrack } from 'solid-js';
import { createSyncSignal } from './sync-signal';
import { byteLength, joinUnder } from './command-manifests';
import { toUrgency, type Urgency } from './urgency';

/** Most sound keys one service may declare; a larger map is dropped whole. */
export const MAX_SOUNDS = 8;
/** Longest sound asset path, in bytes. */
export const MAX_SOUND_PATH_BYTES = 256;
/** Largest `.wav` accepted, in bytes. */
export const MAX_WAV_BYTES = 256 * 1024;
/** Longest sound accepted, in milliseconds. */
export const MAX_WAV_DURATION_MS = 3000;
/** Minimum gap between two sounds of the same app (dedupes host + micro-UI chimes). */
export const SOUND_COOLDOWN_MS = 1500;
/** Give up fetching a sound after this long. */
const FETCH_TIMEOUT_MS = 10_000;

export const SOUND_KEY_RE = /^[a-z0-9_-]{1,32}$/;

// eslint-disable-next-line no-control-regex
const FORBIDDEN_PATH_CHARS = /[\s\u0000-\u001f\u007f\\?#%]/;

/** Whether `key` is a valid sound key (`^[a-z0-9_-]{1,32}$`). */
export function isValidSoundKey(key: unknown): key is string {
  return typeof key === 'string' && SOUND_KEY_RE.test(key);
}

/**
 * Whether `path` is a safe service-relative `/ui/...` asset path: at most 256
 * bytes, no scheme or host, `//`, `.` / `..` segments, `\`, query, fragment,
 * whitespace, control characters, percent-encoding or trailing `/`.
 */
export function isValidSoundPath(path: unknown): path is string {
  if (typeof path !== 'string') return false;
  if (byteLength(path) > MAX_SOUND_PATH_BYTES) return false;
  if (!path.startsWith('/ui/') || path.endsWith('/')) return false;
  if (FORBIDDEN_PATH_CHARS.test(path)) return false;
  return path
    .split('/')
    .slice(1)
    .every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/** Keeps the valid entries of an untrusted sound map; `{}` for anything else or more than 8 keys. */
export function sanitizeNotificationSounds(raw: unknown): Record<string, string> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_SOUNDS) return {};
  const out: Record<string, string> = {};
  for (const [key, path] of entries) {
    if (isValidSoundKey(key) && isValidSoundPath(path)) out[key] = path;
  }
  return out;
}

/** The sound keys each urgency tries, in order. */
const TIER_KEYS: Record<Urgency, readonly string[]> = {
  critical: ['critical', 'urgent', 'default'],
  active: ['urgent', 'default'],
  passive: ['default'],
};

/**
 * The sound key to play for a notification, following the fallback chain, or
 * null for the system default.
 */
export function resolveSoundKey(
  explicit: string | undefined | null,
  urgency: Urgency | string | undefined,
  sounds: Record<string, string>,
): string | null {
  const has = (k: string | undefined | null): k is string =>
    typeof k === 'string' && isValidSoundKey(k) && Object.prototype.hasOwnProperty.call(sounds, k);
  if (has(explicit)) return explicit;
  return TIER_KEYS[toUrgency(urgency)].find(has) ?? null;
}

export interface WavInfo {
  sampleRate: number;
  /** Byte offset of the PCM samples. */
  dataOffset: number;
  /** Length of the PCM samples, in bytes. */
  dataLength: number;
  durationMs: number;
}

function fourcc(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

/**
 * Validates a RIFF/WAVE file against the v1 audio contract (16-bit PCM mono,
 * <= 256 KiB, <= 3 s) by reading its header only. Null when it does not
 * conform.
 */
export function validateWav(buffer: ArrayBuffer): WavInfo | null {
  const size = buffer.byteLength;
  if (size < 44 || size > MAX_WAV_BYTES) return null;
  const view = new DataView(buffer);
  if (fourcc(view, 0) !== 'RIFF' || fourcc(view, 8) !== 'WAVE') return null;
  const riffEnd = view.getUint32(4, true) + 8;
  if (riffEnd < 12 || riffEnd > size) return null;

  let fmt: { sampleRate: number; byteRate: number } | null = null;
  let offset = 12;
  while (offset + 8 <= riffEnd) {
    const id = fourcc(view, offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (body + chunkSize > riffEnd) return null;
    if (id === 'fmt ') {
      if (fmt || chunkSize < 16) return null;
      const format = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true);
      const sampleRate = view.getUint32(body + 4, true);
      const byteRate = view.getUint32(body + 8, true);
      const blockAlign = view.getUint16(body + 12, true);
      const bits = view.getUint16(body + 14, true);
      if (format !== 1 || channels !== 1 || bits !== 16 || blockAlign !== 2) return null;
      if (sampleRate < 8000 || sampleRate > 96_000 || byteRate !== sampleRate * 2) return null;
      fmt = { sampleRate, byteRate };
    } else if (id === 'data') {
      if (!fmt || chunkSize === 0 || chunkSize % 2 !== 0) return null;
      const durationMs = (chunkSize / fmt.byteRate) * 1000;
      if (durationMs > MAX_WAV_DURATION_MS) return null;
      return { sampleRate: fmt.sampleRate, dataOffset: body, dataLength: chunkSize, durationMs };
    }
    offset = body + chunkSize + (chunkSize % 2);
  }
  return null;
}

// --- Per-app preference -----------------------------------------------------

/** `app`: the app's own sound; `system`: the system default; `muted`: no sound. */
export type AppSoundMode = 'app' | 'system' | 'muted';
export const APP_SOUND_MODES: readonly AppSoundMode[] = ['app', 'system', 'muted'];

const MODES_STORAGE_KEY = 'wf-notification-sounds';
/** The mode each muted app returns to when unmuted; absent means `app`. */
const UNMUTED_STORAGE_KEY = 'wf-notification-sounds-unmuted';

type ModeMap = Record<string, AppSoundMode>;

function isMode(v: unknown): v is AppSoundMode {
  return v === 'app' || v === 'system' || v === 'muted';
}

function loadModes(key: string): ModeMap {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? '{}') as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: ModeMap = {};
    for (const [k, v] of Object.entries(raw)) if (isMode(v) && v !== 'app') out[k] = v;
    return out;
  } catch {
    return {};
  }
}

function saveModes(key: string, value: ModeMap): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage quota errors.
  }
}

const [modes, setModes] = createSyncSignal<ModeMap>(loadModes(MODES_STORAGE_KEY));
let unmutedModes = loadModes(UNMUTED_STORAGE_KEY);

interface MutedSubscriber {
  service: string;
  cb: (muted: boolean) => void;
  /** The value `cb` last knew. */
  last: boolean;
}

const modeListeners = new Set<(service: string, mode: AppSoundMode) => void>();
const mutedSubscribers = new Set<MutedSubscriber>();
let notifyingModes = false;

/**
 * The names `service`'s setting may be stored under, preferred first: its
 * catalog name, then the chat app's other name (saved before the catalog
 * loaded, or in a fort that lists it differently).
 */
function settingNames(service: string): string[] {
  const name = canonicalService(service);
  if (!CHAT_NAMES.includes(name)) return [name];
  const listed = sources.services();
  return [name, ...CHAT_NAMES.filter((n) => n !== name && !listed.some((s) => s.name === n))];
}

function readMode(all: ModeMap, service: string): AppSoundMode {
  return settingNames(service).map((n) => all[n]).find(isMode) ?? 'app';
}

/** `all` with `service` set to `mode` under its catalog name only (`app` is the default, so not stored). */
function withMode(all: ModeMap, service: string, mode: AppSoundMode): ModeMap {
  const names = settingNames(service);
  const next = { ...all };
  for (const n of names) delete next[n];
  if (mode !== 'app') next[names[0]] = mode;
  return next;
}

/** The sound mode of `service` (default `app`); `sharkfin` and `chat` share one. */
export function appSoundMode(service: string): AppSoundMode {
  return readMode(modes(), service);
}

/** Sets and persists the sound mode of `service`, remembering the mode a mute replaces. */
export function setAppSoundMode(service: string, mode: AppSoundMode): void {
  if (!isMode(mode)) return;
  const before = appSoundMode(service);
  const outermost = !notifyingModes;
  if (outermost) for (const sub of mutedSubscribers) sub.last = isAppMuted(sub.service);

  if (mode !== 'muted' || before !== 'muted') {
    unmutedModes = withMode(unmutedModes, service, mode === 'muted' ? before : 'app');
    saveModes(UNMUTED_STORAGE_KEY, unmutedModes);
  }
  const next = withMode(modes(), service, mode);
  setModes(next);
  saveModes(MODES_STORAGE_KEY, next);

  notifyingModes = true;
  try {
    const name = canonicalService(service);
    for (const cb of [...modeListeners]) callSafely(() => cb(name, mode));
    for (const sub of [...mutedSubscribers]) {
      // Read now, not before the loop: an earlier callback may have changed it again.
      const muted = isAppMuted(sub.service);
      if (muted === sub.last || !mutedSubscribers.has(sub)) continue;
      sub.last = muted;
      callSafely(() => sub.cb(muted));
    }
  } finally {
    if (outermost) notifyingModes = false;
  }
}

/** Runs a listener; an error it throws is logged and does not reach the others. */
function callSafely(fn: () => void): void {
  try {
    fn();
  } catch (err) {
    console.error('[sounds] listener failed', err);
  }
}

/** Registers a listener for per-app mode changes, by catalog name (Android channel sync). */
export function onAppSoundModeChange(cb: (service: string, mode: AppSoundMode) => void): () => void {
  modeListeners.add(cb);
  return () => modeListeners.delete(cb);
}

/** Whether `service` itself is muted; the global mute and quiet hours do not count. */
export function isAppMuted(service: string): boolean {
  return appSoundMode(service) === 'muted';
}

/** Mutes `service`, or restores the mode it had before the mute. */
export function setAppMuted(service: string, muted: boolean): void {
  if (muted === isAppMuted(service)) return;
  setAppSoundMode(service, muted ? 'muted' : readMode(unmutedModes, service));
}

/** Calls `cb` whenever `service` becomes muted or unmuted; returns an unsubscribe function. */
export function onAppMutedChange(service: string, cb: (muted: boolean) => void): () => void {
  const sub: MutedSubscriber = { service, cb, last: isAppMuted(service) };
  mutedSubscribers.add(sub);
  return () => {
    mutedSubscribers.delete(sub);
  };
}

// --- Sources: the current fort and its services -------------------------------

export interface SoundService {
  name: string;
  notification_sounds?: Record<string, string>;
  ui_hash?: string;
  version?: string;
}

interface SoundSources {
  fort: () => string;
  services: () => readonly SoundService[];
  /** Whether a notification of this urgency must stay silent now. */
  suppressed: (urgency?: string) => boolean;
}

let sources: SoundSources = { fort: () => '', services: () => [], suppressed: () => false };

/** Wires the engine to the shell stores (done by `stores/services.ts`). */
export function registerSoundSources(next: Partial<SoundSources>): void {
  sources = { ...sources, ...next };
}

/** Names the chat app (Sharkfin) may be delivered or listed under. */
const CHAT_NAMES = ['sharkfin', 'chat'];

/**
 * The catalog entry of `service`. Chat notifications are tagged `sharkfin`
 * while a fort may list the app as `chat` (and vice versa).
 */
function findService(service: string): SoundService | undefined {
  const list = sources.services();
  const exact = list.find((s) => s.name === service);
  if (exact || !CHAT_NAMES.includes(service)) return exact;
  return list.find((s) => CHAT_NAMES.includes(s.name));
}

/**
 * The catalog name of `service` (so `sharkfin` and `chat` share one setting
 * and one cooldown), or `service` itself when the catalog does not list it.
 */
export function canonicalService(service: string): string {
  return findService(service)?.name ?? service;
}

/** The validated sound map of `service` in the current fort. */
export function soundsFor(service: string): Record<string, string> {
  return sanitizeNotificationSounds(findService(service)?.notification_sounds);
}

// --- Fetch + cache ----------------------------------------------------------------

export interface LoadedSound {
  bytes: ArrayBuffer;
  info: WavInfo;
}

const cache = new Map<string, Promise<LoadedSound | null>>();

/** Cache key: one entry per fort, service, path and UI build (`ui_hash`, else `version`). */
function cacheKey(fort: string, svc: SoundService, path: string): string {
  const stamp = svc.ui_hash?.trim() || svc.version?.trim() || '';
  return `${fort}\u0000${svc.name}\u0000${stamp}\u0000${path}`;
}

async function readLimited(res: Response): Promise<ArrayBuffer | null> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_WAV_BYTES) return null;
  const bytes = await res.arrayBuffer();
  return bytes.byteLength > MAX_WAV_BYTES ? null : bytes;
}

function fetchSound(fort: string, service: string, path: string): Promise<LoadedSound | null> {
  const enc = encodeURIComponent;
  const url = joinUnder(`/forts/${enc(fort)}/api/${enc(service)}`, path);
  return url ? fetchWav(url) : Promise.resolve(null);
}

async function fetchWav(url: string): Promise<LoadedSound | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await window.fetch(url, { signal: controller.signal, credentials: 'same-origin' });
    if (!res.ok) return null;
    const bytes = await readLimited(res);
    if (!bytes) return null;
    const info = validateWav(bytes);
    return info ? { bytes, info } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetches and validates one declared sound, cached by UI build. Null when the
 * service, key or file is not valid (the caller then uses the system sound).
 */
export function loadSound(service: string, key: string): Promise<LoadedSound | null> {
  const fort = sources.fort();
  const svc = findService(service);
  const path = soundsFor(service)[key];
  if (!fort || !svc || !path) return Promise.resolve(null);
  return cached(cacheKey(fort, svc, path), () => fetchSound(fort, svc.name, path));
}

function cached(k: string, load: () => Promise<LoadedSound | null>): Promise<LoadedSound | null> {
  let hit = cache.get(k);
  if (!hit) {
    hit = load().then((sound) => {
      // Do not pin failures: a later notification retries.
      if (!sound) cache.delete(k);
      return sound;
    });
    cache.set(k, hit);
  }
  return hit;
}

/** Drops every cached sound (tests, fort switch). */
export function clearSoundCache(): void {
  cache.clear();
}

// --- Playback ---------------------------------------------------------------------

let audioContext: AudioContext | null = null;

/** Forgets the audio context (tests). */
export function resetAudioContext(): void {
  audioContext = null;
}

function context(): AudioContext | null {
  if (audioContext) return audioContext;
  const Ctor =
    typeof window !== 'undefined'
      ? (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined;
  if (!Ctor) return null;
  try {
    audioContext = new Ctor();
  } catch {
    audioContext = null;
  }
  return audioContext;
}

/** Converts validated 16-bit PCM mono samples to an `AudioBuffer` (no decoder needed). */
export function toAudioBuffer(ctx: BaseAudioContext, sound: LoadedSound): AudioBuffer {
  const { info } = sound;
  const frames = info.dataLength / 2;
  const view = new DataView(sound.bytes, info.dataOffset, info.dataLength);
  const buffer = ctx.createBuffer(1, frames, info.sampleRate);
  const out = buffer.getChannelData(0);
  for (let i = 0; i < frames; i += 1) out[i] = view.getInt16(i * 2, true) / 32768;
  return buffer;
}

async function playBuffer(sound: LoadedSound): Promise<boolean> {
  const ctx = context();
  if (!ctx) return false;
  try {
    if (ctx.state !== 'running') await ctx.resume();
    if (ctx.state !== 'running') return false;
    const source = ctx.createBufferSource();
    source.buffer = toAudioBuffer(ctx, sound);
    source.connect(ctx.destination);
    source.start();
    return true;
  } catch {
    return false;
  }
}

let unlockInstalled = false;

/** Resumes the audio context on the first user gesture (autoplay policies). */
function installAudioUnlock(): void {
  if (unlockInstalled || typeof window === 'undefined') return;
  unlockInstalled = true;
  const unlock = () => {
    const ctx = context();
    if (ctx && ctx.state !== 'running') void ctx.resume().catch(() => {});
    window.removeEventListener('pointerdown', unlock, true);
    window.removeEventListener('keydown', unlock, true);
  };
  window.addEventListener('pointerdown', unlock, true);
  window.addEventListener('keydown', unlock, true);
}

/**
 * What happened to a notification's sound:
 * - `played`: Scope played the app's sound;
 * - `muted`: the app is muted in Scope, or the same app chimed moments ago;
 * - `suppressed`: notifications are muted or in quiet hours;
 * - `system`: no app sound applies (or it failed): use the system default.
 */
export type SoundOutcome = 'played' | 'muted' | 'suppressed' | 'system';

/** Whether Scope took care of the sound, so a native toast should stay silent. */
export function handledByScope(outcome: SoundOutcome): boolean {
  return outcome !== 'system';
}

const lastPlayed = new Map<string, number>();

/** Resets cooldown state (tests). */
export function resetSoundCooldowns(): void {
  lastPlayed.clear();
}

export interface SoundRequest {
  service: string;
  /** Explicit sound key from the notification, if any. */
  sound?: string | null;
  urgency?: Urgency | string;
  /** A sound of Scope's own (`public/sounds`), for when the app has none or it can't be loaded. */
  builtin?: string;
  /** Skip the mute / quiet hours / cooldown checks (Settings preview). */
  preview?: boolean;
}

/** Whether Scope would play (or deliberately silence) this notification's sound, without playing it. */
export function expectsScopeSound(req: SoundRequest): boolean {
  if (sources.suppressed(req.urgency)) return true;
  const mode = appSoundMode(req.service);
  if (mode === 'muted') return true;
  if (mode === 'system') return false;
  return Boolean(req.builtin) || resolveSoundKey(req.sound, req.urgency, soundsFor(req.service)) !== null;
}

/** Plays the sound a notification asks for, following the fallback chain and every user preference. */
export async function playNotificationSound(req: SoundRequest, now: () => number = Date.now): Promise<SoundOutcome> {
  if (typeof req?.service !== 'string' || !req.service) return 'system';
  if (!req.preview && sources.suppressed(req.urgency)) return 'suppressed';
  const mode = appSoundMode(req.service);
  if (mode === 'muted' && !req.preview) return 'muted';
  if (mode === 'system' && !req.preview) return 'system';
  const key = resolveSoundKey(req.sound, req.urgency, soundsFor(req.service));
  if (!key && !req.builtin) return 'system';
  // A chat message moments ago must not swallow a critical alert.
  const cooldownKey = canonicalService(req.service) + (req.urgency === 'critical' ? '\u0000critical' : '');
  if (!req.preview) {
    const last = lastPlayed.get(cooldownKey);
    if (last !== undefined && now() - last < SOUND_COOLDOWN_MS) return 'muted';
    lastPlayed.set(cooldownKey, now());
  }
  const { builtin } = req;
  const sound =
    (key ? await loadSound(req.service, key) : null) ??
    (builtin ? await cached(builtin, () => fetchWav(builtin)) : null);
  if (!sound) {
    if (!req.preview) lastPlayed.delete(cooldownKey);
    return 'system';
  }
  // Muted while the sound was loading.
  if (!req.preview && isAppMuted(req.service)) return 'muted';
  if (await playBuffer(sound)) return 'played';
  if (!req.preview) lastPlayed.delete(cooldownKey);
  return 'system';
}

/** Longest a toast waits for the app's sound to start (first fetch of a sound). */
const TOAST_SOUND_WAIT_MS = 1500;

/**
 * Whether the toast of a notification should stay silent, given its sound that
 * is about to play. A slow first fetch must not hold the toast back: after the
 * wait, assume Scope plays the sound if one applies.
 */
export async function toastSilent(req: SoundRequest, handled: Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(expectsScopeSound(req)), TOAST_SOUND_WAIT_MS);
  });
  const silent = await Promise.race([handled, waited]);
  clearTimeout(timer);
  return silent;
}

/** Plays the sound of a notification. Resolves to whether Scope took care of it. */
export function soundHandled(req: SoundRequest): Promise<boolean> {
  return playNotificationSound(req).then(handledByScope, () => false);
}

// --- Host bridge ------------------------------------------------------------------

/** `window.__WORKFORT_SOUNDS__`: see docs/frontend/service-contract.md. */
export interface WorkfortSoundsBridge {
  /** Scope plays sounds for background notifications itself: micro-UIs must not chime for them. */
  readonly handlesBackground: true;
  /**
   * Plays `key` from `service`'s `notification_sounds` (falling back to its
   * `"default"`), honouring the user's per-app setting, mute / quiet hours
   * and the per-app cooldown. Resolves `true` when Scope took care of it
   * (played, or deliberately silent), `false` when the caller may fall back.
   */
  play(service: string, key?: string): Promise<boolean>;
  /** Whether the user muted `service` in Scope (not the global mute or quiet hours). */
  isMuted(service: string): boolean;
  /** Mutes `service`, or restores its earlier sound mode. Applies and persists at once, as Settings does. */
  setMuted(service: string, muted: boolean): void;
  /** Calls `cb` when `service`'s mute changes, from Settings or `setMuted`. Returns an unsubscribe function. */
  onMutedChange(service: string, cb: (muted: boolean) => void): () => void;
}

declare global {
  interface Window {
    __WORKFORT_SOUNDS__?: WorkfortSoundsBridge;
  }
}

function isServiceName(v: unknown): v is string {
  return typeof v === 'string' && v !== '';
}

let bridgeInstalled = false;

/** Publishes the frozen sound bridge. Call once at startup, before remotes mount. */
export function installSoundBridge(): void {
  if (bridgeInstalled || typeof window === 'undefined') return;
  bridgeInstalled = true;
  installAudioUnlock();
  const bridge: WorkfortSoundsBridge = Object.freeze({
    handlesBackground: true as const,
    play(service: string, key?: string): Promise<boolean> {
      const sound = typeof key === 'string' ? key : undefined;
      return playNotificationSound({ service: String(service ?? ''), sound }).then(
        (outcome) => handledByScope(outcome),
        () => false,
      );
    },
    isMuted(service: string): boolean {
      return isServiceName(service) && untrack(() => isAppMuted(service));
    },
    setMuted(service: string, muted: boolean): void {
      if (isServiceName(service) && typeof muted === 'boolean') untrack(() => setAppMuted(service, muted));
    },
    onMutedChange(service: string, cb: (muted: boolean) => void): () => void {
      if (!isServiceName(service) || typeof cb !== 'function') return () => {};
      return untrack(() => onAppMutedChange(service, cb));
    },
  });
  try {
    Object.defineProperty(window, '__WORKFORT_SOUNDS__', {
      value: bridge,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  } catch {
    // Already defined (e.g. a second shell instance in tests): keep it.
  }
}

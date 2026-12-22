/**
 * Android: hands each app's validated notification sounds to the native side,
 * which keeps per-app, content-hash-versioned `NotificationChannel`s
 * (`NotificationSounds.kt`), so background notifications posted by the
 * foreground service play the app's sound even while the WebView sleeps.
 *
 * Sounds are fetched and validated here (same cache and rules as Web and
 * Desktop), base64-encoded and re-validated natively. A service is only
 * re-sent when its sound set or UI build changes.
 */
import {
  appSoundMode,
  loadSound,
  onAppSoundModeChange,
  sanitizeNotificationSounds,
  type AppSoundMode,
  type SoundService,
} from './notification-sounds';

export interface AndroidSoundBridge {
  getNotificationSoundSource?(service: string): string;
  setNotificationSounds?(service: string, json: string): boolean;
  setNotificationSoundMode?(service: string, mode: string): void;
  retainNotificationSoundServices?(json: string): void;
}

function bridge(): AndroidSoundBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  const b = (window as unknown as { WorkFortAndroid?: AndroidSoundBridge }).WorkFortAndroid;
  return b?.setNotificationSounds ? b : undefined;
}

/** Stamp identifying one service's sound set: UI build plus the declared map. */
export function soundSource(svc: SoundService & { label?: string }): string {
  const sounds = sanitizeNotificationSounds(svc.notification_sounds);
  const keys = Object.keys(sounds).sort();
  const stamp = svc.ui_hash?.trim() || svc.version?.trim() || '';
  return `${stamp}|${keys.map((k) => `${k}=${sounds[k]}`).join(',')}`;
}

function toBase64(bytes: ArrayBuffer): string {
  const u8 = new Uint8Array(bytes);
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < u8.length; i += step) {
    bin += String.fromCharCode(...u8.subarray(i, i + step));
  }
  return btoa(bin);
}

let syncing: Promise<void> = Promise.resolve();

/** The mode last handed to Android per service, since this page loaded. */
const sentModes = new Map<string, AppSoundMode>();

function sendMode(b: AndroidSoundBridge, service: string, mode: AppSoundMode): void {
  sentModes.set(service, mode);
  b.setNotificationSoundMode?.(service, mode);
}

/**
 * Sends every changed service's sounds (and current mode) to Android, and
 * drops services that left the catalog. Calls are serialized.
 */
export function syncAndroidNotificationSounds(
  services: readonly (SoundService & { label?: string })[],
): Promise<void> {
  const b = bridge();
  if (!b) return Promise.resolve();
  syncing = syncing.then(() => syncNow(b, services)).catch(() => {});
  return syncing;
}

async function syncNow(b: AndroidSoundBridge, services: readonly (SoundService & { label?: string })[]): Promise<void> {
  // An empty catalog is a fort switch or a failed load, not "every app left".
  if (services.length === 0) return;
  const names = services.map((s) => s.name);
  b.retainNotificationSoundServices?.(JSON.stringify(names));
  for (const name of [...sentModes.keys()]) if (!names.includes(name)) sentModes.delete(name);
  for (const svc of services) {
    const declared = sanitizeNotificationSounds(svc.notification_sounds);
    const stored = b.getNotificationSoundSource?.(svc.name) ?? '';
    // Nothing declared, nothing stored, default mode: no channels to keep.
    if (Object.keys(declared).length === 0 && appSoundMode(svc.name) === 'app' && stored === '') continue;
    const source = soundSource(svc);
    if (stored === source) {
      // The mode may have been set under the chat app's other name, before the catalog loaded.
      const mode = appSoundMode(svc.name);
      if (sentModes.get(svc.name) !== mode) sendMode(b, svc.name, mode);
      continue;
    }
    const sounds: Record<string, string> = {};
    let complete = true;
    for (const key of Object.keys(declared)) {
      const loaded = await loadSound(svc.name, key);
      if (loaded) sounds[key] = toBase64(loaded.bytes);
      else complete = false;
    }
    // Read after the downloads: the user may have changed it meanwhile.
    const mode = appSoundMode(svc.name);
    sentModes.set(svc.name, mode);
    // An incomplete set is stored without its stamp, so the next sync retries it.
    b.setNotificationSounds?.(
      svc.name,
      JSON.stringify({ source: complete ? source : '', label: svc.label || svc.name, mode, sounds }),
    );
  }
}

let modeSyncInstalled = false;

/** Mirrors per-app mode changes (Settings, `setMuted`) to Android. */
export function installAndroidSoundModeSync(): void {
  if (modeSyncInstalled || !bridge()) return;
  modeSyncInstalled = true;
  onAppSoundModeChange((service, mode) => {
    const b = bridge();
    if (b) sendMode(b, service, mode);
  });
}

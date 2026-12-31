import { createSyncSignal } from '../lib/sync-signal';
import { setAndroidSystemBarTheme } from '../lib/mobile';
import { setFontScale } from './theme-knobs';
import { shellStorage } from '../lib/shell-storage';

export type Theme = 'dark' | 'light';
export type Handedness = 'left' | 'right';

const STORAGE_KEY = 'wf-theme';
const HANDEDNESS_KEY = 'wf-handedness';
const TEXT_SCALE_KEY = 'wf-text-scale';
const TOUCH_KEY = 'wf-touch';
export const MIN_TEXT_SCALE = 0.8;
export const MAX_TEXT_SCALE = 1.8;
export const TEXT_SCALE_STEP = 0.05;

function getInitialTheme(): Theme {
  if (typeof window === 'undefined') return 'dark';
  return (shellStorage.getItem(STORAGE_KEY) as Theme) ?? 'dark';
}

const [theme, setTheme] = createSyncSignal<Theme>(getInitialTheme());

export function applyTheme(next: Theme, persist = true): void {
  setTheme(next);
  document.documentElement.setAttribute('data-theme', next);
  if (persist) shellStorage.setItem(STORAGE_KEY, next);
  setAndroidSystemBarTheme(next === 'dark');
}

export { theme };

// --- Handedness preference ---

const [handedness, setHandedness] = createSyncSignal<Handedness>(
  (typeof window !== 'undefined'
    ? (shellStorage.getItem(HANDEDNESS_KEY) as Handedness)
    : null) || 'right',
);

export function applyHandedness(next: Handedness): void {
  setHandedness(next);
  shellStorage.setItem(HANDEDNESS_KEY, next);
}

export { handedness };

// --- Touch interface ---

/**
 * Where the main pointer is a finger (a phone, a tablet), Voidable draws the
 * touch sizes by itself, so the switch would change nothing.
 */
export const TOUCH_BY_DEFAULT_QUERY = '(pointer: coarse)';

const [touchInterface, setTouchInterface] = createSyncSignal<boolean>(
  shellStorage.onHost() && shellStorage.getItem(TOUCH_KEY) === 'on',
);

/**
 * Voidable reads the attribute on `<html>`, so every mounted app follows it at once.
 * Kept only in the settings of the app's host, never in the browser's storage: in a
 * browser the choice lasts until the page is loaded again.
 */
export function applyTouchInterface(on: boolean, persist = true): void {
  setTouchInterface(on);
  if (on) document.documentElement.setAttribute('data-void-touch', 'on');
  else document.documentElement.removeAttribute('data-void-touch');
  if (!persist || !shellStorage.onHost()) return;
  if (on) shellStorage.setItem(TOUCH_KEY, 'on');
  else shellStorage.removeItem(TOUCH_KEY);
}

export { touchInterface };

// --- Mobile sidebar toggle ---
const [sidebarOpen, setSidebarOpen] = createSyncSignal(false);
export function toggleSidebar(): void {
  setSidebarOpen((open) => !open);
}
export function closeSidebar(): void {
  setSidebarOpen(false);
}
export { sidebarOpen };

// --- Text size scaling ---

function clampTextScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Number(Math.min(MAX_TEXT_SCALE, Math.max(MIN_TEXT_SCALE, scale)).toFixed(2));
}

export function snapTextScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return clampTextScale(Math.round(scale / TEXT_SCALE_STEP) * TEXT_SCALE_STEP);
}

function getInitialTextScale(): number {
  if (typeof window === 'undefined') return 1;
  const raw = shellStorage.getItem(TEXT_SCALE_KEY);
  if (!raw) return 1;
  return clampTextScale(Number.parseFloat(raw));
}

const [textScale, setTextScale] = createSyncSignal<number>(getInitialTextScale());
const [textScaleHudVisible, setTextScaleHudVisible] = createSyncSignal(false);
let hudTimer: number | undefined;

export function showTextScaleHud(durationMs = 900): void {
  setTextScaleHudVisible(true);
  if (typeof window === 'undefined') return;
  if (hudTimer !== undefined) {
    window.clearTimeout(hudTimer);
  }
  hudTimer = window.setTimeout(() => {
    hudTimer = undefined;
    setTextScaleHudVisible(false);
  }, durationMs);
}

export function applyTextScale(next: number, persist = true, showHud = false): void {
  const clamped = clampTextScale(next);
  setTextScale(clamped);
  // Scales the theme's font size (Settings > Theme).
  setFontScale(clamped);
  if (persist && typeof window !== 'undefined') {
    if (clamped === 1) {
      shellStorage.removeItem(TEXT_SCALE_KEY);
    } else {
      shellStorage.setItem(TEXT_SCALE_KEY, clamped.toFixed(2));
    }
  }
  if (showHud) {
    showTextScaleHud();
  }
}

export { textScale, textScaleHudVisible };

// Apply saved theme, touch interface and text scale on load, before the shell renders.
applyTheme(getInitialTheme(), false);
applyTouchInterface(touchInterface(), false);
applyTextScale(getInitialTextScale(), false, false);

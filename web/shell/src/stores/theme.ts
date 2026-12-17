import { createSyncSignal } from '../lib/sync-signal';
import { setAndroidSystemBarTheme } from '../lib/mobile';
import { setFontScale } from './theme-knobs';

export type Theme = 'dark' | 'light';
export type Handedness = 'left' | 'right';

const STORAGE_KEY = 'wf-theme';
const HANDEDNESS_KEY = 'wf-handedness';
const TEXT_SCALE_KEY = 'wf-text-scale';
export const MIN_TEXT_SCALE = 0.8;
export const MAX_TEXT_SCALE = 1.8;
export const TEXT_SCALE_STEP = 0.05;

function getInitialTheme(): Theme {
  if (typeof window === 'undefined') return 'dark';
  return (localStorage.getItem(STORAGE_KEY) as Theme) ?? 'dark';
}

const [theme, setTheme] = createSyncSignal<Theme>(getInitialTheme());

export function applyTheme(next: Theme): void {
  setTheme(next);
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem(STORAGE_KEY, next);
  setAndroidSystemBarTheme(next === 'dark');
}

export { theme };

// --- Handedness preference ---

const [handedness, setHandedness] = createSyncSignal<Handedness>(
  (typeof window !== 'undefined'
    ? (localStorage.getItem(HANDEDNESS_KEY) as Handedness)
    : null) || 'right',
);

export function applyHandedness(next: Handedness): void {
  setHandedness(next);
  localStorage.setItem(HANDEDNESS_KEY, next);
}

export { handedness };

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
  const raw = localStorage.getItem(TEXT_SCALE_KEY);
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
      localStorage.removeItem(TEXT_SCALE_KEY);
    } else {
      localStorage.setItem(TEXT_SCALE_KEY, clamped.toFixed(2));
    }
  }
  if (showHud) {
    showTextScaleHud();
  }
}

export { textScale, textScaleHudVisible };

// Apply saved theme and text scale on load.
applyTheme(getInitialTheme());
applyTextScale(getInitialTextScale(), false, false);

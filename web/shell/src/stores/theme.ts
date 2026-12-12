import { createSignal } from 'solid-js';
import { setAndroidSystemBarTheme } from '../lib/mobile';

type Theme = 'dark' | 'light';
type Handedness = 'left' | 'right';

const STORAGE_KEY = 'wf-theme';
const HANDEDNESS_KEY = 'wf-handedness';
const TEXT_SCALE_KEY = 'wf-text-scale';
export const MIN_TEXT_SCALE = 0.8;
export const MAX_TEXT_SCALE = 1.8;
export const TEXT_SCALE_STEP = 0.05;
const BASE_FONT_REM = 0.875;

function getInitialTheme(): Theme {
  if (typeof window === 'undefined') return 'dark';
  return (localStorage.getItem(STORAGE_KEY) as Theme) ?? 'dark';
}

const [theme, setTheme] = createSignal<Theme>(getInitialTheme());

export function applyTheme(next: Theme): void {
  setTheme(next);
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem(STORAGE_KEY, next);
  setAndroidSystemBarTheme(next === 'dark');
}

export function toggleTheme(): void {
  applyTheme(theme() === 'dark' ? 'light' : 'dark');
}

export { theme };

// --- Handedness preference ---

const [handedness, setHandedness] = createSignal<Handedness>(
  (typeof window !== 'undefined'
    ? (localStorage.getItem(HANDEDNESS_KEY) as Handedness)
    : null) || 'right',
);

export function toggleHandedness(): void {
  const next = handedness() === 'right' ? 'left' : 'right';
  setHandedness(next);
  localStorage.setItem(HANDEDNESS_KEY, next);
}

export { handedness };

// --- Mobile sidebar toggle ---
const [sidebarOpen, setSidebarOpen] = createSignal(false);
export function toggleSidebar(): void {
  setSidebarOpen(!sidebarOpen());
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

const [textScale, setTextScale] = createSignal<number>(getInitialTextScale());
const [textScaleHudVisible, setTextScaleHudVisible] = createSignal(false);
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
  if (typeof document !== 'undefined') {
    if (clamped === 1) {
      document.documentElement.style.removeProperty('--void-font-size');
    } else {
      document.documentElement.style.setProperty(
        '--void-font-size',
        `${(BASE_FONT_REM * clamped).toFixed(4)}rem`,
      );
    }
  }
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

export function stepTextScale(delta: number): void {
  const next = snapTextScale(textScale() + delta);
  applyTextScale(next, true, true);
}

export function resetTextScale(): void {
  applyTextScale(1, true, true);
}

export { textScale, textScaleHudVisible };

// Apply saved theme and text scale on load.
applyTheme(getInitialTheme());
applyTextScale(getInitialTextScale(), false, false);

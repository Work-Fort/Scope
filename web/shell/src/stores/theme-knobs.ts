import { createSyncSignal } from '../lib/sync-signal';
import { applyKnobs, parseKnobs, type RejectedKnob } from '@voidable/theme/knobs.js';
import type { KnobName, SkinName, ThemeName } from '@voidable/theme/names';
import knobsJson from '@voidable/theme/knobs.json';
import { shellStorage } from '../lib/shell-storage';

/**
 * Voidable look of the shell: the preset theme, the skin and the knobs.
 *
 * Layers, later wins:
 *   1. Voidable's defaults, with Scope's own preset ({@link DEFAULT_THEME});
 *   2. the fort theme (served by the fort; untrusted, so always parsed);
 *   3. the user's override (Settings > Theme), saved in the shell's settings.
 * A layer that names a preset starts over from that preset: its knobs are
 * changes on top of it, so knobs of the layers below no longer apply.
 *
 * The result is set on `<html>` with Voidable's `applyKnobs` (inline
 * `--void-*` properties plus `data-void-theme`, which the derived colours need).
 */

export type Knob = (typeof knobsJson.knobs)[number] & { name: KnobName };
export type KnobValues = Partial<Record<KnobName, string>>;
/** A skin, or `none` for "no skin" (overriding a fort's skin). */
export type SkinChoice = SkinName | 'none';

/** What the user saved: their changes on top of the fort theme. */
export interface ThemeOverride {
  theme?: ThemeName;
  skin?: SkinChoice;
  knobs: KnobValues;
}

/** The look in effect after layering. */
export interface ResolvedTheme {
  theme: ThemeName;
  skin: SkinName | undefined;
  /** Knobs set on top of the preset (what is written inline). */
  knobs: KnobValues;
  /** Every knob's value in effect: defaults, then the preset, then `knobs`. */
  values: Record<KnobName, string>;
}

export const DEFAULT_THEME: ThemeName = 'aurora';
export const HISTORY_LIMIT = 50;
const STORAGE_KEY = 'wf-void-theme';
const FONT_SIZE: KnobName = '--void-font-size';

export const KNOBS = knobsJson.knobs as Knob[];
export const KNOB_GROUPS = knobsJson.groups;
export const FONT_STACKS = knobsJson.fontStacks as Record<string, Record<string, { label: string; css: string }>>;
export const SKINS = knobsJson.skins as Array<{ id: SkinName; label: string; description: string }>;
const PRESETS = knobsJson.themes as Record<ThemeName, KnobValues>;
export const THEME_NAMES = Object.keys(PRESETS) as ThemeName[];

const DEFAULT_VALUES = Object.fromEntries(KNOBS.map((k) => [k.name, k.default])) as Record<KnobName, string>;

/** The knob values a preset sets, over Voidable's defaults. */
export function presetValues(theme: ThemeName): Record<KnobName, string> {
  return { ...DEFAULT_VALUES, ...PRESETS[theme] };
}

/** Number of decimals in a knob's step (0.05 -> 2), the precision its value is shown at. */
function stepDecimals(step: number | undefined): number {
  const text = String(step ?? 1);
  const exp = /e-(\d+)$/.exec(text);
  if (exp) return Number(exp[1]);
  return text.split('.')[1]?.length ?? 0;
}

/**
 * A slider knob's value as shown beside it: rounded to the knob's step
 * precision, with its unit from knobs.json when it has one ("10 px").
 */
export function formatKnobValue(knob: Pick<Knob, 'step' | 'unit'>, value: number | string): string {
  const n = typeof value === 'number' ? value : Number.parseFloat(value);
  if (!Number.isFinite(n)) return '';
  const shown = new Intl.NumberFormat('en-US', {
    maximumFractionDigits: stepDecimals(knob.step),
    useGrouping: false,
  }).format(n);
  return knob.unit ? `${shown} ${knob.unit}` : shown;
}

/**
 * Reads untrusted configuration (a stored override, a fort payload, an
 * imported link or JSON object) through Voidable's `parseKnobs`. `skin: 'none'`
 * is Scope's own value for "no skin" and is taken before parsing.
 */
export function sanitize(input: unknown): { override: ThemeOverride; rejected: RejectedKnob[] } {
  let skinNone = false;
  let source = input;
  if (input && typeof input === 'object' && !Array.isArray(input) && (input as { skin?: unknown }).skin === 'none') {
    skinNone = true;
    source = { ...(input as object), skin: undefined };
  }
  const parsed = parseKnobs(source);
  const override: ThemeOverride = { knobs: parsed.knobs };
  if (parsed.theme) override.theme = parsed.theme;
  if (skinNone) override.skin = 'none';
  else if (parsed.skin) override.skin = parsed.skin;
  return { override, rejected: parsed.rejected };
}

function isEmpty(o: ThemeOverride): boolean {
  return !o.theme && !o.skin && Object.keys(o.knobs).length === 0;
}

/** Layers Voidable's defaults, the fort theme (untrusted, may be null) and the user's override. */
export function resolveTheme(user: ThemeOverride | null, fort: unknown = null): ResolvedTheme {
  let theme = DEFAULT_THEME;
  let skin: SkinName | undefined;
  let knobs: KnobValues = {};
  const layers = [fort == null ? null : sanitize(fort).override, user];
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.theme) {
      theme = layer.theme;
      knobs = {};
    }
    if (layer.skin) skin = layer.skin === 'none' ? undefined : layer.skin;
    knobs = { ...knobs, ...layer.knobs };
  }
  // A knob equal to its preset value changes nothing: leave it to the preset.
  const preset = presetValues(theme);
  for (const [name, value] of Object.entries(knobs) as [KnobName, string][]) {
    if (preset[name] === value) delete knobs[name];
  }
  return { theme, skin, knobs, values: { ...preset, ...knobs } };
}

// --- State ---

function load(): ThemeOverride | null {
  if (typeof window === 'undefined') return null;
  const raw = shellStorage.getItem(STORAGE_KEY);
  if (!raw) return null;
  try {
    const { override } = sanitize(JSON.parse(raw));
    return isEmpty(override) ? null : override;
  } catch {
    return null;
  }
}

let fortTheme: unknown = null;
const [userOverride, setUserOverride] = createSyncSignal<ThemeOverride | null>(load());
const [fortVersion, setFortVersion] = createSyncSignal(0);
const [history, setHistory] = createSyncSignal<Array<ThemeOverride | null>>([]);
const [fontScale, setFontScaleSignal] = createSyncSignal(1);
/** The override before a live (uncommitted) slider drag started. */
let dragStart: { value: ThemeOverride | null } | undefined;

export { userOverride };

/** The look in effect now. */
export function resolvedTheme(): ResolvedTheme {
  fortVersion();
  return resolveTheme(userOverride(), fortTheme);
}

export const canUndo = () => history().length > 0;
export const canReset = () => userOverride() !== null;

function persist(next: ThemeOverride | null): void {
  if (typeof window === 'undefined') return;
  if (next) shellStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  else shellStorage.removeItem(STORAGE_KEY);
}

function same(a: ThemeOverride | null, b: ThemeOverride | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Sets the user's override, recording the previous one for undo. */
function commit(next: ThemeOverride | null, before: ThemeOverride | null = userOverride()): void {
  if (next && isEmpty(next)) next = null;
  if (!same(before, next)) {
    setHistory((h) => [...h, before].slice(-HISTORY_LIMIT));
  }
  setUserOverride(next);
  persist(next);
  applyToDocument();
}

/** The user's override, or an empty one to change. */
function current(): ThemeOverride {
  const o = userOverride();
  return { ...o, knobs: { ...o?.knobs } };
}

/** Picks a preset: its values fill every knob, dropping the user's knob changes. */
export function setPreset(theme: ThemeName): void {
  const next = current();
  commit({ ...next, theme, knobs: {} });
}

/** Picks a skin (structure only; knob values are unchanged). */
export function setSkin(skin: SkinChoice): void {
  commit({ ...current(), skin });
}

/**
 * Sets one knob. `live` previews it (a slider being dragged) without saving
 * or recording history; the following non-live call records one undo step
 * for the whole drag.
 */
export function setKnob(name: KnobName, value: string | number, live = false): void {
  const parsed = parseKnobs({ knobs: { [name]: value } }).knobs[name];
  if (parsed === undefined) return;
  const next = current();
  delete next.knobs[name];
  // Equal to what the layers below give: not a change of the user's.
  if (resolveTheme(next, fortTheme).values[name] !== parsed) next.knobs[name] = parsed;
  if (live) {
    dragStart ??= { value: userOverride() };
    setUserOverride(isEmpty(next) ? null : next);
    applyToDocument();
    return;
  }
  const before = dragStart ? dragStart.value : userOverride();
  dragStart = undefined;
  commit(next, before);
}

/** Steps back through the user's recent changes. */
export function undo(): void {
  const h = history();
  if (h.length === 0) return;
  const prev = h[h.length - 1];
  dragStart = undefined;
  setHistory(h.slice(0, -1));
  setUserOverride(prev);
  persist(prev);
  applyToDocument();
}

/** Clears the user's override: back to the fort default (undoable). */
export function resetToFortDefault(): void {
  dragStart = undefined;
  commit(null);
}

/**
 * Imports a Voidable builder link or JSON `{ theme, skin, knobs }`. Replaces
 * the user's override when anything valid was found. Returns what was dropped.
 */
export function importTheme(text: string): { applied: boolean; rejected: RejectedKnob[] } {
  const s = text.trim();
  if (!s) return { applied: false, rejected: [{ key: '(input)', value: '', reason: 'empty' }] };
  let input: unknown = s;
  if (s.startsWith('{')) {
    try {
      input = JSON.parse(s);
    } catch {
      return { applied: false, rejected: [{ key: '(input)', value: s.slice(0, 200), reason: 'not valid JSON' }] };
    }
  } else if (!s.includes('?') && !s.includes('=')) {
    return {
      applied: false,
      rejected: [{ key: '(input)', value: s.slice(0, 200), reason: 'not a builder link or JSON' }],
    };
  }
  const { override, rejected } = sanitize(input);
  if (isEmpty(override)) return { applied: false, rejected };
  commit(override);
  return { applied: true, rejected };
}

/** The theme in effect as JSON `{ theme, skin, knobs }` (readable by Voidable's parseKnobs). */
export function exportTheme(): string {
  const { theme, skin, knobs } = resolvedTheme();
  return JSON.stringify(skin ? { theme, skin, knobs } : { theme, knobs }, null, 2);
}

/** Sets the fort theme (untrusted JSON, e.g. from Pylon); null for none. */
export function setFortTheme(payload: unknown): void {
  fortTheme = payload ?? null;
  setFortVersion((v) => v + 1);
  applyToDocument();
}

/** Test helper: forget the undo history. */
export function clearThemeHistory(): void {
  dragStart = undefined;
  setHistory([]);
}

// --- Document ---

/**
 * Text zoom (Settings > General, pinch zoom) multiplies the theme's font size.
 * Both write `--void-font-size` on `<html>`, so it is set here.
 */
export function setFontScale(scale: number): void {
  setFontScaleSignal(scale);
  applyFontSize(resolvedTheme());
}

function applyFontSize(resolved: ResolvedTheme): void {
  if (typeof document === 'undefined') return;
  const style = document.documentElement.style;
  const scale = fontScale();
  const own = resolved.knobs[FONT_SIZE];
  if (scale === 1) {
    if (own) style.setProperty(FONT_SIZE, own);
    else style.removeProperty(FONT_SIZE);
  } else {
    const base = Number.parseFloat(resolved.values[FONT_SIZE]) || 0.875;
    style.setProperty(FONT_SIZE, `${(base * scale).toFixed(4)}rem`);
  }
}

/** Writes the resolved theme onto `<html>`. */
export function applyToDocument(): void {
  if (typeof document === 'undefined') return;
  const resolved = resolvedTheme();
  applyKnobs(document.documentElement, { theme: resolved.theme, skin: resolved.skin, knobs: resolved.knobs });
  applyFontSize(resolved);
}

let installed = false;

/** Applies the saved theme. Call once at startup, before the first render and remote mount. */
export function installTheme(fort: unknown = null): void {
  if (installed) return;
  installed = true;
  fortTheme = fort;
  applyToDocument();
}

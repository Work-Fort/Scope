/**
 * Per-service desktop sidebar width, persisted in the `scope` preference
 * namespace as `sidebarWidths: { [service]: px }` via
 * `window.__WORKFORT_PREFERENCES__` (synchronous read, so no flash).
 */
export const SIDEBAR_MIN_WIDTH = 180;
export const SIDEBAR_MAX_WIDTH = 480;
export const SIDEBAR_DEFAULT_WIDTH = 240;
const NAMESPACE = 'scope';

export function clampSidebarWidth(px: number): number {
  if (!Number.isFinite(px)) return SIDEBAR_DEFAULT_WIDTH;
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(px)));
}

/** Parses a CSS pixel width such as `"312px"`; undefined when not a number. */
export function parseSidebarWidth(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : parseFloat(String(value ?? ''));
  return Number.isFinite(n) ? clampSidebarWidth(n) : undefined;
}

export function sidebarWidthFrom(prefs: unknown, service: string | undefined): number {
  if (!service) return SIDEBAR_DEFAULT_WIDTH;
  const widths = (prefs as { sidebarWidths?: Record<string, unknown> } | null | undefined)?.sidebarWidths;
  if (!widths || typeof widths !== 'object') return SIDEBAR_DEFAULT_WIDTH;
  return parseSidebarWidth(widths[service]) ?? SIDEBAR_DEFAULT_WIDTH;
}

export function readSidebarWidth(service: string | undefined): number {
  try {
    return sidebarWidthFrom(window.__WORKFORT_PREFERENCES__?.get(NAMESPACE), service);
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}

export function saveSidebarWidth(service: string | undefined, width: unknown): number | undefined {
  const px = parseSidebarWidth(width);
  if (!service || px === undefined) return undefined;
  void window.__WORKFORT_PREFERENCES__
    ?.patch(NAMESPACE, { sidebarWidths: { [service]: px } }, { immediate: true })
    .catch(() => {});
  return px;
}

export function subscribeSidebarWidth(cb: () => void): () => void {
  return window.__WORKFORT_PREFERENCES__?.subscribe(NAMESPACE, cb) ?? (() => {});
}

export function hasBridge(): boolean {
  return Boolean(window.__WORKFORT_PREFERENCES__);
}

import type { MediaDownload } from './mobile';

// Texts of desktop downloads, the same as Android's `DownloadFormat.kt`.

function human(bytes: number, oneDecimalBelow: number): string {
  if (bytes < 1000) return `${Math.max(bytes, 0)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 999.5 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value.toFixed(value < oneDecimalBelow ? 1 : 0)} ${units[unit]}`;
}

/** `142 MB`, `1.5 GB`, `812 KB`, `12 B` (decimal units). */
export const humanBytes = (bytes: number): string => human(bytes, 10);

/** `18.4 MB/s`; null when there is no speed to show. One decimal more than sizes, so a changing speed is visible. */
export const humanSpeed = (bytesPerSec: number | null): string | null =>
  bytesPerSec && bytesPerSec > 0 ? `${human(bytesPerSec, 99.95)}/s` : null;

/** Whole percent done, or null when the size is unknown. */
export function percent(downloaded: number, total: number | null): number | null {
  if (!total || total <= 0) return null;
  return Math.floor((Math.min(Math.max(downloaded, 0), total) * 100) / total);
}

/** `33% • 142 MB / 424 MB • 18.4 MB/s`, without what is unknown. */
export function progressText(d: Pick<MediaDownload, 'downloaded' | 'total' | 'bytes_per_sec'>): string {
  const pct = percent(d.downloaded, d.total);
  if (pct === null && d.downloaded <= 0) return 'Starting…';
  const size = pct === null ? humanBytes(d.downloaded) : `${pct}% • ${humanBytes(d.downloaded)} / ${humanBytes(d.total!)}`;
  const speed = humanSpeed(d.bytes_per_sec);
  return speed ? `${size} • ${speed}` : size;
}

/** Percent of all running downloads together, by bytes; null when a size is unknown or none runs. */
export function overallPercent(downloads: readonly MediaDownload[]): number | null {
  const running = downloads.filter((d) => d.state === 'running');
  if (running.some((d) => d.total === null)) return null;
  const sum = (of: (d: MediaDownload) => number) => running.reduce((n, d) => n + of(d), 0);
  return percent(sum((d) => Math.min(d.downloaded, d.total!)), sum((d) => d.total!));
}

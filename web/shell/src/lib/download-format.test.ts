import { describe, expect, it } from 'vitest';
import { humanBytes, humanSpeed, overallPercent, percent, progressText } from './download-format';
import type { MediaDownload } from './mobile';

const running = (downloaded: number, total: number | null, over: Partial<MediaDownload> = {}): MediaDownload => ({
  id: 1, name: 'a', state: 'running', downloaded, total, bytes_per_sec: null, path: null, reason: null, retryable: false, ...over,
});

describe('download texts (as in DownloadFormat.kt)', () => {
  it('formats sizes in decimal units', () => {
    expect([-1, 0, 12, 999, 1000, 1500, 10_000, 812_000, 999_499, 999_500, 142_000_000, 1_500_000_000, 5e15].map(humanBytes)).toEqual(
      ['0 B', '0 B', '12 B', '999 B', '1.0 KB', '1.5 KB', '10 KB', '812 KB', '999 KB', '1.0 MB', '142 MB', '1.5 GB', '5000 TB'],
    );
  });

  it('formats speeds with a decimal below 100', () => {
    expect([18_400_000, 99_940_000, 99_960_000, 812_000, 12].map(humanSpeed)).toEqual(
      ['18.4 MB/s', '99.9 MB/s', '100 MB/s', '812 KB/s', '12 B/s'],
    );
    expect(humanSpeed(0)).toBeNull();
    expect(humanSpeed(null)).toBeNull();
  });

  it('knows the percentage only with a size', () => {
    expect(percent(142, 424)).toBe(33);
    expect(percent(20, 10)).toBe(100);
    expect(percent(5, 0)).toBeNull();
    expect(percent(5, null)).toBeNull();
  });

  it('leaves out what is unknown', () => {
    const d = running(142_000_000, 424_000_000, { bytes_per_sec: 18_400_000 });
    expect(progressText(d)).toBe('33% • 142 MB / 424 MB • 18.4 MB/s');
    expect(progressText({ ...d, bytes_per_sec: null })).toBe('33% • 142 MB / 424 MB');
    expect(progressText({ ...d, total: null })).toBe('142 MB • 18.4 MB/s');
    expect(progressText(running(0, null))).toBe('Starting…');
  });

  it('sums up the running downloads by bytes', () => {
    expect(overallPercent([])).toBeNull();
    expect(overallPercent([running(100, 100), running(0, 300)])).toBe(25);
    expect(overallPercent([running(50, 100), running(5, null)])).toBeNull();
    expect(overallPercent([running(10, 100), running(5, null, { state: 'cancelled' })])).toBe(10);
  });
});

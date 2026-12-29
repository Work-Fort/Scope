// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { StorageUsageSchema } from '@workfort/proto';
import vectors from '../../../../testdata/proto/storage_usage.json';
import { decodeWire, wireObject } from '../lib/wire';
import { addUp, bytesText, quota, STALE_AFTER_MS, validUsage, type Answer, type Metric } from './model';
import { GB, report, totals } from './storage.fixture';

const NOW = Date.parse('2026-12-29T05:00:00Z');
const METRICS: Record<string, Metric> = {
  live_bytes: 'liveBytes', estimated_reclaimable_bytes: 'estimatedReclaimableBytes',
  pending_gc_bytes: 'pendingGcBytes', locked_backup_bytes: 'lockedBackupBytes',
};
const answerOf = (service: string, body: unknown): Answer => {
  const usage = body === null ? undefined : decodeWire(StorageUsageSchema, body);
  return usage && validUsage(usage, service) ? { service, label: service, usage } : { service, label: service, failure: 'invalid' };
};

describe('Proto’s cases (contract-tests/storage_usage.json)', () => {
  const reports = vectors.reports as { id: string; valid: boolean; body: { service?: string } }[];
  it.each(reports)('report $id', ({ body, valid }) => {
    const usage = decodeWire(StorageUsageSchema, body);
    expect(wireObject(StorageUsageSchema, usage)).toEqual(body);
    expect(validUsage(usage, body.service ?? '')).toBe(valid);
  });
  it.each(vectors.rollups)('rollup $id', ({ answers, sums }) => {
    const list = answers.map((a) => answerOf(a.service, a.body));
    for (const [name, want] of Object.entries(sums)) {
      const sum = addUp(list, METRICS[name], NOW);
      expect({ bytes: sum.bytes?.toString() ?? null, incomplete_services: sum.missing.map((m) => m.service) }, name).toEqual(want);
    }
  });
});

describe('sums', () => {
  it('treat old counts as stale, but keep them', () => {
    const at = (age: number) => addUp([answerOf('notes', report('notes', { fortTotals: totals(GB) }, NOW - age))], 'liveBytes', NOW);
    expect(at(STALE_AFTER_MS)).toEqual({ bytes: GB, missing: [] });
    expect(at(STALE_AFTER_MS + 1)).toMatchObject({ bytes: GB, missing: [{ service: 'notes', why: 'has only old counts' }] });
  });
  it('show an unknown count as unknown, and only a known 0 as 0', () => {
    expect(bytesText(undefined)).toBe('Unknown');
    expect(bytesText(0n)).toBe('0 B');
  });
});

describe('quota', () => {
  it.each([
    [799n, 79, 'ok'], [800n, 80, 'warning'], [949n, 94, 'warning'], [950n, 95, 'critical'], [1500n, 150, 'critical'],
  ] as const)('%i of 1000 bytes', (live, percent, level) => {
    expect(quota(live, 1000n)).toMatchObject({ percent, level });
  });
  it('is unknown without an allowance or live usage', () => {
    expect(quota(1n, null)).toBeUndefined();
    expect(quota(1n, 0n)).toBeUndefined();
    expect(quota(undefined, 1000n)).toBeUndefined();
  });
});

// SPDX-License-Identifier: Apache-2.0
/** Storage reports for the unit and the browser tests. They go through the Proto type, so a wrong field fails here. */
import { create, type JsonValue, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { StorageIncompleteReason, StorageUsageSchema, toWireJson } from '@workfort/proto';

export const GB = 1_000_000_000n;
export type Report = MessageInitShape<typeof StorageUsageSchema>;
export const report = (service: string, init: Report, at = Date.now() - 5 * 60_000): JsonValue =>
  toWireJson(StorageUsageSchema, create(StorageUsageSchema, { service, asOf: timestampFromMs(at), ...init }));

export const totals = (live: bigint, reclaimable = 0n, pendingGc = 0n, backup = 0n) => ({
  liveBytes: live, estimatedReclaimableBytes: reclaimable, pendingGcBytes: pendingGc, lockedBackupBytes: backup,
});

const folders = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({
  kind: 'folder', id: `fo_${from + i}`, name: i + from === 0 ? 'design-reviews' : `folder-${from + i}`, liveBytes: 4n * GB - BigInt(from + i) * 100_000_000n,
}));

/** Every owner answers in full: 34 GB live. */
export const complete = (): Record<string, JsonValue> => ({
  files: report('files', { fortTotals: totals(14n * GB, 5n * GB, 300_000_000n, 20n * GB), visibleLiveBytes: 11n * GB, buckets: folders(0, 10), nextPageToken: 'page-2' }),
  images: report('images', {
    fortTotals: totals(12n * GB, 7n * GB, 1_200_000_000n, 0n),
    buckets: [{ kind: 'repo', id: 'repo_1', name: 'acme/storefront', liveBytes: 8n * GB, estimatedReclaimableBytes: 5n * GB }, { kind: 'repo', id: 'repo_2', liveBytes: 6n * GB }],
  }),
  jobs: report('jobs', { fortTotals: totals(5n * GB, 2n * GB) }),
  notes: report('notes', { fortTotals: totals(1n * GB) }),
  code: report('code', { fortTotals: totals(2n * GB) }),
  apps: report('apps', { fortTotals: totals(0n) }),
});
export const secondPage = () => report('files', { fortTotals: totals(14n * GB, 5n * GB, 300_000_000n, 20n * GB), buckets: folders(9, 4) });

/** Jobs is down, Notes is still counting, Code and Apps don't have the route. */
export const partial = (): Record<string, JsonValue> => {
  const { files, images } = complete();
  return { files, images, notes: report('notes', { incomplete: true, incompleteReason: StorageIncompleteReason.COUNTING }) };
};

const LABELS: Record<string, string> = { files: 'Files', images: 'Images', jobs: 'Jobs', notes: 'Notes', code: 'Code', apps: 'Apps' };
export const entry = (name: string, over: object = {}) => ({
  name, label: LABELS[name] ?? name, route: `/${name}`, connected: true, ui: name !== 'apps', display: 'nav', ...over,
});
export const allEntries = () => Object.keys(LABELS).map((n) => entry(n));
export const partialEntries = () => ['files', 'images', 'notes', 'code', 'apps'].map((n) => entry(n)).concat(entry('jobs', { connected: false }));

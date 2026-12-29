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

const channels = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({
  kind: 'channel', id: `ch_${from + i}`, name: i + from === 0 ? 'design-reviews' : `channel-${from + i}`, liveBytes: 4n * GB - BigInt(from + i) * 100_000_000n,
}));

/** Every owner answers in full: 34 GB live. */
export const complete = (): Record<string, JsonValue> => ({
  sharkfin: report('sharkfin', { fortTotals: totals(14n * GB, 5n * GB, 300_000_000n, 20n * GB), visibleLiveBytes: 11n * GB, buckets: channels(0, 10), nextPageToken: 'page-2' }),
  factory: report('factory', {
    fortTotals: totals(12n * GB, 7n * GB, 1_200_000_000n, 0n),
    buckets: [{ kind: 'repo', id: 'repo_1', name: 'acme/storefront', liveBytes: 8n * GB, estimatedReclaimableBytes: 5n * GB }, { kind: 'repo', id: 'repo_2', liveBytes: 6n * GB }],
  }),
  nexus: report('nexus', { fortTotals: totals(5n * GB, 2n * GB) }),
  flow: report('flow', { fortTotals: totals(1n * GB) }),
  combine: report('combine', { fortTotals: totals(2n * GB) }),
  starport: report('starport', { fortTotals: totals(0n) }),
});
export const secondPage = () => report('sharkfin', { fortTotals: totals(14n * GB, 5n * GB, 300_000_000n, 20n * GB), buckets: channels(9, 4) });

/** Nexus is down, Flow is still counting, Combine has no route, Starport isn't in the Fort. */
export const partial = (): Record<string, JsonValue> => {
  const { sharkfin, factory } = complete();
  return { sharkfin, factory, flow: report('flow', { incomplete: true, incompleteReason: StorageIncompleteReason.COUNTING }) };
};

const LABELS: Record<string, string> = { sharkfin: 'Chat', factory: 'Factory', nexus: 'Nexus', flow: 'Flow', combine: 'Combine', starport: 'Starport' };
export const entry = (name: string, over: object = {}) => ({
  name, label: LABELS[name] ?? name, route: name === 'sharkfin' ? '/chat' : `/${name}`, connected: true, ui: name !== 'starport', display: 'nav', ...over,
});
export const allEntries = () => Object.keys(LABELS).map((n) => entry(n));
export const partialEntries = () => ['sharkfin', 'factory', 'flow', 'combine'].map((n) => entry(n)).concat(entry('nexus', { connected: false }));

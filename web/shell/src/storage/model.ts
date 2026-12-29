// SPDX-License-Identifier: Apache-2.0
/**
 * What the Fort stores, added up from each service's `workfort.common.v1.StorageUsage`.
 * The rules are those of `storage_usage.proto`: an unknown count is never shown as 0,
 * each sum is complete or incomplete on its own, and buckets are never added up.
 */
import { timestampMs } from '@bufbuild/protobuf/wkt';
import { StorageIncompleteReason, type StorageBucket, type StorageTotals, type StorageUsage } from '@workfort/proto';
import { humanBytes } from '../lib/download-format';

/** Counts older than this are treated as stale, whatever the service says. */
export const STALE_AFTER_MS = 24 * 60 * 60_000;

export interface StorageOwner {
  /** Name of the service, as in its manifest. */
  name: string;
  /** Used while the Fort doesn't list the service. */
  label: string;
  stores: string;
}

/** The services that own stored objects. Each object belongs to one of them. */
export const STORAGE_OWNERS: readonly StorageOwner[] = [
  { name: 'sharkfin', label: 'Chat', stores: 'Chat attachments' },
  { name: 'factory', label: 'Factory', stores: 'Container images' },
  { name: 'nexus', label: 'Nexus', stores: 'Job artifacts and drives' },
  { name: 'flow', label: 'Flow', stores: 'Work item attachments' },
  { name: 'combine', label: 'Combine', stores: 'Repositories and web bundles' },
  { name: 'starport', label: 'Starport', stores: 'App databases and snapshots' },
];

/** Why a service gave no usable answer. */
export type NoAnswer = 'not_listed' | 'unreachable' | 'not_served' | 'refused' | 'invalid';
export interface Answer {
  service: string;
  label: string;
  usage?: StorageUsage;
  failure?: NoAnswer;
}

export type Metric = 'liveBytes' | 'estimatedReclaimableBytes' | 'pendingGcBytes' | 'lockedBackupBytes';

/** No count is negative, and reclaimable is at most live where both are known. */
function validCounts(live?: bigint, reclaimable?: bigint, ...others: (bigint | undefined)[]): boolean {
  return [live, reclaimable, ...others].every((n) => n === undefined || n >= 0n)
    && (live === undefined || reclaimable === undefined || reclaimable <= live);
}

/** Whether an answer keeps the contract's rules. One that doesn't is no answer. */
export function validUsage(u: StorageUsage, service: string): boolean {
  const t = u.fortTotals;
  return u.service === service && service !== '' && u.asOf !== undefined
    && !(t && u.fortTotalsWithheld)
    && (u.incomplete || u.incompleteReason === StorageIncompleteReason.UNSPECIFIED)
    && (u.incomplete || u.fortTotalsWithheld || t?.liveBytes !== undefined)
    && validCounts(u.visibleLiveBytes)
    && validCounts(t?.liveBytes, t?.estimatedReclaimableBytes, t?.pendingGcBytes, t?.lockedBackupBytes)
    && new Set(u.buckets.map(bucketKey)).size === u.buckets.length
    && u.buckets.every((b) => b.kind !== '' && b.id !== '' && (u.incomplete || b.liveBytes !== undefined)
      && validCounts(b.liveBytes, b.estimatedReclaimableBytes));
}

export const bucketKey = (b: StorageBucket): string => JSON.stringify([b.kind, b.id]);
export const asOf = (u: StorageUsage): number => timestampMs(u.asOf!);
const isStale = (u: StorageUsage, now: number) => now - asOf(u) > STALE_AFTER_MS;

const FAILURES: Record<NoAnswer, string> = {
  not_listed: 'isn’t among the Fort’s services that you can see',
  unreachable: 'can’t be reached',
  not_served: 'doesn’t report its storage yet',
  refused: 'didn’t let you read its storage',
  invalid: 'sent an answer that can’t be used',
};
const REASONS: Partial<Record<StorageIncompleteReason, string>> = {
  [StorageIncompleteReason.COUNTING]: 'is still counting',
  [StorageIncompleteReason.STALE]: 'has only old counts',
  [StorageIncompleteReason.STORAGE_UNAVAILABLE]: 'couldn’t read part of its storage',
  [StorageIncompleteReason.NOT_MEASURED]: 'can’t measure part of what it stores',
};

/** What keeps a service's count from being complete, to read after its name; undefined when nothing does. */
export function gap(a: Answer, metric: Metric, now: number): string | undefined {
  const u = a.usage;
  if (!u) return FAILURES[a.failure ?? 'invalid'];
  if (u.fortTotalsWithheld) return 'doesn’t show you its total';
  if (u.incomplete) return REASONS[u.incompleteReason] ?? 'has incomplete counts';
  if (isStale(u, now)) return REASONS[StorageIncompleteReason.STALE];
  return u.fortTotals?.[metric] === undefined ? 'doesn’t know this count' : undefined;
}

export interface Sum {
  /** Undefined when no service knows its count. */
  bytes?: bigint;
  /** The services that make the sum incomplete, and why. */
  missing: { service: string; label: string; why: string }[];
}

export const countOf = (a: Answer, metric: Metric): bigint | undefined =>
  (a.usage?.fortTotals as StorageTotals | undefined)?.[metric];

/** Adds one count up over the services. `bigint`, because a sum can be above int64. */
export function addUp(answers: readonly Answer[], metric: Metric, now: number): Sum {
  const sum: Sum = { missing: [] };
  for (const a of answers) {
    const n = countOf(a, metric);
    if (n !== undefined) sum.bytes = (sum.bytes ?? 0n) + n;
    const why = gap(a, metric, now);
    if (why) sum.missing.push({ service: a.service, label: a.label, why });
  }
  return sum;
}

export interface Quota {
  allowance: bigint;
  /** Whole percent, rounded down. */
  percent: number;
  level: 'ok' | 'warning' | 'critical';
}

/** Live usage against the allowance; undefined while either isn't known. */
export function quota(live: bigint | undefined, allowance: bigint | null | undefined): Quota | undefined {
  if (live === undefined || !allowance || allowance <= 0n) return undefined;
  const used = live * 100n;
  return {
    allowance,
    percent: Number(used / allowance),
    level: used >= allowance * 95n ? 'critical' : used >= allowance * 80n ? 'warning' : 'ok',
  };
}

export const bytesText = (n: bigint | undefined): string => (n === undefined ? 'Unknown' : humanBytes(Number(n)));

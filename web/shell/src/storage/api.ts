// SPDX-License-Identifier: Apache-2.0
/** `GET /v1/storage/usage` of the services that store objects, through Scope's proxy. */
import { StorageUsageSchema, type StorageUsage } from '@workfort/proto';
import type { ServiceInfo } from '../lib/api';
import { decodeWire } from '../lib/wire';
import { STORAGE_OWNERS, validUsage, type Answer, type NoAnswer } from './model';

export const BUCKETS_PAGE = 10;
const TIMEOUT_MS = 15_000;

export class UsageError extends Error {
  constructor(readonly failure: NoAnswer, readonly status = 0) {
    super(failure);
    this.name = 'UsageError';
  }
}

function failureOf(status: number): NoAnswer {
  if (status === 401 || status === 403) return 'refused';
  if (status === 404 || status === 405 || status === 501) return 'not_served';
  return 'unreachable';
}

/** One page of a service's usage; throws a {@link UsageError}. */
export async function getUsage(fort: string, service: string, pageToken = ''): Promise<StorageUsage> {
  const query = new URLSearchParams({ page_size: String(BUCKETS_PAGE) });
  if (pageToken) query.set('page_token', pageToken);
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`/forts/${encodeURIComponent(fort)}/api/${encodeURIComponent(service)}/v1/storage/usage?${query}`, {
      headers: { accept: 'application/json' },
      cache: 'no-store',
      signal: stop.signal,
    });
    if (!res.ok) throw new UsageError(failureOf(res.status), res.status);
    const text = await res.text();
    let usage: StorageUsage;
    try {
      usage = decodeWire(StorageUsageSchema, JSON.parse(text));
    } catch {
      throw new UsageError('invalid');
    }
    if (!validUsage(usage, service)) throw new UsageError('invalid');
    return usage;
  } catch (e) {
    throw e instanceof UsageError ? e : new UsageError('unreachable');
  } finally {
    clearTimeout(timer);
  }
}

/** Asks every storage owner once. A service that gives no answer is still in the list, with why. */
export function loadUsage(fort: string, services: readonly ServiceInfo[]): Promise<Answer[]> {
  return Promise.all(STORAGE_OWNERS.map(async (owner): Promise<Answer> => {
    // A project's hosted service can't answer for one of the Fort's own.
    const listed = services.find((s) => s.name === owner.name && !s.project_id);
    const answer = { service: owner.name, label: listed?.label || owner.label };
    if (!listed) return { ...answer, failure: 'not_listed' };
    if (!listed.connected) return { ...answer, failure: 'unreachable' };
    try {
      return { ...answer, usage: await getUsage(fort, owner.name) };
    } catch (e) {
      return { ...answer, failure: (e as UsageError).failure };
    }
  }));
}

import type { LocalStackComponent, LocalStackUpdates } from './mobile';

const svc = (id: string, label: string, from: string, to: string, pending: boolean): LocalStackComponent => ({
  id,
  kind: 'service',
  label,
  current: { version: from, digest: null },
  target: { version: to, digest: null },
  pending,
  ...(pending ? { reason: 'new_version' as const } : {}),
});

/** A Local WorkFort with Hive, Flow and the ACP runtime behind. */
export function stackUpdates(over: Partial<LocalStackUpdates> = {}): LocalStackUpdates {
  return {
    initialized: true,
    pending: true,
    components: [
      svc('pylon', 'Pylon', 'v0.12.0', 'v0.12.0', false),
      svc('sharkfin', 'Sharkfin', 'v0.86.0', 'v0.86.0', false),
      svc('hive', 'Hive', 'v0.41.0', 'v0.42.0', true),
      { ...svc('flow', 'Flow', 'v0.59.0', 'v0.59.0', true), reason: 'settings_changed' },
      svc('combine', 'Combine', 'v0.22.0', 'v0.22.0', false),
      {
        id: 'adjutant-acp',
        kind: 'worker_runtime',
        label: 'Agent runtime (ACP)',
        current: { version: 'v0.58.0', digest: null },
        target: { version: 'v0.59.0', digest: null },
        pending: true,
        reason: 'new_version',
      },
      {
        id: 'adjutant-native',
        kind: 'worker_runtime',
        label: 'Agent runtime (native)',
        current: { version: 'v0.59.0', digest: null },
        target: { version: 'v0.59.0', digest: null },
        pending: false,
      },
      {
        id: 'workfort-tools',
        kind: 'tools',
        label: 'Agent tools',
        current: { version: 'claude 2.1.0', digest: null },
        target: { version: 'v0.59.0', digest: null },
        pending: false,
      },
    ],
    active_workers: [],
    channel: { applied: [], error: null },
    fingerprint: 'f00d',
    checked_at: '2026-12-19T14:30:00Z',
    ...over,
  };
}

/** The same stack once updated. */
export function upToDate(): LocalStackUpdates {
  const u = stackUpdates();
  return {
    ...u,
    pending: false,
    fingerprint: null,
    components: u.components.map((c) => {
      const { reason: _reason, ...rest } = c;
      return { ...rest, current: c.target, pending: false };
    }),
  };
}

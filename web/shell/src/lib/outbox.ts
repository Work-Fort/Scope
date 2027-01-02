// SPDX-License-Identifier: Apache-2.0
/**
 * What a service's UI could not send yet, kept by the app on this device:
 * `window.__WORKFORT_OUTBOX__` (see docs/frontend/service-contract.md).
 *
 * Only the apps have it. In a browser it is missing, and nothing takes its place: a UI
 * then holds unsent items in memory and says so. Nothing is put in browser storage.
 *
 * The app decides whose items they are, from its own sign-in. Nothing is deleted to make
 * room, nor when a session ends: only after `remove`, or once the user agreed to lose it.
 */
import { fortInRoute } from './forts';
import { hostHas, invokeHost } from './host';

const SERVICE_RE = /^[a-z][a-z0-9-]{0,62}$/;

/**
 * - `signed_out`: nobody is signed in to the fort.
 * - `stale`: the items were deleted, or another account signed in. Stop sending; open again.
 * - `full`, `too_large`: a limit of the app. Nothing was stored, and nothing else deleted.
 * - `conflict`: another item has this ID.
 */
export type OutboxProblem = 'signed_out' | 'stale' | 'full' | 'too_large' | 'conflict';

export class OutboxError extends Error {
  readonly name = 'OutboxError';
  constructor(readonly code: OutboxProblem) {
    super(`outbox: ${code}`);
  }
}

export interface OutboxItem {
  /** The sender's own ID, the same for every attempt to send it. */
  id: string;
  payload: unknown;
  /** ISO 8601, UTC. */
  created_at: string;
}

export interface WorkFortOutbox {
  /** Aborts when the user deleted the items or changed the account: give it to the requests that send them. */
  readonly signal: AbortSignal;
  /** The waiting items, oldest first. Ask right before sending. */
  items(): Promise<OutboxItem[]>;
  /** Resolves once the item is on the disk. Safe to repeat with the same ID and payload. */
  put(id: string, payload: unknown): Promise<void>;
  /** The service has the item. */
  remove(id: string): Promise<void>;
}

export interface WorkFortOutboxBridge {
  readonly version: 1;
  /** The outbox of `service` for the user of the fort that is shown. Rejects with an `OutboxError`. */
  open(service: string): Promise<WorkFortOutbox>;
}

declare global {
  interface Window {
    /** In the apps only. */
    __WORKFORT_OUTBOX__?: WorkFortOutboxBridge;
  }
}

interface Answer {
  status: 'ok' | OutboxProblem;
  epoch: number;
  items?: OutboxItem[];
}

/** Ends the outboxes that are open in this page, by fort. */
const open = new Map<string, AbortController>();

/** The user deleted the items of `fort`, or changed the account. */
export function endOutboxes(fort: string): void {
  open.get(fort)?.abort(new OutboxError('stale'));
  open.delete(fort);
}

async function openOutbox(service: string): Promise<WorkFortOutbox> {
  if (typeof service !== 'string' || !SERVICE_RE.test(service)) throw new TypeError('Invalid service name');
  const fort = fortInRoute(window.location.pathname);
  if (!fort) throw new OutboxError('signed_out');
  let controller = open.get(fort);
  if (!controller) open.set(fort, (controller = new AbortController()));
  const { signal } = controller;

  const run = async (command: string, args: Record<string, unknown> = {}): Promise<Answer> => {
    signal.throwIfAborted();
    const answer = await invokeHost<Answer>(command, { fort, service, ...args });
    if (answer.status === 'stale' && open.get(fort) === controller) endOutboxes(fort);
    signal.throwIfAborted();
    if (answer.status !== 'ok') throw new OutboxError(answer.status);
    return answer;
  };

  const { epoch } = await run('outbox_open');
  return Object.freeze<WorkFortOutbox>({
    signal,
    async items() {
      const now = await run('outbox_open');
      if (now.epoch !== epoch) {
        if (open.get(fort) === controller) endOutboxes(fort);
        throw new OutboxError('stale');
      }
      return now.items ?? [];
    },
    async put(id, payload) {
      if (JSON.stringify(payload) === undefined) throw new TypeError('The payload is not JSON');
      await run('outbox_put', { epoch, id, payload });
    },
    async remove(id) {
      await run('outbox_remove', { epoch, id });
    },
  });
}

/** Publishes `window.__WORKFORT_OUTBOX__` in the apps. Call once at startup, before remotes mount. */
export function installOutboxBridge(): void {
  if (!hostHas('outbox_open')) return;
  window.__WORKFORT_OUTBOX__ = Object.freeze<WorkFortOutboxBridge>({ version: 1, open: openOutbox });
}

/** How many items wait in a fort, of every service. 0 in a browser. */
export async function outboxWaiting(fort: string): Promise<number> {
  if (!hostHas('outbox_waiting')) return 0;
  return (await invokeHost<{ waiting?: number } | null>('outbox_waiting', { fort }))?.waiting ?? 0;
}

// Pure bell-state reducer. Kept free of Solid/DOM imports so it is trivially
// unit-testable.
//
// The badge is maintained purely from deltas: `notification` frames add one
// per unread item, `notifications_read` frames subtract one per newly-read
// id. scope-server never sends an absolute unread total alongside read
// updates, because those travel on a different stream than new
// notifications and a stale total could wipe a newer notification from the
// badge. Only a `GET /api/notifications` snapshot sets the total: the initial
// one, and on desktop also the reload after each event (see desktop-bridge.ts).

export interface ReadableNotification {
  id: number;
  read: boolean;
  urgency?: string;
}

/** Payload of the shell WS `notifications_read` frame and `POST /api/notifications/{id}/read`. */
export interface NotificationsReadUpdate {
  read_ids?: number[];
}

export interface BellState<T extends ReadableNotification> {
  list: T[];
  /**
   * Unread `critical` notifications, newest first. Kept apart from `list`, so
   * newer traffic does not push one out of sight, and "mark all read" leaves them.
   */
  critical: T[];
  unread: number;
  /** Highest notification id already reflected in `unread` (snapshot or `notification` frame). */
  highWater: number;
  /** Ids <= this were zeroed by "mark all read"; later read updates for them are no-ops (but for `critical`). */
  readFloor: number;
  /** Ids already counted as read (decremented or seen read), so repeats never double-decrement. */
  applied: Set<number>;
  /** Read ids that arrived before their `notification` frame (id > highWater). */
  pending: Set<number>;
}

export function emptyBellState<T extends ReadableNotification>(): BellState<T> {
  return { list: [], critical: [], unread: 0, highWater: 0, readFloor: 0, applied: new Set(), pending: new Set() };
}

const maxId = (list: ReadableNotification[]) => list.reduce((m, n) => Math.max(m, n.id), 0);

const isCritical = (n: ReadableNotification) => n.urgency === 'critical';

/** Replace state with a server snapshot (list page, unread critical ones + authoritative unread total). */
export function applySnapshot<T extends ReadableNotification>(
  state: BellState<T>,
  list: T[],
  unread: number,
  critical: T[] = list.filter(isCritical),
): BellState<T> {
  const highWater = Math.max(state.highWater, maxId(list));
  const applied = new Set(state.applied);
  for (const n of list) if (n.read) applied.add(n.id);
  const pending = new Set([...state.pending].filter((id) => id > highWater));
  return {
    ...state,
    list,
    // The known object stays: it has the live-only `sound`, and its alert is not drawn anew.
    critical: critical.filter((n) => !n.read).map((n) => state.critical.find((c) => c.id === n.id) ?? n),
    unread: Math.max(0, Number.isFinite(unread) ? unread : 0),
    highWater,
    applied,
    pending,
  };
}

/** A new notification arrived (shell WS `notification` frame). */
export function applyNotification<T extends ReadableNotification>(
  state: BellState<T>,
  n: T,
): BellState<T> {
  if (state.list.some((m) => m.id === n.id) || state.critical.some((m) => m.id === n.id)) return state;
  const pending = new Set(state.pending);
  const applied = new Set(state.applied);
  // Already read (or read before its frame arrived): show it read, do not count it.
  const alreadyRead = n.read || pending.delete(n.id) || applied.has(n.id) || (n.id <= state.readFloor && !isCritical(n));
  const item = alreadyRead && !n.read ? { ...n, read: true } : n;
  if (alreadyRead) applied.add(n.id);
  return {
    ...state,
    list: [item, ...state.list],
    critical: isCritical(n) && !alreadyRead ? [item, ...state.critical] : state.critical,
    unread: alreadyRead ? state.unread : state.unread + 1,
    highWater: Math.max(state.highWater, n.id),
    applied,
    pending,
  };
}

/**
 * Mark `read_ids` read and decrement the badge once per id not already
 * applied. Ids newer than anything counted yet are parked until their
 * `notification` frame arrives (frames on separate streams may reorder).
 */
export function applyReadUpdate<T extends ReadableNotification>(
  state: BellState<T>,
  update: NotificationsReadUpdate,
): BellState<T> {
  const ids = (update.read_ids ?? []).filter(Number.isFinite);
  if (ids.length === 0) return state;
  const applied = new Set(state.applied);
  const pending = new Set(state.pending);
  const fresh = new Set<number>();
  for (const id of ids) {
    const critical = state.critical.some((n) => n.id === id);
    if (applied.has(id) || (id <= state.readFloor && !critical)) continue;
    if (id > state.highWater) {
      pending.add(id);
      continue;
    }
    applied.add(id);
    fresh.add(id);
  }
  let decrement = fresh.size;
  let changed = false;
  const list = state.list.map((n) => {
    if (!fresh.has(n.id)) return n;
    if (n.read) {
      decrement -= 1; // shown read already (e.g. snapshot), was not in the count
      return n;
    }
    changed = true;
    return { ...n, read: true };
  });
  return {
    ...state,
    list: changed ? list : state.list,
    critical: state.critical.some((n) => fresh.has(n.id))
      ? state.critical.filter((n) => !fresh.has(n.id))
      : state.critical,
    unread: Math.max(0, state.unread - decrement),
    applied,
    pending,
  };
}

/**
 * Local "mark all read": the badge keeps only the critical ones, which are read
 * one by one, and later read updates for other ids <= the newest are ignored.
 */
export function applyMarkAllRead<T extends ReadableNotification>(state: BellState<T>): BellState<T> {
  const readFloor = Math.max(state.readFloor, state.highWater);
  return {
    ...state,
    list: state.list.map((n) => (n.read || state.critical.some((c) => c.id === n.id) ? n : { ...n, read: true })),
    unread: state.critical.length,
    readFloor,
    applied: new Set([...state.applied].filter((id) => id > readFloor)),
  };
}

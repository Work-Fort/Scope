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
}

/** Payload of the shell WS `notifications_read` frame and `POST /api/notifications/{id}/read`. */
export interface NotificationsReadUpdate {
  read_ids?: number[];
}

export interface BellState<T extends ReadableNotification> {
  list: T[];
  unread: number;
  /** Highest notification id already reflected in `unread` (snapshot or `notification` frame). */
  highWater: number;
  /** Ids <= this were zeroed by "mark all read"; later read updates for them are no-ops. */
  readFloor: number;
  /** Ids already counted as read (decremented or seen read), so repeats never double-decrement. */
  applied: Set<number>;
  /** Read ids that arrived before their `notification` frame (id > highWater). */
  pending: Set<number>;
}

export function emptyBellState<T extends ReadableNotification>(): BellState<T> {
  return { list: [], unread: 0, highWater: 0, readFloor: 0, applied: new Set(), pending: new Set() };
}

const maxId = (list: ReadableNotification[]) => list.reduce((m, n) => Math.max(m, n.id), 0);

/** Replace state with a server snapshot (list page + authoritative unread total). */
export function applySnapshot<T extends ReadableNotification>(
  state: BellState<T>,
  list: T[],
  unread: number,
): BellState<T> {
  const highWater = Math.max(state.highWater, maxId(list));
  const applied = new Set(state.applied);
  for (const n of list) if (n.read) applied.add(n.id);
  const pending = new Set([...state.pending].filter((id) => id > highWater));
  return {
    ...state,
    list,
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
  if (state.list.some((m) => m.id === n.id)) return state;
  const pending = new Set(state.pending);
  const applied = new Set(state.applied);
  // Already read (or read before its frame arrived): show it read, do not count it.
  const alreadyRead = n.read || pending.delete(n.id) || applied.has(n.id) || n.id <= state.readFloor;
  const item = alreadyRead && !n.read ? { ...n, read: true } : n;
  if (alreadyRead) applied.add(n.id);
  return {
    ...state,
    list: [item, ...state.list],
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
    if (applied.has(id) || id <= state.readFloor) continue;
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
    unread: Math.max(0, state.unread - decrement),
    applied,
    pending,
  };
}

/** Local "mark all read": zero the badge and ignore later read updates for ids <= the newest. */
export function applyMarkAllRead<T extends ReadableNotification>(state: BellState<T>): BellState<T> {
  const readFloor = Math.max(state.readFloor, state.highWater);
  return {
    ...state,
    list: state.list.map((n) => (n.read ? n : { ...n, read: true })),
    unread: 0,
    readFloor,
    applied: new Set([...state.applied].filter((id) => id > readFloor)),
  };
}

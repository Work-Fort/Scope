import { describe, expect, it } from 'vitest';
import {
  applyMarkAllRead,
  applyNotification,
  applyReadUpdate,
  applySnapshot,
  emptyBellState,
  type ReadableNotification,
} from './notification-read';

const n = (id: number, read = false): ReadableNotification => ({ id, read });

const seeded = () =>
  applySnapshot(emptyBellState<ReadableNotification>(), [n(3), n(2), n(1, true)], 30);

describe('bell reducer', () => {
  it('decrements once per newly read id', () => {
    const next = applyReadUpdate(seeded(), { read_ids: [2] });
    expect(next.list.map((x) => x.read)).toEqual([false, true, true]);
    expect(next.unread).toBe(29);
  });

  it('does not double-decrement when the same ids arrive twice', () => {
    // e.g. a local click optimistically marked id 2, then the WS push repeats it.
    const once = applyReadUpdate(seeded(), { read_ids: [2] });
    const twice = applyReadUpdate(once, { read_ids: [2, 2] });
    expect(twice.unread).toBe(29);
  });

  it('ids outside the loaded page still decrement (they were in the snapshot total)', () => {
    const next = applyReadUpdate(seeded(), { read_ids: [1] });
    // id 1 is shown read already, so it was not counted
    expect(next.unread).toBe(30);
    const older = applySnapshot(emptyBellState<ReadableNotification>(), [n(600), n(599)], 30);
    expect(applyReadUpdate(older, { read_ids: [500, 501] }).unread).toBe(28);
  });

  it('a read update never wipes a newer notification (no stale total)', () => {
    // Server: dismiss of 2 computed; meanwhile notification 4 arrives first.
    let s = applyNotification(seeded(), n(4));
    expect(s.unread).toBe(31);
    s = applyReadUpdate(s, { read_ids: [2] });
    expect(s.unread).toBe(30);
    expect(s.list.find((x) => x.id === 4)?.read).toBe(false);
  });

  it('handles a read update arriving before its notification frame', () => {
    let s = applyReadUpdate(seeded(), { read_ids: [4] });
    expect(s.unread).toBe(30);
    s = applyNotification(s, n(4));
    expect(s.unread).toBe(30);
    expect(s.list[0]).toEqual({ id: 4, read: true });
    // A late echo of the same read does nothing.
    expect(applyReadUpdate(s, { read_ids: [4] }).unread).toBe(30);
  });

  it('mark-all-read ignores later read updates for covered ids', () => {
    let s = applyMarkAllRead(seeded());
    expect(s.unread).toBe(0);
    s = applyNotification(s, n(4));
    s = applyReadUpdate(s, { read_ids: [2] }); // id 2: already zeroed
    expect(s.unread).toBe(1);
    s = applyReadUpdate(s, { read_ids: [4] });
    expect(s.unread).toBe(0);
  });

  it('never goes negative', () => {
    const s = applySnapshot(emptyBellState<ReadableNotification>(), [n(2), n(1)], 0);
    expect(applyReadUpdate(s, { read_ids: [1, 2] }).unread).toBe(0);
    expect(applySnapshot(s, [], -3).unread).toBe(0);
  });
});

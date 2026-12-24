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

describe('critical notifications', () => {
  const crit = (id: number, read = false): ReadableNotification => ({ id, read, urgency: 'critical' });
  const ids = (list: ReadableNotification[]) => list.map((x) => x.id);
  const withCritical = () => applyNotification(applyNotification(seeded(), crit(4)), n(5));

  it('stay unread, and counted, through "mark all read"', () => {
    const all = applyMarkAllRead(withCritical());
    expect(ids(all.critical)).toEqual([4]);
    expect(all.unread).toBe(1);
    expect(all.list.filter((x) => !x.read).map((x) => x.id)).toEqual([4]);

    const read = applyReadUpdate(all, { read_ids: [4] });
    expect(read.critical).toEqual([]);
    expect(read.unread).toBe(0);
    expect(applyReadUpdate(read, { read_ids: [4] }).unread).toBe(0);
  });

  it('are kept when newer ones push them out of the list page', () => {
    const page = [n(30), n(29)];
    const s = applySnapshot(withCritical(), page, 3, [crit(4)]);
    expect(ids(s.critical)).toEqual([4]);
    const read = applyReadUpdate(s, { read_ids: [4] });
    expect(read.critical).toEqual([]);
    expect(read.unread).toBe(2);
  });

  it('take the snapshot as the truth but keep the object already shown', () => {
    const s = withCritical();
    const next = applySnapshot(s, [n(5), crit(4)], 2, [crit(6), crit(4)]);
    expect(ids(next.critical)).toEqual([6, 4]);
    expect(next.critical[1]).toBe(s.critical[0]);
    expect(applySnapshot(next, [n(5)], 1, []).critical).toEqual([]);
    // A server that sends no `critical` list: the page's own unread ones.
    expect(ids(applySnapshot(s, [crit(8), crit(7, true)], 1).critical)).toEqual([8]);
  });

  it('do not appear when they were read before they arrived', () => {
    const early = applyReadUpdate(seeded(), { read_ids: [9] });
    expect(applyNotification(early, crit(9)).critical).toEqual([]);
  });
});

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

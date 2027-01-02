// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeMaintenanceNotices } from '../lib/wire';
import {
  applyMaintenanceNotices, clearMaintenanceNotices, dismissMaintenanceNotice, maintenanceNotices, requestMaintenanceNotices,
} from './maintenance-notices';

const NOW = Date.parse('2027-01-02T12:00:00Z');
const notice = (id: string, fields: Record<string, unknown> = {}) => ({
  id, issuer: 'ops', revision: '1', severity: 'MAINTENANCE_NOTICE_SEVERITY_INFO', title: id, body: 'x',
  published_at: '2027-01-02T09:00:00Z', expires_at: '2027-01-02T13:00:00Z', ...fields,
});
const answer = (raw: unknown, request = requestMaintenanceNotices('home')) => applyMaintenanceNotices(request, decodeMaintenanceNotices(raw));
const ids = () => maintenanceNotices().map((n) => `${n.id}@${n.revision}`);

// The page's half. The server's is in go/scope/internal/server/maintenance_test.go.
describe('TestMaintenanceNoticeIsolation', () => {
  let post: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    post = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    vi.stubGlobal('fetch', post);
    clearMaintenanceNotices();
  });
  afterEach(() => {
    clearMaintenanceNotices();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('has the most urgent first, then the newest', () => {
    answer([
      notice('unknown', { severity: 'MAINTENANCE_NOTICE_SEVERITY_NEW' }),
      notice('info'),
      notice('newer', { published_at: '2027-01-02T10:00:00Z' }),
      notice('urgent', { severity: 'MAINTENANCE_NOTICE_SEVERITY_URGENT' }),
      notice('warning', { severity: 'MAINTENANCE_NOTICE_SEVERITY_WARNING' }),
      { id: 'no-issuer', revision: '1' },
      'broken',
    ]);
    expect(ids()).toEqual(['urgent@1', 'warning@1', 'newer@1', 'info@1', 'unknown@1']);
  });

  it('hides each when it expires, without another answer', () => {
    answer([notice('soon', { expires_at: '2027-01-02T12:01:00Z' }), notice('later'), notice('past', { expires_at: '2027-01-02T11:59:59Z' }),
      notice('far', { expires_at: '2027-06-01T00:00:00Z' })]);
    expect(ids()).toEqual(['soon@1', 'later@1', 'far@1']);
    vi.advanceTimersByTime(59_999);
    expect(ids()).toContain('soon@1');
    vi.advanceTimersByTime(1);
    expect(ids()).toEqual(['later@1', 'far@1']);
    vi.advanceTimersByTime(60 * 60_000);
    expect(ids()).toEqual(['far@1']);
    vi.advanceTimersByTime(30 * 86_400_000); // past the longest timer
    expect(ids()).toEqual(['far@1']);
    vi.advanceTimersByTime(130 * 86_400_000);
    expect(ids()).toEqual([]);
  });

  it('forgets all for another fort or user, and ignores their late answers', async () => {
    const late = requestMaintenanceNotices('home');
    answer([notice('a')]);
    clearMaintenanceNotices();
    expect(ids()).toEqual([]);
    answer([notice('a')], late);
    expect(ids()).toEqual([]);

    // What the one before dismissed still shows to this one, also when that ends only now.
    answer([notice('a')]);
    const pending = dismissMaintenanceNotice(maintenanceNotices()[0]);
    clearMaintenanceNotices();
    answer([notice('a')]);
    await pending;
    expect(ids()).toEqual(['a@1']);
  });

  it('keeps the answer to the latest request', () => {
    const first = requestMaintenanceNotices('home');
    answer([notice('new')]);
    answer([notice('old')], first);
    expect(ids()).toEqual(['new@1']);
  });

  it('keeps the same object for the same revision', () => {
    answer([notice('a')]);
    const [before] = maintenanceNotices();
    answer([notice('a')]);
    expect(maintenanceNotices()[0]).toBe(before);
    answer([notice('a', { revision: '2' })]);
    expect(maintenanceNotices()[0]).not.toBe(before);
  });

  // test-setup.ts fails it for any use of document.cookie.
  it('dismisses through the server, never in the browser, until a new revision', async () => {
    // No check for cookies here: test-setup.ts fails any test that touches document.cookie.
    const stored = vi.spyOn(Storage.prototype, 'setItem');
    answer([notice('a b', { revision: '9007199254740993' }), notice('b')]);
    const early = requestMaintenanceNotices('home');
    const done = dismissMaintenanceNotice(maintenanceNotices()[0]);
    expect(ids()).toEqual(['b@1']); // at once
    expect(await done).toBe(true);
    expect(post.mock.calls).toEqual([['/forts/home/api/maintenance-notices/a%20b/dismiss', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"issuer":"ops","revision":"9007199254740993"}',
    }]]);

    answer([notice('a b', { revision: '9007199254740993' }), notice('b')], early); // from before the dismissal
    expect(ids()).toEqual(['b@1']);
    answer([notice('a b', { revision: '9007199254740994' }), notice('b')]);
    expect(ids()).toEqual(['a b@9007199254740994', 'b@1']);
    expect(stored).not.toHaveBeenCalled();
  });

  it.each([
    ['refuses', () => Promise.resolve(new Response('', { status: 409 }))],
    ['does not answer', () => Promise.reject(new TypeError('offline'))],
  ])('brings a notice back when the server %s', async (_what, reply) => {
    post.mockImplementation(reply);
    answer([notice('a')]);
    expect(await dismissMaintenanceNotice(maintenanceNotices()[0])).toBe(false);
    expect(ids()).toEqual(['a@1']);
  });
});

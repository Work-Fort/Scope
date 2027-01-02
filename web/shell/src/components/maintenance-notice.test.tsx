// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush, onCleanup } from 'solid-js';
import { render } from '@solidjs/web';
import MaintenanceNotice, { noticeTime } from './maintenance-notice';
import { decodeMaintenanceNotices } from '../lib/wire';
import { publishTimeZone } from '../lib/time-zone';
import { setClockPreference } from '../lib/hour-cycle';
import { handleShellWsMessage, startPolling, stopPolling } from '../stores/services';

const hour = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
const notice = (id: string, fields: Record<string, unknown> = {}) => ({
  id, issuer: 'ops', revision: '1', severity: 'MAINTENANCE_NOTICE_SEVERITY_INFO', title: `Title ${id}`, body: `Body ${id}`, expires_at: hour(5), ...fields,
});

describe('MaintenanceNotice', () => {
  let dispose: () => void;
  let notices: unknown[];
  let dismissed: string[];
  let session: { authenticated: boolean; role: string | null };
  let status: number;
  const sockets: { onclose: (() => void) | null }[] = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    notices = [];
    dismissed = [];
    status = 204;
    session = { authenticated: true, role: 'user' };
    sockets.length = 0;
    vi.stubGlobal('WebSocket', class { onclose = null; constructor() { sockets.push(this); } close() {} });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/dismiss')) {
        dismissed.push(`${url} ${init?.body}`);
        return new Response(null, { status });
      }
      if (url.endsWith('/api/services')) return Response.json({ fort: url.split('/')[2], services: [], maintenance_notices: notices });
      if (url.endsWith('/api/session')) return Response.json(session);
      return Response.json({ notifications: [], unread: 0, critical: [] });
    }));
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <MaintenanceNotice />, root);
  });
  afterEach(() => {
    stopPolling();
    dispose();
    publishTimeZone(undefined);
    setClockPreference('system');
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const settle = async (ms = 1) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
  const show = async (...list: unknown[]) => { notices = list; startPolling('home'); await settle(); };
  const alerts = () => [...document.querySelectorAll<HTMLElement>('[data-maintenance-notice]')];
  const title = () => alerts().map((a) => a.querySelector('void-toast-title')!.textContent);

  it('shows one, the most urgent, and counts the rest', async () => {
    await show(notice('a'), notice('b', { severity: 'MAINTENANCE_NOTICE_SEVERITY_URGENT' }), notice('c', { severity: 'MAINTENANCE_NOTICE_SEVERITY_WARNING' }));
    expect(title()).toEqual(['Title b']);
    expect(alerts()[0].getAttribute('color')).toBe('error');
    expect(alerts()[0].textContent).toContain('2 more notices');
    notices = notices.slice(0, 2);
    await settle(30_000); // the next poll
    expect(alerts()[0].textContent).toContain('1 more notice');
    expect(alerts()[0].textContent).not.toContain('notices');
  });

  it('shows what the operator wrote as text only, with no button but Dismiss', async () => {
    const title = '<img src=x onerror="window.hacked=1">';
    const body = '<script>window.hacked=1</script>\n**bold** [link](https://evil.example) https://evil.example <a href="javascript:1">x</a>';
    await show(notice('a', { title, body, details_url: 'https://evil.example', route: '/chat' }));
    const [alert] = alerts();
    expect(alert.querySelector('void-toast-title')!.textContent).toBe(title);
    expect(alert.querySelector('.maintenance-notice__text')!.textContent).toBe(body);
    expect(alert.querySelectorAll('a, img, script, iframe, strong')).toHaveLength(0);
    expect([...alert.querySelectorAll('void-button')].map((b) => b.textContent)).toEqual(['Dismiss']);
    expect('hacked' in window).toBe(false);
  });

  it('dismisses on the server, then shows the next', async () => {
    await show(notice('a', { severity: 'MAINTENANCE_NOTICE_SEVERITY_URGENT' }), notice('b'));
    alerts()[0].dispatchEvent(new CustomEvent('void-close'));
    await settle();
    expect(title()).toEqual(['Title b']);
    expect(alerts()[0].textContent).not.toContain('more');
    expect(dismissed).toEqual(['/forts/home/api/maintenance-notices/a/dismiss {"issuer":"ops","revision":"1"}']);
  });

  it('asks again when the dismissal was refused', async () => {
    await show(notice('a'));
    status = 409;
    notices = [notice('a', { revision: '2', title: 'Changed' })];
    alerts()[0].dispatchEvent(new CustomEvent('void-close'));
    await settle();
    expect(title()).toEqual(['Changed']);
  });

  it('goes when it expires, when the fort changes and when the session ends', async () => {
    await show(notice('a', { expires_at: hour(0.001) }));
    expect(title()).toEqual(['Title a']);
    await settle(3_600);
    expect(title()).toEqual([]);

    await show(notice('b'));
    expect(title()).toEqual(['Title b']);
    notices = [];
    startPolling('other');
    flush();
    expect(title()).toEqual([]);

    await show(notice('c'));
    session = { authenticated: false, role: null };
    sockets.at(-1)!.onclose!();
    await settle(5_000);
    expect(title()).toEqual([]);
  });

  it('goes when the page of the fort is left', async () => {
    const page = render(() => { onCleanup(stopPolling); return <p />; }, document.createElement('div'));
    await show(notice('a'));
    expect(title()).toEqual(['Title a']);
    page(); // as FortShell does
    flush();
    expect(title()).toEqual([]);
  });

  it('comes after a reconnect, and a push of services leaves it alone', async () => {
    await show();
    expect(title()).toEqual([]);
    notices = [notice('a')];
    sockets.at(-1)!.onclose!();
    await settle(5_001);
    expect(title()).toEqual(['Title a']);
    const [before] = alerts();
    handleShellWsMessage('home', { type: 'services_changed', fort_wide: true, data: [], maintenance_notices: [notice('pushed')] });
    await settle(30_000);
    expect(alerts()).toEqual([before]); // the same element: it doesn't appear again at each poll
  });

  const TEXT = '.maintenance-notice__time';
  const text = () => alerts()[0].querySelector(TEXT)!.textContent!.replace(/\u202f/g, ' ');

  it('follows the time zone and the clock of the reader, and the day', async () => {
    vi.setSystemTime('2027-01-01T18:00:00Z');
    publishTimeZone({ timeZone: '-06:00', offsets: [{ fromUtcMs: 0, offsetMinutes: -360 }] });
    setClockPreference('h12');
    await show(notice('a', { starts_at: '2027-01-02T22:00:00Z', ends_at: '2027-01-02T22:30:00Z', expires_at: '2027-01-09T00:00:00Z' }));
    expect(text()).toBe('Tomorrow, 4:00 PM to 4:30 PM');
    setClockPreference('h23');
    flush();
    expect(text()).toBe('Tomorrow, 16:00 to 16:30');
    publishTimeZone({ timeZone: '+09:00', offsets: [{ fromUtcMs: 0, offsetMinutes: 540 }] });
    flush();
    expect(text()).toBe('Tomorrow, 07:00 to 07:30'); // it is January 2 there already
    await settle(21 * 3_600_000 + 30_000);
    expect(text()).toBe('Today, 07:00 to 07:30');
  });

  it('has no time line when the maintenance has no time', async () => {
    await show(notice('a'));
    expect(alerts()[0].querySelector(TEXT)).toBeNull();
  });

  it.each([
    ['2027-01-02T22:00:00Z', '2027-01-02T22:30:00Z', 'Today, 22:00 to 22:30'],
    ['2027-01-02T23:30:00Z', '2027-01-03T01:00:00Z', 'Today, 23:30 to tomorrow, 01:00'],
    ['2027-01-03T22:00:00Z', '2027-01-03T22:30:00Z', 'Tomorrow, 22:00 to 22:30'],
    ['2027-01-04T22:00:00Z', '2027-01-04T22:30:00Z', 'Jan 4, 22:00 to 22:30'],
    ['2027-01-04T23:30:00Z', '2027-01-05T01:00:00Z', 'Jan 4, 23:30 to Jan 5, 01:00'],
    ['2027-01-01T23:30:00Z', '2027-01-02T13:00:00Z', 'Jan 1, 23:30 to today, 13:00'],
    ['2027-01-02T22:00:00Z', undefined, 'Starts today, 22:00'],
    ['2027-01-05T22:00:00Z', undefined, 'Starts Jan 5, 22:00'],
    [undefined, '2027-01-03T22:00:00Z', 'Ends tomorrow, 22:00'],
    [undefined, undefined, ''],
  ])('from %s to %s is %j', (starts_at, ends_at, expected) => {
    publishTimeZone({ timeZone: 'UTC', offsets: [{ fromUtcMs: 0, offsetMinutes: 0 }] });
    setClockPreference('h23');
    const [n] = decodeMaintenanceNotices([{ id: 'a', issuer: 'ops', revision: '1', starts_at, ends_at, expires_at: '2027-01-09T00:00:00Z' }]);
    expect(noticeTime(n, new Date('2027-01-02T12:00:00Z'))).toBe(expected);
  });
});

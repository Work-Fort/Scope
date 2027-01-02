import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { renderAtRoute } from '../test-router';
import CriticalAlerts, { age } from './critical-alerts';
import { addNotification, criticalNotifications, markNotificationRead } from '../stores/notifications';

describe('CriticalAlerts', () => {
  let dispose: (() => void) | undefined;
  let nextId = 9100;

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}'))));
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose } = renderAtRoute('/forts/home/status', () => <CriticalAlerts />, root));
    flush();
  });

  afterEach(() => {
    for (const n of criticalNotifications()) markNotificationRead(n.id);
    flush();
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  const add = (fields: { body?: string; route?: string; created_at?: string }) => {
    addNotification({
      id: nextId++,
      service: 'sharkfin',
      title: 'Mention in #human-needed',
      urgency: 'critical',
      read: false,
      created_at: new Date().toISOString(),
      ...fields,
    });
    flush();
  };
  const alerts = () => [...document.querySelectorAll('[data-critical-alert]')];
  const buttons = (alert: Element) =>
    [...alert.querySelectorAll('void-toast-actions > void-button')].map((b) => [b.textContent, b.getAttribute('variant')]);

  it('has Dismiss and Open as buttons, and only Dismiss with nothing to open', () => {
    add({ body: 'a', route: '/chat?channel=A&seq=7' });
    expect(buttons(alerts()[0])).toEqual([['Dismiss', 'outline'], ['Open', 'filled']]);
    add({ body: 'b' });
    expect(buttons(alerts()[0])).toEqual([['Dismiss', 'outline']]);
  });

  it('shows the body without Markdown signs, and the service when there is none', () => {
    add({ body: '**infrastructure:** run `mise run ci` for [the log](https://example.com)' });
    expect(alerts()[0].querySelector('.critical-alert__text')!.textContent).toBe('infrastructure: run mise run ci for the log');
    add({});
    expect(alerts()[0].querySelector('.critical-alert__text')!.textContent).toBe('sharkfin');
  });

  it('says how long ago it was sent, once that is a minute', () => {
    add({});
    expect(alerts()[0].querySelector('time')).toBeNull();
    add({ created_at: new Date(Date.now() - 150_000).toISOString() });
    expect(document.querySelector('time')!.textContent).toBe('2 min');
  });
});

it.each([
  [59_000, ''],
  [60_000, '1 min'],
  [59 * 60_000, '59 min'],
  [3 * 3_600_000, '3 hr'],
  [50 * 3_600_000, '2 days'],
  [-5_000, ''],
])('the age of an alert %i ms old is %j', (ms, text) => {
  const at = Date.parse('2027-01-02T04:00:00Z');
  expect(age(new Date(at).toISOString(), at + ms)).toBe(text);
  expect(age('not a time', at)).toBe('');
});

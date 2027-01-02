// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { RestartNotice } from './api';
import { choice, limit, text, title } from './words';

const at = (day: number, hour: number, minute = 0) => new Date(2027, 0, day, hour, minute);
const notice = (over: Partial<RestartNotice> = {}): RestartNotice => ({
  fort_name: 'Home Fort', reason: 'Needed for a security update.', at: at(4, 18).toISOString(), urgent: false, until: at(5, 18).toISOString(),
  later: [{ hours: 0, until: at(5, 18).toISOString() }], ...over,
});

describe('the notice before a restart', () => {
  const noon = at(4, 12);
  it('says when, why and how long it can wait', () => {
    const n = notice();
    expect([title(n, noon, 'h12'), text(n, noon), limit(n, noon, 'h12')]).toEqual([
      'Restart today at 6:00 PM', 'Needed for a security update. Save your work.', 'You can wait until tomorrow, 6:00 PM.',
    ]);
    expect([title(n, noon, 'h23'), limit(n, noon, 'h23')]).toEqual(['Restart today at 18:00', 'You can wait until tomorrow, 18:00.']);
    expect(title(n, at(3, 12), 'h12')).toBe('Restart tomorrow at 6:00 PM');
    expect(title(n, at(1, 12), 'h12')).toBe('Restart Monday at 6:00 PM');
  });
  it('counts minutes when it is urgent or near', () => {
    const n = notice({ urgent: true, until: undefined, later: [], reason: 'Urgent security update.' });
    expect([title(n, at(4, 17, 45)), text(n, at(4, 17, 45)), limit(n, at(4, 17, 45))]).toEqual([
      'Restart in 15 minutes', 'Urgent security update. Save your work now.', 'This one cannot wait.',
    ]);
    expect(title(n, at(4, 17, 59))).toBe('Restart in 1 minute');
    expect(title(n, at(4, 18, 5))).toBe('Restart in 1 minute');
    expect(title(notice(), at(4, 17, 50))).toBe('Restart in 10 minutes');
    expect(title(n, at(4, 12), 'h12')).toBe('Restart today at 6:00 PM');
  });
  it('promises no time that is not there', () => expect(limit(notice({ later: [] }), noon)).toBe(''));
  it('has a minute after "Restart now"', () => {
    const n = notice({ restarting: noon.toISOString() });
    expect([title(n, noon), text(n, noon), limit(n, noon)]).toEqual(['Restart in 1 minute', 'Save your work now.', '']);
  });
  it('names the choices of "Later…"', () =>
    expect([{ hours: 1, until: '' }, { hours: 4, until: '' }, { hours: 0, until: at(5, 18).toISOString() }].map((l) => choice(l, noon, 'h12'))).toEqual(['In 1 hour', 'In 4 hours', 'Tomorrow, 6:00 PM']));
});

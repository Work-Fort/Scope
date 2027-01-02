// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { renewalView } from './certificate-expiry';

const NOW = 1_800_000_000;
const HOUR = 3600;
const DAY = 24 * HOUR;
const view = (r: Parameters<typeof renewalView>[0]) => renewalView(r, NOW * 1000);
const after = (seconds: number) => view({ state: '', not_after: NOW + seconds }).line;

describe('renewalView', () => {
  it.each([
    [40 * DAY, 'Expires in 40 days', 'normal'],
    [4 * DAY, 'Expires in 4 days', 'normal'],
    [4 * DAY - 1, 'Expires in 3 days', 'soon'],
    [3 * DAY, 'Expires in 3 days', 'soon'],
    [2 * DAY - 1, 'Expires in 1 day', 'soon'],
    [DAY, 'Expires in 1 day', 'soon'],
    [DAY - 1, 'Expires in 23 hours', 'soon'],
    [2 * HOUR - 1, 'Expires in 1 hour', 'soon'],
    [HOUR - 1, 'Expires in less than 1 hour', 'soon'],
    [1, 'Expires in less than 1 hour', 'soon'],
    [0, 'Expired. Renew now. If the Fort cannot be reached, renew the certificates on its server.', 'failed'],
    [-DAY, 'Expired. Renew now. If the Fort cannot be reached, renew the certificates on its server.', 'failed'],
  ])('%i seconds before the end', (seconds, text, tone) => {
    expect(after(seconds)).toEqual({ text, tone });
  });

  it('says nothing without a verified certificate', () => {
    expect(view({ state: '' })).toEqual({ line: null, installing: false, retry: false, waits: false });
  });

  it.each([
    [0, 'Installing new certificates…', 'normal'],
    [15 * 60, 'Installing new certificates…', 'normal'],
    [15 * 60 + 1, 'Still installing. This takes longer than usual.', 'soon'],
  ])('shows the install instead of a date, %i seconds after it began', (seconds, text, tone) => {
    const v = view({ state: 'installing', installing_since: NOW - seconds, not_after: NOW + HOUR });
    expect(v.line).toEqual({ text, tone });
    expect(v).toMatchObject({ installing: true, warning: undefined, waits: true });
    expect(v.note === undefined).toBe(tone === 'soon');
  });

  it('warns again while it installs only in the last hour', () => {
    const installing = { state: 'installing', installing_since: NOW } as const;
    expect(view({ ...installing, not_after: NOW + HOUR - 1 })).toMatchObject({ warning: { text: 'Expires in less than 1 hour', tone: 'soon' }, waits: true });
    // The line asks to renew, so the button has to work.
    expect(view({ ...installing, not_after: NOW })).toMatchObject({ warning: { tone: 'failed' }, waits: false });
    expect(view(installing)).toMatchObject({ warning: undefined, waits: true });
  });
});

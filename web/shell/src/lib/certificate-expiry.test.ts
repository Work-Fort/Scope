// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { expiry } from './certificate-expiry';

const NOW = 1_800_000_000;
const HOUR = 3600;
const DAY = 24 * HOUR;
const after = (seconds: number) => expiry({ state: '', not_after: NOW + seconds }, NOW * 1000);

describe('expiry', () => {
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
    expect(expiry({ state: '' }, NOW * 1000)).toBeNull();
  });

  it('shows the install instead of a date', () => {
    expect(expiry({ state: 'installing', not_after: NOW - 1 }, NOW * 1000)).toEqual({ text: 'Installing new certificates…', tone: 'normal' });
    expect(expiry({ state: 'stopped', not_after: NOW + DAY }, NOW * 1000)).toEqual({
      text: 'Installation did not finish. Choose Renew CA certificates to retry installing.',
      tone: 'failed',
    });
  });
});

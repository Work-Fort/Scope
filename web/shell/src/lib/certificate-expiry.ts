// SPDX-License-Identifier: Apache-2.0
import type { CertificateRenewal } from './mobile';

/** A line under a Fort's name. */
export interface Expiry {
  text: string;
  tone: 'normal' | 'soon' | 'failed';
}

/** What the row of a Fort shows. */
export interface RenewalView {
  /** `null`: no verified certificate says when they end. */
  line: Expiry | null;
  /** New certificates are being installed: a moving bar below `line`, and `note` below that. */
  installing: boolean;
  note?: string;
  /** While installing: the certificates in use are about to end. */
  warning?: Expiry;
  /** Only the install is missing, which needs no hardware key. */
  retry: boolean;
  /** Nothing to do for now. */
  waits: boolean;
}

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SOON_DAYS = 3;
const USUAL = 15 * MINUTE;

const some = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;

/** Rounded down: nobody should count on time that isn't there. */
export function timeLeft(seconds: number): string {
  const days = Math.floor(seconds / DAY);
  const hours = Math.floor(seconds / HOUR);
  return days > 0 ? some(days, 'day') : hours > 0 ? some(hours, 'hour') : 'less than 1 hour';
}

function expiry(left: number): Expiry {
  if (left <= 0) {
    return { text: 'Expired. Renew now. If the Fort cannot be reached, renew the certificates on its server.', tone: 'failed' };
  }
  return { text: `Expires in ${timeLeft(left)}`, tone: Math.floor(left / DAY) <= SOON_DAYS ? 'soon' : 'normal' };
}

/** `now` is in milliseconds. */
export function renewalView(r: Pick<CertificateRenewal, 'state' | 'installing_since' | 'not_after'>, now: number): RenewalView {
  const at = now / 1000;
  const left = r.not_after === undefined ? null : r.not_after - at;
  const still = { installing: false, retry: false, waits: false };
  if (r.state === 'stopped') return { ...still, line: { text: 'Installation did not finish.', tone: 'failed' }, retry: true };
  if (r.state === 'lost') {
    return { ...still, line: { text: 'Installation did not finish. Renew the certificates again.', tone: 'failed' } };
  }
  if (r.state !== 'installing') return { ...still, line: left === null ? null : expiry(left) };
  const late = r.installing_since !== undefined && at - r.installing_since > USUAL;
  return {
    line: late
      ? { text: 'Still installing. This takes longer than usual.', tone: 'soon' }
      : { text: 'Installing new certificates…', tone: 'normal' },
    installing: true,
    note: late ? undefined : 'This can take about 10 minutes. You can close this window.',
    warning: left !== null && left < HOUR ? expiry(left) : undefined,
    retry: false,
    // Once they have ended, the line asks the user to renew. That asks the server again.
    waits: left === null || left > 0,
  };
}

// SPDX-License-Identifier: Apache-2.0
import type { CertificateRenewal } from './mobile';

/** The line under a Fort's name. */
export interface Expiry {
  text: string;
  tone: 'normal' | 'soon' | 'failed';
}

const HOUR = 3600;
const DAY = 24 * HOUR;
const SOON_DAYS = 3;

const some = (n: number, unit: string) => `Expires in ${n} ${unit}${n === 1 ? '' : 's'}`;

/** `null`: no verified certificate says when they end. `now` is in milliseconds. */
export function expiry(r: Pick<CertificateRenewal, 'state' | 'not_after'>, now: number): Expiry | null {
  if (r.state === 'installing') return { text: 'Installing new certificates…', tone: 'normal' };
  if (r.state === 'stopped') {
    return { text: 'Installation did not finish. Choose Renew CA certificates to retry installing.', tone: 'failed' };
  }
  if (!r.not_after) return null;
  const left = r.not_after - now / 1000;
  if (left <= 0) {
    return { text: 'Expired. Renew now. If the Fort cannot be reached, renew the certificates on its server.', tone: 'failed' };
  }
  // Rounded down: nobody should count on time that isn't there.
  const days = Math.floor(left / DAY);
  const hours = Math.floor(left / HOUR);
  const text = days > 0 ? some(days, 'day') : hours > 0 ? some(hours, 'hour') : 'Expires in less than 1 hour';
  return { text, tone: days <= SOON_DAYS ? 'soon' : 'normal' };
}

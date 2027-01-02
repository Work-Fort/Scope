// SPDX-License-Identifier: Apache-2.0
import { timeLeft } from '../lib/certificate-expiry';
import { CERTIFICATE_RENEWAL_EVENT, isDesktopApp, listenHost, type CertificateRenewalNews } from '../lib/mobile';
import { addToast } from './toasts';

/** How many lists of renewals are on the screen. They show by themselves when an install is done. */
let lists = 0;

/** A list is on the screen until the returned function is called. */
export function renewalsShown(): () => void {
  lists += 1;
  return () => {
    lists -= 1;
  };
}

/** Desktop only: says what became of a certificate renewal, wherever the user is. Returns a function that stops it. */
export function startCertificateRenewalNews(): () => void {
  if (!isDesktopApp()) return () => {};
  let disposed = false;
  let unlisten = () => {};
  void listenHost<CertificateRenewalNews | null>(CERTIFICATE_RENEWAL_EVENT, (news) => {
    if (news?.what === 'signed') addToast('success', 'Signed. You can unplug your YubiKey.');
    if (news?.what !== 'installed' || lists > 0) return;
    const left = news.not_after ? timeLeft(news.not_after - Date.now() / 1000) : null;
    addToast('success', `New certificates installed.${left ? ` They expire in ${left}.` : ''}`);
  }).then((stop) => {
    if (disposed) stop();
    else unlisten = stop;
  });
  return () => {
    disposed = true;
    unlisten();
  };
}

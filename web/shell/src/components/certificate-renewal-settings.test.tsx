// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import type { CertificateRenewal } from '../lib/mobile';

const host = vi.hoisted(() => ({
  desktop: true,
  can: true,
  getCertificateRenewals: vi.fn(),
  discoverCertificateRenewals: vi.fn(),
  importRenewalPins: vi.fn(),
  openCertificateRenewal: vi.fn(),
}));

vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isDesktopApp: () => host.desktop,
  hostHas: () => host.can,
  listenHost: async (event: string, handler: () => void) => {
    window.addEventListener(event, handler);
    return () => window.removeEventListener(event, handler);
  },
  getCertificateRenewals: host.getCertificateRenewals,
  discoverCertificateRenewals: host.discoverCertificateRenewals,
  importRenewalPins: host.importRenewalPins,
  openCertificateRenewal: host.openCertificateRenewal,
}));

const { default: CertificateRenewalSettings } = await import('./certificate-renewal-settings');
const { toasts } = await import('../stores/toasts');

const DAY = 86_400;
const at = (days: number) => Math.floor(Date.now() / 1000) + days * DAY + 60;
const HOME: CertificateRenewal = {
  fort: 'https://home.example', name: 'Home', issuer: 'home-ca', imported: false, state: '', following: false, not_after: at(2),
};
const OTHER: CertificateRenewal = { ...HOME, fort: 'https://other.example', name: 'Work', issuer: 'other-ca', not_after: at(40) };

describe('CertificateRenewalSettings', () => {
  let dispose: (() => void) | undefined;
  const settle = async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    flush();
  };
  const mount = async () => {
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <CertificateRenewalSettings />, root);
    await settle();
  };
  const row = (fort: string) => document.querySelector(`[data-renewal-fort="${fort}"]`)!;
  const line = (fort: string) => {
    const el = row(fort).querySelector('[data-renewal-expiry]');
    return el && [el.textContent, el.getAttribute('data-renewal-expiry')];
  };
  const renew = (fort: string) => row(fort).querySelector('void-button') as HTMLElement & { disabled: boolean };
  const press = async (el: Element) => {
    el.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await settle();
  };
  const importItem = () => document.querySelector('[data-action="import-renewal-pins"]')!;
  const importPins = async () => {
    importItem().dispatchEvent(new CustomEvent('void-select', { bubbles: true }));
    await settle();
  };
  const forts = () => [...document.querySelectorAll('[data-renewal-fort]')].map((r) => r.getAttribute('data-renewal-fort'));

  beforeEach(() => {
    host.desktop = true;
    host.can = true;
    host.getCertificateRenewals.mockReset().mockResolvedValue([HOME, OTHER]);
    host.discoverCertificateRenewals.mockReset().mockResolvedValue([HOME, OTHER]);
    host.importRenewalPins.mockReset().mockResolvedValue(null);
    host.openCertificateRenewal.mockReset().mockResolvedValue(null);
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
  });

  it('is absent outside the desktop app, and in one without hardware keys', async () => {
    host.desktop = false;
    await mount();
    expect(document.querySelector('[data-group]')).toBeNull();
    dispose!();
    host.desktop = true;
    host.can = false;
    await mount();
    expect(document.querySelector('[data-group]')).toBeNull();
    expect(host.getCertificateRenewals).not.toHaveBeenCalled();
  });

  it('offers the import also while no Fort is listed', async () => {
    host.getCertificateRenewals.mockResolvedValue([]);
    await mount();
    expect(document.querySelector('.settings-group__title')!.textContent).toBe('Certificate renewal');
    expect(importItem().textContent).toBe('Import renewal pins');
    expect(document.querySelector('[data-group="certificate-renewal"] void-panel')).toBeNull();
  });

  it('names the Forts and the end of their certificates, and renews any of them', async () => {
    await mount();
    expect(forts()).toEqual([HOME.fort, OTHER.fort]);
    expect(row(HOME.fort).querySelector('void-row-text')!.textContent).toBe('HomeExpires in 2 days');
    expect(line(HOME.fort)).toEqual(['Expires in 2 days', 'soon']);
    expect(line(OTHER.fort)).toEqual(['Expires in 40 days', 'normal']);
    expect(document.body.textContent).not.toMatch(/home-ca|home\.example|Open this Fort/);
    expect(renew(OTHER.fort).textContent).toBe('Renew CA certificates');
    expect(renew(OTHER.fort).getAttribute('variant')).toBe('outline');
    await press(renew(OTHER.fort));
    expect(host.openCertificateRenewal.mock.calls).toEqual([[OTHER.fort]]);
  });

  it('shows what the app knows at once, and then what the Forts said', async () => {
    let answer!: () => void;
    host.getCertificateRenewals.mockResolvedValue([HOME]);
    host.discoverCertificateRenewals.mockReturnValue(new Promise<void>((done) => { answer = done; }));
    await mount();
    expect(forts()).toEqual([HOME.fort]);
    host.getCertificateRenewals.mockResolvedValue([HOME, OTHER]);
    answer();
    await settle();
    expect(forts()).toEqual([HOME.fort, OTHER.fort]);
  });

  it('follows an install: no second click while the app waits for its end', async () => {
    host.getCertificateRenewals.mockResolvedValue([{ ...HOME, state: 'installing', following: true }, OTHER]);
    await mount();
    expect(line(HOME.fort)).toEqual(['Installing new certificates…', 'normal']);
    expect(renew(HOME.fort).disabled).toBe(true);
    expect(renew(OTHER.fort).disabled).toBe(false);
    const changed = async (r: Partial<CertificateRenewal>) => {
      host.getCertificateRenewals.mockResolvedValue([{ ...HOME, ...r }, OTHER]);
      window.dispatchEvent(new CustomEvent('workfort:certificate-renewal'));
      await settle();
    };
    await changed({ state: 'stopped' });
    expect(line(HOME.fort)).toEqual(['Installation did not finish. Choose Renew CA certificates to retry installing.', 'failed']);
    expect(renew(HOME.fort).disabled).toBe(false);
    await changed({ not_after: at(14) });
    expect(line(HOME.fort)).toEqual(['Expires in 14 days', 'normal']);
  });

  it('shows the imported pins, and keeps the earlier ones when none are chosen or the app refuses', async () => {
    await mount();
    await importPins();
    expect(forts()).toEqual([HOME.fort, OTHER.fort]);
    host.importRenewalPins.mockRejectedValue(new Error('Refused for a test.'));
    await importPins();
    expect(forts()).toEqual([HOME.fort, OTHER.fort]);
    expect(toasts().some((t) => t.message === 'Refused for a test.')).toBe(true);
    host.importRenewalPins.mockResolvedValue([{ ...HOME, issuer: 'test-ca', imported: true, not_after: undefined }, OTHER]);
    await importPins();
    expect(line(HOME.fort)).toBeNull();
    expect(toasts().filter((t) => t.variant === 'success').map((t) => t.message)).toEqual(['Imported renewal pins: test-ca']);
  });
});

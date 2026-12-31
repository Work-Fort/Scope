// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import type { RenewalPins } from '../lib/mobile';

const host = vi.hoisted(() => ({
  desktop: true,
  can: true,
  getRenewalPins: vi.fn(),
  importRenewalPins: vi.fn(),
  openCertificateRenewal: vi.fn(),
}));

vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isDesktopApp: () => host.desktop,
  hostHas: () => host.can,
  getRenewalPins: host.getRenewalPins,
  importRenewalPins: host.importRenewalPins,
  openCertificateRenewal: host.openCertificateRenewal,
}));

const { default: CertificateRenewalSettings } = await import('./certificate-renewal-settings');
const { toasts } = await import('../stores/toasts');

const HOME: RenewalPins = { fort: 'https://home.example', issuer: 'home-ca', keys: ['YubiKey 1', 'Spare key'], shown: true };
const OTHER: RenewalPins = { fort: 'https://other.example', issuer: 'other-ca', keys: ['Spare key'], shown: false };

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
  const button = (text: string) => [...document.querySelectorAll('void-button')].find((b) => b.textContent === text);
  const press = async (text: string) => {
    button(text)!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await settle();
  };
  const issuers = () => [...document.querySelectorAll('[data-renewal-issuer]')].map((r) => r.getAttribute('data-renewal-issuer'));

  beforeEach(() => {
    host.desktop = true;
    host.can = true;
    host.getRenewalPins.mockReset().mockResolvedValue([HOME, OTHER]);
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
    expect(host.getRenewalPins).not.toHaveBeenCalled();
  });

  it('offers only the import while nothing is pinned', async () => {
    host.getRenewalPins.mockResolvedValue([]);
    await mount();
    expect(button('Import renewal pins')!.getAttribute('variant')).toBe('outline');
    expect(button('Renew CA certificates')).toBeUndefined();
  });

  it('names issuer, Fort and keys, and renews for the open Fort only', async () => {
    await mount();
    expect(issuers()).toEqual(['home-ca', 'other-ca']);
    expect(document.querySelector('[data-renewal-issuer="home-ca"]')!.textContent).toContain('https://home.example');
    expect(document.querySelector('[data-renewal-keys]')!.textContent).toBe('YubiKey 1, Spare key');
    expect(document.querySelector('[data-renewal-issuer="other-ca"] void-button')).toBeNull();
    await press('Renew CA certificates');
    expect(host.openCertificateRenewal).toHaveBeenCalledTimes(1);
  });

  it('says why the Renew button is absent, only for Forts that are not open', async () => {
    host.getRenewalPins.mockResolvedValue([HOME, OTHER, { ...HOME, fort: 'https://broken.example', issuer: 'broken-ca', shown: false, open: true }]);
    await mount();
    const caption = (issuer: string) => document.querySelector(`[data-renewal-issuer="${issuer}"] [data-renewal-closed]`)?.textContent;
    expect(caption('home-ca')).toBeUndefined();
    expect(caption('other-ca')).toBe('Open this Fort to renew its CA certificates.');
    expect(caption('broken-ca')).toBeUndefined();
  });

  it('shows the imported pins, and keeps the earlier ones when none are chosen or the app refuses', async () => {
    await mount();
    await press('Import renewal pins');
    expect(issuers()).toEqual(['home-ca', 'other-ca']);
    host.importRenewalPins.mockRejectedValue(new Error('Refused for a test.'));
    await press('Import renewal pins');
    expect(issuers()).toEqual(['home-ca', 'other-ca']);
    expect(toasts().some((t) => t.message === 'Refused for a test.')).toBe(true);
    host.importRenewalPins.mockResolvedValue([{ ...HOME, issuer: 'test-ca' }]);
    await press('Import renewal pins');
    expect(issuers()).toEqual(['test-ca']);
    expect(toasts().filter((t) => t.variant === 'success').map((t) => t.message)).toEqual(['Imported renewal pins: test-ca']);
  });
});

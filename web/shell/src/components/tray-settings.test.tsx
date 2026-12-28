import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import type { DesktopPrefs } from '../lib/mobile';

const desktop = vi.hoisted(() => ({
  isDesktop: true,
  prefs: null as DesktopPrefs | null,
  getDesktopPrefs: vi.fn(),
  setCloseToTray: vi.fn(),
}));

vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isTauriDesktop: () => desktop.isDesktop,
  isDesktopApp: () => desktop.isDesktop,
  getDesktopPrefs: desktop.getDesktopPrefs,
  setCloseToTray: desktop.setCloseToTray,
}));

const { default: TraySettings, trayCaption } = await import('./tray-settings');
const { toasts } = await import('../stores/toasts');

type Switch = HTMLElement & { checked: boolean; disabled: boolean };

describe('trayCaption', () => {
  const p = (over: Partial<DesktopPrefs>): DesktopPrefs => ({ close_to_tray: false, background: false, tray: true, ...over });
  it('explains what closing does', () => {
    expect(trayCaption(p({}))).toBe('Closing the window quits WorkFort.');
    expect(trayCaption(p({ close_to_tray: true }))).toMatch(/keeps WorkFort and its notifications running/);
    expect(trayCaption(p({ background: true }))).toMatch(/background service/);
    expect(trayCaption(p({ tray: false, close_to_tray: true, background: true }))).toMatch(/No tray icon/);
  });
});

describe('TraySettings', () => {
  let dispose: (() => void) | undefined;
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    flush();
  };
  const mount = async () => {
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <TraySettings />, root);
    await settle();
  };
  const toggle = () => document.querySelector('void-switch') as Switch | null;
  const flip = async (checked: boolean) => {
    toggle()!.dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { checked } }));
    await settle();
  };

  beforeEach(() => {
    desktop.isDesktop = true;
    desktop.prefs = { close_to_tray: false, background: false, tray: true };
    desktop.getDesktopPrefs.mockReset().mockImplementation(async () => desktop.prefs);
    desktop.setCloseToTray.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
  });

  it('is absent outside the desktop app', async () => {
    desktop.isDesktop = false;
    await mount();
    expect(toggle()).toBeNull();
    expect(desktop.getDesktopPrefs).not.toHaveBeenCalled();
  });

  it('shows the stored preference and saves changes', async () => {
    await mount();
    expect(toggle()!.checked).toBe(false);
    expect(toggle()!.disabled).toBe(false);
    await flip(true);
    expect(desktop.setCloseToTray).toHaveBeenCalledWith(true);
    expect(toggle()!.checked).toBe(true);
    expect(document.querySelector('[data-tray-caption]')!.textContent).toMatch(/keeps WorkFort/);
  });

  it('reverts and reports a failed save', async () => {
    desktop.setCloseToTray.mockRejectedValue(new Error('disk full'));
    await mount();
    await flip(true);
    expect(toggle()!.checked).toBe(false);
    expect(toasts().some((t) => t.message === 'Could not save the tray setting')).toBe(true);
  });

  it('is on and locked when running as a background service', async () => {
    desktop.prefs = { close_to_tray: false, background: true, tray: true };
    await mount();
    expect(toggle()!.checked).toBe(true);
    expect(toggle()!.disabled).toBe(true);
  });

  it('is locked off without a tray icon', async () => {
    desktop.prefs = { close_to_tray: true, background: true, tray: false };
    await mount();
    expect(toggle()!.checked).toBe(false);
    expect(toggle()!.disabled).toBe(true);
  });
});

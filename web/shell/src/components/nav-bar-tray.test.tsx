import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { renderAtRoute } from '../test-router';

const listeners = vi.hoisted(() => new Map<string, (payload: unknown) => void>());
const unlisten = vi.hoisted(() => vi.fn());
const bridge = vi.hoisted(() => ({ is: false }));

vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isDesktopApp: () => true,
  hostHas: () => bridge.is,
  getDesktopPrefs: async () => null,
  getDeviceBridgeStatus: async () => null,
  listenHost: async (event: string, handler: (payload: unknown) => void) => {
    listeners.set(event, handler);
    // Only the tray's "Open Settings…" listener is under test here.
    return event === 'workfort://open-settings' ? unlisten : () => {};
  },
}));

const { default: NavBar } = await import('./nav-bar');
const { DESKTOP_OPEN_SETTINGS_EVENT } = await import('../lib/mobile');

describe('NavBar tray "Open Settings…"', () => {
  let dispose: () => void;

  beforeEach(async () => {
    listeners.clear();
    unlisten.mockClear();
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose } = renderAtRoute('/forts/home/status', () => <NavBar />, root));
    await Promise.resolve();
    flush();
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('opens Settings on General and stops listening when unmounted', async () => {
    const settings = () => document.querySelector('void-dialog.settings') as HTMLElement & { open: boolean };
    expect(settings().open).toBe(false);
    listeners.get(DESKTOP_OPEN_SETTINGS_EVENT)!(null);
    flush();
    expect(settings().open).toBe(true);
    dispose();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it('opens Settings on About for the tray\'s update item', () => {
    const tab = () => document.querySelector('void-dialog.settings void-tabs') as HTMLElement & { value: string };
    listeners.get(DESKTOP_OPEN_SETTINGS_EVENT)!('about');
    flush();
    expect((document.querySelector('void-dialog.settings') as HTMLElement & { open: boolean }).open).toBe(true);
    expect(tab().value).toBe('about');
  });

  it('opens Sharing for the device whose access Chrome or the tray asks for', () => {
    const tab = () => document.querySelector('void-dialog.settings void-tabs') as HTMLElement & { value: string };
    listeners.get(DESKTOP_OPEN_SETTINGS_EVENT)!({ device: 'browser:tab_1' });
    flush();
    // Without the bridge there is no such tab, and Settings opens as usual.
    expect(tab().value).toBe('general');
    bridge.is = true;
    dispose();
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose } = renderAtRoute('/forts/home/status', () => <NavBar />, root));
    listeners.get(DESKTOP_OPEN_SETTINGS_EVENT)!({ device: 'browser:tab_1' });
    flush();
    expect(tab().value).toBe('sharing');
  });
});

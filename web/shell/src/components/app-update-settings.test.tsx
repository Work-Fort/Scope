import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import type { AppUpdateState } from '../lib/mobile';

const desktop = vi.hoisted(() => ({
  isDesktop: true,
  checkForAppUpdate: vi.fn(),
  openExternalUrl: vi.fn(),
}));

vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isTauriDesktop: () => desktop.isDesktop,
  isDesktopApp: () => desktop.isDesktop,
  checkForAppUpdate: desktop.checkForAppUpdate,
  dismissAppUpdate: vi.fn(),
  openExternalUrl: desktop.openExternalUrl,
}));

const { default: AppUpdateSettings, checkStatusText } = await import('./app-update-settings');
const { applyState, PARU_COMMAND } = await import('../stores/app-update');
const { banners, removeBanner } = await import('../stores/banners');

function updateState(over: Partial<AppUpdateState> = {}): AppUpdateState {
  return {
    current_version: 'v0.45.0',
    platform: 'linux',
    latest: {
      version: 'v0.46.0',
      release_url: 'https://github.com/Work-Fort/Scope/releases/tag/v0.46.0',
      download_url: 'https://github.com/Work-Fort/Scope/releases/tag/v0.46.0',
      asset_name: null,
    },
    update_available: true,
    dismissed: false,
    dismissed_version: null,
    checking: false,
    last_checked_at: Date.UTC(2026, 11, 19, 14, 30),
    last_error: null,
    ...over,
  };
}

describe('checkStatusText', () => {
  it('describes checking, failures, updates and up to date', () => {
    expect(checkStatusText(updateState({ checking: true }))).toBe('Checking for updates…');
    expect(checkStatusText(updateState({ last_error: 'offline' }))).toBe('Unable to check right now');
    expect(checkStatusText(updateState({ last_error: 'rate_limited' }))).toBe('Unable to check right now');
    expect(checkStatusText(updateState())).toMatch(/^v0\.46\.0 is available · last checked /);
    expect(checkStatusText(updateState({ update_available: false }))).toMatch(/^WorkFort is up to date · last checked /);
    expect(checkStatusText(updateState({ update_available: false, last_checked_at: null, latest: null }))).toBe(
      'Not checked yet',
    );
  });
});

describe('AppUpdateSettings', () => {
  let dispose: (() => void) | undefined;
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    flush();
  };
  const mount = async (state: AppUpdateState | null) => {
    applyState(state);
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <AppUpdateSettings />, root);
    await settle();
  };
  const el = (name: string) => document.querySelector(`[data-app-update="${name}"]`) as HTMLElement | null;
  const text = (name: string) => el(name)?.textContent?.trim();
  const click = async (name: string) => {
    el(name)!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await settle();
  };

  beforeEach(() => {
    desktop.isDesktop = true;
    desktop.checkForAppUpdate.mockReset();
    desktop.openExternalUrl.mockReset();
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    applyState(null);
    for (const b of banners()) removeBanner(b.key);
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  it('compares versions and offers `paru -S workfort` on Linux', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    await mount(updateState());
    expect(text('latest')).toBe('v0.46.0');
    expect(text('compare')).toBe('You have v0.45.0');
    expect(text('badge')).toBe('Update available');
    expect(text('command')).toBe('paru -S workfort');
    expect(PARU_COMMAND).not.toMatch(/-Syu/);
    expect(el('download')).toBeNull();

    await click('copy');
    expect(writeText).toHaveBeenCalledWith('paru -S workfort');
    expect(text('copy')).toBe('Copied');
  });

  it('opens the release notes in the system browser', async () => {
    await mount(updateState());
    el('notes')!.click();
    expect(desktop.openExternalUrl).toHaveBeenCalledWith('https://github.com/Work-Fort/Scope/releases/tag/v0.46.0');
  });

  it('offers the installer download on macOS and Windows', async () => {
    const state = updateState({ platform: 'macos' });
    state.latest = {
      ...state.latest!,
      download_url: 'https://github.com/Work-Fort/Scope/releases/download/v0.46.0/workfort-desktop-macos-arm64.dmg',
      asset_name: 'workfort-desktop-macos-arm64.dmg',
    };
    await mount(state);
    expect(el('command')).toBeNull();
    expect(text('download')).toBe('Download v0.46.0');
    await click('download');
    expect(desktop.openExternalUrl).toHaveBeenCalledWith(state.latest!.download_url);
  });

  it('shows up to date without update actions', async () => {
    await mount(updateState({ update_available: false, current_version: 'v0.46.0' }));
    expect(text('badge')).toBe('Up to date');
    expect(el('compare')).toBeNull();
    expect(el('command')).toBeNull();
    expect(el('notes')).toBeNull();
    expect(text('status')).toMatch(/^WorkFort is up to date/);
  });

  it('"Check for updates" shows checking, then a muted failure', async () => {
    let resolve!: (s: AppUpdateState) => void;
    desktop.checkForAppUpdate.mockReturnValue(new Promise((r) => (resolve = r)));
    await mount(updateState({ update_available: false, latest: null, last_checked_at: null }));
    expect(text('status')).toBe('Not checked yet');
    await click('check');
    expect(text('status')).toBe('Checking for updates…');
    expect((el('check') as HTMLElement & { disabled: boolean }).disabled).toBe(true);
    resolve(updateState({ update_available: false, latest: null, last_checked_at: null, last_error: 'offline' }));
    await settle();
    expect(text('status')).toBe('Unable to check right now');
    expect(document.querySelector('void-banner')).toBeNull();
  });

  it('is absent in the browser and on Android', async () => {
    desktop.isDesktop = false;
    await mount(updateState());
    expect(document.querySelector('[data-app-update]')).toBeNull();
  });
});

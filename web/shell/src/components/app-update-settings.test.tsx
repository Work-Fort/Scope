import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import { crowdedLines, plainWordButtons } from '../lib/settings-rules.fixture';
import type { AppUpdateState } from '../lib/mobile';

const desktop = vi.hoisted(() => ({
  isDesktop: true,
  checkForAppUpdate: vi.fn(),
  openExternalUrl: vi.fn(),
}));

vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isDesktopApp: () => desktop.isDesktop,
  checkForAppUpdate: desktop.checkForAppUpdate,
  dismissAppUpdate: vi.fn(),
  openExternalUrl: desktop.openExternalUrl,
}));

const { default: AppUpdateSettings, checkStatusText } = await import('./app-update-settings');
const { applyState } = await import('../stores/app-update');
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
    update_command: { command: 'paru -S workfort', caption: 'Run in a terminal (Omarchy):' },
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

  const row = (name: string) => document.querySelector(`[data-app-update-row="${name}"]`);

  it('borders every button with a word, and keeps a line at four controls or fewer', async () => {
    await mount(updateState({ update_command: { command: 'yay -S workfort', caption: 'Run in a terminal (Arch Linux):' } }));
    expect(el('notes')!.closest('void-button')).not.toBeNull();
    expect(document.querySelector('void-button')).not.toBeNull();
    expect(plainWordButtons(document)).toEqual([]);
    expect(crowdedLines(document)).toEqual([]);
  });

  it('shows and copies the command and caption that the app found', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    await mount(
      updateState({ update_command: { command: 'yay -S workfort', caption: 'Run in a terminal (Arch Linux):' } }),
    );
    expect(text('latest')).toBe('v0.46.0');
    expect(text('compare')).toBe('You have v0.45.0');
    expect(text('badge')).toBe('Update available');
    expect(text('command')).toBe('yay -S workfort');
    expect(row('command')?.textContent).toContain('Run in a terminal (Arch Linux):');
    expect(el('download')).toBeNull();

    await click('copy');
    expect(writeText).toHaveBeenCalledWith('yay -S workfort');
    expect(text('copy')).toBe('Copied');
  });

  it.each([['null', null], ['absent', undefined]])(
    'hides the update row when the command is %s, and keeps the version and the release notes',
    async (_, update_command) => {
      await mount(updateState({ update_command }));
      expect(row('command')).toBeNull();
      expect(row('download')).toBeNull();
      expect(el('copy')).toBeNull();
      expect(text('latest')).toBe('v0.46.0');
      expect(text('notes')).toBe("What's new in v0.46.0");
    },
  );

  it('opens the release notes in the system browser', async () => {
    await mount(updateState());
    el('notes')!.click();
    expect(desktop.openExternalUrl).toHaveBeenCalledWith('https://github.com/Work-Fort/Scope/releases/tag/v0.46.0');
  });

  it.each([
    ['macos', 'workfort-desktop-macos-arm64.dmg', null],
    ['windows', 'workfort-desktop-windows-x64-setup.exe', null],
    ['linux', 'workfort-desktop-linux-amd64.tar.xz', null],
    // Downloaded on Arch Linux: the package would be a second copy.
    ['linux', 'workfort-desktop-linux-amd64.tar.xz', updateState().update_command],
  ] as const)('offers a downloaded app its installer (%s, %s, command %o)', async (platform, asset_name, update_command) => {
    const state = updateState({ platform, update_command });
    state.latest = {
      ...state.latest!,
      download_url: 'https://github.com/Work-Fort/Scope/releases/download/v0.46.0/' + asset_name,
      asset_name,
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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import AboutSettings, { diagnosticsText } from './about-settings';
import { loadedRemoteInfo } from '../lib/remotes';
import { handleShellWsMessage } from '../stores/services';
import { enterNative, leaveNative } from '../lib/native.fixture';

vi.mock('../lib/host', async (original) => (await import('../lib/native.fixture')).hostWithNative(original));

vi.mock('../lib/version', () => ({
  SCOPE_VERSION: 'v0.33.0',
  SHELL_LIBRARY_NAMES: ['@voidable/ui', '@voidable/theme', 'solid-js', '@workfort/proto'],
  SHELL_LIBRARIES: {
    '@voidable/ui': '0.35.0',
    '@voidable/theme': '0.35.0',
    'solid-js': '2.0.5',
    '@workfort/proto': '0.7.0',
  },
}));

vi.mock('../lib/remotes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/remotes')>()),
  loadedRemoteInfo: vi.fn(),
}));

const app = vi.hoisted(() => ({ getLogFile: vi.fn() }));
vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  getLogFile: app.getLogFile,
}));

vi.mock('../stores/services', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stores/services')>()),
  fortName: () => 'home',
}));

const HASH = '3f9a1c2b7d4e5f60718293a4b5c6d7e8';
const setServices = (data: unknown[]) => handleShellWsMessage('home', { type: 'services_changed', data });
const service = (name: string, label: string, extra: Record<string, unknown> = {}) => ({
  name,
  label,
  route: `/${name}`,
  ui: true,
  connected: true,
  ...extra,
});

describe('AboutSettings', () => {
  let dispose: (() => void) | undefined;
  const mount = () => {
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <AboutSettings />, root);
    flush();
  };
  const text = (sel: string) => document.querySelector(sel)?.textContent?.trim();
  const row = (name: string) => document.querySelector(`void-row[data-about-service="${name}"]`) as HTMLElement;

  beforeEach(() => {
    vi.mocked(loadedRemoteInfo).mockReset();
    app.getLogFile.mockReset().mockResolvedValue(null);
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}'))));
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    setServices([]);
    document.body.innerHTML = '';
    delete (window as { WorkFortAndroid?: unknown }).WorkFortAndroid;
    leaveNative();
    vi.unstubAllGlobals();
  });

  it('shows the Scope version, runtime and shell libraries', () => {
    mount();
    expect(text('[data-about="scope-version"]')).toBe('v0.33.0');
    expect(text('[data-about="runtime"]')).toBe('Web');
    expect(text('[data-about="fort"]')).toBe('home');
    expect(text('[data-about-library="@voidable/ui"]')).toBe('0.35.0');
    expect(text('[data-about-library="@voidable/theme"]')).toBe('0.35.0');
    expect(text('[data-about-library="solid-js"]')).toBe('2.0.5');
    expect(text('[data-about-library="@workfort/proto"]')).toBe('0.7.0');
  });

  it('names the desktop and Android runtimes', () => {
    enterNative(async () => null);
    mount();
    expect(text('[data-about="runtime"]')).toBe('Desktop');
    dispose?.();
    document.body.innerHTML = '';
    (window as { WorkFortAndroid?: unknown }).WorkFortAndroid = {};
    mount();
    expect(text('[data-about="runtime"]')).toBe('Android');
  });

  it('shows an empty state without services', () => {
    mount();
    expect(text('[data-about="no-services"]')).toBe('No services connected.');
  });

  it('lists services with version, shortened hash and Not available when neither is reported', () => {
    setServices([
      service('sharkfin', 'Sharkfin', { version: 'v0.83.0', ui_hash: HASH }),
      service('hive', 'Hive', { connected: false }),
    ]);
    mount();
    const sharkfin = row('sharkfin');
    expect(sharkfin.textContent).toContain('Sharkfin');
    expect(sharkfin.querySelector('void-status-dot')?.getAttribute('status')).toBe('online');
    expect(sharkfin.querySelector('[data-about-version]')?.textContent).toBe('v0.83.0');
    const hash = sharkfin.querySelector('[data-about-hash]')!;
    expect(hash.textContent).toBe(HASH.slice(0, 12));
    expect(hash.getAttribute('title')).toBe(HASH);

    const hive = row('hive');
    expect(hive.querySelector('void-status-dot')?.getAttribute('status')).toBe('offline');
    expect(hive.querySelector('[data-about-build="advertised"]')?.textContent).toBe('Not available');
  });

  it('shows No UI, Not loaded, Loaded and Update pending', () => {
    vi.mocked(loadedRemoteInfo).mockImplementation((name) =>
      ({
        sharkfin: { entry: 'e', version: 'v0.83.0', ui_hash: HASH },
        hive: { entry: 'e', version: 'v1.1.0', ui_hash: 'oldhash' },
      })[name],
    );
    setServices([
      service('sharkfin', 'Sharkfin', { version: 'v0.83.0', ui_hash: HASH }),
      service('hive', 'Hive', { version: 'v1.2.0', ui_hash: 'newhash' }),
      service('flow', 'Flow', { version: 'v2.0.0' }),
      service('nexus', 'Nexus', { ui: false }),
    ]);
    mount();
    const state = (name: string) => [row(name).dataset.loadState, row(name).querySelector('void-state')?.textContent];
    expect(state('sharkfin')).toEqual(['loaded', 'Loaded']);
    expect(state('hive')).toEqual(['update-pending', 'Update pending']);
    expect(row('hive').querySelector('void-state')?.getAttribute('color')).toBe('warning');
    expect(state('flow')).toEqual(['not-loaded', 'Not loaded']);
    expect(state('nexus')).toEqual(['no-ui', 'No UI']);
    expect(row('hive').querySelector('[data-about-build="loaded"]')?.textContent).toBe('v1.1.0 · oldhash');
    expect(row('hive').querySelector('[data-about-build="available"]')?.textContent).toBe('v1.2.0 · newhash');
    expect(row('sharkfin').querySelector('[data-about-build="loaded"]')).toBeNull();
  });

  it('copies a plain-text diagnostics summary', async () => {
    vi.mocked(loadedRemoteInfo).mockImplementation((name) =>
      name === 'hive' ? { entry: 'e', version: 'v1.1.0', ui_hash: 'oldhash' } : undefined,
    );
    setServices([
      service('sharkfin', 'Sharkfin', { version: 'v0.83.0', ui_hash: HASH }),
      service('hive', 'Hive', { version: 'v1.2.0', ui_hash: 'newhash', connected: false }),
    ]);
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    mount();
    document.querySelector('[data-about="copy"]')!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
    flush();
    expect(writeText).toHaveBeenCalledWith(diagnosticsText());
    expect(writeText.mock.calls[0]).toEqual([
      [
        'WorkFort diagnostics',
        'WorkFort: v0.33.0',
        'Runtime: Web',
        'Fort: home',
        '@voidable/ui: 0.35.0',
        '@voidable/theme: 0.35.0',
        'solid-js: 2.0.5',
        '@workfort/proto: 0.7.0',
        '',
        'Services:',
        `- sharkfin (Sharkfin): connected, version v0.83.0, ui_hash ${HASH}, UI not loaded`,
        '- hive (Hive): disconnected, version v1.2.0, ui_hash newhash, UI update pending (loaded v1.1.0 · oldhash)',
      ].join('\n'),
    ]);
    expect(text('[data-about="copy-status"]')).toBe('Copied');
  });

  it("shows the desktop app's log file and copies its path", async () => {
    const path = '/home/kim/.local/share/com.workfort.app/logs/workfort.log';
    app.getLogFile.mockResolvedValue(path);
    const writeText = vi.fn((_text: string) => Promise.resolve());
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    mount();
    await new Promise((r) => setTimeout(r, 0));
    flush();
    expect(text('[data-about="log-file"]')).toBe(path);
    document.querySelector('[data-about="copy"]')!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(writeText.mock.calls[0]![0].split('\n')).toContain(`Log file: ${path}`);
  });

  it('has no log file row without one', async () => {
    mount();
    await new Promise((r) => setTimeout(r, 0));
    flush();
    expect(document.querySelector('[data-about="log-file"]')).toBeNull();
  });

  it('reports a failed copy', async () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: () => Promise.reject(new Error('denied')) } });
    mount();
    document.querySelector('[data-about="copy"]')!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
    flush();
    expect(text('[data-about="copy-status"]')).toBe('Could not copy');
  });
});

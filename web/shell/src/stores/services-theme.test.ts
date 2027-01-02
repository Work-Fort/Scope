import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from '../lib/saved-settings.fixture';

const api = vi.hoisted(() => ({
  fetchFortTheme: vi.fn<(fort: string) => Promise<unknown>>(),
}));

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  fetchServices: vi.fn(() => new Promise(() => {})),
  fetchFortTheme: api.fetchFortTheme,
}));
vi.mock('./notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./notifications')>()),
  fetchNotifications: vi.fn(() => Promise.resolve()),
}));
// No shell WebSocket in tests.
vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isAndroid: () => true,
}));

import { startPolling, stopPolling } from './services';
import { resetToFortDefault, resolvedTheme, setPreset } from './theme-knobs';

const html = () => document.documentElement;
const pylon = (name: string) => ({ name, local: false, pylon: `https://${name}.example` });
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('fort theme', () => {
  beforeEach(() => {
    savedSettings.clear();
    api.fetchFortTheme.mockReset();
    resetToFortDefault();
  });
  afterEach(() => stopPolling());

  it('applies the theme of a Pylon fort', async () => {
    api.fetchFortTheme.mockResolvedValue({ theme: 'dune' });
    startPolling('alpha', pylon('alpha'));
    await flush();
    expect(api.fetchFortTheme).toHaveBeenCalledWith('alpha');
    expect(resolvedTheme().theme).toBe('dune');
    expect(html().getAttribute('data-void-theme')).toBe('dune');
  });

  it('does not fetch for a fort without Pylon', async () => {
    startPolling('local', { name: 'local', local: true });
    await flush();
    expect(api.fetchFortTheme).not.toHaveBeenCalled();
    expect(resolvedTheme().theme).toBe('aurora');
  });

  it('clears the previous fort theme on a fort switch', async () => {
    api.fetchFortTheme.mockResolvedValueOnce({ theme: 'dune' });
    startPolling('alpha', pylon('alpha'));
    await flush();
    expect(resolvedTheme().theme).toBe('dune');

    // The next fort has no theme (204 -> null) and is still loading.
    let answer!: (v: unknown) => void;
    api.fetchFortTheme.mockReturnValueOnce(new Promise((r) => (answer = r)));
    startPolling('beta', pylon('beta'));
    expect(resolvedTheme().theme).toBe('aurora');
    answer(null);
    await flush();
    expect(resolvedTheme().theme).toBe('aurora');
  });

  it('clears the previous fort theme when switching to a non-Pylon fort', async () => {
    api.fetchFortTheme.mockResolvedValueOnce({ theme: 'dune' });
    startPolling('alpha', pylon('alpha'));
    await flush();
    startPolling('local', { name: 'local', local: true });
    expect(resolvedTheme().theme).toBe('aurora');
    expect(api.fetchFortTheme).toHaveBeenCalledTimes(1);
  });

  it('ignores a theme that arrives after the fort was switched', async () => {
    let late!: (v: unknown) => void;
    api.fetchFortTheme.mockReturnValueOnce(new Promise((r) => (late = r)));
    startPolling('alpha', pylon('alpha'));
    api.fetchFortTheme.mockResolvedValueOnce(null);
    startPolling('beta', pylon('beta'));
    late({ theme: 'dune' });
    await flush();
    expect(resolvedTheme().theme).toBe('aurora');
  });

  it('refetches on the same fort without fort info (after sign-in)', async () => {
    api.fetchFortTheme.mockResolvedValueOnce(null).mockResolvedValueOnce({ theme: 'orbit' });
    startPolling('alpha', pylon('alpha'));
    await flush();
    startPolling('alpha');
    await flush();
    expect(api.fetchFortTheme).toHaveBeenCalledTimes(2);
    expect(resolvedTheme().theme).toBe('orbit');
  });

  it('resets to the fetched fort theme', async () => {
    api.fetchFortTheme.mockResolvedValue({ theme: 'dune', knobs: { 'accent-hue': 30 } });
    startPolling('alpha', pylon('alpha'));
    await flush();
    setPreset('paper');
    expect(resolvedTheme().theme).toBe('paper');
    resetToFortDefault();
    expect(resolvedTheme()).toMatchObject({ theme: 'dune', knobs: { '--void-accent-hue': '30' } });
  });

  it('only applies the payload through parseKnobs', async () => {
    api.fetchFortTheme.mockResolvedValue({ theme: 'nope', knobs: { '--void-accent-hue': 'red;}body{x:y' } });
    startPolling('alpha', pylon('alpha'));
    await flush();
    expect(resolvedTheme()).toMatchObject({ theme: 'aurora', knobs: {} });
  });
});

describe('direct forts (OIDC session)', () => {
  const direct = { ...pylon('home'), local: true, direct: true };
  let setIntervalSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    api.fetchFortTheme.mockReset();
    resetToFortDefault();
    setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
  });
  afterEach(() => {
    stopPolling();
    setIntervalSpy.mockRestore();
  });

  it('applies the fort theme', async () => {
    api.fetchFortTheme.mockResolvedValue({ theme: 'dune' });
    startPolling('home', direct);
    await flush();
    expect(api.fetchFortTheme).toHaveBeenCalledWith('home');
    expect(resolvedTheme().theme).toBe('dune');
  });

  it('keeps the local poll interval, as nothing pushes service changes', () => {
    api.fetchFortTheme.mockResolvedValue(null);
    startPolling('home', direct);
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), 30_000);
    startPolling('alpha', pylon('alpha'));
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), 120_000);
  });

  it('applies the fort theme once the fort info arrives after sign-in', async () => {
    api.fetchFortTheme.mockResolvedValue({ theme: 'dune' });
    // Fresh launch: no session yet, so `/api/forts` has no entry for the fort.
    startPolling('home');
    await flush();
    expect(api.fetchFortTheme).not.toHaveBeenCalled();
    // After sign-in the shell refetches `/api/forts` and passes the info.
    startPolling('home', direct);
    await flush();
    expect(api.fetchFortTheme).toHaveBeenCalledWith('home');
    expect(resolvedTheme().theme).toBe('dune');
  });

  it('keeps the poll interval of the fort info when restarted without it', () => {
    api.fetchFortTheme.mockResolvedValue(null);
    startPolling('home', direct);
    startPolling('home');
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), 30_000);
    expect(api.fetchFortTheme).toHaveBeenCalledTimes(2);
    startPolling('alpha', pylon('alpha'));
    startPolling('alpha');
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), 120_000);
  });
});

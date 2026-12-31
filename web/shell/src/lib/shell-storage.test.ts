// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeHost } from './host.fixture';

const nativeOpen = XMLHttpRequest.prototype.open;
// Every launch loads the modules again: the listeners of the ones before must go.
const listeners: Array<[string, EventListenerOrEventListenerObject]> = [];
let go: FakeHost;
beforeEach(() => {
  go = new FakeHost();
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, 'addEventListener').mockImplementation(
    (type: string, fn: EventListenerOrEventListenerObject, opts?: boolean | AddEventListenerOptions) => {
      listeners.push([type, fn]);
      add(type, fn, opts);
    },
  );
});
const dropListeners = () => {
  for (const [type, fn] of listeners.splice(0)) window.removeEventListener(type, fn);
};
afterEach(() => {
  dropListeners();
  FakeHost.leave();
  XMLHttpRequest.prototype.open = nativeOpen;
  localStorage.clear();
  delete window.__WORKFORT_HOUR_CYCLE__;
  delete document.documentElement.dataset.hourCycle;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Starts the app as `index.tsx` does, up to loading the shell's modules. */
async function launch(boot = {}) {
  dropListeners();
  go.launch(boot);
  (await import('./host')).startHost();
  const storage = await import('./shell-storage');
  await storage.loadShellStorage();
  return storage.shellStorage;
}

/** The modules that keep the user's settings. */
async function shell() {
  const [theme, knobs, clock, sounds, notifications, location, preferences] = await Promise.all([
    import('../stores/theme'), import('../stores/theme-knobs'), import('./hour-cycle'), import('./notification-sounds'),
    import('../stores/notifications'), import('./last-location'), import('./preferences'),
  ]);
  await location.hydrateLastLocation();
  return { theme, knobs, clock, sounds, notifications, location, preferences };
}

const saved = (key: string, value: string | undefined) => vi.waitFor(() => expect(go.settings.get(key)).toBe(value));

describe('on a loopback host', () => {
  it('keeps every setting over a restart with a new origin', async () => {
    await launch({ hourCycle: 'h12' });
    let s = await shell();
    expect([s.theme.theme(), s.theme.handedness(), s.theme.textScale(), s.clock.clockPreference()]).toEqual(['dark', 'right', 1, 'system']);

    s.theme.applyTheme('light');
    s.theme.applyHandedness('left');
    s.theme.applyTextScale(1.35);
    s.knobs.setPreset('paper');
    s.clock.setClockPreference('h23');
    s.sounds.setAppSoundMode('sharkfin', 'muted');
    s.notifications.setQuietHours(true, '21:15', '06:45');
    s.location.recordLocation('/forts/home/chat', '?channel=ops');
    void s.preferences.patchPreference('scope', { sidebarWidths: { chat: 312 } });
    await vi.waitFor(() => expect([...go.settings.keys()].sort()).toEqual([
      'wf-clock', 'wf-handedness', 'wf-last-location-v1', 'wf-notification-prefs', 'wf-notification-sounds',
      'wf-notification-sounds-unmuted', 'wf-text-scale', 'wf-theme', 'wf-void-theme', 'workfort:prefs::scope',
    ]));
    expect(localStorage.length).toBe(0);

    await launch({ hourCycle: 'h12' });
    s = await shell();
    s.clock.installHourCycle();
    expect([s.theme.theme(), s.theme.handedness(), s.theme.textScale(), s.clock.clockPreference()]).toEqual(['light', 'left', 1.35, 'h23']);
    expect(s.knobs.resolvedTheme().theme).toBe('paper');
    expect(window.__WORKFORT_HOUR_CYCLE__).toBe('h23');
    expect(s.sounds.appSoundMode('sharkfin')).toBe('muted');
    expect(s.notifications.notificationPrefs()).toMatchObject({ quietHoursEnabled: true, quietStart: '21:15', quietEnd: '06:45' });
    expect(s.location.savedSubRoute('home')).toBe('/chat?channel=ops');
    expect(s.preferences.getPreference('scope')).toEqual({ sidebarWidths: { chat: 312 } });
  });

  it('keeps the touch interface over a restart, and sets it as the settings load', async () => {
    const attribute = () => document.documentElement.getAttribute('data-void-touch');
    await launch();
    let { theme } = await shell();
    expect([theme.touchInterface(), attribute()]).toEqual([false, null]);
    theme.applyTouchInterface(true);
    await saved('wf-touch', 'on');
    expect([localStorage.length, sessionStorage.getItem('wf-touch')]).toEqual([0, null]);

    document.documentElement.removeAttribute('data-void-touch');
    await launch();
    ({ theme } = await shell());
    expect([theme.touchInterface(), attribute()]).toEqual([true, 'on']);
    theme.applyTouchInterface(false);
    expect(attribute()).toBeNull();
    await saved('wf-touch', undefined);
  });

  it.each([['h12', 'h12'], ['h23', 'h23'], ['system', 'h12']] as const)('clock format %s gives %s', async (choice, shown) => {
    await launch({ hourCycle: 'h12' });
    const { clock } = await shell();
    clock.installHourCycle();
    clock.setClockPreference(choice);
    expect(window.__WORKFORT_HOUR_CYCLE__).toBe(shown);
    expect(document.documentElement.dataset.hourCycle).toBe(shown);
    await saved('wf-clock', choice === 'system' ? undefined : choice);
  });

  it('keeps the look for the first paint of the next load in this window', async () => {
    sessionStorage.clear();
    const storage = await launch();
    storage.setItem('wf-theme', 'light');
    storage.setItem('wf-void-theme', '{"theme":"paper"}');
    storage.setItem('wf-clock', 'h23');
    expect({ ...sessionStorage }).toEqual({ 'wf-theme': 'light', 'wf-void-theme': '{"theme":"paper"}' });
    storage.removeItem('wf-void-theme');
    expect({ ...sessionStorage }).toEqual({ 'wf-theme': 'light' });
    await saved('wf-theme', 'light');
    sessionStorage.clear();
    await launch();
    expect(sessionStorage.getItem('wf-theme')).toBe('light');
  });

  it('sends changes in order, one request at a time, and removals', async () => {
    const storage = await launch();
    storage.setItem('k', '1');
    storage.setItem('k', '2');
    storage.setItem('k', '3');
    storage.setItem('other', 'x');
    storage.setItem('other', 'x');
    expect(storage.getItem('k')).toBe('3');
    await saved('k', '3');
    expect(go.calls('set_shell_preferences')).toEqual([{ changes: { k: '1' } }, { changes: { k: '3', other: 'x' } }]);
    storage.removeItem('k');
    storage.removeItem('never-there');
    expect(storage.getItem('k')).toBeNull();
    await saved('k', undefined);
    expect(go.calls('set_shell_preferences')).toHaveLength(3);
  });

  it('tries again after a failure, with the newest value', async () => {
    const storage = await launch();
    vi.useFakeTimers();
    go.failing = 422;
    storage.setItem('k', 'old');
    await vi.advanceTimersByTimeAsync(10);
    storage.setItem('k', 'new');
    await vi.advanceTimersByTimeAsync(10);
    expect(go.settings.size).toBe(0);
    go.failing = null;
    await vi.advanceTimersByTimeAsync(2000);
    expect(go.settings.get('k')).toBe('new');
  });

  it('sends what is left when the page goes away', async () => {
    const storage = await launch();
    go.fetch.mockImplementationOnce(() => new Promise(() => {}));
    storage.setItem('a', '1');
    storage.setItem('b', '2');
    window.dispatchEvent(new Event('pagehide'));
    await saved('b', '2');
  });

  it('refuses a value that the host would refuse, without holding up the others', async () => {
    const storage = await launch();
    expect(() => storage.setItem('big', 'x'.repeat(64 * 1024 + 1))).toThrow(RangeError);
    storage.setItem('small', 'x');
    await saved('small', 'x');
    expect(go.settings.has('big')).toBe(false);
  });

  it('starts with defaults when the settings cannot be read, and does not store those', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    go.settings.set('wf-theme', 'light');
    go.failing = 500;
    await launch();
    go.failing = null;
    const { theme } = await shell();
    expect(theme.theme()).toBe('dark');
    await new Promise((r) => setTimeout(r, 20));
    expect(go.settings.get('wf-theme')).toBe('light');
    expect(error).toHaveBeenCalledWith('Your settings could not be loaded');
  });
});

describe('elsewhere', () => {
  it('uses localStorage in the browser', async () => {
    vi.resetModules();
    localStorage.setItem('wf-theme', 'light');
    const { loadShellStorage, shellStorage } = await import('./shell-storage');
    await loadShellStorage();
    expect(shellStorage.getItem('wf-theme')).toBe('light');
    shellStorage.setItem('wf-clock', 'h12');
    shellStorage.removeItem('wf-theme');
    expect([localStorage.getItem('wf-clock'), localStorage.getItem('wf-theme')]).toEqual(['h12', null]);
  });

  it('starts with defaults where localStorage is null, as in the Android window of sudo requests', async () => {
    vi.resetModules();
    vi.stubGlobal('localStorage', null);
    try {
      const { applyTheme, theme } = await import('../stores/theme');
      expect(theme()).toBe('dark');
      applyTheme('light');
      expect(theme()).toBe('light');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

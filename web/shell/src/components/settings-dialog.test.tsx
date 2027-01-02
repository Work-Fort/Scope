import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import SettingsDialog from './settings-dialog';
import { crowdedLines, plainWordButtons } from '../lib/settings-rules.fixture';
import { clockPreference, setClockPreference } from '../lib/hour-cycle';
import { isShellBusyForReload } from '../lib/updates';
import {
  applyHandedness, applyTextScale, applyTheme, applyTouchInterface, handedness, textScale, theme, touchInterface,
} from '../stores/theme';

type Control = HTMLElement & { value: unknown };

describe('SettingsDialog', () => {
  let dispose: (() => void) | undefined;

  const mount = (initialTab?: 'general' | 'notifications' | 'theme' | 'about') => {
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <SettingsDialog open initialTab={initialTab} onClose={() => {}} />, root);
  };
  const segmented = (label: string) =>
    document.querySelector(`void-segmented-control[aria-label="${label}"]`) as Control;
  const segments = (label: string) =>
    [...segmented(label).children].map((el) => [(el as Control).value ?? el.getAttribute('value'), el.textContent]);
  const textSize = () => document.querySelector('void-number-input') as Control;
  /** What the component does when the user changes it. */
  const change = (el: Control, value: unknown) => {
    el.value = value;
    el.dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { value } }));
    flush();
  };

  beforeEach(() => {
    applyTheme('dark');
    applyHandedness('right');
    applyTextScale(1);
    setClockPreference('system');
    applyTouchInterface(false);
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
    delete window.WorkFortAndroid;
    vi.unstubAllGlobals();
  });

  it('shows the stored values', () => {
    applyTheme('light');
    applyHandedness('left');
    applyTextScale(1.35);
    setClockPreference('h23');
    mount();
    expect(segmented('Color scheme').value).toBe('light');
    expect(segmented('Menu side').value).toBe('left');
    expect(segmented('Clock format').value).toBe('h23');
    expect(textSize().value).toBe(135);
  });

  it('sets Theme, Clock and Menu side directly and persists them', () => {
    mount();
    expect(segments('Color scheme')).toEqual([['light', 'Light'], ['dark', 'Dark']]);
    change(segmented('Color scheme'), 'light');
    expect(theme()).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(localStorage.getItem('wf-theme')).toBe('light');

    expect(segments('Clock format')).toEqual([['system', 'System'], ['h12', '12-hour'], ['h23', '24-hour']]);
    change(segmented('Clock format'), 'h23');
    expect(clockPreference()).toBe('h23');
    expect(localStorage.getItem('wf-clock')).toBe('h23');
    change(segmented('Clock format'), 'system');
    expect(localStorage.getItem('wf-clock')).toBeNull();

    expect(segments('Menu side')).toEqual([['left', 'Left'], ['right', 'Right']]);
    change(segmented('Menu side'), 'left');
    expect(handedness()).toBe('left');
    expect(localStorage.getItem('wf-handedness')).toBe('left');
  });

  it('sets the text size in 5% steps from 80 to 180', () => {
    mount();
    expect(textSize()).toMatchObject({ min: 80, max: 180, step: 5 });
    change(textSize(), 150);
    expect(textScale()).toBe(1.5);
    expect(localStorage.getItem('wf-text-scale')).toBe('1.50');
    change(textSize(), 100);
    expect(textScale()).toBe(1);
    expect(localStorage.getItem('wf-text-scale')).toBeNull();
  });

  describe('Touch interface', () => {
    const toggle = () => document.querySelector<HTMLElement & { checked: boolean }>('void-switch[aria-label="Touch interface"]');
    const flip = (checked: boolean) => {
      toggle()!.checked = checked;
      toggle()!.dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { checked } }));
      flush();
    };
    const attribute = () => document.documentElement.getAttribute('data-void-touch');

    it('is off by default, between Text zoom and Menu side, with the approved words', () => {
      mount();
      expect(toggle()!.checked).toBe(false);
      expect(attribute()).toBeNull();
      const rows = [...document.querySelectorAll('void-tabs-content[value="general"] void-row-text')]
        .map((row) => [...row.children].map((el) => el.textContent!.trim()));
      const at = rows.findIndex(([title]) => title === 'Touch interface');
      expect(rows.slice(at - 1, at + 2)).toEqual([
        ['Text zoom'],
        ['Touch interface', 'Makes buttons, lists and menus bigger, so they are easy to hit with a finger.'],
        ['Menu side'],
      ]);
    });

    it('switches <html> at once, and keeps nothing in the browser', () => {
      mount();
      flip(true);
      expect(touchInterface()).toBe(true);
      expect(attribute()).toBe('on');
      expect([localStorage.getItem('wf-touch'), sessionStorage.getItem('wf-touch')]).toEqual([null, null]);
      flip(false);
      expect(touchInterface()).toBe(false);
      expect(attribute()).toBeNull();
    });

    it('is hidden where the main pointer is a finger, and follows a change of it', () => {
      let coarse = true;
      const listeners = new Set<(e: { matches: boolean }) => void>();
      vi.stubGlobal('matchMedia', (query: string) => ({
        get matches() { return query === '(pointer: coarse)' && coarse; },
        addEventListener: (_: string, fn: (e: { matches: boolean }) => void) => query === '(pointer: coarse)' && listeners.add(fn),
        removeEventListener: (_: string, fn: (e: { matches: boolean }) => void) => listeners.delete(fn),
      }));
      mount();
      expect(toggle()).toBeNull();
      expect(segmented('Menu side')).toBeTruthy();
      coarse = false;
      for (const fn of listeners) fn({ matches: false });
      flush();
      expect(toggle()).not.toBeNull();
      dispose!();
      dispose = undefined;
      expect(listeners.size).toBe(0);
    });
  });

  it('shows the live text size after an off-step or cleared entry', () => {
    mount();
    change(textSize(), 101);
    expect(textScale()).toBe(1);
    expect(textSize().value).toBe(100);
    change(textSize(), null);
    expect(textScale()).toBe(1);
    expect(textSize().value).toBe(100);
  });

  it('follows a change made elsewhere', () => {
    mount();
    applyTextScale(1.2);
    flush();
    expect(textSize().value).toBe(120);
  });

  it('holds back an MFE auto-reload while open', () => {
    mount();
    const dialog = document.querySelector('void-dialog.settings') as HTMLElement & { open: boolean };
    // Elements are not registered in jsdom; void-dialog reflects `open` itself.
    expect(dialog.open).toBe(true);
    expect(isShellBusyForReload()).toBe(false);
    dialog.toggleAttribute('open', dialog.open);
    expect(isShellBusyForReload()).toBe(true);
    dialog.toggleAttribute('open', false);
    expect(isShellBusyForReload()).toBe(false);
  });

  it('splits General and Theme into tabs and builds the Theme tab when shown', () => {
    mount();
    const tabs = document.querySelector('void-tabs') as Control;
    const triggers = [...tabs.querySelectorAll('void-tabs-trigger')].map((t) => [t.getAttribute('value'), t.textContent]);
    expect(triggers).toEqual([
      ['general', 'General'],
      ['forts', 'Forts'],
      ['notifications', 'Notifications'],
      ['theme', 'Theme'],
      ['access', 'Access'],
      ['about', 'About'],
    ]);
    expect(tabs.value).toBe('general');
    expect(segmented('Color scheme')).toBeTruthy();
    // Names that do not clash with the Theme tab or its Text size knob.
    const labels = [...document.querySelectorAll('void-tabs-content[value="general"] void-row-text > span')]
      .map((s) => s.textContent);
    expect(labels).toEqual(expect.arrayContaining(['Color scheme', 'Text zoom']));
    expect(labels).not.toContain('Theme');
    expect(labels).not.toContain('Text size');
    expect(textSize().getAttribute('label') ?? (textSize() as unknown as { label: string }).label).toBe('Text zoom');
    expect(document.querySelector('.theme-settings')).toBeNull();
    // A control's own void-change bubbles through the tabs: not a tab switch.
    change(segmented('Menu side'), 'left');
    expect(tabs.value).toBe('general');
    change(tabs, 'theme');
    expect(document.querySelector('.theme-settings')).not.toBeNull();
    expect(document.querySelector('select[aria-label="Preset"]')).not.toBeNull();
  });

  it('borders every button with a word, and keeps a line at four controls or fewer, on the tabs that need no router', () => {
    mount();
    const tabs = document.querySelector('void-tabs') as Control;
    for (const value of ['general', 'forts', 'notifications', 'theme', 'about']) {
      change(tabs, value);
      const panel = document.querySelector(`void-tabs-content[value="${value}"]`)!;
      expect(panel.querySelector('.settings-panel')!.childElementCount, value).toBeGreaterThan(0);
      expect(plainWordButtons(panel), value).toEqual([]);
      expect(crowdedLines(panel), value).toEqual([]);
    }
  });

  it('builds the Notifications tab when shown', () => {
    mount();
    const tabs = document.querySelector('void-tabs') as Control;
    expect(document.querySelector('void-tabs-content[value="notifications"] void-rows')).toBeNull();
    change(tabs, 'notifications');
    expect(tabs.value).toBe('notifications');
    expect(document.querySelector('void-tabs-content[value="notifications"] void-rows')).not.toBeNull();
  });

  it('builds the About tab when shown', () => {
    mount();
    const tabs = document.querySelector('void-tabs') as Control;
    expect(document.querySelector('.about-settings')).toBeNull();
    change(tabs, 'about');
    expect(tabs.value).toBe('about');
    expect(document.querySelector('void-tabs-content[value="about"] .about-settings')).not.toBeNull();
    expect(document.querySelector('[data-about="scope-version"]')?.textContent).toBe('dev');
  });

  it('opens on the tab it is given', () => {
    mount('about');
    flush();
    const tabs = document.querySelector('void-tabs') as Control;
    expect(tabs.value).toBe('about');
    expect(document.querySelector('.about-settings')).not.toBeNull();
  });
});

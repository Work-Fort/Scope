import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import SettingsDialog from './settings-dialog';
import { initDictation } from '../lib/dictation';
import { clockPreference, setClockPreference } from '../lib/hour-cycle';
import { isShellBusyForReload } from '../lib/updates';
import { applyHandedness, applyTextScale, applyTheme, handedness, textScale, theme } from '../stores/theme';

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
  const voice = () => document.querySelector<HTMLSelectElement>('select[aria-label="Voice model"]');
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
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
    delete window.WorkFortAndroid;
  });

  it('shows the stored values', () => {
    applyTheme('light');
    applyHandedness('left');
    applyTextScale(1.35);
    setClockPreference('h23');
    mount();
    expect(segmented('Colour scheme').value).toBe('light');
    expect(segmented('Menu side').value).toBe('left');
    expect(segmented('Clock').value).toBe('h23');
    expect(textSize().value).toBe(135);
  });

  it('sets Theme, Clock and Menu side directly and persists them', () => {
    mount();
    expect(segments('Colour scheme')).toEqual([['light', 'Light'], ['dark', 'Dark']]);
    change(segmented('Colour scheme'), 'light');
    expect(theme()).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(localStorage.getItem('wf-theme')).toBe('light');

    expect(segments('Clock')).toEqual([['system', 'System'], ['h12', '12h'], ['h23', '24h']]);
    change(segmented('Clock'), 'h23');
    expect(clockPreference()).toBe('h23');
    expect(localStorage.getItem('wf-clock')).toBe('h23');
    change(segmented('Clock'), 'system');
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

  it('hides Voice model without native dictation', () => {
    mount();
    expect(voice()).toBeNull();
  });

  it('lists every voice model, shows the current one and sets it directly', () => {
    const setWhisperModel = vi.fn((model: string) => {
      window.dispatchEvent(new CustomEvent('workfort:dictation-state', { detail: { model } }));
    });
    window.WorkFortAndroid = {
      startDictation: () => {},
      setWhisperModel,
    } as unknown as typeof window.WorkFortAndroid;
    initDictation();
    mount();
    expect([...voice()!.options].map((o) => o.value)).toEqual(['live.en', 'tiny.en', 'base.en', 'small.en']);
    expect(voice()!.value).toBe('live.en');

    voice()!.value = 'base.en';
    voice()!.dispatchEvent(new Event('change', { bubbles: true }));
    expect(setWhisperModel).toHaveBeenCalledWith('base.en');
    expect(voice()!.value).toBe('base.en');

    // The app reports another model: the select follows.
    setWhisperModel('tiny.en');
    flush();
    expect(voice()!.value).toBe('tiny.en');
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
      ['notifications', 'Notifications'],
      ['theme', 'Theme'],
      ['about', 'About'],
    ]);
    expect(tabs.value).toBe('general');
    expect(segmented('Colour scheme')).toBeTruthy();
    // Names that do not clash with the Theme tab or its Text size knob.
    const labels = [...document.querySelectorAll('void-tabs-content[value="general"] void-row-text > span')]
      .map((s) => s.textContent);
    expect(labels).toEqual(expect.arrayContaining(['Colour scheme', 'Text zoom']));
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

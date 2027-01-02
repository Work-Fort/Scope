import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from '../lib/saved-settings.fixture';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import knobsJson from '@voidable/theme/knobs.json';

type Control = HTMLElement & { value: unknown; disabled?: boolean; checked?: boolean };

describe('ThemeSettings', () => {
  let dispose: (() => void) | undefined;
  let store: typeof import('../stores/theme-knobs');

  beforeEach(async () => {
    savedSettings.clear();
    document.documentElement.removeAttribute('style');
    vi.resetModules();
    store = await import('../stores/theme-knobs');
    store.installTheme(null);
    const { default: ThemeSettings } = await import('./theme-settings');
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <ThemeSettings />, root);
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
  });

  const knob = (name: string) => document.querySelector(`[data-knob="${name}"]`) as Control;
  const button = (label: string) =>
    [...document.querySelectorAll('void-button')].find((b) => b.textContent?.trim() === label) as unknown as Control;
  const preset = () => document.querySelector<HTMLSelectElement>('select[aria-label="Preset"]')!;
  const fire = (el: Element, type: string, detail: unknown) => {
    el.dispatchEvent(new CustomEvent(type, { bubbles: true, detail }));
    flush();
  };

  it('generates one control per knob from knobs.json, grouped', () => {
    for (const k of knobsJson.knobs) {
      const el = knob(k.name);
      expect(el, k.name).toBeTruthy();
      expect(el.closest('[data-group]')?.getAttribute('data-group')).toBe(k.group);
      if (k.type === 'fontFamily') {
        expect(el.tagName).toBe('VOID-SELECT');
        const labels = [...el.querySelectorAll('option')].map((o) => o.textContent);
        const stacks = (knobsJson.fontStacks as Record<string, Record<string, { label: string }>>)[k.name];
        expect(labels).toEqual(Object.values(stacks).map((s) => s.label));
      } else {
        expect(el.tagName).toBe('VOID-SLIDER');
        expect(el).toMatchObject({ min: k.min, max: k.max, step: k.step });
      }
    }
    const headings = [...document.querySelectorAll('.theme-settings h3')].map((h) => h.textContent);
    expect(headings).toEqual([...knobsJson.groups.map((g) => (g.id === 'colour' ? 'Color' : g.label)), 'Import and export']);
    expect([...preset().options].map((o) => o.value)).toEqual(Object.keys(knobsJson.themes));
    expect(preset().value).toBe('aurora');
  });

  it('fills the controls from a picked preset', () => {
    expect(knob('--void-accent-hue').value).toBe(162);
    preset().value = 'dune';
    preset().dispatchEvent(new Event('change', { bubbles: true }));
    flush();
    expect(knob('--void-accent-hue').value).toBe(40);
    expect(knob('--void-density').value).toBe(1.12);
    expect(knob('--void-radius').value).toBe(10);
    expect(document.documentElement.getAttribute('data-void-theme')).toBe('dune');
  });

  it('previews a slider live and sets it on release', () => {
    fire(knob('--void-accent-hue'), 'void-input', { value: 90 });
    expect(document.documentElement.style.getPropertyValue('--void-accent-hue')).toBe('90');
    fire(knob('--void-accent-hue'), 'void-change', { value: 95 });
    expect(store.userOverride()?.knobs).toEqual({ '--void-accent-hue': '95' });
  });

  it('enables Undo and Reset only when there is something to undo or reset', () => {
    expect(button('Undo').disabled).toBe(true);
    expect(button('Reset to Fort default').disabled).toBe(true);

    fire(knob('--void-accent-hue'), 'void-change', { value: 20 });
    expect(button('Undo').disabled).toBe(false);
    expect(button('Reset to Fort default').disabled).toBe(false);

    fire(button('Undo'), 'void-click', {});
    expect(knob('--void-accent-hue').value).toBe(162);
    expect(button('Undo').disabled).toBe(true);
    expect(button('Reset to Fort default').disabled).toBe(true);

    fire(knob('--void-accent-hue'), 'void-change', { value: 20 });
    fire(button('Reset to Fort default'), 'void-click', {});
    expect(store.userOverride()).toBeNull();
    expect(button('Reset to Fort default').disabled).toBe(true);
    expect(button('Undo').disabled).toBe(false);
  });

  it('sets the skin separately from the preset', () => {
    const skin = document.querySelector('void-segmented-control[aria-label="Skin"]') as Control;
    expect(skin.value).toBe('none');
    fire(skin, 'void-change', { value: 'slab' });
    expect(document.documentElement.getAttribute('data-void-skin')).toBe('slab');
    expect(store.resolvedTheme().knobs).toEqual({});
  });

  // jsdom does no layout, so this checks what the layout depends on: the Skin
  // row holds the same text whichever skin is on (every description, stacked
  // in one cell by global.css), and only which one shows changes. Its size,
  // and so where the control sits, cannot change with the choice.
  it('keeps the Skin row text the same for None, Loft and Slab', () => {
    const skin = document.querySelector('void-segmented-control[aria-label="Skin"]') as Control;
    const row = skin.closest('void-row')!;
    const notes = () => [...row.querySelectorAll('[data-skin-note]')];
    const shown = () => notes().filter((n) => n.hasAttribute('data-shown')).map((n) => n.getAttribute('data-skin-note'));
    const text = row.querySelector('void-row-text')!.textContent;
    expect(notes().map((n) => n.getAttribute('data-skin-note'))).toEqual(['none', ...knobsJson.skins.map((s) => s.id)]);
    expect(shown()).toEqual(['none']);
    for (const s of [...knobsJson.skins.map((k) => k.id), 'none']) {
      fire(skin, 'void-change', { value: s });
      expect(row.querySelector('void-row-text')!.textContent).toBe(text);
      expect(shown()).toEqual([s]);
      for (const n of notes()) expect(n.getAttribute('aria-hidden')).toBe(n.hasAttribute('data-shown') ? 'false' : 'true');
    }
  });

  it('imports a link and shows what was rejected', () => {
    const area = document.querySelector('void-textarea') as Control;
    fire(area, 'void-input', { value: 'https://voidable.dev/theme/?theme=iris&accent-hue=abc' });
    fire(button('Import'), 'void-click', {});
    expect(store.resolvedTheme().theme).toBe('iris');
    const alert = document.querySelector('.theme-settings__rejected')!;
    expect(alert.textContent).toContain('accent-hue');
    expect(alert.textContent).toContain('not a number');
  });

  it('shows each slider value in a value column, rounded to its step, with its unit', () => {
    const value = (name: string) =>
      document.querySelector(`[data-knob-value="${name}"]`)?.textContent;
    for (const k of knobsJson.knobs) {
      if (k.type === 'fontFamily') continue;
      expect(value(k.name), k.name).toBeTruthy();
    }
    expect(value('--void-radius')).toBe('8 px'); // aurora's radius
    expect(value('--void-font-size')).toBe('0.875 rem');
    // A float-noisy slider value is shown rounded; the slider keeps its value.
    fire(knob('--void-contrast'), 'void-change', { value: 0.30000000000000004 });
    expect(value('--void-contrast')).toBe('0.3');
    expect(knob('--void-contrast').value).toBe(Number.parseFloat(store.resolvedTheme().values['--void-contrast']));
    const width = (document.querySelector('.theme-settings') as HTMLElement).style
      .getPropertyValue('--theme-settings-value-width');
    expect(width).toMatch(/^\d+ch$/);
  });

  it('keeps Undo and Reset in a toolbar above the knob list', () => {
    const toolbar = document.querySelector('.theme-settings__toolbar')!;
    expect(toolbar).toBe(document.querySelector('.theme-settings')!.firstElementChild);
    expect([...toolbar.querySelectorAll('void-button')].map((b) => b.textContent?.trim()))
      .toEqual(['Undo', 'Reset to Fort default']);
  });
});

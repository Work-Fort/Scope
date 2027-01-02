import { beforeEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from '../lib/saved-settings.fixture';

type Store = typeof import('./theme-knobs');

const KEY = 'wf-void-theme';
const html = () => document.documentElement;

/** A fresh copy of the store, as on a page load. */
async function load(): Promise<Store> {
  vi.resetModules();
  const store = await import('./theme-knobs');
  store.installTheme(null);
  return store;
}

describe('theme knobs store', () => {
  beforeEach(() => {
    savedSettings.clear();
    html().removeAttribute('style');
    html().removeAttribute('data-void-skin');
    html().setAttribute('data-void-theme', 'aurora');
  });

  describe('resolveTheme (layering)', () => {
    it('is plain aurora with no fort theme and no override', async () => {
      const { resolveTheme, presetValues } = await load();
      const r = resolveTheme(null, null);
      expect(r).toMatchObject({ theme: 'aurora', skin: undefined, knobs: {} });
      expect(r.values).toEqual(presetValues('aurora'));
      expect(r.values['--void-accent-hue']).toBe('162');
      // A knob aurora does not set falls back to Voidable's default.
      expect(r.values['--void-anim-scale']).toBe('1');
    });

    it('puts the fort theme over the defaults and the user over the fort', async () => {
      const { resolveTheme } = await load();
      const fort = { theme: 'dune', skin: 'slab', knobs: { 'accent-hue': 100, '--void-radius': '2px' } };
      expect(resolveTheme(null, fort)).toMatchObject({
        theme: 'dune',
        skin: 'slab',
        knobs: { '--void-accent-hue': '100', '--void-radius': '2px' },
      });
      const r = resolveTheme({ knobs: { '--void-accent-hue': '300' }, skin: 'none' }, fort);
      expect(r).toMatchObject({ theme: 'dune', skin: undefined, knobs: { '--void-accent-hue': '300', '--void-radius': '2px' } });
      expect(r.values['--void-radius']).toBe('2px');
      expect(r.values['--void-density']).toBe('1.12'); // dune's
    });

    it("starts over from a user's preset, dropping the fort's knob changes", async () => {
      const { resolveTheme } = await load();
      const fort = { theme: 'dune', knobs: { 'accent-hue': 100 } };
      const r = resolveTheme({ theme: 'iris', knobs: {} }, fort);
      expect(r.theme).toBe('iris');
      expect(r.knobs).toEqual({});
    });

    it('sanitises an untrusted fort payload with parseKnobs', async () => {
      const { resolveTheme } = await load();
      const r = resolveTheme(null, {
        theme: 'nope',
        knobs: { 'accent-hue': 999, '--void-font-sans': 'x; } body { display: none', bogus: 1 },
        extra: true,
      });
      expect(r.theme).toBe('aurora');
      expect(r.knobs).toEqual({ '--void-accent-hue': '360' }); // clamped
      expect(resolveTheme(null, 'not json at all').knobs).toEqual({});
      expect(resolveTheme(null, 42).theme).toBe('aurora');
    });
  });

  it('reports what parseKnobs rejected', async () => {
    const { sanitize } = await load();
    const { override, rejected } = sanitize({ theme: 'dune', knobs: { 'accent-hue': 'red', 'not-a-knob': 1 } });
    expect(override).toEqual({ theme: 'dune', knobs: {} });
    expect(rejected.map((r) => r.key).sort()).toEqual(['accent-hue', 'not-a-knob']);
  });

  it('applies to <html> with data-void-theme kept, and leaves today\'s look alone with no override', async () => {
    const s = await load();
    expect(html().getAttribute('data-void-theme')).toBe('aurora');
    expect(html().getAttribute('style')).toBeNull();
    expect(html().hasAttribute('data-void-skin')).toBe(false);

    s.setPreset('dune');
    expect(html().getAttribute('data-void-theme')).toBe('dune');
    s.setSkin('loft');
    expect(html().getAttribute('data-void-skin')).toBe('loft');
    s.setKnob('--void-accent-hue', 210);
    expect(html().style.getPropertyValue('--void-accent-hue')).toBe('210');
    expect(s.resolvedTheme().values['--void-accent-hue']).toBe('210');
  });

  it('drops a knob set back to its preset value', async () => {
    const s = await load();
    s.setKnob('--void-accent-hue', 200);
    expect(s.userOverride()?.knobs).toEqual({ '--void-accent-hue': '200' });
    s.setKnob('--void-accent-hue', 162);
    expect(s.userOverride()).toBeNull();
  });

  it('ignores a knob value that is not valid', async () => {
    const s = await load();
    s.setKnob('--void-accent-hue', 'banana');
    expect(s.userOverride()).toBeNull();
    expect(s.canUndo()).toBe(false);
  });

  it('saves to the settings and loads it on the next start', async () => {
    let s = await load();
    s.setPreset('dune');
    s.setSkin('none');
    s.setKnob('--void-radius', '3px');
    expect(JSON.parse(savedSettings.getItem(KEY)!)).toEqual({
      theme: 'dune',
      skin: 'none',
      knobs: { '--void-radius': '3px' },
    });
    html().removeAttribute('style');
    s = await load();
    expect(s.userOverride()).toEqual({ theme: 'dune', skin: 'none', knobs: { '--void-radius': '3px' } });
    expect(html().getAttribute('data-void-theme')).toBe('dune');
    expect(html().style.getPropertyValue('--void-radius')).toBe('3px');
  });

  it('sanitises what it loads', async () => {
    savedSettings.setItem(KEY, JSON.stringify({ theme: 'dune', knobs: { 'accent-hue': '999', evil: 'x' } }));
    let s = await load();
    expect(s.userOverride()).toEqual({ theme: 'dune', knobs: { '--void-accent-hue': '360' } });
    savedSettings.setItem(KEY, '{not json');
    s = await load();
    expect(s.userOverride()).toBeNull();
    expect(html().getAttribute('data-void-theme')).toBe('aurora');
  });

  describe('undo and reset', () => {
    it('steps back through changes', async () => {
      const s = await load();
      expect(s.canUndo()).toBe(false);
      s.setPreset('dune');
      s.setKnob('--void-accent-hue', 10);
      s.setSkin('slab');
      s.undo();
      expect(s.userOverride()).toEqual({ theme: 'dune', knobs: { '--void-accent-hue': '10' } });
      s.undo();
      expect(s.userOverride()).toEqual({ theme: 'dune', knobs: {} });
      s.undo();
      expect(s.userOverride()).toBeNull();
      expect(savedSettings.getItem(KEY)).toBeNull();
      expect(s.canUndo()).toBe(false);
      s.undo(); // nothing left: no-op
      expect(s.userOverride()).toBeNull();
    });

    it('records one step for a whole slider drag', async () => {
      const s = await load();
      s.setKnob('--void-accent-hue', 100, true);
      s.setKnob('--void-accent-hue', 110, true);
      expect(html().style.getPropertyValue('--void-accent-hue')).toBe('110');
      expect(savedSettings.getItem(KEY)).toBeNull(); // not saved while dragging
      s.setKnob('--void-accent-hue', 120);
      expect(JSON.parse(savedSettings.getItem(KEY)!).knobs).toEqual({ '--void-accent-hue': '120' });
      s.undo();
      expect(s.userOverride()).toBeNull();
      expect(s.canUndo()).toBe(false);
    });

    it(`keeps at most ${50} entries`, async () => {
      const s = await load();
      expect(s.HISTORY_LIMIT).toBe(50);
      for (let i = 0; i < 60; i++) s.setKnob('--void-accent-hue', i);
      let steps = 0;
      while (s.canUndo()) {
        s.undo();
        steps++;
      }
      expect(steps).toBe(50);
      expect(s.userOverride()?.knobs).toEqual({ '--void-accent-hue': '9' });
    });

    it('resets to the fort default, clearing the saved override, and can be undone', async () => {
      const s = await load();
      expect(s.canReset()).toBe(false);
      s.setPreset('paper');
      expect(s.canReset()).toBe(true);
      s.resetToFortDefault();
      expect(s.userOverride()).toBeNull();
      expect(savedSettings.getItem(KEY)).toBeNull();
      expect(html().getAttribute('data-void-theme')).toBe('aurora');
      expect(s.canReset()).toBe(false);
      s.undo();
      expect(s.userOverride()?.theme).toBe('paper');
    });

    it('falls back to the fort theme on reset', async () => {
      const s = await load();
      s.setFortTheme({ theme: 'orbit' });
      s.setPreset('dune');
      s.resetToFortDefault();
      expect(html().getAttribute('data-void-theme')).toBe('orbit');
    });
  });

  describe('import and export', () => {
    it('imports a builder link', async () => {
      const s = await load();
      const res = s.importTheme('https://voidable.dev/theme/?theme=dune&accent-hue=12&radius=nope&screen=x');
      expect(res.applied).toBe(true);
      expect(res.rejected).toEqual([expect.objectContaining({ key: 'radius' })]);
      expect(s.resolvedTheme()).toMatchObject({ theme: 'dune', knobs: { '--void-accent-hue': '12' } });
    });

    it('imports JSON and round-trips the export', async () => {
      const s = await load();
      s.setPreset('console');
      s.setSkin('slab');
      s.setKnob('--void-rhythm', 1.3);
      const json = s.exportTheme();
      expect(JSON.parse(json)).toEqual({ theme: 'console', skin: 'slab', knobs: { '--void-rhythm': '1.3' } });
      s.resetToFortDefault();
      expect(s.importTheme(json)).toEqual({ applied: true, rejected: [] });
      expect(s.resolvedTheme()).toMatchObject({ theme: 'console', skin: 'slab', knobs: { '--void-rhythm': '1.3' } });
    });

    it('rejects bad input without changing anything', async () => {
      const s = await load();
      expect(s.importTheme('{oops')).toMatchObject({ applied: false, rejected: [{ reason: 'not valid JSON' }] });
      expect(s.importTheme('hello')).toMatchObject({ applied: false });
      expect(s.importTheme('{"theme":"nope"}').rejected[0].key).toBe('theme');
      expect(s.userOverride()).toBeNull();
      expect(s.canUndo()).toBe(false);
    });
  });

  it('scales the theme font size by the text size', async () => {
    const s = await load();
    s.setFontScale(1.2);
    expect(html().style.getPropertyValue('--void-font-size')).toBe('1.0500rem'); // 0.875 * 1.2
    s.setPreset('dune');
    expect(html().style.getPropertyValue('--void-font-size')).toBe('1.1250rem'); // 0.9375 * 1.2
    s.setFontScale(1);
    expect(html().style.getPropertyValue('--void-font-size')).toBe('');
    s.setKnob('--void-font-size', '1rem');
    expect(html().style.getPropertyValue('--void-font-size')).toBe('1rem');
  });

  describe('formatKnobValue', () => {
    it('rounds to the step precision and adds the unit', async () => {
      const { formatKnobValue } = await load();
      expect(formatKnobValue({ step: 1, unit: 'px' }, 10)).toBe('10 px');
      expect(formatKnobValue({ step: 1, unit: 'px' }, '9.6px')).toBe('10 px');
      expect(formatKnobValue({ step: 0.05, unit: '' }, 0.30000000000000004)).toBe('0.3');
      expect(formatKnobValue({ step: 0.001 }, 0.0041)).toBe('0.004');
      expect(formatKnobValue({ step: 0.03125, unit: 'rem' }, '0.9375rem')).toBe('0.9375 rem');
      expect(formatKnobValue({ step: 1e-7 }, 0.12345678)).toBe('0.1234568');
      expect(formatKnobValue({ step: 1 }, 'abc')).toBe('');
    });
  });
});

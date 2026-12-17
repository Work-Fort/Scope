import { For, Show, createSignal, type Component } from 'solid-js';
import type { RejectedKnob } from '@voidable/theme/knobs.js';
import type { ThemeName } from '@voidable/theme/names';
import { addToast } from '../stores/toasts';
import {
  FONT_STACKS,
  KNOBS,
  KNOB_GROUPS,
  SKINS,
  THEME_NAMES,
  canReset,
  canUndo,
  exportTheme,
  formatKnobValue,
  importTheme,
  resetToFortDefault,
  resolvedTheme,
  setKnob,
  setPreset,
  setSkin,
  undo,
  type Knob,
  type SkinChoice,
} from '../stores/theme-knobs';

const title = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const CUSTOM_FONT = '__custom';

const PILL_LABEL = 'Pill';

/** The description under "Skin" for each choice, `none` first. */
const SKIN_NOTES = [{ id: 'none', description: 'Plain Voidable structure.' }, ...SKINS];

/**
 * Width of the value column: the longest value any slider knob can show, so
 * the column lines up and never runs past the row.
 */
const VALUE_WIDTH = `${Math.max(
  PILL_LABEL.length,
  ...KNOBS.filter((k) => k.type !== 'fontFamily').flatMap((k) => {
    const min = k.min ?? 0;
    const max = k.max ?? 100;
    const step = k.step ?? 1;
    return [min, max, min + step, max - step].map((v) => formatKnobValue(k, v).length);
  }),
)}ch`;

/** A slider for a number or dimension knob, from its range in knobs.json. */
const KnobSlider: Component<{ knob: Knob }> = (props) => {
  const k = props.knob;
  const unit = k.unit ?? '';
  const raw = () => Number.parseFloat(resolvedTheme().values[k.name]);
  const isPill = () => !!k.pill && raw() >= k.pill.from;
  const send = (value: number, live: boolean) => setKnob(k.name, `${value}${unit}`, live);
  return (
    <div class="theme-settings__control">
      <void-slider
        aria-label={k.label}
        attr:data-knob={k.name}
        min={k.min ?? 0}
        max={k.max ?? 100}
        step={k.step ?? 1}
        disabled={isPill()}
        value={isPill() ? (k.max ?? 0) : raw()}
        on:void-input={(e: CustomEvent<{ value: number }>) => send(e.detail.value, true)}
        on:void-change={(e: CustomEvent<{ value: number }>) => send(e.detail.value, false)}
      />
      <output class="theme-settings__value" attr:data-knob-value={k.name}>
        {isPill() ? PILL_LABEL : formatKnobValue(k, raw())}
      </output>
      <Show when={k.pill}>
        {(pill) => (
          <void-switch
            size="sm"
            attr:data-knob-pill={k.name}
            checked={isPill()}
            on:void-change={(e: CustomEvent<{ checked: boolean }>) =>
              send(e.detail.checked ? pill().value : (k.max ?? 0), false)}
          >
            {PILL_LABEL}
          </void-switch>
        )}
      </Show>
    </div>
  );
};

/** A choice of the font stacks knobs.json lists for this knob. */
const KnobFont: Component<{ knob: Knob }> = (props) => {
  const k = props.knob;
  const stacks = Object.entries(FONT_STACKS[k.name] ?? {});
  const selected = () => {
    const css = resolvedTheme().values[k.name];
    return stacks.find(([, s]) => s.css === css)?.[0] ?? CUSTOM_FONT;
  };
  return (
    <void-select attr:data-knob={k.name}>
      <select
        aria-label={k.label}
        onChange={(e) => {
          const key = e.currentTarget.value;
          const stack = FONT_STACKS[k.name]?.[key];
          if (stack) setKnob(k.name, stack.css);
        }}
      >
        <For each={stacks}>
          {([key, s]) => <option value={key} selected={selected() === key}>{s.label}</option>}
        </For>
        <Show when={selected() === CUSTOM_FONT}>
          <option value={CUSTOM_FONT} selected disabled>Custom</option>
        </Show>
      </select>
    </void-select>
  );
};

/** Settings > Theme: preset, skin, one control per Voidable knob, undo/reset, import/export. */
const ThemeSettings: Component = () => {
  const [importText, setImportText] = createSignal('');
  const [rejected, setRejected] = createSignal<RejectedKnob[]>([]);

  function handleImport() {
    const result = importTheme(importText());
    setRejected(result.rejected);
    if (result.applied) {
      setImportText('');
      addToast('info', result.rejected.length ? 'Theme imported, with some entries left out' : 'Theme imported');
    }
  }

  async function handleCopy() {
    const json = exportTheme();
    try {
      await navigator.clipboard.writeText(json);
      addToast('info', 'Theme copied as JSON');
    } catch {
      // No clipboard access (some webviews): put it where it can be selected.
      setImportText(json);
      addToast('info', 'Copy the theme JSON from the import box');
    }
  }

  return (
    <div class="theme-settings" style={{ '--theme-settings-value-width': VALUE_WIDTH }}>
      {/* Stays in view below the tab strip while the knob list scrolls. */}
      <div class="theme-settings__actions theme-settings__toolbar">
        <void-button size="sm" variant="outline" disabled={!canUndo()} on:void-click={() => undo()}>
          Undo
        </void-button>
        <void-button size="sm" variant="outline" disabled={!canReset()} on:void-click={() => resetToFortDefault()}>
          Reset to fort default
        </void-button>
      </div>
      <void-rows>
        <void-row>
          <void-row-text><span>Preset</span></void-row-text>
          <void-select>
            <select
              aria-label="Preset"
              onChange={(e) => setPreset(e.currentTarget.value as ThemeName)}
            >
              <For each={THEME_NAMES}>
                {(name) => <option value={name} selected={resolvedTheme().theme === name}>{title(name)}</option>}
              </For>
            </select>
          </void-select>
        </void-row>
        <void-row>
          <void-row-text>
            <span>Skin</span>
            {/* Every description is laid out in one cell and only the chosen
                one shows, so the text is as tall as the longest one whichever
                skin is on and picking one never moves the control. */}
            <span class="theme-settings__notes">
              <For each={SKIN_NOTES}>
                {(note) => {
                  const shown = () => (resolvedTheme().skin ?? 'none') === note.id;
                  return (
                    <small data-skin-note={note.id} data-shown={shown() ? '' : undefined} aria-hidden={!shown()}>
                      {note.description}
                    </small>
                  );
                }}
              </For>
            </span>
          </void-row-text>
          <void-segmented-control
            aria-label="Skin"
            value={resolvedTheme().skin ?? 'none'}
            on:void-change={(e: CustomEvent<{ value: string }>) => setSkin(e.detail.value as SkinChoice)}
          >
            <void-segmented-control-item value="none">None</void-segmented-control-item>
            <For each={SKINS}>
              {(s) => <void-segmented-control-item value={s.id}>{s.label}</void-segmented-control-item>}
            </For>
          </void-segmented-control>
        </void-row>
      </void-rows>
      <For each={KNOB_GROUPS}>
        {(group) => (
          <Show when={KNOBS.some((k) => k.group === group.id)}>
            <section class="theme-settings__group" data-group={group.id}>
              <h3 class="theme-settings__heading">{group.label}</h3>
              <void-rows>
                <For each={KNOBS.filter((k) => k.group === group.id)}>
                  {(knob) => (
                    <void-row>
                      <void-row-text title={knob.description}><span>{knob.label}</span></void-row-text>
                      {knob.type === 'fontFamily' ? <KnobFont knob={knob} /> : <KnobSlider knob={knob} />}
                    </void-row>
                  )}
                </For>
              </void-rows>
            </section>
          </Show>
        )}
      </For>
      <section class="theme-settings__group">
        <h3 class="theme-settings__heading">Import and export</h3>
        <void-textarea
          aria-label="Theme link or JSON"
          placeholder="Paste a https://voidable.dev/theme/ link or theme JSON"
          rows={3}
          value={importText()}
          on:void-input={(e: CustomEvent<{ value: string }>) => setImportText(e.detail.value)}
        />
        <div class="theme-settings__actions">
          <void-button size="sm" variant="filled" disabled={!importText().trim()} on:void-click={handleImport}>
            Import
          </void-button>
          <void-button size="sm" variant="outline" on:void-click={() => void handleCopy()}>
            Copy as JSON
          </void-button>
        </div>
        <Show when={rejected().length > 0}>
          <void-alert color="warning" class="theme-settings__rejected">
            <void-alert-description>
              <p>Left out:</p>
              <ul>
                <For each={rejected()}>
                  {(r) => (
                    <li>
                      <code>{r.key}</code>
                      {r.value ? <> = <code>{r.value}</code></> : null}: {r.reason}
                    </li>
                  )}
                </For>
              </ul>
            </void-alert-description>
          </void-alert>
        </Show>
      </section>
    </div>
  );
};

export default ThemeSettings;

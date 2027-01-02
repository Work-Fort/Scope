// SPDX-License-Identifier: Apache-2.0
import { For, Show, createMemo, createSignal, onSettled, type Component } from 'solid-js';
import type { FortInfo } from '../lib/api';
import {
  FORT_SEARCH_MIN,
  FORT_STATE_TEXT,
  checkFort,
  checkForts,
  fortLabel,
  fortState,
  forts,
  loadForts,
  requestFort,
  unsavedWork,
  setAddWanted,
} from '../lib/forts';
import { matchesWords } from '../lib/hosted-services';
import { voidOn } from '../lib/void-events';
import { requestOpenSettings } from '../stores/settings-request';
import FortIcon from './fort-icon';

/**
 * The user's forts, in the launcher and on the pages in front of a fort. One that can't be
 * reached stays in the list and can be opened. "Add fort" and "Manage forts" stay below
 * the part that scrolls.
 */
const FortList: Component<{ current: string; onBack: () => void; onDone: () => void }> = (props) => {
  const [query, setQuery] = createSignal('');
  let root: HTMLDivElement | undefined;
  let back: HTMLButtonElement | undefined;

  // The open fort is always there, also while the list is loading or can't be read.
  const all = createMemo((): FortInfo[] => {
    const list = forts();
    return list.some((f) => f.name === props.current) ? list : [{ name: props.current, local: false }, ...list];
  });
  const address = (f: FortInfo) => f.pylon?.replace(/^https?:\/\//, '').replace(/\/+$/, '') ?? '';
  const searchable = () => all().length >= FORT_SEARCH_MIN;
  const shown = createMemo(() => {
    const words = searchable() ? query().trim() : '';
    return words ? all().filter((f) => matchesWords(words, [f.label ?? f.name, address(f)])) : all();
  });

  onSettled(() => {
    back?.focus();
    void loadForts()
      .catch(() => forts())
      .then(() => checkForts(all()));
  });

  const pick = (fort: string) => {
    if (fort === props.current) return props.onDone();
    // The menu's own search field is nothing to lose.
    const unsaved = unsavedWork(root);
    props.onDone();
    requestFort(fort, undefined, unsaved);
  };
  const settings = (add: boolean) => {
    props.onDone();
    setAddWanted(add);
    requestOpenSettings('forts');
  };

  return (
    <div class="fort-list" ref={(el) => (root = el)}>
      <div class="fort-list__header">
        <button type="button" class="fort-list__back" aria-label="Back" ref={(el) => (back = el)} onClick={() => props.onBack()}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="10 3.5 5.5 8 10 12.5" />
          </svg>
        </button>
        <span class="fort-list__title">Forts</span>
      </div>
      <Show when={searchable()}>
        <div class="app-launcher__search">
          <void-input
            type="search"
            placeholder="Search forts"
            aria-label="Search forts by name or address"
            prop:value={query()}
            ref={voidOn('void-input', 'void-input', (e) => setQuery(e.detail.value))}
          />
        </div>
      </Show>
      <ul class="fort-list__rows" aria-label="Forts">
        <For each={shown()} keyed={(f) => f.name}>
          {(f) => {
            const current = () => f().name === props.current;
            const state = () => fortState(f().name);
            return (
              <li class={['fort-list__row', { 'fort-list__row--current': current() }]} data-fort={f().name}>
                <button type="button" class="fort-list__open" aria-current={current() ? 'true' : undefined} onClick={() => pick(f().name)}>
                  <FortIcon fort={f().name} size={32} />
                  <span class="fort-list__text">
                    <span class="fort-list__name" title={f().label ?? fortLabel(f().name)}>{f().label ?? fortLabel(f().name)}</span>
                    <span class={['fort-list__state', { 'fort-list__state--down': state() === 'unreachable' }]}>
                      {FORT_STATE_TEXT[state()]}
                    </span>
                  </span>
                  <span class="fort-list__check" aria-hidden="true">
                    <Show when={current()}>
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <polyline points="3 8.5 6.5 12 13 4.5" />
                      </svg>
                    </Show>
                  </span>
                </button>
                <Show when={state() === 'unreachable'}>
                  <void-button
                    size="sm"
                    variant="outline"
                    class="fort-list__retry"
                    aria-label={`Try again to connect to ${f().label ?? f().name}`}
                    ref={voidOn('void-button', 'void-click', () => void checkFort(f()))}
                  >
                    Try again
                  </void-button>
                </Show>
              </li>
            );
          }}
        </For>
      </ul>
      <Show when={shown().length === 0}>
        <div class="app-launcher__empty" aria-live="polite">No fort matches</div>
      </Show>
      <div class="app-launcher__footer">
        <void-button size="lg" variant="outline" data-action="add-fort" ref={voidOn('void-button', 'void-click', () => settings(true))}>
          Add fort
        </void-button>
        <void-button size="lg" variant="outline" data-action="manage-forts" ref={voidOn('void-button', 'void-click', () => settings(false))}>
          Manage forts
        </void-button>
      </div>
    </div>
  );
};

export default FortList;

// SPDX-License-Identifier: Apache-2.0
import { Show, createSignal, onSettled, type Component } from 'solid-js';
import { checkFort, fortLabel, fortState, forts, loadForts } from '../lib/forts';
import { voidOn } from '../lib/void-events';
import { onOpenSettingsRequest } from '../stores/settings-request';
import FortList from './fort-list';
import LeaveFortDialog from './leave-fort-dialog';
import SettingsDialog, { type SettingsTab } from './settings-dialog';

/** A fort that answers is past these pages by then, or waits for a sign-in. */
const CHECK_AFTER_MS = 1_500;

/**
 * Above the pages in front of a fort (loading, sign-in, setup), which have no top bar:
 * which fort it is, and the way to the others. A fort that doesn't answer keeps nobody.
 */
const FortBar: Component<{ fort: string; onRetry: () => void }> = (props) => {
  const [open, setOpen] = createSignal(false);
  const [settings, setSettings] = createSignal<SettingsTab | null>(null);
  let button: HTMLButtonElement | undefined;
  onSettled(() => {
    void loadForts().catch(() => {});
    const timer = setTimeout(() => void look(), CHECK_AFTER_MS);
    const unsubscribe = onOpenSettingsRequest((tab) => setSettings(tab));
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  });
  const look = () => checkFort(forts().find((f) => f.name === props.fort) ?? { name: props.fort });
  const retry = async () => {
    if ((await look()) !== 'unreachable') props.onRetry();
  };
  const back = () => {
    setOpen(false);
    requestAnimationFrame(() => button?.focus());
  };
  return (
    <div class="fort-bar">
      <Show
        when={open()}
        fallback={
          <button
            type="button"
            class="app-launcher__fort"
            data-action="forts"
            aria-label={`Fort: ${fortLabel(props.fort)}. Switch fort`}
            ref={(el) => (button = el)}
            onClick={() => setOpen(true)}
          >
            <span class="app-launcher__fort-kind">Fort</span>
            <span class="app-launcher__fort-name">{fortLabel(props.fort)}</span>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="6 3.5 10.5 8 6 12.5" />
            </svg>
          </button>
        }
      >
        <FortList current={props.fort} onBack={back} onDone={() => setOpen(false)} />
      </Show>
      <Show when={!open() && fortState(props.fort) === 'unreachable'}>
        <div class="fort-bar__down" role="status" data-fort-down>
          <span>Can't connect to {fortLabel(props.fort)}</span>
          <void-button size="sm" variant="outline" ref={voidOn('void-button', 'void-click', () => void retry())}>Try again</void-button>
        </div>
      </Show>
      <Show when={settings()}>
        {(tab) => <SettingsDialog open initialTab={tab()} onClose={() => setSettings(null)} />}
      </Show>
      <LeaveFortDialog fort={props.fort} />
    </div>
  );
};

export default FortBar;

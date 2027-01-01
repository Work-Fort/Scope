// SPDX-License-Identifier: Apache-2.0
import { Show, createSignal, onSettled, type Component } from 'solid-js';
import { checkFort, fortLabel, fortState, forts, loadForts } from '../lib/forts';
import { voidOn } from '../lib/void-events';
import { onOpenSettingsRequest } from '../stores/settings-request';
import FortButton from './fort-button';
import FortList from './fort-list';
import LeaveFortDialog from './leave-fort-dialog';
import PreShellMenu from './pre-shell-menu';
import SettingsDialog, { type SettingsTab } from './settings-dialog';

/** A fort that answers is past these pages by then, or waits for a sign-in. */
const CHECK_AFTER_MS = 1_500;

/**
 * Above the pages in front of a fort (loading, sign-in, setup), which have no top bar:
 * which fort it is, the way to the others, and a menu with Settings. A fort that doesn't answer keeps nobody.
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
          <div class="fort-bar__top">
            <FortButton fort={props.fort} ref={(el) => (button = el)} onOpen={() => setOpen(true)} />
            <PreShellMenu onOpen={setSettings} />
          </div>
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

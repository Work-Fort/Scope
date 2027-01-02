// SPDX-License-Identifier: Apache-2.0
import { For, Show, createSignal, onSettled, type Component } from 'solid-js';
import { Button, MenuAction } from '../access/parts';
import { hourCycle } from '../lib/hour-cycle';
import { cancelRestart, fitRestartNotice, restartLater, restartNoticeState, restartNow, RESTART_NOTICE_EVENT, type RestartNotice } from './api';
import { choice, limit, text, title } from './words';

const RestartNoticeWindow: Component<{ notice: RestartNotice }> = (props) => {
  const [notice, setNotice] = createSignal(props.notice);
  const [now, setNow] = createSignal(new Date());
  const [failed, setFailed] = createSignal(false);
  let content!: HTMLElement;

  async function refresh() {
    const next = (await restartNoticeState()).notice;
    setNow(new Date());
    if (next) setNotice(next); // without one the app closes the window
  }
  onSettled(() => {
    let fitted = 0;
    const watcher = new ResizeObserver(() => {
      const height = Math.ceil(content.offsetHeight);
      if (height === fitted) return; // the user may have sized the window
      fitted = height;
      void fitRestartNotice(height).catch((e: unknown) => console.error('restart notice:', e));
    });
    watcher.observe(content);
    const changed = () => void refresh().catch((e: unknown) => console.error('restart notice:', e));
    window.addEventListener(RESTART_NOTICE_EVENT, changed);
    // The minutes go down, and choices of "Later…" run out.
    const timer = setInterval(changed, 10_000);
    return () => {
      watcher.disconnect();
      window.removeEventListener(RESTART_NOTICE_EVENT, changed);
      clearInterval(timer);
    };
  });

  async function run(command: () => Promise<void>) {
    setFailed(false);
    try {
      await command();
      await refresh();
    } catch (e) {
      console.error('restart notice:', e);
      setFailed(true);
    }
  }

  return (
    <main class="restart-notice" ref={content}>
      <p class="restart-notice__fort" data-fort>{notice().fort_name}</p>
      <h1 role="status">{title(notice(), now(), hourCycle())}</h1>
      <p data-text>{text(notice(), now())}</p>
      <Show when={limit(notice(), now(), hourCycle())}>{(line) => <p class="restart-notice__limit" data-limit>{line()}</p>}</Show>
      <p class="restart-notice__problem" role="alert">{failed() ? 'That did not work. Try again.' : ''}</p>
      <div class="restart-notice__actions">
        <Show when={!notice().restarting} fallback={<Button onPress={() => void run(cancelRestart)}>Cancel</Button>}>
          <Show when={notice().later.length}>
            <void-dropdown-menu align="end">
              <void-dropdown-menu-trigger><void-button variant="outline">Later…</void-button></void-dropdown-menu-trigger>
              <void-dropdown-menu-content>
                <For each={notice().later}>
                  {(l) => <MenuAction value={`later-${l.hours}`} onSelect={() => void run(() => restartLater(l.until))}>{choice(l, now(), hourCycle())}</MenuAction>}
                </For>
              </void-dropdown-menu-content>
            </void-dropdown-menu>
          </Show>
          <Button onPress={() => void run(restartNow)}>Restart now</Button>
        </Show>
      </div>
    </main>
  );
};

export default RestartNoticeWindow;

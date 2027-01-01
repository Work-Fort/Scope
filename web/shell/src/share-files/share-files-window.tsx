// SPDX-License-Identifier: Apache-2.0
import { For, Show, createSignal, onCleanup, type Component } from 'solid-js';
import { Button } from '../access/parts';
import logoUrl from '../assets/workfort-icon-small.svg?url';
import { voidOn } from '../lib/void-events';
import { websiteLabel } from '../new-browser/website';
import {
  FILES_CHANGED, addFiles, addFolder, cancelFiles, fitShareFiles, getFiles, removeItem, saveFiles, type SharedFiles,
} from './api';
import { itemLabel, listLabel, nameParts } from './size';

/** How long after a change the window follows the height of its content. Later the user may have sized it. */
const FIT_MS = 1000;

/** Tabler's outline icons: file, folder and x. */
const ICONS = {
  file: ['M14 3v4a1 1 0 0 0 1 1h4', 'M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2'],
  folder: ['M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2'],
  x: ['M18 6l-12 12', 'M6 6l12 12'],
};

const Icon: Component<{ name: keyof typeof ICONS }> = (props) => (
  <svg
    viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" data-icon={props.name}
  >
    <For each={ICONS[props.name]}>{(d) => <path d={d} />}</For>
  </svg>
);

/** Chooses the files that an agent may upload in a shared tab. The app closes the window when the tab isn't shared any more. */
const ShareFilesWindow: Component = () => {
  const [files, setFiles] = createSignal<SharedFiles | null>(null);
  const [any, setAny] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  let content!: HTMLDivElement;
  let footer!: HTMLElement;
  let changedAt = 0;
  let asked = 0;

  function fit() {
    if (performance.now() - changedAt > FIT_MS) return;
    // What doesn't fit the screen scrolls.
    const height = Math.min(Math.ceil(content.offsetHeight + footer.offsetHeight), Math.max(screen.availHeight - 80, 160));
    void fitShareFiles(height).catch((e: unknown) => console.error('share files:', e));
  }
  const watcher = new ResizeObserver(fit);

  function show(next: SharedFiles) {
    changedAt = performance.now();
    // Another agent in the same tab leaves the choice as it is.
    if (next.tab !== files()?.tab) {
      setAny(next.any);
      setBusy(false);
      setFailed(false);
    }
    setFiles(next);
  }

  async function load() {
    const mine = ++asked;
    try {
      const next = await getFiles();
      if (mine === asked && next) show(next);
    } catch (e) {
      console.error('share files:', e);
      if (mine === asked) setFailed(true);
    }
  }
  const changed = () => void load();
  window.addEventListener(FILES_CHANGED, changed);
  onCleanup(() => {
    window.removeEventListener(FILES_CHANGED, changed);
    watcher.disconnect();
  });
  void load();

  /** Runs one command for the tab that the user sees. */
  async function run(command: (tab: string) => Promise<SharedFiles | void>) {
    const tab = files()?.tab;
    if (!tab || busy()) return;
    setBusy(true);
    setFailed(false);
    try {
      const next = await command(tab);
      if (files()?.tab !== tab) return;
      if (!next) return; // the app closes the window
      asked += 1; // an older answer is out of date
      show(next);
    } catch (e) {
      console.error('share files:', e);
      if (files()?.tab !== tab) return;
      changedAt = performance.now();
      setFailed(true);
      await load(); // what could be added is there
    }
    setBusy(false);
  }

  const empty = () => !files()?.items.length;

  return (
    <main class="share-files">
      <div class="share-files__body">
        <div class="share-files__content" ref={(el) => { content = el; watcher.observe(el); }}>
          <Show when={files()}>
            <header>
              <h1>
                <img src={logoUrl} alt="" width="30" height="30" />
                <span>Share files with {files()!.agent || 'an agent'}</span>
              </h1>
              <p class="share-files__lead">The agent can upload these files in the tab you share, until you stop sharing it.</p>
            </header>

            <section>
              <h2 id="share-files-list">
                Files and folders
                <Show when={!empty()}>{' '}<span class="share-files__count">{files()!.items.length}</span></Show>
              </h2>
              <Show when={!empty()}>
                <ul class="share-files__list" aria-labelledby="share-files-list" tabindex={files()!.items.length > 6 ? 0 : undefined}>
                  <For each={files()!.items} keyed={(i) => i.id}>
                    {(item) => (
                      <li class="share-files__item">
                        <Icon name={item().folder ? 'folder' : 'file'} />
                        <span class="share-files__name" title={item().name} dir="auto">
                          <span>{nameParts(item().name)[0]}</span>
                          <span>{nameParts(item().name)[1]}</span>
                        </span>
                        <span class="share-files__size">{itemLabel(item())}</span>
                        <Button
                          variant="ghost" size="sm" label={`Remove ${item().name}`} disabled={busy()}
                          onPress={() => void run((tab) => removeItem(tab, item().id))}
                        >
                          <Icon name="x" />
                        </Button>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
              <div class="share-files__add">
                <Button disabled={busy()} onPress={() => void run(addFiles)}>Add files</Button>
                <Button disabled={busy()} onPress={() => void run(addFolder)}>Add folder</Button>
              </div>
            </section>

            <section>
              <h2 id="share-files-where">Where can the agent upload them?</h2>
              <void-radio-group
                aria-labelledby="share-files-where" name="where" prop:value={any() ? 'any' : 'only'}
                ref={voidOn('void-radio-group', 'void-change', (e) => setAny(e.detail.value === 'any'))}
              >
                <void-radio value="only">Only on {listLabel(files()!.origins.map(websiteLabel))}</void-radio>
                <void-radio value="any">On any website</void-radio>
              </void-radio-group>
            </section>
          </Show>
        </div>
      </div>

      <footer class="share-files__footer" ref={(el) => { footer = el; }}>
        <p class="share-files__failed" role="alert">{failed() ? 'Something went wrong.' : ''}</p>
        <Show when={files()}>
          <Button disabled={busy()} onPress={() => void run(cancelFiles)}>Cancel</Button>
          <Button variant="filled" disabled={busy() || (empty() && !files()!.sharing)} onPress={() => void run((tab) => saveFiles(tab, any()))}>
            {files()!.sharing ? 'Save' : 'Share files'}
          </Button>
        </Show>
      </footer>
    </main>
  );
};

export default ShareFilesWindow;

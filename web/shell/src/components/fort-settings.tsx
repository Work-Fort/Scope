// SPDX-License-Identifier: Apache-2.0
import { For, Show, createMemo, createSignal, onSettled, type Component } from 'solid-js';
import { Portal } from '@solidjs/web';
import type { FortInfo } from '../lib/api';
import {
  FORT_SEARCH_MIN,
  FORT_STATE_TEXT,
  addFort,
  canManageForts,
  checkFort,
  checkForts,
  fortState,
  forts,
  loadForts,
  openFort,
  removeFort,
  renameFort,
  requestFort,
  unsavedWork,
  takeAddWanted,
} from '../lib/forts';
import { LOCAL_FORT } from '../lib/local-onboarding';
import { matchesWords } from '../lib/hosted-services';
import { oidcLogout } from '../lib/mobile';
import { outboxWaiting } from '../lib/outbox';
import { forgetPreferences } from '../lib/preferences';
import { voidOn } from '../lib/void-events';
import { fortName, isAdminSession } from '../stores/services';
import { addToast } from '../stores/toasts';
import { confirmUnsent } from '../stores/unsent';
import { Button, MenuAction, MoreActions, Search } from '../access/parts';
import { showsFortNotices } from '../lib/fort-notices';
import FortNoticeSettings from './fort-notices';
import FortIcon from './fort-icon';
import FortIconSettings from './fort-icon-settings';
import SettingsGroup from './settings-group';
import ThisComputerSettings from './this-computer';
import CertificateRenewalSettings from './certificate-renewal-settings';

const STATE_COLOR = { checking: 'default', connected: 'success', signed_out: 'default', unreachable: 'error' } as const;

const nameOf = (f: FortInfo) => f.label ?? f.name;
const why = (e: unknown) => {
  const text = e instanceof Error ? e.message : String(e);
  return text ? `${text[0].toUpperCase()}${text.slice(1)}` : 'It did not work';
};

/** Rows shown at first, and added by each "Show more". */
const PAGE = 50;

/** Settings > Forts: add one, what this device has of each, and an admin's settings of the open one. */
const FortSettings: Component = () => {
  const [adding, setAdding] = createSignal(takeAddWanted());
  const [name, setName] = createSignal('');
  const [address, setAddress] = createSignal('');
  const [error, setError] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [removing, setRemoving] = createSignal<FortInfo | null>(null);
  const [renaming, setRenaming] = createSignal<string | null>(null);
  const [newName, setNewName] = createSignal('');
  const [query, setQuery] = createSignal('');
  const [limit, setLimit] = createSignal(PAGE);
  const found = createMemo(() => {
    const words = forts().length >= FORT_SEARCH_MIN ? query().trim() : '';
    return words ? forts().filter((f) => matchesWords(words, [nameOf(f), f.pylon ?? ''])) : forts();
  });
  let root: HTMLDivElement | undefined;

  onSettled(() => {
    void loadForts()
      .then((list) => checkForts(list))
      .catch(() => setError('The list of Forts could not be loaded.'));
  });

  const shown = () => /^\/forts\/([^/]+)/.exec(window.location.pathname)?.[1] ?? fortName();
  const unsaved = () => unsavedWork(root);

  /** One change at a time; a refusal of the app is shown as it is. */
  async function run(work: () => Promise<void>) {
    if (busy()) return;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (e) {
      setError(why(e));
    } finally {
      setBusy(false);
    }
  }

  const add = (e: Event) => {
    e.preventDefault();
    if (!address().trim()) return void setError('Enter the address of the Fort.');
    void run(async () => {
      const fort = await addFort(name().trim(), address().trim());
      await loadForts();
      setAdding(false);
      // Its page has the sign-in.
      requestFort(fort, undefined, unsaved());
    });
  };
  const rename = (e: Event, fort: string) => {
    e.preventDefault();
    void run(async () => {
      await renameFort(fort, newName().trim());
      setRenaming(null);
    });
  };
  const signOut = (f: FortInfo) =>
    run(async () => {
      if (!(await oidcLogout(f.name))) return;
      if (f.name === shown()) return openFort(f.name); // its page shows the sign-in
      await loadForts().then(() => checkFort({ ...f, signed_in: false }));
    });
  /** Asks first: about the messages that wait to be sent, if there are any. */
  const askRemove = (f: FortInfo) =>
    run(async () => {
      const waiting = await outboxWaiting(f.name);
      if (!waiting) return void setRemoving(f);
      if (await confirmUnsent('remove', waiting, nameOf(f))) await removeNow(f, waiting);
    });
  const remove = (f: FortInfo) =>
    run(async () => {
      setRemoving(null);
      await removeNow(f, 0);
    });
  const removeNow = async (f: FortInfo, discard: number) => {
    const next = await removeFort(f.name, discard);
    if (next === null) return;
    forgetPreferences(f.name);
    if (f.name === shown()) return openFort(next);
    await loadForts();
    addToast('success', `${nameOf(f)} was removed from this device`);
  };

  return (
    <div class="fort-settings" ref={(el) => (root = el)}>
      <div class="settings-group__heading">
        <h3 class="settings-group__title">Forts</h3>
        <Show when={canManageForts() && !adding()}>
          <Button variant="filled" onPress={() => setAdding(true)}>Add Fort</Button>
        </Show>
      </div>
      <Show
        when={canManageForts()}
        fallback={
          <p class="fort-settings__note" data-forts-note>
            The Forts here are set up on the server that you opened in your browser. To add your own, use the WorkFort
            app on your computer or phone.
          </p>
        }
      >
        <Show when={adding()}>
          <void-panel variant="bordered" class="settings-form" aria-label="Add Fort">
            <void-panel-body>
              <form class="fort-settings__form" data-form="add-fort" onSubmit={add}>
                <void-field label="Fort address" required>
                  <void-input
                    type="text"
                    inputmode="url"
                    autocapitalize="none"
                    spellcheck="false"
                    name="fort_address"
                    placeholder="fort.example.com"
                    prop:value={address()}
                    ref={voidOn('void-input', 'void-input', (e) => setAddress(e.detail.value))}
                  />
                  <void-field-helper>A host name or URL. You sign in next.</void-field-helper>
                </void-field>
                <void-field label="Name">
                  <void-input
                    type="text"
                    name="fort_name"
                    maxlength={60}
                    prop:value={name()}
                    ref={voidOn('void-input', 'void-input', (e) => setName(e.detail.value))}
                  />
                  <void-field-helper>What you call it, on this device only. Without one, its address is shown.</void-field-helper>
                </void-field>
                <void-actions justify="end">
                  <Button onPress={() => { setAdding(false); setError(''); }}>Cancel</Button>
                  <void-button variant="filled" type="submit" prop:disabled={busy()}>Add Fort</void-button>
                </void-actions>
              </form>
            </void-panel-body>
          </void-panel>
        </Show>
      </Show>
      <Show when={error()}>
        <p class="fort-settings__error" role="alert">{error()}</p>
      </Show>
      <Show when={forts().length >= FORT_SEARCH_MIN}>
        <Search label="Search Forts by name or address" onInput={(text) => { setQuery(text); setLimit(PAGE); }} />
      </Show>
      <Show when={found().length > 0}>
        <SettingsGroup label="Forts">
          <void-rows>
            <For each={found().slice(0, limit())} keyed={(f) => f.name}>
              {(f) => (
                <void-row class="fort-settings__row" data-fort={f().name}>
                  <Show
                    when={renaming() === f().name}
                    fallback={
                      <div class="fort-settings__what">
                        <FortIcon fort={f().name} size={40} />
                        <void-row-text>
                          <span class="fort-settings__name">
                            {nameOf(f())}
                            <Show when={f().name === shown()}><void-badge size="sm" variant="outline">Open now</void-badge></Show>
                          </span>
                          <Show when={f().pylon}>
                            {(address) => <span data-void-type="caption" class="fort-settings__name">{address()}</span>}
                          </Show>
                        </void-row-text>
                      </div>
                    }
                  >
                    <form class="fort-settings__form" data-form="rename-fort" onSubmit={(e) => rename(e, f().name)}>
                      <void-field label="Name">
                        <void-input
                          type="text"
                          maxlength={60}
                          prop:value={newName()}
                          ref={voidOn('void-input', 'void-input', (e) => setNewName(e.detail.value))}
                        />
                      </void-field>
                      <void-actions>
                        <Button onPress={() => setRenaming(null)}>Cancel</Button>
                        <void-button variant="filled" type="submit" prop:disabled={busy()}>Save</void-button>
                      </void-actions>
                    </form>
                  </Show>
                  <Show when={renaming() !== f().name}>
                    <void-actions>
                      <void-state color={STATE_COLOR[fortState(f().name)]} data-fort-state>
                        {FORT_STATE_TEXT[fortState(f().name)]}
                      </void-state>
                      <Show when={fortState(f().name) === 'unreachable'}>
                        <Button label={`Try again to connect to ${nameOf(f())}`} onPress={() => void checkFort(f())}>
                          Try again
                        </Button>
                      </Show>
                      <Show when={canManageForts()}>
                        <MoreActions name={nameOf(f())}>
                          <MenuAction value="rename" onSelect={() => { setNewName(nameOf(f())); setRenaming(f().name); }}>Rename</MenuAction>
                          <Show when={f().signed_in}>
                            <MenuAction value="sign-out" disabled={busy()} onSelect={() => void signOut(f())}>Sign out</MenuAction>
                          </Show>
                          {/* Local WorkFort has data on this computer, and settings of its own. */}
                          <Show when={f().name !== LOCAL_FORT}>
                            <void-dropdown-menu-separator />
                            <MenuAction value="remove" destructive disabled={busy()} onSelect={() => void askRemove(f())}>Remove</MenuAction>
                          </Show>
                        </MoreActions>
                      </Show>
                    </void-actions>
                  </Show>
                </void-row>
              )}
            </For>
          </void-rows>
        </SettingsGroup>
      </Show>
      <Show when={found().length === 0 && query().trim()}>
        <p class="fort-settings__note" aria-live="polite">No Fort matches</p>
      </Show>
      <Show when={found().length > limit()}>
        <div>
          <Button onPress={() => setLimit((n) => n + PAGE)}>Show more ({found().length - limit()} left)</Button>
        </div>
      </Show>
      <Show when={fortName()}>{(fort) => <FortIconSettings fort={fort()} />}</Show>
      <ThisComputerSettings />
      <Show when={isAdminSession() && showsFortNotices() && fortName()}>
        {(fort) => <FortNoticeSettings fort={fort()} />}
      </Show>
      <CertificateRenewalSettings />
      <Portal>
        <void-dialog
          size="sm"
          data-dialog="remove-fort"
          prop:open={removing() !== null}
          ref={voidOn('void-dialog', 'void-close', () => setRemoving(null))}
        >
          <void-dialog-title>Remove {removing() ? nameOf(removing()!) : ''}?</void-dialog-title>
          <void-dialog-description>
            This device signs out of the Fort and deletes its notifications, settings and last opened page here. Unsent
            text is lost. Nothing in the Fort itself is deleted, and you can add it again.
          </void-dialog-description>
          <void-dialog-actions>
            <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => setRemoving(null))}>Cancel</void-button>
            <void-button
              variant="filled"
              color="error"
              data-action="confirm-remove"
              ref={voidOn('void-button', 'void-click', () => { const f = removing(); if (f) void remove(f); })}
            >
              Remove
            </void-button>
          </void-dialog-actions>
        </void-dialog>
      </Portal>
    </div>
  );
};

export default FortSettings;

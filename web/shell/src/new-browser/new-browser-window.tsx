// SPDX-License-Identifier: Apache-2.0
import { For, Show, createSignal, type Component } from 'solid-js';
import { Button, Choice } from '../access/parts';
import logoUrl from '../assets/workfort-icon-small.svg?url';
import { voidOn } from '../lib/void-events';
import { closeNewBrowser, createBrowser, type Term } from './api';
import { originOf, websiteLabel } from './website';

const TERMS: Array<{ value: Term; label: string }> = [
  { value: 'session', label: 'Until the browser closes' },
  { value: 'until', label: 'Until a date' },
  { value: 'until_revoked', label: 'Until I remove it' },
];

/** Now, as a `datetime-local` field writes it. */
function localNow(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

const Permission: Component<{ id: string; label: string; caption: string; onChange: (checked: boolean) => void }> = (props) => (
  <div class="new-browser__permission">
    <void-checkbox
      aria-describedby={`${props.id}-caption`} data-permission={props.id}
      ref={voidOn('void-checkbox', 'void-change', (e) => props.onChange(e.detail.checked))}
    >
      {props.label}
    </void-checkbox>
    <p id={`${props.id}-caption`} class="new-browser__caption">{props.caption}</p>
  </div>
);

/** What agents may do with a new browser. It starts with the safe choices. */
const NewBrowserWindow: Component = () => {
  const [anyWebsite, setAnyWebsite] = createSignal(false);
  const [websites, setWebsites] = createSignal<string[]>([]);
  const [typed, setTyped] = createSignal('');
  /** What is wrong with the websites and with the date, each shown at its field. */
  const [websiteError, setWebsiteError] = createSignal('');
  const [untilError, setUntilError] = createSignal('');
  const [downloads, setDownloads] = createSignal(false);
  const [orders, setOrders] = createSignal(false);
  const [term, setTerm] = createSignal<Term>('session');
  const [until, setUntil] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);

  /** Adds what is typed. Returns the list, or null if that is no website. */
  function add(): string[] | null {
    if (!typed().trim()) return websites();
    const origin = originOf(typed());
    if (!origin) {
      setWebsiteError('Use an http:// or https:// URL');
      return null;
    }
    const list = websites().includes(origin) ? websites() : [...websites(), origin];
    setWebsites(list);
    setTyped('');
    setWebsiteError('');
    return list;
  }

  /** The websites to send, or null with the reason at the field. */
  function chosenWebsites(): string[] | null {
    if (anyWebsite()) return [];
    const list = add();
    if (list && !list.length) setWebsiteError('Add at least one website.');
    return list?.length ? list : null;
  }

  function dateIsFine(): boolean {
    const fine = term() !== 'until' || until() > localNow();
    setUntilError(fine ? '' : 'Choose a future date.');
    return fine;
  }

  async function create() {
    if (busy()) return;
    // Both are checked, so that everything to correct shows at once.
    const list = chosenWebsites();
    const dated = dateIsFine();
    if (!list || !dated) {
      // Also scrolls to it in a small window.
      document.querySelector<HTMLElement>(list ? '[data-until] input' : '[data-websites] input')?.focus();
      return;
    }
    setBusy(true);
    setFailed(false);
    try {
      await createBrowser({
        any_website: anyWebsite(), websites: list, allow_downloads: downloads(), place_orders: orders(),
        term: term(), ...(term() === 'until' ? { until: until() } : {}),
      });
    } catch (e) {
      console.error('new browser:', e);
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <main class="new-browser">
      <div class="new-browser__body">
        <header>
          <h1><img src={logoUrl} alt="" width="30" height="30" />New browser for agents</h1>
          <p class="new-browser__intro">
            Agents get an empty Chrome of their own. Your logins and your open tabs aren't in it.
          </p>
        </header>

        <section>
          <h2 id="websites">Which websites can agents open?</h2>
          <void-radio-group
            aria-labelledby="websites" name="websites" prop:value={anyWebsite() ? 'any' : 'listed'}
            ref={voidOn('void-radio-group', 'void-change', (e) => {
              // The fields inside send events of the same name.
              if (e.target !== e.currentTarget) return;
              setAnyWebsite(e.detail.value === 'any');
              setWebsiteError('');
            })}
          >
            <void-radio value="listed">Only these websites</void-radio>
            <div class="new-browser__websites" data-websites hidden={anyWebsite()}>
              <form class="new-browser__add" novalidate onSubmit={(e) => { e.preventDefault(); add(); }}>
                <void-input
                  aria-label="Add a website" placeholder="Add a website" inputmode="url" autocapitalize="none" autocorrect="off"
                  spellcheck="false" autocomplete="off" prop:value={typed()} error={websiteError()}
                  ref={voidOn('void-input', 'void-input', (e) => { setTyped(e.detail.value); setWebsiteError(''); })}
                />
                <Button onPress={add}>Add</Button>
              </form>
              <Show when={websites().length}>
                <div class="new-browser__chips" role="list">
                  <For each={websites()}>
                    {(origin) => (
                      <void-tag
                        removable size="lg" data-website={origin}
                        ref={voidOn('void-tag', 'void-remove', (e) => {
                          e.preventDefault(); // the list below removes it
                          setWebsites((all) => all.filter((o) => o !== origin));
                        })}
                      >
                        {websiteLabel(origin)}
                      </void-tag>
                    )}
                  </For>
                </div>
              </Show>
            </div>
            <void-radio value="any">Any website</void-radio>
          </void-radio-group>
        </section>

        <section>
          <h2>Downloads</h2>
          <Permission id="downloads" label="Allow downloads" caption="Files are deleted when the browser closes." onChange={setDownloads} />
        </section>

        <section>
          <h2>Orders</h2>
          <Permission id="orders" label="Place orders without asking" caption="Otherwise agents should ask you first." onChange={setOrders} />
        </section>

        <section>
          <h2>How long can agents use it?</h2>
          <Choice label="How long can agents use it?" value={term()} options={TERMS} onChange={(value) => { setTerm(value as Term); setUntilError(''); }} />
          <Show when={term() === 'until'}>
            <void-input
              type="datetime-local" aria-label="Until a date" prop:value={until()} error={untilError()} data-until
              ref={voidOn('void-input', 'void-input', (e) => { setUntil(e.detail.value); setUntilError(''); })}
            />
          </Show>
        </section>
      </div>

      <footer class="new-browser__footer">
        <p class="new-browser__failed" role="alert">{failed() ? 'Something went wrong.' : ''}</p>
        <Button onPress={() => void closeNewBrowser()}>Cancel</Button>
        <Button variant="filled" disabled={busy()} onPress={() => void create()}>Create browser</Button>
      </footer>
    </main>
  );
};

export default NewBrowserWindow;

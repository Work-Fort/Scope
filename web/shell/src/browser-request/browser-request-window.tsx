// SPDX-License-Identifier: Apache-2.0
import { Show, createSignal, onCleanup, type Component } from 'solid-js';
import { MenuAction } from '../access/parts';
import logoUrl from '../assets/workfort-icon-small.svg?url';
import { voidOn } from '../lib/void-events';
import { websiteLabel } from '../new-browser/website';
import {
  REQUEST_CHANGED, allowAnyWebsite, allowWebsite, denyWebsite, fitBrowserRequest, getBrowserRequest, type BrowserQuestion,
} from './api';

/** A press this soon after another question took the place of the one before was meant for that one. */
export const SETTLE_MS = 500;
/** How long after a change the window follows the height of its content. Later the user may have sized it. */
const FIT_MS = 1000;

/** The words for one question. */
function copy(q: BrowserQuestion) {
  const agent = q.agent || 'an agent';
  const Agent = q.agent || 'An agent';
  const subject = q.shared ? `The tab you share with ${agent}` : 'The browser for agents';
  return {
    lead: q.current ? `${subject} is on ${websiteLabel(q.current)}. It wants to go to:` : `${subject} wants to go to:`,
    note: q.shared
      ? `If you allow it, ${agent} can also work on this website until you stop sharing the tab.`
      : 'If you allow it, agents can also work on this website as long as they can use this browser.',
    any: q.shared
      ? `${Agent} can open every website in this tab until you stop sharing it. You won't be asked again.`
      : "Agents can open every website in this browser. You won't be asked again.",
    ownChrome: q.shared ? `This is your own Chrome. ${Agent} can use the accounts you're logged in to.` : '',
  };
}

/** Asks about one step of an agent to another website. The app closes the window when nothing waits any more. */
const BrowserRequestWindow: Component = () => {
  const [question, setQuestion] = createSignal<BrowserQuestion | null>(null);
  /** The second view, which asks about every website. */
  const [any, setAny] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  let content!: HTMLDivElement;
  let footer!: HTMLElement;
  let heading!: HTMLHeadingElement;
  let address: HTMLParagraphElement | undefined;
  let replacedAt = -Infinity;
  let changedAt = 0;
  let asked = 0;

  function fit() {
    // Not every web view lets the keyboard scroll what can't have the focus.
    if (address) address.tabIndex = address.scrollHeight > address.clientHeight ? 0 : -1;
    if (performance.now() - changedAt > FIT_MS) return;
    // What doesn't fit the screen scrolls.
    const height = Math.min(Math.ceil(content.offsetHeight + footer.offsetHeight), Math.max(screen.availHeight - 80, 160));
    void fitBrowserRequest(height).catch((e: unknown) => console.error('browser request:', e));
  }
  const watcher = new ResizeObserver(fit);

  function show(view: () => void) {
    changedAt = performance.now();
    view();
  }

  async function load() {
    const mine = ++asked;
    try {
      const next = await getBrowserRequest();
      if (mine !== asked || !next || next.id === question()?.id) return;
      if (question()) replacedAt = performance.now();
      show(() => {
        setQuestion(next);
        setAny(false);
        setBusy(false);
        setFailed(false);
      });
      // Another address shows from its start, not from where the one before was scrolled to.
      if (address) address.scrollTop = 0;
    } catch (e) {
      console.error('browser request:', e);
      if (mine === asked) setFailed(true);
    }
  }
  const changed = () => void load();
  window.addEventListener(REQUEST_CHANGED, changed);
  onCleanup(() => {
    window.removeEventListener(REQUEST_CHANGED, changed);
    watcher.disconnect();
  });
  void load();

  const early = () => performance.now() - replacedAt < SETTLE_MS;

  async function answer(command: (id: string) => Promise<void>) {
    const q = question();
    if (!q || busy() || early()) return;
    setBusy(true);
    setFailed(false);
    try {
      await command(q.id); // and the app closes the window, or shows the next question
    } catch (e) {
      console.error('browser request:', e);
      if (question()?.id !== q.id) return;
      setFailed(true);
      setBusy(false);
    }
  }

  function turn(toAny: boolean) {
    if (busy() || early()) return;
    show(() => {
      setAny(toAny);
      setFailed(false);
    });
    // The control that had the focus is gone. After the menu has given it back.
    setTimeout(() => heading.focus());
  }

  const words = () => copy(question()!);
  const press = (f: () => void) => voidOn('void-button', 'void-click', f);

  return (
    <main class="browser-request">
      <div class="browser-request__body">
        <div class="browser-request__content" ref={(el) => { content = el; watcher.observe(el); }}>
          <Show when={question()}>
            <header>
              <h1 tabindex="-1" ref={(el) => { heading = el; }}>
                <img src={logoUrl} alt="" width="30" height="30" />
                {any() ? 'Allow any website?' : 'Open another website?'}
              </h1>
              <p class="browser-request__lead">{any() ? words().any : words().lead}</p>
            </header>
            <Show
              when={any()}
              fallback={(
                <>
                  <div class="browser-request__address">
                    <p class="browser-request__website">{websiteLabel(question()!.origin)}</p>
                    <p class="browser-request__url" ref={(el) => { address = el; }}>{question()!.url}</p>
                  </div>
                  <p class="browser-request__note">{words().note}</p>
                </>
              )}
            >
              <Show when={words().ownChrome}>
                <div class="browser-request__warning">
                  <svg
                    viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2"
                    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"
                  >
                    <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" />
                    <path d="M12 9v4" />
                    <path d="M12 17h.01" />
                  </svg>
                  <p>{words().ownChrome}</p>
                </div>
              </Show>
            </Show>
          </Show>
        </div>
      </div>

      <footer class="browser-request__footer" ref={(el) => { footer = el; }}>
        <p class="browser-request__failed" role="alert">{failed() ? 'Something went wrong.' : ''}</p>
        <Show when={question()}>
          <Show
            when={any()}
            fallback={(
              <>
                <void-dropdown-menu side="top" align="end">
                  <void-dropdown-menu-trigger>
                    <void-button variant="outline" aria-label="More options" prop:disabled={busy()}>
                      <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">
                        <circle cx="3" cy="8" r="1.25" />
                        <circle cx="8" cy="8" r="1.25" />
                        <circle cx="13" cy="8" r="1.25" />
                      </svg>
                    </void-button>
                  </void-dropdown-menu-trigger>
                  <void-dropdown-menu-content>
                    <MenuAction value="any" destructive onSelect={() => turn(true)}>Allow any website</MenuAction>
                  </void-dropdown-menu-content>
                </void-dropdown-menu>
                <void-button variant="outline" prop:disabled={busy()} ref={press(() => void answer(denyWebsite))}>Don't allow</void-button>
                <void-button variant="filled" prop:disabled={busy()} ref={press(() => void answer(allowWebsite))}>Allow this website</void-button>
              </>
            )}
          >
            <void-button variant="outline" prop:disabled={busy()} ref={press(() => turn(false))}>Cancel</void-button>
            <void-button variant="filled" color="error" prop:disabled={busy()} ref={press(() => void answer(allowAnyWebsite))}>Allow any website</void-button>
          </Show>
        </Show>
      </footer>
    </main>
  );
};

export default BrowserRequestWindow;

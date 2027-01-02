// SPDX-License-Identifier: Apache-2.0

import { Connection, type Owner, type Share } from './connection';
import { IDLE, type SharedTab } from './tab';
import { Toolbar } from './toolbar';

/** A shared tab, as the popup shows it. */
export interface Tab {
  tabId: number;
  title: string;
  /** An agent is connected. */
  working: boolean;
  /** Its name, '' if it has sent none. */
  agent: string;
  origin: string;
}

/** What the popup shows about its own tab, the one in front. */
export type State =
  | { status: 'connecting' | 'disconnected' | 'idle' | 'failed' }
  /** `access`: the desktop app can show who may use the tab. */
  | { status: 'shared'; working: boolean; agent: string; origin: string; access: boolean };

/** What the popup shows. `others` are the other shared tabs, the oldest first. */
export type View = State & { others: Tab[] };

/** What the popup says: first which tab it is for, then what the user wants. The numbers are tabs. */
export type PopupRequest =
  | { tab: number }
  | { share: number }
  | { access: number }
  | { files: number }
  | { stop: number }
  | { goTo: number }
  | { stopOthers: true };

interface Popup {
  tab: number;
  /** Its tab could not be shared. */
  failed: boolean;
}

/** Where the shared tabs are remembered, should the browser restart this worker. */
const SHARED = 'sharedTabs';

/** The shared tabs, each with its own connection to the desktop app, and the popup. */
export class Copilot implements Owner {
  /** Each has a tab, except one that waits for the button in a popup. Those with tabs are in the order of sharing. */
  private connections: Connection[] = [];
  private readonly popups = new Map<chrome.runtime.Port, Popup>();
  /** The tab that the user looks at, as far as it is known. */
  private front: number | undefined;
  private looks = 0;
  private readonly toolbar = new Toolbar();
  /** The new numbers of shared tabs that the browser replaced. An open popup still says the old one. */
  private readonly replaced = new Map<number, number>();
  /** The tabs whose share is over, until the debugger has gone. */
  private readonly closing = new Map<number, Promise<unknown>>();
  /** The same tabs: what the browser says of them still counts, as one may be on its way back. */
  private readonly ending = new Set<SharedTab>();
  /** Done when the tabs of a worker that has ended are free. */
  private readonly recovered: Promise<unknown>;
  /** What is saved, one after the other. */
  private saved: Promise<unknown>;

  /** `idleTime`: how long the debugger stays on a tab after the last action, in ms. */
  constructor(private readonly idleTime = IDLE) {
    // The browser keeps the icon of a worker that has ended.
    this.toolbar.show(null);
    // A worker that has ended can't go on with its tabs: let go of them.
    this.recovered = chrome.storage.session
      .get(SHARED)
      .then(async (stored) => {
        const tabs = stored[SHARED];
        if (!Array.isArray(tabs)) return;
        await Promise.all(tabs.map((tabId) => chrome.debugger.detach({ tabId }).catch(() => {})));
        await chrome.storage.session.remove(SHARED);
      })
      .catch(() => {});
    this.saved = this.recovered;
  }

  /** The connection of this shared tab. */
  private of(tabId: number | undefined): Connection | undefined {
    return tabId === undefined ? undefined : this.connections.find((c) => c.share?.tab.tabId === tabId);
  }

  /** The number that this tab has now. */
  private current(tabId: number): number {
    let now = tabId;
    for (let next = this.replaced.get(now); next !== undefined; next = this.replaced.get(now)) now = next;
    return now;
  }

  /** The connection that the next tab can have. */
  private spare(): Connection | undefined {
    const spare = this.connections.filter((c) => !c.share);
    return spare.find((c) => c.greeted) ?? spare[0];
  }

  /** The shares that the desktop app knows of. */
  private shares(): Share[] {
    return this.connections.flatMap(({ share }) => (share?.known ? [share] : []));
  }

  // The popup

  popup(port: chrome.runtime.Port): void {
    if (port.name !== 'popup') return port.disconnect();
    const popup: Popup = { tab: chrome.tabs.TAB_ID_NONE, failed: false };
    this.popups.set(port, popup);
    port.onDisconnect.addListener(() => {
      this.popups.delete(port);
      this.rest();
    });
    port.onMessage.addListener((m: PopupRequest) => {
      if ('tab' in m) {
        popup.tab = this.current(m.tab);
        this.front = popup.tab;
        this.prepare();
        port.postMessage(this.view(popup));
        this.showDot();
      } else if ('share' in m) void this.start(this.current(m.share), popup);
      else if ('access' in m) this.of(this.current(m.access))?.openAccess();
      else if ('files' in m) this.of(this.current(m.files))?.shareFiles();
      else if ('stop' in m) this.of(this.current(m.stop))?.end('USER_STOPPED');
      else if ('goTo' in m) void this.goTo(this.current(m.goTo));
      else if ('stopOthers' in m) {
        for (const { tab } of this.shares()) if (tab.tabId !== popup.tab) this.of(tab.tabId)?.end('USER_STOPPED');
      }
    });
  }

  private view(popup: Popup): View {
    const others = this.shares()
      .filter((s) => s.tab.tabId !== popup.tab)
      .map(({ tab, title, session, agent, origin }) => ({ tabId: tab.tabId, title, working: session !== null, agent, origin }));
    return { ...this.state(popup, others.length > 0), others };
  }

  private state(popup: Popup, others: boolean): State {
    const own = this.of(popup.tab);
    if (own?.share) {
      const { session, agent, origin } = own.share;
      return { status: 'shared', working: session !== null, agent, origin, access: own.access };
    }
    const spare = this.spare();
    // With other tabs shared the desktop app runs, and only this connection was lost.
    if (!spare) return { status: others ? 'failed' : 'disconnected' };
    if (popup.failed) return { status: 'failed' };
    return { status: spare.greeted ? 'idle' : 'connecting' };
  }

  changed(): void {
    for (const [port, popup] of this.popups) port.postMessage(this.view(popup));
    this.showDot();
  }

  /** The dot is for the tab in front. In front of any other tab it says that there are shared ones. */
  private showDot(): void {
    const shares = this.shares();
    const own = shares.filter((s) => s.tab.tabId === this.front);
    const shown = own.length > 0 ? own : shares;
    if (shown.length === 0) this.toolbar.show(null);
    else this.toolbar.show(shown.some((s) => s.session) ? 'working' : 'waiting');
  }

  private async goTo(tabId: number): Promise<void> {
    if (!this.of(tabId)) return;
    try {
      const tab = await chrome.tabs.update(tabId, { active: true });
      if (tab) await chrome.windows.update(tab.windowId, { focused: true });
    } catch {
      // It was closed at this moment.
    }
  }

  // Sharing

  /** Connects for a popup whose tab may be shared next. Only what the user does leads here. */
  private prepare(): void {
    if (this.spare() || ![...this.popups.values()].some((p) => !this.of(p.tab))) return;
    this.connections.push(new Connection(this, this.idleTime));
  }

  /** The user pressed the button for this tab. */
  private async start(tabId: number, popup: Popup): Promise<void> {
    if (this.of(tabId)) return;
    const connection = this.spare();
    if (!connection) {
      this.prepare();
      return this.changed();
    }
    if (!connection.greeted) return;
    popup.failed = false;
    this.connections = [...this.connections.filter((c) => c !== connection), connection];
    const started = connection.start(tabId);
    this.prepare(); // for another popup
    if (await started) return;
    popup.failed = true;
    await this.remember();
    this.changed();
    this.rest();
  }

  free(tabId: number): Promise<unknown> {
    return Promise.all([this.recovered, this.closing.get(tabId)]);
  }

  remember(): Promise<unknown> {
    this.saved = this.saved
      .then(() => {
        const shared = this.connections.flatMap(({ share }) => (share ? [share.tab.tabId] : []));
        const tabs = [...new Set([...shared, ...this.closing.keys()])];
        return tabs.length > 0 ? chrome.storage.session.set({ [SHARED]: tabs }) : chrome.storage.session.remove(SHARED);
      })
      .catch(() => {});
    return this.saved;
  }

  ended({ tab }: Share): void {
    const { tabId } = tab;
    const closed: Promise<unknown> = Promise.allSettled([this.closing.get(tabId), tab.close()]).then(async () => {
      this.ending.delete(tab);
      if (this.closing.get(tabId) === closed) this.closing.delete(tabId);
      await this.remember();
      this.rest();
    });
    this.closing.set(tabId, closed);
    this.ending.add(tab);
    this.changed();
  }

  lost(connection: Connection): void {
    this.connections = this.connections.filter((c) => c !== connection);
    this.changed();
  }

  /** Leaves the connections that nobody needs. An open popup needs one without a tab. */
  private rest(): void {
    // A connection keeps this worker alive, until every debugger has gone.
    if (this.closing.size > 0) return;
    const kept = this.popups.size > 0 ? this.spare() : undefined;
    for (const c of this.connections.filter((c) => !c.share && c !== kept)) c.disconnect();
  }

  // Events of the browser

  tabRemoved(tabId: number): void {
    this.of(tabId)?.end('TAB_CLOSED', true);
  }

  /** The same tab for the user, with another number. */
  tabReplaced(added: number, removed: number): void {
    const tab = this.of(removed)?.share?.tab;
    if (!tab) return;
    this.replaced.delete(added); // no circles, should a number come back
    this.replaced.set(removed, added);
    for (const popup of this.popups.values()) if (popup.tab === removed) popup.tab = added;
    if (this.front === removed) this.front = added;
    tab.replaced(added);
    void this.remember();
    this.changed();
  }

  tabCreated(tab: chrome.tabs.Tab): void {
    if (tab.id !== undefined && this.connections.some((c) => c.share?.tab.isPopup(tab))) chrome.tabs.remove(tab.id).catch(() => {});
  }

  tabUpdated(tabId: number, tab: chrome.tabs.Tab): void {
    this.of(tabId)?.updated(tab);
  }

  /** The user may look at another tab now, in this window or another. */
  async frontChanged(): Promise<void> {
    if (this.shares().length === 0) return; // no dot; the popup says which tab it is for
    const look = ++this.looks;
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    if (look !== this.looks) return;
    this.front = tab?.id;
    this.showDot();
  }

  debuggerEvent(source: chrome.debugger.DebuggerSession, method: string, params?: object): void {
    if (source.sessionId) return;
    // A tab can be shared again while its last share ends. Only one of them has the debugger.
    for (const tab of this.ending) if (tab.tabId === source.tabId) tab.onEvent(method, params ?? {});
    this.of(source.tabId)?.share?.tab.onEvent(method, params ?? {});
  }

  debuggerDetached(source: chrome.debugger.Debuggee, reason: string): void {
    // The user can also stop in the browser's own bar, even at the moment when the debugger goes by itself.
    if (reason === 'canceled_by_user') {
      if (source.tabId === undefined) return;
      const tabId = this.current(source.tabId);
      // Of a tab that was replaced just now, the debugger may be on the new one already.
      this.of(tabId)?.end('USER_STOPPED', tabId === source.tabId);
    } else this.of(source.tabId)?.share?.tab.debuggerLost();
  }
}

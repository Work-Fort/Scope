// SPDX-License-Identifier: Apache-2.0

import { BrowserErrorCode, BrowserImageFormat } from '@workfort/proto';
import { CommandError, type Command, type Debuggee } from './debuggee';
import { bounded } from './image';
import { log } from './log';
import { originOf } from './origin';
import * as inPage from './page';
import { approvalOf, MAX_RESPONSE, MAX_SCREENSHOT_CHUNK, type Policy, type Request } from './protocol';
import { ActionError, type Performer, type Result, type Run } from './session';

/** How long an action waits for what it set off: a page that loads, or a popup. */
const SETTLE = 150;
/** Limits the wait for a page that an action set off. */
const LOAD = 10_000;
/** How long after Page.windowOpen its tab appears at most. */
const ANNOUNCED = 2000;
/** How long the debugger, and with it the browser's bar, stays after the last action. */
export const IDLE = 15_000;
/** How long the end of sharing waits until the page is as it was. */
const CLEAN_UP = 1000;
/** How long a page may stay empty before the tab leaves it: it can be just about to show something. */
const EMPTY = 400;
const MAX_NODES = 5000;
/** How many elements are remembered, for a page that makes new ones all the time. */
const MAX_REFS = 100_000;
const MAX_NODE_TEXT = 500;
/** Leaves room for the rest of the answer. */
const MAX_SNAPSHOT = MAX_RESPONSE - 64 * 1024;
const WORLD = 'workfort-copilot';
const FRAMES = ['IFRAME', 'FRAME', 'OBJECT', 'EMBED', 'FENCEDFRAME'];

/** What the page is told about a file besides its content. */
export interface FileInfo {
  name: string;
  mimeType: string;
}

export interface Blocked {
  id: string;
  kind: 'NAVIGATION' | 'POPUP';
  origin: string;
  /** For the user only. The agent gets neither this nor the origin. */
  url: string;
}

export interface TabHooks {
  /** The page wants to go where the user has not approved it. */
  blocked(b: Blocked): void;
  /** Nobody has to decide about it any more. */
  blockGone(id: string): void;
  /**
   * Gets a file from the desktop app, which checks its approval again. `take` gets the
   * content in base64, one part after the other.
   */
  file(request: Request, fileId: string, origin: string, signal: AbortSignal, take: (part: string) => Promise<void>): Promise<FileInfo>;
  /** The tab is still open after the browser replaced it or took the debugger away. */
  found(tab: chrome.tabs.Tab): void;
  /** It is not. */
  closed(): void;
}

interface Held extends Blocked {
  /** The held request of a form. A link has failed already, and is made anew. */
  request?: string;
}

/** One step of the tab's history, as the browser numbers them. */
interface Entry {
  id: number;
  url: string;
}

interface Page {
  origin: string;
  loader: string;
  /** The isolated world of its main frame. */
  world: number;
}

interface AXValue {
  value?: unknown;
}
interface AXNode {
  nodeId: string;
  ignored: boolean;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  properties?: { name: string; value: AXValue }[];
  parentId?: string;
  childIds?: string[];
  backendDOMNodeId?: number;
}
interface DOMNode {
  nodeName: string;
  backendNodeId: number;
  attributes?: string[];
  children?: DOMNode[];
  shadowRoots?: DOMNode[];
}

const refuse = (code: BrowserErrorCode, message: string) => new ActionError(code, message);
const gone = () => refuse(BrowserErrorCode.INVALID_REQUEST, 'The element is gone. Take a new snapshot.');
const interrupted = () =>
  refuse(BrowserErrorCode.INVALID_REQUEST, 'The browser interrupted the action. The tab is still shared. Take a new snapshot, then try again.');
const notApproved = () => refuse(BrowserErrorCode.ORIGIN_APPROVAL_REQUIRED, 'The user has not approved this website.');

/** Rejects when the signal is aborted, without waiting for the promise. */
function during<T>(signal: AbortSignal, promise: Promise<T>): Promise<T> {
  promise.catch(() => {}); // when nobody waits any more
  return new Promise((resolve, reject) => {
    const stop = () => reject(new CommandError('aborted'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/**
 * The one tab that the user shares, for as long as it is shared. Everything
 * happens in the main frame: iframes are never read, clicked, typed into or shown.
 */
export class SharedTab implements Performer {
  /** What the user allows. Null while no agent is connected: then the page is left alone. */
  private policy: Policy | null = null;
  private mainFrame = '';
  private loading = false;
  /** The loader of the last page whose DOM was complete. */
  private parsed = '';
  private held: Held | null = null;
  /** Counts what was blocked; `blockError` is about the last one. */
  private blocks = 0;
  private blockError = notApproved();
  /** Counts what wanted a window. */
  private popups = 0;
  private announced: { url: string; at: number } | null = null;
  private acting = false;
  /** How many actions run. One that was cancelled can still be ending when the next begins. */
  private active = 0;
  private closed = false;
  /** Done when the debugger is attached and set up. Null while the tab is only shared. */
  private ready: Promise<void> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Interrupts the actions that run, for when the debugger is lost. */
  private readonly interrupts = new Set<AbortController>();
  /** Done when it is known whether the tab outlived the loss of the debugger. */
  private checked: Promise<void> = Promise.resolve();
  private readonly watchers = new Set<() => void>();
  /** Where the tab was before the last action that could lead it away. */
  private prior: Entry | null = null;
  /** The address that the tab goes back to. It was there already, so nobody has to approve it. */
  private returning = '';
  /** Done when the tab is not left on an empty page. */
  private recovered: Promise<void> = Promise.resolve();
  /** What must be undone in the page before the debugger goes. */
  private readonly undoing = new Set<Promise<unknown>>();
  /**
   * The elements that `refsAgent` knows from its snapshots of the document `refsLoader`. They
   * outlast a session, as each command of scope-browser is one, but not the debugger, whose
   * node numbers they stand for. No ref is ever used again.
   */
  private refs = new Map<string, { node: number; loader: string }>();
  private refOf = new Map<number, string>();
  private lastRef = 0;
  private refsAgent = '';
  private refsLoader = '';

  constructor(
    private readonly debuggee: Debuggee,
    private readonly hooks: TabHooks,
    private readonly idleTime = IDLE,
  ) {}

  get tabId(): number {
    return this.debuggee.tabId;
  }

  /** The debugger comes only with an action that needs it, as the browser shows a bar in every window meanwhile. */
  private attach(): Promise<void> {
    if (this.ready) return this.ready;
    const ready = this.setUp();
    this.ready = ready;
    ready.catch(() => {
      if (this.ready === ready) void this.detach();
    });
    return ready;
  }

  private async setUp(): Promise<void> {
    await this.debuggee.attach();
    if (this.closed) throw new CommandError('closed');
    const { frameTree } = await this.debuggee.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree');
    this.mainFrame = frameTree.frame.id;
    await this.debuggee.send('Page.enable');
    await this.debuggee.send('Page.setLifecycleEventsEnabled', { enabled: true });
    await this.debuggee.send('Page.setPrerenderingAllowed', { isAllowed: false });
    // Every document waits, after each redirect too, before a byte is sent.
    await this.debuggee.send('Fetch.enable', {
      patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }],
    });
  }

  /** The debugger goes, the tab stays shared. */
  private detach(): Promise<void> {
    clearTimeout(this.idleTimer);
    this.ready = null;
    this.loading = false;
    this.returning = '';
    this.forget();
    return this.debuggee.detach();
  }

  /** Starts the time until the debugger goes, unless an action runs or the user still has to decide. */
  private rest(): void {
    clearTimeout(this.idleTimer);
    if (this.closed || !this.ready || this.active > 0 || this.held) return;
    this.idleTimer = setTimeout(() => void this.detach(), this.idleTime);
  }

  /** A new session of this agent, '' if it is unknown. */
  begin(policy: Policy, agent: string): void {
    this.policy = policy;
    this.abandon('session_replaced');
    // Two unknown agents may be different ones.
    if (!agent || agent !== this.refsAgent) this.forget();
    this.refsAgent = agent;
  }

  /** A change of what is allowed, or, with null, the end of the session. */
  allow(policy: Policy | null): void {
    this.policy = policy;
    if (!policy) {
      this.abandon('session_ended');
    } else if (policy.allowAnyOrigin && this.held) {
      // Nobody has to decide about it any more.
      const b = this.held;
      this.held = null;
      this.hooks.blockGone(b.id);
      this.resume(b);
      this.rest();
      this.changed();
    }
  }

  private forget(): void {
    this.refs.clear();
    this.refOf.clear();
  }

  /** Lets go of the tab. The caller has aborted what ran. */
  async close(): Promise<void> {
    this.closed = true;
    this.policy = null;
    clearTimeout(this.idleTimer);
    this.forget();
    // Chrome sends a held request when the debugger goes, so it must fail before that.
    this.abandon('share_ended');
    await Promise.race([Promise.allSettled([this.recovered, ...this.undoing]), sleep(CLEAN_UP)]);
    await this.detach();
  }

  /** The tab, or the debugger on it, is gone already. */
  lost(): void {
    this.closed = true;
    this.policy = null;
    this.held = null;
    clearTimeout(this.idleTimer);
    this.ready = null;
    this.forget();
    this.debuggee.gone();
  }

  /** The browser has taken the debugger away, but not because of the user. While the tab is open it stays shared. */
  debuggerLost(): void {
    // Otherwise it went by itself, or `setUp` fails.
    if (this.closed || !this.debuggee.attached) return;
    this.debuggee.gone();
    this.interrupt();
    this.checked = this.check(() => true);
  }

  /** The browser has put another tab in the place of this one, such as a page that it loaded ahead. */
  replaced(tabId: number): void {
    if (this.closed) return;
    this.interrupt(); // first, as what is held must fail while the debugger is there
    this.debuggee.move(tabId);
    this.checked = this.check((tab) => originOf(tab.url || tab.pendingUrl) !== '');
  }

  /** Forgets all that hangs on the debugger. */
  private interrupt(): void {
    clearTimeout(this.idleTimer);
    this.ready = null;
    this.loading = false;
    this.prior = null;
    this.returning = '';
    this.forget();
    void this.release();
    for (const i of this.interrupts) i.abort();
  }

  private async check(valid: (tab: chrome.tabs.Tab) => boolean): Promise<void> {
    let tabId: number;
    let tab: chrome.tabs.Tab | null;
    do {
      ({ tabId } = this);
      tab = await chrome.tabs.get(tabId).catch(() => null);
    } while (tabId !== this.tabId); // replaced meanwhile
    if (this.closed) return;
    if (tab && valid(tab)) this.hooks.found(tab);
    else this.hooks.closed();
  }

  /** The origin of the tab's address, only when it is approved. It needs no debugger. */
  async origin(): Promise<string> {
    const tab = await chrome.tabs.get(this.tabId).catch(() => null);
    const origin = originOf(tab?.url);
    return this.approved(origin) ? origin : '';
  }

  // Gates

  onEvent(method: string, params: Record<string, any>): void {
    // What comes late, after the debugger went, is no longer held back by anybody.
    if (!this.ready) return;
    // At the end of sharing the tab may still go back, which must not wait for anybody.
    if (this.closed && method !== 'Fetch.requestPaused' && method !== 'Page.frameNavigated') return;
    switch (method) {
      case 'Fetch.requestPaused':
        this.document(params.requestId, params.frameId, params.request.url, params.request.method);
        break;
      case 'Page.windowOpen':
        if (this.policy) {
          this.announced = { url: params.url, at: Date.now() };
          this.popup(params.url);
        }
        break;
      case 'Page.javascriptDialogOpening':
        // "No" to every question that an action set off, as an order may depend on it;
        // but a page may be left. Other dialogs are for the user.
        if (this.acting) this.post('Page.handleJavaScriptDialog', { accept: params.type === 'beforeunload' });
        break;
      case 'Page.lifecycleEvent':
        if (params.frameId === this.mainFrame && params.name === 'DOMContentLoaded') {
          this.parsed = params.loaderId;
          this.loading = false;
          this.changed();
        }
        break;
      case 'Page.frameNavigated':
        if (params.frame.id === this.mainFrame) {
          this.returning = '';
          // Such a page is complete at once, and tells of nothing else.
          if (params.type === 'BackForwardCacheRestore') this.loading = false;
          this.changed();
        }
        break;
      case 'Page.frameStoppedLoading':
        if (params.frameId === this.mainFrame) {
          this.loading = false;
          this.changed();
        }
        break;
    }
  }

  /** Is this new tab the popup that the page has just announced? Then it has to go. */
  isPopup(tab: chrome.tabs.Tab): boolean {
    const a = this.announced;
    const url = tab.pendingUrl || tab.url || '';
    if (this.closed || !a || Date.now() - a.at > ANNOUNCED || !['', 'about:blank', a.url].includes(url)) return false;
    this.announced = null;
    return true;
  }

  /** The user's answer. What was blocked goes on in this same tab; the action behind it isn't done again. */
  decide(id: string, approved: boolean): void {
    const b = this.held;
    if (!b || b.id !== id || !this.policy) return;
    this.held = null;
    if (approved) {
      if (!this.approved(b.origin)) this.policy.approvedOrigins = [...this.policy.approvedOrigins, b.origin];
      this.resume(b);
    } else {
      if (b.request) this.post('Fetch.failRequest', { requestId: b.request, errorReason: 'Aborted' });
      this.recover('denied');
    }
    this.rest();
    this.changed();
  }

  /** Goes where the page wanted to, in this same tab. */
  private resume(b: Pick<Held, 'url' | 'request'>): void {
    this.loading = true;
    if (b.request) this.post('Fetch.continueRequest', { requestId: b.request });
    else this.post('Page.navigate', { url: b.url });
  }

  /** '' is every address that no website has, such as those of file: and chrome:. */
  private approved(origin: string): boolean {
    return origin !== '' && !!this.policy && (this.policy.allowAnyOrigin || this.policy.approvedOrigins.includes(origin));
  }

  private document(request: string, frame: string, url: string, method: string): void {
    const main = frame === this.mainFrame;
    const origin = originOf(url);
    const back = main && this.returning !== '' && url === this.returning;
    if (main && !back) this.returning = '';
    if (!main || !this.policy || back || this.approved(origin)) {
      if (main) {
        void this.release();
        this.loading = true;
        this.changed();
      }
      this.post('Fetch.continueRequest', { requestId: request });
      return;
    }
    // Hold only what can't be made again. "Aborted" leaves the page as it is.
    const hold = method !== 'GET' && origin !== '';
    log('navigation_blocked', { to: redacted(url), method, held: hold, acting: this.acting });
    if (!hold) this.post('Fetch.failRequest', { requestId: request, errorReason: 'Aborted' });
    this.block({ kind: 'NAVIGATION', origin, url, ...(hold && { request }) });
  }

  /** A window never opens. Only when every website is allowed does its page come into this tab without asking. */
  private popup(url: string): void {
    this.popups++;
    const origin = originOf(url);
    if (!this.policy?.allowAnyOrigin || !origin) return this.block({ kind: 'POPUP', origin, url });
    void this.release();
    this.resume({ url });
    this.changed();
  }

  /** Holds this for the user, in place of what was held before. */
  private block(b: Omit<Held, 'id'>): void {
    void this.release();
    this.blocks++;
    this.loading = false;
    this.blockError =
      b.kind === 'POPUP'
        ? refuse(BrowserErrorCode.POPUP_BLOCKED, 'The page tried to open another window.')
        : refuse(BrowserErrorCode.ORIGIN_APPROVAL_REQUIRED, 'The page tried to go to a website that the user has not approved.');
    // Without a web origin there is nothing to approve.
    if (b.origin) {
      this.held = { ...b, id: crypto.randomUUID() };
      const { id, kind, origin, url } = this.held;
      this.hooks.blocked({ id, kind, origin, url });
    } else if (b.kind === 'NAVIGATION') {
      this.recover('no_web_address');
    }
    this.rest();
    this.changed();
  }

  /** Gives up what is held. */
  private async release(): Promise<void> {
    const b = this.held;
    this.held = null;
    if (!b) return;
    this.hooks.blockGone(b.id);
    this.rest();
    if (b.request) await this.debuggee.send('Fetch.failRequest', { requestId: b.request, errorReason: 'Aborted' }).catch(() => {});
  }

  /** Nobody is left to decide about what is held, so the tab must not wait for it. */
  private abandon(why: string): void {
    if (!this.held) return;
    log('block_abandoned', { why, kind: this.held.kind, to: redacted(this.held.url) });
    const failed = this.release();
    this.recover(why, failed);
  }

  /**
   * Takes the tab back to where it was before the action, if what was blocked leaves it on an
   * empty page: one that exists only to lead on, such as the first page of a sign-in.
   */
  private recover(why: string, after: Promise<unknown> = Promise.resolve()): void {
    const { ready } = this;
    if (!ready) return;
    const recovering = after
      .then(() => this.goBack(why, () => this.ready === ready && !this.held && !this.loading))
      .catch(() => log('recovery_failed', { why }));
    // A page that hangs must not hold up the next action.
    this.recovered = Promise.race([recovering, sleep(CLEAN_UP)]);
  }

  /** `still` is false once the tab is on its way to somewhere else. */
  private async goBack(why: string, still: () => boolean): Promise<void> {
    const { prior } = this;
    if (!prior || !still()) return;
    const { entries, now } = await this.history();
    // By its number, as a page can change its own address. Without one the page was replaced.
    const target = entries.find(({ id }) => id === prior.id);
    if (!target || !originOf(target.url) || now?.id === target.id) return;
    const { world } = await this.page();
    const isEmpty = async () => (await this.call({ executionContextId: world }, inPage.isEmpty, [])).value;
    let empty = await isEmpty();
    for (let waited = 0; empty && waited < EMPTY; waited += 100) {
      await sleep(100);
      empty = await isEmpty();
    }
    if (!still()) return;
    log('tab_recovery', { why, from: redacted(now?.url), to: redacted(target.url), back: empty });
    if (!empty) return;
    this.prior = null;
    this.returning = target.url.replace(/#.*$/s, '');
    this.loading = true;
    try {
      await this.debuggee.send('Page.navigateToHistoryEntry', { entryId: prior.id });
      // The debugger must not go while it holds the request.
      await this.until(new AbortController().signal, () => this.returning === '', CLEAN_UP);
    } catch (e) {
      this.returning = '';
      this.loading = false;
      this.changed();
      throw e;
    }
  }

  private async history(): Promise<{ entries: Entry[]; now: Entry | undefined }> {
    const { entries, currentIndex } = await this.debuggee.send<{ entries: Entry[]; currentIndex: number }>('Page.getNavigationHistory');
    return { entries, now: entries[currentIndex] };
  }

  /** Remembers where the tab is, before an action that can lead it away. */
  private async mark(run: Run): Promise<void> {
    this.prior = null;
    try {
      this.prior = (await during(run.signal, this.history())).now ?? null;
    } catch (e) {
      if (run.signal.aborted) throw e;
    }
  }

  private post(command: Command, params: object): void {
    this.debuggee.send(command, params).catch(() => {});
  }

  private changed(): void {
    for (const watcher of [...this.watchers]) watcher();
  }

  private async until(signal: AbortSignal, condition: () => boolean, ms?: number): Promise<void> {
    if (condition()) return;
    let watcher = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await during(
        signal,
        new Promise<void>((done) => {
          watcher = () => condition() && done();
          this.watchers.add(watcher);
          if (ms !== undefined) timer = setTimeout(done, ms);
        }),
      );
    } finally {
      this.watchers.delete(watcher);
      clearTimeout(timer);
    }
  }

  // Actions

  async perform(request: Request, run: Run): Promise<Result[]> {
    const { action } = request;
    // It has nothing to do with the page. The desktop app knows the files, and fills in the page
    // of the list that begins at this cursor.
    if (action.case === 'listApprovedFiles') return [{ case: 'approvedFiles', value: { nextCursor: action.value.cursor } }];
    if (this.held) {
      throw this.held.kind === 'POPUP'
        ? refuse(BrowserErrorCode.POPUP_BLOCKED, 'The user has to decide about another window first.')
        : refuse(BrowserErrorCode.ORIGIN_APPROVAL_REQUIRED, 'The user has to decide about another website first.');
    }
    this.active++;
    clearTimeout(this.idleTimer);
    const lost = new AbortController();
    this.interrupts.add(lost);
    // A mere pause goes on without the debugger.
    const pause = action.case === 'wait' && action.value.until.case === 'durationMs';
    const signal = pause ? run.signal : AbortSignal.any([run.signal, lost.signal]);
    try {
      await during(run.signal, this.checked);
      await during(run.signal, this.recovered);
      return await this.run(request, {
        signal,
        get touched() {
          return run.touched;
        },
        set touched(touched) {
          run.touched = touched;
        },
      });
    } catch (e) {
      if (!lost.signal.aborted || run.signal.aborted) throw e;
      // If the tab is closed, the end of the share answers first.
      await during(run.signal, this.checked);
      throw interrupted();
    } finally {
      this.interrupts.delete(lost);
      this.active--;
      this.rest();
    }
  }

  private async run(request: Request, run: Run): Promise<Result[]> {
    const { action } = request;
    // What is refused anyway, and a mere pause, don't bring the debugger.
    if (action.case === 'navigate') {
      if (!this.approved(originOf(action.value.url))) throw notApproved();
    } else if (!this.ready) {
      if (!(await during(run.signal, this.origin()))) throw notApproved();
      if (action.case === 'wait' && action.value.until.case === 'durationMs') {
        await this.wait(run, action.value.until);
        return [await this.done(run)];
      }
    }
    await during(run.signal, this.attach()).catch((e) => {
      throw run.signal.aborted ? e : refuse(BrowserErrorCode.INVALID_REQUEST, 'The browser does not let the extension work in this tab now.');
    });
    this.acting = true;
    try {
      const before = this.blocks;
      if (['navigate', 'click', 'type', 'select'].includes(action.case!)) await this.mark(run);
      if (action.case === 'navigate') {
        await this.navigate(run, action.value.url);
        return [await this.done(run)];
      }
      await this.until(run.signal, () => !this.loading, LOAD);
      if (this.blocks !== before) throw this.blockError;
      const page = await during(run.signal, this.page());
      if (!this.approved(page.origin)) throw notApproved();
      switch (action.case) {
        case 'snapshot':
          return [await this.snapshot(run, page)];
        case 'screenshot':
          return await this.screenshot(run, page, action.value);
        case 'wait':
          await this.wait(run, action.value.until);
          return [await this.done(run)];
        case 'click':
          await this.click(run, page, action.value.elementRef);
          break;
        case 'type':
          await this.type(run, page, action.value);
          break;
        case 'select':
          await this.act(run, page, action.value.elementRef, inPage.choose, [action.value.values], 'The list has no such options.');
          break;
        case 'scroll':
          await this.scroll(run, page, action.value);
          break;
        case 'uploadApprovedFile':
          await this.upload(run, page, request, action.value);
          break;
        default:
          throw refuse(BrowserErrorCode.INVALID_REQUEST, 'This is not an action.');
      }
      await this.settle(run, before);
      return [await this.done(run)];
    } finally {
      this.acting = false;
    }
  }

  private async done(run: Run): Promise<Result> {
    const page = this.ready && (await during(run.signal, this.page()).catch(() => null));
    if (!this.ready) return { case: 'actionOk', value: { targetOrigin: await this.origin() } };
    return { case: 'actionOk', value: { targetOrigin: page && this.approved(page.origin) ? page.origin : '' } };
  }

  /** Waits for what a finished action set off. */
  private async settle(run: Run, before: number): Promise<void> {
    await this.until(run.signal, () => this.blocks !== before, SETTLE);
    await this.until(run.signal, () => !this.loading || this.blocks !== before, LOAD);
    if (this.blocks !== before) throw this.blockError;
  }

  /** What the tab shows now, as the browser says. */
  private async page(): Promise<Page> {
    const { frameTree } = await this.debuggee.send<{ frameTree: { frame: { id: string; loaderId: string; securityOrigin: string } } }>(
      'Page.getFrameTree',
    );
    const { id, loaderId, securityOrigin } = frameTree.frame;
    this.mainFrame = id;
    if (loaderId !== this.refsLoader) {
      this.forget();
      this.refsLoader = loaderId;
    }
    const { executionContextId: world } = await this.debuggee.send<{ executionContextId: number }>('Page.createIsolatedWorld', {
      frameId: id,
      worldName: WORLD,
    });
    // securityOrigin comes from the address. The document itself can be opaque, as in a sandbox.
    const own = await this.evaluate<string>(world, 'self.origin');
    return { origin: own === securityOrigin ? originOf(own) : '', loader: loaderId, world };
  }

  private async evaluate<T>(world: number, expression: string): Promise<T> {
    const { result } = await this.debuggee.send<{ result: { value: T } }>('Runtime.evaluate', {
      contextId: world,
      returnByValue: true,
      expression,
    });
    return result.value;
  }

  /** Calls a function of page.ts. */
  private async call<A extends unknown[], R>(
    on: { objectId: string } | { executionContextId: number },
    fn: (this: any, ...args: A) => R,
    args: object[],
    byValue = true,
  ): Promise<{ value: R; objectId?: string }> {
    const { result, exceptionDetails } = await this.debuggee.send<{
      result: { value: R; objectId?: string };
      exceptionDetails?: object;
    }>('Runtime.callFunctionOn', { ...on, functionDeclaration: fn.toString(), arguments: args, returnByValue: byValue });
    if (exceptionDetails) throw new CommandError('the page did not allow it');
    return result;
  }

  /** The element of a ref, still in the document that the snapshot was of. */
  private async element(run: Run, page: Page, ref: string): Promise<{ objectId: string }> {
    const known = this.refs.get(ref);
    if (!known || known.loader !== page.loader) throw gone();
    try {
      const { object } = await during(
        run.signal,
        this.debuggee.send<{ object: { objectId: string } }>('DOM.resolveNode', {
          backendNodeId: known.node,
          executionContextId: page.world,
        }),
      );
      const { objectId } = await during(
        run.signal,
        this.call({ objectId: object.objectId }, inPage.present, [{ value: page.origin }], false),
      );
      if (objectId) return { objectId };
    } catch (e) {
      if (run.signal.aborted || !(e instanceof CommandError)) throw e;
    }
    throw gone();
  }

  /** Does something to an element that is one call in the page. */
  private async act<A extends unknown[]>(
    run: Run,
    page: Page,
    ref: string,
    fn: (this: any, ...args: A) => boolean | void,
    args: A,
    otherwise: string,
  ): Promise<{ objectId: string }> {
    const element = await this.element(run, page, ref);
    run.touched = true;
    const { value } = await during(run.signal, this.call(element, fn, args.map((value) => ({ value }))));
    if (value === false) throw refuse(BrowserErrorCode.INVALID_REQUEST, otherwise);
    return element;
  }

  private async navigate(run: Run, url: string): Promise<void> {
    // Again: the user can have changed it while the debugger came.
    if (!this.approved(originOf(url))) throw notApproved();
    const before = this.blocks;
    run.touched = true;
    let loader: string | undefined;
    let failed = false;
    const going = this.debuggee.send<{ loaderId?: string; errorText?: string }>('Page.navigate', { url }).then((r) => {
      loader = r.loaderId;
      failed = !!r.errorText;
    });
    const answered = going.then(
      () => true,
      () => (failed = true),
    );
    let over = false;
    void answered.then(() => {
      over = true;
      this.changed();
    });
    try {
      // The answer comes only when the page does, so not while a redirect is held.
      await this.until(run.signal, () => over || this.blocks !== before);
      if (this.blocks !== before) throw this.blockError;
      if (failed) throw refuse(BrowserErrorCode.INVALID_REQUEST, 'The page did not load.');
      // Without a loader it is the same page, at another place.
      if (loader) await this.until(run.signal, () => this.parsed === loader || this.blocks !== before);
    } catch (e) {
      if (run.signal.aborted) {
        // Before the new page is there, stopping keeps the old one. After that it would leave
        // half a page, so the new one, which is approved, loads to its end.
        const stop = !over && !this.closed;
        log('navigation_interrupted', { to: redacted(url), committed: over && !failed, stopped: stop, closed: this.closed });
        if (stop) this.stop(answered, () => loader !== undefined);
      }
      throw e;
    }
    await this.settle(run, before);
  }

  /** Stops a page that is not there yet. If it came at the same moment, half of it may be left. */
  private stop(answered: Promise<unknown>, came: () => boolean): void {
    this.post('Page.stopLoading', {});
    const settled = Promise.race([answered, sleep(CLEAN_UP)]).then(() => {
      if (!came()) return;
      this.loading = false;
      return this.goBack('stopped', () => !!this.ready && !this.held && !this.loading);
    });
    this.recovered = Promise.race([settled.catch(() => {}), sleep(CLEAN_UP)]);
  }

  private async click(run: Run, page: Page, ref: string): Promise<void> {
    const element = await this.element(run, page, ref);
    const hidden = () => refuse(BrowserErrorCode.INVALID_REQUEST, 'The element is not visible, is disabled, or something covers it.');
    run.touched = true; // it can scroll
    let quads: number[][];
    try {
      await during(run.signal, this.debuggee.send('DOM.scrollIntoViewIfNeeded', element));
      ({ quads } = await during(run.signal, this.debuggee.send<{ quads: number[][] }>('DOM.getContentQuads', element)));
    } catch (e) {
      throw run.signal.aborted ? e : hidden();
    }
    // Whatever moves under the pointer meanwhile, the click can't land in an iframe.
    await this.guarded(run, page, 'pointer-events', 'none', async () => {
      for (const q of quads) {
        const x = (q[0]! + q[2]! + q[4]! + q[6]!) / 4;
        const y = (q[1]! + q[3]! + q[5]! + q[7]!) / 4;
        const { value } = await during(run.signal, this.call(element, inPage.hit, [{ value: x }, { value: y }]));
        if (value) return this.press(run, page, x, y);
      }
      throw hidden();
    });
  }

  private async press(run: Run, page: Page, x: number, y: number): Promise<void> {
    const before = this.blocks;
    const { popups } = this;
    const world = { executionContextId: page.world };
    // No file dialog of the system opens; the user's own clicks still do that.
    await during(run.signal, this.debuggee.send('Page.setInterceptFileChooserDialog', { enabled: true }));
    try {
      await during(run.signal, this.call(world, inPage.holdLinks, []));
      // The whole click goes out before anything waits, so that being cancelled never leaves the button down.
      const all = Promise.all(
        ['mouseMoved', 'mousePressed', 'mouseReleased'].map((type) =>
          this.debuggee
            .send('Input.dispatchMouseEvent', { type, x, y, ...(type !== 'mouseMoved' && { button: 'left', clickCount: 1 }) })
            .catch(() => {}), // the click has replaced the page already
        ),
      );
      let over = false;
      void all.then(() => {
        over = true;
        this.changed();
      });
      await this.until(run.signal, () => over || this.blocks !== before);
    } finally {
      // Also after a cancel: the click may still be on its way.
      await this.undo(
        this.call(world, inPage.openedLink, [])
          .then(({ value: url }) => {
            if (url && this.policy && this.blocks === before && this.popups === popups) this.popup(url);
          })
          .catch(() => {}) // another page
          .then(() => this.debuggee.send('Page.setInterceptFileChooserDialog', { enabled: false }))
          .catch(() => {}),
      );
    }
  }

  private async type(run: Run, page: Page, a: { elementRef: string; text: string; replace: boolean; submit: boolean }): Promise<void> {
    const no = 'The element takes no such text.';
    const element = await this.element(run, page, a.elementRef);
    run.touched = true;
    await during(run.signal, this.debuggee.send('DOM.focus', element)).catch((e) => {
      if (run.signal.aborted) throw e;
    });
    const { value } = await during(run.signal, this.call(element, inPage.insert, [{ value: a.text }, { value: a.replace }]));
    if (!value) throw refuse(BrowserErrorCode.INVALID_REQUEST, no);
    if (!a.submit) return;
    const { value: ready } = await during(run.signal, this.call(element, inPage.focused, []));
    if (!ready) throw refuse(BrowserErrorCode.INVALID_REQUEST, 'The element has lost the focus.');
    const before = this.blocks;
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    let over = false;
    void Promise.allSettled([
      this.debuggee.send('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...key }),
      this.debuggee.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }),
    ]).then(() => {
      over = true;
      this.changed();
    });
    await this.until(run.signal, () => over || this.blocks !== before);
  }

  private async scroll(run: Run, page: Page, a: { elementRef: string; deltaX: number; deltaY: number }): Promise<void> {
    if (a.elementRef) {
      await this.act(run, page, a.elementRef, inPage.scroll, [a.deltaX, a.deltaY], '');
      return;
    }
    run.touched = true;
    await during(
      run.signal,
      this.evaluate(page.world, `(${inPage.scroll}).call(document.scrollingElement ?? document.documentElement, ${a.deltaX}, ${a.deltaY})`),
    );
  }

  private async upload(
    run: Run,
    page: Page,
    request: Request,
    a: { elementRef: string; fileId: string; fileIds: string[] },
  ): Promise<void> {
    const ids = a.fileIds.length ? a.fileIds : [a.fileId];
    // All of them, before anything of the first one is asked for or attached.
    const check = () => {
      const approvals = ids.map((id) => this.policy && approvalOf(this.policy.files, id));
      for (const approval of approvals) {
        if (!approval) throw refuse(BrowserErrorCode.FILE_NOT_APPROVED, 'The user has not approved this file.');
        const anywhere = approval.allowAnyOrigin && originOf(page.origin) === page.origin;
        if (!page.origin || !(approval.origins.includes(page.origin) || anywhere)) {
          throw refuse(BrowserErrorCode.FILE_ORIGIN_MISMATCH, 'The user has not approved this file for this website.');
        }
      }
      if (!this.approved(page.origin)) throw notApproved();
    };
    check();
    const element = await this.element(run, page, a.elementRef);
    const noField = 'The element is not a file field, or not one for several files.';
    const several = [{ value: ids.length > 1 }];
    const { value } = await during(run.signal, this.call(element, inPage.isFileField, several));
    if (!value) throw refuse(BrowserErrorCode.INVALID_REQUEST, noField);
    // The content waits in the isolated world, which the page can't see, until all of it is there.
    const world = { executionContextId: page.world };
    const upload = crypto.randomUUID();
    const files: FileInfo[] = [];
    let put: { value: boolean } | undefined;
    try {
      for (const [index, id] of ids.entries()) {
        const take = async (part: string) => {
          await this.call(world, inPage.keepPart, [{ value: upload }, { value: index }, { value: part }]);
        };
        const { name, mimeType } = await during(run.signal, this.hooks.file(request, id, page.origin, run.signal, take)).catch((e) => {
          throw e instanceof CommandError && !run.signal.aborted ? gone() : e;
        });
        files.push({ name, mimeType });
      }
      check(); // again: the user can have changed it meanwhile
      run.touched = true;
      // The element belongs to the document that was checked. If that is gone, this fails.
      put = await during(run.signal, this.call(element, inPage.attachFiles, [{ value: page.origin }, { value: upload }, { value: files }])).catch(
        (e) => {
          throw run.signal.aborted ? e : gone();
        },
      );
    } finally {
      if (!put) void this.undo(this.call(world, inPage.dropParts, [{ value: upload }]).catch(() => {}));
    }
    if (!put.value) throw refuse(BrowserErrorCode.INVALID_REQUEST, noField);
  }

  private async wait(run: Run, until: { case?: string; value?: number | string }): Promise<void> {
    if (until.case === 'durationMs') {
      await this.until(run.signal, () => this.held !== null, Math.min(until.value as number, 2 ** 31 - 1));
    }
    while (!this.held) {
      if (until.case === 'durationMs') return;
      // innerText has nothing of iframes. A page that is just changing has no text yet.
      const page = await during(run.signal, this.page()).catch(() => null);
      if (run.signal.aborted) throw new CommandError('aborted');
      if (page) {
        if (!this.approved(page.origin)) throw notApproved();
        const text = await during(run.signal, this.evaluate<string>(page.world, 'document.body?.innerText ?? ""')).catch(() => '');
        if (text.includes(until.value as string)) return;
      }
      await this.until(run.signal, () => this.held !== null, 100);
    }
    throw this.blockError;
  }

  // Reading

  private async snapshot(run: Run, page: Page): Promise<Result> {
    const { nodes } = await during(
      run.signal,
      this.debuggee.send<{ nodes: AXNode[] }>('Accessibility.getFullAXTree', { frameId: this.mainFrame }),
    );
    const { passwords } = await during(run.signal, this.dom());
    const title = await during(run.signal, this.evaluate<string>(page.world, 'document.title'));
    const after = await during(run.signal, this.page());
    // The tree must be of the page that was checked.
    if (after.loader !== page.loader || after.origin !== page.origin) throw gone();
    if (this.refs.size >= MAX_REFS) this.forget();
    return { case: 'snapshot', value: { targetOrigin: page.origin, title: short(title), ...this.outline(nodes, passwords, page.loader) } };
  }

  /** The tree in the order of the page, without iframes and what is only layout. */
  private outline(all: AXNode[], passwords: Set<number>, loader: string) {
    const nodes = [];
    const byId = new Map(all.map((n) => [n.nodeId, n]));
    const roots = all.filter((n) => !n.parentId || !byId.has(n.parentId)).map((n) => n.nodeId);
    const todo = roots.reverse().map((id) => ({ id, parent: '', parentName: '' }));
    const encoder = new TextEncoder();
    let size = 0;
    for (let step = todo.pop(); step; step = todo.pop()) {
      const n = byId.get(step.id);
      if (!n) continue;
      byId.delete(step.id); // each once, whatever the browser says
      const role = String(n.role?.value ?? '');
      if (role === 'Iframe' || role === 'IframePresentational') continue;
      const name = short(n.name?.value);
      let { parent } = step;
      const layout = ['none', 'generic', 'InlineTextBox', ''].includes(role) && !name;
      const repeated = role === 'StaticText' && (!name || name === step.parentName);
      if (!n.ignored && !layout && !repeated && role !== 'InlineTextBox' && role !== 'RootWebArea') {
        const id = n.backendDOMNodeId;
        const node = {
          elementRef: id === undefined ? '' : this.ref(id, loader),
          parentRef: parent,
          role,
          name,
          value: id !== undefined && passwords.has(id) ? '' : short(n.value?.value),
          states: states(n),
        };
        size += encoder.encode(JSON.stringify(node)).length;
        if (size > MAX_SNAPSHOT || nodes.length === MAX_NODES) return { nodes, truncated: true };
        nodes.push(node);
        parent = node.elementRef || parent;
      }
      // Below it are the dots of the password, one for each character.
      if (n.backendDOMNodeId !== undefined && passwords.has(n.backendDOMNodeId)) continue;
      for (const id of [...(n.childIds ?? [])].reverse()) todo.push({ id, parent, parentName: name || step.parentName });
    }
    return { nodes, truncated: false };
  }

  /** The same element keeps its ref for as long as its document lives. */
  private ref(node: number, loader: string): string {
    const old = this.refOf.get(node);
    if (old && this.refs.get(old)?.loader === loader) return old;
    const ref = `e${++this.lastRef}`;
    this.refs.set(ref, { node, loader });
    this.refOf.set(node, ref);
    return ref;
  }

  /** The iframes and the password fields of the page itself, in closed shadow trees too. */
  private async dom(): Promise<{ frames: number[]; passwords: Set<number> }> {
    const { root } = await this.debuggee.send<{ root: DOMNode }>('DOM.getDocument', { depth: -1, pierce: true });
    const frames: number[] = [];
    const passwords = new Set<number>();
    const todo = [root];
    for (let n = todo.pop(); n; n = todo.pop()) {
      if (FRAMES.includes(n.nodeName.toUpperCase())) frames.push(n.backendNodeId);
      if (n.nodeName.toUpperCase() === 'INPUT') {
        const a = n.attributes ?? [];
        const value = (name: string) => a.find((_, i) => i % 2 === 1 && a[i - 1] === name)?.toLowerCase() ?? '';
        if (value('type') === 'password' || value('autocomplete').includes('password')) passwords.add(n.backendNodeId);
      }
      // Not contentDocument: what is inside an iframe is not of this page.
      todo.push(...(n.children ?? []), ...(n.shadowRoots ?? []));
    }
    return { frames, passwords };
  }

  /**
   * Runs fn while all iframes have a style. False when it may not have held for one
   * of them, also for one that came meanwhile. The page is as before afterwards.
   */
  private async guarded(run: Run, page: Page, property: string, value: string, fn: () => Promise<void>): Promise<boolean> {
    const world = { executionContextId: page.world };
    const { frames } = await during(run.signal, this.dom());
    if (frames.length === 0) {
      await fn();
      return (await during(run.signal, this.dom())).frames.length === 0;
    }
    const objects = await during(
      run.signal,
      Promise.all(
        frames.map((backendNodeId) =>
          this.debuggee.send<{ object: { objectId: string } }>('DOM.resolveNode', { backendNodeId, executionContextId: page.world }),
        ),
      ),
    );
    let holds = false;
    let error: unknown;
    try {
      const args = [{ value: property }, { value }, ...objects.map(({ object }) => ({ objectId: object.objectId }))];
      holds = (await during(run.signal, this.call(world, inPage.guard, args))).value;
      if (holds) await fn();
      const now = new Set((await during(run.signal, this.dom())).frames);
      holds &&= now.size === frames.length && frames.every((f) => now.has(f));
    } catch (e) {
      error = e;
    }
    // Also after a cancel, and before the debugger goes.
    const intact = await this.undo(this.call(world, inPage.unguard, []).then((r) => r.value).catch(() => false));
    if (error) throw error;
    return holds && intact === true;
  }

  /** A page that hangs must not hold up the next action, or Stop, for ever. */
  private undo<T>(promise: Promise<T>): Promise<T | void> {
    this.undoing.add(promise);
    return Promise.race([promise, sleep(CLEAN_UP)]).finally(() => this.undoing.delete(promise));
  }

  private async screenshot(
    run: Run,
    page: Page,
    a: { format: BrowserImageFormat; maxWidth: number; maxHeight: number; maxBytes: number },
  ): Promise<Result[]> {
    const jpeg = a.format === BrowserImageFormat.JPEG;
    let data = '';
    // Hiding the iframes for a moment is not counted as touching the page.
    const alone = await this.guarded(run, page, 'visibility', 'hidden', async () => {
      ({ data } = await during(
        run.signal,
        this.debuggee.send<{ data: string }>('Page.captureScreenshot', jpeg ? { format: 'jpeg', quality: 85 } : { format: 'png' }),
      ));
    });
    if (!alone || !data) {
      throw refuse(BrowserErrorCode.ORIGIN_APPROVAL_REQUIRED, 'The page has a part of another website that can not be left out.');
    }
    const after = await during(run.signal, this.page());
    if (after.loader !== page.loader || after.origin !== page.origin) throw refuse(BrowserErrorCode.INVALID_REQUEST, 'The page changed meanwhile.');
    const image = await during(run.signal, bounded(data, jpeg ? 'image/jpeg' : 'image/png', a));
    const format = jpeg ? BrowserImageFormat.JPEG : BrowserImageFormat.PNG;
    const chunks: Result[] = [];
    for (let offset = 0; offset < image.bytes.length; offset += MAX_SCREENSHOT_CHUNK) {
      chunks.push({
        case: 'screenshot',
        value: {
          format,
          width: image.width,
          height: image.height,
          totalBytes: image.bytes.length,
          offset,
          data: image.bytes.slice(offset, offset + MAX_SCREENSHOT_CHUNK),
        },
      });
    }
    return chunks;
  }
}

/** What a log may have of an address: never its path, query, user name or password. */
function redacted(address: string | undefined): string {
  return originOf(address) || (/^[a-z][a-z0-9+.-]*:/i.exec(address ?? '')?.[0] ?? '');
}

function short(value: unknown): string {
  const s = [...String(value ?? '').trim()];
  return s.length > MAX_NODE_TEXT ? `${s.slice(0, MAX_NODE_TEXT).join('')}…` : s.join('');
}

function states(n: AXNode): string[] {
  const out: string[] = [];
  for (const { name, value } of n.properties ?? []) {
    const v = value.value;
    if (['disabled', 'checked', 'pressed', 'expanded', 'focused', 'selected', 'required', 'readonly', 'modal'].includes(name)) {
      if (v === true || v === 'true') out.push(name);
      else if (v === 'mixed') out.push('mixed');
      else if (name === 'expanded') out.push('collapsed');
    } else if (name === 'invalid' && v && v !== 'false') out.push('invalid');
  }
  return out;
}

// SPDX-License-Identifier: Apache-2.0

/**
 * The only commands that this extension gives the debugger. Each has its own place
 * in the code; none comes from a message.
 */
export type Command =
  | 'Accessibility.getFullAXTree'
  | 'DOM.focus'
  | 'DOM.getContentQuads'
  | 'DOM.getDocument'
  | 'DOM.resolveNode'
  | 'DOM.scrollIntoViewIfNeeded'
  | 'Fetch.continueRequest'
  | 'Fetch.enable'
  | 'Fetch.failRequest'
  | 'Input.dispatchKeyEvent'
  | 'Input.dispatchMouseEvent'
  | 'Page.captureScreenshot'
  | 'Page.createIsolatedWorld'
  | 'Page.enable'
  | 'Page.getFrameTree'
  | 'Page.getNavigationHistory'
  | 'Page.handleJavaScriptDialog'
  | 'Page.navigate'
  | 'Page.navigateToHistoryEntry'
  | 'Page.setInterceptFileChooserDialog'
  | 'Page.setLifecycleEventsEnabled'
  | 'Page.setPrerenderingAllowed'
  | 'Page.stopLoading'
  | 'Runtime.callFunctionOn'
  | 'Runtime.evaluate';

/** The browser refused a command, for example because the element is gone. */
export class CommandError extends Error {}

/** The debugger on one tab. The tab is chosen once; only its number changes, when the browser replaces it. */
export class Debuggee {
  private on = false;
  private id: number;
  /** Attaching and detaching, one after the other, so that none overtakes another. */
  private changing: Promise<void> = Promise.resolve();

  constructor(tabId: number) {
    this.id = tabId;
  }

  get tabId(): number {
    return this.id;
  }

  /** Whether the debugger is on the tab now, and not only on its way. */
  get attached(): boolean {
    return this.on;
  }

  /** The browser has given the tab another number. The debugger doesn't come along. */
  move(tabId: number): void {
    void this.detach();
    this.id = tabId;
  }

  attach(): Promise<void> {
    const { tabId } = this;
    const attaching = this.changing.then(async () => {
      await chrome.debugger.attach({ tabId }, '1.3');
      this.on = true;
    });
    this.changing = attaching.catch(() => {});
    return attaching;
  }

  /** Nothing is sent after this, whatever still runs. Also undoes an attach that is on its way. */
  detach(): Promise<void> {
    const { tabId, on: was } = this;
    this.on = false;
    this.changing = this.changing.then(async () => {
      if (!was && !this.on) return;
      this.on = false;
      await chrome.debugger.detach({ tabId }).catch(() => {}); // the tab is gone
    });
    return this.changing;
  }

  /** The browser has detached already. */
  gone(): void {
    this.on = false;
  }

  async send<T = unknown>(command: Command, params: object = {}): Promise<T> {
    if (!this.on) throw new CommandError('not attached');
    try {
      return (await chrome.debugger.sendCommand({ tabId: this.tabId }, command, params as Record<string, unknown>)) as T;
    } catch {
      throw new CommandError(command);
    }
  }
}

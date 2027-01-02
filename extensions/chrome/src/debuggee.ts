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
  | 'Page.handleJavaScriptDialog'
  | 'Page.navigate'
  | 'Page.setInterceptFileChooserDialog'
  | 'Page.setLifecycleEventsEnabled'
  | 'Page.setPrerenderingAllowed'
  | 'Page.stopLoading'
  | 'Runtime.callFunctionOn'
  | 'Runtime.evaluate';

/** The browser refused a command, for example because the element is gone. */
export class CommandError extends Error {}

/** The debugger on one tab. The tab is chosen once and never changes. */
export class Debuggee {
  private attached = false;
  /** Attaching and detaching, one after the other, so that none overtakes another. */
  private changing: Promise<void> = Promise.resolve();

  constructor(readonly tabId: number) {}

  attach(): Promise<void> {
    const attaching = this.changing.then(async () => {
      await chrome.debugger.attach({ tabId: this.tabId }, '1.3');
      this.attached = true;
    });
    this.changing = attaching.catch(() => {});
    return attaching;
  }

  /** Nothing is sent after this, whatever still runs. Also undoes an attach that is on its way. */
  detach(): Promise<void> {
    const was = this.attached;
    this.attached = false;
    this.changing = this.changing.then(async () => {
      if (!was && !this.attached) return;
      this.attached = false;
      await chrome.debugger.detach({ tabId: this.tabId }).catch(() => {}); // the tab is gone
    });
    return this.changing;
  }

  /** The browser has detached already. */
  gone(): void {
    this.attached = false;
  }

  async send<T = unknown>(command: Command, params: object = {}): Promise<T> {
    if (!this.attached) throw new CommandError('not attached');
    try {
      return (await chrome.debugger.sendCommand({ tabId: this.tabId }, command, params as Record<string, unknown>)) as T;
    } catch {
      throw new CommandError(command);
    }
  }
}

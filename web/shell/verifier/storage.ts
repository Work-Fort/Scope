// SPDX-License-Identifier: Apache-2.0
/**
 * Nothing of an app may stay in the browser (#workfort-product#881). This sees each use of
 * the browser's storage, also one whose error or result the app keeps to itself: the getters
 * report to the verifier before they answer, in every frame and before any script of the page.
 * Who asked is what V8 says, not what a script in the page could make up.
 */
import type { CDPSession, Page } from '@playwright/test';

const MARK = 'scope-mfe-verifier:storage';
/** The functions of `trap` on top of each stack. */
const OWN_FRAMES = 2;
/** So many reports of one document say enough, and a loop can't flood the verifier. */
const MAX_REPORTS = 1000;

/** The one key that may be read: Module Federation's runtime, which each app's build has in it, looks for its debug switch there. */
const DEBUG_KEY = 'FEDERATION_DEBUG';
/**
 * That place in the runtime, minified or not (`isBrowserDebug` in @module-federation/sdk).
 * It keeps nothing but whether the key is set. Which key it is shows in the call of `getItem`.
 */
const DEBUG_READ =
  /\bwindow\.localStorage\s*(?:\)\s*(?:return\b)?|\?)\s*(?:Boolean\(|!!)\s*(?:window\.)?localStorage\.getItem\(\s*[\w$.'"`]+\s*\)/g;

/** Whether `offset` of `source` is in Module Federation's look for its debug switch. */
export const isDebugRead = (source: string, offset: number): boolean =>
  [...source.matchAll(DEBUG_READ)].some((m) => offset >= m.index && offset < m.index + m[0].length);

/** Where a line and column of V8, both from 0, are in `source`. */
export function offsetOf(source: string, line: number, column: number): number {
  let start = 0;
  for (let i = 0; i < line; i++) start = source.indexOf('\n', start) + 1;
  return start + column;
}

/** Runs in the page, so it can use nothing from around it. */
function trap({ mark, max }: { mark: string; max: number }): void {
  // Taken before the app can replace them.
  const { apply, getOwnPropertyDescriptor, defineProperty } = Reflect;
  const { debug } = console;
  const out = console;
  let reports = 0;
  const report = (api: string, key?: string) => {
    if (reports++ < max) apply(debug, out, key === undefined ? [mark, api] : [mark, api, key]);
  };
  const watch = (owner: object, name: string, api: string) => {
    const native = getOwnPropertyDescriptor(owner, name);
    if (!native?.get) return;
    const { get, set } = native;
    defineProperty(owner, name, {
      ...native,
      get() {
        report(api);
        return apply(get, this, []);
      },
      ...(set && {
        set(value: unknown) {
          report(api);
          apply(set, this, [value]);
        },
      }),
    });
  };
  const local = getOwnPropertyDescriptor(window, 'localStorage')?.get;
  for (const name of ['localStorage', 'sessionStorage', 'indexedDB', 'caches', 'cookieStore']) watch(window, name, `window.${name}`);
  watch(Document.prototype, 'cookie', 'document.cookie');
  const { getItem } = Storage.prototype;
  Storage.prototype.getItem = function (key: string) {
    let isLocal = false;
    try {
      isLocal = local !== undefined && this === apply(local, window, []);
    } catch {
      // A frame without storage.
    }
    if (isLocal) report('window.localStorage', `${key}`);
    return apply(getItem, this, [key]);
  };
}

/** A use of the browser's storage by the app. */
export interface StorageUse {
  api: string;
  /** The script, line and column, or what else is known. */
  from: string;
}

export class StorageWatch {
  /** The first use of each API by the app. */
  readonly uses = new Map<string, StorageUse>();
  private readonly pending = new Set<Promise<void>>();
  /** Scripts by their ID: the path, and whether it is a file of the shell. */
  private readonly scripts = new Map<string, { path: string; ours: boolean }>();
  private readonly cdp: CDPSession;

  constructor(cdp: CDPSession) {
    this.cdp = cdp;
  }

  async start(page: Page, origin: string): Promise<void> {
    this.cdp.on('Runtime.consoleAPICalled', ({ type, args, stackTrace }) => {
      if (type !== 'debug' || args[0]?.value !== MARK) return;
      const frame = stackTrace?.callFrames[OWN_FRAMES];
      const judged = this.judge(String(args[1]?.value), args[2]?.value as string | undefined, frame).finally(() => this.pending.delete(judged));
      this.pending.add(judged);
    });
    // Workers have these two as well, and no script of the page runs in them. The browser itself says when they change.
    this.cdp.on('Storage.indexedDBListUpdated', () => this.add('window.indexedDB', 'a database was made or removed'));
    this.cdp.on('Storage.cacheStorageListUpdated', () => this.add('window.caches', 'a cache was made or removed'));
    await this.cdp.send('Runtime.enable');
    await this.cdp.send('Storage.trackIndexedDBForOrigin', { origin });
    await this.cdp.send('Storage.trackCacheStorageForOrigin', { origin });
    await page.addInitScript(trap, { mark: MARK, max: MAX_REPORTS });
  }

  script(id: string, path: string, ours: boolean): void {
    this.scripts.set(id, { path, ours });
  }

  /** Once all that the page did until now is judged. */
  async settle(): Promise<void> {
    // The answer comes after the events before it.
    await this.cdp.send('Runtime.getIsolateId').catch(() => undefined);
    await Promise.all(this.pending);
  }

  private add(api: string, from: string): void {
    if (!this.uses.has(api)) this.uses.set(api, { api, from });
  }

  private async judge(api: string, key: string | undefined, frame?: { scriptId: string; lineNumber: number; columnNumber: number }): Promise<void> {
    const script = frame && this.scripts.get(frame.scriptId);
    // The shell's own code. What has no script at all, such as a bound function in a promise, isn't.
    if (script?.ours) return;
    if (key === DEBUG_KEY) return;
    if (frame && key === undefined && api === 'window.localStorage') {
      const { scriptSource } = await this.cdp
        .send('Debugger.getScriptSource', { scriptId: frame.scriptId })
        .catch(() => ({ scriptSource: '' }));
      if (isDebugRead(scriptSource, offsetOf(scriptSource, frame.lineNumber, frame.columnNumber))) return;
    }
    this.add(api, frame ? `${script?.path || 'a script made in the page'}:${frame.lineNumber + 1}:${frame.columnNumber + 1}` : 'no script');
  }
}

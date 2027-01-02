// SPDX-License-Identifier: Apache-2.0

import { BrowserErrorCode } from '@workfort/proto';
import { Debuggee } from './debuggee';
import { originOf } from './origin';
import {
  decodeHostMessage,
  encodeResponse,
  HOST_NAME,
  MAX_UNASKED,
  PROTOCOL_VERSION,
  type ExtensionMessage,
  type HostMessage,
  type Request,
  type ShareEndReason,
} from './protocol';
import { ActionError, Session } from './session';
import { IDLE, SharedTab, type FileInfo } from './tab';
import { Toolbar } from './toolbar';

/** What the popup shows. */
export type View =
  | { status: 'connecting' | 'disconnected' | 'idle' | 'failed' }
  /** `working`: an agent is connected. `agent` is its name, '' if it has sent none. */
  | {
      status: 'shared';
      working: boolean;
      agent: string;
      origin: string;
      /** The desktop app can show who may use the tab. */
      access: boolean;
    };

/** What the popup asks for. */
export type PopupRequest = { share: number } | { access: true } | { files: true } | { stop: true };

interface Share {
  id: string;
  /** The desktop app has been told of it. */
  known: boolean;
  tab: SharedTab;
  session: Session | null;
  lastGeneration: bigint;
  agent: string;
  origin: string;
  title: string;
}

interface Transfer {
  received: number;
  /** Ends when the page has every part so far. */
  taken: Promise<void>;
  take(part: string): Promise<void>;
  done(file: FileInfo): void;
  failed(e: Error): void;
}

/** How long the desktop app may take to say hello. */
const HELLO_TIME = 5000;
/**
 * Tells the desktop app that this extension knows `tab_title_wanted` and
 * `device_access_offered`. Older apps take any version, but no other field.
 */
const KNOWS = '+tab_title.open_device_access';
const MAX_TITLE = 300;
/** Where the shared tab is remembered, should the browser restart this worker. */
const ATTACHED = 'attachedTab';

/** At most one shared tab, and the connection to the desktop app. */
export class Copilot {
  private readonly popups = new Set<chrome.runtime.Port>();
  private host: chrome.runtime.Port | null = null;
  private greeted = false;
  private wantsTitles = false;
  private offersAccess = false;
  private helloTimer: ReturnType<typeof setTimeout> | undefined;
  private share: Share | null = null;
  /** The popup whose tab could not be shared. */
  private failed: chrome.runtime.Port | null = null;
  private readonly toolbar = new Toolbar();
  private readonly transfers = new Map<string, Transfer>();
  /** Whatever must be over before another tab can be shared. */
  private settled: Promise<unknown>;

  /** `idleTime`: how long the debugger stays on the tab after the last action, in ms. */
  constructor(private readonly idleTime = IDLE) {
    // The browser keeps the icon of a worker that has ended.
    this.toolbar.show(null);
    // A worker that has ended can't go on with its tab: let go of it.
    this.settled = chrome.storage.session
      .get(ATTACHED)
      .then(async (stored) => {
        const tabId = stored[ATTACHED];
        if (typeof tabId !== 'number') return;
        await chrome.debugger.detach({ tabId }).catch(() => {});
        await chrome.storage.session.remove(ATTACHED);
      })
      .catch(() => {});
  }

  // The popup

  popup(port: chrome.runtime.Port): void {
    if (port.name !== 'popup') return port.disconnect();
    this.popups.add(port);
    port.onDisconnect.addListener(() => {
      this.popups.delete(port);
      if (this.failed === port) this.failed = null;
      this.rest();
    });
    port.onMessage.addListener((m: PopupRequest) => {
      if ('share' in m) void this.start(m.share, port);
      else if ('access' in m) this.openAccess();
      else if ('files' in m) this.shareFiles();
      else if ('stop' in m) this.end('USER_STOPPED');
    });
    this.connect();
    port.postMessage(this.view(port));
  }

  private view(popup: chrome.runtime.Port): View {
    const { share } = this;
    if (share) {
      // Until the desktop app knows of it, there is nothing to choose for.
      const access = this.offersAccess && share.known;
      return { status: 'shared', working: share.session !== null, agent: share.agent, origin: share.origin, access };
    }
    if (!this.host) return { status: 'disconnected' };
    if (this.failed === popup) return { status: 'failed' };
    return { status: this.greeted ? 'idle' : 'connecting' };
  }

  private show(): void {
    for (const popup of this.popups) popup.postMessage(this.view(popup));
    if (!this.share) this.toolbar.show(null);
    else this.toolbar.show(this.share.session ? 'working' : 'waiting');
  }

  // Sharing

  /** The user pressed the button for this tab. */
  private async start(tabId: number, popup: chrome.runtime.Port): Promise<void> {
    if (this.share || !this.greeted) return;
    this.failed = null;
    const share: Share = {
      id: crypto.randomUUID(),
      known: false,
      session: null,
      lastGeneration: 0n,
      agent: '',
      origin: '',
      title: '',
      tab: new SharedTab(
        new Debuggee(tabId),
        {
          blocked: ({ id, kind, origin, url }) => this.send({ blocked: { share_id: share.id, block_id: id, kind, origin, url } }),
          blockGone: (id) => this.send({ block_gone: { share_id: share.id, block_id: id } }),
          file: (request, fileId, origin, signal, take) => this.file(request, fileId, origin, signal, take),
        },
        this.idleTime,
      ),
    };
    this.share = share;
    try {
      await this.settled;
      const tab = await chrome.tabs.get(tabId);
      share.origin = originOf(tab.url);
      share.title = tab.title ?? '';
      if (!tab.active || !share.origin) throw new Error('not a tab that can be shared');
      if (this.share !== share) return;
      // The debugger comes later, with the first action that needs it.
      await chrome.storage.session.set({ [ATTACHED]: tabId });
    } catch {
      // Not `end`: the desktop app doesn't know of it yet.
      if (this.share === share) {
        this.share = null;
        if (this.popups.has(popup)) this.failed = popup;
      }
      await this.letGo(share);
      return;
    }
    if (this.share !== share) return void this.letGo(share);
    share.known = true;
    this.send({ share: { share_id: share.id, target_origin: share.origin } });
    this.tellTitle();
    this.show();
  }

  private tellTitle(): void {
    const { share } = this;
    if (!this.wantsTitles || !share?.known) return;
    this.send({ tab_title: { share_id: share.id, title: share.title.slice(0, MAX_TITLE), origin: share.origin } });
  }

  /** The desktop app opens its window, where the user chooses who may use the tab. */
  private openAccess(): void {
    if (this.offersAccess && this.share?.known) this.send({ open_device_access: { share_id: this.share.id } });
  }

  /** The desktop app opens its window, where the user chooses. */
  private shareFiles(): void {
    // Until it is known there, `start` still runs.
    if (this.share?.known) this.send({ share_files: { share_id: this.share.id } });
  }

  /** The end of sharing. It is final: no other tab takes its place. */
  private end(reason: ShareEndReason, detached = false): void {
    const { share } = this;
    if (!share) return;
    this.share = null;
    if (detached) share.tab.lost();
    // First of all nothing more happens on the page; the messages come after that.
    if (reason === 'TAB_CLOSED') share.session?.end(BrowserErrorCode.TARGET_CLOSED, 'The tab was closed.');
    else if (reason === 'HOST_ENDED') share.session?.end();
    else share.session?.end(BrowserErrorCode.CANCELLED, 'The user has stopped sharing.');
    this.send({ share_ended: { share_id: share.id, reason } });
    void this.letGo(share);
  }

  private letGo(share: Share): Promise<unknown> {
    this.settled = this.settled
      .then(() => share.tab.close())
      .then(() => chrome.storage.session.remove(ATTACHED))
      .catch(() => {})
      .then(() => this.rest());
    this.show();
    return this.settled;
  }

  // Events of the browser

  tabRemoved(tabId: number): void {
    if (this.share?.tab.tabId === tabId) this.end('TAB_CLOSED', true);
  }

  tabCreated(tab: chrome.tabs.Tab): void {
    if (tab.id !== undefined && this.share?.tab.isPopup(tab)) chrome.tabs.remove(tab.id).catch(() => {});
  }

  tabUpdated(tabId: number, tab: chrome.tabs.Tab): void {
    const { share } = this;
    if (share?.tab.tabId !== tabId) return;
    const origin = originOf(tab.url);
    const moved = share.origin !== origin;
    if (!moved && share.title === (tab.title ?? '')) return;
    share.title = tab.title ?? '';
    share.origin = origin;
    this.tellTitle();
    if (moved) this.show();
  }

  debuggerEvent(source: chrome.debugger.DebuggerSession, method: string, params?: object): void {
    if (source.tabId !== undefined && source.tabId === this.share?.tab.tabId && !source.sessionId) {
      this.share.tab.onEvent(method, params ?? {});
    }
  }

  debuggerDetached(source: chrome.debugger.Debuggee, reason: string): void {
    const { share } = this;
    if (source.tabId === undefined || source.tabId !== share?.tab.tabId) return;
    // The user can also stop in the browser's own bar, even at the moment when the debugger goes by itself.
    if (reason === 'canceled_by_user') this.end('USER_STOPPED', true);
    // Otherwise, if it went by itself, the tab is still shared.
    else if (share.tab.attached) this.end('TAB_CLOSED', true);
  }

  // The desktop app

  private connect(): void {
    if (this.host) return;
    const host = chrome.runtime.connectNative(HOST_NAME);
    this.host = host;
    host.onMessage.addListener((m: unknown) => {
      if (this.host === host) this.receive(m);
    });
    host.onDisconnect.addListener(() => {
      void chrome.runtime.lastError; // read, so that Chrome doesn't log it
      if (this.host === host) this.disconnected();
    });
    this.helloTimer = setTimeout(() => this.disconnect(), HELLO_TIME);
    this.send({ hello: { protocol_version: PROTOCOL_VERSION, extension_version: chrome.runtime.getManifest().version + KNOWS } });
  }

  private disconnect(): void {
    this.host?.disconnect();
    this.disconnected();
  }

  private disconnected(): void {
    clearTimeout(this.helloTimer);
    this.host = null;
    this.greeted = false;
    this.wantsTitles = false;
    this.offersAccess = false;
    this.end('HOST_ENDED');
    this.show();
  }

  /** Nobody needs the desktop app: no popup, no shared tab. */
  private rest(): void {
    if (this.host && this.popups.size === 0 && !this.share) this.disconnect();
  }

  private send(m: ExtensionMessage): void {
    this.host?.postMessage(m);
  }

  private receive(raw: unknown): void {
    let m: HostMessage;
    try {
      m = decodeHostMessage(raw);
    } catch {
      const { share } = this;
      if (share?.session && typeof raw === 'object' && raw !== null && 'request' in raw) {
        share.session.end(BrowserErrorCode.INVALID_REQUEST, 'The request can not be read.');
        this.sessionOver(share);
      } else {
        this.end('FAILED');
        this.disconnect();
      }
      return;
    }
    if (m.kind === 'hello') {
      if (m.protocolVersion !== PROTOCOL_VERSION) return this.disconnect();
      clearTimeout(this.helloTimer);
      this.greeted = true;
      return this.show();
    }
    if (m.kind === 'tab_title_wanted') {
      this.wantsTitles = true;
      return this.tellTitle();
    }
    if (m.kind === 'device_access_offered') {
      this.offersAccess = true;
      return this.show();
    }
    if (m.kind === 'file_chunk') return this.fileChunk(m);
    if (m.kind === 'file_refused') {
      return this.transfers.get(m.transferId)?.failed(new ActionError(m.code, 'The user has not approved this file for this website.'));
    }
    const { share } = this;
    if (!share) return;
    if (m.kind === 'request') return share.session?.receive(m.request);
    // About a tab that isn't shared any more.
    if (m.shareId !== share.id) return;
    switch (m.kind) {
      case 'session_start':
        void this.startSession(share, m);
        break;
      case 'policy':
        if (!share.session) break;
        share.session.policy = m.policy;
        share.tab.allow(m.policy);
        break;
      case 'decision':
        share.tab.decide(m.blockId, m.approved);
        break;
      case 'session_end':
        if (share.session?.generation !== m.generation) break;
        share.session.end();
        this.sessionOver(share);
        break;
      case 'share_end':
        this.end('HOST_ENDED');
        break;
    }
  }

  private async startSession(share: Share, m: Extract<HostMessage, { kind: 'session_start' }>): Promise<void> {
    // A generation is never used again.
    if (m.generation <= share.lastGeneration) return;
    share.lastGeneration = m.generation;
    share.session?.end();
    const session = new Session(
      m.generation,
      m.policy,
      share.tab,
      (r) => this.send(encodeResponse(r)),
      () => this.sessionOver(share),
    );
    share.session = session;
    share.agent = m.agentName;
    share.tab.begin(m.policy, m.agentName);
    this.show();
    const origin = await share.tab.origin();
    if (share.session === session && !session.ended && this.share === share) {
      this.send({ session_ready: { share_id: share.id, session_generation: String(m.generation), target_origin: origin } });
    }
  }

  /** The agent is gone, the tab is still shared. */
  private sessionOver(share: Share): void {
    share.session = null;
    share.agent = '';
    share.tab.allow(null);
    this.show();
  }

  // Files come as content. Neither side ever names a path.

  private file(
    request: Request,
    fileId: string,
    origin: string,
    signal: AbortSignal,
    take: (part: string) => Promise<void>,
  ): Promise<FileInfo> {
    const id = crypto.randomUUID();
    return new Promise<FileInfo>((resolve, reject) => {
      const over = () => {
        this.transfers.delete(id);
        signal.removeEventListener('abort', stop);
      };
      const failed = (e: Error) => {
        over();
        reject(e);
      };
      const stop = () => {
        failed(new ActionError(BrowserErrorCode.CANCELLED, 'Cancelled.'));
        this.send({ file_cancel: { transfer_id: id } });
      };
      const done = (file: FileInfo) => {
        over();
        resolve(file);
      };
      signal.addEventListener('abort', stop, { once: true });
      this.transfers.set(id, { received: 0, taken: Promise.resolve(), take, done, failed });
      this.send({
        file_request: {
          transfer_id: id,
          request_id: request.requestId,
          session_generation: String(request.sessionGeneration),
          file_id: fileId,
          origin,
        },
      });
    });
  }

  private fileChunk(m: Extract<HostMessage, { kind: 'file_chunk' }>): void {
    const transfer = this.transfers.get(m.transferId);
    if (!transfer) return; // cancelled meanwhile
    const size = (m.data.length / 4) * 3 - (m.data.match(/=*$/)?.[0].length ?? 0);
    const received = transfer.received + size;
    if (m.offset !== transfer.received || received > m.totalBytes || (size === 0 && m.totalBytes > 0)) {
      return this.breakOff(m.transferId, new ActionError(BrowserErrorCode.INVALID_REQUEST, 'The file could not be read.'));
    }
    transfer.received = received;
    // In order, and each part only once: what the page has isn't kept here.
    transfer.taken = transfer.taken
      .then(async () => {
        if (this.transfers.get(m.transferId) !== transfer) return; // over meanwhile
        if (size > 0) await transfer.take(m.data);
        if (this.transfers.get(m.transferId) !== transfer) return;
        if (received === m.totalBytes) transfer.done({ name: m.name, mimeType: m.mimeType });
        else if (m.totalBytes > MAX_UNASKED) this.send({ file_received: { transfer_id: m.transferId, offset: received } });
      })
      .catch((e) => this.breakOff(m.transferId, e));
  }

  /** Nobody needs the rest of the file. */
  private breakOff(id: string, why: Error): void {
    const transfer = this.transfers.get(id);
    if (!transfer) return;
    transfer.failed(why);
    this.send({ file_cancel: { transfer_id: id } });
  }
}

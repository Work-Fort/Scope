// SPDX-License-Identifier: Apache-2.0

import { BrowserErrorCode } from '@workfort/proto';
import { Debuggee } from './debuggee';
import { log } from './log';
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
import { SharedTab, type FileInfo } from './tab';

export interface Share {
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

/** What a connection needs from the one who has them all. */
export interface Owner {
  /** Something that the user sees is different. */
  changed(): void;
  /** Done when no earlier share is left on this tab. */
  free(tabId: number): Promise<unknown>;
  /** Saves which tabs are shared. */
  remember(): Promise<unknown>;
  /** This share is over, and its tab must be let go. */
  ended(share: Share): void;
  /** The connection is lost for good. */
  lost(connection: Connection): void;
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

/**
 * One connection to the desktop app, with at most one shared tab: the app takes a second
 * `share` on the same connection for a broken protocol, and ends both. So each tab has a
 * connection of its own, and nothing that goes wrong with one reaches another.
 */
export class Connection {
  share: Share | null = null;
  greeted = false;
  private wantsTitles = false;
  private offersAccess = false;
  private port: chrome.runtime.Port | null;
  private readonly helloTimer: ReturnType<typeof setTimeout>;
  private readonly transfers = new Map<string, Transfer>();

  constructor(
    private readonly owner: Owner,
    /** How long the debugger stays on the tab after the last action, in ms. */
    private readonly idleTime: number,
  ) {
    const port = chrome.runtime.connectNative(HOST_NAME);
    this.port = port;
    port.onMessage.addListener((m: unknown) => {
      if (this.port) this.receive(m);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError; // read, so that Chrome doesn't log it
      this.disconnected();
    });
    this.helloTimer = setTimeout(() => this.disconnect(), HELLO_TIME);
    this.send({ hello: { protocol_version: PROTOCOL_VERSION, extension_version: chrome.runtime.getManifest().version + KNOWS } });
  }

  /** The desktop app can show who may use the tab. Until it knows of the tab, there is nothing to choose for. */
  get access(): boolean {
    return this.offersAccess && !!this.share?.known;
  }

  disconnect(): void {
    this.port?.disconnect();
    this.disconnected();
  }

  private disconnected(): void {
    if (!this.port) return;
    clearTimeout(this.helloTimer);
    this.port = null;
    this.greeted = false;
    if (this.share) log('host_disconnected', { session: this.share.session !== null });
    this.end('HOST_ENDED');
    this.owner.lost(this);
  }

  private send(m: ExtensionMessage): void {
    this.port?.postMessage(m);
  }

  // Sharing

  /** The user pressed the button for this tab. False if it can't be shared. */
  async start(tabId: number): Promise<boolean> {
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
          found: (tab) => {
            if (this.share === share) this.updated(tab);
          },
          closed: () => {
            if (this.share === share) this.end('TAB_CLOSED', true);
          },
        },
        this.idleTime,
      ),
    };
    this.share = share;
    try {
      await this.owner.free(tabId);
      const tab = await chrome.tabs.get(share.tab.tabId); // it can be replaced meanwhile
      share.origin = originOf(tab.url);
      share.title = tab.title ?? '';
      if (!tab.active || !share.origin) throw new Error('not a tab that can be shared');
      // The debugger comes later, with the first action that needs it.
      await this.owner.remember();
    } catch {
      if (this.share !== share) return true; // over meanwhile
      // Not `end`: the desktop app doesn't know of it yet.
      this.share = null;
      return false;
    }
    if (this.share !== share) return true;
    share.known = true;
    this.send({ share: { share_id: share.id, target_origin: share.origin } });
    this.tellTitle();
    this.owner.changed();
    return true;
  }

  private tellTitle(): void {
    const { share } = this;
    if (!this.wantsTitles || !share?.known) return;
    this.send({ tab_title: { share_id: share.id, title: share.title.slice(0, MAX_TITLE), origin: share.origin } });
  }

  /** The page has another title or address, or the same ones. */
  updated(tab: chrome.tabs.Tab): void {
    const { share } = this;
    if (!share) return;
    const origin = originOf(tab.url);
    const title = tab.title ?? '';
    if (share.origin === origin && share.title === title) return;
    share.title = title;
    share.origin = origin;
    this.tellTitle();
    this.owner.changed();
  }

  /** The desktop app opens its window, where the user chooses who may use the tab. */
  openAccess(): void {
    if (this.access) this.send({ open_device_access: { share_id: this.share!.id } });
  }

  /** The desktop app opens its window, where the user chooses. */
  shareFiles(): void {
    // Until it is known there, `start` still runs.
    if (this.share?.known) this.send({ share_files: { share_id: this.share.id } });
  }

  /** The end of sharing. It is final: no other tab takes its place. */
  end(reason: ShareEndReason, detached = false): void {
    const { share } = this;
    if (!share) return;
    this.share = null;
    if (detached) share.tab.lost();
    // First of all nothing more happens on the page; the messages come after that.
    if (reason === 'TAB_CLOSED') share.session?.end(BrowserErrorCode.TARGET_CLOSED, 'The tab was closed.');
    else if (reason === 'HOST_ENDED') share.session?.end();
    else share.session?.end(BrowserErrorCode.CANCELLED, 'The user has stopped sharing.');
    this.send({ share_ended: { share_id: share.id, reason } });
    this.owner.ended(share);
  }

  // What the desktop app says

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
      return this.owner.changed();
    }
    if (m.kind === 'tab_title_wanted') {
      this.wantsTitles = true;
      return this.tellTitle();
    }
    if (m.kind === 'device_access_offered') {
      this.offersAccess = true;
      return this.owner.changed();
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
    this.owner.changed();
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
    this.owner.changed();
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

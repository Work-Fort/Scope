// SPDX-License-Identifier: Apache-2.0

import { vi } from 'vitest';

type Listener = (...args: any[]) => void;

export class FakeEvent {
  private readonly listeners: Listener[] = [];
  addListener = (l: Listener) => void this.listeners.push(l);
  fire(...args: any[]): void {
    for (const l of this.listeners) l(...args);
  }
}

/** Both ends of a port: `sent` is what the extension posted, `onMessage.fire` answers. */
export class FakePort {
  readonly onMessage = new FakeEvent();
  readonly onDisconnect = new FakeEvent();
  readonly sent: any[] = [];
  disconnected = false;
  constructor(readonly name = '') {}
  postMessage = (m: unknown) => {
    if (this.disconnected) throw new Error('Attempting to use a disconnected port object');
    this.sent.push(structuredClone(m));
  };
  disconnect = () => void (this.disconnected = true);
}

export interface Sent {
  tabId: number;
  command: string;
  params: any;
}

/** One page with a button (node 11), a file field (12) and, if asked for, an iframe (20). */
export class FakePage {
  url = 'https://shop.example/cart';
  loader = 'L1';
  iframes: number[] = [];
  /** Whether the style of `guard` holds. */
  isolates = true;
  /** Runs inside the click. */
  onClick = () => {};
  /** Answers in place of the ones below; undefined leaves them. */
  override: (command: string, params: any) => unknown = () => undefined;

  answer(command: string, params: any): unknown {
    const own = this.override(command, params);
    if (own !== undefined) return own;
    const origin = new URL(this.url).origin;
    switch (command) {
      case 'Page.getFrameTree':
        return { frameTree: { frame: { id: 'MAIN', loaderId: this.loader, securityOrigin: origin } } };
      case 'Page.createIsolatedWorld':
        return { executionContextId: 5 };
      case 'Runtime.evaluate':
        return { result: { value: params.expression === 'self.origin' ? origin : 'Shop' } };
      case 'DOM.resolveNode':
        return { object: { objectId: `node-${params.backendNodeId}` } };
      case 'DOM.getContentQuads':
        return { quads: [[0, 0, 10, 0, 10, 10, 0, 10]] };
      case 'DOM.getDocument':
        return {
          root: {
            nodeName: '#document',
            backendNodeId: 1,
            children: [
              { nodeName: 'INPUT', backendNodeId: 13, attributes: ['type', 'password'] },
              ...this.iframes.map((backendNodeId) => ({
                nodeName: 'IFRAME',
                backendNodeId,
                contentDocument: { nodeName: '#document', backendNodeId: 99 },
              })),
            ],
          },
        };
      case 'Accessibility.getFullAXTree':
        return {
          nodes: [
            { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Shop' }, childIds: ['2', '3', '4', '6'], backendDOMNodeId: 1 },
            { nodeId: '2', parentId: '1', role: { value: 'button' }, name: { value: 'Go' }, backendDOMNodeId: 11 },
            { nodeId: '3', parentId: '1', role: { value: 'button' }, name: { value: 'Gerber' }, backendDOMNodeId: 12 },
            { nodeId: '4', parentId: '1', role: { value: 'textbox' }, name: { value: 'PIN' }, value: { value: '••••' }, childIds: ['5'], backendDOMNodeId: 13 },
            { nodeId: '5', parentId: '4', role: { value: 'StaticText' }, name: { value: '••••' }, backendDOMNodeId: 14 },
            { nodeId: '6', parentId: '1', role: { value: 'Iframe' }, name: { value: 'ad' }, childIds: ['7'], backendDOMNodeId: 20 },
            { nodeId: '7', parentId: '6', role: { value: 'button' }, name: { value: 'inside the ad' }, backendDOMNodeId: 21 },
          ],
        };
      case 'Page.captureScreenshot':
        return { data: 'AQID' };
      case 'Input.dispatchMouseEvent':
        if (params.type === 'mouseReleased') this.onClick();
        return {};
      case 'Runtime.callFunctionOn': {
        const f: string = params.functionDeclaration;
        if (f.startsWith('function present')) return { result: { objectId: params.objectId } };
        if (f.startsWith('function guard')) return { result: { value: this.isolates } };
        if (f.startsWith('function openedLink')) return { result: { value: '' } };
        return { result: { value: true } };
      }
      default:
        return {};
    }
  }
}

export interface Circle {
  color: string;
  x: number;
  y: number;
  radius: number;
}

/** What FakeCanvas gives in place of ImageData. */
export interface Drawing {
  width: number;
  height: number;
  circles: Circle[];
}

/** Remembers the circles that were filled, the lowest first. */
class FakeCanvas {
  private readonly circles: Circle[] = [];
  private path = { x: 0, y: 0, radius: 0 };
  constructor(
    private readonly width: number,
    private readonly height: number,
  ) {}
  getContext() {
    const canvas = this;
    return {
      fillStyle: '',
      drawImage() {},
      beginPath() {},
      arc: (x: number, y: number, radius: number) => void (canvas.path = { x, y, radius }),
      fill() {
        canvas.circles.push({ color: this.fillStyle, ...canvas.path });
      },
      getImageData: (): Drawing => ({ width: canvas.width, height: canvas.height, circles: canvas.circles }),
    };
  }
}

export function fakeChrome() {
  const page = new FakePage();
  const commands: Sent[] = [];
  const attached = new Set<number>();
  const hosts: FakePort[] = [];
  const stored: Record<string, unknown> = {};
  let address: string | undefined;
  /** Its address is that of the page, unless a test sets another. */
  const pageTab = {
    id: 1,
    active: true,
    get url() {
      return address ?? page.url;
    },
    set url(url: string) {
      address = url;
    },
  };
  const tabs = new Map<number, { id: number; active: boolean; url: string; title?: string; windowId?: number }>([
    [1, pageTab],
    [2, { id: 2, active: false, url: 'https://bank.example/' }],
  ]);
  /** The dots of the toolbar icon, one after the other; null is the icon without one. */
  const dots: (string | null)[] = [];
  /** The toolbar icons by size, one after the other. */
  const icons: Record<number, Drawing>[] = [];
  const chrome = {
    action: {
      setIcon: vi.fn(async ({ imageData }: { imageData: Record<number, Drawing> }) => {
        icons.push(imageData);
        dots.push(imageData[32]!.circles.at(-1)?.color ?? null);
      }),
    },
    debugger: {
      onEvent: new FakeEvent(),
      onDetach: new FakeEvent(),
      attach: vi.fn(async ({ tabId }: { tabId: number }) => void attached.add(tabId)),
      detach: vi.fn(async ({ tabId }: { tabId: number }) => {
        if (!attached.delete(tabId)) throw new Error('not attached');
      }),
      sendCommand: vi.fn(async ({ tabId }: { tabId: number }, command: string, params: any) => {
        if (!attached.has(tabId)) throw new Error('not attached');
        commands.push({ tabId, command, params });
        return page.answer(command, params);
      }),
    },
    runtime: {
      lastError: undefined,
      connectNative: vi.fn((name: string) => {
        const port = new FakePort(name);
        hosts.push(port);
        return port;
      }),
      getManifest: () => ({ version: '0.1.0' }),
    },
    storage: {
      session: {
        get: async (key: string) => ({ [key]: stored[key] }),
        set: async (values: object) => void Object.assign(stored, values),
        remove: async (key: string) => void delete stored[key],
      },
    },
    windows: { update: vi.fn(async () => {}) },
    tabs: {
      TAB_ID_NONE: -1,
      /** The tab in front. Tests have one window. */
      query: async () => [...tabs.values()].filter((t) => t.active),
      update: vi.fn(async (id: number, { active }: { active: boolean }) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error('no tab');
        if (active) for (const t of tabs.values()) t.active = t === tab;
        return tab;
      }),
      get: async (id: number) => {
        const tab = tabs.get(id);
        if (!tab) throw new Error('no tab');
        return tab;
      },
      remove: vi.fn(async () => {}),
    },
  };
  vi.stubGlobal('chrome', chrome);
  vi.stubGlobal('createImageBitmap', async () => ({ close() {} }));
  vi.stubGlobal('OffscreenCanvas', FakeCanvas);
  return { chrome, dots, icons, page, commands, attached, hosts, stored, tabs };
}

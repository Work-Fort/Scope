// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Copilot } from '../src/copilot';
import { FakePort, fakeChrome } from './fake-chrome';

const SHOP = 'https://shop.example';
const CAPS = ['SNAPSHOT', 'SCREENSHOT', 'NAVIGATE', 'CLICK', 'TYPE', 'SELECT', 'SCROLL', 'UPLOAD_APPROVED_FILE', 'WAIT'];
const policy = (origins = [SHOP], caps = CAPS) => ({
  capabilities: caps.map((c) => `BROWSER_CAPABILITY_${c}`),
  approved_origins: origins,
  files: [
    { file_id: 'bf_shop', origins: [SHOP] },
    { file_id: 'bf_other', origins: ['https://other.example'] },
  ],
});

let env: ReturnType<typeof fakeChrome>;
let copilot: Copilot;
let popup: FakePort;
let host: FakePort;
let shareId: string;

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const say = (m: object) => host.onMessage.fire(m);
const act = (request_id: string, action: object, session_generation = '7') => say({ request: { request_id, session_generation, ...action } });
const sent = (key: string) => host.sent.filter((m) => key in m).map((m) => m[key]);
/** The answers to one request; '' is the session. */
const answers = (id: string) => sent('response').filter((r) => (r.request_id ?? '') === id);
const inputs = () => env.commands.filter((c) => c.command.startsWith('Input.'));
const event = (method: string, params: object, tabId = 1) => copilot.debuggerEvent({ tabId }, method, params);
const asks = (url: string, method = 'GET', requestId = 'F1') =>
  event('Fetch.requestPaused', { requestId, frameId: 'MAIN', request: { url, method } });
const did = (command: string) => env.commands.filter((c) => c.command === command).map((c) => c.params);

function openPopup(): FakePort {
  const port = new FakePort('popup');
  copilot.popup(port as unknown as chrome.runtime.Port);
  return port;
}

async function shareTab(tabId = 1): Promise<void> {
  popup.onMessage.fire({ share: tabId });
  await tick();
  shareId = sent('share').at(-1)?.share_id;
}

async function startSession(generation = '7', p: object = policy(), agent_name = 'pcb-designer'): Promise<void> {
  say({ session_start: { share_id: shareId, session_generation: generation, agent_name, policy: p } });
  await tick();
}

/** The ref of an element, from a snapshot. */
async function ref(name: string, generation = '7'): Promise<string> {
  const id = `snap-${Math.random()}`;
  act(id, { snapshot: {} }, generation);
  await tick();
  return answers(id)[0].snapshot.nodes.find((n: any) => n.name === name).element_ref;
}

beforeEach(async () => {
  vi.useFakeTimers();
  env = fakeChrome();
  copilot = new Copilot();
  popup = openPopup();
  host = env.hosts[0]!;
  say({ hello: { protocol_version: 1 } });
  await tick();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('one tab', () => {
  it('attaches only when the user shares, and only to that tab', async () => {
    expect(env.chrome.debugger.attach).not.toHaveBeenCalled();
    await shareTab();
    await startSession();
    act('a', { click: { element_ref: await ref('Go') } });
    await tick(200);
    expect(answers('a')).toEqual([{ request_id: 'a', session_generation: '7', action_ok: { target_origin: SHOP } }]);
    expect(env.chrome.debugger.attach.mock.calls).toEqual([[{ tabId: 1 }, '1.3']]);
    expect(new Set(env.commands.map((c) => c.tabId))).toEqual(new Set([1]));
    expect(popup.sent.at(-1)).toEqual({ status: 'shared', working: true, agent: 'pcb-designer', origin: SHOP });
  });

  it('shares neither a tab in the background nor a page of the browser', async () => {
    await shareTab(2);
    env.tabs.get(1)!.url = 'chrome://settings/';
    await shareTab(1);
    expect(env.chrome.debugger.attach).not.toHaveBeenCalled();
    expect(sent('share')).toEqual([]);
    expect(popup.sent.at(-1)).toEqual({ status: 'failed' });
  });

  it('does not take a second tab', async () => {
    await shareTab();
    env.tabs.get(2)!.active = true;
    await shareTab(2);
    expect([...env.attached]).toEqual([1]);
  });

  it('ignores events of other tabs', async () => {
    await shareTab();
    await startSession();
    event('Page.windowOpen', { url: 'https://evil.example/' }, 2);
    copilot.tabRemoved(2);
    copilot.debuggerDetached({ tabId: 2 }, 'target_closed');
    expect(sent('blocked')).toEqual([]);
    expect(sent('share_ended')).toEqual([]);
  });

  it('lets go of the tab of a worker that has ended', async () => {
    env.stored.attachedTab = 1;
    env.attached.add(1);
    new Copilot();
    await tick();
    expect([...env.attached]).toEqual([]);
    expect(env.stored).toEqual({});
  });
});

describe('a tab that could not be shared', () => {
  const refuse = () => env.chrome.debugger.attach.mockRejectedValueOnce(new Error('Another debugger is already attached'));

  it('is told to the popup, and to nobody else', async () => {
    refuse();
    await shareTab();
    expect(popup.sent.at(-1)).toEqual({ status: 'failed' });
    expect(sent('share')).toEqual([]);
    expect(sent('share_ended')).toEqual([]);
    expect(env.stored).toEqual({});
    expect(env.dots).toEqual([null]);
    expect(openPopup().sent).toEqual([{ status: 'idle' }]);
  });

  it('is let go when the debugger fails after it was attached', async () => {
    env.page.override = (c) => {
      if (c === 'Fetch.enable') throw new Error('gone');
      return undefined;
    };
    await shareTab();
    expect(popup.sent.at(-1)).toEqual({ status: 'failed' });
    expect([...env.attached]).toEqual([]);
  });

  it('can be shared with the next press', async () => {
    refuse();
    await shareTab();
    await shareTab();
    expect(popup.sent.at(-1)).toEqual({ status: 'shared', working: false, agent: '', origin: SHOP });
    popup.onMessage.fire({ stop: true });
    await tick();
    expect(popup.sent.at(-1)).toEqual({ status: 'idle' });
  });

  it('is forgotten when the desktop app goes away', async () => {
    refuse();
    await shareTab();
    host.onDisconnect.fire();
    expect(popup.sent.at(-1)).toEqual({ status: 'disconnected' });
  });
});

describe('the dot in the toolbar', () => {
  const BLUE = '#60a5fa';
  const GREEN = '#4ade80';

  it('is blue while the tab waits for an agent, green while one is there, and goes when sharing stops', async () => {
    expect(env.dots).toEqual([null]);
    await shareTab();
    expect(env.dots).toEqual([null, BLUE]);
    popup.onDisconnect.fire(); // the popup is closed from here on
    await startSession();
    expect(env.dots).toEqual([null, BLUE, GREEN]);
    say({ session_end: { share_id: shareId, session_generation: '7' } });
    await tick();
    expect(env.dots).toEqual([null, BLUE, GREEN, BLUE]);
    await startSession('8');
    copilot.debuggerDetached({ tabId: 1 }, 'canceled_by_user');
    await tick();
    expect(env.dots).toEqual([null, BLUE, GREEN, BLUE, GREEN, null]);
  });

  it.each<[string, () => void]>([
    ['the tab is closed', () => copilot.tabRemoved(1)],
    ['the desktop app goes away', () => host.onDisconnect.fire()],
    ['the user stops', () => popup.onMessage.fire({ stop: true })],
  ])('goes when %s', async (_, end) => {
    await shareTab();
    await startSession();
    end();
    await tick();
    expect(env.dots.at(-1)).toBeNull();
  });

  it('ends as the last state when they change faster than it is drawn', async () => {
    await shareTab();
    say({ session_start: { share_id: shareId, session_generation: '7', agent_name: 'a', policy: policy() } });
    popup.onMessage.fire({ stop: true });
    await tick();
    expect(env.dots.at(-1)).toBeNull();
    expect(env.dots).not.toContain(GREEN);
  });

  it('of a worker that has ended is removed by the next one', async () => {
    await shareTab();
    new Copilot();
    await tick();
    expect(env.dots.at(-1)).toBeNull();
  });
});

describe('stop sharing', () => {
  it('ends the running and the waiting actions, detaches and tells the desktop app', async () => {
    await shareTab();
    await startSession();
    const go = await ref('Go');
    act('running', { wait: { duration_ms: 20000 } });
    act('waiting', { click: { element_ref: go } });
    await tick(100);
    host.sent.length = 0;
    popup.onMessage.fire({ stop: true });
    // At once, not after some time.
    expect(host.sent).toMatchObject([
      { response: { request_id: 'running', error: { code: 'BROWSER_ERROR_CODE_CANCELLED' } } },
      { response: { request_id: 'waiting', error: { code: 'BROWSER_ERROR_CODE_CANCELLED', not_executed: true } } },
      { response: { session_generation: '7', error: { code: 'BROWSER_ERROR_CODE_CANCELLED' } } },
      { share_ended: { share_id: shareId, reason: 'USER_STOPPED' } },
    ]);
    await tick(30_000);
    expect(env.chrome.debugger.detach).toHaveBeenCalledWith({ tabId: 1 });
    expect(inputs()).toEqual([]);
    expect(host.sent).toHaveLength(4);
    expect(popup.sent.at(-1)).toEqual({ status: 'idle' });
    act('late', { click: { element_ref: go } });
    await tick();
    expect(host.sent).toHaveLength(4);
  });

  it('stops a click that is on its way before the button goes down', async () => {
    await shareTab();
    await startSession();
    const go = await ref('Go');
    env.page.override = (c, p) => (c === 'Runtime.callFunctionOn' && p.functionDeclaration.startsWith('function hit') ? new Promise(() => {}) : undefined);
    act('a', { click: { element_ref: go } });
    await tick(10);
    popup.onMessage.fire({ stop: true });
    await tick(5000);
    expect(inputs()).toEqual([]);
    expect([...env.attached]).toEqual([]);
  });

  it('fails a held form before it detaches, as Chrome would send it then', async () => {
    await shareTab();
    await startSession();
    asks('https://other.example/order', 'POST');
    popup.onMessage.fire({ stop: true });
    await tick();
    expect(did('Fetch.failRequest')).toEqual([{ requestId: 'F1', errorReason: 'Aborted' }]);
    const failed = env.chrome.debugger.sendCommand.mock.invocationCallOrder.at(-1)!;
    expect(env.chrome.debugger.detach.mock.invocationCallOrder[0]).toBeGreaterThan(failed);
  });

  it("also with the button of the browser's own bar", async () => {
    await shareTab();
    await startSession();
    copilot.debuggerDetached({ tabId: 1 }, 'canceled_by_user');
    expect(sent('share_ended')).toEqual([{ share_id: shareId, reason: 'USER_STOPPED' }]);
  });

  it('when the desktop app goes away, and does not come back by itself', async () => {
    await shareTab();
    await startSession();
    host.onDisconnect.fire();
    await tick();
    expect([...env.attached]).toEqual([]);
    expect(popup.sent.at(-1)).toEqual({ status: 'disconnected' });
    expect(env.hosts).toHaveLength(1);
  });

  it('when the user takes the permission back in the desktop app', async () => {
    await shareTab();
    await startSession();
    say({ share_end: { share_id: shareId } });
    await tick();
    expect([...env.attached]).toEqual([]);
  });
});

describe('a closed tab', () => {
  it('ends the session and never moves it to another tab', async () => {
    await shareTab();
    await startSession();
    const go = await ref('Go');
    act('a', { wait: { duration_ms: 20000 } });
    await tick(10);
    env.tabs.delete(1);
    env.tabs.get(2)!.active = true;
    copilot.tabRemoved(1);
    copilot.debuggerDetached({ tabId: 1 }, 'target_closed'); // both come, in any order
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_TARGET_CLOSED' } }]);
    expect(answers('')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_TARGET_CLOSED' } }]);
    expect(sent('share_ended')).toEqual([{ share_id: shareId, reason: 'TAB_CLOSED' }]);
    const before = env.commands.length;
    await startSession('8');
    act('b', { click: { element_ref: go } }, '8');
    await tick(1000);
    expect(env.commands).toHaveLength(before);
    expect(env.chrome.debugger.attach).toHaveBeenCalledTimes(1);
    expect(sent('session_ready')).toHaveLength(1);
  });
});

describe('other websites', () => {
  beforeEach(async () => {
    await shareTab();
    await startSession();
  });

  it('refuses to navigate to one, without touching the page', async () => {
    act('a', { navigate: { url: 'https://other.example/' } });
    await tick();
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_ORIGIN_APPROVAL_REQUIRED', not_executed: true } }]);
    expect(did('Page.navigate')).toEqual([]);
  });

  it('stops a click that leads to one, until the user approves', async () => {
    const go = await ref('Go');
    env.page.onClick = () => asks('https://other.example/pay?token=1');
    act('a', { click: { element_ref: go } });
    await tick(200);
    const [answer] = answers('a');
    expect(answer.error).toMatchObject({ code: 'BROWSER_ERROR_CODE_ORIGIN_APPROVAL_REQUIRED' });
    expect(answer.error.not_executed).toBeUndefined();
    expect(JSON.stringify(answer)).not.toContain('other.example');
    expect(did('Fetch.failRequest')).toHaveLength(1);
    expect(did('Fetch.continueRequest')).toEqual([]);
    const [blocked] = sent('blocked');
    expect(blocked).toMatchObject({ kind: 'NAVIGATION', origin: 'https://other.example', url: 'https://other.example/pay?token=1' });

    act('b', { snapshot: {} });
    await tick();
    expect(answers('b')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_ORIGIN_APPROVAL_REQUIRED', not_executed: true } }]);

    say({ decision: { share_id: shareId, block_id: 'another', approved: true } });
    expect(did('Page.navigate')).toEqual([]);
    say({ decision: { share_id: shareId, block_id: blocked.block_id, approved: true } });
    expect(did('Page.navigate')).toEqual([{ url: 'https://other.example/pay?token=1' }]);
    asks('https://other.example/pay?token=1', 'GET', 'F2');
    expect(did('Fetch.continueRequest')).toEqual([{ requestId: 'F2' }]);
  });

  it('stays when the user denies it', async () => {
    asks('https://other.example/');
    say({ decision: { share_id: shareId, block_id: sent('blocked')[0].block_id, approved: false } });
    act('b', { snapshot: {} });
    await tick();
    expect(answers('b')[0].snapshot.target_origin).toBe(SHOP);
    expect(did('Page.navigate')).toEqual([]);
  });

  it('checks the page before every action, whatever led to it', async () => {
    const go = await ref('Go');
    env.page.url = 'https://other.example/';
    act('a', { click: { element_ref: go } });
    act('b', { screenshot: {} });
    await tick();
    for (const id of ['a', 'b']) {
      expect(answers(id)).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_ORIGIN_APPROVAL_REQUIRED', not_executed: true } }]);
    }
    expect(inputs()).toEqual([]);
  });

  it('approves no opaque document', async () => {
    env.page.override = (c, p) => (c === 'Runtime.evaluate' && p.expression === 'self.origin' ? { result: { value: 'null' } } : undefined);
    act('a', { snapshot: {} });
    await tick();
    expect(answers('a')[0].error.code).toBe('BROWSER_ERROR_CODE_ORIGIN_APPROVAL_REQUIRED');
  });

  it('closes a popup, and opens it in the same tab once approved', async () => {
    const go = await ref('Go');
    env.page.onClick = () => {
      event('Page.windowOpen', { url: 'https://other.example/pop' });
      copilot.tabCreated({ id: 50, url: '' } as chrome.tabs.Tab);
    };
    act('a', { click: { element_ref: go } });
    await tick(200);
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_POPUP_BLOCKED' } }]);
    expect(env.chrome.tabs.remove.mock.calls).toEqual([[50]]);
    const [blocked] = sent('blocked');
    expect(blocked.kind).toBe('POPUP');
    say({ decision: { share_id: shareId, block_id: blocked.block_id, approved: true } });
    expect(did('Page.navigate')).toEqual([{ url: 'https://other.example/pop' }]);
    expect(env.chrome.debugger.attach).toHaveBeenCalledTimes(1);
  });

  it("leaves the user's own new tabs alone", () => {
    copilot.tabCreated({ id: 51, openerTabId: 1, pendingUrl: 'chrome://newtab/' } as chrome.tabs.Tab);
    event('Page.windowOpen', { url: 'https://other.example/pop' });
    copilot.tabCreated({ id: 52, openerTabId: 1, pendingUrl: 'chrome://newtab/' } as chrome.tabs.Tab);
    expect(env.chrome.tabs.remove).not.toHaveBeenCalled();
  });

  it('leaves the page alone while no agent is connected', async () => {
    say({ session_end: { share_id: shareId, session_generation: '7' } });
    asks('https://other.example/');
    expect(did('Fetch.continueRequest')).toEqual([{ requestId: 'F1' }]);
    expect(popup.sent.at(-1)).toEqual({ status: 'shared', working: false, agent: '', origin: SHOP });
  });
});

describe('every website', () => {
  const OTHER = 'https://other.example';
  const every = { ...policy(), allow_any_origin: true };
  const allow = () => say({ policy: { share_id: shareId, policy: every } });
  beforeEach(async () => {
    await shareTab();
    await startSession();
  });

  it('lets the tab go anywhere on the web, without asking', async () => {
    allow();
    for (const [i, url] of [`${OTHER}/a`, 'http://192.168.1.4:8080/'].entries()) {
      act(`n${i}`, { navigate: { url } });
      await tick();
      asks(url, 'POST', `F${i}`);
      env.page.url = url;
      event('Page.lifecycleEvent', { frameId: 'MAIN', name: 'DOMContentLoaded', loaderId: 'L1' });
      await tick(200);
      expect(answers(`n${i}`)).toMatchObject([{ action_ok: { target_origin: new URL(url).origin } }]);
    }
    expect(did('Fetch.continueRequest')).toEqual([{ requestId: 'F0' }, { requestId: 'F1' }]);
    expect(sent('blocked')).toEqual([]);
  });

  it('opens a popup in the same tab, and the click succeeds', async () => {
    allow();
    const go = await ref('Go');
    env.page.onClick = () => {
      event('Page.windowOpen', { url: `${OTHER}/pop` });
      copilot.tabCreated({ id: 50, url: '' } as chrome.tabs.Tab);
      asks(`${OTHER}/pop`);
      env.page.url = `${OTHER}/pop`;
      event('Page.frameStoppedLoading', { frameId: 'MAIN' });
    };
    act('a', { click: { element_ref: go } });
    await tick(300);
    expect(answers('a')).toMatchObject([{ action_ok: { target_origin: OTHER } }]);
    expect(did('Page.navigate')).toEqual([{ url: `${OTHER}/pop` }]);
    expect(env.chrome.tabs.remove.mock.calls).toEqual([[50]]);
    expect(env.chrome.debugger.attach).toHaveBeenCalledTimes(1);
    expect(sent('blocked')).toEqual([]);
  });

  it('goes to one page only when a click opens a window twice', async () => {
    allow();
    const go = await ref('Go');
    env.page.override = (c, p) =>
      c === 'Runtime.callFunctionOn' && p.functionDeclaration.startsWith('function openedLink') ? { result: { value: `${OTHER}/link` } } : undefined;
    act('a', { click: { element_ref: go } });
    await tick(20_000);
    env.page.onClick = () => event('Page.windowOpen', { url: `${OTHER}/pop` });
    act('b', { click: { element_ref: go } });
    await tick(20_000);
    expect(did('Page.navigate')).toEqual([{ url: `${OTHER}/link` }, { url: `${OTHER}/pop` }]);
  });

  it.each<[string, () => void, string, object]>([
    ['a link', () => asks(`${OTHER}/pay`), 'Page.navigate', { url: `${OTHER}/pay` }],
    ['a form', () => asks(`${OTHER}/pay`, 'POST'), 'Fetch.continueRequest', { requestId: 'F1' }],
    ['a popup', () => event('Page.windowOpen', { url: `${OTHER}/pay` }), 'Page.navigate', { url: `${OTHER}/pay` }],
  ])('lets %s that waits go on at once', (_, step, command, params) => {
    step();
    const [blocked] = sent('blocked');
    expect(did(command)).toEqual([]);
    allow();
    expect(did(command)).toEqual([params]);
    expect(sent('block_gone')).toEqual([{ share_id: shareId, block_id: blocked.block_id }]);
    say({ decision: { share_id: shareId, block_id: blocked.block_id, approved: true } }); // too late
    allow();
    expect(did(command)).toHaveLength(1);
  });

  it.each(['file:///etc/passwd', 'chrome://settings/', 'javascript:alert(1)', 'data:text/html,x', 'about:blank', 'https://user:pw@other.example/'])(
    'still refuses %s',
    async (url) => {
      allow();
      act('a', { navigate: { url } });
      await tick();
      expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_INVALID_REQUEST', not_executed: true } }]);
      const go = await ref('Go');
      env.page.onClick = () => event('Page.windowOpen', { url });
      act('b', { click: { element_ref: go } });
      await tick(200);
      expect(answers('b')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_POPUP_BLOCKED' } }]);
      asks(url);
      expect(did('Fetch.failRequest')).toEqual([{ requestId: 'F1', errorReason: 'Aborted' }]);
      expect(did('Fetch.continueRequest')).toEqual([]);
      expect(did('Page.navigate')).toEqual([]);
    },
  );

  it('does not read a page of another scheme or an opaque one', async () => {
    allow();
    env.page.override = (c, p) => (c === 'Runtime.evaluate' && p.expression === 'self.origin' ? { result: { value: 'null' } } : undefined);
    act('a', { snapshot: {} });
    await tick();
    expect(answers('a')[0].error.code).toBe('BROWSER_ERROR_CODE_ORIGIN_APPROVAL_REQUIRED');
  });

  it('gives a file only to its own website', async () => {
    allow();
    env.page.url = 'https://third.example/';
    act('a', { upload_approved_file: { element_ref: await ref('Gerber'), file_id: 'bf_shop' } });
    await tick();
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_FILE_ORIGIN_MISMATCH', not_executed: true } }]);
    expect(sent('file_request')).toEqual([]);
  });

  it('ends with a policy without it', () => {
    allow();
    say({ policy: { share_id: shareId, policy: policy() } });
    asks(`${OTHER}/`);
    expect(sent('blocked')).toHaveLength(1);
  });

  it('ends with the share', async () => {
    allow();
    popup.onMessage.fire({ stop: true });
    await tick();
    await shareTab();
    await startSession('8');
    asks(`${OTHER}/`);
    event('Page.windowOpen', { url: `${OTHER}/pop` });
    expect(sent('blocked').map((b) => [b.share_id, b.kind])).toEqual([
      [shareId, 'NAVIGATION'],
      [shareId, 'POPUP'],
    ]);
    expect(did('Page.navigate')).toEqual([]);
  });

  it.each(['true', 1, null])('takes %j for no answer', async (allow_any_origin) => {
    say({ policy: { share_id: shareId, policy: { ...policy(), allow_any_origin } } });
    await tick();
    expect(sent('share_ended')).toEqual([{ share_id: shareId, reason: 'FAILED' }]);
  });
});

describe('iframes', () => {
  beforeEach(async () => {
    vi.stubGlobal('createImageBitmap', async () => ({ width: 2, height: 1, close() {} }));
    env.page.iframes = [20];
    await shareTab();
    await startSession();
  });

  it('are not in a snapshot, and neither is a password', async () => {
    act('a', { snapshot: {} });
    await tick();
    const { nodes } = answers('a')[0].snapshot;
    expect(nodes.map((n: any) => [n.role, n.name, n.value])).toEqual([
      ['button', 'Go', undefined],
      ['button', 'Gerber', undefined],
      ['textbox', 'PIN', undefined],
    ]);
  });

  it('are hidden in a screenshot', async () => {
    act('a', { screenshot: {} });
    await tick();
    expect(answers('a')).toMatchObject([{ screenshot: { width: 2, height: 1, total_bytes: 3, data: 'AQID' } }]);
    const steps = env.commands.map((c) => (c.command === 'Runtime.callFunctionOn' ? c.params.functionDeclaration.split('(')[0] : c.command));
    expect(steps.indexOf('function guard')).toBeLessThan(steps.indexOf('Page.captureScreenshot'));
    expect(steps.indexOf('function unguard')).toBeGreaterThan(steps.indexOf('Page.captureScreenshot'));
    const guard = did('Runtime.callFunctionOn').find((p) => p.functionDeclaration.startsWith('function guard'));
    expect(guard.arguments).toEqual([{ value: 'visibility' }, { value: 'hidden' }, { objectId: 'node-20' }]);
  });

  it('no picture is taken when one can not be hidden', async () => {
    env.page.isolates = false;
    act('a', { screenshot: {} });
    await tick();
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_ORIGIN_APPROVAL_REQUIRED', not_executed: true } }]);
    expect(did('Page.captureScreenshot')).toEqual([]);
  });

  it('no picture leaves when one came meanwhile', async () => {
    env.page.override = (c) => {
      if (c === 'Page.captureScreenshot') env.page.iframes = [20, 30];
      return undefined;
    };
    act('a', { screenshot: {} });
    await tick();
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_ORIGIN_APPROVAL_REQUIRED' } }]);
  });

  it('get no click', async () => {
    const go = await ref('Go');
    env.page.override = (c, p) => (c === 'Runtime.callFunctionOn' && p.functionDeclaration.startsWith('function hit') ? { result: { value: false } } : undefined);
    act('a', { click: { element_ref: go } });
    await tick(200);
    expect(answers('a')[0].error.code).toBe('BROWSER_ERROR_CODE_INVALID_REQUEST');
    expect(inputs()).toEqual([]);
  });
});

describe('sessions', () => {
  beforeEach(() => shareTab());

  it('refuses another generation, and does nothing for it', async () => {
    await startSession('7');
    const go = await ref('Go');
    act('old', { click: { element_ref: go } }, '6');
    act('new', { click: { element_ref: go } }, '8');
    await tick(200);
    for (const id of ['old', 'new']) {
      expect(answers(id)).toMatchObject([{ session_generation: '7', error: { code: 'BROWSER_ERROR_CODE_STALE_SESSION_GENERATION', not_executed: true } }]);
    }
    expect(inputs()).toEqual([]);
  });

  it('starts no generation twice, nor an earlier one', async () => {
    await startSession('7');
    await startSession('7');
    await startSession('6');
    expect(sent('session_ready')).toHaveLength(1);
  });

  it('replays nothing in the next generation, and its refs are new', async () => {
    await startSession('7');
    const go = await ref('Go');
    act('a', { wait: { duration_ms: 1000 } });
    act('b', { click: { element_ref: go } });
    await startSession('8');
    await tick(5000);
    expect(inputs()).toEqual([]);
    expect([...answers('a'), ...answers('b')]).toEqual([]);
    act('c', { click: { element_ref: go } }, '8');
    await tick(200);
    expect(answers('c')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_INVALID_REQUEST', not_executed: true } }]);
  });

  it('refuses an element of a page that is gone', async () => {
    await startSession();
    const go = await ref('Go');
    env.page.loader = 'L2';
    act('a', { click: { element_ref: go } });
    await tick(200);
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_INVALID_REQUEST', not_executed: true } }]);
  });

  it('obeys a change of what is allowed at once', async () => {
    await startSession();
    say({ policy: { share_id: shareId, policy: policy([SHOP], ['SNAPSHOT']) } });
    act('a', { scroll: { delta_y: 10 } });
    await tick();
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_CAPABILITY_DENIED', not_executed: true } }]);
  });

  it('times out with timeout_ms', async () => {
    await startSession();
    act('a', { timeout_ms: 500, wait: { duration_ms: 1000 } });
    await tick(499);
    expect(answers('a')).toEqual([]);
    await tick(1);
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_TIMEOUT' } }]);
  });
});

describe('approved files', () => {
  const chunk = (transfer_id: string, more: object = {}) => ({
    file_chunk: { transfer_id, name: 'board.zip', mime_type: 'application/zip', total_bytes: 3, offset: 0, data: 'AQID', ...more },
  });
  let field: string;
  beforeEach(async () => {
    await shareTab();
    await startSession();
    field = await ref('Gerber');
  });
  const attached = () => did('Runtime.callFunctionOn').filter((p) => p.functionDeclaration.startsWith('function attachFile'));

  it('go into the field as content', async () => {
    act('a', { upload_approved_file: { element_ref: field, file_id: 'bf_shop' } });
    await tick();
    const [wanted] = sent('file_request');
    expect(wanted).toMatchObject({ request_id: 'a', session_generation: '7', file_id: 'bf_shop', origin: SHOP });
    say(chunk(wanted.transfer_id));
    await tick(200);
    expect(answers('a')[0].action_ok).toBeDefined();
    expect(attached()[0].arguments).toEqual([{ value: SHOP }, { value: 'board.zip' }, { value: 'application/zip' }, { value: ['AQID'] }]);
  });

  it('are refused when unknown, or for another website', async () => {
    act('a', { upload_approved_file: { element_ref: field, file_id: '/etc/passwd' } });
    act('b', { upload_approved_file: { element_ref: field, file_id: 'bf_other' } });
    await tick();
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_FILE_NOT_APPROVED', not_executed: true } }]);
    expect(answers('b')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_FILE_ORIGIN_MISMATCH', not_executed: true } }]);
    expect(sent('file_request')).toEqual([]);
  });

  it('are not attached when the approval ends meanwhile', async () => {
    act('a', { upload_approved_file: { element_ref: field, file_id: 'bf_shop' } });
    await tick();
    say({ policy: { share_id: shareId, policy: { ...policy(), files: [] } } });
    say(chunk(sent('file_request')[0].transfer_id));
    await tick();
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_FILE_NOT_APPROVED', not_executed: true } }]);
    expect(attached()).toEqual([]);
  });

  it.each([{ offset: 1 }, { total_bytes: 2 }, { total_bytes: 2 ** 31 }, { data: '' }])('refuses a wrong chunk %j', async (more) => {
    act('a', { upload_approved_file: { element_ref: field, file_id: 'bf_shop' } });
    await tick();
    say(chunk(sent('file_request')[0].transfer_id, more));
    await tick();
    expect(answers('a')[0].error.not_executed).toBe(true);
    expect(attached()).toEqual([]);
  });
});

describe('no raw debugger commands', () => {
  const cdp = { method: 'Runtime.evaluate', params: { expression: 'alert(1)' } };

  it.each([
    ['a request with a command', { request: { request_id: 'x', session_generation: '7', ...cdp } }],
    ['a command inside an action', { request: { request_id: 'x', session_generation: '7', click: { element_ref: 'e1', ...cdp } } }],
    ['another tab', { request: { request_id: 'x', session_generation: '7', tab_id: 2, snapshot: {} } }],
    ['a path', { request: { request_id: 'x', session_generation: '7', upload_approved_file: { element_ref: 'e2', path: '/etc/passwd' } } }],
  ])('ends the session for %s', async (_, message) => {
    await shareTab();
    await startSession();
    const before = env.commands.length;
    say(message);
    await tick(1000);
    expect(env.commands).toHaveLength(before);
    expect(answers('')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_INVALID_REQUEST' } }]);
  });

  it.each([
    ['a bare command', cdp],
    ['a message with a command beside it', { hello: { protocol_version: 1 }, ...cdp }],
    ['a share of a chosen tab', { share: { tab_id: 2 } }],
    ['a session for a chosen tab', { session_start: { share_id: 's', session_generation: '9', tab_id: 2, policy: {} } }],
    ['a file with a path', { file_chunk: { transfer_id: 't', name: '../x', total_bytes: 0, offset: 0, data: '' } }],
    ['nothing', null],
  ])('ends sharing for %s', async (_, message) => {
    await shareTab();
    await startSession();
    const before = env.commands.length;
    host.onMessage.fire(message);
    await tick(1000);
    expect(env.commands).toHaveLength(before);
    expect([...env.attached]).toEqual([]);
    expect(host.disconnected).toBe(true);
  });
});

describe('the desktop app', () => {
  it('is asked for by its name, and left when nobody needs it', async () => {
    expect(env.chrome.runtime.connectNative).toHaveBeenCalledWith('app.workfort.browser_bridge');
    expect(host.sent[0]).toEqual({ hello: { protocol_version: 1, extension_version: '0.1.0' } });
    popup.onDisconnect.fire();
    expect(host.disconnected).toBe(true);
  });

  it('keeps its connection while a tab is shared', async () => {
    await shareTab();
    popup.onDisconnect.fire();
    expect(host.disconnected).toBe(false);
    expect(openPopup().sent).toEqual([{ status: 'shared', working: false, agent: '', origin: SHOP }]);
  });

  it('is not running when it does not say hello, or speaks another version', async () => {
    popup.onDisconnect.fire();
    const again = openPopup();
    expect(again.sent).toEqual([{ status: 'connecting' }]);
    await tick(5000);
    expect(again.sent.at(-1)).toEqual({ status: 'disconnected' });
    again.onDisconnect.fire();
    const third = openPopup();
    env.hosts.at(-1)!.onMessage.fire({ hello: { protocol_version: 2 } });
    expect(third.sent.at(-1)).toEqual({ status: 'disconnected' });
  });
});

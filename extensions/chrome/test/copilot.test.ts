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

function openPopup(tab = 1): FakePort {
  const port = new FakePort('popup');
  copilot.popup(port as unknown as chrome.runtime.Port);
  port.onMessage.fire({ tab });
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

/** Brings the debugger, as an agent's first look at the page does. */
const look = (generation?: string) => ref('Go', generation);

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
  it('attaches only when an agent works, and only to the shared tab', async () => {
    await shareTab();
    await startSession();
    expect(env.chrome.debugger.attach).not.toHaveBeenCalled();
    act('a', { click: { element_ref: await ref('Go') } });
    await tick(200);
    expect(answers('a')).toEqual([{ request_id: 'a', session_generation: '7', action_ok: { target_origin: SHOP } }]);
    expect(env.chrome.debugger.attach.mock.calls).toEqual([[{ tabId: 1 }, '1.3']]);
    expect(new Set(env.commands.map((c) => c.tabId))).toEqual(new Set([1]));
    expect(popup.sent.at(-1)).toMatchObject({ status: 'shared', working: true, agent: 'pcb-designer', origin: SHOP, access: false });
  });

  it('shares neither a tab in the background nor a page of the browser', async () => {
    await shareTab(2);
    env.tabs.get(1)!.url = 'chrome://settings/';
    await shareTab(1);
    expect(env.chrome.debugger.attach).not.toHaveBeenCalled();
    expect(sent('share')).toEqual([]);
    expect(popup.sent.at(-1)).toMatchObject({ status: 'failed' });
  });

  it('tells the title of the page, and each change, only to an app that wants it', async () => {
    env.tabs.get(1)!.title = 'Cart';
    await shareTab();
    expect(sent('tab_title')).toEqual([]);
    say({ tab_title_wanted: {} });
    const now = (over: object) => copilot.tabUpdated(1, { ...env.tabs.get(1)!, ...over } as chrome.tabs.Tab);
    now({ title: 'Cart' });
    now({ title: 'x'.repeat(400) });
    copilot.tabUpdated(2, { ...env.tabs.get(2)!, title: 'Other' } as chrome.tabs.Tab);
    now({ title: 'x'.repeat(400), url: 'https://pay.example/' });
    now({ title: 'x'.repeat(400), url: 'chrome://settings/' });
    const long = { share_id: shareId, title: 'x'.repeat(300) };
    expect(sent('tab_title')).toEqual([
      { share_id: shareId, title: 'Cart', origin: SHOP },
      { ...long, origin: SHOP },
      { ...long, origin: 'https://pay.example' },
      { ...long, origin: '' },
    ]);
  });

  it('ignores events of other tabs', async () => {
    await shareTab();
    await startSession();
    await look();
    event('Page.windowOpen', { url: 'https://evil.example/' }, 2);
    copilot.tabRemoved(2);
    copilot.debuggerDetached({ tabId: 2 }, 'target_closed');
    expect(sent('blocked')).toEqual([]);
    expect(sent('share_ended')).toEqual([]);
  });

  it('lets go of the tabs of a worker that has ended', async () => {
    env.stored.sharedTabs = [1, 2];
    env.attached.add(1).add(2);
    new Copilot();
    await tick();
    expect([...env.attached]).toEqual([]);
    expect(env.stored).toEqual({});
  });
});

describe('a tab that could not be shared', () => {
  const refuse = () => void (env.tabs.get(1)!.active = false);

  it('is told to the popup, and to nobody else', async () => {
    refuse();
    await shareTab();
    expect(popup.sent.at(-1)).toMatchObject({ status: 'failed' });
    expect(sent('share')).toEqual([]);
    expect(sent('share_ended')).toEqual([]);
    expect(env.stored).toEqual({});
    expect(env.dots).toEqual([null]);
    expect(openPopup().sent).toMatchObject([{ status: 'idle' }]);
  });

  it('can be shared with the next press', async () => {
    refuse();
    await shareTab();
    env.tabs.get(1)!.active = true;
    await shareTab();
    expect(popup.sent.at(-1)).toMatchObject({ status: 'shared', working: false, agent: '', origin: SHOP, access: false });
    popup.onMessage.fire({ stop: 1 });
    await tick();
    expect(popup.sent.at(-1)).toMatchObject({ status: 'idle' });
  });

  it('is forgotten when the desktop app goes away', async () => {
    refuse();
    await shareTab();
    host.onDisconnect.fire();
    expect(popup.sent.at(-1)).toMatchObject({ status: 'disconnected' });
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
    ['the user stops', () => popup.onMessage.fire({ stop: 1 })],
  ])('goes when %s', async (_, end) => {
    await shareTab();
    await startSession();
    end();
    await tick();
    expect(env.dots.at(-1)).toBeNull();
  });

  it('is drawn for 16 and 32 pixels, on a dark ring', async () => {
    const at16 = { x: 12.5, y: 12.5 };
    const at32 = { x: 25, y: 25 };
    const icon = (color: string) => ({
      16: { width: 16, height: 16, circles: [{ color: '#0F172A', ...at16, radius: 3.5 }, { color, ...at16, radius: 2.5 }] },
      32: { width: 32, height: 32, circles: [{ color: '#0F172A', ...at32, radius: 7 }, { color, ...at32, radius: 5 }] },
    });
    await shareTab();
    await startSession();
    expect(env.icons).toEqual([
      { 16: { width: 16, height: 16, circles: [] }, 32: { width: 32, height: 32, circles: [] } },
      icon(BLUE),
      icon(GREEN),
    ]);
  });

  it('ends as the last state when they change faster than it is drawn', async () => {
    await shareTab();
    say({ session_start: { share_id: shareId, session_generation: '7', agent_name: 'a', policy: policy() } });
    popup.onMessage.fire({ stop: 1 });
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
    popup.onMessage.fire({ stop: 1 });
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
    expect(popup.sent.at(-1)).toMatchObject({ status: 'idle' });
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
    popup.onMessage.fire({ stop: 1 });
    await tick(5000);
    expect(inputs()).toEqual([]);
    expect([...env.attached]).toEqual([]);
  });

  it('fails a held form before it detaches, as Chrome would send it then', async () => {
    await shareTab();
    await startSession();
    await look();
    asks('https://other.example/order', 'POST');
    popup.onMessage.fire({ stop: 1 });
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
    expect(popup.sent.at(-1)).toMatchObject({ status: 'disconnected' });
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

describe('the debugger', () => {
  const IDLE = 15_000;
  const attaches = () => env.chrome.debugger.attach.mock.calls.length;
  const detaches = () => env.chrome.debugger.detach.mock.calls.length;
  const attached = () => env.attached.has(1);
  const end = async (session_generation = '7') => {
    say({ session_end: { share_id: shareId, session_generation } });
    await tick();
  };
  const gone = [{ error: { message: 'The element is gone. Take a new snapshot.', not_executed: true } }];
  const waiting = { status: 'shared', working: false, agent: '', origin: SHOP, access: false };

  beforeEach(() => shareTab());

  it('stays away while the tab is only shared, and for what needs no page', async () => {
    expect(popup.sent.at(-1)).toMatchObject(waiting);
    await startSession();
    expect(sent('session_ready')).toEqual([{ share_id: shareId, session_generation: '7', target_origin: SHOP }]);
    act('caps', { get_capabilities: {} });
    act('files', { list_approved_files: {} });
    act('pause', { wait: { duration_ms: 1000 } });
    act('other', { navigate: { url: 'https://other.example/' } });
    await tick(1000);
    expect(answers('caps')[0].capabilities).toBeDefined();
    expect(answers('files')[0].approved_files).toBeDefined();
    expect(answers('pause')).toMatchObject([{ action_ok: { target_origin: SHOP } }]);
    expect(answers('other')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_ORIGIN_APPROVAL_REQUIRED', not_executed: true } }]);
    await tick(60_000);
    expect(attaches()).toBe(0);
    expect(env.commands).toEqual([]);
  });

  it('does not come for a website that is not approved', async () => {
    await startSession();
    env.page.url = 'https://other.example/';
    act('a', { snapshot: {} });
    act('b', { wait: { duration_ms: 10 } });
    await tick(100);
    for (const id of ['a', 'b']) {
      expect(answers(id)).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_ORIGIN_APPROVAL_REQUIRED', not_executed: true } }]);
    }
    await startSession('8');
    expect(sent('session_ready').at(-1).target_origin).toBe('');
    expect(attaches()).toBe(0);
  });

  it.each<[string, object]>([
    ['snapshot', { snapshot: {} }],
    ['screenshot', { screenshot: {} }],
    ['scroll', { scroll: { delta_y: 10 } }],
    ['navigate', { navigate: { url: `${SHOP}/b` } }],
    ['click', { click: { element_ref: 'e1' } }],
    ['type', { type: { element_ref: 'e1', text: 'x' } }],
    ['select', { select: { element_ref: 'e1', values: ['x'] } }],
    ['upload', { upload_approved_file: { element_ref: 'e1', file_id: 'bf_shop' } }],
    ['wait for a text', { wait: { visible_text: 'Shop' } }],
  ])('comes with %s, and has the gate for navigation before anything else happens', async (_, action) => {
    await startSession();
    act('a', action);
    await tick(200);
    expect(attaches()).toBe(1);
    const steps = env.commands.map((c) => c.command);
    expect(steps.slice(0, 5)).toEqual([
      'Page.getFrameTree',
      'Page.enable',
      'Page.setLifecycleEventsEnabled',
      'Page.setPrerenderingAllowed',
      'Fetch.enable',
    ]);
    expect(did('Page.setPrerenderingAllowed')).toEqual([{ isAllowed: false }]);
  });

  it('stays from one command of scope-browser to the next, with the refs', async () => {
    await startSession('1');
    const go = await ref('Go', '1');
    await end('1');
    for (const generation of ['2', '3', '4']) {
      await tick(IDLE - 1000); // together far more than the time
      await startSession(generation);
      act(`c${generation}`, { click: { element_ref: go } }, generation);
      await tick(200);
      expect(answers(`c${generation}`)).toMatchObject([{ action_ok: { target_origin: SHOP } }]);
      await end(generation);
    }
    expect(attaches()).toBe(1);
    expect(detaches()).toBe(0);
  });

  it.each([true, false])('goes when nothing happens, and comes back with the next action (session over: %s)', async (over) => {
    await startSession('1');
    const go = await ref('Go', '1');
    if (over) await end('1');
    await tick(IDLE - 1);
    expect(attached()).toBe(true);
    await tick(1);
    expect(attached()).toBe(false);
    expect(detaches()).toBe(1);
    expect(sent('share_ended')).toEqual([]);
    expect(popup.sent.at(-1)).toMatchObject({ status: 'shared', working: !over });
    expect(env.dots.at(-1)).not.toBeNull();

    const generation = over ? '2' : '1';
    if (over) await startSession('2');
    act('old', { click: { element_ref: go } }, generation);
    await tick(200);
    expect(answers('old')).toMatchObject(gone);
    expect(inputs()).toEqual([]);
    const again = await ref('Go', generation);
    expect(again).not.toBe(go);
    act('new', { click: { element_ref: again } }, generation);
    await tick(200);
    expect(answers('new')).toMatchObject([{ action_ok: { target_origin: SHOP } }]);
    expect(attaches()).toBe(2);
    expect(did('Fetch.enable')).toHaveLength(2);
    await tick(IDLE);
    expect(attached()).toBe(false);
  });

  it('goes after the time that it was given', async () => {
    popup.onMessage.fire({ stop: 1 });
    await tick();
    copilot = new Copilot(50);
    popup = openPopup();
    host = env.hosts.at(-1)!;
    say({ hello: { protocol_version: 1 } });
    await shareTab();
    await startSession();
    await look();
    await tick(49);
    expect(attached()).toBe(true);
    await tick(1);
    expect(attached()).toBe(false);
  });

  it('stays while an action runs, and the time begins after it', async () => {
    await startSession();
    await look();
    act('a', { timeout_ms: 120_000, wait: { duration_ms: 60_000 } });
    await tick(59_999);
    expect(attached()).toBe(true);
    await tick(1);
    expect(answers('a')[0].action_ok).toBeDefined();
    await tick(IDLE - 1);
    expect(attached()).toBe(true);
    await tick(1);
    expect(attached()).toBe(false);
  });

  it.each([true, false])('stays while the user decides about a website (approved: %s)', async (approved) => {
    await startSession();
    await look();
    asks('https://other.example/order', 'POST');
    act('a', { snapshot: {} });
    await tick(10 * IDLE);
    expect(attached()).toBe(true);
    expect(did('Fetch.failRequest')).toEqual([]);
    say({ decision: { share_id: shareId, block_id: sent('blocked')[0].block_id, approved } });
    expect(did(approved ? 'Fetch.continueRequest' : 'Fetch.failRequest')).toHaveLength(1);
    await tick(IDLE - 1);
    expect(attached()).toBe(true);
    await tick(1);
    expect(attached()).toBe(false);
  });

  it.each<[string, () => void]>([
    ['the session ends', () => say({ session_end: { share_id: shareId, session_generation: '7' } })],
    ['every website is allowed', () => say({ policy: { share_id: shareId, policy: { ...policy(), allow_any_origin: true } } })],
  ])('goes some time after %s while the user had to decide', async (_, step) => {
    await startSession();
    await look();
    asks('https://other.example/');
    await tick(2 * IDLE);
    step();
    await tick(IDLE - 1);
    expect(attached()).toBe(true);
    await tick(1);
    expect(attached()).toBe(false);
  });

  it('ends nothing when it goes by itself, also when the browser tells of it', async () => {
    await startSession();
    await look();
    env.chrome.debugger.detach.mockImplementationOnce(async () => {
      env.attached.delete(1);
      copilot.debuggerDetached({ tabId: 1 }, 'target_closed');
    });
    await tick(IDLE);
    copilot.debuggerDetached({ tabId: 1 }, 'target_closed');
    asks('https://other.example/'); // late: the browser has let it go already
    expect(sent('share_ended')).toEqual([]);
    expect(sent('blocked')).toEqual([]);
    await look();
    expect(attaches()).toBe(2);
  });

  it.each([
    ['canceled_by_user', 'USER_STOPPED'],
    ['target_closed', 'TAB_CLOSED'],
  ])('ends sharing at once when the browser takes it away: %s', async (why, reason) => {
    await startSession();
    await look();
    act('a', { wait: { duration_ms: 20_000 } });
    await tick();
    env.attached.delete(1);
    if (why === 'target_closed') env.tabs.delete(1);
    copilot.debuggerDetached({ tabId: 1 }, why);
    if (why === 'target_closed') await tick(); // it asks whether the tab is still there
    expect(answers('a')[0].error.code).toBe(`BROWSER_ERROR_CODE_${why === 'target_closed' ? 'TARGET_CLOSED' : 'CANCELLED'}`);
    expect(sent('share_ended')).toEqual([{ share_id: shareId, reason }]);
    await tick(2 * IDLE);
    expect(popup.sent.at(-1)).toMatchObject({ status: 'idle' });
    expect(attaches()).toBe(1);
  });

  describe('taken away by the browser while the tab is open', () => {
    const take = () => {
      env.attached.delete(1);
      copilot.debuggerDetached({ tabId: 1 }, 'target_closed');
    };
    const interrupted = { code: 'BROWSER_ERROR_CODE_INVALID_REQUEST', message: expect.stringContaining('try again') };

    it('leaves the tab shared, and comes back with the next action, without the old refs', async () => {
      await startSession();
      const go = await ref('Go');
      take();
      await tick(2 * IDLE);
      expect(sent('share_ended')).toEqual([]);
      expect(answers('')).toEqual([]);
      expect(popup.sent.at(-1)).toMatchObject({ status: 'shared', working: true });
      expect(attaches()).toBe(1);
      act('old', { click: { element_ref: go } });
      await tick(200);
      expect(answers('old')).toMatchObject(gone);
      act('new', { click: { element_ref: await ref('Go') } });
      await tick(200);
      expect(answers('new')).toMatchObject([{ action_ok: { target_origin: SHOP } }]);
      expect(attaches()).toBe(2);
    });

    it('fails the action that runs, and none that waits', async () => {
      await startSession();
      await look();
      act('a', { wait: { visible_text: 'never' } });
      act('b', { snapshot: {} });
      await tick(50);
      take();
      await tick();
      expect(answers('a')).toMatchObject([{ error: { ...interrupted, not_executed: true } }]);
      expect(answers('b')[0].snapshot).toBeDefined();
      expect(sent('share_ended')).toEqual([]);
    });

    it('says when the action may have happened already', async () => {
      await startSession();
      const go = await ref('Go');
      env.page.onClick = take;
      act('a', { click: { element_ref: go } });
      await tick(200);
      expect(answers('a')).toMatchObject([{ error: interrupted }]);
      expect(answers('a')[0].error.not_executed).toBeFalsy();
      expect(sent('share_ended')).toEqual([]);
    });

    it('lets a mere pause go on', async () => {
      await startSession();
      await look();
      act('a', { wait: { duration_ms: 1000 } });
      await tick(500);
      take();
      await tick(500);
      expect(answers('a')).toMatchObject([{ action_ok: { target_origin: SHOP } }]);
    });

    it('asks the user no more about what was held', async () => {
      await startSession();
      await look();
      asks('https://other.example/order', 'POST');
      take();
      await tick();
      expect(sent('block_gone')).toEqual([{ share_id: shareId, block_id: sent('blocked')[0].block_id }]);
      await look();
    });

    it('ends sharing once when the tab closes right after it', async () => {
      await startSession();
      await look();
      env.tabs.delete(1);
      take();
      copilot.tabRemoved(1);
      await tick();
      expect(sent('share_ended')).toEqual([{ share_id: shareId, reason: 'TAB_CLOSED' }]);
    });
  });

  it('ends sharing when the user cancels at the moment when it goes by itself', async () => {
    await startSession();
    await look();
    await tick(IDLE);
    copilot.debuggerDetached({ tabId: 1 }, 'canceled_by_user');
    expect(sent('share_ended')).toEqual([{ share_id: shareId, reason: 'USER_STOPPED' }]);
  });

  it('can be refused by the browser: the action fails, the next one tries again', async () => {
    await startSession();
    env.chrome.debugger.attach.mockRejectedValueOnce(new Error('Cannot access this tab'));
    act('a', { snapshot: {} });
    await tick();
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_INVALID_REQUEST', not_executed: true } }]);
    expect(sent('share_ended')).toEqual([]);
    await look();
    expect(attached()).toBe(true);
  });

  it('goes at once when it can not be set up', async () => {
    await startSession();
    env.page.override = (c) => {
      if (c === 'Fetch.enable') throw new Error('gone');
      return undefined;
    };
    act('a', { snapshot: {} });
    await tick();
    expect(answers('a')[0].error.not_executed).toBe(true);
    expect(did('Accessibility.getFullAXTree')).toEqual([]);
    expect(attached()).toBe(false);
  });

  it('does not stay when the user stops while it is on its way', async () => {
    await startSession();
    let arrive = () => {};
    env.chrome.debugger.attach.mockImplementationOnce(async () => {
      await new Promise<void>((done) => (arrive = done));
      env.attached.add(1);
    });
    act('a', { snapshot: {} });
    await tick();
    popup.onMessage.fire({ stop: 1 });
    await tick();
    arrive();
    await tick();
    expect(attached()).toBe(false);
    expect(env.commands).toEqual([]);
  });

  it('goes also when the page hangs at the end of an action', async () => {
    await startSession();
    const go = await ref('Go');
    env.page.onClick = () => (env.page.override = (c) => (c === 'Page.getFrameTree' ? new Promise(() => {}) : undefined));
    act('a', { timeout_ms: 1000, click: { element_ref: go } });
    await tick(1000);
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_TIMEOUT' } }]);
    await tick(IDLE);
    expect(attached()).toBe(false);
  });

  it('brings no navigation that is taken back while it comes', async () => {
    await startSession();
    let arrive = () => {};
    env.chrome.debugger.attach.mockImplementationOnce(async () => {
      await new Promise<void>((done) => (arrive = done));
      env.attached.add(1);
    });
    act('a', { navigate: { url: `${SHOP}/b` } });
    await tick();
    say({ policy: { share_id: shareId, policy: policy([]) } });
    arrive();
    await tick();
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_ORIGIN_APPROVAL_REQUIRED', not_executed: true } }]);
    expect(did('Page.navigate')).toEqual([]);
  });

  it('comes back only after it has gone', async () => {
    await startSession();
    await look();
    let leave = () => {};
    env.chrome.debugger.detach.mockImplementationOnce(async () => {
      await new Promise<void>((done) => (leave = done));
      env.attached.delete(1);
    });
    await tick(IDLE);
    act('a', { snapshot: {} });
    await tick();
    expect(attaches()).toBe(1);
    leave();
    await tick();
    expect(answers('a')[0].snapshot).toBeDefined();
    expect(attaches()).toBe(2);
    expect(attached()).toBe(true);
  });
});

describe('a replaced tab', () => {
  const NEW = 7;
  /** The browser swaps the tab, and may take the debugger from the old one before or after it says so. */
  const replace = (url = `${SHOP}/startups`) => {
    env.tabs.delete(1);
    env.tabs.set(NEW, { id: NEW, active: true, url, title: 'Startups' });
    copilot.tabReplaced(NEW, 1);
  };
  const detached = () => copilot.debuggerDetached({ tabId: 1 }, 'target_closed');

  beforeEach(async () => {
    await shareTab();
    await startSession();
  });

  it('stays shared under its new number', async () => {
    say({ tab_title_wanted: {} });
    await look();
    replace();
    detached();
    await tick();
    expect(sent('share_ended')).toEqual([]);
    expect(sent('tab_title').at(-1)).toEqual({ share_id: shareId, title: 'Startups', origin: SHOP });
    expect(env.stored).toEqual({ sharedTabs: [NEW] });
    expect([...env.attached]).toEqual([]);
    expect(popup.sent.at(-1)).toMatchObject({ status: 'shared', working: true, others: [] });
    await look();
    expect([...env.attached]).toEqual([NEW]);
    expect(env.chrome.debugger.attach.mock.calls.at(-1)).toEqual([{ tabId: NEW }, '1.3']);
    copilot.tabRemoved(NEW);
    expect(sent('share_ended')).toEqual([{ share_id: shareId, reason: 'TAB_CLOSED' }]);
  });

  it('stays shared when the debugger goes first', async () => {
    await look();
    env.attached.delete(1);
    env.tabs.delete(1);
    detached();
    replace();
    await tick();
    expect(sent('share_ended')).toEqual([]);
    await look();
    expect([...env.attached]).toEqual([NEW]);
  });

  it('stays shared while the debugger is away', async () => {
    replace();
    await tick();
    expect(sent('share_ended')).toEqual([]);
    expect(env.chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it('fails only the action that runs', async () => {
    const go = await ref('Go');
    env.page.onClick = replace;
    act('a', { click: { element_ref: go } });
    act('b', { snapshot: {} });
    await tick(200);
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_INVALID_REQUEST', message: expect.stringContaining('try again') } }]);
    expect(answers('b')[0].snapshot).toBeDefined();
    expect([...env.attached]).toEqual([NEW]);
  });

  it('leaves no debugger behind when it was on its way to the old one', async () => {
    let arrive = () => {};
    env.chrome.debugger.attach.mockImplementationOnce(async () => {
      await new Promise<void>((done) => (arrive = done));
      env.attached.add(1);
    });
    act('a', { snapshot: {} });
    await tick();
    replace();
    await tick();
    arrive();
    await tick();
    expect(answers('a')[0].error.not_executed).toBe(true);
    expect([...env.attached]).toEqual([]);
    await look();
    expect([...env.attached]).toEqual([NEW]);
  });

  it.each<[string, () => void]>([
    ['the popup that was open', () => popup.onMessage.fire({ stop: 1 })],
    ["the browser's own bar", () => copilot.debuggerDetached({ tabId: 1 }, 'canceled_by_user')],
  ])('can still be stopped with %s', async (_, stop) => {
    replace();
    await tick();
    await look();
    stop();
    expect(sent('share_ended')).toEqual([{ share_id: shareId, reason: 'USER_STOPPED' }]);
    await tick();
    expect([...env.attached]).toEqual([]);
    expect(env.stored).toEqual({});
  });

  it.each<[string, () => void]>([
    ['is gone too', () => (env.tabs.delete(1), copilot.tabReplaced(NEW, 1))],
    ['shows no website', () => replace('chrome://settings/')],
  ])('ends sharing when the new one %s', async (_, swap) => {
    await look();
    swap();
    await tick();
    expect(sent('share_ended')).toEqual([{ share_id: shareId, reason: 'TAB_CLOSED' }]);
    expect([...env.attached]).toEqual([]);
  });

  it('changes nothing when it is not shared', async () => {
    copilot.tabReplaced(NEW, 2);
    await tick();
    expect(env.stored).toEqual({ sharedTabs: [1] });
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
    await look();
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
    expect(popup.sent.at(-1)).toMatchObject({ status: 'shared', working: false, agent: '', origin: SHOP, access: false });
  });
});

describe('an empty page that only leads on', () => {
  const OTHER = 'https://other.example';
  const SECRET = `${OTHER}/signin?token=hunter2`;
  let empty: boolean;
  let at: number;
  let entries: { id: number; url: string }[];
  let debug: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    debug = vi.spyOn(console, 'debug').mockImplementation(() => {});
    empty = true;
    at = 0;
    entries = [{ id: 10, url: `${SHOP}/cart#top` }];
    env.page.override = (c, p) => {
      if (c === 'Page.getNavigationHistory') return { currentIndex: at, entries };
      if (c === 'Runtime.callFunctionOn' && p.functionDeclaration.startsWith('function isEmpty')) return { result: { value: empty } };
      if (c === 'Page.navigate') return { loaderId: 'L2' };
      return undefined;
    };
    await shareTab();
    await startSession();
    await look();
  });
  afterEach(() => debug.mockRestore());

  /** The approved page is there. */
  const arrive = () => {
    entries.push({ id: 11, url: `${SHOP}/console` });
    at = 1;
    env.page.url = `${SHOP}/console`;
    env.page.loader = 'L2';
    event('Page.frameNavigated', { frame: { id: 'MAIN' }, type: 'Navigation' });
  };
  /** An agent goes to an approved page, which leads on to another website. */
  const led = async (method = 'GET') => {
    act('a', { navigate: { url: `${SHOP}/console` } });
    await tick();
    arrive();
    asks(SECRET, method);
    await tick();
    expect(answers('a')[0].error.code).toBe('BROWSER_ERROR_CODE_ORIGIN_APPROVAL_REQUIRED');
  };
  const deny = () => say({ decision: { share_id: shareId, block_id: sent('blocked').at(-1).block_id, approved: false } });
  const back = () => did('Page.navigateToHistoryEntry');
  const logged = () => debug.mock.calls.map((c: unknown[]) => JSON.parse(c[1] as string));
  const returned = (type = 'Navigation') => {
    at = 0;
    env.page.url = `${SHOP}/cart`;
    event('Page.frameNavigated', { frame: { id: 'MAIN' }, type });
  };

  it('is left when the user denies where it leads', async () => {
    await led();
    await tick(5000);
    expect(back()).toEqual([]); // the user still has to decide
    deny();
    await tick(500);
    expect(back()).toEqual([{ entryId: 10 }]);
    returned('BackForwardCacheRestore');
    act('b', { snapshot: {} });
    await tick();
    expect(answers('b')[0].snapshot.target_origin).toBe(SHOP);
  });

  it('is left also when it leads on only after the action', async () => {
    act('a', { navigate: { url: `${SHOP}/console` } });
    await tick();
    arrive();
    event('Page.lifecycleEvent', { frameId: 'MAIN', name: 'DOMContentLoaded', loaderId: 'L2' });
    await tick(200);
    expect(answers('a')[0].action_ok).toBeDefined();
    asks(SECRET);
    deny();
    await tick(500);
    expect(back()).toEqual([{ entryId: 10 }]);
  });

  it('is not left when the user approves where it leads', async () => {
    await led();
    say({ decision: { share_id: shareId, block_id: sent('blocked')[0].block_id, approved: true } });
    await tick(1000);
    expect(back()).toEqual([]);
    expect(did('Page.navigate').at(-1)).toEqual({ url: SECRET });
  });

  it('stays when it shows something, also if only a moment later', async () => {
    await led();
    deny();
    await tick(150);
    empty = false;
    await tick(1000);
    expect(back()).toEqual([]);
  });

  it('stays when the tab goes somewhere else meanwhile', async () => {
    await led();
    deny();
    await tick(150);
    asks(`${SHOP}/other`, 'GET', 'F2');
    await tick(1000);
    expect(back()).toEqual([]);
  });

  it('is left when the session ends before the user decides, and the next session waits for it', async () => {
    await led();
    say({ session_end: { share_id: shareId, session_generation: '7' } });
    await startSession('8');
    act('b', { snapshot: {} }, '8');
    await tick(450);
    expect(back()).toEqual([{ entryId: 10 }]);
    expect(answers('b')).toEqual([]);
    returned('BackForwardCacheRestore');
    await tick();
    expect(answers('b')[0].snapshot).toBeDefined();
  });

  it('is left for a page that is not approved, as the tab was there already, but for no other', async () => {
    entries[0]!.url = `${OTHER}/home#x`;
    await led();
    deny();
    await tick(500);
    asks(`${OTHER}/home`, 'GET', 'F2');
    expect(did('Fetch.continueRequest')).toEqual([{ requestId: 'F2' }]);
    event('Page.frameNavigated', { frame: { id: 'MAIN' }, type: 'Navigation' });
    asks(`${OTHER}/home`, 'GET', 'F3');
    expect(did('Fetch.failRequest').at(-1)).toMatchObject({ requestId: 'F3' });
  });

  it.each(['GET', 'POST'])('is left when the desktop app goes away, before the debugger does (%s)', async (method) => {
    await led(method);
    host.onDisconnect.fire();
    await tick(450);
    expect(did('Fetch.failRequest')).toHaveLength(1);
    expect(back()).toEqual([{ entryId: 10 }]);
    // The browser would hang if the debugger went while it holds the request.
    expect([...env.attached]).toEqual([1]);
    asks(`${SHOP}/cart`, 'GET', 'F2');
    expect(did('Fetch.continueRequest')).toEqual([{ requestId: 'F2' }]);
    returned();
    await tick();
    expect([...env.attached]).toEqual([]);
  });

  it('does not keep the debugger when the browser does not go back', async () => {
    await led();
    host.onDisconnect.fire();
    await tick(1000);
    expect([...env.attached]).toEqual([]);
  });

  it('loads to its end when the action is interrupted after it came', async () => {
    act('a', { navigate: { url: `${SHOP}/console` } });
    await tick();
    arrive();
    say({ session_end: { share_id: shareId, session_generation: '7' } });
    await tick(1000);
    expect(did('Page.stopLoading')).toEqual([]);
    expect(logged()).toEqual([{ event: 'navigation_interrupted', to: SHOP, committed: true, stopped: false, closed: false }]);
  });

  it.each([
    ['keeps the page before it when interrupted before it came', undefined, []],
    ['is left when it came at the moment when it was stopped', 'L2', [{ entryId: 10 }]],
  ])('%s', async (_, loaderId, expected) => {
    const { override } = env.page;
    let answer = (_: object) => {};
    env.page.override = (c, p) => {
      if (c === 'Page.navigate') return new Promise((done) => (answer = done));
      if (c === 'Page.stopLoading') {
        if (loaderId) arrive();
        answer(loaderId ? { loaderId } : { errorText: 'net::ERR_ABORTED' });
      }
      return override(c, p);
    };
    act('a', { navigate: { url: `${SHOP}/console` } });
    await tick(100);
    say({ session_end: { share_id: shareId, session_generation: '7' } });
    await tick(500);
    expect(did('Page.stopLoading')).toHaveLength(1);
    expect(back()).toEqual(expected);
  });

  it('is logged with origins only', async () => {
    await led();
    host.onDisconnect.fire();
    await tick(1000);
    expect(logged()).toEqual([
      { event: 'navigation_blocked', to: OTHER, method: 'GET', held: false, acting: true },
      { event: 'host_disconnected', session: true },
      { event: 'block_abandoned', why: 'share_ended', kind: 'NAVIGATION', to: OTHER },
      { event: 'tab_recovery', why: 'share_ended', from: SHOP, to: SHOP, back: true },
    ]);
    expect(JSON.stringify(debug.mock.calls)).not.toMatch(/hunter2|signin|console"|cart/);
  });

  it('is logged without a user name and password', async () => {
    asks('https://me:hunter2@other.example/');
    await tick();
    expect(logged()[0]).toMatchObject({ event: 'navigation_blocked', to: 'https:' });
    expect(JSON.stringify(debug.mock.calls)).not.toContain('hunter2');
  });
});

describe('every website', () => {
  const OTHER = 'https://other.example';
  const every = { ...policy(), allow_any_origin: true };
  const allow = () => say({ policy: { share_id: shareId, policy: every } });
  beforeEach(async () => {
    await shareTab();
    await startSession();
    await look();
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
    popup.onMessage.fire({ stop: 1 });
    await tick();
    await shareTab();
    await startSession('8');
    await look('8');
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

  it('replays nothing in the next generation', async () => {
    await startSession('7');
    const go = await ref('Go');
    act('a', { wait: { duration_ms: 1000 } });
    act('b', { click: { element_ref: go } });
    await startSession('8');
    await tick(5000);
    expect(inputs()).toEqual([]);
    expect([...answers('a'), ...answers('b')]).toEqual([]);
  });

  describe('of scope-browser, one for each command', () => {
    const end = async (session_generation: string) => {
      say({ session_end: { share_id: shareId, session_generation } });
      await tick();
    };
    const click = async (element_ref: string, generation: string) => {
      act(`click-${generation}`, { click: { element_ref } }, generation);
      await tick(200);
      return answers(`click-${generation}`);
    };
    const gone = [{ error: { code: 'BROWSER_ERROR_CODE_INVALID_REQUEST', message: 'The element is gone. Take a new snapshot.', not_executed: true } }];

    it('keep the refs of the same agent', async () => {
      await startSession('1');
      const go = await ref('Go', '1');
      await end('1');
      for (const generation of ['2', '3']) {
        await startSession(generation);
        expect(await click(go, generation)).toMatchObject([{ action_ok: { target_origin: SHOP } }]);
        await end(generation);
      }
      expect(inputs().filter((c) => c.params.type === 'mouseReleased')).toHaveLength(2);
      await startSession('4');
      expect(await ref('Go', '4')).toBe(go);
    });

    it.each([
      ['another agent', 'pcb-designer', 'someone-else'],
      ['an unknown agent', 'pcb-designer', ''],
      ['an unknown agent after another', '', ''],
    ])('give no ref to %s', async (_, first, second) => {
      await startSession('1', policy(), first);
      const go = await ref('Go', '1');
      await end('1');
      await startSession('2', policy(), second);
      expect(await click(go, '2')).toMatchObject(gone);
      expect(inputs()).toEqual([]);
      // Nor does the first agent have it again, and its number is not used again.
      await end('2');
      await startSession('3', policy(), first);
      expect(await click(go, '3')).toMatchObject(gone);
      expect(await ref('Go', '3')).not.toBe(go);
    });

    it('lose the refs when the page loads another document in between', async () => {
      await startSession('1');
      const go = await ref('Go', '1');
      await end('1');
      env.page.loader = 'L2';
      await startSession('2');
      expect(await click(go, '2')).toMatchObject(gone);
      expect(inputs()).toEqual([]);
    });

    it('lose the refs when the tab is shared again', async () => {
      await startSession('1');
      const go = await ref('Go', '1');
      popup.onMessage.fire({ stop: 1 });
      await tick();
      await shareTab();
      await startSession('2');
      expect(await click(go, '2')).toMatchObject(gone);
    });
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
  const attached = () => did('Runtime.callFunctionOn').filter((p) => p.functionDeclaration.startsWith('function attachFiles'));
  /** What the page has got: which file, and which part of it. */
  const parts = () =>
    did('Runtime.callFunctionOn')
      .filter((p) => p.functionDeclaration.startsWith('function keepPart'))
      .map((p) => p.arguments.slice(1).map((a: any) => a.value));
  const dropped = () => did('Runtime.callFunctionOn').filter((p) => p.functionDeclaration.startsWith('function dropParts'));
  const upload = (id: string, ...file_ids: string[]) => act(id, { upload_approved_file: { element_ref: field, file_ids } });
  const share = (...files: object[]) => say({ policy: { share_id: shareId, policy: { ...policy(), files } } });

  it('go into the field as content', async () => {
    act('a', { upload_approved_file: { element_ref: field, file_id: 'bf_shop' } });
    await tick();
    const [wanted] = sent('file_request');
    expect(wanted).toMatchObject({ request_id: 'a', session_generation: '7', file_id: 'bf_shop', origin: SHOP });
    say(chunk(wanted.transfer_id));
    await tick(200);
    expect(answers('a')[0].action_ok).toBeDefined();
    expect(parts()).toEqual([[0, 'AQID']]);
    expect(attached()[0].arguments).toEqual([
      { value: SHOP },
      { value: expect.any(String) },
      { value: [{ name: 'board.zip', mimeType: 'application/zip' }] },
    ]);
    expect(dropped()).toEqual([]);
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

  it.each([{ offset: 1 }, { total_bytes: 2 }, { data: '' }])('refuses a wrong chunk %j', async (more) => {
    act('a', { upload_approved_file: { element_ref: field, file_id: 'bf_shop' } });
    await tick();
    say(chunk(sent('file_request')[0].transfer_id, more));
    await tick();
    expect(answers('a')[0].error.not_executed).toBe(true);
    expect(attached()).toEqual([]);
  });

  it('go into the field together', async () => {
    share({ file_id: 'bf_1', origins: [SHOP] }, { file_id: 'bf_2', origins: [SHOP] });
    upload('a', 'bf_1', 'bf_2');
    await tick();
    expect(sent('file_request').map((r) => r.file_id)).toEqual(['bf_1']);
    say(chunk(sent('file_request')[0].transfer_id));
    await tick();
    expect(attached()).toEqual([]);
    expect(sent('file_request').map((r) => r.file_id)).toEqual(['bf_1', 'bf_2']);
    say(chunk(sent('file_request')[1].transfer_id, { name: 'empty.txt', total_bytes: 0, data: '', mime_type: 'text/plain' }));
    await tick(200);
    expect(answers('a')[0].action_ok).toBeDefined();
    expect(parts()).toEqual([[0, 'AQID']]);
    expect(attached()).toHaveLength(1);
    expect(attached()[0].arguments[2].value).toEqual([
      { name: 'board.zip', mimeType: 'application/zip' },
      { name: 'empty.txt', mimeType: 'text/plain' },
    ]);
  });

  it.each([
    ['not approved', 'bf_none', 'FILE_NOT_APPROVED'],
    ['for another website', 'bf_other', 'FILE_ORIGIN_MISMATCH'],
  ])('are all refused when one is %s', async (_, bad, code) => {
    upload('a', 'bf_shop', bad);
    upload('b', bad, 'bf_shop');
    await tick();
    for (const id of ['a', 'b']) expect(answers(id)).toMatchObject([{ error: { code: `BROWSER_ERROR_CODE_${code}`, not_executed: true } }]);
    expect(sent('file_request')).toEqual([]);
    expect(parts()).toEqual([]);
  });

  it('are all left out when one is taken back meanwhile', async () => {
    share({ file_id: 'bf_1', origins: [SHOP] }, { file_id: 'bf_2', origins: [SHOP] });
    upload('a', 'bf_1', 'bf_2');
    await tick();
    say(chunk(sent('file_request')[0].transfer_id));
    await tick();
    share({ file_id: 'bf_2', origins: [SHOP] });
    say(chunk(sent('file_request')[1].transfer_id));
    await tick();
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_FILE_NOT_APPROVED', not_executed: true } }]);
    expect(attached()).toEqual([]);
    expect(dropped()).toHaveLength(1);
  });

  it('only go several into a field for several', async () => {
    share({ file_id: 'bf_1', origins: [SHOP] }, { file_id: 'bf_2', origins: [SHOP] });
    env.page.override = (c, p) =>
      c === 'Runtime.callFunctionOn' && p.functionDeclaration.startsWith('function isFileField')
        ? { result: { value: !p.arguments[0].value } }
        : undefined;
    upload('a', 'bf_1', 'bf_2');
    upload('b', 'bf_2');
    await tick();
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_INVALID_REQUEST', not_executed: true } }]);
    expect(sent('file_request').map((r) => r.file_id)).toEqual(['bf_2']);
  });

  it('come from a shared folder, also those that are new in it', async () => {
    share({ file_id: 'bfolder_1', folder: true, origins: [SHOP] });
    for (const [id, file] of [['a', 'bfolder_1'], ['b', 'bfolder_1.'], ['c', 'bfolder_2.ab'], ['d', 'bfolder_12.ab']]) {
      upload(id!, file!);
      await tick();
      expect(answers(id!), file).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_FILE_NOT_APPROVED' } }]);
    }
    upload('e', 'bfolder_1.ab');
    await tick();
    expect(sent('file_request')).toMatchObject([{ file_id: 'bfolder_1.ab', origin: SHOP }]);
  });

  it('go to any website only when the user says so', async () => {
    share({ file_id: 'bf_any', origins: [], allow_any_origin: true }, { file_id: 'bf_other', origins: ['https://other.example'] });
    upload('a', 'bf_other');
    upload('b', 'bf_any');
    await tick();
    expect(answers('a')).toMatchObject([{ error: { code: 'BROWSER_ERROR_CODE_FILE_ORIGIN_MISMATCH' } }]);
    expect(sent('file_request')).toMatchObject([{ file_id: 'bf_any', origin: SHOP }]);
  });

  it('can be large: each part is asked for only when the page has the ones before', async () => {
    const total_bytes = 32 * 1024 * 1024 + 3;
    upload('a', 'bf_shop');
    await tick();
    const { transfer_id } = sent('file_request')[0];
    const part = btoa('x'.repeat(512 * 1024 + 1));
    const size = 512 * 1024 + 1;
    let has = () => {};
    env.page.override = (c, p) =>
      c === 'Runtime.callFunctionOn' && p.functionDeclaration.startsWith('function keepPart')
        ? (new Promise((done) => (has = () => done({ result: {} }))) as any)
        : undefined;
    say(chunk(transfer_id, { total_bytes, data: part }));
    await tick();
    expect(sent('file_received')).toEqual([]);
    has();
    await tick();
    expect(sent('file_received')).toEqual([{ transfer_id, offset: size }]);
    say(chunk(transfer_id, { total_bytes, offset: size, data: part }));
    await tick();
    act('b', { cancel: { target_request_id: 'a' } });
    has();
    await tick();
    expect(sent('file_cancel')).toEqual([{ transfer_id }]);
    expect(sent('file_received')).toHaveLength(1);
    expect(attached()).toEqual([]);
    expect(dropped()).toHaveLength(1);
  });

  it('are listed by the desktop app: the extension only says when, and from where', async () => {
    act('a', { list_approved_files: {} });
    act('b', { list_approved_files: { cursor: 'bc_7_1' } });
    await tick();
    expect(answers('a')).toEqual([{ request_id: 'a', session_generation: '7', approved_files: {} }]);
    expect(answers('b')).toEqual([{ request_id: 'b', session_generation: '7', approved_files: { next_cursor: 'bc_7_1' } }]);
  });
});

describe('the window with files', () => {
  it('is asked for while a tab is shared, also without an agent', async () => {
    popup.onMessage.fire({ files: 1 });
    await tick();
    expect(sent('share_files')).toEqual([]);
    await shareTab();
    popup.onMessage.fire({ files: 1 });
    await startSession();
    popup.onMessage.fire({ files: 1 });
    expect(sent('share_files')).toEqual([{ share_id: shareId }, { share_id: shareId }]);
    popup.onMessage.fire({ stop: 1 });
    await tick();
    popup.onMessage.fire({ files: 1 });
    expect(sent('share_files')).toHaveLength(2);
  });
});

describe('the window with who can use the tab', () => {
  const press = () => popup.onMessage.fire({ access: 1 });

  it('is asked for while a tab is shared, only from an app that offers it', async () => {
    await shareTab();
    press();
    expect(popup.sent.at(-1)).toMatchObject({ status: 'shared', access: false });
    say({ device_access_offered: {} });
    expect(popup.sent.at(-1)).toMatchObject({ status: 'shared', access: true });
    expect(sent('open_device_access')).toEqual([]);
    press();
    await startSession();
    press();
    expect(sent('open_device_access')).toEqual([{ share_id: shareId }, { share_id: shareId }]);
    popup.onMessage.fire({ stop: 1 });
    await tick();
    press();
    expect(sent('open_device_access')).toHaveLength(2);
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
    expect(host.sent[0]).toEqual({ hello: { protocol_version: 1, extension_version: '0.1.0+tab_title.open_device_access' } });
    popup.onDisconnect.fire();
    expect(host.disconnected).toBe(true);
  });

  it('keeps its connection while a tab is shared', async () => {
    await shareTab();
    popup.onDisconnect.fire();
    expect(host.disconnected).toBe(false);
    expect(openPopup().sent).toMatchObject([{ status: 'shared', working: false, agent: '', origin: SHOP, access: false }]);
  });

  it('is not running when it does not say hello, or speaks another version', async () => {
    popup.onDisconnect.fire();
    const again = openPopup();
    expect(again.sent).toMatchObject([{ status: 'connecting' }]);
    await tick(5000);
    expect(again.sent.at(-1)).toMatchObject({ status: 'disconnected' });
    again.onDisconnect.fire();
    const third = openPopup();
    env.hosts.at(-1)!.onMessage.fire({ hello: { protocol_version: 2 } });
    expect(third.sent.at(-1)).toMatchObject({ status: 'disconnected' });
  });
});

describe('several tabs', () => {
  const BANK = 'https://bank.example';
  const BLUE = '#60a5fa';
  const GREEN = '#4ade80';
  const [bank, docs] = [2, 3];
  const ids = () => popup.sent.at(-1).others.map((o: any) => o.tabId);
  const ended = (port: FakePort) => port.sent.filter((m) => 'share_ended' in m).map((m) => m.share_ended.reason);

  /** The user goes to this tab, and the popup closes with it. */
  async function front(tabId: number): Promise<void> {
    popup.onDisconnect.fire();
    for (const t of env.tabs.values()) t.active = t.id === tabId;
    await copilot.frontChanged();
  }

  /** Opens the popup on a tab and shares it. Gives its connection and its session. */
  async function add(tabId: number) {
    await front(tabId);
    popup = openPopup(tabId);
    const port = env.hosts.at(-1)!;
    port.onMessage.fire({ hello: { protocol_version: 1 } });
    popup.onMessage.fire({ share: tabId });
    await tick();
    const { share_id, target_origin } = port.sent.find((m) => 'share' in m).share;
    const begin = async (session_generation: string, agent_name: string) => {
      port.onMessage.fire({ session_start: { share_id, session_generation, agent_name, policy: policy([target_origin]) } });
      await tick();
    };
    const snapshot = async (request_id: string, session_generation: string) => {
      port.onMessage.fire({ request: { request_id, session_generation, snapshot: {} } });
      await tick();
    };
    return { port, share_id, begin, snapshot };
  }

  beforeEach(async () => {
    env.tabs.get(1)!.title = 'Cart';
    env.tabs.set(docs, { id: docs, active: false, url: 'https://docs.example/', title: 'Docs', windowId: 9 });
    await shareTab();
  });

  it('are shared at once, each on its own connection, as the app takes one tab on each', async () => {
    const second = await add(bank);
    expect(second.port).not.toBe(host);
    expect(env.hosts).toHaveLength(2);
    expect(sent('share')).toHaveLength(1);
    expect(second.port.sent.filter((m) => 'share' in m)).toEqual([{ share: { share_id: second.share_id, target_origin: BANK } }]);
    expect(second.share_id).not.toBe(shareId);
    expect(ended(host)).toEqual([]);
    expect(env.stored).toEqual({ sharedTabs: [1, bank] });
  });

  it('are told to the popup: its own tab at the top, the others below', async () => {
    await startSession();
    await front(bank);
    popup = openPopup(bank);
    const cart = { tabId: 1, title: 'Cart', working: true, agent: 'pcb-designer', origin: SHOP };
    expect(popup.sent).toEqual([{ status: 'connecting', others: [cart] }]);
    env.hosts[1]!.onMessage.fire({ hello: { protocol_version: 1 } });
    expect(popup.sent.at(-1)).toEqual({ status: 'idle', others: [cart] });
    popup.onMessage.fire({ share: bank });
    await tick();
    expect(popup.sent.at(-1)).toEqual({ status: 'shared', working: false, agent: '', origin: BANK, access: false, others: [cart] });
    copilot.tabUpdated(1, { ...env.tabs.get(1)!, url: env.tabs.get(1)!.url, title: 'Paid' } as chrome.tabs.Tab);
    expect(popup.sent.at(-1).others).toEqual([{ ...cart, title: 'Paid' }]);
    await add(docs);
    expect(ids()).toEqual([1, bank]);
  });

  it('do not connect again for the popup of a shared tab', async () => {
    popup.onDisconnect.fire();
    openPopup(1);
    await tick();
    expect(env.hosts).toHaveLength(1);
  });

  it('have a debugger each, that comes and goes by itself', async () => {
    const second = await add(bank);
    await startSession();
    await second.begin('8', 'teller');
    await look();
    expect([...env.attached]).toEqual([1]);
    await tick(10_000);
    env.page.url = `${BANK}/`;
    await second.snapshot('b', '8');
    expect([...env.attached]).toEqual([1, bank]);
    expect(second.port.sent.filter((m) => 'response' in m)).toMatchObject([{ response: { request_id: 'b', snapshot: {} } }]);
    expect(answers('b')).toEqual([]);
    await tick(6000);
    expect([...env.attached]).toEqual([bank]);
    await tick(10_000);
    expect([...env.attached]).toEqual([]);
    expect([...ended(host), ...ended(second.port)]).toEqual([]);
  });

  it('stop one at a time', async () => {
    const second = await add(bank);
    await startSession();
    await second.begin('8', 'teller');
    popup.onMessage.fire({ stop: 1 });
    await tick();
    expect(ended(host)).toEqual(['USER_STOPPED']);
    expect(ended(second.port)).toEqual([]);
    expect(popup.sent.at(-1)).toMatchObject({ status: 'shared', agent: 'teller', others: [] });
    expect(env.stored).toEqual({ sharedTabs: [bank] });
  });

  it('stop all but the one in front', async () => {
    const second = await add(bank);
    const third = await add(docs);
    popup.onMessage.fire({ stopOthers: true });
    await tick();
    expect([ended(host), ended(second.port), ended(third.port)]).toEqual([['USER_STOPPED'], ['USER_STOPPED'], []]);
    expect(popup.sent.at(-1)).toMatchObject({ status: 'shared', others: [] });
    popup.onDisconnect.fire();
    expect([host, second.port, third.port].map((p) => p.disconnected)).toEqual([true, true, false]);
  });

  it('stop all when the one in front is not shared', async () => {
    const second = await add(bank);
    await front(docs);
    popup = openPopup(docs);
    popup.onMessage.fire({ stopOthers: true });
    await tick();
    expect([...ended(host), ...ended(second.port)]).toEqual(['USER_STOPPED', 'USER_STOPPED']);
    expect(ids()).toEqual([]);
    expect(env.stored).toEqual({});
  });

  it('end only where a tab closes, or a connection breaks', async () => {
    const second = await add(bank);
    const third = await add(docs);
    copilot.tabRemoved(bank);
    expect([ended(host), ended(second.port), ended(third.port)]).toEqual([[], ['TAB_CLOSED'], []]);
    third.port.onMessage.fire(null);
    await tick();
    expect(ended(third.port)).toEqual(['FAILED']);
    expect(ended(host)).toEqual([]);
    expect(ids()).toEqual([1]);
  });

  it('all end when the desktop app goes away, which leaves no list', async () => {
    const second = await add(bank);
    await front(docs);
    popup = openPopup(docs);
    for (const port of [env.hosts[2]!, host, second.port]) port.onDisconnect.fire();
    await tick();
    expect(popup.sent.at(-1)).toEqual({ status: 'disconnected', others: [] });
    expect(env.hosts).toHaveLength(3);
    expect(env.stored).toEqual({});
  });

  it('stay in the list when this one could not be shared, or its connection fails', async () => {
    env.tabs.get(bank)!.url = 'chrome://settings/';
    await front(bank);
    popup = openPopup(bank);
    const port = env.hosts[1]!;
    port.onMessage.fire({ hello: { protocol_version: 1 } });
    popup.onMessage.fire({ share: bank });
    await tick();
    expect(popup.sent.at(-1)).toMatchObject({ status: 'failed', others: [{ tabId: 1 }] });
    port.onDisconnect.fire();
    expect(popup.sent.at(-1)).toMatchObject({ status: 'failed', others: [{ tabId: 1 }] });
    popup.onMessage.fire({ share: bank }); // connects again
    expect(env.hosts).toHaveLength(3);
  });

  it('come to the front, with their window', async () => {
    await add(docs);
    await front(1);
    popup = openPopup(1);
    popup.onMessage.fire({ goTo: docs });
    await tick();
    expect(env.chrome.tabs.update.mock.calls).toEqual([[docs, { active: true }]]);
    expect(env.chrome.windows.update.mock.calls).toEqual([[9, { focused: true }]]);
    popup.onMessage.fire({ goTo: bank }); // not shared
    await tick();
    expect(env.chrome.tabs.update).toHaveBeenCalledOnce();
  });

  it('show the dot of the one in front, and one in front of any other tab', async () => {
    await startSession();
    expect(env.dots.at(-1)).toBe(GREEN);
    await add(bank);
    expect(env.dots.at(-1)).toBe(BLUE);
    await front(docs);
    await tick();
    expect(env.dots.at(-1)).toBe(GREEN);
    copilot.tabRemoved(1);
    await tick();
    expect(env.dots.at(-1)).toBe(BLUE);
    copilot.tabRemoved(bank);
    await tick();
    expect(env.dots.at(-1)).toBeNull();
  });
});

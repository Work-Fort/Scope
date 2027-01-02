import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSignal, flush } from 'solid-js';
import { render } from '@solidjs/web';
import { crowdedLines, plainWordButtons } from '../lib/settings-rules.fixture';
import type { DeviceBridgeDevice, DeviceBridgeRequest, DeviceBridgeStatus, OpenDeviceAccess, ShellState } from '../lib/mobile';

const desktop = vi.hoisted(() => ({
  isDesktop: true,
  hasBridge: true,
  hasBrowsers: false,
  openNewBrowser: vi.fn(),
  removeBrowser: vi.fn(),
  status: null as DeviceBridgeStatus | null,
  getDeviceBridgeStatus: vi.fn(),
  setDeviceKindEnabled: vi.fn(),
  checkShellAccount: vi.fn(),
  openShellAccount: vi.fn(),
  openShellAccess: vi.fn(),
  setDeviceSharingEnabled: vi.fn(),
  takeBackDevice: vi.fn(),
  takeBackLocalDevice: vi.fn(),
  shareDeviceLocally: vi.fn(),
  requests: [] as Array<(r: DeviceBridgeRequest) => void>,
  listeners: [] as Array<(s: DeviceBridgeStatus) => void>,
}));

vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isDesktopApp: () => desktop.isDesktop,
  hostHas: (command: string) => command !== 'printers_status' && (['new_browser_open', 'remove_browser'].includes(command) ? desktop.hasBrowsers : desktop.hasBridge),
  openNewBrowser: desktop.openNewBrowser,
  removeBrowser: desktop.removeBrowser,
  getDeviceBridgeStatus: desktop.getDeviceBridgeStatus,
  setDeviceKindEnabled: desktop.setDeviceKindEnabled,
  checkShellAccount: desktop.checkShellAccount,
  openShellAccount: desktop.openShellAccount,
  openShellAccess: desktop.openShellAccess,
  setDeviceSharingEnabled: desktop.setDeviceSharingEnabled,
  takeBackDevice: desktop.takeBackDevice,
  takeBackLocalDevice: desktop.takeBackLocalDevice,
  shareDeviceLocally: desktop.shareDeviceLocally,
  listenHost: async (event: string, handler: never) => {
    if (event === 'workfort://device-bridge-request') desktop.requests.push(handler);
    else desktop.listeners.push(handler);
    return () => {};
  },
}));

// The fort that is open; '' is the default one before its name is known.
const shown = vi.hoisted(() => ({ fort: '' }));
vi.mock('../stores/services', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stores/services')>()), fortName: () => shown.fort,
}));

const narrow = vi.hoisted(() => ({ is: false }));
vi.mock('../lib/narrow', () => ({ createNarrow: () => () => narrow.is }));

const { default: SharingSettings, deviceBridgeCaption } = await import('./sharing-settings');
type SharingPage = import('./sharing-settings').SharingPage;
const { toasts } = await import('../stores/toasts');

type Switch = HTMLElement & { checked: boolean };

const pixel = (over: Partial<DeviceBridgeDevice> = {}): DeviceBridgeDevice => ({
  local_id: 'usb:A',
  kind: 'adb',
  serial: 'A',
  label: 'Pixel 5',
  enabled: true,
  device_id: 'rdev_1',
  lease: null,
  streaming: false,
  last_error: null,
  busy: false,
  ...over,
});

const base = (over: Partial<DeviceBridgeStatus> = {}): DeviceBridgeStatus => ({
  enabled: true,
  phones_enabled: true,
  serial_enabled: true,
  browsers_enabled: true,
  connection: 'connected',
  error: null,
  devices: [],
  local_listen: null,
  ...over,
});

const serial = (over: Partial<DeviceBridgeDevice> = {}) =>
  pixel({ local_id: 'serial:X', kind: 'serial', serial: 'X', label: 'CP2102 (ttyUSB0)', device_id: 'rdev_2', ...over });
const tab = (over: Partial<DeviceBridgeDevice> = {}) => pixel({
  local_id: 'browser:tab_1', kind: 'browser', serial: 'tab_1', label: 'Shared browser tab', session_only: true, device_id: 'rdev_t',
  page_title: 'Cart', page_origin: 'https://shop.example', ...over,
});
const isolated = (n: number, over: Partial<DeviceBridgeDevice> = {}) => pixel({
  local_id: `browser:b${n}`, kind: 'browser', serial: `b${n}`, label: `Browser ${n}`, device_id: `rdev_b${n}`,
  browser: { origins: [`https://s${n}.example`], allow_any_origin: false, term: 'session' }, ...over,
});
const used = (over: Partial<DeviceBridgeDevice> = {}) => pixel({ lease: { lease_id: 'l1', lessee: 'scope-dev' }, ...over });
const off = { enabled: false, device_id: null };
const IN_VMS = "Agents can use them in the Fort's VMs and jobs.";

describe('deviceBridgeCaption', () => {
  it('explains the state', () => {
    expect(deviceBridgeCaption(base())).toBe(IN_VMS);
    expect(deviceBridgeCaption(base({ phones_enabled: false, connection: 'offline', local_listen: '172.17.0.1:15555' }))).toBe(IN_VMS);
    expect(deviceBridgeCaption(base({ connection: 'no_nexus', local_listen: '172.17.0.1:15555' }), 'serial')).toBe(
      'This Fort has no Compute, so serial ports cannot be shared with VMs.',
    );
    expect(deviceBridgeCaption(base({ connection: 'no_session' }), 'browser')).toBe('Sign in to a Fort to share browsers and tabs.');
    expect(deviceBridgeCaption(base({ connection: 'offline', error: 'HTTP 502' }))).toMatch(/HTTP 502/);
    expect(deviceBridgeCaption(base({ connection: 'no_nexus', local_listen: '172.17.0.1:15555' }))).toMatch(/adb connect 172\.17\.0\.1:15555/);
  });
});

describe('SharingSettings', () => {
  let dispose: (() => void) | undefined;
  let asked: string[];
  let grants: Record<string, Array<{ kind: string; id: string }>>;
  let page: SharingPage | null;
  let setRequest: (r: OpenDeviceAccess) => void;
  let setOpen: (open: boolean) => void;

  const settle = async () => {
    for (let i = 0; i < 4; i += 1) { await new Promise((r) => setTimeout(r, 0)); flush(); }
  };
  const mount = async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const [request, putRequest] = createSignal<OpenDeviceAccess | undefined>();
    const [open, putOpen] = createSignal(true);
    setRequest = putRequest;
    setOpen = putOpen;
    dispose = render(() => <SharingSettings open={open()} active={open()} request={request()} onPage={(p) => { page = p; }} />, root);
    await settle();
  };
  const PHONES = 'Share phones with the Fort';
  const toggle = (name = PHONES) => document.querySelector(`void-switch[aria-label="${name}"]`) as Switch | null;
  const flip = async (checked: boolean, name = PHONES) => {
    toggle(name)!.dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { checked } }));
    await settle();
  };
  const status = async (over: Partial<DeviceBridgeStatus>) => {
    desktop.status = base(over);
    desktop.listeners.forEach((l) => l(desktop.status!));
    await settle();
  };
  const show = (...devices: DeviceBridgeDevice[]) => status({ devices });
  const row = (id: string) => document.querySelector(`[data-device="${id}"]`);
  const part = (id: string, name: string) => row(id)?.querySelector(`[data-device-${name}]`)?.textContent!.trim();
  const listed = (list: string) => [...document.querySelectorAll(`[data-device-list="${list}"] [data-device]`)].map((d) => d.getAttribute('data-device'));
  const showKind = async (kind: string) => {
    const el = document.querySelector(`[data-sharing-kind="${kind}"]`)!;
    (el.localName === 'a' ? el : el.querySelector('button')!).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await settle();
  };
  const showList = async (value: string) => {
    document.querySelector('.sharing__lists')!.dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { value } }));
    await settle();
  };
  const nameOfButton = (b: Element) => b.getAttribute('aria-label') ?? b.textContent!.trim();
  /** Without those of the closed warning. */
  const buttons = () => [...document.querySelectorAll('void-button:not([data-dialog] *)')].map(nameOfButton);
  const button = (name: string) => [...document.querySelectorAll('void-button')].find((b) => nameOfButton(b) === name);
  const press = async (name: string) => {
    button(name)!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await settle();
  };
  const dialog = () => document.querySelector('.who-dialog');
  const said = (message: string) => toasts().some((t) => t.message === message);

  beforeEach(() => {
    shown.fort = '';
    narrow.is = false;
    page = null;
    asked = [];
    grants = {};
    desktop.isDesktop = true;
    desktop.hasBridge = true;
    desktop.hasBrowsers = true;
    desktop.listeners = [];
    desktop.requests = [];
    for (const f of [desktop.openNewBrowser, desktop.removeBrowser, desktop.takeBackDevice, desktop.takeBackLocalDevice, desktop.shareDeviceLocally, desktop.openShellAccount, desktop.openShellAccess]) {
      f.mockReset().mockResolvedValue(undefined);
    }
    desktop.status = base();
    desktop.getDeviceBridgeStatus.mockReset().mockImplementation(async () => desktop.status);
    // As the app: a switch changes only what it is for.
    desktop.setDeviceKindEnabled.mockReset().mockImplementation(async (kind: string, on: boolean) => {
      const key = { adb: 'phones_enabled', serial: 'serial_enabled', browser: 'browsers_enabled', shell: 'shells_enabled' }[kind]!;
      desktop.status = { ...desktop.status!, [key]: on };
      return desktop.status;
    });
    desktop.checkShellAccount.mockReset().mockImplementation(async () => desktop.status);
    desktop.setDeviceSharingEnabled.mockReset().mockImplementation(async (id: string, on: boolean) => {
      const devices = desktop.status!.devices.map((d) => (d.local_id === id ? { ...d, enabled: on, lease: null, device_id: on ? 'rdev_new' : null } : d));
      desktop.status = { ...desktop.status!, devices };
      return desktop.status;
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const key = /\/me\/devices\/[^/]+\/([^/]+)\/grants$/.exec(url)?.[1] ?? /\/remote-devices\/([^/]+)\/session-grants$/.exec(url)?.[1];
      if (!key) return new Response(JSON.stringify(url.endsWith('/directory/teams') ? { etag: '1', teams: [] } : []));
      asked.push(key);
      return new Response(JSON.stringify({ grants: grants[key] ?? [] }));
    }));
  });
  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
  });

  it.each(['hasBridge', 'isDesktop'] as const)('is absent without %s, and asks nothing', async (what) => {
    desktop[what] = false;
    await mount();
    expect(document.body.textContent).toBe('');
    expect(desktop.getDeviceBridgeStatus).not.toHaveBeenCalled();
    expect([...desktop.listeners, ...desktop.requests]).toEqual([]);
  });

  it('shows only the switch of a kind that is off', async () => {
    desktop.status = base({ phones_enabled: false, serial_enabled: false, browsers_enabled: false, devices: [pixel(off), isolated(1, off)] });
    await mount();
    for (const [kind, name] of [['adb', PHONES], ['serial', 'Share serial ports with the Fort'], ['browser', 'Share browsers and tabs with the Fort']]) {
      await showKind(kind!);
      expect(toggle(name)!.checked).toBe(false);
      expect(document.querySelector('[data-sharing-caption]')!.textContent).toBe(IN_VMS);
      expect(document.querySelector('.sharing__lists, [data-device-list], [data-device], void-input')).toBeNull();
      expect(buttons()).toEqual([]);
    }
    expect(document.querySelectorAll('.sharing__count')).toHaveLength(0);
    await flip(true, 'Share browsers and tabs with the Fort');
    expect(desktop.setDeviceKindEnabled).toHaveBeenCalledExactlyOnceWith('browser', true);
    expect(document.querySelector('.sharing__lists')).not.toBeNull();
    expect(document.querySelector('.sharing__count')!.textContent).toBe('1');
    expect(asked).toEqual([]);
  });

  it('shows only the name, the state and the switch of a device that is off, and never asks the fort about it', async () => {
    desktop.status = base({ devices: [pixel(off), serial(off), isolated(1, off)] });
    await mount();
    expect(part('usb:A', 'state')).toBe('Not shared');
    expect(row('usb:A')!.textContent).not.toMatch(/Only you|Edit/);
    expect(document.querySelector('[role="columnheader"]')).toBeNull();
    await showKind('serial');
    await showKind('browser');
    await showList('browser');
    // It can still be removed.
    expect(row('browser:b1')!.querySelector('[data-action="remove"]')).not.toBeNull();
    expect(buttons().filter((b) => /^Edit/.test(b))).toEqual([]);
    expect(asked).toEqual([]);

    await showKind('adb');
    await flip(true, 'Share Pixel 5 with the Fort');
    expect(desktop.setDeviceSharingEnabled).toHaveBeenCalledExactlyOnceWith('usb:A', true);
    expect(asked).toEqual(['A']);
    expect(part('usb:A', 'who')).toBe('Only you');
    expect(button('Edit who can use Pixel 5')).toBeDefined();
    expect(document.querySelectorAll('[role="columnheader"]')).toHaveLength(2);
    await flip(false, 'Share Pixel 5 with the Fort');
    expect(part('usb:A', 'who')).toBeUndefined();
  });

  it('says who is using a device and who can use it, and why it can’t be used', async () => {
    grants = { A: [{ kind: 'agent', id: 'ada' }, { kind: 'team', id: 't' }], rdev_2: [{ kind: 'agent', id: 'bob' }] };
    await mount();
    await show(used(), pixel({ local_id: 'usb:B', serial: 'B', label: 'Pixel 8', last_error: 'Can’t open the phone' }), serial({ session_only: true }));
    expect([part('usb:A', 'state'), part('usb:A', 'who')]).toEqual(['In use by scope-dev', 'ada, +1']);
    // Not "Ready" as well.
    expect([part('usb:B', 'state'), part('usb:B', 'error')]).toEqual([undefined, 'Can’t open the phone']);
    await showKind('serial');
    expect(part('serial:X', 'who')).toBe('bob');
    // By its ID in Nexus, and not by its serial in Hive.
    expect(asked).toEqual(['A', 'B', 'rdev_2']);
    expect([plainWordButtons(document), crowdedLines(document)]).toEqual([[], []]);
  });

  it('lists what is in use first, by number, and keeps that order until Settings opens again', async () => {
    desktop.status = base({ devices: [isolated(10), isolated(2), isolated(1), isolated(3, { lease: { lease_id: 'l', lessee: 'x' } })] });
    await mount();
    await showKind('browser');
    await showList('browser');
    const before = ['browser:b3', 'browser:b1', 'browser:b2', 'browser:b10'];
    expect(listed('browser')).toEqual(before);
    await show(isolated(4), isolated(10, { lease: { lease_id: 'l2', lessee: 'x' } }), isolated(2), isolated(1), isolated(3));
    expect(listed('browser')).toEqual([...before, 'browser:b4']);
    setOpen(false);
    await settle();
    setOpen(true);
    await settle();
    expect(listed('browser')).toEqual(['browser:b10', 'browser:b1', 'browser:b2', 'browser:b3', 'browser:b4']);
  });

  it('tells tabs and browsers apart, and says what to do without any', async () => {
    await mount();
    await show(tab(), isolated(1));
    await showKind('browser');
    expect(listed('tab')).toEqual(['browser:tab_1']);
    expect(row('browser:tab_1')!.textContent).toContain('Cart, shop.example');
    // The user stops sharing a tab in Chrome.
    expect(row('browser:tab_1')!.querySelector('void-dropdown-menu')).toBeNull();
    expect(listed('browser')).toEqual(['browser:b1']);
    await show();
    expect([...document.querySelectorAll('[data-device-none]')].map((e) => e.textContent)).toEqual([
      'No shared tabs. Share a tab from the WorkFort Browser Co-Pilot extension in Chrome.', 'No browsers. Choose New browser to open one.',
    ]);
  });

  it('opens the window for a new browser, and only where the app has one', async () => {
    await mount();
    await showKind('browser');
    desktop.openNewBrowser.mockRejectedValueOnce(new Error('no grants'));
    await press('New browser');
    expect(desktop.openNewBrowser).toHaveBeenCalledExactlyOnceWith();
    expect(said('Something went wrong.')).toBe(true);
    dispose?.();
    document.body.innerHTML = '';
    desktop.hasBrowsers = false;
    await mount();
    await showKind('browser');
    expect(button('New browser')).toBeUndefined();
  });

  it('shows what the app says after a switch failed', async () => {
    desktop.status = base({ devices: [pixel()] });
    desktop.setDeviceKindEnabled.mockRejectedValue(new Error('disk full'));
    await mount();
    await flip(false);
    expect(toggle()!.checked).toBe(true);
    expect(said('Could not change the device bridge')).toBe(true);
    // It is off, but that couldn't be saved.
    desktop.setDeviceSharingEnabled.mockImplementation(async () => {
      desktop.status = base({ devices: [pixel(off)] });
      throw new Error('disk full');
    });
    await flip(false, 'Share Pixel 5 with the Fort');
    expect(toggle('Share Pixel 5 with the Fort')!.checked).toBe(false);
  });

  it('disconnects, and says why when it can’t', async () => {
    await mount();
    await show(used());
    expect(button('Disconnect Pixel 5')!.matches('void-button[variant="outline"][color="error"]')).toBe(true);
    await press('Disconnect Pixel 5');
    expect(desktop.takeBackDevice).toHaveBeenCalledExactlyOnceWith('rdev_1');
    desktop.takeBackDevice.mockRejectedValue('Could not reach the Fort.');
    await press('Disconnect Pixel 5');
    expect(said('Could not disconnect Pixel 5. Could not reach the Fort.')).toBe(true);
    desktop.requests.forEach((h) => h({ action: 'failed', message: 'From the tray.' }));
    expect(said('From the tray.')).toBe(true);
  });

  it('opens who can use a device, and closes that with the share', async () => {
    await mount();
    await show(pixel());
    await press('Edit who can use Pixel 5');
    expect(dialog()!.querySelector('void-dialog-title')!.textContent).toBe('Who can use Pixel 5');
    await show(pixel(off));
    expect(dialog()).toBeNull();
    await show(pixel());
    expect(dialog()).toBeNull();
  });

  it('opens who can use a tab that Chrome asks for once the fort knows it, and only once', async () => {
    await mount();
    setRequest({ device: 'browser:tab_1' });
    await settle();
    await show(tab({ device_id: null }));
    expect(listed('tab')).toEqual(['browser:tab_1']);
    expect(dialog()).toBeNull();
    expect(asked).toEqual([]);
    await show(tab());
    expect(dialog()!.querySelector('void-dialog-title')!.textContent).toBe('Who can use Cart, shop.example');
    dialog()!.dispatchEvent(new CustomEvent('void-close'));
    await settle();
    await show(tab({ page_title: 'Paid' }));
    expect(dialog()).toBeNull();
    setRequest({ device: 'browser:tab_1' });
    await settle();
    expect(dialog()).not.toBeNull();
  });

  /** The fort answers only for the devices that `works` names. */
  const failExcept = (works: (url: string) => boolean) => {
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => (works(String(url)) ? answer(url, init) : new Response('{}', { status: 502 })));
    return () => vi.mocked(fetch).mockImplementation(answer);
  };
  const failure = () => document.querySelector('[data-list-failed]');

  it('says in its row that the list of one of several devices can’t be loaded, and tries again', async () => {
    const repair = failExcept((url) => url.includes('/B/'));
    await mount();
    await show(pixel(), pixel({ local_id: 'usb:B', serial: 'B', label: 'Pixel 8' }));
    expect([part('usb:A', 'who'), part('usb:B', 'who')]).toEqual(['Could not load the list.', 'Only you']);
    expect(failure()).toBeNull();
    expect(button('Edit who can use Pixel 5')).toBeUndefined();
    repair();
    await press('Try again: Pixel 5');
    expect(part('usb:A', 'who')).toBe('Only you');
    expect(button('Edit who can use Pixel 5')).toBeDefined();
  });

  it.each([
    ['adb', 'phones', [pixel(), pixel({ local_id: 'usb:B', serial: 'B' })]],
    ['serial', 'serial ports', [serial(), serial({ local_id: 'serial:Y', serial: 'Y' })]],
    ['tab', 'tabs', [tab(), tab({ local_id: 'browser:tab_2', serial: 'tab_2', device_id: 'rdev_t2' })]],
    ['browser', 'browsers', [isolated(1), isolated(2)]],
  ] as const)('says once that no list can be loaded (%s), and tries all again', async (list, many, devices) => {
    const repair = failExcept(() => false);
    await mount();
    // One that is off doesn't count, and is never asked about.
    await show(...devices, { ...devices[0], ...off, local_id: 'off', serial: 'OFF' });
    await showKind(list === 'tab' ? 'browser' : list);
    if (list === 'browser') await showList('browser');
    expect(document.querySelectorAll('[data-list-failed]')).toHaveLength(1);
    expect(failure()!.querySelector('void-banner')!.textContent).toBe(`Could not load who can use these ${many}.`);
    expect(buttons().filter((b) => /^(Edit|Try again)/.test(b))).toEqual(['Try again']);
    expect(devices.map((d) => part(d.local_id, 'who'))).toEqual([undefined, undefined]);
    repair();
    asked = [];
    await press('Try again');
    expect(asked).toHaveLength(2);
    expect(failure()).toBeNull();
    expect(devices.map((d) => part(d.local_id, 'who'))).toEqual(['Only you', 'Only you']);
  });

  it('says it once above a narrow list too, and on the page of a device for that one', async () => {
    narrow.is = true;
    const repair = failExcept(() => false);
    desktop.status = base({ devices: [pixel(), pixel({ local_id: 'usb:B', serial: 'B', label: 'Pixel 8' })] });
    await mount();
    await showKind('adb');
    expect(failure()!.querySelector('void-banner')!.textContent).toBe('Could not load who can use these phones.');
    row('usb:A')!.querySelector('button')!.click();
    await settle();
    expect(failure()).toBeNull();
    expect(document.querySelector('[data-device-who]')!.textContent).toContain('Could not load the list.');
    repair();
    await press('Try again: Pixel 5');
    expect(document.querySelector('[data-device-who]')!.textContent).toBe('Who can use itOnly you');
    page!.back();
    await settle();
    // Not for only some of them.
    expect(failure()).toBeNull();
  });

  it.each([
    [true, 'Another program is using this phone. Close it to share the phone.', 'Used by another program'],
    [false, 'Can’t open the phone: permission denied', 'Not available'],
  ])('says in few words in a narrow list why a phone can’t be used (busy: %s), and all of it on its page', async (busy, last_error, few) => {
    narrow.is = true;
    desktop.status = base({ devices: [pixel({ busy, last_error })] });
    await mount();
    await showKind('adb');
    expect(row('usb:A')!.querySelector('void-row-text')!.textContent).toBe(`Pixel 5${few}`);
    row('usb:A')!.querySelector('button')!.click();
    await settle();
    expect(document.querySelector('[data-device-error]')!.textContent).toBe(last_error);
  });

  it('removes a browser after a warning, which closes when the browser ends by itself', async () => {
    const warning = () => document.querySelector('[data-dialog="remove-browser"]') as HTMLElement & { open: boolean };
    const pick = async (n: number) => {
      row(`browser:b${n}`)!.querySelector('[data-action="remove"]')!.dispatchEvent(new CustomEvent('void-select', { bubbles: true }));
      await settle();
    };
    await mount();
    await showKind('browser');
    await show(isolated(1), isolated(2));
    await pick(2);
    expect(warning().querySelector('void-dialog-title')!.textContent).toBe('Remove Browser 2?');
    expect(warning().querySelector('void-dialog-description')!.textContent!.replace(/\s+/g, ' ').trim())
      .toBe("This browser can open s2.example. It closes right away, and agents can't use it anymore.");
    await press('Cancel');
    expect([warning().open, desktop.removeBrowser.mock.calls]).toEqual([false, []]);
    desktop.removeBrowser.mockRejectedValueOnce('The disk is full.');
    await pick(2);
    await press('Remove');
    expect(desktop.removeBrowser).toHaveBeenCalledExactlyOnceWith('browser:b2');
    expect(said('Could not remove Browser 2. The disk is full.')).toBe(true);
    await pick(1);
    expect(warning().open).toBe(true);
    await show(isolated(2));
    expect(warning().open).toBe(false);
  });

  it('shares a phone with local containers without a fort, and stops', async () => {
    const local = (d: DeviceBridgeDevice) => status({ connection: 'no_nexus', local_listen: '172.17.0.1:15555', devices: [d] });
    await mount();
    // The fort has it: who may use it is said there.
    await local(pixel());
    expect(button('Share locally: Pixel 5')).toBeUndefined();
    await local(pixel({ device_id: null }));
    expect(button('Share locally: Pixel 5')!.matches('void-button[variant="outline"]:not([color="error"])')).toBe(true);
    await press('Share locally: Pixel 5');
    expect(desktop.shareDeviceLocally).toHaveBeenCalledWith('usb:A');
    await local(pixel({ device_id: null, lease: { lease_id: 'local-1', lessee: 'local containers', local: true, until_revoked: true } }));
    expect(part('usb:A', 'state')).toBe('In use by local containers');
    expect(button('Stop local share: Pixel 5')!.matches('void-button[variant="outline"][color="error"]')).toBe(true);
    await press('Stop local share: Pixel 5');
    expect(desktop.takeBackLocalDevice).toHaveBeenCalledWith('usb:A');
    expect(desktop.takeBackDevice).not.toHaveBeenCalled();
    await local(pixel(off));
    expect(buttons()).toEqual([]);
    await local(serial({ device_id: null }));
    await showKind('serial');
    expect(buttons()).toEqual(['Edit who can use CP2102 (ttyUSB0)']);
  });

  it('offers only local containers while the phones are shared with another fort, and asks this one nothing', async () => {
    const elsewhere = (d: DeviceBridgeDevice, local_listen: string | null) => status({ fort: 'another', fort_name: 'Another', local_listen, devices: [d] });
    shown.fort = 'home';
    desktop.status = base({ fort: 'another', fort_name: 'Another' });
    await mount();
    await elsewhere(used(), '127.0.0.1:15555');
    expect(document.querySelector('[data-sharing-elsewhere]')!.textContent).toContain('Phones are shared with Another');
    expect(buttons()).toEqual([]);
    await elsewhere(pixel(), '127.0.0.1:15555');
    expect(buttons()).toEqual(['Share locally: Pixel 5']);
    expect(part('usb:A', 'who')).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('has a page for the kinds, one for a kind and one for a device in a narrow window', async () => {
    narrow.is = true;
    desktop.status = base({ serial_enabled: false, devices: [used(), pixel({ ...off, local_id: 'usb:B', serial: 'B', label: 'Pixel 8' }), isolated(1, off)] });
    await mount();
    const card = (kind: string) => document.querySelector(`[data-sharing-kind="${kind}"]`)!.textContent!.trim();
    expect(['adb', 'serial', 'browser'].map(card)).toEqual(['Phones1 in use2', 'Serial portsOff', 'Browsers and tabsNot shared1']);
    expect([page, asked]).toEqual([null, []]);
    const go = async (id: string) => { row(id)!.querySelector('button')!.click(); await settle(); };
    await showKind('adb');
    expect(page!.title).toBe('Phones');
    await go('usb:B');
    expect(page!.title).toBe('Pixel 8');
    // Only the switch.
    expect(document.querySelectorAll('.sharing void-row')).toHaveLength(1);
    // For the list, and not about the one that is off.
    expect(asked).toEqual(['A']);
    page!.back();
    await settle();
    await go('usb:A');
    expect(asked).toEqual(['A']);
    expect(document.querySelector('[data-device-who]')!.textContent).toBe('Who can use itOnly you');
    expect(document.querySelector('[data-device-use]')!.textContent).toBe('In usescope-devDisconnect');
    page!.back();
    await settle();
    page!.back();
    await settle();
    expect(page).toBeNull();
    await showKind('browser');
    await go('browser:b1');
    expect(page!.remove).toBeTypeOf('function');
  });

  describe('of shells', () => {
    const SHELLS = 'Share shells with the Fort';
    const sh = (dialect: string, over: Partial<DeviceBridgeDevice> = {}) =>
      pixel({ local_id: `shell:${dialect}`, kind: 'shell', serial: dialect, label: dialect, device_id: `rdev_${dialect}`, ...over });
    const state = (over: Partial<ShellState> = {}): ShellState => ({
      account: 'separate', default: 'separate', allowed: ['separate', 'own'], separate: 'ready', approver: 'yes', install_command: 'set it up', windows: false, ...over,
    });
    const shellsOn = (shells: Partial<ShellState> = {}, ...devices: DeviceBridgeDevice[]) =>
      base({ shells_enabled: true, shells: state(shells), devices: devices.length ? devices : [sh('posix')] });
    const note = () => document.querySelector('[data-shell-note]')?.getAttribute('data-shell-note');

    it('are absent where the app has none, and alone where it has nothing else', async () => {
      await mount();
      expect(document.querySelector('[data-sharing-kind="shell"]')).toBeNull();
      await status({ shells: state(), shells_only: true });
      expect([...document.querySelectorAll('[data-sharing-kind]')].map((k) => k.getAttribute('data-sharing-kind'))).toEqual(['shell']);
      expect(toggle(SHELLS)!.checked).toBe(false);
    });

    it('go on in the window of the app only, and off here', async () => {
      desktop.status = base({ shells_enabled: false, shells: state(), devices: [sh('posix')] });
      await mount();
      await showKind('shell');
      expect(document.querySelector('.sharing__main')!.textContent).toBe('Share shells with the FortAgents can run commands on this computer.');
      await flip(true, SHELLS);
      expect(desktop.openShellAccount).toHaveBeenCalledOnce();
      // The user hasn't saved yet.
      expect(toggle(SHELLS)!.checked).toBe(false);
      expect(desktop.setDeviceKindEnabled).not.toHaveBeenCalled();
      await status({ shells_enabled: true, shells: state(), devices: [sh('posix', off)] });
      expect(toggle(SHELLS)!.checked).toBe(true);

      const ONE = 'Share posix with the Fort';
      await flip(true, ONE);
      expect(desktop.openShellAccess).toHaveBeenCalledExactlyOnceWith('shell:posix');
      expect(toggle(ONE)!.checked).toBe(false);
      expect(desktop.setDeviceSharingEnabled).not.toHaveBeenCalled();

      await status(shellsOn());
      await flip(false, ONE);
      expect(desktop.setDeviceSharingEnabled).toHaveBeenCalledExactlyOnceWith('shell:posix', false);
      await flip(false, SHELLS);
      expect(desktop.setDeviceKindEnabled).toHaveBeenCalledExactlyOnceWith('shell', false);
      expect(desktop.openShellAccount).toHaveBeenCalledOnce();
    });

    it('stay off when the window does not open, and say why', async () => {
      desktop.status = base({ shells_enabled: false, shells: state(), devices: [sh('posix')] });
      desktop.openShellAccount.mockRejectedValue('Sign in to a Fort to share shells.');
      await mount();
      await showKind('shell');
      await flip(true, SHELLS);
      expect(toggle(SHELLS)!.checked).toBe(false);
      expect(said('Sign in to a Fort to share shells.')).toBe(true);
    });

    it('open the window to edit the account or who can use one, and when something else asks for that', async () => {
      desktop.status = shellsOn();
      await mount();
      await showKind('shell');
      await press('Change…');
      expect(desktop.openShellAccount).toHaveBeenCalledOnce();
      await press('Edit who can use posix');
      expect(desktop.openShellAccess).toHaveBeenCalledExactlyOnceWith('shell:posix');
      setRequest({ device: 'shell:posix' });
      await settle();
      expect(desktop.openShellAccess).toHaveBeenCalledTimes(2);
      expect(dialog()).toBeNull();
    });

    it('show only those who the user allowed in the window, and ask again once that has changed', async () => {
      const agent = (id: string) => ({ kind: 'agent', id });
      grants.posix = [agent('intruder'), agent('scope-dev'), agent('web-dev')];
      desktop.status = shellsOn({}, sh('posix', { recipients: [agent('scope-dev'), agent('gone')] }));
      await mount();
      await showKind('shell');
      expect(part('shell:posix', 'who')).toBe('scope-dev');
      await status(shellsOn({}, sh('posix', { recipients: [agent('scope-dev'), agent('web-dev')] })));
      expect(asked).toEqual(['posix', 'posix']);
      expect(part('shell:posix', 'who')).toBe('scope-dev, +1');
      await status(shellsOn({}, sh('posix')));
      expect(part('shell:posix', 'who')).toBe('Only you');
    });

    it('say that the separate account does not answer, and check it again', async () => {
      desktop.status = shellsOn({ separate: 'not_answering', allowed: ['own'] });
      await mount();
      await showKind('shell');
      expect(note()).toBe('no-answer');
      desktop.status = shellsOn();
      await press('Check again');
      expect(desktop.checkShellAccount).toHaveBeenCalledOnce();
      expect(note()).toBeUndefined();
    });

    it('show their state, and what the user can do', async () => {
      desktop.status = shellsOn(
        {}, sh('powershell', { lease: { lease_id: 'l', lessee: 'scope-dev' } }), sh('wsl:A'), sh('wsl:B', { ...off }), sh('wsl:C', { problem: 'no_start' }),
        sh('wsl:D', { problem: 'not_with_account', device_id: null }), sh('wsl:E', { last_error: 'exec: some detail' }),
      );
      await mount();
      await showKind('shell');
      expect(['powershell', 'wsl:A', 'wsl:B', 'wsl:D'].map((d) => part(`shell:${d}`, 'state'))).toEqual([
        'In use by scope-dev', 'Ready · WSL', 'Not shared · WSL', 'Not available with the separate account',
      ]);
      expect(['wsl:C', 'wsl:E'].map((d) => part(`shell:${d}`, 'error'))).toEqual(['Could not start', 'Not available']);
      expect(document.querySelector('[data-device-list="shell"] void-input')!.getAttribute('placeholder')).toBe('Search 6 shells');
      const disconnect = button('Disconnect powershell')!;
      expect([disconnect.getAttribute('color'), disconnect.getAttribute('variant')]).toEqual(['error', 'outline']);
      await status(shellsOn());
      expect(document.querySelector('[data-device-list="shell"] void-input')).toBeNull();
    });

    it('have a row for the account in a narrow window', async () => {
      narrow.is = true;
      desktop.status = shellsOn({ account: 'own' });
      await mount();
      await showKind('shell');
      const account = () => document.querySelector('[data-shell-account]')!;
      expect([account().textContent, note()]).toEqual(['Account for agentsYour account', 'approver']);
      account().querySelector('button')!.click();
      await settle();
      expect(desktop.openShellAccount).toHaveBeenCalledOnce();
      expect(page!.title).toBe('Shells');
      await status(shellsOn());
      expect(account().textContent).toBe('Account for agentsSeparate account');
    });
  });
});

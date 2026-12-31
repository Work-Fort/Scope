import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import { crowdedLines, plainWordButtons, variantOf } from '../lib/settings-rules.fixture';
import type { DeviceBridgeDevice, DeviceBridgeRequest, DeviceBridgeStatus } from '../lib/mobile';

const desktop = vi.hoisted(() => ({
  isDesktop: true,
  hasBridge: true,
  hasBrowsers: false,
  openNewBrowser: vi.fn(),
  status: null as DeviceBridgeStatus | null,
  getDeviceBridgeStatus: vi.fn(),
  setDeviceKindEnabled: vi.fn(),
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
  hostHas: (command: string) => (command === 'new_browser_open' ? desktop.hasBrowsers : desktop.hasBridge),
  openNewBrowser: desktop.openNewBrowser,
  getDeviceBridgeStatus: desktop.getDeviceBridgeStatus,
  setDeviceKindEnabled: desktop.setDeviceKindEnabled,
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

const lending = vi.hoisted(() => ({ loadAgents: vi.fn() }));
vi.mock('../lib/lending', async (importOriginal) => ({ ...(await importOriginal<typeof import('../lib/lending')>()), ...lending }));

const { default: DeviceBridgeSettings, deviceBridgeCaption } = await import('./device-bridge-settings');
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
  connection: 'connected',
  error: null,
  devices: [],
  local_listen: null,
  ...over,
});

describe('deviceBridgeCaption', () => {
  it('explains the state', () => {
    expect(deviceBridgeCaption(base({ phones_enabled: false }))).toBe('Off. USB phones stay on this computer only.');
    expect(deviceBridgeCaption(base({ phones_enabled: false }), 'serial')).toBe("Agents can use them in the Fort's VMs and jobs.");
    expect(deviceBridgeCaption(base({ serial_enabled: false }), 'serial')).toBe('Off. Serial ports stay on this computer only.');
    expect(deviceBridgeCaption(base({ connection: 'no_nexus', local_listen: '172.17.0.1:15555' }), 'serial')).toBe(
      'This Fort has no Nexus, so serial ports cannot be shared with VMs.',
    );
    expect(deviceBridgeCaption(base())).toBe("Agents can use them in the Fort's VMs and jobs.");
    expect(deviceBridgeCaption(base({ connection: 'offline', error: 'HTTP 502' }))).toMatch(/HTTP 502/);
    expect(deviceBridgeCaption(base({ connection: 'no_nexus', local_listen: '172.17.0.1:15555' }))).toMatch(
      /adb connect 172\.17\.0\.1:15555/,
    );
  });
});

describe('DeviceBridgeSettings', () => {
  let dispose: (() => void) | undefined;
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    flush();
  };
  const mount = async () => {
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <DeviceBridgeSettings />, root);
    await settle();
  };
  const PHONES = 'Share USB phones with the Fort';
  const PORTS = 'Share serial ports with the Fort';
  const toggle = (name = PHONES) => document.querySelector(`void-switch[aria-label="${name}"]`) as Switch | null;
  const use = () => document.querySelector('[data-device-bridge-device="usb:A"] [data-device-bridge-use]')!.textContent;
  const show = async (...devices: DeviceBridgeDevice[]) => {
    desktop.listeners.forEach((l) => l(base({ devices })));
    await settle();
  };
  const button = (name: string | RegExp) =>
    [...document.querySelectorAll('void-button')].find((b) => {
      const label = b.getAttribute('aria-label') ?? b.textContent!.trim();
      return typeof name === 'string' ? label === name : name.test(label);
    }) as (HTMLElement & { disabled: boolean }) | undefined;
  const press = async (name: string | RegExp) => {
    button(name)!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await settle();
  };
  const dialog = () => document.querySelector('.device-dialog');
  const flip = async (checked: boolean, name = PHONES) => {
    toggle(name)!.dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { checked } }));
    await settle();
  };

  beforeEach(() => {
    shown.fort = '';
    desktop.isDesktop = true;
    desktop.hasBridge = true;
    desktop.hasBrowsers = false;
    desktop.openNewBrowser.mockReset().mockResolvedValue(undefined);
    desktop.listeners = [];
    desktop.requests = [];
    desktop.takeBackDevice.mockReset().mockResolvedValue(undefined);
    desktop.takeBackLocalDevice.mockReset().mockResolvedValue(undefined);
    desktop.shareDeviceLocally.mockReset().mockResolvedValue(undefined);
    lending.loadAgents.mockReset().mockResolvedValue([]);
    desktop.status = base({ devices: [pixel({ lease: { lease_id: 'l', lessee: 'scope-dev' } })] });
    desktop.getDeviceBridgeStatus.mockReset().mockImplementation(async () => desktop.status);
    // As the app: a switch changes only what it is for.
    desktop.setDeviceKindEnabled.mockReset().mockImplementation(async (kind: string, on: boolean) => {
      desktop.status = { ...desktop.status!, [kind === 'adb' ? 'phones_enabled' : 'serial_enabled']: on };
      return desktop.status;
    });
    desktop.setDeviceSharingEnabled.mockReset().mockImplementation(async (id: string, on: boolean) => {
      const devices = desktop.status!.devices.map((d) => (d.local_id === id ? { ...d, enabled: on, lease: null, device_id: on ? d.device_id : null } : d));
      desktop.status = { ...desktop.status!, devices };
      return desktop.status;
    });
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
  });

  it('is absent in an app without the bridge, and asks it nothing', async () => {
    desktop.hasBridge = false;
    await mount();
    expect(document.body.textContent).toBe('');
    expect(toggle()).toBeNull();
    for (const command of [desktop.getDeviceBridgeStatus, desktop.setDeviceKindEnabled, desktop.setDeviceSharingEnabled]) {
      expect(command).not.toHaveBeenCalled();
    }
    expect([...desktop.listeners, ...desktop.requests]).toEqual([]);
  });

  it('is absent outside the desktop app', async () => {
    desktop.isDesktop = false;
    await mount();
    expect(toggle()).toBeNull();
    expect(desktop.getDeviceBridgeStatus).not.toHaveBeenCalled();
  });

  it('lists attached devices with their lessee', async () => {
    await mount();
    expect(toggle()!.checked).toBe(true);
    expect(use()).toBe('In use by scope-dev');
  });

  it('follows status events', async () => {
    await mount();
    desktop.listeners.forEach((l) => l(base({ devices: [pixel()] })));
    await settle();
    expect(use()).toBe('Ready');
  });

  it("shows a device's last error under it until it is cleared", async () => {
    const message = "Can't open the phone: permission denied (Android udev rules missing?)";
    const error = () => document.querySelector('[data-device-bridge-error="usb:A"]');
    await mount();
    expect(error()).toBeNull();
    desktop.listeners.forEach((l) => l(base({ devices: [pixel({ last_error: message })] })));
    await settle();
    expect(error()!.textContent).toBe(message);
    expect(use()).toBe('Ready');
    desktop.listeners.forEach((l) => l(base({ devices: [pixel()] })));
    await settle();
    expect(error()).toBeNull();
  });

  it('turns all phones off at once', async () => {
    await mount();
    await flip(false);
    expect(desktop.setDeviceKindEnabled).toHaveBeenCalledExactlyOnceWith('adb', false);
    expect(toggle()!.checked).toBe(false);
    expect(document.querySelector('[data-device-bridge-caption]')!.textContent).toMatch(/^Off/);
    expect(document.querySelector('[data-device-bridge-device]')).toBeNull();
  });

  it('opens the window for a new browser, and only where the app has one', async () => {
    desktop.hasBrowsers = true;
    await mount();
    await press('New browser');
    expect(desktop.openNewBrowser).toHaveBeenCalledExactlyOnceWith();
    desktop.openNewBrowser.mockRejectedValue(new Error('no grants'));
    await press('New browser');
    expect(toasts().some((t) => t.message === 'Something went wrong.')).toBe(true);
    dispose?.();
    document.body.innerHTML = '';
    desktop.hasBrowsers = false;
    await mount();
    expect(button('New browser')).toBeUndefined();
    expect(use()).toBe('In use by scope-dev');
  });

  it('reverts and reports a failed change', async () => {
    desktop.setDeviceKindEnabled.mockRejectedValue(new Error('disk full'));
    await mount();
    await flip(false);
    expect(toggle()!.checked).toBe(true);
    expect(toasts().some((t) => t.message === 'Could not change the device bridge')).toBe(true);
  });

  const used = () => pixel({ lease: { lease_id: 'l1', lessee: 'scope-dev', lent_by: 'kazw', expires_at: '2099-01-01T00:00:00Z' } });
  const buttons = () => [...document.querySelectorAll('void-button')].map((b) => b.getAttribute('aria-label') ?? b.textContent!.trim());
  const serial = (over: Partial<DeviceBridgeDevice> = {}) =>
    pixel({ local_id: 'serial:X', kind: 'serial', serial: 'X', label: 'CP2102 (ttyUSB0)', device_id: 'rdev_2', ...over });

  it('has no controls to lend or extend, and no loan duration', async () => {
    await mount();
    await show(pixel(), serial(), { ...used(), local_id: 'usb:B', label: 'Pixel 8' });
    expect(buttons()).toEqual([
      'Edit access to Pixel 5', 'Disconnect Pixel 8', 'Edit access to Pixel 8', 'Edit access to CP2102 (ttyUSB0)',
    ]);
    expect(document.querySelector('void-segmented-control')).toBeNull();
    expect(document.body.textContent).not.toMatch(/lend|lent|loan|extend|until|take back/i);
  });

  it('borders Disconnect, Edit access and the buttons of the access dialog', async () => {
    await mount();
    await show(used());
    expect(variantOf(button('Disconnect Pixel 5')!)).toBe('outline');
    expect(variantOf(button('Edit access to Pixel 5')!)).toBe('outline');
    await press('Edit access to Pixel 5');
    expect(plainWordButtons(document)).toEqual([]);
    expect(crowdedLines(document)).toEqual([]);
  });

  it('opens who can use a device from its one action', async () => {
    await mount();
    await show(pixel());
    expect(buttons()).toEqual(['Edit access to Pixel 5']);
    expect(button('Edit access to Pixel 5')!.textContent!.trim()).toBe('Edit access…');
    await press('Edit access to Pixel 5');
    expect(dialog()!.querySelector('void-dialog-title')!.textContent).toBe('Who can use Pixel 5');
  });

  it('says who is using a phone without an end, disconnects them, and says why when it can’t', async () => {
    await mount();
    await show(used());
    expect(use()).toBe('In use by scope-dev');
    expect(button('Disconnect Pixel 5')!.textContent!.trim()).toBe('Disconnect');
    await press('Disconnect Pixel 5');
    expect(desktop.takeBackDevice).toHaveBeenCalledWith('rdev_1');
    desktop.takeBackDevice.mockRejectedValue('Could not reach the Fort.');
    await press('Disconnect Pixel 5');
    expect(toasts().some((t) => t.message === 'Could not disconnect Pixel 5. Could not reach the Fort.')).toBe(true);
  });

  it('shows what failed in the tray menu', async () => {
    await mount();
    desktop.requests.forEach((h) => h({ action: 'failed', message: 'Could not disconnect Pixel 5. No.' }));
    expect(toasts().some((t) => t.message === 'Could not disconnect Pixel 5. No.')).toBe(true);
  });

  it('can say who may use a phone that is not shared', async () => {
    await mount();
    await show(pixel({ device_id: null }));
    expect(use()).toBe('Not shared');
    expect(buttons()).toEqual(['Edit access to Pixel 5']);
  });

  const rowOf = (id: string) => document.querySelector(`[data-device-bridge-device="${id}"]`);
  const listed = () => [...document.querySelectorAll('[data-device-bridge-device]')].map((d) => d.getAttribute('data-device-bridge-device'));
  const browser = () => pixel({ local_id: 'browser:bgr_1', kind: 'browser', serial: 'bgr_1', label: 'Isolated browser 1', device_id: 'rdev_3' });

  it('has a switch for phones and one for serial ports, which leave the others alone', async () => {
    desktop.status = base({ devices: [pixel({ enabled: false, device_id: null }), pixel({ local_id: 'usb:B', label: 'Pixel 8' }), serial(), browser()] });
    await mount();
    expect(listed()).toEqual(['usb:A', 'usb:B', 'serial:X', 'browser:bgr_1']);
    await flip(false, PORTS);
    expect(desktop.setDeviceKindEnabled).toHaveBeenLastCalledWith('serial', false);
    expect(listed()).toEqual(['usb:A', 'usb:B', 'browser:bgr_1']);
    expect(document.querySelector('[data-group="serial-ports"] [data-device-bridge-caption]')!.textContent).toBe('Off. Serial ports stay on this computer only.');
    await flip(false);
    expect(listed()).toEqual(['browser:bgr_1']);
    expect([toggle()!.checked, toggle(PORTS)!.checked]).toEqual([false, false]);
    // On again, each phone has the switch it had.
    await flip(true);
    expect(listed()).toEqual(['usb:A', 'usb:B', 'browser:bgr_1']);
    expect(toggle('Share Pixel 5 with the Fort')!.checked).toBe(false);
    expect(toggle('Share Pixel 8 with the Fort')!.checked).toBe(true);
  });

  it('turns one device off and keeps who may use it in view', async () => {
    desktop.status = base({ devices: [used(), serial(), browser()] });
    await mount();
    const last = () => rowOf('usb:A')!.lastElementChild!;
    expect(last().localName).toBe('void-switch');
    expect(last().previousElementSibling!.textContent!.trim()).toBe('Disconnect');
    await flip(false, 'Share Pixel 5 with the Fort');
    expect(desktop.setDeviceSharingEnabled).toHaveBeenCalledExactlyOnceWith('usb:A', false);
    expect(use()).toBe('Not shared');
    expect(last().localName).toBe('void-switch');
    expect(button('Disconnect Pixel 5')).toBeUndefined();
    expect(button('Edit access to Pixel 5')!.disabled).toBeFalsy();
    await flip(false, 'Share CP2102 (ttyUSB0) with the Fort');
    expect(rowOf('serial:X')!.querySelector('[data-device-bridge-use]')!.textContent).toBe('Not shared');
    await flip(true, 'Share Pixel 5 with the Fort');
    expect(toggle('Share Pixel 5 with the Fort')!.checked).toBe(true);
  });

  it('turns one browser off and on, with phones and serial ports off', async () => {
    const other = { ...browser(), local_id: 'browser:bgr_2', label: 'Isolated browser 2' };
    desktop.status = base({ enabled: false, phones_enabled: false, serial_enabled: false, devices: [{ ...browser(), lease: used().lease }, other] });
    await mount();
    const last = () => rowOf('browser:bgr_1')!.lastElementChild!;
    const caption = (id: string) => rowOf(id)!.querySelector('[data-device-bridge-use]')!.textContent;
    expect(last().localName).toBe('void-switch');
    expect(last().getAttribute('size')).toBe('sm');
    expect(last().previousElementSibling!.textContent!.trim()).toBe('Disconnect');
    await flip(false, 'Share Isolated browser 1 with the Fort');
    expect(desktop.setDeviceSharingEnabled).toHaveBeenCalledExactlyOnceWith('browser:bgr_1', false);
    expect([caption('browser:bgr_1'), caption('browser:bgr_2')]).toEqual(['Not shared', 'Ready']);
    expect(button('Disconnect Isolated browser 1')).toBeUndefined();
    expect(button('Edit access to Isolated browser 1')!.disabled).toBeFalsy();
    await flip(true, 'Share Isolated browser 1 with the Fort');
    expect(toggle('Share Isolated browser 1 with the Fort')!.checked).toBe(true);
    expect([toggle()!.checked, toggle(PORTS)!.checked]).toEqual([false, false]);
  });

  it('shows what the app says after a switch failed', async () => {
    desktop.status = base({ devices: [pixel()] });
    await mount();
    // It is off, but that couldn't be saved.
    desktop.setDeviceSharingEnabled.mockImplementation(async () => {
      desktop.status = base({ devices: [pixel({ enabled: false, device_id: null })] });
      throw new Error('disk full');
    });
    await flip(false, 'Share Pixel 5 with the Fort');
    expect(toggle('Share Pixel 5 with the Fort')!.checked).toBe(false);
  });

  it('lists serial ports in their own frame, which is there without any', async () => {
    await mount();
    await show(serial(), pixel());
    expect(listed()).toEqual(['usb:A', 'serial:X']);
    expect(document.querySelector('.settings-group__title')).toBeNull();
    expect(document.querySelector('[data-device-bridge-session]')).toBeNull();
    expect(document.querySelector('[data-device-access="serial:X"]')).not.toBeNull();
    await show(pixel());
    expect(toggle(PORTS)!.checked).toBe(true);
  });

  it('lists browsers and the button for a new one under their own heading', async () => {
    const browser = pixel({ local_id: 'browser:bgr_1', kind: 'browser', serial: 'bgr_1', label: 'Isolated browser 1', device_id: 'rdev_3' });
    const order = () =>
      [...document.querySelectorAll('[data-device-bridge-device], .settings-group__title, [data-new-browser]')]
        .map((r) => r.getAttribute('data-device-bridge-device') ?? r.textContent!.trim());
    desktop.hasBrowsers = true;
    await mount();
    await show(browser, serial(), pixel());
    expect(order()).toEqual(['usb:A', 'serial:X', 'Browsers for agents', 'browser:bgr_1', 'New browser']);
    expect(document.querySelector('[data-new-browser] void-button')!.getAttribute('size')).toBe('md');
    await show(serial());
    expect(order()).toEqual(['serial:X', 'Browsers for agents', 'New browser']);
  });

  it('lists the browsers by their number, not by their ID', async () => {
    const numbered = (id: string, n: number) => pixel({ local_id: `browser:${id}`, kind: 'browser', serial: id, label: `Isolated browser ${n}` });
    await mount();
    await show(numbered('bgr_A', 10), numbered('bgr_B', 2), numbered('bgr_C', 1));
    expect([...document.querySelectorAll('[data-group="browsers"] void-switch')].map((s) => s.getAttribute('aria-label'))).toEqual([
      'Share Isolated browser 1 with the Fort', 'Share Isolated browser 2 with the Fort', 'Share Isolated browser 10 with the Fort',
    ]);
  });

  it('gives phones, serial ports and browsers a frame each', async () => {
    const browser = pixel({ local_id: 'browser:bgr_1', kind: 'browser', serial: 'bgr_1', label: 'Isolated browser 1', device_id: 'rdev_3' });
    desktop.hasBrowsers = true;
    await mount();
    await show(browser, serial(), pixel());
    const frames = [...document.querySelectorAll('.settings-group > void-panel[variant="bordered"]')].map((frame) => [
      frame.getAttribute('aria-label'),
      ...[...frame.querySelectorAll('[data-device-bridge-device]')].map((d) => d.getAttribute('data-device-bridge-device')),
    ]);
    expect(frames).toEqual([
      ['Share USB phones with the Fort', 'usb:A'],
      ['Share serial ports with the Fort', 'serial:X'],
      ['Browsers for agents', 'browser:bgr_1'],
    ]);
    expect(document.querySelector('[data-group="browsers"] [data-new-browser] void-button')!.getAttribute('variant')).toBe('outline');
  });

  it('has the browsers’ heading in an app that can’t make one only while there is a browser', async () => {
    const headings = () => [...document.querySelectorAll('.settings-group__title')].map((h) => h.textContent);
    await mount();
    await show(pixel({ local_id: 'browser:tab_1', kind: 'browser', serial: 'tab_1', label: 'Shared browser tab', session_only: true }));
    expect(headings()).toEqual(['Browsers for agents']);
    expect(document.querySelector('[data-new-browser]')).toBeNull();
    await show(pixel());
    expect(headings()).toEqual([]);
  });

  it('gives a browser and a serial port the same standing access as a phone, and nothing else', async () => {
    const browser = (over: Partial<DeviceBridgeDevice> = {}) =>
      pixel({ local_id: 'browser:bgr_1', kind: 'browser', serial: 'bgr_1', label: 'Isolated browser 1', device_id: 'rdev_3', ...over });
    await mount();
    await show(browser(), serial());
    expect(buttons()).toEqual(['Edit access to CP2102 (ttyUSB0)', 'Edit access to Isolated browser 1']);
    await press('Edit access to Isolated browser 1');
    expect(dialog()!.querySelector('void-dialog-title')!.textContent).toBe('Who can use Isolated browser 1');
    expect(dialog()!.textContent).not.toMatch(/phone|lend|loan|extend|duration/i);
    // Local containers reach phones only.
    desktop.listeners.forEach((l) => l(base({ connection: 'no_nexus', local_listen: '172.17.0.1:15555', devices: [browser({ device_id: null })] })));
    await settle();
    expect(button(/^Share/)).toBeUndefined();
  });

  it('keeps nothing for an adapter without an ID of its own', async () => {
    await mount();
    await show(serial({ session_only: true }));
    expect(document.querySelector('[data-device-bridge-session]')!.textContent).toBe('No unique hardware ID. Access lasts for this session only.');
    expect(document.querySelector('[data-device-access="serial:X"]')).toBeNull();
    expect(buttons()).toEqual([]);
  });

  it('shares a phone with local containers without a fort, and stops', async () => {
    const local = async (d: DeviceBridgeDevice) => {
      desktop.listeners.forEach((l) => l(base({ connection: 'no_nexus', local_listen: '172.17.0.1:15555', devices: [d] })));
      await settle();
    };
    await mount();
    await local(serial({ device_id: null }));
    expect(button(/^Share/)).toBeUndefined();
    // The fort has it: who may use it is said there.
    await local(pixel());
    expect(button(/^Share/)).toBeUndefined();
    await local(pixel({ device_id: null }));
    expect(button('Share locally: Pixel 5')!.textContent!.trim()).toBe('Share locally');
    await press('Share locally: Pixel 5');
    expect(desktop.shareDeviceLocally).toHaveBeenCalledWith('usb:A');
    expect(dialog()).toBeNull();
    await local(pixel({ device_id: null, lease: { lease_id: 'local-1', lessee: 'local containers', local: true, until_revoked: true } }));
    expect(use()).toBe('In use by local containers');
    expect(button('Share locally: Pixel 5')).toBeUndefined();
    expect(button('Stop local share: Pixel 5')!.textContent!.trim()).toBe('Stop local share');
    await press('Stop local share: Pixel 5');
    expect(desktop.takeBackLocalDevice).toHaveBeenCalledWith('usb:A');
    expect(desktop.takeBackDevice).not.toHaveBeenCalled();
    await local(pixel({ device_id: null, enabled: false }));
    expect(buttons()).toEqual(['Edit access to Pixel 5']);
  });

  it('offers only local containers while the phone is shared with another fort', async () => {
    const elsewhere = async (d: DeviceBridgeDevice, local_listen: string | null) => {
      desktop.listeners.forEach((l) => l(base({ fort: 'another', fort_name: 'Another', local_listen, devices: [d] })));
      await settle();
    };
    shown.fort = 'home';
    await mount();
    await elsewhere(pixel(), null);
    expect(document.querySelector('[data-device-bridge-elsewhere]')!.textContent).toContain(
      'Open that Fort to change who can use them. To share them with this Fort instead, turn sharing off and on again.',
    );
    expect(buttons()).toEqual([]);
    await elsewhere(used(), '127.0.0.1:15555');
    expect(buttons()).toEqual([]);
    await elsewhere(pixel(), '127.0.0.1:15555');
    expect(buttons()).toEqual(['Share locally: Pixel 5']);
  });
});

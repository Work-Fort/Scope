import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import type { DeviceBridgeDevice, DeviceBridgeRequest, DeviceBridgeStatus } from '../lib/mobile';

const desktop = vi.hoisted(() => ({
  isDesktop: true,
  hasBridge: true,
  status: null as DeviceBridgeStatus | null,
  getDeviceBridgeStatus: vi.fn(),
  setDeviceBridgeEnabled: vi.fn(),
  takeBackDevice: vi.fn(),
  takeBackLocalDevice: vi.fn(),
  lendDeviceLocally: vi.fn(),
  extendDeviceLoan: vi.fn(),
  setTrayLoanMinutes: vi.fn(),
  requests: [] as Array<(r: DeviceBridgeRequest) => void>,
  listeners: [] as Array<(s: DeviceBridgeStatus) => void>,
}));

vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isDesktopApp: () => desktop.isDesktop,
  hostHas: () => desktop.hasBridge,
  getDeviceBridgeStatus: desktop.getDeviceBridgeStatus,
  setDeviceBridgeEnabled: desktop.setDeviceBridgeEnabled,
  takeBackDevice: desktop.takeBackDevice,
  takeBackLocalDevice: desktop.takeBackLocalDevice,
  lendDeviceLocally: desktop.lendDeviceLocally,
  extendDeviceLoan: desktop.extendDeviceLoan,
  setTrayLoanMinutes: desktop.setTrayLoanMinutes,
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

const lending = vi.hoisted(() => ({ loadAgents: vi.fn(), loadJobs: vi.fn(), mayWake: vi.fn(), lend: vi.fn() }));
vi.mock('../lib/lending', async (importOriginal) => ({ ...(await importOriginal<typeof import('../lib/lending')>()), ...lending }));

const { default: DeviceBridgeSettings, deviceBridgeCaption } = await import('./device-bridge-settings');
const { getPreference, installPreferencesBridge, patchPreference, resetPreferencesForTests } = await import('../lib/preferences');
const { onOpenSettingsRequest } = await import('../stores/settings-request');
const { toasts } = await import('../stores/toasts');

type Switch = HTMLElement & { checked: boolean };

const pixel = (over: Partial<DeviceBridgeDevice> = {}): DeviceBridgeDevice => ({
  local_id: 'usb:A',
  kind: 'adb',
  serial: 'A',
  label: 'Pixel 5',
  device_id: 'rdev_1',
  lease: null,
  streaming: false,
  last_error: null,
  busy: false,
  ...over,
});

const base = (over: Partial<DeviceBridgeStatus> = {}): DeviceBridgeStatus => ({
  enabled: true,
  connection: 'connected',
  error: null,
  devices: [],
  local_listen: null,
  ...over,
});

describe('deviceBridgeCaption', () => {
  it('explains the state', () => {
    expect(deviceBridgeCaption(base({ enabled: false }))).toMatch(/^Off/);
    expect(deviceBridgeCaption(base())).toMatch(/Sharing USB phones/);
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
  const toggle = () => document.querySelector('void-switch') as Switch | null;
  const loan = () => document.querySelector('[data-device-bridge-device="usb:A"] [data-device-bridge-loan]')!.textContent;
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
  const dialog = () => document.querySelector('.lend-dialog');
  const pick = async (id: string) => {
    dialog()!.querySelector('void-radio-group')!.dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { value: id } }));
    await settle();
  };
  const agents = (n: number, over = {}) =>
    Array.from({ length: n }, (_, i) => ({
      id: `a${i}`, kind: 'agent', name: `Agent ${i}`, about: 'Scope', teamId: 't1', vmId: `vm${i}`, asleep: false, ...over,
    }));
  const flip = async (checked: boolean) => {
    toggle()!.dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { checked } }));
    await settle();
  };

  beforeEach(() => {
    localStorage.clear();
    resetPreferencesForTests();
    installPreferencesBridge();
    desktop.setTrayLoanMinutes.mockReset().mockResolvedValue(undefined);
    shown.fort = '';
    desktop.isDesktop = true;
    desktop.hasBridge = true;
    desktop.listeners = [];
    desktop.requests = [];
    desktop.takeBackDevice.mockReset().mockResolvedValue(undefined);
    desktop.extendDeviceLoan.mockReset().mockResolvedValue(undefined);
    desktop.takeBackLocalDevice.mockReset().mockResolvedValue(undefined);
    desktop.lendDeviceLocally.mockReset().mockResolvedValue(undefined);
    lending.loadAgents.mockReset().mockResolvedValue([]);
    lending.loadJobs.mockReset().mockResolvedValue([]);
    lending.mayWake.mockReset().mockResolvedValue(true);
    lending.lend.mockReset().mockResolvedValue(undefined);
    desktop.status = base({ devices: [pixel({ lease: { lease_id: 'l', lessee: 'scope-dev' } })] });
    desktop.getDeviceBridgeStatus.mockReset().mockImplementation(async () => desktop.status);
    desktop.setDeviceBridgeEnabled
      .mockReset()
      .mockImplementation(async (enabled: boolean) => base({ enabled, connection: enabled ? 'connecting' : 'disabled' }));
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
    for (const command of [desktop.getDeviceBridgeStatus, desktop.setTrayLoanMinutes, desktop.setDeviceBridgeEnabled]) {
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
    expect(loan()).toBe('Leased by scope-dev');
  });

  it('follows status events', async () => {
    await mount();
    desktop.listeners.forEach((l) => l(base({ devices: [pixel()] })));
    await settle();
    expect(loan()).toBe('Not lent to anyone');
  });

  it("shows a device's last error under it until it is cleared", async () => {
    const message = "Can't open the phone: permission denied (Android udev rules missing?)";
    const error = () => document.querySelector('[data-device-bridge-error="usb:A"]');
    await mount();
    expect(error()).toBeNull();
    desktop.listeners.forEach((l) => l(base({ devices: [pixel({ last_error: message })] })));
    await settle();
    expect(error()!.textContent).toBe(message);
    expect(loan()).toBe('Not lent to anyone');
    desktop.listeners.forEach((l) => l(base({ devices: [pixel()] })));
    await settle();
    expect(error()).toBeNull();
  });

  it('kill-switch turns the bridge off', async () => {
    await mount();
    await flip(false);
    expect(desktop.setDeviceBridgeEnabled).toHaveBeenCalledWith(false);
    expect(toggle()!.checked).toBe(false);
    expect(document.querySelector('[data-device-bridge-caption]')!.textContent).toMatch(/^Off/);
    expect(document.querySelector('[data-device-bridge-device]')).toBeNull();
  });

  it('reverts and reports a failed change', async () => {
    desktop.setDeviceBridgeEnabled.mockRejectedValue(new Error('disk full'));
    await mount();
    await flip(false);
    expect(toggle()!.checked).toBe(true);
    expect(toasts().some((t) => t.message === 'Could not change the device bridge')).toBe(true);
  });

  it('lends a phone to an agent found by search, for this session unless told otherwise', async () => {
    lending.loadAgents.mockResolvedValue(agents(1200));
    await mount();
    await show(pixel());
    await press('Lend Pixel 5 to…');
    expect(dialog()!.querySelectorAll('void-radio')).toHaveLength(5);
    expect(dialog()!.querySelector('[data-lend-count]')!.textContent).toMatch(/Showing 5 of 1,200 agents/);
    expect(button('Lend')!.disabled).toBe(true);

    dialog()!.querySelector('void-input')!.dispatchEvent(new CustomEvent('void-input', { bubbles: true, detail: { value: 'agent 1199' } }));
    await settle();
    expect([...dialog()!.querySelectorAll('void-radio')].map((r) => r.getAttribute('value'))).toEqual(['a1199']);
    await pick('a1199');
    await press('Lend to Agent 1199');
    expect(lending.lend).toHaveBeenCalledWith('rdev_1', expect.objectContaining({ id: 'a1199' }), { untilRevoked: true }, expect.any(AbortSignal));
    expect(dialog()).toBeNull();
  });

  it('keeps the dialog open with the reason when lending fails', async () => {
    lending.loadAgents.mockResolvedValue(agents(1));
    lending.lend.mockRejectedValue('Nexus refused: no such VM');
    await mount();
    await show(pixel());
    await press('Lend Pixel 5 to…');
    await pick('a0');
    await press('Lend to Agent 0');
    expect(dialog()!.querySelector('[data-lend-error]')!.textContent).toBe('Nexus refused: no such VM');
    expect(button('Lend to Agent 0')!.disabled).toBe(false);
  });

  it('marks a sleeping agent that the user may not wake', async () => {
    lending.loadAgents.mockResolvedValue(agents(2, { asleep: true }));
    lending.mayWake.mockResolvedValue(false);
    await mount();
    await show(pixel());
    await press('Lend Pixel 5 to…');
    await settle();
    expect(lending.mayWake).toHaveBeenCalledTimes(1);
    const radio = dialog()!.querySelector('void-radio') as HTMLElement & { disabled: boolean };
    expect(radio.disabled).toBe(true);
    expect(radio.textContent).toMatch(/Asleep, and you may not wake it/);
    await pick('a0');
    expect(button(/^Lend to Agent/)!.disabled).toBe(true);
  });

  it('offers another try when the agents can’t be loaded', async () => {
    lending.loadAgents.mockRejectedValueOnce(new Error('Could not reach the fort.')).mockResolvedValue(agents(1));
    await mount();
    await show(pixel());
    await press('Lend Pixel 5 to…');
    expect(dialog()!.textContent).toMatch(/Could not load the agents\. Could not reach the fort\./);
    await press('Try again');
    expect(dialog()!.querySelectorAll('void-radio')).toHaveLength(1);
  });

  const lent = () => pixel({ lease: { lease_id: 'l1', lessee: 'scope-dev', lent_by: 'kazw', expires_at: '2099-01-01T00:00:00Z' } });

  it('takes a phone back at once and says why when it can’t', async () => {
    await mount();
    await show(lent());
    expect(button('Lend Pixel 5 to…')).toBeUndefined();
    await press('Take back Pixel 5');
    expect(desktop.takeBackDevice).toHaveBeenCalledWith('rdev_1');
    desktop.takeBackDevice.mockRejectedValue('Could not reach the fort.');
    await press('Take back Pixel 5');
    expect(toasts().some((t) => t.message === 'Could not take back Pixel 5. Could not reach the fort.')).toBe(true);
  });

  it('extends a loan', async () => {
    await mount();
    await show(lent());
    await press('Extend the loan of Pixel 5');
    expect(dialog()!.textContent).toMatch(/scope-dev has it until/);
    await press('Extend');
    expect(desktop.extendDeviceLoan).toHaveBeenCalledWith('rdev_1', 'l1', { untilRevoked: true });
    expect(dialog()).toBeNull();
  });

  const durations = (within: Element) => within.querySelector('void-segmented-control:has([value="1440"])') as HTMLElement & { value: string };
  const setting = () => document.querySelector('[data-device-bridge-duration]');

  it('shows every loan duration, this session when unset, and tells the tray', async () => {
    await mount();
    expect([...durations(setting()!).children].map((o) => o.textContent)).toEqual(['This session', '30 min', '1 hour', '4 hours', '1 day', 'Until I revoke it']);
    expect(durations(setting()!).value).toBe('session');
    expect(desktop.setTrayLoanMinutes.mock.calls).toEqual([[1440]]);
    await flip(false);
    expect(setting()).toBeNull();
  });

  it('keeps the chosen loan duration and starts both dialogs with it', async () => {
    lending.loadAgents.mockResolvedValue(agents(1));
    await mount();
    await show(pixel());
    durations(setting()!).dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { value: '240' } }));
    await settle();
    expect(getPreference('scope')).toEqual({ defaultLoanMinutes: 240 });
    expect(durations(setting()!).value).toBe('240');
    expect(desktop.setTrayLoanMinutes).toHaveBeenLastCalledWith(240);

    await press('Lend Pixel 5 to…');
    expect(durations(dialog()!).value).toBe('240');
    await pick('a0');
    await press('Lend to Agent 0');
    expect(lending.lend).toHaveBeenCalledWith('rdev_1', expect.anything(), { seconds: 14_400 }, expect.any(AbortSignal));

    await show(lent());
    await press('Extend the loan of Pixel 5');
    expect(durations(dialog()!).value).toBe('240');
    expect(durations(dialog()!).children).toHaveLength(7);
    await press('Extend');
    expect(desktop.extendDeviceLoan).toHaveBeenCalledWith('rdev_1', 'l1', { seconds: 14_400 });
  });

  it('follows a loan duration set on another device', async () => {
    await mount();
    await patchPreference('scope', { defaultLoanMinutes: 30 });
    await settle();
    expect(durations(setting()!).value).toBe('30');
    expect(desktop.setTrayLoanMinutes).toHaveBeenLastCalledWith(30);
    // Another preference of the shell isn't the tray's business.
    await patchPreference('scope', { sidebarWidths: { chat: 300 } });
    expect(desktop.setTrayLoanMinutes).toHaveBeenCalledTimes(2);
  });

  it('does what the tray menu asks for', async () => {
    const opened: string[] = [];
    const off = onOpenSettingsRequest((tab) => opened.push(tab));
    await mount();
    await show(pixel());
    desktop.requests.forEach((h) => h({ action: 'lend', local_id: 'usb:A' }));
    await new Promise((r) => setTimeout(r, 0));
    await settle();
    expect(opened).toEqual(['general']);
    expect(dialog()!.textContent).toMatch(/Lend Pixel 5/);
    desktop.requests.forEach((h) => h({ action: 'failed', message: 'Could not take back Pixel 5.' }));
    expect(toasts().some((t) => t.message === 'Could not take back Pixel 5.')).toBe(true);
    off();
  });

  it('can’t lend a phone that is not shared, but can still say who may use it', async () => {
    await mount();
    await show(pixel({ device_id: null }));
    expect(loan()).toBe('Not shared');
    expect([...document.querySelectorAll('void-button')].map((b) => b.getAttribute('aria-label'))).toEqual(['Edit access to Pixel 5']);
  });

  const serial = (over: Partial<DeviceBridgeDevice> = {}) =>
    pixel({ local_id: 'serial:X', kind: 'serial', serial: 'X', label: 'CP2102 (ttyUSB0)', device_id: 'rdev_2', ...over });
  const choose = async (value: string) => {
    durations(dialog()!).dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { value } }));
    await settle();
  };

  it('lists serial ports under their own heading', async () => {
    await mount();
    await show(serial(), pixel());
    const rows = [...document.querySelectorAll('[data-device-bridge-device], [data-device-bridge-serial]')];
    expect(rows.map((r) => r.getAttribute('data-device-bridge-device') ?? r.textContent!.trim())).toEqual(['usb:A', 'Serial ports', 'serial:X']);
    expect(document.querySelector('[data-device-bridge-session]')).toBeNull();
    expect(document.querySelector('[data-device-access="serial:X"]')).not.toBeNull();
    await show(pixel());
    expect(document.querySelector('[data-device-bridge-serial]')).toBeNull();
  });

  it('keeps nothing for an adapter without an ID of its own', async () => {
    await mount();
    await show(serial({ session_only: true }));
    expect(document.querySelector('[data-device-bridge-session]')!.textContent).toBe('No unique hardware ID. Access lasts for this session only.');
    expect(document.querySelector('[data-device-access="serial:X"]')).toBeNull();
    await press('Lend CP2102 (ttyUSB0) to…');
    expect([...durations(dialog()!).children].map((o) => o.textContent)).toEqual(['This session', '30 min', '1 hour', '4 hours', '1 day', 'Custom']);
  });

  it('lends for a custom length without a limit, and not for none', async () => {
    lending.loadAgents.mockResolvedValue(agents(1));
    await mount();
    await show(pixel());
    await press('Lend Pixel 5 to…');
    await pick('a0');
    await choose('custom');
    const amount = async (value: number | null) => {
      dialog()!.querySelector('void-number-input')!.dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { value } }));
      await settle();
    };
    await amount(null);
    expect(button('Lend to Agent 0')!.disabled).toBe(true);
    await amount(400);
    await press('Lend to Agent 0');
    expect(lending.lend).toHaveBeenCalledWith('rdev_1', expect.anything(), { seconds: 400 * 86_400 }, expect.any(AbortSignal));
  });

  it('can’t extend a loan without an end', async () => {
    await mount();
    await show(pixel({ lease: { lease_id: 'l1', lessee: 'scope-dev', lent_by: 'kazw', until_revoked: true } }));
    expect(loan()).toBe('Lent to scope-dev');
    expect(button('Extend the loan of Pixel 5')).toBeUndefined();
    expect(button('Take back Pixel 5')).toBeDefined();
  });

  it('lends a phone to local containers without a fort, and takes it back', async () => {
    const local = async (d: DeviceBridgeDevice) => {
      desktop.listeners.forEach((l) => l(base({ connection: 'no_nexus', local_listen: '172.17.0.1:15555', devices: [d] })));
      await settle();
    };
    await mount();
    await local(serial({ device_id: null }));
    expect(button('Lend CP2102 (ttyUSB0) to…')).toBeUndefined();
    await local(pixel({ device_id: null }));
    await press('Lend Pixel 5 to…');
    expect(lending.loadAgents).not.toHaveBeenCalled();
    await choose('60');
    await press('Lend');
    expect(desktop.lendDeviceLocally).toHaveBeenCalledWith('usb:A', { seconds: 3600 });
    expect(dialog()).toBeNull();
    await local(pixel({ device_id: null, lease: { lease_id: 'local-1', lessee: 'local containers', local: true, until_revoked: true } }));
    expect(loan()).toBe('Lent to local containers');
    await press('Take back Pixel 5');
    expect(desktop.takeBackLocalDevice).toHaveBeenCalledWith('usb:A');
    expect(desktop.takeBackDevice).not.toHaveBeenCalled();
  });

  it('offers only local containers while the phone is shared with another fort', async () => {
    const elsewhere = async (d: DeviceBridgeDevice, local_listen: string | null) => {
      desktop.listeners.forEach((l) => l(base({ fort: 'another', fort_name: 'Another', local_listen, devices: [d] })));
      await settle();
    };
    shown.fort = 'home';
    await mount();
    await elsewhere(pixel(), null);
    expect(document.querySelector('[data-device-bridge-elsewhere]')).not.toBeNull();
    expect(button('Lend Pixel 5 to…')).toBeUndefined();
    await elsewhere(lent(), '127.0.0.1:15555');
    expect(button('Take back Pixel 5')).toBeUndefined();
    await elsewhere(pixel(), '127.0.0.1:15555');
    await press('Lend Pixel 5 to…');
    expect([...dialog()!.querySelector('void-segmented-control')!.children].map((o) => o.textContent)).toEqual(['Local containers']);
    expect(lending.loadAgents).not.toHaveBeenCalled();
  });
});

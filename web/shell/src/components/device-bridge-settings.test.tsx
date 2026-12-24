import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import type { DeviceBridgeDevice, DeviceBridgeStatus } from '../lib/mobile';

const desktop = vi.hoisted(() => ({
  isDesktop: true,
  status: null as DeviceBridgeStatus | null,
  getDeviceBridgeStatus: vi.fn(),
  setDeviceBridgeEnabled: vi.fn(),
  listeners: [] as Array<(s: DeviceBridgeStatus) => void>,
}));

vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isTauriDesktop: () => desktop.isDesktop,
  getDeviceBridgeStatus: desktop.getDeviceBridgeStatus,
  setDeviceBridgeEnabled: desktop.setDeviceBridgeEnabled,
  listenTauri: async (_event: string, handler: (s: DeviceBridgeStatus) => void) => {
    desktop.listeners.push(handler);
    return () => {};
  },
}));

const { default: DeviceBridgeSettings, deviceLine, deviceBridgeCaption } = await import('./device-bridge-settings');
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

describe('deviceLine', () => {
  it('names the lessee', () => {
    expect(deviceLine(pixel({ lease: { lease_id: 'l', lessee: 'scope-dev' } }))).toBe('Pixel 5 — leased by scope-dev');
    expect(deviceLine(pixel())).toBe('Pixel 5 — available');
    expect(deviceLine(pixel({ device_id: null }))).toBe('Pixel 5');
  });

  it('does not call a phone available while another program holds it', () => {
    expect(deviceLine(pixel({ busy: true }))).toBe('Pixel 5');
    expect(deviceLine(pixel({ busy: true, lease: { lease_id: 'l', lessee: 'scope-dev' } }))).toBe(
      'Pixel 5 — leased by scope-dev',
    );
  });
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
  const flip = async (checked: boolean) => {
    toggle()!.dispatchEvent(new CustomEvent('void-change', { bubbles: true, detail: { checked } }));
    await settle();
  };

  beforeEach(() => {
    desktop.isDesktop = true;
    desktop.listeners = [];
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

  it('is absent outside the desktop app', async () => {
    desktop.isDesktop = false;
    await mount();
    expect(toggle()).toBeNull();
    expect(desktop.getDeviceBridgeStatus).not.toHaveBeenCalled();
  });

  it('lists attached devices with their lessee', async () => {
    await mount();
    expect(toggle()!.checked).toBe(true);
    expect(document.querySelector('[data-device-bridge-device="usb:A"]')!.textContent).toBe(
      'Pixel 5 — leased by scope-dev',
    );
  });

  it('follows status events', async () => {
    await mount();
    desktop.listeners.forEach((l) => l(base({ devices: [pixel()] })));
    await settle();
    expect(document.querySelector('[data-device-bridge-device="usb:A"]')!.textContent).toBe('Pixel 5 — available');
  });

  it("shows a device's last error under it until it is cleared", async () => {
    const message = "Can't open the phone: permission denied (Android udev rules missing?)";
    const error = () => document.querySelector('[data-device-bridge-error="usb:A"]');
    await mount();
    expect(error()).toBeNull();
    desktop.listeners.forEach((l) => l(base({ devices: [pixel({ last_error: message })] })));
    await settle();
    expect(error()!.textContent).toBe(message);
    expect(document.querySelector('[data-device-bridge-device="usb:A"]')!.textContent).toBe('Pixel 5 — available');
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
});

import { For, Show, createSignal, onSettled, type Component } from 'solid-js';
import {
  DEVICE_BRIDGE_STATUS_EVENT,
  getDeviceBridgeStatus,
  isTauriDesktop,
  listenTauri,
  setDeviceBridgeEnabled,
  type DeviceBridgeDevice,
  type DeviceBridgeStatus,
} from '../lib/mobile';
import { addToast } from '../stores/toasts';
import { voidOn } from '../lib/void-events';

/** One device's line, e.g. `Pixel 5 — leased by scope-dev` (matches the tray). */
export function deviceLine(d: DeviceBridgeDevice): string {
  if (d.lease) return d.lease.lessee ? `${d.label} — leased by ${d.lease.lessee}` : `${d.label} — leased`;
  if (d.streaming) return `${d.label} — in use`;
  if (d.device_id && !d.busy) return `${d.label} — available`;
  return d.label;
}

/** Caption under the switch: what the bridge is doing right now. */
export function deviceBridgeCaption(s: DeviceBridgeStatus): string {
  if (!s.enabled) return 'Off. USB phones stay on this computer only.';
  const local = s.local_listen ? ` Local containers: adb connect ${s.local_listen}.` : '';
  switch (s.connection) {
    case 'connected':
      return `Sharing USB phones with the fort's VMs and jobs.${local}`;
    case 'connecting':
      return `Connecting to the fort…${local}`;
    case 'no_session':
      return `Sign in to a fort to share USB phones.${local}`;
    case 'no_nexus':
      return `This fort has no Nexus, so phones cannot be shared with VMs.${local}`;
    case 'offline':
      return `Cannot reach the fort${s.error ? ` (${s.error})` : ''}; retrying.${local}`;
    default:
      return local.trim();
  }
}

/**
 * Settings > General (desktop only): the device bridge kill-switch and the
 * attached USB phones with their lessee. Hidden in the browser and Android.
 */
const DeviceBridgeSettings: Component = () => {
  const [status, setStatus] = createSignal<DeviceBridgeStatus | null>(null);

  onSettled(() => {
    if (!isTauriDesktop()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listenTauri<DeviceBridgeStatus>(DEVICE_BRIDGE_STATUS_EVENT, (s) => setStatus(s)).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    getDeviceBridgeStatus()
      .then((s) => {
        if (!disposed) setStatus(s);
      })
      .catch(() => setStatus(null));
    return () => {
      disposed = true;
      unlisten?.();
    };
  });

  async function change(enabled: boolean) {
    const before = status();
    if (!before) return;
    setStatus({ ...before, enabled });
    try {
      const next = await setDeviceBridgeEnabled(enabled);
      if (next) setStatus(next);
    } catch {
      setStatus(before);
      addToast('error', 'Could not change the device bridge');
    }
  }

  return (
    <Show when={status()}>
      {(s) => (
        <void-row data-device-bridge>
          <void-row-text>
            <span>Share USB phones with the fort</span>
            <span data-void-type="caption" data-device-bridge-caption>{deviceBridgeCaption(s())}</span>
            <Show when={s().enabled && s().devices.length > 0}>
              <For each={s().devices} keyed={(d: DeviceBridgeDevice) => d.local_id}>
                {(d) => (
                  <>
                    <span data-void-type="caption" data-device-bridge-device={d().local_id}>
                      {deviceLine(d())}
                    </span>
                    <Show when={d().last_error}>
                      {(error) => (
                        <span
                          data-void-type="caption"
                          class="device-bridge__error"
                          data-device-bridge-error={d().local_id}
                        >
                          {error()}
                        </span>
                      )}
                    </Show>
                  </>
                )}
              </For>
            </Show>
          </void-row-text>
          <void-switch
            size="sm"
            aria-label="Share USB phones with the fort"
            prop:checked={s().enabled}
            ref={voidOn('void-switch', 'void-change', (e) => void change(e.detail.checked))}
          />
        </void-row>
      )}
    </Show>
  );
};

export default DeviceBridgeSettings;

import { For, Show, createEffect, createSignal, onSettled, type Component } from 'solid-js';
import { Button } from '../access/parts';
import { knowsHolder, loadAgents, phoneCaption } from '../lib/lending';
import {
  DEVICE_BRIDGE_REQUEST_EVENT,
  DEVICE_BRIDGE_STATUS_EVENT,
  getDeviceBridgeStatus,
  isTauriDesktop,
  listenTauri,
  setDeviceBridgeEnabled,
  takeBackDevice,
  type DeviceBridgeDevice,
  type DeviceBridgeRequest,
  type DeviceBridgeStatus,
} from '../lib/mobile';
import { requestOpenSettings } from '../stores/settings-request';
import { addToast } from '../stores/toasts';
import { voidOn } from '../lib/void-events';
import { ExtendDialog, LendDialog, reason } from './lend-dialog';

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
 * attached USB phones, each with who has it and until when, Lend to…, Extend…
 * and Take back. Hidden in the browser and Android. `open`: Settings is showing.
 */
const DeviceBridgeSettings: Component<{ open?: boolean }> = (props) => {
  const [status, setStatus] = createSignal<DeviceBridgeStatus | null>(null);
  const [dialog, setDialog] = createSignal<{ kind: 'lend' | 'extend'; localId: string } | null>(null);
  /** Phones being taken back. */
  const [ending, setEnding] = createSignal<string[]>([]);
  /** Counts up when agents' names arrive, so that the captions use them. */
  const [named, setNamed] = createSignal(0);
  const phone = (localId: string | undefined) => status()?.devices.find((d) => d.local_id === localId);

  // Nexus names the owner of the VM that has a phone; Hive knows the agent.
  // Once per loan, and only while somebody looks.
  const askedFor = new Set<string>();
  createEffect(
    () => (props.open ? (status()?.devices ?? []).flatMap((d) => (d.lease && !knowsHolder(d.lease) ? [d.lease.lease_id] : [])) : []),
    (loans) => {
      const unknown = loans.filter((id) => !askedFor.has(id));
      if (!unknown.length) return;
      unknown.forEach((id) => askedFor.add(id));
      loadAgents().then(() => setNamed((n) => n + 1), () => {});
    },
  );

  function onRequest(request: DeviceBridgeRequest) {
    if (request.action === 'failed') return void addToast('error', request.message);
    requestOpenSettings('general');
    // Once Settings shows: the dialog opened last is the one on top.
    setTimeout(() => setDialog({ kind: request.action, localId: request.local_id }), 0);
  }

  async function takeBack(d: DeviceBridgeDevice) {
    if (!d.device_id || ending().includes(d.local_id)) return;
    setEnding((ids) => [...ids, d.local_id]);
    try {
      await takeBackDevice(d.device_id);
    } catch (e) {
      addToast('error', `Could not take back ${d.label}. ${reason(e)}`);
    } finally {
      setEnding((ids) => ids.filter((id) => id !== d.local_id));
    }
  }

  onSettled(() => {
    if (!isTauriDesktop()) return;
    let disposed = false;
    const unlisten: Array<() => void> = [];
    const keep = (fn: () => void) => void (disposed ? fn() : unlisten.push(fn));
    void listenTauri<DeviceBridgeStatus>(DEVICE_BRIDGE_STATUS_EVENT, (s) => setStatus(s)).then(keep);
    void listenTauri<DeviceBridgeRequest>(DEVICE_BRIDGE_REQUEST_EVENT, onRequest).then(keep);
    getDeviceBridgeStatus()
      .then((s) => {
        if (!disposed) setStatus(s);
      })
      .catch(() => setStatus(null));
    return () => {
      disposed = true;
      unlisten.forEach((fn) => fn());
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
        <>
          <void-row data-device-bridge>
            <void-row-text>
              <span>Share USB phones with the fort</span>
              <span data-void-type="caption" data-device-bridge-caption>{deviceBridgeCaption(s())}</span>
            </void-row-text>
            <void-switch
              size="sm"
              aria-label="Share USB phones with the fort"
              prop:checked={s().enabled}
              ref={voidOn('void-switch', 'void-change', (e) => void change(e.detail.checked))}
            />
          </void-row>
          <Show when={s().enabled}>
            <For each={s().devices} keyed={(d: DeviceBridgeDevice) => d.local_id}>
              {(d) => (
                <void-row class="device-bridge__phone" data-device-bridge-device={d().local_id}>
                  <void-row-text>
                    <span>{d().label}</span>
                    <span data-void-type="caption" data-device-bridge-loan>{(named(), phoneCaption(d()))}</span>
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
                  </void-row-text>
                  <Show when={d().device_id}>
                    <void-actions>
                      <Show
                        when={d().lease}
                        fallback={
                          <Button
                            size="sm"
                            label={`Lend ${d().label} to…`}
                            onPress={() => setDialog({ kind: 'lend', localId: d().local_id })}
                          >
                            Lend to…
                          </Button>
                        }
                      >
                        <Button
                          size="sm"
                          variant="ghost"
                          label={`Extend the loan of ${d().label}`}
                          onPress={() => setDialog({ kind: 'extend', localId: d().local_id })}
                        >
                          Extend…
                        </Button>
                        <Button
                          size="sm"
                          label={`Take back ${d().label}`}
                          disabled={ending().includes(d().local_id)}
                          onPress={() => void takeBack(d())}
                        >
                          Take back
                        </Button>
                      </Show>
                    </void-actions>
                  </Show>
                </void-row>
              )}
            </For>
          </Show>
          <Show when={dialog()?.kind === 'lend' && phone(dialog()?.localId)}>
            {(d) => <LendDialog device={d()} onClose={() => setDialog(null)} />}
          </Show>
          <Show when={dialog()?.kind === 'extend' && phone(dialog()?.localId)}>
            {(d) => <ExtendDialog device={d()} onClose={() => setDialog(null)} />}
          </Show>
        </>
      )}
    </Show>
  );
};

export default DeviceBridgeSettings;

import { For, Show, createEffect, createSignal, onSettled, type Component } from 'solid-js';
import { Button, Segments } from '../access/parts';
import { isSerial, knowsHolder, loadAgents, nounOf, phoneCaption } from '../lib/lending';
import { DEFAULT_DURATIONS, readLoanDuration, saveLoanDuration, subscribeLoanDuration, trayMinutes } from '../lib/loan-duration';
import {
  DEVICE_BRIDGE_REQUEST_EVENT,
  DEVICE_BRIDGE_STATUS_EVENT,
  getDeviceBridgeStatus,
  hostHas,
  isDesktopApp,
  listenHost,
  setDeviceBridgeEnabled,
  setTrayLoanMinutes,
  takeBackDevice,
  takeBackLocalDevice,
  type DeviceBridgeDevice,
  type DeviceBridgeRequest,
  type DeviceBridgeStatus,
} from '../lib/mobile';
import { fortName } from '../stores/services';
import { requestOpenSettings } from '../stores/settings-request';
import { addToast } from '../stores/toasts';
import { voidOn } from '../lib/void-events';
import { DeviceAccessRow } from './device-access';
import { ExtendDialog, LendDialog, lendsLocally, reason } from './lend-dialog';

/** Caption under the switch: what the bridge is doing right now. */
export function deviceBridgeCaption(s: DeviceBridgeStatus): string {
  if (!s.enabled) return 'Off. USB phones stay on this computer only.';
  const local = s.local_listen ? ` Local containers: adb connect ${s.local_listen}.` : '';
  const other = s.fort_name ? ` (${s.fort_name})` : '';
  switch (s.connection) {
    case 'connected':
      return `Sharing USB phones with the fort's VMs and jobs${other}.${local}`;
    case 'connecting':
      return `Connecting to the fort${other}…${local}`;
    case 'no_session':
      return `Sign in to a fort to share USB phones.${local}`;
    case 'no_nexus':
      return `${s.fort_name || 'This fort'} has no Nexus, so phones cannot be shared with VMs.${local}`;
    case 'offline':
      return `Cannot reach the fort${other}${s.error ? ` (${s.error})` : ''}; retrying.${local}`;
    default:
      return local.trim();
  }
}

/**
 * Settings > General (desktop only): the device bridge kill-switch, the default
 * loan duration and the attached USB phones and serial ports, each with who has it and until
 * when, Lend to…, Extend… and Take back, and under it the agents and teams that
 * may always use it. Hidden in the browser, on Android and in
 * an app without the bridge. `open`: Settings is showing.
 */
const DeviceBridgeSettings: Component<{ open?: boolean }> = (props) => {
  const [status, setStatus] = createSignal<DeviceBridgeStatus | null>(null);
  const [dialog, setDialog] = createSignal<{ kind: 'lend' | 'extend'; localId: string } | null>(null);
  const [loanMinutes, setLoanMinutes] = createSignal(readLoanDuration());
  /** Phones being taken back. */
  const [ending, setEnding] = createSignal<string[]>([]);
  /** Counts up when agents' names arrive, so that the captions use them. */
  const [named, setNamed] = createSignal(0);
  const phone = (localId: string | undefined) => status()?.devices.find((d) => d.local_id === localId);

  /** The phones are shared with another fort than the open one, whose agents and access rules these would be. */
  const elsewhere = () => Boolean(status()?.fort && fortName() && status()!.fort !== fortName());

  // Nexus names the owner of the VM that has a phone; Hive knows the agent.
  // Once per loan, and only while somebody looks.
  const askedFor = new Set<string>();
  createEffect(
    () => (props.open && !elsewhere() ? (status()?.devices ?? []).flatMap((d) => (d.lease && !knowsHolder(d.lease) ? [d.lease.lease_id] : [])) : []),
    (loans) => {
      const unknown = loans.filter((id) => !askedFor.has(id));
      if (!unknown.length) return;
      unknown.forEach((id) => askedFor.add(id));
      loadAgents().then(() => setNamed((n) => n + 1), () => {});
    },
  );

  function onRequest(request: DeviceBridgeRequest) {
    if (request.action === 'failed') return void addToast('error', request.message);
    if (elsewhere()) return void addToast('error', `Open ${status()!.fort_name || status()!.fort} to lend this ${nounOf(phone(request.local_id) ?? { kind: '' })}. It is shared with that fort.`);
    requestOpenSettings('general');
    // Once Settings shows: the dialog opened last is the one on top.
    setTimeout(() => setDialog({ kind: request.action, localId: request.local_id }), 0);
  }

  async function takeBack(d: DeviceBridgeDevice) {
    if (!(d.device_id || d.lease?.local) || ending().includes(d.local_id)) return;
    setEnding((ids) => [...ids, d.local_id]);
    try {
      await (d.lease?.local ? takeBackLocalDevice(d.local_id) : takeBackDevice(d.device_id!));
    } catch (e) {
      addToast('error', `Could not take back ${d.label}. ${reason(e)}`);
    } finally {
      setEnding((ids) => ids.filter((id) => id !== d.local_id));
    }
  }

  onSettled(() => {
    // The macOS app has no bridge yet, and doesn't offer its commands.
    if (!isDesktopApp() || !hostHas('get_device_bridge_status')) return;
    let disposed = false;
    let inTray = '';
    const followLoanMinutes = (minutes: string) => {
      setLoanMinutes(minutes);
      if (minutes === inTray) return;
      inTray = minutes;
      setTrayLoanMinutes(trayMinutes(minutes)).catch((e) => {
        inTray = '';
        console.warn('[device-bridge] the tray did not take the loan duration:', e);
      });
    };
    followLoanMinutes(readLoanDuration());
    const unlisten: Array<() => void> = [subscribeLoanDuration(followLoanMinutes)];
    const keep = (fn: () => void) => void (disposed ? fn() : unlisten.push(fn));
    void listenHost<DeviceBridgeStatus>(DEVICE_BRIDGE_STATUS_EVENT, (s) => setStatus(s)).then(keep);
    void listenHost<DeviceBridgeRequest>(DEVICE_BRIDGE_REQUEST_EVENT, onRequest).then(keep);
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

  async function changeLoanMinutes(minutes: string) {
    setLoanMinutes(minutes);
    try {
      await saveLoanDuration(minutes);
    } catch {
      setLoanMinutes(readLoanDuration());
      addToast('error', 'Could not save the default loan duration');
    }
  }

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

  /** The fort that is shown can lend it, or it can go to the containers on this computer. */
  const canLend = (d: DeviceBridgeDevice) => (d.device_id && !elsewhere()) || lendsLocally(d, status()?.local_listen);
  const canChange = (d: DeviceBridgeDevice) => (d.lease ? d.lease.local || (d.device_id && !elsewhere()) : canLend(d));

  const deviceRow = (d: () => DeviceBridgeDevice) => (
    <>
      <void-row class="device-bridge__phone" data-device-bridge-device={d().local_id}>
        <void-row-text>
          <span>{d().label}</span>
          <span data-void-type="caption" data-device-bridge-loan>{(named(), phoneCaption(d()))}</span>
          <Show when={d().session_only}>
            <span data-void-type="caption" data-device-bridge-session>No unique hardware ID. Access lasts for this session only.</span>
          </Show>
          <Show when={d().last_error}>
            {(error) => (
              <span data-void-type="caption" class="device-bridge__error" data-device-bridge-error={d().local_id}>{error()}</span>
            )}
          </Show>
        </void-row-text>
        <Show when={canChange(d())}>
          <void-actions>
            <Show
              when={d().lease}
              fallback={
                <Button size="sm" label={`Lend ${d().label} to…`} onPress={() => setDialog({ kind: 'lend', localId: d().local_id })}>
                  Lend to…
                </Button>
              }
            >
              {/* There is nothing to add to a loan without an end. */}
              <Show when={!d().lease?.until_revoked && !d().lease?.local}>
                <Button
                  size="sm" variant="ghost" label={`Extend the loan of ${d().label}`}
                  onPress={() => setDialog({ kind: 'extend', localId: d().local_id })}
                >
                  Extend…
                </Button>
              </Show>
              <Button
                size="sm" label={`Take back ${d().label}`} disabled={ending().includes(d().local_id)}
                onPress={() => void takeBack(d())}
              >
                Take back
              </Button>
            </Show>
          </void-actions>
        </Show>
      </void-row>
      <Show when={!elsewhere() && !d().session_only}>
        <DeviceAccessRow device={d()} active={!!props.open} signedIn={status()?.connection !== 'no_session'} />
      </Show>
    </>
  );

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
            <void-row class="device-bridge__duration" data-device-bridge-duration>
              <void-row-text>
                <span>Default loan duration</span>
                <span data-void-type="caption">For lending and extending. You can change it each time.</span>
              </void-row-text>
              <Segments
                label="Default loan duration"
                value={loanMinutes()}
                options={DEFAULT_DURATIONS}
                onChange={(minutes) => void changeLoanMinutes(minutes)}
              />
            </void-row>
            <Show when={elsewhere()}>
              <void-row data-device-bridge-elsewhere>
                <void-row-text>
                  <span>Phones are shared with {s().fort_name || s().fort}</span>
                  <span data-void-type="caption">Open that fort to lend them. To share them with this fort instead, turn sharing off and on again.</span>
                </void-row-text>
              </void-row>
            </Show>
            <For each={s().devices.filter((d) => !isSerial(d))} keyed={(d: DeviceBridgeDevice) => d.local_id}>{deviceRow}</For>
            <Show when={s().devices.some(isSerial)}>
              <void-row data-device-bridge-serial>
                <h3 class="device-bridge__heading">Serial ports</h3>
              </void-row>
              <For each={s().devices.filter(isSerial)} keyed={(d: DeviceBridgeDevice) => d.local_id}>{deviceRow}</For>
            </Show>
          </Show>
          <Show when={dialog()?.kind === 'lend' && phone(dialog()?.localId)}>
            {(d) => <LendDialog device={d()} localListen={status()?.local_listen} elsewhere={elsewhere()} onClose={() => setDialog(null)} />}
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

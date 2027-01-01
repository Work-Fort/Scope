import { For, Show, createEffect, createSignal, onSettled, type Component } from 'solid-js';
import { Portal } from '@solidjs/web';
import { Button, MenuAction, MoreActions } from '../access/parts';
import { browserSummary, websites } from '../lib/browser-summary';
import { isBrowser, isSerial, knowsHolder, loadAgents, nameOf, phoneCaption, sharesLocally } from '../lib/lending';
import {
  DEVICE_BRIDGE_REQUEST_EVENT,
  DEVICE_BRIDGE_STATUS_EVENT,
  getDeviceBridgeStatus,
  OPEN_NEW_BROWSER,
  hostHas,
  isDesktopApp,
  LEND_DEVICE,
  listenHost,
  openNewBrowser,
  REMOVE_BROWSER,
  removeBrowser,
  setDeviceKindEnabled,
  setDeviceSharingEnabled,
  shareDeviceLocally,
  takeBackDevice,
  takeBackLocalDevice,
  type DeviceBridgeDevice,
  type DeviceBridgeRequest,
  type DeviceBridgeStatus,
} from '../lib/mobile';
import { fortName } from '../stores/services';
import { addToast } from '../stores/toasts';
import { voidOn } from '../lib/void-events';
import { DeviceAccessRow, reason } from './device-access';
import { LendDeviceDialog } from './device-lend';
import SettingsGroup from './settings-group';

/** Caption under the switch of all phones or all serial ports: what the bridge is doing with them right now. */
export function deviceBridgeCaption(s: DeviceBridgeStatus, kind: 'adb' | 'serial' = 'adb'): string {
  const what = kind === 'serial' ? 'serial ports' : 'phones';
  if (!(kind === 'serial' ? s.serial_enabled : s.phones_enabled)) {
    return kind === 'serial' ? 'Off. Serial ports stay on this computer only.' : 'Off. USB phones stay on this computer only.';
  }
  const local = kind === 'adb' && s.local_listen ? ` Local containers: adb connect ${s.local_listen}.` : '';
  const other = s.fort_name ? ` (${s.fort_name})` : '';
  switch (s.connection) {
    case 'connected':
      return `Agents can use them in the Fort's VMs and jobs${other}.${local}`;
    case 'connecting':
      return `Connecting to the Fort${other}…${local}`;
    case 'no_session':
      return `Sign in to a Fort to share ${kind === 'serial' ? what : 'USB phones'}.${local}`;
    case 'no_nexus':
      return `${s.fort_name || 'This Fort'} has no Compute, so ${what} cannot be shared with VMs.${local}`;
    case 'offline':
      return `Cannot reach the Fort${other}${s.error ? ` (${s.error})` : ''}; retrying.${local}`;
    default:
      return local.trim();
  }
}

/**
 * Settings > General (desktop only): a frame for the USB phones and one for the
 * serial ports, each with a switch for all of them, and one for the browsers for
 * agents, which don't depend on those. Each device has who is using it, Disconnect
 * while someone is, its own switch, and under it the agents and
 * teams that may use it. One without a lasting ID is shared with one agent at a time instead. Hidden in the browser, on Android and in
 * an app without the bridge. `open`: Settings is showing.
 */
const DeviceBridgeSettings: Component<{ open?: boolean }> = (props) => {
  const [status, setStatus] = createSignal<DeviceBridgeStatus | null>(null);
  /** Phones that a button is changing. */
  const [busy, setBusy] = createSignal<string[]>([]);
  /** Counts up when agents' names arrive, so that the captions use them. */
  const [named, setNamed] = createSignal(0);

  /** The phones are shared with another fort than the open one, whose agents and access rules these would be. */
  const elsewhere = () => Boolean(status()?.fort && fortName() && status()!.fort !== fortName());

  // Nexus names the owner of the VM that has a phone; Hive knows the agent.
  // Once per lease, and only while somebody looks.
  const askedFor = new Set<string>();
  createEffect(
    () => (props.open && !elsewhere() ? (status()?.devices ?? []).flatMap((d) => (d.lease && !knowsHolder(d.lease) ? [d.lease.lease_id] : [])) : []),
    (leases) => {
      const unknown = leases.filter((id) => !askedFor.has(id));
      if (!unknown.length) return;
      unknown.forEach((id) => askedFor.add(id));
      loadAgents().then(() => setNamed((n) => n + 1), () => {});
    },
  );

  async function act(d: DeviceBridgeDevice, what: string, run: () => Promise<void>) {
    if (busy().includes(d.local_id)) return;
    setBusy((ids) => [...ids, d.local_id]);
    try {
      await run();
    } catch (e) {
      addToast('error', `Could not ${what} ${nameOf(d)}. ${reason(e)}`);
    } finally {
      setBusy((ids) => ids.filter((id) => id !== d.local_id));
    }
  }

  onSettled(() => {
    // The macOS app has no bridge yet, and doesn't offer its commands.
    if (!isDesktopApp() || !hostHas('get_device_bridge_status')) return;
    let disposed = false;
    const unlisten: Array<() => void> = [];
    const keep = (fn: () => void) => void (disposed ? fn() : unlisten.push(fn));
    void listenHost<DeviceBridgeStatus>(DEVICE_BRIDGE_STATUS_EVENT, (s) => setStatus(s)).then(keep);
    void listenHost<DeviceBridgeRequest>(DEVICE_BRIDGE_REQUEST_EVENT, (r) => {
      if (r.action === 'failed') addToast('error', r.message);
    }).then(keep);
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

  /** Shows `guess` until the app has answered. */
  async function change(guess: (s: DeviceBridgeStatus) => DeviceBridgeStatus, run: () => Promise<DeviceBridgeStatus>) {
    const before = status();
    if (!before) return;
    setStatus(guess(before));
    try {
      setStatus(await run());
    } catch {
      // Off cuts even when it can't be saved, so the app says what is so.
      setStatus((await getDeviceBridgeStatus().catch(() => null)) ?? before);
      addToast('error', 'Could not change the device bridge');
    }
  }
  const changeKind = (kind: 'adb' | 'serial', on: boolean) =>
    change((s) => ({ ...s, [kind === 'adb' ? 'phones_enabled' : 'serial_enabled']: on }), () => setDeviceKindEnabled(kind, on));
  const changeDevice = (id: string, on: boolean) =>
    change(
      (s) => ({ ...s, devices: s.devices.map((d) => (d.local_id === id ? { ...d, enabled: on } : d)) }),
      () => setDeviceSharingEnabled(id, on),
    );

  /** The window is the app's: this page also runs the fort's services, so it never sets up a browser itself. */
  async function newBrowser() {
    try {
      await openNewBrowser();
    } catch (e) {
      console.error('new browser:', e);
      addToast('error', 'Something went wrong.');
    }
  }

  /** Without this fort, a phone can still be shared with the containers on this computer. */
  const canShareLocally = (d: DeviceBridgeDevice) => d.enabled && !d.lease && (!d.device_id || elsewhere()) && sharesLocally(d, status()?.local_listen);
  const stopsLocally = (d: DeviceBridgeDevice) => d.enabled && !!d.lease?.local;
  const canDisconnect = (d: DeviceBridgeDevice) => d.enabled && !!d.lease && !d.lease.local && !!d.device_id && !elsewhere();

  /** The user's own tab isn't removed here: they stop sharing it in Chrome. */
  const canRemove = (d: DeviceBridgeDevice) => !!d.browser && hostHas(REMOVE_BROWSER);
  /**
   * Nothing can be stored for a device without a lasting ID, nor for another fort here. The row
   * asks the fort by the device's serial, which the fort must not learn while the device is off.
   */
  const hasAccessRow = (d: DeviceBridgeDevice) => d.enabled && !elsewhere() && !d.session_only;

  /** So for such a device the user picks one agent each time. */
  const canLend = (d: DeviceBridgeDevice) => d.enabled && !!d.session_only && !!d.device_id && !d.lease && !elsewhere() && hostHas(LEND_DEVICE);
  const [lending, setLending] = createSignal<string | null>(null);
  const lendable = () => status()?.devices.find((d) => d.local_id === lending() && canLend(d));
  // The picker closes once the device is lent or gone, and doesn't come back with it.
  createEffect(() => !lendable(), (gone) => { if (gone) setLending(null); });

  /** The browser that the warning is about. It stays after an answer, as its text shows until the window is gone. */
  const [removing, setRemoving] = createSignal<DeviceBridgeDevice | null>(null);
  const [asking, setAsking] = createSignal(false);
  /** Not about a browser that has ended by itself meanwhile. */
  const asks = () => asking() && !!status()?.devices.some((d) => d.local_id === removing()?.local_id);
  function askToRemove(d: DeviceBridgeDevice) {
    setRemoving(d);
    setAsking(true);
  }
  function confirmRemove() {
    const d = removing();
    if (!d || !asks()) return;
    setAsking(false);
    void act(d, 'remove', () => removeBrowser(d.local_id));
  }

  const inUse = (d: DeviceBridgeDevice) => !!d.lease || d.streaming;
  /** The state of a browser and a button don't fit beside its name and switch on a phone. */
  const stacks = (d: DeviceBridgeDevice) => canLend(d) || (isBrowser(d) && d.enabled && inUse(d));

  /** By name, so that "Isolated browser 2" is before "Isolated browser 10". The app lists them by ID, which is random. */
  const browsersOf = (s: DeviceBridgeStatus) =>
    s.devices.filter(isBrowser).sort((a, b) => a.label.localeCompare(b.label, 'en', { numeric: true }));

  const deviceRow = (d: () => DeviceBridgeDevice) => (
    <>
      <void-row class={['device-bridge__phone', { 'device-bridge__phone--stacks': stacks(d()) }]} data-device-bridge-device={d().local_id}>
        <void-row-text>
          <span class="device-bridge__browser">{nameOf(d())}</span>
          <Show when={d().browser}>
            {(browser) => <span data-void-type="caption" class="device-bridge__browser" data-browser-summary>{browserSummary(browser())}</span>}
          </Show>
          <Show when={!isBrowser(d())}>
            <span data-void-type="caption" data-device-bridge-use>{(named(), phoneCaption(d()))}</span>
          </Show>
          <Show when={d().session_only && isSerial(d())}>
            <span data-void-type="caption" data-device-bridge-session>No unique hardware ID. Access lasts for this session only.</span>
          </Show>
          <Show when={d().last_error}>
            {(error) => (
              <span data-void-type="caption" class="device-bridge__error" data-device-bridge-error={d().local_id}>{error()}</span>
            )}
          </Show>
        </void-row-text>
        <Show when={isBrowser(d()) || canDisconnect(d()) || canLend(d()) || canShareLocally(d()) || stopsLocally(d())}>
          <void-actions>
            <Show when={isBrowser(d())}>
              <void-state color={!d().enabled ? 'default' : inUse(d()) ? 'info' : d().device_id ? 'success' : 'default'} data-device-bridge-use>
                {(named(), phoneCaption(d()))}
              </void-state>
            </Show>
            <Show when={canDisconnect(d())}>
              <Button
                label={`Disconnect ${nameOf(d())}`} disabled={busy().includes(d().local_id)}
                onPress={() => void act(d(), 'disconnect', () => takeBackDevice(d().device_id!))}
              >
                Disconnect
              </Button>
            </Show>
            <Show when={canLend(d())}>
              <Button label={`Choose agent for ${nameOf(d())}`} onPress={() => setLending(d().local_id)}>Choose agent…</Button>
            </Show>
            <Show when={canShareLocally(d())}>
              <Button
                label={`Share locally: ${nameOf(d())}`} disabled={busy().includes(d().local_id)}
                onPress={() => void act(d(), 'share', () => shareDeviceLocally(d().local_id))}
              >
                Share locally
              </Button>
            </Show>
            <Show when={stopsLocally(d())}>
              <Button
                label={`Stop local share: ${nameOf(d())}`} disabled={busy().includes(d().local_id)}
                onPress={() => void act(d(), 'stop sharing', () => takeBackLocalDevice(d().local_id))}
              >
                Stop local share
              </Button>
            </Show>
            <Show when={canRemove(d())}>
              <MoreActions name={nameOf(d())}>
                <MenuAction value="remove" destructive disabled={busy().includes(d().local_id)} onSelect={() => askToRemove(d())}>
                  Remove
                </MenuAction>
              </MoreActions>
            </Show>
          </void-actions>
        </Show>
        <void-switch
          size="sm"
          aria-label={`Share ${nameOf(d())} with the Fort`}
          prop:checked={d().enabled}
          ref={voidOn('void-switch', 'void-change', (e) => void changeDevice(d().local_id, e.detail.checked))}
        />
      </void-row>
      <Show when={hasAccessRow(d())}>
        <DeviceAccessRow device={d()} active={!!props.open} signedIn={status()?.connection !== 'no_session'} />
      </Show>
    </>
  );

  const kindFrame = (kind: 'adb' | 'serial', s: () => DeviceBridgeStatus) => {
    const serial = kind === 'serial';
    const label = serial ? 'Share serial ports with the Fort' : 'Share USB phones with the Fort';
    const on = () => (serial ? s().serial_enabled : s().phones_enabled);
    const devices = () => s().devices.filter((d) => !isBrowser(d) && isSerial(d) === serial);
    return (
      <SettingsGroup label={label} name={serial ? 'serial-ports' : 'phones'}>
        <void-rows>
          <void-row data-device-bridge={kind}>
            <void-row-text>
              <span>{label}</span>
              <span data-void-type="caption" data-device-bridge-caption>{deviceBridgeCaption(s(), kind)}</span>
            </void-row-text>
            <void-switch
              size="sm"
              aria-label={label}
              prop:checked={on()}
              ref={voidOn('void-switch', 'void-change', (e) => void changeKind(kind, e.detail.checked))}
            />
          </void-row>
          <Show when={on()}>
            <Show when={elsewhere()}>
              <void-row data-device-bridge-elsewhere>
                <void-row-text>
                  <span>{serial ? 'Serial ports' : 'Phones'} are shared with {s().fort_name || s().fort}</span>
                  <span data-void-type="caption">Open that Fort to change who can use them. To share them with this Fort instead, turn sharing off and on again.</span>
                </void-row-text>
              </void-row>
            </Show>
            <For each={devices()} keyed={(d: DeviceBridgeDevice) => d.local_id}>{deviceRow}</For>
          </Show>
        </void-rows>
      </SettingsGroup>
    );
  };

  return (
    <Show when={status()}>
      {(s) => (
        <>
          {kindFrame('adb', s)}
          {kindFrame('serial', s)}
          <Show when={hostHas(OPEN_NEW_BROWSER) || s().devices.some(isBrowser)}>
            <SettingsGroup label="Browsers for agents" heading name="browsers">
              <void-rows>
                <For each={browsersOf(s())} keyed={(d: DeviceBridgeDevice) => d.local_id}>{deviceRow}</For>
                <Show when={hostHas(OPEN_NEW_BROWSER)}>
                  <void-row data-new-browser>
                    <void-actions>
                      <Button onPress={() => void newBrowser()}>New browser</Button>
                    </void-actions>
                  </void-row>
                </Show>
              </void-rows>
            </SettingsGroup>
          </Show>
          <Show when={lendable()}>
            {(d) => <LendDeviceDialog device={d()} onClose={() => setLending(null)} />}
          </Show>
          <Show when={hostHas(REMOVE_BROWSER)}>
            <Portal>
              <void-dialog
                size="sm"
                data-dialog="remove-browser"
                prop:open={asks()}
                ref={voidOn('void-dialog', 'void-close', () => setAsking(false))}
              >
                <void-dialog-title>Remove {removing()?.label ?? 'this browser'}?</void-dialog-title>
                <void-dialog-description>
                  <Show when={removing()?.browser}>
                    {(browser) => (
                      <span class="device-bridge__browser">
                        This browser can open {browser().allow_any_origin ? 'any website' : websites(browser())}.{' '}
                      </span>
                    )}
                  </Show>
                  It closes right away, and agents can't use it anymore.
                </void-dialog-description>
                <void-dialog-actions>
                  <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => setAsking(false))}>Cancel</void-button>
                  <void-button variant="filled" color="error" data-action="confirm-remove" ref={voidOn('void-button', 'void-click', confirmRemove)}>
                    Remove
                  </void-button>
                </void-dialog-actions>
              </void-dialog>
            </Portal>
          </Show>
        </>
      )}
    </Show>
  );
};

export default DeviceBridgeSettings;

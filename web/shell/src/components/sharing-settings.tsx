// SPDX-License-Identifier: Apache-2.0
/**
 * Settings > Sharing (desktop only): the phones, serial ports, browsers, tabs and shells of this
 * computer that agents may use (`sharing-shells.tsx` has the account of the shells), and the 3D
 * printers on its network (`sharing-printers.tsx`). Each kind has a switch for all of it and a list; each device
 * has who is using it, who can use it, and a switch of its own. In a narrow window these
 * are three pages, one behind the other.
 */
import { For, Show, createEffect, createMemo, createSignal, onSettled, type Component } from 'solid-js';
import { Portal, type JSX } from '@solidjs/web';
import { Banner, Button, MenuAction, MoreActions, Search } from '../access/parts';
import { websites } from '../lib/browser-summary';
import { granteeKey, grantsSummary, knowsGrantee, learnNames, loadGrants, type Grantee } from '../lib/device-grants';
import {
  filterBy, holderName, inUse, isBrowser, isSerial, isShell, isTab, knowsHolder, loadAgents, nameOf, phoneCaption, sharesLocally,
} from '../lib/lending';
import {
  DEVICE_BRIDGE_REQUEST_EVENT,
  DEVICE_BRIDGE_STATUS_EVENT,
  getDeviceBridgeStatus,
  OPEN_NEW_BROWSER,
  hostHas,
  isDesktopApp,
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
  type OpenDeviceAccess,
  type Printer,
} from '../lib/mobile';
import { createNarrow } from '../lib/narrow';
import { fortName } from '../stores/services';
import { addToast } from '../stores/toasts';
import { voidOn } from '../lib/void-events';
import { DeviceAccessDialog, reason, type Loaded } from './device-access';
import SettingsGroup from './settings-group';
import { Chevron, Icon } from './sharing-icon';
import { createPrinters, printerActions, PrinterIcon, PrinterList, PrinterPage, printersState, PRINTERS_TITLE } from './sharing-printers';
import { createShells } from './sharing-shells';

export const canShare = (): boolean => isDesktopApp() && hostHas('get_device_bridge_status');

type Kind = 'adb' | 'serial' | 'browser' | 'shell';
/** Those above the printers; the shells are below. */
const KINDS: Kind[] = ['adb', 'serial', 'browser'];
const ALL_KINDS: Kind[] = [...KINDS, 'shell'];
const KIND: Record<Kind, { title: string; what: string }> = {
  adb: { title: 'Phones', what: 'phones' },
  serial: { title: 'Serial ports', what: 'serial ports' },
  browser: { title: 'Browsers and tabs', what: 'browsers and tabs' },
  shell: { title: 'Shells', what: 'shells' },
};
const shareKind = (kind: Kind) => `Share ${KIND[kind].what} with the Fort`;
const SWITCH = { adb: 'phones_enabled', serial: 'serial_enabled', browser: 'browsers_enabled', shell: 'shells_enabled' } as const;
const kindOn = (s: DeviceBridgeStatus, kind: Kind) => !!s[SWITCH[kind]];
const isKind = (d: DeviceBridgeDevice, kind: Kind) => (isShell(d) ? 'shell' : isBrowser(d) ? 'browser' : isSerial(d) ? 'serial' : 'adb') === kind;

/** Caption under the switch of a kind of devices: what the bridge is doing with them right now. */
export function deviceBridgeCaption(s: DeviceBridgeStatus, kind: Kind = 'adb'): string {
  const { what } = KIND[kind];
  if (kind === 'shell' && (!kindOn(s, kind) || s.connection === 'connected' || s.connection === 'disabled')) return 'Agents can run commands on this computer.';
  if (!kindOn(s, kind)) return "Agents can use them in the Fort's VMs and jobs.";
  const local = kind === 'adb' && s.local_listen ? ` Local containers: adb connect ${s.local_listen}.` : '';
  const other = s.fort_name ? ` (${s.fort_name})` : '';
  switch (s.connection) {
    case 'connected':
      return `Agents can use them in the Fort's VMs and jobs${other}.${local}`;
    case 'connecting':
      return `Connecting to the Fort${other}…${local}`;
    case 'no_session':
      return `Sign in to a Fort to share ${kind === 'adb' ? 'USB phones' : what}.${local}`;
    case 'no_nexus':
      return `${s.fort_name || 'This Fort'} has no Compute, so ${what} cannot be shared with VMs.${local}`;
    case 'offline':
      return `Cannot reach the Fort${other}${s.error ? ` (${s.error})` : ''}; retrying.${local}`;
    default:
      return local.trim();
  }
}

const ICON: Record<Kind, () => JSX.Element> = {
  adb: () => <><rect x="7" y="2.5" width="10" height="19" rx="2" /><path d="M11 18h2" /></>,
  serial: () => <path d="M9 2.5v5M15 2.5v5M6 7.5h12v4a6 6 0 0 1-12 0zM12 17.5v4" />,
  browser: () => <><rect x="2.5" y="4" width="19" height="16" rx="2" /><path d="M2.5 9h19M6 6.5h.01" /></>,
  shell: () => <path d="m5 7 5 5-5 5M12 19h7" />,
};

/** A list of devices. Those of a browser kind have two. */
type ListKind = 'adb' | 'serial' | 'tab' | 'browser' | 'shell';
const LIST: Record<ListKind, { many: string; none: string }> = {
  adb: { many: 'phones', none: 'No phones. Connect one with a USB cable.' },
  serial: { many: 'serial ports', none: 'No serial ports. Connect a device to your computer.' },
  tab: { many: 'tabs', none: 'No shared tabs. Share a tab from the WorkFort Browser Co-Pilot extension in Chrome.' },
  browser: { many: 'browsers', none: 'No browsers. Choose New browser to open one.' },
  shell: { many: 'shells', none: 'No shells.' },
};
const listOf = (d: DeviceBridgeDevice): ListKind => (isShell(d) ? 'shell' : isBrowser(d) ? (isTab(d) ? 'tab' : 'browser') : isSerial(d) ? 'serial' : 'adb');

/** What a narrow window shows in place of the tabs of Settings. */
export interface SharingPage {
  title: string;
  back: () => void;
  /** Only an isolated browser can be removed here. */
  remove?: () => void;
  /** What else its menu has. */
  actions?: Array<{ value: string; label: string; run: () => void }>;
}

/** Devices in use first, then by name, so that "Browser 2" is before "Browser 10". */
const byUse = (a: DeviceBridgeDevice, b: DeviceBridgeDevice) =>
  Number(inUse(b)) - Number(inUse(a)) || nameOf(a).localeCompare(nameOf(b), 'en', { numeric: true });

/**
 * `open`: Settings is showing. `active`: and this tab of it. `request`: a device whose access
 * the user wants to edit; each request is a new object. `onPage` tells of each page in a narrow window.
 */
const SharingSettings: Component<{
  open: boolean; active: boolean; request?: OpenDeviceAccess; onPage?: (page: SharingPage | null) => void;
}> = (props) => {
  const narrow = createNarrow();
  const [status, setStatus] = createSignal<DeviceBridgeStatus | null>(null);
  /** Devices that a button is changing. */
  const [busy, setBusy] = createSignal<string[]>([]);
  /** Counts up when names arrive, so that the captions use them. */
  const [named, setNamed] = createSignal(0);
  /** Counts how often Settings was opened. */
  const [opening, setOpening] = createSignal(0);

  const printers = createPrinters();
  const [chosenKind, setKind] = createSignal<Kind | 'printer' | null>(null);
  const kinds = () => (status()?.shells_only ? [] : KINDS);
  const kind = (): Kind | 'printer' => chosenKind() ?? (status()?.shells_only ? 'shell' : 'adb');
  const [list, setList] = createSignal<'tab' | 'browser'>('tab');
  /** In a narrow window: the kind is a page of its own, or a device of it is. */
  const [inside, setInside] = createSignal(false);
  const [page, setPage] = createSignal<string | null>(null);
  const [editing, setEditing] = createSignal<string | null>(null);
  const [wanted, setWanted] = createSignal<OpenDeviceAccess | null>(null);
  /** Until what the user wanted is open, or they went elsewhere. */
  let waiting = false;

  /** The devices are shared with another fort than the open one, whose agents and access rules these would be. */
  const elsewhere = () => Boolean(status()?.fort && fortName() && status()!.fort !== fortName());
  const signedIn = () => !!status() && status()!.connection !== 'no_session';
  const printerOf = (id: string | null) => (kind() === 'printer' ? printers.all()?.find((p) => p.id === id) : undefined);
  const deviceOf = (id: string | null) => status()?.devices.find((d) => d.local_id === id);

  /** The order stays as it was when Settings opened, so that no row moves under the pointer. New devices come last. */
  const order = createMemo<{ opening: number; ids: string[] }>((before) => {
    const devices = status()?.devices ?? [];
    const now = opening();
    const ids = before?.opening === now ? before.ids : [];
    const had = new Set(ids);
    const added = devices.filter((d) => !had.has(d.local_id)).sort(byUse).map((d) => d.local_id);
    return { opening: now, ids: added.length ? [...ids, ...added] : ids };
  });
  const sorted = createMemo(() => {
    const at = new Map(order().ids.map((id, i) => [id, i]));
    return [...(status()?.devices ?? [])].sort((a, b) => at.get(a.local_id)! - at.get(b.local_id)!);
  });
  const ofKind = (k: Kind) => sorted().filter((d) => isKind(d, k));
  const ofList = (l: ListKind) => sorted().filter((d) => listOf(d) === l);
  const isOn = (d: DeviceBridgeDevice) => !!status() && d.enabled && ALL_KINDS.some((k) => isKind(d, k) && kindOn(status()!, k));

  // Nexus names the owner of the VM that has a device; Hive knows the agent.
  // Once per lease, and only while somebody looks.
  const askedFor = new Set<string>();
  createEffect(
    () => (props.active && !elsewhere() ? (status()?.devices ?? []).flatMap((d) => (d.lease && !knowsHolder(d.lease) ? [d.lease.lease_id] : [])) : []),
    (leases) => {
      const unknown = leases.filter((id) => !askedFor.has(id));
      if (!unknown.length) return;
      unknown.forEach((id) => askedFor.add(id));
      loadAgents().then(() => setNamed((n) => n + 1), () => {});
    },
  );

  // --- Who can use a device ---

  /**
   * The fort is asked about a device only while that is on, as the question names it. Who can
   * use a session-only device is known to Nexus alone, by the ID of its registration.
   */
  const canEdit = (d: DeviceBridgeDevice) => isOn(d) && !elsewhere() && signedIn() && (!d.session_only || !!d.device_id);
  const [grants, setGrants] = createSignal<Record<string, Loaded<Grantee[]>>>({});
  /** Of a shell, the list is read again once the app's window has changed it. */
  const grantsKey = (d: DeviceBridgeDevice) => [d.local_id, d.session_only ? d.device_id : '', ...(d.recipients ?? []).map(granteeKey)].join(' ');
  /** The app lets only those into a shell that the user allowed in its window, whoever else Hive has. */
  const usedBy = (d: DeviceBridgeDevice, all: Grantee[]) => {
    if (!isShell(d)) return all;
    const may = new Set(d.recipients?.map(granteeKey));
    return all.filter((g) => may.has(granteeKey(g)));
  };
  /** Newer answers win, also over a slower read from before. */
  const reads = new Map<string, number>();
  function showGrants(key: string, value: Grantee[]) {
    reads.set(key, (reads.get(key) ?? 0) + 1);
    setGrants((all) => ({ ...all, [key]: { state: 'ready', value } }));
    if (value[0] && !knowsGrantee(value[0])) void learnNames().then(() => setNamed((n) => n + 1));
  }
  const seen = () => {
    const d = deviceOf(page());
    if (narrow() && !inside()) return [];
    if (narrow() && d) return [d];
    const k = kind();
    return k === 'printer' ? [] : k === 'browser' ? ofList(list()) : ofKind(k);
  };
  function readGrants(d: DeviceBridgeDevice) {
    const key = grantsKey(d);
    const mine = reads.get(key) ?? 0;
    const isNewest = () => (reads.get(key) ?? 0) === mine;
    loadGrants(d).then(
      (value) => { if (isNewest()) showGrants(key, value); },
      (e) => { if (isNewest()) setGrants((all) => ({ ...all, [key]: { state: 'failed', message: reason(e) } })); },
    );
  }
  function retry(d: DeviceBridgeDevice) {
    setGrants((all) => ({ ...all, [grantsKey(d)]: { state: 'loading' } }));
    readGrants(d);
  }
  const asked = new Set<string>();
  createEffect(
    () => [opening(), props.active ? seen().filter(canEdit).map((d) => ({ ...d, key: grantsKey(d) })) : []] as const,
    ([, devices]) => {
      for (const d of devices) {
        if (asked.has(d.key)) continue;
        asked.add(d.key);
        readGrants(d);
      }
    },
  );
  const who = (d: DeviceBridgeDevice): string => {
    named();
    const g = grants()[grantsKey(d)];
    return !g || g.state === 'loading' ? 'Loading…' : g.state === 'failed' ? 'Could not load the list.' : grantsSummary(usedBy(d, g.value));
  };
  const whyNot = (d: DeviceBridgeDevice) => { const g = grants()[grantsKey(d)]; return canEdit(d) && g?.state === 'failed' ? g.message : undefined; };

  const edited = () => { const d = deviceOf(editing()); return d && canEdit(d) ? d : undefined; };
  // The dialog closes with the share or the device, and doesn't come back with it.
  createEffect(() => !edited(), (gone) => { if (gone) setEditing(null); });

  const edit = (d: DeviceBridgeDevice) => { if (isShell(d)) shells.edit(d.local_id); else setEditing(d.local_id); };

  // --- Opening ---

  createEffect(() => props.open, (open) => {
    if (open) {
      asked.clear();
      setOpening((n) => n + 1);
      return;
    }
    setEditing(null);
    waiting = false;
    setWanted(null);
    setInside(false);
    setPage(null);
  });
  createEffect(() => [props.open, props.request] as const, ([open, request]) => {
    if (!open || !request) return;
    waiting = true;
    setWanted(request);
  });
  // A tab can be shared before the app lists it, and listed before the fort knows it.
  createEffect(
    () => { const d = props.active && deviceOf(wanted()?.device ?? null); return d && { id: d.local_id, list: listOf(d), ready: canEdit(d), device: d }; },
    (d) => {
      if (!d || !waiting) return;
      setKind(d.list === 'tab' ? 'browser' : d.list);
      if (d.list === 'tab' || d.list === 'browser') setList(d.list);
      setInside(true);
      setPage(d.id);
      if (!d.ready) return;
      waiting = false;
      edit(d.device);
    },
  );

  function showKind(k: Kind | 'printer') {
    waiting = false;
    setKind(k);
    setPage(null);
    setInside(true);
  }

  // --- Changes ---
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
    if (!canShare()) return;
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
  const changeKind = (k: Kind, on: boolean) => change((s) => ({ ...s, [SWITCH[k]]: on }), () => setDeviceKindEnabled(k, on));
  const shells = createShells({
    state: () => status()?.shells, narrow, setStatus, turnOff: () => changeKind('shell', false),
  });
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
  const canShareLocally = (d: DeviceBridgeDevice) => isOn(d) && !d.lease && (!d.device_id || elsewhere()) && sharesLocally(d, status()?.local_listen);
  const stopsLocally = (d: DeviceBridgeDevice) => d.enabled && !!d.lease?.local;
  const canDisconnect = (d: DeviceBridgeDevice) => d.enabled && !!d.lease && !d.lease.local && !!d.device_id && !elsewhere();

  /** The user's own tab isn't removed here: they stop sharing it in Chrome. */
  const canRemove = (d: DeviceBridgeDevice) => !!d.browser && hostHas(REMOVE_BROWSER);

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

  // --- What is on the screen ---

  /** What the app says about a shell is for agents: the user gets one of a few sentences. */
  const errorOf = (d: DeviceBridgeDevice): string | null =>
    (!isShell(d) ? d.last_error : !d.enabled ? null : d.problem === 'no_start' ? 'Could not start' : d.last_error && !d.problem ? 'Not available' : null);
  /** Who is using a device, with a dot while someone is. */
  const State: Component<{ device: DeviceBridgeDevice }> = (p) => (
    // A device with an error isn't ready.
    <Show when={!errorOf(p.device) || inUse(p.device)}>
      <span data-void-type="caption" class="sharing__state" data-device-state>
        <Show when={inUse(p.device)}><void-status-dot status="online" /></Show>
        {(named(), phoneCaption(p.device))}
      </span>
    </Show>
  );
  /** `short`: for a list with little room, whose device has a page with all of it. */
  const LastError: Component<{ device: DeviceBridgeDevice; short?: boolean }> = (p) => (
    <Show when={errorOf(p.device)}>
      {(error) => (
        <span data-void-type="caption" class="sharing__error" data-device-error={p.device.local_id}>
          {!p.short || isShell(p.device) ? error() : p.device.busy ? 'Used by another program' : 'Not available'}
        </span>
      )}
    </Show>
  );
  const KindSwitch: Component<{ kind: Kind }> = (p) => (
    <void-switch
      size="sm" aria-label={shareKind(p.kind)} data-share-kind={p.kind} prop:checked={kindOn(status()!, p.kind) || (p.kind === 'shell' && shells.turning())}
      ref={voidOn('void-switch', 'void-change', (e) => void (p.kind === 'shell' ? shells.toggle : (on: boolean) => changeKind(p.kind, on))(e.detail.checked))}
    />
  );
  const DeviceSwitch: Component<{ device: DeviceBridgeDevice }> = (p) => (
    <void-switch
      size="sm" aria-label={`Share ${nameOf(p.device)} with the Fort`} prop:checked={p.device.enabled || (isShell(p.device) && shells.turning(p.device.local_id))}
      ref={voidOn('void-switch', 'void-change', (e) =>
        void (e.detail.checked && isShell(p.device) ? shells.turnOn(p.device.local_id) : changeDevice(p.device.local_id, e.detail.checked)))}
    />
  );
  /** At most one: ends the use of a device, or shares it with the containers on this computer. */
  const UseButton: Component<{ device: DeviceBridgeDevice }> = (p) => {
    const button = (text: string, label: string, what: string, run: () => Promise<void>, color?: 'error') => (
      <Button label={label} color={color} disabled={busy().includes(p.device.local_id)} onPress={() => void act(p.device, what, run)}>{text}</Button>
    );
    return (
      <>
        <Show when={canDisconnect(p.device)}>
          {button('Disconnect', `Disconnect ${nameOf(p.device)}`, 'disconnect', () => takeBackDevice(p.device.device_id!), isShell(p.device) ? 'error' : undefined)}
        </Show>
        <Show when={canShareLocally(p.device)}>
          {button('Share locally', `Share locally: ${nameOf(p.device)}`, 'share', () => shareDeviceLocally(p.device.local_id))}
        </Show>
        <Show when={stopsLocally(p.device)}>
          {button('Stop local share', `Stop local share: ${nameOf(p.device)}`, 'stop sharing', () => takeBackLocalDevice(p.device.local_id))}
        </Show>
      </>
    );
  };

  const Elsewhere: Component<{ kind: Kind }> = (p) => (
    <Show when={elsewhere()}>
      <div class="sharing__elsewhere" data-sharing-elsewhere>
        <span>{KIND[p.kind].title} are shared with {status()!.fort_name || status()!.fort}</span>
        <span data-void-type="caption">Open that Fort to change who can use them. To share them with this Fort instead, turn sharing off and on again.</span>
      </div>
    </Show>
  );

  /** `noAccess`: the list says for all of its devices that who can use them isn't known. */
  const WideRow: Component<{ device: DeviceBridgeDevice; noAccess: boolean }> = (p) => (
    <div role="row" class="sharing-list__row" data-device={p.device.local_id}>
      <div role="cell" class="sharing-list__name">
        <span>{nameOf(p.device)}</span>
        <State device={p.device} />
        <LastError device={p.device} />
      </div>
      <Show when={canEdit(p.device) && !p.noAccess} fallback={<><div role="cell" /><div role="cell" /></>}>
        <div role="cell" class="sharing-list__who" title={whyNot(p.device)} data-device-who>{who(p.device)}</div>
        <div role="cell">
          <Show
            when={whyNot(p.device)}
            fallback={<Button label={`Edit who can use ${nameOf(p.device)}`} onPress={() => edit(p.device)}>Edit…</Button>}
          >
            <Button label={`Try again: ${nameOf(p.device)}`} onPress={() => retry(p.device)}>Try again</Button>
          </Show>
        </div>
      </Show>
      <div role="cell"><UseButton device={p.device} /></div>
      <Show when={isBrowser(p.device) && !isTab(p.device)}>
        <div role="cell">
          <Show when={canRemove(p.device)}>
            <MoreActions name={nameOf(p.device)}>
              <MenuAction value="remove" destructive disabled={busy().includes(p.device.local_id)} onSelect={() => askToRemove(p.device)}>Remove</MenuAction>
            </MoreActions>
          </Show>
        </div>
      </Show>
      <div role="cell" class="sharing-list__switch"><DeviceSwitch device={p.device} /></div>
    </div>
  );
  const NarrowRow: Component<{ device: DeviceBridgeDevice }> = (p) => (
    <void-row data-device={p.device.local_id}>
      <void-row-text>
        <button type="button" onClick={() => setPage(p.device.local_id)}>{nameOf(p.device)}</button>
        <State device={p.device} />
        <LastError device={p.device} short />
      </void-row-text>
      <Chevron />
    </void-row>
  );

  /** Only the buttons for the containers on this computer need more room. */
  const local = () => !!status()?.local_listen && kind() === 'adb';
  const DeviceList: Component<{ list: ListKind }> = (p) => {
    const [query, setQuery] = createSignal('');
    const all = () => ofList(p.list);
    const shown = createMemo(() => filterBy(all(), query(), nameOf));
    const { many, none } = LIST[p.list];
    /** Also those that the search leaves out, so that the line stays while someone types. */
    const asked = () => all().filter(canEdit);
    const allFailed = createMemo(() => asked().length > 0 && asked().every((d) => whyNot(d) !== undefined));
    /** Most computers have one shell. */
    const searchable = () => all().length > (p.list === 'shell' ? 1 : 0);
    const canMake = p.list === 'browser' && hostHas(OPEN_NEW_BROWSER);
    return (
      <div class="sharing-list" data-device-list={p.list}>
        <Show when={searchable() || canMake}>
          <div class="sharing-list__tools">
            <Show when={searchable()}><Search label={`Search ${all().length.toLocaleString('en')} ${many}`} onInput={setQuery} /></Show>
            <Show when={canMake}><Button onPress={() => void newBrowser()}>New browser</Button></Show>
          </div>
        </Show>
        <Show when={allFailed()}>
          <div role="alert" class="sharing-list__failure" title={whyNot(asked()[0]!)} data-list-failed>
            <Banner color="error">Could not load who can use these {many}.</Banner>
            <Button onPress={() => asked().forEach(retry)}>Try again</Button>
          </div>
        </Show>
        <Show when={shown().length} fallback={<p class="sharing-list__none" data-device-none>{all().length ? `No ${many} match.` : none}</p>}>
          <Show
            when={!narrow()}
            fallback={
              <div class="sharing-list__scroll">
                <void-rows><For each={shown()} keyed={(d) => d.local_id}>{(d) => <NarrowRow device={d()} />}</For></void-rows>
              </div>
            }
          >
            <div
              class={['sharing-list__scroll', 'sharing-list__table', { 'sharing-list__table--menu': p.list === 'browser', 'sharing-list__table--local': local(), 'sharing-list__table--failed': !allFailed() && shown().some((d) => whyNot(d)) }]}
              role="table" aria-label={KIND[p.list === 'tab' ? 'browser' : p.list].title}
            >
              <Show when={shown().some(canEdit)}>
                <div role="row" class="sharing-list__row sharing-list__head">
                  <span role="columnheader">Name</span>
                  <span role="columnheader">Who can use it</span>
                </div>
              </Show>
              <For each={shown()} keyed={(d) => d.local_id}>{(d) => <WideRow device={d()} noAccess={allFailed()} />}</For>
            </div>
          </Show>
        </Show>
      </div>
    );
  };

  /** Everything about one kind, below its switch: nothing while that is off. */
  const KindLists: Component<{ kind: Kind }> = (p) => (
    <Show when={kindOn(status()!, p.kind)}>
      <Elsewhere kind={p.kind} />
      <Show when={p.kind === 'shell' && status()!.shells}><shells.Account /></Show>
      <Show when={p.kind === 'browser'} fallback={<DeviceList list={p.kind as 'adb' | 'serial' | 'shell'} />}>
        <void-tabs
          class="sharing__lists" prop:value={list()}
          ref={voidOn('void-tabs', 'void-change', (e) => { if (e.target === e.currentTarget) setList(e.detail.value as 'tab' | 'browser'); })}
        >
          <void-tabs-list>
            <void-tabs-trigger value="tab">Tabs <span class="tab-count">{ofList('tab').length}</span></void-tabs-trigger>
            <void-tabs-trigger value="browser">Browsers <span class="tab-count">{ofList('browser').length}</span></void-tabs-trigger>
          </void-tabs-list>
          <void-tabs-content value="tab"><DeviceList list="tab" /></void-tabs-content>
          <void-tabs-content value="browser"><DeviceList list="browser" /></void-tabs-content>
        </void-tabs>
      </Show>
    </Show>
  );

  /** The kind of devices that shows, if it isn't the printers. */
  const shownKind = (): Kind[] => { const k = kind(); return k === 'printer' ? [] : [k]; };
  const Printers: Component = () => <PrinterList printers={printers} narrow={narrow()} onOpen={setPage} />;

  const KindLink: Component<{ kind: Kind }> = (p) => (
    <a href="#sharing" aria-current={kind() === p.kind ? 'page' : undefined} data-sharing-kind={p.kind} onClick={(e) => { e.preventDefault(); showKind(p.kind); }}>
      <Icon>{ICON[p.kind]()}</Icon>
      {KIND[p.kind].title}
      <Show when={kindOn(status()!, p.kind)}><span class="sharing__count">{ofKind(p.kind).length}</span></Show>
    </a>
  );
  const Wide: Component = () => (
    <div class="sharing">
      <void-nav-links orientation="vertical" role="navigation" aria-label="Sharing" class="sharing__kinds">
        <For each={kinds()}>{(k) => <KindLink kind={k} />}</For>
        <Show when={printers.all()}>
          {(all) => (
            <a href="#sharing" aria-current={kind() === 'printer' ? 'page' : undefined} data-sharing-kind="printer" onClick={(e) => { e.preventDefault(); showKind('printer'); }}>
              <Icon><PrinterIcon /></Icon>
              {PRINTERS_TITLE}
              <span class="sharing__count">{all().length}</span>
            </a>
          )}
        </Show>
        <Show when={status()!.shells}><KindLink kind="shell" /></Show>
      </void-nav-links>
      <div class="sharing__main">
        <Show when={kind() === 'printer'}><Printers /></Show>
        <For each={shownKind()}>
          {(k) => (
            <>
              <div class="sharing__head">
                <div class="sharing__title">
                  <h3>{shareKind(k)}</h3>
                  <span data-void-type="caption" data-sharing-caption>{deviceBridgeCaption(status()!, k)}</span>
                </div>
                <KindSwitch kind={k} />
              </div>
              <KindLists kind={k} />
            </>
          )}
        </For>
      </div>
    </div>
  );

  const using = (k: Kind) => ofKind(k).filter((d) => isOn(d) && inUse(d)).length;
  const kindState = (k: Kind) => {
    if (!kindOn(status()!, k)) return 'Off';
    if (using(k)) return `${using(k)} in use`;
    const all = ofKind(k);
    return !all.length ? '' : all.some((d) => d.enabled && d.device_id) ? 'Ready' : 'Not shared';
  };
  const KindCard: Component<{ kind: Kind }> = (p) => (
    <void-row class="sharing__card" data-sharing-kind={p.kind}>
      <Icon>{ICON[p.kind]()}</Icon>
      <void-row-text>
        <button type="button" onClick={() => showKind(p.kind)}>{KIND[p.kind].title}</button>
        <Show when={kindState(p.kind)}>
          <span data-void-type="caption" class="sharing__state">
            <Show when={using(p.kind)}><void-status-dot status="online" /></Show>
            {kindState(p.kind)}
          </span>
        </Show>
      </void-row-text>
      <Show when={kindOn(status()!, p.kind)}><span class="sharing__count">{ofKind(p.kind).length}</span></Show>
      <Chevron />
    </void-row>
  );
  const KindCards: Component = () => (
    <SettingsGroup label="Sharing" name="sharing">
      <void-rows>
        <For each={kinds()}>{(k) => <KindCard kind={k} />}</For>
        <Show when={printers.all()}>
          {(all) => (
            <void-row class="sharing__card" data-sharing-kind="printer">
              <Icon><PrinterIcon /></Icon>
              <void-row-text>
                <button type="button" onClick={() => showKind('printer')}>{PRINTERS_TITLE}</button>
                <Show when={printersState(all())}><span data-void-type="caption" class="sharing__state">{printersState(all())}</span></Show>
              </void-row-text>
              <span class="sharing__count">{all().length}</span>
              <Chevron />
            </void-row>
          )}
        </Show>
        <Show when={status()!.shells}><KindCard kind="shell" /></Show>
      </void-rows>
    </SettingsGroup>
  );
  /** The caption only says what isn't as usual: there is little room. */
  const KindPage: Component<{ kind: Kind }> = (p) => (
    <>
      <SettingsGroup label={shareKind(p.kind)}>
        <void-rows>
          <void-row>
            <void-row-text>
              <span>{p.kind === 'browser' ? 'Share with the Fort' : shareKind(p.kind)}</span>
              <Show when={p.kind !== 'shell' && kindOn(status()!, p.kind) && status()!.connection !== 'connected'}>
                <span data-void-type="caption" data-sharing-caption>{deviceBridgeCaption(status()!, p.kind)}</span>
              </Show>
            </void-row-text>
            <KindSwitch kind={p.kind} />
          </void-row>
        </void-rows>
      </SettingsGroup>
      <Show when={p.kind === 'shell'}>
        <span data-void-type="caption" class="sharing__below" data-sharing-caption>{deviceBridgeCaption(status()!, p.kind)}</span>
      </Show>
      <KindLists kind={p.kind} />
    </>
  );
  const DevicePage: Component<{ device: DeviceBridgeDevice }> = (p) => (
    <>
      <SettingsGroup label={nameOf(p.device)}>
        <void-rows>
          <void-row>
            <void-row-text>
              <span>Share with the Fort</span>
              <LastError device={p.device} />
              <Show when={p.device.problem && p.device.problem !== 'no_start' && !inUse(p.device)}><State device={p.device} /></Show>
            </void-row-text>
            <DeviceSwitch device={p.device} />
          </void-row>
          <Show when={canEdit(p.device)}>
            <void-row data-device-who>
              <void-row-text>
                <Show
                  when={whyNot(p.device)}
                  fallback={<button type="button" onClick={() => edit(p.device)}>Who can use it</button>}
                >
                  <span>Who can use it</span>
                </Show>
                <span data-void-type="caption" title={whyNot(p.device)}>{who(p.device)}</span>
              </void-row-text>
              <Show when={whyNot(p.device)} fallback={<Chevron />}>
                <Button label={`Try again: ${nameOf(p.device)}`} onPress={() => retry(p.device)}>Try again</Button>
              </Show>
            </void-row>
          </Show>
        </void-rows>
      </SettingsGroup>
      <Show when={inUse(p.device) || canShareLocally(p.device)}>
        <SettingsGroup label={inUse(p.device) ? 'In use' : 'Share locally'}>
          <void-rows>
            <void-row data-device-use>
              <void-row-text>
                <Show when={inUse(p.device)} fallback={<State device={p.device} />}>
                  <span>In use</span>
                  <Show when={p.device.lease && (named(), holderName(p.device.lease))}>
                    {(holder) => <span data-void-type="caption" class="sharing__state"><void-status-dot status="online" />{holder()}</span>}
                  </Show>
                </Show>
              </void-row-text>
              <UseButton device={p.device} />
            </void-row>
          </void-rows>
        </SettingsGroup>
      </Show>
    </>
  );
  const Narrow: Component = () => (
    <div class="sharing sharing--narrow">
      <Show when={inside()} fallback={<KindCards />}>
        <Show
          when={kind() === 'printer'}
          fallback={
            <Show when={deviceOf(page())} fallback={<For each={shownKind()}>{(k) => <KindPage kind={k} />}</For>}>
              {(d) => <DevicePage device={d()} />}
            </Show>
          }
        >
          <Show when={printerOf(page())} fallback={<Printers />}>{(p) => <PrinterPage printer={p()} printers={printers} />}</Show>
        </Show>
      </Show>
    </div>
  );

  createEffect(
    (): { title: string; device?: DeviceBridgeDevice; printer?: Printer } | null => {
      if (!narrow() || !inside() || !status()) return null;
      const k = kind();
      if (k === 'printer') {
        const printer = printerOf(page());
        return { title: printer?.name ?? PRINTERS_TITLE, printer };
      }
      const device = deviceOf(page());
      return device ? { title: nameOf(device), device } : { title: KIND[k].title };
    },
    (p) => {
      const device = p?.device;
      const printer = p?.printer;
      props.onPage?.(p && {
        title: p.title,
        back: () => { waiting = false; if (device || printer) setPage(null); else setInside(false); },
        remove: device && canRemove(device) ? () => askToRemove(device) : undefined,
        actions: printer && printerActions(printer, printers),
      });
    },
  );

  return (
    <Show when={status()}>
      <Show when={narrow()} fallback={<Wide />}><Narrow /></Show>
      <Show when={edited()}>
        {(d) => (
          <DeviceAccessDialog device={d()} onLoaded={(value) => showGrants(grantsKey(d()), value)} onClose={() => setEditing(null)} />
        )}
      </Show>
      <Show when={printers.all()}><printers.Dialog /></Show>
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
                  <span class="sharing__websites">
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
    </Show>
  );
};

export default SharingSettings;

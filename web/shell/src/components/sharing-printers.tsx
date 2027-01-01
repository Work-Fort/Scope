// SPDX-License-Identifier: Apache-2.0
/**
 * The 3D printers in Settings > Sharing (`sharing-settings.tsx`): the ones on the user's
 * network that they added, each with its connection, what the Fort can do with it, and
 * whether it is shared. What needs an address or an access code, or gives the Fort more, is
 * in a window of the app (`src/printer`), as this page also runs the Fort's services.
 */
import { For, Show, createMemo, createSignal, onSettled, type Component } from 'solid-js';
import { Portal, type JSX } from '@solidjs/web';
import { Button, MenuAction, MoreActions, Search } from '../access/parts';
import { filterBy } from '../lib/lending';
import {
  getPrinters, hostHas, isDesktopApp, listenHost, openAddPrinter, openEditPrinter, openPrinterCode, openReconnectPrinter, PRINTERS_STATUS,
  PRINTERS_STATUS_EVENT, removePrinter, sharePrinter, type Printer, type PrintersStatus, type PrinterState,
} from '../lib/mobile';
import { voidOn } from '../lib/void-events';
import { fortName } from '../stores/services';
import { addToast } from '../stores/toasts';
import SettingsGroup from './settings-group';
import { Chevron } from './sharing-icon';

const STATES: Record<PrinterState, { label: string; color?: 'caution' | 'error' }> = {
  off: { label: 'Not shared' },
  connecting: { label: 'Connecting…' },
  connected: { label: 'Ready' },
  printer_offline: { label: 'Not reachable' },
  printer_access_code: { label: 'Wrong access code', color: 'error' },
  printer_busy: { label: 'Too many programs are connected to the printer' },
  printer_changed: { label: 'A different printer answered', color: 'error' },
  developer_mode_off: { label: 'Developer Mode is off', color: 'caution' },
  fort_offline: { label: 'Fort not reachable' },
  signed_out: { label: 'Sign in to the Fort again' },
  no_service: { label: 'This Fort has no 3D Printers app' },
  not_allowed: { label: 'You may not share printers with this Fort', color: 'error' },
  replaced: { label: 'Shared from another computer' },
};
/** Developer Mode only matters for what the Fort may not do anyway while it just watches. */
const stateOf = (p: Printer) => STATES[p.state === 'developer_mode_off' && !p.allow_control ? 'connected' : p.state];
const can = (p: Printer) => (p.allow_control ? 'Print and stop' : 'Watch only');

export const PRINTERS_TITLE = '3D printers';
const SHARE_PRINTERS = 'Share 3D printers with the Fort';
const STAYS_HERE = 'Printer addresses and access codes stay on this computer.';
export const PrinterIcon = (): JSX.Element => <><rect x="3.5" y="3" width="17" height="18" rx="1" /><path d="M3.5 7h17M12 7v5M9.5 10.5 12 13l2.5-2.5M7.5 17.5h9" /></>;

/** The app's printers, or null where it has none to share. */
export interface Printers {
  all: () => Printer[] | null;
  run: (command: () => Promise<PrintersStatus>) => void;
  askToRemove: (p: Printer) => void;
  Dialog: Component;
}

export function createPrinters(): Printers {
  const [status, setStatus] = createSignal<PrintersStatus | null>(null);
  /** The printer that the question is about. It stays after an answer, as its text shows until the window is gone. */
  const [removing, setRemoving] = createSignal<Printer | null>(null);
  const [asking, setAsking] = createSignal(false);

  onSettled(() => {
    if (!isDesktopApp() || !hostHas(PRINTERS_STATUS)) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listenHost<PrintersStatus>(PRINTERS_STATUS_EVENT, (s) => setStatus(s)).then((fn) => (disposed ? fn() : (unlisten = fn)));
    getPrinters().then((s) => { if (!disposed) setStatus(s); }, (e: unknown) => console.error('printers:', e));
    return () => {
      disposed = true;
      unlisten?.();
    };
  });

  async function run(command: () => Promise<PrintersStatus>) {
    try {
      setStatus(await command());
    } catch (e) {
      console.error('printers:', e);
      addToast('error', 'That did not work. Try again.');
      const now = await getPrinters().catch(() => null);
      if (now) setStatus(now);
    }
  }
  const all = createMemo(() => {
    const s = status();
    return s && [...s.printers].sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
  });
  const asks = () => asking() && !!all()?.some((p) => p.id === removing()?.id);

  const Dialog: Component = () => (
    <Portal>
      <void-dialog size="sm" data-dialog="remove-printer" prop:open={asks()} ref={voidOn('void-dialog', 'void-close', () => setAsking(false))}>
        <void-dialog-title><span class="printer__title">Remove {removing()?.name}?</span></void-dialog-title>
        <void-dialog-description>Its address and access code are deleted from this computer. You can add it again later.</void-dialog-description>
        <void-dialog-actions>
          <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => setAsking(false))}>Cancel</void-button>
          <void-button
            variant="filled" color="caution" data-action="confirm-remove-printer"
            ref={voidOn('void-button', 'void-click', () => {
              const p = removing();
              if (!p || !asks()) return;
              setAsking(false);
              void run(() => removePrinter(p.id));
            })}
          >
            Remove
          </void-button>
        </void-dialog-actions>
      </void-dialog>
    </Portal>
  );
  return { all, run: (command) => void run(command), askToRemove: (p) => { setRemoving(p); setAsking(true); }, Dialog };
}

/** What the card of the printers says in a narrow window. */
export const printersState = (all: Printer[]): string =>
  !all.length ? '' : all.some((p) => p.state === 'connected' || p.state === 'developer_mode_off') ? 'Ready' : 'Not shared';

/** One line: the state, and in a list with room for it the model. Only the state has a color. The end of the model is cut off first. */
const State: Component<{ printer: Printer; short?: boolean }> = (props) => {
  const model = () => (props.short || !props.printer.model ? '' : ` · ${props.printer.model}`);
  /** Its fort, when that isn't the one that is open. */
  const other = () => {
    const p = props.printer;
    return p.shared && p.fort && fortName() && p.fort !== fortName() ? ` · ${p.fort_name || p.fort}` : '';
  };
  return (
    <span data-void-type="caption" class="printer__state" title={stateOf(props.printer).label + model() + other()} data-printer-state>
      <span class="printer__model"><span data-color={stateOf(props.printer).color}>{stateOf(props.printer).label}</span>{model()}</span>
      <Show when={other()}><span class="printer__fort">{other()}</span></Show>
    </span>
  );
};

const ShareSwitch: Component<{ printer: Printer; printers: Printers }> = (props) => (
  <void-switch
    size="sm" aria-label={`Share ${props.printer.name} with the Fort`} prop:checked={props.printer.shared}
    ref={voidOn('void-switch', 'void-change', (e) => {
      const { id, shared } = props.printer;
      // It shows what is so: back to that until the app says otherwise.
      (e.currentTarget as HTMLElement & { checked: boolean }).checked = shared;
      props.printers.run(() => sharePrinter(id, e.detail.checked));
    })}
  />
);

/** The way out of a state that the user can do something about here. */
const Fix: Component<{ printer: Printer; printers: Printers }> = (props) => (
  <>
    <Show when={props.printer.state === 'printer_access_code'}>
      <Button label={`Update code: ${props.printer.name}`} onPress={() => props.printers.run(() => openPrinterCode(props.printer.id))}>Update code</Button>
    </Show>
    <Show when={props.printer.state === 'printer_changed'}>
      <Button label={`Connect again: ${props.printer.name}`} onPress={() => props.printers.run(() => openReconnectPrinter(props.printer.id))}>Connect again</Button>
    </Show>
  </>
);

/** What the three-dot menu of a printer has, in its row or at the top of its page. */
export const printerActions = (p: Printer, printers: Printers) => [
  { value: 'update-code', label: 'Update access code', run: () => printers.run(() => openPrinterCode(p.id)) },
  { value: 'remove', label: 'Remove', run: () => printers.askToRemove(p) },
];

const WideRow: Component<{ printer: Printer; printers: Printers }> = (props) => (
  <div role="row" class="sharing-list__row" data-printer={props.printer.id}>
    <div role="cell" class="sharing-list__name">
      <span>{props.printer.name}</span>
      <State printer={props.printer} />
    </div>
    <Show when={props.printer.shared} fallback={<><div role="cell" /><div role="cell" /></>}>
      <div role="cell" class="sharing-list__who" data-printer-can>{can(props.printer)}</div>
      <div role="cell">
        <Button label={`Edit what the Fort can do with ${props.printer.name}`} onPress={() => props.printers.run(() => openEditPrinter(props.printer.id))}>Edit…</Button>
      </div>
    </Show>
    <div role="cell"><Fix printer={props.printer} printers={props.printers} /></div>
    <div role="cell">
      <MoreActions name={props.printer.name}>
        <For each={printerActions(props.printer, props.printers)} keyed={(a) => a.value}>
          {(a) => <MenuAction value={a().value} onSelect={() => a().run()}>{a().label}</MenuAction>}
        </For>
      </MoreActions>
    </div>
    <div role="cell" class="sharing-list__switch"><ShareSwitch printer={props.printer} printers={props.printers} /></div>
  </div>
);

/** All printers, below a title. `onOpen` shows the page of one in a narrow window. */
export const PrinterList: Component<{ printers: Printers; narrow: boolean; onOpen: (id: string) => void }> = (props) => {
  const [query, setQuery] = createSignal('');
  const all = () => props.printers.all() ?? [];
  const shown = createMemo(() => filterBy(all(), query(), (p) => `${p.name} ${p.model}`));
  return (
    <>
      <Show
        when={!props.narrow}
        fallback={<span data-void-type="caption" data-sharing-caption>{STAYS_HERE}</span>}
      >
        <div class="sharing__head">
          <div class="sharing__title">
            <h3>{SHARE_PRINTERS}</h3>
            <span data-void-type="caption" data-sharing-caption>{STAYS_HERE}</span>
          </div>
        </div>
      </Show>
      <div class="sharing-list" data-printer-list>
        <div class="sharing-list__tools">
          <Show when={all().length}>
            <Search label={`Search ${all().length.toLocaleString('en')} ${all().length === 1 ? 'printer' : 'printers'}`} onInput={setQuery} />
          </Show>
          <Button onPress={() => props.printers.run(openAddPrinter)}>Add printer</Button>
        </div>
        <Show
          when={shown().length}
          fallback={<p class="sharing-list__none" data-device-none>{all().length ? 'No printers match.' : 'No printers. Choose Add printer to add one.'}</p>}
        >
          <Show
            when={!props.narrow}
            fallback={
              <div class="sharing-list__scroll">
                <void-rows>
                  <For each={shown()} keyed={(p) => p.id}>
                    {(p) => (
                      <void-row data-printer={p().id}>
                        <void-row-text>
                          <button type="button" onClick={() => props.onOpen(p().id)}>{p().name}</button>
                          <State printer={p()} short />
                        </void-row-text>
                        <Chevron />
                      </void-row>
                    )}
                  </For>
                </void-rows>
              </div>
            }
          >
            <div class="sharing-list__scroll sharing-list__table sharing-list__table--menu sharing-list__table--printers" role="table" aria-label={PRINTERS_TITLE}>
              <div role="row" class="sharing-list__row sharing-list__head">
                <span role="columnheader">Name</span>
                <span role="columnheader">The Fort can</span>
              </div>
              <For each={shown()} keyed={(p) => p.id}>{(p) => <WideRow printer={p()} printers={props.printers} />}</For>
            </div>
          </Show>
        </Show>
      </div>
    </>
  );
};

/** One printer in a narrow window. */
export const PrinterPage: Component<{ printer: Printer; printers: Printers }> = (props) => {
  const fixable = () => props.printer.state === 'printer_access_code' || props.printer.state === 'printer_changed';
  return (
    <SettingsGroup label={props.printer.name}>
      <void-rows>
        <void-row>
          <void-row-text>
            <span>Share with the Fort</span>
            <Show when={!fixable()} fallback={<span data-void-type="caption">{props.printer.model}</span>}><State printer={props.printer} /></Show>
          </void-row-text>
          <ShareSwitch printer={props.printer} printers={props.printers} />
        </void-row>
        <Show when={fixable()}>
          <void-row data-printer-fix>
            <void-row-text><State printer={props.printer} short /></void-row-text>
            <Fix printer={props.printer} printers={props.printers} />
          </void-row>
        </Show>
        <Show when={props.printer.shared}>
          <void-row data-printer-can>
            <void-row-text>
              <button type="button" onClick={() => props.printers.run(() => openEditPrinter(props.printer.id))}>What the Fort can do</button>
              <span data-void-type="caption">{can(props.printer)}</span>
            </void-row-text>
            <Chevron />
          </void-row>
        </Show>
      </void-rows>
    </SettingsGroup>
  );
};

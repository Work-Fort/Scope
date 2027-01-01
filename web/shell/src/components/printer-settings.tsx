// SPDX-License-Identifier: Apache-2.0
import { For, Show, createSignal, onSettled, type Component } from 'solid-js';
import { Portal } from '@solidjs/web';
import { Button, MenuAction, MoreActions } from '../access/parts';
import {
  controlPrinter, getPrinters, hostHas, isDesktopApp, listenHost, openAddPrinter, PRINTERS_STATUS, PRINTERS_STATUS_EVENT, removePrinter,
  sharePrinter, type Printer, type PrintersStatus, type PrinterState,
} from '../lib/mobile';
import { addToast } from '../stores/toasts';
import { voidOn } from '../lib/void-events';
import SettingsGroup from './settings-group';

const STATES: Record<PrinterState, { label: string; color: 'default' | 'info' | 'success' | 'warning' | 'error' }> = {
  off: { label: 'Not shared', color: 'default' },
  connecting: { label: 'Connecting', color: 'info' },
  connected: { label: 'Connected', color: 'success' },
  printer_offline: { label: 'Printer offline', color: 'warning' },
  printer_access_code: { label: 'Wrong access code', color: 'error' },
  printer_busy: { label: 'Printer busy', color: 'warning' },
  printer_changed: { label: 'Different printer', color: 'error' },
  fort_offline: { label: 'Fort offline', color: 'warning' },
  signed_out: { label: 'Signed out', color: 'warning' },
  no_service: { label: 'Not available', color: 'warning' },
  not_allowed: { label: 'No access', color: 'error' },
  replaced: { label: 'Used elsewhere', color: 'warning' },
};

/**
 * Settings > General (desktop only): the 3D printers on the user's network, each with its
 * connection, whether it is shared with the Fort, and whether the Fort may control it.
 * Adding a printer and allowing control happen in a window of the app, as this page also
 * runs the Fort's services (`src/printer`).
 */
const PrinterSettings: Component = () => {
  const [status, setStatus] = createSignal<PrintersStatus | null>(null);
  const [removing, setRemoving] = createSignal<Printer | null>(null);
  const [asking, setAsking] = createSignal(false);

  onSettled(() => {
    if (!isDesktopApp() || !hostHas(PRINTERS_STATUS)) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listenHost<PrintersStatus>(PRINTERS_STATUS_EVENT, (s) => setStatus(s)).then((fn) => (disposed ? fn() : (unlisten = fn)));
    getPrinters().then((s) => !disposed && setStatus(s), (e: unknown) => console.error('printers:', e));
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
      addToast('error', 'Something went wrong.');
      const now = await getPrinters().catch(() => null);
      if (now) setStatus(now);
    }
  }

  /**
   * A switch shows what is so, not what was asked: it goes back to `now` until the app
   * says otherwise. Control, for one, is only turned on in the app's window.
   */
  function flip(e: Event, now: boolean, command: () => Promise<PrintersStatus>) {
    (e.currentTarget as HTMLElement & { checked: boolean }).checked = now;
    void run(command);
  }

  function confirmRemove() {
    const p = removing();
    setAsking(false);
    if (p) void run(() => removePrinter(p.id));
  }

  return (
    <Show when={status()}>
      {(s) => (
        <>
          <SettingsGroup label="3D Printers" heading name="printers">
            <void-rows>
              <For each={s().printers} keyed={(p: Printer) => p.id}>
                {(p) => (
                  <>
                    <void-row class="device-bridge__phone" data-printer={p().id}>
                      <void-row-text>
                        <span class="printer__name">{p().name}</span>
                        <Show when={p().shared && p().fort_name}>
                          <span data-void-type="caption" data-printer-fort>{p().fort_name}</span>
                        </Show>
                      </void-row-text>
                      <void-actions>
                        <void-state color={STATES[p().state].color} data-printer-state>{STATES[p().state].label}</void-state>
                        <MoreActions name={p().name}>
                          <Show when={p().shared}>
                            <MenuAction value="disconnect" onSelect={() => void run(() => sharePrinter(p().id, false))}>Disconnect</MenuAction>
                          </Show>
                          <MenuAction value="remove" destructive onSelect={() => { setRemoving(p()); setAsking(true); }}>Remove</MenuAction>
                        </MoreActions>
                      </void-actions>
                      <void-switch
                        size="sm" aria-label={`Share ${p().name}`} prop:checked={p().shared}
                        ref={voidOn('void-switch', 'void-change', (e) => flip(e, p().shared, () => sharePrinter(p().id, e.detail.checked)))}
                      >
                        Share
                      </void-switch>
                    </void-row>
                    <Show when={p().shared}>
                      <void-row data-printer-control={p().id}>
                        <void-row-text>
                          <span>Allow control</span>
                          <span data-void-type="caption">
                            Read-only until turned on. Turning this on lets your Fort send prints and stop the printer.
                          </span>
                        </void-row-text>
                        <void-switch
                          size="sm" aria-label={`Allow control of ${p().name}`} prop:checked={p().allow_control}
                          ref={voidOn('void-switch', 'void-change', (e) => flip(e, p().allow_control, () => controlPrinter(p().id, e.detail.checked)))}
                        />
                      </void-row>
                    </Show>
                  </>
                )}
              </For>
              <void-row data-add-printer>
                <void-row-text>
                  <span data-void-type="caption">Printer addresses and access codes stay on this computer.</span>
                </void-row-text>
                <void-actions>
                  <Button onPress={() => void run(openAddPrinter)}>Add printer</Button>
                </void-actions>
              </void-row>
            </void-rows>
          </SettingsGroup>
          <Portal>
            <void-dialog
              size="sm" data-dialog="remove-printer" prop:open={asking() && s().printers.some((p) => p.id === removing()?.id)}
              ref={voidOn('void-dialog', 'void-close', () => setAsking(false))}
            >
              <void-dialog-title>Remove {removing()?.name}?</void-dialog-title>
              <void-dialog-actions>
                <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => setAsking(false))}>Cancel</void-button>
                <void-button variant="filled" color="error" data-action="confirm-remove" ref={voidOn('void-button', 'void-click', confirmRemove)}>
                  Remove
                </void-button>
              </void-dialog-actions>
            </void-dialog>
          </Portal>
        </>
      )}
    </Show>
  );
};

export default PrinterSettings;

import { Show, createSignal, onSettled, type Component } from 'solid-js';
import { getDesktopPrefs, isTauriDesktop, setCloseToTray, type DesktopPrefs } from '../lib/mobile';
import { addToast } from '../stores/toasts';
import { voidOn } from '../lib/void-events';

/** Caption under the switch: why closing does what it does. */
export function trayCaption(prefs: DesktopPrefs): string {
  if (!prefs.tray) return 'No tray icon is available here, so closing the window quits WorkFort.';
  if (prefs.background) {
    return 'WorkFort runs as a background service, so closing the window always keeps it in the tray. Quit it from the tray menu.';
  }
  return prefs.close_to_tray
    ? 'Closing the window keeps WorkFort and its notifications running. Quit it from the tray menu.'
    : 'Closing the window quits WorkFort.';
}

/**
 * Settings > General (desktop only): "Keep running in the tray" (close to
 * tray). Hidden until the desktop app answers, and in the browser and Android.
 */
const TraySettings: Component = () => {
  const [prefs, setPrefs] = createSignal<DesktopPrefs | null>(null);

  onSettled(() => {
    if (!isTauriDesktop()) return;
    getDesktopPrefs()
      .then((p) => setPrefs(p))
      .catch(() => setPrefs(null));
  });

  async function change(closeToTray: boolean) {
    const before = prefs();
    if (!before) return;
    setPrefs({ ...before, close_to_tray: closeToTray });
    try {
      await setCloseToTray(closeToTray);
    } catch {
      setPrefs(before);
      addToast('error', 'Could not save the tray setting');
    }
  }

  return (
    <Show when={prefs()}>
      {(p) => (
        <void-row data-tray-settings>
          <void-row-text>
            <span>Keep running in the tray</span>
            <span data-void-type="caption" data-tray-caption>{trayCaption(p())}</span>
          </void-row-text>
          <void-switch
            size="sm"
            aria-label="Keep running in the tray"
            prop:checked={p().tray && (p().close_to_tray || p().background)}
            prop:disabled={!p().tray || p().background}
            ref={voidOn('void-switch', 'void-change', (e) => void change(e.detail.checked))}
          />
        </void-row>
      )}
    </Show>
  );
};

export default TraySettings;

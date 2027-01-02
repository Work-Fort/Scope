import { dismissTopOverlay, onOverlayStackChange, openOverlayCount } from '@voidable/ui';

/** Long enough for an overlay to close, or for its `void-close` handler to open a question. */
const SETTLE_MS = 50;

const settled = () => new Promise<void>((resolve) => setTimeout(resolve, SETTLE_MS));

/** Resolves once at most `count` overlays are open. */
const countDownTo = (count: number) =>
  new Promise<void>((resolve) => {
    const stop = onOverlayStackChange((now) => {
      if (now > count) return;
      stop();
      resolve();
    });
  });

/**
 * Closes every open overlay (picture viewers, dialogs, menus, also those of
 * service UIs), topmost first, each as Escape does. One that asks about unsaved
 * text is waited for until the user has answered. Returns false when one stays open.
 */
export async function closeOverlays(): Promise<boolean> {
  for (let before = openOverlayCount(); before > 0; before = openOverlayCount()) {
    dismissTopOverlay();
    await settled();
    if (openOverlayCount() > before) {
      await countDownTo(before);
      await settled();
    }
    if (openOverlayCount() >= before) return false;
  }
  return true;
}

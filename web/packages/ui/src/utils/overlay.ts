/**
 * Lightweight overlay utility for focus trapping and backdrop management.
 * Used by wf-dialog, wf-drawer, wf-tooltip, and wf-popover.
 *
 * ## Why not Lion's OverlayMixin?
 *
 * Lion's OverlayMixin and OverlayController are designed around shadow DOM
 * slot-based architecture:
 *
 * 1. **Slot expectations**: OverlayMixin looks for `slot="invoker"`,
 *    `slot="content"`, and `slot="backdrop"` children projected via shadow DOM.
 *    Our components use light DOM (`createRenderRoot() → this`), so slots are
 *    not available.
 *
 * 2. **DOM rearrangement**: OverlayController wraps content in a `<dialog>`
 *    element and moves nodes via `rearrangeNodes()`. This breaks our CSS
 *    class-based styling (e.g. `.wf-dialog--open`, `.wf-dialog__panel`) because
 *    the content gets relocated away from the host element.
 *
 * 3. **shadowRoot dependency**: `_overlayContentWrapperNode` accesses
 *    `this.shadowRoot?.querySelector('#overlay-content-node-wrapper')`, which
 *    returns undefined in light DOM mode.
 *
 * 4. **Popper.js coupling**: Local overlays (tooltip, popover) use Popper.js
 *    for positioning, but our CSS already handles positioning via
 *    `position: absolute` on content elements.
 *
 * These are not individual bugs but fundamental architectural assumptions in
 * Lion's overlay system. The custom utilities here are intentionally minimal
 * (~80 lines) and well-tested. If Lion adds light DOM overlay support in a
 * future version, this file can be removed.
 *
 * Investigated: 2026-03-14, Lion @0.16.1
 */

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Trap focus within a container element.
 * Returns a cleanup function that removes the event listener.
 */
export function trapFocus(container: HTMLElement): () => void {
  const handler = (e: KeyboardEvent) => {
    if (e.key !== 'Tab') return;

    const focusable = Array.from(
      container.querySelectorAll(FOCUSABLE_SELECTOR),
    ) as HTMLElement[];
    if (focusable.length === 0) return;

    const first = focusable[0];
    const last = focusable[focusable.length - 1];

    if (e.shiftKey) {
      if (document.activeElement === first) {
        e.preventDefault();
        last.focus();
      }
    } else {
      if (document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  container.addEventListener('keydown', handler);
  return () => container.removeEventListener('keydown', handler);
}

/**
 * Create and append a backdrop element to document.body.
 * Returns the backdrop element. Caller is responsible for removal.
 */
export function createBackdrop(onClick?: () => void): HTMLDivElement {
  const backdrop = document.createElement('div');
  backdrop.classList.add('wf-overlay-backdrop');
  if (onClick) {
    backdrop.addEventListener('click', onClick);
  }
  document.body.appendChild(backdrop);
  return backdrop;
}

/**
 * Remove a backdrop element from the DOM.
 */
export function removeBackdrop(backdrop: HTMLDivElement): void {
  backdrop.remove();
}

/**
 * Listen for Escape key on a target element.
 * Returns a cleanup function.
 */
export function onEscape(
  target: HTMLElement | Document,
  callback: () => void,
): () => void {
  const handler = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      callback();
    }
  };
  target.addEventListener('keydown', handler as EventListener);
  return () => target.removeEventListener('keydown', handler as EventListener);
}

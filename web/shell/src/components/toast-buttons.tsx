import { Show, type Component } from 'solid-js';
import { voidOn } from '../lib/void-events';

/**
 * The buttons of a toast, banner or alert: Dismiss, and what else it offers.
 * Goes last inside a `<void-toast>`, whose `void-close` tells of the dismissal.
 */
const ToastButtons: Component<{ action?: string; onAction?: () => void }> = (props) => (
  <>
    <void-toast-actions>
      <void-button
        class="toast-dismiss"
        variant="outline"
        ref={voidOn('void-button', 'void-click', (e) =>
          (e.currentTarget as HTMLElement).closest('void-toast')?.close())}
      >
        Dismiss
      </void-button>
      <Show when={props.action && props.onAction}>
        <void-button variant="filled" ref={voidOn('void-button', 'void-click', () => props.onAction?.())}>
          {props.action}
        </void-button>
      </Show>
    </void-toast-actions>
    {/* Not shown. Voidable closes a toast by right-click, swipe or two-finger tap only when it has this part. */}
    <void-toast-close hidden>
      <button type="button" aria-label="Dismiss" />
    </void-toast-close>
  </>
);

export default ToastButtons;

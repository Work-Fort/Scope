// SPDX-License-Identifier: Apache-2.0
/**
 * The permission editor as a Module Federation module, `shell/permission-editor`,
 * for apps that show their own permissions. See docs/frontend/permission-editor.md.
 * It is only an adapter: which build of the editor a fort gets is decided in
 * `lib/shared-ui.ts`, as for the Access pages.
 */
import { render } from '@solidjs/web';
import { AccessSurface } from './surface';

export interface PermissionEditorProps {
  /** Name of the active fort: `fort` from the app's own mount props. */
  fort: string;
  /** Name of the service, as in its `/ui/health` manifest. */
  service: string;
}

const mounted = new WeakMap<HTMLElement, () => void>();

/** Shows the editor in `el`. Mounting again replaces what is there, also when that is still loading. */
export function mount(el: HTMLElement, { fort, service }: PermissionEditorProps): void {
  unmount(el);
  mounted.set(el, render(() => <AccessSurface view={{ fort, service }} />, el));
}
export function unmount(el: HTMLElement): void {
  const dispose = mounted.get(el);
  mounted.delete(el);
  dispose?.();
}

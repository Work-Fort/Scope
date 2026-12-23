// SPDX-License-Identifier: Apache-2.0
/**
 * The permission editor as a Module Federation module, `shell/permission-editor`,
 * for apps that show their own permissions. See docs/frontend/permission-editor.md.
 */
import { createSignal, Show } from 'solid-js';
import { render } from '@solidjs/web';
import { fetchServices } from '../lib/api';
import { policyBase, servesPolicy } from './api';
import { PermissionEditor } from './editor';
import { Banner } from './parts';
import { errorText } from './state';

export interface PermissionEditorProps {
  /** Name of the active fort: `fort` from the app's own mount props. */
  fort: string;
  /** Name of the service, as in its `/ui/health` manifest. */
  service: string;
}

const mounted = new WeakMap<HTMLElement, () => void>();

const Embedded = (props: PermissionEditorProps) => {
  const [found, setFound] = createSignal<{ base: string; label: string } | null>(null);
  const [error, setError] = createSignal('');
  fetchServices(props.fort).then(({ services }) => {
    const service = services.find((s) => s.name === props.service);
    const base = service && policyBase(props.fort, { ...service, enabled: true });
    if (service && base && servesPolicy({ ...service, enabled: true })) setFound({ base, label: service.label });
    else setError('This service doesn’t share its permissions with Scope.');
  }, (e) => setError(errorText(e)));
  return (
    <div class="access">
      <Show when={error()}><Banner color="error">{error()}</Banner></Show>
      <Show when={found()}>{(s) => <PermissionEditor fort={props.fort} base={s().base} label={s().label} />}</Show>
    </div>
  );
};

/** Shows the editor in `el`. Mounting again replaces what is there. */
export function mount(el: HTMLElement, props: PermissionEditorProps): void {
  unmount(el);
  mounted.set(el, render(() => <Embedded {...props} />, el));
}
export function unmount(el: HTMLElement): void {
  mounted.get(el)?.();
  mounted.delete(el);
}

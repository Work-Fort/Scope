// SPDX-License-Identifier: Apache-2.0
import { For, Show, createSignal, untrack, type Component } from 'solid-js';
import { AdminApiError } from '../lib/admin-services';
import {
  addCatalogSource,
  changeCatalogSource,
  isUnencrypted,
  removeCatalogSource,
  sourceUrlProblem,
  type CatalogSource,
  type SourceCatalog,
} from '../lib/catalog-sources';
import { voidOn } from '../lib/void-events';
import { addToast } from '../stores/toasts';

const reason = (e: unknown) => (e instanceof AdminApiError ? e.message : 'Could not reach the fort.');

/** The window for a new source, or for the one in `source`. */
export const SourceDialog: Component<{
  fort: string;
  source?: CatalogSource;
  onClose: () => void;
  onSaved: () => void;
}> = (props) => {
  const before = untrack(() => props.source);
  const [name, setName] = createSignal(before?.name ?? '');
  const [url, setUrl] = createSignal(before?.url ?? '');
  const [tried, setTried] = createSignal(false);
  /** Why the fort refused the address or the whole source. */
  const [refused, setRefused] = createSignal<{ url?: string; other?: string }>({});
  const [saving, setSaving] = createSignal(false);

  const nameError = () => (tried() && !name().trim() ? 'Required' : undefined);
  const urlError = () => (tried() && sourceUrlProblem(url())) || refused().url || undefined;

  async function save(e?: Event) {
    e?.preventDefault();
    setTried(true);
    setRefused({});
    const next = { name: name().trim(), url: url().trim() };
    if (saving() || !next.name || sourceUrlProblem(next.url)) return;
    setSaving(true);
    try {
      if (before) {
        const change = {
          ...(next.name !== before.name && { name: next.name }),
          ...(next.url !== before.url && { url: next.url }),
        };
        if (Object.keys(change).length > 0) await changeCatalogSource(props.fort, before.id, change);
      } else {
        await addCatalogSource(props.fort, next);
      }
      props.onSaved();
    } catch (err) {
      // 409: another source has the address.
      setRefused(err instanceof AdminApiError && err.status === 409 ? { url: err.message } : { other: reason(err) });
    } finally {
      setSaving(false);
    }
  }

  return (
    <void-dialog
      size="md"
      hide-close
      class="source-dialog"
      prop:open={true}
      ref={voidOn('void-dialog', 'void-close', () => props.onClose())}
      data-source-dialog
    >
      <void-dialog-title>{before ? 'Edit source' : 'Add source'}</void-dialog-title>
      <void-dialog-body>
        <form class="custom-app-form" onSubmit={save} novalidate>
          <void-field label="Name" error={nameError()}>
            <void-input name="name" maxlength={128} autocomplete="off" prop:value={name()} ref={voidOn('void-input', 'void-input', (e) => setName(e.detail.value))} data-source-field="name" />
          </void-field>
          <void-field label="Address" error={urlError()}>
            <void-input
              type="url"
              inputmode="url"
              name="url"
              autocapitalize="none"
              autocomplete="off"
              spellcheck="false"
              prop:value={url()}
              ref={voidOn('void-input', 'void-input', (e) => {
                setUrl(e.detail.value);
                setRefused({});
              })}
              data-source-field="url"
            />
          </void-field>
          <Show when={isUnencrypted(url())}>
            <p class="source-dialog__warning" role="status" data-source-unencrypted>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 4 2.8 20h18.4zM12 10v4.5M12 17.3v.01" />
              </svg>
              <span>This address is not encrypted. Someone on the network could change the apps you get. Use it only on a network you trust.</span>
            </p>
          </Show>
          <Show when={refused().other}>
            <void-alert color="error" data-source-refused>
              <void-alert-description>{refused().other}</void-alert-description>
            </void-alert>
          </Show>
          <button type="submit" hidden />
        </form>
      </void-dialog-body>
      <void-dialog-actions>
        <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => props.onClose())} data-action="cancel-source">Cancel</void-button>
        <void-button variant="filled" prop:disabled={saving()} ref={voidOn('void-button', 'void-click', () => void save())} data-action="save-source">
          {before ? 'Save' : 'Add source'}
        </void-button>
      </void-dialog-actions>
    </void-dialog>
  );
};

const appCount = (n: number) => (n === 1 ? '1 app' : `${n} apps`);

/** The fort's app sources, for the super admins who may change them. */
const AppSources: Component<{
  fort: string;
  catalogs: SourceCatalog[];
  onEdit: (source: CatalogSource) => void;
  onRefresh: (source: CatalogSource) => void;
  /** The list changed. */
  onChanged: () => void;
}> = (props) => {
  const [removing, setRemoving] = createSignal<CatalogSource | null>(null);
  const [busy, setBusy] = createSignal(false);

  async function remove() {
    const source = removing();
    if (!source || busy()) return;
    setBusy(true);
    try {
      await removeCatalogSource(props.fort, source.id);
      setRemoving(null);
      props.onChanged();
    } catch (e) {
      addToast('error', reason(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Show
        when={props.catalogs.length > 0}
        fallback={
          <void-empty bordered data-sources-empty>
            <h3>No sources</h3>
            <p>Add a source to get apps for this Fort.</p>
          </void-empty>
        }
      >
        <void-card variant="bordered" class="app-sources">
          <void-card-body>
            <void-rows>
              <For each={props.catalogs} keyed={(c) => c.source.id}>
                {(c) => (
                  <void-row data-source={c().source.id}>
                    <void-row-text>
                      <strong>{c().source.name}</strong>
                      <span class="app-sources__url">{c().source.url}</span>
                    </void-row-text>
                    <void-actions>
                      <Show
                        when={c().error === undefined}
                        fallback={<void-state color="error" title={c().error} data-source-failed>Could not load</void-state>}
                      >
                        <span class="app-sources__count" data-source-count>{c().catalog ? appCount(c().apps.length) : 'Loading'}</span>
                      </Show>
                      <void-dropdown-menu align="end">
                        <void-dropdown-menu-trigger>
                          <void-button variant="outline" aria-label={`Actions for ${c().source.name}`} data-action="source-menu">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                              <circle cx="5" cy="12" r="2" />
                              <circle cx="12" cy="12" r="2" />
                              <circle cx="19" cy="12" r="2" />
                            </svg>
                          </void-button>
                        </void-dropdown-menu-trigger>
                        <void-dropdown-menu-content>
                          <void-dropdown-menu-item value="edit" ref={voidOn('void-dropdown-menu-item', 'void-select', () => props.onEdit(c().source))}>Edit</void-dropdown-menu-item>
                          <void-dropdown-menu-item value="refresh" ref={voidOn('void-dropdown-menu-item', 'void-select', () => props.onRefresh(c().source))}>Refresh</void-dropdown-menu-item>
                          <void-dropdown-menu-separator />
                          <void-dropdown-menu-item value="remove" destructive ref={voidOn('void-dropdown-menu-item', 'void-select', () => setRemoving(c().source))}>Remove</void-dropdown-menu-item>
                        </void-dropdown-menu-content>
                      </void-dropdown-menu>
                    </void-actions>
                  </void-row>
                )}
              </For>
            </void-rows>
          </void-card-body>
        </void-card>
      </Show>

      <void-dialog
        size="sm"
        prop:open={!!removing()}
        ref={voidOn('void-dialog', 'void-close', () => setRemoving(null))}
        data-remove-source-dialog
      >
        <void-dialog-title>Remove {removing()?.name}?</void-dialog-title>
        <void-dialog-description>Its apps leave the Catalog. Installed apps stay.</void-dialog-description>
        <void-dialog-actions>
          <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => setRemoving(null))}>Cancel</void-button>
          <void-button variant="filled" color="error" prop:disabled={busy()} ref={voidOn('void-button', 'void-click', () => void remove())} data-action="confirm-remove-source">Remove</void-button>
        </void-dialog-actions>
      </void-dialog>
    </>
  );
};

export default AppSources;

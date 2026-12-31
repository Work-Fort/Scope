import { Show, createSignal, type Component } from 'solid-js';
import { DEFAULT_CATALOG_URL } from '../lib/app-catalog';
import { formatHostDate } from '../lib/time-zone';
import { voidOn } from '../lib/void-events';
import { catalogError, catalogLoading, catalogUpdatedAt, catalogUrl, changeCatalogUrl } from '../stores/catalog';

/** Settings > General: where the App Store gets its list of apps, and when that list was last updated. */
const CatalogSourceSettings: Component = () => {
  const [editing, setEditing] = createSignal(false);
  const [draft, setDraft] = createSignal('');
  const [invalid, setInvalid] = createSignal('');

  const edit = () => {
    setDraft(catalogUrl());
    setInvalid('');
    setEditing(true);
  };
  const save = (url: string) => {
    const problem = changeCatalogUrl(url);
    setInvalid(problem);
    if (!problem) setEditing(false);
  };
  const state = () => {
    if (catalogLoading()) return 'Loading…';
    if (catalogError()) return 'Could not load the catalog';
    const at = catalogUpdatedAt();
    return at ? `Last updated ${formatHostDate(at, { year: 'numeric', month: 'numeric', day: 'numeric' })}` : '';
  };

  return (
    <void-row class="catalog-source" data-catalog-source>
      <Show
        when={editing()}
        fallback={
          <>
            <void-row-text>
              <span>Catalog source</span>
              <span data-void-type="caption" class="catalog-source__url" data-catalog-source-url>{catalogUrl()}</span>
              <Show when={state()}>
                <span data-void-type="caption" role="status" data-catalog-source-state>{state()}</span>
              </Show>
            </void-row-text>
            <void-button size="sm" variant="outline" aria-label="Change catalog source" ref={voidOn('void-button', 'void-click', edit)} data-action="catalog-source-edit">
              Change
            </void-button>
          </>
        }
      >
        <form class="catalog-source__form" data-form="catalog-source" onSubmit={(e) => { e.preventDefault(); save(draft()); }}>
          <void-field label="Catalog source" error={invalid() || undefined}>
            <void-input
              type="text"
              inputmode="url"
              autocapitalize="none"
              spellcheck="false"
              prop:value={draft()}
              ref={voidOn('void-input', 'void-input', (e) => setDraft(e.detail.value))}
              data-catalog-url
            />
            <void-field-helper>Fetched by this browser. Use your own catalog.json v1 to list private apps.</void-field-helper>
          </void-field>
          <void-actions>
            <void-button size="sm" variant="outline" ref={voidOn('void-button', 'void-click', () => setEditing(false))} data-action="catalog-source-cancel">Cancel</void-button>
            <Show when={catalogUrl() !== DEFAULT_CATALOG_URL}>
              <void-button size="sm" variant="outline" ref={voidOn('void-button', 'void-click', () => save(''))} data-action="catalog-source-reset">Use default</void-button>
            </Show>
            <void-button size="sm" variant="filled" type="submit" data-action="catalog-source-save">Save</void-button>
          </void-actions>
        </form>
      </Show>
    </void-row>
  );
};

export default CatalogSourceSettings;

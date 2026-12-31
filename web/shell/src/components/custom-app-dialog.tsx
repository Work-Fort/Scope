import { Show, createSignal, untrack, type Component } from 'solid-js';
import {
  AdminApiError,
  probeService,
  registerService,
  updateService,
  type ProbeResult,
  type ServiceRecord,
  type ServiceSpec,
} from '../lib/admin-services';
import { DEFAULT_HEALTH_PATH, SERVICE_NAME_RE, isHttpUrl } from '../lib/app-catalog';
import type { CatalogInstall } from '../lib/catalog-installs';
import { voidOn } from '../lib/void-events';

/** Starting values for the form: a record to edit, or a catalog app to register. */
export interface CustomAppInitial {
  record?: ServiceRecord;
  spec?: Partial<ServiceSpec>;
  /** The catalog entry that `spec` comes from. */
  source?: Pick<CatalogInstall, 'catalog' | 'id' | 'name'>;
}

interface Props {
  fort: string;
  open: boolean;
  initial: CustomAppInitial;
  onClose: () => void;
  /** Called after Pylon stored the service. */
  onSaved: (record: ServiceRecord) => void | Promise<void>;
}

type Fields = Required<Pick<ServiceSpec, 'name' | 'url'>> & {
  probe_url: string;
  health_path: string;
  label: string;
  route: string;
  display: string;
};

function fieldsFrom(initial: CustomAppInitial): Fields {
  const s = { ...initial.spec, ...initial.record };
  return {
    name: s.name ?? '',
    url: s.url ?? '',
    probe_url: s.probe_url ?? '',
    health_path: s.health_path ?? '',
    label: s.label ?? '',
    route: s.route ?? '',
    display: s.display ?? '',
  };
}

/** Field problems, by field name. */
export function validateCustomApp(f: Fields): Partial<Record<keyof Fields, string>> {
  const errors: Partial<Record<keyof Fields, string>> = {};
  if (!f.url.trim()) errors.url = 'Required';
  else if (!isHttpUrl(f.url.trim())) errors.url = 'Use an http:// or https:// URL';
  if (f.probe_url.trim() && !isHttpUrl(f.probe_url.trim())) errors.probe_url = 'Use an http:// or https:// URL';
  if (f.health_path.trim() && !f.health_path.trim().startsWith('/')) errors.health_path = 'Start with /';
  if (f.name.trim() && !SERVICE_NAME_RE.test(f.name.trim())) {
    errors.name = 'Lowercase letters, digits and dashes, starting with a letter or digit';
  }
  if (f.route.trim() && !f.route.trim().startsWith('/')) errors.route = 'Start with /';
  return errors;
}

/**
 * Add or edit a custom app: Pylon `v0.13.0` probes the URL first (`Probe`),
 * then stores it with `?wait=true` so it is listed at once.
 */
const CustomAppDialog: Component<Props> = (props) => {
  const editing = () => !!props.initial.record;
  const [fields, setFields] = createSignal<Fields>(fieldsFrom(untrack(() => props.initial)));
  const [probe, setProbe] = createSignal<ProbeResult | null>(null);
  const [probing, setProbing] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal('');
  const [touched, setTouched] = createSignal(false);

  const errors = () => (touched() ? validateCustomApp(fields()) : {});
  const set = (key: keyof Fields) => (value: string) => setFields((f) => ({ ...f, [key]: value }));
  const input = (key: keyof Fields) => voidOn('void-input', 'void-input', (e) => set(key)(e.detail.value));

  async function handleProbe() {
    setError('');
    const f = fields();
    if (!f.url.trim() && !f.probe_url.trim()) {
      setTouched(true);
      return;
    }
    setProbing(true);
    try {
      const result = await probeService(props.fort, {
        url: f.url,
        probe_url: f.probe_url,
        health_path: f.health_path,
      });
      setProbe(result);
      const m = result.manifest;
      if (result.connected && m) {
        setFields((cur) => ({
          ...cur,
          name: cur.name.trim() || (m.name && SERVICE_NAME_RE.test(m.name) ? m.name : cur.name),
          label: cur.label.trim() || m.label || cur.label,
          route: cur.route.trim() || m.route || cur.route,
          display: cur.display.trim() || m.display || cur.display,
        }));
      }
    } catch (e) {
      setProbe(null);
      setError(e instanceof AdminApiError ? e.message : 'Could not reach the fort');
    } finally {
      setProbing(false);
    }
  }

  async function handleSave(e?: Event) {
    e?.preventDefault();
    setTouched(true);
    setError('');
    if (Object.keys(validateCustomApp(fields())).length > 0) return;
    setSaving(true);
    try {
      const spec: ServiceSpec = { ...fields() };
      const rec = props.initial.record;
      const saved = rec ? await updateService(props.fort, rec.id, spec) : await registerService(props.fort, spec);
      await props.onSaved(saved);
    } catch (err) {
      setError(err instanceof AdminApiError ? err.message : 'Could not reach the fort');
    } finally {
      setSaving(false);
    }
  }

  return (
    <void-dialog
      size="md"
      class="app-store-dialog"
      prop:open={props.open}
      ref={voidOn('void-dialog', 'void-close', () => props.onClose())}
    >
      <void-dialog-title>{editing() ? `Edit ${props.initial.record?.label || props.initial.record?.name}` : 'Add custom app'}</void-dialog-title>
      <void-dialog-description>
        Register a running app with this fort. Probe it first to check its {DEFAULT_HEALTH_PATH} manifest.
      </void-dialog-description>
      <void-dialog-body>
        <form class="custom-app-form" onSubmit={handleSave} novalidate>
          <void-field label="App URL" error={errors().url} required>
            <void-input
              type="url"
              inputmode="url"
              autocapitalize="none"
              name="url"
              placeholder="http://my-app:8080"
              prop:value={fields().url}
              ref={input('url')}
              data-field="url"
            />
            <void-field-helper>Where Pylon reaches the app, e.g. http://my-app:8080</void-field-helper>
          </void-field>
          <div class="custom-app-form__pair">
            <void-field label="Probe URL" error={errors().probe_url}>
              <void-input type="url" inputmode="url" autocapitalize="none" name="probe_url" prop:value={fields().probe_url} ref={input('probe_url')} data-field="probe_url" />
              <void-field-helper>Optional; defaults to the app URL</void-field-helper>
            </void-field>
            <void-field label="Health path" error={errors().health_path}>
              <void-input autocapitalize="none" name="health_path" placeholder={DEFAULT_HEALTH_PATH} prop:value={fields().health_path} ref={input('health_path')} data-field="health_path" />
              <void-field-helper>Optional; defaults to {DEFAULT_HEALTH_PATH}</void-field-helper>
            </void-field>
          </div>

          <div class="custom-app-form__probe">
            <void-button
              size="sm"
              variant="outline"
              prop:disabled={probing()}
              ref={voidOn('void-button', 'void-click', () => void handleProbe())}
              data-action="probe"
            >
              {probing() ? 'Probing…' : 'Probe'}
            </void-button>
            <Show when={probe()}>
              {(r) => (
                <dl class="custom-app-form__probe-result" data-probe-result>
                  <div>
                    <dt>Connected</dt>
                    <dd>
                      <void-badge size="sm" color={r().connected ? 'success' : 'error'}>{r().connected ? 'Yes' : 'No'}</void-badge>
                    </dd>
                  </div>
                  <div>
                    <dt>Status code</dt>
                    <dd data-probe="status_code">{r().status_code ?? 'Not available'}</dd>
                  </div>
                  <Show when={r().connected}>
                    <div>
                      <dt>UI</dt>
                      <dd>{r().ui ? 'Yes' : 'No (headless)'}</dd>
                    </div>
                  </Show>
                  <Show when={r().error}>
                    <div class="custom-app-form__probe-error">
                      <dt>Error</dt>
                      <dd data-probe="error">{r().error}</dd>
                    </div>
                  </Show>
                </dl>
              )}
            </Show>
          </div>

          <div class="custom-app-form__pair">
            <void-field label="Name" error={errors().name}>
              <void-input autocapitalize="none" name="name" placeholder="my-app" prop:value={fields().name} ref={input('name')} data-field="name" />
              <void-field-helper>Service slug; leave empty to use the app's manifest</void-field-helper>
            </void-field>
            <void-field label="Label">
              <void-input name="label" placeholder="My App" prop:value={fields().label} ref={input('label')} data-field="label" />
              <void-field-helper>Shown in the app launcher</void-field-helper>
            </void-field>
          </div>
          <div class="custom-app-form__pair">
            <void-field label="Route" error={errors().route}>
              <void-input autocapitalize="none" name="route" placeholder="/my-app" prop:value={fields().route} ref={input('route')} data-field="route" />
              <void-field-helper>Shell path, e.g. /my-app</void-field-helper>
            </void-field>
            <void-field label="Display">
              <void-select>
                <select name="display" aria-label="Display" value={fields().display} onChange={(e) => set('display')(e.currentTarget.value)}>
                  <option value="">From manifest</option>
                  <option value="nav">Navigation</option>
                  <option value="menu">Menu</option>
                </select>
              </void-select>
            </void-field>
          </div>

          <Show when={error()}>
            <void-alert color="error" data-save-error>
              <void-alert-description>{error()}</void-alert-description>
            </void-alert>
          </Show>
          <button type="submit" hidden />
        </form>
      </void-dialog-body>
      <void-dialog-actions>
        <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => props.onClose())}>Cancel</void-button>
        <void-button
          variant="filled"
          prop:disabled={saving()}
          ref={voidOn('void-button', 'void-click', () => void handleSave())}
          data-action="save"
        >
          {saving() ? 'Saving…' : editing() ? 'Save' : 'Register'}
        </void-button>
      </void-dialog-actions>
    </void-dialog>
  );
};

export default CustomAppDialog;

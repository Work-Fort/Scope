import { For, Show, createMemo, createSignal, untrack, type Component } from 'solid-js';
import { type CatalogApp, type CompatibilityIssue } from '../lib/app-catalog';
import {
  appLauncherBackend,
  applyOidcContext,
  generateDeploy,
  initialDeployInputs,
  random32,
  validateDeployInputs,
  type DeployInputs,
  type FortOidcContext,
} from '../lib/app-deploy';
import { voidOn } from '../lib/void-events';
import AppIcon from './app-icon';

interface Props {
  fort: string;
  app: CatalogApp;
  open: boolean;
  issues: CompatibilityIssue[];
  installed: boolean;
  /** False for a non-operator: the register step is hidden. */
  canManage: boolean;
  onClose: () => void;
  /** Opens the custom app form prefilled for this app. */
  onRegister: (app: CatalogApp, url: string) => void;
}

const OIDC_STORAGE_PREFIX = 'workfort:app-store:oidc:';

function loadOidc(fort: string): Partial<FortOidcContext> {
  try {
    const raw = localStorage.getItem(OIDC_STORAGE_PREFIX + fort);
    const v = raw ? JSON.parse(raw) : null;
    if (v && typeof v === 'object') {
      const s = (k: string) => (typeof v[k] === 'string' ? v[k] : '');
      return { issuer: s('issuer'), audience: s('audience'), jwksUrl: s('jwksUrl') };
    }
  } catch {
    // No saved values.
  }
  return {};
}

function saveOidc(fort: string, ctx: Partial<FortOidcContext>): void {
  try {
    localStorage.setItem(OIDC_STORAGE_PREFIX + fort, JSON.stringify(ctx));
  } catch {
    // Storage unavailable.
  }
}

export function issueText(issue: CompatibilityIssue): string {
  return issue.kind === 'scope'
    ? `Needs Scope ${issue.required} or later (this is ${issue.current}). Upgrade WorkFort to use it.`
    : `Needs @voidable/ui ${issue.required} or later (this Scope ships ${issue.current}). Upgrade WorkFort to use it.`;
}

/** Catalog app detail with the remote deploy helper (Compose + `.env`). */
const AppDetailDialog: Component<Props> = (props) => {
  const usesOidc = () => props.app.container.env.some((e) => /\$\{WORKFORT_OIDC_/.test(e.default ?? ''));
  // The dialog is created per app (keyed by the caller), so initial reads are deliberate.
  const savedOidc = loadOidc(untrack(() => props.fort));
  const [oidc, setOidc] = createSignal<Partial<FortOidcContext>>(savedOidc);
  const [inputs, setInputs] = createSignal<DeployInputs>(initialDeployInputs(untrack(() => props.app), savedOidc));
  const [host, setHost] = createSignal('');
  const [revealed, setRevealed] = createSignal<Record<string, boolean>>({});

  const errors = createMemo(() => validateDeployInputs(props.app, inputs()));
  const generated = createMemo(() => generateDeploy(props.app, inputs()));
  const ready = () => Object.keys(errors()).length === 0;

  const setOidcField = (key: keyof FortOidcContext, value: string) => {
    const next = { ...oidc(), [key]: value };
    setOidc(next);
    saveOidc(props.fort, next);
    setInputs((cur) => applyOidcContext(props.app, cur, next));
  };
  const setEnv = (name: string, value: string) => setInputs((cur) => ({ ...cur, env: { ...cur.env, [name]: value } }));
  const setBind = (name: string, value: string) => setInputs((cur) => ({ ...cur, binds: { ...cur.binds, [name]: value } }));

  const [launching, setLaunching] = createSignal(false);
  const [launchError, setLaunchError] = createSignal('');
  /** Phase B: run the container here when a local backend is installed. */
  const launchLocally = async () => {
    const backend = appLauncherBackend();
    if (!backend) return;
    setLaunching(true);
    setLaunchError('');
    try {
      const { url } = await backend.launch(props.app, inputs());
      props.onRegister(props.app, url);
    } catch (e) {
      setLaunchError(e instanceof Error ? e.message : 'Could not start the app');
    } finally {
      setLaunching(false);
    }
  };

  const registerUrl = () => {
    const h = host().trim() || props.app.name;
    return /^https?:\/\//.test(h) ? h : `http://${h}:${props.app.container.port}`;
  };

  return (
    <void-dialog
      size="lg"
      class="app-store-dialog"
      prop:open={props.open}
      ref={voidOn('void-dialog', 'void-close', () => props.onClose())}
    >
      <void-dialog-title>
        <span class="app-detail__title">
          <AppIcon src={props.app.icon_url} size={28} />
          <span>{props.app.label}</span>
          <void-badge size="sm" variant="outline">v{props.app.version}</void-badge>
          <Show when={props.installed}>
            <void-badge size="sm" color="success">Installed</void-badge>
          </Show>
        </span>
      </void-dialog-title>
      <void-dialog-description>{props.app.tagline}</void-dialog-description>
      <void-dialog-body>
        <div class="app-detail">
          <For each={props.issues}>
            {(issue) => (
              <void-alert color="warning" data-compat-issue>
                <void-alert-title>Upgrade required</void-alert-title>
                <void-alert-description>{issueText(issue)}</void-alert-description>
              </void-alert>
            )}
          </For>

          <p class="app-detail__description">{props.app.description}</p>
          <dl class="app-detail__meta">
            <div><dt>Author</dt><dd>
              <Show when={props.app.author.url} fallback={props.app.author.name}>
                <a href={props.app.author.url} target="_blank" rel="noopener noreferrer">{props.app.author.name}</a>
              </Show>
            </dd></div>
            <div><dt>Category</dt><dd>{props.app.category}</dd></div>
            <div><dt>License</dt><dd>{props.app.license}</dd></div>
            <div><dt>Image</dt><dd class="app-detail__mono">{props.app.container.image}</dd></div>
            <div><dt>Platforms</dt><dd>{props.app.container.platforms.join(', ')}</dd></div>
            <Show when={props.app.repo_url}>
              <div><dt>Source</dt><dd><a href={props.app.repo_url} target="_blank" rel="noopener noreferrer">Repository</a></dd></div>
            </Show>
            <Show when={props.app.docs_url}>
              <div><dt>Docs</dt><dd><a href={props.app.docs_url} target="_blank" rel="noopener noreferrer">Documentation</a></dd></div>
            </Show>
          </dl>

          <section class="app-detail__section">
            <h3 class="app-detail__heading">1. Configure</h3>
            <Show when={usesOidc()}>
              <p class="app-detail__hint">Fort sign-in settings the app validates tokens against. Saved on this device for {props.fort}.</p>
              <div class="custom-app-form__pair">
                <void-field label="OIDC issuer" helper="WORKFORT_OIDC_ISSUER">
                  <void-input type="url" autocapitalize="none" prop:value={oidc().issuer ?? ''} ref={voidOn('void-input', 'void-input', (e) => setOidcField('issuer', e.detail.value))} data-oidc="issuer" />
                </void-field>
                <void-field label="OIDC audience" helper="WORKFORT_OIDC_AUDIENCE">
                  <void-input autocapitalize="none" prop:value={oidc().audience ?? ''} ref={voidOn('void-input', 'void-input', (e) => setOidcField('audience', e.detail.value))} data-oidc="audience" />
                </void-field>
              </div>
              <void-field label="JWKS URL" helper="WORKFORT_OIDC_JWKS_URL, reachable from inside the container">
                <void-input type="url" autocapitalize="none" prop:value={oidc().jwksUrl ?? ''} ref={voidOn('void-input', 'void-input', (e) => setOidcField('jwksUrl', e.detail.value))} data-oidc="jwksUrl" />
              </void-field>
            </Show>

            <For each={props.app.container.env}>
              {(env) => (
                <void-field
                  label={env.name}
                  helper={env.generate === 'random32' ? `${env.description} (generated)` : env.description}
                  error={errors()[`env:${env.name}`]}
                  required={env.required}
                >
                  <div class="app-detail__env">
                    <void-input
                      type={env.secret && !revealed()[env.name] ? 'password' : 'text'}
                      autocomplete="off"
                      autocapitalize="none"
                      spellcheck="false"
                      prop:value={inputs().env[env.name] ?? ''}
                      ref={voidOn('void-input', 'void-input', (e) => setEnv(env.name, e.detail.value))}
                      data-env={env.name}
                    />
                    <Show when={env.secret}>
                      <void-button size="sm" variant="ghost" ref={voidOn('void-button', 'void-click', () => setRevealed((r) => ({ ...r, [env.name]: !r[env.name] })))}>
                        {revealed()[env.name] ? 'Hide' : 'Show'}
                      </void-button>
                    </Show>
                    <Show when={env.generate === 'random32'}>
                      <void-button size="sm" variant="ghost" ref={voidOn('void-button', 'void-click', () => setEnv(env.name, random32()))}>
                        Regenerate
                      </void-button>
                    </Show>
                  </div>
                </void-field>
              )}
            </For>

            <For each={props.app.container.volumes}>
              {(vol) => (
                <Show
                  when={vol.kind === 'bind'}
                  fallback={
                    <p class="app-detail__hint">
                      <strong>{vol.name}</strong> ({vol.mount_path}): {vol.description}. Kept in a Docker volume.
                    </p>
                  }
                >
                  <void-field
                    label={`Host path for ${vol.name} (${vol.mount_path}${vol.read_only ? ', read-only' : ''})`}
                    helper={vol.description}
                    error={errors()[`bind:${vol.name}`]}
                    required={vol.required}
                  >
                    <void-input
                      autocapitalize="none"
                      placeholder="/srv/..."
                      prop:value={inputs().binds[vol.name] ?? ''}
                      ref={voidOn('void-input', 'void-input', (e) => setBind(vol.name, e.detail.value))}
                      data-bind={vol.name}
                    />
                  </void-field>
                </Show>
              )}
            </For>
          </section>

          <section class="app-detail__section">
            <h3 class="app-detail__heading">2. Deploy</h3>
            <Show
              when={ready()}
              fallback={<p class="app-detail__hint" data-deploy-pending>Fill in the required values above to get the configuration.</p>}
            >
              <Show when={appLauncherBackend() && props.canManage}>
                <div>
                  <void-button variant="filled" prop:disabled={launching() || props.issues.length > 0} ref={voidOn('void-button', 'void-click', () => void launchLocally())} data-action="launch-local">
                    {launching() ? 'Starting…' : 'Run on this machine'}
                  </void-button>
                </div>
                <Show when={launchError()}>
                  <void-alert color="error"><void-alert-description>{launchError()}</void-alert-description></void-alert>
                </Show>
                <p class="app-detail__hint">Or run it on another host:</p>
              </Show>
              <p class="app-detail__hint">Save both files in one directory on the host that runs the app, then run <code>docker compose up -d</code>.</p>
              <void-code data-compose>
                <void-code-title>docker-compose.yml</void-code-title>
                <void-code-copy><button type="button" /></void-code-copy>
                <pre><code>{generated().compose}</code></pre>
              </void-code>
              <Show when={generated().env}>
                <void-code data-env-file>
                  <void-code-title>.env</void-code-title>
                  <void-code-copy><button type="button" /></void-code-copy>
                  <pre><code>{generated().env}</code></pre>
                </void-code>
                <p class="app-detail__hint">The .env file holds secrets: keep it private.</p>
              </Show>
            </Show>
          </section>

          <section class="app-detail__section">
            <h3 class="app-detail__heading">3. Register with the fort</h3>
            <Show
              when={props.canManage}
              fallback={<p class="app-detail__hint">A fort operator registers the running app.</p>}
            >
              <void-field label="Host" helper={`Host name Pylon reaches the app on; registers ${registerUrl()}`}>
                <void-input autocapitalize="none" placeholder={props.app.name} prop:value={host()} ref={voidOn('void-input', 'void-input', (e) => setHost(e.detail.value))} data-register-host />
              </void-field>
              <div>
                <void-button variant="filled" prop:disabled={props.issues.length > 0} ref={voidOn('void-button', 'void-click', () => props.onRegister(props.app, registerUrl()))} data-action="register-instance">
                  Register running instance…
                </void-button>
              </div>
            </Show>
          </section>
        </div>
      </void-dialog-body>
    </void-dialog>
  );
};

export default AppDetailDialog;

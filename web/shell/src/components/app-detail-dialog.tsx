import { For, Show, createMemo, createSignal, onSettled, untrack, type Component } from 'solid-js';
import { compatibilityIssueText, type CatalogApp, type CompatibilityIssue } from '../lib/app-catalog';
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
import type { CatalogSource } from '../lib/catalog-sources';
import { voidOn } from '../lib/void-events';
import AppIcon from './app-icon';
import { shellStorage } from '../lib/shell-storage';

interface Props {
  fort: string;
  app: CatalogApp;
  /** The fort's source that lists the app. */
  source: CatalogSource;
  open: boolean;
  issues: CompatibilityIssue[];
  installed: boolean;
  /** False for a non-operator: the register step is hidden. */
  canManage: boolean;
  onClose: () => void;
  /** Opens the custom app form prefilled for this app. */
  onRegister: (app: CatalogApp, url: string) => void;
  /** Local WorkFort: registers the installed container's URL with Pylon. */
  onLocalInstalled?: (app: CatalogApp, url: string) => Promise<void>;
}

const OIDC_STORAGE_PREFIX = 'workfort:app-store:oidc:';

function loadOidc(fort: string): Partial<FortOidcContext> {
  try {
    const raw = shellStorage.getItem(OIDC_STORAGE_PREFIX + fort);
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
    shellStorage.setItem(OIDC_STORAGE_PREFIX + fort, JSON.stringify(ctx));
  } catch {
    // Storage unavailable.
  }
}

export function issueText(issue: CompatibilityIssue): string {
  return compatibilityIssueText(issue);
}

/**
 * Catalog app detail: one-click install on Local WorkFort (desktop app, Phase
 * B) or the remote deploy helper (Compose + `.env`) for any other fort.
 */
const AppDetailDialog: Component<Props> = (props) => {
  const usesOidc = () => props.app.container.env.some((e) => /\$\{WORKFORT_OIDC_/.test(e.default ?? ''));
  // The dialog is created per app (keyed by the caller), so initial reads are deliberate.
  const backend = untrack(() => (props.canManage ? appLauncherBackend(props.fort) : null));
  const local = !!backend;
  const opts = { backendGenerates: local };
  const savedOidc = local ? {} : loadOidc(untrack(() => props.fort));
  const [oidc, setOidc] = createSignal<Partial<FortOidcContext>>(savedOidc);
  const [inputs, setInputs] = createSignal<DeployInputs>(initialDeployInputs(untrack(() => props.app), savedOidc, opts));
  const [host, setHost] = createSignal('');
  const [revealed, setRevealed] = createSignal<Record<string, boolean>>({});
  /** Local WorkFort: the Compose + register steps, for running it elsewhere. */
  const [showRemote, setShowRemote] = createSignal(!local);
  const [oidcError, setOidcError] = createSignal('');

  onSettled(() => {
    if (!backend) return;
    backend
      .oidcContext()
      .then((ctx) => {
        setOidc(ctx);
        setInputs((cur) => applyOidcContext(props.app, cur, ctx));
      })
      .catch((e) => setOidcError(e instanceof Error ? e.message : 'Could not read the Local WorkFort sign-in settings'));
  });

  const errors = createMemo(() => validateDeployInputs(props.app, inputs(), opts));
  const generated = createMemo(() => generateDeploy(props.app, inputs()));
  const ready = () => Object.keys(errors()).length === 0;

  const setOidcField = (key: keyof FortOidcContext, value: string) => {
    const next = { ...oidc(), [key]: value };
    setOidc(next);
    if (!local) saveOidc(props.fort, next);
    setInputs((cur) => applyOidcContext(props.app, cur, next));
  };
  const setEnv = (name: string, value: string) => setInputs((cur) => ({ ...cur, env: { ...cur.env, [name]: value } }));
  const setBind = (name: string, value: string) => setInputs((cur) => ({ ...cur, binds: { ...cur.binds, [name]: value } }));

  const [launching, setLaunching] = createSignal(false);
  const [launchError, setLaunchError] = createSignal('');
  /** Phase B: install the container on Local WorkFort and register it with Pylon. */
  const installLocally = async () => {
    if (!backend) return;
    setLaunching(true);
    setLaunchError('');
    try {
      const { url } = await backend.launch(props.app, inputs(), props.source.id);
      if (props.onLocalInstalled) await props.onLocalInstalled(props.app, url);
      else props.onRegister(props.app, url);
    } catch (e) {
      setLaunchError(e instanceof Error ? e.message : 'Could not install the app');
    } finally {
      setLaunching(false);
    }
  };

  const browse = async (volume: string) => {
    if (!backend) return;
    try {
      const dir = await backend.pickDirectory(`Choose a folder for ${volume}`);
      if (dir) setBind(volume, dir);
    } catch (e) {
      setLaunchError(e instanceof Error ? e.message : 'Could not open the folder picker');
    }
  };

  /** Shows the Compose files; secrets left for the backend get browser values there. */
  const revealRemote = () => {
    setInputs((cur) => {
      const env = { ...cur.env };
      for (const e of props.app.container.env) if (e.generate === 'random32' && !env[e.name]) env[e.name] = random32();
      return { ...cur, env };
    });
    setShowRemote(true);
  };

  const generatedHelp = (description: string) =>
    local ? `${description} (generated on install and kept in this computer's keychain)` : `${description} (generated)`;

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
          <AppIcon name={props.app.name} label={props.app.label} src={props.app.icon_url} size={28} />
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
            <div data-info="source"><dt>Source</dt><dd>{props.source.name}</dd></div>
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
              <div><dt>Code</dt><dd><a href={props.app.repo_url} target="_blank" rel="noopener noreferrer">Repository</a></dd></div>
            </Show>
            <Show when={props.app.docs_url}>
              <div><dt>Docs</dt><dd><a href={props.app.docs_url} target="_blank" rel="noopener noreferrer">Documentation</a></dd></div>
            </Show>
          </dl>

          <Show when={props.app.commands?.length}>
            <section class="app-detail__commands" data-app-commands aria-label="Slash commands">
              <h3 class="app-detail__heading">Slash commands</h3>
              <ul class="app-detail__command-list">
                <For each={props.app.commands}>
                  {(cmd) => (
                    <li class="app-detail__command" data-app-command={cmd.name} title={cmd.usage ?? `/${cmd.name}`}>
                      <void-badge size="sm" variant="outline">/{cmd.name}</void-badge>
                      <span class="app-detail__command-description">{cmd.description}</span>
                    </li>
                  )}
                </For>
              </ul>
            </section>
          </Show>

          <section class="app-detail__section">
            <h3 class="app-detail__heading">1. Configure</h3>
            <Show when={usesOidc()}>
              <p class="app-detail__hint" data-oidc-hint>
                {local
                  ? 'Filled in from Local WorkFort: the app validates your sign-in tokens against these.'
                  : `Fort sign-in settings the app validates tokens against. Saved on this device for ${props.fort}.`}
              </p>
              <Show when={oidcError()}>
                <void-alert color="warning"><void-alert-description>{oidcError()}</void-alert-description></void-alert>
              </Show>
              <div class="custom-app-form__pair">
                <void-field label="OIDC issuer">
                  <void-input type="url" autocapitalize="none" prop:value={oidc().issuer ?? ''} ref={voidOn('void-input', 'void-input', (e) => setOidcField('issuer', e.detail.value))} data-oidc="issuer" />
                  <void-field-helper>WORKFORT_OIDC_ISSUER</void-field-helper>
                </void-field>
                <void-field label="OIDC audience">
                  <void-input autocapitalize="none" prop:value={oidc().audience ?? ''} ref={voidOn('void-input', 'void-input', (e) => setOidcField('audience', e.detail.value))} data-oidc="audience" />
                  <void-field-helper>WORKFORT_OIDC_AUDIENCE</void-field-helper>
                </void-field>
              </div>
              <void-field label="JWKS URL">
                <void-input type="url" autocapitalize="none" prop:value={oidc().jwksUrl ?? ''} ref={voidOn('void-input', 'void-input', (e) => setOidcField('jwksUrl', e.detail.value))} data-oidc="jwksUrl" />
                <void-field-helper>WORKFORT_OIDC_JWKS_URL, reachable from inside the container</void-field-helper>
              </void-field>
            </Show>

            <For each={props.app.container.env}>
              {(env) => (
                <void-field
                  label={env.name}
                  error={errors()[`env:${env.name}`]}
                  required={env.required}
                >
                  <div class="app-detail__env">
                    <void-input
                      type={env.secret && !revealed()[env.name] ? 'password' : 'text'}
                      autocomplete="off"
                      autocapitalize="none"
                      spellcheck="false"
                      placeholder={local && env.generate === 'random32' ? 'Generated on install' : local && env.secret ? 'Kept from the last install if left empty' : undefined}
                      prop:value={inputs().env[env.name] ?? ''}
                      ref={voidOn('void-input', 'void-input', (e) => setEnv(env.name, e.detail.value))}
                      data-env={env.name}
                    />
                    <Show when={env.secret && !!inputs().env[env.name]}>
                      <void-button size="sm" variant="ghost" ref={voidOn('void-button', 'void-click', () => setRevealed((r) => ({ ...r, [env.name]: !r[env.name] })))}>
                        {revealed()[env.name] ? 'Hide' : 'Show'}
                      </void-button>
                    </Show>
                    <Show when={env.generate === 'random32' && (!local || showRemote())}>
                      <void-button size="sm" variant="ghost" ref={voidOn('void-button', 'void-click', () => setEnv(env.name, random32()))}>
                        Regenerate
                      </void-button>
                    </Show>
                  </div>
                  <void-field-helper>{env.generate === 'random32' ? generatedHelp(env.description) : env.description}</void-field-helper>
                </void-field>
              )}
            </For>

            <For each={props.app.container.volumes}>
              {(vol) => (
                <Show
                  when={vol.kind === 'bind'}
                  fallback={
                    <p class="app-detail__hint">
                      <strong>{vol.name}</strong> ({vol.mount_path}): {vol.description}. Kept in a {local ? 'managed container' : 'Docker'} volume.
                    </p>
                  }
                >
                  <void-field
                    label={`Host path for ${vol.name} (${vol.mount_path}${vol.read_only ? ', read-only' : ''})`}
                    error={errors()[`bind:${vol.name}`]}
                    required={vol.required}
                  >
                    <div class="app-detail__env">
                      <void-input
                        autocapitalize="none"
                        placeholder="/srv/..."
                        prop:value={inputs().binds[vol.name] ?? ''}
                        ref={voidOn('void-input', 'void-input', (e) => setBind(vol.name, e.detail.value))}
                        data-bind={vol.name}
                      />
                      <Show when={local}>
                        <void-button size="sm" variant="outline" ref={voidOn('void-button', 'void-click', () => void browse(vol.name))} data-action="browse" data-browse={vol.name}>
                          Browse…
                        </void-button>
                      </Show>
                    </div>
                    <void-field-helper>{vol.description}</void-field-helper>
                  </void-field>
                </Show>
              )}
            </For>
          </section>

          <Show when={local}>
            <section class="app-detail__section" data-local-install>
              <h3 class="app-detail__heading">2. Install on Local WorkFort</h3>
              <p class="app-detail__hint">
                Pulls {props.app.container.image}, starts it on this computer and adds it to the Local WorkFort launcher.
              </p>
              <Show when={launchError()}>
                <void-alert color="error" data-install-error><void-alert-description>{launchError()}</void-alert-description></void-alert>
              </Show>
              <div class="app-detail__actions">
                <void-button
                  variant="filled"
                  prop:disabled={launching() || !ready() || props.issues.length > 0}
                  ref={voidOn('void-button', 'void-click', () => void installLocally())}
                  data-action="install-local"
                >
                  {launching() ? 'Installing…' : props.installed ? 'Reinstall' : 'Install'}
                </void-button>
                <Show when={launching()}>
                  <span class="app-detail__hint" data-installing>Pulling the image and waiting for the app to answer…</span>
                </Show>
                <Show when={!ready() && !launching()}>
                  <span class="app-detail__hint" data-deploy-pending>Fill in the required values above.</span>
                </Show>
              </div>
              <Show when={!showRemote()}>
                <div>
                  <void-button size="sm" variant="ghost" ref={voidOn('void-button', 'void-click', revealRemote)} data-action="show-remote">
                    Run it on another host instead…
                  </void-button>
                </div>
              </Show>
            </section>
          </Show>

          <Show when={showRemote()}>
          <section class="app-detail__section">
            <h3 class="app-detail__heading">{local ? 'Another host: deploy' : '2. Deploy'}</h3>
            <Show
              when={ready()}
              fallback={<p class="app-detail__hint" data-deploy-pending>Fill in the required values above to get the configuration.</p>}
            >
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
            <h3 class="app-detail__heading">{local ? 'Another host: register' : '3. Register with the fort'}</h3>
            <Show
              when={props.canManage}
              fallback={<p class="app-detail__hint">A fort operator registers the running app.</p>}
            >
              <void-field label="Host">
                <void-input autocapitalize="none" placeholder={props.app.name} prop:value={host()} ref={voidOn('void-input', 'void-input', (e) => setHost(e.detail.value))} data-register-host />
                <void-field-helper>Host name Pylon reaches the app on; registers {registerUrl()}</void-field-helper>
              </void-field>
              <div>
                <void-button variant="filled" prop:disabled={props.issues.length > 0} ref={voidOn('void-button', 'void-click', () => props.onRegister(props.app, registerUrl()))} data-action="register-instance">
                  Register running instance…
                </void-button>
              </div>
            </Show>
          </section>
          </Show>
        </div>
      </void-dialog-body>
    </void-dialog>
  );
};

export default AppDetailDialog;

import { For, Show, createMemo, createSignal, onCleanup, onSettled, untrack, type Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { isHttpUrl, type CatalogApp, type CatalogEnvVar } from '../lib/app-catalog';
import {
  appLauncherBackend,
  applyOidcContext,
  fortTokenDefaults,
  fortTokenSettings,
  generateDeploy,
  initialDeployInputs,
  isOidcValue,
  isOwnAddress,
  needsAnswer,
  oidcKeys,
  random32,
  validateDeployInputs,
  type DeployInputs,
  type FortOidcContext,
} from '../lib/app-deploy';
import { voidOn } from '../lib/void-events';
import { shellStorage } from '../lib/shell-storage';
import { addToast } from '../stores/toasts';
import AppIcon from './app-icon';
import { PAUSED_TEXT, PAUSED_TITLE } from './security-check';

interface Props {
  fort: string;
  app: CatalogApp;
  /** ID of the fort's source that lists the app. */
  source: string;
  open: boolean;
  installed: boolean;
  /** False for a non-operator, who can't add the running app to the fort. */
  canManage: boolean;
  onClose: () => void;
  /** Asks the source whether new installs of the app are paused now. Rejects when it can't be asked. */
  isPaused: () => Promise<boolean>;
  /** Adds the app that runs at `url` to the fort. Rejects with the reason when that fails. */
  onAdd: (app: CatalogApp, url: string) => Promise<void>;
  /** The same for the container that was installed on this computer. */
  onLocalInstalled: (app: CatalogApp, url: string) => Promise<void>;
}

type OidcKey = keyof FortOidcContext;

const OIDC_LABELS: Record<OidcKey, string> = { issuer: 'OIDC issuer', audience: 'OIDC audience', jwksUrl: 'JWKS URL' };
const OIDC_STORAGE_PREFIX = 'workfort:app-store:oidc:';
const COMMAND = 'docker compose up -d';
const FEEDBACK_MS = 2000;
const PHONE = '(max-width: 30rem)';

/** What the user entered for this fort before. */
function loadOidc(fort: string): Partial<FortOidcContext> {
  const out: Partial<FortOidcContext> = {};
  try {
    const v = JSON.parse(shellStorage.getItem(OIDC_STORAGE_PREFIX + fort) ?? 'null');
    for (const k of Object.keys(OIDC_LABELS) as OidcKey[]) if (typeof v?.[k] === 'string' && v[k].trim()) out[k] = v[k];
  } catch {
    // No saved values.
  }
  return out;
}

function saveOidc(fort: string, ctx: Partial<FortOidcContext>): void {
  try {
    shellStorage.setItem(OIDC_STORAGE_PREFIX + fort, JSON.stringify(ctx));
  } catch {
    // Storage unavailable.
  }
}

const message = (e: unknown, fallback: string) => (e instanceof Error && e.message ? e.message : fallback);

/** `media-files` as the name of a field: `Media files folder`. */
const folderLabel = (volume: string) => {
  const words = volume.replace(/[-_]+/g, ' ').trim();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)} folder`;
};

const Action: Component<{ onPress: () => void; name?: string; filled?: boolean; disabled?: boolean; label?: string; children: JSX.Element }> = (props) => (
  <void-button
    variant={props.filled ? 'filled' : 'outline'}
    prop:disabled={props.disabled ?? false}
    aria-label={props.label}
    ref={voidOn('void-button', 'void-click', () => { if (!props.disabled) props.onPress(); })}
    data-action={props.name}
  >
    {props.children}
  </void-button>
);

const FileIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M14 3v4a1 1 0 0 0 1 1h4" />
    <path d="M17 21h-10a2 2 0 0 1 -2 -2v-14a2 2 0 0 1 2 -2h7l5 5v11a2 2 0 0 1 -2 2z" />
  </svg>
);

/**
 * Setup window of a catalog app. On Local WorkFort it installs the app on this
 * computer. For another server it goes through steps: the settings, the files to
 * start the app with, and for operators adding the running app to the fort. It
 * asks only for what WorkFort can't know; the rest is under Advanced settings.
 */
const AppInstallDialog: Component<Props> = (props) => {
  // The dialog is created per app (keyed by the caller), so initial reads are deliberate.
  const app = untrack(() => props.app);
  const fort = untrack(() => props.fort);
  const backend = untrack(() => (props.canManage ? appLauncherBackend(fort) : null));
  /** Secrets of an earlier install stay as they are unless the user enters others. */
  const keepsSecrets = !!backend && untrack(() => props.installed);
  const opts = { backendGenerates: keepsSecrets };
  const used = oidcKeys(app);

  const saved = backend ? {} : loadOidc(fort);
  const [oidc, setOidc] = createSignal<Partial<FortOidcContext>>(saved);
  const [edited, setEdited] = createSignal<Partial<FortOidcContext>>({});
  /** Fort settings that WorkFort could not find out. */
  const [unknown, setUnknown] = createSignal<OidcKey[]>([]);
  /** Whether it is known if the audience has to be asked for. */
  const [audienceChecked, setAudienceChecked] = createSignal(!!backend || !!saved.audience || !used.includes('audience'));
  /** The fort's addresses to ask for on another server, which can't reach them. Stays while the user edits them. */
  const [ownAddresses, setOwnAddresses] = createSignal<OidcKey[]>([]);
  const [inputs, setInputs] = createSignal<DeployInputs>(initialDeployInputs(app, saved, opts));
  const [oidcError, setOidcError] = createSignal('');

  const [remote, setRemote] = createSignal(!backend);
  const [step, setStep] = createSignal(1);
  /** The fort settings that are not under Advanced settings. */
  const asked = createMemo(() => used.filter((k) => unknown().includes(k) || (remote() && ownAddresses().includes(k))));
  const steps = () => (props.canManage ? 3 : 2);
  const [advanced, setAdvanced] = createSignal(false);
  const [revealed, setRevealed] = createSignal<Record<string, boolean>>({});
  const [address, setAddress] = createSignal(`http://${app.name}:${app.container.port}`);
  const [busy, setBusy] = createSignal(false);
  const [failure, setFailure] = createSignal('');
  /** The source paused new installs: all that is left is to close the window. */
  const [paused, setPaused] = createSignal(false);
  /** The fields that were left, by key: only these show what is wrong with them. */
  const [touched, setTouched] = createSignal<Record<string, boolean>>({});

  let body: HTMLElement | undefined;
  let heading: HTMLElement | undefined;

  const phoneQuery = typeof window.matchMedia === 'function' ? window.matchMedia(PHONE) : undefined;
  const [phone, setPhone] = createSignal(phoneQuery?.matches ?? false);
  const onPhone = () => setPhone(phoneQuery!.matches);
  phoneQuery?.addEventListener('change', onPhone);
  onCleanup(() => phoneQuery?.removeEventListener('change', onPhone));

  const isOwn = (ctx: Partial<FortOidcContext>, key: OidcKey) => key !== 'audience' && isOwnAddress(ctx[key] ?? '');
  /** The issuer and its keys belong together: with one of them, both are asked for. */
  const findOwnAddresses = (ctx: Partial<FortOidcContext>) =>
    setOwnAddresses(used.some((k) => isOwn(ctx, k)) ? used.filter((k) => k !== 'audience') : []);
  const addressNote = () => {
    const own = asked().filter((k) => isOwn(oidc(), k));
    if (!remote() || own.length === 0) return '';
    const where = backend ? 'this computer' : 'the computer that runs this Fort';
    return own.length > 1
      ? `These addresses only work on ${where}. Enter addresses that the other server can reach.`
      : `The ${OIDC_LABELS[own[0]!]} only works on ${where}. Enter an address that the other server can reach.`;
  };

  /** Fills in what is known of the fort; what the user entered goes first. Asks for those of `keys` that are not known. */
  function fillIn(found: Partial<FortOidcContext>, keys: OidcKey[]) {
    const next = { ...found, ...saved, ...untrack(edited) };
    setOidc(next);
    setInputs((cur) => applyOidcContext(app, cur, next));
    findOwnAddresses(next);
    setUnknown((cur) => used.filter((k) => cur.includes(k) || (keys.includes(k) && !next[k]?.trim())));
  }

  async function findOidc() {
    if (used.length === 0) return;
    if (backend) {
      // Never what Pylon tells of itself: its loopback addresses don't work inside a container.
      let found: Partial<FortOidcContext> = {};
      try {
        found = await backend.oidcContext();
      } catch (e) {
        setOidcError(message(e, 'Could not read the Local WorkFort sign-in settings'));
      }
      return fillIn(found, used);
    }
    const none = (): Partial<FortOidcContext> => ({});
    const settings = fortTokenSettings(fort).catch(none);
    const defaults = await fortTokenDefaults(fort).catch(none);
    // The issuer can take long to answer: the audience doesn't wait for it.
    fillIn(defaults, ['audience']);
    setAudienceChecked(true);
    fillIn({ ...(await settings), ...defaults }, used);
  }
  let ready: Promise<void> = Promise.resolve();
  onSettled(() => {
    ready = findOidc();
  });

  const errors = createMemo(() => {
    const out = validateDeployInputs(app, inputs(), { ...opts, typedFolders: remote() });
    for (const e of app.container.env) if (isOidcValue(e)) delete out[`env:${e.name}`];
    for (const k of used) {
      const v = oidc()[k]?.trim() ?? '';
      if (!v) out[`oidc:${k}`] = 'Required';
      else if (k !== 'audience' && !isHttpUrl(v)) out[`oidc:${k}`] = 'Use an http:// or https:// address';
    }
    return out;
  });
  const addressError = () =>
    !address().trim() ? 'Required' : isHttpUrl(address().trim()) ? '' : 'Use an http:// or https:// address';
  const shown = (key: string) => (touched()[key] ? (key === 'address' ? addressError() : errors()[key]) || undefined : undefined);

  /** Marks a field as left. Its own buttons and those of the window don't count: they act on it or check it themselves. */
  const leave = (key: string) => (e: FocusEvent & { currentTarget: HTMLElement }) => {
    const to = e.relatedTarget as Element | null;
    if (!document.hasFocus() || (to && (e.currentTarget.contains(to) || to.closest('void-dialog-actions')))) return;
    setTouched((t) => ({ ...t, [key]: true }));
  };
  const isTop = (key: string) =>
    key.startsWith('bind:') ||
    (key.startsWith('oidc:') ? asked().includes(key.slice(5) as OidcKey) : app.container.env.some((e) => `env:${e.name}` === key && needsAnswer(e)));
  /** Whether the settings can be used. Else it shows why not. */
  function settingsComplete(): boolean {
    const wrong = Object.keys(errors());
    if (wrong.length === 0) return true;
    setTouched((t) => ({ ...t, ...Object.fromEntries(wrong.map((k) => [k, true])) }));
    if (wrong.some((k) => !isTop(k))) setAdvanced(true);
    setTimeout(() => body?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
    return false;
  }

  const setOidcField = (key: OidcKey, value: string) => {
    const next = { ...oidc(), [key]: value };
    setEdited((cur) => ({ ...cur, [key]: value }));
    setOidc(next);
    setInputs((cur) => applyOidcContext(app, cur, next));
  };
  const setEnv = (name: string, value: string) => setInputs((cur) => ({ ...cur, env: { ...cur.env, [name]: value } }));
  const setBind = (name: string, value: string) => setInputs((cur) => ({ ...cur, binds: { ...cur.binds, [name]: value } }));

  const goTo = (n: number) => {
    setFailure('');
    setPaused(false);
    setStep(n);
    setTimeout(() => heading?.focus());
  };

  async function next() {
    if (step() > 1) return goTo(step() + 1);
    await ready;
    if (!settingsComplete()) return;
    if (!backend) {
      const mine = { ...saved, ...edited() };
      if (Object.keys(mine).length > 0) saveOidc(fort, mine);
    }
    // The files of the next step start the app, too.
    await act(async () => goTo(2), 'Could not install the app');
  }

  /** Does `work` unless new installs are paused, whatever the page showed. */
  async function act(work: () => Promise<void>, fallback: string) {
    setBusy(true);
    setFailure('');
    setPaused(false);
    try {
      if (await props.isPaused()) {
        setPaused(true);
        return;
      }
      await work();
    } catch (e) {
      setFailure(message(e, fallback));
    } finally {
      setBusy(false);
    }
  }

  async function install() {
    if (!backend) return;
    await ready;
    if (!settingsComplete()) return;
    await act(async () => {
      const { url } = await backend.launch(app, inputs(), props.source);
      await props.onLocalInstalled(app, url);
    }, 'Could not install the app');
  }

  async function add() {
    setTouched((t) => ({ ...t, address: true }));
    if (addressError()) return;
    await act(() => props.onAdd(app, address().trim()), 'Could not add the app');
  }

  async function browse(volume: string) {
    if (!backend) return;
    try {
      const dir = await backend.pickDirectory(`Choose a folder for ${volume}`);
      if (dir) setBind(volume, dir);
    } catch (e) {
      setFailure(message(e, 'Could not open the folder picker'));
    }
  }

  /** The other server knows no secrets of this computer: the files need them all. */
  function useAnotherServer() {
    setInputs((cur) => {
      const env = { ...cur.env };
      for (const e of app.container.env) if (e.generate === 'random32' && !env[e.name]) env[e.name] = random32();
      return { ...cur, env, binds: Object.fromEntries(Object.keys(cur.binds).map((k) => [k, ''])) };
    });
    findOwnAddresses(oidc());
    setTouched({});
    setRemote(true);
    goTo(1);
  }

  const OidcField: Component<{ key: OidcKey }> = (p) => (
    <div onFocusOut={leave(`oidc:${p.key}`)}>
      <void-field label={OIDC_LABELS[p.key]} error={shown(`oidc:${p.key}`)}>
        <div class="app-install__mono">
          <void-input
            type={p.key === 'audience' ? 'text' : 'url'}
            autocapitalize="none"
            autocorrect="off"
            spellcheck="false"
            prop:value={oidc()[p.key] ?? ''}
            ref={voidOn('void-input', 'void-input', (e) => setOidcField(p.key, e.detail.value))}
            data-oidc={p.key}
          />
        </div>
      </void-field>
    </div>
  );

  const EnvField: Component<{ env: CatalogEnvVar }> = (p) => (
    <div onFocusOut={leave(`env:${p.env.name}`)}>
      <void-field label={p.env.required || !needsAnswer(p.env) ? p.env.name : `${p.env.name} (optional)`} error={shown(`env:${p.env.name}`)}>
        <div class="app-install__control">
          <div class="app-install__mono">
            <void-input
              type={p.env.secret && !revealed()[p.env.name] ? 'password' : 'text'}
              autocomplete="off"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              placeholder={keepsSecrets && !remote() && p.env.secret ? 'Kept from the last install if left empty' : undefined}
              prop:value={inputs().env[p.env.name] ?? ''}
              ref={voidOn('void-input', 'void-input', (e) => setEnv(p.env.name, e.detail.value))}
              data-env={p.env.name}
            />
          </div>
          <Show when={p.env.secret && !!inputs().env[p.env.name]}>
            <Action name="reveal" onPress={() => setRevealed((r) => ({ ...r, [p.env.name]: !r[p.env.name] }))}>
              {revealed()[p.env.name] ? 'Hide' : 'Show'}
            </Action>
          </Show>
          <Show when={p.env.generate === 'random32'}>
            <Action name="new-key" onPress={() => setEnv(p.env.name, random32())}>New key</Action>
          </Show>
        </div>
        <Show when={p.env.generate !== 'random32' && p.env.description}>
          <void-field-helper>{p.env.description}</void-field-helper>
        </Show>
      </void-field>
    </div>
  );

  const Settings = () => (
    <div class="app-install__fields">
      <For each={app.container.volumes.filter((v) => v.kind === 'bind')}>
        {(vol) => (
          <div onFocusOut={leave(`bind:${vol.name}`)}>
            <void-field
              label={`${folderLabel(vol.name)}${remote() ? ' on the server' : ''}${vol.required ? '' : ' (optional)'}`}
              error={shown(`bind:${vol.name}`)}
            >
              <div class="app-install__control">
                <div class={remote() ? 'app-install__mono' : 'app-install__text'}>
                  <void-input
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck="false"
                    placeholder={remote() ? `/srv/${vol.name}` : 'Choose a folder'}
                    prop:value={inputs().binds[vol.name] ?? ''}
                    ref={voidOn('void-input', 'void-input', (e) => setBind(vol.name, e.detail.value))}
                    data-bind={vol.name}
                  />
                </div>
                <Show when={!remote()}>
                  <void-button variant="outline" ref={voidOn('void-button', 'void-click', () => void browse(vol.name))} data-action="browse" data-browse={vol.name}>
                    Browse
                  </void-button>
                </Show>
              </div>
              <void-field-helper>
                {vol.read_only ? `${app.label} can read this folder, but not change it.` : `${app.label} can read and change this folder.`}
              </void-field-helper>
            </void-field>
          </div>
        )}
      </For>
      <Show when={oidcError()}>
        <void-alert color="warning"><void-alert-description>{oidcError()}</void-alert-description></void-alert>
      </Show>
      <For each={asked()}>{(key) => <OidcField key={key} />}</For>
      <Show when={addressNote()}>
        <void-alert color="warning" data-address-note><void-alert-description>{addressNote()}</void-alert-description></void-alert>
      </Show>
      <For each={app.container.env.filter(needsAnswer)}>{(env) => <EnvField env={env} />}</For>

      <div>
        <button
          type="button"
          class="app-install__toggle"
          aria-expanded={advanced() ? 'true' : 'false'}
          aria-controls="app-install-advanced"
          onClick={() => setAdvanced((a) => !a)}
          data-action="advanced"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d={advanced() ? 'm6 9 6 6 6-6' : 'm9 6 6 6-6 6'} />
          </svg>
          Advanced settings
        </button>
        <div id="app-install-advanced" class="app-install__fields app-install__advanced" hidden={!advanced()} data-advanced>
          <Show when={advanced()}>
            <For each={used.filter((k) => !asked().includes(k))}>{(key) => <OidcField key={key} />}</For>
            <For each={app.container.env.filter((e) => !needsAnswer(e) && !isOidcValue(e))}>{(env) => <EnvField env={env} />}</For>
            <void-divider />
            <void-description-list class="app-install__facts" layout={phone() ? 'grid' : 'rows'} columns={phone() ? '1' : undefined} data-app-image>
              <dl>
                <div><dt><span class="app-install__label">Image</span></dt><dd class="app-install__code">{app.container.image}</dd></div>
                <div><dt><span class="app-install__label">Platforms</span></dt><dd class="app-install__code">{app.container.platforms.join(', ')}</dd></div>
                <Show when={app.container.volumes.some((v) => v.kind === 'data')}>
                  <div><dt><span class="app-install__label">Storage</span></dt><dd class="app-install__code">{app.container.volumes.filter((v) => v.kind === 'data').map((v) => v.name).join(', ')}</dd></div>
                </Show>
              </dl>
            </void-description-list>
          </Show>
        </div>
      </div>
    </div>
  );

  const [copied, setCopied] = createSignal('');
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(copiedTimer));
  const [previews, setPreviews] = createSignal<Record<string, boolean>>({});
  async function copy(what: string, text: string) {
    clearTimeout(copiedTimer);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
      copiedTimer = setTimeout(() => setCopied(''), FEEDBACK_MS);
    } catch {
      // No clipboard access (some webviews): show it, so it can be selected.
      setPreviews((p) => ({ ...p, [what]: true }));
      addToast('error', 'Could not copy. Select the text and copy it yourself.');
    }
  }
  const CopyButton: Component<{ what: string; text: string }> = (p) => (
    <Action name="copy" label={copied() === p.what ? undefined : `Copy ${p.what}`} onPress={() => void copy(p.what, p.text)}>
      {copied() === p.what ? 'Copied' : 'Copy'}
    </Action>
  );

  const files = createMemo(() => {
    const { compose, env } = generateDeploy(app, inputs());
    return [{ name: 'docker-compose.yml', text: compose }, ...(env ? [{ name: '.env', text: env }] : [])];
  });

  const StepHead: Component<{ title: string; text?: string }> = (p) => (
    <div>
      <h3 class="app-install__heading" data-void-type="heading" tabindex="-1" ref={(el: HTMLElement) => { heading = el; }}>{p.title}</h3>
      <Show when={p.text}><p class="app-install__quiet" data-step-text>{p.text}</p></Show>
    </div>
  );

  return (
    <void-dialog
      size="md"
      class="app-store-dialog"
      prop:open={props.open}
      ref={voidOn('void-dialog', 'void-close', (e) => {
        // Not the menu inside, which closes too.
        if (e.target === e.currentTarget) props.onClose();
      })}
    >
      <void-dialog-title>
        <span class="app-install__title">
          <AppIcon name={app.name} label={app.label} src={app.icon_url} size={44} />
          <span>
            <span class="app-install__name">{props.installed ? 'Reinstall' : 'Install'} {app.label}</span>
            <span class="app-install__version">Version {app.version.replace(/^v(?=\d)/, '')} by {app.author.name}</span>
          </span>
        </span>
      </void-dialog-title>
      <void-dialog-body ref={(el: HTMLElement) => { body = el; }}>
        <div class="app-install__fields">
          <Show when={remote()} fallback={<Settings />}>
            <div>
              <div class="app-install__steps" aria-hidden="true">
                <For each={Array.from({ length: steps() }, (_, i) => i + 1)}>
                  {(n) => <span class={n <= step() ? 'app-install__step app-install__step--done' : 'app-install__step'} />}
                </For>
              </div>
              <p class="app-install__quiet" data-step>Step {step()} of {steps()}</p>
            </div>

            <Show when={step() === 1}>
              <StepHead title="Settings" text={asked().length > 0 || !audienceChecked() ? undefined : 'WorkFort fills in the rest.'} />
              <Settings />
            </Show>

            <Show when={step() === 2}>
              <StepHead
                title={`Start ${app.label} on your server`}
                text={files().length > 1 ? 'Save these two files in one folder on the server.' : 'Save this file in a folder on the server.'}
              />
              <div class="app-install__files">
                <For each={files()} keyed={(f) => f.name}>
                  {(file) => (
                    <div class="app-install__file" data-file={file().name}>
                      <div class="app-install__file-name"><FileIcon /><span class="app-install__code">{file().name}</span></div>
                      <div class="app-install__file-actions">
                        <Action
                          name="preview"
                          label={`${previews()[file().name] ? 'Hide' : 'Show'} ${file().name}`}
                          onPress={() => setPreviews((p) => ({ ...p, [file().name]: !p[file().name] }))}
                        >
                          {previews()[file().name] ? 'Hide' : 'Show'}
                        </Action>
                        <CopyButton what={file().name} text={file().text} />
                      </div>
                      <Show when={previews()[file().name]}>
                        <div class="app-install__preview" data-preview><void-code><pre><code>{file().text}</code></pre></void-code></div>
                      </Show>
                    </div>
                  )}
                </For>
              </div>
              <void-field label="Then run this command in that folder">
                <div class="app-install__control">
                  <div class="app-install__mono"><void-input readonly prop:value={COMMAND} data-command /></div>
                  <CopyButton what="command" text={COMMAND} />
                </div>
              </void-field>
              <Show when={!props.canManage}>
                <p class="app-install__quiet" data-ask-operator>Ask a Fort operator to add the running app to WorkFort.</p>
              </Show>
            </Show>

            <Show when={step() === 3}>
              <StepHead title={`Add ${app.label} to WorkFort`} text={`When ${app.label} is running, add it here.`} />
              <div onFocusOut={leave('address')}>
                <void-field label="Address of the app" error={shown('address')}>
                  <div class="app-install__mono">
                    <void-input
                      type="url"
                      inputmode="url"
                      autocapitalize="none"
                      autocorrect="off"
                      spellcheck="false"
                      prop:value={address()}
                      ref={voidOn('void-input', 'void-input', (e) => setAddress(e.detail.value))}
                      data-app-address
                    />
                  </div>
                  <void-field-helper>WorkFort must be able to reach this address.</void-field-helper>
                </void-field>
              </div>
            </Show>
          </Show>

          <Show when={paused()}>
            <void-alert color="error" data-install-paused>
              <void-alert-title>{PAUSED_TITLE}</void-alert-title>
              <void-alert-description>{PAUSED_TEXT}</void-alert-description>
            </void-alert>
          </Show>
          <Show when={failure()}>
            <void-alert color="error" data-install-error><void-alert-description>{failure()}</void-alert-description></void-alert>
          </Show>
          <Show when={busy() && !remote()}>
            <p class="app-install__quiet" role="status" data-installing>Pulling the image and waiting for the app to answer…</p>
          </Show>
        </div>
      </void-dialog-body>
      <void-dialog-actions>
        <Show
          when={remote()}
          fallback={
            <>
              <div class="app-install__more">
                <void-dropdown-menu align="start">
                  <void-dropdown-menu-trigger>
                    <void-button variant="outline" aria-label="More actions" prop:disabled={busy() || paused()} data-action="more">
                      <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">
                        <circle cx="3" cy="8" r="1.25" />
                        <circle cx="8" cy="8" r="1.25" />
                        <circle cx="13" cy="8" r="1.25" />
                      </svg>
                    </void-button>
                  </void-dropdown-menu-trigger>
                  <void-dropdown-menu-content>
                    <void-dropdown-menu-item value="another-server" data-action="another-server" ref={voidOn('void-dropdown-menu-item', 'void-select', useAnotherServer)}>
                      Install on another server
                    </void-dropdown-menu-item>
                  </void-dropdown-menu-content>
                </void-dropdown-menu>
              </div>
              <Action name="cancel" onPress={() => props.onClose()}>Cancel</Action>
              <Action name="install-local" filled disabled={busy() || paused()} onPress={() => void install()}>
                {busy() ? 'Installing…' : props.installed ? 'Reinstall' : 'Install'}
              </Action>
            </>
          }
        >
          <Show when={step() > 1 && !paused()} fallback={<Action name="cancel" onPress={() => props.onClose()}>Cancel</Action>}>
            <Action name="back" disabled={busy()} onPress={() => goTo(step() - 1)}>Back</Action>
          </Show>
          <Show
            when={step() === steps()}
            fallback={<Action name="next" filled disabled={busy() || paused()} onPress={() => void next()}>Next</Action>}
          >
            <Show when={props.canManage} fallback={<Action name="done" filled onPress={() => props.onClose()}>Done</Action>}>
              <Action name="add-app" filled disabled={busy() || paused()} onPress={() => void add()}>{busy() ? 'Adding…' : 'Add app'}</Action>
            </Show>
          </Show>
        </Show>
      </void-dialog-actions>
    </void-dialog>
  );
};

export default AppInstallDialog;

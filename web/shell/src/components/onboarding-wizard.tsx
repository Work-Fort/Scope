import { createSignal, For, onCleanup, onSettled, Show, type Component } from 'solid-js';
import { useLocation, useNavigate } from '@solidjs/router';
import './onboarding-wizard.css';
import logoUrl from '../assets/workfort-logo.svg?url';
import { createSyncSignal } from '../lib/sync-signal';
import { voidOn } from '../lib/void-events';
import { createWizardDeps } from '../lib/onboarding/deps';
import { WizardController, type Screen, type WizardState } from '../lib/onboarding/controller';
import { PROVIDERS, providerById } from '../lib/onboarding/providers';
import type { LocalLlmServer } from '../lib/mobile';

const SERVER_NAMES: Record<LocalLlmServer['kind'], string> = {
  ollama: 'Ollama',
  llama_cpp: 'llama.cpp',
  vllm: 'vLLM',
};

/** Screens with the quiet status line (nothing may look busy before the click). */
const NO_STATUS: readonly Screen[] = ['welcome', 'starting', 'proxy'];
/** Screens whose status line carries the quiet Proxy settings button. */
const PROXY_BUTTON: readonly Screen[] = ['provider', 'connect-key', 'connect-local', 'connect-local-found'];

type StateColor = 'default' | 'info' | 'success' | 'error';

function statusOf(s: WizardState): { color: StateColor; text: string; pulse: boolean } {
  if (s.screen === 'ready') return { color: 'success', text: 'Setup finished', pulse: false };
  if (s.stack === 'failed') {
    return {
      color: 'error',
      text: s.networkError ? 'Setup paused: no connection' : 'Setup paused',
      pulse: false,
    };
  }
  if (s.stack === 'ready') return { color: 'success', text: 'Local WorkFort is ready', pulse: false };
  return { color: 'info', text: 'Setting up in the background', pulse: true };
}

function serverCaption(server: LocalLlmServer): string {
  const n = server.models.length;
  return `localhost:${server.port} · ${n} ${n === 1 ? 'model' : 'models'}`;
}

interface OnboardingWizardProps {
  /** A controller to use instead of the real one (tests). */
  controller?: WizardController;
}

/**
 * The first-run wizard of Local WorkFort (desktop app only): welcome, provider
 * choice, connecting a provider, the background setup and "ready". The step
 * logic is {@link WizardController}; this component draws it.
 */
const OnboardingWizard: Component<OnboardingWizardProps> = (props) => {
  const navigate = useNavigate();
  const location = useLocation();
  const ctl =
    props.controller ??
    new WizardController(
      createWizardDeps({
        navigate: (to, options) => navigate(to, options),
        location: () => ({ pathname: location.pathname, search: location.search }),
      }),
    );

  const [st, setSt] = createSyncSignal<WizardState>(ctl.state);

  // What the person types. Kept here, in memory, while the screens stay mounted.
  const [apiKey, setApiKey] = createSignal('');
  const [address, setAddress] = createSignal('');
  const [localKey, setLocalKey] = createSignal('');
  const [model, setModel] = createSignal('');
  const [keyModel, setKeyModel] = createSignal('');
  const [proxy, setProxy] = createSignal('');
  const [proxyUser, setProxyUser] = createSignal('');
  const [proxyPassword, setProxyPassword] = createSignal('');
  const [caPem, setCaPem] = createSignal<string | null>(null);
  const [caName, setCaName] = createSignal('');
  const [caError, setCaError] = createSignal('');
  let loadedNetwork = false;
  let lastProvider: string | null = null;
  let lastPhase = '';
  let lastModelPrompt: string | null = null;
  let lastPrefill: unknown = null;

  const unsubscribe = ctl.subscribe((s) => {
    setSt(s);
    if (s.network && !loadedNetwork) {
      loadedNetwork = true;
      setProxy((p) => p || s.network?.http_proxy || s.network?.https_proxy || '');
    }
    // Another provider starts with empty fields.
    if (s.providerId !== lastProvider) {
      if (s.providerId !== null) setApiKey('');
      lastProvider = s.providerId;
    }
    // Flow has the provider: the key is not kept in the page.
    if (s.providerPhase === 'saved' && lastPhase !== 'saved') {
      setApiKey('');
      setLocalKey('');
      setAddress('');
      setModel('');
    }
    lastPhase = s.providerPhase;
    // The provider does not know the model that was tried: offer it for editing.
    if (s.modelPrompt !== null && s.modelPrompt !== lastModelPrompt) setKeyModel(s.modelPrompt);
    lastModelPrompt = s.modelPrompt;
    if (s.prefill && s.prefill !== lastPrefill) {
      setAddress(s.prefill.address);
      setModel(s.prefill.model);
    }
    lastPrefill = s.prefill;
  });
  onCleanup(() => {
    unsubscribe();
    ctl.dispose();
  });
  onSettled(() => {
    void ctl.init();
  });

  const screen = () => st().screen;
  const provider = () => providerById(st().providerId);
  /** Setup finished; only the hosted provider could not be reached. */
  const providerOnly = () => st().stack !== 'failed' && !!provider();
  const status = () => statusOf(st());

  // ── Events ──────────────────────────────────────────────────────────────

  const submitKey = (e: Event) => {
    e.preventDefault();
    ctl.submitKey(apiKey(), keyModel());
  };
  const submitLocal = (e: Event) => {
    e.preventDefault();
    ctl.submitLocal({ address: address(), key: localKey(), model: model() });
  };
  const proxyForm = () => ({
    address: proxy(),
    user: proxyUser(),
    password: proxyPassword(),
    caPem: caPem(),
  });
  const afterProxyApplied = (ok: boolean) => {
    // The page never holds a saved password.
    if (ok) setProxyPassword('');
  };
  const submitFixNetwork = async (e: Event) => {
    e.preventDefault();
    afterProxyApplied(await ctl.saveAndRetry(proxyForm()));
  };
  const submitProxy = async (e: Event) => {
    e.preventDefault();
    afterProxyApplied(await ctl.saveProxy(proxyForm()));
  };
  /** A custom input is no form control for the browser: Enter submits by hand. */
  const submitOnEnter = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    const target = e.target as HTMLElement | null;
    if (!target?.matches?.('void-input, input')) return;
    const form = target.closest('form');
    if (!form) return;
    e.preventDefault();
    form.requestSubmit();
  };
  const rowKeys = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).click();
  };

  let fileInput: HTMLInputElement | undefined;
  const pickCertificate = async () => {
    const file = fileInput?.files?.[0];
    if (!file) return;
    const text = await file.text();
    if (!text.includes('-----BEGIN CERTIFICATE-----')) {
      setCaPem(null);
      setCaName('');
      setCaError('That file has no PEM certificate.');
    } else {
      setCaError('');
      setCaPem(text);
      setCaName(file.name);
    }
    if (fileInput) fileInput.value = '';
  };
  const certificateText = () => {
    if (caName()) return caName();
    const n = st().network?.extra_ca_count ?? 0;
    return n > 0 ? `${n} ${n === 1 ? 'certificate' : 'certificates'} saved` : '';
  };

  // ── Pieces ──────────────────────────────────────────────────────────────

  const ProxyFields = () => (
    <>
      <void-field label="Proxy address">
        <void-input
          name="proxy"
          placeholder="http://proxy.example:3128"
          autocomplete="off"
          prop:value={proxy()}
          ref={voidOn('void-input', 'void-input', (e) => setProxy(e.detail.value))}
        />
      </void-field>
      <void-field label="User">
        <void-input
          name="user"
          autocomplete="off"
          prop:value={proxyUser()}
          ref={voidOn('void-input', 'void-input', (e) => setProxyUser(e.detail.value))}
        />
      </void-field>
      <void-field
        label="Password"
        helper="Agents can read this password because their commands use the proxy too."
      >
        <void-input
          type="password"
          name="password"
          autocomplete="off"
          placeholder={st().network?.has_credentials ? 'Saved. Leave empty to keep it.' : ''}
          prop:value={proxyPassword()}
          ref={voidOn('void-input', 'void-input', (e) => setProxyPassword(e.detail.value))}
        />
      </void-field>
      <void-field label="Certificate file" error={caError() || undefined}>
        <void-input
          name="cert"
          readonly
          placeholder="Choose a certificate file"
          autocomplete="off"
          prop:value={certificateText()}
          onClick={() => fileInput?.click()}
          onKeyDown={(e: KeyboardEvent) => {
            if (e.key === ' ') {
              e.preventDefault();
              fileInput?.click();
            }
          }}
        />
      </void-field>
      <input
        ref={fileInput}
        class="wizard__file"
        type="file"
        accept=".pem,.crt,.cer,.cert"
        tabindex="-1"
        aria-hidden="true"
        onChange={() => void pickCertificate()}
      />
    </>
  );

  const ProxyButton = (p: { hidden: boolean }) => (
    <void-button
      class="wizard__proxy-btn"
      variant="ghost"
      size="sm"
      hidden={p.hidden}
      onClick={() => void ctl.openProxy()}
    >
      Proxy settings
    </void-button>
  );

  const FormError = (p: { screen: Screen }) => (
    <Show when={st().screen === p.screen ? st().formError : null}>
      {(text) => (
        <void-alert color="error" role="alert">
          <void-alert-description>{text()}</void-alert-description>
        </void-alert>
      )}
    </Show>
  );

  const startingProviderRow = (): { color: StateColor; text: string; pulse: boolean } => {
    const s = st();
    if (s.providerPhase === 'saved') return { color: 'success', text: 'Done', pulse: false };
    if (s.providerPhase === 'saving' || s.providerPhase === 'testing') {
      return { color: 'info', text: s.providerPhase === 'saving' ? 'Saving' : 'Testing', pulse: true };
    }
    return { color: 'default', text: 'Waiting', pulse: false };
  };

  return (
    <div class="wizard" data-onboarding-wizard data-screen={screen()} data-stack={st().stack}>
      <svg width="0" height="0" style="position:absolute" aria-hidden="true">
        <defs>
          <symbol id="wz-chevron" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6" /></symbol>
          <symbol id="wz-back" viewBox="0 0 24 24"><path d="m15 6-6 6 6 6" /></symbol>
          <symbol id="wz-openai" viewBox="0 0 24 24">
            <circle cx="12" cy="12" r="3" />
            <path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8" />
          </symbol>
          <symbol id="wz-key" viewBox="0 0 24 24">
            <circle cx="8" cy="15" r="4" />
            <path d="m11 12 9-9M16 7l3 3" />
          </symbol>
          <symbol id="wz-server" viewBox="0 0 24 24">
            <rect x="3" y="4" width="18" height="6" rx="1.5" />
            <rect x="3" y="14" width="18" height="6" rx="1.5" />
            <path d="M7 7h.01M7 17h.01" />
          </symbol>
          <symbol id="wz-check" viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5" /></symbol>
        </defs>
      </svg>

      <main class="wizard__main" onKeyDown={submitOnEnter}>
        <div class="wizard__top">
          <void-button
            variant="ghost"
            size="sm"
            aria-label="Back"
            hidden={!st().canGoBack}
            onClick={() => ctl.back()}
          >
            <svg class="ic" aria-hidden="true"><use href="#wz-back" /></svg>
            Back
          </void-button>
        </div>

        <void-deck prop:direction={st().direction} prop:value={screen()}>
          {/* welcome */}
          <void-deck-item name="welcome" active>
            <section class="wizard__screen wizard__screen--center">
              <img class="wizard__emblem" src={logoUrl} alt="WorkFort" width="96" height="96" />
              <h1 data-void-type="title">Welcome to WorkFort</h1>
              <p class="wizard__muted">Your own team of AI agents, on this computer.</p>
              <void-button
                variant="filled"
                size="lg"
                autofocus
                data-wizard-start
                onClick={() => ctl.startLocal()}
              >
                Start Local WorkFort
              </void-button>
              <button type="button" class="wizard__quiet" data-wizard-team onClick={() => ctl.teamFort()}>
                Connect to a team fort…
              </button>
            </section>
          </void-deck-item>

          {/* provider */}
          <void-deck-item name="provider">
            <section class="wizard__screen">
              <h1 data-void-type="title">Choose an AI provider</h1>
              <void-rows class="wizard__choices">
                <For each={PROVIDERS} keyed={(p) => p.id}>
                  {(p) => (
                    <void-row
                      role="button"
                      tabindex="0"
                      data-provider={p().id}
                      onClick={() => ctl.choose(p().id)}
                      onKeyDown={rowKeys}
                    >
                      <svg class="ic lead" aria-hidden="true">
                        <use href={`#wz-${p().icon}`} />
                      </svg>
                      <void-row-text>
                        <span>{p().label}</span>
                        <Show when={p().tag}>
                          <span data-void-type="caption">{p().tag}</span>
                        </Show>
                      </void-row-text>
                      <svg class="ic chev" aria-hidden="true"><use href="#wz-chevron" /></svg>
                    </void-row>
                  )}
                </For>
              </void-rows>
              <button type="button" class="wizard__quiet" data-wizard-skip onClick={() => ctl.skip()}>
                Skip for now
              </button>
            </section>
          </void-deck-item>

          {/* connect-key */}
          <void-deck-item name="connect-key">
            <form class="wizard__screen" novalidate onSubmit={submitKey}>
              <h1 data-void-type="title">Connect {provider()?.label ?? ''}</h1>
              <p class="wizard__muted">Paste an API key. It’s stored on this computer.</p>
              <FormError screen="connect-key" />
              <void-field label="API key">
                <void-input
                  type="password"
                  name="key"
                  placeholder={provider()?.keyPlaceholder ?? 'sk-…'}
                  autocomplete="off"
                  autofocus
                  data-wizard-key
                  prop:value={apiKey()}
                  ref={voidOn('void-input', 'void-input', (e) => setApiKey(e.detail.value))}
                />
              </void-field>
              <Show when={st().modelPrompt !== null}>
                <void-field label="Model">
                  <void-input
                    name="model"
                    autocomplete="off"
                    data-wizard-model
                    prop:value={keyModel()}
                    ref={voidOn('void-input', 'void-input', (e) => setKeyModel(e.detail.value))}
                  />
                </void-field>
              </Show>
              <void-button variant="filled" type="submit" size="lg">
                Next
              </void-button>
            </form>
          </void-deck-item>

          {/* connect-local */}
          <void-deck-item name="connect-local">
            <form class="wizard__screen" novalidate onSubmit={submitLocal}>
              <h1 data-void-type="title">Connect a local model</h1>
              <FormError screen="connect-local" />
              <void-button
                size="lg"
                type="button"
                data-wizard-scan
                disabled={st().scan.status === 'scanning'}
                onClick={() => void ctl.scan()}
              >
                {st().scan.status === 'scanning' ? 'Scanning…' : 'Scan for local servers'}
              </void-button>
              <Show when={st().scan.note}>
                {(note) => <p class="wizard__caption" data-wizard-scan-note>{note()}</p>}
              </Show>
              <void-field label="Server address">
                <void-input
                  name="address"
                  type="url"
                  placeholder="http://localhost:11434"
                  autocomplete="off"
                  prop:value={address()}
                  ref={voidOn('void-input', 'void-input', (e) => setAddress(e.detail.value))}
                />
              </void-field>
              <void-field label="API key (optional)">
                <void-input
                  type="password"
                  name="key"
                  autocomplete="off"
                  prop:value={localKey()}
                  ref={voidOn('void-input', 'void-input', (e) => setLocalKey(e.detail.value))}
                />
              </void-field>
              <void-field label="Model">
                <void-input
                  name="model"
                  placeholder="llama3.1"
                  autocomplete="off"
                  prop:value={model()}
                  ref={voidOn('void-input', 'void-input', (e) => setModel(e.detail.value))}
                />
              </void-field>
              <void-button variant="filled" type="submit" size="lg">
                Next
              </void-button>
            </form>
          </void-deck-item>

          {/* connect-local-found */}
          <void-deck-item name="connect-local-found">
            <section class="wizard__screen">
              <h1 data-void-type="title">Connect a local model</h1>
              <p class="wizard__muted">
                Found {st().scan.servers.length} {st().scan.servers.length === 1 ? 'server' : 'servers'} on this
                computer.
              </p>
              <void-rows class="wizard__choices">
                <For each={st().scan.servers} keyed={(s) => `${s.kind}:${s.port}`}>
                  {(server) => (
                    <void-row
                      role="button"
                      tabindex="0"
                      data-server={server().kind}
                      onClick={() => ctl.chooseServer(server())}
                      onKeyDown={rowKeys}
                    >
                      <svg class="ic lead" aria-hidden="true"><use href="#wz-server" /></svg>
                      <void-row-text>
                        <span>{SERVER_NAMES[server().kind]}</span>
                        <span data-void-type="caption">{serverCaption(server())}</span>
                      </void-row-text>
                      <svg class="ic chev" aria-hidden="true"><use href="#wz-chevron" /></svg>
                    </void-row>
                  )}
                </For>
              </void-rows>
              <button type="button" class="wizard__quiet" onClick={() => ctl.enterAddress()}>
                Enter an address instead
              </button>
            </section>
          </void-deck-item>

          {/* starting */}
          <void-deck-item name="starting">
            <section class="wizard__screen wizard__screen--center">
              <h1 data-void-type="title">Getting WorkFort ready</h1>
              <p class="wizard__muted">This takes a minute or two.</p>
              <void-progress
                prop:value={
                  st().providerPhase === 'saving' || st().providerPhase === 'testing'
                    ? 97
                    : st().progress
                }
                aria-label="Setup progress"
              />
              <void-collapsible>
                <void-collapsible-trigger>Details</void-collapsible-trigger>
                <void-collapsible-content>
                  <void-rows>
                    <void-row>
                      <span>Local services</span>
                      <void-state
                        color={
                          st().stack === 'ready' ? 'success' : st().stack === 'failed' ? 'error' : 'info'
                        }
                        prop:pulse={st().stack === 'checking' || st().stack === 'starting'}
                      >
                        {st().stack === 'ready' ? 'Done' : st().stack === 'failed' ? 'Failed' : 'Starting'}
                      </void-state>
                    </void-row>
                    <void-row>
                      <span>Sign-in</span>
                      <void-state color={st().stack === 'ready' ? 'success' : 'default'}>
                        {st().stack === 'ready' ? 'Done' : 'Waiting'}
                      </void-state>
                    </void-row>
                    <Show when={st().providerPhase !== 'none' || st().providerSaved}>
                      <void-row>
                        <span>AI provider</span>
                        <void-state color={startingProviderRow().color} prop:pulse={startingProviderRow().pulse}>
                          {startingProviderRow().text}
                        </void-state>
                      </void-row>
                    </Show>
                  </void-rows>
                  <Show when={st().detail}>
                    <p class="wizard__caption" data-wizard-detail>{st().detail}</p>
                  </Show>
                </void-collapsible-content>
              </void-collapsible>
              <ProxyButton hidden={false} />
            </section>
          </void-deck-item>

          {/* ready */}
          <void-deck-item name="ready">
            <section class="wizard__screen wizard__screen--center">
              <svg class="ic big ok" aria-hidden="true"><use href="#wz-check" /></svg>
              <h1 data-void-type="title">WorkFort is ready</h1>
              <p class="wizard__muted">
                {st().providerSaved
                  ? 'Your first agent will say hello in #general.'
                  : 'Add an AI provider later to meet your first agent.'}
              </p>
              <Show when={st().open === 'failed'}>
                <void-alert color="error" role="alert" data-wizard-open-error>
                  <void-alert-description>
                    Your first agent could not start: {st().openError}
                  </void-alert-description>
                </void-alert>
              </Show>
              <void-button
                variant="filled"
                size="lg"
                data-wizard-open
                disabled={st().open === 'opening'}
                autofocus
                onClick={() => void ctl.openWorkFort()}
              >
                {st().open === 'failed' ? 'Try again' : 'Open WorkFort'}
              </void-button>
              <Show when={st().open === 'failed'}>
                <button
                  type="button"
                  class="wizard__quiet"
                  data-wizard-open-anyway
                  onClick={() => void ctl.openGeneralAnyway()}
                >
                  Open #general anyway
                </button>
              </Show>
              <Show when={st().open !== 'failed'}>
                <button type="button" class="wizard__quiet" data-wizard-add onClick={() => ctl.addAnother()}>
                  Add another provider
                </button>
              </Show>
            </section>
          </void-deck-item>

          {/* fix-engine */}
          <void-deck-item name="fix-engine">
            <section class="wizard__screen">
              <h1 data-void-type="title">{st().blocker?.title ?? 'WorkFort could not start'}</h1>
              <p class="wizard__muted" data-wizard-blocker>{st().blocker?.text}</p>
              <void-button variant="filled" size="lg" data-wizard-retry onClick={() => void ctl.retry()}>
                Try again
              </void-button>
            </section>
          </void-deck-item>

          {/* fix-network */}
          <void-deck-item name="fix-network">
            <form class="wizard__screen" novalidate onSubmit={submitFixNetwork}>
              <h1 data-void-type="title" data-wizard-network-title>
                {providerOnly() ? `WorkFort can’t reach ${provider()?.label}` : 'WorkFort can’t reach the internet'}
              </h1>
              <p class="wizard__muted" data-wizard-network-text>
                {providerOnly()
                  ? 'If this computer uses a proxy, enter it here.'
                  : 'Setup could not download what it needs. If this computer uses a proxy, enter it here.'}
              </p>
              <Show when={st().networkError}>
                <p class="wizard__caption" data-wizard-network-error>{st().networkError}</p>
              </Show>
              <Show when={st().proxyError}>
                {(text) => (
                  <void-alert color="error" role="alert">
                    <void-alert-description>{text()}</void-alert-description>
                  </void-alert>
                )}
              </Show>
              <ProxyFields />
              <void-button variant="filled" type="submit" size="lg" disabled={st().proxyBusy}>
                Try again
              </void-button>
            </form>
          </void-deck-item>

          {/* proxy */}
          <void-deck-item name="proxy">
            <form class="wizard__screen" novalidate onSubmit={submitProxy}>
              <h1 data-void-type="title">Proxy settings</h1>
              <Show when={st().proxyError}>
                {(text) => (
                  <void-alert color="error" role="alert">
                    <void-alert-description>{text()}</void-alert-description>
                  </void-alert>
                )}
              </Show>
              <ProxyFields />
              <void-button variant="filled" type="submit" size="lg" disabled={st().proxyBusy}>
                Save
              </void-button>
            </form>
          </void-deck-item>
        </void-deck>

        <footer class="wizard__status" hidden={NO_STATUS.includes(screen())}>
          <void-state color={status().color} prop:pulse={status().pulse} data-wizard-status>
            {status().text}
          </void-state>
          <ProxyButton hidden={!PROXY_BUTTON.includes(screen())} />
        </footer>
      </main>
    </div>
  );
};

export default OnboardingWizard;

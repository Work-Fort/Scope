import { createSignal, For, onCleanup, onSettled, Show, type Component } from 'solid-js';
import { useLocation, useNavigate } from '@solidjs/router';
import './onboarding-wizard.css';
import logoUrl from '../assets/workfort-logo.svg?url';
import { createSyncSignal } from '../lib/sync-signal';
import { voidOn } from '../lib/void-events';
import { createWizardDeps } from '../lib/onboarding/deps';
import { WizardController, type Screen, type WizardState } from '../lib/onboarding/controller';
import { programById, providerById } from '../lib/onboarding/providers';
import type { LocalLlmServer } from '../lib/mobile';

const SERVER_NAMES: Record<LocalLlmServer['kind'], string> = {
  ollama: 'Ollama',
  llama_cpp: 'llama.cpp',
  vllm: 'vLLM',
};

/** Screens with the quiet status line (nothing may look busy before the click). */
const NO_STATUS: readonly Screen[] = ['welcome', 'local-choice', 'fort-choice', 'starting', 'proxy'];
/** Screens whose status line carries the quiet Proxy settings button. */
const PROXY_BUTTON: readonly Screen[] = [
  'provider',
  'connect-method',
  'connect-key',
  'connect-chatgpt',
  'connect-download',
  'connect-claude',
  'connect-copilot',
  'connect-local',
  'connect-local-found',
];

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
 * The first-run wizard (desktop app only): where to run WorkFort, then for
 * Local WorkFort the provider choice, connecting a provider, the background setup and "ready". The step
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
  // The code or address typed on the sign-in screen: a secret, memory only.
  const [answer, setAnswer] = createSignal('');
  const [copied, setCopied] = createSignal<'' | 'link' | 'code'>('');
  const [copyFailed, setCopyFailed] = createSignal('');
  const [quickConfirm, setQuickConfirm] = createSignal(false);
  let lastEpoch = -1;
  let lastSignIn = false;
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
    // What was typed goes with the link it was for, and when the screen closes.
    const epoch = s.signIn?.answerEpoch ?? -1;
    if (!s.signIn || (epoch !== lastEpoch && lastEpoch !== -1)) {
      setAnswer('');
      setCopied('');
      setCopyFailed('');
    }
    if (!!s.signIn !== lastSignIn && !s.signIn) setCopied('');
    lastEpoch = epoch;
    lastSignIn = !!s.signIn;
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
  const program = () => programById(st().providerId);
  /** The provider that `connect-method` is about. */
  const row = () => st().rows.find((r) => r.id === st().rowId);
  /** Setup finished; only the hosted provider could not be reached. */
  const providerOnly = () => st().stack !== 'failed' && !!provider();
  const status = () => statusOf(st());

  // ── Events ──────────────────────────────────────────────────────────────

  const submitKey = (e: Event) => {
    e.preventDefault();
    ctl.submitKey(apiKey(), keyModel());
  };
  const submitAnswer = (e: Event) => {
    e.preventDefault();
    const text = answer();
    void ctl.submitSignInAnswer(text);
  };
  /** Copies a secret to the clipboard; when that fails, shows it to select. */
  const copy = async (what: 'link' | 'code', text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyFailed('');
      setCopied(what);
    } catch {
      setCopied('');
      setCopyFailed(text);
    }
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
          <symbol id="wz-spark" viewBox="0 0 24 24">
            <path d="M12 3c.6 4.8 2.2 6.4 7 7-4.8.6-6.4 2.2-7 7-.6-4.8-2.2-6.4-7-7 4.8-.6 6.4-2.2 7-7Z" />
            <path d="M19 17v4M17 19h4" />
          </symbol>
          <symbol id="wz-person" viewBox="0 0 24 24">
            <circle cx="12" cy="8" r="4" />
            <path d="M4 21c1-4 4-6 8-6s7 2 8 6" />
          </symbol>
          <symbol id="wz-claude" viewBox="0 0 24 24">
            <path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4" />
          </symbol>
          <symbol id="wz-branch" viewBox="0 0 24 24">
            <circle cx="6" cy="6" r="2" />
            <circle cx="6" cy="18" r="2" />
            <circle cx="18" cy="8" r="2" />
            <path d="M6 8v8M18 10c0 4-6 3-10 7" />
          </symbol>
          <symbol id="wz-shield" viewBox="0 0 24 24">
            <path d="M12 3 5 6v5c0 4.5 2.8 8.2 7 10 4.2-1.8 7-5.5 7-10V6Z" />
            <path d="m9 12 2 2 4-4" />
          </symbol>
          <symbol id="wz-bolt" viewBox="0 0 24 24"><path d="M13 3 5 14h6l-1 7 8-11h-6Z" /></symbol>
          <symbol id="wz-cloud" viewBox="0 0 24 24">
            <path d="M7 18a4 4 0 0 1-.6-7.95A6 6 0 0 1 18 9.5a4.25 4.25 0 0 1-.5 8.5Z" />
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
              <p class="wizard__muted">Choose how you want to get started.</p>
              <div class="wizard__start">
                <void-button
                  variant="filled"
                  size="lg"
                  autofocus
                  data-wizard-run-locally
                  onClick={() => ctl.runLocally()}
                >
                  Run Locally
                </void-button>
                <void-button variant="outline" size="lg" data-wizard-fort onClick={() => ctl.chooseFort()}>
                  New or Existing Fort
                </void-button>
              </div>
            </section>
          </void-deck-item>

          {/* local-choice: only when this app can also run without containers */}
          <void-deck-item name="local-choice">
            <section class="wizard__screen">
              <div class="wizard__heading">
                <h1 data-void-type="title">Run Locally</h1>
                <p class="wizard__muted">Choose how to run WorkFort on this computer.</p>
              </div>
              <void-rows class="wizard__choices">
                <void-row
                  role="button"
                  tabindex="0"
                  data-wizard-secure-start
                  onClick={() => ctl.startLocal()}
                  onKeyDown={rowKeys}
                >
                  <svg class="ic lead" aria-hidden="true"><use href="#wz-shield" /></svg>
                  <void-row-text>
                    <span class="wizard__label">
                      Secure Start <void-badge size="sm">Recommended</void-badge>
                    </span>
                    <span data-void-type="caption">Runs in Podman or Docker so AI agents can't access files on your computer.</span>
                  </void-row-text>
                  <svg class="ic chev" aria-hidden="true"><use href="#wz-chevron" /></svg>
                </void-row>
                <void-row
                  role="button"
                  tabindex="0"
                  data-wizard-quick-start
                  onClick={() => setQuickConfirm(true)}
                  onKeyDown={rowKeys}
                >
                  <svg class="ic lead" aria-hidden="true"><use href="#wz-bolt" /></svg>
                  <void-row-text>
                    <span>Quick Start</span>
                    <span data-void-type="caption">Runs directly on this computer without containers.</span>
                  </void-row-text>
                  <svg class="ic chev" aria-hidden="true"><use href="#wz-chevron" /></svg>
                </void-row>
              </void-rows>
            </section>
          </void-deck-item>

          {/* fort-choice */}
          <void-deck-item name="fort-choice">
            <section class="wizard__screen">
              <div class="wizard__heading">
                <h1 data-void-type="title">New or Existing Fort</h1>
                <p class="wizard__muted">Create a hosted Fort or connect to one you already have.</p>
              </div>
              <void-rows class="wizard__choices">
                <Show when={st().cloudCreate}>
                  <void-row
                    role="button"
                    tabindex="0"
                    data-wizard-cloud-create
                    onClick={() => ctl.createCloudFort()}
                    onKeyDown={rowKeys}
                  >
                    <svg class="ic lead" aria-hidden="true"><use href="#wz-cloud" /></svg>
                    <void-row-text>
                      <span>Create a WorkFort Cloud Fort</span>
                      <span data-void-type="caption">Set up a hosted Fort on workfort.app.</span>
                    </void-row-text>
                    <svg class="ic chev" aria-hidden="true"><use href="#wz-chevron" /></svg>
                  </void-row>
                </Show>
                <void-row
                  role="button"
                  tabindex="0"
                  data-wizard-existing-fort
                  onClick={() => ctl.teamFort()}
                  onKeyDown={rowKeys}
                >
                  <svg class="ic lead" aria-hidden="true"><use href="#wz-server" /></svg>
                  <void-row-text>
                    <span>Sign in to an Existing Fort</span>
                    <span data-void-type="caption">Connect to a WorkFort Cloud or self-hosted Fort by address.</span>
                  </void-row-text>
                  <svg class="ic chev" aria-hidden="true"><use href="#wz-chevron" /></svg>
                </void-row>
              </void-rows>
            </section>
          </void-deck-item>

          {/* provider */}
          <void-deck-item name="provider">
            <section class="wizard__screen">
              <h1 data-void-type="title">Choose an AI provider</h1>
              <void-rows class="wizard__choices">
                <For each={st().rows} keyed={(p) => p.id}>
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

          {/* connect-method: OpenAI, Antigravity and Claude */}
          <void-deck-item name="connect-method">
            <section class="wizard__screen">
              <h1 data-void-type="title">How do you want to connect?</h1>
              <void-rows class="wizard__choices">
                <Show when={row()?.subscription}>
                  <void-row
                    role="button"
                    tabindex="0"
                    data-method="subscription"
                    onClick={() => ctl.connectWith('subscription')}
                    onKeyDown={rowKeys}
                  >
                    <svg class="ic lead" aria-hidden="true"><use href="#wz-person" /></svg>
                    <void-row-text>
                      <span>Subscription</span>
                      <span data-void-type="caption">{`Sign in with your ${row()?.account ?? ''} account`}</span>
                    </void-row-text>
                    <svg class="ic chev" aria-hidden="true"><use href="#wz-chevron" /></svg>
                  </void-row>
                </Show>
                <void-row
                  role="button"
                  tabindex="0"
                  data-method="key"
                  onClick={() => ctl.connectWith('key')}
                  onKeyDown={rowKeys}
                >
                  <svg class="ic lead" aria-hidden="true"><use href="#wz-key" /></svg>
                  <void-row-text>
                    <span>API key</span>
                    <span data-void-type="caption">{`Paste a key from ${row()?.keyFrom ?? ''}`}</span>
                  </void-row-text>
                  <svg class="ic chev" aria-hidden="true"><use href="#wz-chevron" /></svg>
                </void-row>
              </void-rows>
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

          {/* connect-chatgpt: the app signs in through the browser, nothing is downloaded */}
          <void-deck-item name="connect-chatgpt">
            <section class="wizard__screen">
              <h1 data-void-type="title">Connect OpenAI</h1>
              <FormError screen="connect-chatgpt" />
              <p class="wizard__muted">WorkFort opens your browser, where you sign in to ChatGPT.</p>
              <p class="wizard__muted">Every agent using this account can read its sign-in folder.</p>
              <void-button
                variant="filled"
                size="lg"
                data-wizard-chatgpt
                onClick={() => ctl.downloadAndSignIn()}
              >
                Continue with ChatGPT
              </void-button>
            </section>
          </void-deck-item>

          {/* connect-download: Antigravity */}
          <void-deck-item name="connect-download">
            <section class="wizard__screen">
              <h1 data-void-type="title">Connect Antigravity</h1>
              <FormError screen="connect-download" />
              <p class="wizard__muted">
                WorkFort downloads Antigravity from the official Google release site, about 150 MB.
              </p>
              <p class="wizard__muted">Every agent using this account can read its sign-in folder.</p>
              <void-button
                variant="filled"
                size="lg"
                data-wizard-download
                onClick={() => ctl.downloadAndSignIn()}
              >
                Download &amp; Sign In
              </void-button>
            </section>
          </void-deck-item>

          {/* connect-claude */}
          <void-deck-item name="connect-claude">
            <section class="wizard__screen">
              <h1 data-void-type="title">Connect Claude</h1>
              <FormError screen="connect-claude" />
              <p class="wizard__muted">
                WorkFort downloads Claude from the official Anthropic release site, about 150 MB.
              </p>
              <p class="wizard__muted">Every agent using this account can read its sign-in folder.</p>
              <void-button
                variant="filled"
                size="lg"
                data-wizard-download
                onClick={() => ctl.downloadAndSignIn()}
              >
                Download &amp; Sign In
              </void-button>
            </section>
          </void-deck-item>

          {/* connect-copilot */}
          <void-deck-item name="connect-copilot">
            <section class="wizard__screen">
              <h1 data-void-type="title">Connect GitHub Copilot</h1>
              <FormError screen="connect-copilot" />
              <p class="wizard__muted">
                WorkFort downloads GitHub Copilot from the official GitHub release site, about 150 MB.
              </p>
              <p class="wizard__muted">Every agent using this account can read its sign-in folder.</p>
              <void-button
                variant="filled"
                size="lg"
                data-wizard-download
                onClick={() => ctl.downloadAndSignIn()}
              >
                Download &amp; Sign In
              </void-button>
            </section>
          </void-deck-item>

          {/* sign-in: not in the approved design */}
          <void-deck-item name="sign-in">
            <Show when={st().signIn}>
              {(v) => (
                <form class="wizard__screen" novalidate data-wizard-signin onSubmit={submitAnswer}>
                  <h1 data-void-type="title">Sign in to {v().product}</h1>
                  <Show when={v().finishing}>
                    <p class="wizard__muted" role="status" data-signin-finishing>
                      Setting up the model.
                    </p>
                  </Show>
                  <Show when={v().finishError}>
                    {(text) => (
                      <>
                        <void-alert color="error" role="alert" data-signin-finish-error>
                          <void-alert-description>{text()}</void-alert-description>
                        </void-alert>
                        <void-button
                          variant="filled"
                          size="lg"
                          type="button"
                          data-signin-retry-finish
                          onClick={() => void ctl.retryFinish()}
                        >
                          Try again
                        </void-button>
                      </>
                    )}
                  </Show>
                  <Show when={!v().finishing && !v().finishError}>
                    <Show when={v().error}>
                      {(text) => (
                        <void-alert color="error" role="alert" data-signin-error>
                          <void-alert-description>{text()}</void-alert-description>
                        </void-alert>
                      )}
                    </Show>
                    <Show when={v().newLink}>
                      <p class="wizard__muted" role="status" data-signin-new-link>
                        This link is new. The earlier one no longer works.
                      </p>
                    </Show>
                    <Show when={v().failedReason}>
                      {(reason) => (
                        <void-alert color="error" role="alert" data-signin-failed>
                          <void-alert-description>{reason()}</void-alert-description>
                        </void-alert>
                      )}
                    </Show>
                    <Show when={v().stillWorks}>
                      <p class="wizard__muted" role="status" data-signin-still-works>
                        Your current sign-in still works.
                      </p>
                      <void-button
                        size="lg"
                        type="button"
                        data-signin-continue-current
                        onClick={() => void ctl.continueWithCurrentSignIn()}
                      >
                        Continue with it
                      </void-button>
                    </Show>
                    <Show when={v().preparing && !v().slow}>
                      <p class="wizard__muted" role="status" data-signin-preparing>
                        Preparing the sign-in
                      </p>
                    </Show>
                    <Show when={v().inBrowser}>
                      <p class="wizard__muted" role="status" data-signin-browser>
                        Sign in to ChatGPT in the browser window that WorkFort opened, then come back here.
                      </p>
                    </Show>
                    <Show when={v().slow}>
                      <p class="wizard__muted" role="status" data-signin-slow>
                        {program()?.id === 'chatgpt'
                          ? 'The sign-in service isn’t answering yet. Your browser opens as soon as it does.'
                          : 'The sign-in service isn’t answering yet. If the link arrives later, it will show up here.'}
                      </p>
                    </Show>
                    <Show when={v().expired}>
                      <p class="wizard__muted" role="status" data-signin-expired>
                        This sign-in has run out. Start again to get a new link.
                      </p>
                    </Show>
                    <Show when={v().unsafeLink}>
                      <p class="wizard__muted" role="status" data-signin-unsafe>
                        The sign-in page sent a link that is not safe to open, so it is not shown.
                      </p>
                    </Show>
                    <Show when={v().url}>
                      {(href) => (
                        <div class="wizard__stack" data-signin-link>
                          <p class="wizard__muted">Open the page and sign in there, then come back to this window.</p>
                          <a
                            class="wizard__link"
                            href={href()}
                            target="_blank"
                            rel="noopener noreferrer"
                            data-signin-url
                          >
                            Open the {v().product} sign-in page
                          </a>
                          <div class="wizard__actions">
                            <void-button
                              size="sm"
                              type="button"
                              data-signin-copy-link
                              onClick={() => void copy('link', href())}
                            >
                              Copy link
                            </void-button>
                            <Show when={copied() === 'link'}>
                              <span data-void-type="caption" role="status">
                                Link copied.
                              </span>
                            </Show>
                          </div>
                        </div>
                      )}
                    </Show>
                    <Show when={v().userCode}>
                      {(code) => (
                        <div class="wizard__stack" data-signin-code>
                          <p class="wizard__muted">Enter this code on that page:</p>
                          <strong class="wizard__code" data-signin-user-code>
                            {code()}
                          </strong>
                          <div class="wizard__actions">
                            <void-button
                              size="sm"
                              type="button"
                              data-signin-copy-code
                              onClick={() => void copy('code', code())}
                            >
                              Copy code
                            </void-button>
                            <Show when={copied() === 'code'}>
                              <span data-void-type="caption" role="status">
                                Code copied.
                              </span>
                            </Show>
                          </div>
                        </div>
                      )}
                    </Show>
                    <Show when={v().waiting}>
                      <p class="wizard__muted" role="status" data-signin-waiting>
                        Waiting for you to finish there. WorkFort goes on by itself.
                      </p>
                    </Show>
                    <Show when={copyFailed()}>
                      {(text) => (
                        <div role="status" data-signin-copy-failed>
                          <p class="wizard__muted">It could not be copied. Select the text below and copy it yourself:</p>
                          <p class="wizard__select">{text()}</p>
                        </div>
                      )}
                    </Show>
                    <Show when={v().needsInput}>
                      <void-field
                        label="Code"
                        helper={
                          program()?.id === 'antigravity'
                            ? 'Paste the code from the sign-in page. The whole address of the last page also works.'
                            : 'Paste the code from the sign-in page.'
                        }
                      >
                        <void-input
                          name="answer"
                          autocomplete="off"
                          data-signin-answer
                          prop:value={answer()}
                          ref={voidOn('void-input', 'void-input', (e) => setAnswer(e.detail.value))}
                        />
                      </void-field>
                      <void-button variant="filled" type="submit" size="lg" disabled={v().busy} data-signin-send>
                        Continue
                      </void-button>
                    </Show>
                    <Show when={v().checking}>
                      <p class="wizard__muted" role="status" data-signin-checking>
                        <Show
                          when={v().checkingSlow}
                          fallback={
                            program()?.id === 'chatgpt'
                              ? 'You’re signed in. Waiting for WorkFort to confirm it.'
                              : 'Checking the code. This can take up to 2 minutes.'
                          }
                        >
                          {program()?.id === 'chatgpt'
                            ? 'Confirming the sign-in is taking longer than usual. You can keep waiting, or try again.'
                            : 'Checking the code is taking longer than usual. You can keep waiting, or try again with a new link.'}
                        </Show>
                      </p>
                    </Show>
                    <Show when={v().inBrowser || v().slow || v().checkingSlow || v().expired || !!v().failedReason}>
                      <void-button
                        variant={v().stillWorks || v().inBrowser ? 'outline' : 'filled'}
                        size="lg"
                        type="button"
                        disabled={v().busy}
                        data-signin-try-again
                        onClick={() => void ctl.signInTryAgain()}
                      >
                        {v().inBrowser ? 'Open the browser again' : v().expired ? 'Start again' : 'Try again'}
                      </void-button>
                    </Show>
                  </Show>
                </form>
              )}
            </Show>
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
              <p class="wizard__muted" data-wizard-step>
                {st().step ?? 'This takes a minute or two.'}
              </p>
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
                <button type="button" class="wizard__quiet" data-wizard-project onClick={() => void ctl.newProject()}>
                  Create or import a project
                </button>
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

      <void-dialog
        size="sm"
        prop:open={quickConfirm()}
        ref={voidOn('void-dialog', 'void-close', () => setQuickConfirm(false))}
        data-dialog="quick-start-confirm"
      >
        <void-dialog-title>Use Secure Start instead?</void-dialog-title>
        <void-dialog-description>
          Running in Podman or Docker keeps AI agents isolated so they can't access files on your computer. We
          recommend Secure Start for everyday use.
        </void-dialog-description>
        <void-dialog-actions>
          <void-button
            variant="filled"
            data-quick-start-secure
            onClick={() => {
              setQuickConfirm(false);
              ctl.startLocal();
            }}
          >
            Use Secure Start
          </void-button>
          <void-button
            variant="outline"
            data-quick-start-continue
            onClick={() => {
              setQuickConfirm(false);
              ctl.startQuick();
            }}
          >
            Continue with Quick Start
          </void-button>
        </void-dialog-actions>
      </void-dialog>
    </div>
  );
};

export default OnboardingWizard;

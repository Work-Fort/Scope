import { For, Show, createSignal, onCleanup, onSettled, type Component } from 'solid-js';
import type { ServiceInfo } from '../lib/api';
import { getLogFile, isAndroidApp, isNativeApp } from '../lib/mobile';
import { loadedRemoteInfo, remoteStamp, type RemoteInfo } from '../lib/remotes';
import { SCOPE_VERSION, SHELL_LIBRARIES, SHELL_LIBRARY_NAMES } from '../lib/version';
import { fortName } from '../stores/services';
import { fortServices } from '../lib/hosted-services';
import { voidOn } from '../lib/void-events';
import AndroidUpdateSettings from './android-update-settings';
import AppUpdateSettings from './app-update-settings';

export type Runtime = 'Desktop' | 'Android' | 'Web';
export type LoadState = 'no-ui' | 'not-loaded' | 'loaded' | 'update-pending';

const NONE = 'Not available';
const HASH_CHARS = 12;
const FEEDBACK_MS = 2000;

export function currentRuntime(): Runtime {
  if (isAndroidApp()) return 'Android';
  if (isNativeApp()) return 'Desktop';
  return 'Web';
}

/** Whether a service's UI has loaded in this session, and from which build. */
export function loadState(svc: ServiceInfo): LoadState {
  if (!svc.ui) return 'no-ui';
  const loaded = loadedRemoteInfo(svc.name);
  if (!loaded) return 'not-loaded';
  return remoteStamp(loaded) === remoteStamp(svc) ? 'loaded' : 'update-pending';
}

const LOAD_LABELS: Record<LoadState, string> = {
  'no-ui': 'No UI',
  'not-loaded': 'Not loaded',
  loaded: 'Loaded',
  'update-pending': 'Update pending',
};

const LOAD_COLORS: Record<LoadState, 'default' | 'success' | 'warning'> = {
  'no-ui': 'default',
  'not-loaded': 'default',
  loaded: 'success',
  'update-pending': 'warning',
};

const shortHash = (hash: string) => hash.slice(0, HASH_CHARS);
const clean = (s?: string) => s?.trim() || undefined;

/** `v0.83.0 · 3f9a1c2b7d4e` style summary of a build, or `Not available`. */
function buildText(info: { version?: string; ui_hash?: string }, full = false): string {
  const version = clean(info.version);
  const hash = clean(info.ui_hash);
  const parts = [version, hash && (full ? hash : shortHash(hash))].filter(Boolean);
  return parts.length ? parts.join(' · ') : NONE;
}

/** A build's version and shortened UI hash (full hash on hover). */
const Build: Component<{ info: { version?: string; ui_hash?: string }; kind: string }> = (props) => {
  const version = () => clean(props.info.version);
  const hash = () => clean(props.info.ui_hash);
  return (
    <span class="about-settings__build" data-about-build={props.kind}>
      <Show when={version() || hash()} fallback={NONE}>
        <Show when={version()}>{(v) => <span data-about-version>{v()}</span>}</Show>
        <Show when={version() && hash()}> · </Show>
        <Show when={hash()}>
          {(h) => (
            <span data-void-type="code" data-about-hash title={h()}>
              {shortHash(h())}
            </span>
          )}
        </Show>
      </Show>
    </span>
  );
};

/** Plain-text summary for bug reports and support threads. */
export function diagnosticsText(logFile?: string | null): string {
  const lines = [
    'WorkFort diagnostics',
    `Scope: ${SCOPE_VERSION}`,
    `Runtime: ${currentRuntime()}`,
    `Fort: ${fortName() || NONE}`,
    ...(logFile ? [`Log file: ${logFile}`] : []),
    ...SHELL_LIBRARY_NAMES.map((name) => `${name}: ${SHELL_LIBRARIES[name] ?? 'unknown'}`),
    '',
    'Services:',
  ];
  const list = fortServices();
  if (list.length === 0) lines.push('  (none)');
  for (const svc of list) {
    const state = loadState(svc);
    let line =
      `- ${svc.name} (${svc.label}): ${svc.connected ? 'connected' : 'disconnected'}` +
      `, version ${clean(svc.version) ?? NONE}, ui_hash ${clean(svc.ui_hash) ?? NONE}, UI ${LOAD_LABELS[state].toLowerCase()}`;
    if (state === 'update-pending') {
      const loaded = loadedRemoteInfo(svc.name) as RemoteInfo;
      line += ` (loaded ${buildText(loaded, true)})`;
    }
    lines.push(line);
  }
  return lines.join('\n');
}

/** Settings > About: Scope's build, shell libraries and connected services' UIs. */
const AboutSettings: Component = () => {
  const [feedback, setFeedback] = createSignal<'' | 'copied' | 'failed'>('');
  const [logFile, setLogFile] = createSignal<string | null>(null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));

  onSettled(() => {
    getLogFile()
      .then((path) => setLogFile(path))
      .catch(() => {});
  });

  function show(next: 'copied' | 'failed') {
    setFeedback(next);
    clearTimeout(timer);
    timer = setTimeout(() => setFeedback(''), FEEDBACK_MS);
  }

  async function copyDiagnostics() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(diagnosticsText(logFile()));
      show('copied');
    } catch {
      show('failed');
    }
  }

  return (
    <div class="about-settings">
      <AppUpdateSettings />
      <AndroidUpdateSettings />

      <section class="about-settings__group" aria-labelledby="about-workfort">
        <h3 class="about-settings__heading" id="about-workfort">WorkFort</h3>
        <void-rows>
          <void-row>
            <void-row-text><span>Version</span></void-row-text>
            <span data-void-type="code" data-about="scope-version">{SCOPE_VERSION}</span>
          </void-row>
          <void-row>
            <void-row-text><span>Runtime</span></void-row-text>
            <span data-about="runtime">{currentRuntime()}</span>
          </void-row>
          <void-row>
            <void-row-text><span>Fort</span></void-row-text>
            <span data-about="fort">{fortName() || NONE}</span>
          </void-row>
          <Show when={logFile()}>
            {(path) => (
              <void-row>
                <void-row-text>
                  <span>Log file</span>
                  <span data-void-type="caption" class="about-settings__path" data-about="log-file">{path()}</span>
                </void-row-text>
              </void-row>
            )}
          </Show>
          <For each={SHELL_LIBRARY_NAMES}>
            {(name) => (
              <void-row>
                <void-row-text><span>{name}</span></void-row-text>
                <span data-void-type="code" data-about-library={name}>
                  {SHELL_LIBRARIES[name] ?? 'unknown'}
                </span>
              </void-row>
            )}
          </For>
        </void-rows>
      </section>

      <section class="about-settings__group" aria-labelledby="about-services">
        <h3 class="about-settings__heading" id="about-services">Connected services</h3>
        <Show
          when={fortServices().length > 0}
          fallback={<p class="about-settings__empty" data-about="no-services">No services connected.</p>}
        >
          <void-rows>
            <For each={fortServices()} keyed={(s: ServiceInfo) => s.name}>
              {(svc) => {
                const state = () => loadState(svc());
                return (
                  <void-row data-about-service={svc().name} data-load-state={state()}>
                    <void-row-text>
                      <span class="about-settings__service">
                        <void-status-dot status={svc().connected ? 'online' : 'offline'} />
                        <span>{svc().label}</span>
                      </span>
                      <span data-void-type="caption" class="about-settings__caption">
                        {svc().name}
                        {' · '}
                        <Build info={svc()} kind="advertised" />
                      </span>
                      <Show when={state() === 'update-pending'}>
                        <span data-void-type="caption" class="about-settings__caption">
                          {'Loaded '}
                          <Build info={loadedRemoteInfo(svc().name) ?? {}} kind="loaded" />
                          {' · available '}
                          <Build info={svc()} kind="available" />
                        </span>
                      </Show>
                    </void-row-text>
                    <void-badge
                      size="sm"
                      color={LOAD_COLORS[state()]}
                      variant={LOAD_COLORS[state()] === 'default' ? 'outline' : 'filled'}
                      data-about="load-state"
                    >
                      {LOAD_LABELS[state()]}
                    </void-badge>
                  </void-row>
                );
              }}
            </For>
          </void-rows>
        </Show>
      </section>

      <div class="about-settings__actions">
        <void-button
          size="sm"
          variant="outline"
          data-about="copy"
          ref={voidOn('void-button', 'void-click', () => void copyDiagnostics())}
        >
          Copy diagnostics
        </void-button>
        <span role="status" class="about-settings__feedback" data-about="copy-status">
          {feedback() === 'copied' ? 'Copied' : feedback() === 'failed' ? 'Could not copy' : ''}
        </span>
      </div>
    </div>
  );
};

export default AboutSettings;

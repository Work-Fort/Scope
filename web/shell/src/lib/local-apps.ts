/**
 * The desktop app's {@link AppLauncherBackend}: App Store Phase B on Local
 * WorkFort, through the `local_app_*` Tauri commands (`src-tauri/src/local/apps.rs`).
 */
import type { CatalogApp } from './app-catalog';
import {
  setAppLauncherBackend,
  type AppLauncherBackend,
  type DeployInputs,
  type FortOidcContext,
  type LocalAppStatus,
} from './app-deploy';
import { isTauriDesktop } from './mobile';

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

const tauriInvoke: Invoke = async (cmd, args) => {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke(cmd, args);
};

/** Tauri rejects with the command's error string: make it an `Error`. */
function wrap(invoke: Invoke): Invoke {
  return async (cmd, args) => {
    try {
      return await invoke(cmd, args);
    } catch (e) {
      throw e instanceof Error ? e : new Error(typeof e === 'string' ? e : 'The Local WorkFort command failed');
    }
  };
}

/** The catalog entry as `local_app_install` takes it. */
export function installSpec(app: CatalogApp) {
  return { name: app.name, label: app.label, version: app.version, container: app.container };
}

/** Only values the user filled in; empty secrets are generated or kept by Rust. */
export function installInputs(app: CatalogApp, inputs: DeployInputs) {
  const env: Record<string, string> = {};
  for (const e of app.container.env) {
    const v = (inputs.env[e.name] ?? '').trim();
    if (v) env[e.name] = v;
  }
  const binds: Record<string, string> = {};
  for (const vol of app.container.volumes) {
    const p = (inputs.binds[vol.name] ?? '').trim();
    if (vol.kind === 'bind' && p) binds[vol.name] = p;
  }
  return { env, binds };
}

export function createLocalAppBackend(invoke: Invoke = tauriInvoke): AppLauncherBackend {
  const call = wrap(invoke);
  return {
    launch: (app, inputs) =>
      call<{ url: string }>('local_app_install', { spec: installSpec(app), inputs: installInputs(app, inputs) }),
    oidcContext: () => call<FortOidcContext>('local_app_oidc_context'),
    pickDirectory: (title) => call<string | null>('local_pick_directory', { title: title ?? null }),
    list: () => call<LocalAppStatus[]>('local_app_list'),
    start: async (name) => void (await call('local_app_start', { name })),
    stop: async (name) => void (await call('local_app_stop', { name })),
    logs: (name, tail = 500) => call<string>('local_app_logs', { name, tail }),
    uninstall: async (name, removeData) => void (await call('local_app_uninstall', { name, removeData })),
  };
}

/** Registers the backend in the desktop app (Linux, macOS, Windows) only. */
export function installLocalAppBackend(): void {
  if (isTauriDesktop()) setAppLauncherBackend(createLocalAppBackend());
}

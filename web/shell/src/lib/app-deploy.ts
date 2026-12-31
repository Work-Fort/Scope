/**
 * Remote deploy helper for catalog apps: generates a `docker-compose.yml` and
 * its `.env` for a fort that runs the app on another host (Phase A). On the
 * desktop app's Local WorkFort (fort `local`), catalog apps are installed and
 * managed as local containers (Phase B) through {@link AppLauncherBackend}.
 */
import { fetchServices } from './api';
import { isHttpUrl, type CatalogApp, type CatalogEnvVar } from './app-catalog';

/** Values for the standard WorkFort placeholders in `env[].default`. */
export interface FortOidcContext {
  issuer: string;
  audience: string;
  jwksUrl: string;
}

const PLACEHOLDERS: Record<string, keyof FortOidcContext> = {
  WORKFORT_OIDC_ISSUER: 'issuer',
  WORKFORT_OIDC_AUDIENCE: 'audience',
  WORKFORT_OIDC_JWKS_URL: 'jwksUrl',
};

/** The fort settings that the app's environment uses, in the order the setup window has them. */
export function oidcKeys(app: CatalogApp): (keyof FortOidcContext)[] {
  return Object.entries(PLACEHOLDERS)
    .filter(([name]) => app.container.env.some((e) => e.default?.includes(`\${${name}}`)))
    .map(([, key]) => key);
}

/** Whether a value only repeats one of the fort's settings. */
export const isOidcValue = (e: CatalogEnvVar): boolean => {
  const name = /^\$\{(WORKFORT_[A-Z_]+)\}$/.exec(e.default?.trim() ?? '')?.[1];
  return !!name && name in PLACEHOLDERS;
};

/**
 * Whether an address only works on the computer that WorkFort itself runs on:
 * a loopback address, or `pylon`, the name inside its container network.
 */
export function isOwnAddress(url: string): boolean {
  let host: string;
  try {
    host = new URL(url.trim()).hostname;
  } catch {
    return false;
  }
  return host === 'pylon' || host === '[::1]' || /(^|\.)localhost$/.test(host) || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/** Whether only the user can tell a value: it is not generated, and has no default or one that nothing fills in. */
export function needsAnswer(e: CatalogEnvVar): boolean {
  if (e.generate) return false;
  const all: FortOidcContext = { issuer: 'x', audience: 'x', jwksUrl: 'x' };
  return !e.default || hasPlaceholder(interpolatePlaceholders(e.default, all));
}

/**
 * The issuer of the fort's tokens and the address of its keys, as far as the
 * issuer tells it. It has no audience to tell. Scope's server asks the issuer:
 * a page can't read the answer of another origin.
 */
export async function fortTokenSettings(fort: string): Promise<Partial<FortOidcContext>> {
  const res = await fetch(`/forts/${encodeURIComponent(fort)}/api/token-settings`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`token-settings: ${res.status}`);
  const body = await res.json();
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  return { issuer: text(body?.issuer_url), jwksUrl: text(body?.jwks_url) };
}

/**
 * The audience and the address of the keys that the fort's Pylon is set up with.
 * Only what it tells: an older Pylon, or one that is offline, leaves them out.
 */
export async function fortTokenDefaults(fort: string): Promise<Partial<FortOidcContext>> {
  const { oidc_audience: audience, oidc_jwks_url: jwksUrl } = await fetchServices(fort);
  const out: Partial<FortOidcContext> = {};
  if (typeof audience === 'string' && audience.trim()) out.audience = audience.trim();
  if (typeof jwksUrl === 'string' && isHttpUrl(jwksUrl.trim())) out.jwksUrl = jwksUrl.trim();
  return out;
}

/** Operator-supplied install values: env values and bind host paths, by name. */
export interface DeployInputs {
  env: Record<string, string>;
  binds: Record<string, string>;
}

/** 32 random bytes from Web Crypto, as 64 lowercase hex characters. */
export function random32(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Replaces the standard `${WORKFORT_OIDC_*}` placeholders that have a value. */
export function interpolatePlaceholders(value: string, ctx: Partial<FortOidcContext>): string {
  return value.replace(/\$\{(WORKFORT_OIDC_[A-Z_]+)\}/g, (whole, name: string) => {
    const key = PLACEHOLDERS[name];
    const v = key ? ctx[key]?.trim() : undefined;
    return v ? v : whole;
  });
}

/** True when a value still holds an unresolved `${WORKFORT_...}` placeholder. */
export function hasPlaceholder(value: string): boolean {
  return /\$\{WORKFORT_[A-Z_]+\}/.test(value);
}

export interface DeployOptions {
  /**
   * The backend keeps the `random32` values of an earlier install (Local
   * WorkFort): they start empty and are not required here.
   */
  backendGenerates?: boolean;
  /** Folders are typed, as those of another server can't be chosen here. */
  typedFolders?: boolean;
}

/** The starting install values: generated secrets and interpolated defaults. */
export function initialDeployInputs(
  app: CatalogApp,
  ctx: Partial<FortOidcContext> = {},
  opts: DeployOptions = {},
): DeployInputs {
  const env: Record<string, string> = {};
  for (const e of app.container.env) {
    if (e.generate === 'random32') env[e.name] = opts.backendGenerates ? '' : random32();
    else env[e.name] = interpolatePlaceholders(e.default ?? '', ctx);
  }
  const binds: Record<string, string> = {};
  for (const v of app.container.volumes) if (v.kind === 'bind') binds[v.name] = '';
  return { env, binds };
}

/** Re-applies the OIDC context to env values still holding the catalog default. */
export function applyOidcContext(app: CatalogApp, inputs: DeployInputs, ctx: Partial<FortOidcContext>): DeployInputs {
  const env = { ...inputs.env };
  for (const e of app.container.env) {
    if (e.default && hasPlaceholder(e.default)) env[e.name] = interpolatePlaceholders(e.default, ctx);
  }
  return { ...inputs, env };
}

/** Problems that keep the configuration from being usable, by field. */
export function validateDeployInputs(
  app: CatalogApp,
  inputs: DeployInputs,
  opts: DeployOptions = {},
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const e of app.container.env) {
    const v = (inputs.env[e.name] ?? '').trim();
    const generatedLater = opts.backendGenerates && e.generate === 'random32';
    if (e.required && !v && !generatedLater) errors[`env:${e.name}`] = 'Required';
    else if (hasPlaceholder(v)) errors[`env:${e.name}`] = 'Fill in the fort value for this placeholder';
  }
  for (const vol of app.container.volumes) {
    if (vol.kind !== 'bind') continue;
    const p = (inputs.binds[vol.name] ?? '').trim();
    if (!p) {
      if (vol.required) errors[`bind:${vol.name}`] = opts.typedFolders ? 'Enter a folder' : 'Choose a folder';
    } else if (!p.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(p)) {
      errors[`bind:${vol.name}`] = 'Use the full path of the folder';
    }
  }
  return errors;
}

/** A YAML double-quoted scalar (JSON strings are valid YAML). */
const q = (s: string) => JSON.stringify(s);

/**
 * Catalog text for a `#` comment on one line: line breaks (and other control
 * characters) become spaces, so an untrusted catalog cannot start a new
 * `.env` key or YAML node.
 */
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();

/**
 * One `.env` line; values with spaces, quotes, `#`, `$` or line breaks are
 * double-quoted, with line breaks escaped as `\n` / `\r`, so a value never
 * spans lines.
 */
export function envLine(e: CatalogEnvVar, value: string): string {
  const safe = /^[A-Za-z0-9_./:@+,=-]*$/.test(value);
  const v = safe
    ? value
    : `"${value
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\$/g, '\\$')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')}"`;
  return `${e.name}=${v}`;
}

export interface GeneratedDeploy {
  compose: string;
  env: string;
}

/**
 * The `docker-compose.yml` and `.env` for `app`. Env values go to `.env`
 * (referenced by `env_file`), so secrets never appear in the Compose file.
 */
export function generateDeploy(app: CatalogApp, inputs: DeployInputs): GeneratedDeploy {
  const c = app.container;
  const svc = app.name;
  const lines: string[] = [
    `# ${oneLine(app.label)} ${oneLine(app.version)} (${app.name}) from the WorkFort App Store.`,
    `# Start it with \`docker compose up -d\`, then register it with your fort:`,
    `# App Store > Add custom app, URL http://<this-host>:${c.port}`,
    'services:',
    `  ${svc}:`,
    `    image: ${q(c.image)}`,
    '    restart: unless-stopped',
  ];
  if (c.env.length > 0) lines.push('    env_file: .env');
  lines.push('    ports:', `      - ${q(`${c.port}:${c.port}`)}`);

  const dataVolumes: string[] = [];
  const mounts: string[] = [];
  for (const v of c.volumes) {
    const ro = v.read_only ? ':ro' : '';
    if (v.kind === 'data') {
      const vol = `${svc}-${v.name}`;
      dataVolumes.push(vol);
      mounts.push(`      - ${q(`${vol}:${v.mount_path}${ro}`)}`);
    } else {
      const host = (inputs.binds[v.name] ?? '').trim();
      if (host) mounts.push(`      - ${q(`${host}:${v.mount_path}${ro}`)}`);
    }
  }
  if (mounts.length > 0) lines.push('    volumes:', ...mounts);
  if (dataVolumes.length > 0) {
    lines.push('volumes:', ...dataVolumes.map((v) => `  ${v}: {}`));
  }

  const env = c.env.map((e) => {
    const comment = `# ${oneLine(e.description)}${e.required ? ' (required)' : ''}`;
    return `${comment}\n${envLine(e, inputs.env[e.name] ?? '')}`;
  });

  return {
    compose: `${lines.join('\n')}\n`,
    env: env.length > 0 ? `${env.join('\n')}\n` : '',
  };
}

/** Fort ID of the desktop app's Local WorkFort. */
export const LOCAL_FORT_ID = 'local';

/** Container state of a locally installed app. */
export type LocalAppState = 'running' | 'starting' | 'unhealthy' | 'stopped' | 'missing';

/** A catalog app installed on Local WorkFort (`local_app_list`). */
export interface LocalAppStatus {
  name: string;
  label: string;
  version: string;
  image: string;
  /** The URL Pylon reaches the app on; absent for a container without record. */
  url?: string | null;
  container: string;
  state: LocalAppState;
  /** The engine's status text (`Up 3 minutes`). */
  detail: string;
}

/**
 * Phase B: a backend that runs catalog apps as containers on this machine
 * (the desktop app's Local WorkFort). Without one, the App Store offers the
 * Compose download and the "register running instance" step only.
 */
export interface AppLauncherBackend {
  /**
   * Installs and starts the container, waits for its health path and resolves
   * to the URL Pylon should register. Empty `secret` values are generated
   * (`random32`) or kept from the last install by the backend, never returned.
   */
  launch(app: CatalogApp, inputs: DeployInputs, source: string): Promise<{ url: string }>;
  /** The fort's own `${WORKFORT_OIDC_*}` values. */
  oidcContext(): Promise<FortOidcContext>;
  /** A native folder picker; `null` when cancelled. */
  pickDirectory(title?: string): Promise<string | null>;
  list(): Promise<LocalAppStatus[]>;
  start(name: string): Promise<void>;
  stop(name: string): Promise<void>;
  logs(name: string, tail?: number): Promise<string>;
  /** Removes the container and its stored secrets; with `removeData` its data volumes too. */
  uninstall(name: string, removeData: boolean): Promise<void>;
}

let launcherBackend: AppLauncherBackend | null = null;

/** Installs (or with `null` removes) the local container backend. */
export function setAppLauncherBackend(backend: AppLauncherBackend | null): void {
  launcherBackend = backend;
}

/**
 * The local container backend for `fort`: only the Local WorkFort has one.
 * Remote forts keep the Phase A Compose + register flow.
 */
export function appLauncherBackend(fort: string): AppLauncherBackend | null {
  return fort === LOCAL_FORT_ID ? launcherBackend : null;
}

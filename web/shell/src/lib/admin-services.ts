/**
 * Pylon's service-admin API (`/api/admin/services`, Pylon `v0.13.0`), reached
 * through Scope at `/forts/{fort}/api/admin/services`. Needs the fort operator
 * role; anyone else gets 403 ({@link AdminApiError.forbidden}).
 */
import { decodeServiceManifest, type ServiceManifest } from './wire';

/** The writable part of a configured service. Only `url` is required. */
export interface ServiceSpec {
  name: string;
  url: string;
  probe_url?: string;
  health_path?: string;
  label?: string;
  route?: string;
  display?: string;
}

/** A configured service in Pylon's catalog. `id` addresses it (`svc_...`). */
export interface ServiceRecord extends ServiceSpec {
  id: string;
  created_at?: string;
  updated_at?: string;
}

export interface ProbeSpec {
  url?: string;
  probe_url?: string;
  health_path?: string;
}

export interface ProbeResult {
  probe_url: string;
  connected: boolean;
  ui: boolean;
  status_code?: number;
  /** What the service's `/ui/health` returned; unset when missing or malformed. */
  manifest?: ServiceManifest;
  error?: string;
}

/** A non-2xx answer; `message` is Pylon's `error` text when it sent one. */
export class AdminApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'AdminApiError';
  }

  /** The caller is not a fort operator. */
  get forbidden(): boolean {
    return this.status === 403;
  }
}

const base = (fort: string) => `/forts/${encodeURIComponent(fort)}/api/admin/services`;

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, headers: { accept: 'application/json' } };
  if (body !== undefined) {
    init.headers = { ...init.headers, 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let message = text.trim();
    try {
      const json = JSON.parse(text);
      if (json && typeof json.error === 'string') message = json.error;
      else if (json && typeof json.message === 'string') message = json.message;
    } catch {
      // Plain-text error.
    }
    if (res.status === 403) message ||= 'Fort operator permission required';
    throw new AdminApiError(res.status, message || `Request failed (${res.status})`);
  }
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** Removes empty optional fields so Pylon applies its own defaults. */
function cleanSpec(spec: ServiceSpec): ServiceSpec {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(spec)) {
    if (typeof v === 'string' && v.trim()) out[k] = v.trim();
  }
  return out as unknown as ServiceSpec;
}

export async function listAdminServices(fort: string): Promise<ServiceRecord[]> {
  const res = await call<{ services?: ServiceRecord[] }>('GET', base(fort));
  return Array.isArray(res?.services) ? res.services : [];
}

export async function probeService(fort: string, spec: ProbeSpec): Promise<ProbeResult> {
  const { manifest: raw, ...result } = await call<Omit<ProbeResult, 'manifest'> & { manifest?: unknown }>(
    'POST',
    `${base(fort)}/probe`,
    cleanSpec(spec as ServiceSpec),
  );
  if (raw === undefined || raw === null) return result;
  try {
    return { ...result, manifest: decodeServiceManifest(raw) };
  } catch {
    // Still show the probe result; only the form pre-fill is lost.
    return result;
  }
}

/** Registers a service; Pylon probes it once before answering (`?wait=true`). */
export function registerService(fort: string, spec: ServiceSpec): Promise<ServiceRecord> {
  return call<ServiceRecord>('POST', `${base(fort)}?wait=true`, cleanSpec(spec));
}

/** Replaces a service's spec; Pylon probes it once before answering (`?wait=true`). */
export function updateService(fort: string, id: string, spec: ServiceSpec): Promise<ServiceRecord> {
  return call<ServiceRecord>('PUT', `${base(fort)}/${encodeURIComponent(id)}?wait=true`, cleanSpec(spec));
}

export function deleteService(fort: string, id: string): Promise<void> {
  return call<void>('DELETE', `${base(fort)}/${encodeURIComponent(id)}`);
}

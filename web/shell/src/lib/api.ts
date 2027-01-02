import type { MaintenanceNotice } from '@workfort/proto';
import { decodeMaintenanceNotices, decodeServiceEntries, normalizeThemePayload, type ServiceEntryWire } from './wire';

export interface FortInfo {
  name: string;
  local: boolean;
  pylon?: string;
  /**
   * The fort's stack runs inside Scope, so the shared UI compiled into Scope is shown.
   * Missing: a connected fort, also when it runs in containers on this computer.
   */
  embedded?: boolean;
  /**
   * Set by the app for a fort reached directly (OIDC session): no
   * `scope-server` pushes service changes, so polling stays at the local interval.
   */
  direct?: boolean;
  /** What the user calls it (apps). `name` is its key in addresses. */
  label?: string;
  /** Whether the app has a session for it. */
  signed_in?: boolean;
  /** Who signs the user in to it (apps), once they have signed in. */
  oidc_issuer?: string;
}

/**
 * A service as the BFF sends it: the snake_case wire projection of
 * `workfort.pylon.v1.ServiceEntry` (see `wire.ts`) plus the shell's own
 * `enabled` flag (connected or serving a UI).
 */
export interface ServiceInfo extends ServiceEntryWire {
  enabled: boolean;
}

export interface SessionInfo {
  authenticated: boolean;
  role: string | null;
}

export function isAdminRole(role: string | null | undefined): boolean {
  const normalized = role?.trim().toLowerCase();
  return normalized === 'admin' || normalized === 'super_admin';
}

export interface Conflict {
  url: string;
  name: string;
  reason: string;
}

/**
 * `GET /forts/{fort}/api/services`: a `workfort.pylon.v1.ServiceList` wrapped
 * with Scope's BFF fields (`fort`, `conflicts`, `passport_url`). The `oidc_*`
 * fields are Pylon's, for signed-in callers; missing from an older Pylon.
 */
export interface ServicesResponse {
  fort: string;
  services: ServiceEntryWire[];
  conflicts: Conflict[];
  passport_url?: string;
  oidc_audience?: string;
  oidc_jwks_url?: string;
  /** `workfort.pylon.v1.FortIconInfo`, for signed-in callers; see `applyFortIcon`. */
  fort_icon?: unknown;
  /** What the fort's operator announces to this caller, without what they dismissed. */
  maintenance_notices?: MaintenanceNotice[];
}

export interface ConfigResponse {
  fort: string;
}

export async function fetchForts(): Promise<FortInfo[]> {
  const res = await fetch('/api/forts');
  if (!res.ok) throw new Error(`/api/forts: ${res.status}`);
  return res.json();
}

export async function fetchServices(fort: string): Promise<ServicesResponse> {
  const res = await fetch(`/forts/${fort}/api/services`);
  if (!res.ok) throw new Error(`/forts/${fort}/api/services: ${res.status}`);
  const body = await res.json();
  return {
    ...body,
    services: decodeServiceEntries(body?.services),
    conflicts: Array.isArray(body?.conflicts) ? body.conflicts : [],
    maintenance_notices: decodeMaintenanceNotices(body?.maintenance_notices),
  };
}

/** Adds the shell's `enabled` flag to decoded service entries. */
export function toServiceInfos(entries: ServiceEntryWire[]): ServiceInfo[] {
  return entries.map((s) => ({ ...s, enabled: s.connected || s.ui }));
}

export async function fetchConfig(fort: string): Promise<ConfigResponse> {
  const res = await fetch(`/forts/${fort}/api/config`);
  if (!res.ok) throw new Error(`/forts/${fort}/api/config: ${res.status}`);
  return res.json();
}

export async function checkFortServices(fort: string): Promise<ServiceInfo[]> {
  try {
    const res = await fetchServices(fort);
    return toServiceInfos(res.services);
  } catch {
    return [];
  }
}

/**
 * The fort-wide theme from Pylon (`GET /api/theme`): a
 * `workfort.common.v1.ThemePayload`, normalised to snake_case ProtoJSON when it
 * decodes and passed through as-is otherwise; untrusted (parse it before use). Null when none is set (204), the fort's
 * Pylon is too old to serve one (404), or on any error. Never throws.
 */
export async function fetchFortTheme(fort: string): Promise<unknown> {
  try {
    const res = await fetch(`/forts/${encodeURIComponent(fort)}/api/theme`);
    if (res.status !== 200) return null;
    return normalizeThemePayload(await res.json()) ?? null;
  } catch {
    return null;
  }
}

export async function checkSession(fort: string): Promise<SessionInfo> {
  try {
    const res = await fetch(`/forts/${fort}/api/session`);
    if (!res.ok) return { authenticated: false, role: null };
    const body = await res.json();
    return {
      authenticated: body.authenticated === true,
      role: typeof body.role === 'string' ? body.role : null,
    };
  } catch {
    return { authenticated: false, role: null };
  }
}

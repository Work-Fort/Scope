export interface FortInfo {
  name: string;
  local: boolean;
  pylon?: string;
}

export interface ServiceInfo {
  name: string;
  label: string;
  route: string;
  enabled: boolean;
  ui: boolean;
  connected: boolean;
  setup_mode?: boolean;
  admin_only?: boolean;
  display?: 'nav' | 'menu';
  base_url?: string;
  version?: string;
  ui_hash?: string;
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

export interface ServicesResponse {
  fort: string;
  services: ServiceInfo[];
  conflicts: Conflict[];
  passport_url?: string;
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
  return res.json();
}

export async function fetchConfig(fort: string): Promise<ConfigResponse> {
  const res = await fetch(`/forts/${fort}/api/config`);
  if (!res.ok) throw new Error(`/forts/${fort}/api/config: ${res.status}`);
  return res.json();
}

export async function checkFortServices(fort: string): Promise<ServiceInfo[]> {
  try {
    const res = await fetchServices(fort);
    return res.services;
  } catch {
    return [];
  }
}

/**
 * The fort-wide theme from Pylon (`GET /api/theme`): the stored JSON as-is,
 * untrusted (parse it before use). Null when none is set (204), the fort's
 * Pylon is too old to serve one (404), or on any error. Never throws.
 */
export async function fetchFortTheme(fort: string): Promise<unknown> {
  try {
    const res = await fetch(`/forts/${encodeURIComponent(fort)}/api/theme`);
    if (res.status !== 200) return null;
    return (await res.json()) ?? null;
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

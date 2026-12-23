import type { ServiceInfo } from './api';
import { joinUnder } from './command-manifests';

/**
 * URL prefix, through Scope, of a contract that `svc` serves. Null when the
 * service sends no base path (and there is no `fallback`) or an unsafe one.
 */
export function capabilityBase(
  fort: string,
  svc: Pick<ServiceInfo, 'name' | 'capability_base_paths'> | undefined,
  capability: string,
  fallback?: string,
): string | null {
  const path = svc?.capability_base_paths?.[capability] ?? fallback;
  if (!svc || !path || /[?#]/.test(path) || path.endsWith('/')) return null;
  return joinUnder(`/forts/${encodeURIComponent(fort)}/api/${encodeURIComponent(svc.name)}`, path);
}

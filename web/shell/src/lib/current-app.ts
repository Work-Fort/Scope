import type { ServiceInfo } from './api';
import { fortName, services } from '../stores/services';

/** Apps the user can open: enabled services that ship a UI. */
export const appServices = (): ServiceInfo[] => services().filter((s) => s.enabled && s.ui);

/** True if `pathname` (`/forts/<fort>/...`) is the app's page or below it. */
export function isAppPath(svc: ServiceInfo, pathname: string): boolean {
  const rest = pathname.replace(/^\/forts\/[^/]+/, '');
  return Boolean(svc.route) && (rest === svc.route || rest.startsWith(`${svc.route}/`));
}

/** The fort's name, or WorkFort for the default fort. */
export const brandLabel = (): string =>
  fortName() && fortName() !== 'default' ? fortName() : 'WorkFort';

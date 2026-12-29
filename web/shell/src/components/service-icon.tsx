import type { Component } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { ServiceInfo } from '../lib/api';
import { GenericAppIcon } from './app-icon';

/** The icons a service can name in its discovery entry (`icon`). */
const ICONS: Readonly<Record<string, () => JSX.Element>> = {
  gauge: () => [
    <path d="M4.6 19a9.5 9.5 0 1 1 14.8 0" />,
    <circle cx="12" cy="14" r="1.5" />,
    <line x1="13.1" y1="12.9" x2="16" y2="10" />,
  ],
  'git-branch': () => [
    <circle cx="7" cy="18" r="2" />,
    <circle cx="7" cy="6" r="2" />,
    <circle cx="17" cy="6" r="2" />,
    <path d="M7 8v8" />,
    <path d="M7 12h8a2 2 0 0 0 2 -2v-2" />,
  ],
  hexagon: () => [
    <polygon points="12 2.5 20 7 20 17 12 21.5 4 17 4 7" />,
    <circle cx="12" cy="12" r="2.2" />,
  ],
  'message-circle': () => (
    <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
  ),
  network: () => [
    <circle cx="12" cy="5" r="2.5" />,
    <circle cx="5.5" cy="18" r="2.5" />,
    <circle cx="18.5" cy="18" r="2.5" />,
    <line x1="10.7" y1="7.2" x2="6.8" y2="15.8" />,
    <line x1="13.3" y1="7.2" x2="17.2" y2="15.8" />,
    <line x1="8" y1="18" x2="16" y2="18" />,
  ],
  package: () => [
    <path d="M12 3l8 4.5l0 9l-8 4.5l-8 -4.5l0 -9l8 -4.5" />,
    <path d="M12 12l8 -4.5" />,
    <path d="M12 12l0 9" />,
    <path d="M12 12l-8 -4.5" />,
    <path d="M16 5.25l-8 4.5" />,
  ],
  server: () => [
    <rect x="3" y="4" width="18" height="7" rx="1.5" />,
    <rect x="3" y="13" width="18" height="7" rx="1.5" />,
    <line x1="7" y1="7.5" x2="7.01" y2="7.5" />,
    <line x1="7" y1="16.5" x2="7.01" y2="16.5" />,
  ],
  shield: () => <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />,
  workflow: () => [
    <rect x="3" y="3" width="7" height="7" rx="1.5" />,
    <rect x="14" y="14" width="7" height="7" rx="1.5" />,
    <path d="M6.5 10v5a2.5 2.5 0 0 0 2.5 2.5h5" />,
  ],
};

/** The icon of a service that names none, by its name: until every service declares its own. */
function iconByName(svc: Pick<ServiceInfo, 'name' | 'route'>): string | undefined {
  const name = `${svc.name} ${svc.route}`.toLowerCase();
  const has = (...words: string[]) => words.some((word) => name.includes(word));
  if (has('chat', 'sharkfin')) return 'message-circle';
  if (has('nexus', 'agent')) return 'network';
  if (has('hive')) return 'hexagon';
  if (has('combine')) return 'git-branch';
  if (has('auth', 'passport')) return 'shield';
  return undefined;
}

/** A service's icon in the launcher; the generic grid for a key Scope doesn't know. */
const ServiceIcon: Component<{ service: Pick<ServiceInfo, 'name' | 'route' | 'icon'> }> = (props) => {
  const key = () => props.service.icon ?? iconByName(props.service) ?? '';
  return <>{Object.hasOwn(ICONS, key()) ? (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.75"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      data-icon={key()}
    >
      {ICONS[key()]!()}
    </svg>
  ) : (
    <GenericAppIcon size={20} />
  )}</>;
};

export default ServiceIcon;

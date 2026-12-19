import type { SettingsTab } from '../components/settings-dialog';

type Handler = (tab: SettingsTab) => void;
const handlers = new Set<Handler>();

/**
 * Asks the shell to open Settings on `tab` (e.g. the update card's
 * "View update" opens About). The nav bar owns the dialog and listens.
 */
export function requestOpenSettings(tab: SettingsTab): void {
  for (const handler of handlers) handler(tab);
}

/** Subscribes to `requestOpenSettings`; returns the unsubscribe function. */
export function onOpenSettingsRequest(handler: Handler): () => void {
  handlers.add(handler);
  return () => handlers.delete(handler);
}

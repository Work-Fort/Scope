/** How much attention a notification asks for (`workfort.common.v1.Notification.urgency`). */
export type Urgency = 'passive' | 'active' | 'critical';

/** Reads the contract's open string: unset is `passive`, an unknown tier is `active`. */
export function toUrgency(raw: unknown): Urgency {
  if (raw === undefined || raw === null || raw === '' || raw === 'passive') return 'passive';
  return raw === 'critical' ? 'critical' : 'active';
}

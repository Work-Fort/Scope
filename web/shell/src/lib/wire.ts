/**
 * WorkFort shared Protobuf contracts (`@workfort/proto`) at the shell's wire
 * boundaries.
 *
 * Peers speak snake_case ProtoJSON (`workfort.common.v1`, `workfort.pylon.v1`):
 * `false` booleans, empty strings and empty `repeated` fields are omitted, and
 * legacy peers may send `null` for "not set". Everything here decodes through
 * the generated schemas with `fromWireJson` and encodes with `toWireJson`, the
 * same contract scope-server uses in Go,
 * so the three layers agree on every field name.
 *
 * Scope's BFF keeps its own snake_case JSON towards the shell; the types below
 * describe that JSON as the wire projection of the shared messages, with the
 * BFF-only fields (`enabled`, `conflicts`, notification read state) typed on
 * top in `api.ts` and `stores/notifications.ts`.
 */
import { create, type DescMessage, type JsonObject, type JsonValue, type MessageShape } from '@bufbuild/protobuf';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import {
  FortIconInfoSchema,
  fromWireJson,
  MaintenanceNoticeSchema,
  NotificationDismissedSchema,
  NotificationSchema,
  ServiceEntrySchema,
  ServiceListSchema,
  ServiceManifestSchema,
  ThemePayloadSchema,
  toWireJson,
  type MaintenanceNotice,
  type Notification,
  type NotificationDismissed,
  type ServiceEntry,
  type ServiceManifest,
  type ThemePayload,
} from '@workfort/proto';
import type { ShellNotification } from '../stores/notifications';
import { toUrgency } from './urgency';
import { sanitizeEntityPrefixes, sanitizeIconKey } from './service-metadata';
import { isValidSoundKey, sanitizeNotificationSounds } from './notification-sounds';

export {
  FortIconInfoSchema,
  fromWireJson,
  toWireJson,
  NotificationDismissedSchema,
  NotificationSchema,
  ServiceEntrySchema,
  ServiceListSchema,
  ServiceManifestSchema,
  ThemePayloadSchema,
};
export type { Notification, NotificationDismissed, ServiceEntry, ServiceManifest, ThemePayload };

/** Keys holding an opaque `google.protobuf.Struct`, where `null` is a value. */
const STRUCT_KEYS = new Set(['metadata', 'knobs']);

/** The `display` a service gets when it does not send one. */
export const DEFAULT_DISPLAY = 'nav';

export type ServiceDisplay = 'nav' | 'menu';

/**
 * `workfort.pylon.v1.ServiceEntry` as the BFF sends it to the shell
 * (`GET /forts/{fort}/api/services`, shell WS `services_changed`): snake_case
 * proto field names, with Scope's defaults (`display: "nav"`, every boolean
 * present) filled in.
 */
export interface ServiceEntryWire {
  name: string;
  label: string;
  route: string;
  base_url?: string;
  ui: boolean;
  connected: boolean;
  setup_mode?: boolean;
  admin_only?: boolean;
  display?: ServiceDisplay;
  ws_paths?: string[];
  notification_path?: string;
  version?: string;
  ui_hash?: string;
  /** Service-relative path of the declarative slash-command manifest (untrusted; validated before use). */
  commands_path?: string;
  /**
   * Per-application notification sounds: sound key to service-relative
   * `/ui/...` `.wav` path, already sanitized (see `notification-sounds.ts`).
   */
  notification_sounds?: Record<string, string>;
  /** Shared contracts the service serves, for example `workfort.policy.v1`. */
  capabilities?: string[];
  /** Capability name to service-relative base path (untrusted; validated before use). */
  capability_base_paths?: Record<string, string>;
  /** Hive project of a hosted service; missing for a fort-wide one. For grouping only: Pylon filters by access. */
  project_id?: string;
  /**
   * Pylon route that opens a hosted service in its own tab (`launchService`).
   * Only there when the user may open it now; never for a fort-wide service.
   */
  route_id?: string;
  /** Prefixes of the entity IDs the service resolves, such as `wi_`. Never on a hosted service. */
  entity_prefixes?: string[];
  /** Symbolic key of the service's icon (`service-icon.tsx`); never markup or a URL. */
  icon?: string;
  /**
   * BFF-only: whether Pylon's own listing named the service. Set by Scope's
   * backend, never by a service (see `page-trust.ts`).
   */
  from_pylon?: boolean;
}

/** `workfort.common.v1.ThemePayload` as snake_case ProtoJSON. */
export interface ThemePayloadWire {
  theme?: string;
  skin?: string;
  knobs?: JsonObject;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * ProtoJSON treats `null` as "field not set", but the generated decoders
 * reject it for `repeated` fields (legacy peers send `"ws_paths": null`), so
 * drop such keys first. Opaque `Struct` values are left alone.
 */
export function stripNulls(value: unknown): JsonValue {
  if (Array.isArray(value)) return value.map(stripNulls);
  if (isObject(value)) {
    const out: JsonObject = {};
    for (const [key, v] of Object.entries(value)) {
      if (v === null || v === undefined) continue;
      out[key] = STRUCT_KEYS.has(key) ? (v as JsonValue) : stripNulls(v);
    }
    return out;
  }
  return value as JsonValue;
}

/** Decodes a peer's JSON into a message; throws on a malformed one. */
export function decodeWire<S extends DescMessage>(schema: S, raw: unknown): MessageShape<S> {
  if (!isObject(raw)) throw new Error('wire: the message is not a JSON object');
  return fromWireJson(schema, stripNulls(raw));
}

/**
 * Decodes the entries of a list one by one, for services that still answer with
 * a bare array. A malformed entry is skipped, so it doesn't drop the others.
 */
export function decodeEach<S extends DescMessage>(schema: S, raw: unknown): MessageShape<S>[] {
  if (!Array.isArray(raw)) return [];
  const out: MessageShape<S>[] = [];
  for (const item of raw) {
    try {
      out.push(decodeWire(schema, item));
    } catch {
      // Skip a malformed entry.
    }
  }
  return out;
}

/** The caller's notices in a service list (`ServiceList.maintenance_notices`). */
export const decodeMaintenanceNotices = (raw: unknown): MaintenanceNotice[] =>
  decodeEach(MaintenanceNoticeSchema, raw).filter((n) => n.id && n.issuer && n.revision > 0n);

/** The entries of a list answer: a bare array, or the wrapper's list under `key`. */
export const listEntries = (raw: unknown, key: string): unknown => (isObject(raw) ? raw[key] : raw);

/** A message as its snake_case JSON object, with defaults left out. */
export const wireObject = <S extends DescMessage>(schema: S, message: MessageShape<S>): JsonObject =>
  toWireJson(schema, message) as JsonObject;

function displayOrDefault(display: string): ServiceDisplay {
  return display === 'menu' ? 'menu' : DEFAULT_DISPLAY;
}

/** Decodes one `workfort.pylon.v1.ServiceEntry`; throws on a malformed entry. */
export function decodeServiceEntry(raw: unknown): ServiceEntry {
  if (!isObject(raw)) throw new Error('wire: service entry is not a JSON object');
  return fromWireJson(ServiceEntrySchema, stripNulls(raw));
}

/** Decodes a service's `/ui/health` body (`workfort.common.v1.ServiceManifest`); throws on a malformed one. */
export function decodeServiceManifest(raw: unknown): ServiceManifest {
  if (!isObject(raw)) throw new Error('wire: service manifest is not a JSON object');
  return fromWireJson(ServiceManifestSchema, stripNulls(raw));
}

/** Maps a decoded `ServiceEntry` onto the BFF's snake_case JSON shape. */
export function serviceEntryToWire(e: ServiceEntry): ServiceEntryWire {
  const out: ServiceEntryWire = {
    name: e.name,
    label: e.label,
    route: e.route,
    base_url: e.baseUrl,
    ui: e.ui,
    connected: e.connected,
    setup_mode: e.setupMode,
    admin_only: e.adminOnly,
    display: displayOrDefault(e.display),
    ws_paths: [...e.wsPaths],
  };
  if (e.notificationPath !== undefined) out.notification_path = e.notificationPath;
  if (e.version !== undefined) out.version = e.version;
  if (e.uiHash !== undefined) out.ui_hash = e.uiHash;
  if (e.commandsPath !== undefined) out.commands_path = e.commandsPath;
  const sounds = sanitizeNotificationSounds(e.notificationSounds);
  if (Object.keys(sounds).length > 0) out.notification_sounds = sounds;
  if (e.capabilities.length > 0) out.capabilities = [...e.capabilities];
  if (Object.keys(e.capabilityBasePaths).length > 0) out.capability_base_paths = { ...e.capabilityBasePaths };
  if (e.projectId) out.project_id = e.projectId;
  if (e.projectId && e.routeId?.trim()) out.route_id = e.routeId;
  const prefixes = e.projectId ? [] : sanitizeEntityPrefixes(e.entityPrefixes);
  if (prefixes.length > 0) out.entity_prefixes = prefixes;
  const icon = sanitizeIconKey(e.icon);
  if (icon) out.icon = icon;
  return out;
}

/** Builds the shared `ServiceEntry` for a BFF service (drops BFF-only fields). */
export function serviceEntryFromWire(s: ServiceEntryWire): ServiceEntry {
  return create(ServiceEntrySchema, {
    name: s.name,
    label: s.label,
    route: s.route,
    baseUrl: s.base_url ?? '',
    ui: s.ui,
    connected: s.connected,
    setupMode: s.setup_mode ?? false,
    adminOnly: s.admin_only ?? false,
    display: s.display ?? DEFAULT_DISPLAY,
    wsPaths: s.ws_paths ?? [],
    notificationPath: s.notification_path,
    version: s.version,
    uiHash: s.ui_hash,
    commandsPath: s.commands_path,
    notificationSounds: { ...(s.notification_sounds ?? {}) },
    capabilities: s.capabilities ?? [],
    capabilityBasePaths: { ...(s.capability_base_paths ?? {}) },
    projectId: s.project_id,
    routeId: s.route_id,
    entityPrefixes: s.entity_prefixes ?? [],
    icon: s.icon ?? '',
  });
}

/**
 * Decodes a list of service entries (a `ServiceList.services` array or a WS
 * `services_changed` payload). A missing list is empty; entries that do not
 * decode are skipped rather than dropping the whole catalog. So is one with a
 * blank `project_id`: it is broken, and must not pass for a fort-wide service.
 */
export function decodeServiceEntries(raw: unknown): ServiceEntryWire[] {
  if (!Array.isArray(raw)) return [];
  const out: ServiceEntryWire[] = [];
  for (const item of raw) {
    try {
      const entry = decodeServiceEntry(item);
      if (entry.projectId !== undefined && !entry.projectId.trim()) continue;
      const service = serviceEntryToWire(entry);
      if (item.from_pylon === true) service.from_pylon = true;
      out.push(service);
    } catch {
      // Skip a malformed entry.
    }
  }
  return out;
}

/**
 * Normalises an untrusted fort theme (`GET /api/theme`) through
 * `workfort.common.v1.ThemePayload`: unknown keys are dropped and the result is
 * snake_case ProtoJSON. A body that does not decode is returned unchanged; the
 * theme store sanitises it field by field.
 */
export function normalizeThemePayload(raw: unknown): unknown {
  if (!isObject(raw)) return raw;
  try {
    return toWireJson(ThemePayloadSchema, fromWireJson(ThemePayloadSchema, stripNulls(raw))) as ThemePayloadWire;
  } catch {
    return raw;
  }
}

/** Turns integer `keys` into strings: Sharkfin sends numeric IDs where the contract has `string`. */
function stringifyNumbers(value: Record<string, unknown>, keys: string[]): void {
  for (const key of keys) {
    if (typeof value[key] === 'number') value[key] = String(value[key]);
  }
}

/**
 * Decodes a notification frame (`workfort.common.v1.Notification`), with the
 * same leniency as scope-server: numeric ids, an unparsable `sent_at` (dropped)
 * and a non-object `metadata` (dropped).
 */
export function decodeNotification(raw: unknown): Notification {
  if (!isObject(raw)) throw new Error('wire: notification is not a JSON object');
  const value: Record<string, unknown> = { ...raw };
  stringifyNumbers(value, ['id']);
  if (value.sent_at != null) {
    try {
      fromWireJson(NotificationSchema, { sent_at: value.sent_at as JsonValue });
    } catch {
      delete value.sent_at;
    }
  }
  if (value.metadata != null && !isObject(value.metadata)) delete value.metadata;
  return fromWireJson(NotificationSchema, stripNulls(value));
}

/** Decodes a dismiss frame (`workfort.common.v1.NotificationDismissed`). */
export function decodeNotificationDismissed(raw: unknown): NotificationDismissed {
  if (!isObject(raw)) throw new Error('wire: notification dismissed is not a JSON object');
  const value: Record<string, unknown> = { ...raw };
  stringifyNumbers(value, ['up_to_id']);
  return fromWireJson(NotificationDismissedSchema, stripNulls(value));
}

/** `sent_at` of a notification as a `Date`, or undefined when absent. */
export function notificationSentAt(n: Notification): Date | undefined {
  return n.sentAt ? timestampDate(n.sentAt) : undefined;
}

/** Sharkfin message ids are integers carried in the contract's string fields. */
function parseSourceId(id: string): number | undefined {
  const trimmed = id.trim();
  if (!/^-?\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * Maps a decoded `workfort.common.v1.Notification` onto the shell
 * notification fields, as scope-server does when it stores a peer's frame:
 * an unknown urgency is `active`, a missing `sent_at` is `now`, and
 * the Sharkfin message id/channel become the `source_*` fields.
 */
export function shellNotificationFromProto(
  n: Notification,
  service: string,
  id: number,
  now: Date = new Date(),
): ShellNotification {
  const out: ShellNotification = {
    id,
    service,
    title: n.title,
    urgency: toUrgency(n.urgency),
    read: false,
    created_at: (notificationSentAt(n) ?? now).toISOString(),
  };
  if (n.body) out.body = n.body;
  if (n.route) out.route = n.route;
  const sourceId = parseSourceId(n.id);
  if (sourceId !== undefined) out.source_id = sourceId;
  if (n.channel) out.source_channel = n.channel;
  if (n.channelUuid) out.source_channel_uuid = n.channelUuid;
  const sound = n.sound?.trim();
  if (isValidSoundKey(sound)) out.sound = sound;
  return out;
}

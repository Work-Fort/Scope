// SPDX-License-Identifier: Apache-2.0
/**
 * Two settings that Pylon keeps for a fort, both off until an admin turns them
 * on: the weekly usage report (`workfort.pylon.v1` telemetry.proto) and the
 * check for releases and security notices (update_notices.proto). Each has its
 * own endpoint and neither changes the other. Pylon writes, keeps and sends the
 * reports; the shell only shows them.
 */
import { create, type DescMessage, type MessageShape } from '@bufbuild/protobuf';
import {
  GetTelemetrySettingsResponseSchema,
  GetUpdateNoticesResponseSchema,
  PatchTelemetrySettingsRequestSchema,
  PatchTelemetrySettingsResponseSchema,
  PatchUpdateNoticesRequestSchema,
  PatchUpdateNoticesResponseSchema,
  toWireJson,
  type TelemetrySettings,
  type UpdateNoticeSettings,
} from '@workfort/proto';
import { AdminApiError } from './admin-services';
import { isAndroidApp } from './mobile';
import { decodeWire } from './wire';

/**
 * The version of the consent text in `components/fort-notices.tsx`. Pylon must
 * offer the same one: an admin can't agree here to a text that isn't shown.
 */
export const CONSENT_VERSION = 1;

/** Pylon puts a live report together from other services, which takes up to 5 s. */
const TIMEOUT_MS = 15_000;

/** The phone app neither asks nor shows these settings. */
export const showsFortNotices = () => !isAndroidApp();

/** A report exactly as Pylon wrote it, with whatever this app doesn't know. */
export type Report = Readonly<Record<string, unknown>>;

/**
 * Where the fort sends reports or looks for updates. Its operator chooses that,
 * so nobody can agree without seeing it. `revision` stands for the whole
 * address: Pylon refuses (409) to turn a setting on for one that has changed.
 */
export interface Destination {
  origin: string;
  revision: string;
}

export interface UpdateNotices {
  settings: UpdateNoticeSettings;
  /** Null when Pylon doesn't say: then the setting can't be turned on here. */
  destination: Destination | null;
}

export interface Telemetry {
  settings: TelemetrySettings;
  destination: Destination | null;
  preview: Report | null;
  lastSent: Report | null;
}

const LABELS: ReadonlyArray<[field: string, label: string]> = [
  ['install_id', 'Random Fort ID'],
  ['iso_week', 'Week'],
  ['pylon_version', 'Gateway version'],
  ['bundle_version', 'WorkFort release'],
  ['connected_services', 'Connected services'],
  ['configured_agents', 'AI agents'],
  ['chat_people_sending', 'Active chat users'],
  ['chat_agents_sending', 'Active chat agents'],
  ['flow_items_created', 'Work items created'],
  ['flow_items_worked_on', 'Work items active'],
  ['flow_step_changes', 'Workflow transitions'],
  ['consent_version', 'Consent version'],
  ['schema_version', 'Schema version'],
];
const RANGES: Readonly<Record<string, string>> = {
  ZERO: '0',
  ONE_TO_FIVE: '1 to 5',
  SIX_TO_TWENTY: '6 to 20',
  TWENTY_ONE_PLUS: '21 or more',
  TWENTY_ONE_TO_HUNDRED: '21 to 100',
  ONE_HUNDRED_ONE_PLUS: '101 or more',
};

/** A value in plain words; one that this app doesn't know stays as it is. */
function plainValue(value: unknown): string {
  if (Array.isArray(value)) return value.map(plainValue).join(', ');
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  const range = /^(?:SMALL_COUNT|FLOW_ACTIVITY)_BUCKET_(.+)$/.exec(text)?.[1];
  if (range) return RANGES[range] ?? text;
  const service = /^CANONICAL_SERVICE_(.+)$/.exec(text)?.[1];
  return service ? service.toLowerCase().replace(/(^|_)(.)/g, (_, gap, c) => (gap && ' ') + c.toUpperCase()) : text;
}

/** The lines of a report. A missing number was left out, which is never the same as 0. */
export function explainReport(report: Report): Array<{ field: string; label: string; value: string }> {
  const known = new Set(LABELS.map(([field]) => field));
  // Whatever else Pylon sends is shown too, under its own name.
  const others = Object.keys(report).filter((field) => !known.has(field)).map((field) => [field, field] as const);
  return [...LABELS, ...others].map(([field, label]) => {
    const value = report[field];
    const text = value === undefined || value === '' ? '' : plainValue(value);
    // Pylon leaves out an empty list, and the example has no ID.
    const missing = field === 'connected_services' || field === 'install_id' ? 'None' : 'Not available';
    return { field, label, value: text || missing };
  });
}

/** The fort doesn't offer the setting, or not to this user. */
export class NotOffered extends Error {
  constructor() {
    super('The Fort doesn’t offer this setting.');
  }
}

const base = (fort: string) => `/forts/${encodeURIComponent(fort)}/api/admin`;

async function call<S extends DescMessage>(
  schema: S, method: string, url: string, body?: unknown,
): Promise<{ answer: MessageShape<S>; raw: any }> {
  let res: Response;
  let text: string;
  try {
    res = await fetch(url, {
      method,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    text = await res.text();
  } catch {
    throw new AdminApiError(0, 'Could not reach the Fort.');
  }
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    // Not from Pylon's settings, for example a proxy's own answer.
  }
  if (!res.ok) {
    // 502: Scope's proxy knows no such service, or can't reach Pylon.
    if ([401, 403, 404, 405, 501, 502].includes(res.status)) throw new NotOffered();
    throw new AdminApiError(
      res.status,
      typeof raw?.error === 'string' && raw.error ? raw.error : `The Fort answered with an error (${res.status}).`,
    );
  }
  if (!raw?.settings) throw new NotOffered();
  return { answer: decodeWire(schema, raw), raw };
}

function destination({ destinationOrigin: origin, destinationRevision: revision }: TelemetrySettings | UpdateNoticeSettings): Destination | null {
  if (!revision) return null;
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && url.origin === origin ? { origin, revision } : null;
  } catch {
    return null;
  }
}

const telemetry = ({ answer, raw }: { answer: { settings?: TelemetrySettings }; raw: any }): Telemetry => ({
  settings: answer.settings!,
  destination: destination(answer.settings!),
  preview: raw.settings.preview ?? null,
  lastSent: raw.settings.last_sent_report ?? null,
});

export const getTelemetry = async (fort: string): Promise<Telemetry> =>
  telemetry(await call(GetTelemetrySettingsResponseSchema, 'GET', `${base(fort)}/telemetry`));

/** `to` is the destination shown to the admin, or null to turn it off, which never names one. */
export const setTelemetry = async (fort: string, to: Destination | null): Promise<Telemetry> =>
  telemetry(await call(PatchTelemetrySettingsResponseSchema, 'PATCH', `${base(fort)}/telemetry`, toWireJson(
    PatchTelemetrySettingsRequestSchema,
    create(PatchTelemetrySettingsRequestSchema, to
      ? { enabled: true, consentVersion: CONSENT_VERSION, expectedDestinationRevision: to.revision }
      : { enabled: false }),
  )));

const updateNotices = ({ answer }: { answer: { settings?: UpdateNoticeSettings } }): UpdateNotices => ({
  settings: answer.settings!,
  destination: destination(answer.settings!),
});

export const getUpdateNotices = async (fort: string): Promise<UpdateNotices> =>
  updateNotices(await call(GetUpdateNoticesResponseSchema, 'GET', `${base(fort)}/update-notices`));

/** `to` is the destination shown to the admin, or null to turn it off, which never names one. */
export const setUpdateNotices = async (fort: string, to: Destination | null): Promise<UpdateNotices> =>
  updateNotices(await call(PatchUpdateNoticesResponseSchema, 'PATCH', `${base(fort)}/update-notices`, toWireJson(
    PatchUpdateNoticesRequestSchema,
    create(PatchUpdateNoticesRequestSchema, to
      ? { updateNoticesEnabled: true, expectedDestinationRevision: to.revision }
      : { updateNoticesEnabled: false }),
  )));

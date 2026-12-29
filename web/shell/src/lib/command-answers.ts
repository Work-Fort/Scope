/**
 * What a service answers for its declared slash commands: the suggestions of a
 * `completions_endpoint` and the optional meters (`summary`) of a Markdown
 * answer.
 *
 * Both are untrusted. All text is plain text: whoever renders it must not read
 * it as Markdown or HTML. Routes only lead into the UI of the service that sent
 * them. Scope calculates nothing here; the service supplies every value.
 */
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
  SlashCommandCompletionSchema,
  SlashCommandSummarySchema,
  type SlashCommandCompletion as WireCompletion,
  type SlashCommandGroup as WireGroup,
  type SlashCommandMeter as WireMeter,
} from '@workfort/proto';
import { CONTROL_CHARS, isSafeServicePath, joinUnder } from './command-manifests';
import { decodeWire } from './wire';

/** Longest `q` a completions endpoint gets, in bytes of UTF-8. */
export const COMPLETIONS_QUERY_MAX_BYTES = 256;
/** Most suggestions asked for and read. */
export const COMPLETIONS_MAX_ITEMS = 15;

export interface SlashCommandCompletion {
  /** The complete value to insert as the argument. Opaque, and not the text to show. */
  id: string;
  label: string;
  subtitle?: string;
  badge?: string;
  tone?: string;
  /** Full Scope route of the item, when its service sent one. */
  route?: string;
}

export interface SlashCommandMeter {
  label: string;
  /** 0 to 100. Missing means unknown, which is not 0. */
  percent?: number;
  /** Where to mark a target on the bar, 0 to 100. */
  targetPercent?: number;
  detail?: string;
  tone: string;
  /** ISO 8601, UTC. */
  resetsAt?: string;
}

export interface SlashCommandGroup {
  title: string;
  subtitle?: string;
  stale: boolean;
  meters: SlashCommandMeter[];
}

/** A Markdown answer as meters, for renderers that can draw them. */
export interface SlashCommandSummary {
  groups: SlashCommandGroup[];
  /** ISO 8601, UTC. */
  observedAt?: string;
  /** Full Scope route of the page with the details. */
  route?: string;
}

/**
 * The UI that routes of a service may lead into: its full Scope route prefix,
 * null when the service's own route is unsafe, or undefined when it has no UI.
 */
export type UiPrefix = string | null | undefined;

const TONES = new Set(['neutral', 'info', 'success', 'warning', 'danger']);
const toneOf = (tone: string): string => (TONES.has(tone) ? tone : 'neutral');

class Invalid extends Error {}

/** Full route of a service-relative one; undefined without a route or a UI. Throws on an unsafe one. */
function routeUnder(ui: UiPrefix, route: string): string | undefined {
  if (!route) return undefined;
  if (!isSafeServicePath(route, { allowQuery: true })) throw new Invalid('unsafe route');
  if (ui === undefined) return undefined;
  const full = ui === null ? null : joinUnder(ui, route);
  if (!full) throw new Invalid('route leaves the UI of its service');
  return full;
}

const ALL_CONTROL_CHARS = new RegExp(CONTROL_CHARS, 'g');

/** Text on one line: a control character in a title is no reason to hide the item. */
const oneLine = (text: string): string => text.replace(ALL_CONTROL_CHARS, ' ').trim();

function completionOf(item: WireCompletion, ui: UiPrefix): SlashCommandCompletion {
  if (!item.id.trim() || CONTROL_CHARS.test(item.id)) throw new Invalid('unusable id');
  const out: SlashCommandCompletion = { id: item.id, label: oneLine(item.label) || item.id };
  const subtitle = oneLine(item.subtitle);
  if (subtitle) out.subtitle = subtitle;
  const badge = oneLine(item.badge);
  if (badge) out.badge = badge;
  if (item.tone) out.tone = toneOf(item.tone);
  const route = routeUnder(ui, item.route);
  if (route) out.route = route;
  return out;
}

/**
 * Reads a `SlashCommandCompletionsResponse`: the usable ones of the first
 * `limit` items, in the service's order. Throws when the body isn't one.
 */
export function parseCompletions(raw: unknown, limit: number, ui: UiPrefix): SlashCommandCompletion[] {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not a JSON object');
  const items = (raw as { items?: unknown }).items ?? [];
  if (!Array.isArray(items)) throw new Error('items is not a list');
  const out = new Map<string, SlashCommandCompletion>();
  for (const item of items.slice(0, limit)) {
    try {
      const completion = completionOf(decodeWire(SlashCommandCompletionSchema, item), ui);
      if (!out.has(completion.id)) out.set(completion.id, completion);
    } catch {
      // Skip an item that can't be used.
    }
  }
  return [...out.values()];
}

function plain(text: string): string {
  if (CONTROL_CHARS.test(text)) throw new Invalid('text has control characters');
  return text.trim();
}

function percentOf(value: number | undefined): number | undefined {
  if (value !== undefined && !(value >= 0 && value <= 100)) throw new Invalid('percentage is not from 0 to 100');
  return value;
}

const isoOf = (time: Timestamp | undefined): string | undefined => time && timestampDate(time).toISOString();

function meterOf(meter: WireMeter): SlashCommandMeter {
  const out: SlashCommandMeter = { label: plain(meter.label), tone: toneOf(meter.tone) };
  const percent = percentOf(meter.percent);
  if (percent !== undefined) out.percent = percent;
  const target = percentOf(meter.targetPercent);
  if (target !== undefined) out.targetPercent = target;
  const detail = plain(meter.detail);
  if (detail) out.detail = detail;
  const resetsAt = isoOf(meter.resetsAt);
  if (resetsAt) out.resetsAt = resetsAt;
  return out;
}

function groupOf(group: WireGroup): SlashCommandGroup {
  const out: SlashCommandGroup = { title: plain(group.title), stale: group.stale, meters: group.meters.map(meterOf) };
  const subtitle = plain(group.subtitle);
  if (subtitle) out.subtitle = subtitle;
  return out;
}

/**
 * Reads the `summary` of an answer. Undefined when it is missing, has no groups
 * or any part of it is invalid: the Markdown body then stands alone.
 */
export function parseSummary(raw: unknown, ui: UiPrefix): SlashCommandSummary | undefined {
  if (raw === undefined || raw === null) return undefined;
  try {
    const summary = decodeWire(SlashCommandSummarySchema, raw);
    if (summary.groups.length === 0) return undefined;
    const out: SlashCommandSummary = { groups: summary.groups.map(groupOf) };
    const observedAt = isoOf(summary.observedAt);
    if (observedAt) out.observedAt = observedAt;
    const route = routeUnder(ui, summary.route);
    if (route) out.route = route;
    return out;
  } catch {
    return undefined;
  }
}

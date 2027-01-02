// SPDX-License-Identifier: Apache-2.0
/**
 * The bundle of a published workflow (`workfort.flow.v1.WorkflowBundle`): the
 * file that Flow imports as a template. It is untrusted. {@link readBundle}
 * takes only the exact bytes that the catalog entry names, in the one form
 * that the contract allows, so that the page shows all of what Flow imports.
 * Flow checks every rule of the contract again and decides; this file checks
 * what the page relies on.
 */
import { fromJson, toJson, type JsonValue } from '@bufbuild/protobuf';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { WorkflowBundleSchema, type WorkflowBundle } from '@workfort/proto';
import { BUNDLE_MAX_BYTES, HIDDEN_TEXT, type CatalogWorkflow } from './app-catalog';

/** The bundle can't be shown, so it must not be added either. */
export class BundleError extends Error {
  constructor(
    message: string,
    /** False when it could not be loaded, so that another try can help. */
    readonly broken = true,
  ) {
    super(message);
    this.name = 'BundleError';
  }
}

/** RFC 8785 (JCS): JSON.stringify writes strings and numbers as it demands, and sort() compares UTF-16 code units. */
function jcs(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(jcs).join(',')}]`;
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const members = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${members.map(([key, member]) => `${JSON.stringify(key)}:${jcs(member)}`).join(',')}}`;
}

/** An `https://` address without a user, exactly as written; else undefined. */
export function safeLinkUrl(value: string): string | undefined {
  // The URL parser repairs a lot, such as "https:host" and backslashes.
  if (!/^https:\/\/[^\s\\/?#][^\s\\]*$/.test(value) || !URL.canParse(value)) return undefined;
  const { username, password } = new URL(value);
  return username || password ? undefined : value;
}

/** Texts that can have several lines. */
const MULTILINE = new Set(['description', 'prompt', 'text', 'failure_notice', 'question']);

/** The first text with a character that people can't see. Texts of a map or a list go by the key around them. */
function hiddenText(value: JsonValue, key = ''): string | undefined {
  if (typeof value === 'string') return HIDDEN_TEXT.test(MULTILINE.has(key) ? value.replaceAll('\n', '') : value) ? key : undefined;
  if (Array.isArray(value)) return value.map((item) => hiddenText(item, key)).find((found) => found !== undefined);
  if (typeof value !== 'object' || value === null) return undefined;
  const isMap = key === 'fields' || key === 'vars';
  for (const [name, member] of Object.entries(value)) {
    const found = (HIDDEN_TEXT.test(name) ? name : undefined) ?? hiddenText(member, isMap ? 'text' : name);
    if (found !== undefined) return found;
  }
  return undefined;
}

const SCREEN_KINDS = ['list', 'board', 'item', 'form'];
const SCREENS_MAX = 8;
const EXAMPLES_MAX = 12;

/** What is wrong with the references in a bundle: each has to lead to something that the page can name. */
function problem(bundle: WorkflowBundle): string | undefined {
  const unique = (what: string, keys: string[]) => (keys.some((key) => !key) || new Set(keys).size !== keys.length ? `${what} need keys of their own` : undefined);
  const steps = new Set(bundle.steps.map((s) => s.key));
  const transitions = new Set(bundle.transitions.map((t) => t.key));
  const slots = new Map(bundle.slots.map((s) => [s.key, s.kind]));
  const isSlot = (key: string, kind: string) => key === '' || slots.get(key) === kind;
  const isMove = (key: string) => key === '' || transitions.has(key);
  const actions = bundle.starterRules.flatMap((rule) => rule.actions);
  const examples = bundle.previewScreens.flatMap((screen) => screen.items);
  const checks: [boolean, string][] = [
    [bundle.schemaVersion === 1, 'the schema version must be 1'],
    [steps.size > 0, 'there are no steps'],
    [bundle.steps.every((s) => (s.type === 'task' || s.type === 'gate') && (s.type === 'gate') === !!s.approval), 'a gate has no approval'],
    [bundle.steps.every((s) => !s.approval?.rejectionStep || steps.has(s.approval.rejectionStep)), 'a rejection leads to no step'],
    [bundle.steps.every((s) => isSlot(s.approval?.approverRoleSlot ?? '', 'role') && isSlot(s.timedWake?.agentSlot ?? '', 'agent')), 'a step uses an unknown slot'],
    // Without the text, the page could not show what the agent is told.
    [bundle.steps.every((s) => !s.timedWake || s.timedWake.prompt !== ''), 'an agent is started without an instruction'],
    [actions.every(({ kind }) => kind.case !== 'wake' || kind.value.prompt !== ''), 'an agent is started without an instruction'],
    [bundle.steps.every((s) => !s.approval || s.approval.requiredApprovers > 0), 'a gate needs nobody'],
    [bundle.transitions.every((t) => steps.has(t.fromStep) && steps.has(t.toStep)), 'a transition leads to no step'],
    [bundle.transitions.every((t) => isSlot(t.requiredRoleSlot, 'role')), 'a transition uses an unknown slot'],
    [bundle.hooks.every((h) => transitions.has(h.transition) && !!h.action), 'a hook belongs to no transition'],
    [bundle.hooks.every((h) => isSlot(h.channelSlot, 'channel') && isSlot(h.jobSlot, 'job')), 'a hook uses an unknown slot'],
    [actions.every(({ kind }) => kind.case !== undefined), 'a rule has an unknown action'],
    [actions.every(({ kind }) => kind.case !== 'wake' || (kind.value.agentSlot !== '' && isSlot(kind.value.agentSlot, 'agent'))), 'a rule uses an unknown slot'],
    [actions.every(({ kind }) => (kind.case !== 'post' && kind.case !== 'gateCard') || isSlot(kind.value.channelSlot, 'channel')), 'a rule uses an unknown slot'],
    [actions.every(({ kind }) => kind.case !== 'post' || kind.value.mentionSlots.every((s) => isSlot(s, 'agent'))), 'a rule uses an unknown slot'],
    [actions.every(({ kind }) => kind.case !== 'transition' || transitions.has(kind.value.transition)), 'a rule uses an unknown transition'],
    [actions.every(({ kind }) => kind.case !== 'gateCard' || kind.value.options.every((o) => isMove(o.transition))), 'a rule uses an unknown transition'],
    [(bundle.uiConfig?.contentBlocks ?? []).every((b) => b.links.every((l) => safeLinkUrl(l.url))), 'a link is not an https address'],
    [bundle.previewScreens.length <= SCREENS_MAX && examples.length <= EXAMPLES_MAX, 'there are too many example screens'],
    [bundle.previewScreens.every((s) => s.name !== '' && SCREEN_KINDS.includes(s.kind)), 'an example screen has an unknown kind'],
    [examples.every((item) => steps.has(item.step)), 'an example is at no step'],
  ];
  return (
    unique('steps', bundle.steps.map((s) => s.key)) ??
    unique('transitions', bundle.transitions.map((t) => t.key)) ??
    unique('slots', bundle.slots.map((s) => s.key)) ??
    unique('rules', bundle.starterRules.map((r) => r.key)) ??
    unique('example screens', bundle.previewScreens.map((s) => s.name)) ??
    checks.find(([ok]) => !ok)?.[1]
  );
}

/** Reads the bytes of a bundle. Nothing is repaired: any other form than the contract's is refused. */
export function readBundle(bytes: Uint8Array): WorkflowBundle {
  if (bytes.length > BUNDLE_MAX_BYTES) throw new BundleError('the file is too large');
  let text: string;
  let json: JsonValue;
  let bundle: WorkflowBundle;
  let canonical: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    json = JSON.parse(text) as JsonValue;
    // Refuses unknown keys. The one form then also excludes repeated keys and other spellings.
    bundle = fromJson(WorkflowBundleSchema, json);
    canonical = jcs(toJson(WorkflowBundleSchema, bundle, { useProtoFieldName: true }));
  } catch {
    throw new BundleError('the file is not a workflow');
  }
  if (canonical !== text) throw new BundleError('the file is not in the one form of a workflow');
  const hidden = hiddenText(json);
  if (hidden !== undefined) throw new BundleError(`"${hidden}" has invisible characters`);
  const wrong = problem(bundle);
  if (wrong) throw new BundleError(wrong);
  return bundle;
}

const digestOf = (bytes: Uint8Array) => `sha256:${bytesToHex(sha256(bytes))}`;

/** Loads the published bundle from the catalog's host and takes only the bytes that the entry names. */
export async function loadBundle(workflow: CatalogWorkflow, catalogUrl: string, signal?: AbortSignal): Promise<WorkflowBundle> {
  let bytes: Uint8Array;
  try {
    const res = await fetch(new URL(workflow.bundle_url, catalogUrl).href, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal });
    if (!res.ok) throw new Error(`status ${res.status}`);
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    throw new BundleError(e instanceof Error ? e.message : 'not loaded', false);
  }
  if (bytes.length !== workflow.bundle_size_bytes || digestOf(bytes) !== workflow.bundle_digest) {
    throw new BundleError('the file is not the one that was published');
  }
  return readBundle(bytes);
}

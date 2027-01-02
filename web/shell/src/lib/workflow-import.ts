// SPDX-License-Identifier: Apache-2.0
/**
 * Adding a published workflow to a fort: `POST /v1/templates/import` of the
 * fort's Flow (`workfort.flow.v1` template_import.proto). Scope only names the
 * approved source, the entry and the digests that the page showed. It never
 * sends an address or the workflow itself: Flow reads and checks both again.
 */
import { create } from '@bufbuild/protobuf';
import {
  ImportTemplateRequestSchema,
  ImportTemplateResponseSchema,
  WorkflowInstanceSchema,
  WorkflowTemplateSchema,
  toWireJson,
  type CatalogSecurityScan,
  type ImportTemplateResponse,
} from '@workfort/proto';
import { parseWorkflowAnswer, type CatalogWorkflow } from './app-catalog';
import type { CatalogSource } from './catalog-sources';
import { installsPaused } from './security-check';
import { decodeEach, decodeWire, listEntries } from './wire';

/** Flow reads the catalog and the workflow itself before it answers. */
const TIMEOUT_MS = 45_000;

/** Why a workflow can't be added now. */
export type ImportProblem =
  | 'forbidden' // no template:write
  | 'outdated' // a Flow without the import, or one that is too old for the workflow
  | 'changed' // the published entry isn't the one on the page
  | 'gone' // no longer published, or its source isn't approved any more
  | 'broken' // Flow refuses the workflow itself
  | 'paused' // the source pauses new installs
  | 'store' // the source can't be reached
  | 'flow'; // Flow can't be reached, or has an error of its own

export class WorkflowImportError extends Error {
  constructor(
    readonly problem: ImportProblem,
    /** The security check that the source has now, when that is the reason. */
    readonly scan?: CatalogSecurityScan,
  ) {
    super(problem);
    this.name = 'WorkflowImportError';
  }
}

const PROBLEMS: Readonly<Record<string, ImportProblem>> = {
  source_not_approved: 'gone',
  entry_not_found: 'gone',
  entry_digest_mismatch: 'changed',
  bundle_digest_mismatch: 'changed',
  key_taken: 'changed', // since the check of the page
  invalid_bundle: 'broken',
  unsupported_flow_version: 'outdated',
  installs_paused: 'paused',
  source_unavailable: 'store',
};

const flowApi = (fort: string) => `/forts/${encodeURIComponent(fort)}/api/flow/v1`;

async function answer(request: Promise<Response>): Promise<{ status: number; ok: boolean; json: any }> {
  try {
    const res = await request;
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      // Not Flow's answer, for example a proxy's.
    }
    return { status: res.status, ok: res.ok, json };
  } catch {
    throw new WorkflowImportError('flow');
  }
}

export interface Listed {
  workflow: CatalogWorkflow;
  source: CatalogSource;
}

async function importTemplate(fort: string, { workflow, source }: Listed, dryRun: boolean, key?: string): Promise<ImportTemplateResponse> {
  const body = toWireJson(ImportTemplateRequestSchema, create(ImportTemplateRequestSchema, {
    sourceId: source.id,
    entryId: workflow.id,
    expectedDigest: workflow.entry_digest,
    expectedBundleDigest: workflow.bundle_digest,
    dryRun,
    keyOverride: key,
  }));
  const { status, ok, json } = await answer(fetch(`${flowApi(fort)}/templates/import`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }));
  if (!ok) {
    const known = typeof json?.code === 'string' && Object.hasOwn(PROBLEMS, json.code) ? PROBLEMS[json.code] : undefined;
    throw new WorkflowImportError(known ?? (status === 403 ? 'forbidden' : status === 404 || status === 405 ? 'outdated' : 'flow'));
  }
  let result: ImportTemplateResponse;
  try {
    result = decodeWire(ImportTemplateResponseSchema, json);
  } catch {
    throw new WorkflowImportError('flow');
  }
  // What Flow read has to be what the page showed.
  if (result.entryDigest !== workflow.entry_digest || result.bundleDigest !== workflow.bundle_digest) throw new WorkflowImportError('changed');
  return result;
}

/** The IDs of the fort's templates by key; undefined when this person may not see them. */
export async function templateIds(fort: string): Promise<Map<string, string> | undefined> {
  const { ok, json } = await answer(fetch(`${flowApi(fort)}/templates`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) }));
  return ok ? new Map(decodeEach(WorkflowTemplateSchema, listEntries(json, 'templates')).map((t) => [t.key, t.id])) : undefined;
}

/** Whether a board uses the template. Unknown counts as no, so that "Set up" stays. */
async function hasBoard(fort: string, templateId: string): Promise<boolean> {
  const { ok, json } = await answer(fetch(`${flowApi(fort)}/instances`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) }));
  return ok && decodeEach(WorkflowInstanceSchema, listEntries(json, 'instances')).some((i) => i.templateId === templateId && i.status !== 'archived');
}

/** What the page can offer. */
export type AddState =
  /** `key` names the new template when another one has the workflow's own key, such as an earlier version. */
  | { kind: 'ready'; key?: string }
  | { kind: 'added'; templateId: string; setUp: boolean };

const KEY_MAX = 63;
/** Keys for another version beside the one that is there: `purchases-4`, then `purchases-4-2`. */
function otherKeys(key: string, version: string): string[] {
  const suffix = version.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'new';
  return ['', '-2', '-3'].map((more) => {
    const end = `-${suffix.slice(0, 30)}${more}`;
    return key.slice(0, KEY_MAX - end.length) + end;
  });
}

/**
 * Asks Flow what adding the workflow would do, without doing it. Flow names the
 * template of the same import by its key, so this also knows a workflow that
 * somebody else added.
 */
export async function checkWorkflow(fort: string, listed: Listed): Promise<AddState> {
  const [first, ids] = await Promise.all([importTemplate(fort, listed, true), templateIds(fort)]);
  const added = async (key: string): Promise<AddState | undefined> => {
    const templateId = ids?.get(key);
    return templateId ? { kind: 'added', templateId, setUp: await hasBoard(fort, templateId) } : undefined;
  };
  if (!first.keyTaken) return (await added(first.templateKey)) ?? { kind: 'ready' };
  for (const key of otherKeys(first.templateKey, listed.workflow.version)) {
    const other = await importTemplate(fort, listed, true, key);
    if (!other.keyTaken) return (await added(other.templateKey)) ?? { kind: 'ready', key };
  }
  throw new WorkflowImportError('flow');
}

/** The entry as the source publishes it now, past every cache. */
async function currentEntry({ workflow, source }: Listed): Promise<CatalogWorkflow> {
  let res: Response;
  let json: unknown;
  try {
    res = await fetch(new URL(`api/v1/workflows/${encodeURIComponent(workflow.id)}`, source.url).href, {
      cache: 'no-store', credentials: 'omit', redirect: 'error', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) json = await res.json();
  } catch {
    throw new WorkflowImportError('store');
  }
  if (res.status === 404) throw new WorkflowImportError('gone');
  const entry = res.ok ? parseWorkflowAnswer(json) : null;
  if (!entry || entry.id !== workflow.id) throw new WorkflowImportError('store');
  return entry;
}

/** Adds exactly the workflow that the page showed. Nothing in it runs until somebody sets it up. */
export async function addWorkflow(fort: string, listed: Listed, key?: string): Promise<AddState> {
  const now = await currentEntry(listed);
  if (installsPaused(now.security_scan)) throw new WorkflowImportError('paused', now.security_scan);
  if (now.entry_digest !== listed.workflow.entry_digest) throw new WorkflowImportError('changed');
  const { template } = await importTemplate(fort, listed, false, key);
  if (!template?.id) throw new WorkflowImportError('flow');
  return { kind: 'added', templateId: template.id, setUp: false };
}

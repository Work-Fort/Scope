// SPDX-License-Identifier: Apache-2.0
/**
 * The maintenance notices of the fort's operator (`workfort.pylon.v1`
 * maintenance_notices.proto), for the signed-in user. They come with the
 * service list, only in this page's own fetches: what `/ws/shell` pushes is the
 * same for everybody and has none.
 *
 * Nothing is kept in the browser. Pylon remembers what the user dismissed, so
 * that it stays away on their other devices too and a new revision shows again.
 */
import { create } from '@bufbuild/protobuf';
import { timestampMs } from '@bufbuild/protobuf/wkt';
import { DismissMaintenanceNoticeRequestSchema, toWireJson, type MaintenanceNotice } from '@workfort/proto';
import { createSyncSignal } from '../lib/sync-signal';

/** The longest that `setTimeout` can wait. */
const MAX_WAIT_MS = 2 ** 31 - 1;

/** A request for the service list. Its answer only counts for the page's fort and user of that moment. */
export interface NoticesRequest {
  fort: string;
  stay: number;
  nr: number;
}

/** Counts the forts and users that this page had. */
let stay = 0;
let requests = 0;
let answered = 0;
let fort = '';
let known: MaintenanceNotice[] = [];
/**
 * Dismissed here. An answer to a request from before Pylon knew can still have
 * them, so they stay hidden until one to a later request than this number.
 */
const hidden = new Map<string, number>();
let expiry: ReturnType<typeof setTimeout> | undefined;

// Written when the fort's page is cleaned up, too.
const [shown, setShown] = createSyncSignal<readonly MaintenanceNotice[]>([], { ownedWrite: true });
/** The active notices, the most urgent first. The same revision is the same object. */
export const maintenanceNotices = shown;

const keyOf = (n: MaintenanceNotice) => JSON.stringify([n.issuer, n.id, String(n.revision)]);
const expiresAt = (n: MaintenanceNotice) => (n.expiresAt ? timestampMs(n.expiresAt) : Infinity);
const publishedAt = (n: MaintenanceNotice) => (n.publishedAt ? timestampMs(n.publishedAt) : 0);

function update(): void {
  clearTimeout(expiry);
  const now = Date.now();
  known = known.filter((n) => expiresAt(n) > now);
  setShown(
    known
      .filter((n) => !hidden.has(keyOf(n)))
      // The severities ascend in the contract; one that this app doesn't know is 0.
      .sort((a, b) => b.severity - a.severity || publishedAt(b) - publishedAt(a)),
  );
  const next = Math.min(...known.map(expiresAt));
  if (next < Infinity) expiry = setTimeout(update, Math.min(next - now, MAX_WAIT_MS));
}

/** Forgets everything, at once: another fort or user, or nobody signed in. Answers on their way don't count. */
export function clearMaintenanceNotices(): void {
  stay += 1;
  known = [];
  hidden.clear();
  update();
}

/** Call it before the service list is asked for, and hand the result to `applyMaintenanceNotices`. */
export const requestMaintenanceNotices = (ofFort: string): NoticesRequest => ({ fort: ofFort, stay, nr: ++requests });

/** Shows the notices of an answer, unless a later one came first. */
export function applyMaintenanceNotices(request: NoticesRequest, notices: readonly MaintenanceNotice[]): void {
  if (request.stay !== stay || request.nr < answered) return;
  answered = request.nr;
  fort = request.fort;
  const before = new Map(known.map((n) => [keyOf(n), n]));
  known = notices.map((n) => before.get(keyOf(n)) ?? n);
  for (const [key, nr] of hidden) if (nr < request.nr) hidden.delete(key);
  update();
}

/**
 * Hides a notice at once and has Pylon remember that for this user. False: it
 * didn't, so the notice is back, and the service list should be asked for again.
 */
export async function dismissMaintenanceNotice(notice: MaintenanceNotice): Promise<boolean> {
  const key = keyOf(notice);
  const during = stay;
  hidden.set(key, Infinity);
  update();
  const ok = await postDismissal(notice).catch(() => false);
  if (during !== stay) return true; // nothing of it is shown any more
  if (ok) hidden.set(key, requests);
  else hidden.delete(key);
  update();
  return ok;
}

async function postDismissal(notice: MaintenanceNotice): Promise<boolean> {
  const res = await fetch(`/forts/${encodeURIComponent(fort)}/api/maintenance-notices/${encodeURIComponent(notice.id)}/dismiss`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      toWireJson(
        DismissMaintenanceNoticeRequestSchema,
        create(DismissMaintenanceNoticeRequestSchema, { issuer: notice.issuer, revision: notice.revision }),
      ),
    ),
  });
  return res.ok;
}

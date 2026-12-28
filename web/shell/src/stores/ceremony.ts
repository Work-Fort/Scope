// SPDX-License-Identifier: Apache-2.0
/**
 * The hardware-key ceremony that the user is asked for, shown over whatever page is
 * open so that the page keeps its state. Only its ID is kept across a restart (on
 * Android the system may end the app while the browser is in front); everything
 * else is read from Flow again.
 */
import {
  CeremonyState, CeremonyStateSchema, CeremonyStatusChangedSchema, type CeremonyHandoff, type CeremonyRequest,
} from '@workfort/proto';
import { timestampMs } from '@bufbuild/protobuf/wkt';
import {
  CeremonyRefusal, decodeHandoff, getCeremony, hostsOf, isFinal, launchCeremony, refusalText,
} from '../lib/ceremony';
import { isCeremonyId, OPEN_CEREMONY_EVENT } from '../lib/ceremony-route';
import { openFlowStream } from '../lib/flow-stream';
import { createSyncSignal } from '../lib/sync-signal';
import { decodeWire } from '../lib/wire';
import { fortAddresses } from './services';
import { shellStorage } from '../lib/shell-storage';

export interface OpenCeremony {
  fort: string;
  id: string;
  request?: CeremonyRequest;
  /** Why Flow's answer is missing or old. */
  problem?: string;
  /** Why the ceremony's page wasn't opened. */
  refusal?: string;
  opening?: boolean;
  /** The page was opened from here at least once. */
  opened?: boolean;
}

/** What a service's interface learns. For its display only: the service itself has to ask Flow. */
export interface CeremonyResult {
  request_id: string;
  /** Name of the `workfort.flow.v1.CeremonyState` last seen, such as `CEREMONY_STATE_READY`. */
  state: string;
}

export interface WorkFortCeremony {
  /**
   * Shows the ceremony of a `workfort.flow.v1.CeremonyHandoff` (its JSON). Resolves
   * when it has ended or the user closed it; rejects for anything but a handoff.
   */
  open(handoff: unknown): Promise<CeremonyResult>;
}

declare global {
  interface Window {
    __WORKFORT_CEREMONY__?: WorkFortCeremony;
  }
}

const KEY = 'workfort.ceremony.';
const [ceremony, setCeremony] = createSyncSignal<OpenCeremony | null>(null);
export { ceremony };

interface Session {
  abort: AbortController;
  expected?: CeremonyHandoff;
  settle?: (result: CeremonyResult) => void;
  refresh: () => Promise<void>;
  stopFollowing: () => void;
}
let session: Session | null = null;

function remember(fort: string, id: string | null): void {
  try {
    if (id) shellStorage.setItem(KEY + fort, id);
    else shellStorage.removeItem(KEY + fort);
  } catch {
    // Without storage it isn't there after a restart; Flow still has it.
  }
}

function settle(s: Session): void {
  const now = ceremony();
  if (!now) return;
  const state = now.request?.state ?? CeremonyState.UNSPECIFIED;
  s.settle?.({ request_id: now.id, state: CeremonyStateSchema.value[state]?.name ?? 'CEREMONY_STATE_UNSPECIFIED' });
  s.settle = undefined;
}

function end(): void {
  if (!session) return;
  settle(session);
  session.abort.abort();
  session.stopFollowing();
  session = null;
}

interface Options {
  expected?: CeremonyHandoff;
  settle?: (result: CeremonyResult) => void;
  /** After a restart: say nothing about one that is gone. */
  restored?: boolean;
}

/** Shows a ceremony and follows it until it ends. */
export function openCeremony(fort: string, id: string, options: Options = {}): void {
  if (!isCeremonyId(id)) return;
  const current = ceremony();
  // A link back to the one on screen: only a reason to read it again.
  if (session && current?.fort === fort && current.id === id && !options.expected) return void session.refresh();
  end();

  const abort = new AbortController();
  const { signal } = abort;
  let asked = 0;
  let shown = 0;
  let closeStream: (() => void) | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const update = (change: Partial<OpenCeremony>) => setCeremony((c) => (c && !signal.aborted ? { ...c, ...change } : c));

  const stopFollowing = () => {
    closeStream?.();
    closeStream = undefined;
    clearTimeout(deadline);
    window.removeEventListener('focus', wake);
    window.removeEventListener('pageshow', wake);
    document.removeEventListener('visibilitychange', wake);
  };
  const refresh = async () => {
    const turn = ++asked;
    try {
      const request = await getCeremony(fort, id, signal);
      // An older answer that took longer, or one after the end, changes nothing.
      const before = ceremony()?.request;
      if (signal.aborted || turn < shown || (before && isFinal(before.state))) return;
      shown = turn;
      update({ request, problem: undefined, ...(request.state === CeremonyState.PENDING ? {} : { refusal: undefined }) });
      clearTimeout(deadline);
      if (isFinal(request.state)) {
        stopFollowing();
        settle(own);
      } else if (request.binding?.expiresAt) {
        const left = timestampMs(request.binding.expiresAt) - Date.now();
        if (left > 0) deadline = setTimeout(wake, Math.min(left + 1000, 2 ** 31 - 1));
      }
    } catch (e) {
      if (signal.aborted || turn < shown) return;
      const gone = e instanceof CeremonyRefusal && e.code === 'not_found';
      if (gone) stopFollowing();
      if (gone && options.restored) closeCeremony();
      else update({ problem: refusalText(e) });
    }
  };
  // Coming back, a frame and a timer are only reasons to ask Flow.
  function wake(): void {
    if (document.visibilityState !== 'hidden') void refresh();
  }
  const own: Session = { abort, expected: options.expected, settle: options.settle, refresh, stopFollowing };
  session = own;
  setCeremony({ fort, id });
  remember(fort, id);
  window.addEventListener('focus', wake);
  window.addEventListener('pageshow', wake);
  document.addEventListener('visibilitychange', wake);
  closeStream = openFlowStream(fort, {
    open: () => void refresh(),
    retry: () => void refresh(),
    frame: (frame) => {
      if (frame.type === 'ceremony_status' && decodeWire(CeremonyStatusChangedSchema, frame).requestId === id) void refresh();
    },
  });
  void refresh();
}

/** Hides the ceremony. It goes on in Flow: closing cancels nothing. */
export function closeCeremony(): void {
  const current = ceremony();
  end();
  if (current) remember(current.fort, null);
  setCeremony(null);
}

/** Stops following when the fort's page goes away. {@link restoreCeremony} takes it up again. */
export function suspendCeremony(): void {
  end();
}

/** Shows the ceremony that was open when the app ended, if any. */
export function restoreCeremony(fort: string): void {
  if (session) return;
  let id: string | null = null;
  try {
    id = shellStorage.getItem(KEY + fort);
  } catch {
    // Nothing was kept.
  }
  if (isCeremonyId(id)) openCeremony(fort, id, { restored: true });
}

/** Opens the ceremony's page. Call it directly from the click. */
export async function startCeremony(): Promise<void> {
  const current = ceremony();
  const own = session;
  if (!current || !own || current.opening) return;
  const update = (change: Partial<OpenCeremony>) => {
    if (session === own) setCeremony((c) => c && { ...c, ...change });
  };
  update({ opening: true, refusal: undefined });
  try {
    await launchCeremony(
      current.fort, current.id, () => hostsOf([window.location.origin, ...fortAddresses()]), own.expected,
    );
    update({ opening: false, opened: true });
  } catch (e) {
    update({ opening: false, refusal: refusalText(e) });
    if (e instanceof CeremonyRefusal && e.code === 'not_pending') void own.refresh();
  }
}

/** Publishes `window.__WORKFORT_CEREMONY__` and follows links to ceremonies. Call once at startup, before remotes mount. */
export function installCeremonyBridge(currentFort: () => string): void {
  window.addEventListener(OPEN_CEREMONY_EVENT, (e) => {
    const { fort, id } = (e as CustomEvent<{ fort: string; id: string }>).detail;
    openCeremony(fort, id);
  });
  window.__WORKFORT_CEREMONY__ = {
    open: async (raw) => {
      const expected = decodeHandoff(raw);
      const fort = currentFort();
      if (!fort) throw new Error('No fort is open.');
      return new Promise((settle) => openCeremony(fort, expected.transactionId, { expected, settle }));
    },
  };
}

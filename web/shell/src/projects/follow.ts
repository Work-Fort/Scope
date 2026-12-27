// SPDX-License-Identifier: Apache-2.0
/**
 * Follows a run on Flow's notification stream. The stream only says what
 * changed, so the run itself is read when it opens, after a missed event, and
 * again and again while there is no stream.
 */
import {
  NotificationKeepaliveSchema, ProjectProvisioningProgressEventSchema, type ProjectProvisioningRun,
} from '@workfort/proto';
import { create } from '@bufbuild/protobuf';
import { services } from '../stores/services';
import { decodeWire, wireObject } from '../lib/wire';
import { getRun, ProvisioningFailure } from './api';
import { applyEvent, isFinal, newerRun } from './model';

const RETRY_MS = 3000;
const STREAM = '/v1/notifications/subscribe';

export interface Following {
  /** Takes the answer of a call that changed the run. */
  put: (run: ProjectProvisioningRun) => void;
  refresh: () => Promise<void>;
  stop: () => void;
}

export function followRun(
  fort: string, runId: string, on: { run: (run: ProjectProvisioningRun) => void; failed: (e: unknown) => void },
): Following {
  const aborter = new AbortController();
  let run: ProjectProvisioningRun | undefined;
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const put = (next: ProjectProvisioningRun) => {
    if (aborter.signal.aborted) return;
    run = newerRun(run, next);
    on.run(run);
    if (isFinal(run)) disconnect();
  };
  const refresh = async () => {
    try {
      put(await getRun(fort, runId, aborter.signal));
    } catch (e) {
      if (aborter.signal.aborted) return;
      on.failed(e);
      // It is gone, or no longer for this person: asking again won't help.
      if (e instanceof ProvisioningFailure && (e.status === 403 || e.status === 404)) stop();
    }
  };
  const disconnect = () => {
    clearTimeout(timer);
    if (socket) socket.onclose = null;
    socket?.close();
    socket = undefined;
  };
  const stop = () => {
    aborter.abort();
    disconnect();
  };
  const connect = () => {
    const path = services().find((s) => s.name === 'flow')?.notification_path || STREAM;
    const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${scheme}//${window.location.host}/forts/${encodeURIComponent(fort)}/ws/flow${path}`);
    socket = ws;
    // Read it once more: something may have changed before the stream was open.
    ws.onopen = () => void refresh();
    ws.onmessage = (e) => {
      let frame: { type?: unknown };
      try {
        frame = JSON.parse(String(e.data));
        if (frame?.type === 'ping') {
          ws.send(JSON.stringify(wireObject(NotificationKeepaliveSchema, create(NotificationKeepaliveSchema, { type: 'pong' }))));
        }
        if (frame?.type !== 'project_provisioning' || !run) return;
        const next = applyEvent(run, decodeWire(ProjectProvisioningProgressEventSchema, frame));
        if (next === 'missed') void refresh();
        else if (next !== run) put(next);
      } catch {
        // Another kind of frame, or one that can't be read: the next reading has it.
      }
    };
    ws.onclose = () => {
      timer = setTimeout(() => {
        void refresh();
        connect();
      }, RETRY_MS);
    };
  };

  void refresh().then(() => {
    if (!aborter.signal.aborted && !(run && isFinal(run))) connect();
  });
  return { put, refresh, stop };
}

// SPDX-License-Identifier: Apache-2.0
/**
 * Follows a run on Flow's notification stream. The stream only says what
 * changed, so the run itself is read when it opens, after a missed event, and
 * again and again while there is no stream.
 */
import { ProjectProvisioningProgressEventSchema, type ProjectProvisioningRun } from '@workfort/proto';
import { openFlowStream } from '../lib/flow-stream';
import { decodeWire } from '../lib/wire';
import { getRun, ProvisioningFailure } from './api';
import { applyEvent, isFinal, newerRun } from './model';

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
  let closeStream: (() => void) | undefined;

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
    closeStream?.();
    closeStream = undefined;
  };
  const stop = () => {
    aborter.abort();
    disconnect();
  };
  const connect = () => {
    closeStream = openFlowStream(fort, {
      // Read it once more: something may have changed before the stream was open.
      open: () => void refresh(),
      retry: () => void refresh(),
      frame: (frame) => {
        if (frame.type !== 'project_provisioning' || !run) return;
        const next = applyEvent(run, decodeWire(ProjectProvisioningProgressEventSchema, frame));
        if (next === 'missed') void refresh();
        else if (next !== run) put(next);
      },
    });
  };

  void refresh().then(() => {
    if (!aborter.signal.aborted && !(run && isFinal(run))) connect();
  });
  return { put, refresh, stop };
}

// SPDX-License-Identifier: Apache-2.0
/**
 * The signed-in user's own notification stream from Flow. It only says that
 * something changed: frames can be lost, so a reader asks Flow itself when the
 * stream opens and, through `retry`, again and again while there is none.
 */
import { create } from '@bufbuild/protobuf';
import { NotificationKeepaliveSchema } from '@workfort/proto';
import { services } from '../stores/services';
import { wireObject } from './wire';

const RETRY_MS = 3000;
const STREAM = '/v1/notifications/subscribe';

/** Connects until the returned function is called. */
export function openFlowStream(
  fort: string, on: { open: () => void; frame: (frame: { type?: unknown }) => void; retry: () => void },
): () => void {
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const connect = () => {
    if (closed) return;
    const path = services().find((s) => s.name === 'flow')?.notification_path || STREAM;
    const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${scheme}//${window.location.host}/forts/${encodeURIComponent(fort)}/ws/flow${path}`);
    socket = ws;
    ws.onopen = () => on.open();
    ws.onmessage = (e) => {
      try {
        const frame = JSON.parse(String(e.data));
        if (frame?.type === 'ping') {
          ws.send(JSON.stringify(wireObject(NotificationKeepaliveSchema, create(NotificationKeepaliveSchema, { type: 'pong' }))));
        } else if (frame) on.frame(frame);
      } catch {
        // Another kind of frame, or one that can't be read: the next reading has it.
      }
    };
    ws.onclose = () => {
      timer = setTimeout(() => {
        on.retry();
        connect();
      }, RETRY_MS);
    };
  };
  connect();
  return () => {
    closed = true;
    clearTimeout(timer);
    if (socket) socket.onclose = null;
    socket?.close();
    socket = undefined;
  };
}

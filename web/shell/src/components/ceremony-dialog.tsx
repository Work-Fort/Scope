// SPDX-License-Identifier: Apache-2.0
import { Show, type Component } from 'solid-js';
import { Portal } from '@solidjs/web';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { CeremonyState } from '@workfort/proto';
import { Banner, Button } from '../access/parts';
import { errorText, isFinal } from '../lib/ceremony';
import { formatHostDate } from '../lib/time-zone';
import { voidOn } from '../lib/void-events';
import { ceremony, closeCeremony, startCeremony, type OpenCeremony } from '../stores/ceremony';

type Color = 'default' | 'success' | 'info' | 'warning' | 'error';
const STATES: Record<CeremonyState, { text: string; color: Color; pulse?: boolean }> = {
  [CeremonyState.UNSPECIFIED]: { text: 'Loading', color: 'default' },
  [CeremonyState.PENDING]: { text: 'Waiting for your key', color: 'info', pulse: true },
  [CeremonyState.IN_PROGRESS]: { text: 'Confirmed, being delivered', color: 'info', pulse: true },
  [CeremonyState.READY]: { text: 'Done', color: 'success' },
  [CeremonyState.FAILED]: { text: 'Failed', color: 'error' },
  [CeremonyState.EXPIRED]: { text: 'Expired', color: 'warning' },
  [CeremonyState.CANCELLED]: { text: 'Cancelled', color: 'warning' },
  [CeremonyState.UNKNOWN_OUTCOME]: { text: 'Outcome unknown', color: 'error' },
};

/** The ceremony the user is asked for, over the open page. The key itself is used elsewhere: in the browser. */
const CeremonyDialog: Component<{ fort: string }> = (props) => (
  <Show when={ceremony()?.fort === props.fort && ceremony()}>
    {(current) => <Portal><Body current={current()} /></Portal>}
  </Show>
);

const Body: Component<{ current: OpenCeremony }> = (props) => {
  const request = () => props.current.request;
  const state = () => request()?.state ?? CeremonyState.UNSPECIFIED;
  const binding = () => request()?.binding;
  const deadline = () => {
    const at = binding()?.expiresAt;
    return at && formatHostDate(timestampDate(at), { dateStyle: 'medium', timeStyle: 'short' });
  };
  return (
    <void-dialog
      prop:open={true} class="ceremony-dialog" data-ceremony={props.current.id}
      ref={voidOn('void-dialog', 'void-close', (e) => { if (e.target === e.currentTarget) closeCeremony(); })}
    >
      <void-dialog-title>Confirm with your hardware key</void-dialog-title>
      <void-dialog-body>
        <div class="ceremony-dialog__stack">
          <div role="status" data-ceremony-state={CeremonyState[state()]}>
            <void-state color={STATES[state()].color} prop:pulse={STATES[state()].pulse ?? false}>{STATES[state()].text}</void-state>
          </div>
          <Show when={binding()}>
            {(b) => (
              <dl class="ceremony-dialog__facts">
                <div><dt>Action</dt><dd>{b().action}</dd></div>
                <div><dt>Recipient</dt><dd>{b().recipientId}</dd></div>
                <div><dt>Node</dt><dd>{b().targetNodeId}</dd></div>
                <div><dt>Revision</dt><dd class="ceremony-dialog__mono">{b().sourceRevisionDigest}</dd></div>
                <Show when={!isFinal(state()) && deadline()}><div><dt>Confirm by</dt><dd>{deadline()}</dd></div></Show>
              </dl>
            )}
          </Show>
          <Show when={state() === CeremonyState.PENDING}>
            <p>
              {props.current.opened
                ? 'Finish in the browser, then come back here. This updates by itself.'
                : 'Your browser opens a separate page for the key. Check there that it shows the same action and recipient.'}
            </p>
          </Show>
          <Show when={isFinal(state()) && state() !== CeremonyState.READY && request()}>
            {(r) => <div role="alert" data-ceremony-error><Banner color="error">{errorText(r().errorCode)}</Banner></div>}
          </Show>
          <Show when={props.current.refusal ?? props.current.problem}>
            {(text) => <div role="alert" data-ceremony-refusal><Banner color="error">{text()}</Banner></div>}
          </Show>
        </div>
      </void-dialog-body>
      <void-dialog-actions>
        <Button variant={isFinal(state()) ? 'filled' : 'ghost'} onPress={closeCeremony}>Close</Button>
        <Show when={state() === CeremonyState.PENDING}>
          <Button variant="filled" disabled={props.current.opening} onPress={() => void startCeremony()}>
            {props.current.opened ? 'Open the browser again' : 'Continue in the browser'}
          </Button>
        </Show>
      </void-dialog-actions>
    </void-dialog>
  );
};

export default CeremonyDialog;

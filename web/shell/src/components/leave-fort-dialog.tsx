// SPDX-License-Identifier: Apache-2.0
import type { Component } from 'solid-js';
import { cancelWaitingFort, confirmWaitingFort, fortLabel, waitingFort } from '../lib/forts';
import { voidOn } from '../lib/void-events';

/** Asks before unsent text in `fort` is lost to another fort. */
const LeaveFortDialog: Component<{ fort: string }> = (props) => (
  <void-dialog
    size="sm"
    data-dialog="leave-fort"
    prop:open={waitingFort() !== null}
    ref={voidOn('void-dialog', 'void-close', cancelWaitingFort)}
  >
    <void-dialog-title>Open {fortLabel(waitingFort()?.fort ?? '')}?</void-dialog-title>
    <void-dialog-description>
      There is unsent text or work in progress in {fortLabel(props.fort)}. It may be lost when you open another fort.
    </void-dialog-description>
    <void-dialog-actions>
      <void-button variant="outline" ref={voidOn('void-button', 'void-click', cancelWaitingFort)}>Stay</void-button>
      <void-button variant="filled" ref={voidOn('void-button', 'void-click', confirmWaitingFort)}>Open fort</void-button>
    </void-dialog-actions>
  </void-dialog>
);

export default LeaveFortDialog;

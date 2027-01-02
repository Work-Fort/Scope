// SPDX-License-Identifier: Apache-2.0
import type { Component } from 'solid-js';
import { Portal } from '@solidjs/web';
import { answerUnsent, unsentQuestion, type UnsentQuestion } from '../stores/unsent';
import { voidOn } from '../lib/void-events';

const title = (q: UnsentQuestion) =>
  ({ 'sign-out': 'Sign out?', remove: `Remove ${q.fort}?`, switch: 'Use another account?' })[q.reason];

const ACTION = { 'sign-out': 'Sign out', remove: 'Remove', switch: 'Continue' } as const;

// Never whose messages they are, nor what is in them.
function text({ reason, waiting }: UnsentQuestion): string {
  const from = reason === 'switch' ? ' from the other account' : '';
  return waiting === 1
    ? `1 message${from} hasn't been sent. It will be deleted.`
    : `${waiting} messages${from} haven't been sent. They will be deleted.`;
}

/** The question of `confirmUnsent`. Closing it means no. */
const UnsentDialog: Component = () => (
  <Portal>
    <void-dialog
      size="sm"
      data-dialog="unsent"
      prop:open={unsentQuestion() !== null}
      ref={voidOn('void-dialog', 'void-close', () => answerUnsent(false))}
    >
      <void-dialog-title>{unsentQuestion() ? title(unsentQuestion()!) : ''}</void-dialog-title>
      <void-dialog-description>{unsentQuestion() ? text(unsentQuestion()!) : ''}</void-dialog-description>
      <void-dialog-actions>
        <void-button variant="outline" data-action="keep-unsent" ref={voidOn('void-button', 'void-click', () => answerUnsent(false))}>
          Cancel
        </void-button>
        <void-button
          variant="filled"
          color="error"
          data-action="delete-unsent"
          ref={voidOn('void-button', 'void-click', () => answerUnsent(true))}
        >
          {unsentQuestion() ? ACTION[unsentQuestion()!.reason] : ''}
        </void-button>
      </void-dialog-actions>
    </void-dialog>
  </Portal>
);

export default UnsentDialog;

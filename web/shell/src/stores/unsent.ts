// SPDX-License-Identifier: Apache-2.0
/** Asks the user before messages that wait to be sent are deleted. */
import { createSyncSignal } from '../lib/sync-signal';

export type UnsentReason = 'sign-out' | 'remove' | 'switch';

export interface UnsentQuestion {
  reason: UnsentReason;
  waiting: number;
  /** What the fort is called, for `remove`. */
  fort: string;
}

const [question, setQuestion] = createSyncSignal<UnsentQuestion | null>(null);
export const unsentQuestion = question;

let answer: ((agreed: boolean) => void) | null = null;

/** Resolves to whether the user agreed. A newer question answers the one before with no. */
export function confirmUnsent(reason: UnsentReason, waiting: number, fort = ''): Promise<boolean> {
  answerUnsent(false);
  return new Promise((resolve) => {
    answer = resolve;
    setQuestion({ reason, waiting, fort });
  });
}

export function answerUnsent(agreed: boolean): void {
  const resolve = answer;
  answer = null;
  setQuestion(null);
  resolve?.(agreed);
}

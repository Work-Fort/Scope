// SPDX-License-Identifier: Apache-2.0
/** Shows the Storage view with a made-up allowance, for the browser tests. */
import type { Component } from 'solid-js';
import { render } from '@solidjs/web';
import type { Answer } from './model';
import type { StorageViewProps } from './page';

export function mountView(View: Component<StorageViewProps>, el: HTMLElement, fort: string, answers: Answer[], allowanceBytes: bigint): void {
  el.replaceChildren();
  render(() => (
    <View fort={fort} answers={answers} now={Date.now()} allowanceBytes={allowanceBytes} servicePath={(name) => `/forts/${fort}/${name}`} onOpen={() => {}} />
  ), el);
}

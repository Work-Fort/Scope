// SPDX-License-Identifier: Apache-2.0

import type { PopupRequest, View } from './copilot';
import { originOf } from './origin';

/** The approved texts, word for word. Add none here. */
export const TEXT = {
  idle: 'Share this tab with an agent.',
  share: 'Share this tab',
  stop: 'Stop sharing',
  sharedWith: (agent: string) => `Shared with ${agent}`,
  connected: 'Connected to WorkFort',
  disconnected: 'WorkFort desktop app is not running.',
};

export function render(root: Document, view: View, canShare: boolean): void {
  const status = root.getElementById('status')!;
  const origin = root.getElementById('origin')!;
  const button = root.getElementById('button') as HTMLButtonElement;
  const shared = view.status === 'shared';
  if (shared) status.textContent = view.agent ? TEXT.sharedWith(view.agent) : TEXT.connected;
  else status.textContent = view.status === 'disconnected' ? TEXT.disconnected : TEXT.idle;
  origin.textContent = shared ? view.origin : '';
  origin.hidden = !origin.textContent;
  button.textContent = shared ? TEXT.stop : TEXT.share;
  button.hidden = view.status === 'disconnected';
  button.disabled = !shared && (view.status !== 'idle' || !canShare);
  button.classList.toggle('stop', shared);
}

export async function main(): Promise<void> {
  // The tab that the user looks at when the popup opens, and no other later.
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const canShare = tab?.id !== undefined && originOf(tab.url) !== '';
  const worker = chrome.runtime.connect({ name: 'popup' });
  let view: View = { status: 'connecting' };
  worker.onMessage.addListener((v: View) => {
    view = v;
    render(document, view, canShare);
  });
  document.getElementById('button')!.addEventListener('click', () => {
    const ask = (m: PopupRequest) => worker.postMessage(m);
    if (view.status === 'shared') ask({ stop: true });
    else if (canShare) ask({ share: tab.id! });
  });
  render(document, view, canShare);
}

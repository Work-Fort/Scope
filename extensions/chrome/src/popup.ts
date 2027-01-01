// SPDX-License-Identifier: Apache-2.0

import '@voidable/ui/components/button';
import type { PopupRequest, View } from './copilot';
import { originOf } from './origin';

/** The approved texts, word for word. Add none here. */
export const TEXT = {
  ready: 'Share this tab with an agent.',
  share: 'Share this tab',
  access: 'Edit access…',
  files: 'Share files',
  stop: 'Stop sharing',
  waiting: 'Shared, waiting for an agent',
  sharedWith: (agent: string) => `Shared with ${agent}`,
  /** In place of the name of an agent that has sent none. */
  unnamed: 'an agent',
  disconnected: 'WorkFort desktop app is not running.',
  start: 'Start it, then open this window again.',
  unshareable: 'This page can’t be shared.',
  open: 'Open a website, then try again.',
  failed: 'This tab couldn’t be shared.',
};

/** What stands in the popup. */
interface Content {
  mark?: 'waiting' | 'working' | 'warning';
  status: string;
  detail: string;
  /** `stop` comes with `files` above it. */
  button?: 'share' | 'stop';
  disabled?: boolean;
  /** `access` is above `files`. */
  access?: boolean;
}

/** A website as people know it. Only an unencrypted one keeps its scheme. */
const website = (origin: string) => origin.replace(/^https:\/\//, '');

/** `tabOrigin` is the website of the tab in front, '' if it can't be shared. */
function contentOf(view: View, tabOrigin: string): Content {
  if (view.status === 'shared') {
    return {
      mark: view.working ? 'working' : 'waiting',
      status: view.working ? TEXT.sharedWith(view.agent || TEXT.unnamed) : TEXT.waiting,
      detail: website(view.origin),
      button: 'stop',
      access: view.access,
    };
  }
  if (view.status === 'disconnected') return { mark: 'warning', status: TEXT.disconnected, detail: TEXT.start };
  if (!tabOrigin) return { status: TEXT.unshareable, detail: TEXT.open };
  const detail = website(tabOrigin);
  if (view.status === 'failed') return { mark: 'warning', status: TEXT.failed, detail, button: 'share' };
  return { status: TEXT.ready, detail, button: 'share', disabled: view.status === 'connecting' };
}

export function render(root: Document, view: View, tabOrigin: string): void {
  const { mark, status, detail, button, disabled = false, access = false } = contentOf(view, tabOrigin);
  const show = (id: string, shown: boolean) => {
    const element = root.getElementById(id)!;
    element.toggleAttribute('hidden', !shown);
    return element;
  };
  show('dot', mark === 'waiting' || mark === 'working').classList.toggle('working', mark === 'working');
  show('warning', mark === 'warning');
  root.getElementById('status')!.textContent = status;
  show('detail', detail !== '').textContent = detail;
  show('access', access).textContent = TEXT.access;
  show('files', button === 'stop').textContent = TEXT.files;
  const control = show('button', button !== undefined);
  control.textContent = button ? TEXT[button] : '';
  control.setAttribute('variant', button === 'share' ? 'filled' : 'outline');
  control.toggleAttribute('disabled', disabled);
}

export async function main(): Promise<void> {
  // The tab that the user looks at when the popup opens, and no other later.
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const origin = tab?.id === undefined ? '' : originOf(tab.url);
  const worker = chrome.runtime.connect({ name: 'popup' });
  let view: View = { status: 'connecting' };
  worker.onMessage.addListener((v: View) => {
    view = v;
    render(document, view, origin);
  });
  const ask = (m: PopupRequest) => worker.postMessage(m);
  document.getElementById('access')!.addEventListener('click', () => {
    if (view.status === 'shared' && view.access) ask({ access: true });
  });
  document.getElementById('files')!.addEventListener('click', () => {
    if (view.status === 'shared') ask({ files: true });
  });
  document.getElementById('button')!.addEventListener('click', () => {
    if (view.status === 'shared') ask({ stop: true });
    else if (origin && (view.status === 'idle' || view.status === 'failed')) ask({ share: tab!.id! });
  });
  render(document, view, origin);
}

// SPDX-License-Identifier: Apache-2.0

import '@voidable/ui/components/button';
import type { PopupRequest, Tab, View } from './copilot';
import { originOf } from './origin';

/** The approved texts, word for word. Add none here. */
export const TEXT = {
  ready: 'Share this tab with an agent.',
  share: 'Share this tab',
  access: 'Edit access…',
  files: 'Share files',
  stop: 'Stop sharing this tab',
  waiting: 'Shared, waiting for an agent',
  sharedWith: (agent: string) => `Shared with ${agent}`,
  /** In place of the name of an agent that has sent none. */
  unnamed: 'an agent',
  disconnected: 'WorkFort desktop app is not running.',
  start: 'Start it, then open this window again.',
  unshareable: 'This page can’t be shared.',
  open: 'Open a website, then try again.',
  failed: 'This tab couldn’t be shared.',
  others: (count: number) => (count > 1 ? `Other shared tabs (${count})` : 'Other shared tabs'),
  stopOthers: 'Stop all',
  otherWaiting: 'Waiting for an agent',
  /** `unnamed`, at the beginning of a line. */
  otherUnnamed: 'An agent',
  stopOther: 'Stop',
};

/** What stands in the popup about the tab in front. */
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

function show(root: Document, id: string, shown: boolean): HTMLElement {
  const element = root.getElementById(id)!;
  element.toggleAttribute('hidden', !shown);
  return element;
}

export function render(root: Document, view: View, tabOrigin: string): void {
  const { mark, status, detail, button, disabled = false, access = false } = contentOf(view, tabOrigin);
  show(root, 'dot', mark === 'waiting' || mark === 'working').classList.toggle('working', mark === 'working');
  show(root, 'warning', mark === 'warning');
  root.getElementById('status')!.textContent = status;
  show(root, 'detail', detail !== '').textContent = detail;
  show(root, 'access', access).textContent = TEXT.access;
  show(root, 'files', button === 'stop').textContent = TEXT.files;
  const control = show(root, 'button', button !== undefined);
  control.textContent = button ? TEXT[button] : '';
  control.setAttribute('variant', button === 'share' ? 'filled' : 'outline');
  control.setAttribute('color', button === 'stop' ? 'error' : 'default');
  control.toggleAttribute('disabled', disabled);
  renderOthers(root, view.others);
}

// The other shared tabs

function renderOthers(root: Document, others: Tab[]): void {
  show(root, 'others', others.length > 0);
  root.getElementById('others-title')!.textContent = TEXT.others(others.length);
  show(root, 'stop-others', others.length > 1).textContent = TEXT.stopOthers;
  const list = root.getElementById('tabs')!;
  // Rows stay the same elements, so that the focus and the scroll position do too.
  const rows = new Map([...list.children].map((row) => [(row as HTMLElement).dataset.tab, row as HTMLElement]));
  others.forEach((tab, i) => {
    const key = String(tab.tabId);
    const row = rows.get(key) ?? newRow(root, key);
    rows.delete(key);
    const agent = tab.working ? tab.agent || TEXT.otherUnnamed : TEXT.otherWaiting;
    row.querySelector('.dot')!.classList.toggle('working', tab.working);
    row.querySelector('.title')!.textContent = tab.title || website(tab.origin);
    // The agent first: a long website is cut off.
    row.querySelector('.by')!.textContent = [agent, website(tab.origin)].filter(Boolean).join(', ');
    if (list.children[i] !== row) list.insertBefore(row, list.children[i] ?? null);
  });
  for (const row of rows.values()) row.remove();
  fit(root);
}

function newRow(root: Document, tab: string): HTMLElement {
  const row = (root.getElementById('row') as HTMLTemplateElement).content.firstElementChild!.cloneNode(true) as HTMLElement;
  row.dataset.tab = tab;
  const title = row.querySelector('.title')!;
  title.id = `title-${tab}`;
  const stop = row.querySelector('void-button')!;
  stop.textContent = TEXT.stopOther;
  stop.setAttribute('aria-describedby', title.id);
  return row;
}

/** Chrome's limit for the height of a popup. */
const MAX_HEIGHT = 600;
/** As in popup.css. */
const ROW_HEIGHT = 66;

/** With more rows than fit, the last one is cut off, so that the user sees that the list goes on. */
function fit(root: Document): void {
  const list = root.getElementById('tabs')!;
  const room = (MAX_HEIGHT - list.getBoundingClientRect().top) / ROW_HEIGHT;
  const rows = Math.min(4, Math.max(1, Math.floor(room - 0.7))) + 0.7;
  list.style.setProperty('--rows', String(rows));
}

export async function main(): Promise<void> {
  // The tab that the user looks at when the popup opens, and no other later.
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const origin = tab?.id === undefined ? '' : originOf(tab.url);
  const tabId = tab?.id ?? chrome.tabs.TAB_ID_NONE;
  const worker = chrome.runtime.connect({ name: 'popup' });
  let view: View = { status: 'connecting', others: [] };
  worker.onMessage.addListener((v: View) => {
    view = v;
    render(document, view, origin);
  });
  const ask = (m: PopupRequest) => worker.postMessage(m);
  const onClick = (id: string, then: (e: Event) => void) => document.getElementById(id)!.addEventListener('click', then);
  onClick('access', () => {
    if (view.status === 'shared' && view.access) ask({ access: tabId });
  });
  onClick('files', () => {
    if (view.status === 'shared') ask({ files: tabId });
  });
  onClick('button', () => {
    if (view.status === 'shared') ask({ stop: tabId });
    else if (origin && (view.status === 'idle' || view.status === 'failed')) ask({ share: tabId });
  });
  onClick('stop-others', () => ask({ stopOthers: true }));
  onClick('tabs', (e) => {
    const target = e.target as Element;
    const row = target.closest<HTMLElement>('[data-tab]');
    if (!row) return;
    const other = Number(row.dataset.tab);
    ask(target.closest('void-button') ? { stop: other } : { goTo: other });
  });
  ask({ tab: tabId });
  render(document, view, origin);
  // The text above the list can take another line in the right font.
  void document.fonts?.ready.then(() => fit(document));
}

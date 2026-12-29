// SPDX-License-Identifier: Apache-2.0
// Synthetic micro-UI served as a Module Federation remote entry, for testing the
// shell's own behaviour (loading, mounting, deep links, drafts) without any real
// service. It is served at `/forts/<fort>/api/chat/ui/remoteEntry.js` because the
// shell delivers channel deep links only to the service at `/chat`. It reads its
// initial target from the mount `route`, follows `workfort:open-channel`,
// highlights the addressed message, and owns a scrollable message list plus
// composer inputs (a light-DOM <textarea> and an <input> in an open shadow root).
// Every mount, unmount and shell event is recorded on `window.__syntheticRemote`
// for the specs.

const S = (window.__syntheticRemote ??= {
  mounts: 0,
  unmounts: 0,
  routes: [],
  openChannel: [],
  deepLink: [],
  highlights: [],
  activeChannel: null,
  container: null,
});

export const manifest = { name: 'chat', label: 'Chat', route: '/chat', display: 'nav' };

if (!customElements.get('mock-shadow-composer')) {
  customElements.define(
    'mock-shadow-composer',
    class extends HTMLElement {
      constructor() {
        super();
        const root = this.attachShadow({ mode: 'open' });
        root.innerHTML = '<input class="shadow-input" type="text" style="width:300px">';
      }
    },
  );
}

const MESSAGES = 150;
let teardown = null;

function mount(el, props) {
  S.mounts += 1;
  S.routes.push(props.route);
  S.container = el;

  const root = document.createElement('div');
  root.className = 'synthetic-remote';
  root.innerHTML = `
    <nav class="synthetic-remote__channels">
      ${['A', 'B', 'C'].map((c) => `<button type="button" data-channel="${c}">#${c}</button>`).join('')}
    </nav>
    <div class="synthetic-remote__messages" style="height:240px;overflow:auto"></div>
    <textarea class="synthetic-remote__composer" rows="3" cols="60"></textarea>
    <mock-shadow-composer></mock-shadow-composer>`;
  el.appendChild(root);
  const list = root.querySelector('.synthetic-remote__messages');

  const openChannel = (channel, seq) => {
    S.activeChannel = channel;
    root.dataset.channel = channel;
    list.innerHTML = Array.from(
      { length: MESSAGES },
      (_, i) => `<div class="msg" id="msg-${i + 1}" style="height:24px">#${channel} message ${i + 1}</div>`,
    ).join('');
    const target = seq ? list.querySelector(`#msg-${seq}`) : null;
    if (target) {
      target.classList.add('highlighted');
      S.highlights.push({ channel, seq: String(seq) });
      list.scrollTop = target.offsetTop - list.offsetTop - 100;
    } else {
      list.scrollTop = list.scrollHeight;
    }
  };

  const onOpenChannel = (ev) => {
    S.openChannel.push(ev.detail);
    openChannel(ev.detail.channel, ev.detail.seq ?? ev.detail.messageId);
  };
  const onDeepLink = (ev) => {
    S.deepLink.push(ev.detail);
  };
  const onClick = (ev) => {
    const btn = ev.target.closest('button[data-channel]');
    if (btn) openChannel(btn.dataset.channel, null);
  };
  window.addEventListener('workfort:open-channel', onOpenChannel);
  window.addEventListener('workfort:deep-link', onDeepLink);
  root.addEventListener('click', onClick);

  const initial = new URL(props.route ?? '/', window.location.origin).searchParams;
  openChannel(initial.get('channel') ?? 'general', initial.get('seq') ?? initial.get('message_id'));

  teardown = () => {
    window.removeEventListener('workfort:open-channel', onOpenChannel);
    window.removeEventListener('workfort:deep-link', onDeepLink);
    root.removeEventListener('click', onClick);
    root.remove();
  };
}

function unmount() {
  S.unmounts += 1;
  teardown?.();
  teardown = null;
}

// A channel sidebar, only for specs that set `window.__syntheticRemoteSidebar` (the
// others keep the shell's no-sidebar layout).
function mountSidebar(el) {
  const nav = document.createElement('nav');
  nav.className = 'synthetic-remote-sidebar';
  nav.innerHTML = ['general', 'A', 'B']
    .map((c) => `<div class="mock-sidebar-channel" style="padding:12px">#${c}</div>`)
    .join('');
  el.append(nav);
}

function unmountSidebar(el) {
  el.querySelector('.synthetic-remote-sidebar')?.remove();
}

const exposed = globalThis.__syntheticRemoteSidebar
  ? { mount, unmount, mountSidebar, unmountSidebar, manifest }
  : { mount, unmount, manifest };

export async function init() {}

export async function get(expose) {
  if (expose !== './index' && expose !== 'index') throw new Error(`synthetic remote: no expose ${expose}`);
  return () => exposed;
}

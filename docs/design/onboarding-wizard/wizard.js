// Mock-up behaviour only: screen switching and fake interactions. No network requests.
import '@voidable/theme';
import '@voidable/theme/themes/void.css';
import '@voidable/ui';

const params = new URLSearchParams(location.search);
const scheme = params.get('scheme') === 'light' ? 'light' : 'dark';
document.documentElement.dataset.theme = scheme;

const deck = document.getElementById('deck');
const back = document.getElementById('back');
const status = document.getElementById('status');
const names = [...deck.querySelectorAll('void-deck-item')].map((i) => i.getAttribute('name'));
const history = [];

// Where Back goes when a screen was opened directly with ?screen=.
const parent = {
  provider: 'welcome', 'connect-key': 'provider', 'connect-download': 'provider',
  'connect-claude': 'provider', 'connect-local': 'provider', 'connect-local-found': 'connect-local',
  starting: 'provider', ready: 'provider', 'fix-network': 'provider', proxy: 'provider',
};
// Screens with no status line: nothing may look like it is running before the user starts, and `starting` says it itself.
const noStatus = ['welcome', 'starting', 'proxy'];
// Screens whose status line carries the quiet Proxy settings button (`starting` has its own below Details).
const proxyBtn = ['provider', 'connect-key', 'connect-download', 'connect-claude', 'connect-local', 'connect-local-found'];
const proxyBtnEl = document.getElementById('proxy-btn');
const noBack = ['welcome', 'starting', 'ready'];
const statusText = {
  ready: ['success', 'Setup finished', false],
  'fix-network': ['error', 'Setup paused: no connection', false],
};

function show(name, { push = true, direction = 'auto' } = {}) {
  if (!names.includes(name)) return;
  if (push && deck.value && deck.value !== name) history.push(deck.value);
  deck.direction = direction;
  deck.value = name;
  back.hidden = noBack.includes(name);
  status.parentElement.hidden = noStatus.includes(name);
  proxyBtnEl.hidden = !proxyBtn.includes(name);
  const [color, text, pulse] = statusText[name] || ['info', 'Setting up in the background', true];
  status.setAttribute('color', color);
  status.toggleAttribute('pulse', pulse);
  status.textContent = text;
}

document.addEventListener('click', (e) => {
  const noop = e.target.closest('[data-noop]');
  if (noop) { e.preventDefault(); return; } // does nothing in the mock-up
  const go = e.target.closest('[data-go]');
  if (!go || go.tagName === 'FORM') return;
  e.preventDefault();
  if (go.type === 'submit') return;
  if (go.dataset.provider) {
    document.getElementById('key-provider').textContent = go.dataset.provider;
    document.getElementById('key-input').setAttribute('placeholder', go.dataset.placeholder || 'sk-…');
  }
  if (go.dataset.dlName) {
    setDownload(go.dataset.dlName, go.dataset.dlSource);
  }
  if (go.hasAttribute('data-restart')) history.length = 0;
  show(go.dataset.go, { direction: go.hasAttribute('data-open-proxy') ? 'forward' : 'auto' });
});
document.addEventListener('keydown', (e) => {
  const row = e.target.closest?.('void-row[role=button]');
  if (row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); row.click(); }
});
// Enter in a field submits the form and moves on.
document.addEventListener('submit', (e) => {
  e.preventDefault();
  if (e.target.hasAttribute('data-save')) { leave(); return; } // Save returns to where the person came from
  show(e.target.dataset.go, { direction: e.target.dataset.direction || 'auto' });
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !e.target.matches?.('void-input, input')) return;
  const form = e.target.closest('form');
  if (form) { e.preventDefault(); form.requestSubmit(); }
});
function leave() {
  const to = history.pop() || parent[deck.value] || 'welcome';
  show(to, { push: false, direction: 'backward' });
}
back.addEventListener('click', leave);

function setDownload(name, source) {
  document.getElementById('dl-name').textContent = name;
  document.getElementById('dl-name2').textContent = name;
  document.getElementById('dl-source').textContent = source;
}
let first = params.get('screen');
// `connect-copilot` is the download screen with GitHub as the source.
if (first === 'connect-copilot') { setDownload('GitHub Copilot', 'GitHub'); first = 'connect-download'; }
show(names.includes(first) ? first : 'welcome', { push: false });

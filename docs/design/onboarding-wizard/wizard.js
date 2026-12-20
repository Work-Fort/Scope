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
  starting: 'provider', ready: 'provider', 'fix-network': 'provider',
};
const statusText = {
  starting: ['info', 'Setting up in the background', true],
  ready: ['success', 'Setup finished', false],
  'fix-network': ['error', 'Setup paused: no connection', false],
};

function show(name, { push = true } = {}) {
  if (!names.includes(name)) return;
  if (push && deck.value && deck.value !== name) history.push(deck.value);
  deck.value = name;
  back.hidden = name === 'welcome';
  const [color, text, pulse] = statusText[name] || ['info', 'Setting up in the background', true];
  status.setAttribute('color', color);
  status.toggleAttribute('pulse', pulse);
  status.textContent = text;
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-fill]');
  if (el) {
    const input = el.closest('form').querySelector('void-input[name=address]');
    input.value = el.dataset.fill;
    el.closest('void-rows').querySelectorAll('void-row').forEach((r) => r.removeAttribute('data-selected'));
    el.setAttribute('data-selected', '');
    return;
  }
  const go = e.target.closest('[data-go]');
  if (!go || go.tagName === 'FORM') return;
  e.preventDefault();
  if (go.type === 'submit') return;
  if (go.dataset.provider) document.getElementById('key-provider').textContent = go.dataset.provider;
  if (go.hasAttribute('data-restart')) history.length = 0;
  show(go.dataset.go);
});
document.addEventListener('keydown', (e) => {
  const row = e.target.closest?.('void-row[role=button]');
  if (row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); row.click(); }
});
// Enter in a field submits the form and moves on.
document.addEventListener('submit', (e) => { e.preventDefault(); show(e.target.dataset.go); });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || !e.target.matches?.('void-input, input')) return;
  const form = e.target.closest('form');
  if (form) { e.preventDefault(); form.requestSubmit(); }
});
back.addEventListener('click', () => {
  const to = history.pop() || parent[deck.value] || 'welcome';
  show(to, { push: false });
});

const first = params.get('screen');
show(names.includes(first) ? first : 'welcome', { push: false });

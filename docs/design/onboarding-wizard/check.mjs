// Automated click-through of the mock-up in Chromium. Fails on a wrong behaviour or a console error.
// Run from the repo root: node docs/design/onboarding-wizard/check.mjs
import { require, serve } from './serve.mjs';

const { chromium } = require('@playwright/test');
const { srv, base } = await serve(5198);
const browser = await chromium.launch();
const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' })).newPage();
const errors = [];
const fails = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(e.message));
let n = 0;
const ok = (cond, msg) => { n++; if (!cond) fails.push(msg); };
const cur = () => page.evaluate(() => document.getElementById('deck').value);
const vis = (sel) => page.locator(sel).first().isVisible();
const open = async (q = '') => {
  await page.goto(`${base}${q}`);
  await page.waitForFunction(() => customElements.get('void-deck') && customElements.get('void-button'));
  await page.waitForTimeout(100);
};
const click = async (sel) => { await page.locator(sel).first().click(); await page.waitForTimeout(100); };

// 1 welcome: no status line; the team-fort link does nothing.
await open();
ok(await cur() === 'welcome', 'starts on welcome');
ok(!(await vis('footer.status')), '1: welcome shows no status line');
ok(!(await page.locator('#back').isVisible()), 'welcome has no Back');
await click('text=Connect to a team fort');
ok(await cur() === 'welcome', '4: team fort link must do nothing');
await click('text=Start Local WorkFort');
ok(await cur() === 'provider', 'Start goes to provider');
ok(await page.locator('#back').isVisible(), 'provider has Back');

// provider order, then OpenAI key.
const names = await page.locator('void-deck-item[name=provider] void-row-text > span:first-child').allTextContents();
ok(names.join('|') === 'OpenAI|Antigravity|Claude|GitHub Copilot|Local or compatible model', `provider order: ${names}`);
await click('void-deck-item[name=provider] void-row:has-text("OpenAI")');
ok(await cur() === 'connect-method', 'OpenAI opens the connect-method screen');
const methodRows = await page.locator('void-deck-item[name=connect-method] void-row-text > span:first-child').allTextContents();
ok(methodRows.join('|') === 'Subscription|API key', `method rows: ${methodRows}`);
ok(await page.getByText('Sign in with your ChatGPT account').isVisible() && await page.getByText('Paste a key from OpenAI').isVisible(), 'OpenAI method subtitles');
await click('#method-key');
ok(await cur() === 'connect-key', 'OpenAI API key opens the key screen');
ok((await page.locator('#key-provider').textContent()) === 'OpenAI', 'key screen says OpenAI');
ok((await page.locator('#key-input').getAttribute('placeholder')) === 'sk-…', 'OpenAI placeholder sk-…');
ok(await page.getByText('It’s stored on this computer.').isVisible(), '7: key text');
await page.locator('#key-input').click();
await page.keyboard.type('sk-fake-1234');
await page.keyboard.press('Enter');
await page.waitForTimeout(150);
ok(await cur() === 'ready', 'Enter submits the key screen');
ok(!(await page.locator('#back').isVisible()), '5: ready has no Back');

// 8 Claude: connect-method, API key with the Anthropic placeholder, subscription opens connect-claude.
await open('?screen=provider');
await click('void-deck-item[name=provider] void-row:has-text("Claude")');
ok(await cur() === 'connect-method', 'Claude opens the connect-method screen');
ok(await page.getByText('Sign in with your Claude account').isVisible(), 'Claude subscription subtitle');
ok(await page.getByText('Paste a key from Anthropic').isVisible(), 'Claude API key subtitle');
await click('#method-key');
ok((await page.locator('#key-provider').textContent()) === 'Claude', 'key screen says Claude');
ok((await page.locator('#key-input').getAttribute('placeholder')) === 'sk-ant-…', '8: Claude placeholder sk-ant-…');
await click('#back');
ok(await cur() === 'connect-method', 'Back from the key screen returns to connect-method');
await click('#method-sub');
ok(await cur() === 'connect-claude', 'Claude subscription opens connect-claude');
await click('#back');
await click('#back');
ok(await cur() === 'provider', 'Back from connect-method returns to provider');
await click('#back');
ok(await cur() === 'welcome', 'Back returns to welcome');

// OpenAI subscription downloads Codex from OpenAI; Antigravity API key.
await open('?screen=provider');
await click('void-deck-item[name=provider] void-row:has-text("OpenAI")');
await click('#method-sub');
ok(await cur() === 'connect-download' && await page.getByText('downloads Codex from the official OpenAI release site').isVisible(), 'OpenAI subscription downloads Codex');
ok((await page.locator('#dl-name').textContent()) === 'OpenAI', 'OpenAI subscription title');
await click('#back');
await click('#back');
await click('void-deck-item[name=provider] void-row:has-text("Antigravity")');
ok(await page.getByText('Sign in with your Google account').isVisible() && await page.getByText('Paste a key from Google').isVisible(), 'Antigravity method subtitles');
await click('#method-key');
ok((await page.locator('#key-provider').textContent()) === 'Antigravity', 'key screen says Antigravity');
await open('?screen=connect-method-claude');
ok(await cur() === 'connect-method' && await page.getByText('Sign in with your Claude account').isVisible(), 'connect-method-claude opens directly');
await click('#back');
ok(await cur() === 'provider', 'Back from a directly opened connect-method goes to provider');

// 3 Copilot: download screen with GitHub, no key field.
await open('?screen=provider');
await click('void-row:has-text("GitHub Copilot")');
ok(await cur() === 'connect-download', '3: Copilot opens the download screen');
ok(await page.getByText('official GitHub release site').isVisible(), '3: Copilot source is GitHub');
ok(await page.getByRole('button', { name: /Download & Sign In/ }).first().isVisible(), '3: Download & Sign In button');
ok(!(await page.locator('void-deck-item[name=connect-download] void-input').count()), '3: no key field on Copilot');
await click('#back');
ok(await cur() === 'provider', '3: Copilot skips connect-method');
await click('void-deck-item[name=provider] void-row:has-text("Antigravity")');
await click('#method-sub');
ok(await page.getByText('official Google release site').isVisible(), 'Antigravity source is Google');
await open('?screen=connect-copilot');
ok(await cur() === 'connect-download' && (await page.locator('#dl-name').textContent()) === 'GitHub Copilot', 'connect-copilot opens directly');

// 2 local scan -> found; rows go straight on; no form, no Next.
await open('?screen=connect-local');
ok(!(await page.getByText('Found 2 servers').isVisible()), 'no scan result before the click');
await click('text=Scan for local servers');
ok(await cur() === 'connect-local-found', 'scan opens found screen');
ok(await page.locator('void-deck-item[name=connect-local-found] void-input').count() === 0, '2: found screen has no form');
ok(await page.locator('void-deck-item[name=connect-local-found] [type=submit]').count() === 0, '2: found screen has no Next');
ok(await page.getByText('localhost:11434').isVisible() && await page.getByText('localhost:8080').isVisible(), '2: Ollama and llama.cpp shown');
await click('text=Enter an address instead');
ok(await cur() === 'connect-local', '2: Enter an address instead goes back');
await click('text=Scan for local servers');
await click('void-row:has-text("llama.cpp")');
ok(await cur() === 'ready', '2: clicking a found server goes to the next screen');

// 5 starting: no status line, no Back.
await open('?screen=starting');
ok(!(await vis('footer.status')), '5: starting shows no status line');
ok(!(await page.locator('#back').isVisible()), '5: starting has no Back');

// 6 Try again slides forward.
await open('?screen=fix-network');
await page.evaluate(() => {
  const d = document.getElementById('deck');
  window.__dirs = [];
  new MutationObserver(() => window.__dirs.push(d.getAttribute('direction'))).observe(d, { attributes: true, attributeFilter: ['direction'] });
});
await click('text=Try again');
const dirs = await page.evaluate(() => window.__dirs);
ok(await cur() === 'starting', 'Try again goes to starting');
ok(dirs.includes('forward'), `6: deck direction set to forward (saw ${JSON.stringify(dirs)})`);
await page.waitForTimeout(100);
await open('?screen=fix-network');
ok(await page.locator('void-deck-item[name=fix-network] void-field-helper', { hasText: 'Agents can read this password' }).count() === 1 && await page.locator('void-deck-item[name=proxy] void-field-helper', { hasText: 'Agents can read this password' }).count() === 1, 'password sentence on fix-network and proxy');

// Proxy settings button: only on provider, connect screens and starting.

const proxyVisible = () => page.evaluate(() => {
  const d = document.getElementById('deck');
  const item = d.querySelector(`void-deck-item[name="${d.value}"]`);
  const vis = (el) => el && el.getClientRects().length > 0 && !el.closest('[hidden]');
  return vis(document.getElementById('proxy-btn')) || [...item.querySelectorAll('void-button')].some((b) => b.textContent.trim() === 'Proxy settings' && vis(b));
});
for (const s of ['provider', 'connect-method', 'connect-key', 'connect-download', 'connect-copilot', 'connect-claude', 'connect-local', 'connect-local-found', 'starting']) {
  await open(`?screen=${s}`);
  ok(await proxyVisible(), `proxy button on ${s}`);
}
for (const s of ['welcome', 'ready', 'fix-network', 'proxy']) {
  await open(`?screen=${s}`);
  ok(!(await proxyVisible()), `no proxy button on ${s}`);
}
// Narrow: no wrap or overlap.
await page.setViewportSize({ width: 390, height: 844 });
for (const s of ['provider', 'connect-key', 'connect-local-found', 'starting']) {
  await open(`?screen=${s}`);
  const r = await page.evaluate(() => {
    const b = document.getElementById('proxy-btn'); const st = document.getElementById('status');
    const box = (e) => e.getBoundingClientRect();
    const fit = (e) => box(e).left >= 0 && box(e).right <= innerWidth;
    const sb = [...document.querySelectorAll('void-deck-item void-button')].find((x) => x.textContent.trim() === 'Proxy settings' && x.getClientRects().length);
    const el = b.getClientRects().length ? b : sb;
    const oneLine = box(el).height < 44;
    const noOverlap = !b.getClientRects().length || box(b).left >= box(st).right - 1;
    return { fit: fit(el), oneLine, noOverlap };
  });
  ok(r.fit && r.oneLine && r.noOverlap, `narrow ${s}: proxy button fits (${JSON.stringify(r)})`);
}
await page.setViewportSize({ width: 1280, height: 800 });

// Keyboard: reach the button by Tab on provider.
await open('?screen=provider');
let reached = false;
for (let i = 0; i < 14 && !reached; i++) { await page.keyboard.press('Tab'); reached = await page.evaluate(() => document.activeElement?.id === 'proxy-btn'); }
ok(reached, 'proxy button reachable by keyboard');
await page.keyboard.press('Enter');
await page.waitForTimeout(150);
ok(await cur() === 'proxy', 'keyboard Enter on the button opens proxy');

// Save and Back return to the origin; typed text is kept.
const proxyTrip = async (screen, how) => {
  await open(`?screen=${screen}`);
  if (screen === 'connect-key') { await page.locator('#key-input').click(); await page.keyboard.type('sk-keep-me'); }
  const btn = screen === 'starting' ? page.locator('void-deck-item[name=starting] void-button:has-text("Proxy settings")') : page.locator('#proxy-btn');
  await btn.click(); await page.waitForTimeout(150);
  ok(await cur() === 'proxy', `${screen}: opens proxy`);
  await page.locator('void-deck-item[name=proxy] void-input[name=proxy] input').fill('http://proxy.example:3128').catch(async () => {
    await page.locator('void-deck-item[name=proxy] void-input[name=proxy]').click(); await page.keyboard.type('http://proxy.example:3128');
  });
  ok(await page.locator('#back').isVisible(), `${screen}: proxy has Back`);
  if (how === 'save') await page.locator('void-deck-item[name=proxy] [type=submit]').click(); else await page.locator('#back').click();
  await page.waitForTimeout(150);
  ok(await cur() === screen, `${screen}: ${how} returns to ${screen}`);
  if (screen === 'connect-key') ok(await page.evaluate(() => document.getElementById('key-input').value) === 'sk-keep-me', 'typed key kept');
  // Typed proxy address is kept too.
  await btn.click(); await page.waitForTimeout(150);
  ok(await page.evaluate(() => document.querySelector('void-deck-item[name=proxy] void-input[name=proxy]').value) === 'http://proxy.example:3128', `${screen}: proxy text kept after ${how}`);
};
for (const s of ['provider', 'connect-key', 'starting']) for (const how of ['save', 'back']) await proxyTrip(s, how);
// Direction when leaving proxy is backward.
await open('?screen=provider');
await click('#proxy-btn');
await page.evaluate(() => { window.__d = []; new MutationObserver(() => window.__d.push(document.getElementById('deck').getAttribute('direction'))).observe(document.getElementById('deck'), { attributes: true, attributeFilter: ['direction'] }); });
await click('#back');
ok((await page.evaluate(() => window.__d)).includes('backward'), 'leaving proxy slides back');

// No panel outline on ready after Enter on the key screen.
await open('?screen=connect-key');
await page.locator('#key-input').click();
await page.keyboard.type('sk-x');
await page.keyboard.press('Enter');
await page.waitForTimeout(400);
ok(await cur() === 'ready', 'Enter reaches ready');
const outline = await page.evaluate(() => { const i = document.querySelector('void-deck-item[name=ready]'); const s = getComputedStyle(i); return s.outlineStyle === 'none' || parseFloat(s.outlineWidth) === 0; });
ok(outline, 'no panel outline on ready after Enter');

await browser.close();
await srv.close();
if (errors.length) fails.push(`console errors:\n${errors.join('\n')}`);
if (fails.length) { console.error(`FAILED (${fails.length}):\n- ${fails.join('\n- ')}`); process.exit(1); }
console.log(`check ok: ${n} checks, no console errors`);

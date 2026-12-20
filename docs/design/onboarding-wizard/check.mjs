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
ok(names.join('|') === 'OpenAI|Antigravity|Anthropic|GitHub Copilot|Claude subscription|Local or compatible model', `provider order: ${names}`);
await click('void-row:has-text("OpenAI")');
ok(await cur() === 'connect-key', 'OpenAI opens the key screen');
ok((await page.locator('#key-input').getAttribute('placeholder')) === 'sk-…', 'OpenAI placeholder sk-…');
ok(await page.getByText('It’s stored on this computer.').isVisible(), '7: key text');
await page.locator('#key-input').click();
await page.keyboard.type('sk-fake-1234');
await page.keyboard.press('Enter');
await page.waitForTimeout(150);
ok(await cur() === 'ready', 'Enter submits the key screen');
ok(!(await page.locator('#back').isVisible()), '5: ready has no Back');

// 8 Anthropic placeholder.
await open('?screen=provider');
await click('void-row:has-text("Anthropic")');
ok((await page.locator('#key-input').getAttribute('placeholder')) === 'sk-ant-…', '8: Anthropic placeholder sk-ant-…');
await click('#back');
ok(await cur() === 'provider', 'Back returns to provider');
await click('#back');
ok(await cur() === 'welcome', 'Back returns to welcome');

// 3 Copilot: download screen with GitHub, no key field.
await open('?screen=provider');
await click('void-row:has-text("GitHub Copilot")');
ok(await cur() === 'connect-download', '3: Copilot opens the download screen');
ok(await page.getByText('official GitHub release site').isVisible(), '3: Copilot source is GitHub');
ok(await page.getByRole('button', { name: /Download & Sign In/ }).first().isVisible(), '3: Download & Sign In button');
ok(!(await page.locator('void-deck-item[name=connect-download] void-input').count()), '3: no key field on Copilot');
await click('#back');
await click('void-row:has-text("Antigravity")');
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
ok(await page.locator('void-field[helper*="Agents can read this password"]').count() === 1, 'fix-network password sentence');

await browser.close();
await srv.close();
if (errors.length) fails.push(`console errors:\n${errors.join('\n')}`);
if (fails.length) { console.error(`FAILED (${fails.length}):\n- ${fails.join('\n- ')}`); process.exit(1); }
console.log(`check ok: ${n} checks, no console errors`);

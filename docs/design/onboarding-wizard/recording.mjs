// Records screenshots/flow-dark.webm (1280x800, normal motion): welcome, provider, OpenAI, API key with fake text typed in,
// ready; then provider, Back, welcome. About a second on each screen.
// Run from the repo root: node docs/design/onboarding-wizard/recording.mjs
import fs from 'node:fs';
import path from 'node:path';
import { here, require, serve } from './serve.mjs';

const { chromium } = require('@playwright/test');
const out = path.join(here, 'screenshots');
const tmp = path.join(out, '.rec');
fs.rmSync(tmp, { recursive: true, force: true });
const { srv, base } = await serve(5197);
const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: 1280, height: 800 }, reducedMotion: 'no-preference',
  recordVideo: { dir: tmp, size: { width: 1280, height: 800 } },
});
const page = await ctx.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(e.message));
const pause = (ms = 1000) => page.waitForTimeout(ms);

// Keep the page dark and empty until the components load, so the video does not open on an unstyled white frame.
await page.addInitScript(() => {
  const style = document.createElement('style');
  style.textContent = 'html { background: #000 !important; } body { visibility: hidden !important; }';
  new MutationObserver((_, seen) => {
    if (!document.documentElement) return;
    seen.disconnect();
    document.documentElement.append(style);
  }).observe(document, { childList: true });
  Promise.all(['void-deck', 'void-button'].map((n) => customElements.whenDefined(n)))
    .then(() => requestAnimationFrame(() => requestAnimationFrame(() => style.remove())));
});
await page.goto(`${base}?scheme=dark`);
await page.waitForFunction(() => customElements.get('void-deck') && customElements.get('void-button'));
await pause();
await page.getByText('Start Local WorkFort').click();
await pause();
await page.locator('void-deck-item[name=provider] void-row:has-text("OpenAI")').click();
await pause(700);
await page.locator('#method-key').click();
await pause(700);
await page.locator('#key-input').click();
await page.keyboard.type('sk-proj-fake-example-key', { delay: 45 });
await pause(700);
await page.keyboard.press('Enter');
await pause();
// Open WorkFort returns to welcome; then provider, Back, welcome once.
await page.getByText('Open WorkFort').click();
await pause();
await page.getByText('Start Local WorkFort').click();
await pause();
await page.locator('#back').click();
await pause();

const video = page.video();
await ctx.close();
await browser.close();
await srv.close();
const dest = path.join(out, 'flow-dark.webm');
fs.copyFileSync(await video.path(), dest);
fs.rmSync(tmp, { recursive: true, force: true });
if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
console.log(`wrote ${dest} (${(fs.statSync(dest).size / 1e6).toFixed(2)} MB)`);

// Takes the screenshots with Playwright. Run from the repo root: node docs/design/onboarding-wizard/screenshots.mjs
import path from 'node:path';
import { here, require, serve } from './serve.mjs';

const { chromium } = require('@playwright/test');
const screens = ['welcome', 'provider', 'connect-method-openai', 'connect-method-antigravity', 'connect-method-claude',
  'connect-key', 'connect-download', 'connect-copilot', 'connect-claude',
  'connect-local', 'connect-local-found', 'starting', 'ready', 'fix-network', 'proxy'];
const narrow = ['welcome', 'provider', 'connect-key', 'proxy'];
const out = path.join(here, 'screenshots');
const { srv, base } = await serve();

const browser = await chromium.launch();
const errors = [];
async function shoot(name, scheme, size, suffix) {
  const ctx = await browser.newContext({ viewport: size, deviceScaleFactor: 1, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`${name}: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  await page.goto(`${base}?screen=${name}&scheme=${scheme}`);
  await page.waitForFunction(() => customElements.get('void-deck') && customElements.get('void-button'));
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(out, `${name}-${scheme}${suffix}.png`) });
  await ctx.close();
}
for (const scheme of ['dark', 'light']) {
  for (const s of screens) await shoot(s, scheme, { width: 1280, height: 800 }, '');
  for (const s of narrow) await shoot(s, scheme, { width: 390, height: 844 }, '-narrow');
}
await browser.close();
await srv.close();
if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
console.log('done');

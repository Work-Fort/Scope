// Serves the mock-up with Vite and takes the screenshots with Playwright.
// Run from the repo root: node docs/design/onboarding-wizard/screenshots.mjs
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const shell = path.join(repo, 'web/shell');
const require = createRequire(path.join(shell, 'package.json'));
const { createServer } = await import(require.resolve('vite'));
const { chromium } = require('@playwright/test');

const screens = ['welcome', 'provider', 'connect-key', 'connect-download', 'connect-claude', 'connect-local',
  'connect-local-found', 'starting', 'ready', 'fix-network'];
const narrow = ['welcome', 'provider', 'connect-key'];
const out = path.join(here, 'screenshots');

// The alias bypasses package "exports", so the entry points are resolved by hand.
const t = path.join(shell, 'node_modules/@voidable/theme');
const u = path.join(shell, 'node_modules/@voidable/ui');
const srv = await createServer({
  configFile: false, root: repo, logLevel: 'error',
  server: { port: 5199, strictPort: true, fs: { strict: false } },
  resolve: { alias: [
    { find: '@voidable/theme/themes/void.css', replacement: path.join(t, 'dist/themes/void.css') },
    { find: /^@voidable\/theme$/, replacement: path.join(t, 'dist/void.css') },
    { find: /^@voidable\/ui$/, replacement: path.join(u, 'dist/index.js') },
  ] },
});
await srv.listen();
const base = 'http://localhost:5199/docs/design/onboarding-wizard/index.html';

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

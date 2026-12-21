// SPDX-License-Identifier: Apache-2.0
// Screenshots of the mock-up. With the dev server running (`pnpm dev`):
//   node src/design/access/shots.mjs [name-filter]
import { mkdirSync } from 'node:fs';
import { chromium } from '@playwright/test';

const base = process.env.BASE ?? 'http://localhost:5173';
const out = new URL('../../../../../docs/design/permission-editor/', import.meta.url).pathname;
mkdirSync(out, { recursive: true });

const tab = (name) => (p) => p.getByRole('tab', { name }).click();
const press = (p, name) => p.getByRole('button', { name, exact: true }).click();
const tick = (p, name) => p.getByRole('checkbox', { name }).filter({ visible: true }).first().click();
/** Opens the picker for Jonas and adds two capabilities. */
const pick = async (p) => {
  await press(p, 'Add access for Jonas Reed');
  await p.locator('void-dialog').getByLabel('Where', { exact: true }).selectOption('#design');
  await tick(p, /Manage webhooks/);
  await tick(p, /Manage members/);
};
const edit = async (p) => {
  await pick(p);
  await press(p, 'Add 2 capabilities');
  await p.getByLabel('Where: release-bot').selectOption('#general');
};

const shots = [
  { name: '1-editor-a-table', q: 'screen=editor&option=a' },
  { name: '1-editor-b-matrix', q: 'screen=editor&option=b' },
  { name: '1-editor-c-person', q: 'screen=editor&option=c', act: async (p, w) => {
    if (w === 'mobile') await p.getByRole('treeitem', { name: /Jonas/ }).click();
  } },
  { name: '1-editor-c-person-list', q: 'screen=editor&option=c', only: 'mobile' },
  { name: '1-editor-b-matrix-people', q: 'screen=editor&option=b', only: 'desktop', act: (p) => p.getByRole('radio', { name: 'People' }).click() },
  { name: '2-settings-access', q: 'screen=access', fixed: true },
  { name: '3-capability-picker', q: 'screen=editor&option=a', fixed: true, act: pick },
  { name: '4-checker', q: 'screen=editor&option=a', act: async (p) => {
    await tab('Who can do this?')(p);
    await p.getByRole('combobox', { name: 'Capability' }).click();
    await p.getByRole('option', { name: /Archive channels/ }).click();
    await p.getByLabel('Where', { exact: true }).filter({ visible: true }).first().selectOption('#infrastructure');
  } },
  { name: '5-unsaved-changes', q: 'screen=editor&option=a', act: edit },
  { name: '6-diff-before-saving', q: 'screen=editor&option=a', fixed: true, act: async (p) => {
    await edit(p);
    await press(p, 'Review and save');
  } },
  { name: '7-history', q: 'screen=editor&option=a', act: tab('History') },
  { name: '8-rollback', q: 'screen=editor&option=a', fixed: true, act: async (p) => {
    await tab('History')(p);
    await p.getByText('Release announcements').click();
    await press(p, 'Roll back to this version');
  } },
  { name: '9-bundles', q: 'screen=bundles', act: (p) => tick(p, /Manage webhooks/) },
];
const sizes = { desktop: { width: 1280, height: 860 }, mobile: { width: 390, height: 844 } };

const browser = await chromium.launch();
const jobs = shots
  .filter((s) => s.name.startsWith(process.argv[2] ?? ''))
  .flatMap((s) => Object.keys(sizes).filter((w) => !s.only || s.only === w)
    .flatMap((w) => ['dark', 'light'].map((theme) => ({ s, w, theme }))));
let failed = 0;
async function worker() {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    const { s, w, theme } = job;
    const page = await browser.newPage({ viewport: sizes[w], hasTouch: w === 'mobile' });
    page.setDefaultTimeout(4000);
    const file = `${s.name}-${w}-${theme}.png`;
    page.on('pageerror', (e) => console.log(file, 'page error:', e.message));
    try {
      await page.goto(`${base}/design-access.html?bare&theme=${theme}&${s.q}`);
      await page.locator('void-page, void-dialog[open]').first().waitFor();
      await page.waitForTimeout(400);
      await s.act?.(page, w);
      await page.mouse.move(0, 0);
      const { over, wide } = await page.evaluate(() => {
        const el = document.querySelector('.mock-page');
        return { over: el.scrollHeight - el.clientHeight, wide: el.scrollWidth - el.clientWidth };
      });
      if (wide > 0) console.log(file, `scrolls sideways by ${wide}px`);
      if (!s.fixed && over > 0) await page.setViewportSize({ ...sizes[w], height: sizes[w].height + over });
      await page.waitForTimeout(350);
      await page.screenshot({ path: out + file });
    } catch (e) {
      failed++;
      console.log(file, 'FAILED:', e.message.split('\n').slice(0, 4).join(' | '));
      await page.screenshot({ path: `/tmp/fail-${file}` });
    }
    await page.close();
  }
}
await Promise.all([worker(), worker()]);
await browser.close();
process.exitCode = failed ? 1 : 0;

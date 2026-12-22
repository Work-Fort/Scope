// SPDX-License-Identifier: Apache-2.0
// Screenshots of the mock-up. With the dev server running (`pnpm dev`):
//   node src/design/access/shots.mjs [name-pattern]
import { mkdirSync } from 'node:fs';
import { chromium } from '@playwright/test';

const base = process.env.BASE ?? 'http://localhost:5173';
const out = new URL('../../../../../docs/design/permission-editor/', import.meta.url).pathname;
mkdirSync(out, { recursive: true });

const tab = (name) => (p) => p.getByRole('tab', { name }).click();
const press = (p, name) => p.getByRole('button', { name, exact: true }).click();
const tick = (p, name) => p.getByRole('checkbox', { name }).filter({ visible: true }).first().click();
const type = (p, label, text) => p.getByLabel(label).filter({ visible: true }).first().pressSequentially(text);
/** The text field inside a combobox: its wrapper has the same label but can't take the focus. */
const where = async (p, name, text) => {
  await p.getByRole('combobox', { name }).filter({ visible: true }).pressSequentially(text);
  await p.keyboard.press('Enter');
};
/** A phone shows the list first. */
const open = async (p, w) => {
  if (w === 'mobile') await p.getByRole('treeitem', { name: /Jonas Reed/ }).click();
};
const find = (p) => type(p, /^Search 1,260/, 'jonas reed');
const enter = async (p, w) => {
  if (w === 'mobile') { await find(p); await open(p, w); }
};
const pick = async (p, w) => {
  await enter(p, w);
  await press(p, 'Add access');
  await where(p, 'Repository', 'payments-*');
  await where(p, 'Branch', 'release/*');
  await tick(p, /^Merge without checks/);
  await tick(p, /^Force-push/);
};
const edit = async (p, w) => {
  await pick(p, w);
  await press(p, 'Add 2 capabilities');
  await press(p, 'Remove Manage check secrets');
};
const checker = (capability) => async (p) => {
  await tab('Who can do this?')(p);
  if (capability) {
    await p.getByRole('combobox', { name: 'Capability' }).click();
    await p.getByRole('option', { name: capability }).click();
  }
  await where(p, 'Repository', 'payments-api');
  // Reading code has no branch, so that field is off.
  if (!capability) await where(p, 'Branch', 'main');
};
const rollback = async (p) => {
  await tab('History')(p);
  await p.getByRole('button', { name: 'Next page' }).filter({ visible: true }).first().click();
  await p.locator('.versions void-list-item').nth(2).click();
};

const editor = 'screen=editor';
const shots = [
  { name: '1-editor', q: editor, act: enter },
  { name: '1-editor-list', q: editor, only: 'mobile' },
  { name: '1-editor-search', q: editor, act: (p) => type(p, /^Search 1,260/, 'pay rev') },
  { name: '1-editor-inherited', q: editor, act: async (p, w) => {
    await enter(p, w);
    await type(p, 'Search what they can do', 'pull req');
    await p.waitForTimeout(500); // The sections open with an animation.
  } },
  { name: '2-settings-access', q: 'screen=access', fixed: true },
  { name: '3-add-who', q: editor, fixed: true, act: async (p, w) => {
    await enter(p, w);
    await press(p, 'Add access');
    await press(p, 'Choose someone other than Jonas Reed');
    await type(p, 'Who', 'mo');
  } },
  { name: '3-add-capabilities', q: editor, fixed: true, act: pick },
  { name: '3-add-privileged', q: editor, fixed: true, act: async (p, w) => {
    await enter(p, w);
    await press(p, 'Add access');
    await type(p, /^Search 40 capabilities/, 'admin');
    await tick(p, /^Manage agent keys/);
  } },
  { name: '3-add-bundle', q: editor, fixed: true, act: async (p, w) => {
    await enter(p, w);
    await press(p, 'Add access');
    await where(p, 'Branch', 'release/*');
    await p.getByRole('radio', { name: 'Bundle from Hive' }).click();
    await p.getByRole('radio', { name: /^Team lead/ }).click();
  } },
  { name: '3-change-where', q: editor, fixed: true, act: async (p, w) => {
    await enter(p, w);
    await press(p, 'Change where: Push to protected branches');
  } },
  { name: '4-checker', q: editor, act: checker(/^Read code/) },
  { name: '4-checker-source', q: editor, act: async (p) => {
    await checker()(p);
    await p.getByRole('treeitem', { name: /^Release manager bundle, from Hive/ }).click();
    await type(p, 'Search these results', 'release-');
  } },
  { name: '5-unsaved-changes', q: editor, act: edit },
  { name: '6-diff-before-saving', q: editor, fixed: true, act: async (p, w) => {
    await edit(p, w);
    await press(p, 'Review and save');
  } },
  { name: '7-history', q: editor, act: tab('History') },
  { name: '8-rollback', q: editor, fixed: true, act: async (p) => {
    await rollback(p);
    await press(p, 'Roll back to this version');
  } },
  { name: '9-bundles', q: 'screen=bundles', act: async (p) => {
    await type(p, /^Search 1,260/, 'support');
    await p.getByRole('button', { name: /^Give to/ }).filter({ visible: true }).first().click();
  } },
];
const sizes = { desktop: { width: 1280, height: 860 }, mobile: { width: 390, height: 844 } };

const browser = await chromium.launch();
const jobs = shots
  .filter((s) => new RegExp(process.argv[2] ?? '').test(s.name))
  .flatMap((s) => Object.keys(sizes).filter((w) => !s.only || s.only === w)
    // Phones in dark only.
    .flatMap((w) => (w === 'mobile' ? ['dark'] : ['dark', 'light']).map((theme) => ({ s, w, theme }))));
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
await Promise.all([worker(), worker(), worker(), worker(), worker()]);
await browser.close();
process.exitCode = failed ? 1 : 0;

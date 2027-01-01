// SPDX-License-Identifier: Apache-2.0
/**
 * The page with the fixed jobs of other machines, in the approval window of the
 * desktop app and of Android. Set `SCREENSHOT_DIR` to also save it in both themes.
 */
import { createHash } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { installHostMock } from './harness';

const NOW = Date.UTC(2026, 11, 25, 9, 0, 0);
const at = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const OFF = JSON.stringify({ key_id: 'k', algorithm: 'ecdsa-p256-sha256', statement: 'AQ==', signature: 'AQ==' });

interface FakeJob {
  item: string;
  fields: Record<string, string>;
}

const run = (id: string, minutes: number, over: object = {}, inputs: Record<string, string> = { service: 'web' }) => ({
  id, requester: 'agent-dev', started_at: at(minutes), finished_at: at(minutes - 1), result: 'completed', exit_code: 0,
  inputs: Object.entries(inputs).map(([name, value]) => ({ name, value })), ...over,
});

function job(item: string, machine_id: string, job_name: string, over: object = {}, runs: object[] = [], more: object = {}): FakeJob {
  const state = { machine_id, job_name, enabled: true, nonce: `nonce-${item}`, updated_at: at(600), description: '', ...over };
  return {
    item,
    fields: {
      machine_id, job_name,
      fixed_job_state: JSON.stringify(state),
      fixed_job_runs: JSON.stringify(runs.map((r) => ({ machine_id, job_name, ...r }))),
      ...more,
    },
  };
}

/** What the app does, as far as the page can tell. */
function installFake({ items, android }: { items: FakeJob[]; android: boolean }): void {
  const w = window as any;
  const jobs = { loaded: true, items, failed: null, sending: [] as string[], not_sent: {} };
  const s = (w.__sudo = {
    connected: true, view: { kind: 'jobs' } as any, requests: [], notices: [], broken: [],
    device: { key_id: 'ab'.repeat(32), algorithm: 'a', public_key: 'x' }, jobs,
  });
  w.__offs = [];
  w.__loads = 0;
  w.__sudoChanged = () =>
    android ? w.dispatchEvent(new Event('workfort:sudo-approvals')) : w.__host.emit('workfort://sudo-approvals', { open: 0, notices: 0 });
  const show = (kind: string) => {
    s.view = { kind };
    setTimeout(w.__sudoChanged);
  };
  const commands: Record<string, (args: any) => unknown> = {
    sudo_approval_state: () => structuredClone({ ...s, jobs: s.view.kind === 'jobs' ? jobs : null }),
    sudo_approval_show: () => show('list'),
    sudo_approval_show_jobs: () => show('jobs'),
    sudo_approval_load_jobs: () => void (w.__loads += 1),
    sudo_approval_job_off: ({ job }) => {
      w.__offs.push(job);
      jobs.sending = [job.item];
      setTimeout(w.__sudoChanged);
    },
  };
  if (!android) {
    Object.assign(w.__host.commands, commands);
    return;
  }
  w.WorkFortSudo = {
    call: (command: string, args: string) => JSON.stringify({ ok: commands[command](JSON.parse(args)) ?? null }),
  };
}

async function open(page: Page, items: FakeJob[], { android = false, scheme = 'dark' } = {}): Promise<void> {
  await page.clock.install({ time: NOW });
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
  if (!android) await page.addInitScript(installHostMock);
  await page.addInitScript(installFake, { items, android });
  await page.setViewportSize(android ? { width: 390, height: 740 } : { width: 680, height: 620 });
  await page.goto(`/sudo-approval.html?theme=${scheme}`);
}

/** Changes what the app has, as after another look at Flow. */
const change = (page: Page, items: FakeJob[], more: object = {}) =>
  page.evaluate(({ items, more }) => {
    const w = window as any;
    Object.assign(w.__sudo.jobs, { items, sending: [], ...more });
    w.__sudoChanged();
  }, { items, more });

const card = (page: Page, item: string) => page.locator(`[data-job=${item}]`);
const off = (page: Page, item: string) => card(page, item).locator('[data-off]');

for (const android of [false, true]) {
  test(`one tap sends Off, and the job stays on until its machine says otherwise (${android ? 'Android' : 'desktop'})`, async ({ page }) => {
    await open(page, [job('wi_1', 'srv-1', 'deploy')], { android });
    await expect(card(page, 'wi_1').locator('[data-state]')).toHaveText('On');
    await off(page, 'wi_1').click();
    expect(await page.evaluate(() => (window as any).__offs)).toEqual([
      { item: 'wi_1', machine_id: 'srv-1', job_name: 'deploy', nonce: 'nonce-wi_1' },
    ]);
    await expect(off(page, 'wi_1')).toHaveJSProperty('disabled', true);
    await expect(card(page, 'wi_1').locator('[data-waiting]')).toContainText('Signing');

    // It is in Flow; the machine hasn't seen it.
    await change(page, [job('wi_1', 'srv-1', 'deploy', {}, [], { fixed_job_off: OFF })]);
    await expect(card(page, 'wi_1').locator('[data-waiting]')).toContainText('until the machine confirms');
    await expect(card(page, 'wi_1').locator('[data-state]')).toHaveText('On');
    await expect(off(page, 'wi_1')).toHaveJSProperty('disabled', true);

    // Off, and nothing here switches it on.
    await change(page, [job('wi_1', 'srv-1', 'deploy', { enabled: false, nonce: 'n2', updated_at: at(0) })]);
    await expect(card(page, 'wi_1').locator('[data-state]')).toHaveText('Off');
    await expect(card(page, 'wi_1').locator('void-button')).toHaveCount(0);
    await expect(card(page, 'wi_1').locator('[data-on-help]')).toContainText('workfort-sudo-approver job-on deploy');
  });
}

test('an Off that did not count says why and can be sent again', async ({ page }) => {
  await open(page, [job('wi_1', 'srv-1', 'deploy')]);
  await change(page, [job('wi_1', 'srv-1', 'deploy')], { not_sent: { wi_1: 'You may not do this in Workflows.' } });
  await expect(card(page, 'wi_1').getByRole('alert')).toHaveText('Not switched off. You may not do this in Workflows.');
  const refused = { fixed_job_off: OFF, fixed_job_off_seen: sha256(OFF), fixed_job_off_refused: '<b>the device</b> is not on the list' };
  await change(page, [job('wi_1', 'srv-1', 'deploy', {}, [], refused)], { not_sent: {} });
  await expect(card(page, 'wi_1').locator('[data-refused]')).toContainText('<b>the device</b> is not on the list');
  await expect(off(page, 'wi_1')).toHaveJSProperty('disabled', false);
  await change(page, [job('wi_1', 'srv-1', 'deploy')], { failed: 'Workflows can’t be reached.' });
  await expect(page.locator('.sudo-body > [role=alert]')).toContainText('may be out of date');
});

test('runs show who, what and how they ended, as plain text', async ({ page }) => {
  const runs = [
    run('r1', 2, { result: undefined, exit_code: undefined, finished_at: undefined }, { service: '<img src=x>\u202eweb' }),
    run('r2', 60, { exit_code: 2 }),
    run('r3', 120, { result: 'timed_out', exit_code: undefined }),
    run('r4', 180),
  ];
  await open(page, [job('wi_1', 'srv-1', 'deploy', { description: '**Deploys** \u200bit' }, runs)]);
  const all = card(page, 'wi_1').locator('[data-run]');
  await expect(all).toHaveCount(3);
  await expect(all.nth(0)).toContainText('Running');
  await expect(all.nth(0)).toContainText('<img src=x>⟨U+202E⟩web');
  await expect(all.nth(1)).toContainText('Failed with exit code 2');
  await expect(all.nth(1)).toContainText('by agent-dev');
  await expect(all.nth(2)).toContainText('Stopped at its time limit');
  await expect(card(page, 'wi_1')).toContainText('**Deploys** ⟨U+200B⟩it');
  await expect(page.locator('.sudo-window img')).toHaveCount(0);
  await card(page, 'wi_1').locator('[data-all-runs]').click();
  await expect(all).toHaveCount(4);
  await expect(all.nth(3)).toContainText('Succeeded');
});

test('the page looks again by itself, more often while it waits', async ({ page }) => {
  await open(page, [job('wi_1', 'srv-1', 'deploy')]);
  await expect(off(page, 'wi_1')).toBeVisible();
  const loads = () => page.evaluate(() => (window as any).__loads);
  await expect.poll(loads).toBe(1);
  await page.clock.runFor(16_000);
  await expect.poll(loads).toBe(2);
  await change(page, [job('wi_1', 'srv-1', 'deploy', {}, [], { fixed_job_off: OFF })]);
  await expect(card(page, 'wi_1').locator('[data-waiting]')).toBeVisible();
  await page.clock.runFor(16_000);
  await expect.poll(loads).toBeGreaterThan(2);
  // The clock also runs by itself, so these are rates: 2 without waiting, 10 with it.
  const before = await loads();
  await page.clock.runFor(30_000);
  expect(await loads()).toBeGreaterThan(before + 7);
  // Not after leaving.
  await page.getByRole('button', { name: 'All Requests' }).click();
  await expect(page.locator('h1')).toHaveText('Sudo requests');
  const left = await loads();
  await page.clock.runFor(60_000);
  expect(await loads()).toBe(left);
  await page.locator('[data-show-jobs]').click();
  await expect(page.locator('h1')).toHaveText('Fixed jobs');
});

test('many jobs can be searched', async ({ page }) => {
  const items = Array.from({ length: 200 }, (_, i) => job(`wi_${i}`, `srv-${i % 40}`, `job-${i}`));
  await open(page, items);
  await expect(page.locator('[data-job]')).toHaveCount(200);
  await page.locator('void-input input').fill('srv-7 job-47');
  await expect(page.locator('[data-job]')).toHaveCount(1);
  await page.locator('void-input input').fill('nothing');
  await expect(page.locator('.sudo-empty')).toHaveText('No job matches.');
});

const dir = process.env.SCREENSHOT_DIR;
if (dir) {
  const digest = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const items = [
    job('wi_1', 'web-1', 'deploy-container', { description: 'Deploys a new version of a service from its image digest' }, [
      run('r1', 1, { result: undefined, exit_code: undefined }, { service: 'chat', digest }),
      run('r2', 95, { exit_code: 1 }, { service: 'web', digest }),
      run('r3', 1500, {}, { service: 'web', digest }),
      run('r4', 3000, {}, { service: 'web', digest }),
    ]),
    job('wi_2', 'web-1', 'renew-certificates', { description: 'Renews the certificates' }, [], { fixed_job_off: OFF }),
    job('wi_3', 'build-1', 'clean-cache', { enabled: false, description: 'Empties the build cache' }, [
      run('r5', 400, { result: 'timed_out', exit_code: undefined }, {}),
    ]),
    job('wi_4', 'build-1', 'restart-runner', {}, [], {
      fixed_job_off: OFF, fixed_job_off_seen: sha256(OFF), fixed_job_off_refused: 'the device is not on this machine\'s list',
    }),
  ];
  for (const android of [false, true]) {
    for (const scheme of ['dark', 'light']) {
      const where = android ? 'phone' : 'desktop';
      test(`screenshot jobs ${where} ${scheme}`, async ({ page }) => {
        await open(page, items, { android, scheme });
        await expect(page.locator('[data-job]')).toHaveCount(4);
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
        expect(wide).toBeLessThanOrEqual(0);
        await page.setViewportSize({ width: android ? 390 : 680, height: 1500 });
        await page.screenshot({ path: `${dir}/jobs-${where}-${scheme}.png` });
      });
    }
  }
}

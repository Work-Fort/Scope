// SPDX-License-Identifier: Apache-2.0
/**
 * Creating and importing a project in a real browser, with Flow, Hive and
 * Combine replaced by `FakeFort`. Set `PROJECT_SCREENSHOTS=<dir>` to also save a
 * screenshot of every page at desktop and phone width, dark and light.
 */
import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { MergePolicy, ProvisioningErrorCode, ProvisioningRunState, ProvisioningStepState, PublicationApprovalMode, PublicationPolicySchema, RepoVisibility } from '@workfort/proto';
import { create } from '@bufbuild/protobuf';
import { FakeFort, refuse, TOKEN } from '../src/projects/fake-fort.fixture';
import { FORT, ShellHarness } from './harness';

const SHOTS = process.env.PROJECT_SCREENSHOTS;
const WIZARD = `/forts/${FORT}/projects/new`;
const { SUCCEEDED, RUNNING, FAILED_RETRYABLE, WAITING_FOR_USER } = ProvisioningStepState;

class Fort extends ShellHarness {
  fake = new FakeFort();
  streams: WebSocketRoute[] = [];
  override serviceEntries(): unknown[] {
    const service = (name: string, label: string) => ({ name, label, route: `/${name}`, connected: true, ui: false, display: 'nav' });
    return [...super.serviceEntries(), service('flow', 'Flow'), service('hive', 'Hive'), service('combine', 'Combine')];
  }
  async open(path = WIZARD, fake = this.fake): Promise<void> {
    this.fake = fake;
    await this.install();
    await this.page.route((url) => url.pathname.startsWith(`/forts/${FORT}/api/`), async (route) => {
      const url = new URL(route.request().url());
      const a = this.fake.handle(route.request().method(), url.pathname.slice(`/forts/${FORT}/api`.length), url.searchParams, route.request().postDataJSON());
      return a ? route.fulfill({ status: a.status, json: a.body }) : route.fallback();
    });
    await this.page.routeWebSocket(/\/ws\/flow\/v1\/notifications\/subscribe$/, (ws) => { this.streams.push(ws); });
    await this.page.goto(path);
    await this.waitForShell();
  }
  push(frame: unknown): void {
    for (const s of this.streams) s.send(JSON.stringify(frame));
  }
}

const next = (page: Page, name = 'Continue') => page.getByRole('button', { name, exact: true }).click();
const field = (page: Page, name: string) => page.locator(`[data-field="${name}"] input`);
const option = (page: Page, group: string, value: string) => page.locator(`[data-options="${group}"] void-radio[value="${value}"]`);
const part = (page: Page, name: string) => page.locator(`[data-part="${name}"] > .project-part__head void-switch`);
const facts = (page: Page, name: string) => page.locator(`[data-facts="${name}"]`);
const start = (page: Page) => page.getByRole('button', { name: 'Set up the project' });

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  const size = page.viewportSize()!;
  for (const [label, width, height] of [['desktop', 1280, 900], ['phone', 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    // The page scrolls inside the shell: make the window as tall as its content.
    const tall = await page.locator('.project-wizard').evaluate((el) => el.scrollHeight);
    await page.setViewportSize({ width, height: Math.max(height, tall + 80) });
    for (const theme of ['dark', 'light'] as const) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.screenshot({ path: `${SHOTS}/${name}-${label}-${theme}.png`, animations: 'disabled' });
    }
  }
  await page.setViewportSize(size);
}
async function team(page: Page, name?: string): Promise<void> {
  if (name) await field(page, 'name').fill(name);
  await field(page, 'teamSearch').fill('platf');
  await option(page, 'team', 'team-0').click();
}

test('a new project: every choice in sight, then live progress to the links', async ({ page }) => {
  const fort = new Fort(page, 'web');
  await fort.open();
  await expect(page.locator('[data-options="mode"] void-radio')).toHaveCount(3);
  await expect(page.locator('[data-options="mode"] .project-option--on')).toHaveAttribute('value', 'new');
  await shot(page, '1-source');
  await next(page);

  await next(page);
  await expect(page.getByText('Enter a name.')).toBeVisible();
  await field(page, 'name').fill('Tide Map');
  await expect(field(page, 'slug')).toHaveValue('tide-map');
  // 1,200 teams, and only a handful in the page.
  await expect(page.locator('[data-options="team"] void-radio')).toHaveCount(6);
  await team(page);
  await shot(page, '2-team');
  await next(page);

  await expect(page.locator('[data-policy="publication"]')).toHaveCount(0);
  // A Lead merges only once it is made the Lead of the project.
  await expect(page.locator('[data-options="merge"] .project-option--on')).toHaveAttribute('value', 'human');
  await expect(option(page, 'merge', 'lead')).toHaveAttribute('disabled', '');
  await shot(page, '3-components');
  await part(page, 'leadsProject').click();
  await option(page, 'merge', 'lead').click();
  await next(page, 'Preview');

  await expect(facts(page, 'project')).toContainText('Everyone in the team: 4 people, 2 agents');
  await expect(page.locator('[data-notice="shared-team"]')).toContainText('2 other projects');
  await expect(facts(page, 'publication')).toContainText('Nothing. Publishing is off.');
  await expect(facts(page, 'merge')).toContainText('Lead merges approved green PRs');
  await expect(page.locator('[data-notice="rollback"]')).toContainText('never deleted');
  await expect(page.locator('[data-notice="rollback"]')).toContainText('New GitHub repositories');
  await shot(page, '4-preview');
  await start(page).click();

  await expect(page).toHaveURL(/\?run=run_/);
  const [plan] = fort.fake.sent('POST', '/flow/v1/project-plans');
  expect(plan.choices).toMatchObject({ team_id: 'team-0', slug: 'tide-map', repository: { audience: 'AUDIENCE_SCOPE_TEAM', merge_policy: 'MERGE_POLICY_LEAD_APPROVES' }, channel: { handle: 'tide-map' }, board: { template_id: 'tpl_b' } });
  expect(plan.choices.agents).toEqual([
    { agent_id: 'tide-map-lead', name: 'tide-map-lead', role_id: 'role-lead', is_project_lead: true },
    { agent_id: 'tide-map-dev', name: 'tide-map-dev', role_id: 'role-dev' },
  ]);

  const run = fort.fake.runs[0]!;
  await expect.poll(() => fort.streams.length).toBe(1);
  fort.push(fort.fake.set(run, { project: SUCCEEDED, repository: RUNNING }));
  await expect(page.locator('[data-step="repository"] void-progress')).toHaveAttribute('value', '40');
  await shot(page, '5-progress');
  fort.push(fort.fake.finish(run));
  await expect(page.locator('[data-run-state]')).toHaveText('Done');
  await expect(page.locator('[data-run-links] void-button')).toHaveCount(3);
  await expect(facts(page, 'policies')).toContainText('Human approves merge to trunk');
  await shot(page, '6-done');
  await page.getByRole('button', { name: 'Open the channel' }).click();
  await expect(page).toHaveURL(/\/chat\?channel=0b9c7a52/);
});

test('import: the token goes to Combine only, and publishing starts off', async ({ page }) => {
  const fort = new Fort(page, 'web');
  await fort.open();
  await option(page, 'mode', 'import').click();
  await field(page, 'sourceUrl').fill('https://ada:oops@github.com/ada/tide-map');
  await next(page);
  await expect(page.getByText('Remove the user name or token')).toBeVisible();
  await field(page, 'sourceUrl').fill('https://github.com/ada/tide-map');
  await option(page, 'sourcePrivate', 'private').click();
  await field(page, 'token').fill(TOKEN);
  await shot(page, 'import-1-source');
  await next(page);
  await expect(field(page, 'name')).toHaveValue('tide-map');
  await team(page);
  await next(page);

  await expect(page.locator('[data-options="publication"] .project-option--on')).toHaveAttribute('value', 'off');
  await option(page, 'merge', 'human').click();
  await next(page, 'Preview');
  await expect(facts(page, 'project')).toContainText('ada/tide-map, private, read as ada-gh');
  await expect(facts(page, 'publication')).toContainText('Publishing is off');
  await expect(facts(page, 'merge')).toContainText('Human approves merge to trunk');
  expect(fort.fake.sent('POST', '/combine/api/v1/forge-grants')).toHaveLength(0);

  // Opting in asks Combine for the right to write, and only then.
  await next(page, 'Back');
  await expect(option(page, 'publication', 'lead')).toHaveAttribute('disabled', '');
  await part(page, 'leadsProject').click();
  await option(page, 'publication', 'lead').click();
  await shot(page, 'import-3-components');
  await next(page, 'Preview');
  await expect(facts(page, 'publication')).toContainText('without asking you');
  await expect(facts(page, 'publication')).toContainText('ada-gh');
  await expect(facts(page, 'publication')).toContainText('Private');
  await start(page).click();
  await expect(page).toHaveURL(/\?run=/);

  const plan = fort.fake.sent('POST', '/flow/v1/project-plans').at(-1).choices.repository;
  expect(plan).toMatchObject({ import_ref: expect.stringMatching(/^imp_/), publication_approval_mode: 'PUBLICATION_APPROVAL_MODE_LEAD_REVIEWED', merge_policy: 'MERGE_POLICY_HUMAN_ONLY' });
  const withToken = fort.fake.calls.filter((c) => JSON.stringify(c).includes(TOKEN));
  expect(withToken.length).toBeGreaterThan(0);
  expect(withToken.every((c) => /^\/combine\/api\/v1\/(import-sources|forge-grants)$/.test(c.path))).toBe(true);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }) + document.documentElement.outerHTML + location.href)).not.toContain(TOKEN);
});

test('fork: verified repositories, upstream decides, and a public audience has to be accepted', async ({ page }) => {
  const fort = new Fort(page, 'web');
  await fort.open();
  await option(page, 'mode', 'fork').click();
  await field(page, 'upstreamUrl').fill('https://github.com/sea/tide-map');
  await field(page, 'forkUrl').fill('https://github.com/ada/tide-map');
  await field(page, 'token').fill(TOKEN);
  await shot(page, 'fork-1-source');
  await next(page);
  await team(page);
  await next(page);
  await expect(page.locator('[data-merge-upstream]')).toContainText('Upstream maintainers decide');
  await expect(page.locator('[data-options="merge"]')).toHaveCount(0);
  await expect(page.locator('[data-options="publication"] .project-option--on')).toHaveAttribute('value', 'ask');
  await shot(page, 'fork-3-components');
  await next(page, 'Preview');
  for (const text of ['ada-gh', 'ada/tide-map, public', 'sea/tide-map, main', 'Public: anyone', 'No internal links, logs or task details']) {
    await expect(facts(page, 'publication')).toContainText(text);
  }
  await expect(facts(page, 'merge')).toContainText('Upstream maintainers decide');
  await expect(start(page)).toHaveAttribute('disabled', '');
  await shot(page, 'fork-4-preview');
  await page.getByRole('checkbox', { name: /sea\/tide-map is public/ }).check();
  await start(page).click();
  await expect(page).toHaveURL(/\?run=/);
  expect(fort.fake.sent('POST', '/flow/v1/project-plans')[0].choices.repository).toMatchObject({
    public_url: 'https://github.com/sea/tide-map', merge_policy: 'MERGE_POLICY_UPSTREAM_ONLY', publication_approval_mode: 'PUBLICATION_APPROVAL_MODE_HUMAN_EACH_CHANGE',
    publication_target: { upstream_repo_id: '101', fork_repo_id: '202', fork_verified: true, upstream_base_ref: 'main' },
  });
});

test('fork of a private original: Combine reads the original, not the fork', async ({ page }) => {
  const fort = new Fort(page, 'web');
  fort.fake.visibility = { ...fort.fake.visibility, upstream: RepoVisibility.PRIVATE, fork: RepoVisibility.PRIVATE };
  await fort.open();
  await option(page, 'mode', 'fork').click();
  await field(page, 'upstreamUrl').fill('https://github.com/sea/tide-map');
  await field(page, 'forkUrl').fill('https://github.com/ada/tide-map');
  await field(page, 'token').fill(TOKEN);
  await next(page);
  await team(page);
  await next(page);
  await next(page, 'Preview');
  await expect(facts(page, 'project')).toContainText('sea/tide-map, private, read as ada-gh');
  await shot(page, 'fork-private-4-preview');
  expect(fort.fake.sent('POST', '/combine/api/v1/import-sources').map((b) => b.source_url)).toEqual(['https://github.com/sea/tide-map']);
  expect(fort.fake.sent('POST', '/flow/v1/project-plans')[0].choices.repository).toMatchObject({ import_ref: expect.stringMatching(/^imp_/) });
});

test('a Flow that drops the Lead of the project sets up an ordinary project, and blocks one that needs it', async ({ page }) => {
  const fort = new Fort(page, 'web');
  fort.fake.onPlan = (plan) => { for (const a of plan.choices!.agents) a.isProjectLead = false; };
  await fort.open();
  await next(page);
  await team(page, 'Tide Map');
  await next(page);
  await next(page, 'Preview');
  await expect(page.locator('[data-notice="blocked"]')).toHaveCount(0);
  await expect(start(page)).not.toHaveAttribute('disabled', '');
  await next(page, 'Back');
  await part(page, 'leadsProject').click();
  await option(page, 'merge', 'lead').click();
  await next(page, 'Preview');
  await expect(page.locator('[data-notice="blocked"]')).toContainText('Lead of a project');
  await expect(start(page)).toHaveAttribute('disabled', '');
  await next(page, 'Back');
  await part(page, 'leadsProject').click();
  await expect(page.locator('[data-options="merge"] .project-option--on')).toHaveAttribute('value', 'human');
  await next(page, 'Preview');
  await expect(start(page)).not.toHaveAttribute('disabled', '');
});

test('a blocked audience can’t be started and says why', async ({ page }) => {
  const fort = new Fort(page, 'web');
  fort.fake.onPlan = (plan) => {
    const channel = plan.components.find((c) => c.kind === 'channel');
    if (!channel) return;
    plan.canStart = false;
    channel.availability = 4;
    channel.blockedReasons = [{ $typeName: 'workfort.common.v1.BlockedReason', code: 'isolation_unsupported', message: 'Chat can’t limit this channel to the team.', field: 'channel.audience' }];
  };
  await fort.open();
  await next(page);
  await team(page, 'Tide Map');
  await next(page);
  await next(page, 'Preview');
  await expect(page.locator('[data-component="channel"]')).toContainText('Chat can’t limit this channel to the team.');
  await expect(page.locator('[data-component="channel"] void-state')).toHaveText('Blocked');
  await expect(start(page)).toHaveAttribute('disabled', '');
  await shot(page, 'blocked-4-preview');
  // Leaving the channel out makes it possible.
  await next(page, 'Back');
  await part(page, 'channel').click();
  await next(page, 'Preview');
  await expect(start(page)).not.toHaveAttribute('disabled', '');
});

test('another device finds the unfinished setup, retries a step and confirms another', async ({ page, context }) => {
  const fort = new Fort(page, 'web');
  await fort.open();
  await next(page);
  await team(page, 'Tide Map');
  await next(page);
  await next(page, 'Preview');
  await start(page).click();
  await expect(page).toHaveURL(/\?run=/);
  const run = fort.fake.runs[0]!;
  fort.fake.set(run, { project: SUCCEEDED, repository: FAILED_RETRYABLE }, ProvisioningRunState.PARTIAL);
  await page.close();

  const other = await context.newPage();
  const phone = new Fort(other, 'web');
  await phone.open(WIZARD, fort.fake);
  await expect(other.locator('[data-run-state]')).toHaveText('Partly done');
  await expect(other.locator('[data-step="repository"]')).toContainText('Combine didn’t answer in time.');
  await shot(other, 'resume-failed');
  await other.getByRole('button', { name: 'Try again: tide-map' }).click();
  await expect(other.locator('[data-step="repository"] void-state')).toHaveText('Working');

  run.waitingReason = 'Confirm who can see the repository.';
  await expect.poll(() => phone.streams.length).toBe(1);
  phone.push(phone.fake.set(run, { repository: WAITING_FOR_USER }, ProvisioningRunState.WAITING_FOR_USER));
  await other.getByRole('button', { name: 'Review and confirm' }).click();
  await expect(facts(other, 'confirmation')).toContainText('Everyone in the team: 5 people, 2 agents');
  await shot(other, 'resume-confirm');
  await other.getByRole('button', { name: 'Confirm and go on' }).click();
  await expect(other.locator('[data-step="repository"] void-state')).toHaveText('Working');

  await other.getByRole('button', { name: 'Cancel the setup' }).click();
  await other.locator('[data-cancel]').getByRole('button', { name: 'Cancel the setup' }).click();
  await expect(other.locator('[data-run-state]')).toHaveText('Cancelled');
  await expect(other.locator('[data-step="repository"] void-state')).toHaveText('Cancelled');
  await expect(other.locator('[data-retained]')).toContainText('A setup never removes this.');
  await shot(other, 'resume-cancelled');
});

test('standing consent can be taken back after the setup, and says when that is complete', async ({ page }) => {
  const fort = new Fort(page, 'web');
  fort.fake.merge = MergePolicy.UPSTREAM_ONLY;
  fort.fake.policy = create(PublicationPolicySchema, {
    approvalMode: PublicationApprovalMode.LEAD_REVIEWED, target: { provider: 'github', upstreamName: 'sea/tide-map', forkName: 'ada/tide-map' },
  });
  await fort.open();
  await next(page);
  await team(page, 'Tide Map');
  await next(page);
  await next(page, 'Preview');
  await start(page).click();
  await expect.poll(() => fort.streams.length).toBe(1);
  fort.push(fort.fake.finish(fort.fake.runs[0]!));
  await expect(facts(page, 'policies')).toContainText('A Lead may publish reviewed changes to ada/tide-map, for sea/tide-map.');
  await shot(page, 'publication-on');
  await page.getByRole('button', { name: 'Stop publishing' }).click();
  await expect(facts(page, 'policies')).toContainText('Combine hasn’t confirmed it yet');
  await expect(page.getByRole('button', { name: 'Stop publishing' })).toHaveCount(0);
  fort.fake.policy.revocationConfirmedAt = fort.fake.policy.consentRevokedAt;
  await page.clock.runFor(5000);
  await expect(facts(page, 'policies')).toContainText('Combine confirmed');
});

test('an expired plan has to be checked again, and an old Flow says so', async ({ page }) => {
  const fort = new Fort(page, 'web');
  await fort.open();
  await next(page);
  await team(page, 'Tide Map');
  await next(page);
  await next(page, 'Preview');
  fort.fake.override['POST /flow/v1/project-provisionings'] = () => refuse(409, ProvisioningErrorCode.PLAN_EXPIRED, 'The plan expired.');
  await start(page).click();
  await expect(page.locator('[data-notice="expired"]')).toBeVisible();
  await expect(start(page)).toHaveAttribute('disabled', '');
  delete fort.fake.override['POST /flow/v1/project-provisionings'];
  await next(page, 'Check again');
  await expect(page.locator('[data-notice="expired"]')).toHaveCount(0);
  await start(page).click();
  await expect(page).toHaveURL(/\?run=/);

  fort.fake.runs = [];
  fort.fake.override['GET /flow/v1/project-provisionings'] = () => ({ status: 404, body: { error: 'not found' } });
  await page.goto(WIZARD);
  await expect(page.locator('[data-notice="runs-error"]')).toContainText('Flow in this fort can’t set up projects yet');
});

test('the launcher opens it', async ({ page }) => {
  const fort = new Fort(page, 'web');
  await fort.open(`/forts/${FORT}/status`);
  await page.locator('.app-launcher__trigger').click();
  await page.locator('[data-action="new-project"]').click();
  await expect(page).toHaveURL(new RegExp(`${WIZARD}$`));
  await expect(page.getByRole('heading', { name: 'New project' })).toBeVisible();
});

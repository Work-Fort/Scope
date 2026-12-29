import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentRecordSchema,
  CreateBrowserCheckResponseSchema,
  CreateRouteRequestSchema,
  GetBrowserCheckResponseSchema,
  JobSchema,
  ListRoutesResponseSchema,
  SearchWorkItemsResponseSchema,
  SlashCommandAnswerSchema,
  SlashCommandCompletionsResponseSchema,
  SlashCommandManifestSchema,
  TeamDirectorySchema,
  UpdateRouteRequestSchema,
} from '@workfort/proto';
import pools from '../../../../testdata/proto/allot/v1/list_pools_response_estimated.json';
import answer from '../../../../testdata/proto/common/v1/slash_command_answer.json';
import summaryAnswer from '../../../../testdata/proto/common/v1/slash_command_answer_summary.json';
import emptyAnswer from '../../../../testdata/proto/common/v1/slash_command_answer_empty.json';
import completions from '../../../../testdata/proto/common/v1/slash_command_completions.json';
import manifest from '../../../../testdata/proto/common/v1/slash_command_manifest.json';
import fullManifest from '../../../../testdata/proto/common/v1/slash_command_manifest_all_fields.json';
import workItems from '../../../../testdata/proto/flow/v1/search_work_items_response_tags.json';
import teams from '../../../../testdata/proto/hive/v1/team_directory.json';
import checkMade from '../../../../testdata/proto/pylon/v1/create_browser_check_response.json';
import routeRequest from '../../../../testdata/proto/pylon/v1/create_route_request_http_service.json';
import checkFailed from '../../../../testdata/proto/pylon/v1/get_browser_check_response_failed.json';
import checkPassed from '../../../../testdata/proto/pylon/v1/get_browser_check_response_passed.json';
import routes from '../../../../testdata/proto/pylon/v1/list_routes_response.json';
import routeUpdate from '../../../../testdata/proto/pylon/v1/update_route_request_disable.json';
import { parseCommandManifest } from './command-manifests';
import { quotasMarkdown } from './commands';
import { createProvider, listProviders, testProvider, updateProvider } from './onboarding/flow-providers';
import { HiveError, hiveApi } from './onboarding/hive-signin';
import { decodeEach, decodeWire, listEntries, wireObject } from './wire';

/** Proto's own samples; `mise run proto-samples` copies them. */
describe("Proto's samples", () => {
  it.each([
    ['slash_command_manifest', manifest, SlashCommandManifestSchema],
    ['slash_command_manifest_all_fields', fullManifest, SlashCommandManifestSchema],
    ['slash_command_answer', answer, SlashCommandAnswerSchema],
    ['slash_command_answer_summary', summaryAnswer, SlashCommandAnswerSchema],
    ['slash_command_completions', completions, SlashCommandCompletionsResponseSchema],
    ['slash_command_answer_empty', emptyAnswer, SlashCommandAnswerSchema],
    ['search_work_items_response_tags', workItems, SearchWorkItemsResponseSchema],
    ['team_directory', teams, TeamDirectorySchema],
    ['create_browser_check_response', checkMade, CreateBrowserCheckResponseSchema],
    ['create_route_request_http_service', routeRequest, CreateRouteRequestSchema],
    ['get_browser_check_response_failed', checkFailed, GetBrowserCheckResponseSchema],
    ['get_browser_check_response_passed', checkPassed, GetBrowserCheckResponseSchema],
    ['list_routes_response', routes, ListRoutesResponseSchema],
    ['update_route_request_disable', routeUpdate, UpdateRouteRequestSchema],
  ] as const)('%s reads back as the same JSON', (_name, raw, schema) => {
    expect(wireObject(schema, decodeWire(schema, raw))).toEqual(raw);
  });

  it('gives the slash commands of a manifest', () => {
    const plain = parseCommandManifest(manifest);
    expect(plain.errors).toEqual([]);
    expect(plain.commands.map((c) => c.name)).toEqual(['cluster', 'machines']);
    const full = parseCommandManifest(fullManifest);
    expect(full.errors).toEqual([]);
    expect(full.commands[0]).toMatchObject({
      aliases: ['b', 'kanban'],
      argPlaceholder: 'project',
      action: { kind: 'navigate', route: '/boards/{arg}', emptyRoute: '/boards' },
    });
    expect(full.commands[1]).toMatchObject({ requiresArg: true, shareable: false });
  });

  it('gives the quotas, with int64 as strings', () => {
    const md = quotasMarkdown(pools);
    expect(md).toContain('- **example** (team-main)');
    expect(md).toContain('  - 7d: 37.5% · unknown pace · resets 2026-');
  });
});

// The JSON services send today, from Proto's wire/service_calls_test.go.
describe("today's bodies", () => {
  it('reads Go field names, bare arrays and wrappers', () => {
    const agent = { ID: 'agt_1', Name: 'dev', TeamID: 't1', LeaseExpiresAt: '0001-01-01T00:00:00Z' };
    for (const body of [[agent, 7], { agents: [agent] }]) {
      const [read, ...rest] = decodeEach(AgentRecordSchema, listEntries(body, 'agents'));
      expect(read).toMatchObject({ id: 'agt_1', name: 'dev', teamId: 't1' });
      expect(rest).toEqual([]);
    }
  });

  it('reads a job with null lists and open values', () => {
    const job = decodeWire(JobSchema, {
      id: 'j1',
      owner: 'flow',
      state: 'done',
      server_key: 'any',
      spec: { id: 'j1', kind: 'build', lane: 'build', server: 'any', steps: null, notify: { topic: '', spans: true } },
      run: { restarted: false, build: { commit: 'abc' } },
      spans: [{ step: 's1', name: 'none', data: null }],
    });
    expect(job.spec?.kind).toBe('build');
  });
});

const reply = (body: unknown) => {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body)));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};
afterEach(() => vi.unstubAllGlobals());

describe('Flow agent providers', () => {
  const provider = { id: 'prv_1', name: 'Main', kind: 'anthropic', model: 'm', status: 'ready', is_default: true, updated_at: '2026-12-01T00:00:00Z' };
  const saved = { id: 'prv_1', name: 'Main', status: 'ready', is_default: true };

  it('lists them from a bare array and from the wrapper', async () => {
    for (const body of [[provider], { providers: [provider] }]) {
      reply(body);
      expect(await listProviders()).toEqual([saved]);
    }
  });

  it('sends only the fields that are set, an empty one included', async () => {
    let sent = reply(provider);
    expect(await createProvider({ name: 'Main', kind: 'anthropic', model: 'm', secret: 'k' })).toEqual(saved);
    expect(JSON.parse(String(sent.mock.calls[0][1]?.body))).toEqual({ name: 'Main', kind: 'anthropic', model: 'm', secret: 'k' });
    sent = reply(provider);
    await updateProvider('prv_1', { model: 'n', base_url: '' });
    expect(JSON.parse(String(sent.mock.calls[0][1]?.body))).toEqual({ model: 'n', base_url: '' });
  });

  it('reads a test result with its duration as a string', async () => {
    reply({ result: 'ok', model: 'm', tested_at: '2026-12-01T00:00:00Z', duration_ms: '1200' });
    expect(await testProvider('prv_1')).toEqual({ result: 'ok', model: 'm' });
  });
});

describe('hiveApi', () => {
  it('lists accounts from a bare array and from the wrapper', async () => {
    const account = { name: 'chatgpt', kind: 'openai', keeper: 'auth-keeper', created_at: '2026-12-01T00:00:00Z' };
    for (const body of [[account], { accounts: [account] }]) {
      reply(body);
      expect(await hiveApi.listAccounts()).toEqual([{ name: 'chatgpt', kind: 'openai', keeper: 'auth-keeper' }]);
    }
  });

  it('fills in what a sign-in status leaves out', async () => {
    reply({ state: 'sign_in_required', request: { version: 1, request_id: 'r1', account_id: 'a', needs_input: false }, reason: null });
    expect(await hiveApi.getSignIn('a')).toEqual({
      state: 'sign_in_required',
      connected: false,
      request: { version: 1, request_id: 'r1', account_id: 'a', needs_input: false },
    });
  });

  it("doesn't quote an unreadable sign-in status", async () => {
    reply({ state: 'x', request: { version: 1, user_code: ['SECRET-CODE'] } });
    const err: unknown = await hiveApi.getSignIn('a').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HiveError);
    expect(String(err)).not.toContain('SECRET-CODE');
  });

  it('sends the sealed sign-in as its type', async () => {
    const fetchMock = reply({});
    await hiveApi.postSealed('a', { request_id: 'r1', sealed: 'age' });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ request_id: 'r1', sealed: 'age' });
  });

  it('lists the models with their availability', async () => {
    const models = [{ id: 'm1', context_window: 200000 }, { id: 'm2', hidden: true, unavailable_since: '2026-12-01T00:00:00Z' }];
    for (const body of [models, { account: 'a', models }]) {
      reply(body);
      expect(await hiveApi.listModels('a')).toMatchObject([
        { id: 'm1' },
        { id: 'm2', hidden: true, unavailable_since: '2026-12-01T00:00:00Z' },
      ]);
    }
  });
});

/**
 * Hive's catalog of Local WorkFort, as far as the sign-in step of the wizard
 * needs it (`/v1/catalog/...`, Hive `v0.71.0`, "Program kinds" in
 * `docs/hive-design.md`). Reached through the fort's gateway like Flow.
 *
 * Nothing here logs or keeps a body: the sign-in link, its code and the sealed
 * answer travel only in requests and answers.
 */
import { create } from '@bufbuild/protobuf';
import {
  CatalogModelSchema,
  ProblemSchema,
  ProviderAccountSchema,
  SealedSignInSchema,
  SignInStatusSchema,
  toWireJson,
  type SignInStatus,
} from '@workfort/proto';
import { decodeEach, decodeWire, listEntries, wireObject } from '../wire';

const BASE = '/forts/local/api/hive';

/** An answer of Hive that was not a success. `message` is Hive's reason. */
export class HiveError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HiveError';
  }
}

export interface SignInSettings {
  /** The keeper of ChatGPT sign-ins. */
  default_keeper?: string | null;
  /** The keeper of Antigravity, Claude and Copilot sign-ins. */
  default_login_keeper?: string | null;
  local_worker_team_id?: string | null;
}

export interface HiveAccount {
  name: string;
  kind: string;
  keeper?: string | null;
}

export interface SignInRequest {
  request_id: string;
  account_id: string;
  host_id: string;
  /** The `age1...` key the answer is encrypted to. */
  public_key: string;
  expires_at?: string | null;
  url?: string | null;
  user_code?: string | null;
  needs_input?: boolean;
}

/** `GET .../sign-in`. */
export interface SignInSnapshot {
  state: string;
  connected: boolean;
  reason?: string | null;
  updated_at?: string | null;
  start_requested_at?: string | null;
  request?: SignInRequest | null;
}

export interface HiveModel {
  id: string;
  unavailable_since?: string | null;
  hidden?: boolean;
}

/** The default profile of a team; only the fields the wizard sets are named. */
export interface TeamProfile {
  account?: string;
  model?: string;
  [other: string]: unknown;
}

export interface HiveApi {
  settings(): Promise<SignInSettings>;
  listAccounts(): Promise<HiveAccount[]>;
  createAccount(body: { name: string; kind: string; keeper: string }): Promise<unknown>;
  getSignIn(account: string): Promise<SignInSnapshot>;
  startSignIn(account: string): Promise<void>;
  postSealed(account: string, body: { request_id: string; sealed: string }): Promise<void>;
  listModels(account: string): Promise<HiveModel[]>;
  /** Null when the team has no default yet. */
  getTeamProfile(team: string): Promise<TeamProfile | null>;
  putTeamProfile(team: string, profile: TeamProfile): Promise<void>;
}

/** The reason in Huma's error body (`detail`), never the request. */
async function problem(res: Response): Promise<string> {
  const body: unknown = await res.json().catch(() => null);
  const [found] = decodeEach(ProblemSchema, [body]);
  return found?.detail || found?.title || `Teams answered ${res.status}`;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new HiveError(res.status, await problem(res));
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

const acct = (name: string) => `/v1/catalog/accounts/${encodeURIComponent(name)}`;

export const hiveApi: HiveApi = {
  settings: () => call('GET', '/v1/catalog/sign-in-settings'),
  listAccounts: async () => {
    const list = await call<unknown>('GET', '/v1/catalog/accounts');
    return decodeEach(ProviderAccountSchema, listEntries(list, 'accounts')).map(({ name, kind, keeper }) => ({ name, kind, keeper }));
  },
  createAccount: (body) => call('POST', '/v1/catalog/accounts', body),
  getSignIn: async (account) => {
    const body = await call<unknown>('GET', `${acct(account)}/sign-in`);
    let status: SignInStatus;
    try {
      status = decodeWire(SignInStatusSchema, body);
    } catch {
      // The decoder's own error may quote the sign-in link or its code.
      throw new HiveError(200, 'Teams sent an answer that WorkFort can’t read.');
    }
    // Its JSON leaves out an empty state and `connected: false`.
    return {
      ...(wireObject(SignInStatusSchema, status) as Partial<SignInSnapshot>),
      state: status.state,
      connected: status.connected,
    };
  },
  startSignIn: async (account) => {
    await call('POST', `${acct(account)}/sign-in/start`, {});
  },
  postSealed: async (account, body) => {
    await call('POST', `${acct(account)}/sign-in/sealed`, toWireJson(
      SealedSignInSchema,
      create(SealedSignInSchema, { requestId: body.request_id, sealed: body.sealed }),
    ));
  },
  listModels: async (account) => {
    const list = await call<unknown>('GET', `${acct(account)}/models`);
    return decodeEach(CatalogModelSchema, listEntries(list, 'models')).map(
      (model) => wireObject(CatalogModelSchema, model) as unknown as HiveModel,
    );
  },
  getTeamProfile: async (team) => {
    try {
      // Hive answers 200 with `{team_id, profile?, ...}`, also with no default
      // (then `profile` is missing). Only `profile` is the default itself.
      const body = await call<{ profile?: TeamProfile | null } | undefined>(
        'GET',
        `/v1/teams/${encodeURIComponent(team)}/profile`,
      );
      return body?.profile ?? null;
    } catch (err) {
      if (err instanceof HiveError && err.status === 404) return null;
      throw err;
    }
  },
  putTeamProfile: async (team, profile) => {
    await call('PUT', `/v1/teams/${encodeURIComponent(team)}/profile`, profile);
  },
};

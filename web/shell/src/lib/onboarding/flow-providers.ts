/**
 * Flow's agent providers of Local WorkFort (`/v1/agent-providers`, Flow
 * `internal/daemon/rest_agent_providers.go`). The key is only sent in the
 * request body: never put it in a URL, log or storage.
 */
import { ProblemSchema } from '@workfort/proto';
import { decodeEach } from '../wire';

const BASE = '/forts/local/api/flow/v1/agent-providers';

export interface NewProvider {
  name: string;
  kind: 'anthropic' | 'openai_compatible';
  model: string;
  secret?: string;
  base_url?: string;
}

export interface SavedProvider {
  id: string;
  name: string;
  status?: string;
  is_default?: boolean;
}

export type ProviderTestResult =
  | 'ok'
  | 'failed'
  | 'sign_in_rejected'
  | 'model_not_found'
  | 'unreachable'
  | 'limit_reached'
  | 'tool_missing'
  | 'timeout';

export interface ProviderTestOutcome {
  result: ProviderTestResult;
  model?: string;
}

/** The reason in Huma's error body (`detail`), never the request. */
async function problem(res: Response): Promise<string> {
  const body: unknown = await res.json().catch(() => null);
  const [found] = decodeEach(ProblemSchema, [body]);
  return found?.detail || found?.title || `Flow answered ${res.status}`;
}

export async function listProviders(): Promise<SavedProvider[]> {
  const res = await fetch(BASE);
  if (!res.ok) throw new Error(await problem(res));
  return (await res.json()) as SavedProvider[];
}

export async function createProvider(p: NewProvider): Promise<SavedProvider> {
  const res = await fetch(BASE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(p),
  });
  if (!res.ok) throw new Error(await problem(res));
  return (await res.json()) as SavedProvider;
}

export async function updateProvider(id: string, patch: Partial<NewProvider>): Promise<SavedProvider> {
  const res = await fetch(`${BASE}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok) throw new Error(await problem(res));
  return (await res.json()) as SavedProvider;
}

/** May take up to 120 s. */
export async function testProvider(id: string): Promise<ProviderTestOutcome> {
  const res = await fetch(`${BASE}/${encodeURIComponent(id)}/test`, { method: 'POST' });
  if (!res.ok) throw new Error(await problem(res));
  return (await res.json()) as ProviderTestOutcome;
}

/** What a failed test means for the person, in plain words. */
export function describeTestFailure(result: ProviderTestResult, model?: string): string {
  switch (result) {
    case 'sign_in_rejected':
      return 'The provider did not accept the key. Check it and try again.';
    case 'model_not_found':
      return `The provider has no model called ${model ?? 'that'}.`;
    case 'unreachable':
      return 'WorkFort could not reach the provider. Check the address and your connection, or the proxy settings.';
    case 'limit_reached':
      return 'The provider says this account has reached its limit.';
    case 'timeout':
      return 'The provider did not answer in time. Try again.';
    case 'tool_missing':
      return 'A tool this provider needs is missing.';
    default:
      return 'The provider test failed.';
  }
}

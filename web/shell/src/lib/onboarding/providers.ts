/**
 * The providers the wizard offers. To add one (for example a sign-in provider),
 * add a row here and a connect screen for its `connect` kind: nothing else in the
 * wizard lists providers. Never add a row that cannot work yet.
 */
import type { LocalStatus } from '../mobile';
import type { Screen } from './controller';

export type ProviderConnect = 'key' | 'local';

export interface ProviderOption {
  id: string;
  label: string;
  /** Short tag under the name, e.g. `Recommended`. */
  tag?: string;
  /** Which screen the row opens. */
  connect: ProviderConnect;
  /** Icon symbol of the row (see `ProviderIcon`). */
  icon: 'openai' | 'key' | 'server';
  /** Flow's provider kind. */
  kind: 'anthropic' | 'openai_compatible';
  /** The name the provider is saved under in Flow; unique per provider. */
  flowName: string;
  /** The model Flow tests and uses until the user picks another one. */
  model?: string;
  /** Fixed address (an API key provider that is not the vendor's own). */
  baseUrl?: string;
  keyPlaceholder?: string;
}

/** The model WorkFort tests and uses for OpenAI until the person picks another one. */
export const OPENAI_DEFAULT_MODEL = 'gpt-6.2-sol';
/** The same for Anthropic. */
export const ANTHROPIC_DEFAULT_MODEL = 'claude-sonnet-5-5';

/** A provider that signs in with its own program (Hive's `agy-acp` and `claude-acp` accounts). */
export interface ProgramOption {
  id: 'antigravity' | 'claude';
  label: string;
  tag?: string;
  connect: 'program';
  icon: 'spark' | 'person';
  /** Hive's account kind. */
  accountKind: 'agy-acp' | 'claude-acp';
  /** The name of the account, with a number added when another account has it. */
  accountName: 'antigravity' | 'claude';
  /** The `kind` of `local_download_tools`. */
  tool: 'antigravity' | 'claude';
  /** The tools that download has to bring (`tools_for_kind` in `local/tools.rs`). */
  tools: readonly string[];
  /** The product as the connect screen and the sign-in screen name it. */
  product: string;
  screen: 'connect-download' | 'connect-claude';
}

/** One row of the provider screen. */
export type ProviderRow = ProviderOption | ProgramOption;

/** The model of the Antigravity account: the keeper reports no models, and Hive refuses a team default without one. */
export const ANTIGRAVITY_DEFAULT_MODEL = 'gemini-helium-medium';

/** The name of the sign-in keeper in `local_status`. */
export const LOGIN_KEEPER = 'login-keeper';

/**
 * Whether the two sign-in rows are offered: the keeper is switched on and the
 * install either is not set up yet or has the keeper's key. No status, or no
 * such entry, means no rows.
 */
export function offersSignIn(status: LocalStatus | null | undefined): boolean {
  const keeper = status?.keepers?.find((k) => k.name === LOGIN_KEEPER);
  if (!status || !keeper || keeper.enabled !== true) return false;
  return status.initialized !== true || keeper.has_key === true;
}

export const ANTIGRAVITY: ProgramOption = {
  id: 'antigravity',
  label: 'Antigravity',
  tag: 'Recommended',
  connect: 'program',
  icon: 'spark',
  accountKind: 'agy-acp',
  accountName: 'antigravity',
  tool: 'antigravity',
  tools: ['agy'],
  product: 'Antigravity',
  screen: 'connect-download',
};

export const CLAUDE: ProgramOption = {
  id: 'claude',
  label: 'Claude subscription',
  connect: 'program',
  icon: 'person',
  accountKind: 'claude-acp',
  accountName: 'claude',
  tool: 'claude',
  tools: ['claude', 'claude-agent-acp'],
  product: 'Claude',
  screen: 'connect-claude',
};

const OPENAI: ProviderOption = {
    id: 'openai',
    label: 'OpenAI',
    tag: 'Recommended',
    connect: 'key',
    icon: 'openai',
    kind: 'openai_compatible',
    flowName: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: OPENAI_DEFAULT_MODEL,
    keyPlaceholder: 'sk-…',
};

const ANTHROPIC: ProviderOption = {
    id: 'anthropic',
    label: 'Anthropic',
    connect: 'key',
    icon: 'key',
    kind: 'anthropic',
    flowName: 'anthropic',
    model: ANTHROPIC_DEFAULT_MODEL,
    keyPlaceholder: 'sk-ant-…',
};

const LOCAL: ProviderOption = {
    id: 'local',
    label: 'Local or compatible model',
    connect: 'local',
    icon: 'server',
    kind: 'openai_compatible',
    flowName: 'local-model',
};

/** The providers with an API key or a local server, in the order of the list. */
export const PROVIDERS: readonly ProviderOption[] = [OPENAI, ANTHROPIC, LOCAL];

/** The whole list in its order. Never offer GitHub Copilot here, and nothing Hive returns adds a row. */
export const ALL_ROWS: readonly ProviderRow[] = [OPENAI, ANTIGRAVITY, ANTHROPIC, CLAUDE, LOCAL];

/** The rows to show, with or without the two sign-in ones. */
export function rowsFor(signIn: boolean): ProviderRow[] {
  return ALL_ROWS.filter((r) => signIn || r.connect !== 'program');
}

export function programById(id: string | null | undefined): ProgramOption | undefined {
  return id === 'antigravity' ? ANTIGRAVITY : id === 'claude' ? CLAUDE : undefined;
}

export function providerById(id: string | null | undefined): ProviderOption | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

export function connectScreen(p: ProviderOption): Screen {
  return p.connect === 'key' ? 'connect-key' : 'connect-local';
}

/**
 * The providers the wizard offers: one row per provider, each with the ways to
 * connect it (a subscription, a key, or a local server). To add one, add a row
 * here: nothing else in the wizard lists providers. Never add a row, or a way to
 * connect, that cannot work yet.
 */
import type { LocalStatus } from '../mobile';
import type { Screen } from './controller';

export type ProviderConnect = 'key' | 'local';

export interface ProviderOption {
  id: string;
  label: string;
  /** Which screen it opens. */
  connect: ProviderConnect;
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
/** The same for a Google API key: the model of Google's own examples for this address. */
export const GOOGLE_DEFAULT_MODEL = 'gemini-helium';

/** The tools `local_download_tools` brings for a sign-in. */
export interface ProgramTools {
  /** The `kind` of `local_download_tools`. */
  kind: 'antigravity' | 'claude' | 'github_copilot';
  /** What that download has to bring (`go/scope/internal/local/apps/tools.go`). */
  names: readonly string[];
}

/** A subscription: a Hive account that a sign-in keeper signs in. */
export interface ProgramOption {
  id: 'chatgpt' | 'antigravity' | 'claude' | 'copilot';
  connect: 'program';
  /** Hive's account kind. */
  accountKind: 'openai-chatgpt' | 'agy-acp' | 'claude-acp' | 'github-copilot';
  /** The name of the account, with a number added when another account has it. */
  accountName: 'chatgpt' | 'antigravity' | 'claude' | 'copilot';
  /** The keeper that has to run for it, as `local_status` names it. */
  keeper: typeof AUTH_KEEPER | typeof LOGIN_KEEPER;
  /** The vendor's program, or null when the app itself signs in (ChatGPT). */
  download: ProgramTools | null;
  /** The product as the connect screen and the sign-in screen name it. */
  product: string;
  screen: 'connect-chatgpt' | 'connect-download' | 'connect-claude' | 'connect-copilot';
}

/** One row of the provider screen: a provider and the ways to connect it. */
export interface ProviderRow {
  id: 'openai' | 'antigravity' | 'claude' | 'copilot' | 'local';
  label: string;
  /** Short tag under the name, e.g. `Recommended`. */
  tag?: string;
  /** Icon symbol of the row (`#wz-...`). */
  icon: 'openai' | 'spark' | 'claude' | 'branch' | 'server';
  /** Sign in with an account; missing when this install cannot do it. */
  subscription?: ProgramOption;
  /** The account to sign in with, as in "Sign in with your ChatGPT account". */
  account?: string;
  /** An API key, or the local server; missing when an account is the only way (Copilot). */
  direct?: ProviderOption;
  /** Who gives out the key, as in "Paste a key from OpenAI". */
  keyFrom?: string;
}

/** The model of the Antigravity account: the keeper reports no models, and Hive refuses a team default without one. */
export const ANTIGRAVITY_DEFAULT_MODEL = 'gemini-helium-medium';

/** The keeper of the Antigravity, Claude and Copilot sign-ins, as `local_status` names it. */
export const LOGIN_KEEPER = 'login-keeper';
/** The keeper of the ChatGPT sign-ins. */
export const AUTH_KEEPER = 'auth-keeper';

/**
 * Whether the sign-ins of a keeper are offered: it is switched on and the
 * install either is not set up yet or has the keeper's key. No status, or no
 * such entry, means no.
 */
export function offersSignIn(status: LocalStatus | null | undefined, name: string): boolean {
  const keeper = status?.keepers?.find((k) => k.name === name);
  if (!status || !keeper || keeper.enabled !== true) return false;
  return status.initialized !== true || keeper.has_key === true;
}

/**
 * Whether this install can sign this account in: its keeper is offered and
 * serves the kind. Copilot came later than the keepers, so it has to be listed:
 * a keeper that doesn't know it would never send a link.
 */
export function offersProgram(status: LocalStatus | null | undefined, option: ProgramOption): boolean {
  if (!offersSignIn(status, option.keeper)) return false;
  const kinds = status?.keepers?.find((k) => k.name === option.keeper)?.kinds ?? [];
  return kinds.length > 0 ? kinds.includes(option.accountKind) : option.id !== 'copilot';
}

export const CHATGPT: ProgramOption = {
  id: 'chatgpt',
  connect: 'program',
  accountKind: 'openai-chatgpt',
  accountName: 'chatgpt',
  keeper: AUTH_KEEPER,
  download: null,
  product: 'ChatGPT',
  screen: 'connect-chatgpt',
};

export const ANTIGRAVITY: ProgramOption = {
  id: 'antigravity',
  connect: 'program',
  accountKind: 'agy-acp',
  accountName: 'antigravity',
  keeper: LOGIN_KEEPER,
  download: { kind: 'antigravity', names: ['agy'] },
  product: 'Antigravity',
  screen: 'connect-download',
};

export const CLAUDE: ProgramOption = {
  id: 'claude',
  connect: 'program',
  accountKind: 'claude-acp',
  accountName: 'claude',
  keeper: LOGIN_KEEPER,
  download: { kind: 'claude', names: ['claude', 'claude-agent-acp'] },
  product: 'Claude',
  screen: 'connect-claude',
};

/** Shows a link and a one-time code to type on GitHub's page; nothing is typed here. */
export const COPILOT: ProgramOption = {
  id: 'copilot',
  connect: 'program',
  accountKind: 'github-copilot',
  accountName: 'copilot',
  keeper: LOGIN_KEEPER,
  download: { kind: 'github_copilot', names: ['copilot'] },
  product: 'GitHub Copilot',
  screen: 'connect-copilot',
};

const PROGRAMS: readonly ProgramOption[] = [CHATGPT, ANTIGRAVITY, CLAUDE, COPILOT];

const OPENAI: ProviderOption = {
  id: 'openai',
  label: 'OpenAI',
  connect: 'key',
  kind: 'openai_compatible',
  flowName: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  model: OPENAI_DEFAULT_MODEL,
  keyPlaceholder: 'sk-…',
};

const GOOGLE: ProviderOption = {
  id: 'google',
  label: 'Antigravity',
  connect: 'key',
  kind: 'openai_compatible',
  flowName: 'google',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  model: GOOGLE_DEFAULT_MODEL,
  keyPlaceholder: 'AIza…',
};

const ANTHROPIC: ProviderOption = {
  id: 'anthropic',
  label: 'Claude',
  connect: 'key',
  kind: 'anthropic',
  flowName: 'anthropic',
  model: ANTHROPIC_DEFAULT_MODEL,
  keyPlaceholder: 'sk-ant-…',
};

const LOCAL: ProviderOption = {
  id: 'local',
  label: 'Local or compatible model',
  connect: 'local',
  kind: 'openai_compatible',
  flowName: 'local-model',
};

/** What is saved in Flow: the providers with an API key, and the local server. */
export const PROVIDERS: readonly ProviderOption[] = [OPENAI, GOOGLE, ANTHROPIC, LOCAL];

/** The whole list in its order; nothing Hive returns adds a row. */
export const ALL_ROWS: readonly ProviderRow[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    tag: 'Recommended',
    icon: 'openai',
    subscription: CHATGPT,
    account: 'ChatGPT',
    direct: OPENAI,
    keyFrom: 'OpenAI',
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    tag: 'Recommended',
    icon: 'spark',
    subscription: ANTIGRAVITY,
    account: 'Google',
    direct: GOOGLE,
    keyFrom: 'Google',
  },
  {
    id: 'claude',
    label: 'Claude',
    icon: 'claude',
    subscription: CLAUDE,
    account: 'Claude',
    direct: ANTHROPIC,
    keyFrom: 'Anthropic',
  },
  { id: 'copilot', label: 'GitHub Copilot', icon: 'branch', subscription: COPILOT, account: 'GitHub' },
  { id: 'local', label: 'Local or compatible model', icon: 'server', direct: LOCAL },
];

/** The rows for this install: a subscription only where its keeper is on, and no row without a way to connect. */
export function rowsFor(status: LocalStatus | null | undefined): ProviderRow[] {
  return ALL_ROWS.map((row) =>
    row.subscription && !offersProgram(status, row.subscription) ? { ...row, subscription: undefined } : row,
  ).filter((row) => row.subscription || row.direct);
}

export function programById(id: string | null | undefined): ProgramOption | undefined {
  return PROGRAMS.find((p) => p.id === id);
}

export function providerById(id: string | null | undefined): ProviderOption | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

export function connectScreen(p: ProviderOption): Screen {
  return p.connect === 'key' ? 'connect-key' : 'connect-local';
}

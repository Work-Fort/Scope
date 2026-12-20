/**
 * The providers the wizard offers. To add one (for example a sign-in provider),
 * add a row here and a connect screen for its `connect` kind: nothing else in the
 * wizard lists providers. Never add a row that cannot work yet.
 */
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

export const PROVIDERS: readonly ProviderOption[] = [
  {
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
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    connect: 'key',
    icon: 'key',
    kind: 'anthropic',
    flowName: 'anthropic',
    model: ANTHROPIC_DEFAULT_MODEL,
    keyPlaceholder: 'sk-ant-…',
  },
  {
    id: 'local',
    label: 'Local or compatible model',
    connect: 'local',
    icon: 'server',
    kind: 'openai_compatible',
    flowName: 'local-model',
  },
];

export function providerById(id: string | null | undefined): ProviderOption | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

export function connectScreen(p: ProviderOption): Screen {
  return p.connect === 'key' ? 'connect-key' : 'connect-local';
}

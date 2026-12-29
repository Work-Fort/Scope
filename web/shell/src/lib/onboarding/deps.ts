import { completeLocalOnboarding, LOCAL_FORT, LOCAL_GENERAL_ROUTE } from '../local-onboarding';
import { checkFortServices } from '../api';
import { navigateDeepLink } from '../deep-link';
import {
  createWorkFortProviderSignIn,
  isDesktopApp,
  LOCAL_BOOT_PROGRESS_EVENT,
  listenHost,
  localApplyNetworkConfig,
  localDownloadTools,
  localGetNetworkConfig,
  localInit,
  localPreflight,
  localScanLlmServers,
  localStart,
  localStatus,
  localWizardStateGet,
  localWizardStateSet,
  openExternalUrl,
  type LocalBootProgress,
} from '../mobile';
import { hiveApi } from './hive-signin';
import { seal } from '../seal';
import { createProvider, listProviders, testProvider, updateProvider } from './flow-providers';
import { ensureLocalSession } from './local-session';
import type { PersistedWizardState, WizardDeps } from './controller';

/**
 * Where people create a WorkFort Cloud Fort. Fixed on purpose: never add a
 * token, session or account to it.
 */
export const CLOUD_CREATE_URL = 'https://workfort.app';

export interface WizardNavigation {
  navigate: (to: string, options?: { replace?: boolean }) => void;
  location: () => { pathname: string; search?: string };
}

/** Reads the saved state; anything that is not ours counts as none. */
export function parsePersisted(raw: unknown): PersistedWizardState | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.version !== 1) return null;
  const step = r.step === 'ready' || r.step === 'provider' ? r.step : 'welcome';
  return {
    version: 1,
    started: r.started === true,
    providerSaved: r.providerSaved === true,
    skipped: r.skipped === true,
    done: r.done === true,
    step,
  };
}

/** The wizard's dependencies in the desktop app. */
export function createWizardDeps(nav: WizardNavigation): WizardDeps {
  // The wizard's own address names no fort: say that the account is in the local one.
  const chatGpt = createWorkFortProviderSignIn({ pathname: `/forts/${LOCAL_FORT}` });
  return {
    preflight: () => localPreflight(),
    init: (p) => localInit(p),
    start: () => localStart(),
    signIn: () => ensureLocalSession(),
    loadState: async () => parsePersisted(await localWizardStateGet()),
    saveState: (state) => localWizardStateSet(state),
    scanServers: () => localScanLlmServers(),
    getNetwork: () => localGetNetworkConfig(),
    applyNetwork: (config, keep) => localApplyNetworkConfig(config, keep),
    listProviders,
    createProvider,
    updateProvider,
    testProvider,
    completeOnboarding: () =>
      completeLocalOnboarding({ navigate: nav.navigate, location: nav.location() }),
    openFort: () => nav.navigate(`/forts/${LOCAL_FORT}`),
    openNewProject: async () => {
      // Flow's own UI sets up projects. Without Flow, the fort picks its first page.
      const flow = (await checkFortServices(LOCAL_FORT)).find((s) => s.name === 'flow' && s.ui);
      nav.navigate(`/forts/${LOCAL_FORT}${flow?.route ?? ''}`);
    },
    openGeneral: () => {
      const loc = nav.location();
      navigateDeepLink(LOCAL_GENERAL_ROUTE, '', loc.pathname, nav.navigate, loc.search);
    },
    openTeamFort: () => nav.navigate('/forts/default'),
    // Only the desktop app may offer a new account: the mobile stores have rules against it.
    openCloudCreate: isDesktopApp() ? () => openExternalUrl(CLOUD_CREATE_URL) : undefined,
    localStatus: () => localStatus(),
    downloadTools: (kind) => localDownloadTools(kind),
    hive: hiveApi,
    seal: (params) => seal(params),
    signInChatGpt: (account) => chatGpt.start({ provider: 'openai-chatgpt', account }),
    cancelChatGpt: () => void chatGpt.cancel(),
    onBootProgress: (handler) => listenHost<LocalBootProgress>(LOCAL_BOOT_PROGRESS_EVENT, handler),
  };
}

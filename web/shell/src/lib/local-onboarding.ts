/**
 * The end of local onboarding: start the onboarding agent, then open the local
 * fort's #general, where it introduces itself (#workfort-product#208).
 */
import { navigateDeepLink, type DeepLinkNavigate } from './deep-link';
import { localBootstrapOnboardingAgent, type LocalAgentProfile, type LocalOnboardingAgent } from './mobile';

/** Fort ID of Local WorkFort (`LOCAL_FORT_ID` in `local/state.rs`). */
export const LOCAL_FORT = 'local';

/** Where local onboarding ends. */
export const LOCAL_GENERAL_ROUTE = `/forts/${LOCAL_FORT}/chat?channel=general`;

export interface LocalOnboardingHandoff {
  navigate: DeepLinkNavigate;
  /** The router's current location; chat may already be mounted. */
  location: { pathname: string; search?: string };
  /** The verified provider; the local workers' default without it. */
  profile?: LocalAgentProfile;
}

/**
 * Completes local onboarding. Call it once the stack is healthy, the user is
 * signed in and a provider works. It rejects without navigating when the agent
 * could not be started, so the caller can show the error and offer a retry
 * (repeating it is safe) or go to {@link LOCAL_GENERAL_ROUTE} anyway. Does
 * nothing and resolves to null outside the desktop app.
 */
export async function completeLocalOnboarding({
  navigate,
  location,
  profile,
}: LocalOnboardingHandoff): Promise<LocalOnboardingAgent | null> {
  const agent = await localBootstrapOnboardingAgent(profile);
  if (!agent) return null;
  const currentFort = /^\/forts\/([^/]+)/.exec(location.pathname)?.[1] ?? '';
  navigateDeepLink(LOCAL_GENERAL_ROUTE, currentFort, location.pathname, navigate, location.search);
  return agent;
}

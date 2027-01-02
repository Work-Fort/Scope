import { Show, onCleanup, type Component } from 'solid-js';
import { isNativeApp, openExternalUrl } from '../lib/mobile';
import type { FortInfo } from '../lib/api';
import { fortInRoute, fortLabel, fortState, forts } from '../lib/forts';
import ExternalLinkIcon from './external-link-icon';
import FortIcon from './fort-icon';
import LoadingView from './loading-view';
import SettingsGroup from './settings-group';

/**
 * Where people ask for the deletion of their WorkFort Cloud account. Fixed on
 * purpose: never take it from a fort, and never add a token, session or account
 * to it. The page signs people in and asks them to confirm by itself.
 */
export const CLOUD_ACCOUNT_DELETION_URL = 'https://workfort.app/account/delete';

const CLOUD_FORT_HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+wfort\.cc$/;
const CLOUD_ISSUER_HOSTS: readonly string[] = ['auth.wfort.cc', 'oidc.workfort.app'];

const plainHost = (host: string): string => host.toLowerCase().replace(/\.$/, '');

/** The host of an `https:` address, or '' for anything else. */
function httpsHost(raw: string): string {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' ? plainHost(url.hostname) : '';
  } catch {
    return '';
  }
}

/** Whether a host name or `https:` address is that of a fort on WorkFort Cloud: `<slug>.wfort.cc`. */
export function isWorkFortCloudFortHost(raw: string | undefined): boolean {
  if (!raw) return false;
  return CLOUD_FORT_HOST.test(raw.includes('://') ? httpsHost(raw) : plainHost(raw));
}

/** Whether WorkFort Cloud signs people in: a managed fort's issuer, also on a domain of its own, or the central one. */
export function isWorkFortCloudIssuer(raw: string | undefined): boolean {
  return !!raw && CLOUD_ISSUER_HOSTS.includes(httpsHost(raw));
}

export const isWorkFortCloudFort = (fort: Pick<FortInfo, 'pylon' | 'oidc_issuer'> | undefined): boolean =>
  isWorkFortCloudFortHost(fort?.pylon) || isWorkFortCloudIssuer(fort?.oidc_issuer);

/**
 * Whether the deletion of a WorkFort Cloud account concerns the fort on the page, or any
 * fort when the page is of none. Accounts on other forts are up to their administrators.
 */
export function showsCloudAccountDeletion(currentFortName?: string): boolean {
  if (!isNativeApp() && isWorkFortCloudFortHost(window.location.hostname)) return true;
  const name = currentFortName ?? fortInRoute(window.location.pathname);
  const current = forts().find((f) => f.name === name);
  return current ? isWorkFortCloudFort(current) : forts().some(isWorkFortCloudFort);
}

/** The link itself. Only for Settings: see {@link CloudAccountSettings}. */
export const CloudAccountDeletionLink: Component<{ class?: string }> = (props) => {
  // On the element itself, not `onClick`: Solid handles that one on the document,
  // after the app's own handler for external links, and the page would open twice.
  function openInApp() {
    let link: HTMLAnchorElement | undefined;
    const open = (event: MouseEvent) => {
      if (!isNativeApp()) return;
      event.preventDefault();
      openExternalUrl(CLOUD_ACCOUNT_DELETION_URL);
    };
    onCleanup(() => link?.removeEventListener('click', open));
    return (el: HTMLAnchorElement) => {
      link = el;
      el.addEventListener('click', open);
    };
  }

  return (
    <a
      class={props.class}
      href={CLOUD_ACCOUNT_DELETION_URL}
      target="_blank"
      rel="noopener noreferrer"
      data-cloud-account-deletion
      ref={openInApp()}
    >
      Delete WorkFort Cloud account
      <ExternalLinkIcon />
    </a>
  );
};

/** While a fort is asked for its services. One that is down can keep people here for long. */
export const FortLoading: Component<{ fort: string }> = (props) => (
  <div class="fort-loading">
    <LoadingView
      label={fortLabel(props.fort)}
      icon={<FortIcon fort={props.fort} size={72} />}
      atOnce
      // The bar above says then that the fort can't be reached, with "Try again".
      slowNotice={fortState(props.fort) !== 'unreachable'}
    />
  </div>
);

/** Settings > General, for WorkFort Cloud only: no empty group is left for other forts. */
export const CloudAccountSettings: Component = () => (
  <Show when={showsCloudAccountDeletion()}>
    <SettingsGroup label="WorkFort Cloud account">
      <void-rows>
        <void-row data-cloud-account-settings>
          <void-row-text>
            <span>WorkFort Cloud account</span>
            <span data-void-type="caption">
              You sign in and confirm on workfort.app. Deleting a Fort, hibernating it and its prepaid plan are
              separate from this. Cancel a subscription bought in an app store in that store.
            </span>
          </void-row-text>
          <void-button variant="outline"><CloudAccountDeletionLink /></void-button>
        </void-row>
      </void-rows>
    </SettingsGroup>
  </Show>
);

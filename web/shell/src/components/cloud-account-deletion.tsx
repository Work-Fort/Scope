import { onCleanup, type Component } from 'solid-js';
import { isNativeApp, openExternalUrl } from '../lib/mobile';
import { fortLabel, fortState } from '../lib/forts';
import ExternalLinkIcon from './external-link-icon';
import LoadingView from './loading-view';
import SettingsGroup from './settings-group';

/**
 * Where people ask for the deletion of their WorkFort Cloud account. Fixed on
 * purpose: never take it from a fort, and never add a token, session or account
 * to it. The page signs people in and asks them to confirm by itself.
 */
export const CLOUD_ACCOUNT_DELETION_URL = 'https://workfort.app/account/delete';

/** The link itself. Shown to everybody: the app doesn't look for a Cloud session first. */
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

/** The link with a short explanation, for the pages outside a signed-in fort. */
export const CloudAccountDeletionNote: Component = () => (
  <div class="cloud-account-deletion">
    <CloudAccountDeletionLink class="cloud-account-deletion__link" />
    <p>For WorkFort Cloud accounts only. Opens workfort.app in your browser.</p>
  </div>
);

/** While a fort is asked for its services. One that is down can keep people here for long. */
export const FortLoading: Component<{ fort: string }> = (props) => (
  <div class="fort-loading">
    <LoadingView
      label={fortLabel(props.fort)}
      compact
      // The bar above says then that the fort can't be reached, with "Try again".
      slowNotice={fortState(props.fort) !== 'unreachable'}
      slowExtra={<CloudAccountDeletionNote />}
    />
  </div>
);

/** Settings > General. */
export const CloudAccountSettings: Component = () => (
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
        <void-button size="sm" variant="outline"><CloudAccountDeletionLink /></void-button>
      </void-row>
    </void-rows>
  </SettingsGroup>
);

import type { Component } from 'solid-js';

/**
 * What the Google Play app shows instead of `SetupForm` on a fort nobody has set
 * up yet (docs/android-play-store.md, "Account deletion"). Once the setup is
 * done, the next poll of the fort's services brings the sign-in page.
 */
const SetupNotice: Component = () => (
  <div class="shell-unavailable" style="height: 100vh; padding: var(--void-space-lg);" data-setup-notice>
    <void-empty>
      <h3>This fort isn't set up yet</h3>
      <p>Finish the setup in a web browser on a computer, or ask the server's administrator. Then sign in here.</p>
    </void-empty>
  </div>
);

export default SetupNotice;

import type { Component } from 'solid-js';

/**
 * What the Google Play app shows instead of `SetupForm` on a fort nobody has set
 * up yet. It must not say where or how to create an account: for Play, sending the
 * user to a sign-up outside the app counts as account creation too
 * (docs/android-play-store.md, "Account deletion"). Once the fort is set up, the
 * next poll of its services brings the sign-in page.
 */
const SetupNotice: Component = () => (
  <div class="shell-unavailable" style="height: 100vh; padding: var(--void-space-lg);" data-setup-notice>
    <void-empty>
      <h3>This fort is not ready yet</h3>
      <p>Ask your fort administrator, then sign in here.</p>
    </void-empty>
  </div>
);

export default SetupNotice;

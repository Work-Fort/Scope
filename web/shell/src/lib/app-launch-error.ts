/**
 * `AppAccessError.code`, or a code of Scope's own:
 * - `unreachable`: no answer from the fort or its Pylon;
 * - `not_served`: the fort's Pylon doesn't launch apps;
 * - `signed_out`: Pylon didn't take the sign-in;
 * - `unsafe_url`: the launch URL failed the check;
 * - `no_click`: nobody clicked, so nothing was asked;
 * - `tab_blocked`, `browser_failed`: nothing could be opened;
 * - `local_not_ready`: Local WorkFort can't open games yet;
 * - `browser_unfit`: the browser failed Pylon's check (`BrowserUnfitError`).
 */
export class AppLaunchError extends Error {
  constructor(readonly code: string) {
    super(`App launch failed: ${code || 'unknown'}`);
    this.name = 'AppLaunchError';
  }
}

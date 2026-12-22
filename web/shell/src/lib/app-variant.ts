// Build-time constant from vite.config.ts (`build-info.ts`). Tests run without
// it (vitest.config.ts has no `define`), hence the guard.
declare const __BUILT_IN_FORT_URL__: string | null | undefined;

const SIGNED_OUT_KEY = 'workfort:signed-out';

/**
 * The only fort this build signs in to (the tester build), or null in the
 * normal build, where the user enters the address.
 */
export function builtInFortUrl(): string | null {
  return typeof __BUILT_IN_FORT_URL__ === 'string' ? __BUILT_IN_FORT_URL__ : null;
}

/** Signing out must not open the login again by itself: it could sign straight back in. */
export function markSignedOut(): void {
  try {
    window.sessionStorage.setItem(SIGNED_OUT_KEY, '1');
  } catch {
    // No storage: the login opens again, as after a start of the app.
  }
}

/** True once after {@link markSignedOut}. */
export function consumeSignedOut(): boolean {
  try {
    const signedOut = window.sessionStorage.getItem(SIGNED_OUT_KEY) !== null;
    window.sessionStorage.removeItem(SIGNED_OUT_KEY);
    return signedOut;
  } catch {
    return false;
  }
}

// Build-time constants from vite.config.ts (`build-info.ts`). Tests run
// without them (vitest.config.ts has no `define`), hence the guards.
declare const __SCOPE_VERSION__: string | undefined;
declare const __SHELL_LIBRARIES__: Record<string, string> | undefined;

/** Scope's build version: a release tag (`v0.33.0`), a `git describe`, or `dev`. */
export const SCOPE_VERSION: string =
  typeof __SCOPE_VERSION__ === 'string' && __SCOPE_VERSION__ ? __SCOPE_VERSION__ : 'dev';

/** Shell libraries whose versions Settings > About reports, in display order. */
export const SHELL_LIBRARY_NAMES = ['@voidable/ui', '@voidable/theme', 'solid-js', '@workfort/proto'] as const;

/** Installed version of each shell library at build time. */
export const SHELL_LIBRARIES: Record<string, string> =
  typeof __SHELL_LIBRARIES__ === 'object' && __SHELL_LIBRARIES__ ? __SHELL_LIBRARIES__ : {};

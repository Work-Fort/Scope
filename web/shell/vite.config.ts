import { defineConfig } from 'vite';
import solid from '@solidjs/vite-plugin';
import UnoCSS from 'unocss/vite';
import { federation } from '@module-federation/vite';
import { buildInfoDefines } from './build-info';

// https://v2.tauri.app/start/frontend/vite/
const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  // Scope and shell library versions for Settings > About.
  define: buildInfoDefines(),
  plugins: [
    UnoCSS(),
    solid(),
    federation({
      name: 'shell',
      remotes: {},
      shared: {
        // solid-js / @solidjs/web are intentionally NOT shared (Solid 2,
        // #workfort#1086 Option A): each remote bundles its own Solid runtime.
        // @solidjs/router excluded from shared — MF's dev-mode virtual module
        // generator uses require() to detect named exports, which fails for
        // ESM-only packages. Remotes don't need router context (they receive
        // props from the host's router), so sharing is unnecessary.
        '@voidable/ui': { singleton: true, eager: true },
        // Deprecated, load-time compatibility only: the shell signs in per fort
        // with OIDC and never initialises this client, so getUser() is always
        // null. Sharkfin's remote still imports it with `import: false` and
        // fails to mount without it. Remove this entry and the dependency once
        // no supported Sharkfin release imports it (docs/frontend/auth.md).
        '@workfort/auth': { singleton: true, eager: true },
      },
    }),
  ],
  build: {
    target: 'esnext',
    outDir: 'dist',
  },
  // Vite options tailored for Tauri development
  clearScreen: false,
  server: {
    // Listen on all interfaces for Tauri mobile dev
    host: host || false,
    port: 5173,
    strictPort: true,
    hmr: host ? { protocol: 'ws', host } : undefined,
    watch: {
      // Tell Vite to ignore watching `src-tauri`
      ignored: ['**/src-tauri/**'],
    },
  },
});

import { defineConfig, type Plugin } from 'vite';
import solid from '@solidjs/vite-plugin';
import UnoCSS from 'unocss/vite';
import { federation } from '@module-federation/vite';
import { buildInfoDefines } from './build-info';

// https://v2.tauri.app/start/frontend/vite/
const host = process.env.TAURI_DEV_HOST;

/**
 * Grammars of @voidable/highlight that aren't under MIT, Apache-2.0 or BSD (its
 * THIRD-PARTY.txt): the app is built without them, and src/sudo/spans.ts never asks for them.
 */
const leaveOutGrammars = (): Plugin => ({
  name: 'leave-out-grammars',
  enforce: 'pre',
  load: (id) => (/\/(diff|html|toml|yaml)\.grammar\.js$/.test(id) ? 'export default null' : undefined),
});

export default defineConfig({
  // Scope and shell library versions for Settings > About.
  define: buildInfoDefines(),
  plugins: [
    UnoCSS(),
    solid(),
    federation({
      name: 'shell',
      remotes: {},
      // For apps that show their own permissions (docs/frontend/permission-editor.md).
      filename: 'remoteEntry.js',
      exposes: { './permission-editor': './src/access/embed.tsx' },
      dts: false,
      shared: {
        // solid-js / @solidjs/web are intentionally NOT shared (Solid 2,
        // #workfort#1086 Option A): each remote bundles its own Solid runtime.
        // @solidjs/router excluded from shared — MF's dev-mode virtual module
        // generator uses require() to detect named exports, which fails for
        // ESM-only packages. Remotes don't need router context (they receive
        // props from the host's router), so sharing is unnecessary.
        '@voidable/ui': { singleton: true, eager: true },
      },
    }),
  ],
  build: {
    target: 'esnext',
    outDir: 'dist',
    // The desktop app's window for sudo requests has its own page (src/sudo).
    rolldownOptions: { input: ['index.html', 'sudo-approval.html'] },
  },
  // The sudo window's highlighter (src/sudo/highlight-worker.ts) loads one language at a time.
  worker: { format: 'es', plugins: () => [leaveOutGrammars()] },
  optimizeDeps: { include: ['@voidable/highlight/tokenize'] },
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

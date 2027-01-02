import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import solid from '@solidjs/vite-plugin';
import UnoCSS from 'unocss/vite';
import { federation } from '@module-federation/vite';
import { buildInfoDefines, scopeVersion, shellLibraryVersions } from './build-info';
import { leaveOutGrammars } from './leave-out-grammars';

/** The licenses of what the programs contain, at /THIRD-PARTY-NOTICES.txt: so every program with the shell has them. */
const thirdPartyNotices = (): Plugin => ({
  name: 'third-party-notices',
  generateBundle() {
    const source = readFileSync(fileURLToPath(new URL('../../THIRD-PARTY-NOTICES.txt', import.meta.url)));
    this.emitFile({ type: 'asset', fileName: 'THIRD-PARTY-NOTICES.txt', source });
  },
});

/** What this build is made of, at /build-info.json: the microfrontend verifier (verifier/) reads the versions here. */
const buildInfo = (): Plugin => ({
  name: 'build-info',
  generateBundle() {
    const source = `${JSON.stringify({ scope_version: scopeVersion(), libraries: shellLibraryVersions() }, null, 2)}\n`;
    this.emitFile({ type: 'asset', fileName: 'build-info.json', source });
  },
});

export default defineConfig({
  // Scope and shell library versions for Settings > About.
  define: buildInfoDefines(),
  plugins: [
    UnoCSS(),
    solid(),
    thirdPartyNotices(),
    leaveOutGrammars(),
    buildInfo(),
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
    // The desktop app's windows for sudo requests (src/sudo), for a new browser (src/new-browser) for an agent's step to another website (src/browser-request) for sharing files (src/share-files), for a 3D printer (src/printer), for shells (src/shells), to enroll this computer (src/enroll) and for the notice before a restart (src/restart-notice) have their own pages.
    rolldownOptions: { input: ['index.html', 'sudo-approval.html', 'new-browser.html', 'browser-request.html', 'share-files.html', 'printer.html', 'shells.html', 'enroll-computer.html', 'restart-notice.html'] },
  },
  // The sudo window's highlighter (src/sudo/highlight-worker.ts) loads one language at a time.
  worker: { format: 'es', plugins: () => [leaveOutGrammars()] },
  optimizeDeps: { include: ['@voidable/highlight', '@voidable/highlight/tokenize'] },
  clearScreen: false,
  server: {
    port: 5173,
    strictPort: true,
  },
});

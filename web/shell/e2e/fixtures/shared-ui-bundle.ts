// SPDX-License-Identifier: Apache-2.0
/**
 * The shared UI as a fort's Pylon delivers it: `@workfort/ui` in one Module Federation
 * entry with its own Solid, and with Voidable and Lit left to Scope. Pylon builds it from
 * the same source in the same way (its `web/shared-ui/src/remote.ts`).
 */
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = fileURLToPath(new URL('../..', import.meta.url));

export async function buildSharedUI(): Promise<string> {
  const result = await build({
    root, configFile: false, mode: 'production', logLevel: 'warn', publicDir: false,
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'as-pylon', enforce: 'pre',
      // `@workfort/ui/access` imports it for its elements, which Scope has defined.
      resolveId: (id) => (id === '@voidable/ui' ? '\0voidable' : undefined),
      load: (id) => (id === '\0voidable' ? 'export {}' : undefined),
    }],
    build: { write: false, target: 'es2022', modulePreload: false, lib: { entry: fileURLToPath(new URL('./shared-ui-entry.js', import.meta.url)), formats: ['es'], fileName: () => 'remoteEntry.js' } },
  });
  const { output } = [result].flat()[0] as { output: Array<{ type: string; code?: string; imports?: string[] }> };
  const [entry, ...others] = output;
  if (!entry?.code || others.length || entry.imports?.length) throw new Error('the shared UI has to be one file without imports');
  if (/customElements\s*\.\s*define\b|litElementVersions/.test(entry.code)) throw new Error('the shared UI has its own Voidable or Lit');
  return entry.code;
}

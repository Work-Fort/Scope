// Shared by preview.mjs, screenshots.mjs, check.mjs and recording.mjs: serves the repo root with Vite.
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const shell = path.join(repo, 'web/shell');
export const require = createRequire(path.join(shell, 'package.json'));

// The alias bypasses package "exports", so the entry points are resolved by hand.
export async function serve(port = 5199) {
  const { createServer } = await import(require.resolve('vite'));
  const t = path.join(shell, 'node_modules/@voidable/theme');
  const u = path.join(shell, 'node_modules/@voidable/ui');
  const srv = await createServer({
    configFile: false, root: repo, logLevel: 'error',
    server: { port, strictPort: port !== 0, fs: { strict: false } },
    resolve: { alias: [
      { find: '@voidable/theme/themes/void.css', replacement: path.join(t, 'dist/themes/void.css') },
      { find: /^@voidable\/theme$/, replacement: path.join(t, 'dist/void.css') },
      { find: /^@voidable\/ui$/, replacement: path.join(u, 'dist/index.js') },
    ] },
  });
  await srv.listen();
  const addr = srv.httpServer.address();
  return { srv, base: `http://localhost:${addr.port}/docs/design/onboarding-wizard/index.html` };
}

// SPDX-License-Identifier: Apache-2.0
/** One production build of the shell for all workers: `mfe-verifier.spec.ts` tests on it. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function buildShell(): () => void {
  const dir = mkdtempSync(join(tmpdir(), 'scope-shell-'));
  execFileSync('pnpm', ['exec', 'vite', 'build', '--outDir', dir, '--emptyOutDir', '--logLevel', 'error'], {
    cwd: join(import.meta.dirname, '..'),
    stdio: 'inherit',
    env: { ...process.env, SCOPE_VERSION: process.env.SCOPE_VERSION?.trim() || 'v0.37.0' },
  });
  process.env.PRODUCTION_SHELL_DIR = dir;
  return () => rmSync(dir, { recursive: true, force: true });
}

import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));

/** Shell libraries reported in Settings > About. */
export const SHELL_LIBRARIES = ['@voidable/ui', '@voidable/theme', 'solid-js', '@workfort/proto'] as const;

/**
 * Scope's version: `SCOPE_VERSION` (set by release builds such as the AUR
 * PKGBUILD), else `git describe`, else `dev` (a tarball build has no .git).
 */
export function scopeVersion(): string {
  const fromEnv = process.env.SCOPE_VERSION?.trim();
  if (fromEnv) return fromEnv;
  try {
    const described = execSync('git describe --tags --always --dirty', {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
    if (described) return described;
  } catch {
    // No git or no repository: fall through.
  }
  return 'dev';
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Exact installed versions, falling back to the range in package.json. */
export function shellLibraryVersions(): Record<string, string> {
  const own = readJson(join(root, 'package.json'));
  const deps = { ...(own?.devDependencies as object), ...(own?.dependencies as object) } as Record<string, string>;
  const out: Record<string, string> = {};
  for (const name of SHELL_LIBRARIES) {
    const installed = readJson(join(root, 'node_modules', name, 'package.json'))?.version;
    out[name] = typeof installed === 'string' ? installed : (deps[name] ?? 'unknown');
  }
  return out;
}

/** Vite `define` entries read by src/lib/version.ts. */
export function buildInfoDefines(): Record<string, string> {
  return {
    __SCOPE_VERSION__: JSON.stringify(scopeVersion()),
    __SHELL_LIBRARIES__: JSON.stringify(shellLibraryVersions()),
  };
}

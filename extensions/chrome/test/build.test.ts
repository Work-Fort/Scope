// SPDX-License-Identifier: Apache-2.0
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import packageJson from '../package.json';

const extension = resolve(import.meta.dirname, '..');
const repo = resolve(extension, '../..');
const env = (version: string) => ({ ...process.env, SCOPE_VERSION: version });
const build = (version: string) => spawnSync('node', ['build.mjs'], { cwd: extension, env: env(version), encoding: 'utf8' });
const builtVersion = () => JSON.parse(readFileSync(join(extension, 'dist/manifest.json'), 'utf8')).version;

// Leaves dist/ as a local build has it.
afterAll(() => void build(''));

describe('the version of a build', () => {
  it.each([
    ['', packageJson.version],
    ['v0.153.1', '0.153.1'],
    ['0.153.1', '0.153.1'],
    ['v1.2.3.65535', '1.2.3.65535'],
    ['7', '7'],
  ])('SCOPE_VERSION=%s gives %s', (given, version) => {
    expect(build(given).status).toBe(0);
    expect(builtVersion()).toBe(version);
  });

  it.each(['v', 'vv1.2.3', '1.2.3-rc.1', '1.2.3.4.5', '1..2', '1.02.3', '1.2.65536', '0.0.0', 'latest', '1.2.3\n'])(
    'refuses SCOPE_VERSION=%j and keeps the last build',
    (given) => {
      build('v9.8.7');
      const { status, stderr } = build(given);
      expect(status).not.toBe(0);
      expect(stderr).toContain('Chrome takes no extension version');
      expect(builtVersion()).toBe('9.8.7');
    },
  );
});

describe('the zip for the Chrome Web Store', () => {
  let out: string;
  let zip: string;
  const python = (...args: string[]) => execFileSync('python3', args, { cwd: repo, encoding: 'utf8' });
  const check = (...args: string[]) =>
    spawnSync('python3', ['.mise/tasks/check/chrome-extension', ...args], { cwd: repo, encoding: 'utf8' });

  beforeAll(() => {
    out = mkdtempSync(join(tmpdir(), 'chrome-extension-'));
    zip = join(out, 'workfort-chrome-extension.zip');
    execFileSync('bash', ['.mise/tasks/extension/zip', out], { cwd: repo, env: env('v0.153.1') });
  }, 60_000);
  afterAll(() => rmSync(out, { recursive: true, force: true }));

  it('has the files of dist/ at the top', () => {
    const names: string[] = JSON.parse(
      python('-c', 'import json, sys, zipfile; print(json.dumps(zipfile.ZipFile(sys.argv[1]).namelist()))', zip),
    );
    expect(names.filter((name) => !name.endsWith('/')).sort()).toEqual([
      'THIRD-PARTY-NOTICES.txt',
      'background.js',
      'fonts/inter-cyrillic-ext-wght-normal.woff2',
      'fonts/inter-cyrillic-wght-normal.woff2',
      'fonts/inter-extra-wght-normal.woff2',
      'fonts/inter-greek-ext-wght-normal.woff2',
      'fonts/inter-greek-wght-normal.woff2',
      'fonts/inter-latin-ext-wght-normal.woff2',
      'fonts/inter-latin-wght-normal.woff2',
      'fonts/inter-vietnamese-wght-normal.woff2',
      'icons/128.png',
      'icons/16.png',
      'icons/32.png',
      'icons/48.png',
      'icons/popup-48.png',
      'manifest.json',
      'popup.css',
      'popup.html',
      'popup.js',
    ]);
  });

  it('has every icon of the manifest in its real size', () => {
    const dist = join(extension, 'dist');
    const { action, icons } = JSON.parse(readFileSync(join(dist, 'manifest.json'), 'utf8'));
    expect(Object.keys(action.default_icon)).toEqual(['16', '32']);
    expect(Object.keys(icons)).toEqual(['16', '32', '48', '128']);
    for (const [size, path] of [...Object.entries<string>(action.default_icon), ...Object.entries<string>(icons)]) {
      const png = readFileSync(join(dist, path));
      expect([path, png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([path, Number(size), Number(size)]);
    }
  });

  it('has the licenses of what the popup is made of', () => {
    const notices = readFileSync(join(extension, 'dist/THIRD-PARTY-NOTICES.txt'), 'utf8');
    for (const name of ['@voidable/theme (MIT)', '@voidable/ui (MIT)', 'lit (BSD-3-Clause)', '@fontsource-variable/inter (OFL-1.1)']) {
      expect(notices).toContain(`\n${name}\n`);
    }
    expect(notices).toContain('SIL OPEN FONT LICENSE');
  });

  it('comes with its checksum', () => {
    execFileSync('sha256sum', ['-c', 'workfort-chrome-extension-SHA256SUMS.txt'], { cwd: out });
  });

  it('passes the check only with the version of the release', () => {
    expect(check(zip, 'v0.153.1').status).toBe(0);
    expect(check(zip, 'v0.153.2').stderr).toContain('version 0.153.1, not 0.153.2');
  });

  it('fails the check when everything is inside a folder', () => {
    const nested = join(out, 'nested.zip');
    python('-m', 'zipfile', '-c', nested, 'extensions/chrome/dist');
    expect(check(nested).stderr).toContain('no manifest.json at the top');
  });
});

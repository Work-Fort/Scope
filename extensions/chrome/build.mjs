// SPDX-License-Identifier: Apache-2.0

// Makes dist/, which chrome://extensions loads as an unpacked extension.
import { build } from 'esbuild';
import { cp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { extensionVersion } from './version.mjs';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const { version: ownVersion } = JSON.parse(await readFile(here('package.json'), 'utf8'));
const version = extensionVersion(process.env.SCOPE_VERSION, ownVersion);

await rm(here('dist'), { recursive: true, force: true });
await cp(here('public'), here('dist'), { recursive: true });
const manifest = JSON.parse(await readFile(here('public/manifest.json'), 'utf8'));
await writeFile(here('dist/manifest.json'), `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
const { metafile } = await build({
  absWorkingDir: here('.'),
  entryPoints: [
    { in: 'src/background.ts', out: 'background' },
    { in: 'src/popup-main.ts', out: 'popup' },
    { in: 'src/popup.css', out: 'popup' },
  ],
  outdir: 'dist',
  bundle: true,
  loader: { '.png': 'binary', '.woff2': 'file' },
  assetNames: 'fonts/[name]',
  metafile: true,
  format: 'esm',
  target: 'chrome125',
  // Not minified: src/page.ts goes to the page as source, and stores review the code.
  legalComments: 'inline',
  logLevel: 'warning',
});

// The licenses of the packages in the bundle. The first two have no license file, and protobuf-es
// has its notices in its sources only.
const LICENSE_ELSEWHERE = ['@workfort/proto', '@bufbuild/protobuf'];
const header = async (path) => {
  const source = await readFile(here(`node_modules/@bufbuild/protobuf/dist/esm/${path}`), 'utf8');
  return source.slice(0, source.search(/^(?!\/\/)/m)).replace(/^\/\/ ?/gm, '');
};
const packages = new Map();
for (const input of Object.keys(metafile.inputs)) {
  const [, folder, name] = /^(.*node_modules\/((?:@[^/]+\/)?[^/]+))\//.exec(input) ?? [];
  if (name && !LICENSE_ELSEWHERE.includes(name)) packages.set(name, folder);
}
const licenses = [];
for (const [name, folder] of [...packages].sort()) {
  const file = (await readdir(here(folder))).find((f) => /^licen[cs]e/i.test(f));
  if (!file) throw new Error(`${name} is in the bundle and has no license file`);
  const { license } = JSON.parse(await readFile(here(`${folder}/package.json`), 'utf8'));
  licenses.push(`${name} (${license})\n\n${await readFile(here(`${folder}/${file}`), 'utf8')}`);
}
await writeFile(
  here('dist/THIRD-PARTY-NOTICES.txt'),
  [
    'This extension contains @workfort/proto (Apache-2.0) and @bufbuild/protobuf (Apache-2.0 AND BSD-3-Clause).\n',
    await header('index.js'),
    await header('wire/varint.js'),
    await readFile(here('../../LICENSE.md'), 'utf8'),
    'It also contains the following packages.\n',
    ...licenses,
  ].join('\n'),
);

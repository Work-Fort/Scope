// SPDX-License-Identifier: Apache-2.0
/** The entry of shared-ui-bundle.ts: a Module Federation container. It also notes which Voidable versions it was offered. */
import { mount, unmount } from '@workfort/ui/access';
let voidable;
export async function init(scope = {}) {
  const versions = Object.values(scope['@voidable/ui'] ?? {});
  const shared = versions.find((v) => v.loaded) ?? versions[0];
  globalThis.__sharedVoidable = Object.keys(scope['@voidable/ui'] ?? {});
  voidable ??= shared && Promise.resolve(shared.get()).then((f) => (typeof f === 'function' ? f() : f));
  await voidable;
}
export async function get(name) {
  if (name !== './access') throw new Error('no module ' + name);
  await voidable;
  return () => ({ mount, unmount });
}

// SPDX-License-Identifier: Apache-2.0
/** A made-up build of the shared UI, as a fort's Pylon delivers it. */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

const hash = (text: string) => sha256(utf8ToBytes(text));
const hex = (text: string) => bytesToHex(hash(text));
/** Both Voidable packages of this Scope, or what a test wants the bundle to be built with. */
export interface BuiltWith { ui: string; theme: string }

/** The manifest for the entry script `code`. */
export function sharedUIManifest(code: string, built: BuiltWith, over: Record<string, unknown> = {}) {
  const build_id = hex(`${hex(code)}  remoteEntry.js\n`);
  return {
    build_id,
    asset_base_path: `/api/shared-ui/builds/${build_id}/`,
    entry_path: 'remoteEntry.js',
    entry_integrity: `sha256-${btoa(String.fromCharCode(...hash(code)))}`,
    supported_shell_interface_versions: [1],
    built_with_voidable_ui: built.ui,
    built_with_voidable_theme: built.theme,
    modules: [{ key: 'access', export_path: './access', min_shell_interface_version: 1 }],
    ...over,
  };
}

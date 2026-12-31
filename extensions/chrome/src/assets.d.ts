// SPDX-License-Identifier: Apache-2.0

/** The bytes of the picture: build.mjs puts them into the bundle. */
declare module '*.png' {
  const bytes: Uint8Array<ArrayBuffer>;
  export default bytes;
}

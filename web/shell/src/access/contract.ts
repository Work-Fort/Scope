// SPDX-License-Identifier: Apache-2.0
/**
 * What this build's copy of the shared contract can express.
 *
 * Some permissions are given only by a rule that names them: no wildcard
 * includes them (`Capability.explicit_only`, Proto wi_0b5121f8). Until
 * `@workfort/proto` has that field, the editor can't tell which ones they are,
 * and could save a policy on a wrong picture of who has what. So editing stays
 * off, for every service, until the dependency has it (#combine#880).
 */
import { CapabilitySchema, type Capability } from '@workfort/proto';

const field = CapabilitySchema.fields.find((f) => f.name === 'explicit_only');

export const readsExplicitOnly = (): boolean => field !== undefined;

export const isExplicitOnly = (c: Capability): boolean =>
  field !== undefined && (c as unknown as Record<string, unknown>)[field.localName] === true;

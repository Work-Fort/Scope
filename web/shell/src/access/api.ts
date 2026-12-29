// SPDX-License-Identifier: Apache-2.0
/**
 * Which services share their permissions (`workfort.policy.v1`). The permissions themselves are read and saved by `@workfort/ui`.
 */
import type { ServiceInfo } from '../lib/api';
import { capabilityBase } from '../lib/capability-base';

export const POLICY_CAPABILITY = 'workfort.policy.v1';
export const servesPolicy = (s: ServiceInfo) => !!s.capabilities?.includes(POLICY_CAPABILITY);
/** Null when the service doesn't say where it serves the contract, which it must. */
export const policyBase = (fort: string, svc: ServiceInfo | undefined) => capabilityBase(fort, svc, POLICY_CAPABILITY);

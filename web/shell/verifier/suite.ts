// SPDX-License-Identifier: Apache-2.0
/** What the mandatory suite demands. Nothing in here comes from the app that is tested. */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { create } from '@bufbuild/protobuf';
import { MicrofrontendVerificationSuiteSchema, type MicrofrontendVerificationSuite } from '@workfort/proto';
import { fileSetDigest } from './digest.ts';

/** A label. Raise it with every change of what the suite checks; the digest changes by itself. */
export const SUITE_VERSION = '1.1.1';

export type Scheme = 'light' | 'dark';

export interface Profile {
  id: string;
  width: number;
  height: number;
  scheme: Scheme;
  phone: boolean;
}

export const PROFILES: readonly Profile[] = [
  { id: 'desktop-light', width: 1440, height: 900, scheme: 'light', phone: false },
  { id: 'desktop-dark', width: 1440, height: 900, scheme: 'dark', phone: false },
  { id: 'phone-light', width: 390, height: 844, scheme: 'light', phone: true },
  { id: 'phone-dark', width: 390, height: 844, scheme: 'dark', phone: true },
];

/** Every check, with the evidence without which it doesn't count. Each runs in every profile. */
export const CHECKS = {
  mount: ['log', 'screenshot'],
  horizontal_overflow: ['log', 'screenshot'],
  overlay_stacking: ['log', 'screenshot'],
  keyboard_focus: ['log', 'screenshot'],
  live_theme_switch: ['log', 'screenshot'],
  unmount: ['log'],
  navigate_away_and_back: ['log', 'screenshot'],
  deep_link: ['log', 'screenshot'],
  console_errors: ['log'],
  network_errors: ['log'],
  shared_packages: ['log'],
} as const satisfies Record<string, readonly string[]>;

export type Check = keyof typeof CHECKS;
export const CHECK_NAMES = Object.keys(CHECKS) as Check[];

export const SHARED_PACKAGES = ['@voidable/ui', '@voidable/theme'] as const;

export const caseId = (profile: Profile, check: string): string => `${profile.id}/${check}`;

/** The digest of the verifier's own code, without its tests: a change of any check changes it. */
export function suiteDigest(): string {
  const dir = fileURLToPath(new URL('.', import.meta.url));
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts') && !/\.(test|config)\.ts$/.test(f));
  return fileSetDigest(files.map((f) => [f, readFileSync(dir + f)] as const));
}

/** The suite as Scope publishes it for Flow, Armory and other receivers of reports. */
export function verificationSuite(): MicrofrontendVerificationSuite {
  return create(MicrofrontendVerificationSuiteSchema, {
    schemaVersion: 1,
    suiteVersion: SUITE_VERSION,
    suiteDigest: suiteDigest(),
    mandatoryCases: PROFILES.flatMap((p) =>
      CHECK_NAMES.map((check) => ({ caseId: caseId(p, check), check, evidenceKinds: [...CHECKS[check]] })),
    ),
    sharedPackages: [...SHARED_PACKAGES],
  });
}

// SPDX-License-Identifier: Apache-2.0
/** What works in one report and not in another about the same build. */
import {
  VerificationCaseOrigin,
  VerificationCaseStatus,
  VerificationFindingKind,
  type MicrofrontendVerificationReport,
} from '@workfort/proto';

/** Of a journey: nothing on the page matched the target of a step. */
export const TARGET_NOT_FOUND = 'journey_target_not_found';

export interface Worse {
  id: string;
  why?: string;
}

export interface Comparison {
  regressions: Worse[];
  /** Journeys that only lost a target: the app may be fine, and the journey out of date. */
  targetNotFound: Worse[];
  /** Cases that are inconclusive or didn't run. */
  noAnswer: Worse[];
  exitCode: 0 | 1 | 2;
}

export function compareReports(base: MicrofrontendVerificationReport, candidate: MicrofrontendVerificationReport): Comparison {
  const now = new Map(candidate.cases.map((c) => [c.id, c]));
  const [regressions, targetNotFound, noAnswer]: Worse[][] = [[], [], []];
  for (const { id, status } of base.cases) {
    const c = now.get(id);
    if (status !== VerificationCaseStatus.PASSED || c?.status === VerificationCaseStatus.PASSED) continue;
    const failures = candidate.findings.filter((f) => f.caseId === id && f.kind === VerificationFindingKind.REPEATABLE_FAILURE);
    const onlyTarget =
      c?.origin === VerificationCaseOrigin.JOURNEY && failures.length > 0 && failures.every((f) => f.code === TARGET_NOT_FOUND);
    const list = c?.status !== VerificationCaseStatus.FAILED ? noAnswer : onlyTarget ? targetNotFound : regressions;
    list!.push({ id, why: failures[0]?.message });
  }
  const exitCode = regressions!.length > 0 ? 1 : targetNotFound!.length + noAnswer!.length > 0 ? 2 : 0;
  return { regressions: regressions!, targetNotFound: targetNotFound!, noAnswer: noAnswer!, exitCode };
}

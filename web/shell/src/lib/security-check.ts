// SPDX-License-Identifier: Apache-2.0
/**
 * What a catalog says about the security check of an entry (`security_scan`,
 * `workfort.armory.v1` catalog.proto). Nothing here ever turns a missing,
 * broken or unknown result into a pass. The words are the approved design's.
 */
import { CatalogSecurityScanSchema, SecurityScanSeverity, type CatalogSecurityScan, type SecurityScanFinding } from '@workfort/proto';
import { decodeWire } from './wire';

/** The `security_scan` of an entry; undefined when there is none that can be read. */
export function parseSecurityScan(raw: unknown): CatalogSecurityScan | undefined {
  if (raw === undefined || raw === null) return undefined;
  try {
    return decodeWire(CatalogSecurityScanSchema, raw);
  } catch {
    return undefined;
  }
}

export type SecurityResult = 'passed' | 'notes' | 'problem' | 'allowed' | 'unfinished' | 'unchecked';

export const RESULT_TEXT: Readonly<Record<SecurityResult, string>> = {
  passed: 'Passed',
  notes: 'Passed with notes',
  problem: 'Problem found',
  allowed: 'Allowed with a known problem',
  unfinished: 'Check did not finish',
  unchecked: 'Not checked yet',
};

/** An unknown `status` is no result, so it reads like a missing one. */
export function securityResult(scan: CatalogSecurityScan | undefined): SecurityResult {
  if (!scan) return 'unchecked';
  if (scan.waived) return 'allowed';
  if (scan.installsPaused || scan.status === 'failed') return 'problem';
  if (scan.status === 'passed') return 'passed';
  if (scan.status === 'advisories') return 'notes';
  return scan.status === 'inconclusive' ? 'unfinished' : 'unchecked';
}

/** Whether the source pauses new installs. Only the source decides that; what is installed stays. */
export const installsPaused = (scan: CatalogSecurityScan | undefined): boolean => scan?.installsPaused === true;

/** `unknown` is a severity that this version doesn't know: it must not look harmless. */
export type Weight = 'serious' | 'small' | 'unknown';

export function weightOf(severity: SecurityScanSeverity): Weight {
  switch (severity) {
    case SecurityScanSeverity.CRITICAL:
    case SecurityScanSeverity.HIGH:
      return 'serious';
    case SecurityScanSeverity.MEDIUM:
    case SecurityScanSeverity.LOW:
    case SecurityScanSeverity.INFO:
      return 'small';
    default:
      return 'unknown';
  }
}

/** One line of "What the security check found". All of it is untrusted plain text. */
export interface FoundItem {
  weight: Weight;
  summary: string;
  where: string;
  remedy?: string;
}

export const foundItem = (f: SecurityScanFinding): FoundItem => ({
  weight: weightOf(f.severity),
  summary: f.summary,
  where: [f.component, f.location].filter(Boolean).join(', '),
  remedy: f.remediation || undefined,
});

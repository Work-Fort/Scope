import { describe, expect, it } from 'vitest';
import { SecurityScanSeverity } from '@workfort/proto';
import { parseCatalog } from './app-catalog';
import { catalogOf, exampleApp } from './app-catalog.fixture';
import { DIGEST, SCANS } from './security-check.fixture';
import { RESULT_TEXT, foundItem, installsPaused, parseSecurityScan, securityResult, weightOf } from './security-check';

const textOf = (raw: unknown) => RESULT_TEXT[securityResult(parseSecurityScan(raw))];

describe('the result of a security check', () => {
  it.each([
    [SCANS.passed, 'Passed', false],
    [SCANS.notes, 'Passed with notes', false],
    [SCANS.problem, 'Problem found', true],
    [SCANS.high, 'Problem found', false],
    [SCANS.allowed, 'Allowed with a known problem', false],
    [SCANS.unfinished, 'Check did not finish', false],
    [undefined, 'Not checked yet', false],
  ])('%#: is %s', (raw, text, paused) => {
    expect([textOf(raw), installsPaused(parseSecurityScan(raw))]).toEqual([text, paused]);
  });

  it('never takes a missing, broken or unknown one for a pass', () => {
    for (const raw of [null, 'passed', 5, [], {}, { status: 'PASSED' }, { status: 'passed_mostly' }, { status: 5 }, { status: 'passed', findings: 'none' }]) {
      expect(textOf(raw), JSON.stringify(raw)).toBe('Not checked yet');
    }
    expect(textOf({ status: 'passed', installs_paused: true })).toBe('Problem found');
  });

  it('keeps an unknown severity apart from a small one', () => {
    const scan = parseSecurityScan({ status: 'failed', findings: [{ summary: 'New kind', severity: 'SECURITY_SCAN_SEVERITY_APOCALYPTIC' }] });
    expect(foundItem(scan!.findings[0]!).weight).toBe('unknown');
    expect(weightOf(SecurityScanSeverity.HIGH)).toBe('serious');
    expect(weightOf(SecurityScanSeverity.INFO)).toBe('small');
  });
});

describe('the security check in a catalog', () => {
  it('is read for apps and workflows, and a broken one drops neither', () => {
    const workflow = { id: 'release', name: 'release', label: 'Release check', entry_digest: DIGEST.two };
    const { catalog, warnings } = parseCatalog({
      ...catalogOf([
        { ...exampleApp(), entry_digest: DIGEST.one, security_scan: SCANS.problem },
        { ...exampleApp(), id: 'b', name: 'b', entry_digest: 'sha256:short', security_scan: 'passed' },
      ]),
      workflows: [{ ...workflow, security_scan: SCANS.notes }, { ...workflow, id: 'plain' }, { id: 5 }, null],
    });
    expect(warnings).toEqual([]);
    expect(catalog.apps.map((a) => [a.entry_digest, securityResult(a.security_scan)])).toEqual([[DIGEST.one, 'problem'], [undefined, 'unchecked']]);
    expect(catalog.apps[0]!.security_scan).toMatchObject({
      scannerVersion: '1.4.0', dbVersion: '2027-01-02T00:00:00Z', scannedAt: '2027-01-02T03:04:05Z', severityCounts: { critical: 1, medium: 1 },
    });
    expect(catalog.workflows!.map((w) => [w.id, w.entry_digest, securityResult(w.security_scan)])).toEqual([
      ['release', DIGEST.two, 'notes'], ['plain', DIGEST.two, 'unchecked'],
    ]);
  });
});

// Test fixture (not shipped): security checks as an Armory writes them (Proto's contract-tests/armory_security_scan_v1.json).

const none = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
const openssl = {
  code: 'CVE-2026-12345', category: 'vulnerability', severity: 'SECURITY_SCAN_SEVERITY_CRITICAL',
  summary: 'A crafted certificate can crash the process.', component: 'openssl@3.0.1', location: '/usr/lib/libssl.so.3',
  remediation: 'Update openssl to 3.0.7 or later.',
};
const small = { code: 'runs_as_root', category: 'configuration', severity: 'SECURITY_SCAN_SEVERITY_MEDIUM', summary: 'The container runs as root.' };

const scan = (over: Record<string, unknown>) => ({
  status: 'passed', scanner_version: '1.4.0', policy_version: '1.0.0', db_version: '2027-01-02T00:00:00Z',
  scanned_at: '2027-01-02T03:04:05Z', severity_counts: none, missing_coverage: [], waived: false, installs_paused: false, findings: [],
  ...over,
});

export const SCANS = {
  passed: scan({ missing_coverage: ['static_content'] }),
  notes: scan({ status: 'advisories', severity_counts: { ...none, medium: 1 }, findings: [small] }),
  problem: scan({ status: 'failed', severity_counts: { ...none, critical: 1, medium: 1 }, installs_paused: true, findings: [openssl, small] }),
  /** Serious, but the source doesn't pause new installs for it. */
  high: scan({ status: 'failed', severity_counts: { ...none, high: 1 }, findings: [{ ...openssl, severity: 'SECURITY_SCAN_SEVERITY_HIGH' }] }),
  allowed: scan({
    status: 'failed', severity_counts: { ...none, critical: 1 }, waived: true, findings: [openssl],
    waiver_disclosure: 'The vulnerable function is never called. A fixed version is planned.',
  }),
  unfinished: scan({ status: 'inconclusive', missing_coverage: ['sbom', 'vulnerabilities'] }),
};

export const DIGEST = { one: `sha256:${'a'.repeat(64)}`, two: `sha256:${'b'.repeat(64)}`, image: `sha256:${'1'.repeat(64)}` };

export const advisory = (over: Record<string, unknown> = {}) => ({
  advisory_id: 'CVE-2026-12345', advisory_version: 1, status: 'ADVISORY_STATUS_ACTIVE', entry_kind: 'CATALOG_ENTRY_KIND_CONTAINER_APP',
  entry_id: 'example-app', affected_entry_digests: [DIGEST.one], affected_content_digests: [],
  severity: 'SECURITY_SCAN_SEVERITY_CRITICAL', summary: 'A crafted certificate can crash the app. Update it.',
  published_at: '2027-01-02T03:04:05Z', updated_at: '2027-01-02T03:04:05Z', ...over,
});
export const feedOf = (...advisories: unknown[]) => ({ schema_version: 1, generated_at: '2027-01-02T03:04:05Z', advisories });

// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { fromJson, type JsonObject, type JsonValue } from '@bufbuild/protobuf';
import { MicrofrontendVerificationReportSchema, MicrofrontendVerificationSuiteSchema, VerificationOutcome } from '@workfort/proto';
import { describe, expect, it } from 'vitest';
import { fileSetDigest, isDigest } from './digest.ts';
import { CSP } from './fort.ts';
import { parseReport, parseRequest, parseStrict, reportOutcome } from './report.ts';
import { CHECK_NAMES, PROFILES, verificationSuite } from './suite.ts';

/** Proto's own vectors (contract-tests/scope_microfrontend_verification.json), copied unchanged. */
const vectors = JSON.parse(
  readFileSync(new URL('./testdata/scope_microfrontend_verification.json', import.meta.url), 'utf8'),
) as {
  file_sets: { id: string; files: { path: string; content: string }[]; digest: string | null }[];
  requests: { id: string; body: JsonValue }[];
  suites: { id: string; valid: boolean; suite: JsonObject }[];
  base_report: JsonObject;
  reports: { id: string; valid: boolean; outcome: string | null; changes: { path: (string | number)[]; value?: JsonValue }[] }[];
};

const bytes = (v: JsonValue) => Buffer.from(JSON.stringify(v));

function changed(changes: (typeof vectors.reports)[number]['changes']): JsonObject {
  const doc = structuredClone(vectors.base_report);
  for (const { path, value } of changes) {
    const last = path.at(-1) as string;
    const parent = path.slice(0, -1).reduce<any>((v, key) => v[key], doc);
    if (value !== undefined) parent[last] = value;
    else if (Array.isArray(parent)) parent.splice(Number(last), 1);
    else delete parent[last];
  }
  return doc;
}

describe('contract vectors of Proto', () => {
  it.each(vectors.file_sets.map((v) => [v.id, v] as const))('file set %s', (_, v) => {
    const digest = () => fileSetDigest(v.files.map((f) => [f.path, f.content] as const));
    if (v.digest === null) expect(digest).toThrow();
    else expect(digest()).toBe(v.digest);
  });

  it.each(vectors.requests.map((v) => [v.id, v] as const))('request %s', (_, v) => {
    expect(parseRequest(bytes(v.body)).schemaVersion).toBe(1);
  });

  const suites = vectors.suites.filter((s) => s.valid).map((s) => fromJson(MicrofrontendVerificationSuiteSchema, s.suite));
  it.each(vectors.reports.map((v) => [v.id, v] as const))('report %s', (_, v) => {
    const doc = changed(v.changes);
    const digest = (doc.verifier as JsonObject | undefined)?.suite_digest;
    const suite = suites.find((s) => s.suiteDigest === digest) ?? suites[0]!;
    const read = () => parseReport(bytes(doc), suite);
    if (v.valid) expect(VerificationOutcome[read().outcome]).toBe(v.outcome?.replace('VERIFICATION_OUTCOME_', ''));
    else expect(read).toThrow();
    if (v.outcome) {
      const outcome = reportOutcome(parseStrict(MicrofrontendVerificationReportSchema, bytes(doc)), suite);
      expect(VerificationOutcome[outcome!]).toBe(v.outcome.replace('VERIFICATION_OUTCOME_', ''));
    }
  });
});

describe('the suite that Scope publishes', () => {
  const suite = verificationSuite();
  it('demands every check on phone and desktop, in light and dark', () => {
    expect(suite.mandatoryCases).toHaveLength(PROFILES.length * CHECK_NAMES.length);
    expect(PROFILES.map((p) => `${p.width}-${p.scheme}`).sort()).toEqual(['1440-dark', '1440-light', '390-dark', '390-light']);
    expect(isDigest(suite.suiteDigest)).toBe(true);
  });
  it('has the checks and packages that schema_version 1 fixes', () => {
    const base = vectors.suites.find((s) => s.valid)!.suite;
    const fixed = new Set((base.mandatory_cases as JsonObject[]).map((c) => c.check));
    expect(new Set(suite.mandatoryCases.map((c) => c.check))).toEqual(fixed);
    expect(suite.sharedPackages).toEqual(expect.arrayContaining(['@voidable/ui', '@voidable/theme']));
  });
});

it('serves the shell with the policy of the desktop app', () => {
  const go = readFileSync(new URL('../../../go/scope/internal/loopback/loopback.go', import.meta.url), 'utf8');
  const policy = /^const csp = ((?:"[^"]*"(?: \+\n\t)?)+)/m.exec(go)![1]!;
  expect([...policy.matchAll(/"([^"]*)"/g)].map((m) => m[1]).join('')).toBe(CSP);
});

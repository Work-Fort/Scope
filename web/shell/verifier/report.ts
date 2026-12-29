// SPDX-License-Identifier: Apache-2.0
/**
 * Reads and judges verification reports by the rules at the top of
 * `workfort.scope.v1` microfrontend_verification.proto. The verifier puts its own
 * reports through them too, and writes none that a receiver would refuse.
 */
import { fromJson, toJson, type DescMessage, type JsonValue, type MessageShape } from '@bufbuild/protobuf';
import { reflect, type ReflectMessage } from '@bufbuild/protobuf/reflect';
import {
  MicrofrontendVerificationReportSchema,
  MicrofrontendVerificationRequestSchema,
  MissingCoverageReason,
  ShellChannel,
  VerificationCaseOrigin,
  VerificationCaseStatus,
  VerificationFindingKind,
  VerificationOutcome,
  type MandatoryVerificationCase,
  type MicrofrontendSubject,
  type MicrofrontendVerificationReport,
  type MicrofrontendVerificationRequest,
  type MicrofrontendVerificationSuite,
  type MicrofrontendVerifier,
  type VerificationCase,
} from '@workfort/proto';
import { isDigest, isRelativePath } from './digest.ts';

/** Whether every enum value in the message, at any level, is defined. */
function knownEnums(m: ReflectMessage): boolean {
  return m.fields.every((f) => {
    if (!m.isSet(f)) return true;
    if (f.fieldKind === 'enum') return f.enum.value[m.get(f)] !== undefined;
    if (f.fieldKind === 'message') return knownEnums(m.get(f));
    if (f.fieldKind === 'list' && f.listKind === 'message') {
      return [...m.get(f)].every((v) => knownEnums(v as ReflectMessage));
    }
    return true;
  });
}

/** Reads a message strictly: throws for an unknown field, an undefined enum value or wrong UTF-8. */
export function parseStrict<D extends DescMessage>(schema: D, bytes: Uint8Array): MessageShape<D> {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const message = fromJson(schema, JSON.parse(text) as JsonValue);
  if (!knownEnums(reflect(schema, message))) throw new Error(`${schema.typeName}: an enum value isn't defined`);
  return message;
}

/** The snake_case ProtoJSON of a message, as UTF-8. */
export const encode = <D extends DescMessage>(schema: D, message: MessageShape<D>): Buffer =>
  Buffer.from(`${JSON.stringify(toJson(schema, message, { useProtoFieldName: true }), null, 2)}\n`);

const optionalDigest = (s: string | undefined) => s === undefined || isDigest(s);

function validSubject(s: MicrofrontendSubject | undefined): boolean {
  if (!s) return false;
  const { artifact } = s;
  const artifactOk =
    artifact.case === 'image'
      ? artifact.value.platform !== '' &&
        isDigest(artifact.value.platformManifestDigest) &&
        optionalDigest(artifact.value.indexDigest)
      : artifact.case === 'bundleDigest' && isDigest(artifact.value);
  return artifactOk && isDigest(s.manifestDigest) && optionalDigest(s.journeysDigest) && optionalDigest(s.fixturesDigest);
}

const validVerifier = (v: MicrofrontendVerifier | undefined) =>
  v !== undefined &&
  v.shellVersion !== '' &&
  isDigest(v.shellDigest) &&
  v.shellChannel !== ShellChannel.UNSPECIFIED &&
  v.suiteVersion !== '' &&
  isDigest(v.suiteDigest) &&
  optionalDigest(v.verifierImageDigest);

const validRun = ({ run, target }: Pick<MicrofrontendVerificationRequest, 'run' | 'target'>) =>
  Boolean(run?.runId && run.attemptId) && (!target || Boolean(target.kind && target.id && target.revision));

/** Reads a request. Throws if it isn't a complete one. */
export function parseRequest(bytes: Uint8Array): MicrofrontendVerificationRequest {
  const q = parseStrict(MicrofrontendVerificationRequestSchema, bytes);
  if (q.schemaVersion !== 1) throw new Error(`the request has schema_version ${q.schemaVersion}, not 1`);
  if (!validRun(q) || !validSubject(q.subject) || !validVerifier(q.verifier)) throw new Error('the request is incomplete');
  return q;
}

const nanos = (t: { seconds: bigint; nanos: number } | undefined) =>
  t === undefined ? undefined : t.seconds * 1_000_000_000n + BigInt(t.nanos);
const unique = (ids: string[]) => ids.every((id) => id !== '') && new Set(ids).size === ids.length;

/** The check and the sorted kinds of evidence of each case, sorted by ID; undefined if incomplete or not unique. */
function mandatoryById(cases: MandatoryVerificationCase[]): string | undefined {
  const ok =
    unique(cases.map((m) => m.caseId)) &&
    cases.every((m) => m.check !== '' && m.evidenceKinds.length > 0 && unique(m.evidenceKinds));
  const lines = cases.map((m) => JSON.stringify([m.caseId, m.check, ...[...m.evidenceKinds].sort()]));
  return ok ? lines.sort().join('\n') : undefined;
}

/**
 * The outcome that follows from a report ("Outcome"), measured against a suite
 * that the caller trusts; undefined if the report breaks a rule of "Validity" other
 * than the last. `outcome` of the report itself isn't looked at.
 */
export function reportOutcome(
  r: MicrofrontendVerificationReport,
  suite: MicrofrontendVerificationSuite,
): VerificationOutcome | undefined {
  if (r.schemaVersion !== 1 || !validRun(r) || !validSubject(r.subject) || !validVerifier(r.verifier)) return undefined;
  const started = nanos(r.environment?.startedAt);
  const finished = nanos(r.environment?.finishedAt);
  if (!r.environment?.browserName || !r.environment.browserVersion) return undefined;
  if (started === undefined || finished === undefined || finished < started) return undefined;
  if (r.verifier?.suiteDigest !== suite.suiteDigest) return undefined;
  if (mandatoryById(r.mandatoryCases) !== mandatoryById(suite.mandatoryCases)) return undefined;

  const cases = new Map(r.cases.map((c) => [c.id, c]));
  const evidence = new Set(r.evidence.map((e) => e.id));
  const refersToCase = (id: string | undefined) => id === undefined || cases.has(id);
  const failures = r.findings.filter((f) => f.kind === VerificationFindingKind.REPEATABLE_FAILURE);
  const failed = r.cases.filter((c) => c.status === VerificationCaseStatus.FAILED);
  const gaps = (check: string) => r.missingCoverage.filter((m) => m.check === check);
  const isJourney = (c: VerificationCase) => c.origin === VerificationCaseOrigin.JOURNEY;

  const valid =
    unique(r.cases.map((c) => c.id)) &&
    r.cases.every((c) => c.check !== '' && c.origin !== 0 && c.status !== 0) &&
    r.missingCoverage.every((m) => m.check !== '' && m.reason !== 0 && !cases.has(m.caseId ?? '')) &&
    (r.cases.some((c) => c.check === 'source' && !isJourney(c)) || gaps('source').length > 0) &&
    (r.cases.some(isJourney) || gaps('journeys').length > 0) &&
    (r.subject?.journeysDigest !== undefined || !r.cases.some(isJourney)) &&
    gaps('journeys').every(
      (m) => (m.reason === MissingCoverageReason.NOT_DECLARED) === (r.subject?.journeysDigest === undefined),
    ) &&
    unique(r.evidence.map((e) => e.id)) &&
    r.evidence.every(
      ({ kind, caseId, object: o }) =>
        kind !== '' &&
        refersToCase(caseId) &&
        o !== undefined &&
        o.store !== '' &&
        isRelativePath(o.key) &&
        isDigest(o.digest) &&
        o.sizeBytes > 0n &&
        o.mediaType !== '',
    ) &&
    r.findings.every(
      (f) =>
        f.kind !== 0 &&
        f.code !== '' &&
        f.message !== '' &&
        refersToCase(f.caseId) &&
        f.evidenceIds.every((id) => evidence.has(id)),
    ) &&
    failures.every((f) => f.caseId !== undefined && f.tries >= 2 && f.seen === f.tries) &&
    r.cases.every((c) => failed.includes(c) === failures.some((f) => f.caseId === c.id)) &&
    suite.mandatoryCases.every((m) => {
      const c = cases.get(m.caseId);
      return c
        ? c.check === m.check && c.origin === VerificationCaseOrigin.SUITE
        : r.missingCoverage.some((x) => x.caseId === m.caseId);
    }) &&
    unique(r.sharedPackages.map((p) => p.name)) &&
    r.sharedPackages.every(
      (p) =>
        p.loaded.every((l) => l.version !== '') &&
        (p.loaded.length <= 1 || failed.some((c) => c.check === 'shared_packages')),
    );
  if (!valid) return undefined;

  if (failed.length > 0) return VerificationOutcome.FAILED;
  const widths = suite.mandatoryCases.map((m) => cases.get(m.caseId)?.viewportWidth);
  const complete =
    r.cases.every((c) => c.status === VerificationCaseStatus.PASSED) &&
    suite.sharedPackages.every((name) => r.sharedPackages.some((p) => p.name === name)) &&
    suite.mandatoryCases.every(
      (m) =>
        cases.has(m.caseId) &&
        m.evidenceKinds.every((k) => r.evidence.some((e) => e.caseId === m.caseId && e.kind === k)),
    ) &&
    widths.includes(390) &&
    widths.includes(1440) &&
    r.missingCoverage.every(
      (m) =>
        (m.check === 'source' && m.reason === MissingCoverageReason.SOURCE_UNAVAILABLE) ||
        (m.check === 'journeys' && m.reason === MissingCoverageReason.NOT_DECLARED),
    );
  return complete ? VerificationOutcome.PASSED : VerificationOutcome.INCONCLUSIVE;
}

/** Reads the bytes of a report. Throws if a receiver that trusts `suite` would refuse it. */
export function parseReport(bytes: Uint8Array, suite: MicrofrontendVerificationSuite): MicrofrontendVerificationReport {
  const report = parseStrict(MicrofrontendVerificationReportSchema, bytes);
  const outcome = reportOutcome(report, suite);
  if (outcome === undefined || outcome !== report.outcome) throw new Error('the report breaks the rules of its contract');
  return report;
}

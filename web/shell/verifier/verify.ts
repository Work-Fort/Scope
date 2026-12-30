// SPDX-License-Identifier: Apache-2.0
/** Runs one attempt and writes its report: `report.json`, and its evidence below `evidence/`. */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { create, equals } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import {
  MicrofrontendSubjectSchema,
  MicrofrontendVerificationReportSchema,
  MicrofrontendVerificationRequestSchema,
  MicrofrontendVerifierSchema,
  MissingCoverageReason,
  MissingVerificationCoverageSchema,
  ShellChannel,
  SharedPackageProvider,
  SharedPackageUseSchema,
  VerificationCaseOrigin,
  VerificationCaseSchema,
  VerificationCaseStatus,
  VerificationColorScheme,
  VerificationEnvironmentSchema,
  VerificationEvidenceSchema,
  VerificationFindingKind,
  VerificationFindingSchema,
  type MicrofrontendVerificationReport,
  type MicrofrontendVerificationRequest,
} from '@workfort/proto';
import { chromium } from '@playwright/test';
import { digestOf, fileSetDigest, readFiles, type FileSet } from './digest.ts';
import { HOME, type AppInfo } from './fort.ts';
import { readDeclaration, type Declaration } from './journeys.ts';
import { decodePng, difference } from './png.ts';
import { encode, parseReport, reportOutcome } from './report.ts';
import { runDiagnostics, runJourney, runSuite, type CheckResult, type Problem, type SessionInput, type Warning } from './session.ts';
import { readShellBuild, satisfies, type PackageUse, type ShellBuild } from './shared.ts';
import { caseId, CHECK_NAMES, PROFILES, SHARED_PACKAGES, verificationSuite, type Profile } from './suite.ts';

export interface Material {
  shell: FileSet;
  build: ShellBuild;
  files: FileSet;
  app: AppInfo;
  declaration: Declaration;
  request: Pick<MicrofrontendVerificationRequest, 'subject' | 'verifier'>;
}

export interface MaterialOptions {
  shellDir: string;
  bundleDir: string;
  manifestFile: string;
  channel: ShellChannel.STABLE | ShellChannel.CANDIDATE;
  /** Of the image that the verifier runs from, as the one who started it knows it. */
  verifierImageDigest?: string;
}

/** The app's name, label and route: from a service's `/ui/health`, or an entry of a catalog, which has no route. */
function readManifest(bytes: Buffer): AppInfo {
  const m = JSON.parse(bytes.toString()) as Record<string, unknown>;
  const { name, label = name, route = `/${String(name)}` } = m;
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,62}$/.test(name)) throw new Error('the manifest has no valid name');
  if (typeof label !== 'string' || label === '') throw new Error('the manifest has no valid label');
  if (typeof route !== 'string' || !/^\/[a-z0-9][a-z0-9._-]{0,62}$/i.test(route)) throw new Error('the manifest has no valid route');
  if (name === HOME.name || route === HOME.route) throw new Error(`"${name}" is the name of the verifier's own app`);
  return { name, label, route };
}

/** Reads what is to be tested and measures all of its digests. */
export function readMaterial(o: MaterialOptions): Material {
  const shell = readFiles(o.shellDir);
  const files = readFiles(o.bundleDir);
  const manifest = readFileSync(o.manifestFile);
  const build = readShellBuild(shell);
  if (!files.has('remoteEntry.js')) throw new Error(`${o.bundleDir} has no remoteEntry.js`);
  const declaration = readDeclaration(files);
  const suite = verificationSuite();
  return {
    shell,
    build,
    files,
    app: readManifest(manifest),
    declaration,
    request: {
      subject: create(MicrofrontendSubjectSchema, {
        artifact: { case: 'bundleDigest', value: fileSetDigest(files) },
        manifestDigest: digestOf(manifest),
        journeysDigest: declaration.journeysDigest,
        fixturesDigest: declaration.fixturesDigest,
      }),
      verifier: create(MicrofrontendVerifierSchema, {
        shellVersion: build.scope_version,
        shellDigest: fileSetDigest(shell),
        shellChannel: o.channel,
        suiteVersion: suite.suiteVersion,
        suiteDigest: suite.suiteDigest,
        verifierImageDigest: o.verifierImageDigest,
      }),
    },
  };
}

/** Throws unless the request asks for exactly this material: then nothing runs. */
export function checkRequest(request: MicrofrontendVerificationRequest, { request: measured }: Material): void {
  if (request.subject?.artifact.case === 'image') {
    throw new Error('the request names a container image, and this verifier takes only the files of a build (bundle_digest)');
  }
  if (!equals(MicrofrontendSubjectSchema, request.subject!, measured.subject!)) {
    throw new Error('the request names another subject than the files that are here');
  }
  if (!equals(MicrofrontendVerifierSchema, request.verifier!, measured.verifier!)) {
    throw new Error('the request names another shell or suite than the one that is here');
  }
}

export interface VerifyOptions {
  request: MicrofrontendVerificationRequest;
  material: Material;
  outDir: string;
  /** Name of the store, in the receiver's configuration, to which the evidence goes. */
  store: string;
  timeoutMs?: number;
  /** Chromium's own sandbox. Off only where it can't work and the app is trusted. */
  browserSandbox?: boolean;
  /** The output of an earlier attempt with another shell, to compare screenshots with. */
  baselineDir?: string;
  log?: (line: string) => void;
}

/** One case over its tries. */
interface Judged {
  status: VerificationCaseStatus;
  problems: Problem[];
  tries: number;
}

/** A failure counts only if every try had it; a mixed result is no answer. */
export function judge(tries: (CheckResult | undefined)[]): Judged | undefined {
  const ran = tries.filter((t) => t !== undefined);
  if (ran.length === 0) return undefined;
  const status = (s: VerificationCaseStatus, problems: Problem[] = []) => ({ status: s, problems, tries: tries.length });
  if (ran.length < tries.length) return status(VerificationCaseStatus.INCONCLUSIVE);
  if (ran.every((t) => t.status === 'passed')) return status(VerificationCaseStatus.PASSED);
  if (tries.length < 2 || !ran.every((t) => t.status === 'failed')) return status(VerificationCaseStatus.INCONCLUSIVE);
  const repeated = ran.at(-1)!.problems.filter((p) => ran.every((t) => t.problems.some((q) => q.code === p.code)));
  return repeated.length > 0 ? status(VerificationCaseStatus.FAILED, repeated) : status(VerificationCaseStatus.INCONCLUSIVE);
}

/** The warnings that every try had, as the last one has them. */
export function repeatedWarnings(tries: (CheckResult | undefined)[]): Warning[] {
  const ran = tries.filter((t) => t !== undefined);
  const same = (a: Warning, b: Warning) => a.code === b.code && a.selector === b.selector && a.message === b.message;
  return (ran.at(-1)?.warnings ?? []).filter((w) => ran.every((t) => t.warnings?.some((v) => same(v, w))));
}

/** Voidable's development checks, as a script for a page; undefined if they are for another version than the shell's. */
function devScript(build: ShellBuild): string | undefined {
  const require = createRequire(import.meta.url);
  const file = require.resolve('@voidable/ui/dev');
  let dir = dirname(file);
  while (!existsSync(join(dir, 'package.json'))) dir = dirname(dir);
  const { version } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version: string };
  if (version !== build.libraries['@voidable/ui']) return undefined;
  return `(() => {${readFileSync(file, 'utf8').replace(/^export \{[^}]*\};?\s*$/m, '')}\n})();`;
}

export async function verify(o: VerifyOptions): Promise<MicrofrontendVerificationReport> {
  const { request, material, outDir, log = () => {} } = o;
  checkRequest(request, material);
  if (existsSync(outDir) && readdirSync(outDir).length > 0) throw new Error(`${outDir} isn't empty`);
  const suite = verificationSuite();
  const baseline = o.baselineDir ? readBaseline(o.baselineDir, material) : undefined;
  const { declaration, build } = material;
  const startedAt = new Date();
  const timeout = AbortSignal.timeout(o.timeoutMs ?? 240_000);

  const report = create(MicrofrontendVerificationReportSchema, {
    schemaVersion: 1,
    run: request.run,
    target: request.target,
    subject: material.request.subject,
    verifier: material.request.verifier,
    mandatoryCases: suite.mandatoryCases,
  });
  const attempt = digestOf(JSON.stringify([request.run!.runId, request.run!.attemptId])).slice(7, 39);
  const keep = (id: string, kind: string, mediaType: string, bytes: Buffer, forCase: string) => {
    const key = `evidence/${attempt}/${id}`;
    mkdirSync(dirname(join(outDir, key)), { recursive: true });
    writeFileSync(join(outDir, key), bytes, { flag: 'wx' });
    report.evidence.push(
      create(VerificationEvidenceSchema, {
        id, kind, caseId: forCase,
        object: { store: o.store, key, digest: digestOf(bytes), sizeBytes: BigInt(bytes.length), mediaType },
      }),
    );
    return id;
  };
  const gap = (check: string, reason: MissingCoverageReason, detail?: string, id?: string) =>
    report.missingCoverage.push(
      create(MissingVerificationCoverageSchema, {
        check, reason, detail: detail?.slice(0, 1000), caseId: id,
      }),
    );
  const finding = (kind: VerificationFindingKind, p: Problem, more: { caseId?: string; tries?: number; evidenceIds?: string[] } = {}) =>
    report.findings.push(
      create(VerificationFindingSchema, {
        kind, code: p.code, message: p.message, selector: p.selector,
        caseId: more.caseId, tries: more.tries ?? 0, seen: more.tries ?? 0, evidenceIds: more.evidenceIds ?? [],
      }),
    );

  /** Adds a case with the evidence of its last try. */
  const addCase = (id: string, check: string, origin: VerificationCaseOrigin, profile: Profile, tries: (CheckResult | undefined)[]) => {
    const judged = judge(tries);
    if (!judged) return false;
    const last = tries.findLast((t) => t !== undefined)!;
    report.cases.push(
      create(VerificationCaseSchema, {
        id, check, origin,
        status: judged.status,
        viewportWidth: profile.width,
        viewportHeight: profile.height,
        colorScheme: profile.scheme === 'dark' ? VerificationColorScheme.DARK : VerificationColorScheme.LIGHT,
        route: last.route,
      }),
    );
    const details = tries.map((t) => t && {
      status: t.status, problems: t.problems, warnings: t.warnings?.map(({ shot: _, ...w }) => w), measured: t.measured,
    });
    const ids = [keep(`${id}/log.json`, 'log', 'application/json', Buffer.from(`${JSON.stringify(details, null, 1)}\n`), id)];
    for (const shot of last.screenshots) ids.push(keep(`${id}/${shot.name}.png`, 'screenshot', 'image/png', shot.png, id));
    for (const p of judged.problems.slice(0, 5)) {
      finding(VerificationFindingKind.REPEATABLE_FAILURE, p, { caseId: id, tries: judged.tries, evidenceIds: ids });
    }
    for (const { shot, ...w } of repeatedWarnings(tries)) {
      const own = shot ? [keep(`${id}/${shot.name}.png`, 'screenshot', 'image/png', shot.png, id)] : [];
      finding(VerificationFindingKind.VISUAL_SUGGESTION, w, { caseId: id, evidenceIds: [...own, ...ids] });
    }
    if (judged.status !== VerificationCaseStatus.PASSED) log(`${VerificationCaseStatus[judged.status]} ${id}: ${last.problems[0]?.message ?? 'see its log'}`);
    return true;
  };

  const browser = await chromium.launch({
    chromiumSandbox: o.browserSandbox ?? true,
    // Every request is answered by serveFort. Should one get past it, it finds no host.
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
    // Nothing else of what this process was given, such as a credential.
    env: Object.fromEntries(['PATH', 'HOME', 'LD_LIBRARY_PATH'].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : []))),
  });
  const packages: PackageUse[][] = SHARED_PACKAGES.map(() => []);
  let stoppedEarly = false;
  try {
    const input: SessionInput = {
      browser, build, shell: material.shell, signal: timeout,
      subject: { app: material.app, files: material.files, fixtures: declaration.fixtures },
    };
    const unanswered = new Set<string>();
    const runs = await Promise.all(
      PROFILES.map(async (profile) => {
        const first = await runSuite(input, profile);
        const tries = [first];
        const changed = CHECK_NAMES.some((c) => baseline?.changed(caseId(profile, c), first.checks[c]).length);
        const again = changed || CHECK_NAMES.some((c) => first.checks[c]?.status !== 'passed');
        if (again && !timeout.aborted) tries.push(await runSuite(input, profile));
        return { profile, tries };
      }),
    );
    for (const { profile, tries } of runs) {
      for (const check of CHECK_NAMES) {
        const id = caseId(profile, check);
        const results = tries.map((t) => t.checks[check]);
        if (!addCase(id, check, VerificationCaseOrigin.SUITE, profile, results)) {
          const reason = timeout.aborted ? MissingCoverageReason.TIMED_OUT : MissingCoverageReason.RUNNER_FAILED;
          gap(check, reason, tries.at(-1)!.stopped, id);
          continue;
        }
        // Only a change that every try shows.
        const changes = baseline ? results.map((r) => baseline.changed(id, r)) : [];
        for (const c of changes[0] ?? []) {
          if (changes.length > 1 && changes.every((list) => list.some((d) => d.name === c.name))) {
            finding(
              VerificationFindingKind.VISUAL_SUGGESTION,
              { code: 'visual_change', message: `${c.name}: ${(c.share * 100).toFixed(2)} % of the picture differs from the baseline` },
              { caseId: id, evidenceIds: [`${id}/${c.name}.png`] },
            );
          }
        }
      }
      for (const t of tries) {
        for (const line of (t.checks.network_errors?.measured as { without_fixture?: string[] } | undefined)?.without_fixture ?? []) unanswered.add(line);
      }
      SHARED_PACKAGES.forEach((name, i) => tries.forEach((t) => t.packages[name] && packages[i]!.push(t.packages[name])));
      if (tries.at(-1)!.stopped) log(`${profile.id} stopped early: ${tries.at(-1)!.stopped}`);
    }

    // Phone and desktop, light and dark: enough for journeys, without four runs of each.
    const forJourneys = PROFILES.filter((p) => p.id === 'desktop-light' || p.id === 'phone-dark');
    for (const journey of declaration.journeys) {
      await Promise.all(
        forJourneys.map(async (profile) => {
          const id = `${profile.id}/journey/${journey.id}`;
          const tries: (CheckResult | undefined)[] = [];
          let why = 'the time ran out';
          for (let i = 0; i < 2 && !timeout.aborted && tries.every((t) => t?.status !== 'passed'); i++) {
            tries.push(await runJourney(input, profile, journey).catch((e: Error) => void (why = e.message.slice(0, 500))));
          }
          if (!addCase(id, 'journey', VerificationCaseOrigin.JOURNEY, profile, tries)) {
            gap('journeys', timeout.aborted ? MissingCoverageReason.TIMED_OUT : MissingCoverageReason.RUNNER_FAILED, why, id);
          }
        }),
      );
    }
    if (!declaration.journeysDigest) gap('journeys', MissingCoverageReason.NOT_DECLARED);
    else if (declaration.problem) gap('journeys', MissingCoverageReason.RUNNER_FAILED, declaration.problem);
    if (declaration.problem) gap('fixtures', MissingCoverageReason.FIXTURE_UNAVAILABLE, declaration.problem);
    if (unanswered.size > 0) {
      gap('fixtures', MissingCoverageReason.FIXTURE_UNAVAILABLE, `No fixture answers ${[...unanswered].slice(0, 20).join(', ')}`);
    }
    gap('source', MissingCoverageReason.SOURCE_UNAVAILABLE, 'The verifier got a build, not its source: voidable check did not run');

    const dev = devScript(build);
    if (!dev) log("no component diagnostics: the verifier's @voidable/ui isn't the shell's version");
    else if (!timeout.aborted) {
      const lines = await runDiagnostics(input, PROFILES[0]!, dev).catch((e: Error) => {
        log(`no component diagnostics: ${e.message.split('\n')[0]}`);
        return [];
      });
      for (const message of lines) finding(VerificationFindingKind.COMPONENT_DIAGNOSTIC, { code: 'voidable_dev', message });
    }
    report.environment = create(VerificationEnvironmentSchema, {
      browserName: 'chromium',
      browserVersion: browser.version(),
      startedAt: timestampFromDate(startedAt),
      finishedAt: timestampFromDate(new Date()),
    });
  } catch (e) {
    stoppedEarly = true;
    throw e;
  } finally {
    await browser.close().catch((e: Error) => stoppedEarly || log(`the browser didn't close: ${e.message}`));
  }

  SHARED_PACKAGES.forEach((name, i) => {
    const measured = packages[i]!;
    if (measured.length === 0) return;
    const copies = new Map(measured.flatMap((m) => m.loaded).map((c) => [`${c.provider} ${c.version}`, c]));
    const failed = report.cases.some((c) => c.check === 'shared_packages' && c.status === VerificationCaseStatus.FAILED);
    // More copies in some tries only: that isn't measured, so the package has no entry and nothing passes.
    if (copies.size > 1 && !failed) return;
    const { requested } = measured[0]!;
    report.sharedPackages.push(
      create(SharedPackageUseSchema, {
        name, requested,
        loaded: [...copies.values()].map((c) => ({
          version: c.version,
          provider: c.provider === 'shell' ? SharedPackageProvider.SHELL : SharedPackageProvider.APP,
        })),
      }),
    );
    for (const c of copies.values()) {
      if (requested && c.provider === 'shell' && satisfies(c.version, requested) !== true) {
        finding(VerificationFindingKind.VERSION_WARNING, {
          code: 'shared_package_version',
          message: `The app asks for ${name} ${requested}, and the shell's ${c.version} ran`,
        });
      }
    }
  });

  const outcome = reportOutcome(report, suite);
  if (outcome === undefined) throw new Error('the verifier made a report that breaks its contract; nothing was written');
  report.outcome = outcome;
  const bytes = encode(MicrofrontendVerificationReportSchema, report);
  // As a receiver reads it.
  parseReport(bytes, suite);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'report.json'), bytes, { flag: 'wx' });
  return report;
}

/** The screenshots of an earlier attempt, by case. */
function readBaseline(dir: string, material: Material) {
  const report = parseReport(readFileSync(join(dir, 'report.json')), verificationSuite());
  if (!equals(MicrofrontendSubjectSchema, report.subject!, material.request.subject!)) {
    throw new Error('the baseline tested another app: compare the same build in two shells');
  }
  const pictures = new Map<string, Buffer>();
  for (const e of report.evidence.filter((x) => x.kind === 'screenshot')) {
    const bytes = readFileSync(join(dir, e.object!.key));
    if (digestOf(bytes) !== e.object!.digest) throw new Error(`the baseline's ${e.id} was changed`);
    pictures.set(e.id, bytes);
  }
  return {
    changed(id: string, result: CheckResult | undefined): { name: string; share: number }[] {
      return (result?.screenshots ?? []).flatMap(({ name, png }) => {
        const old = pictures.get(`${id}/${name}.png`);
        const share = old && !old.equals(png) ? difference(decodePng(old), decodePng(png)) : 0;
        return share > 0.001 ? [{ name, share }] : [];
      });
    },
  };
}

/** A request for a check by hand, without a coordinator. */
export const localRequest = (material: Material, runId: string, attemptId: string): MicrofrontendVerificationRequest =>
  create(MicrofrontendVerificationRequestSchema, { schemaVersion: 1, run: { runId, attemptId }, ...material.request });

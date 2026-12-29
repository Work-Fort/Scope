// SPDX-License-Identifier: Apache-2.0
/** The command of the verifier: docs/frontend/mfe-verifier.md. */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { equals } from '@bufbuild/protobuf';
import {
  MicrofrontendSubjectSchema,
  MicrofrontendVerificationRequestSchema,
  MicrofrontendVerificationSuiteSchema,
  ShellChannel,
  VerificationCaseStatus,
  VerificationFindingKind,
  VerificationOutcome,
} from '@workfort/proto';
import { isDigest } from './digest.ts';
import { encode, parseReport, parseRequest } from './report.ts';
import { verificationSuite } from './suite.ts';
import { localRequest, readMaterial, verify } from './verify.ts';

const USAGE = `Verify a microfrontend in the shell that Scope ships.

  cli.ts suite                    print the suite (workfort.scope.v1.MicrofrontendVerificationSuite)
  cli.ts request <material>       print a request for these files
  cli.ts run <material> --out DIR verify them; DIR gets report.json and evidence/
  cli.ts compare BASE CANDIDATE   list what works in BASE and not in CANDIDATE, two --out folders

<material>
  --shell DIR            production build of web/shell
  --bundle DIR           the app's UI build, with remoteEntry.js
  --manifest FILE        the app's manifest, such as its answer to /ui/health
  --channel NAME         stable (default) or candidate
  --verifier-image DIGEST

run also takes
  --request FILE         the request to carry out; without it a local run gets its own IDs
  --baseline DIR         an earlier --out folder, to report changed pictures
  --store NAME           store of the evidence in the receiver's configuration (default "local")
  --timeout SECONDS      for the whole attempt (default 240)
  --no-browser-sandbox   only for an app that you trust, where Chromium's sandbox can't start

Exit status: 0 passed (compare: no regression), 1 failed, 2 inconclusive, 3 nothing was verified.
`;

async function main(): Promise<number> {
  const { positionals, values: v } = parseArgs({
    allowPositionals: true,
    options: {
      shell: { type: 'string' },
      bundle: { type: 'string' },
      manifest: { type: 'string' },
      channel: { type: 'string', default: 'stable' },
      'verifier-image': { type: 'string' },
      request: { type: 'string' },
      baseline: { type: 'string' },
      out: { type: 'string' },
      store: { type: 'string', default: 'local' },
      timeout: { type: 'string', default: '240' },
      'no-browser-sandbox': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [command, ...rest] = positionals;
  if (v.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (command === 'suite') {
    process.stdout.write(encode(MicrofrontendVerificationSuiteSchema, verificationSuite()));
    return 0;
  }
  if (command === 'compare' && rest.length === 2) return compare(rest[0]!, rest[1]!);
  if (command !== 'request' && command !== 'run') throw new Error(`unknown command\n\n${USAGE}`);
  if (!v.shell || !v.bundle || !v.manifest) throw new Error('--shell, --bundle and --manifest are required');
  if (v.channel !== 'stable' && v.channel !== 'candidate') throw new Error('--channel is stable or candidate');
  if (v['verifier-image'] !== undefined && !isDigest(v['verifier-image'])) throw new Error('--verifier-image is no digest');
  const seconds = Number(v.timeout);
  if (!(seconds >= 1 && seconds <= 3600)) throw new Error('--timeout is a number of seconds from 1 to 3600');

  const material = readMaterial({
    shellDir: v.shell,
    bundleDir: v.bundle,
    manifestFile: v.manifest,
    channel: v.channel === 'stable' ? ShellChannel.STABLE : ShellChannel.CANDIDATE,
    verifierImageDigest: v['verifier-image'],
  });
  const local = () => localRequest(material, `local-${randomUUID()}`, randomUUID());
  if (command === 'request') {
    process.stdout.write(encode(MicrofrontendVerificationRequestSchema, local()));
    return 0;
  }
  if (!v.out) throw new Error('--out is required');
  const report = await verify({
    material,
    request: v.request ? parseRequest(readFileSync(v.request)) : local(),
    outDir: v.out,
    store: v.store,
    timeoutMs: seconds * 1000,
    browserSandbox: !v['no-browser-sandbox'],
    baselineDir: v.baseline,
    log: (line) => console.error(line),
  });
  for (const f of report.findings) {
    if (f.kind !== VerificationFindingKind.REPEATABLE_FAILURE) console.error(`${VerificationFindingKind[f.kind]} ${f.message}`);
  }
  for (const m of report.missingCoverage) console.error(`not covered: ${m.caseId ?? m.check}${m.detail ? `: ${m.detail}` : ''}`);
  const ok = report.cases.filter((c) => c.status === VerificationCaseStatus.PASSED).length;
  console.log(`${VerificationOutcome[report.outcome]}: ${ok} of ${report.cases.length} cases passed, ${join(v.out, 'report.json')}`);
  return report.outcome === VerificationOutcome.PASSED ? 0 : report.outcome === VerificationOutcome.FAILED ? 1 : 2;
}

/** The sweep of a proposed shell: what it breaks in an app that works today. */
function compare(baseDir: string, candidateDir: string): number {
  const read = (dir: string) => parseReport(readFileSync(join(dir, 'report.json')), verificationSuite());
  const [base, candidate] = [read(baseDir), read(candidateDir)];
  if (!equals(MicrofrontendSubjectSchema, base.subject!, candidate.subject!)) throw new Error('the two reports are about different builds');
  if (base.verifier!.shellDigest === candidate.verifier!.shellDigest) throw new Error('the two reports are about the same shell');
  const status = new Map(candidate.cases.map((c) => [c.id, c.status]));
  const worse = base.cases.filter((c) => c.status === VerificationCaseStatus.PASSED && status.get(c.id) !== VerificationCaseStatus.PASSED);
  const failed = worse.filter((c) => status.get(c.id) === VerificationCaseStatus.FAILED);
  console.log(`shell ${base.verifier!.shellVersion} -> ${candidate.verifier!.shellVersion}`);
  for (const p of candidate.sharedPackages) {
    const old = base.sharedPackages.find((q) => q.name === p.name);
    const versions = (use: typeof p | undefined) => use?.loaded.map((l) => l.version).join(' + ') || 'none';
    console.log(`${p.name} ${versions(old)} -> ${versions(p)}`);
  }
  for (const c of worse) {
    const why = candidate.findings.find((f) => f.caseId === c.id && f.kind === VerificationFindingKind.REPEATABLE_FAILURE);
    console.log(`${failed.includes(c) ? 'regression' : 'no answer'}: ${c.id}${why ? `: ${why.message}` : ''}`);
  }
  for (const f of candidate.findings) if (f.code === 'visual_change') console.log(`changed picture: ${f.caseId}: ${f.message}`);
  console.log(`${failed.length} regressions, ${worse.length - failed.length} cases without an answer`);
  return failed.length > 0 ? 1 : worse.length > 0 ? 2 : 0;
}

main().then(
  (status) => (process.exitCode = status),
  (e: Error) => {
    console.error(`nothing was verified: ${e.message.slice(0, 2000)}`);
    process.exitCode = 3;
  },
);

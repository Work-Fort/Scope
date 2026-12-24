<!-- SPDX-License-Identifier: Apache-2.0 -->
# `ghcr.io/work-fort/scope-build`

The image that Scope's web tests and screenshots run in as Nexus jobs, so that workers need no browsers and little
memory. It has:

- Node LTS and pnpm 10, installed by mise from `mise.toml`
- Playwright's Chromium and WebKit, in the version of `web/pnpm-lock.yaml`, with the system libraries and fonts that
  Playwright installs on Ubuntu 24.04
- Inter and JetBrains Mono, the first choice of Voidable's theme, so that screenshots look as designed
- a warm pnpm store for `web/`

It has no Rust, Go, Java or Android SDK: `MISE_ENABLE_TOOLS` limits mise to Node and pnpm, so `mise run` doesn't install
them either. Desktop and Android builds stay in GitHub CI and their own Nexus jobs. The image is public: **no secrets**.

## Builds

`.github/workflows/build-image.yml` runs when `mise.toml`, `web/pnpm-lock.yaml` (which also pins Playwright), the
`package.json` files or this directory change. A pull request builds the image and runs `mise run web:job` in it. On
`master` it also pushes `:<commit>` and `:latest`, and prints the reference with its digest in the run's summary.

Nexus accepts only an image with a digest, so **put the new reference in the profile after each build**. Until then jobs
still work: they download what the older image lacks.

## Running jobs

From a work item's own worker, on a pushed commit:

```sh
flow jobs run 'mise run web:job'     # typecheck, unit tests, browser tests, screenshots of the Access page
flow jobs run 'mise run web:test'    # one part
flow jobs run 'mise run web:e2e access.spec.ts'
```

Screenshots that are compared must come from the same job, because machines draw text differently. Give all the commands
in one call. For example, the Access page before and after a change:

```sh
flow jobs run \
  'git clone -q --depth 1 https://github.com/Work-Fort/Scope.git /tmp/base' \
  'ACCESS_SHOTS=$PWD/screenshots/base; export ACCESS_SHOTS; (cd /tmp/base && mise run web:e2e access.spec.ts)' \
  'ACCESS_SHOTS=$PWD/screenshots/head; export ACCESS_SHOTS; mise run web:e2e access.spec.ts'
flow jobs artifacts <job-id> -o /tmp/shots
```

The job keeps the files in `screenshots/`, as `screenshots.tar.gz`, if all its commands succeed.

## The Nexus profile

`scope-test`, listed first in `job_profiles` of the `scope-sdlc` instance's `runtime` config:

```json
{
  "runtime": "cloud:aws",
  "image": "ghcr.io/work-fort/scope-build:<commit>@sha256:<digest>",
  "repos": {"scope": "<URL of Scope's repository in Combine, where workers push>"},
  "params": {"script1": {"pattern": "^[A-Za-z0-9+/=]{0,200}$", "default": ""}},
  "steps": [{
    "name": "run",
    "argv": ["sh", "-c",
      "printf %s \"$1\" | base64 -d > /tmp/flow-job.sh && mkdir -p screenshots && sh /tmp/flow-job.sh && tar -czf screenshots.tar.gz screenshots",
      "flow-job",
      "{script1}{script2}{script3}{script4}{script5}{script6}{script7}{script8}{script9}{script10}{script11}{script12}{script13}{script14}{script15}{script16}"]
  }],
  "artifacts": ["screenshots.tar.gz"],
  "max_artifact_mib": 256,
  "max_job_artifacts_mib": 256,
  "cpus": 4,
  "memory_gib": 8,
  "disk_gib": 30,
  "timeout_min": 90
}
```

`params` needs `script1` to `script16`, all alike (Flow's README, "Jobs of workers"). `artifacts` names one archive that
always exists, because Nexus fails a job when a glob matches no file or matches a directory.
`timeout_min` includes the time a job waits for a machine.

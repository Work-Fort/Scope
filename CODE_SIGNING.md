# Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io/),
certificate by [SignPath Foundation](https://signpath.org/).

This policy covers the Windows builds of the WorkFort desktop app published
from this repository ([Work-Fort/Scope](https://github.com/Work-Fort/Scope)).

## Signed artifacts

Only these files are signed, and only when they are built by the
[`release-cli.yml`](.github/workflows/release-cli.yml) workflow on a
GitHub-hosted `windows-latest` runner, from a commit on the protected
`master` branch for the release tag that run creates:

| File | What it is |
|---|---|
| `workfort.exe` | the WorkFort desktop app (Windows x64), inside both installers |
| `workfort-desktop-windows-x64-setup.exe` | NSIS installer (per-user install) |
| `workfort-desktop-windows-x64.msi` | MSI installer (per-machine / managed deployment) |

The signed files are published on the
[GitHub Releases](https://github.com/Work-Fort/Scope/releases) page, and their
SHA-256 hashes are in that release's `SHA256SUMS`. Nothing built elsewhere
(local builds, forks, pull request builds) is signed with this certificate.
How the signing works is described in
[`docs/desktop-macos-windows.md`](docs/desktop-macos-windows.md#signpath-foundation).

## Team roles

| Role | Who |
|---|---|
| Committers and reviewers | Members of the [Work-Fort](https://github.com/Work-Fort) GitHub organization with write access to this repository |
| Approvers | Owners of the [Work-Fort](https://github.com/Work-Fort) GitHub organization |

- Every change reaches `master` through a reviewed pull request; this also
  applies to changes from automated contributors. Code from outside
  contributors is reviewed by a committer before it is merged.
- Releases are cut only by the release workflow on `master`: it tags the
  commit, builds the artifacts and submits the signing requests. Each signing
  request is approved by an approver in SignPath before anything is signed.
- Committers, reviewers and approvers must use multi-factor authentication
  for their GitHub and SignPath accounts.

## Privacy policy

This program will not transfer any information to other networked systems
unless specifically requested by the user or the person installing or
operating it.

In particular, the WorkFort desktop app connects to a remote fort only when
the user configures one and signs in to it, contacts a model provider's
sign-in service only when the user starts that sign-in, and downloads
optional agent command-line tools only when the user selects them. It does
not send telemetry or usage data.

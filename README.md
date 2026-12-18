# Scope

Scope is the WorkFort app shell: the WorkFort desktop app (`workfort`, built
with Tauri from `src-tauri/` and `web/shell/`) and the headless service
shell/proxy (`workfort-server`).

## Install

Builds for Linux, macOS and Windows are published on the
[GitHub Releases](https://github.com/Work-Fort/Scope/releases) page, with
install instructions in each release's notes. On Arch Linux, install the
`workfort` package from the AUR.

## Code signing

Windows builds: free code signing provided by
[SignPath.io](https://about.signpath.io/), certificate by
[SignPath Foundation](https://signpath.org/). See
[`CODE_SIGNING.md`](CODE_SIGNING.md) for the code signing policy and the
privacy statement, and
[`docs/desktop-macos-windows.md`](docs/desktop-macos-windows.md) for how the
desktop installers are built and signed.

## License

Apache License 2.0; see [`LICENSE.md`](LICENSE.md).

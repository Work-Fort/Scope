# Scope

Scope is the WorkFort app shell: the WorkFort desktop app (`workfort`), the
Android app (`android/`) and the headless service shell/proxy
(`workfort-server`). They share a Go core ([`go/scope`](go/scope/README.md)) and
the web shell (`web/shell/`). [`packaging/`](packaging/README.md) builds the packages.
[`extensions/chrome/`](extensions/chrome/README.md) is the browser extension that
shares one tab with an agent.

## Install

Builds for Linux, macOS and Windows are published on the
[GitHub Releases](https://github.com/Work-Fort/Scope/releases) page, with
install instructions in each release's notes. On Arch Linux, install the
`workfort` package from the AUR.

## Running in the background

The desktop app has a top-bar / system tray icon (Omarchy and other Waybar
setups show it through the StatusNotifierItem tray module; macOS in the menu
bar; Windows in the notification area). Its menu shows or hides the window,
summarises the signed-in forts, opens Settings, reloads the window and quits
WorkFort. **Reload window** also works when the window is blank or no longer
takes clicks. On macOS and Windows clicking the icon shows or hides the window.

- **Settings > General > Keep running in the tray:** closing the window hides
  it to the tray, and notifications and Local WorkFort keep running. Off by
  default: closing quits. Quit from the tray menu.
- **`workfort --background`** (alias `--minimized`) starts hidden in the tray
  without taking focus; closing the window then always hides it. Starting
  `workfort` again shows the running instance.
- **Arch Linux:** the package ships a `systemd --user` service that starts
  `workfort --background` with the graphical session and stops with it. It is
  not enabled on install; opt in with:

  ```sh
  systemctl --user enable --now workfort
  ```

  `systemctl --user disable --now workfort` turns it off again. Quit from the
  tray stops the service until the next login.

## Approving an agent's `sudo` commands (Linux)

An optional root service lets agent accounts ask for one command at a time,
which an admin of the machine approves on a desktop notification or in a window
of WorkFort. A machine can also take answers signed on an admin's other desktop.
It is off until you set it up; see
[`docs/sudo-approver.md`](docs/sudo-approver.md).

## Letting a Fort manage a computer (Linux)

A Fort with Devices can keep a computer up to date: Settings > Forts > This
computer, or `sudo workfort-device enroll` on a server. Only that Fort can
release it again; see [`docs/workfort-device.md`](docs/workfort-device.md).

## Updates

The desktop app checks GitHub for a newer stable release shortly after it
starts and every 6 hours (no other data is sent; offline and rate-limited
checks fail silently). When one is out, a dismissible card says so, the tray
menu gains **Update available (vX.Y.Z)…**, and **Settings > About > Updates**
shows the release notes and how to update: the installer for an app that was
downloaded, or `paru -S workfort` (`yay` without `paru`) on Arch Linux and
distributions made from it. Where WorkFort knows neither, it shows only the
release notes. **Check for updates** there checks right away. Dismissing the card hides it until the next release.

An upgrade while WorkFort runs, for example in the tray, replaces only the file
on disk. WorkFort notices within a minute, or when its window is opened, and
offers **Restart** in a card and **Restart WorkFort (updated)** in the tray menu.

## Code signing

Windows builds: free code signing provided by
[SignPath.io](https://about.signpath.io/), certificate by
[SignPath Foundation](https://signpath.org/). See
[`CODE_SIGNING.md`](CODE_SIGNING.md) for the code signing policy and the
privacy statement, and
[`docs/desktop-macos-windows.md`](docs/desktop-macos-windows.md) for how the
desktop installers are built and signed.

## License

Apache License 2.0; see [`LICENSE.md`](LICENSE.md). The licenses of the Go modules
and npm packages in the programs are in [`THIRD-PARTY-NOTICES.txt`](THIRD-PARTY-NOTICES.txt).

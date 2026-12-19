# Scope

Scope is the WorkFort app shell: the WorkFort desktop app (`workfort`, built
with Tauri from `src-tauri/` and `web/shell/`) and the headless service
shell/proxy (`workfort-server`).

## Install

Builds for Linux, macOS and Windows are published on the
[GitHub Releases](https://github.com/Work-Fort/Scope/releases) page, with
install instructions in each release's notes. On Arch Linux, install the
`workfort` package from the AUR.

## Running in the background

The desktop app has a top-bar / system tray icon (Omarchy and other Waybar
setups show it through the StatusNotifierItem tray module; macOS in the menu
bar; Windows in the notification area). Its menu shows or hides the window,
summarises the signed-in forts, opens Settings and quits WorkFort. On macOS and
Windows clicking the icon shows or hides the window.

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

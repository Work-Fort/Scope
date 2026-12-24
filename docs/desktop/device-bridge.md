# Scope Device Bridge (USB phones for cluster VMs and local containers)

Scope Desktop forwards USB-attached Android phones (ADB) to the fort, so a VM
or job in the cluster, or a container of a single-host WorkFort, can use the
phone as if it were plugged in locally. The host needs no `adb` install and no
libusb: the USB side is pure Rust (`nusb`, `src-tauri/src/device_bridge/usb_adb.rs`).

## How it works

- **Cluster (Nexus):** Scope keeps one outbound WebSocket to the fort's Nexus
  (`WS /v1/remote-devices/connect`, found through Pylon discovery,
  authenticated with the Fort OIDC bearer). It registers the attached phones
  (full list on connect and on every plug / unplug). Nexus leases a phone to a
  VM or job and opens a byte stream over the socket; Scope claims the phone's
  ADB interface, resets its endpoints (so `adbd` accepts a fresh `CNXN`
  without replugging) and relays the raw ADB bytes. Wire contract:
  `src-tauri/src/device_bridge/tunnel.rs`.
- **Single host (Docker / Podman):** set `WORKFORT_DEVICE_BRIDGE_LISTEN` to an
  address before starting Scope, e.g. the host gateway the containers see:

  ```sh
  WORKFORT_DEVICE_BRIDGE_LISTEN=172.17.0.1:15555 workfort
  ```

  Inside the container: `adb connect 172.17.0.1:15555` (or
  `host.docker.internal:15555` / `host.containers.internal:15555`). Each TCP
  connection gets the first attached phone that has no active stream. Use
  `127.0.0.1:<port>` for containers on the host network. The phone still asks
  to authorize the container's adb key the first time.

A phone carries one stream at a time, whether through Nexus or the local
listener.

## Kill-switch

Settings > General > "Share USB phones with the fort", and the tray menu's
"Turn Off Device Bridge", turn the bridge off at once: the WebSocket closes
(Nexus revokes every lease), the local listener stops, and the USB interfaces
are released. The choice is remembered (`device-bridge.json` in the app config
directory); the bridge is on by default. Tauri commands:
`get_device_bridge_status`, `set_device_bridge_enabled`; event:
`workfort://device-bridge-status`.

## When a phone can't be used

Nexus only learns why the stream closed: `unplugged`, `busy` (the phone is in use
on this computer) or `error`. The details are on the phone's row in Settings >
General, until the phone answers again, is unplugged, or the bridge is turned
off, and in the log file with the USB endpoint and the exact error:

- "Another program is using this phone (for example adb on this computer). Close
  it to share the phone.": a program such as a host `adb server` holds the ADB
  interface. The tray menu says so too. On Linux, Scope sees this without
  claiming the phone (the interface's driver in sysfs is `usbfs`), so the phone
  is marked before anyone leases it, and the message goes away once the program
  lets go. On macOS and Windows it appears when a stream can't open the phone,
  and goes away when a later one can. Nexus gets the same mark (`busy` on the
  device in `register`).
- "Can't open the phone: ...": opening or claiming the USB interface failed. On
  Linux, "permission denied" means the udev rules below are missing.
- "Lost the connection to the phone: ...": the interface opened, but a USB
  transfer failed or the data from the fort was not ADB.

Settings > About shows the path of the log file (`workfort.log`, info level,
rotated at 2 MiB) and "Copy diagnostics" includes it.

## Linux: USB permissions

Scope opens the phone through usbfs as the desktop user. Most distributions
grant the logged-in user access to Android phones through `uaccess` rules
(systemd's `70-uaccess.rules` plus the `android-udev` package on Arch). If the
phone is not listed, add a rule such as
`/etc/udev/rules.d/51-android.rules`:

```
SUBSYSTEM=="usb", ENV{ID_USB_INTERFACES}=="*:ff4201:*", TAG+="uaccess"
```

then `sudo udevadm control --reload && sudo udevadm trigger`, and replug the
phone. A host `adb server` that holds the phone keeps Scope from claiming it
(see above): stop it with `adb kill-server`.

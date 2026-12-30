# Scope Device Bridge (USB phones, serial ports and browsers for cluster VMs, phones for local containers)

Scope Desktop forwards USB-attached Android phones (ADB) to the fort, so a VM
or job in the cluster, or a container of a single-host WorkFort, can use the
phone as if it were plugged in locally. The host needs no `adb` install and no
libusb: the USB side is `go/scope/internal/devicebridge`. On macOS the
bridge is not in the app: its USB side isn't written, and only the build tag
`macos_device_bridge` includes the rest.

## How it works

- **Cluster (Nexus):** Scope keeps one outbound WebSocket to the fort's Nexus
  (`WS /v1/remote-devices/connect`, found through Pylon discovery,
  authenticated with the Fort OIDC bearer). It registers the attached phones
  (full list on connect and on every plug / unplug). Nexus leases a phone to a
  VM or job and opens a byte stream over the socket; Scope claims the phone's
  ADB interface and relays the raw ADB bytes; the client's `CNXN` starts a
  fresh session without replugging. An open that takes over 4 seconds fails,
  and one whose stream Nexus closes is cancelled. Wire contract:
  `go/scope/internal/devicebridge/tunnel.go`.
- **Single host (Docker / Podman):** set `WORKFORT_DEVICE_BRIDGE_LISTEN` to an
  address before starting Scope, e.g. the host gateway the containers see:

  ```sh
  WORKFORT_DEVICE_BRIDGE_LISTEN=172.17.0.1:15555 workfort
  ```

  Then lend the phone to "Local containers" in the Lend dialog. A connection
  doesn't say who it is from, so without that loan the listener answers nobody.
  The loan lives in Scope only: it ends when its time is over or it is taken back,
  when the phone is unplugged or leased by the fort, when the bridge is turned
  off, and when Scope quits. Serial ports are never on this listener.

  Inside the container: `adb connect 172.17.0.1:15555` (or
  `host.docker.internal:15555` / `host.containers.internal:15555`). Each TCP
  connection gets the first phone lent this way that has no active stream. Use
  `127.0.0.1:<port>` for containers on the host network. The phone still asks
  to authorize the container's adb key the first time.

A phone carries one stream at a time, whether through Nexus or the local
listener.

## Leases and streams

`go/scope/internal/devicebridge/fence.go` follows "Lease fence" and "Stream
binding" in Proto's `remote_device_tunnel.proto`, and its test runs Proto's own
sequences (`testdata/lease_fence.json`, copied from
`contract-tests/nexus_remote_device_lease.json`).

- A device is its kind and serial together. A phone's lease or allow-list never
  counts for a serial port or a browser with the same serial.
- Only `lease_updated` makes a lease current. Its `lease_generation` only goes up;
  a lease that ended, was replaced or lost its device never comes back.
- `stream_open` must name the kind, lease, generation and recipient of the current
  lease, and the recipient can't be the lender. Anything else is answered with
  `stream_close`, reason `stale_binding`, before the device is touched.
- An older Nexus sends no binding. That is accepted for phones only, while a lease
  is current, and no longer once the connection has seen a generation or a binding.

## Serial ports

Attached serial ports are registered next to the phones, with the kind `serial`,
and are lent the same way (`go/scope/cmd/scope-desktop/serialports.go`). A stream
is an RFC 2217 session (`go/scope/internal/serialbridge`): in the VM, for example
pyserial's `rfc2217://<endpoint>`. The port is opened for Scope alone, for as long
as the stream lasts.

The serial is the adapter's own ID (vendor, product, serial number). An adapter
without one, or with the same one as another, gets an ID for this session. Its row
says so, it has no allow-list, and "Until I revoke it" isn't offered. Scope doesn't
offer to bind to the USB socket (`PhysicalPortID`) yet.

On Linux the row names the program that has the port open, such as "screen (PID
812) is using this serial port." Scope looks every 10 seconds, and when a stream
can't open the port.

## Browsers

Browsers have the kind `browser` and are lent like phones
(`go/scope/cmd/scope-desktop/browsers.go`). A stream speaks `workfort.scope.v1`
(`browser_bridge.proto`) in binary Protobuf; in the VM, `scope-browser` is the other
end. There are two sorts:

| | Isolated Chrome | Shared tab |
|---|---|---|
| What | a Chrome with an empty profile, `internal/browserbridge` | a tab of the user's own Chrome, through the extension ([`PROTOCOL.md`](../../extensions/chrome/PROTOCOL.md)) |
| Is a device | while its grant holds: for the session, until a time however far away, or until revoked | from "Share this tab" until the share ends |
| Serial | the grant's ID, so an allow-list lasts | made up for the share (`session_only`): no allow-list, and nobody can open it again after the share |
| After a lost stream | the next one gets the same tab; Chrome starts again if it was closed | the next one gets the same tab, while it is shared |

The end of a lease cancels what runs at once, and leaves the tab. Every stream has a
`session_generation` above all before it, also after a restart; for shared tabs
`browser-generation` in the data directory keeps it. The grants are in
`browser-grants.json` there.

Sharing a tab allows the actions of the protocol on the website that it shows. Another
website, a popup or a file needs the user's approval. The approvals exist in Go only
(`sharedTabs`, `browserbridge.Manager`) until there is a screen for them. They must not
become commands of the main page, as every service's interface can call those. Until
then a step to another website stays blocked, and no isolated browser can be set up.

The isolated Chrome doesn't work on Windows yet. On macOS neither sort is there, as the
bridge is off.

### How Chrome reaches the app

Chrome starts a program named in a manifest and talks to it on stdin and stdout. A
manifest's `path` can't have arguments, but Chrome, Chromium, Brave and Edge pass the
extension's origin (`chrome-extension://…/`) as the first one. So the manifest names
the application itself, without a script in between, and the application looks for that
argument before anything else. `-native-messaging-host` does the same by hand.

That process opens no window. It connects to the application that runs, over a socket
(mode 0600, in `$XDG_RUNTIME_DIR` or the config directory) or on Windows a pipe that
only the user can open, and passes whole messages on. Nothing listens on a TCP port. If
no application runs, it ends without writing anything, and the extension says so. Its
log goes to stderr.

The application writes the manifests at each start when the release build names the
extension (`-ldflags "-X main.extensionID=…"`). For another one, such as an unpacked
extension:

```sh
workfort -install-browser-host <extension ID>
workfort -uninstall-browser-host
```

## Lending a phone

The person who shares a phone decides who may use it, without any Nexus
capability. Each phone has a row in Settings > General and a submenu in the tray
menu, with who has it and until when:

- **Lend to…** opens a dialog: an agent or a running job, and how long. From the
  tray it opens in the window.
- **Extend…** adds time to the current end, or takes the end away. The tray also
  has "Extend by 1 Day", or whatever the default loan duration is. A loan without
  an end has neither.
- **Take back** ends the loan at once.

The durations are "This session" (when unset), 30 minutes, 1 hour, 4 hours,
1 day, "Custom" and "Until I revoke it". A custom one has no maximum. On the wire
(`LeaseRemoteDeviceRequest`, `ExtendRemoteDeviceLeaseRequest`) a length is
`ttl_sec`, or `expires_at` when an int32 can't hold it, and "This session" and
"Until I revoke it" are both `until_revoked`: Nexus ends every lease when the
tunnel, the VM's run or the job ends, and Scope doesn't lend again by itself
afterwards. A request without a duration is never sent.

Settings > General > "Default loan duration" is what both dialogs start with and
what the tray's quick extend adds (a day if the setting has no minutes). It has
the choices above except "Custom" and is a synced preference
(`defaultLoanMinutes` in the `scope` namespace: minutes, `session` or
`until_revoked`; `web/shell/src/lib/loan-duration.ts`). The window hands it to the
tray (`set_default_loan_minutes`), which keeps a copy in `desktop-prefs.json`.

The lease calls are in `go/scope/internal/devicebridge/lending.go` (commands
`lend_device`, `extend_device_loan`, `take_back_device`), for Settings and the
tray alike. The new state comes back over the tunnel (`lease_updated`). The tray
asks the window for a dialog, or to show an error, with
`workfort://device-bridge-request`.

Agents come from Hive and their VMs and the jobs from Nexus
(`web/shell/src/lib/lending.ts`):

- **Who is listed:** agents of the teams where the user has `agent:read` or
  `agent:manage`. `GET /v1/agents` without a team needs that right for every
  team, so for other users each team is asked on its own.
- **Agents that are asleep** have no running VM. Lending wakes them first
  (`agent:wake` or `agent:manage` on the team) and waits until the VM runs,
  because Nexus also accepts a VM that is stopped, from which the phone can't be
  reached. Users without the right see that they may not wake the agent.
- **The loan ends early** when the VM stops, so also when the agent goes back to
  sleep, and when the job ends.

Nexus also lets others with `device:use` or `device:attach` lease a phone, if
its authorizer allows it. Hive's authorizer asks for the owner's allow-list;
without an authorizer Nexus allows every such request. Such a lease reads
"Leased by", not "Lent to", and the owner can take it back too.

## Allowing agents and teams

A loan is for one agent or job and ends. The allow-list is for those that may use
a phone on their own whenever it is shared. Under each phone in Settings >
General, "Allowed agents & teams" names them, and **Allow access…** or **Edit
access…** changes the list: search the agents and teams, add or remove them, and
save. Removing everyone leaves the phone to its owner. It is the same list as
`hive devices grants` in a terminal.

Hive keeps the list under the phone's kind and hardware serial
(`/v1/me/devices/{kind}/{serial}/grants`), not Nexus's device ID, so it stays
when the phone is unplugged and can be changed while it isn't shared. Saving
replaces the whole list (`PUT`, at most 256 entries), or removes it when it is
empty (`DELETE`). The code is in `web/shell/src/lib/device-grants.ts` and
`web/shell/src/components/device-access.tsx`.

## Kill-switch

Settings > General > "Share USB phones with the fort", and the tray menu's
"Turn Off Device Bridge", turn the bridge off at once: the WebSocket closes
(Nexus revokes every lease), the local listener stops, and the USB interfaces
are released. The choice is remembered (`device-bridge.json` in the app config
directory); the bridge is on by default.

With more than one fort, the phones are shared with the fort that was shown when
sharing was turned on (`device-bridge-fort` in the same directory; at first
`default`). Opening another fort changes nothing about that: turn sharing off and
on there to move it, which cuts every connection to the earlier fort first.
Removing the fort turns sharing off. Commands:
`get_device_bridge_status`, `set_device_bridge_enabled`; event:
`workfort://device-bridge-status`.

## When a phone can't be used

Nexus only learns why the stream closed: `unplugged`, `busy` (the phone is in use
on this computer) or `error`. The details are on the phone's row in Settings >
General, until the phone answers again, is unplugged, or the bridge is turned
off, and in the log file with the USB endpoint and the exact error:

- "Another program is using this phone (for example adb on this computer). Close
  it to share the phone.": a program such as a host `adb server` holds the ADB
  interface. The phone's submenu in the tray says so too. On Linux, Scope sees this without
  claiming the phone (the interface's driver in sysfs is `usbfs`), so the phone
  is marked before anyone leases it, and the message goes away once the program
  lets go. On macOS and Windows it appears when a stream can't open the phone,
  and goes away when a later one can. Nexus gets the same mark (`busy` on the
  device in `register`). On Linux the message names the program when Scope can
  find it, such as "adb (PID 2034697) is using this phone. Close it to share the
  phone.": it looks in `/proc/<pid>/fd` for who has the phone's device file open.
  It can't see programs of other users, such as root. When several programs have
  the file open, adb is named, or nobody if adb isn't one of them. Nexus does not
  get the name.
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

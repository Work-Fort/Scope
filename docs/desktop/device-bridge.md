# Scope Device Bridge (USB phones, serial ports, browsers and shells for cluster VMs, phones for local containers)

Scope Desktop forwards USB-attached Android phones (ADB) to the fort, so a VM
or job in the cluster, or a container of a single-host WorkFort, can use the
phone as if it were plugged in locally. The host needs no `adb` install and no
libusb: the USB side is `go/scope/internal/devicebridge`. On macOS the
app shares [shells](#shells) only: the USB side isn't written, and only the build tag
`macos_device_bridge` includes the rest.

## How it works

- **Cluster (Nexus):** Scope keeps one outbound WebSocket to the fort's Nexus
  (`WS /v1/remote-devices/connect`, found through Pylon discovery,
  authenticated with the Fort OIDC bearer) while a shared device is attached. It
  registers the phones that the user shares (full list on connect and on every change). Nexus leases a phone to a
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

  Then, without a fort that has the phone, press **Share locally** on the phone's row
  in Settings > Sharing. A connection doesn't say who it is from, so until then the
  listener answers nobody. This lives in Scope only: it ends with **Stop local
  share**, when the phone is unplugged, turned off or leased by the fort, when
  phones are turned off, and when Scope quits. Serial ports are never on this listener.

  Inside the container: `adb connect 172.17.0.1:15555` (or
  `host.docker.internal:15555` / `host.containers.internal:15555`). Each TCP
  connection gets the first phone shared this way that has no active stream. Use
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

Serial ports that the user shares are registered next to the phones, with the kind
`serial` (`go/scope/cmd/scope-desktop/serialports.go`). A stream
is an RFC 2217 session (`go/scope/internal/serialbridge`): in the VM, for example
pyserial's `rfc2217://<endpoint>`. The port is opened for Scope alone, for as long
as the stream lasts.

The serial is the adapter's own ID (vendor, product, serial number). An adapter
without one, or with the same one as another, gets an ID for this session
(`session_only`), and who can use it is kept until the share ends. Scope doesn't
offer to bind to the USB socket (`PhysicalPortID`) yet.

On Linux the row names the program that has the port open, such as "screen (PID
812) is using this serial port." Scope looks every 10 seconds, and when a stream
can't open the port.

## Browsers

Browsers have the kind `browser` and are shared like phones
(`go/scope/cmd/scope-desktop/browsers.go`). A stream speaks `workfort.scope.v1`
(`browser_bridge.proto`) in binary Protobuf; in the VM, `scope-browser` is the other
end. Without `--endpoint` and `NEXUS_DEVICE_BROWSER` it reads on every run Nexus's list
of what is lent to the VM (`remote_device_endpoints.proto`), so it also finds a browser
that was lent after the VM started. It never chooses among several. There are two sorts:

| | Isolated Chrome | Shared tab |
|---|---|---|
| What | a Chrome with an empty profile, `internal/browserbridge` | a tab of the user's own Chrome, through the extension ([`PROTOCOL.md`](../../extensions/chrome/PROTOCOL.md)) |
| Is a device | while its grant holds: for the session, until a time however far away, or until revoked | from "Share this tab" until the share ends |
| Serial | the grant's ID, so an allow-list lasts | made up for the share (`session_only`): who can use it is forgotten with the share, and nobody can open it again after that |
| After a lost stream | the next one gets the same tab; Chrome starts again if it was closed | the next one gets the same tab, while it is shared |

The end of a lease cancels what runs at once, and leaves the tab. Every stream has a
`session_generation` above all before it, also after a restart; for shared tabs
`browser-generation` in the data directory keeps it. The grants are in
`browser-grants.json` there.

Sharing a tab allows the actions of the protocol on the website that it shows. Another
website, a popup or a file needs the user's approval. The approvals exist in Go only
(`sharedTabs`, `browserbridge.Manager`). They must not become commands of the main page,
as every service's interface can call those.

When a page leads to another website or wants a popup, in a shared tab or an isolated
Chrome, the window "Browser Request - WorkFort" comes to the front and asks
(`go/scope/cmd/scope-desktop/browserrequest.go`, `web/shell/src/browser-request`). It has
a server, a cookie and a token of its own (`loopback.StartApproval`), and only it has the
`browser_request_*` commands. "Allow this website" lets the step go on, and "Don't allow"
or closing the window gives it up. "Allow any website", in the menu, asks once more and
then allows every website: for a shared tab until the share ends, for an isolated Chrome
as long as its grant lasts. Each answer names the step that the user saw, so it never
counts for another one. The window closes when the step is gone, shows a newer step of the
same browser in its place, and asks about several browsers one after the other. An agent's
own `navigate` to a website that isn't approved fails at once and asks nobody.

"Share files" in the extension's popup opens the window "Share Files - WorkFort" for the
shared tab (`go/scope/cmd/scope-desktop/sharefiles.go`, `web/shell/src/share-files`), with
a server, a cookie, a token and `share_files_*` commands of its own, like the one above. The
user adds files and folders with the system's own dialog and says where they may go: to the
websites that are approved for the tab now, or to every `http` and `https` one. Nothing is
shared before the user presses the button, and closing the window changes nothing. Files
stay shared until the share ends, or the user takes them out in the same window.

A folder is shared as it is when the agent asks, with its subfolders and with files that
are new in it (`browserbridge.FileSet`). A file that was chosen by itself must still be the
one that the user saw. Links in a folder are neither listed nor followed, also when one
takes the place of a file later. The agent gets opaque IDs, sizes and paths that begin with
the name of the folder (`scope-browser files`), and no path of the computer. Isolated
Chromes have the same lists and uploads, but no window for them yet.

The window says which website the tab is on. For a shared tab that is what the extension
told last, with the start of a session or an answer to the agent, so it can be out of date
after the user went elsewhere in the tab.

Settings > Sharing > Browsers and tabs has a list for each sort, with "New browser"
above the isolated ones. An isolated Chrome is set up in a window of its own, which that button opens
(`go/scope/cmd/scope-desktop/newbrowser.go`, `web/shell/src/new-browser`). The main
page's one command for that, `new_browser_open`, only shows the window. Like the window
for `sudo` requests, it has a server, a cookie and a token of its own and a policy under
which only the shell's own files run (`loopback.StartApproval`). `new_browser_theme`,
`new_browser_create` and `new_browser_close` exist there only, and one window makes one
browser at most. The user chooses the websites, downloads, orders, and how long: until
the browser closes, until a date (read by the computer's clock) or until it is removed.
Permission to place orders lasts as long as the browser's own. The browser is
then turned on (`Bridge.ShareBrowser`), and is in the list right away. An app that
can't run an isolated Chrome doesn't offer the commands, and the buttons aren't there.
"Create browser" is always enabled: a missing website or a date that isn't in the future
is said at its field, and nothing is sent to the app.

The warning before one is removed says which websites it may open
(`browser` in the status, `web/shell/src/lib/browser-summary.ts`). This stays on the
computer: Nexus gets neither. Every isolated Chrome has an allow-list, also one until
the browser closes, as its ID stays the same for as long as it is there. "Remove" in
the row's menu asks first, as an agent may be working in the browser, and then calls
`remove_browser`, which revokes the grant and closes the browser.
The main page may have this command because it only takes away: an interface of a
service could at most end a browser, never allow one anything.

The user can also allow every `http` and `https` website for a shared tab
(`sharedTabs.ApproveAnyOrigin`), until the share ends. What waits for an approval then
goes on at once, and a popup opens in the same tab. Other schemes and addresses with a
password are still refused, and a file still goes only where its own approval says.

A grant for an isolated Chrome allows the listed websites only, and no downloads. The
owner can choose otherwise when making it (`browserbridge.NewGrant`); each choice is
kept with the grant and ends when it is revoked:

- `AllowAnyOrigin` (`allow_any_origin`): the tab and its popups may go to every `http`
  and `https` website without asking, and frames of every website count as approved.
  The list of websites may then be empty; the browser starts on an empty page. Other
  schemes, such as `file:` and `chrome:`, and addresses with a password are still
  refused, and an approved file still goes only to its own websites.
- `AllowDownloads` (`allow_downloads`): files are saved to `Downloads` in the
  temporary profile, and are deleted with it when the browser closes. The protocol has
  no action to fetch them.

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
extension (`-ldflags "-X main.extensionID=…"`). The build tasks take the ID from
`CHROME_EXTENSION_ID`, and `go-packages.yml` from the repository variable of that name
([chrome-web-store.md](../chrome-web-store.md)). For another one, such as an unpacked
extension:

```sh
workfort -install-browser-host <extension ID>
workfort -uninstall-browser-host
```

## Shells

An agent that the user allows can run commands in a shell of this computer: `This computer` on
Linux and macOS, and PowerShell and each WSL distribution on Windows. `go/scope/internal/shellbridge`
has the computer's side and `go/scope/cmd/scope-shell` the agent's. They speak `workfort.scope.v1`
over the same outbound WebSocket as every other device; nothing listens on the computer's network.

**This is not a sandbox.** A command can do everything that its account can. Ending its use stops
it, and undoes nothing that it has done. A program that leaves its job on purpose (a daemon, a
scheduled task) can go on running.

### Whom commands run as

The user chooses the account in [the app's own window](#who-can-turn-shells-on). It is stored as
`shell_account`, for the whole computer. The fort never hears of it and can't ask for another one.

| `shell_account` | Commands run as | Allowed when |
|---|---|---|
| `separate` | `workfort-shell`, an account without admin rights that can't approve sudo | its helper answers, and the app has verified the account |
| `own_unless_approver` | the user | the user certainly can't approve sudo requests here. "Unknown" counts as "can" |
| `own` | the user | always. The app never chooses it by itself |

- The app checks this when the user saves, when shells go on, and again before every command. When
  the chosen account isn't allowed anymore, commands are refused. No other account takes its place.
- Another account ends the use of every shell, and its commands, before the next command runs.
- The account stays when shells go off or move to another fort. By itself it shares nothing.

The separate account needs a helper, which an admin installs once with the command that Settings
shows (`shell-helper install`; `shell-helper uninstall` removes it). It is a system service that
runs as `workfort-shell`, and talks only to the user who installed it, over a local socket (a named pipe on
Windows). Both sides verify the other's account. On Linux it needs systemd.

### Who can turn shells on

The main window also runs the interfaces of the fort's services, with the user's session. Any of them
can call the main page's commands and change Hive's lists. So the main page can only take a shell
away: turn all shells or one of them off, and disconnect. What gives one is in a window of the app's own
(`go/scope/cmd/scope-desktop/shellwindow.go`, `web/shell/src/shells`), which has a server and a token of
its own and runs nothing of the fort's. The main page can only ask for it to be shown:

| Window | Opened by | What it does |
|---|---|---|
| Account for agents | the switch for all shells, "Change…" | "Save" stores the account and turns shells on with the fort that the window names. It lists the shells that go on again, and everybody who can use them |
| Who can use a shell | the switch of a shell, "Edit…" | "Add" allows agents and teams and turns the shell on. "Turn on for 3" turns it on for those on the list. "Remove" works right away |

Closing a window changes nothing. What it is about (the fort, the shell) is settled when it opens, and
it is refused once that fort has another address. One that is open already stays as it is.

**Hive's list alone lets nobody in.** The app keeps those whom the user allowed in the window
(`shell_recipients`), for one shell and one fort. It compares them with the `recipient` of every
`stream_open`, which Nexus has verified, and refuses anybody else with `stale_binding`, also the user's own VMs
and jobs. An ephemeral worker counts as the agent that it works as. For a team the app asks Hive who is in it, and without
an answer nobody is. Somebody has to be on both lists; Settings shows those who are.

Shells belong to the fort that the window named, by its key and address (`shell_fort`). When the devices move
to another fort, or that fort is removed or gets another address, all shells go off and the app
forgets who could use them. Neither the switch of phones and serial ports nor opening another fort turns
a shell on.

### Commands

- A command has no terminal and no input. Its output is streamed, and it ends with an exit code or a
  typed error.
- Each one is a job that ends as a whole: when the agent cancels it or goes away, at its timeout,
  with the lease, and when the user disconnects it, turns it off or changes the account. That is a session and
  process group on Linux and macOS, a Job Object on Windows, and a process group inside the distribution
  for WSL, which needs `setsid` there. WSL itself is never shut down.
- A new WSL distribution is off until the user turns it on. One that is removed and made again under the same
  name keeps its switch, and those who can use it.
- The app's log has who used which shell, from when to when, and why that ended. It never has a command or its output.

### In the VM or job

`scope-shell exec -- uname -a` runs a command, and `scope-shell info` says which kind of shell it is. See
`scope-shell --help`. It reads the list of leases again for every command. Without a shell it exits
with `3`; with several it lists them and exits with `2`, until `--endpoint` names one. Releases have it as
`scope-shell-linux-<amd64|arm64>.tar.xz`.

## Who can use a device

The person who shares a device decides who may use it, without any Nexus
capability. There is one list per device: the agents and teams on it can use the device
whenever it is attached and shared, until they are removed.

Settings > Sharing (`web/shell/src/components/sharing-settings.tsx`) has the phones, the
serial ports, and the browsers and tabs, each with the switch of the kind and a list. What is in
use comes first, and the order stays until Settings is opened again. In a window as narrow as a
phone these are pages: the kinds, one kind, one device. A device's row says "Ready" or who is
using it, and while it is on also who can use it:

- **Edit…** opens "Who can use" the device, the same dialog for every kind
  (`device-access.tsx`): those who are allowed, and the agents and the teams to add. "Add" and
  "Remove" save at once. Removing everyone leaves the device to its owner.
- **Disconnect** is there while someone uses the device, and ends that at once. It doesn't
  change the list: remove the agent or team there to keep it from connecting again.

For a shell, that dialog is [a window of the app's own](#who-can-turn-shells-on).

"Edit access…" in the tray menu and in the Chrome extension's popup bring the window to the front
and open that dialog (`workfort://open-settings` with `{"device": "<local_id>"}`). A tab that was
shared a moment ago opens as soon as the fort has registered it.

There are two places for the list (`web/shell/src/lib/device-grants.ts`):

| Device | Kept by | Until |
|---|---|---|
| with a lasting ID | Hive, under kind and serial: `/v1/me/devices/{kind}/{serial}/grants`, as in `hive devices grants` | it is changed, also while the device is unplugged |
| `session_only`: a shared tab, or a serial port without an ID of its own | Nexus, in memory: `/v1/remote-devices/{device_id}/session-grants` | the share ends. The next one starts empty |

Scope registers the second sort with `session_only`, and Hive never learns about it. Saving
replaces the whole list (`PUT`), or removes Hive's when it is empty (`DELETE`). The list is read
again right before, so that changes made elsewhere meanwhile stay. Scope has no limit on its length.

Hive's authorizer asks for its list when someone leases a device from Nexus;
without an authorizer Nexus allows every such request. A lease ends when the
tunnel, the VM's run or the job ends. Several agents can be on a list, but one at a time has the
device. The dot on the extension's button stays blue until an agent opens the tab, as only then a
session starts.

The commands are in `go/scope/internal/devicebridge/lending.go`. Settings and the
tray use `take_back_device`; the new state comes back over the tunnel
(`lease_updated`). The tray has the window show an error with
`workfort://device-bridge-request`. `lend_device` and `extend_device_loan` are still there,
but nothing in the application calls them. A shared tab's row has the title and the
website of its page (`page_title` and `page_origin` in the status), if the extension
tells them; the fort and the agent don't get them.

The agents' names come from Hive (`web/shell/src/lib/lending.ts`): those of the
teams where the user has `agent:read` or `agent:manage`. `GET /v1/agents` without a
team needs that right for every team, so for other users each team is asked on its
own.

## What is shared

Nothing is shared until the user turns it on (`switches.go`). There are two kinds of
switches, and none changes who may use a device:

- **Share phones with the Fort**, **Share serial ports with the Fort**, **Share browsers and
  tabs with the Fort** and **Share shells with the Fort** in Settings > Sharing are off at first. While one is off, nobody looks for devices of that
  kind; turning it off cuts their streams and takes them out of the list that Nexus has,
  which ends their leases. Without phones the local listener stops too. Turning one on
  lists what is attached in Settings, and shares nothing by itself.
- **The switch on a device's row** shares that phone, port, browser or shell. It is off for each
  device that is new, and is remembered while the switch of its kind is off or the
  device isn't there.

The tray menu's "Turn On / Turn Off Phone & Serial Sharing" turns the switches of phones
and serial ports on or off together, not those of the devices.

"New browser" and "Share this tab" share the browser that the user made or chose. That
turns on `browsers_enabled`; when it was off, the other browsers stay off.

The fort learns nothing about a device that isn't shared:

- The WebSocket to Nexus is open only while a device that is there is shared. It closes
  about a second after the last one is unplugged, and at once when that is turned off.
- `register` lists the shared devices only.
- Settings doesn't show who may use a device that is off, or let the user edit that: it would
  have to ask the fort by the device's serial. Of a kind that is off it shows the switch only.

The choices are in `device-bridge.json` in the app config directory:

| Key | Meaning |
|---|---|
| `version` | `2`. With a file of another version everything is off: before, what the user never chose was on |
| `phones_enabled`, `serial_enabled`, `browsers_enabled`, `shells_enabled` | The switch of each kind |
| `shell_account` | [Whom commands run as](#whom-commands-run-as) |
| `shell_fort`, `shell_recipients` | The fort that shells are shared with, and by the `local_id` of each shell [who can use it](#who-can-turn-shells-on) (`kind`: `agent` or `team`, and `id`) |
| `enabled_devices` | The `local_id` of each device that is on. A port without an ID of its own and a shared tab (`session_only`) aren't saved, and are on until Scope quits |
| `enabled` | The only switch of the first versions, always off so that they share nothing |

There is one fort for all devices: the one that was shown when phones or serial
ports were last turned on (`device-bridge-fort` in the same directory; at first
`default`), or the one that the window for shells named. Opening another fort changes nothing about that: turn sharing off and
on there to move it, which cuts every connection to the earlier fort first, and
moves the other kinds too; shells go off. While nothing is shared, turning on a browser chooses the
fort that is shown as well. Removing the fort turns off every switch, those of the devices
too, and the fort is `default` again.

Commands: `get_device_bridge_status`, `set_device_kind_enabled` (`kind`: `adb`,
`serial`, `browser` or `shell`), `set_device_sharing_enabled` (`localId`), `check_shell_account`, `set_device_bridge_enabled`
(phones and serial ports); `open_shell_account` and `open_shell_access` (`localId`) show the window for
shells. `set_device_kind_enabled` and `set_device_sharing_enabled` only turn shells off. Event: `workfort://device-bridge-status`.

## When a phone can't be used

Nexus only learns why the stream closed: `unplugged`, `busy` (the phone is in use
on this computer) or `error`. The details are on the phone's row in Settings >
Sharing, until the phone answers again, is unplugged, or is turned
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
rotated at 2 MiB) and "Copy diagnostics" includes it. When the app crashes, Go
writes the stacks of all goroutines to `workfort-crash.log` in the same folder.
The next start moves that file to `workfort-crash_<time of the crash>.log`, keeps
the last four, and names it in `workfort.log`.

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

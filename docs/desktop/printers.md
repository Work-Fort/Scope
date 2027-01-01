# 3D printers

WorkFort on the desktop connects a 3D printer on the user's network to a Fort's
Replicator, which has no way to reach that network itself. The code is
`go/scope/internal/printerbridge`; the printers' drivers are Replicator's own
(`pkg/driver/cc2` and `pkg/driver/bambu`), and run in the app. They are for the Elegoo
Centauri Carbon 2 and for Bambu Lab's printers in LAN-Only Mode. The app offers this where it has the
[device bridge](device-bridge.md), so not on macOS yet.

## How it works

- While a printer is shared, the app keeps one outbound WebSocket to the Fort's
  Replicator. Its path is what the service advertises through Pylon (`ws_paths`),
  and it is authenticated with the Fort's bearer token, never with cookies. The
  user needs the Fort permission `printer:bridge`.
- Only messages of `workfort.replicator.v1` go over it: the printer's state one way,
  and a fixed list of commands the other (upload, start, pause, resume, cancel,
  automatic filament refill, emergency stop). Nothing is a proxy to the network. A
  command with a verb or a field that the app doesn't know doesn't run.
- State is sent when it changes. A lost connection is tried again after a growing,
  random wait. When another computer takes the printer over, this one stays away
  until the user shares it again.

## What stays on the computer

The printer's address and serial number, and the fingerprints of a Bambu Lab printer's
certificate, are in `printers.json`, which only the user
can read; the access code is in the system's keychain. None of them is sent to the Fort or
given to the main page, which runs the interfaces of the Fort's services. Names from the
printer that contain one, or look like one, are left out.

The app finds a printer without its access code, and knows it by its serial number. If
another device answers at the address, the access code isn't sent and the printer
shows as a different one.

A Bambu Lab printer shows a certificate that it made itself. Anybody can make one with the
same serial number in it, so the app keeps the SHA-256 of the certificate and of its public
key when the user adds the printer. Each connection compares both before the access code or a
file is sent. Nothing but **Connect again** replaces them: not a search, not a new access
code, and not adding the printer a second time.

## The search

**Add printer** asks the network for Centauri Carbon 2 printers (UDP 52700), and listens for
the announcements of Bambu Lab printers (UDP 2021, one every few seconds). A firewall on the
computer can keep these away; the printer can then be added by its address. Nobody
authenticates an announcement: it fills the list, and its model only chooses one of the
names that the app knows.

## What the user decides

The printers are in Settings > Sharing, under **3D printers**.

- The **switch** of a printer is off by default. Turning it off closes both connections at
  once.
- **The Fort can** is **Watch only** by default, and again each time sharing is turned off or
  the printer is shared with another Fort. Then the app itself refuses every command, the
  emergency stop included. The other choice is **Print and stop**.
- A page can't choose **Print and stop**. **Edit…** opens a window of the app that names the
  printer and the Fort. Adding a printer and entering an access code are in such windows too.

A Bambu Lab printer takes commands only while its Developer Mode is on, which the user turns
on at the printer. With **Print and stop** and the mode off, the printer shows **Developer Mode
is off**, and every command is refused before anything is sent or downloaded. That ends by
itself once the mode is on. The app tells Replicator whether a printer takes control
(`BridgeLinkUpdate.control_availability`), for every maker: without that, Replicator only
lets the printer be watched.

## A new access code, or another printer

- **Update access code** tries the new code right away, and keeps the old one if the printer
  refuses it. While the printer is off, the user can save the code without trying it. The
  printer is still known by its serial number: another one never gets the code.
  The Fort's 3D Printers page can ask for this window too
  ([`workfort:open-printer-credentials`](../frontend/host-bridge.md#requests-of-service-uis)).
  It opens only for a printer that this computer connects to the Fort that is shown.
- **Connect again** is there only when a different printer answered. The user confirms that
  they reset or replaced the printer, and enters its code. The app trusts the new serial
  number, or the new certificate of a Bambu Lab printer, once that printer took the code. To
  the Fort it stays the same printer. A Bambu Lab printer with another serial number is
  another printer: its window asks only about a reset, and says to remove a replaced printer
  and add the new one.

While a code is tried, the printer's own connection pauses, as both use the same of the few
places that the printer has. Turning sharing off, or closing the window, ends the try, and
nothing is saved.

## Files to print

The Fort sends a short-lived signed link and the file's SHA-256. The app downloads it
without any credential, only from public addresses, and checks it before anything is
written to the printer. A Fort that keeps its files on the user's own network needs that
address as the **Storage address** in the window of **Edit…**.

## When it isn't certain

Each connection to the printer has a number, and a command for an earlier one doesn't run.
"Not sent" is only said when nothing was written. Otherwise the outcome is unknown, and
nobody sends the command again by themselves.

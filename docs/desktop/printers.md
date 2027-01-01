# 3D printers

WorkFort on the desktop connects a 3D printer on the user's network to a Fort's
Replicator, which has no way to reach that network itself. The code is
`go/scope/internal/printerbridge`; the printer's driver is Replicator's own
(`pkg/driver/cc2`), and runs in the app. The only printer so far is the Elegoo
Centauri Carbon 2. The app offers this where it has the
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

The printer's address and serial number are in `printers.json`, which only the user
can read; the access code is in the system's keychain. None of them is sent to the Fort or
given to the main page, which runs the interfaces of the Fort's services. Names from the
printer that contain one, or look like one, are left out.

The app finds a printer without its access code, and knows it by its serial number. If
another device answers at the address, the access code isn't sent and the printer
shows as a different one.

## What the user decides

- **Share** is off by default. Turning it off closes both connections at once.
- **Allow control** is off by default, and again each time sharing is turned off or the
  printer is shared with another Fort. While it is off the app itself refuses every command,
  the emergency stop included.
- A page can't turn **Allow control** on. The switch opens a window of the app that names
  the printer and the Fort. Adding a printer is in such a window too.

## Files to print

The Fort sends a short-lived signed link and the file's SHA-256. The app downloads it
without any credential, only from public addresses, and checks it before anything is
written to the printer. A Fort that keeps its files on the user's own network needs that
address as a **Trusted storage address** in the window that allows control.

## When it isn't certain

Each connection to the printer has a number, and a command for an earlier one doesn't run.
"Not sent" is only said when nothing was written. Otherwise the outcome is unknown, and
nobody sends the command again by themselves.

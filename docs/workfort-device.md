# workfort-device

`workfort-device` lets a Fort manage a Linux computer: see its state, install updates and restart it. It is a root service, and works from the start of the computer on, with nobody signed in. Fedora and Arch Linux (Omarchy too) get updates; other systems only report.

## Enroll

An admin of the Fort makes a code under Devices. It works once, for 15 minutes.

    $ sudo workfort-device enroll home.example
    Code: 7K3M-9QWX-2RTB
    Home Fort gets full control of this computer until it releases it.
    Enroll? [y/N] y
    Enrolled. Home Fort manages this computer now.

In the WorkFort desktop app it is Settings > Forts > This computer. Both need an admin of the computer.

- The Fort's address must have HTTPS with a certificate that the computer trusts.
- Only one Fort manages a computer. Only that Fort can release it: there is no command for it here.
- The code is read from standard input, so it isn't in the shell's history or in a list of processes.

## Install without the desktop app

Arch Linux has it in the `workfort` package. Otherwise unpack `workfort-device-linux-amd64.tar.xz` (or `-arm64`) of a release and run `sudo ./install.sh`. The desktop app's archive has it too.

On Fedora the service also uses `dnf needs-restarting`. Without that command it takes every update as one that needs a restart.

## What is on the computer

| Where | What |
| --- | --- |
| `/var/lib/workfort-device/private/` | the key of this enrollment, the credential and the operations; root only |
| `/var/lib/workfort-device/status.json` | which Fort manages the computer; everybody may read it |
| `/run/workfort-device/status.sock` | the same, live, for everybody who uses the computer |
| `journalctl -u workfort-device` | what it did |

The socket takes one thing: a decision about an announced restart, "now" or "later", from somebody who is signed in at the computer itself. It can't end the enrollment, change a setting or run anything.

## What the Fort can do

Only what the contract (`workfort.sentinel.v1` in Work-Fort/Proto) names: a full or a targeted update, a fixed set of questions (versions of packages, pending updates, services, the system's log, disk space) and a restart. Nothing that it sends is run as a command.

- Each operation runs at most once. What it did is on the disk first, so a crash or a restart doesn't repeat it.
- An update counts as done only when the package manager has nothing left of it to install, and after a restart if it needs one.
- On Arch Linux it is always the whole system. Part of an update isn't supported there.
- A restart is announced in the app, or else in the open terminals. A computer that slept or was offline past the time gives another 15 minutes when somebody is signed in.

When the Fort releases the computer, the service finishes an installation that runs, deletes the key and everything of the Fort, and ends.

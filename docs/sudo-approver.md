# Approving `sudo` commands at the machine (Linux)

An agent that needs root for one command asks for it, and an admin of the machine approves or denies it on the desktop.
The agent's account never gets root itself. This works offline and is off until you set it up.

| Part | What it does |
|---|---|
| `workfort-sudo-approver` | The root service. Keeps the requests, decides who may do what, runs approved commands. |
| `workfort-sudo-approve` | The wrapper that agents run. It has no rights of its own. |
| The WorkFort application | Shows requests to admins and passes on their answers. |

## Before you turn it on

**One click approves, so the service must be able to trust who clicks.** It can tell which Linux user answered, but not
which program did. Therefore:

- **No agent may run under an admin's account**, or be able to start programs there, for example with an SSH key. It
  could approve its own requests: to the service, its click is the admin's. The setup can't check this for you.
- **Agent accounts must have no other way to become root**, or approval would mean nothing: an agent with another `sudo`
  rule, or in a group such as `docker`, can become root without asking. That is why the setup refuses to finish, and the
  service to run, while an agent account has any `sudo` rule except one for the wrapper, or is in a group that amounts
  to root (`wheel`, `sudo`, `docker`, `libvirt`, `disk`, `input` and others).
- The setup can't see every way to root. Check for files that agents can change and root runs (scripts, systemd units,
  timers), and for rules of polkit or `doas`.

## Setting it up

1. Create the config, owned by root, from the example:

   ```sh
   sudo install -Dm644 /usr/share/doc/workfort/sudo-approver.example.toml /etc/workfort/sudo-approver.toml
   ```

2. Set `admin_group` (`wheel` on Arch, `sudo` on Debian) and `agent_accounts` in it. There are no defaults for these, and
   an unknown or invalid setting stops the service.
3. Run the setup. It names every problem, and turns the service on only when there is none:

   ```sh
   sudo workfort-sudo-approver setup
   ```

`sudo workfort-sudo-approver check` only checks. After a change to the config, restart `workfort-sudo-approver.service`.

**A new `sudo` rule for an agent is only noticed at the next start of the service.** The setup and every start check the
rules; a running service doesn't. After changing sudoers, run `sudo workfort-sudo-approver check`. Groups are looked up
again for each request and each approval.

Agents need no `sudo` rule: the wrapper runs as they are. An existing rule for the wrapper keeps working, because the
wrapper then becomes the calling account again. Your own `sudo` doesn't depend on the service.

## Approving

WorkFort connects to the service by itself, also when it runs in the background (`workfort.service`, `--background`).
It needs no sign-in and no network for this. Someone who isn't in the admin group sees nothing. After joining the group,
restart WorkFort.

- **Each new request is a notification** that stays until it is answered. **Deny** is always there. **Approve** is there
  only for a short command that the notification shows in full (see below); otherwise it says **Review**. A click on the
  notification itself opens Review and never approves.
- **Review** is a window of its own with the full command, the program, the folder, the warnings and the script. Approve
  works a second after the request appears, so that a click or key meant for something else can't approve.
- **Closing a notification or the window only puts the request off.** It stays in the list: "Sudo Requests" in the tray
  menu, or "Show" on the note in the main window.
- After signing in, several waiting requests get one notification, which opens the list.
- A countdown shows only if the request expires. An answer, on whichever admin's desktop, closes the notification and
  the window everywhere.
- **Characters that don't show**, or that change the order of the text, are written out, such as `⟨U+202E⟩`. This
  changes only what you see, not what runs.

Only that window and the notification can answer. WorkFort's main window can't, because it also runs the web interfaces
of your fort's services.

### Notification servers

| Server | Buttons | What was checked |
|---|---|---|
| swaync 0.12 | Yes | Shown in full, closes with the request |
| dunst 1.13 | In a menu (middle click by default, or `dunstctl context`) | Shown in full, Review |
| mako 1.11 | None: a click opens Review; `makoctl menu` has the others | Four lines, Approve and Review through `makoctl` |
| GNOME, KDE Plasma | Yes, by their documentation | Not tested yet |

- **The limit for Approve on a notification.** mako shows four lines of about 35 characters with its default settings and
  cuts off the rest without a sign: with a command of 80 characters, the folder was gone. So WorkFort offers Approve only
  when the title, the command and the folder fit in four lines of 34 characters. That leaves two lines, about 60 characters, for
  a command in `/` whose program isn't a link. `inline_approve_max_length` can only lower this. If your notifications are
  smaller or your font is larger than the defaults, set it to 0.
- **A server without buttons**, or none at all: Review opens by itself. WorkFort asks for no keyboard focus then, but on
  Wayland the compositor decides, and sway gives it to new windows. Nothing in the window reacts to typing. To keep the
  focus where it is, use a rule such as `no_focus [title="^Sudo Requests"]` (sway).

### Waking the agent

When a request made with `--notify-agent` has ended, WorkFort asks Flow to wake that agent, as the person who is signed
in. The message holds only the request's ID, the machine and the result: which agent to wake is only a claim, so nothing
that an agent wrote is passed on. The agent reads the output itself with `--output ID`. Without a connection to the fort,
this waits. If Flow refuses, WorkFort says so in the list, and the result stays on the machine.

## For agents

```sh
workfort-sudo-approve systemctl restart nginx         # prints the request's ID and returns
workfort-sudo-approve --script ./fix.sh --verbose     # a script, with its arguments
workfort-sudo-approve --wait ID                       # waits, prints the output, exits with the exit code
workfort-sudo-approve --output ID                     # the output so far
workfort-sudo-approve --status ID                     # JSON
workfort-sudo-approve --cancel ID                     # withdraws it
```

- A request waits until an admin answers, also across a restart of the machine. `expires_after_seconds` changes that.
- An identical open request returns the ID of the first. Each account may have `max_open_requests` open,
  and make 10 new ones in 10 minutes (`max_requests_per_window`, `request_window_seconds`). Withdrawn and denied ones
  count.
- Commands run without a terminal or input, with a clean environment, in the folder where the request was made.
- Only the account that asked can read the output. The last 100 approved requests of each account are kept,
  and apart from them the last 100 others.
- With `--notify-agent ID`, WorkFort wakes that Hive agent when the request has ended.
- `--wait` exits with 125 if the command didn't run or its exit code is unknown.
- Don't put secrets in a command: admins see it, and it is logged.

**Programs and scripts.** Only root may be able to change the program. To run something of your own, use `--script`: the
service stores its own copy, shows the admin that text and runs that copy. A script must be valid UTF-8, start with `#!`
and be at most 1 MiB. A larger one is refused: split the change into several scripts.

**Run from `/` when the folder doesn't matter** (`cd / && workfort-sudo-approve …`). Many programs read settings from the
folder they run in. If others can change that folder, as with your home or a checkout, the admin gets a warning and has to
open the Review window.

## Approved jobs

A job is a command that was approved once and then starts without asking, such as the deploy of a service that happens many
times a day. A file that only root can change says exactly what runs, who may start it and which values may differ. There
are none until you install one.

```toml
#!/usr/bin/workfort-sudo-approver install-job
name = "deploy"
description = "Deploys one image of a service"
executable = "/usr/local/sbin/deploy-service"
args = ["--service", { input = "service" }, "--image", { input = "digest" }]
accounts = ["deployer"]
timeout_seconds = 600
# Every other file that the program reads or runs.
files = ["/etc/deploy/web.yaml", "/etc/deploy/chat.yaml"]

[inputs.service]
description = "The service to deploy"
choices = ["web", "chat"]

[inputs.digest]
description = "The image's digest"
pattern = "sha256:[0-9a-f]{64}"
```

| Field | Meaning |
|---|---|
| `name` | Lowercase letters, digits and `-`. The file is `/etc/workfort/sudo-jobs/<name>.toml`. |
| `executable`, `args` | The program, as an absolute path, and its arguments. |
| `accounts` | The Linux accounts that may start the job. Nobody else can, admins included. |
| `timeout_seconds` | A run that takes longer is stopped, with everything it started. At most 86400. |
| `files` | Every script and config that the program uses and that isn't in `args`. **The service can't find these by itself, so list all of them**, also those in `cwd` or in a folder that `args` names. |
| `cwd` | The folder it runs in. `/` if absent. |
| `inputs` | Each has `choices`, or a `pattern` (a regular expression) that must match the whole value. |

**An input is always one whole argument** and never goes through a shell. Every input must be given. Whatever the job
file allows, a value can't be empty, start with `-`, be longer than 1024 bytes or have characters other than printable
ASCII. Don't use secrets as inputs: they are logged and listed.

**At every start the service checks** that only root can change the job file, the program, the interpreter in its `#!`
line, the folder, everything in `files`, each path in the arguments, and the folders in which programs are looked up.
Symlinks are resolved first, and every parent folder counts. If one fails, nothing runs.

**For a folder in `args` or `cwd`, only the folder itself is checked, not the files in it.** If the program reads files
there, list each of them in `files` too.

### Starting one

```sh
workfort-sudo-approve --jobs                                          # those you may start, with their inputs
workfort-sudo-approve --start-job deploy service=web digest=sha256:…  # starts at once, prints the run's ID
workfort-sudo-approve --wait ID                                       # as for a request; exits with 124 on a timeout
workfort-sudo-approve --job-runs                                      # your latest runs
```

A job runs once at a time: a second start is refused, not queued. It runs like an approved command: as root through
`sudo`, without a terminal or input, with a clean environment.

### Adding, changing and switching off

An admin uses `sudo`:

```sh
sudo workfort-sudo-approver install-job deploy.toml   # adds or replaces it; check-job only checks
sudo workfort-sudo-approver remove-job deploy
sudo workfort-sudo-approver jobs                      # all jobs, broken ones too
sudo workfort-sudo-approver runs deploy               # who started it, with which inputs, and the result
sudo workfort-sudo-approver job-off deploy            # no new runs; one in progress goes on
sudo workfort-sudo-approver job-on deploy
```

**An agent asks for each of these like for any command**, and an admin approves it in the Review window. To add or change
a job, it submits the job file itself, so that Review shows all of it:

```sh
workfort-sudo-approve --script deploy.toml    # needs the first line of the example above
```

The admin gets a warning that names the job and the accounts that can then run it as root without asking, and another if
its program is a shell or can start other programs. A job file that couldn't be installed is refused right away, before
anyone is asked.

- A job that is off stays off when its file is installed again.
- Changes count at once. The service needs no restart.
- The last 100 runs of each job are kept. The journal has all of them, with the account, the inputs and the result.
- If the service restarts during a run, the run goes on, keeps its time limit and keeps the job busy. Its exit code is
  then `unknown`. While the service is stopped, nothing enforces the time limit.
- A timeout doesn't reach what the program started through another service, such as a container or a systemd unit.

## What the service guarantees

- **Who is calling** comes from the kernel (`SO_PEERCRED`), and only the user ID. The groups are looked up again when a
  client connects, when it answers, and for each message it is sent.
- **Admins can't ask, and others can't answer.** Accounts that aren't admins are never told about others' requests.
- **At most once.** An approved request is stored as used before its command starts. If the service or the machine stops
  meanwhile, the command isn't run again: the result says `not_run`, or that the outcome is unknown.
- **What was approved is what runs.** The service checks the program's SHA-256, the folder, the script's copy and the
  account's right to ask again after the approval. If one changed, nothing runs and the agent is told why.
- **Approve on the notification** is only offered for a short command of plain characters without a warning. Shells,
  interpreters, editors, programs that start others, arguments that name files others can change or create, a folder
  that others can change, and every script need the Review window.

**Not covered:** the contents of other files that a command reads. A file named as an argument that others can change or
create gets a warning. Use `--script` instead of `bash some-file`.

## Logging

The service writes a line of JSON to the journal for each request, answer, start and end, for each job that is switched
or changed, and for everything it refuses:

```sh
journalctl -u workfort-sudo-approver
```

Commands run through `sudo` as root, so they are also in `sudo`'s own log. With `Defaults log_subcmds` in sudoers, so are
the commands that they start.

**Don't set `log_subcmds` on Fedora.** Its `sudo` is built with `--disable-intercept`: with the option set, 7 of 25
commands were killed by `SIGHUP` at their start in a test of `sudo` 1.9.17p2 without this service. Arch's `sudo` of the
same version had none.

## The socket

`/run/workfort-sudo-approver/approver.sock` carries one JSON object per line. With admins it speaks the
`workfort.scope.v1` types of [Work-Fort/Proto](https://github.com/Work-Fort/Proto)
(`proto/workfort/scope/v1/sudo_approval.proto`), and with the wrapper the messages in
`crates/sudo-approver/src/protocol.rs`.

- `finished` goes to one admin, first the one who answered, and again every 30 seconds until `finished_ack`.
- For jobs, admins can send the wrapper's messages too, on the same connection.
- `error` codes: `invalid`, `unknown_type`, `invalid_decision`, `not_found`, `not_open` (answered, expired or withdrawn
  already), `not_admin` (the connection closes too), `not_finished`, `internal`; for jobs also `not_allowed`,
  `invalid_input`, `broken_job`, `unsafe_files`, `job_off` and `already_running`.

A password or fingerprint prompt after Approve could be added later as a setting: the service would ask for it itself
before it runs the command, and the messages would stay the same.

## Tests

`cargo test -p sudo-approver` needs no root: it uses made-up accounts and a stand-in for `sudo`.
The job tests fail where others can write to a folder in `PATH`, such as `/usr/local/bin` on GitHub's runners, because
the service refuses to run jobs there.
`mise run test-sudo-approver-root` uses real ones. It adds accounts and `sudo` rules, so run it on a throwaway machine
only.

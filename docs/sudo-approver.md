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

- **No agent may be able to run programs as an admin**, for example with an SSH key for an admin's account. It could
  approve its own requests. The setup can't check this for you.
- **Agent accounts must have no other way to become root**, or they don't need to ask. The setup and the service refuse
  to run while an agent account has any `sudo` rule except one for the wrapper, or is in a group that amounts to root
  (`wheel`, `sudo`, `docker`, `libvirt`, `disk`, `input` and others).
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
